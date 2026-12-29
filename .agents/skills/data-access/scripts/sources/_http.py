"""源库公共层:HTTP 取数 + 原始响应自动落盘(捕获上下文)+ 官方源限流 + 市场代码工具。

设计:
- 上游(a-stock-data / global-stock-data)代码块里的 requests.get / urlopen 一律改走这里的 http_get / http_text / http_json,
  这样每次传输层响应都按 研究宪法 §4 契约原样落到 <out_dir>/raw/,并把 raw_ref 记到当前捕获上下文,供映射层写进 evidence。
- 东财系请求仍走 common.em_get(跨进程串行锁);这里只是把它包一层以便落盘。
- 美股官方源(SEC / FINRA / CBOE / Treasury / CFTC / Nasdaq)走 official_get:按主机限流 + SEC 必须带真实联系方式 UA(环境变量 VRA_SEC_CONTACT)。
- 上下文用 contextvars,取数器在调用源函数前 with capture(...) 包住,源函数内部任何 http_* 调用都会自动记录。
"""
from __future__ import annotations

import contextvars
import hashlib
import json
import logging
import os
import random
import sys
import threading
import time
from urllib.parse import urlsplit
from dataclasses import dataclass, field
from typing import Any, Optional

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from common import LOG, UA, LockTimeout, em_get as _em_get, lock_file, save_raw, state_dir, unlock_file  # noqa: E402


@dataclass
class Capture:
    out_dir: Optional[str]
    source: str
    endpoint: str
    raws: list = field(default_factory=list)  # [{raw_ref, sha256, url, kind}]

    def record(self, content: bytes, ext: str, url: str = "", kind: str = "raw") -> Optional[str]:
        info = save_raw(self.out_dir, self.source, self.endpoint, content, ext, kind)
        self.raws.append({**info, "url": url[:200]})
        return info["raw_ref"]

    @property
    def last_raw_ref(self) -> Optional[str]:
        return self.raws[-1]["raw_ref"] if self.raws else None


_current: contextvars.ContextVar[Optional[Capture]] = contextvars.ContextVar("vra_capture", default=None)


class capture:
    """with capture(out_dir, source, endpoint) as cap: ... 源函数内的 http_* 调用自动落盘到 cap。"""

    def __init__(self, out_dir: Optional[str], source: str, endpoint: str):
        self.cap = Capture(out_dir, source, endpoint)

    def __enter__(self) -> Capture:
        self._token = _current.set(self.cap)
        return self.cap

    def __exit__(self, *exc):
        _current.reset(self._token)
        return False


def current_capture() -> Optional[Capture]:
    return _current.get()


def last_raw_ref() -> Optional[str]:
    """当前 capture 最近一次落盘的 raw_ref(单线程顺序请求时 = 刚才那次请求;并发场景请用 Response._vra_raw_ref)。"""
    cap = _current.get()
    return cap.last_raw_ref if cap is not None else None


def insecure_tls_allowed() -> bool:
    """证书校验失败时是否允许降级为不校验(仅研究用,默认否):环境变量 VRA_ALLOW_INSECURE_TLS=1。"""
    return os.environ.get("VRA_ALLOW_INSECURE_TLS", "") in ("1", "true", "yes")


def record_raw(content: bytes, ext: str = "json", url: str = "", kind: str = "raw") -> Optional[str]:
    """不经 http_* 取得的数据(TCP 客户端 / SDK DataFrame)由源函数显式落盘;kind=extracted 表示非传输层原文。"""
    cap = _current.get()
    return cap.record(content, ext, url, kind) if cap else None


def _guess_ext(content_type: str, url: str, content: bytes = b"") -> str:
    """按 Content-Type / URL 后缀定扩展名;text/plain 但正文以 { [ 开头(东财 datacenter / reportapi 常见)→ json。"""
    ct = (content_type or "").lower()
    if "json" in ct or url.endswith(".json"):
        return "json"
    head = content[:64].lstrip() if content else b""
    if head[:1] in (b"{", b"[") and "html" not in ct:
        return "json"
    if "html" in ct:
        return "html"
    if "xml" in ct or "rss" in ct or "atom" in ct:
        return "xml"
    if "csv" in ct or url.endswith(".csv"):
        return "csv"
    if "pdf" in ct or url.endswith(".pdf"):
        return "pdf"
    if "excel" in ct or "spreadsheet" in ct or url.endswith((".xls", ".xlsx")):
        return "xls"
    return "txt"


# ---------------- 普通 HTTP(requests) ----------------
#: 所有 http_get / http_post 共享的默认请求头:同一来源使用稳定指纹(UA / Accept / Accept-Language),
#: 与会话 Cookie 一起复用;调用方可按大小写不敏感方式覆盖。不伪造验证码 / 不轮换 UA。
DEFAULT_HTTP_HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}
#: 携带这些请求头(或 URL 查询参数)的请求视为携带凭据:强制直连,不受 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 影响。
_CREDENTIAL_HEADER_NAMES = frozenset({
    "authorization", "proxy-authorization", "x-api-key", "api-key", "x-auth-token",
    "tdx-api-key", "x-access-token", "x-goog-api-key", "x-finnhub-token",
})
_CREDENTIAL_QUERY_KEYS = frozenset({
    "api_key", "apikey", "access_token", "authorization", "sign", "signature", "secret",
})
_RETRYABLE_HTTP_STATUS = frozenset({429, 500, 502, 503, 504})


def _has_credential_headers(headers: Optional[dict]) -> bool:
    for k in (headers or {}):
        if str(k).lower() in _CREDENTIAL_HEADER_NAMES:
            return True
    return False


def _has_credential_url(url: str) -> bool:
    try:
        from urllib.parse import parse_qsl
        for k, _ in parse_qsl(urlsplit(str(url)).query, keep_blank_values=False):
            if k.lower() in _CREDENTIAL_QUERY_KEYS:
                return True
    except Exception:  # noqa: BLE001
        pass
    return False


def _is_credential_request(url: str, headers: Optional[dict]) -> bool:
    return _has_credential_headers(headers) or _has_credential_url(url)


_sessions: dict[str, Any] = {}
_lock = threading.Lock()


def _session(trust_env: bool = True, *, direct: bool = False):
    """按 (是否直连) 复用 requests.Session(会话 Cookie 复用)。

    direct=True 时强制 trust_env=False 并清空会话代理:即使环境设置 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 也不走代理。
    """
    import requests

    if direct:
        trust_env = False
    key = f"s{int(bool(trust_env))}"
    with _lock:
        if key not in _sessions:
            s = requests.Session()
            s.trust_env = bool(trust_env)
            if not trust_env:
                s.proxies.clear()
                s.auth = None
            s.headers.update(DEFAULT_HTTP_HEADERS)
            _sessions[key] = s
        else:
            # 兼容先前用 _session(False) 创建的会话:同样确保无代理、默认头一致
            s = _sessions[key]
            s.trust_env = bool(trust_env)
            if not trust_env:
                s.proxies.clear()
                s.auth = None
            for k, v in DEFAULT_HTTP_HEADERS.items():
                if k not in s.headers:
                    s.headers[k] = v
        return _sessions[key]


# ---------------- 通用请求限流(按 host 串行) + 重试 ----------------
DEFAULT_HTTP_MIN_INTERVAL = 0.5   # 同一 host 两次请求最小间隔(秒)
HTTP_MAX_RETRIES = 2
HTTP_BACKOFF = 1.0
HTTP_MAX_BACKOFF = 8.0
_HTTP_SLEEP = time.sleep
_HTTP_RNG = random

# 可选跨进程 host 限流:按 host 哈希各用一个持久目录锁文件(flock + 预留下次起始时间戳)。
# 默认开启;VRA_HTTP_CROSS_PROCESS_THROTTLE=0 关闭;VRA_HTTP_THROTTLE_DIR 覆盖目录;
# VRA_HTTP_THROTTLE_LOCK_TIMEOUT_SEC 控制等锁上限(超时 fail-open,只保留进程内限频,不拖死请求)。
HTTP_CROSS_PROCESS_ENV = "VRA_HTTP_CROSS_PROCESS_THROTTLE"
HTTP_THROTTLE_DIR_ENV = "VRA_HTTP_THROTTLE_DIR"
HTTP_THROTTLE_LOCK_TIMEOUT_ENV = "VRA_HTTP_THROTTLE_LOCK_TIMEOUT_SEC"
HTTP_THROTTLE_LOCK_TIMEOUT_DEFAULT = 5.0


def _http_sleep(seconds: float) -> None:
    if seconds and seconds > 0:
        _HTTP_SLEEP(seconds)


def cross_process_throttle_enabled() -> bool:
    raw = os.environ.get(HTTP_CROSS_PROCESS_ENV, "1").strip().lower()
    return raw not in ("0", "false", "no", "off", "disable", "disabled", "")


def http_throttle_lock_timeout_sec() -> float:
    raw = os.environ.get(HTTP_THROTTLE_LOCK_TIMEOUT_ENV, "").strip()
    if not raw:
        return HTTP_THROTTLE_LOCK_TIMEOUT_DEFAULT
    try:
        val = float(raw)
    except ValueError:
        return HTTP_THROTTLE_LOCK_TIMEOUT_DEFAULT
    if val != val or val <= 0:
        return HTTP_THROTTLE_LOCK_TIMEOUT_DEFAULT
    return min(max(val, 0.05), 60.0)


def _http_throttle_dir() -> str:
    raw = os.environ.get(HTTP_THROTTLE_DIR_ENV, "").strip()
    if raw:
        return os.path.abspath(os.path.expanduser(raw))
    return os.path.join(state_dir(), "http-throttle")


def _cross_process_host_delay(host: str, min_interval: float, rng: Any) -> float:
    """在跨进程 host 锁内预留下一次请求的起始时间,返回还需等待的秒数。

    锁只覆盖读写时间戳的极短窗口,绝不在网络请求期间持有,避免进程互相拖死。
    失败 / 等锁超时 fail-open 返回 0(进程内限频仍生效),不把取数拖垮。
    """
    if min_interval <= 0:
        return 0.0
    path = os.path.join(_http_throttle_dir(), "host-" + hashlib.sha256(host.encode("utf-8")).hexdigest()[:16] + ".lock")
    lf = None
    try:
        parent = os.path.dirname(path) or "."
        os.makedirs(parent, exist_ok=True, mode=0o700)
        try:
            fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
        except OSError as exc:
            LOG.debug("跨进程 host 限流无法打开锁文件,跳过: %s", type(exc).__name__)
            return 0.0
        try:
            if sys.platform != "win32":
                try:
                    os.fchmod(fd, 0o600)
                except OSError:
                    pass
            lf = os.fdopen(fd, "a+", encoding="utf-8")
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        lock_file(lf, http_throttle_lock_timeout_sec(), label=f"{host} 跨进程限流锁")
        lf.seek(0)
        try:
            last = float(lf.read().strip() or 0)
        except ValueError:
            last = 0.0
        now = time.time()
        jitter = rng.uniform(0, min_interval * 0.25) if min_interval > 0 else 0.0
        start_at = max(now, last + min_interval + jitter)
        delay = max(0.0, start_at - now)
        lf.seek(0)
        lf.truncate()
        lf.write(str(start_at))
        lf.flush()
        return delay
    except LockTimeout:
        LOG.warning("跨进程 host 限流等锁超时,本次仅按进程内限频执行(host=%s)", host)
        return 0.0
    except Exception as exc:  # noqa: BLE001 — 限流辅助失败不拖垮取数
        LOG.debug("跨进程 host 限流跳过(host=%s): %s", host, type(exc).__name__)
        return 0.0
    finally:
        if lf is not None:
            try:
                unlock_file(lf)
            except Exception:  # noqa: BLE001
                pass
            try:
                lf.close()
            except Exception:  # noqa: BLE001
                pass


class _HostThrottle:
    """按 host 串行 + 最小间隔 + 随机抖动;锁覆盖整个请求,避免同 host 并发。
    可选跨进程 host 限流(默认开启;注入自定义 sleep/rng 的测试实例默认关闭)。"""

    def __init__(self, min_interval: float = DEFAULT_HTTP_MIN_INTERVAL, sleep: Any = None, rng: Any = None,
                 cross_process: Optional[bool] = None):
        self.min_interval = max(0.0, float(min_interval))
        self._sleep = sleep or _http_sleep
        self._rng = rng or _HTTP_RNG
        self._cross_process = (sleep is None and rng is None) if cross_process is None else bool(cross_process)
        self._locks: dict[str, threading.Lock] = {}
        self._last: dict[str, float] = {}
        self._guard = threading.Lock()

    def lock_for(self, host: str) -> threading.Lock:
        with self._guard:
            lock = self._locks.get(host)
            if lock is None:
                lock = threading.Lock()
                self._locks[host] = lock
            return lock

    def wait(self, host: str) -> None:
        last = self._last.get(host)
        if last is None:
            return
        gap = self.min_interval - (time.monotonic() - last)
        if gap > 0:
            jitter = self._rng.uniform(0, self.min_interval * 0.25) if self.min_interval > 0 else 0.0
            self._sleep(gap + jitter)

    def cross_process_wait(self, host: str) -> None:
        if not self._cross_process or self.min_interval <= 0 or not cross_process_throttle_enabled():
            return
        delay = _cross_process_host_delay(host, self.min_interval, self._rng)
        if delay > 0:
            self._sleep(delay)

    def mark(self, host: str) -> None:
        self._last[host] = time.monotonic()


_HTTP_THROTTLE = _HostThrottle(DEFAULT_HTTP_MIN_INTERVAL)


def _http_backoff_delay(attempt: int, retry_after: Optional[float] = None) -> float:
    if retry_after is not None:
        return min(max(0.0, float(retry_after)), HTTP_MAX_BACKOFF)
    base = HTTP_BACKOFF * (2 ** attempt)
    jitter = _HTTP_RNG.uniform(0, base * 0.25) if base > 0 else 0.0
    return min(HTTP_MAX_BACKOFF, base + jitter)


def _http_request(method: str, url: str, *, direct: bool = False, headers: Optional[dict] = None,
                  ext: Optional[str] = None, encoding: Optional[str] = None, retries: Optional[int] = None,
                  **req_kw) -> Any:
    """统一请求:凭据请求强制直连、按 host 串行限频、429/5xx/连接类错误退避重试(遵守 Retry-After)。
    retries=None 沿用全局 HTTP_MAX_RETRIES;传 0 表示本次不重试,传 n 表示最多重试 n 次。"""
    use_direct = bool(direct or _is_credential_request(url, headers))
    # 位置参数(Positional)以兼容既有把 _session 打桩成 lambda *a 的测试;直连由 _session 的 direct 分支等价保证
    session = _session(False if use_direct else True)
    host = (urlsplit(url).netloc or url).lower()
    attempts = max(0, int(HTTP_MAX_RETRIES if retries is None else retries))
    call = session.get if method.upper() == "GET" else session.post
    lock = _HTTP_THROTTLE.lock_for(host)
    for attempt in range(attempts + 1):
        try:
            with lock:
                _HTTP_THROTTLE.wait(host)
                cp_wait = getattr(_HTTP_THROTTLE, "cross_process_wait", None)
                if callable(cp_wait):
                    cp_wait(host)
                try:
                    r = call(url, **req_kw)
                finally:
                    _HTTP_THROTTLE.mark(host)
        except Exception as exc:  # noqa: BLE001
            if attempt < attempts and _is_retryable_exception(exc):
                _http_sleep(_http_backoff_delay(attempt))
                continue
            raise
        if encoding:
            r.encoding = encoding
        cap = _current.get()
        if cap is not None:
            content = getattr(r, "content", b"") or b""
            ct = get_header(getattr(r, "headers", {}), "Content-Type") or ""
            final_url = getattr(r, "url", "") or url
            r._vra_raw_ref = cap.record(content, ext or _guess_ext(ct, final_url, content), final_url)  # type: ignore[attr-defined]
        else:
            r._vra_raw_ref = None  # type: ignore[attr-defined]
        status = int(getattr(r, "status_code", 0) or 0)
        if status in _RETRYABLE_HTTP_STATUS and attempt < attempts:
            ra = _retry_after_seconds(get_header(getattr(r, "headers", {}), "Retry-After"))
            _http_sleep(_http_backoff_delay(attempt, ra))
            continue
        return r
    raise RuntimeError(f"请求失败 {host} — 重试耗尽")


def http_get(url: str, params: Optional[dict] = None, headers: Optional[dict] = None, timeout: int = 15,
             encoding: Optional[str] = None, ext: Optional[str] = None, direct: bool = False,
             retries: Optional[int] = None, **kw):
    """GET → requests.Response;响应原文自动落盘。encoding 指定解码(如 gbk)。
    direct=True(或带凭据请求头 / 查询参数)强制直连,不走环境代理;按 host 串行限频 + 退避重试。
    retries=None 沿用全局 HTTP_MAX_RETRIES(默认行为不变);传 0 不重试,传 n 最多重试 n 次。"""
    return _http_request("GET", url, params=params, headers=headers, timeout=timeout, encoding=encoding, ext=ext,
                         direct=direct, retries=retries, **kw)


def http_post(url: str, data: Optional[dict] = None, json_body: Optional[Any] = None, params: Optional[dict] = None, headers: Optional[dict] = None,
              timeout: int = 15, ext: Optional[str] = None, direct: bool = False, retries: Optional[int] = None, **kw):
    """POST(表单 data 或 JSON body)→ requests.Response;响应原文自动落盘。
    direct=True(或带凭据请求头 / 查询参数)强制直连,不走环境代理;按 host 串行限频 + 退避重试。
    retries=None 沿用全局 HTTP_MAX_RETRIES(默认行为不变);传 0 不重试,传 n 最多重试 n 次。"""
    return _http_request("POST", url, data=data, json=json_body, params=params, headers=headers, timeout=timeout,
                         encoding=None, ext=ext, direct=direct, retries=retries, **kw)


def http_post_json(url: str, **kw) -> Any:
    r = http_post(url, **kw)
    r.raise_for_status()
    return r.json()


def http_text(url: str, **kw) -> str:
    r = http_get(url, **kw)
    r.raise_for_status()
    return r.text


def http_json(url: str, **kw) -> Any:
    r = http_get(url, **kw)
    r.raise_for_status()
    return r.json()


def em(url: str, params: Optional[dict] = None, headers: Optional[dict] = None, timeout: int = 15, ext: Optional[str] = None):
    """东财系:走 common.em_get(跨进程串行 + 代理回退),响应落盘。"""
    r = _em_get(url, params=params, headers=headers, timeout=timeout)
    cap = _current.get()
    r._vra_raw_ref = cap.record(r.content, ext or _guess_ext(r.headers.get("Content-Type", ""), r.url, r.content), r.url) if cap is not None else None  # type: ignore[attr-defined]
    return r


def em_json(url: str, **kw) -> Any:
    r = em(url, **kw)
    r.raise_for_status()
    return r.json()


def urlopen_bytes(url: str, headers: Optional[dict] = None, timeout: int = 15, ext: str = "txt") -> bytes:
    """标准库取原文(上游若干脚本用 urllib),同样落盘。"""
    import urllib.request

    req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = resp.read()
    cap = _current.get()
    if cap is not None:
        cap.record(data, ext, url)
    return data


# ---------------- 美股官方源统一出口(移植自 global-stock-data V2.0) ----------------
class DataNotAvailable(RuntimeError):
    """该日 / 该标的确实没有数据(非交易日、文件未发布)——可安全回退;与配置 / 网络错误区分。"""


class ResourceUnavailable(RuntimeError):
    """资源未取得，不能据此推断业务无数据。日期/形式回退仅由对应源函数决定。"""


class _RateLimiter:
    def __init__(self, max_per_sec: float):
        self._interval = 1.0 / float(max_per_sec)
        self._last = 0.0
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            gap = self._interval - (time.monotonic() - self._last)
            if gap > 0:
                time.sleep(gap)
            self._last = time.monotonic()


_LIMITS = {"sec.gov": _RateLimiter(8), "finra.org": _RateLimiter(4), "cboe.com": _RateLimiter(4), "nasdaq.com": _RateLimiter(2),
           "_default": _RateLimiter(5)}


def _limiter_for(url: str) -> _RateLimiter:
    for host, lim in _LIMITS.items():
        if host != "_default" and host in url:
            return lim
    return _LIMITS["_default"]


def sec_contact() -> str:
    """SEC 要求 UA 含真实联系方式:'Name email@domain';从环境变量 VRA_SEC_CONTACT 读,不进配置文件。

    整理口径与设置页一致:中间连续空白(含换行、制表符)并成一个空格,只收可打印英文字符,不合格当没填。
    🔴 不整理的话,夹着换行的值会被 requests 拒绝,而它的报错里带着整串原值 —— 姓名就跟着错误信息进了信封。
    """
    v = " ".join(os.environ.get("VRA_SEC_CONTACT", "").split())
    return v if v and all(" " <= ch <= "~" for ch in v) else ""


def send_to_sec(send, url: str, **kwargs):
    """带联系方式的请求只发给 sec.gov:发之前核对主机名,跳转自己跟,跳到站外就停(requests 跳转时会把 User-Agent 一起带过去)。"""
    from urllib.parse import urljoin, urlsplit

    for _ in range(4):
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        if parts.scheme != "https" or not (host == "sec.gov" or host.endswith(".sec.gov")):
            raise RuntimeError(f"SEC 的请求要发到站外({host or '空地址'}),联系方式只发给 SEC,已停止")
        r = send(url, allow_redirects=False, **kwargs)
        if r.status_code not in (301, 302, 303, 307, 308) or not r.headers.get("Location"):
            return r
        url = urljoin(url, r.headers["Location"])
        kwargs.pop("params", None)      # 跳转地址里已经带着参数
    raise RuntimeError("SEC 的请求跳转次数过多,已停止")


def _may_be_unavailable_object(resp) -> bool:
    # S3 缺少 ListBucket 权限时，不存在的对象也可能返回 AccessDenied；
    # 反过来 AccessDenied 不能证明对象不存在。
    if resp.status_code == 404:
        return True
    if resp.status_code != 403:
        return False
    ctype = (resp.headers.get("Content-Type") or "").lower()
    head = (resp.text or "")[:500]
    return "xml" in ctype and "<Code>AccessDenied</Code>" in head


def official_get(url: str, params: Optional[dict] = None, headers: Optional[dict] = None, timeout: int = 30,
                 as_json: bool = False, ext: Optional[str] = None):
    """SEC / FINRA / CBOE / Treasury / CFTC / Nasdaq:按主机限流 + SEC UA 声明 + 友好错误;响应落盘。
    raw 绑定:响应原文经 capture 落盘;因返回值为 json/str(非 Response),调用方若需本次 raw_ref 请在调用后立即用 last_raw_ref()(顺序调用场景)。
    """
    import requests

    if "sec.gov" in url:
        c = sec_contact()
        if not c or "@" not in c:
            if os.environ.get("VRA_SEC_CONTACT", "").strip():   # 填了但格式不对:不把填的内容拼进来
                raise RuntimeError("SEC 联系方式格式不对:只能用英文姓名和邮箱(英文字符),例如 'Zhang San zhangsan@example.com'")
            raise RuntimeError("SEC 要求声明 User-Agent(真实姓名与邮箱):请在「接入 AI」页填 SEC 联系方式,或设置环境变量 VRA_SEC_CONTACT='Name email@domain'")
        h = {"User-Agent": c, "Accept-Encoding": "gzip, deflate"}
    else:
        h = {"User-Agent": UA}
    h.update(headers or {})
    _limiter_for(url).wait()
    try:
        # SEC 请求携带联系人/鉴权 UA;凭据请求一律直连,不受环境代理影响(位置参数以兼容既有测试桩)
        use_direct = "sec.gov" in url or _is_credential_request(url, h)
        get = _session(False if use_direct else True).get
        r = send_to_sec(get, url, params=params, headers=h, timeout=timeout) if "sec.gov" in url else get(url, params=params, headers=h, timeout=timeout)
        cap = _current.get()
        if cap is not None:
            cap.record(r.content, ext or _guess_ext(r.headers.get("Content-Type", ""), r.url, r.content), r.url)
        r.raise_for_status()
    except requests.HTTPError as e:
        resp = e.response
        if resp is None:  # raise_for_status 一定带响应；别处构造的 HTTPError 不带，原样抛出
            raise
        code = resp.status_code
        low = (resp.text or "")[:4000].lower()
        if code == 403 and "undeclared" in low:
            # 不把填的姓名邮箱拼进来:错误消息会进信封、经 API / MCP 回传
            raise RuntimeError("SEC 拒绝:User-Agent 未被识别为已声明(检查填的 SEC 联系方式是不是「英文姓名 邮箱」)") from e
        if _may_be_unavailable_object(resp):
            raise ResourceUnavailable(f"HTTP {code} {url[:80]} — 资源未取得，无法确认数据是否存在；可能未发布、路径变更或访问受限") from e
        hint = {403: "被拒绝:限流 / 封禁 / 权限，原因未核实", 429: "请求过快"}.get(code, "")
        raise RuntimeError(f"HTTP {code} {url[:80]} — {hint}") from e
    except requests.RequestException as e:
        raise RuntimeError(f"请求失败 {url[:80]} — {type(e).__name__}: {e}") from e
    return r.json() if as_json else r.text


# ---------------- Yahoo crumb 会话(移植) ----------------
# 设计说明:fc.yahoo.com(取 cookie)与 getcrumb(取 crumb)两次握手属**鉴权辅助流**,不是数据响应:不落 raw、crumb 不会出现在任何 evidence.raw_ref;
# 只有随后 yahoo_get 的业务响应落盘。这样避免会话令牌进入运行目录,同时保持"数据响应全量落盘"。
_yahoo: dict[str, Any] = {"session": None, "crumb": None}


def yahoo_session():
    import requests

    if _yahoo["session"] is not None and _yahoo["crumb"]:
        return _yahoo["session"], _yahoo["crumb"]
    s = requests.Session()
    s.trust_env = False
    s.proxies.clear()
    s.headers.update(DEFAULT_HTTP_HEADERS)
    s.get("https://fc.yahoo.com", timeout=10)
    r = s.get("https://query2.finance.yahoo.com/v1/test/getcrumb", timeout=10)
    r.raise_for_status()
    _yahoo["session"], _yahoo["crumb"] = s, r.text
    return s, r.text


def yahoo_get(url: str, params: Optional[dict] = None, timeout: int = 15) -> Any:
    s, crumb = yahoo_session()
    r = s.get(url, params={**(params or {}), "crumb": crumb}, timeout=timeout)
    cap = _current.get()
    r._vra_raw_ref = cap.record(r.content, "json", r.url) if cap is not None else None  # type: ignore[attr-defined]
    r.raise_for_status()
    return r.json()


def yahoo_quote_summary(symbol: str, modules: list[str]) -> dict:
    data = yahoo_get(f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/{symbol}", {"modules": ",".join(modules)})
    results = (data.get("quoteSummary") or {}).get("result") or [{}]
    return results[0] if results else {}




# ---------------- 礼貌请求 helper(标准请求头 / 会话复用 / 按 host 串行限速 / 退避重试) ----------------
class PoliteRequestError(RuntimeError):
    """礼貌请求层:连接 / 超时重试耗尽或请求无法完成;错误消息不包含请求头 / 凭据。"""


DEFAULT_POLITE_HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json, text/event-stream, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}


def get_header(headers: Any, name: str) -> Optional[str]:
    """大小写不敏感地取响应/请求头;兼容普通 dict 与 requests 的 CaseInsensitiveDict。"""
    if not headers:
        return None
    try:
        v = headers.get(name)
        if v is not None:
            return v
    except Exception:  # noqa: BLE001 — 某些映射对象没有 .get
        pass
    try:
        lname = name.lower()
        for k, v in dict(headers).items():
            if str(k).lower() == lname:
                return v
    except Exception:  # noqa: BLE001
        pass
    return None


def _merge_headers(base: dict, extra: Optional[dict]) -> dict:
    """合并请求头;调用方传入的头按大小写不敏感覆盖标准头(如 Accept / tdx-api-key)。"""
    out = dict(base)
    index = {str(k).lower(): k for k in out}
    for k, v in (extra or {}).items():
        old = index.get(str(k).lower())
        if old is not None and old != k:
            out.pop(old, None)
        out[k] = v
        index[str(k).lower()] = k
    return out


def _retry_after_seconds(value: Any) -> Optional[float]:
    """Retry-After 支持秒数或 HTTP-date;解析失败返回 None。"""
    if value is None or str(value).strip() == "":
        return None
    s = str(value).strip()
    try:
        return max(0.0, float(s))
    except ValueError:
        pass
    try:
        from datetime import datetime, timezone
        from email.utils import parsedate_to_datetime

        dt = parsedate_to_datetime(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, (dt - datetime.now(timezone.utc)).total_seconds())
    except Exception:  # noqa: BLE001
        return None


def _is_retryable_exception(exc: Exception) -> bool:
    """只对连接 / 超时 / 传输中断类错误重试;参数错误等不重试。"""
    try:
        import requests

        if isinstance(exc, (requests.exceptions.ConnectionError, requests.exceptions.Timeout,
                            requests.exceptions.ChunkedEncodingError, requests.exceptions.ContentDecodingError)):
            return True
    except Exception:  # noqa: BLE001
        pass
    return isinstance(exc, (ConnectionError, TimeoutError, OSError))


class PoliteSession:
    """带标准请求头、会话复用、按 host 串行限速 + 随机抖动、退避重试的请求包装。

    - 仅重试 429 / 500 / 502 / 503 / 504 与连接类错误;401 / 403 / 404 不重试。
    - 尊重 Retry-After(秒数或 HTTP-date),等待时间不超过 max_backoff。
    - 不记录 / 不打印请求头;错误消息只带 host 与异常类型。
    - 响应仍通过当前 capture 上下文落盘 raw,并设置 response._vra_raw_ref。
    """

    RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})

    def __init__(self, *, headers: Optional[dict] = None, timeout: int = 30, min_interval: float = 0.5,
                 max_retries: int = 3, backoff: float = 1.0, max_backoff: float = 8.0,
                 transport: Any = None, sleep: Any = None, rng: Any = None, direct: bool = False,
                 cross_process: Optional[bool] = None):
        self.headers = _merge_headers(DEFAULT_POLITE_HEADERS, headers)
        self.direct = bool(direct)
        self._injected_transport = transport is not None
        self._transport_direct = False
        self.timeout = timeout
        self.min_interval = max(0.0, float(min_interval))
        self.max_retries = max(0, int(max_retries))
        self.backoff = max(0.0, float(backoff))
        self.max_backoff = max(0.0, float(max_backoff))
        self._transport = transport
        self._sleep = sleep or time.sleep
        self._rng = rng or __import__("random")
        # 默认对生产实例启用跨进程限流;注入自定义 sleep/rng 的测试实例默认关闭以保持既有断言稳定
        self._cross_process = (sleep is None and rng is None) if cross_process is None else bool(cross_process)
        self._host_locks: dict[str, threading.Lock] = {}
        self._host_last: dict[str, float] = {}
        self._locks_guard = threading.Lock()

    def _get_transport(self, required_direct: bool = False):
        if self._injected_transport:
            return self._transport
        if self._transport is not None and (self._transport_direct or not required_direct):
            return self._transport
        import requests

        s = requests.Session()
        use_direct = bool(self.direct or required_direct)
        s.trust_env = not use_direct
        if use_direct:
            s.proxies.clear()
            s.auth = None
        self._transport = s
        self._transport_direct = use_direct
        return self._transport

    def _host_lock(self, host: str) -> threading.Lock:
        with self._locks_guard:
            lock = self._host_locks.get(host)
            if lock is None:
                lock = threading.Lock()
                self._host_locks[host] = lock
            return lock

    def _wait_slot(self, host: str) -> None:
        last = self._host_last.get(host)
        if last is None:
            return
        gap = self.min_interval - (time.monotonic() - last)
        if gap > 0:
            jitter = self._rng.uniform(0, self.min_interval * 0.25) if self.min_interval > 0 else 0.0
            self._sleep(gap + jitter)

    def _wait_cross_process(self, host: str) -> None:
        if not self._cross_process or self.min_interval <= 0 or not cross_process_throttle_enabled():
            return
        delay = _cross_process_host_delay(host, self.min_interval, self._rng)
        if delay > 0:
            self._sleep(delay)

    def _backoff_delay(self, attempt: int, retry_after: Optional[float] = None) -> float:
        if retry_after is not None:
            return min(max(0.0, float(retry_after)), self.max_backoff)
        base = self.backoff * (2 ** attempt)
        jitter = self._rng.uniform(0, base * 0.25) if base > 0 else 0.0
        return min(self.max_backoff, base + jitter)

    def _record_response(self, resp: Any, url: str) -> Optional[str]:
        cap = _current.get()
        ref = None
        if cap is not None and resp is not None:
            content = getattr(resp, "content", b"") or b""
            if isinstance(content, str):
                content = content.encode("utf-8", "replace")
            headers = getattr(resp, "headers", {}) or {}
            ct = get_header(headers, "Content-Type") or ""
            final_url = getattr(resp, "url", "") or url
            ext = "sse" if "event-stream" in str(ct).lower() else _guess_ext(str(ct), str(final_url), content)
            try:
                ref = cap.record(content, ext, str(final_url))
            except Exception:  # noqa: BLE001 — 落盘失败不拖垮业务响应
                ref = None
        if resp is not None:
            try:
                setattr(resp, "_vra_raw_ref", ref)
            except Exception:  # noqa: BLE001
                pass
        return ref

    def request(self, method: str, url: str, *, json_body: Optional[Any] = None, data: Optional[Any] = None,
                params: Optional[dict] = None, headers: Optional[dict] = None, timeout: Optional[int] = None,
                max_retries: Optional[int] = None, allow_redirects: bool = True):
        attempts = self.max_retries if max_retries is None else max(0, int(max_retries))
        merged = _merge_headers(self.headers, headers)
        # 凭据请求(tdx-api-key / Authorization 等)必须直连
        required_direct = self.direct or _is_credential_request(url, merged)
        transport = self._get_transport(required_direct)
        host = urlsplit(url).netloc or url
        lock = self._host_lock(host)
        for attempt in range(attempts + 1):
            req_kwargs: dict[str, Any] = {"headers": dict(merged), "timeout": self.timeout if timeout is None else timeout,
                                          "allow_redirects": allow_redirects}
            if params is not None:
                req_kwargs["params"] = params
            if json_body is not None:
                req_kwargs["json"] = json_body
            if data is not None:
                req_kwargs["data"] = data
            try:
                with lock:
                    self._wait_slot(host)
                    self._wait_cross_process(host)
                    try:
                        resp = transport.request(method.upper(), url, **req_kwargs)
                    finally:
                        self._host_last[host] = time.monotonic()
            except Exception as exc:  # noqa: BLE001
                if _is_retryable_exception(exc) and attempt < attempts:
                    self._sleep(self._backoff_delay(attempt))
                    continue
                raise PoliteRequestError(f"请求失败 {host} — {type(exc).__name__}") from exc
            self._record_response(resp, url)
            status = int(getattr(resp, "status_code", 0) or 0)
            if status in _RETRYABLE_HTTP_STATUS and attempt < attempts:
                ra = _retry_after_seconds(get_header(getattr(resp, "headers", {}), "Retry-After"))
                self._sleep(self._backoff_delay(attempt, ra))
                continue
            return resp
        raise PoliteRequestError(f"请求失败 {host} — 重试耗尽")

    def post(self, url: str, **kw):
        return self.request("POST", url, **kw)

    def get(self, url: str, **kw):
        return self.request("GET", url, **kw)


_default_polite_lock = threading.Lock()
_default_polite: Optional[PoliteSession] = None


def polite_session(**kw) -> PoliteSession:
    """模块级共享 PoliteSession(连接复用);首次调用时按参数创建。"""
    global _default_polite
    with _default_polite_lock:
        if _default_polite is None:
            _default_polite = PoliteSession(**kw)
        return _default_polite


def polite_post(url: str, *, json_body: Optional[Any] = None, data: Optional[Any] = None, params: Optional[dict] = None,
                headers: Optional[dict] = None, timeout: int = 30, max_retries: Optional[int] = None,
                session: Optional[PoliteSession] = None, **kw):
    """礼貌 POST 便捷入口;可传 session 复用自定义 PoliteSession,默认用模块级共享会话。"""
    s = session or polite_session(**kw)
    return s.post(url, json_body=json_body, data=data, params=params, headers=headers, timeout=timeout, max_retries=max_retries)


# ---------------- 市场代码工具(移植 + 扩展 US / HK) ----------------
def assert_us_ticker(ticker: str) -> str:
    t = str(ticker).upper().strip()
    if t.endswith(".HK") or (t.isdigit() and len(t) in (4, 5)):
        raise ValueError(f"{ticker!r} 看起来是港股代码;该端点仅支持美股")
    if not t.replace(".", "").replace("-", "").isalnum():
        raise ValueError(f"无效的美股 ticker: {ticker!r}")
    return t


def norm_hk(code: str) -> str:
    """港股代码 → 5 位数字(00700);接受 700 / 0700 / 00700 / 0700.HK / hk00700。"""
    c = str(code).strip().upper().replace("HK", "").replace(".", "").strip()
    if not c.isdigit() or len(c) > 5:
        raise ValueError(f"无法解析港股代码 {code!r}")
    return c.zfill(5)


def us_ticker_for(source: str, ticker: str) -> str:
    """带股份类别的美股代码按源改写（2026-10-09 逐源实测伯克希尔 B）：腾讯 / 新浪 / 百度认 BRK.B；
    Yahoo 认 BRK-B（BRK.B 回 404）；东财认 BRK_B（BRK.B 搜不到，公告接口静默回 0 条）；
    FINRA 空头日文件写 BRK/B。普通代码原样返回。"""
    t = assert_us_ticker(ticker)
    if source == "yahoo":
        return t.replace(".", "-")
    if source == "eastmoney":
        return t.replace(".", "_").replace("-", "_")
    if source == "finra":
        return t.replace(".", "/").replace("-", "/")
    return t


def em_secid_global(symbol: str, market: str) -> str:
    """东财 push2 secid:美股 105/106/107 前缀(按交易所,先试 105 NASDAQ / 106 NYSE / 107 AMEX),港股 116。"""
    if market == "HK":
        return f"116.{norm_hk(symbol)}"
    return f"105.{assert_us_ticker(symbol)}"


def dump_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8")
