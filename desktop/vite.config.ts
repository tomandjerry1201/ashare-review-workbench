import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";
import { apiTokenPath } from "./vite-token";
import { lanLoginMiddlewares } from "./lan-auth";
import { createLanOriginGuard } from "./lan-origin-guard";
import { remoteAccessMiddlewares } from "./remote-access";
import { APP_CSP, DEV_CSP, applySecurityHeaders } from "./security-headers.ts";
import { API_PORT, UI_PORT } from "./src/verticals/finance/lib/brand";
import { basePathFromEnv } from "../orchestrator/src/base_path.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
// 页面挂载路径:默认 `/`;nginx 子路径反代时用 VRA_BASE_PATH=/a/。
const basePath = basePathFromEnv(process.env);
// 上游 #34：仅用户显式开启时监听所有网卡；局域网/反代模式另加单用户登录门(lan-auth.ts)。
// VRA_LAN=1 默认监听所有网卡;nginx 只转发本机回环时可用 VRA_LAN_HOST=127.0.0.1 收回到回环。
const lan = process.env.VRA_LAN === "1";
const lanHost = (process.env.VRA_LAN_HOST ?? "").trim() || "0.0.0.0";
// 远程访问模式(scripts/start --remote，给云端 Agent 部署后发链接给使用者)：先打包，再由 vite preview 对外，
// 每个请求都要过访问口令(见 remote-access.ts)。不把开发服务器直接暴露到公网。
const remote = process.env.VRA_REMOTE === "1";
const remoteGate = remote ? remoteAccessMiddlewares(process.env.VRA_ACCESS_TOKEN, { publicUrl: process.env.VRA_PUBLIC_URL || null }) : [];
const lanGate = lan && !remote ? lanLoginMiddlewares({ repoRoot, env: process.env }) : [];
const devGate = remote ? remoteGate : lanGate;

/** 启动器选好的端口经环境变量传进来（见 orchestrator/src/startup_ports.ts）；没给就用 brand 里的默认端口 */
function envPort(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || n < 1 || n > 65535) throw new Error(`${name} 要填 1–65535 之间的整数，现在是「${raw}」`);
  return n;
}
const uiPort = envPort("VRA_UI_PORT", UI_PORT);
const apiPort = envPort("VRA_API_PORT", API_PORT);

/**
 * 开发期鉴权:**Bearer token 只留在 Vite 进程里,不进浏览器**。
 * 前端一律打 `/api/*`(同源、无凭据),由这里补 Authorization 头转发到本机编排器 API。
 * 🔴 每次请求都重读 token 文件 —— API 重启会换 token(api.ts:resolveToken),
 *    缓存住就会在"看着还开着"的情况下整站 401,而且要重启前端才好,极难排查。
 *    文件是本机几十字节,重读的代价可以忽略。
 */
function apiToken(): string {
  const fromEnv = process.env.VRA_API_TOKEN;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  const file = apiTokenPath(repoRoot);
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 16) return t;
  } catch {
    /* 缺失时不补头,后端会以 401 明确拒绝,好过在这里静默放行 */
  }
  return "";
}

const apiPrefix = `${basePath}api`;
const apiPrefixRe = new RegExp(`^${apiPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|$)`);
const apiProxy: Record<string, ProxyOptions> = {
  [apiPrefix]: {
    target: `http://127.0.0.1:${apiPort}`,
    changeOrigin: false,
    rewrite: (p) => p.replace(apiPrefixRe, "") || "/",
    configure(proxy) {
      proxy.on("proxyReq", (proxyReq) => {
        // LAN / 远程请求已经通过前置同源检查，此处才归一化为后端认可的回环 Origin。
        if (lan || remote) proxyReq.setHeader("origin", `http://127.0.0.1:${uiPort}`);
        // 访问 cookie 只给页面服务器看，不往后端带。
        if (remote) proxyReq.removeHeader("cookie");
        const token = apiToken();
        if (token) proxyReq.setHeader("Authorization", `Bearer ${token}`);
        // 后端 crossSiteReject 只接受本机 Origin;浏览器带的是 127.0.0.1:<页面端口>,本机、放行。
      });
      proxy.on("error", (err, _req, res) => {
        // 默认错误页是一段 HTML,前端 res.json() 会炸在"Unexpected token <",把真正原因埋掉
        const msg = /ECONNREFUSED/.test(String(err))
          ? "本机服务没有启动或已经关闭。请按页面提示重新启动。"
          : `代理失败:${err.message}`;
        if ("writeHead" in res && !res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "api_unreachable", message: msg }));
        }
      });
    },
  },
};

export default defineConfig({
  plugins: [{
    name: "vra-security-headers",
    // 放在最前面:静态资源、鉴权拒绝页、代理错误响应都先带上安全头。
    // dev 用放宽的 DEV_CSP(Vite HMR 需要),preview 用与生产静态服务一致的严格 APP_CSP。
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        applySecurityHeaders(req, res, process.env, DEV_CSP);
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        applySecurityHeaders(req, res, process.env, APP_CSP);
        next();
      });
    },
    // index.html 里用根绝对路径引用 public/theme-init.js;子路径部署(VRA_BASE_PATH=/a/)时补上 base。
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return html.replace(/(<script\b[^>]*\bsrc=)"\/theme-init\.js"/, `$1"${basePath}theme-init.js"`);
      },
    },
  }, react(), {
    name: "vra-remote-access",
    // 直接在钩子里 use 的中间件排在 Vite 自己的静态文件与代理之前：没过口令什么都拿不到。
    configurePreviewServer(server) { for (const m of remoteGate) server.middlewares.use(m); },
    configureServer(server) { for (const m of devGate) server.middlewares.use(m); },
  }, {
    name: "vra-lan-origin-guard",
    configureServer(server) {
      if (!lan) return;
      // 在 Vite 代理（自动附加后端 token）之前拒绝跨站浏览器请求。
      // 不能无条件改 Origin：非安全 HTTP 上浏览器可能不发送 Sec-Fetch-Site。
      server.middlewares.use(createLanOriginGuard(() => server.config.server.https ? "https" : "http"));
    },
  }],
  // 🔴 `@` 指向**垂类包**而不是 src:上游 UI 里写的是 `@/components`、`@/lib`、`@/data`,
  //    我们把它整套放进 verticals/finance/,别名这么指,上游代码一行都不用改。
  resolve: { alias: { "@": path.resolve(here, "src/verticals/finance") } },
  base: basePath,
  server: {
    // 🔴 必须写死 IPv4:默认 localhost 在本机解析成 [::1],而后端绑的是 127.0.0.1,对不上会 502
    host: lan ? lanHost : "127.0.0.1",
    port: uiPort,
    // 端口由启动器先选好（默认见 brand，被占时它换好再传进来），打开的就是这个地址；
    // 这里被占用时必须明确失败，不能静默漂到下一个端口让用户看到旧页面。
    strictPort: true,
    proxy: apiProxy,
  },
  // 远程访问模式(startup.ts 先 vite build 再 vite preview)和打包好的页面(--prebuilt / 免安装包)用。
  preview: {
    host: remote ? "0.0.0.0" : "127.0.0.1",
    port: uiPort,
    strictPort: true,
    // 云平台分配的公网域名事先不知道；放行任意 Host，靠上面的访问口令把门(没口令连页面都拿不到)。
    allowedHosts: remote ? true : [],
    proxy: apiProxy,
  },
});
