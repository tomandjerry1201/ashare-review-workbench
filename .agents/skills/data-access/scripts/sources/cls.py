"""财联社源:电报(全市场实时快讯),v1 API + 本地签名,零 key。移植自 a-stock-data SKILL.md §5.2。"""
from __future__ import annotations

import hashlib
import os
import re
import sys
from datetime import datetime
from urllib.parse import urlencode

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from common import TZ_SH, UA  # noqa: E402
from sources._http import http_json  # noqa: E402


def _s(v: object) -> str:
    return "" if v is None else str(v).strip()


def cls_telegraph(page_size: int = 50) -> list[dict]:
    """[{title, content, time(YYYY-MM-DD HH:MM:SS 北京时间)}]"""
    params = {"appName": "CailianpressWeb", "os": "web", "sv": "7.7.5", "last_time": "", "refresh_type": "1", "rn": str(page_size)}
    qs = "&".join(f"{k}={params[k]}" for k in sorted(params))
    sign = hashlib.md5(hashlib.sha1(qs.encode()).hexdigest().encode()).hexdigest()
    d = http_json(f"https://www.cls.cn/v1/roll/get_roll_list?{qs}&sign={sign}", headers={"User-Agent": UA, "Referer": "https://www.cls.cn/"}, timeout=10)
    rows = []
    for item in (d.get("data") or {}).get("roll_data") or []:
        ts = item.get("ctime")
        rows.append({"title": item.get("title", "") or item.get("brief", ""), "content": item.get("content", "") or item.get("brief", ""),
                     "time": datetime.fromtimestamp(ts, TZ_SH).strftime("%Y-%m-%d %H:%M:%S") if ts else ""})
    return rows


def calendar_list() -> list[dict]:
    """财联社财经日历(投资日历):未来约 13–19 天的经济数据(type=1)与事件(type=2),calendar_time 已是北京时间。

    响应结构 {code: 200, data: [{calendar_day, week, items: [...]}]};返回结构化行:
    {id, date(YYYY-MM-DD), time(YYYY-MM-DD HH:MM), type, title, country, star, previous, forecast, actual, unit, indicator_period}。
    结构变化(非 200 / data 或 items 不是数组 / 有数据但一行都解析不出)抛 RuntimeError,不编造;
    data 为空数组是真实无数据,返回 [] 由 mapper 标 partial。
    """
    params = {"app": "CailianpressWeb", "os": "web", "sv": "8.4.6"}
    qs = urlencode(sorted(params.items()))
    sign = hashlib.md5(hashlib.sha1(qs.encode()).hexdigest().encode()).hexdigest()
    d = http_json(
        f"https://www.cls.cn/api/calendar/web/list?{qs}&sign={sign}",
        headers={"User-Agent": UA, "Referer": "https://www.cls.cn/investKalendar"},
        timeout=10,
    )
    if not isinstance(d, dict) or d.get("code") != 200:
        code = d.get("code") if isinstance(d, dict) else type(d).__name__
        raise RuntimeError(f"财联社财经日历返回异常:code={code}")
    data = d.get("data")
    if not isinstance(data, list):
        raise RuntimeError("财联社财经日历 data 不是数组(结构变了)")
    rows: list[dict] = []
    seen = 0
    for day in data:
        if not isinstance(day, dict):
            raise RuntimeError("财联社财经日历 data 条目不是对象(结构变了)")
        items = day.get("items")
        if not isinstance(items, list):
            raise RuntimeError("财联社财经日历 items 不是数组(结构变了)")
        for it in items:
            if not isinstance(it, dict):
                raise RuntimeError("财联社财经日历 item 不是对象(结构变了)")
            seen += 1
            try:
                typ = int(str(it.get("type")))
            except ValueError:
                continue
            if typ not in (1, 2):
                continue
            m = re.match(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})", str(it.get("calendar_time") or "").strip())
            if not m:
                continue
            detail = it.get("economic") if typ == 1 else it.get("event")
            if not isinstance(detail, dict):
                detail = {}
            title = _s(it.get("title")) or _s(detail.get("title"))
            if not title:
                continue
            date = m.group(1)
            row: dict = {
                "id": it.get("id"),
                "date": date,
                "time": f"{date} {m.group(2)}:{m.group(3)}",
                "type": typ,
                "title": title,
                "country": _s(detail.get("country")),
                "star": detail.get("star"),
            }
            if typ == 1:
                row.update({
                    "previous": _s(detail.get("front")),
                    "forecast": _s(detail.get("consensus")),
                    "actual": _s(detail.get("actual")),
                    "unit": _s(detail.get("unit")),
                    "indicator_period": _s(detail.get("indicator_period")),
                })
            rows.append(row)
    if seen and not rows:
        raise RuntimeError("财联社财经日历有数据但没有一行能解析(结构变了)")
    return rows
