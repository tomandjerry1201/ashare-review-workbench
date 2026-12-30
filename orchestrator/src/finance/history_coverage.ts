/**
 * 历史库覆盖水位(统一口径,只读):
 * - 每张表实际行范围(MIN/MAX) + 表级完成水位(metadata: dataset_catalog.date_max / build_info 显式键)
 *   + 已完成的日历/日线高水位(历史尾部的合法空集);
 * - 今日的池表/LHB 0 行只有在该表自身有"今日已完成"证据(今日有行或表级元数据 date_max >= 今天)时
 *   才算覆盖内空集,不因为别的表今天有行就推断本表已写完(防部分写入造成假 0);
 * - 历史日期表尾无行:有显式表级元数据时以元数据为上限(元数据落后=可能未写完,不误判空集);
 *   无元数据时以"日历∩日线已完成交易日"高水位为上限;
 * - 所有缓存按 DuckDB generation + reference day 隔离,无独立时间戳;并发加载 single-flight。
 *
 * 本模块只读、不写盘、不联网。
 */
import {
  HistoryDbError,
  duckDbGeneration,
  duckHasTable,
  duckQuery,
  isDuckDbHistoryEnabled,
  type DuckQueryOptions,
} from "./history_duckdb.ts";

export const COVERAGE_TZ = "Asia/Shanghai";

/** 纯格式化(不依赖 notify/service 模块链,避免被 finance/plugin 间接引入时形成循环)。 */
function clockParts(now: Date): { day: string; hm: string } {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: COVERAGE_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(now)
        .map((p) => [p.type, p.value]),
    );
    return { day: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}` };
  } catch {
    const iso = now.toISOString();
    return { day: iso.slice(0, 10), hm: iso.slice(11, 16) };
  }
}

export interface HistoryReadOptions extends DuckQueryOptions {
  referenceNow?: Date;
}

export type CoverageTable =
  | "daily"
  | "trading_calendar"
  | "zt_pool"
  | "zb_pool"
  | "dt_pool"
  | "yzt_pool"
  | "lhb_events"
  | "lhb_seats"
  | "lhb_institution";

export const ALL_COVERAGE_TABLES: CoverageTable[] = [
  "daily",
  "trading_calendar",
  "zt_pool",
  "zb_pool",
  "dt_pool",
  "yzt_pool",
  "lhb_events",
  "lhb_seats",
  "lhb_institution",
];

const BATCH_TABLES = new Set<CoverageTable>([
  "zt_pool",
  "zb_pool",
  "dt_pool",
  "yzt_pool",
  "lhb_events",
  "lhb_seats",
  "lhb_institution",
]);

type DateFormat = "date" | "compact" | "iso";

const TABLE_SPEC: Record<CoverageTable, { col: string; format: DateFormat }> = {
  daily: { col: "trade_date", format: "date" },
  trading_calendar: { col: "trade_date", format: "date" },
  zt_pool: { col: "date", format: "compact" },
  zb_pool: { col: "date", format: "compact" },
  dt_pool: { col: "date", format: "compact" },
  yzt_pool: { col: "date", format: "compact" },
  lhb_events: { col: "trade_date", format: "iso" },
  lhb_seats: { col: "trade_date", format: "iso" },
  lhb_institution: { col: "trade_date", format: "iso" },
};

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACT_RE = /^\d{8}$/;

function normalizeDate(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (!s) return null;
  if (COMPACT_RE.test(s)) s = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (!ISO_RE.test(s)) return null;
  const dt = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== s) return null;
  return s;
}

function dateOfValue(format: DateFormat, v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const raw = String(v).trim();
  if (!raw) return null;
  if (format === "compact") return normalizeDate(raw);
  return normalizeDate(raw.slice(0, 10)) ?? normalizeDate(raw);
}

function parseLooseDate(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  const m = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(s);
  if (m) return normalizeDate(`${m[1]}-${m[2]}-${m[3]}`);
  return normalizeDate(s);
}

function maxDate(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

export interface RawTableRange {
  exists: boolean;
  minDate: string | null;
  observedMax: string | null;
}

export interface EffectiveCoverage {
  exists: boolean;
  minDate: string | null;
  observedMax: string | null;
  /** 表级显式完成水位(dataset_catalog.date_max / build_info 显式键 / 批次日期) */
  declaredMax: string | null;
  /** 覆盖判定用的有效上限(含历史尾部高水位) */
  effectiveMax: string | null;
}

export interface CoverageCalendar {
  available: boolean;
  missing: boolean;
  empty: boolean;
  minDate: string | null;
  maxDate: string | null;
  ordered: string[];
  dates: Set<string>;
}

export interface CoverageMetadata {
  /** 只认表级显式完成水位(dataset_catalog.date_max / build_info 表级键)。 */
  tableMax: Partial<Record<CoverageTable, string>>;
}

export interface CoverageState {
  today: string;
  hm: string;
  calendar: CoverageCalendar;
  tables: Partial<Record<CoverageTable, EffectiveCoverage>>;
}

// ---------------------------------------------------------------- 按 generation 的缓存与 single-flight
let cacheGenKey = "";
const rangeCache = new Map<CoverageTable, RawTableRange>();
let calendarCache: CoverageCalendar | null = null;
let metadataCache: CoverageMetadata | null = null;
const rangeInFlight = new Map<string, Promise<RawTableRange>>();
const calendarInFlight = new Map<string, Promise<CoverageCalendar>>();
const metadataInFlight = new Map<string, Promise<CoverageMetadata>>();
const stateInFlight = new Map<string, Promise<CoverageState>>();

function ensureGen(): void {
  const gen = duckDbGeneration();
  if (cacheGenKey !== gen) {
    cacheGenKey = gen;
    rangeCache.clear();
    calendarCache = null;
    metadataCache = null;
    rangeInFlight.clear();
    // stateInFlight keys include gen, 不主动清正在飞的 promise
  }
}

/** 测试/环境切换用:清空覆盖水位缓存。 */
export function clearHistoryCoverageCaches(): void {
  cacheGenKey = "";
  rangeCache.clear();
  calendarCache = null;
  metadataCache = null;
  rangeInFlight.clear();
  calendarInFlight.clear();
  metadataInFlight.clear();
  stateInFlight.clear();
}

/** 本次读取使用的"今天"(opts.referenceNow → 否则当前时间)。 */
export function coverageReferenceDay(opts: HistoryReadOptions = {}): string {
  return clockParts(opts.referenceNow ?? new Date()).day;
}

function emptyCalendar(missing: boolean, empty: boolean): CoverageCalendar {
  return { available: false, missing, empty, minDate: null, maxDate: null, ordered: [], dates: new Set() };
}

async function loadRange(table: CoverageTable, opts: HistoryReadOptions): Promise<RawTableRange> {
  ensureGen();
  const cached = rangeCache.get(table);
  if (cached) return cached;
  const gen = duckDbGeneration();
  const key = `${gen}|${table}`;
  const pending = rangeInFlight.get(key);
  if (pending) return pending;
  const p = (async (): Promise<RawTableRange> => {
    if (!(await duckHasTable(table, opts))) {
      return { exists: false, minDate: null, observedMax: null };
    }
    const spec = TABLE_SPEC[table];
    const row = (await duckQuery(
      `SELECT CAST(MIN(${spec.col}) AS VARCHAR) AS mi, CAST(MAX(${spec.col}) AS VARCHAR) AS ma FROM ${table}`,
      [],
      opts,
    ))[0];
    return {
      exists: true,
      minDate: dateOfValue(spec.format, row?.mi),
      observedMax: dateOfValue(spec.format, row?.ma),
    };
  })();
  rangeInFlight.set(key, p);
  try {
    const res = await p;
    // 查询期间 generation 变化时不要把旧结果写入新 generation 的缓存(参照 metaOf 的隔离思想,这里更严格)。
    if (duckDbGeneration() === gen) {
      ensureCacheGenForStore(gen);
      rangeCache.set(table, res);
    }
    return res;
  } finally {
    rangeInFlight.delete(key);
  }
}

async function loadCalendar(opts: HistoryReadOptions): Promise<CoverageCalendar> {
  ensureGen();
  if (calendarCache) return calendarCache;
  const gen = duckDbGeneration();
  const pending = calendarInFlight.get(gen);
  if (pending) return pending;
  const p = (async (): Promise<CoverageCalendar> => {
    if (!(await duckHasTable("trading_calendar", opts))) return emptyCalendar(true, false);
    const rows = await duckQuery(
      "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar ORDER BY trade_date",
      [],
      opts,
    );
    const ordered = rows
      .map((r) => normalizeDate(r.d === null || r.d === undefined ? null : String(r.d)))
      .filter((x): x is string => x !== null);
    if (!ordered.length) return emptyCalendar(false, true);
    return {
      available: true,
      missing: false,
      empty: false,
      minDate: ordered[0]!,
      maxDate: ordered[ordered.length - 1]!,
      ordered,
      dates: new Set(ordered),
    };
  })();
  calendarInFlight.set(gen, p);
  try {
    const state = await p;
    if (duckDbGeneration() === gen) {
      ensureCacheGenForStore(gen);
      calendarCache = state;
    }
    return state;
  } finally {
    calendarInFlight.delete(gen);
  }
}

function metadataTablesMatching(key: string): CoverageTable[] {
  const out: CoverageTable[] = [];
  const lower = key.toLowerCase();
  for (const t of ALL_COVERAGE_TABLES) {
    for (const suffix of ["date_max", "complete_until", "last_date", "complete_date", "max_date"]) {
      if (lower === `${t}_${suffix}` || lower === `${suffix}_${t}`) out.push(t);
    }
    if (lower === `last_complete_${t}` || lower === `complete_until_${t}`) out.push(t);
  }
  return out;
}

async function loadMetadata(opts: HistoryReadOptions): Promise<CoverageMetadata> {
  ensureGen();
  if (metadataCache) return metadataCache;
  const gen = duckDbGeneration();
  const pending = metadataInFlight.get(gen);
  if (pending) return pending;
  const p = (async (): Promise<CoverageMetadata> => {
    const meta: CoverageMetadata = { tableMax: {} };
    const applyTable = (table: CoverageTable, date: string | null): void => {
      if (!date) return;
      meta.tableMax[table] = maxDate(meta.tableMax[table] ?? null, date) ?? date;
    };
    // 1) dataset_catalog.date_max(表级元数据)
    if (await duckHasTable("dataset_catalog", opts)) {
      try {
        const cols = await duckQuery(
          "SELECT column_name FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = 'dataset_catalog'",
          [],
          opts,
        );
        const names = new Set(cols.map((c) => String(c.column_name ?? "")));
        if (names.has("table_name") && names.has("date_max")) {
          const rows = await duckQuery("SELECT table_name, date_max FROM dataset_catalog", [], opts);
          for (const r of rows) {
            const t = String(r.table_name ?? "") as CoverageTable;
            if (!ALL_COVERAGE_TABLES.includes(t)) continue;
            applyTable(t, parseLooseDate(r.date_max));
          }
        }
      } catch (e) {
        if (e instanceof HistoryDbError && e.code !== "query") throw e;
      }
    }
    // 2) build_info:只认明确指向某张表的完成水位键(如 zt_pool_date_max / complete_until_lhb_events)。
    //    无表名的全局键 / backfill_YYYYMMDD_* 批次键不得扩展任何 batch 表的覆盖(避免单表写入失败被当空集)。
    //    后续每日维护必须为每张表(包括零行的表/日期)写入表级完成标记(见注释/文档另行同步)。
    if (await duckHasTable("build_info", opts)) {
      try {
        const rows = await duckQuery("SELECT key, value FROM build_info", [], opts);
        for (const r of rows) {
          const key = String(r.key ?? "");
          for (const t of metadataTablesMatching(key)) applyTable(t, parseLooseDate(r.value));
        }
      } catch (e) {
        if (e instanceof HistoryDbError && e.code !== "query") throw e;
      }
    }
    return meta;
  })();
  metadataInFlight.set(gen, p);
  try {
    const meta = await p;
    if (duckDbGeneration() === gen) {
      ensureCacheGenForStore(gen);
      metadataCache = meta;
    }
    return meta;
  } finally {
    metadataInFlight.delete(gen);
  }
}

function ensureCacheGenForStore(gen: string): void {
  if (cacheGenKey !== gen) {
    cacheGenKey = gen;
    rangeCache.clear();
    calendarCache = null;
    metadataCache = null;
  }
}

function declaredFor(table: CoverageTable, meta: CoverageMetadata): string | null {
  return meta.tableMax[table] ?? null;
}

function latestBefore(ordered: string[], day: string): string | null {
  let lo = 0;
  let hi = ordered.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ordered[mid]! < day) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? ordered[ans]! : null;
}

function effectiveOf(table: CoverageTable, raw: RawTableRange, declared: string | null): EffectiveCoverage {
  const base: EffectiveCoverage = {
    exists: raw.exists,
    minDate: raw.minDate,
    observedMax: raw.observedMax,
    declaredMax: BATCH_TABLES.has(table) ? declared : null,
    effectiveMax: raw.observedMax,
  };
  if (!raw.exists) return base;
  if (!BATCH_TABLES.has(table)) return base;
  // 只有表级显式完成水位(dataset_catalog.date_max / build_info 表级键)才能把覆盖上界扩到无行日期;
  // 没有表级标记时只按实际观察行范围覆盖,表尾/失败日期保持未覆盖→实时 provisional,绝不假 0。
  if (base.declaredMax) base.effectiveMax = maxDate(raw.observedMax, base.declaredMax);
  return base;
}

export async function loadCoverageState(
  tables: CoverageTable[],
  referenceNow: Date = new Date(),
  opts: HistoryReadOptions = {},
): Promise<CoverageState> {
  if (!isDuckDbHistoryEnabled()) {
    throw new HistoryDbError("unavailable", "历史数据库未启用");
  }
  const clock = clockParts(referenceNow);
  const req = [...new Set(tables)];
  const key = `${duckDbGeneration()}|${clock.day}|${req.slice().sort().join(",")}`;
  const pending = stateInFlight.get(key);
  if (pending) return pending;
  const p = (async (): Promise<CoverageState> => {
    // 共享查询不带调用方 signal(不把单个调用方取消绑定到共享 promise)。
    const qopts: HistoryReadOptions = {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      referenceNow,
    };
    const calendar = await loadCalendar(qopts);
    const meta = await loadMetadata(qopts);
    const tablesOut: Partial<Record<CoverageTable, EffectiveCoverage>> = {};
    for (const t of req) {
      const raw = await loadRange(t, qopts);
      tablesOut[t] = effectiveOf(t, raw, declaredFor(t, meta));
    }
    return { today: clock.day, hm: clock.hm, calendar, tables: tablesOut };
  })();
  stateInFlight.set(key, p);
  try {
    return await p;
  } finally {
    stateInFlight.delete(key);
  }
}

/** 单表有效覆盖(读取器用;referenceNow 取 opts.referenceNow 或当前时间)。 */
export async function loadEffectiveTableCoverage(
  table: CoverageTable,
  opts: HistoryReadOptions = {},
): Promise<EffectiveCoverage> {
  if (opts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
  const now = opts.referenceNow ?? new Date();
  const state = await loadCoverageState([table], now, {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  if (opts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
  return (
    state.tables[table] ?? {
      exists: false,
      minDate: null,
      observedMax: null,
      declaredMax: null,
      effectiveMax: null,
    }
  );
}

/** 有效覆盖是否包含该 ISO 日期(只按范围;是否定稿/时点由 policy 决定)。 */
export function effectiveCoverageCovers(cov: EffectiveCoverage, iso: string): boolean {
  // 空表(从未有行)没有可靠起点:即使有 declaredMax 也不能判覆盖(避免假 0),要求实际观察过行(minDate 非空)。
  if (!cov.exists || !cov.effectiveMax || !cov.minDate) return false;
  if (iso < cov.minDate) return false;
  return iso <= cov.effectiveMax;
}
