"""通达信 MCP(问小达 / 官方托管 MCP)只读数据源。

协议:Streamable HTTP(JSON-RPC 2.0)
- 端点默认 https://mcp.tdx.com.cn:3001/mcp,可用环境变量 TDX_MCP_URL 覆盖
- 认证:环境变量 TDX_API_KEY(兼容 TDX_MCP_API_KEY 回退),请求头 `tdx-api-key: <key>`
- 流程:initialize → notifications/initialized → tools/call;响应可能是 JSON 或 SSE(text/event-stream),
  记录并复用 Mcp-Session-Id。
- 真实服务端 tools/list 目前只有一个只读工具 `tdx_wenda_quotes`
  (参数 question / range / page / size,其中 size 上限 100);`tdx_screener` 是本项目端点名,
  内部实际调用 `tdx_wenda_quotes`,用 question 问日期 + 涨停/炸板/跌停股票。
- 只做只读工具调用:白名单外的工具(写操作 / 线上不存在的工具)直接拒绝,不发请求。
- key 只保存在私有字段里,不写日志、不进异常文本;异常统一经 common.redact_text 脱敏;
  携带 key 的请求由 _http.PoliteSession(direct=True) 直连,不走环境代理,仍保留限频 / Retry-After / raw 落盘。
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
from typing import Any, Optional

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from common import redact_text, today_str  # noqa: E402
from sources._http import PoliteSession, get_header  # noqa: E402

DEFAULT_URL = "https://mcp.tdx.com.cn:3001/mcp"
DEFAULT_PROTOCOL_VERSION = "2025-03-26"
ENV_URL = "TDX_MCP_URL"
ENV_KEYS = ("TDX_API_KEY", "TDX_MCP_API_KEY")
API_KEY_HEADER = "tdx-api-key"

# 真实服务端 tools/list 当前只有 tdx_wenda_quotes;其余工具(含写操作 / 线上不存在的)
# 一律不在白名单内,直接拒绝且不发请求。
SCREENER_TOOL = "tdx_wenda_quotes"
READ_ONLY_TOOLS = frozenset({SCREENER_TOOL})

MAX_SCREENER_PAGES = 20
MAX_SCREENER_PAGE_SIZE = 100

_ROW_KEYS = ("rows", "data", "items", "list", "results", "records", "stocks", "datas", "result", "table", "content")


class TdxMcpError(RuntimeError):
    """通达信 MCP 协议 / 工具调用错误(消息已脱敏,不含 key)。"""


class _SessionExpired(TdxMcpError):
    """服务端会话已失效(通常是 HTTP 404 / session not found),可重置会话后有限重试一次。"""


_SESSION_EXPIRED_RE = re.compile(
    r"(?:session[^a-z0-9]{0,8}(?:not\s*found|expired|invalid|terminated|closed|unknown)"
    r"|unknown\s+session|invalid\s+session|session\s+id[^a-z0-9]{0,8}(?:expired|invalid|unknown)"
    r"|(?:会话|session)[^。\n]{0,12}(?:过期|失效|不存在|无效|已结束|已关闭))",
    re.IGNORECASE,
)


def _looks_like_session_expired(text: str) -> bool:
    return bool(_SESSION_EXPIRED_RE.search(str(text or "")))


# ---------------- 响应解析 ----------------
def _response_text(resp: Any) -> str:
    """优先按 UTF-8 解码响应体。

    requests 对 text/event-stream 没有 charset 时按 latin-1 解码 `resp.text`,UTF-8 中文字节里的 0x85
    会被 splitlines() 当成换行,把 SSE 的 data: 行截断。因此先取原始 bytes 用 UTF-8 解码,没有再回退 text。
    """
    content = getattr(resp, "content", None)
    if isinstance(content, (bytes, bytearray)):
        if content:
            return bytes(content).decode("utf-8", "replace")
        text = getattr(resp, "text", None)
        return text if isinstance(text, str) else ""
    text = getattr(resp, "text", None)
    if isinstance(text, str):
        return text
    return "" if content is None else str(content)


def _parse_sse_events(text: str) -> list[str]:
    """把 SSE 文本拆成每个事件的 data 负载(多行 data: 以换行拼接;忽略注释行与 [DONE])。"""
    events: list[str] = []
    data_lines: list[str] = []
    for line in text.splitlines():
        if line.strip() == "":
            if data_lines:
                payload = "\n".join(data_lines).strip()
                if payload and payload != "[DONE]":
                    events.append(payload)
                data_lines = []
            continue
        if line.startswith(":"):
            continue
        if line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
        # event:/id:/retry: 行不参与 JSON-RPC 负载
    if data_lines:
        payload = "\n".join(data_lines).strip()
        if payload and payload != "[DONE]":
            events.append(payload)
    return events


def _json_messages(text: str) -> list[Any]:
    text = (text or "").strip()
    if not text:
        return []
    try:
        data = json.loads(text)
        return data if isinstance(data, list) else [data]
    except (ValueError, TypeError):
        return []


def _decode_rpc_response(resp: Any, req_id: Optional[int]) -> Optional[dict]:
    """解析 JSON 或 SSE 响应,找出 JSON-RPC 响应消息(带 result / error)。"""
    text = _response_text(resp)
    ct = str(get_header(getattr(resp, "headers", {}), "Content-Type") or "").lower()
    messages: list[Any] = []
    if "text/event-stream" in ct or text.lstrip().startswith(("event:", "data:", ":")):
        for payload in _parse_sse_events(text):
            messages.extend(_json_messages(payload))
    else:
        messages = _json_messages(text)

    candidates = [m for m in messages if isinstance(m, dict) and ("result" in m or "error" in m)]
    if not candidates:
        return None
    if req_id is not None:
        for m in candidates:
            if m.get("id") == req_id or str(m.get("id")) == str(req_id):
                return m
    # 通知 / 无 id 响应或服务端 id 写法不同:取第一条有效响应
    for m in candidates:
        if req_id is None or m.get("id") is None or str(m.get("id")) == str(req_id):
            return m
    return candidates[0]


def _strip_code_fence(text: str) -> str:
    s = (text or "").strip()
    m = re.match(r"^```[A-Za-z0-9_-]*\s*\n?(.*?)\n?```$", s, re.DOTALL)
    if m:
        return m.group(1).strip()
    return s


def parse_text_payload(text: str) -> Optional[Any]:
    """尝试把工具正文解析成 JSON:去 ```json 围栏;也接受正文前后夹带说明文字。"""
    s = _strip_code_fence(text)
    if not s:
        return None
    for candidate in (s,):
        try:
            return json.loads(candidate)
        except (ValueError, TypeError):
            pass
    # 正文里有围栏块(前面还有说明文字)
    for block in re.findall(r"```(?:json|JSON)?\s*\n?(.*?)```", text or "", flags=re.DOTALL):
        try:
            return json.loads(block.strip())
        except (ValueError, TypeError):
            continue
    # 第一个 { / [ 到最后一个 } / ] 的片段
    first_obj = min((p for p in (s.find("{"), s.find("[")) if p >= 0), default=-1)
    if first_obj >= 0:
        last_obj = max(s.rfind("}"), s.rfind("]"))
        if last_obj > first_obj:
            try:
                return json.loads(s[first_obj:last_obj + 1])
            except (ValueError, TypeError):
                pass
    return None


def _rows_from_value(value: Any, columns: Any = None) -> list[dict]:
    if isinstance(value, list):
        dicts = [x for x in value if isinstance(x, dict)]
        if dicts and len(dicts) == len(value):
            return dicts
        if value and all(isinstance(x, (list, tuple)) for x in value) and isinstance(columns, list):
            cols = [str(c) for c in columns]
            out: list[dict] = []
            for row in value:
                if len(row) == len(cols) and [str(c) for c in row] == cols and not out:
                    continue  # 表头行(若源把表头也塞进了 data)
                out.append({cols[i]: row[i] for i in range(min(len(cols), len(row)))})
            return out
    if isinstance(value, dict):
        return _find_rows(value)
    return []


def _find_rows(obj: Any, depth: int = 0) -> list[dict]:
    """从结构化 JSON 里找出第一个「字典行列表」;支持 rows/data/items/...、
    headers(表头 list[str]) + 二维 data、columns/fields + 二维表。"""
    if depth > 4 or obj is None:
        return []
    if isinstance(obj, list):
        return [x for x in obj if isinstance(x, dict)] if obj and all(isinstance(x, dict) for x in obj) else []
    if not isinstance(obj, dict):
        return []
    headers = obj.get("headers")
    columns = headers if isinstance(headers, list) and headers else None
    if columns is None:
        columns = obj.get("columns") or obj.get("fields") or obj.get("columnsName")
    for key in _ROW_KEYS:
        if key in obj:
            rows = _rows_from_value(obj[key], columns)
            if rows:
                return rows
    # 任意「字典行列表」值兜底
    for value in obj.values():
        if isinstance(value, list) and value and all(isinstance(x, dict) for x in value):
            return value
    for value in obj.values():
        if isinstance(value, dict):
            rows = _find_rows(value, depth + 1)
            if rows:
                return rows
    return []


def _split_md_row(line: str) -> list[str]:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    cells = re.split(r"(?<!\\)\|", s)
    out = []
    for c in cells:
        c = c.replace("\\|", "|").strip()
        # 去掉 Markdown 粗体/代码标记
        c = re.sub(r"^\*\*(.*)\*\*$", r"\1", c).strip("`").strip()
        out.append(c)
    return out


def _is_md_separator(line: str) -> bool:
    if "|" not in line:
        return False
    s = line.strip().strip("|")
    parts = [p.strip() for p in s.split("|")]
    return bool(parts) and all(re.fullmatch(r":?-{2,}:?", p) for p in parts)


def parse_markdown_table(text: str) -> list[dict]:
    """把 Markdown 表格转成 list[dict];没有表头 / 分隔行时返回 []。"""
    lines = [ln.strip() for ln in (text or "").splitlines()]
    i = 0
    while i < len(lines) - 1:
        if "|" in lines[i] and _is_md_separator(lines[i + 1]):
            headers = _split_md_row(lines[i])
            headers = [h for h in headers]
            if not any(h for h in headers):
                i += 1
                continue
            rows: list[dict] = []
            j = i + 2
            while j < len(lines) and lines[j] and "|" in lines[j] and not _is_md_separator(lines[j]):
                cells = _split_md_row(lines[j])
                row: dict[str, Any] = {}
                for k, h in enumerate(headers):
                    if not h:
                        continue
                    row[h] = cells[k] if k < len(cells) else ""
                if any(str(v).strip() for v in row.values()):
                    rows.append(row)
                j += 1
            if rows:
                return rows
            i = j
        else:
            i += 1
    return []


def _content_text(result: dict) -> str:
    content = result.get("content")
    parts: list[str] = []
    if isinstance(content, str):
        parts.append(content)
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                txt = block.get("text")
                if isinstance(txt, str):
                    parts.append(txt)
    return "\n".join(p for p in parts if p is not None)


def extract_tool_result(result: dict, *, tool: str, arguments: dict) -> dict:
    """从 MCP tools/call 的 result 抽出 {tool, arguments, rows, text, structured}。"""
    text = _content_text(result)
    structured = result.get("structuredContent")
    parsed = parse_text_payload(text)

    rows: list[dict] = []
    if structured is not None:
        rows = _find_rows(structured)
    if not rows and parsed is not None:
        rows = _find_rows(parsed)
    if not rows and text:
        rows = parse_markdown_table(text)

    if structured is None and parsed is not None:
        structured = parsed
    return {"tool": tool, "arguments": dict(arguments), "rows": rows, "text": text, "structured": structured}


def _rpc_error_message(message: Any) -> str:
    if isinstance(message, dict):
        code = message.get("code")
        text = redact_text(str(message.get("message") or ""))[:300]
        return f"通达信 MCP JSON-RPC 错误 {code}: {text}"
    return f"通达信 MCP JSON-RPC 错误: {redact_text(str(message))[:300]}"


class TdxMcpClient:
    """通达信 MCP 客户端(Streamable HTTP,只读工具)。"""

    def __init__(self, api_key: Optional[str] = None, url: Optional[str] = None, timeout: int = 30, *,
                 session: Any = None, max_retries: int = 3, sleep: Any = None):
        key = api_key if api_key is not None else (os.environ.get("TDX_API_KEY") or os.environ.get("TDX_MCP_API_KEY") or "")
        key = str(key or "").strip()
        if not key:
            raise ValueError("缺少通达信 MCP API key:请设置环境变量 TDX_API_KEY(或兼容回退 TDX_MCP_API_KEY)")
        self._api_key = key
        self.url = str(url or os.environ.get(ENV_URL) or DEFAULT_URL).strip() or DEFAULT_URL
        self.timeout = timeout
        # 携带 tdx-api-key 的请求必须直连:不走环境代理 / 代理池
        self._session = session if session is not None else PoliteSession(timeout=timeout, max_retries=max_retries, sleep=sleep, direct=True)
        self._initialized = False
        self._session_id: Optional[str] = None
        self._protocol_version: Optional[str] = None
        self._next_id = 0
        # 同一客户端的 call_tool / initialize / session_id 读写全部串行(可重入锁,
        # initialize 会经 _post_rpc 重入);避免多线程共享 requests.Session 状态竞态。
        self._rpc_lock = threading.RLock()
        self._init_lock = self._rpc_lock
        self._init_result: dict = {}

    def __repr__(self) -> str:  # 不暴露 key
        return f"TdxMcpClient(url={self.url!r}, initialized={self._initialized})"

    # ---------------- 协议层 ----------------
    def _new_id(self) -> int:
        with self._rpc_lock:
            self._next_id += 1
            return self._next_id

    def _headers(self) -> dict:
        h = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            API_KEY_HEADER: self._api_key,
        }
        if self._session_id:
            h["Mcp-Session-Id"] = self._session_id
        if self._protocol_version:
            h["MCP-Protocol-Version"] = self._protocol_version
        return h

    def _reset_session_locked(self) -> None:
        """重置会话状态(调用方须持有 _rpc_lock)。"""
        self._initialized = False
        self._session_id = None
        self._protocol_version = None
        self._init_result = {}

    def _post_rpc(self, payload: dict, *, timeout: Optional[int] = None, allow_empty: bool = False) -> Optional[dict]:
        with self._rpc_lock:
            had_session = bool(self._session_id)
            r = self._session.post(self.url, json_body=payload, headers=self._headers(),
                                   timeout=timeout if timeout is not None else self.timeout)
            sid = get_header(getattr(r, "headers", {}), "Mcp-Session-Id")
            if sid:
                self._session_id = str(sid)
            status = int(getattr(r, "status_code", 0) or 0)
            if status in (401, 403):
                raise TdxMcpError(f"通达信 MCP 认证失败或被拒绝(HTTP {status})")
            if status == 404:
                if had_session:
                    raise _SessionExpired("通达信 MCP 会话已失效(HTTP 404)")
                raise TdxMcpError("通达信 MCP 端点不存在(HTTP 404)")
            if status >= 400:
                body = redact_text(_response_text(r))[:300]
                if had_session and _looks_like_session_expired(body):
                    raise _SessionExpired("通达信 MCP 会话已失效(HTTP %d)" % status)
                raise TdxMcpError(f"通达信 MCP HTTP {status}: {body}")
            text = _response_text(r)
            if allow_empty and not text.strip():
                return None
            msg = _decode_rpc_response(r, payload.get("id"))
            if msg is None:
                if allow_empty:
                    return None
                raise TdxMcpError("通达信 MCP 返回无法解析的响应")
            return msg

    def _handle_rpc_error(self, msg: Optional[dict]) -> None:
        if msg and "error" in msg:
            err = msg.get("error")
            text = ""
            if isinstance(err, dict):
                text = str(err.get("message") or "")
            else:
                text = str(err or "")
            if self._session_id and _looks_like_session_expired(text):
                raise _SessionExpired("通达信 MCP 会话已失效: " + redact_text(text)[:200])
            raise TdxMcpError(_rpc_error_message(err))

    def initialize(self) -> dict:
        """执行一次 initialize + notifications/initialized;可重复调用。"""
        with self._rpc_lock:
            if self._initialized:
                return self._init_result
            req_id = self._new_id()
            payload = {
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "initialize",
                "params": {
                    "protocolVersion": DEFAULT_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "ashare-review-workbench-data-access", "version": "0.1.0"},
                },
            }
            msg = self._post_rpc(payload)
            self._handle_rpc_error(msg)
            result = (msg or {}).get("result")
            if not isinstance(result, dict):
                raise TdxMcpError("通达信 MCP initialize 响应缺少 result")
            self._init_result = result
            self._protocol_version = str(result.get("protocolVersion") or DEFAULT_PROTOCOL_VERSION)
            note = {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}
            notif = self._post_rpc(note, allow_empty=True)
            self._handle_rpc_error(notif)
            self._initialized = True
            return result

    def _ensure_initialized(self) -> None:
        if not self._initialized:
            self.initialize()

    def list_tools(self, timeout: Optional[int] = None) -> list:
        """tools/list 辅助方法(排查 / 测试)。"""
        with self._rpc_lock:
            for attempt in range(2):
                try:
                    self._ensure_initialized()
                    payload = {"jsonrpc": "2.0", "id": self._new_id(), "method": "tools/list", "params": {}}
                    msg = self._post_rpc(payload, timeout=timeout)
                    self._handle_rpc_error(msg)
                    result = (msg or {}).get("result") or {}
                    tools = result.get("tools") if isinstance(result, dict) else None
                    return tools if isinstance(tools, list) else []
                except _SessionExpired:
                    if attempt == 0:
                        self._reset_session_locked()
                        continue
                    raise
            raise TdxMcpError("通达信 MCP tools/list 重试后仍未返回结果")

    def call_tool(self, tool: str, arguments: Optional[dict] = None, timeout: Optional[int] = None) -> dict:
        """调用一个工具并抽取 {tool, arguments, rows, text, structured}。"""
        if not isinstance(tool, str) or not tool.strip():
            raise ValueError("tool 必须是非空字符串")
        t = tool.strip()
        args = {} if arguments is None else arguments
        if not isinstance(args, dict):
            raise ValueError("arguments 必须是 JSON 对象")
        with self._rpc_lock:
            for attempt in range(2):
                try:
                    self._ensure_initialized()
                    payload = {
                        "jsonrpc": "2.0",
                        "id": self._new_id(),
                        "method": "tools/call",
                        "params": {"name": t, "arguments": dict(args)},
                    }
                    msg = self._post_rpc(payload, timeout=timeout)
                    self._handle_rpc_error(msg)
                    result = (msg or {}).get("result")
                    if not isinstance(result, dict):
                        raise TdxMcpError(f"通达信 MCP 工具 {t} 响应缺少 result")
                    if result.get("isError"):
                        err_text = _content_text(result) or "工具返回错误(无正文)"
                        raise TdxMcpError(f"通达信 MCP 工具 {t} 返回错误: {redact_text(err_text)[:300]}")
                    return extract_tool_result(result, tool=t, arguments=dict(args))
                except _SessionExpired:
                    # 服务端会话过期:重置后重新 initialize 并重试一次;第二次仍失效应如实抛出,不循环扣费
                    if attempt == 0:
                        self._reset_session_locked()
                        continue
                    raise
            raise TdxMcpError(f"通达信 MCP 工具 {t} 重试后仍未返回结果")


# ---------------- 源函数(供 fetch_endpoint / registry 调用) ----------------
def _build_question(message: str, date: Optional[str]) -> str:
    m = str(message or "").strip()
    if not m:
        raise ValueError("message 不能为空(如 涨停 / 炸板 / 跌停)")
    if date is None:
        day = today_str()
    else:
        day = str(date).strip()
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            raise ValueError("date 必须是 YYYY-MM-DD")
    if m in ("涨停", "炸板", "跌停"):
        return f"{day} {m}股票"
    if m.endswith("股票"):
        return f"{day} {m}"
    return f"{day} {m}"


def _extract_meta_total(structured: Any) -> Optional[int]:
    if not isinstance(structured, dict):
        return None
    meta = structured.get("meta")
    if not isinstance(meta, dict):
        return None
    t = meta.get("total")
    if isinstance(t, bool):
        return None
    if isinstance(t, (int, float)):
        return int(t)
    if isinstance(t, str) and t.strip().isdigit():
        return int(t.strip())
    return None


def tdx_screener(message: str = "涨停", date: Optional[str] = None, rang: str = "AG", pageNo: int = 1,
                 pageSize: int = 100, timeout: int = 30) -> dict:
    """通达信三池条件选股(端点名保持 tdx_screener)。

    内部实际调用真实工具 `tdx_wenda_quotes`:
    question = "<date> <message>股票"(如 "2026-12-28 涨停股票"),rang -> range,
    pageNo -> page,pageSize -> size(默认 / 上限 100)。
    若首包 meta.total 大于已取行数且本页满页,自动翻页到最多 MAX_SCREENER_PAGES 页;
    失败 / 限流如实抛出,不伪造。
    """
    question = _build_question(message, date)
    page = max(1, int(pageNo))
    size = int(pageSize)
    if size <= 0:
        size = MAX_SCREENER_PAGE_SIZE
    size = min(size, MAX_SCREENER_PAGE_SIZE)
    rng = str(rang or "AG").strip() or "AG"
    client = TdxMcpClient(timeout=timeout)

    first_args = {"question": question, "range": rng, "page": page, "size": size}
    all_rows: list[dict] = []
    page_texts: list[str] = []
    page_info: list[dict] = []
    first_structured: Any = None
    total: Optional[int] = None
    complete = False

    for offset in range(MAX_SCREENER_PAGES):
        cur_page = page + offset
        args = {"question": question, "range": rng, "page": cur_page, "size": size}
        res = client.call_tool(SCREENER_TOOL, args)
        if not isinstance(res, dict):
            raise TdxMcpError("通达信 MCP 返回结构异常")
        st = res.get("structured")
        if offset == 0:
            first_structured = st
            total = _extract_meta_total(st)
        rows = [r for r in (res.get("rows") or []) if isinstance(r, dict)]
        txt = res.get("text")
        if isinstance(txt, str):
            page_texts.append(txt)
        all_rows.extend(rows)
        page_info.append({"page": cur_page, "size": size, "rows": len(rows), "total": total})
        if not rows:
            complete = True if (total is None or len(all_rows) >= total) else False
            break
        if total is not None and len(all_rows) >= total:
            complete = True
            break
        if total is None:
            # 总量未知时不盲目翻页(省额度);本页不满一页可视为取完
            complete = len(rows) < size
            break
        # meta.total 仍大于已取行数:即使本页不满一页也继续翻页(最多 MAX_SCREENER_PAGES 页;
        # 下一页为空会立刻停,不会无限空翻)
    # 循环因 MAX_SCREENER_PAGES 用完时,上面未置 complete
    if page_info and not complete and total is not None and len(all_rows) >= total:
        complete = True

    pagination = {
        "question": question,
        "range": rng,
        "size": size,
        "pages": page_info,
        "page_count": len(page_info),
        "total": total,
        "fetched": len(all_rows),
        "complete": complete,
    }
    return {
        "tool": SCREENER_TOOL,
        "arguments": first_args,
        "rows": all_rows,
        "text": "\n".join(t for t in page_texts if t),
        "structured": first_structured,
        "pagination": pagination,
    }


def tdx_mcp_call(tool: str = "tdx_wenda_quotes", arguments: Optional[dict] = None, timeout: int = 30) -> dict:
    """通用只读工具调用;只接受真实白名单内的只读工具,其它(写操作 / 不存在工具)直接拒绝。"""
    if not isinstance(tool, str) or not tool.strip():
        raise ValueError("tool 必须是非空字符串")
    t = tool.strip()
    if t not in READ_ONLY_TOOLS:
        raise ValueError(f"工具 {t!r} 不在通达信 MCP 只读白名单内(当前可用:{', '.join(sorted(READ_ONLY_TOOLS))})")
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        raise ValueError("arguments 必须是 JSON 对象")
    client = TdxMcpClient(timeout=timeout)
    return client.call_tool(t, dict(arguments))
