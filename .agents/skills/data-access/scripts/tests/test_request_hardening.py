"""请求层加固(离线,不联网):凭据请求直连 / 默认请求头一致 / 按 host 限频 / 退避重试。"""
from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent
sys.path.insert(0, str(SCRIPTS))

import common  # noqa: E402
from sources import _http, iwencai, tdx_mcp  # noqa: E402

URL = "https://mcp.tdx.com.cn:3001/mcp"


class FakeResp:
    def __init__(self, status=200, body=b"{}", headers=None, url="https://example.invalid/x"):
        self.status_code = status
        self.content = body if isinstance(body, bytes) else str(body).encode("utf-8")
        self._body = self.content
        self.headers = {"Content-Type": "application/json", **(headers or {})}
        self.url = url
        self.encoding = None

    @property
    def text(self):
        return self._body.decode("utf-8", "replace")

    def json(self):
        import json
        return json.loads(self.text)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class FakeSession:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def get(self, url, **kw):
        self.calls.append(("GET", url, kw))
        item = self.replies.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item

    def post(self, url, **kw):
        self.calls.append(("POST", url, kw))
        item = self.replies.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


class ZeroRng:
    def uniform(self, a, b):
        return 0.0


# ---------------- 直连会话 / 代理环境变量 ----------------
def test_direct_session_ignores_proxy_env(monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:9")
    monkeypatch.setattr(_http, "_sessions", {})
    s = _http._session(True, direct=True)
    assert s.trust_env is False
    assert s.proxies == {}
    assert s.headers["User-Agent"] == common.UA
    assert s.headers["Accept"] and s.headers["Accept-Language"]
    # trust_env=False 时环境代理不会再注入
    env = s.merge_environment_settings("https://example.invalid/", {}, None, None, None)
    assert env["proxies"] == {}
    # 同一模式复用同一会话(Cookie 复用)
    assert _http._session(False) is s


def test_polite_session_direct_creates_no_proxy_session(monkeypatch):
    class DummySession:
        def __init__(self):
            self.trust_env = True
            self.proxies = {"http": "http://127.0.0.1:9"}
            self.auth = ("user", "pass")

    monkeypatch.setattr(requests, "Session", DummySession)
    tr = _http.PoliteSession(direct=True)._get_transport()
    assert tr.trust_env is False and tr.proxies == {} and tr.auth is None

    tr_default = _http.PoliteSession()._get_transport()
    assert tr_default.trust_env is True


def test_tdx_mcp_client_creates_direct_polite_session(monkeypatch):
    seen = {}

    class DummyPoliteSession:
        def __init__(self, **kw):
            seen.update(kw)

    monkeypatch.setattr(tdx_mcp, "PoliteSession", DummyPoliteSession)
    tdx_mcp.TdxMcpClient(api_key="TDX:fake-fixture-direct-0001", url=URL)
    assert seen.get("direct") is True


@pytest.mark.parametrize("method", ["get", "post"])
def test_http_helpers_select_direct_session(monkeypatch, method):
    calls = {}

    def fake_session(trust_env=True):
        calls["trust_env"] = trust_env
        return FakeSession([FakeResp()])

    monkeypatch.setattr(_http, "_session", fake_session)
    monkeypatch.setattr(_http, "HTTP_MAX_RETRIES", 0)
    monkeypatch.setattr(_http, "_HTTP_THROTTLE", _http._HostThrottle(0, sleep=lambda s: None, rng=ZeroRng()))
    fn = _http.http_get if method == "get" else _http.http_post
    kwargs = {"direct": True}
    if method == "post":
        kwargs["json_body"] = {"a": 1}
    r = fn("https://example.invalid/x", **kwargs)
    assert r.status_code == 200
    assert calls == {"trust_env": False}


@pytest.mark.parametrize("headers", [
    {"Authorization": "Bearer fake-token-xxxx"},
    {"x-api-key": "fake-key-xxxx"},
    {"tdx-api-key": "TDX:fake-fixture-0002"},
])
def test_http_helpers_force_direct_for_credential_headers(monkeypatch, headers):
    seen = {}

    def fake_session(trust_env=True):
        seen["trust_env"] = trust_env
        return FakeSession([FakeResp()])

    monkeypatch.setattr(_http, "_session", fake_session)
    monkeypatch.setattr(_http, "HTTP_MAX_RETRIES", 0)
    monkeypatch.setattr(_http, "_HTTP_THROTTLE", _http._HostThrottle(0, sleep=lambda s: None, rng=ZeroRng()))
    _http.http_get("https://example.invalid/x", headers=headers)
    assert seen["trust_env"] is False


def test_iwencai_uses_direct_http_post(monkeypatch):
    monkeypatch.setenv("IWENCAI_API_KEY", "fake-iwencai-key-0123456789")
    seen = []

    def fake_post(url, **kw):
        seen.append((url, kw))
        if url.endswith("/v1/query2data"):
            return FakeResp(200, b'{"status_code":0,"datas":[{"x":1}]}')
        return FakeResp(200, b'{"status_code":0,"data":[]}')

    monkeypatch.setattr(iwencai, "http_post", fake_post)
    iwencai.iwencai_search("query")
    iwencai.iwencai_query("query")
    assert len(seen) == 2
    for _, kw in seen:
        assert kw.get("direct") is True
        assert kw["headers"]["Authorization"] == "Bearer fake-iwencai-key-0123456789"


def test_official_get_sec_uses_direct_session(monkeypatch):
    seen = []

    def fake_session(*args, **kwargs):
        seen.append((args, kwargs))
        return SimpleNamespace(get=lambda url, **kw: FakeResp(200, url=url))

    monkeypatch.setattr(_http, "_session", fake_session)
    monkeypatch.setattr(_http, "_limiter_for", lambda *a: SimpleNamespace(wait=lambda: None))
    monkeypatch.setenv("VRA_SEC_CONTACT", "Test User test@example.invalid")
    assert _http.official_get("https://data.sec.gov/x", as_json=True) == {}
    assert seen[-1] == ((False,), {})   # 直连会话,位置参数兼容既有测试桩
    _http.official_get("https://api.finra.org/x")
    assert seen[-1] == ((True,), {})


# ---------------- 限频 / 重试 ----------------
def test_http_get_rate_limits_per_host_with_jitter(monkeypatch):
    clock = {"t": 100.0}
    sleeps = []

    def fake_sleep(seconds):
        sleeps.append(seconds)
        clock["t"] += seconds

    monkeypatch.setattr(_http.time, "monotonic", lambda: clock["t"])
    fake = FakeSession([FakeResp(), FakeResp(), FakeResp()])
    monkeypatch.setattr(_http, "_session", lambda *a, **k: fake)
    monkeypatch.setattr(_http, "HTTP_MAX_RETRIES", 0)
    monkeypatch.setattr(_http, "_HTTP_SLEEP", lambda s: None)
    monkeypatch.setattr(_http, "_HTTP_THROTTLE", _http._HostThrottle(0.2, sleep=fake_sleep, rng=ZeroRng()))
    _http.http_get("https://a.example.invalid/1")
    assert sleeps == []
    _http.http_get("https://a.example.invalid/2")
    assert sleeps == [0.2]
    _http.http_get("https://b.example.invalid/1")
    assert sleeps == [0.2]   # 不同 host 各算各的间隔


def test_http_get_retries_429_and_respects_retry_after(monkeypatch):
    sleeps = []
    fake = FakeSession([FakeResp(429, b"slow", {"Retry-After": "2"}), FakeResp(200, b'{"ok":1}')])
    monkeypatch.setattr(_http, "_session", lambda *a, **k: fake)
    monkeypatch.setattr(_http, "_HTTP_THROTTLE", _http._HostThrottle(0, sleep=lambda s: None, rng=ZeroRng()))
    monkeypatch.setattr(_http, "_HTTP_SLEEP", sleeps.append)
    monkeypatch.setattr(_http, "HTTP_MAX_RETRIES", 2)
    r = _http.http_get("https://example.invalid/x")
    assert r.status_code == 200 and r.json() == {"ok": 1}
    assert len(fake.calls) == 2 and sleeps == [2.0]


def test_http_post_retries_5xx_and_connection_error(monkeypatch):
    sleeps = []
    fake = FakeSession([
        FakeResp(503, b"busy"),
        requests.ConnectionError("boom"),
        FakeResp(200, b"{}"),
    ])
    monkeypatch.setattr(_http, "_session", lambda *a, **k: fake)
    monkeypatch.setattr(_http, "_HTTP_THROTTLE", _http._HostThrottle(0, sleep=lambda s: None, rng=ZeroRng()))
    monkeypatch.setattr(_http, "_HTTP_SLEEP", sleeps.append)
    monkeypatch.setattr(_http, "_HTTP_RNG", ZeroRng())
    monkeypatch.setattr(_http, "HTTP_MAX_RETRIES", 2)
    monkeypatch.setattr(_http, "HTTP_BACKOFF", 0.5)
    r = _http.http_post("https://example.invalid/x", json_body={"a": 1})
    assert r.status_code == 200
    assert len(fake.calls) == 3
    assert sleeps[0] == pytest.approx(0.5) and sleeps[1] == pytest.approx(1.0)


def test_polite_session_headers_stay_consistent_across_calls():
    seen = []
    transport = SimpleNamespace(request=lambda method, url, **kw: seen.append((url, kw["headers"])) or FakeResp(200, url=url))
    s = _http.PoliteSession(transport=transport, min_interval=0, max_retries=0, direct=True)
    s.get("https://h.example.invalid/a")
    s.get("https://h.example.invalid/b")
    assert seen[0][1] == seen[1][1]
    assert list(seen[0][1].keys()) == list(seen[1][1].keys())
    h = seen[0][1]
    assert h["User-Agent"] == common.UA and h["Accept-Language"] == "zh-CN,zh;q=0.9,en;q=0.8"
    assert h["Accept"] == "application/json, text/event-stream, */*"


def test_http_get_retries_override_does_not_change_default(monkeypatch):
    """可选 retries:默认仍按 HTTP_MAX_RETRIES;传 0 表示本次不重试,传 1 最多重试 1 次。"""
    def run(retries_kw, replies):
        fake = FakeSession(list(replies))
        monkeypatch.setattr(_http, "_session", lambda *a, **k: fake)
        monkeypatch.setattr(_http, "_HTTP_THROTTLE", _http._HostThrottle(0, sleep=lambda s: None, rng=ZeroRng()))
        monkeypatch.setattr(_http, "_HTTP_SLEEP", lambda s: None)
        monkeypatch.setattr(_http, "HTTP_MAX_RETRIES", 2)
        kw = {} if retries_kw is None else {"retries": retries_kw}
        r = _http.http_get("https://example.invalid/x", **kw)
        return r.status_code, len(fake.calls)

    assert run(0, [FakeResp(503, b"busy"), FakeResp(200, b"{}")]) == (503, 1)
    assert run(1, [FakeResp(503, b"busy"), FakeResp(503, b"busy"), FakeResp(200, b"{}")]) == (503, 2)
    assert run(None, [FakeResp(503), FakeResp(503), FakeResp(200, b"{}")]) == (200, 3), "默认行为不变"
    assert run(None, [FakeResp(503), FakeResp(503), FakeResp(503)]) == (503, 3)
