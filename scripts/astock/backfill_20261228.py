#!/usr/bin/env python3
"""Backfill astock.db to 2026-12-28 (trading dates 2026-12-25, 2026-12-28).

Sources (registered data-access sources only):
  - trading calendar / daily K / stock basics: baostock (primary; reused login session)
  - LHB events / seats / institution: eastmoney datacenter (existing source functions)
  - cross-check only: TDX daily package (not used as primary)
  - three pools (2026-12-28): real TDX wenda rows from `.local/tdx-mcp-test2/raw/extracted_*.json`
    (canonical TDX caliber; zt 53 / zb 22 / dt 59 after dropping BJ 920974); this script never
    reads or writes any TDX key, and does not use eastmoney data as a substitute for the pools

Archive (raw/extracted, resumable, incl. tdx_pools copy): .local/history/astock_backfill_20261228/
Database: <projects>/../data/astock/astock.db (DuckDB 2.x; 相对仓库根 ../../data/astock/astock.db)
Backup before first write: <db>.bak-20261228-prebackfill

Usage:
  # Requires a DuckDB 2.x Python package (e.g. duckdb 2.0.1) importable by the interpreter.
  # If duckdb lives outside the default environment, expose it via PYTHONPATH.
  .venv/bin/python scripts/astock/backfill_20261228.py fetch
  # Maintenance window protocol: stop runtime & wait for exit first, then write/verify:
  #   systemctl stop <ashare-review-workbench service> && systemctl is-active <ashare-review-workbench service>
  #   .venv/bin/python scripts/astock/backfill_20261228.py write   # acquires persistent maintenance lock
  #   .venv/bin/python scripts/astock/backfill_20261228.py verify
  #   systemctl start <ashare-review-workbench service>  # check /health afterwards
  # Manual lock helpers: scripts/astock/maintenance_lock.py status|acquire|release
  .venv/bin/python scripts/astock/backfill_20261228.py write
  .venv/bin/python scripts/astock/backfill_20261228.py verify
  .venv/bin/python scripts/astock/backfill_20261228.py all
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import sys
import time
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
SCRIPTS_DIR = REPO_ROOT / ".agents" / "skills" / "data-access" / "scripts"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SCRIPTS_DIR))
sys.dont_write_bytecode = True

TZ_CST = timezone(timedelta(hours=8))
TARGET_DATES = ["2026-12-25", "2026-12-28"]
# 相对仓库推导：projects 同级的 data 目录（../../data/astock/astock.db），不写死机器路径
DEFAULT_DB = (REPO_ROOT.parents[1] / "data" / "astock" / "astock.db").resolve()
DEFAULT_ARCHIVE = REPO_ROOT / ".local" / "history" / "astock_backfill_20261228"
BACKUP_SUFFIX = ".bak-20261228-prebackfill"

UNIVERSE_RE = re.compile(r"^(sh\.(?:60|68)|sz\.(?:00|30))\d{4}$")
A_SHARE_CODE_PREFIXES = ("00", "30", "60", "68", "43", "83", "87", "88", "92")
AUCTION_FIELDS = [
    "open_auction_price", "open_auction_volume", "open_auction_amount",
    "close_auction_price", "close_auction_volume", "close_auction_amount",
    "auction_volume_ratio", "auction_amount_ratio",
]
DAILY_COLUMNS = [
    "code", "market", "trade_date", "name", "board_type", "list_date", "delist_date",
    "is_st", "is_suspended", "price_carried_forward", "pre_close", "open", "high", "low",
    "close", "change", "pct_chg", "amplitude", "avg_price", "limit_up_price",
    "limit_down_price", "limit_up_flag", "limit_down_flag", "limit_rule", "volume",
    "amount", "volume_ratio_5d", "volume_ratio_source", "turnover_rate", "turnover_rate_free",
    "total_shares", "float_shares", "total_mv", "float_mv", "pe_ttm", "pe_static", "pb",
    "ps_ttm", "pcf_ttm", "open_auction_price", "open_auction_volume", "open_auction_amount",
    "close_auction_price", "close_auction_volume", "close_auction_amount",
    "auction_volume_ratio", "auction_amount_ratio", "auction_derived_from", "auction_flags",
    "adj_factor", "source_id", "field_sources", "derived_from", "batch_id", "fetched_at",
    "missing_reason", "conflict_flag", "conflict_sources",
]
AUCTION_COLUMNS = [
    "code", "market", "trade_date", "open_auction_price", "open_auction_volume",
    "open_auction_amount", "close_auction_price", "close_auction_volume",
    "close_auction_amount", "auction_volume_ratio", "auction_amount_ratio", "source_id",
    "derived_from", "rule_version", "flags", "batch_id", "fetched_at", "missing_reason",
]
LHB_EVENT_COLUMNS = [
    "trade_date", "code", "market", "name", "reason_raw", "reason_norm", "board_type",
    "close", "pct_chg", "turnover_rate", "amount", "float_market_cap", "lhb_buy_amount",
    "lhb_sell_amount", "lhb_net_amount", "lhb_total_amount", "net_ratio", "deal_ratio",
    "explain", "d1_chg", "d2_chg", "d5_chg", "d10_chg", "buy_seat_count", "sell_seat_count",
    "trade_id", "trade_market", "event_key", "source_id", "batch_id", "fetched_at",
    "raw_ref", "missing_reason", "conflict_flag", "conflict_sources",
]
LHB_SEAT_COLUMNS = [
    "trade_date", "code", "market", "name", "reason_raw", "side", "rank", "seat_name",
    "seat_kind", "seat_kind_source", "buy_amount", "sell_amount", "net_amount", "buy_ratio",
    "sell_ratio", "trade_id", "rank_source", "seat_key", "source_id", "batch_id",
    "fetched_at", "raw_ref", "missing_reason",
]
LHB_INST_COLUMNS = [
    "trade_date", "code", "market", "name", "inst_buy_count", "inst_sell_count",
    "inst_buy_amount", "inst_sell_amount", "inst_net_amount", "reason_raw", "source_id",
    "batch_id", "fetched_at", "raw_ref", "missing_reason",
]


def now_cst() -> str:
    return datetime.now(TZ_CST).isoformat(timespec="seconds")


def _duckdb():
    try:
        import duckdb  # noqa: F401
        return duckdb
    except ImportError as e:  # pragma: no cover
        raise SystemExit(
            "duckdb 未安装。请安装 duckdb 2.0.1（或把可用的 duckdb 包加入 PYTHONPATH）后运行: "
            f"{e}"
        )


def _num(v: Any) -> Optional[float]:
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if s in ("", "-", "None", "null"):
        return None
    try:
        x = float(s)
    except ValueError:
        return None
    return x if math.isfinite(x) else None


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, obj: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    os.replace(tmp, path)


def repo_rel(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO_ROOT.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def archive_rel(archive: Path, raw_ref: str) -> str:
    return repo_rel(archive / raw_ref)


def load_jsonl(path: Path) -> dict[str, dict]:
    out: dict[str, dict] = {}
    if not path.is_file():
        return out
    good = []
    dirty = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
            good.append(line)
            if rec.get("code"):
                out[rec["code"]] = rec
        except json.JSONDecodeError:
            dirty = True
    if dirty:
        path.write_text("\n".join(good) + ("\n" if good else ""), encoding="utf-8")
    return out


def append_jsonl(path: Path, rec: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and path.stat().st_size > 0:
        with open(path, "rb") as f:
            f.seek(-1, os.SEEK_END)
            if f.read(1) != b"\n":
                with open(path, "a", encoding="utf-8") as af:
                    af.write("\n")
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        f.flush()


# ---------------- fetch: calendar / universe / daily ----------------
def _bs_client():
    from sources.baostock_src import bs_session
    return bs_session()


def _bs_rows(rs) -> list[dict]:
    from sources.baostock_src import _rs_rows
    return _rs_rows(rs)


def cmd_fetch_daily(args) -> None:
    archive: Path = Path(args.archive)
    archive.mkdir(parents=True, exist_ok=True)
    force = args.force

    cal_path = archive / "calendar_trade_dates.json"
    uni_paths = {d: archive / "universe" / f"{d}.json" for d in TARGET_DATES}
    need_cal = force or not cal_path.is_file()
    need_uni = [d for d in TARGET_DATES if force or not uni_paths[d].is_file()]

    if need_cal or need_uni:
        with _bs_client() as b:
            if need_cal:
                rows = _bs_rows(b.query_trade_dates(start_date="2026-12-01", end_date="2026-12-31"))
                write_json(cal_path, {"source": "baostock", "fetched_at": now_cst(), "rows": rows})
                print(f"[calendar] saved {len(rows)} rows")
            for d in need_uni:
                rows = _bs_rows(b.query_all_stock(day=d))
                picked = []
                for r in rows:
                    c = str(r.get("code") or "")
                    if not UNIVERSE_RE.match(c):
                        continue
                    prefix, digits = c.split(".")
                    picked.append({
                        "code": digits,
                        "market": prefix.upper(),
                        "name": r.get("code_name") or "",
                        "trade_status": r.get("tradeStatus"),
                    })
                picked.sort(key=lambda x: (x["market"], x["code"]))
                write_json(uni_paths[d], {"date": d, "source": "baostock", "fetched_at": now_cst(), "rows": picked})
                print(f"[universe] {d}: {len(picked)}")

    # stock_basic for codes not in existing daily 12-24 (new listings)
    basic_path = archive / "stock_basic.json"
    basics = read_json(basic_path) if basic_path.is_file() else {}
    universe_codes = set()
    for d in TARGET_DATES:
        universe_codes.update(r["code"] for r in read_json(uni_paths[d])["rows"])
    db = _duckdb()
    con = db.connect(str(args.db), read_only=True)
    try:
        known = {r[0] for r in con.execute(
            "SELECT DISTINCT code FROM daily WHERE trade_date <= DATE '2026-12-24'"
        ).fetchall()}
    finally:
        con.close()
    need_basic = sorted(universe_codes - known)
    need_basic = [c for c in need_basic if c not in basics or force]
    if need_basic:
        with _bs_client() as b:
            for c in need_basic:
                rows = _bs_rows(b.query_stock_basic(code=_bs_code(c)))
                if rows:
                    basics[c] = {**rows[0], "fetched_at": now_cst()}
        write_json(basic_path, basics)
        print(f"[stock_basic] fetched {len(need_basic)} new codes: {need_basic}")

    # daily raw + hfq via baostock, one reused session, resumable JSONL
    jsonl = archive / "baostock_daily.jsonl"
    done = load_jsonl(jsonl)
    codes = sorted(universe_codes)
    pending = [c for c in codes if force or c not in done]
    print(f"[daily] universe={len(codes)} already={len(codes) - len(pending)} pending={len(pending)}")
    if not pending:
        return
    raw_fields = "date,code,open,high,low,close,preclose,volume,amount,turn,tradestatus,pctChg,isST,peTTM,pbMRQ,psTTM,pcfNcfTTM"
    hfq_fields = "date,close"
    num_fields = ("open", "high", "low", "close", "preclose", "volume", "amount", "turn",
                  "pctChg", "peTTM", "pbMRQ", "psTTM", "pcfNcfTTM")
    errors: list[dict] = []
    t0 = time.time()
    sess_cm = None
    b = None
    try:
        for idx, code in enumerate(pending, 1):
            last_err = None
            for attempt in range(1, 4):
                try:
                    if b is None:
                        sess_cm = _bs_client()
                        b = sess_cm.__enter__()
                    bc = _bs_code(code)
                    raw_rows = _bs_rows(b.query_history_k_data_plus(
                        bc, raw_fields, start_date=TARGET_DATES[0], end_date=TARGET_DATES[-1],
                        frequency="d", adjustflag="3"))
                    hfq_rows = _bs_rows(b.query_history_k_data_plus(
                        bc, hfq_fields, start_date="2026-12-24", end_date=TARGET_DATES[-1],
                        frequency="d", adjustflag="1"))
                    parsed_raw = []
                    for r in raw_rows:
                        d = str(r.get("date"))
                        if d not in TARGET_DATES:
                            continue
                        rec = {"date": d}
                        for k in num_fields:
                            rec[k] = _num(r.get(k))
                        rec["tradestatus"] = str(r.get("tradestatus") or "")
                        rec["isST"] = str(r.get("isST") or "")
                        parsed_raw.append(rec)
                    parsed_hfq = []
                    for r in hfq_rows:
                        d = str(r.get("date"))
                        parsed_hfq.append({"date": d, "close": _num(r.get("close"))})
                    rec = {"code": code, "rows_raw": parsed_raw, "rows_hfq": parsed_hfq, "fetched_at": now_cst()}
                    append_jsonl(jsonl, rec)
                    done[code] = rec
                    last_err = None
                    break
                except Exception as e:  # noqa: BLE001
                    last_err = e
                    # drop broken session and retry after a short wait
                    try:
                        if sess_cm is not None:
                            sess_cm.__exit__(type(e), e, e.__traceback__)
                    except Exception:
                        pass
                    sess_cm, b = None, None
                    time.sleep(min(2.0 * attempt, 6.0))
            if last_err is not None:
                errors.append({"code": code, "error": repr(last_err), "at": now_cst()})
                print(f"[daily][ERROR] {code}: {last_err!r}", flush=True)
            if idx % 100 == 0 or idx == len(pending):
                el = time.time() - t0
                per = el / idx
                eta = per * (len(pending) - idx)
                print(f"[daily] {idx}/{len(pending)} ({per*1000:.0f} ms/code, eta {eta/60:.1f} min, errors {len(errors)})", flush=True)
    finally:
        try:
            if sess_cm is not None:
                sess_cm.__exit__(None, None, None)
        except Exception:
            pass
    if errors:
        write_json(archive / "daily_fetch_errors.json", {"errors": errors, "at": now_cst()})
    print(f"[daily] done: stored={len(done)} errors={len(errors)}")


def _bs_code(code: str) -> str:
    if code.startswith(("60", "68")):
        return "sh." + code
    return "sz." + code


# ---------------- fetch: LHB ----------------
LHB_SPECS = {
    "events": ("RPT_DAILYBILLBOARD_DETAILSNEW", "eastmoney_lhb_events", "BILLBOARD_NET_AMT,TRADE_ID", "-1,1"),
    "seats_buy": ("RPT_BILLBOARD_DAILYDETAILSBUY", "eastmoney_lhb_seats", "TRADE_ID,BUY", "1,-1"),
    "seats_sell": ("RPT_BILLBOARD_DAILYDETAILSSELL", "eastmoney_lhb_seats", "TRADE_ID,SELL", "1,-1"),
    "institution": ("RPT_ORGANIZATION_TRADE_DETAILS", "eastmoney_lhb_institution", "TRADE_DATE", "-1"),
}


def _fetch_em_pages(report: str, source: str, filter_str: str, sort_cols: str, sort_types: str,
                    archive: Path, page_size: int = 500, max_pages: int = 30) -> tuple[list[dict], list[str]]:
    from sources import eastmoney as em
    from sources._http import capture

    rows: list[dict] = []
    pages: list[str] = []
    for page in range(1, max_pages + 1):
        data = None
        last_err: Optional[Exception] = None
        for attempt in range(1, 4):
            try:
                with capture(str(archive), source, report) as cap:
                    data = em.eastmoney_datacenter(
                        report, filter_str=filter_str, page_size=page_size,
                        sort_columns=sort_cols, sort_types=sort_types, page=page)
                    ref = cap.last_raw_ref
                break
            except Exception as e:  # noqa: BLE001
                last_err = e
                time.sleep(1.5 * attempt)
        if data is None:
            raise RuntimeError(f"{report} page {page} failed: {last_err!r}")
        raw_ref = archive_rel(archive, ref) if ref else ""
        pages.append(raw_ref)
        rows.extend({**r, "_raw": raw_ref} for r in data)
        if len(data) < page_size:
            break
    else:
        raise RuntimeError(f"{report} exceeded {max_pages} pages")
    return rows, pages


def cmd_fetch_lhb(args) -> None:
    archive: Path = Path(args.archive)
    archive.mkdir(parents=True, exist_ok=True)
    force = args.force
    for d in TARGET_DATES:
        for name, (report, source, sort_cols, sort_types) in LHB_SPECS.items():
            path = archive / "lhb" / name / f"{d}.json"
            if path.is_file() and not force:
                print(f"[lhb] {d} {name}: cached ({len(read_json(path).get('rows', []))} rows)")
                continue
            rows, pages = _fetch_em_pages(
                report, source, f"(TRADE_DATE>='{d}')(TRADE_DATE<='{d}')",
                sort_cols, sort_types, archive)
            write_json(path, {
                "date": d, "report": report, "source": source, "rows": rows,
                "pages": pages, "fetched_at": now_cst(),
            })
            print(f"[lhb] {d} {name}: {len(rows)} rows, {len(pages)} page(s)")


# ---------------- fetch: TDX cross-check package ----------------
def cmd_fetch_tdx(args) -> None:
    archive: Path = Path(args.archive)
    archive.mkdir(parents=True, exist_ok=True)
    from sources import astock_ported as P
    from sources._http import capture

    for d in TARGET_DATES:
        path = archive / "tdx_crosscheck" / f"{d}.json"
        if path.is_file() and not args.force:
            print(f"[tdx] {d}: cached")
            continue
        with capture(str(archive), "tdx", "tdx_daily_package") as cap:
            df = P.tdx_daily_package(d)
            ref = cap.last_raw_ref
        rows = []
        for rec in df.to_dict("records"):
            mkt = str(rec.get("market") or "").lower()
            code = str(rec.get("code") or "")
            if mkt not in ("sh", "sz"):
                continue
            if mkt == "sh" and not re.match(r"^(60|68)\d{4}$", code):
                continue
            if mkt == "sz" and not re.match(r"^(00|30)\d{4}$", code):
                continue
            rows.append({
                "date": str(rec.get("date"))[:10], "market": mkt.upper(), "code": code,
                "name": rec.get("name"), "prev_close": _num(rec.get("prev_close")),
                "open": _num(rec.get("open")), "high": _num(rec.get("high")),
                "low": _num(rec.get("low")), "close": _num(rec.get("close")),
                "volume": _num(rec.get("volume")), "amount": _num(rec.get("amount")),
            })
        write_json(path, {
            "date": d, "source": "tdx_daily_package", "raw_ref": archive_rel(archive, ref) if ref else "",
            "fetched_at": now_cst(), "rows": rows,
        })
        print(f"[tdx] {d}: {len(rows)} A-share rows (raw={ref})")


# ---------------- transform helpers ----------------
def board_type_of(code: str) -> str:
    if code.startswith(("300", "301", "302")):
        return "创业板"
    if code.startswith(("688", "689")):
        return "科创板"
    if code.startswith(("83", "87", "88", "43", "92")):
        return "北交所"
    return "主板"


def market_of_code(code: str) -> str:
    if code.startswith(("92", "83", "87", "88", "43")):
        return "BJ"
    if code.startswith(("60", "68", "90")):
        return "SH"
    return "SZ"


def market_from_secucode(secucode: Any, fallback: Any = None) -> str:
    s = str(secucode or "")
    if "." in s:
        suf = s.rsplit(".", 1)[-1].upper()
        if suf in ("SH", "SZ", "BJ"):
            return suf
    f = str(fallback or "").upper()
    if f in ("SH", "SZ", "BJ"):
        return f
    if s.startswith(("92", "83", "87", "88", "43")):
        return "BJ"
    if s.startswith(("60", "68", "90")):
        return "SH"
    return "SZ"


def classify_reason(raw: str, known: dict[str, str]) -> str:
    if raw in known:
        return known[raw]
    t = str(raw).replace(" ", "")
    if "严重异常" in t:
        return "严重异常波动"
    if "退市整理" in t:
        return "退市整理期"
    if "无价格涨跌幅限制" in t or "无涨跌幅限制" in t:
        return "无涨跌幅限制"
    if "融资买入" in t:
        return "融资买入异常"
    if "异常期间日均换手率" in t:
        return "日换手率"
    is_st = (not t.startswith("非ST")) and (
        ("ST证券" in t) or ("*ST证券" in t) or ("未完成股改" in t) or ("风险警示" in t))
    m = re.search(r"连续(\d+)个交易日", t)
    if ("连续三个交易日" in t) or ("连续3个交易日" in t) or (m and m.group(1) == "3"):
        if "涨幅" in t or "上涨" in t:
            return "ST连续三日涨幅偏离" if is_st else "连续三日涨幅偏离"
        if "跌幅" in t or "下跌" in t:
            return "ST连续三日跌幅偏离" if is_st else "连续三日跌幅偏离"
        if "换手" in t:
            return "连续三日换手率异常"
    if m or "连续多日" in t or ("连续" in t and ("涨幅" in t or "跌幅" in t or "异常" in t)):
        if "涨幅" in t:
            return "连续多日涨幅偏离"
        if "跌幅" in t:
            return "连续多日跌幅偏离"
        return "连续多日异常"
    if "换手率" in t:
        return "日换手率"
    if "振幅" in t:
        return "日振幅"
    if "涨幅" in t or "上涨" in t:
        return "日涨幅偏离"
    if "跌幅" in t or "下跌" in t:
        return "日跌幅偏离"
    return "其他"


def seat_kind_of(name: str) -> tuple[str, str]:
    n = str(name or "")
    if "机构专用" in n:
        return "机构专用", "derived:contains_机构专用"
    if "深股通" in n:
        return "深股通", "derived:contains_深股通"
    if "沪股通" in n:
        return "沪股通", "derived:contains_沪股通"
    if any(x in n for x in ("营业部", "分公司", "证券")):
        return "营业部", "derived:contains_营业部/分公司/证券"
    return "其他", "derived:else"


FIELD_SOURCES = {
    "pre_close": "baostock", "turnover_rate": "baostock", "is_st": "baostock",
    "pe_ttm": "baostock", "pb": "baostock", "ps_ttm": "baostock", "pcf_ttm": "baostock",
    "adj_factor": "baostock+noblechang",
    "change": "derived", "pct_chg": "derived", "amplitude": "derived", "avg_price": "derived",
    "volume_ratio_5d": "derived", "limit_up_price": "derived", "limit_down_price": "derived",
    "limit_up_flag": "derived", "limit_down_flag": "derived",
    "open_auction_price": "auction_table", "open_auction_volume": "auction_table",
    "open_auction_amount": "auction_table", "close_auction_price": "auction_table",
    "close_auction_volume": "auction_table", "close_auction_amount": "auction_table",
    "auction_volume_ratio": "auction_table", "auction_amount_ratio": "auction_table",
}
DERIVED_FROM = {
    "change": ["close", "pre_close"], "pct_chg": ["change", "pre_close"],
    "amplitude": ["high", "low", "pre_close"], "avg_price": ["amount", "volume"],
    "volume_ratio_5d": ["volume", "previous 5 trading days"],
    "limit_up_price": ["pre_close", "limit_rule"], "limit_down_price": ["pre_close", "limit_rule"],
    "limit_up_flag": ["close", "limit_up_price"], "limit_down_flag": ["close", "limit_down_price"],
    "adj_factor": ["ex-date back factor (as-of trade_date)"],
    "auction_volume_ratio": ["open_auction_volume", "close_auction_volume", "volume"],
    "auction_amount_ratio": ["open_auction_amount", "close_auction_amount", "amount"],
}


def _limit_pct(rule: str) -> Optional[float]:
    return {"main_10": 10.0, "main_st_5": 5.0, "chinext_20": 20.0, "star_20": 20.0}.get(rule)


def _floor2(x: float) -> float:
    return math.floor(x * 100.0 + 0.5) / 100.0


def build_daily_rows(db_path: Path, archive: Path, batch_id: str) -> tuple[list[dict], list[dict], dict]:
    """Construct daily + auction rows for TARGET_DATES from archive + existing DB lookback."""
    db = _duckdb()
    con = db.connect(str(db_path), read_only=True)
    try:
        cal_rows = con.execute("SELECT trade_date, seq FROM trading_calendar ORDER BY trade_date").fetchall()
        existing_cal = {str(r[0]): int(r[1]) for r in cal_rows}
        hist_rows = con.execute(
            """SELECT code, trade_date, name, list_date, is_st, is_suspended, close, pre_close,
                      volume, adj_factor
               FROM daily WHERE trade_date BETWEEN DATE '2026-12-10' AND DATE '2026-12-24'"""
        ).fetchall()
    finally:
        con.close()

    history: dict[tuple[str, str], dict] = {}
    last_by_code: dict[str, dict] = {}
    for code, td, name, ld, is_st, susp, close, pre, vol, af in hist_rows:
        ds = str(td)
        rec = {"name": name, "list_date": ld, "is_st": is_st, "is_suspended": susp,
               "close": close, "pre_close": pre, "volume": vol, "adj_factor": af}
        history[(code, ds)] = rec
        if code not in last_by_code or ds > last_by_code[code]["date"]:
            last_by_code[code] = {**rec, "date": ds}

    cal_dates = sorted(set(existing_cal) | set(TARGET_DATES))
    cal_dates = [d for d in cal_dates if d <= TARGET_DATES[-1]]
    cal_set = set(cal_dates)

    basics = read_json(archive / "stock_basic.json") if (archive / "stock_basic.json").is_file() else {}
    kdata = load_jsonl(archive / "baostock_daily.jsonl")
    uniques = {d: read_json(archive / "universe" / f"{d}.json") for d in TARGET_DATES}
    errors: list[str] = []

    daily_rows: list[dict] = []
    auction_rows: list[dict] = []

    for d in TARGET_DATES:
        universe = uniques[d]["rows"]
        prev5 = [x for x in cal_dates if x < d][-5:]
        d_date = date.fromisoformat(d)
        for u in universe:
            code = u["code"]
            market = u["market"]
            rec = kdata.get(code)
            if not rec:
                errors.append(f"{d} {code}: no baostock record")
                continue
            raw_by_date = {r["date"]: r for r in rec.get("rows_raw", [])}
            hfq_by_date = {r["date"]: r["close"] for r in rec.get("rows_hfq", [])}
            raw = raw_by_date.get(d)
            if not raw:
                errors.append(f"{d} {code}: no baostock row for date")
                continue
            last = last_by_code.get(code)
            name = (last or {}).get("name") or u.get("name") or ""
            if code in basics:
                ld_s = str(basics[code].get("ipoDate") or "")[:10]
                list_date = date.fromisoformat(ld_s) if ld_s else (last or {}).get("list_date")
                if not name:
                    name = basics[code].get("code_name") or ""
            else:
                list_date = (last or {}).get("list_date")
            tradestatus = raw.get("tradestatus", "")
            is_suspended = 1 if tradestatus == "0" else 0
            is_st_raw = raw.get("isST", "")
            is_st = int(is_st_raw) if is_st_raw in ("0", "1") else (1 if "ST" in str(name) else 0)
            pre_close = raw.get("preclose")
            open_ = raw.get("open")
            high = raw.get("high")
            low = raw.get("low")
            close = raw.get("close")
            volume = raw.get("volume") if not is_suspended else None
            amount = raw.get("amount") if not is_suspended else None
            turnover = raw.get("turn") if not is_suspended else None
            if is_suspended:
                change = pct_chg = amplitude = avg_price = None
            else:
                change = (close - pre_close) if (close is not None and pre_close is not None) else None
                pct_chg = (change / pre_close * 100.0) if (change is not None and pre_close) else None
                amplitude = ((high - low) / pre_close * 100.0) if (high is not None and low is not None and pre_close) else None
                avg_price = (amount / volume) if (amount is not None and volume) else None

            # limit rule
            if is_suspended:
                limit_rule = "suspended"
            else:
                # trading days since listing (inclusive)
                n_since = None
                if list_date is not None:
                    ld_iso = list_date.isoformat() if hasattr(list_date, "isoformat") else str(list_date)[:10]
                    n_since = sum(1 for x in cal_dates if ld_iso <= x <= d)
                if n_since is not None and 1 <= n_since <= 5:
                    limit_rule = "new_listing_no_limit"
                else:
                    bt = board_type_of(code)
                    if bt == "主板":
                        limit_rule = "main_st_5" if is_st else "main_10"
                    elif bt == "创业板":
                        limit_rule = "chinext_20"
                    elif bt == "科创板":
                        limit_rule = "star_20"
                    else:
                        limit_rule = "main_10"
            lpct = _limit_pct(limit_rule)
            if lpct is not None and pre_close is not None:
                limit_up_price = _floor2(pre_close * (1.0 + lpct / 100.0))
                limit_down_price = _floor2(pre_close * (1.0 - lpct / 100.0))
            else:
                limit_up_price = limit_down_price = None
            if close is not None and limit_up_price is not None:
                limit_up_flag = 1 if close >= limit_up_price - 0.0001 else 0
                limit_down_flag = 1 if close <= limit_down_price + 0.0001 else 0
            else:
                limit_up_flag = limit_down_flag = 0

            # volume_ratio_5d
            vr5 = None
            vr5_reason = None
            if is_suspended:
                vr5_reason = "suspended"
            else:
                prior_days_since_list = None
                if list_date is not None:
                    ld_iso = list_date.isoformat() if hasattr(list_date, "isoformat") else str(list_date)[:10]
                    prior_days_since_list = sum(1 for x in cal_dates if ld_iso <= x < d)
                vals = []
                ok = True
                for d2 in prev5:
                    h = history.get((code, d2))
                    if not h or h.get("is_suspended") or h.get("volume") is None:
                        ok = False
                        break
                    vals.append(float(h["volume"]))
                if ok and len(vals) == 5 and volume is not None and sum(vals) > 0:
                    vr5 = volume / (sum(vals) / 5.0)
                elif prior_days_since_list is not None and prior_days_since_list < 5:
                    vr5_reason = "insufficient_5d_history"
                else:
                    vr5_reason = "suspended_in_lookback"

            # adj_factor: continue the existing back-adjust factor series (as-of trade_date).
            # no ex-event -> carry previous factor; ex-event -> keep hfq continuity:
            #   pre_close * new_factor = prev_close * prev_factor  => new_factor = prev_factor * prev_close / pre_close
            # new listings without a previous row -> baostock hfq/raw close ratio (normally 1.0)
            adj_factor = None
            hfq_close = hfq_by_date.get(d)
            prev_factor = last.get("adj_factor") if last else None
            prev_close = last.get("close") if last else None
            if prev_factor is not None and prev_close is not None and prev_close > 0 and pre_close is not None and pre_close > 0:
                if abs(pre_close - prev_close) < 1e-9:
                    adj_factor = prev_factor
                else:
                    adj_factor = round(prev_factor * prev_close / pre_close, 6)
            elif hfq_close is not None and close is not None and close > 0:
                adj_factor = round(hfq_close / close, 6)
            elif (list_date is not None and hasattr(list_date, "isoformat") and list_date.isoformat() == d):
                adj_factor = 1.0

            pe_ttm = raw.get("peTTM")
            pb = raw.get("pbMRQ")
            ps_ttm = raw.get("psTTM")
            pcf_ttm = raw.get("pcfNcfTTM")

            fields = {
                "code": code, "market": market, "trade_date": d_date, "name": name,
                "board_type": board_type_of(code), "list_date": list_date, "delist_date": None,
                "is_st": is_st, "is_suspended": is_suspended,
                "price_carried_forward": is_suspended,
                "pre_close": pre_close, "open": open_, "high": high, "low": low, "close": close,
                "change": change, "pct_chg": pct_chg, "amplitude": amplitude, "avg_price": avg_price,
                "limit_up_price": limit_up_price, "limit_down_price": limit_down_price,
                "limit_up_flag": limit_up_flag, "limit_down_flag": limit_down_flag,
                "limit_rule": limit_rule, "volume": volume, "amount": amount,
                "volume_ratio_5d": vr5, "volume_ratio_source": None,
                "turnover_rate": turnover, "turnover_rate_free": None,
                "total_shares": None, "float_shares": None, "total_mv": None, "float_mv": None,
                "pe_ttm": pe_ttm, "pe_static": None, "pb": pb, "ps_ttm": ps_ttm, "pcf_ttm": pcf_ttm,
                "open_auction_price": None, "open_auction_volume": None, "open_auction_amount": None,
                "close_auction_price": None, "close_auction_volume": None, "close_auction_amount": None,
                "auction_volume_ratio": None, "auction_amount_ratio": None,
                "auction_derived_from": "",
                "auction_flags": "suspended;source_gap" if is_suspended else "source_gap",
                "adj_factor": adj_factor, "source_id": "baostock",
                "conflict_flag": 0, "conflict_sources": "",
            }
            mr: dict[str, str] = {}
            if fields["delist_date"] is None:
                mr["delist_date"] = "not_delisted"
            for k in ("float_mv", "float_shares", "pe_static", "total_mv", "total_shares",
                      "turnover_rate_free", "volume_ratio_source"):
                mr[k] = "source_not_available"
            if is_suspended:
                for k in ("amount", "amplitude", "avg_price", "change", "pct_chg", "turnover_rate",
                          "volume", "volume_ratio_5d", "limit_down_price", "limit_up_price"):
                    mr[k] = "suspended"
            else:
                if vr5 is None:
                    mr["volume_ratio_5d"] = vr5_reason or "source_null"
                if limit_up_price is None:
                    mr["limit_up_price"] = "no_price_limit" if limit_rule == "new_listing_no_limit" else "source_null"
                if limit_down_price is None:
                    mr["limit_down_price"] = "no_price_limit" if limit_rule == "new_listing_no_limit" else "source_null"
            for k in ("open", "high", "low", "close", "pre_close", "change", "pct_chg", "amplitude",
                      "avg_price", "volume", "amount", "turnover_rate", "pe_ttm", "pb", "ps_ttm",
                      "pcf_ttm", "adj_factor"):
                if fields.get(k) is None and k not in mr:
                    mr[k] = "source_null"
            for k in AUCTION_FIELDS:
                mr[k] = "suspended" if is_suspended else "source_gap"
            fields["field_sources"] = json.dumps(FIELD_SOURCES, ensure_ascii=False, separators=(",", ":"))
            fields["derived_from"] = json.dumps(DERIVED_FROM, ensure_ascii=False, separators=(",", ":"))
            fields["batch_id"] = batch_id
            fields["fetched_at"] = rec.get("fetched_at") or now_cst()
            fields["missing_reason"] = json.dumps(mr, ensure_ascii=False, separators=(",", ":"))
            daily_rows.append(fields)

            # record into history for next date's volume_ratio / factor fallback
            history[(code, d)] = {
                "name": name, "list_date": list_date, "is_st": is_st, "is_suspended": is_suspended,
                "close": close, "pre_close": pre_close, "volume": volume, "adj_factor": adj_factor,
            }
            if code not in last_by_code or d > last_by_code[code]["date"]:
                last_by_code[code] = {**history[(code, d)], "date": d}

            auction_rows.append({
                "code": code, "market": market, "trade_date": d_date,
                **{k: None for k in AUCTION_FIELDS},
                "source_id": "daily_grid", "derived_from": "min1.0930/1500",
                "rule_version": "auction-v2",
                "flags": "suspended;source_gap" if is_suspended else "source_gap",
                "batch_id": batch_id, "fetched_at": rec.get("fetched_at") or now_cst(),
                "missing_reason": json.dumps(
                    {k: ("suspended" if is_suspended else "source_gap") for k in AUCTION_FIELDS},
                    ensure_ascii=False, separators=(",", ":")),
            })

    # calendar rows
    calendar_rows = []
    seq = max(existing_cal.values()) if existing_cal else 0
    cal_archive = read_json(archive / "calendar_trade_dates.json") if (archive / "calendar_trade_dates.json").is_file() else {"rows": []}
    trading_days = {r["calendar_date"]: str(r["is_trading_day"]) for r in cal_archive.get("rows", [])}
    for d in TARGET_DATES:
        if trading_days.get(d) == "1" and d not in existing_cal:
            seq += 1
            calendar_rows.append({"trade_date": date.fromisoformat(d), "seq": seq, "source_id": "baostock"})
    meta = {"errors": errors, "daily_rows": len(daily_rows), "auction_rows": len(auction_rows),
            "calendar_rows": len(calendar_rows)}
    return daily_rows, auction_rows, {"calendar_rows": calendar_rows, "meta": meta}


def build_lhb_rows(db_path: Path, archive: Path, batch_id: str) -> dict:
    db = _duckdb()
    con = db.connect(str(db_path), read_only=True)
    try:
        known_reasons = dict(con.execute(
            "SELECT DISTINCT reason_raw, reason_norm FROM lhb_events"
        ).fetchall())
    finally:
        con.close()

    out = {"events": [], "seats": [], "institution": [], "notes": []}
    for d in TARGET_DATES:
        events_doc = read_json(archive / "lhb" / "events" / f"{d}.json")
        buy_doc = read_json(archive / "lhb" / "seats_buy" / f"{d}.json")
        sell_doc = read_json(archive / "lhb" / "seats_sell" / f"{d}.json")
        inst_doc = read_json(archive / "lhb" / "institution" / f"{d}.json")
        fetched_at = events_doc.get("fetched_at") or now_cst()

        raw_events = events_doc.get("rows", [])
        a_events = []
        for e in raw_events:
            stype = str(e.get("SECURITY_TYPE_CODE") or "")
            code = str(e.get("SECURITY_CODE") or "")
            if stype:
                if stype != "058001001":
                    continue
            elif code.startswith(("200", "201", "900", "901", "110", "113", "123", "127", "128")):
                continue
            a_events.append(e)
        out["notes"].append(f"{d}: raw events {len(raw_events)}, A-share events {len(a_events)}")

        event_by_key: dict[tuple[str, str, str], dict] = {}
        for e in a_events:
            code = str(e.get("SECURITY_CODE"))
            tid = str(e.get("TRADE_ID"))
            reason = str(e.get("EXPLANATION") or "")
            event_by_key[(code, tid, reason)] = e

        # seats
        seat_rows: list[dict] = []
        seat_counts: Counter = Counter()
        for side, doc, amt_col in (("BUY", buy_doc, "BUY"), ("SELL", sell_doc, "SELL")):
            groups: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
            for r in doc.get("rows", []):
                code = str(r.get("SECURITY_CODE"))
                tid = str(r.get("TRADE_ID"))
                reason = str(r.get("EXPLANATION") or "")
                if (code, tid, reason) not in event_by_key:
                    continue
                groups[(code, tid, reason)].append(r)
            for (code, tid, reason), grp in groups.items():
                e = event_by_key[(code, tid, reason)]
                def sort_val(x):
                    v = x.get(amt_col)
                    return -(float(v) if v is not None else 0.0)
                grp_sorted = sorted(grp, key=sort_val)
                for i, r in enumerate(grp_sorted, 1):
                    buy_amt = float(r["BUY"]) if r.get("BUY") is not None else None
                    sell_amt = float(r["SELL"]) if r.get("SELL") is not None else None
                    net_amt = float(r["NET"]) if r.get("NET") is not None else None
                    br_raw = r.get("TOTAL_BUYRIO")
                    sr_raw = r.get("TOTAL_SELLRIO")
                    br = float(br_raw) * 100.0 if br_raw is not None else None
                    sr = float(sr_raw) * 100.0 if sr_raw is not None else None
                    seat_name = str(r.get("OPERATEDEPT_NAME") or "")
                    sk, sks = seat_kind_of(seat_name)
                    skey = hashlib.sha1(
                        "|".join([d, code, reason, tid, side, str(i), seat_name]).encode("utf-8")
                    ).hexdigest()
                    missing = {}
                    if br is None:
                        missing["buy_ratio"] = "source_null"
                    if sr is None:
                        missing["sell_ratio"] = "source_null"
                    raw_ref = r.get("_raw") or ""
                    row = {
                        "trade_date": d, "code": code,
                        "market": market_from_secucode(e.get("SECUCODE"), e.get("MARKET")),
                        "name": e.get("SECURITY_NAME_ABBR") or "",
                        "reason_raw": reason, "side": side, "rank": i,
                        "seat_name": seat_name, "seat_kind": sk, "seat_kind_source": sks,
                        "buy_amount": buy_amt, "sell_amount": sell_amt, "net_amount": net_amt,
                        "buy_ratio": br, "sell_ratio": sr, "trade_id": tid,
                        "rank_source": "derived", "seat_key": skey,
                        "source_id": "eastmoney_lhb_seats", "batch_id": batch_id,
                        "fetched_at": fetched_at, "raw_ref": raw_ref,
                        "missing_reason": json.dumps(missing, ensure_ascii=False, separators=(",", ":")) if missing else "{}",
                    }
                    seat_rows.append(row)
                    seat_counts[(d, code, reason, tid, side)] += 1
        out["seats"].extend(seat_rows)

        # events
        for e in a_events:
            code = str(e.get("SECURITY_CODE"))
            tid = str(e.get("TRADE_ID"))
            reason = str(e.get("EXPLANATION") or "")
            change_type = str(e.get("CHANGE_TYPE") or "")
            event_key = hashlib.sha1(
                "|".join([d, code, tid, reason, change_type]).encode("utf-8")
            ).hexdigest()
            d1 = _num(e.get("D1_CLOSE_ADJCHRATE"))
            d2 = _num(e.get("D2_CLOSE_ADJCHRATE"))
            d5 = _num(e.get("D5_CLOSE_ADJCHRATE"))
            d10 = _num(e.get("D10_CLOSE_ADJCHRATE"))
            bcnt = seat_counts.get((d, code, reason, tid, "BUY"))
            scnt = seat_counts.get((d, code, reason, tid, "SELL"))
            missing = {}
            for k, v in (("d1_chg", d1), ("d2_chg", d2), ("d5_chg", d5), ("d10_chg", d10)):
                if v is None:
                    missing[k] = "source_null"
            if bcnt is None:
                bcnt = None
                missing["buy_seat_count"] = "source_null"
            if scnt is None:
                scnt = None
                missing["sell_seat_count"] = "source_null"
            row = {
                "trade_date": d, "code": code,
                "market": market_from_secucode(e.get("SECUCODE"), e.get("MARKET")),
                "name": e.get("SECURITY_NAME_ABBR") or "",
                "reason_raw": reason,
                "reason_norm": classify_reason(reason, known_reasons),
                "board_type": board_type_of(code),
                "close": _num(e.get("CLOSE_PRICE")), "pct_chg": _num(e.get("CHANGE_RATE")),
                "turnover_rate": _num(e.get("TURNOVERRATE")), "amount": _num(e.get("ACCUM_AMOUNT")),
                "float_market_cap": _num(e.get("FREE_MARKET_CAP")),
                "lhb_buy_amount": _num(e.get("BILLBOARD_BUY_AMT")),
                "lhb_sell_amount": _num(e.get("BILLBOARD_SELL_AMT")),
                "lhb_net_amount": _num(e.get("BILLBOARD_NET_AMT")),
                "lhb_total_amount": _num(e.get("BILLBOARD_DEAL_AMT")),
                "net_ratio": _num(e.get("DEAL_NET_RATIO")), "deal_ratio": _num(e.get("DEAL_AMOUNT_RATIO")),
                "explain": e.get("EXPLAIN") or "",
                "d1_chg": d1, "d2_chg": d2, "d5_chg": d5, "d10_chg": d10,
                "buy_seat_count": bcnt, "sell_seat_count": scnt,
                "trade_id": tid, "trade_market": e.get("TRADE_MARKET") or "",
                "event_key": event_key, "source_id": "eastmoney_lhb_events",
                "batch_id": batch_id, "fetched_at": fetched_at,
                "raw_ref": e.get("_raw") or "", "missing_reason": json.dumps(
                    missing, ensure_ascii=False, separators=(",", ":")) if missing else "{}",
                "conflict_flag": 0, "conflict_sources": "",
            }
            out["events"].append(row)

        # institution
        a_keys = {(str(e.get("SECURITY_CODE")), str(e.get("EXPLANATION") or "")) for e in a_events}
        for r in inst_doc.get("rows", []):
            code = str(r.get("SECURITY_CODE"))
            reason = str(r.get("EXPLANATION") or "")
            if (code, reason) not in a_keys:
                continue
            missing = {}
            vals = {
                "inst_buy_count": r.get("BUY_COUNT"), "inst_sell_count": r.get("SELL_COUNT"),
                "inst_buy_amount": _num(r.get("BUY_AMT")), "inst_sell_amount": _num(r.get("SELL_AMT")),
                "inst_net_amount": _num(r.get("NET_BUY_AMT")),
            }
            for k, v in vals.items():
                if v is None:
                    missing[k] = "source_null"
            row = {
                "trade_date": d, "code": code,
                "market": market_from_secucode(r.get("SECUCODE"), r.get("MARKET")),
                "name": r.get("SECURITY_NAME_ABBR") or "",
                "inst_buy_count": vals["inst_buy_count"], "inst_sell_count": vals["inst_sell_count"],
                "inst_buy_amount": vals["inst_buy_amount"], "inst_sell_amount": vals["inst_sell_amount"],
                "inst_net_amount": vals["inst_net_amount"], "reason_raw": reason,
                "source_id": "eastmoney_lhb_institution", "batch_id": batch_id,
                "fetched_at": inst_doc.get("fetched_at") or fetched_at,
                "raw_ref": r.get("_raw") or "",
                "missing_reason": json.dumps(missing, ensure_ascii=False, separators=(",", ":")) if missing else "{}",
            }
            out["institution"].append(row)
    return out



# ---------------- three pools (TDX wenda extracted 2026-12-28) ----------------
ZT_POOL_COLUMNS = [
    "date", "代码", "名称", "市场", "最新价", "封单金额", "首次涨停时间", "最近涨停时间",
    "涨停打开次数", "涨停原因", "连续涨停天数", "几天几板", "板型", "涨停成交额_万",
    "涨停最大封单额_万", "封成比", "封单量", "原因揭秘", "抓取时间", "当日收盘",
    "当日涨跌幅", "收盘校验",
]
ZB_POOL_COLUMNS = [
    "date", "代码", "名称", "市场", "最新价", "首次涨停时间", "最近涨停时间", "涨停打开次数",
    "涨停成交额_万", "涨停最大封单额_万", "原因揭秘", "抓取时间", "数据源", "更新时间",
    "收盘价", "涨跌幅", "待补标记",
]
DT_POOL_COLUMNS = [
    "date", "代码", "名称", "市场", "所属行业", "封单金额", "首次跌停时间", "最近跌停时间",
    "跌停打开次数", "短线主题名称", "连续跌停天数", "板型", "封单量", "封成比", "原因揭秘",
    "是否ST", "收盘价", "涨跌幅", "成交额", "换手率", "流通市值", "数据源", "抓取时间",
]
TDX_POOL_SOURCE_DIR = REPO_ROOT / ".local" / "tdx-mcp-test2" / "raw"


def _i(v: Any) -> Optional[int]:
    x = _num(v)
    return int(x) if x is not None else None


def _is_bj_pool_row(r: dict) -> bool:
    code = str(r.get("sec_code") or "")
    market = str(r.get("market") or "")
    return market == "2" or code.startswith(("920", "92", "43", "83", "87", "88"))


def build_pool_rows(archive: Path, daily_by_code: dict[str, dict]) -> dict:
    """Parse TDX wenda extracted rows (2026-12-28) into three-pool rows + change_log entries."""
    import glob
    pattern = str(TDX_POOL_SOURCE_DIR / "extracted_*.json")
    docs: dict[str, tuple[Path, dict]] = {}
    for fp in sorted(glob.glob(pattern)):
        try:
            doc = read_json(Path(fp))
        except Exception:
            continue
        q = str((doc.get("arguments") or {}).get("question") or "")
        if "2026-12-28" not in q:
            continue
        if "涨停" in q and "zt" not in docs:
            docs["zt"] = (Path(fp), doc)
        elif "炸板" in q and "zb" not in docs:
            docs["zb"] = (Path(fp), doc)
        elif "跌停" in q and "dt" not in docs:
            docs["dt"] = (Path(fp), doc)
    for k, label in (("zt", "涨停"), ("zb", "炸板"), ("dt", "跌停")):
        if k not in docs:
            raise RuntimeError(f"缺少通达信问小达 2026-12-28 {label} extracted 文件")
        doc = docs[k][1]
        pag = doc.get("pagination") or {}
        if pag.get("complete") is not True or int(pag.get("fetched") or 0) != len(doc.get("rows") or []):
            raise RuntimeError(f"{label} 提取文件分页未完整: {pag}")

    copy_dir = archive / "tdx_pools"
    copy_dir.mkdir(parents=True, exist_ok=True)
    src_paths = {}
    for k, (fp, doc) in docs.items():
        dst = copy_dir / f"{k}_20261228.json"
        if not dst.is_file() or dst.stat().st_size != fp.stat().st_size:
            shutil.copy2(fp, dst)
        src_paths[k] = {"original": repo_rel(fp), "copy": repo_rel(dst),
                        "fetched_at": datetime.fromtimestamp(fp.stat().st_mtime, TZ_CST).isoformat(timespec="seconds"),
                        "raw_file": fp}

    out = {"zt": [], "zb": [], "dt": [], "dropped": [], "logs": [], "notes": [], "sources": {}}
    date_str = "20261228"
    changed_at = now_cst()

    def check_date(rows: list[dict], label: str) -> None:
        bad = [r.get("发生日期") for r in rows if str(r.get("发生日期")) not in ("2026.12.28", "2026-12-28")]
        if bad:
            raise RuntimeError(f"{label} 存在非 2026-12-28 行: {bad[:3]}")

    for k, label in (("zt", "涨停"), ("zb", "炸板"), ("dt", "跌停")):
        rows = docs[k][1].get("rows") or []
        check_date(rows, label)
        src = src_paths[k]
        fetch_time = src["fetched_at"]
        out["sources"][k] = {"file": src["original"], "copy": src["copy"], "fetched_at": fetch_time,
                             "rows": len(rows)}

        for r in rows:
            code = str(r.get("sec_code") or "")
            name = str(r.get("sec_name") or "")
            market = str(r.get("market") or "")
            if _is_bj_pool_row(r):
                out["dropped"].append({"table": {"zt": "zt_pool", "zb": "zb_pool", "dt": "dt_pool"}[k],
                                       "code": code, "name": name})
                continue
            d = daily_by_code.get(code)
            if not d:
                raise RuntimeError(f"{label} 股票 {code} 在 2026-12-28 daily 网格中缺失")
            close = d["close"]
            pct_full = d["pct_chg"]
            pct2 = round(pct_full, 2) if pct_full is not None else None
            raw_now = _num(r.get("now_price"))
            raw_chg = _num(r.get("chg"))
            if k == "zt":
                row = {
                    "date": date_str, "代码": code, "名称": name, "市场": market,
                    "最新价": close,
                    "封单金额": _num(r.get("封单金额0#")),
                    "首次涨停时间": r.get("首次涨停时间"),
                    "最近涨停时间": r.get("最近涨停时间"),
                    "涨停打开次数": _i(r.get("涨停打开次数")),
                    "涨停原因": r.get("涨停原因"),
                    "连续涨停天数": _i(r.get("连续涨停天数")),
                    "几天几板": r.get("几天几板"),
                    "板型": r.get("板型") if r.get("板型") is not None else "",
                    "涨停成交额_万": _num(r.get("涨停成交额(万)")),
                    "涨停最大封单额_万": _num(r.get("涨停最大封单额(万)")),
                    "封成比": _num(r.get("封成比")),
                    "封单量": _num(r.get("封单量")),
                    "原因揭秘": r.get("原因揭秘"),
                    "抓取时间": fetch_time,
                    "当日收盘": close,
                    "当日涨跌幅": pct2,
                    "收盘校验": "ok",
                }
                out["zt"].append(row)
                src_id = "baostock_daily"
                rule = "baostock kdata close; pct=(close/pre_close-1)*100"
                if raw_now is not None and close is not None and abs(raw_now - close) > 0.005:
                    out["logs"].append(("zt_pool", date_str, code, "最新价", str(raw_now), str(close), src_id, rule, changed_at))
                out["logs"].append(("zt_pool", date_str, code, "当日收盘", None, str(close), src_id, rule, changed_at))
                out["logs"].append(("zt_pool", date_str, code, "当日涨跌幅", None, str(pct2), src_id, rule, changed_at))
                out["logs"].append(("zt_pool", date_str, code, "收盘校验", None, "ok", src_id, rule, changed_at))
            elif k == "zb":
                row = {
                    "date": date_str, "代码": code, "名称": name, "市场": market,
                    "最新价": close,
                    "首次涨停时间": r.get("首次涨停时间"),
                    "最近涨停时间": r.get("最近涨停时间"),
                    "涨停打开次数": _i(r.get("涨停打开次数0#") if "涨停打开次数0#" in r else r.get("涨停打开次数")),
                    "涨停成交额_万": _num(r.get("涨停成交额(万)")),
                    "涨停最大封单额_万": _num(r.get("涨停最大封单额(万)")),
                    "原因揭秘": r.get("原因揭秘"),
                    "抓取时间": fetch_time, "数据源": "通达信问小达", "更新时间": fetch_time,
                    "收盘价": close, "涨跌幅": pct2, "待补标记": None,
                }
                out["zb"].append(row)
                src_id = "baostock_daily"
                rule = "baostock kdata close; pct=(close/pre_close-1)*100"
                if raw_now is not None and close is not None and abs(raw_now - close) > 0.005:
                    out["logs"].append(("zb_pool", date_str, code, "最新价", str(raw_now), str(close), src_id, rule, changed_at))
                out["logs"].append(("zb_pool", date_str, code, "收盘价", None, str(close), src_id, rule, changed_at))
                if raw_chg is not None and pct2 is not None and abs(raw_chg - pct2) > 0.005:
                    out["logs"].append(("zb_pool", date_str, code, "涨跌幅", str(raw_chg), str(pct2), src_id, rule, changed_at))
            else:
                industry = r.get("所属行业")
                if isinstance(industry, str):
                    industry = industry.strip("@")
                row = {
                    "date": date_str, "代码": code, "名称": name, "市场": market,
                    "所属行业": industry,
                    "封单金额": _num(r.get("封单金额0#")),
                    "首次跌停时间": r.get("首次跌停时间"),
                    "最近跌停时间": r.get("最近跌停时间"),
                    "跌停打开次数": _i(r.get("跌停打开次数")),
                    "短线主题名称": r.get("短线主题名称"),
                    "连续跌停天数": _i(r.get("连续跌停天数")),
                    "板型": r.get("板型") if r.get("板型") is not None else "",
                    "封单量": _num(r.get("封单量")),
                    "封成比": _num(r.get("封成比")),
                    "原因揭秘": r.get("原因揭秘"),
                    "是否ST": int(d["is_st"]) if d.get("is_st") is not None else (1 if "ST" in name else 0),
                    "收盘价": close,
                    "涨跌幅": pct_full,
                    "成交额": d["amount"],
                    "换手率": d["turnover_rate"],
                    "流通市值": None,
                    "数据源": "通达信问小达",
                    "抓取时间": fetch_time,
                }
                out["dt"].append(row)
                src_id = "baostock_daily"
                rule = "baostock kdata close/pct/amount/turnover; 涨跌幅=full pct_chg"
                if raw_now is not None and close is not None and abs(raw_now - close) > 0.005:
                    out["logs"].append(("dt_pool", date_str, code, "收盘价", str(raw_now), str(close), src_id, rule, changed_at))

    for x in out["dropped"]:
        out["logs"].append((x["table"], date_str, x["code"], "__row__", "present", "DROPPED_BJ",
                            "rule", "北交所(920xxx/43/83/87)不保留（只要沪深创科创）", changed_at))
    out["notes"].append(
        f"2026-12-28 三池: zt_pool {len(out['zt'])} 行、zb_pool {len(out['zb'])} 行、dt_pool {len(out['dt'])} 行"
        f"（原始 53/22/60，剔除北交所 {len(out['dropped'])} 行）")
    return out

# ---------------- write stage ----------------
def backup_db(db_path: Path, backup_path: Path) -> dict:
    if backup_path.is_file():
        return {"path": str(backup_path), "created": False, "size": backup_path.stat().st_size}
    size = db_path.stat().st_size
    free = shutil.disk_usage(db_path.parent).free
    if free < size * 1.05:
        raise RuntimeError(f"磁盘空闲 {free} 不足以为 {size} 字节数据库做备份")
    tmp = backup_path.with_name(backup_path.name + ".tmp")
    shutil.copy2(db_path, tmp)
    os.replace(tmp, backup_path)
    return {"path": str(backup_path), "created": True, "size": size}


def _rows_for_insert(daily_rows: list[dict], auction_rows: list[dict],
                     lhb: dict, calendar_rows: list[dict]) -> dict:
    def dvals(r, cols):
        out = []
        for c in cols:
            v = r[c]
            if c == "trade_date" and isinstance(v, str):
                v = date.fromisoformat(v)
            out.append(v)
        return tuple(out)
    return {
        "daily": [dvals(r, DAILY_COLUMNS) for r in daily_rows],
        "auction": [dvals(r, AUCTION_COLUMNS) for r in auction_rows],
        "lhb_events": [dvals(r, LHB_EVENT_COLUMNS) for r in lhb["events"]],
        "lhb_seats": [dvals(r, LHB_SEAT_COLUMNS) for r in lhb["seats"]],
        "lhb_institution": [dvals(r, LHB_INST_COLUMNS) for r in lhb["institution"]],
    }


def cmd_write(args) -> None:
    """维护窗口写入口:先取持久维护锁,再执行备份→写入;遇到只读连接占用时给出明确提示。"""
    from maintenance_lock import LockHeldError, maintenance_lock, write_conflict_hint

    db_path = Path(args.db)
    try:
        with maintenance_lock(db_path, purpose="backfill_20261228 write"):
            try:
                _cmd_write_locked(args)
            except Exception as e:
                msg = str(e)
                if "lock" in msg.lower() or "conflict" in msg.lower():
                    raise RuntimeError(write_conflict_hint(db_path, msg)) from e
                raise
    except LockHeldError as e:
        raise SystemExit(f"维护锁已被占用，拒绝并发写入: {e}；请确认前一次维护已结束或按协议释放锁。")


def _cmd_write_locked(args) -> None:
    db_path = Path(args.db)
    archive = Path(args.archive)
    backup_path = Path(str(db_path) + BACKUP_SUFFIX)

    # Build rows before touching the DB
    batch_id = datetime.now(TZ_CST).strftime("%Y%m%dT%H%M%S") + "-backfill_20261228-" + hashlib.sha1(
        ("|".join(TARGET_DATES) + "|" + archive.name).encode()).hexdigest()[:8]
    daily_rows, auction_rows, cal_pack = build_daily_rows(db_path, archive, batch_id)
    if cal_pack["meta"]["errors"]:
        raise RuntimeError("daily fetch gaps: " + "; ".join(cal_pack["meta"]["errors"][:10]))
    lhb = build_lhb_rows(db_path, archive, batch_id)
    calendar_rows = cal_pack["calendar_rows"]
    daily_by_code_28 = {r["code"]: r for r in daily_rows if r["trade_date"].isoformat() == "2026-12-28"}
    pool_pack = build_pool_rows(archive, daily_by_code_28)
    payload = _rows_for_insert(daily_rows, auction_rows, lhb, calendar_rows)

    db = _duckdb()
    backup_info = backup_db(db_path, backup_path)
    print(f"[backup] {backup_info}")

    con = db.connect(str(db_path))
    summary: dict[str, Any] = {"batch_id": batch_id, "backup": backup_info, "inserted": {}, "skipped_existing": {}, "updated": {}}
    inserted_at = now_cst()
    try:
        con.execute("BEGIN TRANSACTION")
        # calendar
        existing_cal = {str(r[0]) for r in con.execute("SELECT trade_date FROM trading_calendar").fetchall()}
        new_cal = [r for r in calendar_rows if r["trade_date"].isoformat() not in existing_cal]
        if new_cal:
            con.executemany("INSERT INTO trading_calendar (trade_date, seq, source_id) VALUES (?, ?, ?)",
                            [(r["trade_date"], r["seq"], r["source_id"]) for r in new_cal])
        summary["inserted"]["trading_calendar"] = len(new_cal)

        # daily
        cols_sql = ", ".join(DAILY_COLUMNS)
        qmarks = ", ".join(["?"] * len(DAILY_COLUMNS))
        existing_daily = {(r[0], r[1], str(r[2])) for r in con.execute(
            "SELECT code, market, trade_date FROM daily WHERE trade_date IN (DATE '2026-12-25', DATE '2026-12-28')"
        ).fetchall()}
        new_daily = []
        for tup, r in zip(payload["daily"], daily_rows):
            key = (r["code"], r["market"], r["trade_date"].isoformat())
            if key in existing_daily:
                continue
            existing_daily.add(key)
            new_daily.append(tup)
        if new_daily:
            con.executemany(f"INSERT INTO daily ({cols_sql}) VALUES ({qmarks})", new_daily)
        summary["inserted"]["daily"] = len(new_daily)
        summary["skipped_existing"]["daily"] = len(payload["daily"]) - len(new_daily)

        # auction
        existing_auction = {(r[0], r[1], str(r[2])) for r in con.execute(
            "SELECT code, market, trade_date FROM auction WHERE trade_date IN (DATE '2026-12-25', DATE '2026-12-28')"
        ).fetchall()}
        new_auction = []
        for tup, r in zip(payload["auction"], auction_rows):
            key = (r["code"], r["market"], r["trade_date"].isoformat())
            if key in existing_auction:
                continue
            existing_auction.add(key)
            new_auction.append(tup)
        acols = ", ".join(AUCTION_COLUMNS)
        aq = ", ".join(["?"] * len(AUCTION_COLUMNS))
        if new_auction:
            con.executemany(f"INSERT INTO auction ({acols}) VALUES ({aq})", new_auction)
        summary["inserted"]["auction"] = len(new_auction)
        summary["skipped_existing"]["auction"] = len(payload["auction"]) - len(new_auction)

        # lhb events
        ecols = ", ".join(LHB_EVENT_COLUMNS)
        eq = ", ".join(["?"] * len(LHB_EVENT_COLUMNS))
        existing_ek = {r[0] for r in con.execute("SELECT event_key FROM lhb_events").fetchall()}
        new_events = [tuple(r[c] for c in LHB_EVENT_COLUMNS) for r in lhb["events"]
                      if r["event_key"] not in existing_ek]
        # dedupe within batch
        seen = set()
        dedup_events = []
        for t in new_events:
            ek = t[LHB_EVENT_COLUMNS.index("event_key")]
            if ek in seen:
                continue
            seen.add(ek)
            dedup_events.append(t)
        if dedup_events:
            con.executemany(f"INSERT INTO lhb_events ({ecols}) VALUES ({eq})", dedup_events)
        summary["inserted"]["lhb_events"] = len(dedup_events)
        summary["skipped_existing"]["lhb_events"] = len(lhb["events"]) - len(dedup_events)

        # lhb seats
        scols = ", ".join(LHB_SEAT_COLUMNS)
        sq = ", ".join(["?"] * len(LHB_SEAT_COLUMNS))
        existing_sk = {r[0] for r in con.execute("SELECT seat_key FROM lhb_seats").fetchall()}
        new_seats = []
        seen = set()
        for r in lhb["seats"]:
            sk = r["seat_key"]
            if sk in existing_sk or sk in seen:
                continue
            seen.add(sk)
            new_seats.append(tuple(r[c] for c in LHB_SEAT_COLUMNS))
        if new_seats:
            con.executemany(f"INSERT INTO lhb_seats ({scols}) VALUES ({sq})", new_seats)
        summary["inserted"]["lhb_seats"] = len(new_seats)
        summary["skipped_existing"]["lhb_seats"] = len(lhb["seats"]) - len(new_seats)

        # lhb institution
        icols = ", ".join(LHB_INST_COLUMNS)
        iq = ", ".join(["?"] * len(LHB_INST_COLUMNS))
        existing_ik = {(r[0], r[1], r[2]) for r in con.execute(
            "SELECT trade_date, code, reason_raw FROM lhb_institution WHERE trade_date IN ('2026-12-25','2026-12-28')"
        ).fetchall()}
        new_inst = []
        seen_ik = set()
        for r in lhb["institution"]:
            ik = (r["trade_date"], r["code"], r["reason_raw"])
            if ik in existing_ik or ik in seen_ik:
                continue
            seen_ik.add(ik)
            new_inst.append(tuple(r[c] for c in LHB_INST_COLUMNS))
        if new_inst:
            con.executemany(f"INSERT INTO lhb_institution ({icols}) VALUES ({iq})", new_inst)
        summary["inserted"]["lhb_institution"] = len(new_inst)

        # three pools (2026-12-28) — insert only missing keys, keep 2026-12-25 untouched
        pool_defs = [
            ("zt_pool", ZT_POOL_COLUMNS, pool_pack["zt"]),
            ("zb_pool", ZB_POOL_COLUMNS, pool_pack["zb"]),
            ("dt_pool", DT_POOL_COLUMNS, pool_pack["dt"]),
        ]
        inserted_pool_codes: dict[str, set[str]] = {}
        for table, cols, rows in pool_defs:
            existing_codes = {r[0] for r in con.execute(
                f"SELECT 代码 FROM {table} WHERE date='20261228'"
            ).fetchall()}
            new_rows = []
            inserted_codes: set[str] = set()
            for r in rows:
                if r["代码"] in existing_codes:
                    continue
                existing_codes.add(r["代码"])
                inserted_codes.add(r["代码"])
                new_rows.append(tuple(r[c] for c in cols))
            if new_rows:
                c_sql = ", ".join(f'"{c}"' for c in cols)
                q_sql = ", ".join(["?"] * len(cols))
                con.executemany(f'INSERT INTO {table} ({c_sql}) VALUES ({q_sql})', new_rows)
            inserted_pool_codes[table] = inserted_codes
            summary["inserted"][table] = len(new_rows)
            summary["skipped_existing"][table] = len(rows) - len(new_rows)
        max_cl_id = con.execute("SELECT coalesce(max(id),0) FROM change_log").fetchone()[0]
        new_logs = []
        for table, dt, code, col, oldv, newv, src, rule, ts in pool_pack["logs"]:
            if col == "__row__":
                if con.execute(
                    "SELECT 1 FROM change_log WHERE table_name=? AND date=? AND 代码=? AND column_name='__row__' LIMIT 1",
                    [table, dt, code]).fetchone():
                    continue
            elif code not in inserted_pool_codes.get(table, set()):
                continue
            max_cl_id += 1
            new_logs.append((max_cl_id, table, dt, code, col, oldv, newv, src, rule, ts))
        if new_logs:
            con.executemany(
                "INSERT INTO change_log (id, table_name, date, 代码, column_name, old_value, new_value, source, rule, changed_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                new_logs)
        summary["inserted"]["change_log"] = len(new_logs)

        # update lhb_reason_dim from full lhb_events
        reason_stats = con.execute(
            """SELECT reason_raw, count(*) AS c, min(trade_date) AS mn, max(trade_date) AS mx,
                      any_value(reason_norm) AS norm
               FROM lhb_events GROUP BY reason_raw"""
        ).fetchall()
        existing_dim = {r[0]: r for r in con.execute(
            "SELECT reason_raw, n_events, first_seen_date, last_seen_date FROM lhb_reason_dim"
        ).fetchall()}
        upd, ins = [], []
        for raw, cnt, mn, mx, norm in reason_stats:
            if raw in existing_dim:
                old = existing_dim[raw]
                if (int(old[1]), old[2], old[3]) != (int(cnt), mn, mx):
                    upd.append((int(cnt), mn, mx, raw))
            else:
                ins.append((raw, norm, int(cnt), mn, mx))
        if upd:
            con.executemany(
                "UPDATE lhb_reason_dim SET n_events=?, first_seen_date=?, last_seen_date=? WHERE reason_raw=?",
                upd)
        if ins:
            con.executemany(
                "INSERT INTO lhb_reason_dim (reason_raw, reason_norm, n_events, first_seen_date, last_seen_date) VALUES (?,?,?,?,?)",
                ins)
        summary["inserted"]["lhb_reason_dim"] = len(ins)
        summary["updated"]["lhb_reason_dim"] = len(upd)

        # update dataset_catalog counts/date range
        catalog_updates = [
            ("daily", "trade_date"),
            ("auction", "trade_date"),
            ("trading_calendar", "trade_date"),
            ("lhb_events", "trade_date"),
            ("lhb_seats", "trade_date"),
            ("lhb_institution", "trade_date"),
            ("lhb_reason_dim", None),
            ("zt_pool", "date"),
            ("zb_pool", "date"),
            ("dt_pool", "date"),
        ]
        for table, dcol in catalog_updates:
            if dcol is None:
                cnt = con.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                dmin, dmax = None, None
            else:
                cnt, dmin, dmax = con.execute(
                    f"SELECT count(*), min({dcol}), max({dcol}) FROM {table}"
                ).fetchone()
                dmin, dmax = str(dmin)[:10], str(dmax)[:10]
            con.execute("UPDATE dataset_catalog SET rows=?, date_min=?, date_max=? WHERE table_name=?",
                        [int(cnt), dmin, dmax, table])
        # notes for affected catalog rows
        note_suffix = "；2026-12-25、2026-12-28 增量补录（baostock/东财，见 data_notes）"
        for table, add_src in [("daily", None), ("auction", None), ("trading_calendar", "baostock"),
                               ("lhb_events", None), ("lhb_seats", None), ("lhb_institution", None)]:
            row = con.execute("SELECT notes, source_ids FROM dataset_catalog WHERE table_name=?", [table]).fetchone()
            if row:
                notes = row[0] or ""
                if "2026-12-25、2026-12-28 增量补录" not in notes:
                    con.execute("UPDATE dataset_catalog SET notes=? WHERE table_name=?",
                                [notes + note_suffix, table])
            if add_src:
                row = con.execute("SELECT source_ids FROM dataset_catalog WHERE table_name=?", [table]).fetchone()
                if row and add_src not in (row[0] or ""):
                    con.execute("UPDATE dataset_catalog SET source_ids=? WHERE table_name=?",
                                [(row[0] + ";" + add_src) if row[0] else add_src, table])
        for table in ("zt_pool", "zb_pool", "dt_pool"):
            row = con.execute("SELECT notes FROM dataset_catalog WHERE table_name=?", [table]).fetchone()
            if row:
                notes_cat = row[0] or ""
                add = "；2026-12-28 通达信问小达补录（北交所已剔除，见 data_notes）"
                if "2026-12-28 通达信问小达补录" not in notes_cat:
                    con.execute("UPDATE dataset_catalog SET notes=? WHERE table_name=?",
                                [notes_cat + add, table])
        drow = con.execute("SELECT notes FROM dataset_catalog WHERE table_name='daily'").fetchone()
        if drow and drow[0]:
            con.execute("UPDATE dataset_catalog SET notes=? WHERE table_name='daily'",
                        [drow[0].replace("2026-09-25..2026-12-24", "2026-09-25..2026-12-28")])
        # trading_calendar description end date
        con.execute("UPDATE dataset_catalog SET description=? WHERE table_name='trading_calendar'",
                    ["交易日历（2020-01-02..2026-12-28；2026-12-25/28 由 baostock 补录）"])
        con.execute("UPDATE dataset_catalog SET notes=? WHERE table_name='trading_calendar'",
                    ["limitpools 另有 2026-12-25 数据；2026-12-25、2026-12-28 由 baostock 补入日历；三池 12-28 已由通达信问小达补录"])

        # data_notes
        max_note_id = con.execute("SELECT coalesce(max(id),0) FROM data_notes").fetchone()[0]
        notes = [
            ("backfill", "20261225/20261228 日K与日历",
             f"2026-12-25、2026-12-28 的 trading_calendar/daily/auction 由 baostock 增量补录：daily {len(payload['daily'])} 行、"
             f"auction {len(payload['auction'])} 行、日历 {len(new_cal)} 行。价格不复权；OHLCV/换手/估值/isST/pre_close 来自 baostock；"
             f"adj_factor 延续现有后复权因子序列：无除权日沿用前一交易日因子，除权日按 pre_close*new_factor=prev_close*prev_factor 连续更新（新上市首日用 baostock hfq/raw 比值）；"
             f"涨跌幅/振幅/均价/涨跌停/量比等为派生。source_id=baostock，batch_id={batch_id}，脚本 scripts/astock/backfill_20261228.py。"),
            ("backfill", "adj_factor 口径与历史差异（19只）",
             "现有 history 中有 19 只股票截至 2026-12-24 的 adj_factor 全为 1.0，但 baostock 全历史 backAdjustFactor >1（如 000633=6.798925，最近除权在 2003 年）。"
             "为保持与既有历史连续、避免 12-25 发生无除权跳变，增量行沿用原因子；未改动 2026-12-24 及之前历史。"
             "19 只代码: 000526,000633,000670,000702,000710,000720,000757,000766,000892,000953,000995,001896,600084,600107,600198,600228,600698,600847,600876。"
             "若确认历史因子有误，需单独重算历史复权因子（本轮未做）。"),
            ("backfill", "20261225/20261228 龙虎榜",
             f"龙虎榜由东财数据中心补录 2026-12-25、2026-12-28：lhb_events {len(payload['lhb_events'])} 行、"
             f"lhb_seats {len(payload['lhb_seats'])} 行、lhb_institution {len(payload['lhb_institution'])} 行；"
             f"原始事件 85/78 条，剔除 3/3 条非A股（B股等）后入库 82/75 条；event_key/seat_key 按原口径重算，reason 维度已重算。"
             f"d1_chg 等缺失值按源端 NULL 写 missing_reason=source_null。"),
            ("backfill", "20261225/20261228 竞价缺口",
             "2026-12-25、2026-12-28 无全市场 min1 09:30/15:00 根（现有登记分钟端点 tx_kline/ths_kline 均为单只、10,450 只次成本过高；"
             "2026-12-24 同样为 source_gap），auction 表按 daily 网格建行、全部竞价字段为 NULL，"
             "flags=source_gap（停牌为 suspended;source_gap），missing_reason 逐字段注明，不填 0。"),
            ("backfill", "索引/ETF 未建表",
             "astock.db 尚无 index_daily/fund_daily 表；本次不擅改 schema，未新建表；旧 .local/history 在本机也无 index_cache/backfill。"),
        ]
        pool_src_note = "；".join(
            f"{k}: {v['file']} ({v['rows']} 行原始, fetched {v['fetched_at']})"
            for k, v in pool_pack["sources"].items())
        pool_totals = {t: con.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
                       for t in ("zt_pool", "zb_pool", "dt_pool")}
        pool_max = {t: con.execute(f"SELECT max(date) FROM {t}").fetchone()[0]
                    for t in ("zt_pool", "zb_pool", "dt_pool")}
        notes.append((
            "backfill", "20261228 三池补录（通达信问小达）",
            "2026-12-28 三池使用通达信问小达 tdx_wenda_quotes 落盘完整 rows 补录：" + pool_pack["notes"][0] + "。"
            "来源: " + pool_src_note + "；已剔除非沪深创科（北交所 920974 等）并逐行记 change_log(__row__=DROPPED_BJ)；"
            "zt_pool 最新价/当日收盘/当日涨跌幅/收盘校验、zb_pool 最新价/收盘价/涨跌幅、dt_pool 收盘价/涨跌幅/是否ST/成交额/换手率用当日 daily(baostock) 回填并在 change_log 记差异；"
            "dt_pool 流通市值无来源保留 NULL；未提供字段保留原值/空。数据源列与抓取时间对齐现有口径；"
            f"当前行数 zt_pool={pool_totals['zt_pool']}、zb_pool={pool_totals['zb_pool']}、dt_pool={pool_totals['dt_pool']}，最大日期 {pool_max}。"
        ))
        for section, item, note in notes:
            existing_note = con.execute(
                "SELECT id FROM data_notes WHERE section=? AND item=?", [section, item]
            ).fetchone()
            if existing_note:
                con.execute("UPDATE data_notes SET note=?, updated_at=? WHERE id=?",
                            [note, inserted_at, existing_note[0]])
            else:
                max_note_id += 1
                con.execute("INSERT INTO data_notes (id, section, item, note, updated_at) VALUES (?,?,?,?,?)",
                            [max_note_id, section, item, note, inserted_at])

        # build_info backfill keys
        bi = [
            ("backfill_20261228_batch_id", batch_id),
            ("backfill_20261228_at", inserted_at),
            ("backfill_20261228_script", "scripts/astock/backfill_20261228.py"),
            ("backfill_20261228_note", "2026-12-25/28 daily+auction+calendar (baostock), lhb_* (eastmoney) and 2026-12-28 three pools (TDX wenda extracted) appended; see data_notes"),
        ]
        for k, v in bi:
            if con.execute("SELECT count(*) FROM build_info WHERE key=?", [k]).fetchone()[0]:
                con.execute("UPDATE build_info SET value=? WHERE key=?", [v, k])
            else:
                con.execute("INSERT INTO build_info (key, value) VALUES (?, ?)", [k, v])

        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise
    finally:
        con.close()
    summary["at"] = inserted_at
    write_json(archive / "write_summary.json", summary)
    print(json.dumps(summary, ensure_ascii=False, indent=1, default=str))


# ---------------- verify stage ----------------
def cmd_verify(args) -> int:
    db_path = Path(args.db)
    archive = Path(args.archive)
    backup_path = Path(str(db_path) + BACKUP_SUFFIX)
    db = _duckdb()
    con = db.connect(str(db_path), read_only=True)
    failures: list[str] = []
    report: dict[str, Any] = {}

    def expect(cond: bool, msg: str):
        if not cond:
            failures.append(msg)

    try:
        # calendar
        cal = con.execute("SELECT trade_date, seq, source_id FROM trading_calendar WHERE trade_date IN (DATE '2026-12-25', DATE '2026-12-28') ORDER BY 1").fetchall()
        report["calendar"] = [(str(r[0]), r[1], r[2]) for r in cal]
        expect(len(cal) == 2, f"trading_calendar target rows {len(cal)} != 2")
        if len(cal) == 2:
            expect(cal[0][1] == 1693 and cal[1][1] == 1694, f"calendar seq {cal}")
        expect(con.execute("SELECT count(*) - count(DISTINCT trade_date) FROM trading_calendar").fetchone()[0] == 0,
               "trading_calendar duplicate dates")

        # daily
        daily_stats = {}
        for d in TARGET_DATES:
            cnt, ndup, susp = con.execute(
                "SELECT count(*), count(*)-count(DISTINCT code||'|'||market), count(*) FILTER (WHERE is_suspended=1) FROM daily WHERE trade_date=?",
                [date.fromisoformat(d)]).fetchone()
            bad_ohlc = con.execute(
                "SELECT count(*) FROM daily WHERE trade_date=? AND is_suspended=0 AND (open IS NULL OR high IS NULL OR low IS NULL OR close IS NULL OR pre_close IS NULL OR volume IS NULL OR amount IS NULL OR adj_factor IS NULL)",
                [date.fromisoformat(d)]).fetchone()[0]
            src = con.execute("SELECT source_id, count(*) FROM daily WHERE trade_date=? GROUP BY 1", [date.fromisoformat(d)]).fetchall()
            daily_stats[d] = {"rows": cnt, "dups": ndup, "suspended": susp, "missing_ohlc": bad_ohlc, "sources": src}
            expect(cnt == 5225, f"daily {d} rows {cnt} != 5225")
            expect(ndup == 0, f"daily {d} duplicate keys {ndup}")
            expect(bad_ohlc == 0, f"daily {d} non-suspended rows missing OHLCV/adj_factor: {bad_ohlc}")
        report["daily"] = daily_stats
        # recompute derived checks on target dates
        formula_bad = con.execute(
            """SELECT count(*) FROM daily
               WHERE trade_date IN (DATE '2026-12-25', DATE '2026-12-28') AND is_suspended=0
                 AND (abs(pct_chg - (close-pre_close)/pre_close*100) > 1e-6
                      OR abs(change - (close-pre_close)) > 1e-9
                      OR abs(avg_price - amount/volume) > 1e-3)"""
        ).fetchone()[0]
        expect(formula_bad == 0, f"daily derived formula mismatches: {formula_bad}")
        # limit prices
        limit_bad = 0
        for row in con.execute(
            """SELECT limit_rule, pre_close, limit_up_price, limit_down_price, close, limit_up_flag, limit_down_flag
               FROM daily WHERE trade_date IN (DATE '2026-12-25', DATE '2026-12-28') AND is_suspended=0"""
        ).fetchall():
            rule, pre, lu, ld, close, luf, ldf = row
            pct = _limit_pct(rule)
            if pct is not None:
                if abs(_floor2(pre * (1 + pct / 100)) - lu) > 1e-9 or abs(_floor2(pre * (1 - pct / 100)) - ld) > 1e-9:
                    limit_bad += 1
                if luf != (1 if close >= lu - 0.0001 else 0) or ldf != (1 if close <= ld + 0.0001 else 0):
                    limit_bad += 1
            elif rule == "new_listing_no_limit":
                if lu is not None or ld is not None:
                    limit_bad += 1
        expect(limit_bad == 0, f"limit price/flag mismatches: {limit_bad}")
        # adj_factor continuity vs 12-24 for non-ex-event codes
        af_rows = con.execute(
            """WITH prev AS (
                 SELECT code, close AS pclose, adj_factor AS paf FROM daily WHERE trade_date=DATE '2026-12-24'
               )
               SELECT d.code, d.pre_close, p.pclose, d.adj_factor, p.paf, d.trade_date
               FROM daily d JOIN prev p USING (code)
               WHERE d.trade_date IN (DATE '2026-12-25', DATE '2026-12-28') AND d.is_suspended=0
                 AND abs(d.pre_close - p.pclose) < 1e-9 AND d.trade_date=DATE '2026-12-25'"""
        ).fetchall()
        af_bad = [r for r in af_rows if r[3] is None or r[4] is None or abs(r[3] - r[4]) > 1e-6]
        expect(len(af_bad) == 0, f"adj_factor changed without ex-event on 12-25: {len(af_bad)}")
        af28_rows = con.execute(
            """WITH prev AS (
                 SELECT code, close AS pclose, adj_factor AS paf FROM daily WHERE trade_date=DATE '2026-12-25'
               )
               SELECT d.code, d.adj_factor, p.paf FROM daily d JOIN prev p USING (code)
               WHERE d.trade_date=DATE '2026-12-28' AND d.is_suspended=0 AND abs(d.pre_close - p.pclose) < 1e-9"""
        ).fetchall()
        af_bad2 = [r for r in af28_rows if r[1] is None or r[2] is None or abs(r[1] - r[2]) > 1e-6]
        expect(len(af_bad2) == 0, f"adj_factor changed without ex-event on 12-28: {len(af_bad2)}")
        report["adj_factor"] = {"12_25_checked": len(af_rows), "12_25_changed": len(af_bad),
                                "12_28_checked": len(af28_rows), "12_28_changed": len(af_bad2)}

        # auction
        for d in TARGET_DATES:
            cnt, ndup, nonnull = con.execute(
                "SELECT count(*), count(*)-count(DISTINCT code||'|'||market), count(open_auction_price)+count(close_auction_price) FROM auction WHERE trade_date=?",
                [date.fromisoformat(d)]).fetchone()
            flags = con.execute("SELECT flags, count(*) FROM auction WHERE trade_date=? GROUP BY 1", [date.fromisoformat(d)]).fetchall()
            expect(cnt == 5225, f"auction {d} rows {cnt} != 5225")
            expect(ndup == 0, f"auction {d} duplicate keys {ndup}")
            expect(nonnull == 0, f"auction {d} has non-null auction values despite source_gap")
            report.setdefault("auction", {})[d] = {"rows": cnt, "flags": flags}

        # LHB
        lhb_report = {}
        for d in TARGET_DATES:
            for t, keycol in (("lhb_events", "event_key"), ("lhb_seats", "seat_key"), ("lhb_institution", None)):
                if keycol:
                    cnt, ndup = con.execute(
                        f"SELECT count(*), count(*)-count(DISTINCT {keycol}) FROM {t} WHERE trade_date=?", [d]).fetchone()
                else:
                    cnt, ndup = con.execute(
                        "SELECT count(*), count(*)-count(DISTINCT code||'|'||reason_raw) FROM lhb_institution WHERE trade_date=?", [d]).fetchone()
                lhb_report.setdefault(d, {})[t] = {"rows": cnt, "dups": ndup}
                expect(ndup == 0, f"{t} {d} duplicates {ndup}")
            sides = con.execute("SELECT DISTINCT side FROM lhb_seats WHERE trade_date=?", [d]).fetchall()
            expect(all(r[0] in ("BUY", "SELL") for r in sides), f"lhb_seats {d} bad side {sides}")
        report["lhb"] = lhb_report
        dim_mismatch = con.execute(
            """SELECT count(*) FROM lhb_reason_dim d
               FULL OUTER JOIN (SELECT reason_raw, count(*) c, min(trade_date) mn, max(trade_date) mx
                                FROM lhb_events GROUP BY 1) e USING (reason_raw)
               WHERE d.reason_raw IS NULL OR e.reason_raw IS NULL OR d.n_events<>e.c
                  OR d.first_seen_date<>e.mn OR d.last_seen_date<>e.mx"""
        ).fetchone()[0]
        expect(dim_mismatch == 0, f"lhb_reason_dim inconsistent rows: {dim_mismatch}")
        report["lhb_reason_dim"] = {"rows": con.execute("SELECT count(*) FROM lhb_reason_dim").fetchone()[0],
                                    "mismatch": dim_mismatch}

        # backup untouched check <= 2026-12-24
        untouched = {}
        if backup_path.is_file():
            con.execute(f"ATTACH '{backup_path}' AS bak (READ_ONLY)")
            for t, dcol in (("daily", "trade_date"), ("auction", "trade_date"), ("lhb_events", "trade_date"),
                            ("lhb_seats", "trade_date"), ("lhb_institution", "trade_date")):
                if t in ("lhb_events", "lhb_seats", "lhb_institution"):
                    q = f"SELECT count(*) FROM {t} WHERE {dcol} <= '2026-12-24'"
                    q2 = f"SELECT count(*) FROM bak.{t} WHERE {dcol} <= '2026-12-24'"
                else:
                    q = f"SELECT count(*) FROM {t} WHERE {dcol} <= DATE '2026-12-24'"
                    q2 = f"SELECT count(*) FROM bak.{t} WHERE {dcol} <= DATE '2026-12-24'"
                a, b = con.execute(q).fetchone()[0], con.execute(q2).fetchone()[0]
                untouched[t] = (int(a), int(b))
                expect(a == b, f"{t} <=2026-12-24 changed: {a} vs backup {b}")
            for t in ("zt_pool", "zb_pool", "dt_pool"):
                a, b = con.execute(f"SELECT count(*) FROM {t} WHERE date <= '20261225'").fetchone()[0], con.execute(f"SELECT count(*) FROM bak.{t} WHERE date <= '20261225'").fetchone()[0]
                untouched[t] = (int(a), int(b))
                expect(a == b, f"{t} <=20261225 changed: {a} vs backup {b}")
                a2, b2 = con.execute(f"SELECT count(*) FROM (SELECT * FROM {t} WHERE date='20261225' EXCEPT SELECT * FROM bak.{t} WHERE date='20261225')").fetchone()[0], con.execute(f"SELECT count(*) FROM (SELECT * FROM bak.{t} WHERE date='20261225' EXCEPT SELECT * FROM {t} WHERE date='20261225')").fetchone()[0]
                expect(a2 == 0 and b2 == 0, f"{t} 20261225 rows differ from backup: {a2}/{b2}")
            con.execute("DETACH bak")
        else:
            failures.append("backup file missing")
        report["historical_unchanged"] = untouched

        # TDX cross-check
        cross = {}
        for d in TARGET_DATES:
            p = archive / "tdx_crosscheck" / f"{d}.json"
            if not p.is_file():
                cross[d] = {"status": "missing_tdx_archive"}
                continue
            tdx_rows = {(r["market"], r["code"]): r for r in read_json(p)["rows"]}
            db_rows = {(r[1], r[0]): r for r in con.execute(
                "SELECT code, market, open, high, low, close, volume, amount FROM daily WHERE trade_date=? AND is_suspended=0",
                [date.fromisoformat(d)]).fetchall()}
            common = sorted(set(tdx_rows) & set(db_rows))
            close_bad = vol_bad = amt_bad = 0
            samples = []
            for c in common:
                tr, dr = tdx_rows[c], db_rows[c]
                # dr: (code, market, open, high, low, close, volume, amount) -> close index 5, volume 6, amount 7
                if tr.get("close") is None or dr[5] is None or abs(tr["close"] - dr[5]) > 0.005:
                    close_bad += 1
                    if len(samples) < 5:
                        samples.append((c, "close", tr.get("close"), dr[5]))
                if tr.get("volume") is not None and dr[6] is not None and abs(tr["volume"] - dr[6]) > max(1.0, abs(dr[6]) * 1e-6):
                    vol_bad += 1
                    if len(samples) < 5:
                        samples.append((c, "volume", tr.get("volume"), dr[6]))
                if tr.get("amount") is not None and dr[7] is not None and abs(tr["amount"] - dr[7]) > max(10.0, abs(dr[7]) * 1e-6):
                    amt_bad += 1
                    if len(samples) < 5:
                        samples.append((c, "amount", tr.get("amount"), dr[7]))
            cross[d] = {"tdx_rows": len(tdx_rows), "compared": len(common),
                        "only_db": len(set(db_rows) - set(tdx_rows)),
                        "close_mismatch": close_bad, "volume_mismatch": vol_bad,
                        "amount_mismatch": amt_bad, "samples": samples}
            expect(len(common) >= 5200, f"TDX cross-check {d} compared only {len(common)}")
            expect(close_bad == 0, f"TDX cross-check {d} close mismatches {close_bad}")
        report["tdx_crosscheck"] = cross

        # three pools 2026-12-28
        pool_report = {}
        for t, expected in (("zt_pool", 53), ("zb_pool", 22), ("dt_pool", 59)):
            cnt, ndup = con.execute(
                f"SELECT count(*), count(*)-count(DISTINCT 代码) FROM {t} WHERE date='20261228'"
            ).fetchone()
            bad_dates = con.execute(
                f"SELECT count(*) FROM {t} WHERE date='20261228' AND (length(代码)<>6 OR length(date)<>8)"
            ).fetchone()[0]
            bj = con.execute(
                f"SELECT count(*) FROM {t} WHERE date='20261228' AND (市场='2' OR 代码 LIKE '920%' OR 代码 LIKE '43%' OR 代码 LIKE '83%' OR 代码 LIKE '87%' OR 代码 LIKE '88%')"
            ).fetchone()[0]
            pool_report[t] = {"rows": cnt, "dups": ndup, "bad_format": bad_dates, "bj_rows": bj}
            expect(cnt == expected, f"{t} 20261228 rows {cnt} != {expected}")
            expect(ndup == 0, f"{t} 20261228 duplicate codes {ndup}")
            expect(bad_dates == 0, f"{t} 20261228 bad code/date format {bad_dates}")
            expect(bj == 0, f"{t} 20261228 BJ rows {bj}")
        # reconcile pool close / pct with daily for 2026-12-28
        zt_bad = con.execute(
            """SELECT count(*) FROM zt_pool z JOIN daily d ON d.code=z.代码 AND d.trade_date=DATE '2026-12-28'
               WHERE z.date='20261228' AND (abs(z.当日收盘-d.close)>1e-6
                 OR abs(z.当日涨跌幅-round(d.pct_chg,2))>1e-6 OR z.收盘校验<>'ok'
                 OR abs(z.最新价-d.close)>1e-6)"""
        ).fetchone()[0]
        zb_bad = con.execute(
            """SELECT count(*) FROM zb_pool z JOIN daily d ON d.code=z.代码 AND d.trade_date=DATE '2026-12-28'
               WHERE z.date='20261228' AND (abs(z.收盘价-d.close)>1e-6
                 OR abs(z.涨跌幅-round(d.pct_chg,2))>1e-6 OR abs(z.最新价-d.close)>1e-6)"""
        ).fetchone()[0]
        dt_bad = con.execute(
            """SELECT count(*) FROM dt_pool z JOIN daily d ON d.code=z.代码 AND d.trade_date=DATE '2026-12-28'
               WHERE z.date='20261228' AND (abs(z.收盘价-d.close)>1e-6
                 OR abs(z.涨跌幅-d.pct_chg)>1e-6 OR z.是否ST<>d.is_st
                 OR abs(z.成交额-d.amount)>1e-3 OR abs(z.换手率-d.turnover_rate)>1e-6)"""
        ).fetchone()[0]
        expect(zt_bad == 0, f"zt_pool 20261228 daily reconcile mismatches {zt_bad}")
        expect(zb_bad == 0, f"zb_pool 20261228 daily reconcile mismatches {zb_bad}")
        expect(dt_bad == 0, f"dt_pool 20261228 daily reconcile mismatches {dt_bad}")
        cl_pool = con.execute(
            "SELECT table_name, column_name, count(*) FROM change_log WHERE date='20261228' GROUP BY 1,2 ORDER BY 1,2"
        ).fetchall()
        cl_bj = con.execute(
            "SELECT count(*) FROM change_log WHERE date='20261228' AND column_name='__row__' AND new_value='DROPPED_BJ'"
        ).fetchone()[0]
        expect(len(cl_pool) > 0, "change_log has no 20261228 pool entries")
        expect(cl_bj == 1, f"change_log DROPPED_BJ count {cl_bj} != 1")
        pool_report["reconcile"] = {"zt_bad": zt_bad, "zb_bad": zb_bad, "dt_bad": dt_bad,
                                    "change_log": [(r[0], r[1], r[2]) for r in cl_pool]}
        pool_report["dt_float_mv_null"] = con.execute(
            "SELECT count(*) FROM dt_pool WHERE date='20261228' AND 流通市值 IS NULL").fetchone()[0]
        report["three_pool_20261228"] = pool_report
        report["three_pools_max_date"] = {t: con.execute(f"SELECT max(date) FROM {t}").fetchone()[0]
                                           for t in ("zt_pool", "zb_pool", "dt_pool")}

        # dataset_catalog consistency for affected tables
        cat_bad = []
        for t in ("daily", "auction", "trading_calendar", "lhb_events", "lhb_seats", "lhb_institution",
                  "lhb_reason_dim", "zt_pool", "zb_pool", "dt_pool"):
            actual = con.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
            listed = con.execute("SELECT rows FROM dataset_catalog WHERE table_name=?", [t]).fetchone()
            if not listed or int(listed[0]) != int(actual):
                cat_bad.append((t, actual, listed[0] if listed else None))
        expect(len(cat_bad) == 0, f"dataset_catalog row counts stale: {cat_bad}")
        report["dataset_catalog_stale"] = cat_bad
        report["index_fund_tables"] = {
            "index_daily": False, "fund_daily": False,
            "note": "no such tables in astock.db; schema left unchanged",
        }
        report["tables"] = {
            t: con.execute(f"SELECT count(*), max({dcol}) FROM {t}").fetchone()
            for t, dcol in (("daily", "trade_date"), ("auction", "trade_date"), ("trading_calendar", "trade_date"),
                            ("lhb_events", "trade_date"), ("lhb_seats", "trade_date"), ("lhb_institution", "trade_date"))
        }
        report["tables"] = {k: {"rows": int(v[0]), "max": str(v[1])} for k, v in report["tables"].items()}
    finally:
        con.close()

    report["failures"] = failures
    report["ok"] = len(failures) == 0
    write_json(archive / "verify_report.json", report)
    print(json.dumps(report, ensure_ascii=False, indent=1, default=str))
    return 0 if report["ok"] else 1


def main() -> None:
    p = argparse.ArgumentParser(description="Backfill astock.db for 2026-12-25 and 2026-12-28")
    p.add_argument("--db", default=str(DEFAULT_DB))
    p.add_argument("--archive", default=str(DEFAULT_ARCHIVE))
    p.add_argument("--force", action="store_true", help="refetch even if archive exists")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("fetch", "fetch-daily", "fetch-lhb", "fetch-tdx", "write", "verify", "all"):
        sp = sub.add_parser(name)
        sp.add_argument("--db", default=p.get_default("db"))
        sp.add_argument("--archive", default=p.get_default("archive"))
        sp.add_argument("--force", action="store_true")
    args = p.parse_args()
    if args.cmd in ("fetch", "fetch-daily", "all"):
        cmd_fetch_daily(args)
    if args.cmd in ("fetch", "fetch-lhb", "all"):
        cmd_fetch_lhb(args)
    if args.cmd in ("fetch", "fetch-tdx", "all"):
        cmd_fetch_tdx(args)
    if args.cmd in ("write", "all"):
        cmd_write(args)
    if args.cmd in ("verify", "all"):
        rc = cmd_verify(args)
        if rc:
            raise SystemExit(rc)


if __name__ == "__main__":
    main()
