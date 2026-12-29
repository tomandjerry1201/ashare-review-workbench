"""RSS / Atom 解析离线测试:标题与摘要里的 HTML 实体要解开。不访问网络。"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from sources import headlines, rss  # noqa: E402

# The Verge 的原样写法:Atom 标题标 type="html",CDATA 里还是实体
ATOM = ('<feed xmlns="http://www.w3.org/2005/Atom"><entry>'
        '<title type="html"><![CDATA[&#8216;Pure insanity&#8217;: OpenAI&#8217;s latest drop]]></title>'
        '<link rel="alternate" href="https://v.com/1"/><published>2026-10-09T12:00:00Z</published>'
        '<summary type="html"><![CDATA[<p>R&amp;D &#8212; 3 &lt; 5</p>]]></summary></entry></feed>')
# RSS 2.0 里多转义一层的写法:XML 解析后剩下 &#8217;
RSS = ('<rss><channel><item><title>Nvidia&amp;#8217;s racks ship to AT&amp;T</title>'
       '<link>https://r.com/1</link><pubDate>Fri, 09 Oct 2026 12:00:00 GMT</pubDate></item></channel></rss>')


def test_atom_html_title_and_summary_are_unescaped():
    [it] = rss.parse_feed(ATOM.encode())
    assert it["title"] == "‘Pure insanity’: OpenAI’s latest drop"
    # 先去标签再解实体:原文里转义过的 "<" 是正文,不能当标签删掉
    assert it["summary"] == "R&D — 3 < 5"


def test_double_escaped_rss_title_is_unescaped():
    [it] = rss.parse_feed(RSS.encode())
    assert it["title"] == "Nvidia’s racks ship to AT&T"


def test_techmeme_rss_fallback_matches_river_text():
    [it] = headlines._parse_rss(RSS)
    assert it["title"] == "Nvidia’s racks ship to AT&T"


def test_rss_defaults_short_timeout_high_workers_and_retries(monkeypatch):
    """页面路径默认参数:短超时(4-5s)、高并发(12-16)、单次重试;失败源如实进 failures。"""
    import threading
    import time as _time
    from datetime import datetime, timezone
    from email.utils import format_datetime

    assert 4 <= rss.RSS_TIMEOUT <= 5 and 12 <= rss.RSS_WORKERS <= 16 and rss.RSS_RETRIES <= 1
    stamp = format_datetime(datetime.now(timezone.utc))
    feed = (f'<rss><channel><item><title>Nvidia test</title><link>https://example.invalid/1</link>'
            f'<pubDate>{stamp}</pubDate></item></channel></rss>').encode()
    lock = threading.Lock()
    active = {"n": 0, "max": 0}
    calls = []

    class Resp:
        def __init__(self, url): self.content, self.status_code, self._vra_raw_ref, self.url = feed, 200, "raw/r.xml", url
        def raise_for_status(self): return None

    def fake_get(url, **kw):
        with lock:
            calls.append((url, kw))
            active["n"] += 1
            active["max"] = max(active["max"], active["n"])
        _time.sleep(0.05)
        with lock:
            active["n"] -= 1
        if "broken" in url:
            raise TimeoutError("slow source")
        return Resp(url)

    monkeypatch.setattr(rss, "http_get", fake_get)
    cfg = rss.load_sources()
    srcs = [s for s in cfg["sources"] if s.get("type", "rss") == "rss" and s.get("hint") == "ai"][:8]
    srcs.append({"name": "Broken", "url": "https://broken.example.invalid/feed", "hint": "ai", "type": "rss"})
    monkeypatch.setattr(rss, "load_sources", lambda path=rss.SOURCES_PATH: {"sources": srcs, "industries": [{"key": "ai", "name": "AI"}], "redline_keywords": []})
    r = rss.rss_news(industry="ai", per_source=5, recent_days=3)
    assert r["sources_tried"] == len(srcs)
    assert r["sources_ok"] == len(srcs) - 1
    assert [f["source"] for f in r["failures"]] == ["Broken"]
    assert "TimeoutError" in r["failures"][0]["error"]
    assert len(r["items"]) == len(srcs) - 1
    # 并发确实发生了(不是串行 8 次 × 0.05s);workers 上限没有被超过
    assert active["max"] >= 2 and active["max"] <= rss.RSS_WORKERS
    # 每个请求都被传入收紧后的 timeout 和 retries(默认行为由 _http 保证)
    assert all(kw["timeout"] == rss.RSS_TIMEOUT and kw["retries"] == rss.RSS_RETRIES for _, kw in calls)
    assert len(calls) == len(srcs)


def test_rss_source_selection_and_max_sources_unchanged(monkeypatch):
    """不静默改口径:指定 industry 仍按行业筛,max_sources 仍生效,空行业照旧报错。"""
    cfg = rss.load_sources()
    srcs = [s for s in cfg["sources"] if s.get("type", "rss") == "rss"]
    assert all(s.get("hint") == "ai" for s in srcs if s.get("hint") == "ai")
    import inspect
    assert inspect.signature(rss.rss_news).parameters["max_sources"].default == 40
    monkeypatch.setattr(rss, "load_sources", lambda path=rss.SOURCES_PATH: {"sources": srcs[:3], "industries": [{"key": "ai", "name": "AI"}], "redline_keywords": []})
    def fake_get(url, **kw):
        return type("R", (), {"content": b'<rss><channel></channel></rss>', "status_code": 200, "url": url, "_vra_raw_ref": None, "raise_for_status": lambda self: None})()
    monkeypatch.setattr(rss, "http_get", fake_get)
    r = rss.rss_news(industry="ai", max_sources=2)
    assert r["sources_tried"] == 2
    import pytest as _pytest
    with _pytest.raises(ValueError):
        rss.rss_news(industry="nosuch")
