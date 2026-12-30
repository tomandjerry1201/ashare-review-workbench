"""短线历史端点本地上下文(ASTOCK_SHORTLINE_LOCAL_CONTEXT):零网络验证。

编排层在 DuckDB 覆盖的已收盘历史日期生成上下文 JSON 传给 Python;这里构造 fixture,
mock 掉所有网络入口确保一个都不调用,并核对输出结构与关键数值口径。
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from common import TZ_SH
from test_registry_sources import _ctx
from sources import iwencai
from sources import mappers_shortline as M
from sources import shortline as S
from sources import shortline_boards as B
from sources import shortline_emotion as E
from sources import shortline_facts as F
from sources import shortline_structure as ST
from sources import shortline_themes as T


DATES = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28"]
DAY = "2026-12-28"
PREV = "2026-12-25"


def _zt(code: str, boards: int, *, name: str = "", first: str = "093000", last: str | None = None,
        broken: int = 0, sector: str = "甲", ret: float = 10.0, stat: str | None = None) -> dict:
    return {"code": code, "name": name or f"股{code}", "ret": ret, "close": 11.0, "turnover": 5.0,
            "sector": sector, "amount": 1e8, "float_cap": 5e9, "seal_fund": 2e7,
            "first_seal": first, "last_seal": last or first, "broken_times": broken,
            "boards": boards, "zt_stat": stat}


def _zb(code: str, *, sector: str = "甲", first: str = "100000", broken: int = 1, ret: float = 3.0) -> dict:
    return {"code": code, "name": f"股{code}", "ret": ret, "close": 10.0, "turnover": 8.0, "sector": sector,
            "limit_price": None, "first_seal": first, "broken_times": broken, "amplitude": None, "zt_stat": None}


def _dt(code: str, *, sector: str = "乙", ret: float = -10.0, consec: int = 1) -> dict:
    return {"code": code, "name": f"股{code}", "ret": ret, "close": 5.0, "turnover": 3.0, "sector": sector,
            "seal_fund": 1e7, "last_seal": "093000", "consec_dt": consec, "open_times": 0}


def _settled(code: str, ret: float | None, prev_boards: int, *, sector: str = "甲", seal: str = "093000",
             stat: str | None = None) -> dict:
    return {"code": code, "name": f"股{code}", "ret": ret, "prev_boards": prev_boards, "seal_time": seal,
            "sector": sector, "zt_stat": stat, "close": None, "limit_price": None, "turnover": 5.0}


def local_payload() -> dict:
    zt = {
        "2026-12-23": [_zt("600001", 2, first="092500", sector="半导体"), _zt("600002", 1, first="093000", sector="银行")],
        "2026-12-24": [_zt("600001", 3, first="092500", sector="半导体"), _zt("600002", 2, first="093100", broken=1, sector="银行"),
                       _zt("600004", 1, first="100000", sector="银行")],
        "2026-12-25": [_zt("600001", 4, first="092500", sector="半导体"), _zt("600004", 2, first="093000", sector="银行"),
                       _zt("600005", 1, first="093500", sector="机器人"), _zt("600006", 1, first="094000", sector="机器人", stat="3天2板"),
                       _zt("600013", 1, first="094500", sector="医药")],
        DAY: [_zt("600001", 5, first="092500", sector="半导体"), _zt("600004", 3, first="093000", sector="银行"),
              _zt("600005", 2, first="093500", broken=1, sector="机器人"),
              _zt("600007", 1, first="093500", sector="半导体"),
              _zt("600006", 1, first="143500", broken=2, sector="机器人", stat="3天2板")],
    }
    zb = {
        "2026-12-23": [_zb("600009", sector="甲")],
        "2026-12-24": [_zb("600009", sector="甲")],
        "2026-12-25": [_zb("600008", sector="机器人")],
        DAY: [_zb("600008", sector="机器人", first="100000", broken=2, ret=3.5),
              _zb("600011", sector="银行", first="103000", broken=1, ret=1.5)],
    }
    dt = {
        "2026-12-23": [],
        "2026-12-24": [_dt("600010", sector="乙")],
        "2026-12-25": [_dt("600010", sector="乙", consec=2)],
        DAY: [_dt("600010", sector="乙", consec=3)],
    }
    reasons = {
        "2026-12-24": {"600001": "芯片", "600002": "银行", "600004": "银行"},
        "2026-12-25": {"600001": "芯片+算力", "600004": "芯片", "600005": "机器人", "600006": "机器人+减速器", "600013": "医药"},
        DAY: {"600001": "芯片+算力+国企改革", "600004": "芯片", "600005": "机器人+国产替代",
              "600006": "机器人+减速器+芯片", "600007": "芯片+存储"},
    }
    settled = {
        DAY: {"rows": [
            _settled("600001", 10.0, 4, sector="半导体", seal="092500"),
            _settled("600004", -5.5, 2, sector="银行", seal="093000"),
            _settled("600005", 2.0, 1, sector="机器人", seal="093500"),
            _settled("600006", 10.0, 1, sector="机器人", seal="094000", stat="3天2板"),
            _settled("600013", 4.4, 1, sector="医药", seal="094500"),
        ], "fields": ["code", "name", "ret", "prev_boards", "seal_time", "sector", "zt_stat"]},
    }
    pool_days = {}
    for d in DATES:
        pool_days[d] = {"zt": zt[d], "zb": zb[d], "dt": dt[d]}
    return {
        "version": 1,
        "source": "astock-history-duckdb",
        "endpoint": "cn_shortline_facts",
        "date": DAY,
        "prev_date": PREV,
        "generated_at": "2026-12-29T02:00:00.000Z",
        "trade_dates": DATES,
        "pool_days": pool_days,
        "pool_fields": {"zt": ["boards", "code"], "zb": ["code"], "dt": ["code"]},
        "reasons": reasons,
        "settled": settled,
    }


def _mctx(ep_id: str):
    return _ctx(symbol="MARKET", market="CN", source="eastmoney+ths+calc", ep={"id": ep_id})


@pytest.fixture
def local_ctx(tmp_path, monkeypatch):
    p = tmp_path / "ctx.json"
    p.write_text(json.dumps(local_payload(), ensure_ascii=False), encoding="utf-8")
    monkeypatch.setenv(S.LOCAL_CONTEXT_ENV, str(p))
    for c in (S._POOL, S._FIELDS, S._SETTLED, S._SETTLED_NORET, T._REASONS):
        c.clear()
    monkeypatch.setattr(S, "today_sh", lambda: "2026-12-29")
    monkeypatch.setattr(S, "now_sh", lambda: datetime(2026, 12, 29, 10, 0, tzinfo=TZ_SH))

    def boom(*a, **k):
        raise AssertionError("本地上下文模式不应访问网络")

    monkeypatch.setattr(S.em, "_em_zt_api", boom)
    monkeypatch.setattr(S.em, "em_json", boom)
    monkeypatch.setattr(S.P, "trading_calendar", boom)
    monkeypatch.setattr(S, "tencent_quotes", boom)
    monkeypatch.setattr(T, "http_json", boom)
    monkeypatch.setattr(iwencai, "iwencai_query", boom)
    yield p
    for c in (S._POOL, S._FIELDS, S._SETTLED, S._SETTLED_NORET, T._REASONS):
        c.clear()


def test_calendar_and_pools_from_local_context(local_ctx):
    assert S.open_days_between("2026-12-23", DAY) == DATES
    assert S.trade_dates_ending_at(DAY, 4) == DATES
    assert S.prev_trade_date(DAY) == PREV
    assert S.review_day(DAY) == DAY
    assert S.is_trade_day(DAY) and not S.is_trade_day("2026-12-26")

    zt = S.pool("zt", DAY)
    assert [r["code"] for r in zt] == ["600001", "600004", "600005", "600007", "600006"], "按首封时间升序(同时间按代码)"
    first = zt[0]
    assert first["boards"] == 5 and first["first_seal"] == "092500" and first["board"] == "10cm"
    assert zt[-1]["boards"] == 1 and zt[-1]["zt_stat"] == "3天2板"
    zb = S.pool("zb", DAY)
    assert [r["code"] for r in zb] == ["600008", "600011"]
    dt = S.pool("dt", DAY)
    assert dt[0]["consec_dt"] == 3 and dt[0]["ret"] == -10.0
    assert S.raw_fields("zt", DAY) == ["boards", "code"]

    rows = S.settled_pool(DAY)
    assert len(rows) == 5 and [r["code"] for r in rows] == ["600001", "600004", "600005", "600006", "600013"]
    assert rows[1]["ret"] == -5.5 and rows[0]["prev_boards"] == 4 and rows[0]["seal_time"] == "092500"


def test_emotion_daily_cycle_and_settled_offline(local_ctx):
    m = E.build_metrics(DAY)
    assert m["date"] == DAY and m["prev_date"] == PREV and m["settled"] is True
    me = m["money_effect"]
    assert me["available"] and me["source"] == "settled"
    assert me["sample"] == 5 and me["median"] == 4.4  # sorted [-5.5, 2.0, 4.4, 10.0, 10.0]
    assert me["positive_rate"] == 0.8 and me["limit_up_again_rate"] == 0.8
    pr = m["promotion"]
    assert pr["available"] and pr["tiers"]["1进2"] == {"base": 3, "promoted": 2, "rate": 0.667}
    cp = m["consec_premium"]
    assert cp["available"] and cp["source"] == "settled" and cp["sample"] == 2
    lg = m["ladder_gap"]
    assert lg["available"] and lg["highest"] == 5 and lg["gaps"] == [4]

    d = E.build_daily(DAY)
    r = d["readings"]
    assert r["limit_up"] == 5 and r["highest_board"] == 5 and r["broken_rate"] == round(2 / 7, 3)
    assert r["money_effect"] == 4.4 and r["deep_loss"] == 1 and r["promotion_base"] == 3
    assert r["promotion_promoted"] == 2 and r["promotion_1to2"] == 0.667

    cy = E.build_cycle(DAY, 4)["cycle"]
    assert cy["available"] and cy["window"] == 4 and cy["series"][-1]["date"] == DAY
    assert cy["series"][-1]["limit_up"] == 5 and cy["series"][-1]["highest_consec"] == 5

    st = E.build_settled(DAY)
    assert st["available"] and len(st["rows"]) == 5
    row6013 = next(x for x in st["rows"] if x["code"] == "600013")
    assert row6013["ret"] == 4.4 and row6013["prev_boards"] == 1 and row6013["limit_up"] is False
    assert next(x for x in st["rows"] if x["code"] == "600004")["limit_up"] is False


def test_facts_offline(local_ctx):
    f = F.build_facts(DAY)
    assert f["date"] == DAY and f["prev_date"] == PREV
    sq = f["seal_quality"]
    assert sq["available"] and sq["total"] == 5 and sq["never_broken"] == 3
    assert sq["opening_seconds"] == 4 and sq["late_seal"] == 1 and sq["reopened"] == 2
    assert sq["broken_pool"] == 2 and sq["broken_rate"] == round(2 / 7, 3)
    le = f["loss_effect"]
    assert le["available"] and le["source"] == "settled" and le["sample"] == 5
    assert le["deep_loss_5_count"] == 1 and le["market_limit_down"] == 1
    fb = f["feedback"]
    assert fb["available"] and fb["source"] == "settled" and fb["matrix"]["首板"]["合计"] == 3
    th = f["themes"]
    assert th["available"] and th["theme_count"] >= 2
    ev = f["events"]
    assert ev["available"] and ev["prev_available"] is True and ev["count"] > 0
    tags = {e["tag"] for e in ev["events"]}
    assert "最高标" in tags and "炸板" in tags and "跌停" in tags
    bb = f["by_board"]
    assert bb["available"] and bb["prev_available"] is True and bb["boards"]["10cm"]["limit_up"] == 5


def test_themes_firstboard_ladder_rotation_structure_offline(local_ctx):
    th = T.build_themes(DAY)
    tree = th["tree"]
    assert tree["available"] and tree["covered"] == 5
    assert "本地历史库" in tree["source_note"]
    assert any(t["tag"] == "芯片" for t in tree["themes"])

    fb = T.build_firstboard(DAY)
    assert fb["available"] and fb["total_limit_up"] == 5 and fb["first_count"] == 2
    assert fb["rebound_count"] == 1 and fb["reason_available"] and fb["reason_covered"] == 2
    assert "本地历史库" in fb["reason_note"]
    assert {s["code"] for s in fb["stocks"]} == {"600006", "600007"}

    lad = B.build_board_ladder(DAY)
    l = lad["ladder"]
    assert l["available"] and l["total_limit_up"] == 5 and l["highest"] == 5 and l["consec_count"] == 3
    assert l["reason_available"] and l["reason_covered"] == 5
    levels = {lv["boards"]: lv for lv in l["levels"]}
    assert levels[5]["stocks"][0]["code"] == "600001"
    assert levels[2]["base"] == 3 and levels[2]["promoted"] == 2  # 昨日 3 只首板,2 只今天还在涨停池
    fell = {f["code"]: (f["outcome"], f["ret"]) for lv in l["levels"] for f in lv["fell"]}
    assert fell["600013"] == ("没涨停", 4.4)
    assert "600008" not in fell and "600010" not in fell, "炸板 / 跌停池里的票不一定是昨日涨停股"

    rot = B.build_theme_rotation(DAY, 3)["rotation"]
    assert rot["available"] and rot["dates"] == ["2026-12-24", "2026-12-25", DAY]
    assert not rot["missing_days"]

    st = ST.build_structure(DAY)
    assert st["available"] and st["limit_up"] == 5 and st["highest_board"] == 5
    assert st["mix"] == {"20%": 0, "10%": 5, "北交所": 0}
    assert st["fields"]["zt"] == ["boards", "code"] and st["fields"]["zb"] == ["code"]
    assert st["fields_unknown"] == {}


def test_mapper_marks_local_history_source(local_ctx):
    m = M.shortline_emotion_map(E.build_metrics(DAY), _mctx("cn_shortline_emotion"))
    assert m.get("status") is None and not m["missing"]
    assert m["extra"]["history_source"] == "local_duckdb"
    assert "本地历史库" in m["extra"]["history_note"]
    assert any("本地历史库回填" in (e.get("note") or "") for e in m["evidence"])
    assert any("本地历史库（通达信）涨停池只数" in (e.get("note") or "") for e in m["evidence"])
    assert "stock_industry" in m["extra"]["history_note"]

    t = M.shortline_themes_map(T.build_themes(DAY), _mctx("cn_shortline_themes"))
    assert t["extra"]["history_source"] == "local_duckdb"
    covered = next(e for e in t["evidence"] if e["field"] == "reason_covered")
    assert "本地历史库" in covered["note"]


def test_local_mapper_notes_do_not_claim_realtime_sources(local_ctx):
    """本地上下文模式下证据 note / computation note 不得把本地通达信 / stock_industry 写成东财 / 问财 / 同花顺。"""
    cases = [
        M.shortline_emotion_map(E.build_metrics(DAY), _mctx("cn_shortline_emotion")),
        M.shortline_daily_map(E.build_daily(DAY), _mctx("cn_shortline_daily")),
        M.shortline_settled_map(E.build_settled(DAY), _mctx("cn_shortline_settled")),
        M.shortline_facts_map(F.build_facts(DAY), _mctx("cn_shortline_facts")),
        M.shortline_structure_map(ST.build_structure(DAY), _mctx("cn_shortline_structure")),
        M.shortline_themes_map(T.build_themes(DAY), _mctx("cn_shortline_themes")),
        M.shortline_firstboard_map(T.build_firstboard(DAY), _mctx("cn_shortline_firstboard")),
        M.shortline_board_ladder_map(B.build_board_ladder(DAY), _mctx("cn_shortline_board_ladder")),
        M.shortline_theme_rotation_map(B.build_theme_rotation(DAY, 3), _mctx("cn_shortline_theme_rotation")),
    ]
    for m in cases:
        comp = (m.get("extra") or {}).get("computation") or {}
        joined = "\n".join([str(e.get("note") or "") for e in m["evidence"]] + [str(comp.get("note") or "")])
        assert "东财" not in joined, joined
        assert "问财" not in joined and "同花顺" not in joined, joined
        assert ("本地历史库" in joined) or ("本地行业映射" in joined), joined
    # 行业字段:本地模式标 stock_industry,不写东财行业
    d = M.shortline_settled_map(E.build_settled(DAY), _mctx("cn_shortline_settled"))
    sector = next(e for e in d["evidence"] if e["field"] == "settled_sector")
    assert "stock_industry" in sector["note"] and "东财" not in sector["note"]
    st = M.shortline_structure_map(ST.build_structure(DAY), _mctx("cn_shortline_structure"))
    leader_sector = next(e for e in st["evidence"] if e["field"] == "leader_sector")
    assert "stock_industry" in leader_sector["note"] and "东财" not in leader_sector["note"]


def test_missing_settled_stays_unavailable_without_network(tmp_path, monkeypatch, local_ctx):
    data = local_payload()
    data["settled"] = {}
    p = tmp_path / "ctx-no-settled.json"
    p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setenv(S.LOCAL_CONTEXT_ENV, str(p))
    for c in (S._POOL, S._FIELDS, S._SETTLED, S._SETTLED_NORET):
        c.clear()
    me = E.money_effect(DAY, PREV)
    assert me["available"] is False and "本地历史库" in me["reason"]
    assert S.batch_pct(["600001"], DAY) == {}
