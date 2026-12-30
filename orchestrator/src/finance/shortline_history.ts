/**
 * 短线历史端点本地上下文构建(P0-1):
 * 已收盘、DuckDB 覆盖的交易日,从本地历史库(zt_pool / zb_pool / dt_pool + daily + trading_calendar
 * + stock_industry)组装一份 JSON 上下文,经子进程环境变量交给现有 Python 计算逻辑,
 * 让 cn_shortline_* 历史请求完全不访问东财 / 同花顺 / 问财 / 深交所日历。
 *
 * 约定:
 * - 只读、不联网;DuckDB 未配置时返回 null(保持旧实时路径);
 * - 未定稿(今日盘中/DB 未写入) / 未来 / 非交易日 / 池覆盖范围外返回 null(不误路由);
 * - 上下文文件内容寻址写进 dataRoot/state/shortline-local/(0600,原子 rename),不把路径写进响应/日志;
 * - 池子默认排除 ST(与 history_derived.loadDuckPool 口径一致);缺行情不补 0;
 * - 来源/口径差异由 Python mapper 在 extra / 证据 note 标明。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchEnv } from "../config.ts";
import { fetchProcessEnvOverrides, runFetchProcess } from "../fetch_process.ts";
import { redact } from "../service_redact.ts";
import type { FetchResult } from "../service.ts";
import {
  HistoryDbError,
  duckQuery,
  duckDbGeneration,
  duckHasTable,
  isDuckDbHistoryEnabled,
  type DuckRow,
} from "./history_duckdb.ts";
import {
  coverageReferenceDay,
  type HistoryReadOptions,
} from "./history_coverage.ts";
import {
  compactHistoryDate,
  finiteNumber,
  normalizeHistoryDate,
  roundTo,
} from "./history_store.ts";
import {
  historyRequiredTablesForEndpoint,
  isShortlineLocalEndpoint as isPolicyShortlineLocalEndpoint,
  loadHistoryPolicy,
  type HistoryTableName,
} from "./history_policy.ts";
import {
  boardsNorm,
  loadDuckPoolCoverage,
  loadIndustryMap,
  mapDuckPoolRow,
  normalizeSealHms,
  poolRowIsSt,
  prevMemberRet,
  type DailySnapshot,
  type DuckPoolRow,
  type DuckPoolTable,
} from "./history_derived.ts";

export const SHORTLINE_LOCAL_CONTEXT_ENV = "ASTOCK_SHORTLINE_LOCAL_CONTEXT";

export function isShortlineLocalEndpoint(endpoint: string): boolean {
  return isPolicyShortlineLocalEndpoint(endpoint);
}

type PoolKind = "zt" | "zb" | "dt";
const POOL_TABLE: Record<PoolKind, DuckPoolTable> = { zt: "zt_pool", zb: "zb_pool", dt: "dt_pool" };
const POOL_COLUMNS: Record<DuckPoolTable, string> = {
  zt_pool: "date, 代码, 名称, 连续涨停天数, 首次涨停时间, 最近涨停时间, 涨停打开次数, 涨停原因, 最新价, 当日涨跌幅, 封单金额, 涨停成交额_万, 几天几板",
  zb_pool: "date, 代码, 名称, 首次涨停时间, 最近涨停时间, 涨停打开次数, 最新价, 涨跌幅, 涨停成交额_万",
  dt_pool: "date, 代码, 名称, 是否ST, 所属行业, 连续跌停天数, 首次跌停时间, 最近跌停时间, 跌停打开次数, 收盘价, 涨跌幅, 封单金额, 成交额, 换手率, 流通市值",
  yzt_pool: "date, 代码, 名称, 首次涨停时间, 涨停打开次数, 最新价, 涨跌幅, 涨停成交额_万",
};

interface PoolDayEntry {
  exists: boolean;
  covered: boolean;
  minDate: string | null;
  maxDate: string | null;
  allRows: DuckPoolRow[];
  rows: DuckPoolRow[];
  excludedSt: number;
}

let poolDayCache: { gen: string; map: Map<string, PoolDayEntry> } = { gen: "", map: new Map() };
let columnsCache: { gen: string; map: Map<string, string[]> } = { gen: "", map: new Map() };
let quotesCache: { gen: string; map: Map<string, Map<string, { close: number | null; adjFactor: number | null }>> } = {
  gen: "",
  map: new Map(),
};
let stCodesCache: { gen: string; map: Map<string, Set<string>> } = { gen: "", map: new Map() };

function cacheGen(): string {
  return duckDbGeneration();
}

function lookupPoolDay(table: DuckPoolTable, iso: string, variant = "full"): PoolDayEntry | undefined {
  const gen = cacheGen();
  if (poolDayCache.gen !== gen) {
    poolDayCache = { gen, map: new Map() };
  }
  return poolDayCache.map.get(`${table}|${iso}|${variant}`);
}

function storePoolDay(table: DuckPoolTable, iso: string, entry: PoolDayEntry, variant = "full"): void {
  const gen = cacheGen();
  if (poolDayCache.gen !== gen) {
    poolDayCache = { gen, map: new Map() };
  }
  poolDayCache.map.set(`${table}|${iso}|${variant}`, entry);
}

async function tableColumns(table: string, opts: HistoryReadOptions): Promise<string[]> {
  const gen = cacheGen();
  if (columnsCache.gen !== gen) columnsCache = { gen, map: new Map() };
  const hit = columnsCache.map.get(table);
  if (hit) return hit;
  const rows = await duckQuery(
    "SELECT column_name FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = ? ORDER BY column_name",
    [table],
    opts,
  );
  const cols = rows.map((r) => String(r.column_name ?? "")).filter(Boolean);
  const nowGen = cacheGen();
  if (columnsCache.gen !== nowGen) columnsCache = { gen: nowGen, map: new Map() };
  columnsCache.map.set(table, cols);
  return cols;
}

/** 批量取若干交易日的 ST 代码集合(daily.is_st=1);按代次 + 日期缓存。 */
async function loadDailyStCodes(isos: string[], opts: HistoryReadOptions): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const uniq = [...new Set(isos.filter((d) => normalizeHistoryDate(d) !== null))];
  if (!uniq.length) return out;
  const gen = cacheGen();
  if (stCodesCache.gen !== gen) stCodesCache = { gen, map: new Map() };
  const missing: string[] = [];
  for (const iso of uniq) {
    const hit = stCodesCache.map.get(iso);
    if (hit) out.set(iso, hit);
    else missing.push(iso);
  }
  if (!missing.length) return out;
  if (!(await duckHasTable("daily", opts))) {
    for (const iso of missing) out.set(iso, new Set());
    return out;
  }
  const sortedMissing = [...missing].sort();
  const lo = sortedMissing[0]!;
  const hi = sortedMissing[sortedMissing.length - 1]!;
  const want = new Set(missing);
  const rows = await duckQuery(
    "SELECT trade_date, code FROM daily WHERE trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) AND is_st = 1",
    [lo, hi],
    opts,
  );
  const byDate = new Map<string, Set<string>>();
  for (const iso of missing) byDate.set(iso, new Set());
  for (const r of rows) {
    const rawDate = r.trade_date === undefined || r.trade_date === null ? null : String(r.trade_date);
    const iso = normalizeHistoryDate(rawDate ? rawDate.slice(0, 10) : null);
    if (!iso || !want.has(iso)) continue;
    const code = String(r.code ?? "").trim();
    if (!code) continue;
    const set = byDate.get(iso) ?? new Set<string>();
    set.add(code);
    byDate.set(iso, set);
  }
  const nowGen = cacheGen();
  if (stCodesCache.gen !== nowGen) stCodesCache = { gen: nowGen, map: new Map() };
  for (const [iso, set] of byDate) {
    stCodesCache.map.set(iso, set);
    out.set(iso, set);
  }
  return out;
}

/** 批量加载若干日期的池子,按代次 + 日期缓存;ST 过滤用 daily.is_st(按日批量查询 ST 代码,避免全表 join)。 */
async function loadPoolDays(
  table: DuckPoolTable,
  isos: string[],
  opts: HistoryReadOptions,
  selectColumns?: string,
  variant = "full",
): Promise<Map<string, PoolDayEntry>> {
  const out = new Map<string, PoolDayEntry>();
  const uniq = [...new Set(isos.filter((d) => normalizeHistoryDate(d) !== null))];
  if (!uniq.length) return out;
  // 覆盖上限随 referenceNow(今日/历史高水位)变化,缓存键带参考日避免前后收盘串用。
  const cacheVariant = `${variant}|${coverageReferenceDay(opts)}`;
  const missing: string[] = [];
  for (const iso of uniq) {
    const hit = lookupPoolDay(table, iso, cacheVariant);
    if (hit) out.set(iso, hit);
    else missing.push(iso);
  }
  if (!missing.length) return out;
  if (!(await duckHasTable(table, opts))) {
    throw new HistoryDbError("unavailable", `历史数据库缺少表 ${table}`);
  }
  const { minDate, maxDate } = await loadDuckPoolCoverage(table, opts);
  const inRange: string[] = [];
  for (const iso of missing) {
    const covered = Boolean(minDate && maxDate && iso >= minDate && iso <= maxDate);
    if (!covered) {
      const entry: PoolDayEntry = { exists: true, covered: false, minDate, maxDate, allRows: [], rows: [], excludedSt: 0 };
      storePoolDay(table, iso, entry, cacheVariant);
      out.set(iso, entry);
    } else {
      inRange.push(iso);
    }
  }
  if (inRange.length) {
    const compactDates = inRange.map((iso) => compactHistoryDate(iso)).sort();
    const lo = compactDates[0]!;
    const hi = compactDates[compactDates.length - 1]!;
    const want = new Set(inRange);
    const rows = await duckQuery(
      `SELECT ${selectColumns ?? POOL_COLUMNS[table]} FROM ${table} z WHERE z.date BETWEEN ? AND ? ORDER BY z.date, z.代码`,
      [lo, hi],
      opts,
    );
    const stSets = await loadDailyStCodes(inRange, opts);
    const byDate = new Map<string, DuckRow[]>();
    for (const r of rows) {
      const iso = normalizeHistoryDate(String(r.date ?? "").trim());
      if (!iso || !want.has(iso)) continue;
      const list = byDate.get(iso) ?? [];
      list.push(r);
      byDate.set(iso, list);
    }
    for (const iso of inRange) {
      const dayRows = byDate.get(iso) ?? [];
      const stSet = stSets.get(iso) ?? new Set<string>();
      const dailyHasSt = stSet.size > 0;
      const allRows: DuckPoolRow[] = dayRows.map((r) => mapDuckPoolRow(table, r));
      const filtered = allRows.filter((r) => {
        if (dailyHasSt) return !stSet.has(r.code);
        const noDaily: DailySnapshot = { available: false, stMap: new Map(), prices: new Map() };
        return !poolRowIsSt(r.code, r.name, table === "dt_pool" ? "" : r.reason, noDaily, r.dtFlag);
      });
      const entry: PoolDayEntry = {
        exists: true,
        covered: true,
        minDate,
        maxDate,
        allRows,
        rows: filtered,
        excludedSt: allRows.length - filtered.length,
      };
      storePoolDay(table, iso, entry, cacheVariant);
      out.set(iso, entry);
    }
  }
  return out;
}

/** 按日期 + 代码取 daily 的 close/adj_factor(仅取需要的代码,不拉全市场 5200 行)。 */
async function loadDailyQuotes(
  iso: string,
  codes: string[],
  opts: HistoryReadOptions,
): Promise<Map<string, { close: number | null; adjFactor: number | null }>> {
  const uniq = [...new Set(codes.filter(Boolean))].sort();
  const out = new Map<string, { close: number | null; adjFactor: number | null }>();
  if (!uniq.length) return out;
  const key = `${iso}|${uniq.join(",")}`;
  const gen = cacheGen();
  if (quotesCache.gen !== gen) quotesCache = { gen, map: new Map() };
  const hit = quotesCache.map.get(key);
  if (hit) return new Map(hit);
  if (!(await duckHasTable("daily", opts))) return out;
  const ph = uniq.map(() => "?").join(",");
  const rows = await duckQuery(
    `SELECT code, close, adj_factor FROM daily WHERE trade_date = CAST(? AS DATE) AND code IN (${ph})`,
    [iso, ...uniq],
    opts,
  );
  for (const r of rows) {
    const code = String(r.code ?? "").trim().padStart(6, "0");
    if (!/^\d{6}$/.test(code)) continue;
    out.set(code, { close: finiteNumber(r.close), adjFactor: finiteNumber(r.adj_factor) });
  }
  const nowGen = cacheGen();
  if (quotesCache.gen !== nowGen) quotesCache = { gen: nowGen, map: new Map() };
  if (quotesCache.map.size > 200) quotesCache.map.clear();
  quotesCache.map.set(key, out);
  return new Map(out);
}

function sealHhmmss(v: string): string {
  return normalizeSealHms(v).replaceAll(":", "");
}

function sealSortKey(v: string): string {
  return sealHhmmss(v) || "999999";
}

function roundMoney(n: number): number {
  return Number(n.toFixed(2));
}

function mapZtRows(rows: DuckPoolRow[], industry: Map<string, string>): Record<string, unknown>[] {
  return [...rows]
    .sort((a, b) => sealSortKey(a.seal).localeCompare(sealSortKey(b.seal)) || a.code.localeCompare(b.code))
    .map((r) => ({
      code: r.code,
      name: r.name,
      ret: r.pct,
      close: r.price,
      turnover: r.turnover,
      sector: r.industry || industry.get(r.code) || "",
      amount: r.amountWan === null ? null : roundMoney(r.amountWan * 10000),
      float_cap: r.floatCap,
      seal_fund: r.sealFund,
      first_seal: sealHhmmss(r.seal),
      last_seal: sealHhmmss(r.lastSeal),
      broken_times: r.broken ?? 0,
      boards: r.boards ?? 1,
      zt_stat: r.ztStat.trim() || null,
    }));
}

function mapZbRows(rows: DuckPoolRow[], industry: Map<string, string>): Record<string, unknown>[] {
  return [...rows]
    .sort((a, b) => sealSortKey(a.seal).localeCompare(sealSortKey(b.seal)) || a.code.localeCompare(b.code))
    .map((r) => ({
      code: r.code,
      name: r.name,
      ret: r.pct,
      close: r.price,
      turnover: r.turnover,
      sector: r.industry || industry.get(r.code) || "",
      limit_price: null,
      first_seal: sealHhmmss(r.seal),
      broken_times: r.broken ?? 0,
      amplitude: null,
      zt_stat: r.ztStat.trim() || null,
    }));
}

function mapDtRows(rows: DuckPoolRow[], industry: Map<string, string>): Record<string, unknown>[] {
  return [...rows]
    .sort((a, b) => {
      const fa = a.sealFund ?? Number.POSITIVE_INFINITY;
      const fb = b.sealFund ?? Number.POSITIVE_INFINITY;
      return fa === fb ? a.code.localeCompare(b.code) : fa - fb;
    })
    .map((r) => ({
      code: r.code,
      name: r.name,
      ret: r.pct,
      close: r.price,
      turnover: r.turnover,
      sector: r.industry || industry.get(r.code) || "",
      seal_fund: r.sealFund,
      last_seal: sealHhmmss(r.lastSeal),
      consec_dt: r.boards ?? 1,
      open_times: r.broken ?? 0,
    }));
}

function normalizeReason(v: string): string {
  return String(v ?? "").trim().replace(/\./g, "+");
}

/** 在 dataRoot 下准备上下文缓存目录;拒绝符号链接与越界路径。 */
function ensureContextDir(dataRoot: string): string {
  const root = path.resolve(dataRoot);
  const dir = path.resolve(root, "state", "shortline-local");
  if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error("本地上下文目录越界");
  if (fs.existsSync(root)) {
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error("用户数据区不可用");
  } else {
    fs.mkdirSync(root, { recursive: true });
  }
  let cur = root;
  for (const seg of ["state", "shortline-local"]) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) throw new Error("本地上下文目录不可用");
      if (!st.isDirectory()) throw new Error("本地上下文路径不可用");
    }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(root);
  const realDir = fs.realpathSync(dir);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) throw new Error("本地上下文目录越界");
  return dir;
}

function pruneContextDir(dir: string): void {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    if (names.length <= 600) return;
    const withTime = names
      .map((name) => {
        const p = path.join(dir, name);
        try {
          const st = fs.lstatSync(p);
          return st.isFile() && !st.isSymbolicLink() ? { p, t: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is { p: string; t: number } => x !== null)
      .sort((a, b) => a.t - b.t);
    for (const x of withTime.slice(0, Math.max(0, withTime.length - 500))) fs.unlinkSync(x.p);
  } catch {
    /* 清理失败不影响主流程 */
  }
}

function parsePositiveInt(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(30, Math.trunc(n)));
}

function rawDateArg(args: Record<string, unknown>): string | null {
  for (const k of ["date", "trade_date", "date_compact"]) {
    const v = args[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return null;
}

/**
 * 为一次短线历史请求构建本地上下文文件;返回绝对路径。
 * 不适用(未配置 DuckDB / 未定稿(今日盘中或 DB 未写入) / 未来 / 非交易日 / 池覆盖范围外)返回 null。
 * DuckDB 不可用 / 维护锁 / 锁冲突等抛 HistoryDbError(由 service 做成 history_<code> 错误)。
 */
export async function buildShortlineLocalContext(
  dataRoot: string,
  endpoint: string,
  args: Record<string, unknown> | null | undefined,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<string | null> {
  if (!isShortlineLocalEndpoint(endpoint)) return null;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const rawDate = rawDateArg(args);
  if (!rawDate) return null;
  const iso = normalizeHistoryDate(rawDate);
  if (!iso) return null;
  if (!isDuckDbHistoryEnabled()) return null;
  const opts: HistoryReadOptions = { ...(signal ? { signal } : {}), referenceNow: now };
  if (signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");

  // 端点依赖:池子表 / 日期集合 / 原因日期 / 是否需要昨日涨停表现
  const needsSettled = new Set([
    "cn_shortline_emotion", "cn_shortline_daily", "cn_shortline_settled", "cn_shortline_facts",
    "cn_shortline_board_ladder", "cn_shortline_structure",
  ]).has(endpoint);
  const requiredTables: HistoryTableName[] = (historyRequiredTablesForEndpoint(endpoint) ?? ["daily", "zt_pool"]).filter(
    (t): t is HistoryTableName => t !== "trading_calendar",
  );

  // 统一 settled / 覆盖判定:已定稿日期(含今天收盘后且 DB 已写入)读 DB;今日盘中/未覆盖/非交易日走实时。
  const policy = await loadHistoryPolicy(requiredTables, now, opts);
  const decision = policy.decision(iso, requiredTables);
  if (decision.error_code) {
    throw new HistoryDbError(decision.error_code, decision.error_message ?? "历史数据库不可用");
  }
  if (!decision.settled) return null;

  const calendar = [...policy.calendar.dates].sort();
  if (!calendar.includes(iso)) return null;

  const poolTables = requiredTables.filter((t): t is DuckPoolTable => t.endsWith("_pool"));
  const range = policy.range(requiredTables);
  if (!range.available || !range.minDate || !range.maxDate) return null;
  const coverageMin = range.minDate;
  if (iso < coverageMin) return null;
  // 池表覆盖起点(2024-01-02)之前的日期不属于本地定稿范围:窗口裁剪到覆盖区间内(不先判定本地再失败回退)
  const tradeDates = calendar.filter((d) => d <= iso && d >= coverageMin).slice(-200);
  if (!tradeDates.length || tradeDates[tradeDates.length - 1] !== iso) return null;
  const prevIso = (() => {
    const earlier = tradeDates.filter((d) => d < iso);
    return earlier.length ? earlier[earlier.length - 1]! : null;
  })();

  // 每个端点需要哪些日期、哪些池子、哪些日期的涨停原因
  const poolDates: Record<PoolKind, string[]> = { zt: [], zb: [], dt: [] };
  const reasonDates: string[] = [];
  let settledDate: string | null = null;
  const addDate = (kind: PoolKind, d: string | null) => {
    if (d && !poolDates[kind].includes(d)) poolDates[kind].push(d);
  };
  switch (endpoint) {
    case "cn_shortline_emotion": {
      addDate("zt", prevIso);
      addDate("zt", iso);
      settledDate = iso;
      break;
    }
    case "cn_shortline_daily": {
      addDate("zt", prevIso);
      addDate("zt", iso);
      addDate("zb", iso);
      settledDate = iso;
      break;
    }
    case "cn_shortline_settled": {
      settledDate = iso;
      break;
    }
    case "cn_shortline_facts": {
      addDate("zt", prevIso);
      addDate("zt", iso);
      addDate("zb", iso);
      addDate("dt", iso);
      settledDate = iso;
      break;
    }
    case "cn_shortline_themes": {
      for (const d of [prevIso, iso]) {
        addDate("zt", d);
        addDate("zb", d);
        addDate("dt", d);
        if (d && !reasonDates.includes(d)) reasonDates.push(d);
      }
      break;
    }
    case "cn_shortline_firstboard": {
      addDate("zt", iso);
      reasonDates.push(iso);
      break;
    }
    case "cn_shortline_board_ladder": {
      addDate("zt", prevIso);
      addDate("zt", iso);
      addDate("zb", iso);
      addDate("dt", iso);
      reasonDates.push(iso);
      settledDate = iso;
      break;
    }
    case "cn_shortline_structure": {
      addDate("zt", iso);
      addDate("zb", iso);
      addDate("dt", iso);
      settledDate = iso;
      break;
    }
    case "cn_shortline_cycle": {
      const lookback = parsePositiveInt(args.lookback, 10);
      const n = Math.min(Math.max(lookback, 1), 30);
      const window = tradeDates.slice(-n);
      for (const d of window) {
        addDate("zt", d);
        addDate("zb", d);
      }
      break;
    }
    case "cn_shortline_theme_rotation": {
      const days = parsePositiveInt(args.days, 5);
      const n = Math.min(Math.max(days, 1), 10);
      const window = tradeDates.slice(-n);
      for (const d of window) {
        addDate("zt", d);
        if (!reasonDates.includes(d)) reasonDates.push(d);
      }
      break;
    }
    default:
      return null;
  }

  // 池子加载(批量 + 缓存)
  if (needsSettled && prevIso && !poolDates.zt.includes(prevIso)) poolDates.zt.push(prevIso);

  const ztSelect = endpoint === "cn_shortline_cycle"
    ? "date, 代码, 连续涨停天数"
    : endpoint === "cn_shortline_theme_rotation"
      ? "date, 代码, 名称, 连续涨停天数, 涨停原因"
      : undefined;
  const zbSelect = endpoint === "cn_shortline_cycle" ? "date, 代码" : undefined;
  // 不同列集合不能共用缓存(cycle 的极简行缺 name/reason,rotation 需要它们)
  const variant = endpoint === "cn_shortline_cycle" ? "cycle" : endpoint === "cn_shortline_theme_rotation" ? "rotation" : "full";
  const loaded: Record<PoolKind, Map<string, PoolDayEntry>> = {
    zt: await loadPoolDays("zt_pool", poolDates.zt, opts, ztSelect, variant),
    zb: await loadPoolDays("zb_pool", poolDates.zb, opts, zbSelect, variant),
    dt: await loadPoolDays("dt_pool", poolDates.dt, opts, undefined, variant),
  };

  // 行业映射:多日窗口(cycle / rotation)不需要行业;其余端点最多 2 天,加载后复用
  const needSector = endpoint !== "cn_shortline_cycle" && endpoint !== "cn_shortline_theme_rotation";
  const industryByDate = new Map<string, Map<string, string>>();
  const allPoolDates = [...new Set([...poolDates.zt, ...poolDates.zb, ...poolDates.dt])];
  if (needSector) {
    for (const d of allPoolDates) {
      const codes: string[] = [];
      for (const k of ["zt", "zb", "dt"] as const) {
        for (const r of loaded[k].get(d)?.rows ?? []) codes.push(r.code);
      }
      if (codes.length) industryByDate.set(d, await loadIndustryMap(codes, d, opts));
    }
  }

  // 昨日涨停股当日表现(前日 zt_pool + 当日 / 前日 daily 复权环比)
  interface SettledPayload { rows: Record<string, unknown>[]; fields: string[] }
  const settledMap: Record<string, SettledPayload> = {};
  if (needsSettled && settledDate) {
    const prevZtRows = prevIso ? (loaded.zt.get(prevIso)?.rows ?? []) : [];
    if (prevIso && prevZtRows.length) {
      const codes = prevZtRows.map((r) => r.code);
      const [prevQuotes, curQuotes] = await Promise.all([
        loadDailyQuotes(prevIso, codes, opts),
        loadDailyQuotes(settledDate, codes, opts),
      ]);
      let industry = industryByDate.get(prevIso);
      if (!industry) {
        industry = await loadIndustryMap(codes, prevIso, opts);
        industryByDate.set(prevIso, industry);
      }
      const rows = prevZtRows.map((r) => {
        const pq = prevQuotes.get(r.code);
        const cq = curQuotes.get(r.code);
        const calc = prevMemberRet(cq?.close ?? null, cq?.adjFactor ?? null, pq?.close ?? null, pq?.adjFactor ?? null);
        return {
          code: r.code,
          name: r.name,
          ret: calc.ret === null ? null : roundTo(calc.ret, 4),
          prev_boards: boardsNorm(r.boards),
          seal_time: sealHhmmss(r.seal),
          sector: industry!.get(r.code) ?? "",
          zt_stat: r.ztStat.trim() || null,
          close: null,
          limit_price: null,
          turnover: r.turnover,
        };
      });
      const fields = [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();
      settledMap[settledDate] = { rows, fields };
    }
  }

  // 组装 pool_days
  const poolDaysPayload: Record<string, Record<string, unknown>> = {};
  const allNeededDates = new Set<string>([...allPoolDates]);
  for (const isoDay of allNeededDates) {
    const entry: Record<string, unknown> = {};
    const industry = industryByDate.get(isoDay) ?? new Map<string, string>();
    for (const kind of ["zt", "zb", "dt"] as const) {
      if (!poolDates[kind].includes(isoDay)) continue;
      const dayData = loaded[kind].get(isoDay);
      if (!dayData || !dayData.covered) {
        // 未覆盖/缺失写 null;覆盖内空池(空数组)写成 [](已知为空),两者在上下文中可区分。
        entry[kind] = null;
        continue;
      }
      if (kind === "zt") {
        if (endpoint === "cn_shortline_cycle") entry.zt = dayData.rows.map((r) => ({ code: r.code, boards: r.boards ?? 1 }));
        else if (endpoint === "cn_shortline_theme_rotation") entry.zt = dayData.rows.map((r) => ({ code: r.code, name: r.name, boards: r.boards ?? 1 }));
        else entry.zt = mapZtRows(dayData.rows, industry);
      } else if (kind === "zb") {
        entry.zb = endpoint === "cn_shortline_cycle" ? dayData.rows.map((r) => ({ code: r.code })) : mapZbRows(dayData.rows, industry);
      } else {
        entry.dt = mapDtRows(dayData.rows, industry);
      }
    }
    if (Object.keys(entry).length) poolDaysPayload[isoDay] = entry;
  }

  // 涨停原因(zt_pool.涨停原因:`.` 分隔转 `+` 适配 tags_of/clean_reason;缺失不编造)
  const reasonsPayload: Record<string, Record<string, string>> = {};
  for (const day of reasonDates) {
    const dayData = loaded.zt.get(day);
    if (!dayData || !dayData.covered) continue;
    const map: Record<string, string> = {};
    for (const r of dayData.rows) {
      const reason = normalizeReason(r.reason);
      if (reason && reason !== "-" && reason !== "暂无") map[r.code] = reason;
    }
    reasonsPayload[day] = map;
  }

  const payload: Record<string, unknown> = {
    version: 1,
    source: "astock-history-duckdb",
    endpoint,
    date: iso,
    prev_date: prevIso,
    generated_at: new Date().toISOString(),
    trade_dates: tradeDates,
    pool_days: poolDaysPayload,
    reasons: reasonsPayload,
    settled: settledMap,
  };
  if (endpoint === "cn_shortline_structure") {
    payload.pool_fields = {
      zt: await tableColumns("zt_pool", opts),
      zb: await tableColumns("zb_pool", opts),
      dt: await tableColumns("dt_pool", opts),
    };
  }

  const json = JSON.stringify(payload);
  const hash = crypto.createHash("sha256").update(json).digest("hex").slice(0, 16);
  const safeEndpoint = endpoint.replace(/[^a-zA-Z0-9_]/g, "_");
  const dir = ensureContextDir(dataRoot);
  const file = path.join(dir, `${iso}-${safeEndpoint}-${hash}.json`);
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, json, { mode: 0o600 });
    fs.renameSync(tmp, file);
    pruneContextDir(dir);
  }
  return file;
}

/** 测试/诊断用:清空进程内缓存(连接重置时代次已自动失效,仅显式重置时调用)。 */
export function clearShortlineHistoryCaches(): void {
  poolDayCache = { gen: "", map: new Map() };
  columnsCache = { gen: "", map: new Map() };
  quotesCache = { gen: "", map: new Map() };
  stCodesCache = { gen: "", map: new Map() };
}


function defaultRepoRoot(): string {
  return process.env.VRA_REPO_ROOT?.trim() || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function defaultPython(repoRoot: string): string {
  if (process.env.VRA_PYTHON?.trim()) return process.env.VRA_PYTHON.trim();
  const candidates = [
    path.join(repoRoot, ".venv", "bin", "python"),
    path.join(repoRoot, ".venv", "Scripts", "python.exe"),
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* 继续找 */
    }
  }
  return "python3";
}

/**
 * 直接调用方(冒烟/测试/`historyEndpointResult`)用:构建本地上下文并跑现有 Python 计算器,
 * 返回与 `FetchResult` 兼容的对象(不含 raw/fetch 落盘,不联网)。
 * 不适用(未定稿今日/未覆盖/非交易日/未配置 DuckDB)返回 null;DuckDB 错误按 HistoryDbError 抛出。
 */
export async function runShortlineLocalEndpoint(
  arg: string | { dataRoot: string; repoRoot?: string; python?: string },
  endpoint: string,
  args: Record<string, unknown> | null | undefined,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<FetchResult | null> {
  const dataRoot = typeof arg === "string" ? arg : arg.dataRoot;
  const repoRoot = (typeof arg === "string" ? undefined : arg.repoRoot) ?? defaultRepoRoot();
  const python = (typeof arg === "string" ? undefined : arg.python) ?? defaultPython(repoRoot);
  const contextPath = await buildShortlineLocalContext(dataRoot, endpoint, args, now, signal);
  if (!contextPath) return null;
  const scriptsDir = path.join(repoRoot, ".agents", "skills", "data-access", "scripts");
  const argv = [path.join(scriptsDir, "fetch_endpoint.py"), "--endpoint", endpoint];
  if (args && Object.keys(args).length) argv.push("--args", JSON.stringify(args));
  const extra: Record<string, string> = { ...fetchProcessEnvOverrides(), [SHORTLINE_LOCAL_CONTEXT_ENV]: contextPath };
  if (process.env.VRA_ALLOW_INSECURE_TLS) extra.VRA_ALLOW_INSECURE_TLS = process.env.VRA_ALLOW_INSECURE_TLS;
  const t0 = Date.now();
  const p = await runFetchProcess(python, argv, {
    cwd: repoRoot,
    env: fetchEnv(extra),
    timeout: 60_000,
    signal,
  });
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(p.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`短线历史本地计算器未输出合法 JSON(退出码 ${String(p.status)}):${redact(p.stderr || "", 200)}`);
  }
  const env = envelope as { extra?: unknown; fetched_at?: unknown };
  const extraObj = env.extra && typeof env.extra === "object" && !Array.isArray(env.extra) ? (env.extra as Record<string, unknown>) : {};
  env.extra = { ...extraObj, raw_binding: "duckdb", archive_derived: true };
  const fetchedAt = typeof env.fetched_at === "string" ? env.fetched_at : now.toISOString();
  return {
    envelope,
    exit_code: p.status,
    out_dir: "astock.db#shortline-local",
    duration_ms: Date.now() - t0,
    stderr_tail: redact(p.stderr || "", 300),
    cached: true,
    fetched_at: fetchedAt,
  };
}
