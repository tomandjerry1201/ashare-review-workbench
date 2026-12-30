#!/usr/bin/env node
/**
 * Ashare Review Workbench 生产页面服务:直接托管 `desktop/dist` 的静态构建,不启动 Vite 开发服务器,
 * 也不把 `vite preview` 当生产服务器。
 *
 * 与 `vite.config.ts` 的开发 / 预览服务器保持同一套边界:
 * - 局域网模式(VRA_LAN=1)先过单用户登录门,再拦截跨站请求;
 * - 远程模式(VRA_REMOTE=1)先过访问口令门 + 来源校验;
 * - `${VRA_BASE_PATH}api/*` 去掉挂载前缀后转发到本机 API,并注入 Bearer token
 *   (与原 Vite proxy 的 rewrite / origin / cookie 处理一致);
 * - 其余 GET/HEAD 请求从 `desktop/dist` 读文件:哈希资源长缓存,index.html no-cache,
 *   未命中的 SPA 路由回退到 index.html。
 */
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { basePathFromEnv, normalizeBasePath } from "../orchestrator/src/base_path.ts";
import { API_PORT, UI_PORT } from "../orchestrator/src/brand.ts";
import { apiTokenPath } from "./vite-token.ts";
import { lanLoginMiddlewares } from "./lan-auth.ts";
import { createLanOriginGuard } from "./lan-origin-guard.ts";
import { remoteAccessMiddlewares, type Middleware } from "./remote-access.ts";
import { APP_CSP, applySecurityHeaders } from "./security-headers.ts";
import { GZIP_MIN_BYTES, acceptsGzip, appendVary, gzipJsonIfAccepted, isJsonContentType } from "../orchestrator/src/http_gzip.ts";

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache";
/** 代理响应压缩只处理已知大小且不超过该上限的 JSON,避免在内存里无限攒流式/大文件响应 */
const GZIP_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

export interface UiServerOptions {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  /** 默认 `<repoRoot>/desktop/dist`;测试可指定临时目录 */
  distDir?: string;
  /** 写进代理 Origin 的页面端口;默认读 VRA_UI_PORT 或 brand.ts */
  uiPort?: number;
  /** 本机 API 端口;默认读 VRA_API_PORT 或 brand.ts */
  apiPort?: number;
}

export function uiListenHost(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VRA_REMOTE === "1") return "0.0.0.0";
  if (env.VRA_LAN !== "1") return "127.0.0.1";
  return (env.VRA_LAN_HOST ?? "").trim() || "0.0.0.0";
}

function envPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || n < 1 || n > 65535) throw new Error(`${name} 要填 1–65535 之间的整数，现在是「${raw}」`);
  return n;
}

/** 与 vite.config.ts 同口径:每次请求重读 token,API 重启换 token 后页面不用重启 */
function readApiToken(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.VRA_API_TOKEN;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  try {
    const token = fs.readFileSync(apiTokenPath(repoRoot, env), "utf8").trim();
    if (token.length >= 16) return token;
  } catch {
    /* 缺失时不补头,后端会以 401 明确拒绝 */
  }
  return "";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

function sendPlain(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extra,
  });
  res.end(body);
}

function runMiddlewares(middlewares: readonly Middleware[], req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (middlewares.length === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let index = 0;
    const finish = (passed: boolean) => {
      if (settled) return;
      settled = true;
      res.removeListener("finish", onDone);
      res.removeListener("close", onDone);
      resolve(passed);
    };
    const onDone = () => finish(false);
    res.once("finish", onDone);
    res.once("close", onDone);
    const next = (error?: unknown) => {
      if (settled) return;
      if (error) {
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: "页面服务内部错误" });
        else res.end();
        finish(false);
        return;
      }
      const middleware = middlewares[index++];
      if (!middleware) {
        finish(true);
        return;
      }
      try {
        middleware(req, res, next);
      } catch {
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: "页面服务内部错误" });
        else res.end();
        finish(false);
      }
    };
    next();
  });
}

function proxyApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: { repoRoot: string; env: NodeJS.ProcessEnv; apiPrefixRe: RegExp; apiPort: number; uiPort: number; lan: boolean; remote: boolean },
): void {
  let targetPath = url.pathname.replace(ctx.apiPrefixRe, "") || "/";
  targetPath += url.search;
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    headers[key] = value;
  }
  if (ctx.lan || ctx.remote) headers.origin = `http://127.0.0.1:${ctx.uiPort}`;
  if (ctx.remote) delete headers.cookie;
  const token = readApiToken(ctx.repoRoot, ctx.env);
  if (token) headers.authorization = `Bearer ${token}`;

  const upstream = http.request({
    hostname: "127.0.0.1",
    port: ctx.apiPort,
    path: targetPath,
    method: req.method,
    headers,
  }, (upstreamRes) => {
    const responseHeaders: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP.has(key.toLowerCase())) continue;
      responseHeaders[key] = value;
    }
    const status = upstreamRes.statusCode ?? 502;
    const contentType = String(upstreamRes.headers["content-type"] ?? "");
    const rawLength = Number(upstreamRes.headers["content-length"]);
    // API 层已压缩的响应带 Content-Encoding,原样透传;这里只补压未压缩的普通 JSON。
    // SSE / 流式响应不是 JSON content-type,不会进这个分支,仍保持 flushHeaders + pipe 直通。
    const compressible = req.method !== "HEAD" && !upstreamRes.headers["content-encoding"]
      && isJsonContentType(contentType)
      && acceptsGzip(req.headers["accept-encoding"])
      && Number.isFinite(rawLength) && rawLength >= GZIP_MIN_BYTES && rawLength <= GZIP_MAX_BUFFER_BYTES;
    if (!compressible) {
      res.writeHead(status, responseHeaders);
      res.flushHeaders();
      upstreamRes.on("error", () => res.destroy());
      upstreamRes.pipe(res);
      return;
    }
    const chunks: Buffer[] = [];
    upstreamRes.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    const failRaw = (): void => {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    };
    upstreamRes.on("error", failRaw);
    upstreamRes.on("end", () => {
      if (res.destroyed || res.writableEnded) return;
      const raw = Buffer.concat(chunks);
      void gzipJsonIfAccepted(raw, contentType, req.headers["accept-encoding"]).then((gz) => {
        if (res.destroyed || res.writableEnded) return;
        if (!gz) {
          responseHeaders["content-length"] = String(raw.length);
          res.writeHead(status, responseHeaders);
          res.end(raw);
          return;
        }
        responseHeaders["content-encoding"] = "gzip";
        responseHeaders["content-length"] = String(gz.length);
        responseHeaders["vary"] = appendVary(responseHeaders["vary"], "Accept-Encoding");
        res.writeHead(status, responseHeaders);
        res.end(gz);
      }).catch(() => {
        if (res.destroyed || res.writableEnded) return;
        responseHeaders["content-length"] = String(raw.length);
        res.writeHead(status, responseHeaders);
        res.end(raw);
      });
    });
  });
  upstream.on("error", (error: NodeJS.ErrnoException) => {
    if (!res.headersSent) {
      const message = error.code === "ECONNREFUSED"
        ? "本机服务没有启动或已经关闭。请按页面提示重新启动。"
        : `代理失败:${error.message}`;
      sendJson(res, 502, { error: "api_unreachable", message });
    } else {
      res.destroy();
    }
  });
  req.on("aborted", () => upstream.destroy());
  res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
  req.pipe(upstream);
}

function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  contentType: string,
  cacheControl: string,
): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return false;
  }
  let stat: fs.Stats;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      fs.closeSync(fd);
      return false;
    }
  } catch {
    fs.closeSync(fd);
    return false;
  }
  const headers = {
    "Content-Type": contentType,
    "Content-Length": String(stat.size),
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  };
  if (req.method === "HEAD") {
    fs.closeSync(fd);
    res.writeHead(200, headers);
    res.end();
    return true;
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath, { fd, autoClose: true });
  stream.on("error", () => {
    if (!res.headersSent) sendJson(res, 500, { error: "static_read_failed" });
    else res.destroy();
  });
  stream.pipe(res);
  return true;
}

function mimeFor(filePath: string): string {
  return MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function handleStatic(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: { base: string; distRoot: string },
): void {
  // 页面/静态资源统一严格 CSP;中间件自己的登录页/拒绝页会在 writeHead 里覆盖成更窄的策略。
  res.setHeader("Content-Security-Policy", APP_CSP);
  const method = String(req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    sendPlain(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendPlain(res, 400, "Bad Request");
    return;
  }
  if (!pathname.startsWith(ctx.base)) {
    sendPlain(res, 404, "Not Found");
    return;
  }
  let rel = pathname.slice(ctx.base.length);
  if (rel.includes("\\") || rel.includes("\0")) {
    sendPlain(res, 400, "Bad Request");
    return;
  }
  rel = rel.replace(/^\/+/, "");
  const segments = rel === "" ? [] : rel.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    sendPlain(res, 404, "Not Found");
    return;
  }
  const isIndex = rel === "" || rel === "index.html";
  const candidate = path.resolve(ctx.distRoot, ...segments);
  if (candidate !== ctx.distRoot && !candidate.startsWith(`${ctx.distRoot}${path.sep}`)) {
    sendPlain(res, 404, "Not Found");
    return;
  }
  if (!isIndex && sendFile(req, res, candidate, mimeFor(candidate), rel.startsWith("assets/") ? IMMUTABLE_CACHE : NO_CACHE)) {
    return;
  }
  if (isIndex) {
    if (!sendFile(req, res, path.join(ctx.distRoot, "index.html"), MIME[".html"]!, NO_CACHE)) {
      sendPlain(res, 404, "Not Found");
    }
    return;
  }
  // 未命中的静态文件:哈希资源直接 404;SPA 路由(无扩展名或浏览器要 HTML)回退到 index.html。
  const accept = String(req.headers.accept ?? "");
  if (!rel.startsWith("assets/") && (path.extname(rel) === "" || accept.includes("text/html"))) {
    if (sendFile(req, res, path.join(ctx.distRoot, "index.html"), MIME[".html"]!, NO_CACHE)) return;
  }
  sendPlain(res, 404, "Not Found");
}

export function createUiServer(options: UiServerOptions): http.Server {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot;
  const base = basePathFromEnv(env);
  const distRoot = path.resolve(options.distDir ?? (env.VRA_DIST_DIR ? path.resolve(repoRoot, env.VRA_DIST_DIR) : path.join(repoRoot, "desktop", "dist")));
  const indexFile = path.join(distRoot, "index.html");
  if (!fs.existsSync(indexFile)) {
    throw new Error(`找不到打包好的页面（${indexFile}）：请先在 desktop 目录运行 npm run build，生产模式需要 VRA_BASE_PATH 与页面挂载路径一致。`);
  }
  const lan = env.VRA_LAN === "1";
  const remote = env.VRA_REMOTE === "1";
  const uiPort = options.uiPort ?? envPort(env, "VRA_UI_PORT", UI_PORT);
  const apiPort = options.apiPort ?? envPort(env, "VRA_API_PORT", API_PORT);
  const apiPrefix = `${base}api`;
  const apiPrefixRe = new RegExp(`^${apiPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|$)`);

  const middlewares: Middleware[] = [];
  if (remote) middlewares.push(...remoteAccessMiddlewares(env.VRA_ACCESS_TOKEN, { publicUrl: env.VRA_PUBLIC_URL || null }));
  else if (lan) middlewares.push(...lanLoginMiddlewares({ repoRoot, env }));
  if (lan) middlewares.push(createLanOriginGuard());

  const server = http.createServer((req, res) => {
    void (async () => {
      // 所有分支(含鉴权拒绝、跳转、API 代理、静态文件)先带统一安全头;HSTS 只在 HTTPS 请求上加。
      applySecurityHeaders(req, res, env);
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://ui.invalid");
      } catch {
        sendJson(res, 400, { error: "bad_request", message: "请求地址不合法" });
        return;
      }
      // 只处理同一挂载路径下的请求;没有尾斜杠的挂载点跳转一次,避免相对地址解析错。
      if (base !== "/" && url.pathname === base.slice(0, -1)) {
        res.writeHead(301, { Location: `${base}${url.search}` });
        res.end();
        return;
      }
      if (!(await runMiddlewares(middlewares, req, res))) return;
      if (apiPrefixRe.test(url.pathname)) {
        proxyApi(req, res, url, { repoRoot, env, apiPrefixRe, apiPort, uiPort, lan, remote });
        return;
      }
      handleStatic(req, res, url, { base, distRoot });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: "页面服务内部错误" });
      else res.end();
    });
  });
  // 研究 / 对话 / 导入可能跑很久;不主动掐断客户端请求,由 API 与反向代理各自控制超时。
  server.requestTimeout = 0;
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  return server;
}

function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  try {
    const env = process.env;
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const host = uiListenHost(env);
    const port = envPort(env, "VRA_UI_PORT", UI_PORT);
    const base = normalizeBasePath(env.VRA_BASE_PATH);
    const server = createUiServer({ repoRoot, env });
    server.on("error", (error) => {
      console.error(`[ui] 生产静态服务启动失败:${error.message}`);
      process.exit(1);
    });
    server.listen(port, host, () => {
      console.log(`[ui] 生产静态服务已启动: http://${host}:${port}${base}`);
    });
    const shutdown = () => {
      server.close(() => process.exit(0));
      const timer = setTimeout(() => process.exit(1), 5_000);
      timer.unref();
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    process.once("SIGHUP", shutdown);
  } catch (error) {
    console.error(`[ui] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
