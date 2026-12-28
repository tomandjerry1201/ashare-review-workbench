"""离线测试:通达信 MCP 客户端 / 礼貌请求 / 映射器 / TDX key 脱敏。不访问网络,只用假 key。"""
from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest
import requests

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
REPO = os.path.abspath(os.path.join(SCRIPTS, "..", "..", "..", ".."))
REPO_REGISTRY = os.path.join(REPO, "datasources", "registry.json")
sys.path.insert(0, SCRIPTS)

import common  # noqa: E402
from sources import _http, mappers_tdx_mcp, tdx_mcp  # noqa: E402

FAKE_KEY = "TDX:fake-fixture-000001"
URL = "https://mcp.tdx.com.cn:3001/mcp"


class FakeResponse:
    def __init__(self, status=200, body="", headers=None, content_type="application/json", url=URL):
        self.status_code = status
        self.url = url
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        self.text = body
        self.content = body.encode("utf-8")
        self.headers = {"Content-Type": content_type}
        self.headers.update(headers or {})


class Latin1Response:
    """模拟 requests 对无 charset 的 text/event-stream 按 latin-1 解码的响应(真实 bug 场景)。"""

    def __init__(self, status=200, content=b"", headers=None, url=URL):
        self.status_code = status
        self.url = url
        self.content = content
        self.headers = {"Content-Type": "text/event-stream"}
        self.headers.update(headers or {})
        self.text = content.decode("latin-1")


REAL_HEADERS = ["POS", "market", "sec_code", "sec_name", "now_price", "chg", "所属行业", "发生日期", "封单金额0#",
                "首次涨停时间", "最近涨停时间", "涨停打开次数", "涨停原因", "连续涨停天数", "几天几板", "原因揭秘",
                "板型", "涨停成交额(万)", "涨停最大封单额(万)", "封成比", "封单量"]
REAL_DATA = [
    [1, "SZ", "002279", "久其软件", 8.5, 10.03, "软件服务", "2026-12-28", 123456789, "09:31:02", "13:42:10",
     2, "信创+AI", 2, "2天2板", "信创软件", "换手板", 35000.5, 12000.0, 0.35, 880000],
    [2, "SH", "600519", "贵州茅台", 1500.0, 5.0, "酿酒", "2026-12-28", 50000000, "09:35:00", "14:01:00",
     1, "消费", 1, "1天1板", "白酒", "一字板", 20000.0, 8000.0, 0.12, 300000],
]


class FakeMcpSession:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def post(self, url, **kwargs):
        self.calls.append({"url": url, **kwargs})
        if not self.replies:
            raise AssertionError("unexpected MCP request")
        reply = self.replies.pop(0)
        if callable(reply):
            reply = reply(kwargs)
        if isinstance(reply, BaseException):
            raise reply
        return reply


def _init_reply(req_id=1, session_id="sess-abc", protocol="2025-03-26"):
    headers = {"Content-Type": "application/json"}
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    return FakeResponse(200, {"jsonrpc": "2.0", "id": req_id, "result": {
        "protocolVersion": protocol, "capabilities": {}, "serverInfo": {"name": "tdx-fake"}}}, headers=headers)


def _notif_reply():
    return FakeResponse(202, "", headers={}, content_type="text/plain")


def _rpc_result(req_id, result, content_type="application/json", body=None, headers=None):
    if body is None:
        body = json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}, ensure_ascii=False)
    return FakeResponse(200, body, headers=headers, content_type=content_type)


def _ctx(**kw):
    base = {"script": "tdx_screener", "symbol": "MARKET", "market": "CN", "source": "tdx-mcp",
            "endpoint": "tdx_screener", "raw_ref": None, "raws": [], "as_of": "2026-12-28",
            "args": {}, "ep": {"id": "tdx_screener"}}
    base.update(kw)
    return base


# ---------------- 客户端 / 协议 ----------------
def test_missing_key_raises_before_any_request(monkeypatch):
    monkeypatch.delenv("TDX_API_KEY", raising=False)
    monkeypatch.delenv("TDX_MCP_API_KEY", raising=False)
    monkeypatch.setattr(tdx_mcp, "PoliteSession", lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应创建会话")))
    with pytest.raises(ValueError) as exc:
        tdx_mcp.TdxMcpClient()
    msg = str(exc.value)
    assert "TDX_API_KEY" in msg and "TDX:" not in msg


def test_key_fallback_and_url_override(monkeypatch):
    monkeypatch.delenv("TDX_API_KEY", raising=False)
    monkeypatch.setenv("TDX_MCP_API_KEY", "TDX:fake-fallback-0002")
    monkeypatch.setenv("TDX_MCP_URL", "https://example.invalid/mcp")
    fake = FakeMcpSession([
        _init_reply(),
        _notif_reply(),
        _rpc_result(2, {"content": [{"type": "text", "text": "{\"rows\":[{\"代码\":\"600519\",\"名称\":\"贵州茅台\"}]}"}]}),
    ])
    client = tdx_mcp.TdxMcpClient(session=fake)
    assert client.url == "https://example.invalid/mcp"
    out = client.call_tool("tdx_screener", {"message": "涨停"})
    assert fake.calls[0]["headers"]["tdx-api-key"] == "TDX:fake-fallback-0002"
    assert out["rows"] == [{"代码": "600519", "名称": "贵州茅台"}]
    assert "fake-fallback" not in repr(client)


def test_initialize_notifications_and_tool_call_json_and_sse():
    sse = (
        "event: message\n"
        "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"n\":1}}\n\n"
        "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"content\":[{\"type\":\"text\",\"text\":"
        "\"{\\\"rows\\\":[{\\\"代码\\\":\\\"000001\\\",\\\"名称\\\":\\\"平安银行\\\",\\\"涨跌幅\\\":\\\"9.98%\\\",\\\"连板\\\":\\\"2\\\"}]}\"}]}}\n\n"
    )
    fake = FakeMcpSession([
        _init_reply(session_id="sess-xyz"),
        _notif_reply(),
        FakeResponse(200, sse, headers={"Content-Type": "text/event-stream"}, content_type="text/event-stream"),
        _rpc_result(3, {"content": [{"type": "text", "text": "{\"rows\":[]}"}]}),
    ])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, url=URL, session=fake)
    out = client.call_tool("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100})

    assert len(fake.calls) == 3
    init_call, notif_call, tool_call = fake.calls
    assert init_call["json_body"]["method"] == "initialize"
    assert init_call["headers"]["tdx-api-key"] == FAKE_KEY
    assert "text/event-stream" in init_call["headers"]["Accept"]
    assert init_call["headers"]["Content-Type"] == "application/json"
    assert "Mcp-Session-Id" not in init_call["headers"]

    assert notif_call["json_body"] == {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}
    assert "id" not in notif_call["json_body"]
    assert notif_call["headers"]["Mcp-Session-Id"] == "sess-xyz"

    assert tool_call["json_body"]["method"] == "tools/call"
    assert tool_call["json_body"]["params"] == {"name": "tdx_wenda_quotes", "arguments": {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100}}
    assert tool_call["headers"]["Mcp-Session-Id"] == "sess-xyz"

    assert out["tool"] == "tdx_wenda_quotes"
    assert out["arguments"]["page"] == 1 and out["arguments"]["size"] == 100
    assert out["rows"] == [{"代码": "000001", "名称": "平安银行", "涨跌幅": "9.98%", "连板": "2"}]
    assert "000001" in out["text"]

    # 再次调用不再重复 initialize / notifications
    second = client.call_tool("tdx_wenda_quotes", {"question": "2026-12-28 炸板股票", "range": "AG", "page": 1, "size": 100})
    assert len(fake.calls) == 4
    assert fake.calls[-1]["json_body"]["id"] == 3
    assert second["rows"] == []


def test_fenced_json_multiple_text_blocks_and_structured_content():
    text = "说明\n```json\n{\"rows\":[{\"代码\":\"600519\",\"名称\":\"贵州茅台\"}]}\n```\n结束"
    fake = FakeMcpSession([
        _init_reply(),
        _notif_reply(),
        _rpc_result(2, {"content": [{"type": "text", "text": "说明"}, {"type": "text", "text": "```json\n{\"rows\":[{\"代码\":\"600519\",\"名称\":\"贵州茅台\"}]}\n```"}, {"type": "text", "text": "结束"}]}),
        _rpc_result(3, {"content": [{"type": "text", "text": "ignored"}],
                        "structuredContent": {"rows": [{"代码": "000001", "名称": "平安银行"}], "total": 1}}),
    ])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, session=fake)
    out = client.call_tool("tdx_wenda_quotes", {})
    assert out["rows"] == [{"代码": "600519", "名称": "贵州茅台"}]
    assert "说明" in out["text"] and "结束" in out["text"]
    assert out["structured"] == {"rows": [{"代码": "600519", "名称": "贵州茅台"}]}

    out2 = client.call_tool("tdx_wenda_quotes", {"code": "000001"})
    assert out2["rows"] == [{"代码": "000001", "名称": "平安银行"}]
    assert out2["structured"]["total"] == 1


def test_markdown_table_is_parsed_into_rows():
    table = (
        "涨停池\n"
        "| 代码 | 名称 | 涨跌幅 | 连板 |\n"
        "| --- | --- | --- | --- |\n"
        "| 600519 | 贵州茅台 | 5.0% | 1 |\n"
        "| 000001 | 平安银行 | 9.98% | 2 |\n"
    )
    fake = FakeMcpSession([
        _init_reply(),
        _notif_reply(),
        _rpc_result(2, {"content": [{"type": "text", "text": table}]}),
    ])
    out = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, session=fake).call_tool("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票"})
    assert out["rows"] == [
        {"代码": "600519", "名称": "贵州茅台", "涨跌幅": "5.0%", "连板": "1"},
        {"代码": "000001", "名称": "平安银行", "涨跌幅": "9.98%", "连板": "2"},
    ]
    assert out["text"] == table
    assert tdx_mcp.parse_markdown_table("没有表格") == []


@pytest.mark.parametrize("status", [401, 403, 404])
def test_http_auth_errors_do_not_leak_key(status):
    fake = FakeMcpSession([FakeResponse(status, f"denied {FAKE_KEY}")])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, session=fake)
    with pytest.raises(tdx_mcp.TdxMcpError) as exc:
        client.call_tool("tdx_wenda_quotes", {})
    msg = str(exc.value)
    assert str(status) in msg and FAKE_KEY not in msg
    assert len(fake.calls) == 1


def test_jsonrpc_error_and_tool_iserror():
    err = FakeResponse(200, {"jsonrpc": "2.0", "id": 2, "error": {"code": -32601, "message": "Method not found"}})
    fake = FakeMcpSession([_init_reply(), _notif_reply(), err])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, session=fake)
    with pytest.raises(tdx_mcp.TdxMcpError) as exc:
        client.call_tool("tdx_wenda_quotes", {})
    assert "JSON-RPC" in str(exc.value) and "-32601" in str(exc.value) and FAKE_KEY not in str(exc.value)

    err_text = f"参数错误 key={FAKE_KEY}"
    is_err = _rpc_result(2, {"isError": True, "content": [{"type": "text", "text": err_text}]})
    fake2 = FakeMcpSession([_init_reply(), _notif_reply(), is_err])
    client2 = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, session=fake2)
    with pytest.raises(tdx_mcp.TdxMcpError) as exc2:
        client2.call_tool("tdx_wenda_quotes", {})
    msg2 = str(exc2.value)
    assert "参数错误" in msg2 and "tdx_wenda_quotes" in msg2 and FAKE_KEY not in msg2


def test_write_tools_rejected_before_any_client_creation(monkeypatch):
    monkeypatch.delenv("TDX_API_KEY", raising=False)
    monkeypatch.delenv("TDX_MCP_API_KEY", raising=False)
    monkeypatch.setattr(tdx_mcp, "TdxMcpClient", lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应构造客户端")))
    # 写操作工具 + 线上不存在的旧工具名全部拒绝
    for bad in ("tdx_add_favorite", "tdx_remove_favorite", "tdx_delete_favorite", "tdx_screener", "tdx_quotes",
                "wenda_notice_query", "some_unknown_tool"):
        with pytest.raises(ValueError):
            tdx_mcp.tdx_mcp_call(tool=bad, arguments={})
    assert tdx_mcp.READ_ONLY_TOOLS == frozenset({"tdx_wenda_quotes"})


def test_source_functions_pass_registry_arguments(monkeypatch):
    calls = []

    class FakeClient:
        def __init__(self, timeout=30):
            calls.append(("init", timeout))

        def call_tool(self, tool, arguments):
            calls.append(("call", tool, arguments))
            return {"tool": tool, "arguments": arguments, "rows": [], "text": "", "structured": None}

    monkeypatch.setattr(tdx_mcp, "TdxMcpClient", FakeClient)
    out = tdx_mcp.tdx_screener(message="炸板", date="2026-12-28", rang="HS", pageNo=2, pageSize=50, timeout=7)
    assert ("init", 7) in calls
    assert ("call", "tdx_wenda_quotes", {"question": "2026-12-28 炸板股票", "range": "HS", "page": 2, "size": 50}) in calls
    assert out["tool"] == "tdx_wenda_quotes" and out["arguments"]["page"] == 2
    assert out["arguments"]["question"] == "2026-12-28 炸板股票"
    assert out["pagination"]["pages"][0]["page"] == 2

    calls.clear()
    tdx_mcp.tdx_mcp_call(tool="tdx_wenda_quotes", arguments={"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100}, timeout=9)
    assert ("init", 9) in calls
    assert ("call", "tdx_wenda_quotes", {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100}) in calls
    with pytest.raises(ValueError):
        tdx_mcp.tdx_mcp_call(tool="tdx_wenda_quotes", arguments=["not", "dict"])  # type: ignore[arg-type]


def test_all_whitelisted_tools_accepted(monkeypatch):
    seen = []

    class FakeClient:
        def __init__(self, timeout=30):
            pass

        def call_tool(self, tool, arguments):
            seen.append((tool, arguments))
            return {"tool": tool, "arguments": arguments, "rows": [], "text": "ok", "structured": None}

    monkeypatch.setattr(tdx_mcp, "TdxMcpClient", FakeClient)
    required = {"tdx_wenda_quotes"}
    assert tdx_mcp.READ_ONLY_TOOLS == required
    for t in sorted(required):
        tdx_mcp.tdx_mcp_call(tool=t, arguments={"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100})
    assert {t for t, _ in seen} == required


# ---------------- 映射器 ----------------
def test_tdx_screener_map_rows_summary_sample_and_extracted(tmp_path):
    rows = []
    for i in range(35):
        row = {"代码": f"{600000 + i:06d}", "名称": f"样本{i}", "所属行业": "测试"}
        if i != 1:
            row.update({"涨跌幅": f"{i}.5%", "连板": f"{i + 1}连板", "最新价": f"1{i}.20元", "换手率": "3.1%", "封单额": "1000万"})
        rows.append(row)
    result = {"tool": "tdx_wenda_quotes", "arguments": {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100},
              "rows": rows, "text": "raw text", "structured": {"meta": {"code": 0, "total": 35}}, "pagination": {"total": 35, "fetched": 35, "complete": True}}
    with _http.capture(str(tmp_path), "tdx-mcp", "tdx_screener") as cap:
        ctx = _ctx(raws=cap.raws, raw_ref=cap.last_raw_ref)
        mapped = mappers_tdx_mcp.tdx_screener_map(result, ctx)

    extra = mapped["extra"]
    assert mapped.get("status") is None  # 由取数器判 ok
    assert extra["tool"] == "tdx_wenda_quotes" and extra["arguments"]["page"] == 1 and extra["rows_total"] == 35
    assert extra["meta_total"] == 35 and extra["pagination"]["complete"] is True
    ref = extra["extracted_ref"]
    assert ref and ref.startswith("raw/extracted_") and extra["extracted_ref"] == ref
    assert all(e["raw_ref"] == ref for e in mapped["evidence"])
    saved = json.loads((tmp_path / ref).read_text(encoding="utf-8"))
    assert len(saved["rows"]) == 35 and saved["text"] == "raw text" and saved["arguments"]["size"] == 100
    assert saved["endpoint"] == "tdx_screener" and saved["transport_raw_refs"] == []

    fields = {}
    for e in mapped["evidence"]:
        fields.setdefault(e["field"], []).append(e)
    summary = fields["tdx_screener_row_count"][0]
    assert summary["value"] == 35 and summary["unit"] == "只" and summary["currency"] == "n/a"
    assert fields["tdx_screener_rows_total"][0]["value"] == 35
    assert len(fields["tdx_screener_row"]) == 30
    assert len(fields["tdx_screener_change_pct"]) == 29  # 第 2 行没有涨跌幅,不编造
    assert len(fields["tdx_screener_limit_days"]) == 29
    assert len(fields["tdx_screener_price"]) == 29
    assert len(fields["tdx_screener_turnover"]) == 29
    assert fields["tdx_screener_change_pct"][0]["value"] == 0.5
    row2 = next(e for e in fields["tdx_screener_row"] if e["record_key"] == "600001")
    assert "样本1" in row2["value"] and "None" not in (row2.get("note") or "")
    assert all(e["value"] is not None for e in mapped["evidence"])


def test_tdx_screener_map_empty_and_text_only(tmp_path):
    empty = {"tool": "tdx_screener", "arguments": {}, "rows": [], "text": "", "structured": None}
    got = mappers_tdx_mcp.tdx_screener_map(empty, _ctx())
    assert got["status"] == "failed" and not got["evidence"] and "空结果" in got["reason"]
    assert got["extra"]["rows_total"] == 0 and got["extra"]["extracted_ref"] is None

    text_only = {"tool": "tdx_screener", "arguments": {"message": "跌停"}, "rows": [], "text": "暂无符合条件的股票", "structured": None}
    with _http.capture(str(tmp_path), "tdx-mcp", "tdx_screener") as cap:
        got2 = mappers_tdx_mcp.tdx_screener_map(text_only, _ctx(raws=cap.raws, raw_ref=cap.last_raw_ref))
    assert got2["status"] == "partial" and "文本" in got2["degraded"] and got2["missing"]
    ev = got2["evidence"][0]
    assert ev["field"] == "tdx_screener_text_summary" and ev["unit"] == "text" and "暂无符合条件" in ev["value"]
    ref = got2["extra"]["extracted_ref"]
    assert ev["raw_ref"] == ref and (tmp_path / ref).exists()
    assert json.loads((tmp_path / ref).read_text(encoding="utf-8"))["text"] == "暂无符合条件的股票"


def test_tdx_mcp_call_map_generic(tmp_path):
    result = {"tool": "tdx_quotes", "arguments": {"code": "600519"},
              "rows": [{"code": "600519", "name": "贵州茅台", "price": "1500.00", "pct": "1.23%"}],
              "text": "", "structured": None}
    with _http.capture(str(tmp_path), "tdx-mcp", "tdx_mcp_call") as cap:
        got = mappers_tdx_mcp.tdx_mcp_call_map(result, _ctx(script="tdx_mcp_call", endpoint="tdx_mcp_call", raws=cap.raws))
    by_field = {e["field"]: e for e in got["evidence"]}
    assert by_field["tdx_mcp_row_count"]["value"] == 1 and by_field["tdx_mcp_row_count"]["unit"] == "条"
    assert by_field["tdx_mcp_change_pct"]["value"] == 1.23 and by_field["tdx_mcp_price"]["value"] == 1500.0
    assert got["extra"]["tool"] == "tdx_quotes" and got["extra"]["extracted_ref"] == by_field["tdx_mcp_row_count"]["raw_ref"]
    assert (tmp_path / got["extra"]["extracted_ref"]).exists()

    text_only = {"tool": "tdx_quotes", "arguments": {}, "rows": [], "text": "查无此股", "structured": None}
    got2 = mappers_tdx_mcp.tdx_mcp_call_map(text_only, _ctx())
    assert got2["status"] == "partial" and got2["degraded"] and got2["evidence"][0]["field"] == "tdx_mcp_text_summary"
    assert mappers_tdx_mcp.tdx_mcp_call_map({"tool": "tdx_quotes", "rows": [], "text": ""}, _ctx())["status"] == "failed"


def test_mapper_skips_fabricated_fields(tmp_path):
    row = {"涨幅": "3.2%"}  # 没有代码 / 名称 / 连板
    result = {"tool": "tdx_screener", "arguments": {}, "rows": [row], "text": "", "structured": None}
    with _http.capture(str(tmp_path), "tdx-mcp", "tdx_screener") as cap:
        got = mappers_tdx_mcp.tdx_screener_map(result, _ctx(raws=cap.raws))
    fields = {e["field"] for e in got["evidence"]}
    assert "tdx_screener_row" in fields and "tdx_screener_change_pct" in fields
    assert "tdx_screener_limit_days" not in fields and "tdx_screener_price" not in fields
    row_ev = next(e for e in got["evidence"] if e["field"] == "tdx_screener_row")
    assert "None" not in row_ev["value"] and "3.2%" in row_ev["value"] and "涨跌幅" in row_ev["value"]


# ---------------- 礼貌请求 ----------------
class FakeTransport:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def request(self, method, url, **kwargs):
        self.calls.append({"method": method, "url": url, **kwargs})
        item = self.replies.pop(0) if self.replies else RuntimeError("no more replies")
        if callable(item):
            item = item()
        if isinstance(item, BaseException):
            raise item
        return item


def _resp(status=200, body="{}", headers=None, content_type="application/json"):
    r = requests.Response()
    r.status_code = status
    r.url = URL
    r.headers["Content-Type"] = content_type
    for k, v in (headers or {}).items():
        r.headers[k] = v
    r._content = body.encode("utf-8")
    return r


def test_polite_session_retries_429_and_records_raw(tmp_path):
    transport = FakeTransport([_resp(429, "slow", {"Retry-After": "2"}, "text/plain"), _resp(200, '{"ok":1}')])
    sleeps = []
    s = _http.PoliteSession(transport=transport, sleep=sleeps.append, max_retries=2, min_interval=0, backoff=0.1, max_backoff=5)
    with _http.capture(str(tmp_path), "tdx-mcp", "tdx_screener") as cap:
        r = s.post(URL, headers={"tdx-api-key": FAKE_KEY, "accept": "application/json"}, json_body={"x": 1}, timeout=3)
    assert r.status_code == 200 and r.json() == {"ok": 1}
    assert len(transport.calls) == 2
    assert sleeps == [2.0]
    headers = transport.calls[0]["headers"]
    assert headers["User-Agent"] == common.UA
    assert headers["accept"] == "application/json" and "Accept" not in headers  # 调用方覆盖标准头
    assert headers["Accept-Language"] and headers["tdx-api-key"] == FAKE_KEY
    assert transport.calls[0]["json"] == {"x": 1} and transport.calls[0]["timeout"] == 3
    assert len(cap.raws) == 2 and all((tmp_path / ref).exists() for ref in (x["raw_ref"] for x in cap.raws))
    assert r._vra_raw_ref == cap.last_raw_ref
    assert "slow" in (tmp_path / cap.raws[0]["raw_ref"]).read_text(encoding="utf-8")


def test_polite_session_retry_after_is_capped_and_statuses_retried():
    for status in (429, 500, 502, 503, 504):
        transport = FakeTransport([_resp(status, "err", {"Retry-After": "999"}), _resp(200, "{}")])
        sleeps = []
        s = _http.PoliteSession(transport=transport, sleep=sleeps.append, max_retries=1, min_interval=0, backoff=0.1, max_backoff=3)
        assert s.post(URL, json_body={}).status_code == 200
        assert len(transport.calls) == 2 and sleeps == [3.0]


@pytest.mark.parametrize("status", [401, 403, 404])
def test_polite_session_does_not_retry_auth_or_not_found(status):
    transport = FakeTransport([_resp(status, "denied"), _resp(200, "{}")])
    sleeps = []
    s = _http.PoliteSession(transport=transport, sleep=sleeps.append, max_retries=3, min_interval=0)
    r = s.post(URL, json_body={})
    assert r.status_code == status and len(transport.calls) == 1 and sleeps == []


def test_polite_session_retries_connection_error_and_hides_headers():
    transport = FakeTransport([requests.ConnectionError(f"boom {FAKE_KEY}"), _resp(200, "{}")])
    sleeps = []
    s = _http.PoliteSession(transport=transport, sleep=sleeps.append, max_retries=1, min_interval=0, backoff=0.1)
    assert s.post(URL, headers={"tdx-api-key": FAKE_KEY}, json_body={}).status_code == 200
    assert len(transport.calls) == 2 and len(sleeps) == 1

    transport2 = FakeTransport([requests.ConnectionError(f"boom {FAKE_KEY}")])
    s2 = _http.PoliteSession(transport=transport2, sleep=[].append, max_retries=0, min_interval=0)
    with pytest.raises(_http.PoliteRequestError) as exc:
        s2.post(URL, headers={"tdx-api-key": FAKE_KEY}, json_body={})
    assert FAKE_KEY not in str(exc.value) and "ConnectionError" in str(exc.value)


def test_polite_post_uses_injected_session():
    transport = FakeTransport([_resp(200, "{}")])
    s = _http.PoliteSession(transport=transport, sleep=[].append, min_interval=0)
    assert _http.polite_post(URL, json_body={"a": 1}, session=s).status_code == 200
    assert len(transport.calls) == 1 and transport.calls[0]["method"] == "POST"


# ---------------- 脱敏 ----------------
def test_redact_tdx_env_keys_and_patterns(monkeypatch):
    env_key = "TDX:fake-env-key-123456"
    fallback = "fakefallback123456"
    monkeypatch.setenv("TDX_API_KEY", env_key)
    monkeypatch.setenv("TDX_MCP_API_KEY", fallback)
    for secret in (env_key, fallback):
        out = common.redact_text(f"request failed header={secret} agent={secret}")
        assert "[REDACTED_KEY]" in out and secret not in out
    for secret in ("TDX:abcdef123456", "TDX-ABCDEF123456"):
        out = common.redact_text(f"key {secret} rejected")
        assert "[REDACTED_KEY]" in out and secret not in out


def test_redact_short_tdx_text_not_harmed(monkeypatch):
    monkeypatch.delenv("TDX_API_KEY", raising=False)
    monkeypatch.delenv("TDX_MCP_API_KEY", raising=False)
    for text in ("TDX 官方接口", "TDX:abc", "TDX-1", "普通文本 TDX 提及"):
        assert common.redact_text(text) == text


def test_fetch_endpoint_requires_tdx_key(tmp_path):
    out_dir = tmp_path / "run"
    (out_dir / "fetch").mkdir(parents=True)
    env = {k: v for k, v in os.environ.items() if k not in ("TDX_API_KEY", "TDX_MCP_API_KEY")}
    p = subprocess.run([sys.executable, os.path.join(SCRIPTS, "fetch_endpoint.py"), "--endpoint", "tdx_screener",
                        "--out-dir", str(out_dir)], capture_output=True, text=True, env=env)
    d = json.loads(p.stdout)
    assert p.returncode == 3 and d["status"] == "failed"
    err = d["errors"][0]["error"]
    assert "TDX_API_KEY" in err and "TDX_MCP_API_KEY" in err


def test_fetch_endpoint_accepts_tdx_mcp_api_key_fallback(tmp_path):
    """仅设置兼容回退变量 TDX_MCP_API_KEY 时应通过 fetch_endpoint 的 auth_env 守卫(假模块,不联网)。"""
    reg = json.load(open(os.path.join(REPO_REGISTRY), encoding="utf-8"))
    eps = {e["id"]: e for e in reg["endpoints"]}
    assert eps["tdx_screener"].get("auth_env") == "TDX_API_KEY"
    assert eps["tdx_screener"].get("auth_env_fallback") == "TDX_MCP_API_KEY"
    assert eps["tdx_mcp_call"].get("auth_env_fallback") == "TDX_MCP_API_KEY"

    pkg = tmp_path / "vra_fake_tdx_pkg"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("")
    (pkg / "src.py").write_text(
        "def fetch(message='涨停'):\n"
        "    return {'tool': 'tdx_screener', 'arguments': {'message': message},"
        " 'rows': [{'代码': '600519', '名称': '贵州茅台'}], 'text': 'ok', 'structured': None}\n"
    )
    (pkg / "map.py").write_text(
        "from sources.mappers_tdx_mcp import tdx_screener_map\n"
        "def m(result, ctx):\n    return tdx_screener_map(result, ctx)\n"
    )
    fake_reg = {"version": "t", "endpoints": [{
        "id": "fake_tdx", "title": "t", "layer": "t", "market": ["CN"], "source": "tdx-mcp",
        "compliance": "cn-public", "module": "vra_fake_tdx_pkg.src", "function": "fetch",
        "symbol_kind": "none", "stages": {}, "enabled": True, "mapper": "m",
        "mapper_module": "vra_fake_tdx_pkg.map", "auth_env": "TDX_API_KEY",
        "auth_env_fallback": "TDX_MCP_API_KEY", "args": {"message": "涨停"}}]}
    rp = tmp_path / "registry.json"
    rp.write_text(json.dumps(fake_reg, ensure_ascii=False))
    out_dir = tmp_path / "run"
    (out_dir / "fetch").mkdir(parents=True)
    env = {k: v for k, v in os.environ.items() if k not in ("TDX_API_KEY", "TDX_MCP_API_KEY")}
    env["TDX_MCP_API_KEY"] = "TDX:fake-fixture-fallback-0003"
    env["PYTHONPATH"] = str(tmp_path) + os.pathsep + SCRIPTS
    p = subprocess.run([sys.executable, os.path.join(SCRIPTS, "fetch_endpoint.py"), "--endpoint", "fake_tdx",
                        "--registry", str(rp), "--out-dir", str(out_dir)], capture_output=True, text=True, env=env)
    d = json.loads(p.stdout)
    assert p.returncode == 0 and d["status"] == "ok", (p.returncode, d.get("errors"), p.stderr[-400:])
    assert not d["errors"]
    assert any(e["field"] == "tdx_screener_row_count" and e["value"] == 1 for e in d["evidence"])


# ---------------- 真实响应结构(headers + 二维 data / 中文 SSE / 翻页) ----------------
def _rpc_sse_bytes(req_id, result):
    body = json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}, ensure_ascii=False)
    return f"event: message\ndata: {body}\n\n".encode("utf-8")


def _real_payload(data, total=2):
    return {"meta": {"code": 0, "total": total}, "headers": REAL_HEADERS, "data": data}


def _tool_result(payload):
    text = json.dumps(payload, ensure_ascii=False)
    return tdx_mcp.extract_tool_result({"content": [{"type": "text", "text": text}]},
                                         tool="tdx_wenda_quotes", arguments={})


def test_chinese_sse_is_decoded_utf8_and_headers_data_parsed():
    """真实返回 content[].text 是 JSON 文本(meta/headers/data);SSE 中文必须按 UTF-8 解码,
    不能被 requests 的 latin-1 把 0x85 当真换行截断。中文名 '久其软件' 的 UTF-8 含 0x85 字节。"""
    payload = _real_payload(REAL_DATA, total=2)
    result = {"content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}]}
    resp = Latin1Response(200, _rpc_sse_bytes(2, result))
    assert "\x85" in resp.text and "\ufffd" not in tdx_mcp._response_text(resp)
    fake = FakeMcpSession([_init_reply(), _notif_reply(), resp])
    out = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, session=fake).call_tool(
        "tdx_wenda_quotes", {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100})
    assert len(out["rows"]) == 2
    r0, r1 = out["rows"]
    assert r0["sec_code"] == "002279" and r0["sec_name"] == "久其软件"
    assert r0["chg"] == 10.03 and r0["now_price"] == 8.5 and r0["连续涨停天数"] == 2
    assert r0["涨停原因"] == "信创+AI" and r0["所属行业"] == "软件服务"
    assert r1["sec_code"] == "600519" and r1["sec_name"] == "贵州茅台"
    assert out["structured"]["meta"]["total"] == 2
    assert "久其软件" in out["text"] and "最近涨停时间" in out["text"]


def test_tdx_screener_paginates_until_meta_total(monkeypatch):
    calls = []
    page_payloads = {
        1: _real_payload([REAL_DATA[0], REAL_DATA[1]], total=3),
        2: _real_payload([[3, "SZ", "300750", "宁德时代", 200.0, 20.0, "电池", "2026-12-28", 100, "10:00:00",
                           "14:30:00", 0, "新能源", 1, "1天1板", "锂电池", "T字板", 1000.0, 500.0, 0.2, 1000]], total=3),
    }

    class FakeClient:
        def __init__(self, timeout=30):
            pass

        def call_tool(self, tool, arguments):
            calls.append((tool, dict(arguments)))
            return _tool_result(page_payloads[arguments["page"]])

    monkeypatch.setattr(tdx_mcp, "TdxMcpClient", FakeClient)
    out = tdx_mcp.tdx_screener(message="涨停", date="2026-12-28", rang="AG", pageNo=1, pageSize=2)
    assert calls == [
        ("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 2}),
        ("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票", "range": "AG", "page": 2, "size": 2}),
    ]
    assert len(out["rows"]) == 3
    assert out["tool"] == "tdx_wenda_quotes" and out["arguments"]["page"] == 1
    pag = out["pagination"]
    assert pag["page_count"] == 2 and pag["total"] == 3 and pag["fetched"] == 3 and pag["complete"] is True
    assert [p["rows"] for p in pag["pages"]] == [2, 1]
    assert out["structured"]["meta"]["total"] == 3
    assert "久其软件" in out["text"] and "宁德时代" in out["text"]


def test_tdx_screener_pagination_error_is_raised_not_fabricated(monkeypatch):
    class FakeClient:
        def __init__(self, timeout=30):
            pass

        def call_tool(self, tool, arguments):
            if arguments["page"] == 1:
                return _tool_result(_real_payload([REAL_DATA[0], REAL_DATA[1]], total=4))
            raise tdx_mcp.TdxMcpError("通达信 MCP HTTP 429: 请求过快")

    monkeypatch.setattr(tdx_mcp, "TdxMcpClient", FakeClient)
    with pytest.raises(tdx_mcp.TdxMcpError, match="429"):
        tdx_mcp.tdx_screener(message="涨停", date="2026-12-28", pageSize=2)


def test_tdx_screener_page_size_defaults_and_caps_at_100(monkeypatch):
    seen = []

    class FakeClient:
        def __init__(self, timeout=30):
            pass

        def call_tool(self, tool, arguments):
            seen.append((tool, dict(arguments)))
            return _tool_result(_real_payload([], total=0))

    monkeypatch.setattr(tdx_mcp, "TdxMcpClient", FakeClient)
    tdx_mcp.tdx_screener(date="2026-12-28")
    tdx_mcp.tdx_screener(message="跌停", date="2026-12-28", pageSize=200)
    tdx_mcp.tdx_screener(message="炸板", date="2026-12-28", pageSize=50)
    assert seen[0][1] == {"question": "2026-12-28 涨停股票", "range": "AG", "page": 1, "size": 100}
    assert seen[1][1] == {"question": "2026-12-28 跌停股票", "range": "AG", "page": 1, "size": 100}
    assert seen[2][1] == {"question": "2026-12-28 炸板股票", "range": "AG", "page": 1, "size": 50}
    with pytest.raises(ValueError):
        tdx_mcp.tdx_screener(date="2026/12/28")


def test_mapper_real_headers_data_and_meta_total_mismatch(tmp_path):
    payload = _real_payload(REAL_DATA, total=53)
    result = _tool_result(payload)
    assert len(result["rows"]) == 2
    result["pagination"] = {"total": 53, "fetched": 2, "complete": False, "page_count": 1}
    with _http.capture(str(tmp_path), "tdx-mcp", "tdx_screener") as cap:
        got = mappers_tdx_mcp.tdx_screener_map(result, _ctx(raws=cap.raws))
    assert got["status"] == "partial"
    assert "53" in got["degraded"] and "2" in got["degraded"]
    assert got["extra"]["meta_total"] == 53 and got["extra"]["fetched_rows"] == 2
    assert got["extra"]["pagination"]["complete"] is False
    fields = {}
    for e in got["evidence"]:
        fields.setdefault(e["field"], []).append(e)
    assert fields["tdx_screener_row_count"][0]["value"] == 2
    assert fields["tdx_screener_rows_total"][0]["value"] == 53
    assert [e["value"] for e in fields["tdx_screener_change_pct"]] == [10.03, 5.0]
    assert [e["value"] for e in fields["tdx_screener_price"]] == [8.5, 1500.0]
    assert [e["value"] for e in fields["tdx_screener_limit_days"]] == [2.0, 1.0]
    assert [e["value"] for e in fields["tdx_screener_open_times"]] == [2.0, 1.0]
    row_ev = fields["tdx_screener_row"][0]
    assert "002279" in row_ev["value"] and "久其软件" in row_ev["value"]
    note = row_ev["note"]
    for expected in ("所属行业=软件服务", "首次涨停时间=09:31:02", "涨停原因=信创+AI", "几天几板=2天2板", "封单 123456789"):
        assert expected in note, (expected, note)
    saved = json.loads((tmp_path / got["extra"]["extracted_ref"]).read_text(encoding="utf-8"))
    assert saved["structured"]["headers"] == REAL_HEADERS and saved["pagination"]["total"] == 53


def test_tdx_client_serializes_concurrent_calls_and_session_state():
    """多线程共享同一 TdxMcpClient:调用串行化,共享 requests.Session / session_id 不被并发写乱。"""
    import threading
    import time

    class SlowMcpSession(FakeMcpSession):
        def __init__(self, replies):
            super().__init__(replies)
            self.active = 0
            self.max_active = 0
            self.guard = threading.Lock()

        def post(self, url, **kwargs):
            with self.guard:
                self.active += 1
                self.max_active = max(self.max_active, self.active)
            try:
                time.sleep(0.02)
                return super().post(url, **kwargs)
            finally:
                with self.guard:
                    self.active -= 1

    fake = SlowMcpSession([
        _init_reply(session_id="sess-concurrent"),
        _notif_reply(),
        _rpc_result(2, {"content": [{"type": "text", "text": "{\"rows\":[{\"code\":\"A\"}]}"}]}),
        _rpc_result(3, {"content": [{"type": "text", "text": "{\"rows\":[{\"code\":\"B\"}]}"}]}),
    ])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, url=URL, session=fake)
    results, errors = [], []
    barrier = threading.Barrier(2)

    def worker(question):
        try:
            barrier.wait(timeout=3)
            results.append(client.call_tool("tdx_wenda_quotes", {"question": question}))
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(q,)) for q in ("涨停", "炸板")]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)
    assert not errors, errors
    assert len(results) == 2
    assert fake.max_active == 1, "同一客户端的调用必须串行"
    assert [c["json_body"]["method"] for c in fake.calls] == ["initialize", "notifications/initialized", "tools/call", "tools/call"]
    assert fake.calls[0]["headers"].get("Mcp-Session-Id") is None
    assert all(c["headers"].get("Mcp-Session-Id") == "sess-concurrent" for c in fake.calls[1:])
    assert sorted(r["rows"][0]["code"] for r in results if r["rows"]) == ["A", "B"]


def test_tdx_client_resets_expired_session_and_retries_once():
    """HTTP 404(会话过期)重置 session 并重新 initialize 后重试一次,不循环扣费;key 不泄漏。"""
    fake = FakeMcpSession([
        _init_reply(req_id=1, session_id="sess-old"),
        _notif_reply(),
        FakeResponse(404, "Session not found"),
        _init_reply(req_id=3, session_id="sess-new"),
        _notif_reply(),
        _rpc_result(4, {"content": [{"type": "text", "text": "{\"rows\":[{\"code\":\"000001\"}]}"}]}),
    ])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, url=URL, session=fake)
    out = client.call_tool("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票"})
    assert out["rows"] == [{"code": "000001"}]
    assert len(fake.calls) == 6
    methods = [c["json_body"]["method"] for c in fake.calls]
    assert methods == ["initialize", "notifications/initialized", "tools/call",
                       "initialize", "notifications/initialized", "tools/call"]
    assert fake.calls[0]["headers"].get("Mcp-Session-Id") is None
    assert fake.calls[1]["headers"].get("Mcp-Session-Id") == "sess-old"
    assert fake.calls[2]["headers"].get("Mcp-Session-Id") == "sess-old"
    # 重置后重新 initialize 不带旧会话头
    assert fake.calls[3]["headers"].get("Mcp-Session-Id") is None
    assert fake.calls[4]["headers"].get("Mcp-Session-Id") == "sess-new"
    assert fake.calls[5]["headers"].get("Mcp-Session-Id") == "sess-new"
    assert FAKE_KEY not in json.dumps([c["json_body"] for c in fake.calls], ensure_ascii=False)


def test_tdx_client_expired_session_retries_at_most_once():
    fake = FakeMcpSession([
        _init_reply(req_id=1, session_id="sess-1"),
        _notif_reply(),
        FakeResponse(404, "Session not found"),
        _init_reply(req_id=3, session_id="sess-2"),
        _notif_reply(),
        FakeResponse(404, f"Session expired key={FAKE_KEY}"),
    ])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, url=URL, session=fake)
    with pytest.raises(tdx_mcp.TdxMcpError) as exc:
        client.call_tool("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票"})
    assert len(fake.calls) == 6
    assert FAKE_KEY not in str(exc.value)
    assert "404" in str(exc.value)


def test_tdx_client_jsonrpc_session_error_resets_and_retries_once():
    session_err = FakeResponse(200, {"jsonrpc": "2.0", "id": 2, "error": {"code": -32000, "message": "Session expired"}})
    fake = FakeMcpSession([
        _init_reply(req_id=1, session_id="sess-old"),
        _notif_reply(),
        session_err,
        _init_reply(req_id=3, session_id="sess-new"),
        _notif_reply(),
        _rpc_result(4, {"content": [{"type": "text", "text": "{\"rows\":[]}"}]}),
    ])
    client = tdx_mcp.TdxMcpClient(api_key=FAKE_KEY, url=URL, session=fake)
    out = client.call_tool("tdx_wenda_quotes", {"question": "2026-12-28 涨停股票"})
    assert out["rows"] == []
    assert len(fake.calls) == 6
    assert fake.calls[5]["headers"].get("Mcp-Session-Id") == "sess-new"
