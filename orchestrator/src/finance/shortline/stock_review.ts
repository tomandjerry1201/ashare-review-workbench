/**
 * 个股复盘视图(视图 id `stock_review`):涨停 / 炸板 / 跌停 / 全市场四个池的逐只明细。
 *
 * 数据口径(全部只读本地历史库 DuckDB,不联网):
 * - 三池主表 zt_pool / zb_pool / dt_pool(日期是 YYYYMMDD 字符串)+ daily 左连接(开高低收/量额/换手/振幅/量比/竞价/名称/ST)
 * - ref_eastmoney_pool 同日期同代码同 pool_type 补缺失字段(主表有值优先;只覆盖 2026-12-24..12-30)
 * - stock_industry 申万一级(新浪) 补行业(池内自带行业如 dt_pool.所属行业 优先)
 * - 本地竞价金额字段只有到 2026-08-07 有值,之后为 NULL:一律返回 null 并在缺口里说明,不填 0。
 *
 * 全市场池的筛选阈值是**严格大于 5% 或严格小于 -5%**(pct_chg > 5 / pct_chg < -5),正好 ±5.0 不纳入。
 * 排序与分页都在服务端做;排序白名单按池区分,非法 sort 回退默认排序,非法 order 按 desc,null 永远排最后。
 */
import { localClock } from "../../notify.ts";
import { ServiceError, type ServiceContext } from "../../service.ts";
import { SCHEDULE_TZ } from "../schedule.ts";
import { validDate } from "./history.ts";
import {
  HistoryDbError,
  duckDbGeneration,
  duckHasTable,
  duckQuery,
  isDuckDbHistoryEnabled,
  type DuckParam,
  type DuckQueryOptions,
  type DuckRow,
} from "../history_duckdb.ts";
import {
  ALL_MARKET_THRESHOLD,
  POOL_HISTORY_START,
  STOCK_REVIEW_FILTERS,
  STOCK_REVIEW_PAGE_SIZE,
  STOCK_REVIEW_PAGE_SIZE_MAX,
  STOCK_REVIEW_POOLS,
  type StockReviewFilter,
  type StockReviewPool,
  type StockReviewPoolKind,
} from "./stock_review_defs.ts";

export const STOCK_REVIEW_SOURCE = "本地历史库 DuckDB(只读):zt_pool / zb_pool / dt_pool + daily 日线 + ref_eastmoney_pool 补齐 + stock_industry 行业";

// ---------------------------------------------------------------- 基础工具
export function finiteNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function intOrNull(v: unknown): number | null {
  const n = finiteNum(v);
  return n === null ? null : Math.trunc(n);
}

export function boolOrNull(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  const n = finiteNum(v);
  if (n !== null) return n !== 0;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true") return true;
    if (t === "false") return false;
  }
  return null;
}

export function strOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const t = String(v).trim();
  return t ? t : null;
}

/** 名称去掉多余空格(「金 融 街」→「金融街」),保持可读 */
export function normalizeName(v: unknown): string {
  return String(v ?? "").replace(/\s+/g, "").trim();
}

export function normCode(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^\d{1,6}$/.test(s) ? s.padStart(6, "0") : s;
}

/** 名称 / 原因里的 ST 兜底:ST、*ST、S*ST 都命中;原因里的「ST板块」也算 */
export function inferStFromText(name: unknown, reason: unknown, theme?: unknown): boolean {
  if (/ST/i.test(String(name ?? ""))) return true;
  const txt = `${String(reason ?? "")} ${String(theme ?? "")}`.toUpperCase();
  return txt.includes("ST板块");
}

/** ST 判定优先用当日 daily.is_st(缺失时池表是否ST / ref 已写入 row.is_st);没有权威值时用名称 / 原因兜底 */
export function isStRow(row: Pick<StockReviewRow, "is_st" | "name" | "reason" | "reason_detail" | "theme">): boolean {
  if (row.is_st !== null && row.is_st !== undefined) return row.is_st;
  return inferStFromText(row.name, `${row.reason ?? ""} ${row.reason_detail ?? ""}`, row.theme);
}

/** include_st:默认 false(剔除 ST);只接受 1/true/yes */
export function parseIncludeSt(v: string | undefined): boolean {
  const s = (v ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

/** 封板 / 开板时间统一成 HH:MM:SS:接受 HH:MM:SS、HH:MM、HHMMSS(含前导 0 丢失的数字);无效给 null */
export function normalizeSealTime(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const raw = String(v).trim();
  if (!raw) return null;
  const pack = (h: number, m: number, s: number): string | null => {
    if (![h, m, s].every((x) => Number.isInteger(x)) || h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  };
  if (/^\d{1,6}$/.test(raw)) {
    const p = raw.padStart(6, "0");
    return pack(Number(p.slice(0, 2)), Number(p.slice(2, 4)), Number(p.slice(4, 6)));
  }
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) return pack(Number(m[1]), Number(m[2]), Number(m[3] ?? "0"));
  return null;
}

/** 流通市值推导:close × volume ÷ (turnover_rate / 100);缺项 / 非正数返回 null,不填 0 */
export function deriveFloatMv(close: number | null, volume: number | null, turnoverRate: number | null): number | null {
  if (close === null || volume === null || turnoverRate === null) return null;
  if (![close, volume, turnoverRate].every((x) => Number.isFinite(x))) return null;
  if (close <= 0 || volume <= 0 || turnoverRate <= 0) return null;
  const mv = (close * volume) / (turnoverRate / 100);
  return Number.isFinite(mv) ? Number(mv.toFixed(2)) : null;
}

export function marketOfCode(code: string): string | null {
  if (!/^\d{6}$/.test(code)) return null;
  if (/^(4|8)/.test(code) || /^92/.test(code)) return "BJ";
  if (/^(6|9)/.test(code)) return "SH";
  if (/^(0|2|3)/.test(code)) return "SZ";
  return null;
}

export const compactDate = (iso: string): string => iso.replaceAll("-", "");

/** 单次只读查询上限:全市场日线/分钟 Parquet 首次读盘在树莓派上可能十几秒,默认 12s 太短 */
const QUERY_TIMEOUT_MS = 60_000;

async function q(sql: string, params: DuckParam[] = [], signal?: AbortSignal, opts: DuckQueryOptions = {}): Promise<DuckRow[]> {
  const options: DuckQueryOptions = { timeoutMs: QUERY_TIMEOUT_MS, ...(signal ? { signal } : {}), ...opts };
  try {
    return await duckQuery(sql, params, options);
  } catch (e) {
    if (e instanceof HistoryDbError) {
      if (e.code === "aborted") throw new ServiceError("cancelled", "查询已取消");
      throw new ServiceError(`history_${e.code}`, e.message);
    }
    throw e;
  }
}

function assertDb(): void {
  if (!isDuckDbHistoryEnabled()) {
    throw new ServiceError("history_unavailable", "未设置 ASTOCK_HISTORY_DB,个股复盘需要本地历史库(只读)");
  }
}

// ---------------------------------------------------------------- 日期解析
export interface ResolvedReviewDate { date: string; prev_date: string | null }

interface CalendarInfo { min: string | null; max: string | null }

async function calendarInfo(signal?: AbortSignal): Promise<CalendarInfo | null> {
  if (!(await duckHasTable("trading_calendar"))) return null;
  const rows = await q(
    "SELECT strftime(min(trade_date), '%Y-%m-%d') AS mn, strftime(max(trade_date), '%Y-%m-%d') AS mx FROM trading_calendar",
    [],
    signal,
  );
  const mn = strOrNull(rows[0]?.mn);
  const mx = strOrNull(rows[0]?.mx);
  return mn && mx ? { min: mn, max: mx } : null;
}

async function isCalTradingDay(date: string, signal?: AbortSignal): Promise<boolean> {
  const rows = await q("SELECT 1 AS x FROM trading_calendar WHERE trade_date = CAST(? AS DATE) LIMIT 1", [date], signal);
  return rows.length > 0;
}

async function calPrevDay(date: string, signal?: AbortSignal): Promise<string | null> {
  if (!(await duckHasTable("trading_calendar"))) return null;
  const rows = await q(
    "SELECT strftime(max(trade_date), '%Y-%m-%d') AS d FROM trading_calendar WHERE trade_date < CAST(? AS DATE)",
    [date],
    signal,
  );
  return strOrNull(rows[0]?.d);
}

async function dailyPrevDay(date: string, signal?: AbortSignal): Promise<string | null> {
  const rows = await q(
    "SELECT strftime(max(trade_date), '%Y-%m-%d') AS d FROM daily WHERE trade_date < CAST(? AS DATE)",
    [date],
    signal,
  );
  return strOrNull(rows[0]?.d);
}

async function dailyHasDate(date: string, signal?: AbortSignal): Promise<boolean> {
  const rows = await q("SELECT 1 AS x FROM daily WHERE trade_date = CAST(? AS DATE) LIMIT 1", [date], signal);
  return rows.length > 0;
}

const isWeekend = (date: string): boolean => {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
};

/**
 * 解析复盘日:
 * - 显式 date:必须是真实日历日、不晚于北京时间今天、是交易日(交易日历覆盖内查表,覆盖外周末兜底)、且 daily 已入库该日;
 * - 省略 date:北京时间今天 15:05 前用上一交易日;15:05 后若 daily 已写入今天用今天,否则用上一交易日;
 *   若 daily 最新日期 < 候选日,退到 daily 最新日期。
 * 非交易日 / 未入库抛 ServiceError(中文原因)。
 */
export async function resolveStockReviewDate(
  _ctx: ServiceContext,
  requested: string | undefined,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<ResolvedReviewDate> {
  assertDb();
  if (!(await duckHasTable("daily"))) {
    throw new ServiceError("no_data", "本地历史库缺少 daily 日线表,无法确定复盘日");
  }
  const bounds = await q(
    "SELECT strftime(min(trade_date), '%Y-%m-%d') AS mn, strftime(max(trade_date), '%Y-%m-%d') AS mx FROM daily",
    [],
    signal,
  );
  const mn = strOrNull(bounds[0]?.mn);
  const mx = strOrNull(bounds[0]?.mx);
  if (!mn || !mx) throw new ServiceError("no_data", "本地历史库 daily 表没有日线数据");

  const clock = localClock(now, SCHEDULE_TZ);
  const today = clock.day;
  const hm = clock.hm;
  const cal = await calendarInfo(signal);

  const explicit = requested?.trim();
  if (explicit) {
    if (!validDate(explicit)) throw new ServiceError("bad_query", "date 要写成 YYYY-MM-DD");
    if (explicit > today) throw new ServiceError("bad_query", `${explicit} 还没到`);
    if (cal && explicit >= cal.min! && explicit <= cal.max!) {
      if (!(await isCalTradingDay(explicit, signal))) throw new ServiceError("bad_query", `${explicit} 不是交易日`);
    } else if (isWeekend(explicit)) {
      throw new ServiceError("bad_query", `${explicit} 不是交易日(周末)`);
    }
    if (!(await dailyHasDate(explicit, signal))) {
      throw new ServiceError("bad_query", `${explicit} 的行情还没有入库(本地日线覆盖 ${mn} 至 ${mx})`);
    }
    const prev = (await calPrevDay(explicit, signal)) ?? (await dailyPrevDay(explicit, signal));
    return { date: explicit, prev_date: prev && prev < explicit ? prev : null };
  }

  const latestRows = await q(
    "SELECT strftime(max(trade_date), '%Y-%m-%d') AS d FROM daily WHERE trade_date <= CAST(? AS DATE)",
    [today],
    signal,
  );
  const latestDaily = strOrNull(latestRows[0]?.d);
  if (!latestDaily) throw new ServiceError("no_data", `本地历史库 daily 没有 ${today} 及之前的行情数据`);

  let candidate: string | null;
  if (hm < "15:05") {
    candidate = (await calPrevDay(today, signal)) ?? (await dailyPrevDay(today, signal)) ?? latestDaily;
  } else {
    const todayWritten = latestDaily === today && (await dailyHasDate(today, signal));
    const todayTrading = todayWritten && (!cal || (today >= cal.min! && today <= cal.max! ? await isCalTradingDay(today, signal) : !isWeekend(today)));
    candidate = todayTrading ? today : ((await calPrevDay(today, signal)) ?? (await dailyPrevDay(today, signal)) ?? latestDaily);
  }
  if (candidate > latestDaily) candidate = latestDaily;
  const prev = (await calPrevDay(candidate, signal)) ?? (await dailyPrevDay(candidate, signal));
  return { date: candidate, prev_date: prev && prev < candidate ? prev : null };
}

/** 供视图默认参数用:省略 date 时按同一套规则取默认复盘日 */
export async function resolveReviewDateForQuery(
  ctx: ServiceContext,
  requested: string | undefined,
  now: Date,
  signal?: AbortSignal,
): Promise<ResolvedReviewDate> {
  return resolveStockReviewDate(ctx, requested, now, signal);
}

// ---------------------------------------------------------------- 行情 / 行业 / 参考池
interface DailyRow {
  code: string;
  market: string | null;
  name: string;
  is_st: boolean | null;
  is_suspended: boolean | null;
  pre_close: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  pct_chg: number | null;
  amplitude: number | null;
  avg_price: number | null;
  limit_rule: string | null;
  volume: number | null;
  amount: number | null;
  volume_ratio_5d: number | null;
  turnover_rate: number | null;
  open_auction_amount: number | null;
  close_auction_amount: number | null;
  auction_amount_ratio: number | null;
  float_mv: number | null;
  total_mv: number | null;
}

const DAILY_COLUMNS =
  "code, market, name, is_st, is_suspended, pre_close, open, high, low, close, pct_chg, amplitude, avg_price, limit_rule, volume, amount, volume_ratio_5d, turnover_rate, open_auction_amount, close_auction_amount, auction_amount_ratio, float_mv, total_mv";

function mapDaily(r: DuckRow): DailyRow {
  return {
    code: normCode(r.code),
    market: strOrNull(r.market),
    name: normalizeName(r.name),
    is_st: boolOrNull(r.is_st),
    is_suspended: boolOrNull(r.is_suspended),
    pre_close: finiteNum(r.pre_close),
    open: finiteNum(r.open),
    high: finiteNum(r.high),
    low: finiteNum(r.low),
    close: finiteNum(r.close),
    pct_chg: finiteNum(r.pct_chg),
    amplitude: finiteNum(r.amplitude),
    avg_price: finiteNum(r.avg_price),
    limit_rule: strOrNull(r.limit_rule),
    volume: finiteNum(r.volume),
    amount: finiteNum(r.amount),
    volume_ratio_5d: finiteNum(r.volume_ratio_5d),
    turnover_rate: finiteNum(r.turnover_rate),
    open_auction_amount: finiteNum(r.open_auction_amount),
    close_auction_amount: finiteNum(r.close_auction_amount),
    auction_amount_ratio: finiteNum(r.auction_amount_ratio),
    float_mv: finiteNum(r.float_mv),
    total_mv: finiteNum(r.total_mv),
  };
}

async function loadDailyRows(date: string, codes: string[] | null, signal?: AbortSignal): Promise<Map<string, DailyRow>> {
  const out = new Map<string, DailyRow>();
  if (codes !== null && !codes.length) return out;
  if (!(await duckHasTable("daily"))) return out;
  if (codes === null) {
    const rows = await q(`SELECT ${DAILY_COLUMNS} FROM daily WHERE trade_date = CAST(? AS DATE)`, [date], signal);
    for (const r of rows) {
      const d = mapDaily(r);
      if (d.code) out.set(d.code, d);
    }
    return out;
  }
  const uniq = [...new Set(codes)];
  for (let i = 0; i < uniq.length; i += 400) {
    const chunk = uniq.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    const rows = await q(
      `SELECT ${DAILY_COLUMNS} FROM daily WHERE trade_date = CAST(? AS DATE) AND code IN (${ph})`,
      [date, ...chunk],
      signal,
    );
    for (const r of rows) {
      const d = mapDaily(r);
      if (d.code) out.set(d.code, d);
    }
  }
  return out;
}

/** 行业:优先 stock_industry 申万一级(新浪),其次同花顺行业 / 证监会月度快照 */
export async function loadIndustryL1Map(codes: string[], date: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(codes.filter(Boolean))];
  if (!uniq.length || !(await duckHasTable("stock_industry"))) return out;
  for (let i = 0; i < uniq.length; i += 400) {
    const chunk = uniq.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    const rows = await q(
      `SELECT code, system, industry_full
         FROM stock_industry
        WHERE code IN (${ph})
          AND CAST(valid_from AS VARCHAR) <= ?
          AND (valid_to IS NULL OR CAST(valid_to AS VARCHAR) >= ?)
        ORDER BY code,
                 CASE system WHEN '申万一级(新浪)' THEN 0 WHEN '同花顺行业' THEN 1 WHEN '证监会(月度快照)' THEN 2 ELSE 9 END,
                 CAST(valid_from AS VARCHAR) DESC`,
      [...chunk, date, date],
      signal,
    );
    for (const r of rows) {
      const code = normCode(r.code);
      const ind = strOrNull(r.industry_full);
      if (code && ind && !out.has(code)) out.set(code, ind);
    }
  }
  return out;
}

interface RefRow {
  code: string;
  name: string | null;
  market: string | null;
  close: number | null;
  pct_chg: number | null;
  turnover_rate: number | null;
  amount: number | null;
  total_mv: number | null;
  float_mv: number | null;
  industry: string | null;
  first_limit_time: string | null;
  last_limit_time: string | null;
  open_times: number | null;
  board_count: number | null;
  reason: string | null;
  is_st: boolean | null;
}

async function loadRefPool(date: string, pool: StockReviewPoolKind, signal?: AbortSignal): Promise<Map<string, RefRow>> {
  const out = new Map<string, RefRow>();
  if (!(await duckHasTable("ref_eastmoney_pool"))) return out;
  const rows = await q(
    `SELECT code, name, market, close, pct_chg, turnover_rate, amount, total_mv, float_mv, industry,
            first_limit_time, last_limit_time, open_times, board_count, reason, is_st, fetched_at
       FROM ref_eastmoney_pool
      WHERE trade_date = CAST(? AS DATE) AND pool_type = ?
      ORDER BY fetched_at`,
    [date, pool],
    signal,
  );
  for (const r of rows) {
    const code = normCode(r.code);
    if (!code) continue;
    out.set(code, {
      code,
      name: strOrNull(r.name),
      market: strOrNull(r.market),
      close: finiteNum(r.close),
      pct_chg: finiteNum(r.pct_chg),
      turnover_rate: finiteNum(r.turnover_rate),
      amount: finiteNum(r.amount),
      total_mv: finiteNum(r.total_mv),
      float_mv: finiteNum(r.float_mv),
      industry: strOrNull(r.industry),
      first_limit_time: normalizeSealTime(r.first_limit_time),
      last_limit_time: normalizeSealTime(r.last_limit_time),
      open_times: intOrNull(r.open_times),
      board_count: intOrNull(r.board_count),
      reason: strOrNull(r.reason),
      is_st: boolOrNull(r.is_st),
    });
  }
  return out;
}

// ---------------------------------------------------------------- 行结构
export interface StockReviewRow {
  code: string;
  name: string;
  market: string | null;
  industry: string | null;
  pct_chg: number | null;
  close: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  pre_close: number | null;
  avg_price: number | null;
  amplitude: number | null;
  turnover_rate: number | null;
  volume: number | null;
  amount: number | null;
  volume_ratio: number | null;
  open_auction_amount: number | null;
  close_auction_amount: number | null;
  auction_amount_ratio: number | null;
  float_mv: number | null;
  total_mv: number | null;
  float_mv_source: string | null;
  is_st: boolean | null;
  limit_rule: string | null;
  boards: number | null;
  board_label: string | null;
  zt_stat: string | null;
  plate_type: string | null;
  first_seal: string | null;
  last_seal: string | null;
  open_times: number | null;
  seal_fund: number | null;
  max_seal_fund: number | null;
  seal_ratio: number | null;
  seal_volume: number | null;
  limit_up_amount: number | null;
  reason: string | null;
  reason_detail: string | null;
  theme: string | null;
  close_check: string | null;
  prev_boards: number | null;
  consecutive_down: number | null;
}

const wanToYuan = (v: unknown): number | null => {
  const n = finiteNum(v);
  return n === null ? null : n * 10000;
};

function emptyRow(code: string, name: string): StockReviewRow {
  return {
    code, name, market: null, industry: null,
    pct_chg: null, close: null, open: null, high: null, low: null, pre_close: null, avg_price: null,
    amplitude: null, turnover_rate: null, volume: null, amount: null, volume_ratio: null,
    open_auction_amount: null, close_auction_amount: null, auction_amount_ratio: null,
    float_mv: null, total_mv: null, float_mv_source: null, is_st: null, limit_rule: null,
    boards: null, board_label: null, zt_stat: null, plate_type: null,
    first_seal: null, last_seal: null, open_times: null,
    seal_fund: null, max_seal_fund: null, seal_ratio: null, seal_volume: null, limit_up_amount: null,
    reason: null, reason_detail: null, theme: null, close_check: null, prev_boards: null, consecutive_down: null,
  };
}

function applyCharlist(row: StockReviewRow, ind: Map<string, string>, daily: DailyRow | undefined): void {
  row.open = daily?.open ?? null;
  row.high = daily?.high ?? null;
  row.low = daily?.low ?? null;
  row.pre_close = daily?.pre_close ?? null;
  row.avg_price = daily?.avg_price ?? null;
  row.amplitude = daily?.amplitude ?? null;
  row.volume = daily?.volume ?? null;
  row.volume_ratio = daily?.volume_ratio_5d ?? null;
  row.open_auction_amount = daily?.open_auction_amount ?? null;
  row.close_auction_amount = daily?.close_auction_amount ?? null;
  row.auction_amount_ratio = daily?.auction_amount_ratio ?? null;
  row.limit_rule = daily?.limit_rule ?? null;
  if (!row.industry) row.industry = ind.get(row.code) ?? null;
}

function resolveFloatMv(args: {
  dtPoolMv: number | null;
  ref: RefRow | undefined;
  daily: DailyRow | undefined;
  close: number | null;
  volume: number | null;
  turnover: number | null;
}): { value: number | null; source: string | null } {
  const { dtPoolMv, ref, daily, close, volume, turnover } = args;
  if (dtPoolMv !== null && dtPoolMv > 0) return { value: dtPoolMv, source: "dt_pool" };
  if (ref?.float_mv !== null && ref?.float_mv !== undefined && ref.float_mv > 0) return { value: ref.float_mv, source: "ref_eastmoney_pool" };
  if (daily?.float_mv !== null && daily?.float_mv !== undefined && daily.float_mv > 0) return { value: daily.float_mv, source: "daily" };
  const derived = deriveFloatMv(close, volume, turnover);
  if (derived !== null) return { value: derived, source: "derived_turnover" };
  return { value: null, source: null };
}

export interface RowLoadResult { rows: StockReviewRow[]; gaps: string[]; derivedCount: number }

async function loadAllMarketRows(date: string, signal?: AbortSignal): Promise<RowLoadResult> {
  const rows = await q(
    `SELECT ${DAILY_COLUMNS}
       FROM daily
      WHERE trade_date = CAST(? AS DATE)
        AND COALESCE(is_suspended, 0) = 0
        AND pct_chg IS NOT NULL
        AND (pct_chg > ? OR pct_chg < ?)`,
    [date, ALL_MARKET_THRESHOLD, -ALL_MARKET_THRESHOLD],
    signal,
  );
  const daily = rows.map(mapDaily).filter((d) => d.code);
  const ind = await loadIndustryL1Map(daily.map((d) => d.code), date, signal);
  const out: StockReviewRow[] = [];
  let derivedCount = 0;
  for (const d of daily) {
    const row = emptyRow(d.code, d.name || d.code);
    row.market = d.market ?? marketOfCode(d.code);
    row.industry = ind.get(d.code) ?? null;
    row.pct_chg = d.pct_chg;
    row.close = d.close;
    row.turnover_rate = d.turnover_rate;
    row.amount = d.amount;
    row.is_st = d.is_st;
    row.total_mv = d.total_mv;
    applyCharlist(row, ind, d);
    const fm = resolveFloatMv({ dtPoolMv: null, ref: undefined, daily: d, close: d.close, volume: d.volume, turnover: d.turnover_rate });
    row.float_mv = fm.value;
    row.float_mv_source = fm.source;
    if (row.is_st === null && isStRow(row)) row.is_st = true;
    if (fm.source === "derived_turnover") derivedCount++;
    out.push(row);
  }
  return { rows: out, gaps: [], derivedCount };
}

async function loadPoolRows(
  date: string,
  pool: StockReviewPoolKind,
  prevDate: string | null,
  signal?: AbortSignal,
): Promise<RowLoadResult> {
  const table = pool === "zt" ? "zt_pool" : pool === "zb" ? "zb_pool" : "dt_pool";
  if (!(await duckHasTable(table))) throw new ServiceError("no_data", `本地历史库缺少表 ${table}`);
  const gaps: string[] = [];
  const raw = await q(`SELECT * FROM ${table} WHERE date = ? ORDER BY 代码`, [compactDate(date)], signal);
  const pools: { code: string; raw: DuckRow }[] = [];
  for (const r of raw) {
    const code = normCode(r["代码"]);
    if (!/^\d{6}$/.test(code)) { gaps.push(`忽略 1 行代码非法的 ${table} 记录`); continue; }
    pools.push({ code, raw: r });
  }
  const codes = pools.map((p) => p.code);
  const [dailyMap, refMap, ind] = await Promise.all([
    loadDailyRows(date, codes, signal),
    loadRefPool(date, pool, signal),
    loadIndustryL1Map(codes, date, signal),
  ]);
  const prevBoards = new Map<string, number>();
  if (pool === "zb" && prevDate) {
    const prevRows = await q("SELECT 代码, 连续涨停天数 FROM zt_pool WHERE date = ?", [compactDate(prevDate)], signal);
    for (const r of prevRows) {
      const code = normCode(r["代码"]);
      const b = intOrNull(r["连续涨停天数"]);
      if (/^\d{6}$/.test(code) && b !== null) prevBoards.set(code, b + 1);
    }
  }
  const out: StockReviewRow[] = [];
  let derivedCount = 0;
  for (const { code, raw: p } of pools) {
    const d = dailyMap.get(code);
    const ref = refMap.get(code);
    const name = d?.name || normalizeName(p["名称"]) || normalizeName(ref?.name ?? "") || code;
    const row = emptyRow(code, name);
    row.market = d?.market ?? ref?.market ?? refMarket(pool, p) ?? marketOfCode(code);
    // 行业:dt_pool.所属行业 优先,其次 ref_eastmoney_pool.industry,最后 stock_industry
    row.industry = (pool === "dt" ? strOrNull(p["所属行业"]) : null) ?? ref?.industry ?? ind.get(code) ?? null;
    const poolPct = finiteNum(p[pool === "zt" ? "当日涨跌幅" : "涨跌幅"]);
    row.pct_chg = d?.pct_chg ?? poolPct ?? ref?.pct_chg ?? null;
    const poolClose = pool === "zt"
      ? (finiteNum(p["当日收盘"]) ?? finiteNum(p["最新价"]))
      : pool === "zb"
        ? (finiteNum(p["收盘价"]) ?? finiteNum(p["最新价"]))
        : finiteNum(p["收盘价"]);
    row.close = d?.close ?? poolClose ?? ref?.close ?? null;
    const poolTurnover = pool === "dt" ? finiteNum(p["换手率"]) : null;
    row.turnover_rate = d?.turnover_rate ?? poolTurnover ?? ref?.turnover_rate ?? null;
    const poolAmount = pool === "dt" ? finiteNum(p["成交额"]) : null;
    row.amount = d?.amount ?? poolAmount ?? ref?.amount ?? null;
    row.is_st = d?.is_st ?? (pool === "dt" ? boolOrNull(p["是否ST"]) : null) ?? ref?.is_st ?? null;
    applyCharlist(row, ind, d);

    if (pool === "zt") {
      const poolBoards = intOrNull(p["连续涨停天数"]);
      row.boards = poolBoards ?? ref?.board_count ?? null;
      row.zt_stat = strOrNull(p["几天几板"]) ?? (ref?.reason && /[天板]/.test(ref.reason) ? ref.reason : null);
      row.board_label = row.zt_stat ?? (row.boards !== null ? `${row.boards}板` : null);
      row.plate_type = strOrNull(p["板型"]);
      row.first_seal = normalizeSealTime(p["首次涨停时间"]) ?? ref?.first_limit_time ?? null;
      row.last_seal = normalizeSealTime(p["最近涨停时间"]) ?? ref?.last_limit_time ?? null;
      row.open_times = intOrNull(p["涨停打开次数"]) ?? ref?.open_times ?? null;
      row.seal_fund = finiteNum(p["封单金额"]);
      row.max_seal_fund = wanToYuan(p["涨停最大封单额_万"]);
      row.seal_ratio = finiteNum(p["封成比"]);
      row.seal_volume = finiteNum(p["封单量"]);
      row.limit_up_amount = wanToYuan(p["涨停成交额_万"]);
      row.reason = strOrNull(p["涨停原因"]);
      row.reason_detail = strOrNull(p["原因揭秘"]);
      row.close_check = strOrNull(p["收盘校验"]);
    } else if (pool === "zb") {
      row.prev_boards = prevBoards.get(code) ?? null;
      row.board_label = row.prev_boards !== null ? `若封板${row.prev_boards}板` : null;
      row.first_seal = normalizeSealTime(p["首次涨停时间"]) ?? ref?.first_limit_time ?? null;
      row.last_seal = normalizeSealTime(p["最近涨停时间"]) ?? ref?.last_limit_time ?? null;
      row.open_times = intOrNull(p["涨停打开次数"]) ?? ref?.open_times ?? null;
      row.max_seal_fund = wanToYuan(p["涨停最大封单额_万"]);
      row.limit_up_amount = wanToYuan(p["涨停成交额_万"]);
      row.reason = strOrNull(p["原因揭秘"]);
    } else {
      row.consecutive_down = intOrNull(p["连续跌停天数"]) ?? ref?.board_count ?? null;
      row.board_label = row.consecutive_down !== null ? `${row.consecutive_down}连跌` : null;
      row.first_seal = normalizeSealTime(p["首次跌停时间"]) ?? ref?.first_limit_time ?? null;
      row.last_seal = normalizeSealTime(p["最近跌停时间"]) ?? ref?.last_limit_time ?? null;
      row.open_times = intOrNull(p["跌停打开次数"]) ?? ref?.open_times ?? null;
      row.seal_fund = finiteNum(p["封单金额"]);
      row.seal_ratio = finiteNum(p["封成比"]);
      row.seal_volume = finiteNum(p["封单量"]);
      row.plate_type = strOrNull(p["板型"]);
      row.theme = strOrNull(p["短线主题名称"]);
      row.reason = strOrNull(p["原因揭秘"]);
    }

    row.total_mv = ref?.total_mv ?? d?.total_mv ?? null;
    const fm = resolveFloatMv({
      dtPoolMv: pool === "dt" ? finiteNum(p["流通市值"]) : null,
      ref,
      daily: d,
      close: row.close,
      volume: row.volume,
      turnover: row.turnover_rate,
    });
    row.float_mv = fm.value;
    row.float_mv_source = fm.source;
    if (row.is_st === null && isStRow(row)) row.is_st = true;
    if (fm.source === "derived_turnover") derivedCount++;
    out.push(row);
  }
  return { rows: out, gaps, derivedCount };
}

function refMarket(pool: StockReviewPoolKind, p: DuckRow): string | null {
  void pool;
  // ref 的 market 字段未入 RefRow;用池表「市场」只在能确定时兜底(否则 marketOfCode 推导)
  const raw = strOrNull(p["市场"]);
  if (!raw) return null;
  if (/^(SH|SZ|BJ)$/i.test(raw)) return raw.toUpperCase();
  if (raw === "0") return "SZ";
  if (raw === "1") return "SH";
  if (raw === "2") return "BJ";
  return null;
}

// ---------------------------------------------------------------- 进程内结果缓存(按 DB 代次失效;同日翻页/换排序不重扫)
interface CacheEntry<T> { gen: string; value: T }
const rowCache = new Map<string, CacheEntry<RowLoadResult>>();
const countsCache = new Map<string, CacheEntry<StockReviewCounts>>();
const auctionCache = new Map<string, CacheEntry<{ lastDate: string | null }>>();
const CACHE_MAX = 24;

function cacheSet<T>(map: Map<string, CacheEntry<T>>, key: string, gen: string, value: T): void {
  if (map.size >= CACHE_MAX) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, { gen, value });
}

/** 测试/切换环境用:清空个股复盘结果缓存 */
export function clearStockReviewCaches(): void {
  rowCache.clear();
  countsCache.clear();
  auctionCache.clear();
}

function filterAllRows(rows: StockReviewRow[], filter: StockReviewFilter): StockReviewRow[] {
  if (filter === "all") return rows;
  if (filter === "up") return rows.filter((r) => r.pct_chg !== null && r.pct_chg > ALL_MARKET_THRESHOLD);
  return rows.filter((r) => r.pct_chg !== null && r.pct_chg < -ALL_MARKET_THRESHOLD);
}

function copyLoadResult(r: RowLoadResult, rows = r.rows): RowLoadResult {
  return { rows: [...rows], gaps: [...r.gaps], derivedCount: r.derivedCount };
}

/** 按池 / 过滤条件读出行(未经排序分页);联动视图也用它取池内股票与日线字段。同日期结果按 DB 代次缓存 */
export async function buildStockReviewRows(
  ctx: ServiceContext,
  date: string,
  pool: StockReviewPool,
  filter: StockReviewFilter,
  prevDate: string | null,
  signal?: AbortSignal,
): Promise<RowLoadResult> {
  void ctx;
  const cacheKey = pool === "all" ? `all|${date}` : `${pool}|${date}|${prevDate ?? ""}`;
  const gen0 = duckDbGeneration();
  const hit = rowCache.get(cacheKey);
  if (hit && hit.gen === gen0) {
    return pool === "all" ? copyLoadResult(hit.value, filterAllRows(hit.value.rows, filter)) : copyLoadResult(hit.value);
  }
  const loaded = pool === "all" ? await loadAllMarketRows(date, signal) : await loadPoolRows(date, pool, prevDate, signal);
  cacheSet(rowCache, cacheKey, duckDbGeneration(), loaded);
  return pool === "all" ? copyLoadResult(loaded, filterAllRows(loaded.rows, filter)) : copyLoadResult(loaded);
}

// ---------------------------------------------------------------- 计数
export interface StockReviewCounts { zt: number; zb: number; dt: number; all: number; up: number; down: number }

export async function loadStockReviewCounts(
  ctx: ServiceContext,
  date: string,
  includeSt = false,
  prevDate: string | null = null,
  signal?: AbortSignal,
): Promise<StockReviewCounts> {
  const gen0 = duckDbGeneration();
  const cacheKey = `${date}|${includeSt ? 1 : 0}|${prevDate ?? ""}`;
  const hit = countsCache.get(cacheKey);
  if (hit && hit.gen === gen0) return { ...hit.value };
  const counts = await loadCountsUncached(ctx, date, includeSt, prevDate, signal);
  cacheSet(countsCache, cacheKey, duckDbGeneration(), counts);
  return { ...counts };
}

/** 计数与列表走同一套行加载 + ST 判定,保证「默认剔除 ST」时页签数量、筛选数量和表格行同口径 */
async function loadCountsUncached(
  ctx: ServiceContext,
  date: string,
  includeSt: boolean,
  prevDate: string | null,
  signal?: AbortSignal,
): Promise<StockReviewCounts> {
  const counts: StockReviewCounts = { zt: 0, zb: 0, dt: 0, all: 0, up: 0, down: 0 };
  const keep = (r: StockReviewRow): boolean => includeSt || !isStRow(r);
  for (const key of ["zt", "zb", "dt"] as const) {
    const loaded = await buildStockReviewRows(ctx, date, key, "all", prevDate, signal);
    counts[key] = loaded.rows.filter(keep).length;
  }
  if (!(await duckHasTable("daily"))) throw new ServiceError("no_data", "本地历史库缺少 daily 日线表");
  // 全市场计数直接在 daily 上聚合(与 loadAllMarketRows + isStRow 同口径:is_st 有值以它为准,为 null 才看名称含 ST)
  const stOk = includeSt
    ? "TRUE"
    : "((is_st IS NOT NULL AND CAST(is_st AS INTEGER) = 0) OR (is_st IS NULL AND UPPER(COALESCE(name, '')) NOT LIKE '%ST%'))";
  const rows = await q(
    `SELECT
       count(*) FILTER (WHERE (pct_chg > ? OR pct_chg < ?) AND ${stOk}) AS all_cnt,
       count(*) FILTER (WHERE pct_chg > ? AND ${stOk}) AS up_cnt,
       count(*) FILTER (WHERE pct_chg < ? AND ${stOk}) AS down_cnt
     FROM daily
     WHERE trade_date = CAST(? AS DATE)
       AND COALESCE(is_suspended, 0) = 0
       AND pct_chg IS NOT NULL`,
    [ALL_MARKET_THRESHOLD, -ALL_MARKET_THRESHOLD, ALL_MARKET_THRESHOLD, -ALL_MARKET_THRESHOLD, date],
    signal,
  );
  counts.all = finiteNum(rows[0]?.all_cnt) ?? 0;
  counts.up = finiteNum(rows[0]?.up_cnt) ?? 0;
  counts.down = finiteNum(rows[0]?.down_cnt) ?? 0;
  return counts;
}

async function auctionCoverage(signal?: AbortSignal): Promise<{ lastDate: string | null }> {
  const gen0 = duckDbGeneration();
  const hit = auctionCache.get("auction");
  if (hit && hit.gen === gen0) return { lastDate: hit.value.lastDate };
  let last: string | null = null;
  if (await duckHasTable("daily")) {
    const rows = await q("SELECT strftime(max(trade_date), '%Y-%m-%d') AS d FROM daily WHERE open_auction_amount IS NOT NULL", [], signal);
    last = strOrNull(rows[0]?.d);
  }
  if (await duckHasTable("auction")) {
    const rows = await q("SELECT strftime(max(trade_date), '%Y-%m-%d') AS d FROM auction WHERE open_auction_amount IS NOT NULL", [], signal);
    const d = strOrNull(rows[0]?.d);
    if (d && (!last || d > last)) last = d;
  }
  cacheSet(auctionCache, "auction", duckDbGeneration(), { lastDate: last });
  return { lastDate: last };
}

// ---------------------------------------------------------------- 排序 / 分页
const COMMON_SORTS = ["pct_chg", "amount", "turnover_rate", "open_auction_amount", "close_auction_amount", "float_mv", "volume"] as const;

const SORT_WHITELIST: Record<StockReviewPool, ReadonlySet<string>> = {
  zt: new Set<string>([...COMMON_SORTS, "boards", "first_seal", "last_seal", "open_times", "seal_fund"]),
  zb: new Set<string>([...COMMON_SORTS, "first_seal", "last_seal", "open_times"]),
  dt: new Set<string>([...COMMON_SORTS, "consecutive_down", "first_seal", "last_seal", "open_times", "seal_fund"]),
  all: new Set<string>([...COMMON_SORTS, "abs_pct"]),
};

type SortDir = "asc" | "desc";
interface SortRule { field: string; dir: SortDir }

const DEFAULT_SORT: Record<StockReviewPool, SortRule[]> = {
  zt: [{ field: "boards", dir: "desc" }, { field: "first_seal", dir: "asc" }],
  zb: [{ field: "open_times", dir: "desc" }, { field: "first_seal", dir: "asc" }],
  dt: [{ field: "consecutive_down", dir: "desc" }, { field: "first_seal", dir: "asc" }],
  all: [{ field: "abs_pct", dir: "desc" }],
};

function sortValue(row: StockReviewRow, field: string): number | string | null {
  if (field === "abs_pct") return row.pct_chg === null ? null : Math.abs(row.pct_chg);
  const v = (row as unknown as Record<string, unknown>)[field];
  if (typeof v === "number" || typeof v === "string") return v;
  return null;
}

function compareOne(a: number | string | null, b: number | string | null, dir: SortDir): number {
  const an = a === null || a === undefined || (typeof a === "number" && !Number.isFinite(a));
  const bn = b === null || b === undefined || (typeof b === "number" && !Number.isFinite(b));
  if (an && bn) return 0;
  if (an) return 1; // null 永远排最后,与方向无关
  if (bn) return -1;
  const factor = dir === "asc" ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return (a - b) * factor;
  const as = String(a), bs = String(b);
  return (as < bs ? -1 : as > bs ? 1 : 0) * factor;
}

/** 服务端排序:白名单外 sort 回退默认排序;非法/缺省 order 按 desc;null 永远排最后;最后按代码升序稳定分页 */
export function sortStockReviewRows(rows: StockReviewRow[], pool: StockReviewPool, sort?: string, order?: string): StockReviewRow[] {
  const dir: SortDir = order === "asc" ? "asc" : "desc";
  const allowed = SORT_WHITELIST[pool];
  const primary: SortRule[] = sort && allowed.has(sort) ? [{ field: sort, dir }] : [];
  const rules = primary.length ? [...primary, ...DEFAULT_SORT[pool]] : DEFAULT_SORT[pool];
  return [...rows].sort((a, b) => {
    for (const r of rules) {
      const c = compareOne(sortValue(a, r.field), sortValue(b, r.field), r.dir);
      if (c !== 0) return c;
    }
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
}

// ---------------------------------------------------------------- 视图
export interface StockReviewResult {
  date: string;
  prev_date: string | null;
  pool: StockReviewPool;
  filter: StockReviewFilter;
  /** 是否包含 ST 股;默认 false(剔除 ST) */
  include_st: boolean;
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  counts: StockReviewCounts;
  rows: StockReviewRow[];
  auction: { covered: boolean; last_date: string | null; note: string };
  source: string;
  gaps: string[];
  generated_at: string;
}

function parsePool(v: string | undefined): StockReviewPool {
  const p = (v ?? "zt").trim();
  if (p === "zt" || p === "zb" || p === "dt" || p === "all") return p;
  throw new ServiceError("bad_query", "pool 只能是 zt / zb / dt / all");
}

function parseFilter(v: string | undefined): StockReviewFilter {
  const f = (v ?? "all").trim();
  if ((STOCK_REVIEW_FILTERS as readonly string[]).includes(f)) return f as StockReviewFilter;
  throw new ServiceError("bad_query", "filter 只能是 all / up / down");
}

export async function stockReview(
  ctx: ServiceContext,
  query: Record<string, string>,
  signal: AbortSignal,
  now = new Date(),
): Promise<StockReviewResult> {
  const pool = parsePool(query.pool);
  const filter = parseFilter(query.filter);
  const includeSt = parseIncludeSt(query.include_st);
  const requestedDate = query.date?.trim() || undefined;
  const { date, prev_date } = await resolveStockReviewDate(ctx, requestedDate, now, signal);

  const pageRaw = Number(query.page ?? "1");
  const page = Number.isFinite(pageRaw) ? Math.max(1, Math.trunc(pageRaw)) : 1;
  const sizeRaw = Number(query.page_size ?? String(STOCK_REVIEW_PAGE_SIZE));
  const page_size = Number.isFinite(sizeRaw) ? Math.min(STOCK_REVIEW_PAGE_SIZE_MAX, Math.max(1, Math.trunc(sizeRaw))) : STOCK_REVIEW_PAGE_SIZE;

  const counts = await loadStockReviewCounts(ctx, date, includeSt, prev_date, signal);
  const effectiveFilter: StockReviewFilter = pool === "all" ? filter : "all";
  const loaded = await buildStockReviewRows(ctx, date, pool, effectiveFilter, prev_date, signal);
  const visibleRows = includeSt ? loaded.rows : loaded.rows.filter((r) => !isStRow(r));
  const sorted = sortStockReviewRows(visibleRows, pool, query.sort, query.order);
  const total = sorted.length;
  const total_pages = Math.max(1, Math.ceil(total / page_size));
  const start = (page - 1) * page_size;
  const pageRows = sorted.slice(start, start + page_size);

  const { lastDate } = await auctionCoverage(signal);
  const covered = lastDate !== null && date <= lastDate;
  const auctionNote = covered
    ? `本地早盘/尾盘竞价金额覆盖到 ${lastDate},${date} 在覆盖范围内;原始数据缺失的字段返回 null。`
    : `本地早盘/尾盘竞价金额只覆盖到 ${lastDate ?? "（无数据）"},${date} 没有早盘/尾盘竞价金额(返回 null);看竞价金额请选择 ${lastDate ?? "覆盖范围内"} 及之前的交易日。`;

  const gaps: string[] = [...loaded.gaps];
  if (date < POOL_HISTORY_START) {
    gaps.push(`三池历史从 ${POOL_HISTORY_START} 开始,${date} 早于该日起点,涨停 / 炸板 / 跌停池为空集(不是当天 0 家涨停)`);
  }
  if (!covered) {
    gaps.push(`本地竞价金额覆盖截至 ${lastDate ?? "无"},${date} 的早盘/尾盘竞价金额为 null,未填 0`);
  }
  if (loaded.derivedCount > 0) {
    gaps.push(`有 ${loaded.derivedCount} 只股票流通市值由 收盘价×成交量÷换手率 推导(float_mv_source=derived_turnover)`);
  }

  return {
    date,
    prev_date,
    pool,
    filter,
    include_st: includeSt,
    page,
    page_size,
    total,
    total_pages,
    counts,
    rows: pageRows,
    auction: { covered, last_date: lastDate, note: auctionNote },
    source: STOCK_REVIEW_SOURCE,
    gaps: [...new Set(gaps)],
    generated_at: now.toISOString(),
  };
}
