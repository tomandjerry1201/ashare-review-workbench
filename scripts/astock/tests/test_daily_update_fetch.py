#!/usr/bin/env python3
"""scripts/astock/daily_update_fetch.py 离线单元测试（假 baostock/腾讯/同花顺模块，不联网）。

覆盖：
- daily 空记录不写入续跑 JSONL（先空后正常可恢复）；
- 单股空行只重试该股；旧版空记录缓存被清理并重取；
- 新股 basic 失败不静默、不缓存缺名、record 写入 universe name 兜底；
- 指数/基金主源返回非空但缺目标日时继续尝试备源(ths_kline)。
"""
from __future__ import annotations

import contextlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS_DIR = HERE.parent
DATA_SCRIPTS = SCRIPTS_DIR.parents[1] / ".agents" / "skills" / "data-access" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))
sys.path.insert(0, str(DATA_SCRIPTS))

import daily_update_fetch as h  # noqa: E402

DAY = "2026-12-29"
PREV = "2026-12-28"


class FakeDF:
    def __init__(self, rows):
        self.rows = rows

    def to_dict(self, orient="records"):
        return [dict(r) for r in self.rows]


class FakeBSState:
    def __init__(self):
        self.empty_all = False
        self.empty_codes: set[str] = set()
        self.fail_basic = False
        self.basic_calls: list[str] = []
        self.kline_calls: list[str] = []
        self.universe = [
            {"code": "sh.600001", "code_name": "测试一", "tradeStatus": "1"},
            {"code": "sz.000001", "code_name": "测试二", "tradeStatus": "1"},
        ]


class FakeBSClient:
    def __init__(self, state: FakeBSState):
        self.state = state

    def query_all_stock(self, day=None):
        return list(self.state.universe)

    def query_stock_basic(self, code=None):
        self.state.basic_calls.append(str(code))
        if self.state.fail_basic:
            raise RuntimeError("basic boom")
        digits = str(code).split(".")[-1]
        if digits == "000001":
            return [{"code": code, "code_name": "测试二", "ipoDate": "2026-12-20", "type": "1", "status": "1"}]
        return [{"code": code, "code_name": "测试一", "ipoDate": "2020-01-02", "type": "1", "status": "1"}]

    def query_history_k_data_plus(self, code, fields, start_date=None, end_date=None, frequency="d", adjustflag="3"):
        self.state.kline_calls.append(str(code))
        digits = str(code).split(".")[-1]
        if self.state.empty_all or digits in self.state.empty_codes:
            return []
        if "preclose" in fields:
            if not any(r.get("date") == start_date for r in []):
                pass
            return [{
                "date": start_date, "code": code, "open": "10", "high": "11", "low": "9",
                "close": "10.5", "preclose": "10", "volume": "1000", "amount": "10500",
                "turn": "1.2", "tradestatus": "1", "pctChg": "5", "isST": "0",
                "peTTM": "10", "pbMRQ": "1", "psTTM": "1", "pcfNcfTTM": "1",
            }]
        return [{"date": start_date, "close": "10.5"}]


@contextlib.contextmanager
def fake_bs_session(state: FakeBSState):
    yield FakeBSClient(state)


class HelperTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.work = self.tmp.name
        self.state = FakeBSState()
        self.orig_modules = {}
        import types

        entries = {name: mod for name, mod in sys.modules.items()}
        self._saved_modules = entries

        fake_bs = types.ModuleType("sources.baostock_src")
        fake_bs._rs_rows = lambda rs: rs
        fake_bs.bs_session = lambda: fake_bs_session(self.state)
        sys.modules["sources.baostock_src"] = fake_bs

        self._orig_sleep = h.time.sleep
        h.time.sleep = lambda _x: None

    def tearDown(self):
        h.time.sleep = self._orig_sleep
        for name in ("sources.baostock_src", "sources.astock_ported", "sources.astock_defaults"):
            if name in self._saved_modules:
                sys.modules[name] = self._saved_modules[name]
            else:
                sys.modules.pop(name, None)
        self.tmp.cleanup()

    def daily_task(self, **args):
        return {"task": "daily", "date": DAY, "args": args, "work_dir": self.work, "out_dir": None}


class DailyResumeTests(HelperTestBase):
    def test_empty_then_ok(self):
        self.state.empty_all = True
        r1 = h.task_daily(self.daily_task(force=True))
        self.assertNotEqual(r1["status"], "ok")
        self.assertTrue(r1["errors"])
        jsonl = Path(self.work) / "daily" / DAY / "baostock_daily.jsonl"
        self.assertFalse(jsonl.is_file() and jsonl.read_text().strip(), "空记录不得写入续跑缓存")

        self.state.empty_all = False
        r2 = h.task_daily(self.daily_task())
        self.assertEqual(r2["status"], "ok", r2)
        lines = [json.loads(x) for x in jsonl.read_text().splitlines() if x.strip()]
        self.assertEqual(sorted(x["code"] for x in lines), ["000001", "600001"])
        for rec in lines:
            self.assertTrue(any(r.get("date") == DAY for r in rec["rows_raw"]))
            self.assertTrue(rec.get("name"), "record 应带 universe name 兜底")

    def test_single_empty_and_stale_cache(self):
        self.state.empty_codes = {"000001"}
        r1 = h.task_daily(self.daily_task())
        self.assertEqual(r1["status"], "partial")
        self.assertEqual([e["code"] for e in r1["errors"]], ["000001"])
        jsonl = Path(self.work) / "daily" / DAY / "baostock_daily.jsonl"
        lines = [json.loads(x) for x in jsonl.read_text().splitlines() if x.strip()]
        self.assertEqual([x["code"] for x in lines], ["600001"])
        before_calls = len(self.state.kline_calls)

        self.state.empty_codes = set()
        r2 = h.task_daily(self.daily_task())
        self.assertEqual(r2["status"], "ok", r2)
        # 只重试之前空的那只，不重复抓已完成的 600001
        new_calls = self.state.kline_calls[before_calls:]
        self.assertIn("sz.000001", new_calls)
        self.assertNotIn("sh.600001", new_calls)
        lines2 = [json.loads(x) for x in jsonl.read_text().splitlines() if x.strip()]
        self.assertEqual(sorted(x["code"] for x in lines2), ["000001", "600001"])

        # 旧版坏缓存（rows_raw 为空）应被丢弃并重取
        bad_lines = []
        for rec in lines2:
            if rec["code"] == "600001":
                rec = {**rec, "rows_raw": []}
            bad_lines.append(json.dumps(rec, ensure_ascii=False))
        jsonl.write_text("\n".join(bad_lines) + "\n", encoding="utf-8")
        before = len(self.state.kline_calls)
        r3 = h.task_daily(self.daily_task())
        self.assertEqual(r3["status"], "ok", r3)
        self.assertIn("sh.600001", self.state.kline_calls[before:])
        lines3 = [json.loads(x) for x in jsonl.read_text().splitlines() if x.strip()]
        self.assertEqual(sorted(x["code"] for x in lines3), ["000001", "600001"])
        for rec in lines3:
            self.assertTrue(any(r.get("date") == DAY for r in rec["rows_raw"]))

    def test_basic_failure_not_cached_and_name_fallback(self):
        self.state.fail_basic = True
        r1 = h.task_daily(self.daily_task(force=True, known_codes=[]))
        # basic 失败不阻塞日K写入：状态仍 ok，basic_errors 单独记录
        self.assertEqual(r1["status"], "ok", r1)
        self.assertTrue(r1["basic_errors"])
        self.assertEqual(r1["errors"], [])
        basics_path = Path(self.work) / "daily" / DAY / "basics.json"
        self.assertEqual(json.loads(basics_path.read_text() or "{}"), {}, "失败不得缓存 basics")
        pending_path = Path(self.work) / "basics_pending.json"
        self.assertTrue(pending_path.is_file())
        self.assertEqual(sorted(json.loads(pending_path.read_text()).keys()), ["000001", "600001"])
        jsonl = Path(self.work) / "daily" / DAY / "baostock_daily.jsonl"
        recs = {json.loads(x)["code"]: json.loads(x) for x in jsonl.read_text().splitlines() if x.strip()}
        self.assertEqual(recs["600001"]["name"], "测试一", "record 应写入 universe name 兜底")
        self.assertEqual(recs["000001"]["name"], "测试二")
        self.assertIsNone(recs["600001"]["list_date"])
        self.assertTrue(recs["600001"]["basic_missing"])

        # 重跑：即使库中已有这些代码(known_codes 含它们)，pending 仍会重试 basic 并补全
        self.state.fail_basic = False
        before_calls = len(self.state.basic_calls)
        r2 = h.task_daily(self.daily_task(known_codes=["600001", "000001"]))
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["basic_errors"], [])
        self.assertEqual(json.loads(pending_path.read_text()), {})
        self.assertGreater(len(self.state.basic_calls), before_calls)
        basics = json.loads(basics_path.read_text())
        self.assertEqual(sorted(basics.keys()), ["000001", "600001"])
        r3 = h.task_daily(self.daily_task(force=True, known_codes=["600001", "000001"]))
        self.assertEqual(r3["status"], "ok", r3)
        recs3 = {json.loads(x)["code"]: json.loads(x) for x in jsonl.read_text().splitlines() if x.strip()}
        self.assertEqual(recs3["600001"]["list_date"], "2020-01-02")


@contextlib.contextmanager
def fake_kline_capture(out_dir, source, endpoint):
    class Cap:
        last_raw_ref = None
    yield Cap()


class KlineFallbackTests(HelperTestBase):
    def setUp(self):
        super().setUp()
        import types

        def tx_missing_target(code, period="day", adjust=None, start=None, end=None, count=320):
            return FakeDF([{"date": PREV, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 10, "amount": 100}])

        def ths_with_target(code, period="day", adjust="", start=None, end=None):
            return FakeDF([
                {"date": PREV, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 10, "amount": 100},
                {"date": DAY, "open": 1, "high": 2, "low": 1, "close": 1.5, "volume": 20, "amount": 200},
            ])

        fake_ported = types.ModuleType("sources.astock_ported")
        fake_ported.tencent_kline = tx_missing_target
        fake_defaults = types.ModuleType("sources.astock_defaults")
        fake_defaults.ths_kline = ths_with_target
        sys.modules["sources.astock_ported"] = fake_ported
        sys.modules["sources.astock_defaults"] = fake_defaults

        # patch capture/record_raw used inside helper functions
        self._orig_capture = h.__dict__.get("capture")
        h.__dict__["capture"] = fake_kline_capture

    def test_index_falls_back_when_primary_missing_target(self):
        # _fetch_one_kline imports capture inside function from sources._http; patch module attrs
        from sources import _http
        orig_capture, orig_record = _http.capture, _http.record_raw
        _http.capture = fake_kline_capture
        _http.record_raw = lambda *a, **k: None
        try:
            got = h._fetch_one_kline("sh000001", "2026-12-15", DAY, "tx", None, target_date=DAY)
            self.assertTrue(got["ok"], got)
            self.assertEqual(got["source_id"], "ths_kline")
            self.assertTrue(any(a["endpoint"] == "tx_kline" and "目标日" in a["error"] for a in got["attempts"]))
            res = h.task_index({
                "date": DAY,
                "args": {"indices": [{"code": "000001", "market": "SH", "name": "上证指数", "prefix": "sh000001", "prefer": "tx"}]},
                "out_dir": None,
            })
            self.assertEqual(res["status"], "ok", res)
            self.assertEqual(res["results"][0]["source_id"], "ths_kline")
            self.assertFalse(res["missing"])
        finally:
            _http.capture, _http.record_raw = orig_capture, orig_record

    def test_fund_falls_back_when_primary_missing_target(self):
        from sources import _http
        orig_capture, orig_record = _http.capture, _http.record_raw
        _http.capture = fake_kline_capture
        _http.record_raw = lambda *a, **k: None
        try:
            res = h.task_fund({
                "date": DAY,
                "args": {"pairs": [{"code": "589998", "adjustment": "none", "market": "SH", "prefix": "sh589998"}]},
                "out_dir": None,
            })
            self.assertEqual(res["status"], "ok", res)
            self.assertEqual(res["results"][0]["source_id"], "ths_kline")
            self.assertTrue(any(a["endpoint"] == "tx_kline" and "目标日" in a["error"] for a in res["results"][0]["attempts"]))
            self.assertFalse(res["missing"])
        finally:
            _http.capture, _http.record_raw = orig_capture, orig_record


class MinuteTaskTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.work = self.tmp.name
        self._saved_modules = dict(sys.modules)
        import types

        calls = []
        self.calls = calls

        def fake_ths_kline(code, period="m1", start=None, end=None):
            calls.append((code, period, start, end))
            if str(code) == "600000":
                raise RuntimeError("upstream boom")
            if str(code) == "000002":
                return FakeDF([{"datetime": "2026-12-28 09:30", "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1, "amount": 1}])
            return FakeDF([
                {"datetime": "2026-12-29 09:30", "open": 12.3, "high": 12.3, "low": 12.3, "close": 12.3, "volume": 355900.0, "amount": 4377570.0},
                {"datetime": "2026-12-29 09:31", "open": 12.3, "high": 12.31, "low": 12.29, "close": 12.3, "volume": 1937193.0, "amount": 23841633.0},
                {"datetime": "2026-12-29 15:00", "open": 12.14, "high": 12.14, "low": 12.14, "close": 12.14, "volume": 822670.0, "amount": 9987200.0},
            ])

        fake_defaults = types.ModuleType("sources.astock_defaults")
        fake_defaults.ths_kline = fake_ths_kline
        sys.modules["sources.astock_defaults"] = fake_defaults
        fake_ported = types.ModuleType("sources.astock_ported")

        def fake_tencent_kline(code, period="m1", count=320):
            raise ValueError("腾讯 m1 目标日不足(测试)")

        fake_ported.tencent_kline = fake_tencent_kline
        sys.modules["sources.astock_ported"] = fake_ported
        self._orig_sleep = h.time.sleep
        h.time.sleep = lambda _x: None

    def tearDown(self):
        h.time.sleep = self._orig_sleep
        for name in ("sources.astock_defaults", "sources.astock_ported", "sources.baostock_src"):
            if name in self._saved_modules:
                sys.modules[name] = self._saved_modules[name]
            else:
                sys.modules.pop(name, None)
        self.tmp.cleanup()

    def test_minute_writes_gzip_jsonl_and_records_missing(self):
        import gzip
        res = h.task_minute({
            "task": "minute",
            "date": DAY,
            "args": {"codes": [{"code": "000001", "market": "SZ"}, {"code": "600000", "market": "SH"}, {"code": "000002", "market": "SZ"}], "workers": 2},
            "work_dir": self.work,
        })
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["status"], "partial")
        self.assertEqual(res["codes_requested"], 3)
        self.assertEqual(res["codes_fetched"], 1)
        self.assertEqual(res["codes_missing"], 2)
        self.assertEqual(res["rows"], 3)
        self.assertEqual(res["source"], "ths_kline+tx_kline_approx")
        self.assertTrue(Path(res["m1_file"]).is_file())
        self.assertEqual(list((Path(self.work) / "minute").glob("*.tmp")), [])
        lines = gzip.open(res["m1_file"], "rt", encoding="utf-8").read().splitlines()
        self.assertEqual(len(lines), 3)
        first = json.loads(lines[0])
        self.assertEqual(first["code"], "000001")
        self.assertEqual(first["market"], "SZ")
        self.assertEqual(first["trade_date"], DAY)
        self.assertEqual(first["timestamp"], f"{DAY} 09:30:00")
        self.assertEqual(first["volume"], 355900)
        self.assertAlmostEqual(first["amount"], 4377570.0)
        self.assertEqual(first["source_id"], "ths_kline")
        missing_codes = {m["code"] for m in res["missing"]}
        self.assertEqual(missing_codes, {"600000", "000002"})
        self.assertTrue(any("boom" in m["error"] for m in res["missing"]))


if __name__ == "__main__":
    unittest.main()
