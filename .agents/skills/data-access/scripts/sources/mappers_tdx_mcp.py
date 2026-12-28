"""通达信 MCP(问小达 / 官方托管 MCP)端点映射。

- 完整 rows / text 经 mappers.extracted 落成 extracted_ 文件,本次证据的 raw_ref 指向它;
  传输层原始响应路径记在文件里的 transport_raw_refs。
- tdx_screener_map:汇总涨停/炸板/跌停池行数(tdx_screener_row_count,单位只)+ 最多 30 行样本证据
  (按代码 / 名称 / 涨跌幅 / 连板 / 最新价 / 换手等实际可用字段动态输出;源没给的字段不编造)。
- tdx_mcp_call_map:通用只读工具结果映射;有 rows 输出逐行样本,无 rows 但有 text 标 partial 并给文本摘要。
- 空结果(无 rows 且无 text)返回 failed,不伪装成成功。
"""
from __future__ import annotations

import json
import os
import re
import sys
from collections import Counter
from typing import Any, Optional

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from common import to_float, today_str  # noqa: E402
from sources.mappers import ev, extracted, out  # noqa: E402
from sources.textsafe import sanitize_untrusted  # noqa: E402

SAMPLE_LIMIT = 30

CODE_KEYS = ("代码", "股票代码", "证券代码", "sec_code", "code", "symbol", "stock_code", "ts_code", "secucode", "stockcode", "tscode", "标的代码")
CODE_CONTAINS = ("股票代码", "证券代码", "代码", "code")
CODE_EXCLUDE = ("行业", "板块", "概念", "指数", "市场", "地区", "交易所", "名称", "简拼", "拼音")
NAME_KEYS = ("名称", "股票名称", "证券名称", "证券简称", "sec_name", "简称", "name", "stock_name", "stockname", "股票简称", "标的名称")
NAME_CONTAINS = ("名称", "简称", "name")
NAME_EXCLUDE = ("行业", "板块", "概念", "指数", "市场", "地区", "交易所")
CHANGE_KEYS = ("涨跌幅", "涨跌幅(%)", "涨跌幅%", "涨幅", "涨幅(%)", "涨幅%", "chg", "change_pct", "pct", "pct_chg", "pct_chg(%)",
               "change_percent", "changepercent", "change", "涨跌")
CHANGE_CONTAINS = ("涨跌幅",)
PRICE_KEYS = ("最新价", "现价", "收盘价", "now_price", "最新", "收盘", "price", "close", "last", "lastprice", "最新价格", "现价(元)", "最新价(元)")
PRICE_CONTAINS = ("最新价", "收盘价", "现价")
PRICE_EXCLUDE = ("涨跌", "昨", "开盘", "最高", "最低", "均价", "涨停", "跌停")
LIMIT_KEYS = ("连板", "连板数", "连板天数", "连续涨停天数", "涨停天数", "limit_days", "limitdays", "board_count", "high_days",
              "连板(天)", "连板天", "连板(板)")
LIMIT_CONTAINS = ("连板",)
LIMIT_EXCLUDE = ("概念",)
TURNOVER_KEYS = ("换手率", "换手", "换手率(%)", "turnover", "turnover_rate", "turnoverrate")
TURNOVER_CONTAINS = ("换手",)
SEAL_KEYS = ("封单额", "封单资金", "封板资金", "封板金额", "封单金额", "封单金额0#", "seal_fund", "seal_amount", "封单")
SEAL_CONTAINS = ("封单", "封板资金", "封板金额")
OPEN_KEYS = ("涨停打开次数", "打开次数", "开板次数", "open_times", "break_times")
OPEN_CONTAINS = ("打开次数", "开板次数")


def _present(v: Any) -> bool:
    if v is None:
        return False
    if isinstance(v, str):
        return v.strip() != ""
    return True


def _norm_key(k: Any) -> str:
    return re.sub(r"[\s_\-()（）%:：]+", "", str(k)).lower()


def _lookup(row: dict, exact: tuple, contains: tuple = (), exclude: tuple = ()) -> tuple[Optional[str], Any]:
    """按候选列名找字段:先精确(原样/规范化),再按包含词;排除不相关列;源没给的返回 (None, None)。"""
    for name in exact:
        if name in row and _present(row[name]):
            return name, row[name]
    normed: dict[str, tuple[str, Any]] = {}
    for k, v in row.items():
        if _present(v):
            normed.setdefault(_norm_key(k), (str(k), v))
    for name in exact:
        nk = _norm_key(name)
        if nk in normed:
            return normed[nk]
    for token in contains:
        nt = _norm_key(token)
        for nk, (k, v) in normed.items():
            if nt in nk and not any(_norm_key(x) in nk for x in exclude):
                return k, v
    return None, None


def _text(v: Any, limit: int = 60, *, code: bool = False) -> str:
    if not _present(v):
        return ""
    if code:
        return re.sub(r"\s+", "", str(v))[:limit]
    return sanitize_untrusted(v, limit)


def _num(v: Any) -> Optional[float]:
    """从可能带 % / 单位的单元格抽数值;抽不出返回 None(不当 0)。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return to_float(v)
    if not _present(v):
        return None
    s = str(v).strip().replace(",", "").replace("，", "").replace("％", "%")
    m = re.search(r"[+-]?\d+(?:\.\d+)?", s)
    return to_float(m.group(0)) if m else None


def _fmt_raw(v: Any, suffix: str = "") -> str:
    s = sanitize_untrusted(v, 40)
    if not s:
        return ""
    if suffix and not s.endswith("%") and suffix == "%":
        return f"{s}%"
    return s


def _inspect_row(row: dict) -> dict:
    code_k, code_v = _lookup(row, CODE_KEYS, CODE_CONTAINS, CODE_EXCLUDE)
    name_k, name_v = _lookup(row, NAME_KEYS, NAME_CONTAINS, NAME_EXCLUDE)
    ch_k, ch_v = _lookup(row, CHANGE_KEYS, CHANGE_CONTAINS)
    pr_k, pr_v = _lookup(row, PRICE_KEYS, PRICE_CONTAINS, PRICE_EXCLUDE)
    ld_k, ld_v = _lookup(row, LIMIT_KEYS, LIMIT_CONTAINS, LIMIT_EXCLUDE)
    to_k, to_v = _lookup(row, TURNOVER_KEYS, TURNOVER_CONTAINS)
    sf_k, sf_v = _lookup(row, SEAL_KEYS, SEAL_CONTAINS)
    op_k, op_v = _lookup(row, OPEN_KEYS, OPEN_CONTAINS)
    used = {k for k in (code_k, name_k, ch_k, pr_k, ld_k, to_k, sf_k, op_k) if k}
    extra_parts = []
    for k, v in row.items():
        if k in used or not _present(v):
            continue
        extra_parts.append(f"{sanitize_untrusted(k, 24)}={sanitize_untrusted(v, 60)}")
        if len(extra_parts) >= 16:
            break
    return {
        "code": _text(code_v, 20, code=True), "name": _text(name_v, 60),
        "change_pct": _num(ch_v), "change_raw": ch_v,
        "price": _num(pr_v), "price_raw": pr_v,
        "limit_days": _num(ld_v), "limit_raw": ld_v,
        "turnover": _num(to_v), "turnover_raw": to_v,
        "open_times": _num(op_v), "open_raw": op_v,
        "seal_raw": sf_v, "extra_parts": extra_parts, "row": row,
    }


def _row_note(info: dict) -> str:
    parts = []
    if info["change_raw"] is not None:
        parts.append(f"涨跌幅 {_fmt_raw(info['change_raw'], '%')}")
    if info["limit_raw"] is not None:
        parts.append(f"连板 {sanitize_untrusted(info['limit_raw'], 30)}")
    if info["price_raw"] is not None:
        parts.append(f"最新价 {sanitize_untrusted(info['price_raw'], 30)}")
    if info["open_raw"] is not None:
        parts.append(f"打开 {sanitize_untrusted(info['open_raw'], 30)}")
    if info["turnover_raw"] is not None:
        parts.append(f"换手 {_fmt_raw(info['turnover_raw'], '%')}")
    if info["seal_raw"] is not None:
        parts.append(f"封单 {sanitize_untrusted(info['seal_raw'], 40)}")
    parts.extend(info["extra_parts"])
    return "; ".join(p for p in parts if p)[:600]


def _row_evidence(ctx: dict, rows: list[dict], period: str, *, prefix: str) -> list:
    """逐行样本证据(最多 SAMPLE_LIMIT 行):动态只输出源实际给出的字段。"""
    prepared = []
    for i, row in enumerate(rows[:SAMPLE_LIMIT]):
        if not isinstance(row, dict) or not any(_present(v) for v in row.values()):
            continue
        info = _inspect_row(row)
        base_key = info["code"] or info["name"] or f"row{i + 1}"
        prepared.append((i, info, base_key))
    counts = Counter(base_key for _, _, base_key in prepared)
    evs: list = []
    for i, info, base_key in prepared:
        record_key = f"{base_key}|{i + 1}" if counts[base_key] > 1 else base_key
        label = " ".join(p for p in (info["code"], info["name"]) if p)
        note = _row_note(info)
        if not label:
            # 缺代码 / 名称时不编造,用源行已有字段做一个文本摘要
            label = note[:200] or "源行无可用字段"
            note = "源行缺少代码 / 名称字段"
        evs.append(ev(ctx, f"{prefix}_row", label, "text", period, currency="n/a", record_key=record_key, note=note or None))
        if info["change_pct"] is not None:
            evs.append(ev(ctx, f"{prefix}_change_pct", info["change_pct"], "%", period, currency="n/a",
                          record_key=record_key, note=label))
        if info["limit_days"] is not None:
            evs.append(ev(ctx, f"{prefix}_limit_days", info["limit_days"], "板", period, currency="n/a",
                          record_key=record_key, note=label))
        if info["price"] is not None:
            evs.append(ev(ctx, f"{prefix}_price", info["price"], "元", period,
                          record_key=record_key, note=label))
        if info["turnover"] is not None:
            evs.append(ev(ctx, f"{prefix}_turnover", info["turnover"], "%", period, currency="n/a",
                          record_key=record_key, note=label))
        if info["open_times"] is not None:
            evs.append(ev(ctx, f"{prefix}_open_times", info["open_times"], "次", period, currency="n/a",
                          record_key=record_key, note=label))
    return evs


def _parse_result(result: Any) -> tuple[str, dict, list[dict], str, Any]:
    if not isinstance(result, dict):
        return "", {}, [], "", None
    tool = str(result.get("tool") or "")
    raw_args = result.get("arguments")
    args: dict = dict(raw_args) if isinstance(raw_args, dict) else {}
    raw_rows = result.get("rows")
    rows = [r for r in raw_rows if isinstance(r, dict)] if isinstance(raw_rows, list) else []
    text = result.get("text")
    text = text if isinstance(text, str) else ("" if text is None else str(text))
    structured = result.get("structured")
    return tool, args, rows, text, structured


def _bind_extracted(ctx: dict, tool: str, args: dict, rows: list, text: str, structured: Any,
                    pagination: Optional[dict] = None) -> Optional[str]:
    transport = [r.get("raw_ref") for r in (ctx.get("raws") or []) if isinstance(r, dict) and r.get("raw_ref")]
    payload = {
        "endpoint": ctx.get("script"),
        "tool": tool,
        "arguments": args,
        "rows": rows,
        "text": text,
        "structured": structured,
        "pagination": pagination,
        "transport_raw_refs": transport,
    }
    ref = extracted(ctx, payload)
    return ref or ctx.get("raw_ref")


def _args_note(args: dict) -> str:
    parts = []
    for k, v in (args or {}).items():
        if not _present(v):
            continue
        sv = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str)
        parts.append(f"{sanitize_untrusted(k, 30)}={sanitize_untrusted(sv, 80)}")
    return "; ".join(parts)[:300]


def _summary_note(tool: str, args: dict, rows_total: int, total: Optional[int] = None) -> str:
    chunks = [f"tool={sanitize_untrusted(tool, 40)}" if tool else "", _args_note(args)]
    if total is not None:
        chunks.append(f"源 meta.total={total}; 已取 {rows_total} 行" + ("" if total == rows_total else "(未取全)"))
    if rows_total > SAMPLE_LIMIT:
        chunks.append(f"全量 {rows_total} 行在 raw,证据仅列前 {SAMPLE_LIMIT} 行样本")
    return "; ".join(c for c in chunks if c)[:400]


def _meta_total(structured: Any, pagination: Any = None) -> Optional[int]:
    if isinstance(pagination, dict):
        t = pagination.get("total")
        if isinstance(t, (int, float)) and not isinstance(t, bool):
            return int(t)
        if isinstance(t, str) and t.strip().isdigit():
            return int(t.strip())
    if isinstance(structured, dict):
        meta = structured.get("meta")
        if isinstance(meta, dict):
            t = meta.get("total")
            if isinstance(t, bool):
                return None
            if isinstance(t, (int, float)):
                return int(t)
            if isinstance(t, str) and t.strip().isdigit():
                return int(t)
    return None


def _is_empty_result(rows: list, text: str, structured: Any) -> bool:
    return not rows and not (text or "").strip() and structured in (None, {}, [])


def _text_summary(text: str, structured: Any) -> str:
    raw = (text or "").strip()
    if not raw and structured not in (None, {}, []):
        raw = json.dumps(structured, ensure_ascii=False, default=str)
    return sanitize_untrusted(raw, 300)


def _period(ctx: dict, args: dict) -> str:
    d = ctx.get("as_of")
    if not d:
        cand = args.get("date") if isinstance(args, dict) else None
        if isinstance(cand, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", cand.strip()):
            d = cand.strip()
    if not d:
        d = today_str()
    s = str(d)
    return s[:10] if re.match(r"^\d{4}-\d{2}-\d{2}", s) else today_str()


def _map_common(result: Any, ctx: dict, *, prefix: str, summary_field: str, summary_unit: str, label: str) -> dict:
    tool, args, rows, text, structured = _parse_result(result)
    rows_total = len(rows)
    pagination = result.get("pagination") if isinstance(result, dict) and isinstance(result.get("pagination"), dict) else None
    total = _meta_total(structured, pagination)
    extra: dict[str, Any] = {"tool": tool, "arguments": args, "rows_total": rows_total, "extracted_ref": None}
    if total is not None:
        extra["meta_total"] = total
        extra["fetched_rows"] = rows_total
    if pagination is not None:
        extra["pagination"] = pagination
        if "complete" in pagination:
            extra["pagination_complete"] = bool(pagination.get("complete"))
    period = _period(ctx, args)

    if _is_empty_result(rows, text, structured):
        return out([], extra=extra, status="failed", reason=f"{label}返回空结果(无 rows / text),不当成成功")

    raw_ref = _bind_extracted(ctx, tool, args, rows, text, structured, pagination=pagination)
    extra["extracted_ref"] = raw_ref
    c = dict(ctx, raw_ref=raw_ref or ctx.get("raw_ref"))

    if rows:
        summary_note = _summary_note(tool, args, rows_total, total)
        evs = [ev(c, summary_field, rows_total, summary_unit, period, currency="n/a", note=summary_note)]
        if total is not None:
            evs.append(ev(c, f"{prefix}_rows_total", total, summary_unit, period, currency="n/a",
                          note=f"源 meta.total={total}; 已取 {rows_total} 行" + ("" if total == rows_total else "(与已取行数不一致,未取全)")))
        evs.extend(_row_evidence(c, rows, period, prefix=prefix))
        missing = []
        degraded = None
        status = None
        if total is not None and total != rows_total:
            status = "partial"
            degraded = f"{label}源 meta.total={total},实际只取到 {rows_total} 行(未取全,不当成 {total} 行)"
            missing.append({"field": summary_field, "period": period,
                            "reason": f"源 meta.total={total},已取 {rows_total} 行,未取全"})
        elif total is None and pagination is not None and pagination.get("complete") is False:
            status = "partial"
            degraded = f"{label}分页未确认取全(已取 {rows_total} 行)"
            missing.append({"field": summary_field, "period": period, "reason": "分页未确认取全"})
        return out(evs, extra=extra, missing=missing, status=status, degraded=degraded)

    # 无 rows 但有 text / structured:partial + degraded,原文已落 extracted
    summary = _text_summary(text, structured)
    if summary:
        evs = [ev(c, f"{prefix}_text_summary", summary, "text", period, currency="n/a",
                  note=_summary_note(tool, args, rows_total, total))]
    else:
        evs = []
    extra["text_chars"] = len(text or "")
    missing = [{"field": summary_field, "period": period, "reason": f"{label}只返回文本 / 结构化摘要,未解析出逐行数据;原文已保存在 raw"}]
    return out(evs, extra=extra, missing=missing, status="partial",
               degraded=f"{label}返回文本但未解析出结构化行,仅保留文本摘要")


def tdx_screener_map(result: Any, ctx: dict) -> dict:
    """通达信 tdx_screener(涨停 / 炸板 / 跌停池)映射。"""
    return _map_common(result, ctx, prefix="tdx_screener", summary_field="tdx_screener_row_count",
                       summary_unit="只", label="通达信 tdx_screener ")


def tdx_mcp_call_map(result: Any, ctx: dict) -> dict:
    """通达信 MCP 通用只读工具调用映射。"""
    return _map_common(result, ctx, prefix="tdx_mcp", summary_field="tdx_mcp_row_count",
                       summary_unit="条", label="通达信 MCP 工具")
