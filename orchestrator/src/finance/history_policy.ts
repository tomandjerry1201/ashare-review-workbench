/**
 * 历史定稿日期 / 覆盖度统一判定(DuckDB / astock.db 主口径)。
 *
 * 规则:
 * 1. 已定稿日期优先读 DB:目标日是交易日、已过定稿时点(今天 >= 15:05 且 DB 已写入今天、
 *    更早日期 < 北京今天)且所需主口径表覆盖该日(含覆盖内合法空集) ⇒ 走 DB 定稿路径。
 * 2. `fresh` 只绕过快照缓存重新读取来源;已定稿日期仍读 DB。
 * 3. 今天收盘前 / 未来 / 未覆盖 / 非交易日 ⇒ 未定稿,保持实时 provisional;
 *    DB 不可用/维护锁不阻断今天盘中/未来的实时路径(更早日期才按历史库错误分类)。
 * 4. 覆盖判定按表进行(见 history_coverage.ts):观察行范围 + 表级元数据水位 + 日历/日线历史高水位;
 *    覆盖内无行=合法空集;表级未完成(部分写入/元数据落后)=不可用,不误判空集。
 * 5. 只有确实从 DB 定稿路径产出的结果才带 duckdb-v2 快照作用域;实时回退用 live 作用域。
 *
 * 本模块只读、不写盘、不联网。DuckDB 不可用/锁冲突等按 HistoryDbError 分类保存在 decision 里,
 * 由调用方决定抛错还是回落(严格调用方抛错,视图层可按缺口说明处理)。
 */
import { localClock } from "../notify.ts";
import {
  HistoryDbError,
  duckDbGeneration,
  historyDuckDbPath,
  inspectHistoryDuckDbFile,
  isDuckDbHistoryEnabled,
  sanitizeHistoryError,
  type HistoryDbErrorCode,
} from "./history_duckdb.ts";
import { normalizeHistoryDate } from "./history_store.ts";
import {
  clearHistoryCoverageCaches,
  effectiveCoverageCovers,
  loadCoverageState,
  type CoverageTable,
  type HistoryReadOptions,
} from "./history_coverage.ts";

export const HISTORY_SETTLE_HM = "15:05";
const MARKET_TZ = "Asia/Shanghai";

export type HistoryTableName =
  | "daily"
  | "trading_calendar"
  | "zt_pool"
  | "zb_pool"
  | "dt_pool"
  | "yzt_pool"
  | "lhb_events"
  | "lhb_seats"
  | "lhb_institution";

export interface TableCoverage {
  exists: boolean;
  minDate: string | null;
  /** 有效覆盖上限(含表级元数据/历史高水位;不是单独的行 MAX) */
  maxDate: string | null;
  observedMax?: string | null;
  declaredMax?: string | null;
}

export interface HistoryCalendarState {
  available: boolean;
  minDate: string | null;
  maxDate: string | null;
  dates: Set<string>;
}

export type HistorySettledReason =
  | "settled"
  | "invalid_date"
  | "future"
  | "today_before_settle"
  | "not_trading_day"
  | "uncovered"
  | "missing_table"
  | "db_disabled"
  | "db_unavailable";

export interface HistoryDateDecision {
  date: string | null;
  settled: boolean;
  reason: HistorySettledReason;
  today: string;
  hm: string;
  tables: HistoryTableName[];
  missing_tables: string[];
  uncovered_tables: HistoryTableName[];
  error_code?: HistoryDbErrorCode;
  error_message?: string;
}

export interface HistoryPolicy {
  enabled: boolean;
  today: string;
  hm: string;
  error_code?: HistoryDbErrorCode;
  error_message?: string;
  calendar: HistoryCalendarState;
  coverage: Partial<Record<HistoryTableName, TableCoverage>>;
  /** 给定日期 + 所需表,是否已定稿(走 DB 定稿口径)。 */
  decision(date: string | null | undefined, tables?: HistoryTableName[]): HistoryDateDecision;
  isTradingDay(date: string): boolean;
  covers(date: string, tables?: HistoryTableName[]): boolean;
  /** 若干表共同覆盖区间(交集);缺表/不可用返回 available:false。 */
  range(tables: HistoryTableName[]): { available: boolean; minDate: string | null; maxDate: string | null };
}

// ---------------------------------------------------------------- endpoint → 所需主口径表
export const SHORTLINE_LOCAL_ENDPOINTS = [
  "cn_shortline_emotion",
  "cn_shortline_cycle",
  "cn_shortline_daily",
  "cn_shortline_settled",
  "cn_shortline_facts",
  "cn_shortline_themes",
  "cn_shortline_firstboard",
  "cn_shortline_board_ladder",
  "cn_shortline_theme_rotation",
  "cn_shortline_structure",
] as const;

export const POOL_HISTORY_ENDPOINTS = [
  "em_zt_pool",
  "em_zb_pool",
  "em_dt_pool",
  "em_yzt_pool",
  "em_limit_up_sentiment",
] as const;

export const DRAGON_TIGER_ENDPOINT = "em_daily_dragon_tiger";

const SHORTLINE_LOCAL_SET = new Set<string>(SHORTLINE_LOCAL_ENDPOINTS);
const POOL_HISTORY_SET = new Set<string>(POOL_HISTORY_ENDPOINTS);

export function isShortlineLocalEndpoint(endpoint: string): boolean {
  return SHORTLINE_LOCAL_SET.has(endpoint);
}

export function isPoolHistoryEndpoint(endpoint: string): boolean {
  return POOL_HISTORY_SET.has(endpoint);
}

export function isHistoryEndpointName(endpoint: string): boolean {
  return endpoint === DRAGON_TIGER_ENDPOINT || POOL_HISTORY_SET.has(endpoint) || SHORTLINE_LOCAL_SET.has(endpoint);
}

const ENDPOINT_TABLES: Record<string, HistoryTableName[]> = {
  [DRAGON_TIGER_ENDPOINT]: ["lhb_events"],
  em_zt_pool: ["daily", "zt_pool"],
  em_zb_pool: ["daily", "zb_pool"],
  em_dt_pool: ["daily", "dt_pool"],
  em_yzt_pool: ["daily", "zt_pool"],
  em_limit_up_sentiment: ["daily", "zt_pool", "zb_pool", "dt_pool"],
  cn_shortline_emotion: ["daily", "zt_pool"],
  cn_shortline_cycle: ["daily", "zt_pool", "zb_pool"],
  cn_shortline_daily: ["daily", "zt_pool", "zb_pool"],
  cn_shortline_settled: ["daily", "zt_pool"],
  cn_shortline_facts: ["daily", "zt_pool", "zb_pool", "dt_pool"],
  cn_shortline_themes: ["daily", "zt_pool", "zb_pool", "dt_pool"],
  cn_shortline_firstboard: ["daily", "zt_pool", "zb_pool", "dt_pool"],
  cn_shortline_board_ladder: ["daily", "zt_pool", "zb_pool", "dt_pool"],
  cn_shortline_theme_rotation: ["daily", "zt_pool"],
  cn_shortline_structure: ["daily", "zt_pool", "zb_pool", "dt_pool"],
};

/** 某端点判定定稿/覆盖所需的表(不含 trading_calendar,它总是检查)。未知端点返回 null。 */
export function historyRequiredTablesForEndpoint(endpoint: string): HistoryTableName[] | null {
  const t = ENDPOINT_TABLES[endpoint];
  return t ? [...t] : null;
}

/** 从端点参数中取日期(date / trade_date / date_compact),返回规范 ISO 或 null。 */
export function historyDateArg(args: Record<string, unknown> | null | undefined): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  for (const k of ["date", "trade_date", "date_compact"]) {
    const v = args[k];
    if (typeof v === "string" && v.trim() !== "") {
      const iso = normalizeHistoryDate(v.trim());
      if (iso) return iso;
    }
  }
  return null;
}

/** 清空策略层与覆盖水位缓存(测试/环境切换用)。 */
export function clearHistoryPolicyCaches(): void {
  clearHistoryCoverageCaches();
}

function emptyCalendar(): HistoryCalendarState {
  return { available: false, minDate: null, maxDate: null, dates: new Set() };
}

// ---------------------------------------------------------------- Policy 加载(single-flight)
const policyInFlight = new Map<string, Promise<HistoryPolicy>>();

/**
 * 加载历史判定上下文(只读)。DB 未启用时 enabled:false;DB 错误/缺表保存在 error_code 中,
 * decision() 返回 db_unavailable/missing_table,不抛异常。
 * 同一 generation + 所需表 + 同日同时刻(hh:mm)的并发加载合并为一次。
 */
export async function loadHistoryPolicy(
  requiredTables: HistoryTableName[],
  now: Date = new Date(),
  queryOpts: HistoryReadOptions = {},
): Promise<HistoryPolicy> {
  const req = [...new Set(requiredTables.filter((t) => t !== "trading_calendar"))];
  const clock = localClock(now, MARKET_TZ);
  const base: HistoryPolicy = {
    enabled: false,
    today: clock.day,
    hm: clock.hm,
    calendar: emptyCalendar(),
    coverage: {},
    decision: () => {
      throw new Error("unreachable");
    },
    isTradingDay: () => false,
    covers: () => false,
    range: () => ({ available: false, minDate: null, maxDate: null }),
  };
  if (!isDuckDbHistoryEnabled()) return base;
  if (queryOpts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");

  const key = `${duckDbGeneration()}|${clock.day}|${clock.hm}|${req.slice().sort().join(",")}`;
  const pending = policyInFlight.get(key);
  if (pending) {
    const result = await pending;
    if (queryOpts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
    return result;
  }

  const p = (async (): Promise<HistoryPolicy> => {
    const policy: HistoryPolicy = { ...base, enabled: true };
    policy.decision = (date, tables) => decide(policy, date, tables ?? req);
    policy.isTradingDay = (date) => policy.calendar.dates.has(date);
    policy.covers = (date, tables) => coverAll(policy, date, tables ?? req);
    policy.range = (tables) => coverageRange(policy, tables);
    try {
      const dbPath = historyDuckDbPath();
      const inspected = inspectHistoryDuckDbFile(dbPath);
      if (!inspected.ok) {
        throw new HistoryDbError("unavailable", `历史数据库不可用: ${inspected.reason}`);
      }
      const sharedOpts: HistoryReadOptions = {
        referenceNow: now,
        ...(queryOpts.timeoutMs !== undefined ? { timeoutMs: queryOpts.timeoutMs } : {}),
      };
      const state = await loadCoverageState(req as CoverageTable[], now, sharedOpts);
      if (!state.calendar.available) {
        throw new HistoryDbError(
          "unavailable",
          state.calendar.missing ? "历史数据库缺少表 trading_calendar" : "历史交易日历为空",
        );
      }
      policy.calendar = {
        available: true,
        minDate: state.calendar.minDate,
        maxDate: state.calendar.maxDate,
        dates: state.calendar.dates,
      };
      for (const t of req) {
        const cov = state.tables[t as CoverageTable];
        policy.coverage[t] = cov
          ? {
              exists: cov.exists,
              minDate: cov.minDate,
              maxDate: cov.effectiveMax,
              observedMax: cov.observedMax,
              declaredMax: cov.declaredMax,
            }
          : { exists: false, minDate: null, maxDate: null, observedMax: null, declaredMax: null };
      }
    } catch (e) {
      const code: HistoryDbErrorCode = e instanceof HistoryDbError ? e.code : "unavailable";
      policy.error_code = code;
      policy.error_message = e instanceof HistoryDbError ? e.message : sanitizeHistoryError(e, historyDuckDbPath());
    }
    return policy;
  })();
  policyInFlight.set(key, p);
  try {
    const result = await p;
    // single-flight 不绑定单个调用方 signal:每个调用方 await 后检查自己的取消状态。
    if (queryOpts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
    return result;
  } finally {
    policyInFlight.delete(key);
  }
}

function decisionFor(
  policy: HistoryPolicy,
  date: string | null | undefined,
  tables: HistoryTableName[],
): HistoryDateDecision {
  const iso = date === null || date === undefined ? null : normalizeHistoryDate(String(date));
  const base: HistoryDateDecision = {
    date: iso,
    settled: false,
    reason: "invalid_date",
    today: policy.today,
    hm: policy.hm,
    tables,
    missing_tables: [],
    uncovered_tables: [],
  };
  if (!policy.enabled) return { ...base, reason: "db_disabled" };
  if (!iso) return base;
  // 今日盘中/未来不依赖 DB 状态:DB 不可用/维护锁也不能阻断实时路径。
  if (iso > policy.today) return { ...base, reason: "future" };
  if (iso === policy.today && policy.hm < HISTORY_SETTLE_HM) return { ...base, reason: "today_before_settle" };
  if (policy.error_code) {
    return {
      ...base,
      reason: "db_unavailable",
      error_code: policy.error_code,
      error_message: policy.error_message,
    };
  }
  if (!policy.calendar.available) {
    return { ...base, reason: "db_unavailable", error_code: "unavailable", error_message: "历史交易日历不可用" };
  }
  if (!policy.calendar.dates.has(iso)) return { ...base, reason: "not_trading_day" };
  const missing = tables.filter((t) => !policy.coverage[t]?.exists);
  if (missing.length) {
    return {
      ...base,
      reason: "missing_table",
      missing_tables: missing,
      error_code: "unavailable",
      error_message: `历史数据库缺少表 ${missing.join("、")}`,
    };
  }
  const uncovered = tables.filter((t) => !tableCovered(policy, t, iso));
  if (uncovered.length) {
    return { ...base, reason: "uncovered", uncovered_tables: uncovered };
  }
  return { ...base, settled: true, reason: "settled" };
}

function tableCovered(policy: HistoryPolicy, table: HistoryTableName, iso: string): boolean {
  const cov = policy.coverage[table];
  if (!cov) return false;
  return effectiveCoverageCovers(
    {
      exists: cov.exists,
      minDate: cov.minDate,
      observedMax: cov.observedMax ?? cov.maxDate,
      declaredMax: cov.declaredMax ?? null,
      effectiveMax: cov.maxDate,
    },
    iso,
  );
}

function coverAll(policy: HistoryPolicy, date: string, tables: HistoryTableName[]): boolean {
  const iso = normalizeHistoryDate(date);
  if (!iso) return false;
  return tables.every((t) => tableCovered(policy, t, iso));
}

function coverageRange(
  policy: HistoryPolicy,
  tables: HistoryTableName[],
): { available: boolean; minDate: string | null; maxDate: string | null } {
  if (!policy.enabled || policy.error_code) return { available: false, minDate: null, maxDate: null };
  let minDate: string | null = null;
  let maxDate: string | null = null;
  for (const t of tables) {
    const cov = policy.coverage[t];
    if (!cov || !cov.exists || !cov.minDate || !cov.maxDate) return { available: false, minDate: null, maxDate: null };
    if (minDate === null || cov.minDate > minDate) minDate = cov.minDate;
    if (maxDate === null || cov.maxDate < maxDate) maxDate = cov.maxDate;
  }
  if (!policy.calendar.available) return { available: false, minDate: null, maxDate: null };
  if (minDate === null || maxDate === null) return { available: false, minDate: null, maxDate: null };
  if (policy.calendar.minDate && policy.calendar.minDate > minDate) minDate = policy.calendar.minDate;
  if (policy.calendar.maxDate && policy.calendar.maxDate < maxDate) maxDate = policy.calendar.maxDate;
  return { available: minDate <= maxDate, minDate, maxDate };
}

function decide(policy: HistoryPolicy, date: string | null | undefined, tables: HistoryTableName[]): HistoryDateDecision {
  return decisionFor(policy, date, tables);
}

/** 测试/诊断用:判断某端点的日期在给定时刻是否应读 DB 定稿。 */
export async function historySettledDecision(
  endpoint: string,
  date: string,
  now: Date = new Date(),
  queryOpts: HistoryReadOptions = {},
): Promise<HistoryDateDecision> {
  const tables = historyRequiredTablesForEndpoint(endpoint);
  if (!tables) {
    return {
      date: normalizeHistoryDate(date),
      settled: false,
      reason: "invalid_date",
      today: localClock(now, MARKET_TZ).day,
      hm: localClock(now, MARKET_TZ).hm,
      tables: [],
      missing_tables: [],
      uncovered_tables: [],
    };
  }
  const policy = await loadHistoryPolicy(tables, now, queryOpts);
  return policy.decision(date, tables);
}
