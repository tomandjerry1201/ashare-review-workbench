/**
 * 步骤 5(P1-3):普通 JSON 响应 gzip 压缩的单元与 API 集成测试。
 * 覆盖:Accept-Encoding 缺失 / q=0 不压缩;SSE 与非 JSON 不压缩;普通 JSON 压缩后可正确解压;
 * Content-Encoding / Content-Length / Vary 正确;小于阈值不压缩;安全头保留。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { createApiServer } from "../src/api.ts";
import { acceptsGzip, appendVary, gzipJsonIfAccepted, isJsonContentType } from "../src/http_gzip.ts";
import type { ServiceContext } from "../src/service.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = "synthetic-gzip-test-token-0123456789";

function rawRequest(port: number, pathname: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("gzip 判定:Accept-Encoding 支持 q、缺失 / q=0 不接受;只认 JSON;SSE 不压缩", async () => {
  assert.equal(acceptsGzip(undefined), false);
  assert.equal(acceptsGzip(""), false);
  assert.equal(acceptsGzip("deflate, br"), false);
  assert.equal(acceptsGzip("gzip"), true);
  assert.equal(acceptsGzip("GZip, deflate"), true);
  assert.equal(acceptsGzip("gzip;q=0.5"), true);
  assert.equal(acceptsGzip("gzip;q=0"), false);
  assert.equal(acceptsGzip("br, gzip;q=0, deflate"), false);
  assert.equal(acceptsGzip(["deflate", "gzip;q=1"]) !== undefined, true);

  assert.equal(isJsonContentType("application/json"), true);
  assert.equal(isJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(isJsonContentType("application/problem+json"), true);
  assert.equal(isJsonContentType("text/event-stream"), false);
  assert.equal(isJsonContentType("text/html; charset=utf-8"), false);
  assert.equal(isJsonContentType(undefined), false);

  assert.equal(appendVary(undefined, "Accept-Encoding"), "Accept-Encoding");
  assert.equal(appendVary("Origin", "Accept-Encoding"), "Origin, Accept-Encoding");
  assert.equal(appendVary("accept-encoding", "Accept-Encoding"), "accept-encoding", "不重复");

  const big = JSON.stringify({ data: "x".repeat(2048) });
  assert.equal(await gzipJsonIfAccepted(big, "application/json", undefined), null, "缺 Accept-Encoding 不压缩");
  assert.equal(await gzipJsonIfAccepted(big, "application/json", "gzip;q=0"), null, "q=0 不压缩");
  assert.equal(await gzipJsonIfAccepted(big, "text/event-stream", "gzip"), null, "SSE 不压缩");
  assert.equal(await gzipJsonIfAccepted(big, "text/html", "gzip"), null, "HTML 不压缩");
  assert.equal(await gzipJsonIfAccepted('{"ok":true}', "application/json", "gzip"), null, "小于阈值不压缩");
  const gz = await gzipJsonIfAccepted(big, "application/json; charset=utf-8", "gzip, deflate");
  assert.ok(gz && gz.length < Buffer.byteLength(big), "大 JSON 被压缩");
  assert.equal(zlib.gunzipSync(gz!).toString("utf8"), big, "压缩后可正确解压");
});

test("API 普通 JSON 响应 gzip:Content-Encoding / Content-Length / Vary 正确,缺 Accept-Encoding 与小响应不压缩", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-gzip-api-"));
  const ctx = { repoRoot: REPO, dataRoot, python: process.env.VRA_PYTHON ?? "python3", node: process.execPath } as ServiceContext;
  const server = createApiServer(ctx, { token: TOKEN, cookieLogin: false });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const auth = { Authorization: `Bearer ${TOKEN}` };

  const gz = await rawRequest(port, "/endpoints", { ...auth, "Accept-Encoding": "gzip, deflate" });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.match(String(gz.headers["vary"] ?? ""), /Accept-Encoding/i);
  assert.equal(Number(gz.headers["content-length"]), gz.body.length, "Content-Length 是压缩后的字节数");
  assert.ok(gz.body.length > 0);
  assert.equal(gz.headers["x-content-type-options"], "nosniff");
  assert.equal(gz.headers["cache-control"], "no-store");
  const decoded = JSON.parse(zlib.gunzipSync(gz.body).toString("utf8")) as unknown[];
  assert.ok(Array.isArray(decoded) && decoded.length > 0, "解压后是合法 JSON");

  const plain = await rawRequest(port, "/endpoints", auth);
  assert.equal(plain.status, 200);
  assert.equal(plain.headers["content-encoding"], undefined, "缺 Accept-Encoding 不压缩");
  assert.equal(Number(plain.headers["content-length"]), plain.body.length);
  assert.match(String(plain.headers["vary"] ?? ""), /Accept-Encoding/i);
  const plainJson = JSON.parse(plain.body.toString("utf8")) as unknown[];
  assert.equal(plainJson.length, decoded.length);

  const small = await rawRequest(port, "/health", { ...auth, "Accept-Encoding": "gzip" });
  assert.equal(small.status, 200);
  assert.equal(small.headers["content-encoding"], undefined, "小于 1KB 的 JSON 不压缩");
  assert.equal(JSON.parse(small.body.toString("utf8")).ok, true);
});
