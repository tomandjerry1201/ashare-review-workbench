#!/usr/bin/env python3
"""daily_update.ts 的取数 helper。

只调用 `.agents/skills/data-access/scripts/` 里**已登记的源函数 / 统一请求层**
(`sources.baostock_src`、`sources.eastmoney`、`sources.tdx_mcp`、`sources.astock_ported`、
`sources.astock_defaults`、`sources._http`)，不新造 HTTP 请求、不打印任何 API key。

用法:
  python scripts/astock/daily_update_fetch.py --task task.json --out result.json

task.json:
  {"task": "calendar|daily|pools|index|fund|lhb|ref", "date": "YYYY-MM-DD",
   "args": {...}, "out_dir": ".../raw", "work_dir": "..."}
结果写到 --out（JSON 信封；异常也写 failed 信封，不把堆栈/密钥打给 stdout）。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
DATA_SCRIPTS = REPO_ROOT / ".agents" / "skills" / "data-access" / "scripts"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(DATA_SCRIPTS))
sys.dont_write_bytecode = True

TZ_CST = timezone(timedelta(hours=8))
UNIVERSE_RE = re.compile(r"^(sh\.(?:60|68)|sz\.(?:00|30))\d{4}$")


def now_cst() -> str:
    return datetime.now(TZ_CST).isoformat(timespec="seconds")


def atomic_write(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
    data = json.dumps(payload, ensure_ascii=False, indent=1, default=str).encode("utf-8")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def num(v: Any) -> float | None:
    if v is None:
        return None
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        f = float(v)
        return f if math.isfinite(f) else None
    s = str(v).strip()
    if s in ("", "-", "--", "None", "null", "nan", "NaN"):
        return None
    try:
        f = float(s)
    except ValueError:
        return None
    return f if math.isfinite(f) else None


def iso(v: Any) -> str:
    s = str(v or "")[:10]
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return s
    if re.fullmatch(r"\d{8}", s):
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return s


def redact(text: Any) -> str:
    try:
        from common import redact_text
        return redact_text(str(text))
    except Exception:
        return str(text)


def load_jsonl(path: Path) -> list[dict]:
    out: list[dict] = []
    if not path.is_file():
        return out
    good: list[str] = []
    dirty = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
            if isinstance(rec, dict):
                out.append(rec)
                good.append(line)
            else:
                dirty = True
        except json.JSONDecodeError:
            dirty = True
    if dirty:
        path.write_text("\n".join(good) + ("\n" if good else ""), encoding="utf-8")
    return out


def append_jsonl(path: Path, rec: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and path.stat().st_size > 0:
        with path.open("rb") as f:
            f.seek(-1, os.SEEK_END)
            if f.read(1) != b"\n":
                with path.open("a", encoding="utf-8") as af:
                    af.write("\n")
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
        f.flush()


def _bs_code(code: str) -> str:
    return ("sh." if code.startswith(("60", "68")) else "sz.") + code


# ------------------------------------------------------------------ calendar
def task_calendar(task: dict) -> dict:
    from sources.baostock_src import _rs_rows, bs_session
    from sources._http import capture, record_raw

    args = task.get("args") or {}
    start = str(args.get("start") or task.get("date") or "")
    end = str(args.get("end") or start)
    out_dir = task.get("out_dir")
    with capture(out_dir, "baostock", "query_trade_dates") as cap:
        with bs_session() as b:
            rows = _rs_rows(b.query_trade_dates(start_date=start, end_date=end))
        raw_ref = record_raw(
            json.dumps(rows, ensure_ascii=False).encode("utf-8"),
            "json",
            "baostock://query_trade_dates",
            kind="extracted",
        ) or cap.last_raw_ref
    return {
        "ok": True,
        "status": "ok",
        "source": "baostock",
        "endpoint": "query_trade_dates",
        "fetched_at": now_cst(),
        "raw_ref": raw_ref,
        "rows": rows,
    }


# ------------------------------------------------------------------ daily
def _load_valid_daily_records(path: Path, day: str) -> dict[str, dict]:
    """只接受 rows_raw 含目标日记录的 JSONL 行；丢弃旧版空记录并重写文件。"""
    out: dict[str, dict] = {}
    if not path.is_file():
        return out
    kept: list[str] = []
    dirty = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            dirty = True
            continue
        if not isinstance(rec, dict) or not rec.get("code"):
            dirty = True
            continue
        rows = rec.get("rows_raw")
        if not isinstance(rows, list) or not any(str(r.get("date")) == day for r in rows if isinstance(r, dict)):
            dirty = True
            continue
        kept.append(line)
        out[str(rec["code"])] = rec
    if dirty:
        if kept:
            _atomic_write_lines(path, kept)
        else:
            try:
                path.unlink()
            except FileNotFoundError:
                pass
    return out


def _atomic_write_lines(path: Path, lines: list[str]) -> None:
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
    data = ("\n".join(lines) + ("\n" if lines else "")).encode("utf-8")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def task_daily(task: dict) -> dict:
    from sources.baostock_src import _rs_rows, bs_session
    from sources._http import capture, record_raw

    args = task.get("args") or {}
    day = str(task.get("date") or args.get("date") or "")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        raise ValueError("daily 任务需要 YYYY-MM-DD 日期")
    force = bool(args.get("force"))
    known_codes = {str(c).strip() for c in (args.get("known_codes") or []) if str(c).strip()}
    work_dir = Path(str(task.get("work_dir") or "."))
    work_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(work_dir, 0o700)
    except OSError:
        pass
    day_dir = work_dir / "daily" / day
    day_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    uni_path = day_dir / "universe.json"
    basics_path = day_dir / "basics.json"
    pending_path = work_dir / "basics_pending.json"
    jsonl_path = day_dir / "baostock_daily.jsonl"
    out_dir = task.get("out_dir")
    if force:
        # 只清理日K续跑缓存；universe/basics 是已验证缓存，不因 --force 丢失
        try:
            jsonl_path.unlink()
        except FileNotFoundError:
            pass

    # 1) universe
    if uni_path.is_file():
        uni_doc = json.loads(uni_path.read_text(encoding="utf-8"))
        universe = uni_doc.get("rows") or []
        uni_raw = uni_doc.get("raw_ref")
    else:
        with capture(out_dir, "baostock", "query_all_stock") as cap:
            with bs_session() as b:
                raw_rows = _rs_rows(b.query_all_stock(day=day))
            uni_raw = record_raw(
                json.dumps(raw_rows, ensure_ascii=False).encode("utf-8"),
                "json",
                f"baostock://query_all_stock/{day}",
                kind="extracted",
            ) or cap.last_raw_ref
        universe = []
        for r in raw_rows:
            c = str(r.get("code") or "")
            if not UNIVERSE_RE.match(c):
                continue
            prefix, digits = c.split(".")
            universe.append({
                "code": digits,
                "market": prefix.upper(),
                "name": r.get("code_name") or "",
                "trade_status": r.get("tradeStatus"),
            })
        universe.sort(key=lambda x: (x["market"], x["code"]))
        atomic_write(uni_path, {"date": day, "source": "baostock", "fetched_at": now_cst(), "raw_ref": uni_raw, "rows": universe})
    universe_names = {str(u.get("code") or ""): str(u.get("name") or "") for u in universe}

    # 2) basics for newly listed / unknown codes（成功才缓存；失败记录 basic_errors 不静默吞掉）
    basics: dict[str, dict] = {}
    if basics_path.is_file():
        try:
            basics = json.loads(basics_path.read_text(encoding="utf-8"))
        except Exception:
            basics = {}
    pending_basics: dict[str, dict] = {}
    if pending_path.is_file():
        try:
            loaded = json.loads(pending_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                pending_basics = loaded
        except Exception:
            pending_basics = {}
    universe_codes = {u["code"] for u in universe}
    # 新代码(未在库中)或之前 basic 失败的代码都重试；不因失败阻塞其他股票
    need_basic = sorted(
        c for c in universe_codes
        if c not in basics and (c not in known_codes or c in pending_basics)
    )
    basic_errors: list[dict] = []
    if need_basic:
        try:
            with capture(out_dir, "baostock", "query_stock_basic") as cap:
                with bs_session() as b:
                    for code in need_basic:
                        last_err: Exception | None = None
                        for attempt in range(1, 3):
                            try:
                                rows = _rs_rows(b.query_stock_basic(code=_bs_code(code)))
                                if rows:
                                    basics[code] = {**rows[0], "fetched_at": now_cst()}
                                    pending_basics.pop(code, None)
                                    last_err = None
                                    break
                                last_err = RuntimeError("query_stock_basic 返回空")
                            except Exception as e:  # noqa: BLE001
                                last_err = e
                            time.sleep(min(1.0 * attempt, 2.0))
                        if last_err is not None:
                            err_text = redact(f"{type(last_err).__name__}: {last_err}")[:400]
                            basic_errors.append({
                                "code": code, "kind": "basic",
                                "error": err_text,
                                "at": now_cst(),
                            })
                            pending_basics[code] = {"error": err_text, "at": now_cst()}
                record_raw(
                    json.dumps(basics, ensure_ascii=False).encode("utf-8"),
                    "json",
                    "baostock://query_stock_basic",
                    kind="extracted",
                )
        finally:
            atomic_write(basics_path, basics)
            atomic_write(pending_path, pending_basics)

    # 3) daily raw + hfq, reusable session + resumable JSONL（只认含目标日记录的有效行）
    existing = _load_valid_daily_records(jsonl_path, day)
    codes = sorted(u["code"] for u in universe)
    pending = [c for c in codes if c not in existing]
    raw_fields = "date,code,open,high,low,close,preclose,volume,amount,turn,tradestatus,pctChg,isST,peTTM,pbMRQ,psTTM,pcfNcfTTM"
    hfq_fields = "date,close"
    num_fields = ("open", "high", "low", "close", "preclose", "volume", "amount", "turn",
                  "pctChg", "peTTM", "pbMRQ", "psTTM", "pcfNcfTTM")
    errors: list[dict] = []
    hfq_start = (date.fromisoformat(day) - timedelta(days=14)).isoformat()
    sess_cm = None
    b = None
    try:
        for idx, code in enumerate(pending, 1):
            last_err: Exception | None = None
            for attempt in range(1, 4):
                try:
                    if b is None:
                        sess_cm = bs_session()
                        b = sess_cm.__enter__()
                    bc = _bs_code(code)
                    raw_rows = _rs_rows(b.query_history_k_data_plus(
                        bc, raw_fields, start_date=day, end_date=day,
                        frequency="d", adjustflag="3"))
                    hfq_rows = _rs_rows(b.query_history_k_data_plus(
                        bc, hfq_fields, start_date=hfq_start, end_date=day,
                        frequency="d", adjustflag="1"))
                    parsed_raw = []
                    for r in raw_rows:
                        d = str(r.get("date"))
                        if d != day:
                            continue
                        pr = {"date": d}
                        for k in num_fields:
                            pr[k] = num(r.get(k))
                        pr["tradestatus"] = str(r.get("tradestatus") or "")
                        pr["isST"] = str(r.get("isST") or "")
                        parsed_raw.append(pr)
                    if not parsed_raw:
                        raise RuntimeError(f"baostock 未返回 {day} 的日K记录")
                    parsed_hfq = []
                    for r in hfq_rows:
                        d = str(r.get("date"))
                        if d and d <= day:
                            parsed_hfq.append({"date": d, "close": num(r.get("close"))})
                    basic = basics.get(code)
                    rec = {
                        "code": code,
                        "market": "SH" if code.startswith(("60", "68")) else "SZ",
                        "name": universe_names.get(code, "") or (basic or {}).get("code_name") or "",
                        "list_date": (basic or {}).get("ipoDate") or None,
                        "basic_missing": code not in basics,
                        "rows_raw": parsed_raw,
                        "rows_hfq": parsed_hfq,
                        "basics": basic,
                        "fetched_at": now_cst(),
                    }
                    append_jsonl(jsonl_path, rec)
                    existing[code] = rec
                    last_err = None
                    break
                except Exception as e:  # noqa: BLE001
                    last_err = e
                    try:
                        if sess_cm is not None:
                            sess_cm.__exit__(type(e), e, e.__traceback__)
                    except Exception:
                        pass
                    sess_cm, b = None, None
                    time.sleep(min(2.0 * attempt, 6.0))
            if last_err is not None:
                errors.append({"code": code, "kind": "daily", "error": redact(f"{type(last_err).__name__}: {last_err}")[:400], "at": now_cst()})
            if idx % 200 == 0:
                print(f"[daily_fetch] {idx}/{len(pending)} errors={len(errors)}", file=sys.stderr, flush=True)
    finally:
        try:
            if sess_cm is not None:
                sess_cm.__exit__(None, None, None)
        except Exception:
            pass
    # basic 失败不阻塞全市场日K写入：只记录 basic_errors/gap，状态由日K结果决定
    fetched_count = sum(1 for c in codes if c in existing)
    status = "ok" if not errors else ("partial" if fetched_count else "failed")
    return {
        "ok": not errors,
        "status": status,
        "source": "baostock",
        "endpoint": "query_history_k_data_plus",
        "fetched_at": now_cst(),
        "raw_ref": str(jsonl_path),
        "records_path": str(jsonl_path),
        "universe_path": str(uni_path),
        "basics_path": str(basics_path),
        "universe_count": len(codes),
        "fetched_count": fetched_count,
        "errors": errors[:50],
        "basic_errors": basic_errors[:50],
        "basics_pending_count": len(pending_basics),
    }


# ------------------------------------------------------------------ pools
def task_pools(task: dict) -> dict:
    if not (os.environ.get("TDX_API_KEY") or os.environ.get("TDX_MCP_API_KEY")):
        return {
            "ok": False,
            "status": "failed",
            "source": "tdx-mcp",
            "error": "缺少环境变量 TDX_API_KEY(或 TDX_MCP_API_KEY)",
            "fetched_at": now_cst(),
        }
    from sources.tdx_mcp import tdx_screener
    from sources._http import capture, record_raw

    day = str(task.get("date") or (task.get("args") or {}).get("date") or "")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        raise ValueError("pools 任务需要 YYYY-MM-DD 日期")
    out_dir = task.get("out_dir")
    result: dict[str, Any] = {"ok": True, "status": "ok", "source": "tdx-mcp", "fetched_at": now_cst(), "pools": {}}
    for key, message in (("zt", "涨停"), ("zb", "炸板"), ("dt", "跌停")):
        try:
            with capture(out_dir, "tdx-mcp", "tdx_screener") as cap:
                res = tdx_screener(message=message, date=day, rang="AG", pageNo=1, pageSize=100)
                raw_ref = record_raw(
                    json.dumps(res, ensure_ascii=False).encode("utf-8"),
                    "json",
                    f"tdx://tdx_wenda_quotes/{message}/{day}",
                    kind="extracted",
                ) or cap.last_raw_ref
            result["pools"][key] = {
                "rows": res.get("rows") or [],
                "pagination": res.get("pagination") or {},
                "raw_ref": raw_ref,
                "fetched_at": now_cst(),
            }
        except Exception as e:  # noqa: BLE001
            result["ok"] = False
            result["status"] = "partial" if result["pools"] else "failed"
            result["error"] = redact(f"{type(e).__name__}: {e}")[:500]
            break
    return result


# ------------------------------------------------------------------ index / fund
def _frame_rows(df: Any) -> list[dict]:
    rows: list[dict] = []
    if df is None:
        return rows
    try:
        records = df.to_dict("records")
    except Exception:
        return rows
    for r in records:
        if not isinstance(r, dict):
            continue
        d = iso(r.get("date"))
        if not d:
            continue
        rows.append({
            "date": d,
            "open": num(r.get("open")),
            "high": num(r.get("high")),
            "low": num(r.get("low")),
            "close": num(r.get("close")),
            "volume": num(r.get("volume")),
            "amount": num(r.get("amount")),
            "turnover_rate_pct": num(r.get("turnover_rate_pct")),
        })
    rows.sort(key=lambda x: x["date"])
    return rows


def _kline_endpoints(prefer: str):
    from sources.astock_defaults import ths_kline
    from sources.astock_ported import tencent_kline
    tx = ("tx_kline", "tencent", tencent_kline)
    ths = ("ths_kline", "ths", ths_kline)
    if prefer == "ths":
        try:
            from sources.astock_defaults import index_daily
        except ImportError:
            return [ths]
        # 北证50(899050) 同花顺无行情时用中证官网官方指数日线兜底(已登记端点 index_daily)
        return [ths, ("index_daily", "csindex", index_daily)]
    return [tx, ths]


def _fetch_one_kline(symbol: str, start: str, end: str, prefer: str, out_dir: str | None, target_date: str | None = None):
    from sources._http import capture, record_raw

    attempts: list[dict] = []
    for endpoint, source, fn in _kline_endpoints(prefer):
        try:
            with capture(out_dir, source, endpoint) as cap:
                if endpoint == "tx_kline":
                    df = fn(symbol, period="day", adjust="", start=start, end=end, count=640)
                elif endpoint == "index_daily":
                    # 中证官方接口在较长区间下会少返回近端日期；用目标日前 7 天的小窗口取（含前一交易日）
                    from datetime import date as _date, timedelta as _timedelta
                    narrow = (date.fromisoformat(target_date) - _timedelta(days=7)).isoformat() if target_date else start
                    df = fn(symbol[-6:], start=narrow, end=end)
                else:
                    df = fn(symbol, period="day", adjust="", start=start, end=end)
                rows = _frame_rows(df)
                raw_ref = record_raw(
                    json.dumps(rows, ensure_ascii=False).encode("utf-8"),
                    "json",
                    f"{endpoint}://{symbol}",
                    kind="extracted",
                ) or cap.last_raw_ref
            if not rows:
                attempts.append({"endpoint": endpoint, "error": "返回 0 行"})
                continue
            if target_date and not any(r.get("date") == target_date for r in rows):
                attempts.append({"endpoint": endpoint, "error": f"返回非空但缺少目标日 {target_date}"})
                continue
            return {
                "ok": True,
                "rows": rows,
                "source_id": endpoint,
                "source": source,
                "endpoint": endpoint,
                "raw_ref": raw_ref,
                "fetched_at": now_cst(),
                "attempts": attempts,
            }
        except Exception as e:  # noqa: BLE001
            attempts.append({"endpoint": endpoint, "error": redact(f"{type(e).__name__}: {e}")[:300]})
            msg = str(e)
            if any(x in msg for x in ("403", "429", "503", "封禁")):
                break
    return {"ok": False, "attempts": attempts}


def task_index(task: dict) -> dict:
    args = task.get("args") or {}
    day = iso(task.get("date") or args.get("date"))
    start = iso(args.get("start") or (date.fromisoformat(day) - timedelta(days=14)).isoformat())
    end = iso(args.get("end") or day)
    indices = args.get("indices") or []
    out_dir = task.get("out_dir")
    results: list[dict] = []
    missing: list[dict] = []
    for spec in indices:
        code = str(spec.get("code") or "")
        market = str(spec.get("market") or "").upper()
        name = str(spec.get("name") or "")
        symbol = str(spec.get("prefix") or "")
        prefer = str(spec.get("prefer") or "tx")
        if not symbol:
            symbol = f"{market.lower()}{code}"
        got = _fetch_one_kline(symbol, start, end, prefer, out_dir, target_date=day)
        if got.get("ok"):
            results.append({
                "code": code, "market": market, "name": name,
                "source_id": got["source_id"], "source": got["source"], "endpoint": got["endpoint"],
                "raw_ref": got["raw_ref"], "fetched_at": got["fetched_at"],
                "rows": got["rows"], "attempts": got["attempts"],
            })
        else:
            missing.append({"code": code, "market": market, "name": name, "attempts": got["attempts"]})
    status = "ok" if not missing else ("partial" if results else "failed")
    return {
        "ok": bool(results),
        "status": status,
        "source": "tencent+ths",
        "fetched_at": now_cst(),
        "results": results,
        "missing": missing,
    }


def task_fund(task: dict) -> dict:
    args = task.get("args") or {}
    day = iso(task.get("date") or args.get("date"))
    start = iso(args.get("start") or (date.fromisoformat(day) - timedelta(days=14)).isoformat())
    end = iso(args.get("end") or day)
    pairs = args.get("pairs") or []
    out_dir = task.get("out_dir")
    results: list[dict] = []
    missing: list[dict] = []
    for spec in pairs:
        code = str(spec.get("code") or "")
        adjustment = str(spec.get("adjustment") or "none")
        market = str(spec.get("market") or ("SH" if code.startswith("5") else "SZ")).upper()
        symbol = str(spec.get("prefix") or f"{market.lower()}{code}")
        adj_arg = "" if adjustment == "none" else adjustment
        attempts: list[dict] = []
        done = False
        for endpoint, source, fn in _kline_endpoints("tx"):
            try:
                from sources._http import capture, record_raw
                with capture(out_dir, source, endpoint) as cap:
                    if endpoint == "tx_kline":
                        df = fn(symbol, period="day", adjust=adj_arg, start=start, end=end, count=640)
                    else:
                        df = fn(symbol, period="day", adjust=adj_arg, start=start, end=end)
                    rows = _frame_rows(df)
                    if endpoint == "tx_kline":
                        # 腾讯 ETF/LOF 成交量单位是手；统一换算为份。
                        for r in rows:
                            if r.get("volume") is not None:
                                r["volume"] = r["volume"] * 100.0
                    raw_ref = record_raw(
                        json.dumps(rows, ensure_ascii=False).encode("utf-8"),
                        "json",
                        f"{endpoint}://{symbol}",
                        kind="extracted",
                    ) or cap.last_raw_ref
                if not rows:
                    attempts.append({"endpoint": endpoint, "error": "返回 0 行"})
                    continue
                if not any(r.get("date") == day for r in rows):
                    attempts.append({"endpoint": endpoint, "error": f"返回非空但缺少目标日 {day}"})
                    continue
                results.append({
                    "code": code, "market": market, "adjustment": adjustment,
                    "name": spec.get("name"),
                    "source_id": endpoint, "source": source, "endpoint": endpoint,
                    "raw_ref": raw_ref, "fetched_at": now_cst(),
                    "rows": rows, "attempts": attempts,
                })
                done = True
                break
            except Exception as e:  # noqa: BLE001
                attempts.append({"endpoint": endpoint, "error": redact(f"{type(e).__name__}: {e}")[:300]})
                msg = str(e)
                if any(x in msg for x in ("403", "429", "503", "封禁")):
                    break
        if not done:
            missing.append({"code": code, "market": market, "adjustment": adjustment, "attempts": attempts})
    status = "ok" if not missing else ("partial" if results else "failed")
    return {
        "ok": bool(results),
        "status": status,
        "source": "tencent+ths",
        "fetched_at": now_cst(),
        "results": results,
        "missing": missing,
    }


# ------------------------------------------------------------------ lhb
LHB_SPECS = {
    "events": ("RPT_DAILYBILLBOARD_DETAILSNEW", "eastmoney_lhb_events", "BILLBOARD_NET_AMT,TRADE_ID", "-1,1"),
    "seats_buy": ("RPT_BILLBOARD_DAILYDETAILSBUY", "eastmoney_lhb_seats", "TRADE_ID,BUY", "1,-1"),
    "seats_sell": ("RPT_BILLBOARD_DAILYDETAILSSELL", "eastmoney_lhb_seats", "TRADE_ID,SELL", "1,-1"),
    "institution": ("RPT_ORGANIZATION_TRADE_DETAILS", "eastmoney_lhb_institution", "TRADE_DATE", "-1"),
}


def _stop_error(msg: str) -> bool:
    return any(x in msg for x in ("403", "429", "503", "封禁", "Too Many Requests", "Forbidden"))


def _fetch_em_pages(report: str, source: str, filter_str: str, sort_cols: str, sort_types: str,
                    out_dir: str | None, page_size: int = 500, max_pages: int = 30) -> tuple[list[dict], list[str]]:
    from sources import eastmoney as em
    from sources._http import capture

    rows: list[dict] = []
    pages: list[str] = []
    for page in range(1, max_pages + 1):
        data = None
        last_err: Exception | None = None
        for attempt in range(1, 4):
            try:
                with capture(out_dir, source, report) as cap:
                    data = em.eastmoney_datacenter(
                        report, filter_str=filter_str, page_size=page_size,
                        sort_columns=sort_cols, sort_types=sort_types, page=page)
                    ref = cap.last_raw_ref
                break
            except Exception as e:  # noqa: BLE001
                last_err = e
                if _stop_error(str(e)):
                    break
                time.sleep(1.5 * attempt)
        if data is None:
            raise RuntimeError(f"{report} page {page} failed: {redact(repr(last_err))[:300]}")
        raw_ref = ref or ""
        pages.append(raw_ref)
        rows.extend({**r, "_raw": raw_ref} for r in data)
        if len(data) < page_size:
            break
    else:
        raise RuntimeError(f"{report} exceeded {max_pages} pages")
    return rows, pages


def task_lhb(task: dict) -> dict:
    args = task.get("args") or {}
    day = iso(task.get("date") or args.get("date"))
    out_dir = task.get("out_dir")
    docs: dict[str, Any] = {}
    for name, (report, source, sort_cols, sort_types) in LHB_SPECS.items():
        try:
            rows, pages = _fetch_em_pages(
                report, source, f"(TRADE_DATE>='{day}')(TRADE_DATE<='{day}')",
                sort_cols, sort_types, out_dir)
            docs[name] = {"rows": rows, "pages": pages, "fetched_at": now_cst(), "report": report}
        except Exception as e:  # noqa: BLE001
            return {
                "ok": False,
                "status": "failed",
                "source": "eastmoney",
                "fetched_at": now_cst(),
                "error": redact(f"{type(e).__name__}: {e}")[:500],
                "documents": docs,
            }
    return {
        "ok": True,
        "status": "ok",
        "source": "eastmoney",
        "fetched_at": now_cst(),
        "documents": docs,
    }


# ------------------------------------------------------------------ ref
def task_ref(task: dict) -> dict:
    from sources import eastmoney as em
    from sources._http import capture, record_raw

    args = task.get("args") or {}
    day = iso(task.get("date") or args.get("date"))
    compact = day.replace("-", "")
    out_dir = task.get("out_dir")
    pools: dict[str, Any] = {}
    errors: list[dict] = []
    for key, endpoint, fn in (
        ("zt", "em_zt_pool", em.em_zt_pool),
        ("zb", "em_zb_pool", em.em_zb_pool),
        ("dt", "em_dt_pool", em.em_dt_pool),
    ):
        try:
            with capture(out_dir, "eastmoney", endpoint) as cap:
                rows = fn(compact)
                raw_ref = record_raw(
                    json.dumps(rows, ensure_ascii=False).encode("utf-8"),
                    "json",
                    f"eastmoney://{endpoint}/{compact}",
                    kind="extracted",
                ) or cap.last_raw_ref
            pools[key] = {"rows": rows or [], "raw_ref": raw_ref, "fetched_at": now_cst(), "endpoint": endpoint}
        except Exception as e:  # noqa: BLE001
            errors.append({"pool": key, "endpoint": endpoint, "error": redact(f"{type(e).__name__}: {e}")[:300]})
            if _stop_error(str(e)):
                break
    status = "ok" if not errors else ("partial" if pools else "failed")
    return {
        "ok": bool(pools),
        "status": status,
        "source": "eastmoney",
        "fetched_at": now_cst(),
        "pools": pools,
        "errors": errors,
        "eastmoney_daily": {"status": "unavailable", "reason": "endpoint_not_registered"},
    }


# ------------------------------------------------------------------ minute
def task_minute(task: dict) -> dict:
    """全市场 1 分钟线（同花顺 ths_kline m1，ST 回退腾讯 tx_kline m1）：并发取数，流式写 gzip JSONL。

    - 全局限速（默认 0.12s/请求，ASTOCK_MINUTE_MIN_INTERVAL_SEC）避免 10jqka quota 端点 429；
      429/5xx 时全局冷却 + 指数退避重试（最多 4 次），不因单只失败中止整批。
    - 同花顺 fuyao 端点不返回 ST/风险警示股：回退腾讯 m1（近 ~320 根、当日完整；量按手×100 近似，
      amount 按 close×volume 估算，source_id='tx_kline_approx'）；目标日不足 200 根视为缺失不写半日。
    - 不落原始 HTTP 响应（5200+ 只/日会膨胀到 GB 级）；缺失代码写 missing 样本，由阶段层记 gap。
    """
    import gzip
    import threading
    from concurrent.futures import ThreadPoolExecutor, as_completed
    from sources.astock_defaults import ths_kline
    from sources.astock_ported import tencent_kline

    args = task.get("args") or {}
    day = iso(task.get("date") or args.get("date"))
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        raise ValueError("minute 任务需要 YYYY-MM-DD 日期")
    specs = args.get("codes") or []
    try:
        workers = int(args.get("workers") or 4)
    except (TypeError, ValueError):
        workers = 4
    workers = max(1, min(8, workers))
    raw_interval = args.get("min_interval_sec")
    if raw_interval is None:
        raw_interval = os.environ.get("ASTOCK_MINUTE_MIN_INTERVAL_SEC", "0.12")
    try:
        min_interval = float(raw_interval)
    except (TypeError, ValueError):
        min_interval = 0.12
    min_interval = max(0.0, min(2.0, min_interval))
    work_dir = Path(str(task.get("work_dir") or "."))
    out_dir = work_dir / "minute"
    out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    out_file = out_dir / f"minute-m1-{day}.jsonl.gz"
    tmp_file = out_dir / f".minute-m1-{day}.{os.getpid()}.tmp"
    fetched_at = now_cst()

    rate_lock = threading.Lock()
    rate_state = {"next": 0.0, "cooldown": 0.0}

    def wait_slot() -> None:
        while True:
            with rate_lock:
                now = time.monotonic()
                target = max(rate_state["next"], rate_state["cooldown"])
                if now >= target:
                    rate_state["next"] = now + min_interval
                    return
                wait = target - now
            time.sleep(min(0.5, max(0.01, wait)))

    def cool_down(sec: float) -> None:
        with rate_lock:
            rate_state["cooldown"] = max(rate_state["cooldown"], time.monotonic() + sec)

    def fetch_one(spec: Any) -> tuple[str, str, list[dict], str | None]:
        if isinstance(spec, dict):
            code = str(spec.get("code") or "").strip()
            market = str(spec.get("market") or "").strip().upper()
        else:
            code = str(spec).strip()
            market = ""
        digits = re.sub(r"\D", "", code)[-6:]
        if len(digits) != 6:
            return digits, market, [], "非法代码"
        if market not in ("SH", "SZ"):
            market = "SH" if digits.startswith(("6", "9")) else "SZ"
        last_err: str | None = None
        for attempt in range(1, 5):
            wait_slot()
            try:
                df = ths_kline(digits, period="m1", start=day, end=day)
                recs = df.to_dict("records") if hasattr(df, "to_dict") else list(df)
                bars = normalize_for(digits, recs, market, "ths_kline")
                if not bars:
                    raise ValueError(f"同花顺没有 {digits} 在 {day} 的 m1 目标日分钟线")
                return digits, market, bars, None
            except ValueError as e:
                msg = str(e)
                if "同花顺没有" in msg or "m1 目标日分钟线" in msg:
                    # 同花顺对 ST/风险警示股无数据：回退腾讯 m1（只覆盖近 ~1 个交易日完整日）
                    try:
                        wait_slot()
                        symbol = f"{market.lower()}{digits}"
                        tdf = tencent_kline(symbol, period="m1", count=320)
                        trecs = tdf.to_dict("records") if hasattr(tdf, "to_dict") else list(tdf)
                        got_codes = {str(r.get("code") or "").lower() for r in trecs if r.get("code")}
                        if got_codes and symbol not in got_codes:
                            raise ValueError(f"腾讯返回代码 {sorted(got_codes)} 与请求 {symbol} 不一致")
                        tb = normalize_for(digits, trecs, market, "tx_kline_approx")
                        if len(tb) >= 200:
                            return digits, market, tb, None
                        last_err = f"同花顺无数据; 腾讯 m1 {day} 仅 {len(tb)} 根(<200)"
                    except Exception as te2:  # noqa: BLE001
                        last_err = f"同花顺无数据; 腾讯 m1 失败: {type(te2).__name__}: {te2}"
                    break
                last_err = f"{type(e).__name__}: {e}"
                break
            except Exception as e:  # noqa: BLE001
                last_err = f"{type(e).__name__}: {e}"
                emsg = str(e)
                if any(x in emsg for x in ("429", "Too Many Requests", "限流")):
                    cool_down(min(60.0, 8.0 * attempt))
                    time.sleep(min(8.0, 2.0 * attempt))
                    continue
                if any(x in emsg for x in ("403", "503", "Forbidden", "封禁")):
                    cool_down(min(30.0, 4.0 * attempt))
                    time.sleep(min(8.0, 2.0 * attempt))
                    continue
                time.sleep(min(4.0, 0.8 * attempt))
        return digits, market, [], redact(str(last_err or "unknown"))[:200]

    def normalize_for(digits: str, recs: list[dict], market: str, source_id: str) -> list[dict]:
        bars: list[dict] = []
        for r in recs:
            raw_ts = str(r.get("datetime") or "").strip()
            if len(raw_ts) < 16 or raw_ts[:10] != day:
                continue
            ts = raw_ts[:16] + ":00" if len(raw_ts) == 16 else raw_ts[:19]
            o, hi, lo, c = (num(r.get(k)) for k in ("open", "high", "low", "close"))
            if o is None or hi is None or lo is None or c is None:
                continue
            if source_id == "tx_kline_approx":
                v = num(r.get("volume"))
                if v is None:
                    continue
                vol = int(round(v * 100))
                amt = round(c * vol, 2)
            else:
                v, a = num(r.get("volume")), num(r.get("amount"))
                if v is None or a is None:
                    continue
                vol = int(round(v))
                amt = a
            bars.append({
                "code": digits, "market": market, "trade_date": day, "timestamp": ts,
                "open": o, "high": hi, "low": lo, "close": c,
                "volume": vol, "amount": amt, "source_id": source_id,
            })
        return bars

    codes_requested = len(specs)
    fetched = 0
    rows_total = 0
    missing: list[dict] = []
    try:
        with gzip.open(tmp_file, "wt", encoding="utf-8", compresslevel=3) as gz:
            with ThreadPoolExecutor(max_workers=workers) as ex:
                futs = [ex.submit(fetch_one, s) for s in specs]
                for fut in as_completed(futs):
                    digits, market, bars, err = fut.result()
                    if err is not None:
                        missing.append({"code": digits, "error": err})
                        continue
                    fetched += 1
                    for b in bars:
                        gz.write(json.dumps(b, ensure_ascii=False, separators=(",", ":")) + "\n")
                    rows_total += len(bars)
        if rows_total <= 0:
            raise RuntimeError("所有代码均未取到分钟线")
        os.replace(tmp_file, out_file)
    finally:
        try:
            if tmp_file.exists():
                tmp_file.unlink()
        except OSError:
            pass
    status = "ok" if not missing else ("partial" if fetched else "failed")
    return {
        "ok": fetched > 0,
        "status": status,
        "source": "ths_kline+tx_kline_approx",
        "endpoint": "ths_kline",
        "fetched_at": fetched_at,
        "date": day,
        "m1_file": str(out_file),
        "codes_requested": codes_requested,
        "codes_fetched": fetched,
        "codes_missing": len(missing),
        "rows": rows_total,
        "workers": workers,
        "min_interval_sec": min_interval,
        "missing": missing[:100],
    }


TASKS = {
    "calendar": task_calendar,
    "daily": task_daily,
    "pools": task_pools,
    "index": task_index,
    "fund": task_fund,
    "minute": task_minute,
    "lhb": task_lhb,
    "ref": task_ref,
}


def main() -> None:
    p = argparse.ArgumentParser(description="daily_update fetch helper (registered sources only)")
    p.add_argument("--task", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    out_path = Path(a.out)
    try:
        task = json.loads(Path(a.task).read_text(encoding="utf-8"))
        if not isinstance(task, dict):
            raise ValueError("task 不是 JSON 对象")
        name = str(task.get("task") or "")
        fn = TASKS.get(name)
        if fn is None:
            raise ValueError(f"未知 task: {name}")
        res = fn(task)
        if not isinstance(res, dict):
            res = {"ok": False, "status": "failed", "error": "helper 返回非对象"}
    except Exception as e:  # noqa: BLE001
        res = {
            "ok": False,
            "status": "failed",
            "fetched_at": now_cst(),
            "error": redact(f"{type(e).__name__}: {e}")[:500],
        }
    atomic_write(out_path, res)


if __name__ == "__main__":
    main()
