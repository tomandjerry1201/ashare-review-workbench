"""数据日历(注册表第 15 层):让裁决点的"下一个数据点"带**具体日期**,而不是"8 月中中报"这类模糊窗口。

两个端点(看板信息源移植第 5 项,2026-08-24):
  - next_disclosure(cn6):东财 RPT_PUBLIC_BS_APPOIN 预约披露表 —— 本公司下一份定期报告的预约披露日、
    最近一次实际披露、以及"过了预约日还没披露"这一延期信号。⚠️ 预约日可能提前或推迟,以公司公告为准。
  - us_anchor_earnings(none,industry_tags=ai_compute):Nasdaq 单票 earnings-date(默认 NVDA)——
    美股锚的下一个财报日。⚠️ 文案带 * 的是交易所 / Zacks **预估日**,不是公司确认日;确认以公司 IR 为准。

纪律:
  - 日期只报日期,不附方向判断;拿不到就 failed 出声,绝不造日期、绝不外推(镜像看板 _tools_intel_earnings.py 的铁律④)。
  - 响应结构变化(success != true / data 缺失 / 文本里解析不出日期)= 契约错误,抛 RuntimeError,不当"没数据"。
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Optional
from zoneinfo import ZoneInfo

from sources._http import em_json, last_raw_ref, official_get

EM_DATACENTER = "https://datacenter-web.eastmoney.com/api/data/v1/get"
NASDAQ_EARNINGS_DATE = "https://api.nasdaq.com/api/analyst/{ticker}/earnings-date"
APPOINT_ROWS = 12
FED_CALENDAR_JSON = "https://www.federalreserve.gov/json/calendar.json"
FED_FOMC_CALENDARS_HTML = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"
FOMC_CONVENTION_NOTE = "决议时刻按美东 14:00 惯例折算北京时间，具体以美联储为准"
FOMC_JSON_NOTE = "时刻取自美联储 calendar.json(美东)，已按 America/New_York 换算为北京时间，具体以美联储为准"
_TZ_NY = ZoneInfo("America/New_York")
_TZ_SH = ZoneInfo("Asia/Shanghai")
_FOMC_MONTHS = {
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6,
    "july": 7, "august": 8, "september": 9, "october": 10, "november": 11, "december": 12,
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "jun": 6, "jul": 7, "aug": 8,
    "sep": 9, "sept": 9, "oct": 10, "nov": 11, "dec": 12,
}
_FED_TIME_RE = re.compile(r"^\s*(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?\s*$", re.IGNORECASE)
_HTML_YEAR_RE = re.compile(r'<a\s+id="[^"]*"\s*>\s*(\d{4})\s+FOMC\s+Meetings\s*</a>', re.IGNORECASE | re.DOTALL)
_HTML_MEETING_RE = re.compile(
    r'<div[^>]*fomc-meeting__month[^>]*>\s*(?:<strong>\s*)?([A-Za-z]+)(?:\s*</strong>)?\s*</div>'
    r'.*?<div[^>]*fomc-meeting__date[^>]*>\s*([^<]+?)\s*</div>',
    re.IGNORECASE | re.DOTALL,
)


class DatacalError(RuntimeError):
    pass


def _sh_today(now: Optional[datetime] = None) -> str:
    return (now or datetime.now(ZoneInfo("Asia/Shanghai"))).strftime("%Y-%m-%d")


def _d(s: object) -> Optional[str]:
    """'2026-08-24 00:00:00' → '2026-08-24';不是日期就 None(不猜)。"""
    m = re.match(r"^(\d{4}-\d{2}-\d{2})", str(s or ""))
    return m.group(1) if m else None


def next_disclosure(code: str, now: Optional[datetime] = None) -> dict:
    """东财预约披露表(RPT_PUBLIC_BS_APPOIN):按报告期倒序取最近 12 行。"""
    j = em_json(EM_DATACENTER, params={
        "reportName": "RPT_PUBLIC_BS_APPOIN", "columns": "ALL",
        "filter": f'(SECURITY_CODE="{code}")', "sortColumns": "REPORT_DATE", "sortTypes": "-1",
        "pageSize": str(APPOINT_ROWS), "pageNumber": "1",
    })
    raw_ref = last_raw_ref()
    if not isinstance(j, dict) or j.get("success") is not True:
        raise DatacalError(f"东财预约披露接口返回异常:success={j.get('success') if isinstance(j, dict) else type(j).__name__}")
    if "result" not in j:
        raise DatacalError("东财预约披露接口缺 result 字段(结构变了,不当\"无记录\")")
    result = j["result"]
    if result is None:
        # result=null = 该代码无任何预约记录(次新股间隙等):真实状态,不是故障(Codex datacal-r1:只有这个显式形态才算无记录)
        return {"code": code, "today": _sh_today(now), "rows": [], "raw_ref": raw_ref, "note": "预约披露表无记录"}
    if not isinstance(result, dict) or "data" not in result:
        raise DatacalError("东财预约披露接口 result 缺 data 字段(结构变了)")
    data = result["data"]
    if data == []:
        return {"code": code, "today": _sh_today(now), "rows": [], "raw_ref": raw_ref, "note": "预约披露表无记录"}
    if not isinstance(data, list):
        raise DatacalError("东财预约披露接口 result.data 不是数组(结构变了)")
    rows = []
    for r in data:
        if str(r.get("SECURITY_CODE") or "") != code:
            continue  # filter 语义变化时宁可少收,不把别家的日期算到本公司头上
        rd = _d(r.get("REPORT_DATE"))
        if not rd:
            continue
        rows.append({
            "report_date": rd,
            "appoint": _d(r.get("APPOINT_PUBLISH_DATE")),
            "first_appoint": _d(r.get("FIRST_APPOINT_DATE")),
            "actual": _d(r.get("ACTUAL_PUBLISH_DATE")),
        })
    if data and not rows:
        raise DatacalError("东财预约披露接口有数据但没有一行能解析(SECURITY_CODE / REPORT_DATE 字段结构变了)")
    return {"code": code, "today": _sh_today(now), "rows": rows, "raw_ref": raw_ref}


# 日期必须锚定在"report/announce/post … earnings/results … on <日期>"句式上,不能抓文案里第一个日期
# (Codex datacal-r1:"fiscal quarter ended 07/31/2026; will announce earnings on 08/26/2026" 会抓错)
_EARN_DATE_RE = re.compile(r"(?:report|announce|post|release)[^.]{0,60}?\bon\s+(\d{1,2})/(\d{1,2})/(\d{4})", re.IGNORECASE)
_FISCAL_RE = re.compile(r"(?:Quarter|Year)\s+ending\s+([A-Za-z]{3,9})\.?\s+(\d{4})", re.IGNORECASE)
_MONTHS = {m.lower(): i for i, m in enumerate(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], start=1)}
_MONTHS.update({m.lower(): i for i, m in enumerate(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"], start=1)})


def _valid_date(y: int, mo: int, d: int) -> Optional[str]:
    try:
        return datetime(y, mo, d).strftime("%Y-%m-%d")
    except ValueError:
        return None


def _parse_earnings_text(text: str) -> dict:
    dates = []
    for mm, dd, yyyy in _EARN_DATE_RE.findall(text):
        v = _valid_date(int(yyyy), int(mm), int(dd))
        if v is None:
            raise DatacalError(f"Nasdaq earnings-date 文案里的日期不是真实日历日:{mm}/{dd}/{yyyy}")
        dates.append(v)
    uniq = sorted(set(dates))
    if not uniq:
        raise DatacalError(f"Nasdaq earnings-date 文案里解析不出财报日(结构变了):{text[:120]}")
    if len(uniq) > 1:
        raise DatacalError(f"Nasdaq earnings-date 文案里出现多个互斥的财报日,拒绝猜:{uniq}")
    low = text.lower()
    estimated = "expected" in low or "*" in text
    timing = "盘后(美股当地交易日;≈北京时间次日凌晨)" if "after market close" in low else "盘前(美股当地交易日)" if "before market open" in low else "时段未注明"
    fm = _FISCAL_RE.search(text)
    fiscal = f"{fm.group(2)}-{_MONTHS[fm.group(1).lower()]:02d}" if fm and fm.group(1).lower() in _MONTHS else None
    return {"date": uniq[0], "estimated": estimated, "timing": timing, "fiscal_period_end": fiscal}


def _sh_clock(now: Optional[datetime] = None) -> datetime:
    if now is None:
        return datetime.now(_TZ_SH)
    return now.replace(tzinfo=_TZ_SH) if now.tzinfo is None else now.astimezone(_TZ_SH)


def _fed_time(s: object) -> Optional[tuple[int, int]]:
    """'2:00 p.m.' → (14, 0)。"""
    m = _FED_TIME_RE.match(str(s or ""))
    if not m:
        return None
    hour = int(m.group(1)) % 12 + (12 if m.group(3).lower() == "p" else 0)
    minute = int(m.group(2))
    return (hour, minute) if 0 <= hour <= 23 and 0 <= minute <= 59 else None


def _last_day_number(s: object) -> Optional[int]:
    """会议日期区间取最后一天:'26-27' → 27,'9' → 9;不猜空值。"""
    nums = [int(x) for x in re.findall(r"\d+", str(s or ""))]
    return nums[-1] if nums else None


def _beijing_meeting(year: int, month: int, day: int, hour: int, minute: int) -> Optional[dict]:
    """美东当地时刻 → 北京时间日期与 HH:MM(zoneinfo 自动处理夏令时)。"""
    try:
        local = datetime(year, month, day, hour, minute, tzinfo=_TZ_NY)
    except ValueError:
        return None
    bj = local.astimezone(_TZ_SH)
    return {
        "date": bj.strftime("%Y-%m-%d"), "time": bj.strftime("%H:%M"),
        "local_date": local.strftime("%Y-%m-%d"), "local_time": local.strftime("%H:%M"),
    }


def _parse_fomc_json(text: str, year: int) -> list[dict]:
    """官方 calendar.json(带 UTF-8 BOM):只留当年 type=FOMC 且 title=FOMC Meeting(大小写历史有差异)。"""
    try:
        payload = json.loads(str(text or "").lstrip("\ufeff"))
    except (TypeError, ValueError) as e:
        raise DatacalError(f"美联储 calendar.json 不是合法 JSON:{e}") from e
    if not isinstance(payload, dict) or not isinstance(payload.get("events"), list):
        raise DatacalError("美联储 calendar.json 结构变了:缺 events 数组")
    out: list[dict] = []
    for ev in payload["events"]:
        if not isinstance(ev, dict):
            continue
        if str(ev.get("type") or "").strip() != "FOMC":
            continue
        title = str(ev.get("title") or "").strip()
        if title.casefold() != "fomc meeting":
            continue  # 排除 FOMC Minutes / FOMC Press Conference 等
        m = re.match(r"^(\d{4})-(\d{2})$", str(ev.get("month") or "").strip())
        if not m or int(m.group(1)) != year:
            continue
        day = _last_day_number(ev.get("days"))
        if day is None:
            continue
        parsed = _fed_time(ev.get("time"))
        if parsed is None:
            hour, minute, note, time_source = 14, 0, FOMC_CONVENTION_NOTE, "json_default_14:00"
        else:
            hour, minute = parsed
            note, time_source = FOMC_JSON_NOTE, "json"
        bj = _beijing_meeting(year, int(m.group(2)), day, hour, minute)
        if bj is None:
            continue
        out.append({
            **bj, "title": title, "has_sep": "Summary of Economic Projections" in str(ev.get("description") or ""),
            "time_source": time_source, "note": note,
            "source_time": f"美东 {bj['local_date']} {bj['local_time']}(calendar.json)",
        })
    return out


def _parse_fomc_html(html: str, min_year: int) -> tuple[list[dict], list[int]]:
    """官方 fomccalendars.htm:解析 >= min_year 的年份区块(含下一年 2027);页面只有日期,时刻按美东 14:00 惯例。"""
    text = str(html or "")
    marks = list(_HTML_YEAR_RE.finditer(text))
    if not marks:
        raise DatacalError("美联储 FOMC 日历页面结构变了:找不到年份标题(XXXX FOMC Meetings)")
    out: list[dict] = []
    years: list[int] = []
    for i, mark in enumerate(marks):
        year = int(mark.group(1))
        if year < min_year:
            continue
        years.append(year)
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        section = text[mark.end():end]
        for month_name, raw_day in _HTML_MEETING_RE.findall(section):
            month = _FOMC_MONTHS.get(month_name.lower())
            day = _last_day_number(raw_day)
            if month is None or day is None:
                continue
            bj = _beijing_meeting(year, month, day, 14, 0)
            if bj is None:
                continue
            out.append({
                **bj, "title": "FOMC Meeting", "has_sep": "*" in raw_day,
                "time_source": "html_14:00_et_convention", "note": FOMC_CONVENTION_NOTE,
                "source_time": f"美东 {bj['local_date']} 14:00(页面未给时刻)",
            })
    return out, sorted(set(years))


def fed_fomc_calendar(now: Optional[datetime] = None) -> dict:
    """美联储 FOMC 议息会议日历(决议日按北京时间)。

    当年从官方 calendar.json 取(带真实时刻 2:00 p.m.);官方 fomccalendars.htm 补齐 >= 当前年份
    (页面只给日期,决议时刻按美东 14:00 惯例,用 zoneinfo America/New_York→Asia/Shanghai 自动处理夏令时)。
    会议最后一天为决议日;JSON 结构损坏直接抛;HTML 失败保留 JSON 日期并记 errors(映射 partial);
    一条 FOMC 日期都解析不到抛 DatacalError,不编日期。
    """
    clock = _sh_clock(now)
    year = clock.year
    json_text = official_get(FED_CALENDAR_JSON, headers={"Accept": "application/json"})
    json_raw = last_raw_ref()
    json_rows = _parse_fomc_json(str(json_text or ""), year)
    for r in json_rows:
        r["raw_ref"] = json_raw
    errors: list[str] = []
    html_rows: list[dict] = []
    html_years: list[int] = []
    try:
        html_text = official_get(FED_FOMC_CALENDARS_HTML)
        html_raw = last_raw_ref()
        html_rows, html_years = _parse_fomc_html(str(html_text or ""), year)
        if not html_rows:
            errors.append(f"fomccalendars.htm 没有解析到 {year} 年及以后的 FOMC 日期")
        for r in html_rows:
            r["raw_ref"] = html_raw
    except Exception as e:  # noqa: BLE001 — HTML 失败仍保留 JSON 当年日期,并标 partial
        errors.append(f"fomccalendars.htm:{type(e).__name__}:{str(e)[:160]}")
    sep_dates = {r["date"] for r in html_rows if r.get("has_sep")}
    for r in json_rows:
        if r["date"] in sep_dates:
            r["has_sep"] = True
    by_date: dict[str, dict] = {r["date"]: r for r in json_rows}
    for r in html_rows:
        by_date.setdefault(r["date"], r)  # 同日优先 JSON(有真实时刻)
    meetings = sorted(by_date.values(), key=lambda r: (r["date"], r["time"]))
    if not meetings:
        raise DatacalError("没有解析到任何 FOMC 会议日期")
    return {
        "today": clock.strftime("%Y-%m-%d"),
        "year": year,
        "meetings": meetings,
        "sources": {"json": FED_CALENDAR_JSON, "html": FED_FOMC_CALENDARS_HTML},
        "coverage": {
            "years": sorted({int(r["local_date"][:4]) for r in meetings}),
            "from": meetings[0]["date"], "to": meetings[-1]["date"],
        },
        "years": sorted(set([year] + html_years)),
        "json_meetings": len(json_rows),
        "html_meetings": len(html_rows),
        "errors": errors,
        "note": FOMC_CONVENTION_NOTE,
    }


def us_anchor_earnings(tickers: str = "NVDA", now: Optional[datetime] = None) -> dict:
    """Nasdaq 单票财报日(逐 ticker 隔离失败;全失败才抛)。"""
    out, errors = [], []
    for t in [x.strip().upper() for x in tickers.split(",") if x.strip()]:
        try:
            j = official_get(NASDAQ_EARNINGS_DATE.format(ticker=t), headers={"Accept": "application/json"}, as_json=True)
            raw_ref = last_raw_ref()
            text = str(((j or {}).get("data") or {}).get("reportText") or "")
            if not text:
                raise DatacalError("Nasdaq earnings-date 响应无 reportText(结构变了或代码不存在)")
            parsed = _parse_earnings_text(text)
            out.append({"ticker": t, **parsed, "raw_ref": raw_ref, "text": text[:300]})
        except Exception as e:  # noqa: BLE001 — 逐 ticker 隔离,汇总出声
            errors.append(f"{t}: {type(e).__name__}: {str(e)[:160]}")
    if not out and errors:
        raise DatacalError("美股锚财报日全部失败:" + "; ".join(errors))
    return {"today": _sh_today(now), "anchors": out, "errors": errors}
