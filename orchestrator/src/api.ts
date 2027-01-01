#!/usr/bin/env node
/**
 * 薄 HTTP API(Phase 1 M3):默认只绑 127.0.0.1(非回环地址绑定需显式 VRA_API_TOKEN 且关闭 cookie 登录,见 isLoopbackHost);**每个请求都要鉴权**:Bearer token(VRA_API_TOKEN 或自动生成写入 .local/api.token)对所有路由有效,
 * 回环下 /login?token= 换来的 cookie 只放行 COOKIE_GET_ROUTES 白名单里的只读 GET;拒绝非本机 Origin / 跨站 / 非 JSON POST(防浏览器 CSRF);同一 service 层;返回只含相对路径,错误脱敏。
 * 用法:node orchestrator/src/api.ts [--port <API_PORT,见 brand.ts>] [--host 127.0.0.1]
 * 路由:GET /endpoints[?layer=&market=&q=]  POST /fetch {endpoint, symbol?, args?, session?}  POST /research {symbol, market?, stages?, endpoints?, knowledge?}
 *      GET /runs  GET /runs/:id/status|manifest|report|evidence[?field=&q=]|viewer  GET /knowledge/:market/:symbol  GET /health
 * 薄 UI(M4):GET /login?token=<token> 用 token 换 HttpOnly+SameSite=Strict Cookie 并跳 /ui;GET /ui(运行列表)/ GET /ui/runs/:id(报告 + 查看器链接)。
 *      Cookie 只对白名单只读 GET 有效(COOKIE_GET_ROUTES:/ui、/ui/runs/:id、/runs、/runs/:id/viewer|report|status);其余 GET 与所有 POST 只认 Bearer(防 CSRF);所有响应带 SECURITY_HEADERS。
 */
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { productVersion } from "./version.ts";
import http from "node:http";
import { abortAllInFlightFetches, cancelResearch, confirmChatResearch, inFlightFetchCount } from "./service.ts";
import path from "node:path";

import crypto from "node:crypto";

import { IMPORT_MAX_TOTAL_BYTES, ServiceError, auditCheckHead, auditRegister, auditVerify, chatSend, compareRuns, llmProbe, translateHeadlines, evidenceAlerts, guidedToolTurn, listTools, runToolRequest, fetchEndpoint, ingestFiles, debateAdvance, debateStart, ledgerKinds, ledgerLabels, ledgerList, localAgents, productInfo, ledgerRemove, ledgerSnapshot, ledgerUpsert, assertGenericLedgerWrite, pageQuery, getEvidence, credentialStatus, setCodeBuddyLocation, setCredential, testCredential, getReport, knowledgeRecall, listEndpoints, listRuns, readRunFile, redact, reportDelete, reportDownload, reportPreview, reportUpload, reportsList, researchStatus, safePath, serviceContext, deleteRun, startResearch, thermoSeries, type ServiceContext } from "./service.ts";
import { REPORT_MAX_BYTES } from "./report_library.ts";
import { NOTE_ASSET_MAX_BYTES, NoteAssetError, addNoteAsset, getNoteAsset, removeNoteAsset } from "./note_assets.ts";
import { savedCredential } from "./saved_credentials.ts";
import { NOFOLLOW_FLAG, restrictPrivateFile } from "./fsutil.ts";
import { resumeUnifiedTask, runUnifiedTask } from "./task_service.ts";
import { deepTargetResolverFor } from "./deep_target_registry.ts";
import { notifyAction, notifyOverview, schedulerStatus, startScheduler } from "./notify.ts";
import { runView, runViewAction } from "./views.ts";
import { abortAllFetchProcesses, activeFetchProcessCount, queuedFetchProcessCount, waitForFetchProcesses } from "./fetch_process.ts";
import { closeAllDbs } from "./db.ts";
import { logEvent, recordFetchProcessAborted, recordHttpRequest, redactQuery, renderMetrics, resolveRequestId, safeLogPath, slowRequestThresholdMs } from "./observability.ts";
import { collectReadiness, type HistoryReadiness } from "./readiness.ts";
import { createGracefulShutdown, getShutdownHook, shutdownGraceMs } from "./shutdown.ts";


// **composition root**:插件在入口注册,Core 模块一律不 import 它
// (Core 消费者靠副作用 import 硬接某个包,换垂类时靠入口 import 恢复不了 —— ESM 会缓存)。
import "./finance/register_tasks.ts";
import { VIEWER_CSP } from "./viewer.ts";
import { cleanupLocalAgentsOnShutdown, loadSavedAgentPaths, setParentShutdownDelegate } from "./local_agent_runtime.ts";
import { updateAction, updateStatus } from "./update_check.ts";
import { API_COOKIE, API_PORT, PRODUCT_NAME } from "./brand.ts";
import { appendVary, gzipJsonIfAccepted, isJsonContentType } from "./http_gzip.ts";
const MAX_BODY = 256 * 1024;
/** 读取请求体的总时限（毫秒，含慢连接逐字节拖拽）；可用 VRA_BODY_TIMEOUT_MS 覆盖。 */
export const DEFAULT_BODY_TIMEOUT_MS = 30_000;
/** 整个 HTTP 请求接收时限（毫秒）；可用 VRA_REQUEST_TIMEOUT_MS 覆盖。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** 大请求体上传（/import、/reports）允许同时在处理的请求数；可用 VRA_MAX_CONCURRENT_UPLOADS 覆盖。 */
export const DEFAULT_MAX_CONCURRENT_UPLOADS = 1;
/** 响应分块发送阈值：超过后按块写入并在背压时等待 drain，避免整份响应再复制一份 Buffer。 */
const SEND_CHUNK_BYTES = 64 * 1024;
const SEND_CHUNK_CHARS = 32 * 1024;

function readEnvInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

const RESPONSE_ERROR_CODE = Symbol("vra.responseErrorCode");
const RETRYABLE_SERVICE_CODES = new Set([
  "spawn_failed", "bad_envelope", "cancelled", "run_in_progress", "timeout", "circuit_open",
  "history_locked", "history_maintenance", "history_unavailable", "history_timeout",
  "notify_busy", "chat_busy", "chat_capacity", "agent_busy",
]);

export function isRetryableServiceErrorCode(code: string): boolean {
  return RETRYABLE_SERVICE_CODES.has(code);
}

function waitForResponseDrain(res: http.ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      res.removeListener("drain", finish);
      res.removeListener("close", finish);
      res.removeListener("error", finish);
      resolve();
    };
    res.once("drain", finish);
    res.once("close", finish);
    res.once("error", finish);
  });
}

async function streamResponseBody(res: http.ServerResponse, data: string): Promise<void> {
  try {
    let offset = 0;
    while (offset < data.length) {
      if (res.destroyed || res.writableEnded) return;
      const next = Math.min(data.length, offset + SEND_CHUNK_CHARS);
      const ok = res.write(data.slice(offset, next));
      offset = next;
      if (!ok) await waitForResponseDrain(res);
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch {
    try { res.destroy(); } catch { /* ignore */ }
  }
}

function send(
  res: http.ServerResponse,
  code: number,
  body: unknown,
  type = "application/json; charset=utf-8",
  htmlCsp = HTML_CSP,
): void | Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  if (code >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
    const err = (body as { error?: unknown }).error;
    if (typeof err === "string" && err.length > 0 && err.length <= 64) {
      (res as http.ServerResponse & { [RESPONSE_ERROR_CODE]?: string })[RESPONSE_ERROR_CODE] = err;
    }
  }
  const data = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
  const length = Buffer.byteLength(data);
  const csp: Record<string, string> = type.startsWith("text/html") ? { "Content-Security-Policy": htmlCsp } : {};
  const headers: Record<string, string | number> = { "Content-Type": type, ...SECURITY_HEADERS, ...csp };
  // 普通 JSON 响应按 Accept-Encoding 压缩;SSE / 非 JSON / 小响应保持原样。
  if (isJsonContentType(type)) {
    headers.Vary = appendVary(res.getHeader("Vary"), "Accept-Encoding");
    const accept = res.req?.headers["accept-encoding"];
    return gzipJsonIfAccepted(data, type, accept).then((gz) => {
      if (res.destroyed || res.writableEnded) return;
      if (!gz) return writePlainBody(res, code, headers, data, length);
      res.writeHead(code, { ...headers, "Content-Encoding": "gzip", "Content-Length": gz.length });
      res.end(gz);
    }).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      writePlainBody(res, code, headers, data, length);
    });
  }
  res.writeHead(code, { ...headers, "Content-Length": length });
  // 小响应一次写完；大响应分块写并尊重背压，避免 JSON 字符串之外再整份复制成 Buffer。
  if (length <= SEND_CHUNK_BYTES) {
    res.end(data);
    return;
  }
  return streamResponseBody(res, data);
}

function writePlainBody(
  res: http.ServerResponse,
  code: number,
  headers: Record<string, string | number>,
  data: string,
  length: number,
): void | Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(code, { ...headers, "Content-Length": length });
  if (length <= SEND_CHUNK_BYTES) {
    res.end(data);
    return;
  }
  return streamResponseBody(res, data);
}

/** 附件响应:禁脚本 / 表单 / 可执行网页环境(HTML / SVG 本身在上传时已被拒绝) */
const ASSET_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox";

function sendFile(
  res: http.ServerResponse,
  file: string,
  name: string,
  type: string,
  opts: { disposition?: "inline" | "attachment"; headers?: Record<string, string> } = {},
): void {
  // 校验和打开必须落在同一个文件描述符上；若在 lstat 与读取之间把文件换成符号链接，
  // 仅靠路径检查仍可能把资料库之外的文件下载出去。
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("download target is not a regular file");
    const disposition = opts.disposition ?? "attachment";
    // RFC 5987:原文件名按 UTF-8 百分号编码,不放进 ASCII filename 参数
    const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": stat.size,
      "Content-Disposition": `${disposition}; filename*=UTF-8''${encoded}`,
      ...SECURITY_HEADERS,
      ...(opts.headers ?? {}),
    });
    const stream = fs.createReadStream(file, { fd, autoClose: true });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

/** 把附件层的受控错误翻译成 HTTP 层错误(既有 ServiceError 保持 400 契约) */
async function withNoteAsset<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof NoteAssetError) throw new ServiceError(e.code, e.message);
    throw e;
  }
}

function reportMime(ext: string): string {
  if (ext === "PDF") return "application/pdf";
  if (ext === "DOCX") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (ext === "CSV") return "text/csv; charset=utf-8";
  return "text/plain; charset=utf-8";
}

/**
 * 所有响应统一带:不缓存、不发 Referer(登录 URL 含 token)、禁止 MIME 嗅探、禁止被嵌入、
 * 最小化浏览器权限。与 `desktop/security-headers.ts` 的基线保持一致(API 是 Core,不 import desktop)。
 */
const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()",
} as const;
const HSTS_HEADER = "max-age=31536000; includeSubDomains";

/** 只有经 HTTPS 代理(X-Forwarded-Proto: https 等)或显式开启 VRA_HSTS=1 才发 HSTS;本机明文 HTTP 不发 */
function apiRequestIsHttps(req: http.IncomingMessage): boolean {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  if (/(?:^|[;,\s])proto="?https"?(?:[;,\s]|$)/i.test(String(req.headers.forwarded ?? ""))) return true;
  if (String(req.headers["x-forwarded-ssl"] ?? "").toLowerCase() === "on") return true;
  return String(process.env.VRA_HSTS ?? "").trim() === "1";
}

/**
 * HTML 响应额外的 CSP。
 * 🔴 `viewer.html` 是**运行产物**,内容来自生成链;它以 text/html 在 API 这个源上渲染,
 *    一旦里面混进 `<script>`,脚本就在"已认证的源"里跑 —— 可以用 cookie 拉别的运行报告再发出去。
 *    普通 HTML 禁止脚本；viewer 路由另用源码内固定脚本的哈希白名单，仍保持隔离源与禁止联网。
 */
const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox";

/**
 * /ui 与 /ui/runs/:id 是本服务自己拼的页面(运行 ID、报告正文都先转义),不带脚本,只靠普通链接互相跳转。
 * 纯 `sandbox` 会把页面变成不透明来源:点页面里的链接时浏览器把请求当成跨站
 * (Sec-Fetch-Site: cross-site 被拒成 403;SameSite=Strict 的 cookie 也不带,成 401)(#27)。
 * 这两页加 allow-same-origin 让同源链接照常带 cookie;仍不许脚本(没有 allow-scripts、没有 script-src)、表单和外部资源。
 */
const UI_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin";

/** Cookie 只对这些只读 GET 路由有效(白名单,而不是"任何 GET");其余路由只认 Bearer */
export const COOKIE_GET_ROUTES: readonly RegExp[] = [/^\/ui$/, /^\/ui\/runs\/[^/]+$/, /^\/runs$/, /^\/runs\/[^/]+\/(viewer|report|status)$/];

/**
 * 读取 JSON 请求体；`max` 只对明确需要大体积的路由放宽(导入要带 base64 文件);其余一律用默认 256KB。
 *
 * 安全边界：
 * - 按**字节**计上限（`chunk.length`），不是按字符数；UTF-8 解码用 `StringDecoder` 避免 chunk 边界切坏字符，
 *   也避免先攒 Buffer 再 `Buffer.concat` 造成整份复制。
 * - 整个请求体有总时限（默认 30s，`VRA_BODY_TIMEOUT_MS` / 服务端选项可配），慢连接不会无限占住处理槽。
 * - 超限/超时后立刻停止接收并暂停流；由响应侧带 `Connection: close`、写完响应后销毁请求（见 closeConnectionAfterResponse）。
 */
function readBodyImpl(
  req: http.IncomingMessage,
  max = MAX_BODY,
  timeoutMs = DEFAULT_BODY_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let bytes = 0;
    let text = "";
    const decoder = new StringDecoder("utf8");

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("aborted", onAborted);
      req.removeListener("close", onClose);
    };
    const finishError = (error: unknown, pause = false): void => {
      if (settled) return;
      settled = true;
      cleanup();
      text = "";
      if (pause) {
        try { req.pause(); } catch { /* ignore */ }
      }
      reject(error);
    };
    const finishOk = (value: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      cleanup();
      text = "";
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > max) {
        finishError(new ServiceError("body_too_large", "请求体过大"), true);
        return;
      }
      text += decoder.write(chunk);
    };
    const onEnd = (): void => {
      if (settled) return;
      text += decoder.end();
      const raw = text.trim();
      if (!raw) {
        finishOk({});
        return;
      }
      try {
        const value: unknown = JSON.parse(raw);
        finishOk(value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
      } catch {
        finishError(new ServiceError("bad_json", "请求体不是合法 JSON"));
      }
    };
    const onAborted = (): void => finishError(new ServiceError("request_aborted", "请求已中断"), true);
    const onClose = (): void => {
      if (!settled && !req.readableEnded) finishError(new ServiceError("request_aborted", "请求已中断"), true);
    };
    const onError = (error: Error): void => finishError(error, true);

    req.on("error", onError);
    if (req.destroyed || req.aborted) {
      finishError(new ServiceError("request_aborted", "请求已中断"), true);
      return;
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onAborted);
    req.on("close", onClose);

    const declared = req.headers["content-length"];
    if (declared !== undefined) {
      const rawDeclared = Array.isArray(declared) ? declared[0] : declared;
      const declaredBytes = Number(rawDeclared);
      if (Number.isFinite(declaredBytes) && declaredBytes > max) {
        finishError(new ServiceError("body_too_large", "请求体过大"), true);
        return;
      }
    }
    timer = setTimeout(() => {
      finishError(new ServiceError("body_timeout", `读取请求体超时（${timeoutMs}ms）`), true);
    }, timeoutMs);
    timer.unref?.();
  });
}

/** 对 413/408/429 这类中途拒绝的请求：停止读取，响应带 Connection: close，响应写完后销毁请求/连接，避免慢连接长期占用。 */
function closeConnectionAfterResponse(req: http.IncomingMessage, res: http.ServerResponse): void {
  res.setHeader("Connection", "close");
  try { req.pause(); } catch { /* ignore */ }
  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    res.removeListener("finish", destroy);
    res.removeListener("close", destroy);
    try { if (!req.destroyed) req.destroy(); } catch { /* ignore */ }
  };
  if (res.writableFinished || res.destroyed) destroy();
  else {
    res.once("finish", destroy);
    res.once("close", destroy);
  }
}

/** 浏览器跨站防护:带 Origin 的请求只接受本机来源;POST 必须是 application/json(浏览器表单 / text/plain 的无预检请求一律拒绝) */
function crossSiteReject(req: http.IncomingMessage): { code: number; error: string } | null {
  const origin = req.headers.origin;
  if (origin !== undefined && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(origin))) return { code: 403, error: "forbidden_origin" };
  const sfs = req.headers["sec-fetch-site"];
  if (sfs && sfs !== "same-origin" && sfs !== "none") return { code: 403, error: "forbidden_cross_site" };
  if (req.method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return { code: 415, error: "content_type_must_be_json" };
  return null;
}

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const UI_CSS = "body{font-family:-apple-system,'PingFang SC',sans-serif;margin:0;background:#f6f7f9;color:#1f2328}header{background:#1f2d3d;color:#fff;padding:14px 20px}main{padding:16px 20px}table{border-collapse:collapse;background:#fff;font-size:14px}th,td{border:1px solid #e2e8f0;padding:6px 10px;text-align:left}th{background:#eef2f7}a{color:#1d4ed8}pre{background:#fff;border:1px solid #e2e8f0;padding:12px;white-space:pre-wrap;font-size:13px}.tag{padding:1px 6px;border-radius:4px;background:#e2e8f0}.complete{background:#d1fae5}.failed{background:#fee2e2}.incomplete,.stale{background:#fef3c7}";

function cookieToken(req: http.IncomingMessage): string | null {
  const m = new RegExp(`(?:^|;\\s*)${API_COOKIE}=([A-Za-z0-9_-]+)`).exec(req.headers.cookie ?? "");
  return m ? m[1] : null;
}

function uiIndex(ctx: ServiceContext): string {
  const rows = listRuns(ctx, 200).map((r) => `<tr><td><a href="/ui/runs/${esc(r.run_id)}">${esc(r.run_id)}</a></td><td>${esc(r.symbol)}</td><td><span class="tag ${esc(r.status)}">${esc(r.status)}</span></td><td>${esc(r.started_at)}</td><td>${esc(r.finished_at)}</td><td><a href="/runs/${esc(r.run_id)}/viewer">查看器</a></td></tr>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${PRODUCT_NAME} · 运行列表</title><style>${UI_CSS}</style></head><body><header><h1>${PRODUCT_NAME} · 运行列表</h1><div>本机只读页面,只列出运行记录。</div></header><main><table><thead><tr><th>run_id</th><th>主体</th><th>状态</th><th>开始</th><th>结束</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">(尚无运行;用 node orchestrator/src/run.ts 跑一次)</td></tr>'}</tbody></table></main></body></html>`;
}

function uiRun(ctx: ServiceContext, id: string): string | null {
  const st = researchStatus(ctx, id);
  if (!st.exists) return null;
  const rep = getReport(ctx, id);
  const reportText = rep.report ?? (rep.availability === "unvalidated" ? "报告尚未通过最终校验，正文暂不可用。本地草稿保留供排查。" : "这次运行尚无报告文件。");
  const stages = st.stages.map((s) => `<li>${esc(s.stage)} <span class="tag ${esc(s.status)}">${esc(s.status)}</span> × ${s.attempts}</li>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${PRODUCT_NAME} · ${esc(id)}</title><style>${UI_CSS}</style></head><body><header><h1>${esc(st.run_id)} · <span class="tag ${esc(st.status)}">${esc(st.status)}</span></h1><div><a style="color:#9cf" href="/ui">← 运行列表</a> · 证据 ${st.evidence_count ?? "-"} · 计算 ${st.calculation_count ?? "-"} · ${st.viewer && rep.availability === "ready" ? `<a style="color:#9cf" href="/runs/${esc(id)}/viewer">打开证据查看器</a>` : "查看器尚不可用"}</div></header><main><h2>阶段</h2><ul>${stages}</ul><h2>report.md</h2><pre>${esc(reportText)}</pre></main></body></html>`;
}

/** 把浏览器主动停止 / 连接中断变成模型调用的 AbortSignal，避免页面停了后台仍继续计费。 */
async function withRequestAbort<T>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  run: (signal: AbortSignal) => Promise<T>,
  registry?: Set<AbortController>,
): Promise<T> {
  const ac = new AbortController();
  if (registry) registry.add(ac);
  const abort = () => ac.abort();
  const responseClosed = () => { if (!res.writableEnded) abort(); };
  req.once("aborted", abort);
  res.once("close", responseClosed);
  try {
    if (req.aborted) ac.abort();
    return await run(ac.signal);
  } finally {
    if (registry) registry.delete(ac);
    req.removeListener("aborted", abort);
    res.removeListener("close", responseClosed);
  }
}

/** 优雅退出时中止本 API 实例里所有带 AbortSignal 的在途请求,返回中止数量。 */
export function abortApiRequests(server: http.Server): number {
  const set = serverRequestAborts.get(server);
  if (!set) return 0;
  const controllers = [...set];
  for (const ac of controllers) {
    try { ac.abort(); } catch { /* ignore */ }
  }
  return controllers.length;
}

export function activeApiRequestCount(server: http.Server): number {
  return serverRequestAborts.get(server)?.size ?? 0;
}

const serverRequestAborts = new WeakMap<http.Server, Set<AbortController>>();

export interface ApiServerOptions {
  token: string;
  cookieLogin?: boolean;
  /** 读取请求体的总时限（毫秒），默认 VRA_BODY_TIMEOUT_MS 或 30s。 */
  bodyTimeoutMs?: number;
  /** 大请求体上传并发上限，默认 VRA_MAX_CONCURRENT_UPLOADS 或 1。 */
  maxConcurrentUploads?: number;
  /** 单请求接收时限（毫秒），默认 VRA_REQUEST_TIMEOUT_MS 或 max(bodyTimeout+5s, 60s)。 */
  requestTimeoutMs?: number;
}

export function createApiServer(ctx: ServiceContext, opts: ApiServerOptions): http.Server {
  if (!opts.token || opts.token.length < 16) throw new Error("API token 必须 ≥ 16 字符(默认随机生成并写入 .local/api.token)");
  const cookieLogin = opts.cookieLogin !== false;  // 非本机绑定(明文 HTTP)时由 main 关闭:cookie 会被网络观察者截获
  const bodyTimeoutMs = clampInt(
    opts.bodyTimeoutMs,
    readEnvInt(process.env, "VRA_BODY_TIMEOUT_MS", DEFAULT_BODY_TIMEOUT_MS, 10, 600_000),
    10,
    600_000,
  );
  const maxConcurrentUploads = clampInt(
    opts.maxConcurrentUploads,
    readEnvInt(process.env, "VRA_MAX_CONCURRENT_UPLOADS", DEFAULT_MAX_CONCURRENT_UPLOADS, 1, 16),
    1,
    16,
  );
  const requestTimeoutMs = clampInt(
    opts.requestTimeoutMs,
    readEnvInt(
      process.env,
      "VRA_REQUEST_TIMEOUT_MS",
      Math.max(bodyTimeoutMs + 5_000, DEFAULT_REQUEST_TIMEOUT_MS),
      50,
      3_600_000,
    ),
    50,
    3_600_000,
  );
  const readBody = (req: http.IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> =>
    readBodyImpl(req, max, bodyTimeoutMs);
  let activeUploads = 0;
  const withUploadSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeUploads >= maxConcurrentUploads) {
      throw new ServiceError("upload_busy", "已有上传请求在处理，请稍后再试");
    }
    activeUploads += 1;
    try {
      return await fn();
    } finally {
      activeUploads = Math.max(0, activeUploads - 1);
    }
  };
  const activeAborts = new Set<AbortController>();
  const withAbort = <T>(req: http.IncomingMessage, res: http.ServerResponse, run: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    withRequestAbort(req, res, run, activeAborts);
  const server = http.createServer(async (req, res) => {
    const startedAt = performance.now();
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    res.setHeader("X-Request-Id", requestId);
    let logPath = safeLogPath(String(req.url ?? "/").split("?")[0] ?? "/");
    let logQuery = redactQuery(String(req.url ?? "").split("?")[1] ?? "");
    let finalized = false;
    const finalize = (): void => {
      if (finalized) return;
      finalized = true;
      const durationMs = Math.max(0, performance.now() - startedAt);
      const status = res.headersSent ? res.statusCode : 0;
      const errorCode = (res as http.ServerResponse & { [RESPONSE_ERROR_CODE]?: string })[RESPONSE_ERROR_CODE];
      const method = String(req.method ?? "UNKNOWN").toUpperCase();
      const threshold = slowRequestThresholdMs(process.env);
      const slow = durationMs >= threshold;
      logEvent(slow ? "warn" : "info", "http_request", {
        request_id: requestId,
        method,
        path: logPath,
        status,
        duration_ms: Math.round(durationMs * 10) / 10,
        ...(logQuery ? { query: logQuery } : {}),
        ...(errorCode ? { error_code: errorCode } : {}),
        slow,
        ...(slow ? { slow_threshold_ms: threshold } : {}),
      });
      if (slow) {
        logEvent("warn", "slow_request", {
          request_id: requestId,
          method,
          path: logPath,
          status,
          duration_ms: Math.round(durationMs * 10) / 10,
          threshold_ms: threshold,
        });
      }
      recordHttpRequest(method, status, durationMs);
    };
    res.once("finish", finalize);
    res.once("close", finalize);
    try {
      // 先给每个响应带上统一安全头(含错误 / 重定向);writeHead 里同名头显式覆盖,不会互相冲突。
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
      if (apiRequestIsHttps(req)) res.setHeader("Strict-Transport-Security", HSTS_HEADER);
      const url = new URL(req.url ?? "/", "http://localhost");
      logPath = safeLogPath(url.pathname);
      logQuery = redactQuery(url.search);
      const cs = crossSiteReject(req);
      if (cs) return send(res, cs.code, { error: cs.error });
      // 鉴权:Bearer 对所有路由有效;Cookie(由 /login 用 token 换取)只对 COOKIE_GET_ROUTES 白名单里的只读 GET 有效(POST / 其它 GET 仍只认 Bearer,防 CSRF)
      const bearerOk = (req.headers.authorization ?? "") === `Bearer ${opts.token}`;
      if (req.method === "GET" && url.pathname === "/login") {
        if (!cookieLogin) return send(res, 404, { error: "cookie login disabled (non-loopback bind)" });
        if (url.searchParams.get("token") !== opts.token) return send(res, 401, { error: "unauthorized" });
        res.writeHead(302, { "Set-Cookie": `${API_COOKIE}=${opts.token}; HttpOnly; SameSite=Strict; Path=/`, Location: "/ui", ...SECURITY_HEADERS });
        return res.end();
      }
      const cookieOk = cookieLogin && req.method === "GET" && COOKIE_GET_ROUTES.some((re) => re.test(url.pathname)) && cookieToken(req) === opts.token;
      if (!bearerOk && !cookieOk) return send(res, 401, { error: "unauthorized" });
      if (req.method === "GET" && url.pathname === "/ui") return send(res, 200, uiIndex(ctx), "text/html; charset=utf-8", UI_CSP);
      if (req.method === "GET" && /^\/ui\/runs\/[^/]+$/.test(url.pathname)) { const t = uiRun(ctx, decodeURIComponent(url.pathname.split("/")[3])); return t === null ? send(res, 404, { error: "no such run" }) : send(res, 200, t, "text/html; charset=utf-8", UI_CSP); }
      const parts = url.pathname.split("/").filter(Boolean);
      const q = Object.fromEntries(url.searchParams.entries());
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, version: productVersion() });
      if (req.method === "GET" && url.pathname === "/health/ready") {
        const result = await buildReadiness(ctx);
        return send(res, result.status === "not_ready" ? 503 : 200, result);
      }
      if (req.method === "GET" && url.pathname === "/metrics") {
        const body = renderMetrics({
          fetch_processes_active: activeFetchProcessCount(),
          fetch_processes_queued: queuedFetchProcessCount(),
          fetch_inflight: inFlightFetchCount(),
          scheduler_running: schedulerStatus().running ? 1 : 0,
        });
        return send(res, 200, body, "text/plain; version=0.0.4; charset=utf-8");
      }
      // 设置页要看的有效配置。**只读** —— 不提供任何写入密钥的入口(见 service.productInfo)
      if (req.method === "GET" && url.pathname === "/product") return send(res, 200, productInfo(ctx));
      // 新版提示:GET 到点了才去 GitHub 查(每天一次,没查成隔一小时再试,5 秒超时);POST {action: disable|enable|skip|check, version?}
      if (req.method === "GET" && url.pathname === "/update") return send(res, 200, await updateStatus({ repoRoot: ctx.repoRoot, dataRoot: ctx.dataRoot }));
      if (req.method === "POST" && url.pathname === "/update") return send(res, 200, await updateAction({ repoRoot: ctx.repoRoot, dataRoot: ctx.dataRoot }, await readBody(req)));
      if (req.method === "GET" && url.pathname === "/local-agents") return send(res, 200, await localAgents(ctx, process.env, url.searchParams.get('provider') ?? undefined));
      // 设置页手动指定 WorkBuddy 位置:{"path": "D:\\Program Files\\WorkBuddy"};{"path": null} = 恢复自动检测
      if (req.method === "POST" && url.pathname === "/local-agents/codebuddy/path") {
        const b = await readBody(req);
        return send(res, 200, await setCodeBuddyLocation(ctx, Object.hasOwn(b, "path") ? b.path : undefined));
      }
      // 设置页的选填凭据(垂类声明,见 Plugin.savedCredentials):GET 只给来源和打码后的样子;POST {<字段>: 值},值为 null = 清除
      if (parts[0] === "settings" && parts.length === 2 && parts[1] && savedCredential(parts[1])) {
        if (req.method === "GET") return send(res, 200, credentialStatus(ctx, parts[1]));
        if (req.method === "POST") return send(res, 200, setCredential(ctx, parts[1], await readBody(req)));
      }
      // 设置页选填凭据的连接测试(垂类提供了 probe 才有):只验证当前生效的凭据,不改配置也不回传原文
      if (req.method === "POST" && parts[0] === "settings" && parts.length === 3 && parts[1] && parts[2] === "test" && savedCredential(parts[1])) {
        await readBody(req);
        return send(res, 200, await testCredential(ctx, parts[1]));
      }
      if (req.method === "GET" && url.pathname === "/endpoints") return send(res, 200, listEndpoints(ctx, { layer: q.layer, market: q.market, q: q.q, enabled_only: q.enabled_only === "1", for_ui: q.all !== "1" }));
      // 界面查询:页面按**名字**要一屏数据,不点名物理端点(见 service.pageQuery)
      if (req.method === "GET" && parts[0] === "page" && parts[1] && parts.length === 2) {
        const slim = q.slim === "1" || q.slim === "true";
        return await withAbort(req, res, async (signal) => send(res, 200, await pageQuery(ctx, { query: parts[1], symbol: q.symbol, refresh: q.refresh === "1", ...(q.mode ? { mode: q.mode } : {}), ...(slim ? { slim: true } : {}), signal, request_id: requestId })));
      }
      // 用户在界面上拨过某个块参数的那次查询走 POST:参数是结构化的,塞查询串会变成字符串猜类型。
      // ⚠️ 能拨哪些键由垂类的 `userArgs` 白名单说了算,这里不放宽(见 service.pickUserArgs)。
      if (req.method === "POST" && parts[0] === "page" && parts[1] && parts.length === 2) {
        return await withAbort(req, res, async (signal) => {
          const b = (await readBody(req)) as { symbol?: string; refresh?: boolean; blockArgs?: Record<string, Record<string, unknown>>; blockIds?: unknown; mode?: string; slim?: boolean };
          const blockIds = Array.isArray(b?.blockIds) ? b.blockIds.filter((x): x is string => typeof x === "string" && x.length > 0) : undefined;
          return send(res, 200, await pageQuery(ctx, { query: parts[1], symbol: b?.symbol, refresh: b?.refresh === true, blockArgs: b?.blockArgs, ...(blockIds?.length ? { blockIds } : {}), ...(b?.mode !== undefined ? { mode: b.mode } : {}), ...(b?.slim === true ? { slim: true } : {}), signal, request_id: requestId }));
        });
      }
      // 多空辩论:开一场 → 逐个阶段推进(一次一个,界面据此逐段显示)
      // 垂类自带的工具:GET 列清单 / POST 跑一个。Core **不知道**这些工具各自是干什么的。
      if (req.method === "GET" && url.pathname === "/tools") {
        return send(res, 200, { tools: listTools() });
      }
      if (req.method === "POST" && parts[0] === "tool" && parts[1] && parts.length === 2) {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req) as { input?: unknown; llm?: unknown; executionMode?: unknown };
          return send(res, 200, await runToolRequest(ctx, parts[1], b, signal));
        });
      }
      // 对话式工具：Agent 负责补问和组参数；条件齐备后仍由上面的同一条工具执行链真实运行。
      if (req.method === "POST" && parts[0] === "guided-tool" && parts[1] && parts.length === 2) {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await guidedToolTurn(ctx, parts[1], b as never, signal));
        });
      }
      if (req.method === "POST" && url.pathname === "/debate") {
        return await withAbort(req, res, async (signal) => {
          const b = (await readBody(req)) as { symbol?: string; session?: string; depth?: string; llm?: unknown; executionMode?: unknown };
          return send(res, 200, await debateStart(ctx, {
            symbol: String(b?.symbol ?? ""),
            ...(b?.session ? { session: b.session } : {}),
            ...(b?.depth ? { depth: String(b.depth) } : {}),
            ...(b?.executionMode !== undefined ? { executionMode: b.executionMode } : {}),
            ...(b?.llm !== undefined ? { llm: b.llm } : {}),
          }, signal));
        });
      }
      if (req.method === "POST" && parts[0] === "debate" && parts[1] && parts[2] === "advance") {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await debateAdvance(ctx, { id: parts[1],
            ...(b.executionMode !== undefined ? { executionMode: b.executionMode } : {}),
            ...(b.llm !== undefined ? { llm: b.llm } : {}) }, signal));
        });
      }
      if (req.method === "POST" && url.pathname === "/fetch") {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await fetchEndpoint(ctx, { ...b, signal } as never));
        });
      }
      // 统一任务入口：客户端只提交高层 task；路由器自行决定 deterministic / Quick / Deep。
      // Deep 只经适配器启动既有六阶段编排；旧 /research 保持兼容。
      if (req.method === "POST" && url.pathname === "/tasks") {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await runUnifiedTask(ctx, b, signal, {
            deepTargetResolver: deepTargetResolverFor(ctx.dataRoot),
          }));
        });
      }
      if (req.method === "POST" && url.pathname === "/tasks/resume") {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await resumeUnifiedTask(ctx, b, signal, {
            deepTargetResolver: deepTargetResolverFor(ctx.dataRoot),
          }));
        });
      }
      // Normal Agent chat uses product tools; direct mode and internal probes stay separate.
      if (req.method === "POST" && url.pathname === "/chat/confirm-research") {
        const b = await readBody(req);
        return send(res, 200, confirmChatResearch(ctx, b));
      }
      if (req.method === "POST" && url.pathname === "/chat") {
        // body 里可带 `llm`(界面上选的模型 + 用户自己的 key)。
        // 🔴 key 只在这一次请求的内存里流转 —— 不写配置、不进日志、不入账本。
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await chatSend(ctx, b as never, signal));
        });
      }
      // 外部 RSS 标题翻译：与自由对话分开，后端固定 developer 指令、schema 与一次性线程。
      if (req.method === "POST" && url.pathname === "/translate-headlines") {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await translateHeadlines(ctx, b as never, signal));
        });
      }
      // 连接探针：后端固定令牌、不召回资料、不复用线程 —— 设置页「测试并保存」专用，不是第二个聊天入口（#40）。
      if (req.method === "POST" && url.pathname === "/llm-probe") {
        return await withAbort(req, res, async (signal) => {
          const b = await readBody(req);
          return send(res, 200, await llmProbe(ctx, b as never, signal));
        });
      }
      // 资料导入:上传截图 / 文本 → agent 转写成台账**草稿**(不直接落库,见 ingest.ts)。
      // base64 会把体积放大约 1/3,再留些余量给 JSON 外壳
      if (req.method === "POST" && url.pathname === "/import") {
        return await withAbort(req, res, async (signal) => withUploadSlot(async () => {
          const b = await readBody(req, Math.ceil(IMPORT_MAX_TOTAL_BYTES * 1.4));
          return await send(res, 200, await ingestFiles(ctx, b as never, signal));
        }));
      }
      // 用户资料:上传后先提取正文并建立本地索引，成功才出现在列表。
      if (req.method === "GET" && url.pathname === "/reports") return send(res, 200, reportsList(ctx));
      if (req.method === "POST" && url.pathname === "/reports") {
        return await withUploadSlot(async () => {
          const b = await readBody(req, Math.ceil(REPORT_MAX_BYTES * 1.4) + 16 * 1024);
          return await send(res, 200, await reportUpload(ctx, b));
        });
      }
      if (req.method === "POST" && parts[0] === "reports" && parts[1] && parts[2] === "delete" && parts.length === 3) {
        await readBody(req);
        return send(res, 200, await reportDelete(ctx, { id: parts[1] }));
      }
      if (req.method === "GET" && parts[0] === "reports" && parts[1] && parts[2] === "download" && parts.length === 3) {
        const found = reportDownload(ctx, parts[1]);
        return found ? sendFile(res, found.path, found.report.name, reportMime(found.report.ext)) : send(res, 404, { error: "no_such_report" });
      }
      if (req.method === "GET" && parts[0] === "reports" && parts[1] && parts[2] === "preview" && parts.length === 3) {
        const found = reportPreview(ctx, parts[1]);
        return found ? send(res, 200, found) : send(res, 404, { error: "no_such_report" });
      }
      // ---- 复盘笔记附件:原文件只落本地存储,笔记记录只经元数据引用 id ----
      if (req.method === "POST" && url.pathname === "/note-assets") {
        return await withUploadSlot(async () => {
          // base64 会把体积放大约 1/3,再留些余量给 JSON 外壳(与 /reports 同口径)
          const b = await readBody(req, Math.ceil(NOTE_ASSET_MAX_BYTES * 1.4) + 16 * 1024);
          const meta = await withNoteAsset(() => addNoteAsset(ctx.dataRoot, { name: b.name, content_base64: b.content_base64 }));
          return send(res, 201, meta);
        });
      }
      if (req.method === "GET" && parts[0] === "note-assets" && parts[1] && parts.length === 2) {
        const found = await withNoteAsset(() => getNoteAsset(ctx.dataRoot, parts[1]));
        if (!found) return send(res, 404, { error: "no_such_asset" });
        const download = q.download === "1" || q.download === "true";
        try {
          sendFile(res, found.path, found.name, found.mime, {
            disposition: found.kind === "image" && !download ? "inline" : "attachment",
            headers: { "Content-Security-Policy": ASSET_CSP },
          });
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") return send(res, 404, { error: "no_such_asset" });
          if (code === "ELOOP") return send(res, 400, { error: "asset_path_symlink", retryable: false });
          throw e;
        }
        return;
      }
      if (req.method === "POST" && parts[0] === "note-assets" && parts[1] && parts[2] === "delete" && parts.length === 3) {
        await readBody(req);
        const removed = await withNoteAsset(() => removeNoteAsset(ctx.dataRoot, parts[1]));
        return send(res, 200, { removed });
      }
      if (req.method === "POST" && url.pathname === "/research") { const b = await readBody(req); return send(res, 202, startResearch(ctx, b as never)); }
      if (req.method === "POST" && url.pathname === "/research/cancel") {
        const b = await readBody(req);
        if (Object.keys(b).some((key) => key !== "run_id")) throw new ServiceError("bad_request", "取消只接受研究编号");
        return send(res, 200, cancelResearch(ctx, b.run_id));
      }
      if (req.method === "DELETE" && parts[0] === "runs" && parts[1] && parts.length === 2) {
        // 删除一次研究运行(归档清理,用户反馈 2026-09-06);service 层做终态确认——清单缺失/损坏/未结束、
        // control 明确在跑或读不出来都拒(manifest_missing/manifest_corrupt/run_in_progress/control_unreadable),
        // 删除动作本身失败则是 delete_failed。
        const r = deleteRun(ctx, parts[1]);
        // 404 体带上 error 码:调用方要能把"这条本来就不在了"和"代理/路由返回的 404"分开,
        // 只看状态码分不开(前端会把后者也当成删成功,见 backend.deleteRun)
        return r.deleted ? send(res, 200, r) : send(res, 404, { ...r, error: "not_found" });
      }
      if (req.method === "GET" && url.pathname === "/runs") return send(res, 200, listRuns(ctx, q.limit ? Number(q.limit) : undefined));
      // 「昨天以来变了什么」:对齐同一对象最近两次研究。**不足两次会报 need_two_runs**,
      // 调用方据此区分"没变化"与"还没有可比较的第二次"——这两件事完全不同(见 service.evidenceAlerts)。
      if (req.method === "GET" && url.pathname === "/alerts") {
        return send(res, 200, evidenceAlerts(ctx, { symbol: String(q.symbol ?? ""), market: q.market, base: q.base, next: q.next }));
      }
      if (req.method === "GET" && parts[0] === "runs" && parts[1] && parts[2]) {
        const id = parts[1];
        if (parts[2] === "status") return send(res, 200, researchStatus(ctx, id));
        if (parts[2] === "report") return send(res, 200, getReport(ctx, id));
        if (parts[2] === "compare") return send(res, 200, compareRuns(ctx, id));
        if (parts[2] === "evidence") return send(res, 200, getEvidence(ctx, id, { field: q.field, source: q.source, q: q.q, limit: q.limit ? Number(q.limit) : undefined }));
        if (parts[2] === "manifest") { const t = readRunFile(ctx, id, "manifest.json"); return t === null ? send(res, 404, { error: "no such run" }) : send(res, 200, t); }
        if (parts[2] === "viewer") { const t = readRunFile(ctx, id, "viewer.html"); return t === null ? send(res, 404, { error: "no viewer" }) : send(res, 200, t, "text/html; charset=utf-8", VIEWER_CSP); }
      }
      if (req.method === "GET" && parts[0] === "knowledge" && parts[1] && parts[2]) return send(res, 200, knowledgeRecall(ctx, parts[2], parts[1]));
      // 端点观测序列(只读)。⚠️ 端点 id 会被拼进文件路径 —— service 层用**注册表白名单**校验,
      //    不做路径清洗(清洗规则总有想不到的编码形式,白名单没有想不到的情形)
      if (req.method === "GET" && parts[0] === "series" && parts[1] && parts.length === 2) {
        return send(res, 200, thermoSeries(ctx, decodeURIComponent(parts[1])));
      }

      // ---- 定时提醒与收件箱(notify.ts)----
      // 写操作同样一律 POST JSON;群机器人地址只回显打码后的样子
      if (req.method === "GET" && url.pathname === "/notify") return send(res, 200, notifyOverview(ctx));
      if (req.method === "POST" && parts[0] === "notify" && parts.length >= 2 && parts.length <= 3) {
        const b = await readBody(req);
        return send(res, 200, await notifyAction(ctx, parts.slice(1).join("/"), b));
      }

      // ---- 垂类视图(views.ts):按名字要一屏整理好的只读数据 ----
      if (req.method === "GET" && parts[0] === "view" && parts[1] && parts.length === 2) {
        return await withAbort(req, res, async (signal) => send(res, 200, await runView(ctx, parts[1], q, signal)));
      }
      if (req.method === "POST" && parts[0] === "view" && parts[1] && parts.length === 2) {
        const b = await readBody(req);
        return await withAbort(req, res, async (signal) => send(res, 200, await runViewAction(ctx, parts[1], b, signal)));
      }

      // ---- 用户自有台账 ----
      // 🔴 写操作一律用 POST(含删除),不用 DELETE:crossSiteReject 的"必须 application/json"
      //    这条只覆盖 POST —— 换成 DELETE 就绕过了那道无预检防线,而 cookie 白名单又只放行只读 GET。
      //    路径可读性让位于"所有写操作走同一套防护"。
      if (req.method === "GET" && url.pathname === "/ledger") {
        // 一次读盘拿两半:分两次调会让 records 与 issues 来自不同快照(见 service.ledgerSnapshot)
        const snap = ledgerSnapshot(ctx);
        return send(res, 200, { kinds: ledgerKinds(ctx), labels: ledgerLabels(ctx), records: snap.records, issues: snap.issues });
      }
      if (req.method === "GET" && parts[0] === "ledger" && parts[1] && parts.length === 2) return send(res, 200, ledgerList(ctx, parts[1]));
      if (req.method === "POST" && parts[0] === "ledger" && parts[1] && parts.length === 2) {
        assertGenericLedgerWrite(ctx, parts[1]); // 垂类自管的种类不许经通用接口写(见 service)
        const b = await readBody(req);
        // 兼容两种写法:{...字段} 或 {record:{...}}。
        // ⚠️ 用 hasOwnProperty 而不是 `b.record ?? b` —— 后者会把显式的 `{"record": null}`
        //    回退成"整个请求体就是记录",把一个结构错误伪装成字段校验错误。
        const rec = Object.prototype.hasOwnProperty.call(b, "record") ? b.record : b;
        return send(res, 200, ledgerUpsert(ctx, { kind: parts[1], record: rec as Record<string, unknown> }));
      }
      if (req.method === "POST" && parts[0] === "ledger" && parts[1] && parts[2] === "delete" && parts.length === 3) {
        assertGenericLedgerWrite(ctx, parts[1]);
        const b = await readBody(req);
        return send(res, 200, ledgerRemove(ctx, { kind: parts[1], id: String(b.id ?? "") }));
      }

      // ---- 防篡改登记簿(audit_chain.ts):核对只读;登记 / 比链头同样走 POST JSON ----
      if (req.method === "GET" && url.pathname === "/audit") return send(res, 200, auditVerify(ctx));
      if (req.method === "POST" && url.pathname === "/audit/register") {
        const b = await readBody(req);
        return send(res, 200, auditRegister(ctx, { changed: b.changed, missing: b.missing }));
      }
      if (req.method === "POST" && url.pathname === "/audit/check-head") {
        const b = await readBody(req);
        return send(res, 200, auditCheckHead(ctx, b.head));
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof ServiceError && e.code === "request_aborted") {
        // 客户端已经断开；不再写响应，等 close/finalize 收尾记录。
        try { if (!res.writableEnded) res.destroy(); } catch { /* ignore */ }
        return;
      }
      if (e instanceof URIError) return send(res, 400, { error: "bad_path", message: "网址编码无效，请从栏目入口重新打开" });
      if (e instanceof ServiceError) {
        // 传输层新增错误单独映射状态码；既有 ServiceError 保持 400 契约（前端 backend.call 与既有测试依赖），
        // 另带 retryable 供调用方判断是否值得原样重试。
        if (e.code === "body_too_large" || e.code === "body_timeout" || e.code === "upload_busy") {
          const status = e.code === "body_too_large" ? 413 : e.code === "body_timeout" ? 408 : 429;
          const retryable = e.code !== "body_too_large";
          closeConnectionAfterResponse(req, res);
          return send(res, status, { error: e.code, message: redact(e.message, 200), retryable });
        }
        if (e.code === "resume_not_found") return send(res, 404, { error: e.code, message: redact(e.message, 200), retryable: false });
        return send(res, 400, { error: e.code, message: redact(e.message, 200), retryable: isRetryableServiceErrorCode(e.code) });
      }
      logEvent("error", "http_error", {
        request_id: requestId,
        path: logPath,
        error: redact(e instanceof Error ? e.stack ?? e.message : String(e), 600),
      });
      return send(res, 500, { error: "internal" });
    }
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = Math.min(requestTimeoutMs, 60_000);
  server.keepAliveTimeout = 5_000;
  serverRequestAborts.set(server, activeAborts);
  return server;
}

/** 组装 /health/ready 输入(历史库状态通过动态 import 读取,核心层不静态依赖垂类模块)。 */
async function buildReadiness(ctx: ServiceContext) {
  let history: HistoryReadiness | undefined;
  let historyDir: string | null = null;
  // 未配置历史库时不要动态加载原生绑定模块:就绪检查保持轻量。
  if (!String(process.env.ASTOCK_HISTORY_DB ?? "").trim()) {
    history = { enabled: false, state: "disabled" };
  } else {
    try {
      const duck = await import("./finance/history_duckdb.ts");
      const status = duck.historyDuckDbStatus();
      if (!status.enabled) {
        history = { enabled: false, state: "disabled" };
      } else {
        historyDir = status.path ? path.dirname(status.path) : null;
        if (status.state === "degraded") {
          history = { enabled: true, state: "degraded", code: status.code };
        } else if (status.state === "ready") {
          history = { enabled: true, state: "ready" };
        } else {
          const inspected = duck.inspectHistoryDuckDbFile(status.path);
          history = { enabled: true, state: "uninitialized", file_ok: inspected.ok };
        }
      }
    } catch {
      history = { enabled: false, state: "disabled" };
    }
  }
  return collectReadiness({
    version: productVersion(),
    dataRoot: ctx.dataRoot,
    history,
    historyDir,
  });
}

/** token:VRA_API_TOKEN 优先;否则随机生成并写入 <dataRoot>/api.token(0600),客户端从该文件读 */
export function resolveToken(ctx: ServiceContext, env: NodeJS.ProcessEnv = process.env): { token: string; source: "env" | "file" | "generated"; file: string } {
  const file = safePath(ctx, "api.token");  // 文件本身若是符号链接 → safePath 拒绝(不跟随读 / 写数据区外文件)
  if (env.VRA_API_TOKEN && env.VRA_API_TOKEN.length >= 16) return { token: env.VRA_API_TOKEN, source: "env", file };
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile()) throw new ServiceError("path_symlink", "api.token 不是普通文件");
    restrictPrivateFile(file);
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 16) return { token: t, source: "file", file };
  }
  const token = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NOFOLLOW_FLAG, 0o600);
  fs.writeSync(fd, token + "\n");
  fs.closeSync(fd);
  restrictPrivateFile(file);
  return { token, source: "generated", file };
}

/** 回环地址判定(绑定前置检查与 cookie 登录开关共用同一口径) */
export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/**
 * 解析 `--port`。
 * 🔴 **必须能接受 0**（0 = 让系统分配一个空闲端口，嵌入式启动方可用它避开"端口被占"）。
 *    原来写的是 `Number(x || 8765) || 8765` —— `0` 是 falsy，两个 `||` 各吃掉它一次,
 *    于是 `--port 0` 会**静默变成 8765**：不报错、看着正常、绑到了另一个端口。
 */
export function parsePortArg(args: readonly string[], fallback = API_PORT): number {
  const i = args.indexOf("--port");
  if (i < 0 || i + 1 >= args.length) return fallback;
  const raw = args[i + 1]!;
  if (!/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= 0 && n <= 65535 ? n : fallback;
}

/**
 * 这个文件是不是被当入口跑的。
 * 源码开发走 `api.ts`，若以后部署编译产物也要识别 `api.js` / `api.mjs` / `api.cjs`。
 */
export function isEntryPath(argv1: string | undefined): boolean {
  return /[\\/]api\.(ts|js|mjs|cjs)$/.test(argv1 ?? "");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const port = parsePortArg(args);
  const host = args.includes("--host") ? args[args.indexOf("--host") + 1] : "127.0.0.1";
  const loopback = isLoopbackHost(host);
  if (!loopback && !process.env.VRA_API_TOKEN) { console.error("[api] 非回环地址绑定必须显式设置 VRA_API_TOKEN"); process.exit(2); }
  const ctx = serviceContext();
  // C-04：首次启动且主库不存在时，把旧 JSON 一次性迁移进 SQLite；失败则不启动、不覆盖旧文件。
  // 动态 import 垂类迁移模块：api.ts 属于 Core，不能在顶层静态 import finance/。
  {
    const migration = await import("./finance/legacy_migration.ts");
    const result = migration.autoMigrateOnStart(ctx.dataRoot);
    if (result.status === "failed") {
      throw new Error(`旧 JSON 数据迁移失败，未启动服务：${result.message}（旧文件与备份已保留）`);
    }
    if (result.status === "migrated") console.error(`[api] ${result.message}`);
  }
  loadSavedAgentPaths(ctx.dataRoot);
  const tk = resolveToken(ctx);
  const srv = createApiServer(ctx, { token: tk.token, cookieLogin: loopback });
  // 定时提醒只在真正的后台进程里按点跑(测试里 createApiServer 不会启动它);VRA_SCHEDULER=off 可关
  const stopNotifyScheduler = process.env.VRA_SCHEDULER !== "off" ? startScheduler(ctx) : undefined;
  // 消息流按北京时间与日历事实自适应轮询(转后台,不阻塞启动);VRA_SCHEDULER=off 或对应的 VRA_*_FLASH=off 可关
  let stopNewsFlashScheduler: (() => void) | undefined;
  if (process.env.VRA_SCHEDULER !== "off") {
    try {
      const nf = await import("./finance/news_flash.ts");
      stopNewsFlashScheduler = nf.startNewsFlashScheduler(ctx);
    } catch (error) {
      logEvent("warn", "news_flash_scheduler_start_failed", {
        error: (error instanceof Error ? error.message : String(error)).slice(0, 160),
      });
    }
  }
  const stopScheduler = stopNotifyScheduler || stopNewsFlashScheduler
    ? async () => {
        await stopNotifyScheduler?.();
        stopNewsFlashScheduler?.();
      }
    : undefined;
  const shutdown = createGracefulShutdown({
    server: srv,
    abortRequests: () => abortApiRequests(srv),
    abortInFlight: () => abortAllInFlightFetches(),
    abortFetches: () => {
      const aborted = abortAllFetchProcesses();
      recordFetchProcessAborted(aborted);
      return aborted;
    },
    waitFetches: (ms) => waitForFetchProcesses(ms),
    stopScheduler,
    cleanupLocalAgents: () => cleanupLocalAgentsOnShutdown(),
    closeHistoryDuckDb: async () => {
      const hook = getShutdownHook("history_duckdb_close");
      if (hook) await hook();
    },
    closeAllDbs: () => closeAllDbs(),
    exit: (code) => process.exit(code),
    setExitCode: (code) => { process.exitCode = code; },
    graceMs: shutdownGraceMs(process.env),
  });
  const onSignal = (signal: NodeJS.Signals): void => {
    void shutdown.trigger({ kind: "signal", signal });
  };
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, onSignal);
  // 本机 Agent 运行时先装了自己的信号处理器会直接杀进程再重发信号,绕过优雅退出;交给协调器统一收口。
  setParentShutdownDelegate((signal) => {
    void shutdown.trigger({ kind: "signal", signal });
  });
  // 🔴 打印**实际绑上的端口**,不是请求的那个 —— `--port 0` 时请求的是 0,
  //    外部启动器就是靠这一行知道该连哪儿的
  srv.listen(port, host, () => {
    // 🔴 **整行都用实际端口**。只改前半段的话,给用户点的那个登录链接仍然写着 `:0`,
    //    照着点必然打不开 —— 而这一行看起来是「已经修好了」的。
    const p = actualPort(srv, port);
    console.error(`[api] listening http://${host}:${p}  token 来源=${tk.source}(文件 .local/api.token;请求头 Authorization: Bearer <token>;${loopback ? `浏览器打开 http://${host}:${p}/login?token=<token> 进入运行列表页 /ui` : "非本机绑定:cookie 登录已关闭,只认 Bearer"})`);
  });
}

/** 实际绑定的端口;取不到就退回请求值(只可能发生在非 TCP 的 address() 上) */
function actualPort(srv: http.Server, requested: number): number {
  const a = srv.address();
  return a && typeof a === "object" ? a.port : requested;
}

if (isEntryPath(process.argv[1])) {
  main().catch((e) => { console.error(`[api] ${e instanceof Error ? e.message : String(e)}`); process.exit(1); });
}
