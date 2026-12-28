import type { Middleware } from "./remote-access.ts";
import { BASE_SECURITY_HEADERS } from "./security-headers.ts";

const REJECT_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  ...BASE_SECURITY_HEADERS,
} as const;

/**
 * 局域网 / 反代模式的跨站请求前置拦截(在 API 代理之前执行)。
 *
 * 与 Vite config 里的 vra-lan-origin-guard 同一套规则:浏览器给了 Fetch Metadata 就按它判
 * (同源 / 直接输入放行,跨站拒);没给才比 Origin 与 Host / X-Forwarded-Host。
 * 经 nginx 反代时外面是 https(X-Forwarded-Proto),浏览器 Origin 也是 https,不能按本地 http 比。
 */
export function createLanOriginGuard(defaultProto: () => "http" | "https" = () => "http"): Middleware {
  const key = (u: URL) => `${u.protocol}//${u.hostname.toLowerCase()}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  return (req, res, next) => {
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined) {
      if (site !== "same-origin" && site !== "none") {
        res.writeHead(403, REJECT_HEADERS);
        res.end(JSON.stringify({ error: "forbidden_origin", message: "请从工作台自身页面发起请求。" }));
        return;
      }
      next();
      return;
    }
    if (origin !== undefined) {
      const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() || defaultProto();
      let ok = false;
      try {
        const own = new URL(`${proto}://${req.headers.host ?? ""}`);
        const o = new URL(origin);
        ok = o.pathname === "/" && !o.search && !o.hash && !o.username && !o.password && key(o) === key(own);
      } catch {
        ok = false;
      }
      if (!ok) {
        res.writeHead(403, REJECT_HEADERS);
        res.end(JSON.stringify({ error: "forbidden_origin", message: "请从工作台自身页面发起请求。" }));
        return;
      }
    }
    next();
  };
}
