import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createApiServer, isEntryPath, parsePortArg } from "../src/api.ts";
import { API_PORT } from "../src/brand.ts";
import type { ServiceContext } from "../src/service.ts";
import "../src/finance/register.ts";

test("--port 0 必须被当成 0 —— 0 是 falsy，最容易被 || 悄悄吃掉", () => {
  assert.equal(parsePortArg(["--port", "0"]), 0, "0 被吃掉了：会绑到默认端口而不是系统分配的端口");
  // 前提校验：这个陷阱真的存在
  assert.equal(Number("0") || 8765, 8765, "前提校验：`Number('0') || 8765` 确实等于 8765");
});

test("--port 正常值 / 缺省 / 非法值", () => {
  assert.equal(parsePortArg(["--port", "8765"]), 8765);
  assert.equal(parsePortArg([]), API_PORT, "没给就用默认");
  assert.equal(parsePortArg(["--port"]), API_PORT, "给了 flag 没给值");
  assert.equal(parsePortArg(["--port", "abc"]), API_PORT, "非数字");
  assert.equal(parsePortArg(["--port", "70000"]), API_PORT, "超出端口范围");
  assert.equal(parsePortArg(["--port", "-1"]), API_PORT, "负数（正则已挡）");
});

test("入口判定同时识别源码与常见编译产物", () => {
  for (const p of ["/a/b/api.ts", "/a/b/api.js", "C:\\a\\api.js", "/x/api.mjs", "/x/api.cjs"]) {
    assert.ok(isEntryPath(p), `应当认作入口：${p}`);
  }
  for (const p of ["/a/b/other.js", "/a/b/api.json", "/a/bapi.js", undefined]) {
    assert.ok(!isEntryPath(p), `不该认作入口：${p}`);
  }
});


const TOKEN = "t".repeat(32);

function testCtx(root: string): ServiceContext {
  return { repoRoot: root, dataRoot: root, python: "python3", node: process.execPath };
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("读取请求体超时:返回 408、retryable=true、Connection: close", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-api-bodyslow-"));
  const server = createApiServer(testCtx(root), { token: TOKEN, bodyTimeoutMs: 60 });
  const port = await listen(server);
  try {
    const result = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method: "POST", path: "/research/cancel",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "Content-Length": "100" },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.write('{"run_id":');
      // 故意不 end：慢连接靠 readBody 的总时限收口
    });
    assert.equal(result.status, 408);
    assert.equal(result.headers.connection, "close");
    const parsed = JSON.parse(result.body) as { error: string; retryable: boolean; message: string };
    assert.equal(parsed.error, "body_timeout");
    assert.equal(parsed.retryable, true);
    assert.match(parsed.message, /超时/);
  } finally {
    await closeServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Content-Length 超限:不读请求体直接返回 413 并关闭连接", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-api-bodyearly-"));
  const server = createApiServer(testCtx(root), { token: TOKEN });
  const port = await listen(server);
  try {
    const started = Date.now();
    const result = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method: "POST", path: "/research/cancel",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "Content-Length": "300000" },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", () => { /* 服务端写完 413 后关闭连接，客户端可能收到 reset */ });
      req.flushHeaders();
    });
    assert.equal(result.status, 413);
    assert.equal(result.headers.connection, "close");
    const parsed = JSON.parse(result.body) as { error: string; retryable: boolean };
    assert.equal(parsed.error, "body_too_large");
    assert.equal(parsed.retryable, false);
    assert.ok(Date.now() - started < 2000, "不应等到整个大数据体传完才拒绝");
  } finally {
    await closeServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("大上传并发超过上限:第二个请求返回 429 upload_busy，释放后可继续", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-api-uploads-"));
  const server = createApiServer(testCtx(root), { token: TOKEN, maxConcurrentUploads: 1, bodyTimeoutMs: 5000 });
  const port = await listen(server);
  try {
    const first = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/reports",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "Content-Length": "1000" },
    }, (res) => { res.resume(); });
    first.on("error", () => { /* 测试主动销毁 */ });
    first.write('{"name":"a.txt"');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const second = await fetch(`http://127.0.0.1:${port}/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ name: "b.txt", content: "aGVsbG8=" }),
    });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("connection"), "close");
    const payload = await second.json() as { error: string; retryable: boolean };
    assert.equal(payload.error, "upload_busy");
    assert.equal(payload.retryable, true);
    // 放掉第一个慢上传，槽位应释放（第三个请求不再是 429）
    first.destroy();
    let thirdStatus = 0;
    for (let i = 0; i < 40; i++) {
      const third = await fetch(`http://127.0.0.1:${port}/reports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: "{}",
      });
      thirdStatus = third.status;
      await third.arrayBuffer();
      if (thirdStatus !== 429) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.notEqual(thirdStatus, 429, "第一个上传结束后并发槽位应释放");
  } finally {
    await closeServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("大响应分块发送:Content-Length 与正文完整（中文多字节跨块）", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-api-bigresp-"));
  const runDir = path.join(root, "runs", "r1");
  fs.mkdirSync(runDir, { recursive: true });
  const report = `# 报告\n${"长".repeat(60_000)}\n尾`;
  fs.writeFileSync(path.join(runDir, "report.md"), report);
  fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify({
    status: "complete", exit_code: 0, finished_at: "2026-09-05T12:00:00+08:00",
  }));
  const server = createApiServer(testCtx(root), { token: TOKEN });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/runs/r1/report`, {
      // 这段测的是未压缩的大响应分块发送与 Content-Length;fetch 默认会带 gzip 并自动解压
      headers: { Authorization: `Bearer ${TOKEN}`, "Accept-Encoding": "identity" },
    });
    assert.equal(res.status, 200);
    const raw = Buffer.from(await res.arrayBuffer());
    assert.equal(Number(res.headers.get("content-length")), raw.length);
    const parsed = JSON.parse(raw.toString("utf8")) as { report: string; availability: string };
    assert.equal(parsed.availability, "ready");
    assert.equal(parsed.report, report);
  } finally {
    await closeServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
