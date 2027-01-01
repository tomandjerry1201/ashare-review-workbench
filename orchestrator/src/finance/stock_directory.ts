/**
 * 股票名称目录(`GET /view/stock_directory`)。
 *
 * 复盘笔记要把正文里出现的股票名称 / 代码变成标签,前端需要一份本地「A 股 6 位代码 ↔ 简称」全量目录。
 * 目录来自已有的公开端点 tx_market_snapshot(全市场快照,board=all),不新增爬虫;
 * 取到后原子写入 <dataRoot>/stock-directory.json(version 1),7 天内复用。
 *
 * 约定:
 *   - 只读公开股票名称,不触碰台账 / 交易 / 笔记等任何个人数据;
 *   - 外部取数失败不抛 500:有旧缓存返回旧缓存(cached:true, stale:true, degraded),没有则返回空目录 + degraded;
 *   - 缓存与原始提取文件都经 safePath 访问,拒绝符号链接 / 路径穿越;提取文件另限大小;
 *   - 缓存写入失败不影响本次返回(仍返回数据,degraded 注明缓存失败)。
 */
import fs from "node:fs";
import path from "node:path";

import { NOFOLLOW_FLAG } from "../fsutil.ts";
import { fetchEndpoint, redact, safePath, ServiceError, type FetchResult, type ServiceContext } from "../service.ts";
import { failedNote } from "./schedule.ts";

export const STOCK_DIRECTORY_CACHE_FILE = "stock-directory.json";
export const STOCK_DIRECTORY_CACHE_VERSION = 1;
/** 名称目录很少变:本地缓存 7 天 */
export const STOCK_DIRECTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STOCK_DIRECTORY_MAX_ITEMS = 20000;
export const STOCK_DIRECTORY_NAME_MAX = 40;
/** 全市场快照的提取文件上限(约 6000 只 A 股,正常 < 5MB) */
export const STOCK_DIRECTORY_MAX_RAW_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const DEGRADED_MAX = 160;
const RAW_REF_RE = /^raw\/extracted_[A-Za-z0-9_.()+\-]+\.json$/;
const SYMBOL_RE = /^\d{6}$/;

export interface StockDirectoryItem {
  symbol: string;
  name: string;
}

export interface StockDirectoryResult {
  /** ISO 时间;无目录时 null */
  updated_at: string | null;
  /** 本次是否来自本地缓存文件 */
  cached: boolean;
  /** 取数失败但仍有旧缓存可用时为 true */
  stale: boolean;
  /** 降级 / 失败原因(短句,<= 160 字) */
  degraded?: string;
  items: StockDirectoryItem[];
}

export interface StockDirectoryDeps {
  /** 替换真实 fetchEndpoint(离线测试注入) */
  fetch?: typeof fetchEndpoint;
  /** 当前时间(毫秒;测试注入) */
  now?: () => number;
  signal?: AbortSignal;
}

interface StockDirectoryCache {
  updated_at: string;
  updated_at_ms: number;
  items: StockDirectoryItem[];
}

interface FetchOutcome {
  items: StockDirectoryItem[];
  degraded?: string;
  /** 退化路径(原始提取文件缺失 / 损坏,只能从证据里摘录)的结果不落 7 天缓存 */
  fallback?: boolean;
}

const shortText = (s: unknown, max = DEGRADED_MAX): string => {
  const raw = s instanceof Error ? s.message : String(s ?? "");
  const clean = redact(
    raw.replace(/https?:\/\/\S+/gi, "上游接口").replace(/\s+/g, " ").trim(),
    Math.max(max * 2, 320),
  ).slice(0, max).trim();
  return clean;
};

/**
 * `sh601899` / `sz000001` / `bj920000` / `601899.SH` / 裸 6 位 → 规范 6 位代码;
 * 其余(非 6 位、其它市场、带路径符号)一律拒绝。
 */
export function normalizeStockSymbol(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  let s = String(raw).trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/\.(sh|sz|bj)$/, "");
  s = s.replace(/^(sh|sz|bj)(?=\d{6}$)/, "");
  return SYMBOL_RE.test(s) ? s : null;
}

/** 名称去控制字符、trim、截断到 40 字;空名返回 "" */
export function normalizeStockName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, STOCK_DIRECTORY_NAME_MAX).trim();
}

/** 清洗条目:只留合法 6 位代码 + 非空名称,按代码去重(先见先得)、按代码字典序、最多 20000 条 */
export function normalizeStockItems(list: unknown): StockDirectoryItem[] {
  if (!Array.isArray(list)) return [];
  const by = new Map<string, StockDirectoryItem>();
  for (const raw of list) {
    if (by.size >= STOCK_DIRECTORY_MAX_ITEMS) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const symbol = normalizeStockSymbol(r.symbol) ?? normalizeStockSymbol(r.code);
    const name = normalizeStockName(r.name);
    if (!symbol || !name || by.has(symbol)) continue;
    by.set(symbol, { symbol, name });
  }
  return [...by.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
}

/** 解析 tx_market_snapshot 的 extracted 文件 `{ rows: [{ code, name, ... }] }` */
export function parseStockRows(doc: unknown): StockDirectoryItem[] {
  const rows = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { rows?: unknown }).rows : null;
  return Array.isArray(rows) ? normalizeStockItems(rows) : [];
}

/** 退化路径:信封证据里只有前若干条(record_key = 代码,note = 名称[;停牌]) */
export function parseStockEvidence(env: unknown): StockDirectoryItem[] {
  const evidence = env && typeof env === "object" ? (env as { evidence?: unknown }).evidence : null;
  if (!Array.isArray(evidence)) return [];
  const rows: Record<string, unknown>[] = [];
  for (const raw of evidence) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    if (typeof e.record_key !== "string" || typeof e.note !== "string") continue;
    const name = normalizeStockName(e.note.split(";")[0] ?? "");
    if (!name) continue;
    rows.push({ symbol: e.record_key, name });
  }
  return normalizeStockItems(rows);
}

/** 从信封 evidence 里找第一个安全的 extracted 文件引用(`raw/extracted_*.json`) */
export function findExtractedRawRef(env: unknown): string {
  const evidence = env && typeof env === "object" ? (env as { evidence?: unknown }).evidence : null;
  if (!Array.isArray(evidence)) return "";
  for (const raw of evidence) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const ref = (raw as { raw_ref?: unknown }).raw_ref;
    if (typeof ref === "string" && RAW_REF_RE.test(ref)) return ref;
  }
  return "";
}

/**
 * 读取数器落盘的 extracted 文件。只认 `raw/extracted_*.json` 单层文件:
 * 经 safePath 限定在 mcp/default 下,校验普通文件、非符号链接、大小上限;任何异常返回 null。
 */
export function readExtractedRawJson(ctx: Pick<ServiceContext, "dataRoot">, rawRef: string): unknown | null {
  if (!RAW_REF_RE.test(rawRef)) return null;
  const segments = rawRef.split("/");
  if (segments.length !== 2 || segments[0] !== "raw" || !segments[1] || segments[1] === "." || segments[1] === "..") return null;
  let file: string;
  try {
    file = safePath(ctx, "mcp", "default", ...segments);
  } catch {
    return null;
  }
  try {
    const lst = fs.lstatSync(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > STOCK_DIRECTORY_MAX_RAW_BYTES) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > STOCK_DIRECTORY_MAX_RAW_BYTES) return null;
      return JSON.parse(fs.readFileSync(fd, "utf8")) as unknown;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 读本地缓存;不存在 / 损坏 / 版本不对 / 符号链接一律当没有 */
export function readStockDirectoryCache(ctx: Pick<ServiceContext, "dataRoot">): StockDirectoryCache | null {
  let file: string;
  try {
    file = safePath(ctx, STOCK_DIRECTORY_CACHE_FILE);
  } catch {
    return null;
  }
  try {
    const lst = fs.lstatSync(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_CACHE_BYTES) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    let text: string;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_CACHE_BYTES) return null;
      text = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    const doc = JSON.parse(text) as Record<string, unknown>;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    if (doc.version !== STOCK_DIRECTORY_CACHE_VERSION) return null;
    if (typeof doc.updated_at !== "string") return null;
    const ms = Date.parse(doc.updated_at);
    if (!Number.isFinite(ms)) return null;
    if (!Array.isArray(doc.items)) return null;
    const items = normalizeStockItems(doc.items);
    if (!items.length) return null;
    return { updated_at: new Date(ms).toISOString(), updated_at_ms: ms, items };
  } catch {
    return null;
  }
}

/** 原子写(同目录临时文件 → fsync → rename);失败清理临时文件 */
function atomicWriteCache(file: string, payload: string): void {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.part`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeSync(fd, Buffer.from(payload, "utf8"));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** 写缓存;失败只返回一句原因(不抛,不让请求失败) */
function writeStockDirectoryCache(
  ctx: Pick<ServiceContext, "dataRoot">,
  updatedAt: string,
  items: StockDirectoryItem[],
): string {
  try {
    fs.mkdirSync(ctx.dataRoot, { recursive: true });
    const file = safePath(ctx, STOCK_DIRECTORY_CACHE_FILE);
    const payload = JSON.stringify({
      version: STOCK_DIRECTORY_CACHE_VERSION,
      updated_at: updatedAt,
      items,
    }, null, 2) + "\n";
    atomicWriteCache(file, payload);
    return "";
  } catch (e) {
    return `缓存写入失败:${shortText(e)}`;
  }
}

async function fetchStockDirectory(
  ctx: ServiceContext,
  fetch: typeof fetchEndpoint,
  signal: AbortSignal | undefined,
): Promise<FetchOutcome> {
  const r: FetchResult = await fetch(ctx, {
    endpoint: "tx_market_snapshot",
    args: { board: "all" },
    session: "default",
    timeout_ms: 12000,
    consistency: { mode: "fresh" },
    ...(signal ? { signal } : {}),
  });
  const env = r?.envelope;
  const status = env && typeof env === "object" ? String((env as { status?: unknown }).status ?? "") : "";
  if (status !== "ok" && status !== "partial") {
    throw new Error(failedNote(env) || `全市场快照取数失败(${status || "unknown"})`);
  }
  const rawRef = findExtractedRawRef(env);
  let rawIssue = "";
  if (rawRef) {
    const doc = readExtractedRawJson(ctx, rawRef);
    if (doc !== null) {
      const items = parseStockRows(doc);
      if (items.length) {
        const partialNote = status === "partial" ? shortText(failedNote(env)) : "";
        return { items, ...(partialNote ? { degraded: partialNote } : {}) };
      }
      rawIssue = "原始提取文件里没有可用的股票名称";
    } else {
      rawIssue = "原始提取文件缺失或损坏";
    }
  } else {
    rawIssue = "取数结果没有原始提取文件";
  }
  const fromEvidence = parseStockEvidence(env);
  if (fromEvidence.length) {
    return {
      items: fromEvidence,
      degraded: `${rawIssue},仅从证据摘录到 ${fromEvidence.length} 只`,
      fallback: true,
    };
  }
  throw new Error(`${rawIssue},证据里也没有可用的股票名称`);
}

/**
 * 读取股票名称目录:命中 7 天内本地缓存直接返回;否则取全市场快照并写缓存。
 * 外部取数失败不抛:有旧缓存返回旧缓存(stale:true),没有则空目录 + degraded。
 */
export async function loadStockDirectory(
  ctx: ServiceContext,
  query: Record<string, string> = {},
  deps: StockDirectoryDeps = {},
): Promise<StockDirectoryResult> {
  if (query.refresh !== undefined && query.refresh !== "1") {
    throw new ServiceError("bad_query", "refresh 只能是 1");
  }
  const refresh = query.refresh === "1";
  const fetch = deps.fetch ?? fetchEndpoint;
  const nowMs = (deps.now ?? Date.now)();
  const signal = deps.signal;

  const cachedDoc = readStockDirectoryCache(ctx);
  if (!refresh && cachedDoc) {
    const age = nowMs - cachedDoc.updated_at_ms;
    if (age >= 0 && age <= STOCK_DIRECTORY_TTL_MS) {
      return { updated_at: cachedDoc.updated_at, cached: true, stale: false, items: cachedDoc.items };
    }
  }

  try {
    const outcome = await fetchStockDirectory(ctx, fetch, signal);
    const updatedAt = new Date(nowMs).toISOString();
    const notes: string[] = [];
    if (outcome.degraded) notes.push(outcome.degraded);
    if (!outcome.fallback) {
      const cacheNote = writeStockDirectoryCache(ctx, updatedAt, outcome.items);
      if (cacheNote) notes.push(cacheNote);
    }
    const result: StockDirectoryResult = {
      updated_at: updatedAt,
      cached: false,
      stale: false,
      items: outcome.items,
    };
    if (notes.length) result.degraded = shortText(notes.join("; "));
    return result;
  } catch (e) {
    if (signal?.aborted) throw e;
    const why = shortText(e) || "全市场快照取数失败";
    if (cachedDoc) {
      return {
        updated_at: cachedDoc.updated_at,
        cached: true,
        stale: true,
        degraded: shortText(`${why}; 已返回本地旧缓存`),
        items: cachedDoc.items,
      };
    }
    return { updated_at: null, cached: false, stale: false, degraded: why, items: [] };
  }
}

/** 注册到 views.ts 的视图入口 */
export async function stockDirectory(
  ctx: ServiceContext,
  query: Record<string, string>,
  signal: AbortSignal,
): Promise<StockDirectoryResult> {
  return loadStockDirectory(ctx, query, { signal });
}
