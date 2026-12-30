/**
 * H-03 派生库 / 原始池的只读业务适配:
 *   - readHistoryDaily(dataRoot, date): 与 cn_shortline_daily 证据信封兼容的六项读数(archive-derived)
 *   - readHistoryPools(dataRoot, date): 当日涨停池 / 炸板池 → ZtStock[](与 parsePool 同口径)
 *   - readHistoryPoolDoc(dataRoot, endpoint, date): 原始兼容文档 {data:{pool:[{c,n,hybk,lbc,zbc,fbt}]}}
 *   - readHistorySettled(dataRoot, date): cn_shortline_settled 兼容形状(来自 derived.settled_pool)
 *
 * 只读、不写盘;derived 不存在/损坏、原始包缺失、日期未覆盖都返回 available:false 或空池 + 原因,
 * 不抛致命错误,不把缺失填成 0。
 * ⛔ 历史行情数据只用于本地复盘与交易日志环境;不进入模型提示词 / MCP 未授权出口。
 */
import { listValue } from "@duckdb/node-api";
import { parsePool, type ZtStock } from "./review_tiers.ts";
import {
  HISTORY_ARCHIVE_SOURCE,
  closeHistoryDb,
  compactHistoryDate,
  errText,
  finiteNumber,
  historyAll,
  historyOne,
  historyRoot,
  normalizeHistoryDate,
  openHistoryDerivedDb,
  openHistoryPackDb,
  roundTo,
  textOrNull,
  type HistoryOpenResult,
} from "./history_store.ts";
import {
  HistoryDbError,
  duckDbGeneration,
  duckHasTable,
  duckQuery,
  duckQueryOne,
  duckTables,
  historyDuckDbPath,
  inspectHistoryDuckDbFile,
  isDuckDbHistoryEnabled,
  sanitizeHistoryError,
  type HistoryDbErrorCode,
} from "./history_duckdb.ts";
import {
  coverageReferenceDay,
  loadEffectiveTableCoverage,
  type CoverageTable,
  type HistoryReadOptions,
} from "./history_coverage.ts";

function refKey(base: string, opts: HistoryReadOptions): string {
  return `${base}|${coverageReferenceDay(opts)}`;
}

function errorCodeOf(e: unknown, fallback: HistoryDbErrorCode = "unavailable"): HistoryDbErrorCode {
  return e instanceof HistoryDbError ? e.code : fallback;
}

const TDX_ZB_NOTE = "炸板池来自通达信(字段较少)";

/** 092500 / 09:25:00 / 92500 → HMMSS 整数(91500~150000);空/非法 null。 */
function sealToHmmssInt(v: unknown): number | null {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  let s: string;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || !Number.isInteger(v)) return null;
    s = String(v);
  } else {
    s = String(v).trim().replaceAll(":", "");
  }
  if (!/^\d{1,6}$/.test(s)) return null;
  s = s.padStart(6, "0");
  const h = Number(s.slice(0, 2));
  const m = Number(s.slice(2, 4));
  const sec = Number(s.slice(4));
  if (!Number.isFinite(h) || m > 59 || sec > 59) return null;
  const n = Number(s);
  if (n < 91500 || n > 150000) return null;
  return n;
}

function intOrNull(v: unknown): number | null {
  const n = finiteNumber(v);
  return n !== null && Number.isInteger(n) ? n : null;
}

// ---------------------------------------------------------------- cn_shortline_daily 兼容信封
export interface HistoryEvidence {
  id: string;
  symbol: "MARKET";
  market: "CN";
  field: string;
  value: number;
  unit: string;
  currency: "n/a";
  period: string;
  as_of: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  endpoint: string;
  fetched_at: string;
  adjustment: "not_applicable";
  record_key?: string;
  note?: string;
}

export interface HistoryDailyEnvelope {
  script: "cn_shortline_daily";
  symbol: "MARKET";
  market: "CN";
  status: "ok" | "partial";
  fetched_at: string;
  primary_source: typeof HISTORY_ARCHIVE_SOURCE;
  used_sources: [typeof HISTORY_ARCHIVE_SOURCE];
  evidence: HistoryEvidence[];
  extra: Record<string, unknown>;
  errors: unknown[];
  missing: { field: string; period: string; reason: string }[];
}

export interface HistoryDailyResult {
  available: boolean;
  envelope: HistoryDailyEnvelope | null;
  date: string;
  status: "ok" | "partial" | "missing";
  source: typeof HISTORY_ARCHIVE_SOURCE;
  reason?: string;
  error_code?: HistoryDbErrorCode;
}

const fmtCount = (v: number | null): string => (v === null ? "—" : String(Number.isInteger(v) ? v : Number(v.toFixed(2))));
const fmtRate = (v: number | null): string => {
  if (v === null) return "—";
  // 与项目 Python f"{v:.0%}" 对齐:比率最多 3 位小数,百分比四舍六入五成双
  const scaled = Math.round(v * 1000);
  const sign = scaled < 0 ? "-" : "";
  const abs = Math.abs(scaled);
  const whole = Math.floor(abs / 10);
  const rem = abs % 10;
  const rounded = rem > 5 ? whole + 1 : rem < 5 ? whole : whole % 2 === 0 ? whole : whole + 1;
  return `${sign}${rounded}%`;
};
const fmtPct = (v: number | null): string => (v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);

/**
 * 读取某日历史六项读数,构造与 cn_shortline_daily 证据信封兼容的对象。
 * evidence 字段名与项目 READINGS 一致:
 *   limit_up_count / ladder_highest / broken_rate / money_effect_median_ret /
 *   money_effect_sample / loss_deep5_count / promotion_base / promotion_promoted / promotion_rate(record_key "1进2")
 * 缺失字段不放 evidence(或 value 为 null;此处省略,valuesOf 会得到 null),不造 0。
 * extra 含 date / prev_date / settled:true / text / archive_derived:true / source_date / note。
 */
export async function readHistoryDaily(
  dataRoot: string,
  date: string,
  opts: HistoryReadOptions = {},
): Promise<HistoryDailyResult> {
  const iso = normalizeHistoryDate(date);
  const base: HistoryDailyResult = {
    available: false,
    envelope: null,
    date: iso ?? String(date),
    status: "missing",
    source: HISTORY_ARCHIVE_SOURCE,
  };
  if (!iso) return { ...base, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  if (isDuckDbHistoryEnabled()) {
    const useMemo = !opts.signal?.aborted;
    const mkey = refKey(iso, opts);
    if (useMemo) {
      const hit = memoLookup(dailyResultCache, mkey);
      if (hit) return cloneValue(hit);
    }
    const res = await readHistoryDailyDuck(iso, base, opts);
    if (useMemo && (res.available || !res.error_code)) memoStore(dailyResultCache, mkey, cloneValue(res));
    return res;
  }
  const opened = openHistoryDerivedDb(dataRoot);
  if (!opened.ok) return { ...base, reason: `历史派生库不可用: ${opened.reason}` };
  const db = opened.db;
  try {
    const row = historyOne(db, "SELECT * FROM daily_readings WHERE date = ?", iso);
    if (!row) {
      const range = historyOne(db, "SELECT MIN(date) AS min_date, MAX(date) AS max_date FROM trading_days");
      const min = textOrNull(range?.min_date);
      const max = textOrNull(range?.max_date);
      const where = min && max ? `(覆盖 ${min}~${max})` : "";
      return { ...base, reason: `历史派生库未覆盖 ${iso}${where}` };
    }
    const limitUp = finiteNumber(row.limit_up);
    const highest = finiteNumber(row.highest_board);
    const brokenRate = finiteNumber(row.broken_rate);
    const medianRet = finiteNumber(row.money_effect_median);
    const deepLoss = finiteNumber(row.deep_loss_count);
    const sample = finiteNumber(row.money_effect_sample);
    const promotionBase = finiteNumber(row.promotion_base);
    const promotionPromoted = finiteNumber(row.promotion_promoted);
    const promotionRate = finiteNumber(row.promotion_1to2);

    const prevDate = textOrNull(row.prev_date);
    const zbSource = textOrNull(row.zb_source);
    const ztSource = textOrNull(row.zt_source);
    const sourceDate = textOrNull(row.source_date) ?? iso;
    const computedAt = textOrNull(row.computed_at) ?? new Date().toISOString();
    const note = textOrNull(row.note) ?? "";
    const rowStatus: "ok" | "partial" = row.status === "partial" ? "partial" : "ok";
    const prevLabel = prevDate ?? "前一交易日";

    const specs: { field: string; value: number | null; unit: string; record_key?: string; note: string }[] = [
      { field: "limit_up_count", value: limitUp, unit: "只", note: "archive pack zt_daily 当日行数(历史回填,非实时东财原值)" },
      { field: "ladder_highest", value: highest, unit: "板", note: "zt_daily 连板数最大值(空按 1)" },
      { field: "broken_rate", value: brokenRate, unit: "小数", note: `炸板 ÷ (涨停 + 炸板);炸板池来源 ${zbSource ?? "缺失"}` },
      { field: "money_effect_sample", value: sample, unit: "只", note: `${prevLabel} 涨停股在 ${iso} 有行情的样本数(历史回填)` },
      { field: "money_effect_median_ret", value: medianRet, unit: "%", note: `${prevLabel} 涨停股在 ${iso} 的收益中位数(前复权 K 线 close 环比)` },
      { field: "loss_deep5_count", value: deepLoss, unit: "只", note: `${prevLabel} 涨停股在 ${iso} 跌幅 ≥ 5% 只数` },
      { field: "promotion_base", value: promotionBase, unit: "只", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
      { field: "promotion_promoted", value: promotionPromoted, unit: "只", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
      { field: "promotion_rate", value: promotionRate, unit: "小数", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
    ];
    const evidence: HistoryEvidence[] = [];
    const missing: HistoryEnvelopeMissing[] = [];
    for (const spec of specs) {
      if (spec.value === null || !Number.isFinite(spec.value)) {
        missing.push({ field: spec.field, period: iso, reason: note || "历史派生库该字段缺失(未按 0 填充)" });
        continue;
      }
      evidence.push({
        id: `ev-hist-${iso}-${spec.field}${spec.record_key ? `-${spec.record_key}` : ""}`,
        symbol: "MARKET",
        market: "CN",
        field: spec.field,
        value: spec.value,
        unit: spec.unit,
        currency: "n/a",
        period: iso,
        as_of: iso,
        source: HISTORY_ARCHIVE_SOURCE,
        endpoint: "archive pack zt_pool.db / kline_cache.db → derived.daily_readings",
        fetched_at: computedAt,
        adjustment: "not_applicable",
        ...(spec.record_key ? { record_key: spec.record_key } : {}),
        note: spec.note,
      });
    }

    const text =
      `[每日情绪读数 ${iso}｜archive-derived] 涨停 ${fmtCount(limitUp)} 只、最高 ${fmtCount(highest)} 板、炸板率 ${fmtRate(brokenRate)}；` +
      `昨日涨停股今日中位 ${fmtPct(medianRet)}、跌超 5% ${fmtCount(deepLoss)} 只；1进2 ${fmtRate(promotionRate)}` +
      (note ? `（${note}）` : "");

    const envelope: HistoryDailyEnvelope = {
      script: "cn_shortline_daily",
      symbol: "MARKET",
      market: "CN",
      status: rowStatus,
      fetched_at: computedAt,
      primary_source: HISTORY_ARCHIVE_SOURCE,
      used_sources: [HISTORY_ARCHIVE_SOURCE],
      evidence,
      extra: {
        date: iso,
        prev_date: prevDate,
        settled: true,
        text,
        archive_derived: true,
        source_date: sourceDate,
        note,
        zb_source: zbSource,
        zt_source: ztSource,
        result: {
          date: iso,
          prev_date: prevDate,
          settled: true,
          readings: {
            limit_up: limitUp,
            highest_board: highest,
            broken_rate: brokenRate,
            money_effect: medianRet,
            deep_loss: deepLoss,
            sample,
            promotion_1to2: promotionRate,
            promotion_base: promotionBase,
            promotion_promoted: promotionPromoted,
          },
        },
      },
      errors: [],
      missing,
    };
    return {
      available: true,
      envelope,
      date: iso,
      status: rowStatus,
      source: HISTORY_ARCHIVE_SOURCE,
    };
  } catch (e) {
    return { ...base, reason: `读取历史每日读数失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

type HistoryEnvelopeMissing = { field: string; period: string; reason: string };

// ---------------------------------------------------------------- 涨停池 / 炸板池
export interface HistoryPoolDocItem {
  c: string;
  n: string;
  hybk: string;
  lbc: number | null;
  zbc: number | null;
  fbt: number | null;
}

export interface HistoryPoolDoc {
  data: { pool: HistoryPoolDocItem[] } | null;
  date: string;
  endpoint: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  zb_source?: "zb_daily" | "tdx_zb_daily" | null;
  note: string;
  /** 目标日在池表覆盖范围内(覆盖内空池 data 可能是 {pool:[]},区别于未覆盖/缺表) */
  covered?: boolean;
  reason?: string;
  error_code?: HistoryDbErrorCode;
}

export interface HistoryPoolsResult {
  available: boolean;
  date: string;
  zt: ZtStock[] | null;
  zb: ZtStock[] | null;
  note: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  zb_source: "zb_daily" | "tdx_zb_daily" | null;
  /** 涨停池表是否覆盖目标日(覆盖内空池为 true;未覆盖/缺表为 false) */
  covered?: boolean;
  /** 炸板池表是否覆盖目标日 */
  zb_covered?: boolean;
  reason?: string;
  error_code?: HistoryDbErrorCode;
}

interface RawPoolLoad {
  available: boolean;
  covered: boolean;
  zbCovered: boolean;
  ztItems: HistoryPoolDocItem[] | null;
  zbItems: HistoryPoolDocItem[] | null;
  zbSource: "zb_daily" | "tdx_zb_daily" | null;
  note: string;
  reason?: string;
  errorCode?: HistoryDbErrorCode;
}

// ---------------------------------------------------------------- DuckDB 读取(默认排除 ST)
type DuckRow = Record<string, unknown>;

function asCode6(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^\d{1,6}$/.test(s) ? s.padStart(6, "0") : s;
}

function dbBoolValue(v: unknown): boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v !== 0 : null;
  if (typeof v === "bigint") return v !== 0n;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "t", "yes", "y", "是"].includes(s)) return true;
  if (["0", "false", "f", "no", "n", "否", ""].includes(s)) return false;
  const n = Number(s);
  return Number.isFinite(n) ? n !== 0 : null;
}

/** 没有 daily.is_st 时的 ST 补充判定:名称含 ST(含 *ST/S*ST)或涨停原因含 ST板块。 */
function isStFallback(name: string, reason = ""): boolean {
  const n = name.normalize("NFKC").toUpperCase().replace(/\s+/g, "");
  if (n.includes("ST")) return true;
  return reason.includes("ST板块");
}

export interface DailySnapshot {
  available: boolean;
  stMap: Map<string, boolean | null>;
  prices: Map<string, { close: number | null; adjFactor: number | null }>;
}

/**
 * 进程内结果缓存:历史数据在同一个 DuckDB 代次内不可变,跨端点 / 跨请求复用。
 * 代次变化(重开连接 / 库文件 mtime 或 size 变化)时整表清空,避免读到旧数据。
 */
let dailySnapCache: { gen: string; map: Map<string, DailySnapshot> } = { gen: "", map: new Map() };
let poolRawCache: { gen: string; map: Map<string, { exists: boolean; covered: boolean; minDate: string | null; maxDate: string | null; allRows: DuckPoolRow[] }> } = {
  gen: "",
  map: new Map(),
};
let industryCache: { gen: string; map: Map<string, Map<string, string>> } = { gen: "", map: new Map() };
interface IndustryCoverage {
  /** stock_industry 表是否存在且可查 */
  available: boolean;
  /** 该日是否有满足 valid_from/valid_to 的有效覆盖行 */
  covered: boolean;
  rows: number;
}
let industryCoverageCache: { gen: string; map: Map<string, IndustryCoverage> } = { gen: "", map: new Map() };

// 按日期/代码的轻量行情快照缓存(避免每次读全市场 5000 行)
interface CodeSnapEntry {
  loaded: Set<string>;
  prices: Map<string, { close: number | null; adjFactor: number | null }>;
  stMap: Map<string, boolean | null>;
}
let codeSnapCache: { gen: string; map: Map<string, CodeSnapEntry> } = { gen: "", map: new Map() };

interface CalendarInfo {
  dates: string[];
  set: Set<string>;
  minDate: string | null;
  maxDate: string | null;
  builtAt: string | null;
}
let calendarState: { gen: string; loaded: boolean; info: CalendarInfo | null } = { gen: "", loaded: false, info: null };

// 预计算表(app_daily_readings / app_settled_pool)行缓存;表不存在或结构不兼容时自动回退现算
interface PreDailyRow {
  date: string;
  prev_date: string | null;
  limit_up: number | null;
  highest_board: number | null;
  broken_rate: number | null;
  money_effect_median: number | null;
  loss_deep5_count: number | null;
  money_effect_sample: number | null;
  promotion_base: number | null;
  promotion_promoted: number | null;
  promotion_1to2: number | null;
  zt_source: string | null;
  zb_source: string | null;
  source_date: string | null;
  computed_at: string | null;
  status: string | null;
  note: string | null;
}
interface PreSettledRow {
  date: string;
  prev_date: string | null;
  code: string;
  name: string;
  ret: number | null;
  prev_boards: number | null;
  seal_time: string | null;
  sector: string | null;
  limit_up: unknown;
}
let preDailyCache: { gen: string; map: Map<string, PreDailyRow | null> } = { gen: "", map: new Map() };
let preSettledCache: { gen: string; map: Map<string, PreSettledRow[]> } = { gen: "", map: new Map() };
let preDailyDisabled: { gen: string; disabled: boolean } = { gen: "", disabled: false };
let preSettledDisabled: { gen: string; disabled: boolean } = { gen: "", disabled: false };

// 结果 memo(仅 DuckDB 路径;旧 SQLite 路径保持不变)
let computedDayCache: { gen: string; map: Map<string, DuckDayComputed> } = { gen: "", map: new Map() };
let dailyResultCache: { gen: string; map: Map<string, HistoryDailyResult> } = { gen: "", map: new Map() };
let settledResultCache: { gen: string; map: Map<string, HistorySettledResult> } = { gen: "", map: new Map() };
let poolsResultCache: { gen: string; map: Map<string, HistoryPoolsResult> } = { gen: "", map: new Map() };
let poolDocResultCache: { gen: string; map: Map<string, HistoryPoolDoc> } = { gen: "", map: new Map() };
let rawPoolDocCache: { gen: string; map: Map<string, RawPoolLoad> } = { gen: "", map: new Map() };

function cacheGen(): string {
  return duckDbGeneration();
}

function cloneValue<T>(v: T): T {
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
}

function memoLookup<T>(cache: { gen: string; map: Map<string, T> }, key: string): T | undefined {
  const gen = cacheGen();
  if (cache.gen !== gen) {
    cache.gen = gen;
    cache.map = new Map();
  }
  return cache.map.get(key);
}

function memoStore<T>(cache: { gen: string; map: Map<string, T> }, key: string, value: T): void {
  const gen = cacheGen();
  if (cache.gen !== gen) {
    cache.gen = gen;
    cache.map = new Map();
  }
  cache.map.set(key, value);
}

/** 清空历史派生层全部进程内缓存(测试/环境切换用)。 */
export function clearHistoryDerivedCaches(): void {
  dailySnapCache = { gen: "", map: new Map() };
  poolRawCache = { gen: "", map: new Map() };
  industryCache = { gen: "", map: new Map() };
  industryCoverageCache = { gen: "", map: new Map() };
  codeSnapCache = { gen: "", map: new Map() };
  calendarState = { gen: "", loaded: false, info: null };
  preDailyCache = { gen: "", map: new Map() };
  preSettledCache = { gen: "", map: new Map() };
  preDailyDisabled = { gen: "", disabled: false };
  preSettledDisabled = { gen: "", disabled: false };
  computedDayCache = { gen: "", map: new Map() };
  dailyResultCache = { gen: "", map: new Map() };
  settledResultCache = { gen: "", map: new Map() };
  poolsResultCache = { gen: "", map: new Map() };
  poolDocResultCache = { gen: "", map: new Map() };
  rawPoolDocCache = { gen: "", map: new Map() };
}

function cacheLookup<T>(cache: { gen: string; map: Map<string, T> }, key: string): T | undefined {
  const gen = cacheGen();
  if (cache.gen !== gen) {
    cache.gen = gen;
    cache.map = new Map();
  }
  return cache.map.get(key);
}

function cacheStore<T>(cache: { gen: string; map: Map<string, T> }, key: string, value: T): void {
  // 首次查询会打开连接并推进 openGeneration:按查询后的代次写入缓存,避免首轮立刻失效
  const gen = cacheGen();
  if (cache.gen !== gen) {
    cache.gen = gen;
    cache.map = new Map();
  }
  cache.map.set(key, value);
}

export async function loadDailySnapshot(iso: string, opts: HistoryReadOptions = {}): Promise<DailySnapshot> {
  if (opts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
  const cached = cacheLookup(dailySnapCache, iso);
  if (cached) return cached;
  const snap: DailySnapshot = { available: false, stMap: new Map(), prices: new Map() };
  if (!(await duckHasTable("daily", opts))) {
    cacheStore(dailySnapCache, iso, snap);
    return snap;
  }
  const rows = await duckQuery(
    "SELECT code, is_st, close, adj_factor FROM daily WHERE trade_date = CAST(? AS DATE)",
    [iso],
    opts,
  );
  snap.available = rows.length > 0;
  for (const r of rows) {
    const code = asCode6(r.code);
    if (!code) continue;
    snap.stMap.set(code, dbBoolValue(r.is_st));
    snap.prices.set(code, { close: finiteNumber(r.close), adjFactor: finiteNumber(r.adj_factor) });
  }
  cacheStore(dailySnapCache, iso, snap);
  return snap;
}

// ---------------------------------------------------------------- 交易日历 / 轻量行情快照
/** 交易日历 + build_info.built_at 一次性加载并按代次缓存。缺失/为空返回 null。 */
async function loadCalendarInfo(opts: HistoryReadOptions = {}): Promise<CalendarInfo | null> {
  const gen0 = cacheGen();
  if (calendarState.gen !== gen0) calendarState = { gen: gen0, loaded: false, info: null };
  if (calendarState.loaded) return calendarState.info;
  if (!(await duckHasTable("trading_calendar", opts))) {
    calendarState = { gen: cacheGen(), loaded: true, info: null };
    return null;
  }
  const rows = await duckQuery(
    "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar ORDER BY trade_date",
    [],
    opts,
  );
  const dates = rows
    .map((r) => normalizeHistoryDate(textOrNull(r.d)))
    .filter((x): x is string => x !== null);
  if (!dates.length) {
    calendarState = { gen: cacheGen(), loaded: true, info: null };
    return null;
  }
  let builtAt: string | null = null;
  if (await duckHasTable("build_info", opts)) {
    try {
      const b = await duckQueryOne("SELECT value FROM build_info WHERE key = 'built_at' LIMIT 1", [], opts);
      builtAt = textOrNull(b?.value);
    } catch {
      builtAt = null;
    }
  }
  const info: CalendarInfo = {
    dates,
    set: new Set(dates),
    minDate: dates[0]!,
    maxDate: dates[dates.length - 1]!,
    builtAt,
  };
  calendarState = { gen: cacheGen(), loaded: true, info };
  return info;
}

function calendarPrevDate(info: CalendarInfo, iso: string): string | null {
  const idx = info.dates.indexOf(iso);
  if (idx <= 0) return null;
  return info.dates[idx - 1] ?? null;
}

function ensureCodeSnap(iso: string): CodeSnapEntry {
  const gen = cacheGen();
  if (codeSnapCache.gen !== gen) codeSnapCache = { gen, map: new Map() };
  let entry = codeSnapCache.map.get(iso);
  if (!entry) {
    entry = { loaded: new Set(), prices: new Map(), stMap: new Map() };
    codeSnapCache.map.set(iso, entry);
  }
  return entry;
}

function snapshotOfCodes(entry: CodeSnapEntry): DailySnapshot {
  return {
    available: entry.stMap.size > 0,
    stMap: entry.stMap,
    prices: entry.prices,
  };
}

/** 按日期 + 指定代码读取 daily 的 close/adj_factor/is_st(不拉全市场);同日期增量缓存。 */
async function loadCodeSnapshot(iso: string, codes: string[], opts: HistoryReadOptions = {}): Promise<DailySnapshot> {
  const uniq = [...new Set(codes.map((c) => asCode6(c)).filter(Boolean))];
  const entry = ensureCodeSnap(iso);
  const missing = uniq.filter((c) => !entry.loaded.has(c));
  if (!missing.length) return snapshotOfCodes(entry);
  if (!(await duckHasTable("daily", opts))) {
    for (const c of missing) entry.loaded.add(c);
    return snapshotOfCodes(entry);
  }
  const rows: DuckRow[] = [];
  for (let i = 0; i < missing.length; i += 400) {
    const chunk = missing.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    const part = await duckQuery(
      `SELECT code, is_st, close, adj_factor FROM daily
        WHERE trade_date = CAST(? AS DATE) AND code IN (${ph})`,
      [iso, ...chunk],
      opts,
    );
    rows.push(...part);
  }
  // 首次查询可能刚刚打开连接并推进代次:按查询后的代次取缓存条目
  const entryNow = ensureCodeSnap(iso);
  for (const r of rows) {
    const code = asCode6(r.code);
    if (!code) continue;
    entryNow.stMap.set(code, dbBoolValue(r.is_st));
    entryNow.prices.set(code, { close: finiteNumber(r.close), adjFactor: finiteNumber(r.adj_factor) });
  }
  for (const c of missing) entryNow.loaded.add(c);
  return snapshotOfCodes(entryNow);
}

export function poolRowIsSt(
  code: string,
  name: string,
  reason: string,
  snap: DailySnapshot,
  dtFlag?: unknown,
): boolean {
  if (snap.available) {
    const v = snap.stMap.get(code);
    if (v !== null && v !== undefined) return v;
  }
  if (dtFlag !== undefined) {
    const b = dbBoolValue(dtFlag);
    if (b !== null) return b;
  }
  return isStFallback(name, reason);
}

/** 按日期取可用行业:优先同花顺,其次申万一级/证监会月度;只用 valid_from/valid_to 覆盖该日的记录。 */
export async function loadIndustryMap(
  codes: string[],
  dateIso: string,
  opts: HistoryReadOptions = {},
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(codes.filter(Boolean))];
  const cacheKey = `${dateIso}|${[...uniq].sort().join(",")}`;
  const cached = cacheLookup(industryCache, cacheKey);
  if (cached) return new Map(cached);
  if (!uniq.length || !(await duckHasTable("stock_industry", opts))) return out;
  try {
    const placeholders = uniq.map(() => "?").join(",");
    const rows = await duckQuery(
      `SELECT code, system, industry_full
         FROM stock_industry
        WHERE code IN (${placeholders})
          AND CAST(valid_from AS VARCHAR) <= ?
          AND (valid_to IS NULL OR CAST(valid_to AS VARCHAR) >= ?)
        ORDER BY code,
                 CASE system WHEN '同花顺行业' THEN 0 WHEN '申万一级(新浪)' THEN 1 WHEN '证监会(月度快照)' THEN 2 ELSE 9 END,
                 CAST(valid_from AS VARCHAR) DESC`,
      [...uniq, dateIso, dateIso],
      opts,
    );
    for (const r of rows) {
      const c = asCode6(r.code);
      const ind = String(r.industry_full ?? "").trim();
      if (c && ind && !out.has(c)) out.set(c, ind);
    }
  } catch {
    /* 行业表结构异常时按未分类处理,不影响池子读取 */
  }
  cacheStore(industryCache, cacheKey, out);
  return new Map(out);
}

/**
 * 探测 stock_industry 对某日是否有有效期覆盖行(valid_from <= date 且 valid_to IS NULL 或 >= date)。
 * 只读;表不存在/结构异常按 available:false 处理;取消/超时错误按现有 DuckDB 查询层语义上抛。
 * 用于区分「该日确实没有行业归属行」与「池子为空/没有涨停股」,避免静默把所有股票归为未分类。
 */
export async function loadIndustryCoverage(
  dateIso: string,
  opts: HistoryReadOptions = {},
): Promise<IndustryCoverage> {
  const iso = normalizeHistoryDate(dateIso) ?? dateIso;
  const cached = cacheLookup(industryCoverageCache, iso);
  if (cached) return { ...cached };
  const empty: IndustryCoverage = { available: false, covered: false, rows: 0 };
  if (!(await duckHasTable("stock_industry", opts))) {
    cacheStore(industryCoverageCache, iso, empty);
    return { ...empty };
  }
  try {
    const row = await duckQueryOne(
      `SELECT COUNT(*) AS n
         FROM stock_industry
        WHERE CAST(valid_from AS VARCHAR) <= ?
          AND (valid_to IS NULL OR CAST(valid_to AS VARCHAR) >= ?)`,
      [iso, iso],
      opts,
    );
    const rows = finiteNumber(row?.n) ?? 0;
    const res: IndustryCoverage = { available: true, covered: rows > 0, rows };
    cacheStore(industryCoverageCache, iso, res);
    return { ...res };
  } catch (e) {
    if (e instanceof HistoryDbError && (e.code === "aborted" || e.code === "timeout")) throw e;
    return { ...empty };
  }
}

export interface DuckPoolRow {
  code: string;
  name: string;
  boards: number | null;
  broken: number | null;
  seal: string;
  reason: string;
  industry: string;
  dtFlag: unknown;
  price: number | null;
  pct: number | null;
  sealFund: number | null;
  amountWan: number | null;
  ztStat: string;
  lastSeal: string;
  turnover: number | null;
  floatCap: number | null;
  /** 以下为三池展示需要的通达信原始字段;旧测试/旧调用只选部分列时缺列一律 null/空串 */
  market: string;
  plateType: string;
  maxSealFundWan: number | null;
  sealRatio: number | null;
  sealVolume: number | null;
  reasonDetail: string;
  fetchedAt: string;
  closeCheck: string;
  pendingFlag: string;
  dataSource: string;
  updatedAt: string;
  themeName: string;
  isStFlag: number | null;
  amountYuan: number | null;
  lastPrice: number | null;
  closeRaw: number | null;
}

export interface DuckPoolData {
  exists: boolean;
  covered: boolean;
  minDate: string | null;
  maxDate: string | null;
  allRows: DuckPoolRow[];
  rows: DuckPoolRow[];
  excludedSt: number;
}

export type DuckPoolTable = "zt_pool" | "zb_pool" | "dt_pool" | "yzt_pool";

/** 池表覆盖日期范围(MIN/MAX(date));按代次缓存,避免每个请求重复 MIN/MAX 查询。 */
export async function loadDuckPoolCoverage(
  table: DuckPoolTable,
  opts: HistoryReadOptions = {},
): Promise<{ minDate: string | null; maxDate: string | null }> {
  // 有效覆盖上限由共享水位统一给出(实际行 MAX + 表级元数据/历史高水位),不再缓存旧 MIN/MAX。
  const cov = await loadEffectiveTableCoverage(table as CoverageTable, opts);
  return { minDate: cov.minDate, maxDate: cov.effectiveMax };
}

/** 把池表原始行映射成统一行形状(单位 / 字段名与旧 SQLite / 东财口径一致)。 */
export function mapDuckPoolRow(table: DuckPoolTable, r: DuckRow): DuckPoolRow {
  const common = {
    code: asCode6(r["代码"]),
    name: String(r["名称"] ?? ""),
    broken: intOrNull(r["涨停打开次数"]),
    seal: textOrNull(r["首次涨停时间"]) ?? "",
    lastSeal: textOrNull(r["最近涨停时间"]) ?? "",
    price: finiteNumber(r["最新价"] ?? r["收盘价"]),
    pct: finiteNumber(r["涨跌幅"] ?? r["当日涨跌幅"]),
    sealFund: finiteNumber(r["封单金额"]),
    amountWan: finiteNumber(r["涨停成交额_万"]),
    ztStat: String(r["几天几板"] ?? "").trim(),
    turnover: finiteNumber(r["换手率"]),
    floatCap: finiteNumber(r["流通市值"]),
    market: String(r["市场"] ?? "").trim(),
    plateType: textOrNull(r["板型"]) ?? "",
    maxSealFundWan: finiteNumber(r["涨停最大封单额_万"]),
    sealRatio: finiteNumber(r["封成比"]),
    sealVolume: finiteNumber(r["封单量"]),
    reasonDetail: textOrNull(r["原因揭秘"]) ?? "",
    fetchedAt: textOrNull(r["抓取时间"]) ?? "",
    closeCheck: textOrNull(r["收盘校验"]) ?? "",
    pendingFlag: textOrNull(r["待补标记"]) ?? "",
    dataSource: textOrNull(r["数据源"]) ?? "",
    updatedAt: textOrNull(r["更新时间"]) ?? "",
    themeName: textOrNull(r["短线主题名称"]) ?? "",
    isStFlag: intOrNull(r["是否ST"]),
    amountYuan: finiteNumber(r["成交额"]),
    lastPrice: finiteNumber(r["最新价"]),
    closeRaw: finiteNumber(r["收盘价"] ?? r["当日收盘"]),
  };
  if (table === "zt_pool") {
    return {
      ...common,
      boards: intOrNull(r["连续涨停天数"]),
      reason: String(r["涨停原因"] ?? ""),
      industry: "",
      dtFlag: undefined,
    };
  }
  if (table === "zb_pool") {
    return {
      ...common,
      boards: null,
      reason: "",
      industry: "",
      dtFlag: undefined,
    };
  }
  if (table === "dt_pool") {
    return {
      ...common,
      boards: intOrNull(r["连续跌停天数"]),
      broken: intOrNull(r["跌停打开次数"]),
      seal: textOrNull(r["首次跌停时间"]) ?? "",
      lastSeal: textOrNull(r["最近跌停时间"]) ?? "",
      reason: "",
      industry: String(r["所属行业"] ?? "").trim(),
      dtFlag: r["是否ST"],
    };
  }
  return {
    ...common,
    boards: intOrNull(r["连续涨停天数"]),
    reason: String(r["涨停原因"] ?? ""),
    industry: "",
    dtFlag: undefined,
  };
}

function poolSelectBody(table: DuckPoolTable): string {
  if (table === "zt_pool") {
    return `SELECT 代码, 名称, 连续涨停天数, 首次涨停时间, 最近涨停时间, 涨停打开次数, 涨停原因,
                   最新价, 当日涨跌幅, 封单金额, 涨停成交额_万, 几天几板
            FROM zt_pool`;
  }
  if (table === "zb_pool") {
    return `SELECT 代码, 名称, 首次涨停时间, 最近涨停时间, 涨停打开次数, 原因揭秘,
                   最新价, 涨跌幅, 涨停成交额_万
            FROM zb_pool`;
  }
  if (table === "dt_pool") {
    return `SELECT 代码, 名称, 是否ST, 所属行业, 连续跌停天数, 首次跌停时间, 最近跌停时间, 跌停打开次数,
                   收盘价, 涨跌幅, 封单金额, 成交额, 换手率, 流通市值
            FROM dt_pool`;
  }
  return `SELECT 代码, 名称, 首次涨停时间, 涨停打开次数, 昨日连板数 AS 连续涨停天数, 昨日涨停原因 AS 涨停原因
          FROM yzt_pool`;
}

function poolQueryFor(table: DuckPoolTable): string {
  return `${poolSelectBody(table)} WHERE date = ? ORDER BY 代码`;
}

function poolRangeQueryFor(table: DuckPoolTable): string {
  const body = poolSelectBody(table);
  return `${body.replace(/^SELECT /, "SELECT date, ")} WHERE date BETWEEN ? AND ? ORDER BY date, 代码`;
}

interface RawPoolEntry {
  exists: boolean;
  covered: boolean;
  minDate: string | null;
  maxDate: string | null;
  allRows: DuckPoolRow[];
}

/** 只加载池子原始行(不做 ST 过滤),按 (table, date, generation) 缓存。 */
async function ensurePoolRaw(table: DuckPoolTable, iso: string, opts: HistoryReadOptions = {}): Promise<RawPoolEntry> {
  if (!(await duckHasTable(table, opts))) {
    return { exists: false, covered: false, minDate: null, maxDate: null, allRows: [] };
  }
  const { minDate, maxDate } = await loadDuckPoolCoverage(table, opts);
  const covered = Boolean(minDate && maxDate && iso >= minDate && iso <= maxDate);
  const cacheKey = `${table}|${iso}`;
  const hit = cacheLookup(poolRawCache, cacheKey);
  if (hit) {
    if (hit.covered === covered) {
      if (!covered || (hit.minDate === minDate && hit.maxDate === maxDate)) return hit;
      const adjusted: RawPoolEntry = { ...hit, minDate, maxDate };
      cacheStore(poolRawCache, cacheKey, adjusted);
      return adjusted;
    }
    if (!covered) {
      const uncovered: RawPoolEntry = { exists: true, covered: false, minDate, maxDate, allRows: [] };
      cacheStore(poolRawCache, cacheKey, uncovered);
      return uncovered;
    }
    // 之前未覆盖、现在覆盖:继续向下查询原始行(覆盖仅因元数据/高水位变化而扩展)。
  }
  let entry: RawPoolEntry;
  if (!covered) {
    entry = { exists: true, covered: false, minDate, maxDate, allRows: [] };
  } else {
    const raw = compactHistoryDate(iso);
    const rows = await duckQuery(poolQueryFor(table), [raw], opts);
    entry = {
      exists: true,
      covered: true,
      minDate,
      maxDate,
      allRows: rows.map((r) => mapDuckPoolRow(table, r)),
    };
  }
  cacheStore(poolRawCache, cacheKey, entry);
  return entry;
}

function filterRawPool(table: DuckPoolTable, raw: RawPoolEntry, snap: DailySnapshot): DuckPoolData {
  const empty: DuckPoolData = {
    exists: false,
    covered: false,
    minDate: null,
    maxDate: null,
    allRows: [],
    rows: [],
    excludedSt: 0,
  };
  if (!raw.exists) return empty;
  if (!raw.covered) {
    return { ...empty, exists: true, minDate: raw.minDate, maxDate: raw.maxDate };
  }
  const filtered = raw.allRows.filter(
    (r) => !poolRowIsSt(r.code, r.name, table === "dt_pool" ? "" : r.reason, snap, r.dtFlag),
  );
  return {
    exists: true,
    covered: true,
    minDate: raw.minDate,
    maxDate: raw.maxDate,
    allRows: raw.allRows,
    rows: filtered,
    excludedSt: raw.allRows.length - filtered.length,
  };
}

export async function loadDuckPool(
  table: DuckPoolTable,
  iso: string,
  snap: DailySnapshot,
  opts: HistoryReadOptions = {},
): Promise<DuckPoolData> {
  const raw = await ensurePoolRaw(table, iso, opts);
  return filterRawPool(table, raw, snap);
}

/** 按日期读取某张池(自动加载该日池内代码的 ST/行情,不需要调用方先传全市场快照)。 */
export async function loadHistoryPoolForDate(
  table: DuckPoolTable,
  iso: string,
  opts: HistoryReadOptions = {},
): Promise<DuckPoolData> {
  const raw = await ensurePoolRaw(table, iso, opts);
  if (!raw.exists || !raw.covered) return filterRawPool(table, raw, { available: false, stMap: new Map(), prices: new Map() });
  const snap = await loadCodeSnapshot(iso, raw.allRows.map((r) => r.code), opts);
  return filterRawPool(table, raw, snap);
}

function duckErrText(prefix: string, e: unknown): string {
  return `${prefix}: ${sanitizeHistoryError(e, historyDuckDbPath())}`;
}

async function loadRawPoolDocDuck(dateIso: string, opts: HistoryReadOptions = {}): Promise<RawPoolLoad> {
  const base: RawPoolLoad = { available: false, covered: false, zbCovered: false, ztItems: null, zbItems: null, zbSource: null, note: "" };
  const dbPath = historyDuckDbPath();
  const inspected = inspectHistoryDuckDbFile(dbPath);
  if (!inspected.ok) {
    return {
      ...base,
      note: `历史数据库不可用: ${inspected.reason}`,
      reason: inspected.reason,
      errorCode: "unavailable",
    };
  }
  try {
    const rawZt = await ensurePoolRaw("zt_pool", dateIso, opts);
    if (!rawZt.exists) {
      const note = "历史数据库缺少表 zt_pool";
      return { ...base, note, reason: note, errorCode: "unavailable" };
    }
    if (!rawZt.covered) {
      const note = `历史涨停池未收录 ${dateIso}(非交易日或历史库三池覆盖 ${rawZt.minDate ?? "?"}~${rawZt.maxDate ?? "?"})`;
      return { ...base, note, reason: "该日无历史涨停池记录" };
    }
    const rawZb = await ensurePoolRaw("zb_pool", dateIso, opts);
    const zbCovered = Boolean(rawZb.exists && rawZb.covered);
    if (!rawZt.allRows.length) {
      // 非交易日(在表覆盖日期范围内但不在交易日历)仍按未收录;交易日零行才是覆盖内合法空集。
      let tradingDay = true;
      if (await duckHasTable("trading_calendar", opts)) {
        const cal = await duckQuery(
          "SELECT 1 AS ok FROM trading_calendar WHERE trade_date = CAST(? AS DATE) LIMIT 1",
          [dateIso],
          opts,
        );
        tradingDay = cal.length > 0;
      }
      if (!tradingDay) {
        const note = `历史涨停池未收录 ${dateIso}(非交易日)`;
        return { ...base, covered: false, zbCovered, note, reason: "该日无历史涨停池记录" };
      }
    }
    // 即使涨停池为空也继续加载炸板池(P2-2:零涨停日炸板池有行不能丢)。
    const poolCodes = [
      ...rawZt.allRows.map((r) => r.code),
      ...(zbCovered ? rawZb.allRows.map((r) => r.code) : []),
    ];
    const snap = await loadCodeSnapshot(dateIso, poolCodes, opts);
    const zt = filterRawPool("zt_pool", rawZt, snap);
    const zb = filterRawPool("zb_pool", rawZb, snap);
    const industry = await loadIndustryMap(
      [...zt.rows.map((r) => r.code), ...zb.rows.map((r) => r.code)],
      dateIso,
      opts,
    );
    const mapItem = (r: DuckPoolRow): HistoryPoolDocItem => ({
      c: r.code,
      n: r.name,
      hybk: r.industry || industry.get(r.code) || "",
      lbc: r.boards,
      zbc: r.broken,
      fbt: sealToHmmssInt(r.seal),
    });
    const ztItems = zt.rows.map(mapItem);
    const notes: string[] = [];
    if (zt.excludedSt > 0) notes.push(`已按默认口径排除 ST 涨停 ${zt.excludedSt} 只`);
    if (!ztItems.length) {
      notes.push(
        rawZt.allRows.length === 0
          ? `历史涨停池 ${dateIso} 无涨停记录(覆盖内空集)`
          : `历史涨停池 ${dateIso} 无可用记录(均为 ST 默认已排除)`,
      );
    }
    let zbItems: HistoryPoolDocItem[] | null = null;
    let zbSource: "zb_daily" | "tdx_zb_daily" | null = null;
    if (zb.exists && zb.covered && zb.rows.length > 0) {
      zbSource = "tdx_zb_daily";
      zbItems = zb.rows.map(mapItem);
      notes.unshift(TDX_ZB_NOTE);
    }
    if (zb.exists && zb.covered && zb.excludedSt > 0) {
      notes.push(`已按默认口径排除 ST 炸板 ${zb.excludedSt} 只`);
    }
    if (!zbItems) notes.push(zbCovered ? "炸板池为空或未收录" : "炸板池未覆盖");
    return {
      available: true,
      covered: true,
      zbCovered,
      ztItems,
      zbItems,
      zbSource,
      note: notes.join("; "),
    };
  } catch (e) {
    return {
      ...base,
      note: duckErrText("读取历史涨停池失败", e),
      reason: sanitizeHistoryError(e, dbPath),
      errorCode: errorCodeOf(e),
    };
  }
}

interface PrevMemberComputed {
  code: string;
  name: string;
  boards: number;
  sealTime: string;
  sector: string;
  retStored: number | null;
  retSource: "qfq" | "raw" | null;
}

interface DuckDayComputed {
  available: boolean;
  reason?: string;
  errorCode?: HistoryDbErrorCode;
  prevDate: string | null;
  sourceDate: string | null;
  computedAt: string;
  limitUp: number | null;
  highestBoard: number | null;
  brokenRate: number | null;
  medianRet: number | null;
  deepLoss: number | null;
  sample: number | null;
  promotionBase: number | null;
  promotionPromoted: number | null;
  promotionRate: number | null;
  ztSource: string | null;
  zbSource: string | null;
  prevMembers: PrevMemberComputed[];
  notes: string[];
  partial: boolean;
}

function medianNumeric(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function normalizeSealHms(v: string): string {
  const n = sealToHmmssInt(v);
  if (n === null) return "";
  const s = String(n).padStart(6, "0");
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4)}`;
}

export function boardsNorm(v: number | null): number {
  return v !== null && v >= 1 ? v : 1;
}

export interface PrevMemberRet {
  ret: number | null;
  source: "qfq" | "raw" | null;
  rawFallback: boolean;
  missingQuote: boolean;
}

/** 前一日涨停股在当日的涨跌幅(口径与 computeDuckDay / readHistorySettled 一致:复权因子折算,缺复权回退不复权,缺行情 null)。 */
export function prevMemberRet(
  curClose: number | null,
  curAdj: number | null,
  prevClose: number | null,
  prevAdj: number | null,
): PrevMemberRet {
  if (
    curClose !== null && prevClose !== null && curClose > 0 && prevClose > 0 &&
    curAdj !== null && prevAdj !== null && curAdj > 0 && prevAdj > 0
  ) {
    return { ret: ((curClose * curAdj) / (prevClose * prevAdj) - 1) * 100, source: "qfq", rawFallback: false, missingQuote: false };
  }
  if (curClose !== null && prevClose !== null && curClose > 0 && prevClose > 0) {
    return { ret: (curClose / prevClose - 1) * 100, source: "raw", rawFallback: true, missingQuote: false };
  }
  return { ret: null, source: null, rawFallback: false, missingQuote: true };
}

export interface DuckDayInput {
  iso: string;
  prevDate: string | null;
  sourceDate: string | null;
  computedAt: string;
  zt: { exists: boolean; covered: boolean; minDate: string | null; allRows: DuckPoolRow[]; rows: DuckPoolRow[]; excludedSt: number };
  zb: { exists: boolean; covered: boolean; minDate: string | null; allRows: DuckPoolRow[]; rows: DuckPoolRow[]; excludedSt: number };
  prevZt: { covered: boolean; minDate: string | null; rows: DuckPoolRow[] } | null;
  snapPrices: Map<string, { close: number | null; adjFactor: number | null }>;
  prevSnapPrices: Map<string, { close: number | null; adjFactor: number | null }>;
  industry: Map<string, string>;
}

/** 纯计算:给定当日/前日池与行情,产出六项读数(运行时 computeDuckDay 与离线预计算脚本共用同一套口径)。 */
export function computeDuckDayCore(input: DuckDayInput): DuckDayComputed {
  const {
    iso,
    prevDate,
    sourceDate,
    computedAt,
    zt,
    zb,
    prevZt,
    snapPrices,
    prevSnapPrices,
    industry,
  } = input;
  const notes: string[] = [];

  let limitUp: number | null = null;
  let highestBoard: number | null = null;
  let ztSource: string | null = null;
  if (!zt.exists) {
    notes.push("历史库缺少表 zt_pool");
  } else if (!zt.covered) {
    notes.push(`涨停池未覆盖 ${iso}(历史库三池自 ${zt.minDate ?? "?"} 起)`);
  } else {
    ztSource = "通达信";
    limitUp = zt.rows.length;
    highestBoard = zt.rows.length ? Math.max(...zt.rows.map((r) => boardsNorm(r.boards))) : null;
    if (!zt.allRows.length) notes.push("当日涨停池为空");
    else if (!zt.rows.length) notes.push(`当日涨停池均为 ST(默认已排除 ${zt.excludedSt} 只)`);
    else if (zt.excludedSt > 0) notes.push(`已按默认口径排除 ST 涨停 ${zt.excludedSt} 只`);
  }

  let zbCount: number | null = null;
  let zbSource: string | null = null;
  if (!zb.exists) {
    notes.push("历史库缺少表 zb_pool");
  } else if (!zb.covered) {
    notes.push("炸板池缺失");
  } else {
    zbSource = "zb_pool(通达信)";
    zbCount = zb.rows.length;
    if (zb.excludedSt > 0) notes.push(`已按默认口径排除 ST 炸板 ${zb.excludedSt} 只`);
  }
  const brokenRate =
    zbCount !== null && limitUp !== null && zbCount + limitUp > 0
      ? roundTo(zbCount / (zbCount + limitUp), 3)
      : null;

  let medianRet: number | null = null;
  let deepLoss: number | null = null;
  let sample: number | null = null;
  let promotionBase: number | null = null;
  let promotionPromoted: number | null = null;
  let promotionRate: number | null = null;
  const prevMembers: PrevMemberComputed[] = [];

  if (!prevDate) {
    notes.push("无前一交易日(历史库首日)");
  } else if (!prevZt || !prevZt.covered) {
    notes.push(`前一交易日 ${prevDate} 无涨停池数据(历史库三池自 ${prevZt?.minDate ?? "?"} 起)`);
  } else {
    const currentCodes = new Set(zt.covered ? zt.rows.map((r) => r.code) : []);
    const vals: number[] = [];
    let rawFallback = 0;
    let missingQuote = 0;
    const firstBoard: string[] = [];
    for (const r of prevZt.rows) {
      const b = boardsNorm(r.boards);
      if (b === 1 && r.code) firstBoard.push(r.code);
      const cur = snapPrices.get(r.code);
      const prv = prevSnapPrices.get(r.code);
      const calc = prevMemberRet(cur?.close ?? null, cur?.adjFactor ?? null, prv?.close ?? null, prv?.adjFactor ?? null);
      if (calc.rawFallback) rawFallback += 1;
      if (calc.missingQuote) missingQuote += 1;
      const ret = calc.ret;
      const retSource = calc.source;
      if (ret !== null) vals.push(ret);
      prevMembers.push({
        code: r.code,
        name: r.name,
        boards: b,
        sealTime: normalizeSealHms(r.seal),
        sector: industry.get(r.code) ?? "",
        retStored: ret === null ? null : roundTo(ret, 4),
        retSource,
      });
    }
    const expected = prevZt.rows.length;
    if (vals.length) {
      medianRet = roundTo(medianNumeric(vals), 2);
      deepLoss = vals.filter((v) => v <= -5).length;
      sample = vals.length;
      if (missingQuote > 0) {
        notes.push(`昨日涨停股有 ${missingQuote} 只缺当日行情,样本 ${sample}/${expected}`);
      }
      if (rawFallback > 0) {
        notes.push(`qfq 缺失,收益回退不复权 K 线(${rawFallback} 只)`);
      }
    } else {
      notes.push("昨日涨停股当日表现缺行情");
    }
    promotionBase = firstBoard.length;
    promotionPromoted = firstBoard.filter((c) => currentCodes.has(c)).length;
    if (promotionBase > 0) {
      promotionRate = roundTo(promotionPromoted / promotionBase, 3);
    } else {
      notes.push("前一交易日没有首板(1进2 分母为 0)");
    }
  }

  const six = [limitUp, highestBoard, brokenRate, medianRet, deepLoss, promotionRate];
  const partial = six.some((v) => v === null);
  return {
    available: true,
    prevDate,
    sourceDate,
    computedAt,
    limitUp,
    highestBoard,
    brokenRate,
    medianRet,
    deepLoss,
    sample,
    promotionBase,
    promotionPromoted,
    promotionRate,
    ztSource,
    zbSource,
    prevMembers,
    notes,
    partial,
  };
}

export async function computeDuckDay(iso: string, opts: HistoryReadOptions = {}): Promise<DuckDayComputed> {
  const empty: DuckDayComputed = {
    available: false,
    prevDate: null,
    sourceDate: null,
    computedAt: new Date().toISOString(),
    limitUp: null,
    highestBoard: null,
    brokenRate: null,
    medianRet: null,
    deepLoss: null,
    sample: null,
    promotionBase: null,
    promotionPromoted: null,
    promotionRate: null,
    ztSource: null,
    zbSource: null,
    prevMembers: [],
    notes: [],
    partial: true,
  };
  const dbPath = historyDuckDbPath();
  const inspected = inspectHistoryDuckDbFile(dbPath);
  if (!inspected.ok) return { ...empty, reason: `历史数据库不可用: ${inspected.reason}`, errorCode: "unavailable" };
  const useMemo = !opts.signal?.aborted;
  const mkey = refKey(iso, opts);
  if (useMemo) {
    const hit = memoLookup(computedDayCache, mkey);
    if (hit) return hit;
  }
  try {
    const tables = await duckTables(opts);
    for (const t of ["daily", "trading_calendar"]) {
      if (!tables.has(t)) return { ...empty, reason: `历史数据库缺少表 ${t}`, errorCode: "unavailable" };
    }
    const cal = await loadCalendarInfo(opts);
    if (!cal) {
      return { ...empty, reason: `历史派生库未覆盖 ${iso}(历史交易日历为空)` };
    }
    if (!cal.set.has(iso)) {
      return {
        ...empty,
        reason: `历史派生库未覆盖 ${iso}(非交易日或不在历史库交易日历内，覆盖 ${cal.minDate}~${cal.maxDate})`,
      };
    }
    const computedAt = cal.builtAt ?? new Date().toISOString();
    const prevDate = calendarPrevDate(cal, iso);
    const sourceDate = cal.maxDate;

    const ztRaw = await ensurePoolRaw("zt_pool", iso, opts);
    const zbRaw = await ensurePoolRaw("zb_pool", iso, opts);
    const prevZtRaw = prevDate ? await ensurePoolRaw("zt_pool", prevDate, opts) : null;

    const currentCodes = [
      ...(ztRaw.exists && ztRaw.covered ? ztRaw.allRows.map((r) => r.code) : []),
      ...(zbRaw.exists && zbRaw.covered ? zbRaw.allRows.map((r) => r.code) : []),
      ...(prevZtRaw && prevZtRaw.exists && prevZtRaw.covered ? prevZtRaw.allRows.map((r) => r.code) : []),
    ];
    const snap = await loadCodeSnapshot(iso, currentCodes, opts);
    const prevSnap = prevDate && prevZtRaw && prevZtRaw.exists && prevZtRaw.covered
      ? await loadCodeSnapshot(prevDate, prevZtRaw.allRows.map((r) => r.code), opts)
      : { available: false, stMap: new Map(), prices: new Map() };

    const zt = filterRawPool("zt_pool", ztRaw, snap);
    const zb = filterRawPool("zb_pool", zbRaw, snap);
    const prevZt = prevDate && prevZtRaw
      ? filterRawPool("zt_pool", prevZtRaw, prevSnap)
      : null;
    const industry = prevDate && prevZt && prevZt.covered
      ? await loadIndustryMap(prevZt.rows.map((r) => r.code), prevDate, opts)
      : new Map<string, string>();

    const d = computeDuckDayCore({
      iso,
      prevDate,
      sourceDate,
      computedAt,
      zt: { exists: zt.exists, covered: zt.covered, minDate: zt.minDate, allRows: zt.allRows, rows: zt.rows, excludedSt: zt.excludedSt },
      zb: { exists: zb.exists, covered: zb.covered, minDate: zb.minDate, allRows: zb.allRows, rows: zb.rows, excludedSt: zb.excludedSt },
      prevZt: prevZt ? { covered: prevZt.covered, minDate: prevZt.minDate, rows: prevZt.rows } : null,
      snapPrices: snap.prices,
      prevSnapPrices: prevSnap.prices,
      industry,
    });
    if (useMemo) memoStore(computedDayCache, mkey, cloneValue(d));
    return d;
  } catch (e) {
    return {
      ...empty,
      reason: duckErrText("读取历史每日读数失败", e),
      errorCode: errorCodeOf(e),
    };
  }
}

// ---------------------------------------------------------------- 预计算表(app_daily_readings / app_settled_pool)
function normalizeDuckDateValue(v: unknown): string | null {
  const s = textOrNull(v);
  if (!s) return null;
  return normalizeHistoryDate(s.slice(0, 10)) ?? normalizeHistoryDate(s);
}

function preDisabled(state: { gen: string; disabled: boolean }): boolean {
  return state.gen === cacheGen() && state.disabled;
}

function markPreDisabled(state: { gen: string; disabled: boolean }): void {
  state.gen = cacheGen();
  state.disabled = true;
}

function ensurePreDailyCache(): { gen: string; map: Map<string, PreDailyRow | null> } {
  const gen = cacheGen();
  if (preDailyCache.gen !== gen) preDailyCache = { gen, map: new Map() };
  return preDailyCache;
}

function ensurePreSettledCache(): { gen: string; map: Map<string, PreSettledRow[]> } {
  const gen = cacheGen();
  if (preSettledCache.gen !== gen) preSettledCache = { gen, map: new Map() };
  return preSettledCache;
}

function toPreDailyRow(r: DuckRow): PreDailyRow | null {
  const date = normalizeDuckDateValue(r.date);
  if (!date) return null;
  return {
    date,
    prev_date: normalizeDuckDateValue(r.prev_date),
    limit_up: finiteNumber(r.limit_up),
    highest_board: finiteNumber(r.highest_board),
    broken_rate: finiteNumber(r.broken_rate),
    money_effect_median: finiteNumber(r.money_effect_median),
    loss_deep5_count: finiteNumber(r.loss_deep5_count),
    money_effect_sample: finiteNumber(r.money_effect_sample),
    promotion_base: finiteNumber(r.promotion_base),
    promotion_promoted: finiteNumber(r.promotion_promoted),
    promotion_1to2: finiteNumber(r.promotion_1to2),
    zt_source: textOrNull(r.zt_source),
    zb_source: textOrNull(r.zb_source),
    source_date: normalizeDuckDateValue(r.source_date),
    computed_at: textOrNull(r.computed_at),
    status: textOrNull(r.status),
    note: textOrNull(r.note),
  };
}

function preDailyToDay(iso: string, row: PreDailyRow): DuckDayComputed {
  const note = row.note ?? "";
  return {
    available: true,
    prevDate: row.prev_date,
    sourceDate: row.source_date,
    computedAt: row.computed_at ?? new Date().toISOString(),
    limitUp: row.limit_up,
    highestBoard: row.highest_board,
    brokenRate: row.broken_rate,
    medianRet: row.money_effect_median,
    deepLoss: row.loss_deep5_count,
    sample: row.money_effect_sample,
    promotionBase: row.promotion_base,
    promotionPromoted: row.promotion_promoted,
    promotionRate: row.promotion_1to2,
    ztSource: row.zt_source,
    zbSource: row.zb_source,
    prevMembers: [],
    notes: note ? [note] : [],
    partial: row.status === "partial",
  };
}

function toPreSettledRow(r: DuckRow): PreSettledRow | null {
  const date = normalizeDuckDateValue(r.date);
  const code = asCode6(r.code);
  if (!date || !code) return null;
  return {
    date,
    prev_date: normalizeDuckDateValue(r.prev_date),
    code,
    name: String(r.name ?? ""),
    ret: finiteNumber(r.ret),
    prev_boards: finiteNumber(r.prev_boards),
    seal_time: textOrNull(r.seal_time),
    sector: textOrNull(r.sector),
    limit_up: r.limit_up,
  };
}

const PRE_DAILY_COLUMNS =
  "date, prev_date, limit_up, highest_board, broken_rate, money_effect_median, loss_deep5_count, " +
  "money_effect_sample, promotion_base, promotion_promoted, promotion_1to2, zt_source, zb_source, " +
  "source_date, computed_at, status, note";
const PRE_SETTLED_COLUMNS = "date, prev_date, code, name, ret, prev_boards, seal_time, sector, limit_up";

async function loadPrecomputedDailyRow(iso: string, opts: HistoryReadOptions = {}): Promise<PreDailyRow | null> {
  if (preDisabled(preDailyDisabled)) return null;
  const cache = ensurePreDailyCache();
  if (cache.map.has(iso)) return cache.map.get(iso) ?? null;
  let has = false;
  try {
    has = await duckHasTable("app_daily_readings", opts);
  } catch {
    return null;
  }
  if (!has) {
    cache.map.set(iso, null);
    return null;
  }
  try {
    const rows = await duckQuery(
      `SELECT ${PRE_DAILY_COLUMNS} FROM app_daily_readings WHERE CAST(date AS VARCHAR) = ?`,
      [iso],
      opts,
    );
    const row = rows.length ? toPreDailyRow(rows[0]!) : null;
    ensurePreDailyCache().map.set(iso, row);
    return row;
  } catch (e) {
    if (e instanceof HistoryDbError && e.code !== "query") return null;
    markPreDisabled(preDailyDisabled);
    return null;
  }
}

async function loadPrecomputedSettledRows(iso: string, opts: HistoryReadOptions = {}): Promise<PreSettledRow[]> {
  if (preDisabled(preSettledDisabled)) return [];
  const cache = ensurePreSettledCache();
  const hit = cache.map.get(iso);
  if (hit) return hit;
  let has = false;
  try {
    has = await duckHasTable("app_settled_pool", opts);
  } catch {
    return [];
  }
  if (!has) {
    cache.map.set(iso, []);
    return [];
  }
  try {
    const raw = await duckQuery(
      `SELECT ${PRE_SETTLED_COLUMNS} FROM app_settled_pool WHERE CAST(date AS VARCHAR) = ? ORDER BY code`,
      [iso],
      opts,
    );
    const rows = raw.map(toPreSettledRow).filter((x): x is PreSettledRow => x !== null);
    ensurePreSettledCache().map.set(iso, rows);
    return rows;
  } catch (e) {
    if (e instanceof HistoryDbError && e.code !== "query") return [];
    markPreDisabled(preSettledDisabled);
    return [];
  }
}

/** 批量预热预计算表日期范围(不存在/失败静默跳过,后续读取自动回退现算)。 */
async function preloadPrecomputedRanges(dates: string[], opts: HistoryReadOptions): Promise<void> {
  const sorted = [...new Set(dates)].sort();
  if (!sorted.length) return;
  const lo = sorted[0]!;
  const hi = sorted[sorted.length - 1]!;
  if (!preDisabled(preDailyDisabled) && (await duckHasTable("app_daily_readings", opts))) {
    const cache = ensurePreDailyCache();
    const missing = sorted.filter((d) => !cache.map.has(d));
    if (missing.length) {
      try {
        const rows = await duckQuery(
          `SELECT ${PRE_DAILY_COLUMNS} FROM app_daily_readings WHERE CAST(date AS VARCHAR) BETWEEN ? AND ?`,
          [lo, hi],
          opts,
        );
        const cacheNow = ensurePreDailyCache();
        const seen = new Set<string>();
        for (const r of rows) {
          const row = toPreDailyRow(r);
          if (!row) continue;
          seen.add(row.date);
          if (!cacheNow.map.has(row.date)) cacheNow.map.set(row.date, row);
        }
        for (const d of missing) if (!seen.has(d)) cacheNow.map.set(d, null);
      } catch {
        markPreDisabled(preDailyDisabled);
      }
    }
  }
  if (!preDisabled(preSettledDisabled) && (await duckHasTable("app_settled_pool", opts))) {
    const cache = ensurePreSettledCache();
    const missing = sorted.filter((d) => !cache.map.has(d));
    if (missing.length) {
      try {
        const rows = await duckQuery(
          `SELECT ${PRE_SETTLED_COLUMNS} FROM app_settled_pool WHERE CAST(date AS VARCHAR) BETWEEN ? AND ? ORDER BY date, code`,
          [lo, hi],
          opts,
        );
        const cacheNow = ensurePreSettledCache();
        const byDate = new Map<string, PreSettledRow[]>();
        for (const r of rows) {
          const row = toPreSettledRow(r);
          if (!row) continue;
          const list = byDate.get(row.date) ?? [];
          list.push(row);
          byDate.set(row.date, list);
        }
        for (const d of missing) {
          const list = byDate.get(d) ?? [];
          if (!cacheNow.map.has(d)) cacheNow.map.set(d, list);
        }
      } catch {
        markPreDisabled(preSettledDisabled);
      }
    }
  }
}

function buildHistoryDailyFromComputed(iso: string, d: DuckDayComputed): HistoryDailyResult {
  const { limitUp, highestBoard, brokenRate, medianRet, deepLoss, sample, promotionBase, promotionPromoted, promotionRate } = d;
  const prevLabel = d.prevDate ?? "前一交易日";
  const note = d.notes.join("; ");
  const rowStatus: "ok" | "partial" = d.partial ? "partial" : "ok";
  const prevDate = d.prevDate;
  const zbSource = d.zbSource;
  const ztSource = d.ztSource;
  const sourceDate = d.sourceDate ?? iso;
  const computedAt = d.computedAt;

  const specs: { field: string; value: number | null; unit: string; record_key?: string; note: string }[] = [
    { field: "limit_up_count", value: limitUp, unit: "只", note: "DuckDB zt_pool 当日行数(默认排除 ST,历史回填非实时东财原值)" },
    { field: "ladder_highest", value: highestBoard, unit: "板", note: "zt_pool 连续涨停天数最大值(空按 1,默认排除 ST)" },
    { field: "broken_rate", value: brokenRate, unit: "小数", note: `炸板 ÷ (涨停 + 炸板);炸板池来源 ${zbSource ?? "缺失"}` },
    { field: "money_effect_sample", value: sample, unit: "只", note: `${prevLabel} 涨停股在 ${iso} 有行情的样本数(历史回填)` },
    { field: "money_effect_median_ret", value: medianRet, unit: "%", note: `${prevLabel} 涨停股在 ${iso} 的收益中位数(复权口径 close 环比)` },
    { field: "loss_deep5_count", value: deepLoss, unit: "只", note: `${prevLabel} 涨停股在 ${iso} 跌幅 ≥ 5% 只数` },
    { field: "promotion_base", value: promotionBase, unit: "只", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
    { field: "promotion_promoted", value: promotionPromoted, unit: "只", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
    { field: "promotion_rate", value: promotionRate, unit: "小数", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
  ];
  const evidence: HistoryEvidence[] = [];
  const missing: HistoryEnvelopeMissing[] = [];
  for (const spec of specs) {
    if (spec.value === null || !Number.isFinite(spec.value)) {
      missing.push({ field: spec.field, period: iso, reason: note || "历史派生库该字段缺失(未按 0 填充)" });
      continue;
    }
    evidence.push({
      id: `ev-hist-${iso}-${spec.field}${spec.record_key ? `-${spec.record_key}` : ""}`,
      symbol: "MARKET",
      market: "CN",
      field: spec.field,
      value: spec.value,
      unit: spec.unit,
      currency: "n/a",
      period: iso,
      as_of: iso,
      source: HISTORY_ARCHIVE_SOURCE,
      endpoint: "DuckDB daily / zt_pool / zb_pool → daily readings",
      fetched_at: computedAt,
      adjustment: "not_applicable",
      ...(spec.record_key ? { record_key: spec.record_key } : {}),
      note: spec.note,
    });
  }

  const text =
    `[每日情绪读数 ${iso}｜archive-derived] 涨停 ${fmtCount(limitUp)} 只、最高 ${fmtCount(highestBoard)} 板、炸板率 ${fmtRate(brokenRate)}；` +
    `昨日涨停股今日中位 ${fmtPct(medianRet)}、跌超 5% ${fmtCount(deepLoss)} 只；1进2 ${fmtRate(promotionRate)}` +
    (note ? `（${note}）` : "");

  const envelope: HistoryDailyEnvelope = {
    script: "cn_shortline_daily",
    symbol: "MARKET",
    market: "CN",
    status: rowStatus,
    fetched_at: computedAt,
    primary_source: HISTORY_ARCHIVE_SOURCE,
    used_sources: [HISTORY_ARCHIVE_SOURCE],
    evidence,
    extra: {
      date: iso,
      prev_date: prevDate,
      settled: true,
      text,
      archive_derived: true,
      source_date: sourceDate,
      note,
      zb_source: zbSource,
      zt_source: ztSource,
      result: {
        date: iso,
        prev_date: prevDate,
        settled: true,
        readings: {
          limit_up: limitUp,
          highest_board: highestBoard,
          broken_rate: brokenRate,
          money_effect: medianRet,
          deep_loss: deepLoss,
          sample,
          promotion_1to2: promotionRate,
          promotion_base: promotionBase,
          promotion_promoted: promotionPromoted,
        },
      },
    },
    errors: [],
    missing,
  };
  return {
    available: true,
    envelope,
    date: iso,
    status: rowStatus,
    source: HISTORY_ARCHIVE_SOURCE,
  };
}

async function readHistoryDailyDuck(
  iso: string,
  base: HistoryDailyResult,
  opts: HistoryReadOptions = {},
): Promise<HistoryDailyResult> {
  const pre = await loadPrecomputedDailyRow(iso, opts);
  if (pre) return buildHistoryDailyFromComputed(iso, preDailyToDay(iso, pre));
  const d = await computeDuckDay(iso, opts);
  if (!d.available) return { ...base, reason: d.reason, ...(d.errorCode ? { error_code: d.errorCode } : {}) };
  return buildHistoryDailyFromComputed(iso, d);
}

async function readHistorySettledDuck(
  iso: string,
  base: HistorySettledResult,
  opts: HistoryReadOptions = {},
): Promise<HistorySettledResult> {
  const pre = await loadPrecomputedSettledRows(iso, opts);
  if (pre.length) {
    const prevDate = pre.find((r) => r.prev_date)?.prev_date ?? null;
    const rows: HistorySettledRow[] = [];
    for (const p of pre) {
      const ret = p.ret;
      if (ret === null) continue;
      const prevBoards = boardsNorm(p.prev_boards);
      const sealRaw = p.seal_time ?? "";
      const storedLimitUp = dbBoolValue(p.limit_up);
      rows.push({
        code: p.code,
        name: p.name,
        ret,
        prev_boards: prevBoards,
        seal_time: sealRaw.replaceAll(":", ""),
        sector: p.sector ?? "",
        limit_up: storedLimitUp === null ? isLimitUpRet(ret, p.code, p.name, iso) : storedLimitUp,
      });
    }
    const expected = pre.length;
    const sample = rows.length;
    return {
      available: true,
      date: iso,
      prev_date: prevDate,
      settled: true,
      sample,
      coverage: sample,
      expected_sample: expected,
      coverage_rate: expected > 0 ? roundTo(sample / expected, 3) : null,
      partial: sample < expected,
      rows,
      covered: true,
      source: HISTORY_ARCHIVE_SOURCE,
      note: "来自 archive-derived(app_settled_pool,默认排除 ST);seal_time 为前日涨停池首次封板时间(HHMMSS),与东财昨日涨停池的最后封板时间口径不同;ret 由复权因子折算口径环比重算",
    };
  }
  const d = await computeDuckDay(iso, opts);
  if (!d.available) return { ...base, reason: d.reason, ...(d.errorCode ? { error_code: d.errorCode } : {}) };
  if (!d.prevDate || !d.prevMembers.length) {
    return {
      ...base,
      prev_date: d.prevDate,
      covered: true,
      reason: `历史派生库无 ${iso} 的昨日涨停股表现(首日无前一日或未覆盖)`,
    };
  }
  const rows: HistorySettledRow[] = [];
  for (const m of d.prevMembers) {
    const ret = m.retStored;
    if (ret === null) continue;
    rows.push({
      code: m.code,
      name: m.name,
      ret,
      prev_boards: m.boards,
      seal_time: m.sealTime.replaceAll(":", ""),
      sector: m.sector,
      limit_up: isLimitUpRet(ret, m.code, m.name, iso),
    });
  }
  const expected = d.prevMembers.length;
  const sample = rows.length;
  return {
    available: true,
    date: iso,
    prev_date: d.prevDate,
    settled: true,
    sample,
    coverage: sample,
    expected_sample: expected,
    coverage_rate: expected > 0 ? roundTo(sample / expected, 3) : null,
    partial: sample < expected,
    rows,
    covered: true,
    source: HISTORY_ARCHIVE_SOURCE,
    note: "来自 archive-derived(DuckDB zt_pool + daily 现算 settled_pool,默认排除 ST);seal_time 为前日涨停池首次封板时间(HHMMSS),与东财昨日涨停池的最后封板时间口径不同;ret 由复权因子折算口径环比重算",
  };
}

/** 从只读原始包取当日涨停池 / 炸板池,转成东财 pool 原始行形状(供 parsePool 与适配层共用)。 */
async function loadRawPoolDoc(
  dataRoot: string,
  dateIso: string,
  opts: HistoryReadOptions = {},
): Promise<RawPoolLoad> {
  if (isDuckDbHistoryEnabled()) {
    const useMemo = !opts.signal?.aborted;
    const mkey = refKey(dateIso, opts);
    if (useMemo) {
      const hit = memoLookup(rawPoolDocCache, mkey);
      if (hit) return cloneValue(hit);
    }
    const res = await loadRawPoolDocDuck(dateIso, opts);
    if (useMemo && (res.available || !res.errorCode)) memoStore(rawPoolDocCache, mkey, cloneValue(res));
    return res;
  }
  const base: RawPoolLoad = { available: false, covered: false, zbCovered: false, ztItems: null, zbItems: null, zbSource: null, note: "" };
  const opened: HistoryOpenResult = openHistoryPackDb(dataRoot, "zt_data/zt_pool.db");
  if (!opened.ok) {
    return { ...base, note: `历史原始包不可用: ${opened.reason}`, reason: opened.reason };
  }
  const db = opened.db;
  try {
    const raw = compactHistoryDate(dateIso);
    const ztRows = historyAll(
      db,
      "SELECT 代码, 名称, 连板数, 炸板次数, 所属行业, 首次封板时间 FROM zt_daily WHERE date = ? ORDER BY 代码",
      raw,
    );
    const ztItems: HistoryPoolDocItem[] = ztRows.map((r) => ({
      c: String(r["代码"] ?? "").trim().padStart(6, "0"),
      n: String(r["名称"] ?? ""),
      hybk: String(r["所属行业"] ?? ""),
      lbc: intOrNull(r["连板数"]),
      zbc: intOrNull(r["炸板次数"]),
      fbt: sealToHmmssInt(r["首次封板时间"]),
    }));

    let zbItems: HistoryPoolDocItem[] | null = null;
    let zbSource: "zb_daily" | "tdx_zb_daily" | null = null;
    let note = "";
    try {
      const zbRows = historyAll(
        db,
        "SELECT 代码, 名称, 炸板次数, 所属行业 FROM zb_daily WHERE date = ? ORDER BY 代码",
        raw,
      );
      if (zbRows.length) {
        zbSource = "zb_daily";
        zbItems = zbRows.map((r) => ({
          c: String(r["代码"] ?? "").trim().padStart(6, "0"),
          n: String(r["名称"] ?? ""),
          hybk: String(r["所属行业"] ?? ""),
          lbc: null,
          zbc: intOrNull(r["炸板次数"]),
          fbt: null,
        }));
      }
    } catch {
      /* zb_daily 表不存在时回退通达信 */
    }
    if (!zbItems) {
      try {
        const tdxRows = historyAll(
          db,
          "SELECT 代码, 名称, 首次涨停时间, 涨停打开次数 FROM tdx_zb_daily WHERE date = ? ORDER BY 代码",
          raw,
        );
        if (tdxRows.length) {
          zbSource = "tdx_zb_daily";
          note = TDX_ZB_NOTE;
          zbItems = tdxRows.map((r) => ({
            c: String(r["代码"] ?? "").trim().padStart(6, "0"),
            n: String(r["名称"] ?? ""),
            hybk: "",
            lbc: null,
            zbc: intOrNull(r["涨停打开次数"]),
            fbt: sealToHmmssInt(r["首次涨停时间"]),
          }));
        }
      } catch {
        /* 无通达信炸板池表 */
      }
    }

    const zt = ztItems.length ? ztItems : null;
    if (!zt) {
      const missingNote = `历史涨停池未收录 ${dateIso}(非交易日或不在数据包范围)`;
      return {
        ...base,
        note: note ? `${note}; ${missingNote}` : missingNote,
        reason: "该日无历史涨停池记录",
      };
    }
    const notes: string[] = [];
    if (note) notes.push(note);
    if (!zbItems) notes.push("炸板池为空或未收录");
    return {
      available: true,
      covered: true,
      // legacy 原始包没有精确覆盖元数据:只有实际(未排除 ST 的)炸板行存在时才认覆盖;null 不当定稿空池。
      zbCovered: zbItems !== null,
      ztItems,
      zbItems,
      zbSource,
      note: notes.join("; "),
    };
  } catch (e) {
    return { ...base, note: `读取历史涨停池失败: ${errText(e)}`, reason: errText(e) };
  } finally {
    closeHistoryDb(db);
  }
}

/**
 * 读取某日历史涨停池与炸板池,映射为 review_tiers.ZtStock:
 * symbol=6 位代码, name, industry=所属行业(空 → 未分类), boards=连板数(非法 null),
 * first_seal=首次封板时间(HH:MM:SS,空/非法 null), broken_times=炸板次数/涨停打开次数。
 * 2026-07-29 起炸板池来自 zb_daily(无首封时间/连板数字段 → first_seal/boards 为 null);
 * 更早来自 tdx_zb_daily(字段较少,note 注明;industry=未分类)。无数据返回 null + note,不伪装空池。
 */
export async function readHistoryPools(
  dataRoot: string,
  date: string,
  opts: HistoryReadOptions = {},
): Promise<HistoryPoolsResult> {
  const iso = normalizeHistoryDate(date);
  if (!iso) {
    return {
      available: false,
      date: String(date),
      zt: null,
      zb: null,
      note: "日期要写成 YYYY-MM-DD 或 YYYYMMDD",
      source: HISTORY_ARCHIVE_SOURCE,
      zb_source: null,
      reason: "bad_date",
    };
  }
  if (isDuckDbHistoryEnabled()) {
    const useMemo = !opts.signal?.aborted;
    const mkey = refKey(iso, opts);
    if (useMemo) {
      const hit = memoLookup(poolsResultCache, mkey);
      if (hit) return cloneValue(hit);
    }
    const res = await readHistoryPoolsInner(dataRoot, iso, opts);
    if (useMemo && (res.available || res.covered || !res.error_code)) memoStore(poolsResultCache, mkey, cloneValue(res));
    return res;
  }
  return readHistoryPoolsInner(dataRoot, iso, opts);
}

async function readHistoryPoolsInner(
  dataRoot: string,
  iso: string,
  opts: HistoryReadOptions = {},
): Promise<HistoryPoolsResult> {
  const base: HistoryPoolsResult = {
    available: false,
    date: iso,
    zt: null,
    zb: null,
    note: "",
    source: HISTORY_ARCHIVE_SOURCE,
    zb_source: null,
  };
  const loaded = await loadRawPoolDoc(dataRoot, iso, opts);
  if (!loaded.available || !loaded.ztItems) {
    return {
      ...base,
      available: false,
      zt: null,
      zb: null,
      note: loaded.note,
      zb_source: loaded.zbSource,
      covered: loaded.covered,
      zb_covered: loaded.zbCovered,
      ...(loaded.reason ? { reason: loaded.reason } : {}),
      ...(loaded.errorCode ? { error_code: loaded.errorCode } : {}),
    };
  }
  const zt = parsePool({ data: { pool: loaded.ztItems } });
  const zb = loaded.zbItems ? parsePool({ data: { pool: loaded.zbItems } }) : null;
  return {
    available: Boolean(zt && zt.length),
    date: iso,
    zt: zt && zt.length ? zt : null,
    zb: zb && zb.length ? zb : null,
    note: loaded.note,
    source: HISTORY_ARCHIVE_SOURCE,
    zb_source: loaded.zbSource,
    covered: loaded.covered,
    zb_covered: loaded.zbCovered,
  };
}

/**
 * 原始兼容文档(供 parsePool 直接使用):
 *   endpoint = "em_zt_pool" | "em_zb_pool"; 返回 { data: { pool: [{c,n,hybk,lbc,zbc,fbt}] } }
 * fbt 统一为 HMMSS 整数(parsePool 的 sealTime 输入口径);无数据时 data=null(parsePool → null)。
 */
export async function readHistoryPoolDoc(
  dataRoot: string,
  endpoint: string,
  date: string,
  opts: HistoryReadOptions = {},
): Promise<HistoryPoolDoc> {
  const iso = normalizeHistoryDate(date);
  const base: HistoryPoolDoc = {
    data: null,
    date: iso ?? String(date),
    endpoint,
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  if (endpoint !== "em_zt_pool" && endpoint !== "em_zb_pool") {
    return { ...base, note: "不支持的端点(仅 em_zt_pool / em_zb_pool)", reason: "bad_endpoint" };
  }
  if (!iso) return { ...base, note: "日期要写成 YYYY-MM-DD 或 YYYYMMDD", reason: "bad_date" };
  if (isDuckDbHistoryEnabled()) {
    const useMemo = !opts.signal?.aborted;
    const key = refKey(`${endpoint}|${iso}`, opts);
    if (useMemo) {
      const hit = memoLookup(poolDocResultCache, key);
      if (hit) return cloneValue(hit);
    }
    const res = await readHistoryPoolDocInner(dataRoot, iso, endpoint, opts);
    if (useMemo && (res.data !== null || res.covered || !res.error_code)) memoStore(poolDocResultCache, key, cloneValue(res));
    return res;
  }
  return readHistoryPoolDocInner(dataRoot, iso, endpoint, opts);
}

async function readHistoryPoolDocInner(
  dataRoot: string,
  iso: string,
  endpoint: string,
  opts: HistoryReadOptions = {},
): Promise<HistoryPoolDoc> {
  const base: HistoryPoolDoc = {
    data: null,
    date: iso,
    endpoint,
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  const loaded = await loadRawPoolDoc(dataRoot, iso, opts);
  if (endpoint === "em_zt_pool") {
    if (!loaded.ztItems) {
      return {
        ...base,
        covered: loaded.covered,
        note: loaded.note,
        ...(loaded.reason ? { reason: loaded.reason } : {}),
        ...(loaded.errorCode ? { error_code: loaded.errorCode } : {}),
      };
    }
    return {
      data: { pool: loaded.ztItems },
      date: iso,
      endpoint,
      source: HISTORY_ARCHIVE_SOURCE,
      zb_source: loaded.zbSource,
      covered: loaded.covered,
      note: loaded.note,
    };
  }
  if (!loaded.zbItems) {
    return {
      ...base,
      covered: loaded.covered && loaded.zbCovered,
      note: loaded.available ? (loaded.note || "炸板池为空或未收录") : loaded.note,
      reason: loaded.available ? "empty_zb_pool" : loaded.reason ?? "unavailable",
      ...(loaded.errorCode ? { error_code: loaded.errorCode } : {}),
    };
  }
  return {
    data: { pool: loaded.zbItems },
    date: iso,
    endpoint,
    source: HISTORY_ARCHIVE_SOURCE,
    zb_source: loaded.zbSource,
    covered: loaded.covered && loaded.zbCovered,
    note: loaded.zbSource === "tdx_zb_daily" ? TDX_ZB_NOTE : "",
  };
}

// ---------------------------------------------------------------- cn_shortline_settled 兼容形状
export interface HistorySettledRow {
  code: string;
  name: string;
  ret: number | null;
  prev_boards: number;
  /** 前日首次封板时间 HHMMSS(与东财 yzt 池的最后封板时间口径不同) */
  seal_time: string;
  sector: string;
  limit_up: boolean | null;
}

export interface HistorySettledResult {
  available: boolean;
  date: string;
  prev_date: string | null;
  settled: true;
  sample: number;
  coverage: number;
  expected_sample: number;
  coverage_rate: number | null;
  partial: boolean;
  rows: HistorySettledRow[];
  source: typeof HISTORY_ARCHIVE_SOURCE;
  /** 目标日在历史库交易日历/池表覆盖范围内(覆盖内无行 = 合法空集;未覆盖为 false) */
  covered?: boolean;
  note: string;
  reason?: string;
  error_code?: HistoryDbErrorCode;
}

/** 按代码/名称判涨跌幅制度(与 data-access sources/shortline.py::limit_pct 同口径)。 */
export function limitPctOf(code: string, name: string, day: string): number {
  const st = name.normalize("NFKC").toUpperCase().includes("ST");
  if (/^(43|83|87|88|92)/.test(code)) return 30;
  if (/^(30|688|689)/.test(code)) return 20;
  if (st) return day < "2026-07-06" ? 5 : 10;
  return 10;
}

function isLimitUpRet(ret: number | null, code: string, name: string, day: string): boolean | null {
  if (ret === null) return null;
  return ret >= limitPctOf(code, name, day) - 0.3;
}

/**
 * 昨日涨停股当日表现明细(兼容 cn_shortline_settled 的 rows 形状),来自 derived.settled_pool。
 * ⚠️ 与东财 yzt 池的差异:本适配的 seal_time 是前日 zt_daily 的首次封板时间(HHMMSS),
 * 不是东财昨日涨停池的最后封板时间;ret 由 qfq K 线 close 环比重算;均标 archive-derived。
 */
export async function readHistorySettled(
  dataRoot: string,
  date: string,
  opts: HistoryReadOptions = {},
): Promise<HistorySettledResult> {
  const iso = normalizeHistoryDate(date);
  const base: HistorySettledResult = {
    available: false,
    date: iso ?? String(date),
    prev_date: null,
    settled: true,
    sample: 0,
    coverage: 0,
    expected_sample: 0,
    coverage_rate: null,
    partial: false,
    rows: [],
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  if (!iso) return { ...base, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  if (isDuckDbHistoryEnabled()) {
    const useMemo = !opts.signal?.aborted;
    const mkey = refKey(iso, opts);
    if (useMemo) {
      const hit = memoLookup(settledResultCache, mkey);
      if (hit) return cloneValue(hit);
    }
    const res = await readHistorySettledDuck(iso, base, opts);
    if (useMemo && (res.available || !res.error_code)) memoStore(settledResultCache, mkey, cloneValue(res));
    return res;
  }
  const opened = openHistoryDerivedDb(dataRoot);
  if (!opened.ok) return { ...base, reason: `历史派生库不可用: ${opened.reason}` };
  const db = opened.db;
  try {
    const raw = historyAll(
      db,
      "SELECT date, code, name, ret, prev_boards, seal_time, sector, prev_date, note FROM settled_pool WHERE date = ? ORDER BY code",
      iso,
    );
    if (!raw.length) {
      return { ...base, reason: `历史派生库无 ${iso} 的昨日涨停股表现(首日无前一日或未覆盖)` };
    }
    let prevDate: string | null = null;
    const rows: HistorySettledRow[] = [];
    for (const r of raw) {
      if (!prevDate) prevDate = textOrNull(r.prev_date);
      const ret = finiteNumber(r.ret);
      if (ret === null) continue;
      const code = String(r.code ?? "");
      const name = String(r.name ?? "");
      const sealRaw = textOrNull(r.seal_time);
      rows.push({
        code,
        name,
        ret,
        prev_boards: finiteNumber(r.prev_boards) ?? 1,
        seal_time: sealRaw ? sealRaw.replaceAll(":", "") : "",
        sector: String(r.sector ?? ""),
        limit_up: isLimitUpRet(ret, code, name, iso),
      });
    }
    const expected = raw.length;
    const sample = rows.length;
    return {
      available: true,
      date: iso,
      prev_date: prevDate,
      settled: true,
      sample,
      coverage: sample,
      expected_sample: expected,
      coverage_rate: expected > 0 ? roundTo(sample / expected, 3) : null,
      partial: sample < expected,
      rows,
      source: HISTORY_ARCHIVE_SOURCE,
      note: "来自 archive-derived settled_pool;seal_time 为前日 zt_daily 首次封板时间(HHMMSS),与东财昨日涨停池的最后封板时间口径不同;ret 由 qfq K 线 close 环比重算",
    };
  } catch (e) {
    return { ...base, reason: `读取历史昨日涨停表现失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

// ---------------------------------------------------------------- 按日期窗口批量预热(视图层用)
export interface PreloadHistoryOptions {
  /** 需要样例明细(cn_shortline_settled):预计算表缺失时同时预热现算所需数据 */
  needSettled?: boolean;
  /** 需要结构/事实(zt+zb+dt 池与行业) */
  needStructure?: boolean;
  /** 无论预计算是否覆盖都预热基础池/日线(如 reviewTiers 池文档) */
  forceBase?: boolean;
  query?: HistoryReadOptions;
}

async function preloadPoolRawRange(table: DuckPoolTable, dates: string[], opts: HistoryReadOptions): Promise<void> {
  const uniq = [...new Set(dates.filter((d) => normalizeHistoryDate(d) !== null))].sort();
  if (!uniq.length) return;
  if (!(await duckHasTable(table, opts))) return;
  const missing = uniq.filter((d) => !cacheLookup(poolRawCache, `${table}|${d}`));
  if (!missing.length) return;
  const { minDate, maxDate } = await loadDuckPoolCoverage(table, opts);
  const coveredMissing: string[] = [];
  for (const d of missing) {
    const covered = Boolean(minDate && maxDate && d >= minDate && d <= maxDate);
    if (!covered) {
      cacheStore(poolRawCache, `${table}|${d}`, { exists: true, covered: false, minDate, maxDate, allRows: [] });
    } else {
      coveredMissing.push(d);
    }
  }
  if (!coveredMissing.length) return;
  const lo = compactHistoryDate(coveredMissing[0]!);
  const hi = compactHistoryDate(coveredMissing[coveredMissing.length - 1]!);
  const rows = await duckQuery(poolRangeQueryFor(table), [lo, hi], opts);
  const want = new Set(coveredMissing);
  const byDate = new Map<string, DuckRow[]>();
  for (const r of rows) {
    const iso = normalizeHistoryDate(String(r.date ?? "").trim());
    if (!iso || !want.has(iso)) continue;
    const list = byDate.get(iso) ?? [];
    list.push(r);
    byDate.set(iso, list);
  }
  for (const d of coveredMissing) {
    const dayRows = byDate.get(d) ?? [];
    cacheStore(poolRawCache, `${table}|${d}`, {
      exists: true,
      covered: true,
      minDate,
      maxDate,
      allRows: dayRows.map((r) => mapDuckPoolRow(table, r)),
    });
  }
}

let tempTableSeq = 0;

function tempTableName(prefix: string): string {
  tempTableSeq += 1;
  return `tmp_astock_${prefix}_${process.pid}_${tempTableSeq}`;
}

/** 按日期+代码精确批量加载日线行情;大窗口用临时表 join,避免把并集代码×全部日期都拉回来。 */
async function preloadCodeSnaps(codesByDate: Map<string, Set<string>>, opts: HistoryReadOptions): Promise<void> {
  if (!(await duckHasTable("daily", opts))) return;
  const missingByDate = new Map<string, string[]>();
  for (const [iso, set] of codesByDate) {
    const uniq = [...new Set([...set].map((c) => asCode6(c)).filter(Boolean))];
    if (!uniq.length) continue;
    const entry = ensureCodeSnap(iso);
    const missing = uniq.filter((c) => !entry.loaded.has(c));
    if (missing.length) missingByDate.set(iso, missing);
  }
  if (!missingByDate.size) return;
  const dates = [...missingByDate.keys()].sort();
  const lo = dates[0]!;
  const hi = dates[dates.length - 1]!;
  const pairs: [string, string][] = [];
  for (const d of dates) for (const c of missingByDate.get(d)!) pairs.push([d, c]);
  const wantByDate = new Map<string, Set<string>>(dates.map((d) => [d, new Set(missingByDate.get(d)!)]));
  let rows: DuckRow[] = [];
  if (pairs.length <= 800) {
    const union = [...new Set(pairs.map(([, c]) => c))];
    const ph = union.map(() => "?").join(",");
    rows = await duckQuery(
      `SELECT trade_date, code, is_st, close, adj_factor FROM daily
        WHERE trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) AND code IN (${ph})`,
      [lo, hi, ...union],
      opts,
    );
  } else {
    const needs = tempTableName("needs");
    const dr = tempTableName("dr");
    const dateList = pairs.map(([d]) => d);
    const codeList = pairs.map(([, c]) => c);
    try {
      await duckQuery(
        `CREATE TEMP TABLE ${needs} AS SELECT unnest(?::DATE[]) AS d, unnest(?::VARCHAR[]) AS c`,
        [listValue(dateList), listValue(codeList)],
        opts,
      );
      await duckQuery(
        `CREATE TEMP TABLE ${dr} AS
         SELECT trade_date, code, is_st, close, adj_factor
           FROM daily
          WHERE trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)`,
        [lo, hi],
        opts,
      );
      rows = await duckQuery(
        `SELECT d.trade_date, d.code, d.is_st, d.close, d.adj_factor
           FROM ${dr} d JOIN ${needs} n ON d.trade_date = n.d AND d.code = n.c`,
        [],
        opts,
      );
    } finally {
      await duckQuery(`DROP TABLE IF EXISTS ${needs}`, [], opts).catch(() => undefined);
      await duckQuery(`DROP TABLE IF EXISTS ${dr}`, [], opts).catch(() => undefined);
    }
  }
  const rowsByDate = new Map<string, Map<string, DuckRow>>();
  for (const r of rows) {
    const iso = normalizeDuckDateValue(r.trade_date);
    if (!iso) continue;
    const want = wantByDate.get(iso);
    if (!want) continue;
    const code = asCode6(r.code);
    if (!code || !want.has(code)) continue;
    let m = rowsByDate.get(iso);
    if (!m) {
      m = new Map();
      rowsByDate.set(iso, m);
    }
    m.set(code, r);
  }
  for (const iso of dates) {
    const entry = ensureCodeSnap(iso);
    const want = wantByDate.get(iso)!;
    for (const r of rowsByDate.get(iso)?.values() ?? []) {
      const code = asCode6(r.code);
      if (!code) continue;
      entry.stMap.set(code, dbBoolValue(r.is_st));
      entry.prices.set(code, { close: finiteNumber(r.close), adjFactor: finiteNumber(r.adj_factor) });
    }
    for (const c of want) entry.loaded.add(c);
  }
}

interface IndustryPreloadRequest {
  dateIso: string;
  codes: string[];
}

async function preloadIndustryMaps(requests: IndustryPreloadRequest[], opts: HistoryReadOptions): Promise<void> {
  const unique = new Map<string, IndustryPreloadRequest>();
  for (const req of requests) {
    const codes = [...new Set(req.codes.filter(Boolean))].sort();
    if (!codes.length) continue;
    const key = `${req.dateIso}|${codes.join(",")}`;
    if (cacheLookup(industryCache, key)) continue;
    unique.set(key, { dateIso: req.dateIso, codes });
  }
  if (!unique.size) return;
  if (!(await duckHasTable("stock_industry", opts))) return;
  const allCodes = [...new Set([...unique.values()].flatMap((r) => r.codes))];
  const dates = [...unique.values()].map((r) => r.dateIso).sort();
  const minDate = dates[0]!;
  const maxDate = dates[dates.length - 1]!;
  const rows: DuckRow[] = [];
  const CHUNK = 2000;
  for (let i = 0; i < allCodes.length; i += CHUNK) {
    const chunk = allCodes.slice(i, i + CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const part = await duckQuery(
      `SELECT code, system, industry_full, valid_from, valid_to
         FROM stock_industry
        WHERE code IN (${ph})
          AND CAST(valid_from AS VARCHAR) <= ?
          AND (valid_to IS NULL OR CAST(valid_to AS VARCHAR) >= ?)`,
      [...chunk, maxDate, minDate],
      opts,
    );
    rows.push(...part);
  }
  interface IndRow {
    industry: string;
    priority: number;
    validFrom: string;
    validTo: string | null;
  }
  const byCode = new Map<string, IndRow[]>();
  for (const r of rows) {
    const code = asCode6(r.code);
    const industry = String(r.industry_full ?? "").trim();
    if (!code || !industry) continue;
    const system = String(r.system ?? "");
    const priority = system === "同花顺行业" ? 0 : system === "申万一级(新浪)" ? 1 : system === "证监会(月度快照)" ? 2 : 9;
    const validFrom = normalizeDuckDateValue(r.valid_from) ?? String(r.valid_from ?? "");
    const validTo = r.valid_to === null || r.valid_to === undefined
      ? null
      : normalizeDuckDateValue(r.valid_to) ?? String(r.valid_to);
    const list = byCode.get(code) ?? [];
    list.push({ industry, priority, validFrom, validTo });
    byCode.set(code, list);
  }
  for (const list of byCode.values()) {
    list.sort((a, b) => a.priority - b.priority || (a.validFrom < b.validFrom ? 1 : a.validFrom > b.validFrom ? -1 : 0));
  }
  for (const [key, req] of unique) {
    const map = new Map<string, string>();
    for (const code of req.codes) {
      const list = byCode.get(code);
      if (!list) continue;
      const hit = list.find((r) => r.validFrom <= req.dateIso && (r.validTo === null || r.validTo >= req.dateIso));
      if (hit) map.set(code, hit.industry);
    }
    cacheStore(industryCache, key, map);
  }
}

/**
 * 按日期窗口批量预热 DuckDB 派生读取所需缓存(池行 / 指定代码日线行情 / 行业映射 / 预计算表):
 * - 仅 ASTOCK_HISTORY_DB 启用时生效;未启用或失败时静默返回,后续读取仍按原路径回退;
 * - 幂等可重复调用:已缓存的日期/字段不会重复查询;
 * - 不写库、不联网、不改真实库。
 */
export async function preloadHistoryDays(
  dataRoot: string,
  dates: string[],
  options: PreloadHistoryOptions = {},
): Promise<void> {
  if (!isDuckDbHistoryEnabled()) return;
  const wanted = [...new Set(dates.map((d) => normalizeHistoryDate(d)).filter((d): d is string => d !== null))].sort();
  if (!wanted.length) return;
  const qopts = options.query ?? {};
  if (qopts.signal?.aborted) return;
  try {
    await duckTables(qopts);
    await preloadPrecomputedRanges(wanted, qopts);
    const preDaily = ensurePreDailyCache();
    const preSettled = ensurePreSettledCache();
    let baseDates: string[];
    if (options.forceBase || options.needStructure) {
      baseDates = wanted;
    } else if (options.needSettled) {
      baseDates = wanted.filter((d) => !(preSettled.map.get(d)?.length));
    } else {
      baseDates = wanted.filter((d) => !preDaily.map.get(d));
    }
    if (!baseDates.length) return;
    const cal = await loadCalendarInfo(qopts);
    if (!cal) return;
    const tradingBase = baseDates.filter((d) => cal.set.has(d));
    if (!tradingBase.length) return;
    const prevOf = (d: string) => calendarPrevDate(cal, d);
    const ztNeed = new Set<string>();
    for (const d of tradingBase) {
      ztNeed.add(d);
      const p = prevOf(d);
      if (p && cal.set.has(p)) ztNeed.add(p);
    }
    const dtNeed = new Set(options.needStructure ? tradingBase : []);
    await preloadPoolRawRange("zt_pool", [...ztNeed], qopts);
    await preloadPoolRawRange("zb_pool", tradingBase, qopts);
    if (dtNeed.size) await preloadPoolRawRange("dt_pool", [...dtNeed], qopts);

    const codesByDate = new Map<string, Set<string>>();
    const addCodes = (date: string, rows: DuckPoolRow[]): void => {
      if (!rows.length) return;
      let set = codesByDate.get(date);
      if (!set) {
        set = new Set();
        codesByDate.set(date, set);
      }
      for (const r of rows) if (r.code) set.add(r.code);
    };
    const rawRows = (table: DuckPoolTable, date: string): DuckPoolRow[] => {
      const hit = cacheLookup(poolRawCache, `${table}|${date}`);
      return hit && hit.exists && hit.covered ? hit.allRows : [];
    };
    for (const d of ztNeed) addCodes(d, rawRows("zt_pool", d));
    for (const d of tradingBase) {
      addCodes(d, rawRows("zb_pool", d));
      if (dtNeed.has(d)) addCodes(d, rawRows("dt_pool", d));
      const p = prevOf(d);
      if (p) addCodes(d, rawRows("zt_pool", p));
    }
    await preloadCodeSnaps(codesByDate, qopts);

    const filteredCodes = (table: DuckPoolTable, date: string): string[] => {
      const hit = cacheLookup(poolRawCache, `${table}|${date}`);
      if (!hit || !hit.exists || !hit.covered) return [];
      const snap = snapshotOfCodes(ensureCodeSnap(date));
      return filterRawPool(table, hit, snap).rows.map((r) => r.code);
    };
    const requests: IndustryPreloadRequest[] = [];
    for (const d of tradingBase) {
      if (options.needStructure || options.forceBase) {
        requests.push({
          dateIso: d,
          codes: [...filteredCodes("zt_pool", d), ...filteredCodes("zb_pool", d)],
        });
      }
      const p = prevOf(d);
      if (p) requests.push({ dateIso: p, codes: filteredCodes("zt_pool", p) });
    }
    await preloadIndustryMaps(requests, qopts);
  } catch (e) {
    if (qopts.signal?.aborted) throw e;
    /* 预热是尽力而为;后续读取按原路径处理错误/回退 */
  }
}

// 保留 historyRoot 导出引用,方便调用方只 import 一个文件时按需取路径
export { historyRoot };
