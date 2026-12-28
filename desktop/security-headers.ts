import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * 页面服务(Vite dev/preview、生产静态服务)的统一 Web 安全基线。
 *
 * CSP 口径:
 * - 生产页面:全部脚本来自同源打包产物(`script-src 'self'`),主题初值脚本已从 index.html
 *   内联移到 `public/theme-init.js`(同步加载,首帧主题不变),因此不需要脚本哈希或 unsafe-inline;
 * - 样式保留 `style-src 'self' 'unsafe-inline'`:React 的 style 属性与 ECharts 运行时都会写内联样式;
 * - 连接只允许同源(API 经页面服务代理);图片允许 data:/blob:(图表导出、本地预览),不加载远程图片;
 * - `frame-ancestors 'none'` + `X-Frame-Options: DENY` 禁止被嵌入,`base-uri 'self'` / `object-src 'none'` /
 *   `form-action 'self'` 收窄跳转与插件入口。
 */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * 开发服务器(Vite dev + HMR)专用:CSS 通过 style 注入、React Refresh 会注入内联预置脚本、
 * HMR 走同源 WebSocket;因此只放宽 script/style/connect,其余边界与生产一致。
 * preview 与生产静态服务仍用严格 APP_CSP。
 */
export const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "media-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()";

export const HSTS_VALUE = "max-age=31536000; includeSubDomains";

/** 不含 CSP 的通用安全头(HTML 与非 HTML 都可带) */
export const BASE_SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": PERMISSIONS_POLICY,
} as const;

/**
 * 这次响应是否走 HTTPS。只信代理给的协议标记或显式开关;本地明文 HTTP 开发不发 HSTS,
 * 否则浏览器会把 127.0.0.1 / 内网地址的 http 记住成只能 https,开发机直接打不开。
 */
export function requestIsHttps(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  if (/(?:^|[;,\s])proto="?https"?(?:[;,\s]|$)/i.test(String(req.headers.forwarded ?? ""))) return true;
  if (String(req.headers["x-forwarded-ssl"] ?? "").toLowerCase() === "on") return true;
  if (String(env.VRA_HSTS ?? "").trim() === "1") return true;
  return /^https:\/\//i.test(String(env.VRA_PUBLIC_URL ?? ""));
}

export function securityHeaders(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
  csp: string | null = null,
): Record<string, string> {
  const headers: Record<string, string> = { ...BASE_SECURITY_HEADERS };
  if (csp) headers["Content-Security-Policy"] = csp;
  if (requestIsHttps(req, env)) headers["Strict-Transport-Security"] = HSTS_VALUE;
  return headers;
}

/** 把安全头写到响应上(调用方已写出的头不会被覆盖;writeHead 显式给出的同名头优先) */
export function applySecurityHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  env: NodeJS.ProcessEnv = process.env,
  csp: string | null = null,
): void {
  for (const [name, value] of Object.entries(securityHeaders(req, env, csp))) {
    res.setHeader(name, value);
  }
}
