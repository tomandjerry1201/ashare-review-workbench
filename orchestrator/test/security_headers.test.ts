import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createApiServer } from "../src/api.ts";
import { API_COOKIE } from "../src/brand.ts";
import type { ServiceContext } from "../src/service.ts";
import "../src/finance/register.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = "s".repeat(32);

test("API 统一安全响应头：JSON 与 HTML 分开 CSP、禁止嵌入、HTTPS 才发 HSTS", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-api-security-"));
  const runDir = path.join(dataRoot, "runs", "r1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "viewer.html"), "<html><body>hi</body></html>");
  fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify({ status: "complete", exit_code: 0, finished_at: "2026-09-05T12:00:00+08:00" }));
  const ctx = { repoRoot: REPO, dataRoot, python: "python3", node: process.execPath } as ServiceContext;
  const server = createApiServer(ctx, { token: TOKEN });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const json = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(json.status, 200);
    assert.equal(json.headers.get("content-security-policy"), null, "JSON 响应不带 CSP");
    assert.equal(json.headers.get("x-frame-options"), "DENY");
    assert.equal(json.headers.get("referrer-policy"), "no-referrer");
    assert.equal(json.headers.get("x-content-type-options"), "nosniff");
    assert.equal(json.headers.get("cache-control"), "no-store");
    assert.match(json.headers.get("permissions-policy") ?? "", /camera=\(\)/);
    assert.equal(json.headers.get("strict-transport-security"), null, "明文 HTTP 不发 HSTS");

    const httpsJson = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${TOKEN}`, "X-Forwarded-Proto": "https" },
    });
    assert.equal(httpsJson.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

    const ui = await fetch(`${base}/ui`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(ui.status, 200);
    const uiCsp = ui.headers.get("content-security-policy") ?? "";
    assert.match(uiCsp, /default-src 'none'/);
    assert.match(uiCsp, /frame-ancestors 'none'/);
    assert.match(uiCsp, /sandbox allow-same-origin/);
    assert.doesNotMatch(uiCsp, /allow-scripts|script-src/);
    assert.equal(ui.headers.get("x-frame-options"), "DENY");

    const viewer = await fetch(`${base}/runs/r1/viewer`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(viewer.status, 200);
    const viewerCsp = viewer.headers.get("content-security-policy") ?? "";
    assert.match(viewerCsp, /frame-ancestors 'none'/);
    assert.match(viewerCsp, /sandbox allow-scripts/);
    assert.doesNotMatch(viewerCsp, /allow-same-origin/);
    assert.equal(viewer.headers.get("x-frame-options"), "DENY");

    const login = await fetch(`${base}/login?token=${TOKEN}`, { redirect: "manual" });
    assert.equal(login.status, 302);
    assert.equal(login.headers.get("location"), "/ui");
    assert.doesNotMatch(String(login.headers.get("location")), new RegExp(TOKEN));
    assert.equal(login.headers.get("referrer-policy"), "no-referrer");
    assert.equal(login.headers.get("x-frame-options"), "DENY");
    assert.equal(login.headers.get("x-content-type-options"), "nosniff");
    assert.match(String(login.headers.get("set-cookie")), new RegExp(`^${API_COOKIE}=`));

    const unauth = await fetch(`${base}/health`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("x-frame-options"), "DENY");
    assert.equal(unauth.headers.get("referrer-policy"), "no-referrer");
    assert.equal(unauth.headers.get("cache-control"), "no-store");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
