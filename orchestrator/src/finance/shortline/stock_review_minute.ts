/**
 * 个股复盘 · 分钟数据加载(图表与分时联动共用):
 * - 本地分钟 Parquet:<astock.db 所在目录>/minute/<mode>/year=YYYY/part-*.parquet(只读,优先)
 * - 同花顺分钟 K 端点 `ths_kline`(按需拉取;m1 约近 2 个月、m5 约近 10 个月)
 * - 取到的同花顺分钟线写入 <dataRoot>/stock-review/minute/<date>/<code>_<mode>.json 缓存,避免重复拉取。
 *
 * 时间口径:本地 parquet 的 timestamp 是 bar 结束时刻(北京时间,09:30 为开盘集合竞价、15:00 为尾盘集合竞价);
 * 同花顺 datetime 同样是结束时刻。返回一律统一成 "YYYY-MM-DD HH:MM"。
 */
import fs from "node:fs";
import path from "node:path";
import { fetchEndpoint, safePath, ServiceError, type ServiceContext } from "../../service.ts";
import { duckDbGeneration, duckQuery, historyDuckDbPath } from "../history_duckdb.ts";
import { failedNote, pool } from "../schedule.ts";
import { finiteNum } from "./stock_review.ts";

export type MinuteMode = "m1" | "m5";

export interface MinuteBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
  amount: number | null;
}

export const minuteLabel = (mode: MinuteMode): string => (mode === "m1" ? "1 分钟" : "5 分钟");

/**
 * A 股个股代码 → 带交易所前缀的同花顺写法(如 000688 → sz000688)。
 * 不能把裸 6 位码直接交给 ths_kline:000016 / 000300 / 000688 / 000852 / 000905 同时是沪市指数代码,
 * 同花顺取数层会把裸码解析成沪市指数(例如 000688 → 科创50 指数 1200 多点),静默拿到错标的。
 */
export function thsStockSymbol(code: string): string {
  const digits = String(code).replace(/\D/g, "").slice(-6);
  if (digits.startsWith("92") || digits.startsWith("4") || digits.startsWith("8")) return `bj${digits}`;
  if (digits.startsWith("5") || digits.startsWith("6") || digits.startsWith("9")) return `sh${digits}`;
  return `sz${digits}`;
}

/** 磁盘上的分钟目录名是 min1 / min5(与查询参数 m1 / m5 不同) */
export function minuteDirName(mode: MinuteMode): "min1" | "min5" {
  return mode === "m1" ? "min1" : "min5";
}

function minuteRoot(mode: MinuteMode): string | null {
  const db = historyDuckDbPath();
  if (!db) return null;
  return path.join(path.dirname(db), "minute", minuteDirName(mode));
}

function safeLstat(p: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(p);
    return st;
  } catch {
    return null;
  }
}

function listYearDirs(mode: MinuteMode): { year: string; dir: string }[] {
  const root = minuteRoot(mode);
  if (!root) return [];
  const st = safeLstat(root);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { year: string; dir: string }[] = [];
  for (const e of entries) {
    const m = /^year=(\d{4})$/.exec(e.name);
    if (!m || !e.isDirectory() || e.isSymbolicLink()) continue;
    out.push({ year: m[1]!, dir: path.join(root, e.name) });
  }
  return out.sort((a, b) => b.year.localeCompare(a.year));
}

function listParquetFiles(mode: MinuteMode, year?: string): string[] {
  const root = minuteRoot(mode);
  if (!root) return [];
  const dir = year ? path.join(root, `year=${year}`) : root;
  const st = safeLstat(dir);
  if (year && (!st || st.isSymbolicLink() || !st.isDirectory())) return [];
  const out: string[] = [];
  const scan = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) scan(p);
      else if (e.isFile() && /^part-.*\.parquet$/.test(e.name)) out.push(p);
    }
  };
  scan(dir);
  return out.sort();
}

function sqlPath(p: string): string {
  return `'${p.replaceAll("'", "''")}'`;
}

function queryOpts(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

// ---------------------------------------------------------------- 本地分钟库覆盖
interface MaxCache { key: string; value: string | null }
const maxDateCache = new Map<string, MaxCache>();
/** 缓存签名:年份列表 + 最新年份目录下 part 文件的 name:size:mtime(新数据追加会变) */
function minuteSignature(mode: MinuteMode): string {
  const years = listYearDirs(mode);
  if (!years.length) return "none";
  const latest = years[0]!;
  const files = listParquetFiles(mode, latest.year);
  const parts = files.map((f) => {
    try {
      const st = fs.statSync(f);
      return `${path.basename(f)}:${st.size}:${st.mtimeMs}`;
    } catch {
      return path.basename(f);
    }
  });
  return `${years.map((y) => y.year).join(",")}|${parts.join(";")}`;
}

/** 本地分钟库的最大交易日(只查最新年份目录;无本地分钟库返回 null) */
export async function localMinuteMaxDate(mode: MinuteMode, signal?: AbortSignal): Promise<string | null> {
  const root = minuteRoot(mode);
  if (!root) return null;
  const key = minuteSignature(mode);
  const hit = maxDateCache.get(root);
  if (hit && hit.key === key) return hit.value;
  if (key === "none") {
    maxDateCache.set(root, { key, value: null });
    return null;
  }
  let value: string | null = null;
  for (const y of listYearDirs(mode)) {
    const files = listParquetFiles(mode, y.year);
    if (!files.length) continue;
    try {
      const rows = await duckQuery(
        `SELECT strftime(max(trade_date), '%Y-%m-%d') AS d FROM read_parquet([${files.map(sqlPath).join(",")}])`,
        [],
        { ...queryOpts(signal), timeoutMs: 60_000 },
      );
      const d = typeof rows[0]?.d === "string" ? rows[0].d : null;
      if (d) { value = d; break; }
    } catch {
      // 单个年份文件读不了就继续往前找
    }
  }
  maxDateCache.set(root, { key, value });
  return value;
}

/** 测试用:清空本地分钟覆盖缓存 */
export function resetMinuteCaches(): void {
  maxDateCache.clear();
  localReadCache.clear();
}

interface LocalReadEntry { gen: string; value: Map<string, MinuteBar[]> }
const localReadCache = new Map<string, LocalReadEntry>();

/** 同步读取本地分钟库某日某些股票的 1/5 分钟线;无本地分钟库/无该年文件/无行返回空 Map */
export async function readLocalMinuteDay(
  mode: MinuteMode,
  date: string,
  codes: string[],
  signal?: AbortSignal,
  opts: { closeOnly?: boolean } = {},
): Promise<Map<string, MinuteBar[]>> {
  const out = new Map<string, MinuteBar[]>();
  const uniq = [...new Set(codes.filter(Boolean))];
  if (!uniq.length) return out;
  const files = listParquetFiles(mode, date.slice(0, 4));
  if (!files.length) return out;
  const cacheKey = `${mode}|${date}|${opts.closeOnly ? "c" : "f"}|${[...uniq].sort().join(",")}`;
  const gen0 = duckDbGeneration();
  const cached = localReadCache.get(cacheKey);
  if (cached && cached.gen === gen0) return cached.value;
  const from = `read_parquet([${files.map(sqlPath).join(",")}])`;
  const selectCols = opts.closeOnly
    ? "code, strftime(timestamp, '%Y-%m-%d %H:%M') AS t, close"
    : "code, strftime(timestamp, '%Y-%m-%d %H:%M') AS t, open, high, low, close, volume, amount";
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < uniq.length; i += 300) {
    const chunk = uniq.slice(i, i + 300);
    const ph = chunk.map(() => "?").join(",");
    const part = await duckQuery(
      `SELECT ${selectCols}
         FROM ${from}
        WHERE trade_date = CAST(? AS DATE) AND code IN (${ph})
        ORDER BY code, timestamp`,
      [date, ...chunk],
      { ...queryOpts(signal), timeoutMs: 60_000 },
    );
    rows.push(...part);
  }
  for (const r of rows) {
    const code = String(r.code ?? "").trim();
    const t = typeof r.t === "string" ? r.t.slice(0, 16) : "";
    if (!code || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) continue;
    const c = finiteNum(r.close);
    if (c === null || !(c > 0)) continue;
    let bar: MinuteBar;
    if (opts.closeOnly) {
      bar = { t, o: c, h: c, l: c, c, v: null, amount: null };
    } else {
      const o = finiteNum(r.open), h = finiteNum(r.high), l = finiteNum(r.low);
      if (o === null || h === null || l === null) continue;
      if (!(o > 0 && h > 0 && l > 0)) continue;
      bar = { t, o, h, l, c, v: finiteNum(r.volume), amount: finiteNum(r.amount) };
    }
    const arr = out.get(code);
    if (arr) arr.push(bar);
    else out.set(code, [bar]);
  }
  if (localReadCache.size >= 8) {
    const first = localReadCache.keys().next().value;
    if (first !== undefined) localReadCache.delete(first);
  }
  localReadCache.set(cacheKey, { gen: duckDbGeneration(), value: out });
  return out;
}

// ---------------------------------------------------------------- 同花顺分钟缓存
function cacheFilePath(ctx: ServiceContext, date: string, code: string, mode: MinuteMode): string {
  return safePath(ctx, "stock-review", "minute", date, `${code}_${mode}.json`);
}

function parseBars(raw: unknown): MinuteBar[] | null {
  if (!Array.isArray(raw)) return null;
  const byTime = new Map<string, MinuteBar>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const t = typeof r.t === "string" ? r.t.slice(0, 16) : "";
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) continue;
    const o = finiteNum(r.o), h = finiteNum(r.h), l = finiteNum(r.l), c = finiteNum(r.c);
    if (o === null || h === null || l === null || c === null) continue;
    if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
    byTime.set(t, { t, o, h, l, c, v: finiteNum(r.v), amount: finiteNum(r.amount) });
  }
  if (!byTime.size) return null;
  return [...byTime.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

function readThsCache(ctx: ServiceContext, date: string, code: string, mode: MinuteMode): MinuteBar[] | null {
  let file: string;
  try {
    file = cacheFilePath(ctx, date, code, mode);
  } catch {
    return null;
  }
  const st = safeLstat(file);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (doc.date !== date || doc.code !== code || doc.mode !== mode) return null;
    // 旧缓存没有 symbol(前缀校验)字段:直接视为未命中重新取,避免遗留的错配数据(如把指数当个股)继续被读到
    if (doc.symbol !== thsStockSymbol(code)) return null;
    return parseBars(doc.bars);
  } catch {
    return null;
  }
}

function writeThsCache(ctx: ServiceContext, date: string, code: string, mode: MinuteMode, bars: MinuteBar[]): void {
  try {
    const file = cacheFilePath(ctx, date, code, mode);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    safePath(ctx, "stock-review", "minute", date, `${code}_${mode}.json`);
    const doc = { date, code, mode, symbol: thsStockSymbol(code), source: "ths_kline", fetched_at: new Date().toISOString(), bars };
    fs.writeFileSync(file, JSON.stringify(doc), { encoding: "utf8", mode: 0o644 });
    try { fs.chmodSync(file, 0o644); } catch { /* ignore */ }
  } catch {
    // 缓存写不了不影响本次返回
  }
}

export interface ThsFetchResult {
  ok: boolean;
  bars: MinuteBar[];
  reason?: string;
  /** 实际读到的 raw 文件(相对 dataRoot,仅诊断) */
  raw_file?: string;
}

function parseThsRows(doc: unknown, date: string, code: string, symbol = ""): MinuteBar[] | null {
  const rows = Array.isArray(doc)
    ? doc
    : doc && typeof doc === "object" && Array.isArray((doc as { rows?: unknown }).rows)
      ? ((doc as { rows: unknown[] }).rows)
      : null;
  if (!rows) return null;
  const byTime = new Map<string, MinuteBar>();
  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const dtRaw = r.datetime ?? r.date;
    if (typeof dtRaw !== "string") continue;
    const t = dtRaw.trim().slice(0, 16);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) continue;
    if (t.slice(0, 10) !== date) continue;
    const rawCode = r.code;
    if (rawCode !== undefined && rawCode !== null && String(rawCode).trim()) {
      const raw = String(rawCode).trim().toLowerCase();
      const digits = raw.replace(/\D/g, "");
      if (!digits || !digits.endsWith(code)) continue;
      // 上游带了交易所前缀时必须与请求一致,否则就是把 sh000688(指数)当成 sz000688(个股)
      const prefix = /^(sh|sz|bj)/.exec(raw)?.[1];
      if (prefix && symbol && prefix !== symbol.slice(0, 2)) continue;
    }
    const o = finiteNum(r.open), h = finiteNum(r.high), l = finiteNum(r.low), c = finiteNum(r.close);
    if (o === null || h === null || l === null || c === null) continue;
    if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
    byTime.set(t, { t, o, h, l, c, v: finiteNum(r.volume), amount: finiteNum(r.amount) });
  }
  if (!byTime.size) return null;
  return [...byTime.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

function candidatesFromEnvelope(env: Record<string, unknown>): string[] {
  const out: string[] = [];
  const extra = env.extra && typeof env.extra === "object" && !Array.isArray(env.extra)
    ? (env.extra as Record<string, unknown>)
    : {};
  const rawFiles = Array.isArray(extra.raw_files) ? extra.raw_files : [];
  for (const x of rawFiles) if (typeof x === "string" && x.trim()) out.push(x.trim());
  const evidence = Array.isArray(env.evidence) ? env.evidence : [];
  for (const e of evidence) {
    if (!e || typeof e !== "object") continue;
    const rr = (e as { raw_ref?: unknown }).raw_ref;
    if (typeof rr === "string" && rr.trim()) out.push(rr.trim());
  }
  return [...new Set(out)];
}

/**
 * 从同花顺 `ths_kline` 取一只股票一天的分钟线(先查本地缓存,再拉取并写缓存)。
 * 不抛网络/上游错误:失败返回 {ok:false, reason} 由调用方汇总成缺口。
 */
export async function fetchThsMinute(
  ctx: ServiceContext,
  date: string,
  code: string,
  mode: MinuteMode,
  signal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<ThsFetchResult> {
  const cached = readThsCache(ctx, date, code, mode);
  if (cached?.length) return { ok: true, bars: cached };

  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  timer.unref?.();
  try {
    const symbol = thsStockSymbol(code);
    let result;
    try {
      result = await fetchEndpoint(ctx, {
        endpoint: "ths_kline",
        symbol,
        args: { period: mode, adjust: "", start: date, end: date },
        session: "stock-review",
        consistency: { mode: "prefer_cache" },
        signal: ctrl.signal,
        timeout_ms: timeoutMs,
      });
    } catch (e) {
      if (signal?.aborted) throw new ServiceError("cancelled", "已取消");
      if (timedOut) return { ok: false, bars: [], reason: `同花顺 ${mode} 分钟线取数超时(${timeoutMs}ms)` };
      if (e instanceof ServiceError && e.code === "cancelled") throw e;
      return { ok: false, bars: [], reason: e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160) };
    }
    const env = (result.envelope ?? {}) as Record<string, unknown>;
    const status = typeof env.status === "string" ? env.status : "";
    if (status !== "ok" && status !== "partial") {
      return { ok: false, bars: [], reason: failedNote(env) || `同花顺返回 ${status || "未知状态"}` };
    }
    const candidates = candidatesFromEnvelope(env).filter((x) => /\.json$/i.test(x));
    // 优先 extracted_ths_* 的 raw 文件,其余 .json 作为兜底
    candidates.sort((a, b) => Number(/extracted_ths/i.test(b)) - Number(/extracted_ths/i.test(a)));
    let bars: MinuteBar[] | null = null;
    let rawFile: string | undefined;
    for (const cand of candidates) {
      if (path.isAbsolute(cand) || cand.includes("..")) continue;
      const tries: string[] = [];
      try { tries.push(safePath(ctx, "mcp", "stock-review", cand)); } catch { /* ignore */ }
      if (typeof result.out_dir === "string" && result.out_dir && !path.isAbsolute(result.out_dir)) {
        try { tries.push(safePath(ctx, result.out_dir, cand)); } catch { /* ignore */ }
      }
      for (const file of tries) {
        const st = safeLstat(file);
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        try {
          const doc = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
          const parsed = parseThsRows(doc, date, code, symbol);
          if (parsed?.length) {
            bars = parsed;
            rawFile = path.relative(path.resolve(ctx.dataRoot), path.resolve(file)).split(path.sep).join("/");
            break;
          }
        } catch {
          // 换下一个 raw 文件
        }
      }
      if (bars) break;
    }
    if (!bars?.length) {
      return { ok: false, bars: [], reason: `同花顺 ${mode} 分钟线里没有 ${code} 在 ${date} 的数据` };
    }
    writeThsCache(ctx, date, code, mode, bars);
    return { ok: true, bars, ...(rawFile ? { raw_file: rawFile } : {}) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------- 图表用加载器
export interface LoadedMinute {
  bars: MinuteBar[];
  source: "local_minute" | "ths_kline" | null;
  sourceLabel: string;
  cached: boolean;
  notes: string[];
  gaps: string[];
}

export async function loadChartMinute(
  ctx: ServiceContext,
  date: string,
  code: string,
  mode: MinuteMode,
  signal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<LoadedMinute> {
  const notes: string[] = [];
  const gaps: string[] = [];
  const localMax = await localMinuteMaxDate(mode, signal).catch(() => null);
  if (localMax && date <= localMax) {
    try {
      const map = await readLocalMinuteDay(mode, date, [code], signal);
      const bars = map.get(code) ?? [];
      if (bars.length) {
        return { bars, source: "local_minute", sourceLabel: `本地分钟库(${minuteLabel(mode)})`, cached: true, notes, gaps };
      }
      gaps.push(`本地分钟库覆盖到 ${localMax},但 ${code} 在 ${date} 没有 ${minuteLabel(mode)}线(可能停牌或数据缺失)`);
    } catch (e) {
      if (signal?.aborted) throw new ServiceError("cancelled", "已取消");
      gaps.push(`读取本地分钟库失败(${e instanceof Error ? e.message.slice(0, 120) : String(e)}),改用同花顺分钟线`);
    }
  }
  const cached = readThsCache(ctx, date, code, mode);
  if (cached?.length) {
    notes.push(`使用本地缓存的同花顺 ${minuteLabel(mode)}线`);
    return { bars: cached, source: "ths_kline", sourceLabel: `同花顺 K 线(${minuteLabel(mode)}线,本地缓存)`, cached: true, notes, gaps };
  }
  const fresh = await fetchThsMinute(ctx, date, code, mode, signal, timeoutMs);
  if (fresh.ok) {
    if (gaps.length) notes.push(`本地无行,已改用同花顺 ${minuteLabel(mode)}线`);
    return { bars: fresh.bars, source: "ths_kline", sourceLabel: `同花顺 K 线(${minuteLabel(mode)}线)`, cached: false, notes, gaps };
  }
  gaps.push(`同花顺 ${minuteLabel(mode)}线没取到(${fresh.reason ?? "原因不明"})`);
  if (mode === "m1") {
    gaps.push("同花顺 1 分钟线约覆盖近 2 个月;更早的日期请补本地 1 分钟库,或改看 5 分钟线");
  } else {
    gaps.push("同花顺 5 分钟线约覆盖近 10 个月;更早的日期请补本地 5 分钟库");
  }
  return { bars: [], source: null, sourceLabel: "", cached: false, notes, gaps };
}

// ---------------------------------------------------------------- 联动用批量加载器
export interface BulkMinuteResult {
  bars: Map<string, MinuteBar[]>;
  source: "local_minute" | "ths_kline" | "mixed" | "none";
  localMaxDate: string | null;
  missing: { code: string; reason: string }[];
  cachedCount: number;
  gaps: string[];
}

/**
 * 分时联动用:按日期取池内全部股票的 1 分钟线。
 * - date <= 本地分钟库最大日期:一次查本地 parquet,缺的股票如实记为缺失(不回落同花顺);
 * - 否则:按需从同花顺拉取(本地缓存优先,并发 4,逐只超时,失败跳过并记缺口)。
 */
export async function loadMinuteBulkForLinkage(
  ctx: ServiceContext,
  date: string,
  codes: string[],
  signal?: AbortSignal,
  opts: { concurrency?: number; timeoutMs?: number } = {},
): Promise<BulkMinuteResult> {
  const uniq = [...new Set(codes.filter(Boolean))];
  const gaps: string[] = [];
  const missing: { code: string; reason: string }[] = [];
  const localMaxDate = await localMinuteMaxDate("m1", signal).catch(() => null);
  if (localMaxDate && date <= localMaxDate) {
    let map = new Map<string, MinuteBar[]>();
    try {
      map = await readLocalMinuteDay("m1", date, uniq, signal, { closeOnly: true });
    } catch (e) {
      if (signal?.aborted) throw new ServiceError("cancelled", "已取消");
      gaps.push(`读取本地 1 分钟库失败(${e instanceof Error ? e.message.slice(0, 120) : String(e)})`);
    }
    const bars = new Map<string, MinuteBar[]>();
    for (const code of uniq) {
      const arr = map.get(code);
      if (arr?.length) bars.set(code, arr);
      else missing.push({ code, reason: "本地 1 分钟库该日无此股数据" });
    }
    if (missing.length) gaps.push(`${missing.length} 只股票在本地 1 分钟库没有 ${date} 的数据(可能停牌或缺失)`);
    return { bars, source: bars.size ? "local_minute" : "none", localMaxDate, missing, cachedCount: 0, gaps };
  }

  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let cachedCount = 0;
  const results = await pool(uniq, concurrency, async (code) => {
    if (signal?.aborted) throw new ServiceError("cancelled", "已取消");
    const cached = readThsCache(ctx, date, code, "m1");
    if (cached?.length) return { code, bars: cached, cached: true, reason: "" };
    try {
      const r = await fetchThsMinute(ctx, date, code, "m1", signal, timeoutMs);
      return { code, bars: r.bars, cached: false, reason: r.ok ? "" : (r.reason ?? "没取到") };
    } catch (e) {
      if (signal?.aborted) throw e;
      return { code, bars: [] as MinuteBar[], cached: false, reason: e instanceof Error ? e.message.slice(0, 120) : String(e) };
    }
  });
  const bars = new Map<string, MinuteBar[]>();
  for (const r of results) {
    if (r.bars.length) {
      bars.set(r.code, r.bars);
      if (r.cached) cachedCount++;
    } else {
      missing.push({ code: r.code, reason: r.reason || "同花顺没返回数据" });
    }
  }
  if (missing.length) {
    const sample = missing.slice(0, 5).map((m) => `${m.code}(${m.reason})`).join("; ");
    gaps.push(`${missing.length}/${uniq.length} 只股票的 1 分钟线没取到${missing.length > 5 ? "等" : ""}:${sample}`);
  }
  const source: BulkMinuteResult["source"] = bars.size === 0 ? "none" : cachedCount === bars.size ? "ths_kline" : "ths_kline";
  return { bars, source, localMaxDate, missing, cachedCount, gaps };
}
