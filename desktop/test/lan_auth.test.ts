import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLanLoginGate, rateLimitClientKey, safeNextPath, trustProxy, type LanAuthOptions } from "../lan-auth.ts";
import { saveUserAuth } from "../../orchestrator/src/user_auth.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, agent: false, headers: { Connection: "close", ...opts.headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function start(opts: LanAuthOptions): Promise<{ port: number; close: () => Promise<void> }> {
  const gate = createLanLoginGate(opts);
  const server = http.createServer((req, res) => {
    const timer = setTimeout(() => { res.destroy(); }, 10_000);
    res.on("close", () => clearTimeout(timer));
    gate(req, res, () => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end('<!doctype html><div id="root">app-ok</div>');
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
    server.closeAllConnections();
  }) };
}

const cookieFrom = (r: Reply) => String(r.headers["set-cookie"] ?? "").split(";")[0]!;

test("单用户登录门:未登录页面跳 /login、接口 401、静态资源 401;登录后放行", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lan-auth-"));
  const env: NodeJS.ProcessEnv = { VRA_DATA_ROOT: dataRoot };
  saveUserAuth(ROOT, "admin", "test-password-123", env);
  const srv = await start({ repoRoot: ROOT, env });
  try {
    const nav = await request(srv.port, { path: "/settings", headers: { Accept: "text/html", Host: `127.0.0.1:${srv.port}` } });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.location, "/login?next=%2Fsettings");
    assert.equal(nav.headers["referrer-policy"], "no-referrer");
    assert.equal(nav.headers["x-frame-options"], "DENY");
    assert.equal(nav.headers["x-content-type-options"], "nosniff");
    // 未登录访问带 token 查询参数的地址:next 里必须把 token 剥掉,不能进跳转 Location
    const tokenNav = await request(srv.port, { path: "/settings?token=leak-me&tab=2", headers: { Accept: "text/html", Host: `127.0.0.1:${srv.port}` } });
    assert.equal(tokenNav.status, 302);
    assert.equal(tokenNav.headers.location, "/login?next=%2Fsettings%3Ftab%3D2");
    assert.doesNotMatch(String(tokenNav.headers.location), /leak-me/);

    const api = await request(srv.port, { path: "/api/health" });
    assert.equal(api.status, 401);
    assert.deepEqual(JSON.parse(api.body), { error: "login_required", message: "请先登录后再使用工作台。" });

    const asset = await request(srv.port, { path: "/@vite/client", headers: { Accept: "*/*" } });
    assert.equal(asset.status, 401);

    const page = await request(srv.port, { path: "/login?next=%2Fsettings" });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"] ?? "", /text\/html/);
    assert.match(page.body, /<form method="post" action="\/login">/);
    assert.match(page.body, /name="username"/);
    assert.match(page.body, /name="password"/);
    assert.match(page.body, /name="next" value="\/settings"/);
    assert.match(page.body, /<h1>登录<\/h1>/);
    assert.doesNotMatch(page.body, /Ashare Review Workbench|工作台|接入 AI|股票|A股/i, "登录页不能出现站点类型或产品信息");
    assert.equal((page.body.match(/<title>/g) ?? []).length, 1);
    assert.match(page.body, /<title>登录<\/title>/);
    assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);

    const origin = `http://127.0.0.1:${srv.port}`;
    const form = { "Content-Type": "application/x-www-form-urlencoded", Origin: origin, Host: `127.0.0.1:${srv.port}` };
    const wrong = await request(srv.port, { method: "POST", path: "/login", headers: form, body: "username=admin&password=wrong&next=%2Fsettings" });
    assert.equal(wrong.status, 401);
    assert.match(wrong.body, /用户名或密码错误/);

    const ok = await request(srv.port, { method: "POST", path: "/login", headers: form, body: "username=admin&password=test-password-123&next=%2Fsettings" });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.location, "/settings");
    const setCookie = String(ok.headers["set-cookie"]);
    assert.match(setCookie, /^ashare_review_workbench_login=v1\.\d+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    assert.doesNotMatch(setCookie, /Secure/, "局域网明文 HTTP 的 Cookie 不能带 Secure,否则浏览器不会回传");

    const cookie = cookieFrom(ok);
    const app = await request(srv.port, { path: "/settings", headers: { Cookie: cookie, Accept: "text/html", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(app.status, 200);
    assert.match(app.body, /app-ok/);

    const badCookie = await request(srv.port, { path: "/settings", headers: { Cookie: `${cookie}x`, Accept: "text/html" } });
    assert.equal(badCookie.status, 302);

    const logout = await request(srv.port, { method: "POST", path: "/logout", headers: { Cookie: cookie } });
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.location, "/login");
    assert.match(String(logout.headers["set-cookie"]), /^ashare_review_workbench_login=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0/);
  } finally {
    await srv.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("单用户登录门:没设置密码时拒绝放行;登录跳转地址只认站内路径", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lan-auth-empty-"));
  const srv = await start({ repoRoot: ROOT, env: { VRA_DATA_ROOT: dataRoot } });
  try {
    const page = await request(srv.port, { path: "/", headers: { Accept: "text/html" } });
    assert.equal(page.status, 503);
    assert.match(page.body, /登录服务尚未配置/);
    assert.doesNotMatch(page.body, /scripts\/set-password|Ashare Review Workbench|工作台/);
    const api = await request(srv.port, { path: "/api/health" });
    assert.equal(api.status, 503);
    assert.equal(JSON.parse(api.body).error, "login_not_configured");
  } finally {
    await srv.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
  assert.equal(safeNextPath("//evil.example"), "/");
  assert.equal(safeNextPath("https://evil.example/x"), "/");
  assert.equal(safeNextPath("/\\evil.example"), "/");
  assert.equal(safeNextPath("/login?next=/"), "/");
  assert.equal(safeNextPath("/research/abc?x=1"), "/research/abc?x=1");
  assert.equal(safeNextPath("/a/settings", "/a/"), "/a/settings");
  assert.equal(safeNextPath("/settings", "/a/"), "/a/");
  assert.equal(safeNextPath("//evil.example", "/a/"), "/a/");
  assert.equal(safeNextPath("/a/login?next=/a/", "/a/"), "/a/");
  // next 里夹带 token/access 查询参数时剥离,避免进重定向 Location / 浏览器地址 / 访问日志
  assert.equal(safeNextPath("/research/abc?token=secret&x=1"), "/research/abc?x=1");
  assert.equal(safeNextPath("/a/settings?access=secret&tab=2", "/a/"), "/a/settings?tab=2");
  assert.equal(safeNextPath("/a/settings?token=secret", "/a/"), "/a/settings");
});

test("登录限速客户端键:直连只认 socket;仅回环受信代理才取 XFF 最右合法 IP", () => {
  const req = (remoteAddress: string, headers: Record<string, string> = {}) =>
    ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

  assert.equal(trustProxy({}), false);
  assert.equal(trustProxy({ VRA_LAN_HOST: "0.0.0.0" }), false);
  assert.equal(trustProxy({ VRA_LAN_HOST: "127.0.0.1" }), true);
  assert.equal(trustProxy({ VRA_LAN_HOST: "127.0.0.1", VRA_TRUST_PROXY: "0" }), false);
  assert.equal(trustProxy({ VRA_TRUST_PROXY: "1" }), true);

  // 直连(或非回环对端)伪造 XFF 一律忽略
  assert.equal(rateLimitClientKey(req("127.0.0.1", { "x-forwarded-for": "203.0.113.9" }), {}), "127.0.0.1");
  assert.equal(rateLimitClientKey(req("::ffff:127.0.0.1", { "x-forwarded-for": "203.0.113.9" }), { VRA_LAN_HOST: "127.0.0.1" }), "203.0.113.9");
  assert.equal(rateLimitClientKey(req("192.168.1.50", { "x-forwarded-for": "203.0.113.9" }), { VRA_LAN_HOST: "127.0.0.1" }), "192.168.1.50");

  // 受信代理:客户端伪造的左前缀无效,取 nginx 追加的最右真实地址;非法值回退 socket
  assert.equal(rateLimitClientKey(req("127.0.0.1", { "x-forwarded-for": "192.0.2.7, 203.0.113.9" }), { VRA_LAN_HOST: "127.0.0.1" }), "203.0.113.9");
  assert.equal(rateLimitClientKey(req("::1", { "x-forwarded-for": "not-an-ip, 2001:db8::5" }), { VRA_LAN_HOST: "127.0.0.1" }), "2001:db8::5");
  assert.equal(rateLimitClientKey(req("::1", { "x-forwarded-for": "not-an-ip" }), { VRA_LAN_HOST: "127.0.0.1" }), "::1");
});

test("单用户登录门:子路径部署(/a/)时登录页、Cookie 路径与接口前缀都在 /a 下", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lan-auth-base-"));
  const env: NodeJS.ProcessEnv = { VRA_DATA_ROOT: dataRoot, VRA_BASE_PATH: "/a/" };
  saveUserAuth(ROOT, "admin", "test-password-123", env);
  const srv = await start({ repoRoot: ROOT, env });
  try {
    const nav = await request(srv.port, { path: "/a/settings", headers: { Accept: "text/html", Host: `192.168.2.20` } });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.location, "/a/login?next=%2Fa%2Fsettings");
    const api = await request(srv.port, { path: "/a/api/health" });
    assert.equal(api.status, 401);
    const page = await request(srv.port, { path: "/a/login?next=%2Fa%2Fsettings" });
    assert.equal(page.status, 200);
    assert.match(page.body, /<form method="post" action="\/a\/login">/);
    assert.match(page.body, /<title>登录<\/title>/);
    const ok = await request(srv.port, {
      method: "POST", path: "/a/login",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://192.168.2.20", Host: "192.168.2.20", "X-Forwarded-Proto": "https" },
      body: "username=admin&password=test-password-123&next=%2Fa%2Fsettings",
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.location, "/a/settings");
    const cookie = String(ok.headers["set-cookie"]);
    assert.match(cookie, /^ashare_review_workbench_login=v1\.\d+\.[A-Za-z0-9_-]+; Path=\/a; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    // iOS Safari / Brave 的默认端口写法:Host 带 :443 而 Origin 不带;或 Fetch Metadata 已表明同源
    const ios = await request(srv.port, {
      method: "POST", path: "/a/login",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://192.168.2.20", Host: "192.168.2.20:443",
        "X-Forwarded-Proto": "https", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate" },
      body: "username=admin&password=test-password-123",
    });
    assert.equal(ios.status, 303);
    const noSite = await request(srv.port, {
      method: "POST", path: "/a/login",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://192.168.2.20", Host: "192.168.2.20:443", "X-Forwarded-Proto": "https" },
      body: "username=admin&password=test-password-123",
    });
    assert.equal(noSite.status, 303);
    const app = await request(srv.port, { path: "/a/settings", headers: { Cookie: cookieFrom(ok), Accept: "text/html", Host: "192.168.2.20" } });
    assert.equal(app.status, 200);
    const logout = await request(srv.port, { path: "/a/logout" });
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.location, "/a/login");
    assert.match(String(logout.headers["set-cookie"]), /Path=\/a; HttpOnly; SameSite=Lax; Max-Age=0/);
  } finally {
    await srv.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("单用户登录门:连续失败限速;跨站登录请求拒绝;环境变量 HTTPS 代理时 Cookie 带 Secure", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lan-auth-rate-"));
  const env: NodeJS.ProcessEnv = { VRA_DATA_ROOT: dataRoot };
  saveUserAuth(ROOT, "admin", "test-password-123", env);
  const srv = await start({ repoRoot: ROOT, env });
  try {
    const origin = `http://127.0.0.1:${srv.port}`;
    const form = { "Content-Type": "application/x-www-form-urlencoded", Origin: origin, Host: `127.0.0.1:${srv.port}` };
    const cross = await request(srv.port, { method: "POST", path: "/login", headers: { ...form, Origin: "http://evil.example" }, body: "username=admin&password=test-password-123" });
    assert.equal(cross.status, 403);
    for (let i = 0; i < 10; i += 1) {
      const r = await request(srv.port, { method: "POST", path: "/login", headers: form, body: "username=admin&password=wrong" });
      assert.equal(r.status, 401, `第 ${i + 1} 次错误登录`);
    }
    const blocked = await request(srv.port, { method: "POST", path: "/login", headers: form, body: "username=admin&password=test-password-123" });
    assert.equal(blocked.status, 429);
    assert.match(blocked.body, /尝试次数过多/);
  } finally {
    await srv.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }

  const dataRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lan-auth-ssl-"));
  const env2: NodeJS.ProcessEnv = { VRA_DATA_ROOT: dataRoot2, VRA_PUBLIC_URL: "https://stock.lan.example" };
  saveUserAuth(ROOT, "admin", "test-password-123", env2);
  const srv2 = await start({ repoRoot: ROOT, env: env2 });
  try {
    const r = await request(srv2.port, {
      method: "POST", path: "/login",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Host: `127.0.0.1:${srv2.port}` },
      body: "username=admin&password=test-password-123",
    });
    assert.equal(r.status, 303);
    assert.match(String(r.headers["set-cookie"]), /; Secure$/);
  } finally {
    await srv2.close();
    fs.rmSync(dataRoot2, { recursive: true, force: true });
  }
});
