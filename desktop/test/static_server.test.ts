import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { createUiServer } from "../static-server.ts";
import { saveUserAuth, sessionCookiePair } from "../../orchestrator/src/user_auth.ts";
import { ACCESS_COOKIE } from "../../orchestrator/src/brand.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function makeDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-static-dist-"));
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"),
    '<!doctype html><html><body><div id="root"></div><script src="/a/theme-init.js"></script><script type="module" src="/a/assets/app-abc123.js"></script></body></html>');
  fs.writeFileSync(path.join(dir, "theme-init.js"), 'document.documentElement.dataset.theme = "dark";\n');
  fs.writeFileSync(path.join(dir, "assets/app-abc123.js"), 'console.log("production bundle");\n');
  return dir;
}

function assertSecurityHeaders(headers: Headers, label: string): void {
  const csp = headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'self'/, label);
  assert.match(csp, /script-src 'self'(?:;|$)/, `${label}:生产 CSP 不许内联脚本`);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/, label);
  assert.match(csp, /img-src 'self' data: blob:/, label);
  assert.match(csp, /font-src 'self'/, label);
  assert.match(csp, /connect-src 'self'/, label);
  assert.match(csp, /frame-ancestors 'none'/, label);
  assert.match(csp, /base-uri 'self'/, label);
  assert.match(csp, /object-src 'none'/, label);
  assert.match(csp, /form-action 'self'/, label);
  assert.equal(headers.get("x-frame-options"), "DENY", label);
  assert.equal(headers.get("referrer-policy"), "no-referrer", label);
  assert.equal(headers.get("x-content-type-options"), "nosniff", label);
  assert.match(headers.get("permissions-policy") ?? "", /camera=\(\)/, label);
}

test("生产静态服务：/a/ 资源、SPA 回退、缓存头与 /a/api 代理前缀/鉴权头", async (t) => {
  const distDir = makeDist();
  const seen: { url?: string; method?: string; auth?: string; origin?: string; cookie?: string }[] = [];
  const api = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, origin: req.headers.origin, cookie: req.headers.cookie });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, version: "test", backendPath: req.url }));
  });
  const apiPort = await listen(api);
  const ui = createUiServer({
    repoRoot: REPO,
    distDir,
    env: { VRA_BASE_PATH: "/a/", VRA_API_TOKEN: "synthetic-static-proxy-token", VRA_UI_PORT: "5999", VRA_API_PORT: String(apiPort) },
    uiPort: 5999,
    apiPort,
  });
  const uiPort = await listen(ui);
  t.after(async () => {
    await close(ui);
    await close(api);
    fs.rmSync(distDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${uiPort}`;

  const redirect = await fetch(`${origin}/a`, { redirect: "manual" });
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get("location"), "/a/");

  const index = await fetch(`${origin}/a/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(index.headers.get("cache-control"), "no-cache");
  const html = await index.text();
  assert.match(html, /<div id="root">/);
  assert.doesNotMatch(html, /@vite\/client|@react-refresh|\/src\/main\.tsx/);
  assertSecurityHeaders(index.headers, "index.html");
  assert.equal(index.headers.get("strict-transport-security"), null, "明文 HTTP 不发 HSTS");

  const asset = await fetch(`${origin}/a/assets/app-abc123.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/);
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assertSecurityHeaders(asset.headers, "assets js");
  assert.match(await asset.text(), /production bundle/);

  const themeInit = await fetch(`${origin}/a/theme-init.js`);
  assert.equal(themeInit.status, 200);
  assert.match(themeInit.headers.get("content-type") ?? "", /javascript/);
  assert.equal(themeInit.headers.get("cache-control"), "no-cache");
  assertSecurityHeaders(themeInit.headers, "theme-init.js");

  const httpsPage = await fetch(`${origin}/a/`, { headers: { "X-Forwarded-Proto": "https" } });
  assert.equal(httpsPage.status, 200);
  assert.equal(httpsPage.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

  const spa = await fetch(`${origin}/a/portfolio/600000`, { headers: { Accept: "text/html" } });
  assert.equal(spa.status, 200);
  assert.equal(spa.headers.get("cache-control"), "no-cache");
  assertSecurityHeaders(spa.headers, "SPA fallback");
  assert.match(await spa.text(), /<div id="root">/);

  const missingAsset = await fetch(`${origin}/a/assets/missing-file.js`);
  assert.equal(missingAsset.status, 404);
  const traversal = await fetch(`${origin}/a/%2e%2e/package.json`);
  assert.equal(traversal.status, 404);
  assert.doesNotMatch(await traversal.text(), /vite-research-desktop/);

  const health = await fetch(`${origin}/a/api/health?probe=1`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { backendPath?: string }).backendPath, "/health?probe=1");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.auth, "Bearer synthetic-static-proxy-token");
  assert.equal(health.headers.get("x-frame-options"), "DENY");
  assert.equal(health.headers.get("referrer-policy"), "no-referrer");
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
});

test("index.html 的主题初始化改为外部同步脚本，生产 CSP 不需要 inline script 白名单", () => {
  const html = fs.readFileSync(path.join(REPO, "desktop", "index.html"), "utf8");
  assert.match(html, /<script src="\/theme-init\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "index.html 不能再有内联脚本");
  const init = fs.readFileSync(path.join(REPO, "desktop", "public", "theme-init.js"), "utf8");
  assert.match(init, /vra-theme/);
  assert.match(init, /dataset\.theme/);
});

test("生产静态服务的局域网门：未登录拿不到页面/静态资源/API，登录后跨站 API 仍被拦截", async (t) => {
  const distDir = makeDist();
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-static-data-"));
  const env: NodeJS.ProcessEnv = {
    VRA_LAN: "1", VRA_LAN_HOST: "127.0.0.1", VRA_BASE_PATH: "/a/", VRA_DATA_ROOT: dataRoot,
    VRA_API_TOKEN: "synthetic-static-lan-token", VRA_UI_PORT: "5999",
  };
  const auth = saveUserAuth(REPO, "admin", "synthetic-lan-pass", env);
  const cookie = sessionCookiePair(auth);
  let backendCalls = 0;
  let lastOrigin = "";
  let lastCookie = "";
  const api = http.createServer((req, res) => {
    backendCalls += 1;
    lastOrigin = String(req.headers.origin ?? "");
    lastCookie = String(req.headers.cookie ?? "");
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, version: "test" }));
  });
  const apiPort = await listen(api);
  env.VRA_API_PORT = String(apiPort);
  const ui = createUiServer({ repoRoot: REPO, distDir, env, uiPort: 5999, apiPort });
  const uiPort = await listen(ui);
  t.after(async () => {
    await close(ui);
    await close(api);
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${uiPort}`;

  const nav = await fetch(`${origin}/a/`, { redirect: "manual", headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
  assert.equal(nav.status, 302);
  assert.match(nav.headers.get("location") ?? "", /^\/a\/login\?next=/);
  assert.equal((await fetch(`${origin}/a/assets/app-abc123.js`)).status, 401);
  const noLoginApi = await fetch(`${origin}/a/api/health`);
  assert.equal(noLoginApi.status, 401);
  assert.equal((await noLoginApi.json() as { error?: string }).error, "login_required");
  assert.equal(backendCalls, 0);

  const loggedIn = await fetch(`${origin}/a/`, { headers: { Cookie: cookie } });
  assert.equal(loggedIn.status, 200);
  const apiOk = await fetch(`${origin}/a/api/health`, { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" } });
  assert.equal(apiOk.status, 200);
  assert.equal(backendCalls, 1);
  assert.equal(lastOrigin, "http://127.0.0.1:5999");
  assert.equal(lastCookie, cookie);

  const crossSite = await fetch(`${origin}/a/api/health`, { headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site" } });
  assert.equal(crossSite.status, 403);
  assert.equal(backendCalls, 1, "跨站请求不能到达带 token 的代理");
});

test("生产静态服务的远程门：必须带访问口令 cookie，代理不把访问 cookie 转给 API", async (t) => {
  const distDir = makeDist();
  const accessToken = "r".repeat(40);
  let backendCookie = "unset";
  const api = http.createServer((req, res) => {
    backendCookie = String(req.headers.cookie ?? "");
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, version: "test" }));
  });
  const apiPort = await listen(api);
  const ui = createUiServer({
    repoRoot: REPO,
    distDir,
    env: { VRA_REMOTE: "1", VRA_ACCESS_TOKEN: accessToken, VRA_BASE_PATH: "/", VRA_API_TOKEN: "synthetic-static-remote-token", VRA_UI_PORT: "5999", VRA_API_PORT: String(apiPort) },
    uiPort: 5999,
    apiPort,
  });
  const uiPort = await listen(ui);
  t.after(async () => {
    await close(ui);
    await close(api);
    fs.rmSync(distDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${uiPort}`;
  assert.equal((await fetch(`${origin}/`)).status, 401);
  const link = await fetch(`${origin}/?access=${accessToken}`, { redirect: "manual" });
  assert.equal(link.status, 303);
  assert.match(link.headers.get("set-cookie") ?? "", new RegExp(`${ACCESS_COOKIE}=${accessToken}`));
  const page = await fetch(`${origin}/`, { headers: { Cookie: `${ACCESS_COOKIE}=${accessToken}` } });
  assert.equal(page.status, 200);
  const health = await fetch(`${origin}/api/health`, { headers: { Cookie: `${ACCESS_COOKIE}=${accessToken}`, "Sec-Fetch-Site": "same-origin" } });
  assert.equal(health.status, 200);
  assert.equal(backendCookie, "", "访问口令 cookie 只给页面服务，不转给 API");
});

test("生产静态服务的登录限速：受信代理取 XFF 最右真实 IP、直连伪造 XFF 不绕过", async (t) => {
  const distDir = makeDist();
  const loginPost = async (origin: string, password: string, xff: string) => {
    const res = await fetch(`${origin}/a/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin, "X-Forwarded-For": xff },
      body: new URLSearchParams({ username: "admin", password }).toString(),
    });
    await res.text();
    return res.status;
  };

  // 1) 有受信代理(VRA_LAN_HOST=127.0.0.1):按 XFF 最右侧真实 IP 计数,客户端伪造左侧前缀无效,各客户端互不连坐。
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-static-rate-proxy-"));
  const env: NodeJS.ProcessEnv = {
    VRA_LAN: "1", VRA_LAN_HOST: "127.0.0.1", VRA_BASE_PATH: "/a/", VRA_DATA_ROOT: dataRoot,
    VRA_API_TOKEN: "synthetic-static-rate-token", VRA_UI_PORT: "5999",
  };
  saveUserAuth(REPO, "admin", "proxy-pass-123", env);
  const api = http.createServer((_req, res) => { res.writeHead(200); res.end("{}"); });
  const apiPort = await listen(api);
  env.VRA_API_PORT = String(apiPort);
  const ui = createUiServer({ repoRoot: REPO, distDir, env, uiPort: 5999, apiPort });
  const uiPort = await listen(ui);
  t.after(async () => {
    await close(ui);
    await close(api);
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${uiPort}`;
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await loginPost(origin, "wrong", `192.0.2.${i + 1}, 203.0.113.10`), 401, `代理客户端 A 第 ${i + 1} 次失败`);
  }
  assert.equal(await loginPost(origin, "proxy-pass-123", "198.51.100.99, 203.0.113.10"), 429, "换左侧伪造前缀不能绕过同一真实 IP 的失败计数");
  assert.equal(await loginPost(origin, "proxy-pass-123", "203.0.113.20"), 303, "另一个真实客户端不应被 A 的失败锁住");

  // 2) 直连(未声明受信代理):只认 socket 地址,轮换 X-Forwarded-For 不能绕过限速。
  const dataRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), "vra-static-rate-direct-"));
  const env2: NodeJS.ProcessEnv = {
    VRA_LAN: "1", VRA_BASE_PATH: "/a/", VRA_DATA_ROOT: dataRoot2,
    VRA_API_TOKEN: "synthetic-static-rate-token-two", VRA_UI_PORT: "5998",
  };
  saveUserAuth(REPO, "admin", "direct-pass-123", env2);
  const ui2 = createUiServer({ repoRoot: REPO, distDir, env: env2, uiPort: 5998, apiPort });
  const uiPort2 = await listen(ui2);
  t.after(async () => {
    await close(ui2);
    fs.rmSync(dataRoot2, { recursive: true, force: true });
  });
  const origin2 = `http://127.0.0.1:${uiPort2}`;
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await loginPost(origin2, "wrong", `198.51.100.${i + 1}`), 401, `直连第 ${i + 1} 次失败`);
  }
  assert.equal(await loginPost(origin2, "direct-pass-123", "198.51.100.250"), 429, "直连伪造 XFF 不能绕过 socket 地址限速");
});

test("生产静态服务代理:普通 JSON 按 Accept-Encoding gzip;SSE 不压缩不缓冲;已压缩响应不二次压缩", async (t) => {
  const distDir = makeDist();
  const big = JSON.stringify({ ok: true, data: "页".repeat(3000), rows: [1, 2, 3] });
  const bigBuf = Buffer.from(big, "utf8");
  const preGz = zlib.gzipSync(Buffer.from(JSON.stringify({ pre: true, data: "x".repeat(2000) }), "utf8"));
  let upstreamEndedAt = 0;
  const api = http.createServer((req, res) => {
    if (req.url === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      res.write("data: one\n\n");
      setTimeout(() => { upstreamEndedAt = Date.now(); res.end("data: two\n\n"); }, 80);
      return;
    }
    if (req.url === "/precompressed") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip", "Content-Length": preGz.length, "Vary": "Accept-Encoding" });
      res.end(preGz);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": bigBuf.length, "Cache-Control": "no-store" });
    res.end(bigBuf);
  });
  const apiPort = await listen(api);
  const ui = createUiServer({
    repoRoot: REPO,
    distDir,
    env: { VRA_BASE_PATH: "/a/", VRA_API_TOKEN: "synthetic-static-gzip-token", VRA_UI_PORT: "5999", VRA_API_PORT: String(apiPort) },
    uiPort: 5999,
    apiPort,
  });
  const uiPort = await listen(ui);
  t.after(async () => {
    await close(ui);
    await close(api);
    fs.rmSync(distDir, { recursive: true, force: true });
  });
  const request = (pathname: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; firstAt: number; endAt: number }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: uiPort, path: pathname, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      let firstAt = 0;
      res.on("data", (c: Buffer) => { if (!firstAt) firstAt = Date.now(); chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), firstAt, endAt: Date.now() }));
    });
    req.on("error", reject);
    req.end();
  });

  const gz = await request("/a/api/big", { "Accept-Encoding": "gzip, deflate" });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.match(String(gz.headers["vary"] ?? ""), /Accept-Encoding/i);
  assert.equal(Number(gz.headers["content-length"]), gz.body.length);
  assert.ok(gz.body.length < bigBuf.length / 2, "中文 JSON 压缩比明显");
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gz.body).toString("utf8")), JSON.parse(big), "解压后内容一致");

  const plain = await request("/a/api/big");
  assert.equal(plain.headers["content-encoding"], undefined, "缺 Accept-Encoding 不压缩");
  assert.equal(Number(plain.headers["content-length"]), bigBuf.length);
  assert.equal(plain.body.toString("utf8"), big);

  const pre = await request("/a/api/precompressed", { "Accept-Encoding": "gzip" });
  assert.equal(pre.headers["content-encoding"], "gzip");
  assert.deepEqual(JSON.parse(zlib.gunzipSync(pre.body).toString("utf8")).pre, true, "已压缩响应原样透传,不二次压缩");

  const sse = await request("/a/api/sse", { "Accept-Encoding": "gzip" });
  assert.match(String(sse.headers["content-type"] ?? ""), /text\/event-stream/);
  assert.equal(sse.headers["content-encoding"], undefined, "SSE 不压缩");
  assert.equal(sse.headers["content-length"], undefined, "SSE 不写死 Content-Length");
  assert.equal(sse.body.toString("utf8"), "data: one\n\ndata: two\n\n");
  assert.ok(sse.firstAt < upstreamEndedAt, "SSE 首块在上游结束前送达,代理没有整段缓冲");
});
