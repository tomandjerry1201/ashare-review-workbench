/**
 * 龙虎榜(LHB)只读数据层:从历史行情 DuckDB(`ASTOCK_HISTORY_DB`)读取 `lhb_events` / `lhb_seats` /
 * `lhb_institution`,按下面这套口径整理成页面与接口所需的分析结果。
 *
 * 口径要点(全部只读、不写库、不联网):
 * - 席位身份用 `seat_name`(表内 `seat_key` 每行都不同,不是稳定 ID);`seat_id` 由后端按
 *   `sha1(seat_name)` 前 16 位推导,`short_name` 去掉券商公司前缀与结尾「证券营业部/营业部」。
 * - 普通营业部(`seat_kind='营业部'` 且不是汇总通道)同一 (trade_date, code, seat_name) 去重:
 *   `buy_amount=max(coalesce(buy_amount,0))`、`sell_amount=max(coalesce(sell_amount,0))`，
 *   `net_amount = buy_amount - sell_amount`;同一股票-日的多条上榜原因不会把金额叠加。
 * - `机构专用` / `沪股通专用` / `深股通专用`(以及 `seat_kind != '营业部'`)是源端汇总通道/标签,
 *   不是单个营业部:先按 (trade_date, code, side, rank, buy, sell) 去重,再按 (trade_date, code)
 *   求和。页面与 note 里必须标明这一点。
 * - 同一 (trade_date, code) 有多条事件时,选「主事件」:优先单日类型原因(见 SINGLE_DAY_REASON_RE,
 *   且不含 连续/严重异常/累计),候选中取 deal_ratio 最大(null 最后)、trade_id 字典序最小;
 *   若没有单日原因则在全部原因中按同样规则选。展示与上榜后收益口径都用主事件。
 * - 金额单位一律为元(不做 ÷10000);百分比字段保持源值;缺失保持 null 不补 0。
 * - 仅描述已发生的公开龙虎榜数据,不构成投资建议。
 */
import crypto from "node:crypto";

import { ServiceError } from "../../service.ts";
import type { DuckParam, DuckRow } from "../history_duckdb.ts";
import {
  HistoryDbError,
  duckHasTable,
  duckQuery,
  duckQueryOne,
  isDuckDbHistoryEnabled,
  sanitizeHistoryError,
} from "../history_duckdb.ts";
import { buildSeatStyleAnalysis, type LhbSeatStyleAnalysis, type SeatStyleRow } from "./seat_style.ts";

// ---------------------------------------------------------------- 常量与基础工具

export const MONEY_UNIT = "yuan" as const;
export const SUMMARY_SEAT_NAMES = ["机构专用", "沪股通专用", "深股通专用"] as const;
const SUMMARY_SEAT_SET = new Set<string>(SUMMARY_SEAT_NAMES);

export const SEAT_SORTS = ["activity", "net_amount", "buy_amount", "sell_amount", "last_date", "first_date", "name"] as const;
export type SeatSort = (typeof SEAT_SORTS)[number];

/** 席位联动 / 双席位对比的交易日窗口:默认 20 个交易日,允许 1..60。 */
export const LHB_WINDOW_DEFAULT = 20;
export const LHB_WINDOW_MIN = 1;
export const LHB_WINDOW_MAX = 60;

export function normalizeLhbWindow(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(LHB_WINDOW_MAX, Math.max(LHB_WINDOW_MIN, Math.trunc(raw)));
  }
  return LHB_WINDOW_DEFAULT;
}

/**
 * 单日类型上榜原因的前缀(以及必须排除的连续/异常波动措辞)。
 * 与 SQL 侧 `PRIMARY_EVENT_CTES` 必须保持同一口径。
 */
export const SINGLE_DAY_REASON_RE = /^(日|当日|无价格涨跌幅|退市整理|ST、\*ST和S证券|非ST、\*ST和S证券)/;
const SINGLE_DAY_PATTERN_SQL = "^(日|当日|无价格涨跌幅|退市整理|ST、\\*ST和S证券|非ST、\\*ST和S证券)";

const SUMMARY_NAMES_SQL = "('机构专用','沪股通专用','深股通专用')";

/** 普通营业部 + 汇总通道统一成一张 席位-股票-交易日 去重表(供后续聚合)。 */
export const SEAT_DAYS_CTES = `
raw AS (
  SELECT trade_date, code, seat_name,
         UPPER(COALESCE(side, '')) AS side, rank,
         COALESCE(buy_amount, 0) AS buy_amount,
         COALESCE(sell_amount, 0) AS sell_amount,
         COALESCE(NULLIF(seat_kind, ''), '其他') AS seat_kind
  FROM lhb_seats
),
ordinary AS (
  SELECT trade_date, code, seat_name,
         MAX(buy_amount) AS buy_amount,
         MAX(sell_amount) AS sell_amount
  FROM raw
  WHERE seat_name NOT IN ${SUMMARY_NAMES_SQL} AND seat_kind = '营业部'
  GROUP BY trade_date, code, seat_name
),
summary_raw AS (
  SELECT * FROM raw
  WHERE seat_name IN ${SUMMARY_NAMES_SQL} OR seat_kind <> '营业部'
),
summary_dedup AS (
  SELECT DISTINCT trade_date, code, seat_name, side, rank, buy_amount, sell_amount
  FROM summary_raw
),
summary AS (
  SELECT trade_date, code, seat_name,
         CAST(SUM(buy_amount) AS DOUBLE) AS buy_amount,
         CAST(SUM(sell_amount) AS DOUBLE) AS sell_amount
  FROM summary_dedup
  GROUP BY trade_date, code, seat_name
),
seat_days AS (
  SELECT trade_date, code, seat_name, buy_amount, sell_amount FROM ordinary
  UNION ALL
  SELECT trade_date, code, seat_name, buy_amount, sell_amount FROM summary
),
seat_kinds AS (
  SELECT seat_name, arg_max(seat_kind, trade_date) AS seat_kind
  FROM raw
  GROUP BY seat_name
)
`;

/** 每个 (trade_date, code) 的主事件(与 JS pickPrimaryEvent 同口径)。 */
export const PRIMARY_EVENT_CTES = `
ev_ranked AS (
  SELECT e.*,
         CASE WHEN COALESCE(e.reason_raw, '') <> ''
                   AND regexp_matches(COALESCE(e.reason_raw, ''), '${SINGLE_DAY_PATTERN_SQL}')
                   AND COALESCE(e.reason_raw, '') NOT LIKE '%连续%'
                   AND COALESCE(e.reason_raw, '') NOT LIKE '%严重异常%'
                   AND COALESCE(e.reason_raw, '') NOT LIKE '%累计%'
              THEN 1 ELSE 0 END AS is_single
  FROM lhb_events e
),
primary_ev AS (
  SELECT * FROM (
    SELECT er.*,
           ROW_NUMBER() OVER (
             PARTITION BY er.trade_date, er.code
             ORDER BY er.is_single DESC,
                      (er.deal_ratio IS NULL) ASC,
                      er.deal_ratio DESC,
                      COALESCE(er.trade_id, '') ASC
           ) AS rn
    FROM ev_ranked er
  ) WHERE rn = 1
)
`;

const EVENT_COLUMNS = `trade_date, code, market, name, reason_raw, reason_norm, board_type,
  close, pct_chg, turnover_rate, amount, float_market_cap,
  lhb_buy_amount, lhb_sell_amount, lhb_net_amount, lhb_total_amount,
  net_ratio, deal_ratio, explain, d1_chg, d2_chg, d5_chg, d10_chg,
  buy_seat_count, sell_seat_count, trade_id`;

export function parseLhbDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  let y: string, m: string, d: string;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    y = iso[1]!;
    m = iso[2]!;
    d = iso[3]!;
  } else {
    const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (!compact) return null;
    y = compact[1]!;
    m = compact[2]!;
    d = compact[3]!;
  }
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return `${y}-${m}-${d}`;
}

export function numOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function intOrNull(v: unknown): number | null {
  const n = numOrNull(v);
  return n === null ? null : Math.trunc(n);
}

function strOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  return String(v);
}

// ---------------------------------------------------------------- 股票属性(仅用于列表/图片展示)

const ST_NAME_RE = /^(?:S\*?|\*)?ST|^退市|退$/;

/** 与 candidates.ts 的 isStName 同一口径:去空白后测试;空名为 false。 */
export function isLhbStName(name: string): boolean {
  const s = name.replace(/[\s　]+/g, "");
  if (!s) return false;
  return ST_NAME_RE.test(s);
}

const KNOWN_BOARD_FALSE = new Set(["主板", "深市主板", "沪市主板", "北交所", "北证"]);

/** 创业板 / 科创板:优先按 board_type,空或未知时按 6 位代码前缀兜底。 */
export function isGemOrStarBoard(boardType: string | null | undefined, code: string): boolean {
  const bt = (boardType ?? "").trim();
  if (bt === "创业板" || bt === "科创板") return true;
  if (KNOWN_BOARD_FALSE.has(bt)) return false;
  const c = code.trim();
  if (!/^\d{6}$/.test(c)) return false;
  return /^(?:300|301|688|689)/.test(c);
}

function textOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === "string" ? v : String(v);
}

function nonEmptyOrNull(v: unknown): string | null {
  const s = textOrNull(v);
  return s !== null && s.trim() !== "" ? s : null;
}

export function roundTo(v: number, digits: number): number {
  return Number(v.toFixed(digits));
}

function roundMoney(v: number | null): number | null {
  return v === null ? null : roundTo(v, 2);
}

function roundRatio(v: number | null): number | null {
  return v === null ? null : roundTo(v, 4);
}

function nowIso(): string {
  return new Date().toISOString();
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return e instanceof HistoryDbError && e.code === "aborted";
}

async function withHistory<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!isDuckDbHistoryEnabled()) {
    throw new ServiceError("history_unavailable", "未配置历史行情库（ASTOCK_HISTORY_DB），无法读取龙虎榜数据");
  }
  if (signal?.aborted) throw new ServiceError("cancelled", "取数已取消");
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ServiceError) throw e;
    if (isAbort(e, signal)) throw new ServiceError("cancelled", "取数已取消");
    throw new ServiceError("history_unavailable", `读取龙虎榜历史库失败：${sanitizeHistoryError(e)}`);
  }
}

async function query(sql: string, params: DuckParam[], signal?: AbortSignal): Promise<DuckRow[]> {
  return duckQuery(sql, params, { signal });
}

async function queryOne(sql: string, params: DuckParam[], signal?: AbortSignal): Promise<DuckRow | undefined> {
  return duckQueryOne(sql, params, { signal });
}

async function ensureLhbTables(signal?: AbortSignal): Promise<void> {
  if (!(await duckHasTable("lhb_events", { signal }))) {
    throw new ServiceError("history_unavailable", "读取龙虎榜历史库失败：缺少表 lhb_events");
  }
  if (!(await duckHasTable("lhb_seats", { signal }))) {
    throw new ServiceError("history_unavailable", "读取龙虎榜历史库失败：缺少表 lhb_seats");
  }
}

async function hasTableSafe(table: string, signal?: AbortSignal): Promise<boolean> {
  try {
    return await duckHasTable(table, { signal });
  } catch (e) {
    if (isAbort(e, signal)) throw e;
    return false;
  }
}

// ---------------------------------------------------------------- 席位身份与去重

/** 稳定席位 ID:seat_name 的 sha1 前 16 位(表内 seat_key 不是稳定席位 ID,不使用)。 */
export function seatId(name: string): string {
  return crypto.createHash("sha1").update(name, "utf8").digest("hex").slice(0, 16);
}

/** 展示短名:去掉券商公司前缀,再剥掉末尾「证券营业部 / 营业部」;汇总通道保持原名。 */
export function shortSeatName(name: string): string {
  if (SUMMARY_SEAT_SET.has(name)) return name;
  let s = name.replace(/^.*?(?:证券|金融|信托|期货|基金)(?:股份)?有限(?:责任)?公司/, "");
  s = s.replace(/(?:证券营业部|营业部)$/, "").trim();
  return s || name;
}

export function normalizeSeatKind(kind: unknown): string {
  const s = textOrNull(kind);
  return s !== null && s.trim() !== "" ? s.trim() : "其他";
}

export function isSummarySeat(name: string, kind?: string | null): boolean {
  if (SUMMARY_SEAT_SET.has(name)) return true;
  return normalizeSeatKind(kind) !== "营业部";
}

export function isSingleDayReason(reasonRaw: string): boolean {
  const s = reasonRaw ?? "";
  if (!SINGLE_DAY_REASON_RE.test(s)) return false;
  return !s.includes("连续") && !s.includes("严重异常") && !s.includes("累计");
}

export interface LhbEventRow {
  trade_date: string;
  code: string;
  market: string;
  name: string;
  reason_raw: string;
  reason_norm: string | null;
  board_type: string | null;
  close: number | null;
  pct_chg: number | null;
  turnover_rate: number | null;
  amount: number | null;
  float_market_cap: number | null;
  lhb_buy_amount: number | null;
  lhb_sell_amount: number | null;
  lhb_net_amount: number | null;
  lhb_total_amount: number | null;
  net_ratio: number | null;
  deal_ratio: number | null;
  explain: string | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
  buy_seat_count: number | null;
  sell_seat_count: number | null;
  trade_id: string | null;
}

function eventFromRow(row: DuckRow): LhbEventRow {
  return {
    trade_date: strOf(row.trade_date),
    code: strOf(row.code),
    market: strOf(row.market),
    name: strOf(row.name),
    reason_raw: strOf(row.reason_raw),
    reason_norm: nonEmptyOrNull(row.reason_norm),
    board_type: nonEmptyOrNull(row.board_type),
    close: numOrNull(row.close),
    pct_chg: numOrNull(row.pct_chg),
    turnover_rate: numOrNull(row.turnover_rate),
    amount: numOrNull(row.amount),
    float_market_cap: numOrNull(row.float_market_cap),
    lhb_buy_amount: numOrNull(row.lhb_buy_amount),
    lhb_sell_amount: numOrNull(row.lhb_sell_amount),
    lhb_net_amount: numOrNull(row.lhb_net_amount),
    lhb_total_amount: numOrNull(row.lhb_total_amount),
    net_ratio: numOrNull(row.net_ratio),
    deal_ratio: numOrNull(row.deal_ratio),
    explain: nonEmptyOrNull(row.explain),
    d1_chg: numOrNull(row.d1_chg),
    d2_chg: numOrNull(row.d2_chg),
    d5_chg: numOrNull(row.d5_chg),
    d10_chg: numOrNull(row.d10_chg),
    buy_seat_count: intOrNull(row.buy_seat_count),
    sell_seat_count: intOrNull(row.sell_seat_count),
    trade_id: textOrNull(row.trade_id),
  };
}

function compareEventPriority(a: LhbEventRow, b: LhbEventRow): number {
  const as = isSingleDayReason(a.reason_raw) ? 0 : 1;
  const bs = isSingleDayReason(b.reason_raw) ? 0 : 1;
  if (as !== bs) return as - bs;
  const ad = a.deal_ratio;
  const bd = b.deal_ratio;
  if (ad === null && bd !== null) return 1;
  if (ad !== null && bd === null) return -1;
  if (ad !== null && bd !== null && ad !== bd) return bd - ad;
  const at = a.trade_id ?? "";
  const bt = b.trade_id ?? "";
  if (at < bt) return -1;
  if (at > bt) return 1;
  return 0;
}

/** 主事件优先顺序:单日原因优先、deal_ratio 大优先(null 最后)、trade_id 字典序小优先。 */
export function sortEventsPrimaryFirst<T extends LhbEventRow>(events: readonly T[]): T[] {
  return [...events].sort(compareEventPriority);
}

export function pickPrimaryEvent<T extends LhbEventRow>(events: readonly T[]): T | null {
  const sorted = sortEventsPrimaryFirst(events);
  return sorted[0] ?? null;
}

export interface ReasonView {
  reason_raw: string;
  reason_norm: string | null;
  lhb_buy_amount: number | null;
  lhb_sell_amount: number | null;
  lhb_net_amount: number | null;
  net_ratio: number | null;
  deal_ratio: number | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
  buy_seat_count: number | null;
  sell_seat_count: number | null;
  explain: string | null;
}

function reasonView(e: LhbEventRow): ReasonView {
  return {
    reason_raw: e.reason_raw,
    reason_norm: e.reason_norm,
    lhb_buy_amount: e.lhb_buy_amount,
    lhb_sell_amount: e.lhb_sell_amount,
    lhb_net_amount: e.lhb_net_amount,
    net_ratio: e.net_ratio,
    deal_ratio: e.deal_ratio,
    d1_chg: e.d1_chg,
    d2_chg: e.d2_chg,
    d5_chg: e.d5_chg,
    d10_chg: e.d10_chg,
    buy_seat_count: e.buy_seat_count,
    sell_seat_count: e.sell_seat_count,
    explain: e.explain,
  };
}

// ---------------------------------------------------------------- 席位解析

export interface SeatRef {
  id: string;
  name: string;
  short_name: string;
  kind: string;
}

function seatRefOf(name: string, kind: string): SeatRef {
  return { id: seatId(name), name, short_name: shortSeatName(name), kind: normalizeSeatKind(kind) };
}

interface SeatKindRow {
  name: string;
  kind: string;
  n: number;
  last_date: string | null;
}

function pickSeatKind(rows: readonly SeatKindRow[]): string {
  const sorted = [...rows].sort((a, b) => {
    if (a.n !== b.n) return b.n - a.n;
    const al = a.last_date ?? "";
    const bl = b.last_date ?? "";
    if (al !== bl) return al < bl ? 1 : -1;
    return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
  });
  return sorted[0]?.kind ?? "其他";
}

async function loadSeatKindRows(whereSql: string, params: DuckParam[], signal?: AbortSignal): Promise<SeatKindRow[]> {
  const rows = await query(
    `SELECT seat_name, COALESCE(NULLIF(seat_kind, ''), '其他') AS seat_kind,
            COUNT(*) AS n, MAX(trade_date) AS last_date
       FROM lhb_seats
      WHERE ${whereSql}
      GROUP BY seat_name, COALESCE(NULLIF(seat_kind, ''), '其他')`,
    params,
    signal,
  );
  return rows.map((r) => ({
    name: strOf(r.seat_name),
    kind: normalizeSeatKind(r.seat_kind),
    n: intOrNull(r.n) ?? 0,
    last_date: nonEmptyOrNull(r.last_date),
  }));
}

async function resolveSeatInner(input: string, signal?: AbortSignal): Promise<SeatRef> {
  await ensureLhbTables(signal);
  const q = input.trim();
  if (!q) throw new ServiceError("bad_query", "缺少席位参数 seat");

  let rows: SeatKindRow[] = [];
  if (/^[0-9a-fA-F]{16}$/.test(q)) {
    const wanted = q.toLowerCase();
    const names = await query("SELECT DISTINCT seat_name FROM lhb_seats", [], signal);
    const hit = names.map((r) => strOf(r.seat_name)).find((n) => seatId(n) === wanted);
    if (hit) rows = await loadSeatKindRows("seat_name = ?", [hit], signal);
  } else {
    rows = await loadSeatKindRows("seat_name = ?", [q], signal);
    if (!rows.length) rows = await loadSeatKindRows("instr(lower(seat_name), lower(?)) > 0", [q], signal);
  }

  const byName = new Map<string, SeatKindRow[]>();
  for (const row of rows) {
    const list = byName.get(row.name) ?? [];
    list.push(row);
    byName.set(row.name, list);
  }
  const names = [...byName.keys()];
  if (!names.length) throw new ServiceError("not_found", `没有找到席位：${q}`);
  if (names.length > 1) throw new ServiceError("bad_query", "匹配到多个席位，请从席位列表选择");
  const name = names[0]!;
  return seatRefOf(name, pickSeatKind(byName.get(name)!));
}

/** 按 16 位 id / 完整 seat_name / 唯一子串解析席位;无匹配抛 not_found,多匹配抛 bad_query。 */
export async function resolveSeat(input: string, signal?: AbortSignal): Promise<SeatRef> {
  return withHistory(() => resolveSeatInner(input, signal), signal);
}

// ---------------------------------------------------------------- 主事件 / 机构选择(JS 口径)

function pickInstitutionRow(rows: readonly DuckRow[], primaryReason: string | null): DuckRow | null {
  if (!rows.length) return null;
  const exact = primaryReason
    ? rows.filter((r) => strOf(r.reason_raw) === primaryReason)
    : [];
  const pool = exact.length ? exact : rows;
  let best: DuckRow | null = null;
  let bestAbs = -1;
  for (const r of pool) {
    const net = numOrNull(r.inst_net_amount);
    const abs = net === null ? -1 : Math.abs(net);
    if (best === null || abs > bestAbs) {
      best = r;
      bestAbs = abs;
    }
  }
  return best;
}

interface InstitutionView {
  inst_buy_count: number | null;
  inst_sell_count: number | null;
  inst_buy_amount: number | null;
  inst_sell_amount: number | null;
  inst_net_amount: number | null;
}

function institutionView(row: DuckRow): InstitutionView {
  return {
    inst_buy_count: intOrNull(row.inst_buy_count),
    inst_sell_count: intOrNull(row.inst_sell_count),
    inst_buy_amount: numOrNull(row.inst_buy_amount),
    inst_sell_amount: numOrNull(row.inst_sell_amount),
    inst_net_amount: numOrNull(row.inst_net_amount),
  };
}

// ---------------------------------------------------------------- 1) 每日榜单

export interface LhbDailyCounts {
  stocks: number;
  events: number;
  net_buy_stocks: number;
  net_sell_stocks: number;
  total_buy: number | null;
  total_sell: number | null;
}

export interface LhbSeatPill {
  seat_id: string;
  seat_name: string;
  short_name: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
}

export interface LhbDailyStock {
  code: string;
  name: string;
  market: string;
  board_type: string | null;
  is_st: boolean;
  is_gem_or_star: boolean;
  close: number | null;
  pct_chg: number | null;
  turnover_rate: number | null;
  amount: number | null;
  float_market_cap: number | null;
  lhb_buy_amount: number | null;
  lhb_sell_amount: number | null;
  lhb_net_amount: number | null;
  lhb_total_amount: number | null;
  net_ratio: number | null;
  deal_ratio: number | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
  buy_seat_count: number | null;
  sell_seat_count: number | null;
  primary_reason: string | null;
  reasons: ReasonView[];
  institution: InstitutionView | null;
  top_buy_seats: LhbSeatPill[];
  top_sell_seats: LhbSeatPill[];
}

export interface LhbDailyResult {
  date: string | null;
  first_date: string | null;
  latest_date: string | null;
  prev_date: string | null;
  next_date: string | null;
  covered: boolean;
  trading_day: boolean | null;
  counts: LhbDailyCounts;
  stocks: LhbDailyStock[];
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

function emptyDailyCounts(): LhbDailyCounts {
  return { stocks: 0, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: null, total_sell: null };
}

function sumOrNull(values: Array<number | null>): number | null {
  const present = values.filter((v): v is number => v !== null);
  if (!present.length) return null;
  return roundTo(present.reduce((a, b) => a + b, 0), 2);
}

async function tradingDayOf(date: string, signal?: AbortSignal): Promise<boolean | null> {
  try {
    if (!(await hasTableSafe("trading_calendar", signal))) return null;
    const row = await queryOne(
      "SELECT 1 AS ok FROM trading_calendar WHERE CAST(trade_date AS VARCHAR) = ? LIMIT 1",
      [date],
      signal,
    );
    return !!row;
  } catch (e) {
    if (isAbort(e, signal)) throw e;
    return null;
  }
}

function compareSeatNameAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 当日该股席位按净额方向各取前 4:净额>0 进 top_buy_seats,净额<0 进 top_sell_seats,0 不进。 */
function selectTopSeatPills(seats: readonly LhbSeatPill[]): { top_buy_seats: LhbSeatPill[]; top_sell_seats: LhbSeatPill[] } {
  const top_buy_seats = seats
    .filter((s) => s.net_amount > 0)
    .sort(
      (a, b) =>
        b.net_amount - a.net_amount ||
        b.buy_amount - a.buy_amount ||
        compareSeatNameAsc(a.seat_name, b.seat_name),
    )
    .slice(0, 4);
  const top_sell_seats = seats
    .filter((s) => s.net_amount < 0)
    .sort(
      (a, b) =>
        a.net_amount - b.net_amount ||
        Math.abs(b.sell_amount) - Math.abs(a.sell_amount) ||
        compareSeatNameAsc(a.seat_name, b.seat_name),
    )
    .slice(0, 4);
  return { top_buy_seats, top_sell_seats };
}

async function seatPillsByCodeForDate(date: string, signal?: AbortSignal): Promise<Map<string, LhbSeatPill[]>> {
  const rows = await query(
    `WITH ${SEAT_DAYS_CTES}
SELECT code, seat_name, buy_amount, sell_amount
  FROM seat_days
 WHERE trade_date = ?`,
    [date],
    signal,
  );
  const byCode = new Map<string, LhbSeatPill[]>();
  for (const r of rows) {
    const code = strOf(r.code);
    const seatName = strOf(r.seat_name);
    if (!seatName) continue;
    const buy = roundTo(numOrNull(r.buy_amount) ?? 0, 2);
    const sell = roundTo(numOrNull(r.sell_amount) ?? 0, 2);
    const pill: LhbSeatPill = {
      seat_id: seatId(seatName),
      seat_name: seatName,
      short_name: shortSeatName(seatName),
      buy_amount: buy,
      sell_amount: sell,
      net_amount: roundTo(buy - sell, 2),
    };
    const list = byCode.get(code) ?? [];
    list.push(pill);
    byCode.set(code, list);
  }
  return byCode;
}

async function institutionRowsForDate(date: string, signal?: AbortSignal): Promise<DuckRow[]> {
  if (!(await hasTableSafe("lhb_institution", signal))) return [];
  try {
    return await query(
      "SELECT code, inst_buy_count, inst_sell_count, inst_buy_amount, inst_sell_amount, inst_net_amount, reason_raw FROM lhb_institution WHERE trade_date = ?",
      [date],
      signal,
    );
  } catch (e) {
    if (isAbort(e, signal)) throw e;
    return [];
  }
}

export async function getLhbDaily(date: string | null, signal?: AbortSignal): Promise<LhbDailyResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const rangeRow = await queryOne(
      "SELECT MIN(trade_date) AS first_date, MAX(trade_date) AS latest_date FROM lhb_events",
      [],
      signal,
    );
    const first_date = nonEmptyOrNull(rangeRow?.first_date);
    const latest_date = nonEmptyOrNull(rangeRow?.latest_date);
    const target = date ?? latest_date;
    const base = {
      first_date,
      latest_date,
      money_unit: MONEY_UNIT,
      generated_at: nowIso(),
    };

    if (!target) {
      return {
        ...base,
        date: date,
        prev_date: null,
        next_date: null,
        covered: false,
        trading_day: null,
        counts: emptyDailyCounts(),
        stocks: [],
        notes: ["龙虎榜历史库中暂无 lhb_events 数据，无法展示上榜记录。"],
      };
    }

    const covered = first_date !== null && latest_date !== null && target >= first_date && target <= latest_date;
    const nav = await queryOne(
      `SELECT
         (SELECT MAX(trade_date) FROM (SELECT DISTINCT trade_date FROM lhb_events) t WHERE t.trade_date < ?) AS prev_date,
         (SELECT MIN(trade_date) FROM (SELECT DISTINCT trade_date FROM lhb_events) t WHERE t.trade_date > ?) AS next_date`,
      [target, target],
      signal,
    );
    const prev_date = nonEmptyOrNull(nav?.prev_date);
    const next_date = nonEmptyOrNull(nav?.next_date);
    const trading_day = await tradingDayOf(target, signal);

    const eventRows = covered
      ? await query(
          `SELECT ${EVENT_COLUMNS} FROM lhb_events WHERE trade_date = ? ORDER BY code ASC, COALESCE(trade_id, '') ASC`,
          [target],
          signal,
        )
      : [];
    const events = eventRows.map(eventFromRow);

    if (!events.length) {
      const notes: string[] = [];
      if (!covered) {
        const rangeText = first_date && latest_date ? `（覆盖 ${first_date} 至 ${latest_date}）` : "";
        notes.push(`请求日期 ${target} 不在龙虎榜历史数据覆盖范围${rangeText}内，无上榜记录；不把未覆盖日期当作 0 家上榜。`);
      } else if (trading_day === false) {
        notes.push(`请求日期 ${target} 不是交易日，无龙虎榜记录。`);
      } else {
        notes.push(`请求日期 ${target} 在历史数据覆盖范围内，但当日没有龙虎榜上榜记录（可能当日无股票触发上榜条件）。`);
      }
      if (trading_day === null) notes.push("交易日历不可用，无法判断该日是否为交易日。");
      return {
        ...base,
        date: target,
        prev_date,
        next_date,
        covered,
        trading_day,
        counts: emptyDailyCounts(),
        stocks: [],
        notes,
      };
    }

    const instRows = await institutionRowsForDate(target, signal);
    const seatPillsByCode = await seatPillsByCodeForDate(target, signal);
    const instByCode = new Map<string, DuckRow[]>();
    for (const r of instRows) {
      const code = strOf(r.code);
      const list = instByCode.get(code) ?? [];
      list.push(r);
      instByCode.set(code, list);
    }

    const byCode = new Map<string, LhbEventRow[]>();
    for (const ev of events) {
      const list = byCode.get(ev.code) ?? [];
      list.push(ev);
      byCode.set(ev.code, list);
    }

    const stocks: LhbDailyStock[] = [];
    for (const [code, group] of byCode) {
      const sorted = sortEventsPrimaryFirst(group);
      const primary = sorted[0]!;
      const instRow = pickInstitutionRow(instByCode.get(code) ?? [], nonEmptyOrNull(primary.reason_raw));
      const seatPills = selectTopSeatPills(seatPillsByCode.get(code) ?? []);
      stocks.push({
        code,
        name: primary.name,
        market: primary.market,
        board_type: primary.board_type,
        is_st: isLhbStName(primary.name),
        is_gem_or_star: isGemOrStarBoard(primary.board_type, code),
        close: primary.close,
        pct_chg: primary.pct_chg,
        turnover_rate: primary.turnover_rate,
        amount: primary.amount,
        float_market_cap: primary.float_market_cap,
        lhb_buy_amount: primary.lhb_buy_amount,
        lhb_sell_amount: primary.lhb_sell_amount,
        lhb_net_amount: primary.lhb_net_amount,
        lhb_total_amount: primary.lhb_total_amount,
        net_ratio: primary.net_ratio,
        deal_ratio: primary.deal_ratio,
        d1_chg: primary.d1_chg,
        d2_chg: primary.d2_chg,
        d5_chg: primary.d5_chg,
        d10_chg: primary.d10_chg,
        buy_seat_count: primary.buy_seat_count,
        sell_seat_count: primary.sell_seat_count,
        primary_reason: nonEmptyOrNull(primary.reason_raw),
        reasons: sorted.map(reasonView),
        institution: instRow ? institutionView(instRow) : null,
        top_buy_seats: seatPills.top_buy_seats,
        top_sell_seats: seatPills.top_sell_seats,
      });
    }
    stocks.sort((a, b) => {
      const an = a.lhb_net_amount;
      const bn = b.lhb_net_amount;
      if (an === null && bn !== null) return 1;
      if (an !== null && bn === null) return -1;
      if (an !== null && bn !== null && an !== bn) return bn - an;
      return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
    });

    const counts: LhbDailyCounts = {
      stocks: stocks.length,
      events: events.length,
      net_buy_stocks: stocks.filter((s) => (s.lhb_net_amount ?? 0) > 0).length,
      net_sell_stocks: stocks.filter((s) => (s.lhb_net_amount ?? 0) < 0).length,
      total_buy: sumOrNull(stocks.map((s) => s.lhb_buy_amount)),
      total_sell: sumOrNull(stocks.map((s) => s.lhb_sell_amount)),
    };

    const notes = [
      "同一 (trade_date, code) 有多条上榜原因时，主记录按「单日类型原因优先 → deal_ratio 最大（null 最后）→ trade_id 字典序最小」选取；reasons 保留全部原因，金额与计数不跨原因相加。",
      "机构统计来自 lhb_institution：优先匹配主记录 reason_raw 的行，否则取 |inst_net_amount| 最大的一行；没有机构席位时为 null。",
      "金额单位为元；d1_chg / d2_chg / d5_chg / d10_chg 为东财“上榜后 N 日涨跌幅”（复权口径、百分比），缺失保持 null 不补 0。",
      "top_buy_seats / top_sell_seats 为当日该股席位按净额方向取前 4（仅用于列表与图片展示；完整买卖席位见 lhb_stock）。",
      "仅展示已发生的公开龙虎榜数据，不构成投资建议。",
    ];

    return {
      ...base,
      date: target,
      prev_date,
      next_date,
      covered,
      trading_day,
      counts,
      stocks,
      notes,
    };
  }, signal);
}

// ---------------------------------------------------------------- 2) 个股龙虎榜

export interface SeatRow {
  seat_id: string;
  seat_name: string;
  short_name: string;
  seat_kind: string | null;
  side: "BUY" | "SELL";
  rank: number | null;
  buy_amount: number | null;
  sell_amount: number | null;
  net_amount: number | null;
  buy_ratio: number | null;
  sell_ratio: number | null;
  reason_raw: string;
}

export interface LhbStockResult {
  date: string;
  code: string;
  name: string | null;
  events: ReasonView[];
  institution: InstitutionView | null;
  seats: { buy: SeatRow[]; sell: SeatRow[] };
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

interface RawSeatRow {
  trade_date: string;
  code: string;
  name: string;
  reason_raw: string;
  side: string;
  rank: number | null;
  seat_name: string;
  seat_kind: string | null;
  buy_amount: number | null;
  sell_amount: number | null;
  net_amount: number | null;
  buy_ratio: number | null;
  sell_ratio: number | null;
}

function rawSeatFromRow(row: DuckRow): RawSeatRow {
  return {
    trade_date: strOf(row.trade_date),
    code: strOf(row.code),
    name: strOf(row.name),
    reason_raw: strOf(row.reason_raw),
    side: strOf(row.side).toUpperCase(),
    rank: intOrNull(row.rank),
    seat_name: strOf(row.seat_name),
    seat_kind: nonEmptyOrNull(row.seat_kind),
    buy_amount: numOrNull(row.buy_amount),
    sell_amount: numOrNull(row.sell_amount),
    net_amount: numOrNull(row.net_amount),
    buy_ratio: numOrNull(row.buy_ratio),
    sell_ratio: numOrNull(row.sell_ratio),
  };
}

async function institutionRowsForStock(date: string, code: string, signal?: AbortSignal): Promise<DuckRow[]> {
  if (!(await hasTableSafe("lhb_institution", signal))) return [];
  try {
    return await query(
      "SELECT code, inst_buy_count, inst_sell_count, inst_buy_amount, inst_sell_amount, inst_net_amount, reason_raw FROM lhb_institution WHERE trade_date = ? AND code = ?",
      [date, code],
      signal,
    );
  } catch (e) {
    if (isAbort(e, signal)) throw e;
    return [];
  }
}

function compareSeatRows(a: SeatRow, b: SeatRow): number {
  if (a.rank === null && b.rank !== null) return 1;
  if (a.rank !== null && b.rank === null) return -1;
  if (a.rank !== null && b.rank !== null && a.rank !== b.rank) return a.rank - b.rank;
  if (a.seat_name !== b.seat_name) return a.seat_name < b.seat_name ? -1 : 1;
  const ab = a.buy_amount ?? -Infinity;
  const bb = b.buy_amount ?? -Infinity;
  if (ab !== bb) return bb - ab;
  return 0;
}

export async function getLhbStock(date: string, code: string, signal?: AbortSignal): Promise<LhbStockResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const eventRows = await query(
      `SELECT ${EVENT_COLUMNS} FROM lhb_events WHERE trade_date = ? AND code = ? ORDER BY COALESCE(trade_id, '') ASC`,
      [date, code],
      signal,
    );
    const events = eventRows.map(eventFromRow);
    const seatRows = await query(
      `SELECT trade_date, code, name, reason_raw, side, rank, seat_name, seat_kind,
              buy_amount, sell_amount, net_amount, buy_ratio, sell_ratio
         FROM lhb_seats
        WHERE trade_date = ? AND code = ?
        ORDER BY CASE WHEN UPPER(COALESCE(side, '')) = 'BUY' THEN 0 ELSE 1 END,
                 (rank IS NULL) ASC, rank ASC, seat_name ASC, COALESCE(reason_raw, '') ASC`,
      [date, code],
      signal,
    );
    const rawSeats = seatRows.map(rawSeatFromRow).filter((r) => r.side === "BUY" || r.side === "SELL");
    const instRows = await institutionRowsForStock(date, code, signal);

    const sortedEvents = sortEventsPrimaryFirst(events);
    const primary = sortedEvents[0] ?? null;
    const primaryReason = primary ? nonEmptyOrNull(primary.reason_raw) : null;
    const instRow = pickInstitutionRow(instRows, primaryReason);

    const notes: string[] = [];
    if (!sortedEvents.length && !rawSeats.length) {
      notes.push(`该日期（${date}）没有股票 ${code} 的龙虎榜记录（可能未上榜或当日非交易日）。`);
    }

    const seatMap = new Map<string, RawSeatRow>();
    for (const row of rawSeats) {
      const summary = isSummarySeat(row.seat_name, row.seat_kind);
      const key = summary
        ? `${row.side}|${row.seat_name}|${row.rank ?? ""}|${row.buy_amount ?? ""}|${row.sell_amount ?? ""}`
        : `${row.side}|${row.seat_name}`;
      const prev = seatMap.get(key);
      if (!prev) {
        seatMap.set(key, row);
      } else if (primaryReason && row.reason_raw === primaryReason && prev.reason_raw !== primaryReason) {
        seatMap.set(key, row);
      }
    }

    const buy: SeatRow[] = [];
    const sell: SeatRow[] = [];
    for (const row of seatMap.values()) {
      const buyAmt = row.buy_amount;
      const sellAmt = row.sell_amount;
      const net =
        row.net_amount !== null
          ? row.net_amount
          : buyAmt !== null || sellAmt !== null
            ? (buyAmt ?? 0) - (sellAmt ?? 0)
            : null;
      const out: SeatRow = {
        seat_id: seatId(row.seat_name),
        seat_name: row.seat_name,
        short_name: shortSeatName(row.seat_name),
        seat_kind: row.seat_kind,
        side: row.side === "SELL" ? "SELL" : "BUY",
        rank: row.rank,
        buy_amount: buyAmt,
        sell_amount: sellAmt,
        net_amount: net,
        buy_ratio: row.buy_ratio,
        sell_ratio: row.sell_ratio,
        reason_raw: row.reason_raw,
      };
      (out.side === "BUY" ? buy : sell).push(out);
    }
    buy.sort(compareSeatRows);
    sell.sort(compareSeatRows);

    notes.push(
      "同一 (side, seat_name) 因多条上榜原因出现的重复席位行已去重（普通营业部保留主原因对应行，机构专用等汇总通道保留不同 rank 的行）；机构专用 / 沪股通专用 / 深股通专用为源端汇总标签，不是单个营业部。",
      "金额单位为元；d1_chg / d2_chg / d5_chg / d10_chg 为东财“上榜后 N 日涨跌幅”，缺失保持 null 不补 0。",
      "仅展示已发生的公开龙虎榜数据，不构成投资建议。",
    );

    const name = primary?.name || sortedEvents[0]?.name || rawSeats[0]?.name || null;

    return {
      date,
      code,
      name,
      events: sortedEvents.map(reasonView),
      institution: instRow ? institutionView(instRow) : null,
      seats: { buy, sell },
      notes,
      money_unit: MONEY_UNIT,
      generated_at: nowIso(),
    };
  }, signal);
}

// ---------------------------------------------------------------- 3) 席位列表

export interface LhbSeatListItem {
  id: string;
  name: string;
  short_name: string;
  kind: string;
  first_date: string | null;
  last_date: string | null;
  trade_days: number;
  event_count: number;
  buy_count: number;
  sell_count: number;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
}

export interface LhbSeatsResult {
  total: number;
  page: number;
  page_size: number;
  page_count: number;
  q: string;
  sort: SeatSort;
  order: "asc" | "desc";
  seats: LhbSeatListItem[];
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

function orderClauseForSeats(sort: SeatSort, order: "asc" | "desc"): string {
  const dir = order === "asc" ? "ASC" : "DESC";
  switch (sort) {
    case "name":
      return `d.seat_name ${dir}`;
    case "net_amount":
      return `net_amount ${dir}, event_count DESC, d.seat_name ASC`;
    case "buy_amount":
      return `buy_amount ${dir}, event_count DESC, d.seat_name ASC`;
    case "sell_amount":
      return `sell_amount ${dir}, event_count DESC, d.seat_name ASC`;
    case "last_date":
      return `last_date ${dir}, event_count DESC, d.seat_name ASC`;
    case "first_date":
      return `first_date ${dir}, event_count DESC, d.seat_name ASC`;
    case "activity":
    default:
      return `event_count ${dir}, trade_days ${dir}, d.seat_name ASC`;
  }
}

export async function getLhbSeats(
  params: { q: string; page: number; page_size: number; sort: SeatSort; order: "asc" | "desc" },
  signal?: AbortSignal,
): Promise<LhbSeatsResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const { q, sort, order } = params;
    const page = Math.max(1, Math.trunc(params.page));
    const pageSize = Math.min(100, Math.max(1, Math.trunc(params.page_size)));
    const whereParts: string[] = [];
    const whereParams: DuckParam[] = [];
    if (q) {
      whereParts.push("instr(lower(d.seat_name), lower(?)) > 0");
      whereParams.push(q);
    }
    const whereSql = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";
    const sql = `WITH ${SEAT_DAYS_CTES}
SELECT d.seat_name, k.seat_kind AS kind,
       MIN(d.trade_date) AS first_date, MAX(d.trade_date) AS last_date,
       COUNT(DISTINCT d.trade_date) AS trade_days,
       COUNT(*) AS event_count,
       SUM(CASE WHEN d.buy_amount > 0 THEN 1 ELSE 0 END) AS buy_count,
       SUM(CASE WHEN d.sell_amount > 0 THEN 1 ELSE 0 END) AS sell_count,
       SUM(d.buy_amount) AS buy_amount,
       SUM(d.sell_amount) AS sell_amount,
       SUM(d.buy_amount - d.sell_amount) AS net_amount,
       COUNT(*) OVER () AS total_count
  FROM seat_days d
  JOIN seat_kinds k USING (seat_name)
  ${whereSql}
 GROUP BY d.seat_name, k.seat_kind
 ORDER BY ${orderClauseForSeats(sort, order)}
 LIMIT ? OFFSET ?`;
    const rows = await query(sql, [...whereParams, pageSize, (page - 1) * pageSize], signal);
    let total = rows.length ? (intOrNull(rows[0]!.total_count) ?? 0) : 0;
    if (!rows.length && page > 1) {
      const countRow = await queryOne(
        `WITH ${SEAT_DAYS_CTES}
SELECT COUNT(*) AS total
  FROM (
    SELECT d.seat_name
      FROM seat_days d
      ${whereSql}
     GROUP BY d.seat_name
  ) t`,
        whereParams,
        signal,
      );
      total = intOrNull(countRow?.total) ?? 0;
    }
    const seats = rows.map((r): LhbSeatListItem => {
      const name = strOf(r.seat_name);
      return {
        id: seatId(name),
        name,
        short_name: shortSeatName(name),
        kind: normalizeSeatKind(r.kind),
        first_date: nonEmptyOrNull(r.first_date),
        last_date: nonEmptyOrNull(r.last_date),
        trade_days: intOrNull(r.trade_days) ?? 0,
        event_count: intOrNull(r.event_count) ?? 0,
        buy_count: intOrNull(r.buy_count) ?? 0,
        sell_count: intOrNull(r.sell_count) ?? 0,
        buy_amount: roundTo(numOrNull(r.buy_amount) ?? 0, 2),
        sell_amount: roundTo(numOrNull(r.sell_amount) ?? 0, 2),
        net_amount: roundTo(numOrNull(r.net_amount) ?? 0, 2),
      };
    });
    return {
      total,
      page,
      page_size: pageSize,
      page_count: Math.max(1, Math.ceil(total / pageSize)),
      q,
      sort,
      order,
      seats,
      notes: [
        "席位按 seat_name 归并；普通营业部同一 (交易日, 股票) 取买卖金额最大值（多条上榜原因不叠加），机构专用 / 沪股通专用 / 深股通专用以及非营业部类型按源端汇总标签去重后求和。",
        "activity 按去重股票-日数（event_count）降序排序；event_count 为去重股票-日数，trade_days 为去重交易日数，buy_count / sell_count 为对应方向金额 > 0 的股票-日数。",
        "金额单位为元；仅统计公开龙虎榜数据，不构成投资建议。",
      ],
      money_unit: MONEY_UNIT,
      generated_at: nowIso(),
    };
  }, signal);
}

// ---------------------------------------------------------------- 4) 席位详情

export interface Stat {
  avg: number | null;
  median: number | null;
  win_rate: number | null;
  sample: number;
  missing: number;
}

export interface LhbSeatDailyPoint {
  date: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  events: number;
}

export interface LhbSeatWeeklyPoint {
  week: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  trade_days: number;
  events: number;
}

export interface LhbSeatMonthlyPoint {
  month: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  trade_days: number;
  events: number;
}

/** `seat_days` 按 `trade_date` 聚合后的单日行;`week_start` 为该日所在自然周(周一起始)的周一。 */
export interface LhbSeatDayAggregateRow {
  date: string;
  week_start: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  events: number;
}

export interface LhbSeatSeries {
  daily: LhbSeatDailyPoint[];
  weekly: LhbSeatWeeklyPoint[];
  monthly: LhbSeatMonthlyPoint[];
}

interface SeatSeriesBucket {
  buy: number;
  sell: number;
  net: number;
  days: number;
  events: number;
}

function accumulateSeatSeriesBucket(
  map: Map<string, SeatSeriesBucket>,
  key: string,
  row: LhbSeatDayAggregateRow,
): void {
  const cur = map.get(key) ?? { buy: 0, sell: 0, net: 0, days: 0, events: 0 };
  cur.buy += row.buy_amount;
  cur.sell += row.sell_amount;
  cur.net += row.net_amount;
  cur.days += 1;
  cur.events += row.events;
  map.set(key, cur);
}

/**
 * 由 `seat_days` 按交易日聚合后的行生成 daily / weekly / monthly 序列(同口径)。
 * - daily 按日期升序;
 * - weekly 按自然周(周一起始,`week` 为周一 YYYY-MM-DD)升序;
 * - monthly 按自然月(YYYY-MM)升序;
 * 金额 round 2 位;events 为该周期内股票-日行数,trade_days 为去重交易日数。
 */
export function aggregateSeatDayRows(rows: readonly LhbSeatDayAggregateRow[]): LhbSeatSeries {
  const sorted = [...rows].sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
  const daily = sorted.map((r) => ({
    date: r.date,
    buy_amount: roundTo(r.buy_amount, 2),
    sell_amount: roundTo(r.sell_amount, 2),
    net_amount: roundTo(r.net_amount, 2),
    events: r.events,
  }));
  const weeklyMap = new Map<string, SeatSeriesBucket>();
  const monthlyMap = new Map<string, SeatSeriesBucket>();
  for (const r of sorted) {
    accumulateSeatSeriesBucket(weeklyMap, r.week_start, r);
    accumulateSeatSeriesBucket(monthlyMap, r.date.slice(0, 7), r);
  }
  const weekly = [...weeklyMap.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
    .map(([week, v]) => ({
      week,
      buy_amount: roundTo(v.buy, 2),
      sell_amount: roundTo(v.sell, 2),
      net_amount: roundTo(v.net, 2),
      trade_days: v.days,
      events: v.events,
    }));
  const monthly = [...monthlyMap.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
    .map(([month, v]) => ({
      month,
      buy_amount: roundTo(v.buy, 2),
      sell_amount: roundTo(v.sell, 2),
      net_amount: roundTo(v.net, 2),
      trade_days: v.days,
      events: v.events,
    }));
  return { daily, weekly, monthly };
}

export interface LhbSeatDetailResult {
  seat: SeatRef;
  summary: {
    first_date: string | null;
    last_date: string | null;
    trade_days: number;
    event_count: number;
    stock_count: number;
    buy_count: number;
    sell_count: number;
    buy_amount: number;
    sell_amount: number;
    net_amount: number;
    active_months: number;
  };
  style: {
    board_types: Array<{ label: string; count: number; share: number }>;
    avg_pct_chg: number | null;
    avg_turnover: number | null;
    avg_float_market_cap: number | null;
    avg_buy_amount: number | null;
    avg_net_amount: number | null;
    labels: Array<{ key: string; label: string; value: string }>;
    /** 席位风格:买入板位偏好(依赖日线 daily;缺失时 available=false) */
    buy_style: LhbSeatStyleAnalysis["buy_style"];
    /** 席位风格:卖出节奏与可观察持有天数 */
    sell_style: LhbSeatStyleAnalysis["sell_style"];
    /** 席位风格:按半年阶段 */
    periods: LhbSeatStyleAnalysis["periods"];
    /** 席位风格:近两个半年 vs 更早历史的主导板位变化 */
    drift: LhbSeatStyleAnalysis["drift"];
    /** 席位风格:自适应分段粒度 */
    period_granularity: LhbSeatStyleAnalysis["period_granularity"];
    /** 席位风格:买入样本覆盖月数 */
    period_span_months: LhbSeatStyleAnalysis["period_span_months"];
  };
  premium: { d1: Stat; d2: Stat; d5: Stat; d10: Stat; note: string };
  daily: LhbSeatDailyPoint[];
  weekly: LhbSeatWeeklyPoint[];
  monthly: LhbSeatMonthlyPoint[];
  top_stocks: Array<{
    code: string;
    name: string;
    buy_count: number;
    sell_count: number;
    total_buy: number;
    total_sell: number;
    net_amount: number;
    first_date: string;
    last_date: string;
    repeat_buy: boolean;
  }>;
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

function statFromRow(row: DuckRow | undefined, prefix: "d1" | "d2" | "d5" | "d10"): Stat {
  const total = intOrNull(row?.total) ?? 0;
  const sample = intOrNull(row?.[`${prefix}_n`]) ?? 0;
  const avg = numOrNull(row?.[`${prefix}_avg`]);
  const med = numOrNull(row?.[`${prefix}_med`]);
  const win = intOrNull(row?.[`${prefix}_win`]) ?? 0;
  return {
    avg: sample > 0 && avg !== null ? roundRatio(avg) : null,
    median: sample > 0 && med !== null ? roundRatio(med) : null,
    win_rate: sample > 0 ? roundTo(win / sample, 4) : null,
    sample,
    missing: Math.max(0, total - sample),
  };
}

function signedPctText(v: number | null): string {
  if (v === null) return "暂无";
  const r = roundTo(v, 2);
  return `${r > 0 ? "+" : ""}${r}%`;
}

function sharePctText(share: number): string {
  return `${roundTo(share * 100, 1)}%`;
}

export async function getLhbSeat(seatInput: string, signal?: AbortSignal): Promise<LhbSeatDetailResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const seat = await resolveSeatInner(seatInput, signal);
    const name = seat.name;

    const summaryRow = await queryOne(
      `WITH ${SEAT_DAYS_CTES}
SELECT COUNT(*) AS event_count,
       COUNT(DISTINCT trade_date) AS trade_days,
       COUNT(DISTINCT code) AS stock_count,
       MIN(trade_date) AS first_date,
       MAX(trade_date) AS last_date,
       SUM(CASE WHEN buy_amount > 0 THEN 1 ELSE 0 END) AS buy_count,
       SUM(CASE WHEN sell_amount > 0 THEN 1 ELSE 0 END) AS sell_count,
       SUM(buy_amount) AS buy_amount,
       SUM(sell_amount) AS sell_amount,
       SUM(buy_amount - sell_amount) AS net_amount,
       COUNT(DISTINCT substr(trade_date, 1, 7)) AS active_months
  FROM seat_days
 WHERE seat_name = ?`,
      [name],
      signal,
    );

    const boardRows = await query(
      `WITH ${SEAT_DAYS_CTES}, ${PRIMARY_EVENT_CTES}
SELECT COALESCE(NULLIF(pe.board_type, ''), '未知') AS label, COUNT(*) AS n
  FROM seat_days d
  LEFT JOIN primary_ev pe ON pe.trade_date = d.trade_date AND pe.code = d.code
 WHERE d.seat_name = ?
 GROUP BY 1
 ORDER BY n DESC, label ASC`,
      [name],
      signal,
    );

    const styleRow = await queryOne(
      `WITH ${SEAT_DAYS_CTES}, ${PRIMARY_EVENT_CTES}
SELECT COUNT(*) AS total,
       AVG(pe.pct_chg) AS avg_pct_chg,
       AVG(pe.turnover_rate) AS avg_turnover,
       AVG(pe.float_market_cap) AS avg_float_market_cap,
       AVG(d.buy_amount) AS avg_buy_amount,
       AVG(d.buy_amount - d.sell_amount) AS avg_net_amount
  FROM seat_days d
  LEFT JOIN primary_ev pe ON pe.trade_date = d.trade_date AND pe.code = d.code
 WHERE d.seat_name = ?`,
      [name],
      signal,
    );

    const premiumRow = await queryOne(
      `WITH ${SEAT_DAYS_CTES}, ${PRIMARY_EVENT_CTES}
SELECT COUNT(*) AS total,
       COUNT(pe.d1_chg) AS d1_n, AVG(pe.d1_chg) AS d1_avg, median(pe.d1_chg) AS d1_med,
       COUNT(*) FILTER (WHERE pe.d1_chg > 0) AS d1_win,
       COUNT(pe.d2_chg) AS d2_n, AVG(pe.d2_chg) AS d2_avg, median(pe.d2_chg) AS d2_med,
       COUNT(*) FILTER (WHERE pe.d2_chg > 0) AS d2_win,
       COUNT(pe.d5_chg) AS d5_n, AVG(pe.d5_chg) AS d5_avg, median(pe.d5_chg) AS d5_med,
       COUNT(*) FILTER (WHERE pe.d5_chg > 0) AS d5_win,
       COUNT(pe.d10_chg) AS d10_n, AVG(pe.d10_chg) AS d10_avg, median(pe.d10_chg) AS d10_med,
       COUNT(*) FILTER (WHERE pe.d10_chg > 0) AS d10_win
  FROM seat_days d
  LEFT JOIN primary_ev pe ON pe.trade_date = d.trade_date AND pe.code = d.code
 WHERE d.seat_name = ? AND d.buy_amount > 0`,
      [name],
      signal,
    );

    const dayRows = await query(
      `WITH ${SEAT_DAYS_CTES}
SELECT trade_date AS date,
       strftime(date_trunc('week', CAST(trade_date AS DATE)), '%Y-%m-%d') AS week_start,
       SUM(buy_amount) AS buy_amount,
       SUM(sell_amount) AS sell_amount,
       SUM(buy_amount - sell_amount) AS net_amount,
       COUNT(*) AS events
  FROM seat_days
 WHERE seat_name = ?
 GROUP BY 1
 ORDER BY 1 ASC`,
      [name],
      signal,
    );

    const topRows = await query(
      `WITH ${SEAT_DAYS_CTES}, ${PRIMARY_EVENT_CTES}
SELECT d.code,
       COALESCE(arg_max(pe.name, d.trade_date), '') AS name,
       SUM(CASE WHEN d.buy_amount > 0 THEN 1 ELSE 0 END) AS buy_count,
       SUM(CASE WHEN d.sell_amount > 0 THEN 1 ELSE 0 END) AS sell_count,
       SUM(d.buy_amount) AS total_buy,
       SUM(d.sell_amount) AS total_sell,
       SUM(d.buy_amount - d.sell_amount) AS net_amount,
       MIN(d.trade_date) AS first_date,
       MAX(d.trade_date) AS last_date
  FROM seat_days d
  LEFT JOIN primary_ev pe ON pe.trade_date = d.trade_date AND pe.code = d.code
 WHERE d.seat_name = ?
 GROUP BY d.code
 ORDER BY buy_count DESC, net_amount DESC, d.code ASC
 LIMIT 30`,
      [name],
      signal,
    );

    const boardCounts = boardRows.map((r) => ({
      label: strOf(r.label) || "未知",
      count: intOrNull(r.n) ?? 0,
    }));
    const boardTotal = boardCounts.reduce((a, b) => a + b.count, 0);
    const boardTypes = boardCounts.map((b) => ({
      label: b.label,
      count: b.count,
      share: boardTotal > 0 ? roundTo(b.count / boardTotal, 4) : 0,
    }));

    // 席位风格:需要日线 daily(连板/触板/涨跌幅)与交易日历;缺失时降级为空分析并在 note 说明
    const hasDaily = await hasTableSafe("daily", signal);
    let styleRows: SeatStyleRow[] = [];
    if (hasDaily) {
      const hasCalendar = await hasTableSafe("trading_calendar", signal);
      const calSql = hasCalendar
        ? "SELECT CAST(trade_date AS VARCHAR) AS d, seq FROM trading_calendar"
        : "SELECT d, ROW_NUMBER() OVER (ORDER BY d) AS seq FROM (SELECT DISTINCT CAST(trade_date AS VARCHAR) AS d FROM daily) t";
      const rawStyleRows = await query(
        `WITH ${SEAT_DAYS_CTES},
raw_side AS (
  SELECT trade_date, code, seat_name,
         MAX(CASE WHEN UPPER(COALESCE(side, '')) = 'BUY' THEN 1 ELSE 0 END) AS has_buy_side,
         MAX(CASE WHEN UPPER(COALESCE(side, '')) = 'SELL' THEN 1 ELSE 0 END) AS has_sell_side,
         MAX(CASE WHEN COALESCE(reason_raw, '') <> ''
                       AND regexp_matches(COALESCE(reason_raw, ''), '${SINGLE_DAY_PATTERN_SQL}')
                       AND COALESCE(reason_raw, '') NOT LIKE '%连续%'
                       AND COALESCE(reason_raw, '') NOT LIKE '%严重异常%'
                       AND COALESCE(reason_raw, '') NOT LIKE '%累计%'
                  THEN 1 ELSE 0 END) AS has_single_day
  FROM lhb_seats
  WHERE seat_name = ?
  GROUP BY trade_date, code, seat_name
),
cal AS (${calSql}),
cal_prev AS (SELECT d, LAG(d) OVER (ORDER BY seq) AS prev_d, seq FROM cal),
lu_only AS (
  SELECT d.code, CAST(d.trade_date AS VARCHAR) AS d, c.seq
  FROM daily d
  JOIN cal c ON c.d = CAST(d.trade_date AS VARCHAR)
  WHERE d.limit_up_flag = 1
),
lu_lag AS (
  SELECT code, d, seq, LAG(seq) OVER (PARTITION BY code ORDER BY seq) AS prev_seq FROM lu_only
),
lu_grp AS (
  SELECT code, d, seq, prev_seq,
         SUM(CASE WHEN prev_seq IS NOT NULL AND seq - prev_seq = 1 THEN 0 ELSE 1 END)
             OVER (PARTITION BY code ORDER BY seq) AS run_id
  FROM lu_lag
),
lu_boards AS (
  SELECT code, d, boards,
         CASE WHEN boards = 1 AND prev_seq IS NOT NULL THEN seq - prev_seq ELSE NULL END AS prev_lu_gap
  FROM (
    SELECT code, d, seq, prev_seq,
           ROW_NUMBER() OVER (PARTITION BY code, run_id ORDER BY seq) AS boards
    FROM lu_grp
  ) t
),
day_max AS (SELECT d, MAX(boards) AS max_boards FROM lu_boards GROUP BY d)
SELECT sd.trade_date, sd.code, sd.buy_amount, sd.sell_amount,
       c.seq,
       COALESCE(rs.has_buy_side, 0) AS has_buy_side,
       COALESCE(rs.has_sell_side, 0) AS has_sell_side,
       CASE WHEN x.code IS NOT NULL AND c.seq IS NOT NULL THEN TRUE ELSE FALSE END AS has_daily,
       x.pct_chg, x.pre_close, x.open, x.high, x.low,
       x.limit_up_price, x.limit_down_price, x.limit_up_flag, x.limit_down_flag,
       x.board_type, CAST(x.list_date AS VARCHAR) AS list_date, COALESCE(x.is_st, 0) AS is_st,
       COALESCE(b.boards, 0) AS boards, b.prev_lu_gap,
       COALESCE(m.max_boards, 0) AS max_boards,
       pd.pct_chg AS prev_pct_chg, pd.high AS prev_high,
       pd.limit_up_price AS prev_limit_up_price,
       COALESCE(pd.limit_up_flag, 0) AS prev_limit_up_flag
  FROM seat_days sd
  JOIN raw_side rs ON rs.trade_date = sd.trade_date AND rs.code = sd.code AND rs.seat_name = sd.seat_name
  LEFT JOIN cal c ON c.d = sd.trade_date
  LEFT JOIN cal_prev cp ON cp.d = sd.trade_date
  LEFT JOIN daily x ON CAST(x.trade_date AS VARCHAR) = sd.trade_date AND x.code = sd.code
  LEFT JOIN daily pd ON CAST(pd.trade_date AS VARCHAR) = cp.prev_d AND pd.code = sd.code
  LEFT JOIN lu_boards b ON b.code = sd.code AND b.d = sd.trade_date
  LEFT JOIN day_max m ON m.d = sd.trade_date
 WHERE sd.seat_name = ? AND rs.has_single_day = 1
 ORDER BY sd.trade_date ASC, sd.code ASC`,
        [name, name],
        signal,
      );
      styleRows = rawStyleRows.map((r) => ({
        trade_date: strOf(r.trade_date),
        code: strOf(r.code),
        buy_amount: numOrNull(r.buy_amount) ?? 0,
        sell_amount: numOrNull(r.sell_amount) ?? 0,
        seq: intOrNull(r.seq) ?? 0,
        has_buy_side: r.has_buy_side === true || Number(r.has_buy_side) === 1,
        has_sell_side: r.has_sell_side === true || Number(r.has_sell_side) === 1,
        has_daily: r.has_daily === true || Number(r.has_daily) === 1,
        pct_chg: numOrNull(r.pct_chg),
        pre_close: numOrNull(r.pre_close),
        open: numOrNull(r.open),
        high: numOrNull(r.high),
        low: numOrNull(r.low),
        limit_up_price: numOrNull(r.limit_up_price),
        limit_down_price: numOrNull(r.limit_down_price),
        limit_up_flag: intOrNull(r.limit_up_flag) ?? 0,
        limit_down_flag: intOrNull(r.limit_down_flag) ?? 0,
        board_type: textOrNull(r.board_type),
        list_date: textOrNull(r.list_date),
        is_st: intOrNull(r.is_st) ?? 0,
        boards: intOrNull(r.boards) ?? 0,
        max_boards: intOrNull(r.max_boards) ?? 0,
        prev_lu_gap: intOrNull(r.prev_lu_gap),
        prev_pct_chg: numOrNull(r.prev_pct_chg),
        prev_high: numOrNull(r.prev_high),
        prev_limit_up_price: numOrNull(r.prev_limit_up_price),
        prev_limit_up_flag: intOrNull(r.prev_limit_up_flag) ?? 0,
      })).filter((r) => r.seq > 0);
    }
    const styleAnalysis = buildSeatStyleAnalysis(styleRows, {
      seatName: name,
      summarySeat: isSummarySeat(seat.name, seat.kind),
      dailyAvailable: hasDaily,
    });

    const style = {
      board_types: boardTypes,
      avg_pct_chg: roundRatio(numOrNull(styleRow?.avg_pct_chg)),
      avg_turnover: roundRatio(numOrNull(styleRow?.avg_turnover)),
      avg_float_market_cap: roundMoney(numOrNull(styleRow?.avg_float_market_cap)),
      avg_buy_amount: roundMoney(numOrNull(styleRow?.avg_buy_amount)),
      avg_net_amount: roundMoney(numOrNull(styleRow?.avg_net_amount)),
      labels: [] as Array<{ key: string; label: string; value: string }>,
      buy_style: styleAnalysis.buy_style,
      sell_style: styleAnalysis.sell_style,
      periods: styleAnalysis.periods,
      drift: styleAnalysis.drift,
      period_granularity: styleAnalysis.period_granularity,
      period_span_months: styleAnalysis.period_span_months,
    };

    const firstDate = nonEmptyOrNull(summaryRow?.first_date);
    const lastDate = nonEmptyOrNull(summaryRow?.last_date);
    const topBoard = boardTypes[0];
    style.labels = [
      {
        key: "main_board",
        label: "主要板块",
        value: topBoard ? `${topBoard.label}（${sharePctText(topBoard.share)}）` : "暂无",
      },
      { key: "avg_pct_chg", label: "上榜时平均涨跌幅", value: signedPctText(style.avg_pct_chg) },
      {
        key: "active_span",
        label: "活跃区间",
        value: firstDate && lastDate ? `${firstDate} 至 ${lastDate}` : "暂无",
      },
    ];

    const premium = {
      d1: statFromRow(premiumRow, "d1"),
      d2: statFromRow(premiumRow, "d2"),
      d5: statFromRow(premiumRow, "d5"),
      d10: statFromRow(premiumRow, "d10"),
      note:
        "赚钱效应按该席位 buy_amount > 0 的股票-日匹配主事件的 d1/d2/d5/d10_chg（东财“上榜后 N 日涨跌幅”，复权口径、百分比）；缺失保持 null 不补 0，sample 为非空数量、missing 为缺失数量，sample=0 时 avg/median/win_rate 为 null。仅统计公开数据，不构成投资建议。",
    };

    const { daily, weekly, monthly } = aggregateSeatDayRows(
      dayRows.map((r) => ({
        date: strOf(r.date),
        week_start: strOf(r.week_start),
        buy_amount: numOrNull(r.buy_amount) ?? 0,
        sell_amount: numOrNull(r.sell_amount) ?? 0,
        net_amount: numOrNull(r.net_amount) ?? 0,
        events: intOrNull(r.events) ?? 0,
      })),
    );

    const topStocks = topRows.map((r) => {
      const buyCount = intOrNull(r.buy_count) ?? 0;
      return {
        code: strOf(r.code),
        name: strOf(r.name),
        buy_count: buyCount,
        sell_count: intOrNull(r.sell_count) ?? 0,
        total_buy: roundTo(numOrNull(r.total_buy) ?? 0, 2),
        total_sell: roundTo(numOrNull(r.total_sell) ?? 0, 2),
        net_amount: roundTo(numOrNull(r.net_amount) ?? 0, 2),
        first_date: strOf(r.first_date),
        last_date: strOf(r.last_date),
        repeat_buy: buyCount >= 2,
      };
    });

    const notes = [
      "席位按 seat_name 归并；普通营业部同一 (交易日, 股票) 去重取买卖金额最大值（不叠加多条上榜原因），机构专用 / 沪股通专用 / 深股通专用等汇总通道按源端汇总标签去重后求和（非单个营业部）。",
      "daily / weekly / monthly 均为同一席位去重口径；weekly 按自然周（周一起始）汇总，monthly 按自然月汇总。",
      "赚钱效应按该席位 buy_amount > 0 的股票-日匹配主事件 d1_chg/d2_chg/d5_chg/d10_chg（东财“上榜后 N 日涨跌幅”，复权口径、百分比）；缺失保持 null 不补 0，sample/missing 分别计数，样本为 0 时 avg/median/win_rate 为 null。",
      "金额单位为元；均值与比例四舍五入（金额 2 位、百分比/比率 4 位）。仅统计公开龙虎榜数据，不构成投资建议。",
    ];
    if (isSummarySeat(seat.name, seat.kind)) {
      notes.push("该席位是源端汇总通道/标签（如机构专用、沪深股通专用等），不是单个营业部，不代表单一席位行为。");
    }
    notes.push(
      hasDaily
        ? "席位风格只使用单日榜记录（连续三日累计榜为区间金额，未计入风格样本）；买入事件=进入买入榜且净买入，卖出事件=进入卖出榜且净卖出；买入手法与涨停板型按日线 daily + trading_calendar 推导（首板/反包/一进二/高标/炸板/半路/低吸/深水等，日线不能还原真实成交时点）；卖出节奏只统计买入后同一股票再次进入卖出榜，未上榜卖出不可见；分段粒度按数据跨度与样本密度自适应；北交所等无日线记录未计入；仅描述历史，不构成投资建议。"
        : "历史库缺少 daily 日线表，席位风格的买入手法与卖出节奏未计算。",
    );

    return {
      seat,
      summary: {
        first_date: firstDate,
        last_date: lastDate,
        trade_days: intOrNull(summaryRow?.trade_days) ?? 0,
        event_count: intOrNull(summaryRow?.event_count) ?? 0,
        stock_count: intOrNull(summaryRow?.stock_count) ?? 0,
        buy_count: intOrNull(summaryRow?.buy_count) ?? 0,
        sell_count: intOrNull(summaryRow?.sell_count) ?? 0,
        buy_amount: roundTo(numOrNull(summaryRow?.buy_amount) ?? 0, 2),
        sell_amount: roundTo(numOrNull(summaryRow?.sell_amount) ?? 0, 2),
        net_amount: roundTo(numOrNull(summaryRow?.net_amount) ?? 0, 2),
        active_months: intOrNull(summaryRow?.active_months) ?? 0,
      },
      style,
      premium,
      daily,
      weekly,
      monthly,
      top_stocks: topStocks,
      notes,
      money_unit: MONEY_UNIT,
      generated_at: nowIso(),
    };
  }, signal);
}

// ---------------------------------------------------------------- 5) 席位交易明细

export interface SeatTrade {
  date: string;
  code: string;
  name: string;
  board_type: string | null;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  side: "buy" | "sell" | "both";
  reasons: string[];
  primary_reason: string | null;
  pct_chg: number | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
}

export interface LhbSeatTradesResult {
  seat: SeatRef;
  total: number;
  page: number;
  page_size: number;
  page_count: number;
  from: string | null;
  to: string | null;
  side: "all" | "buy" | "sell";
  trades: SeatTrade[];
  money_unit: "yuan";
  generated_at: string;
}

function groupEventRows(rows: DuckRow[]): Map<string, LhbEventRow[]> {
  const map = new Map<string, LhbEventRow[]>();
  for (const row of rows) {
    const ev = eventFromRow(row);
    const key = `${ev.trade_date}|${ev.code}`;
    const list = map.get(key) ?? [];
    list.push(ev);
    map.set(key, list);
  }
  return map;
}

async function loadEventsForPairs(
  pairs: ReadonlyArray<{ date: string; code: string }>,
  signal?: AbortSignal,
): Promise<Map<string, LhbEventRow[]>> {
  if (!pairs.length) return new Map();
  const conds: string[] = [];
  const params: DuckParam[] = [];
  for (const p of pairs) {
    conds.push("(trade_date = ? AND code = ?)");
    params.push(p.date, p.code);
  }
  const rows = await query(
    `SELECT ${EVENT_COLUMNS} FROM lhb_events WHERE ${conds.join(" OR ")}`,
    params,
    signal,
  );
  return groupEventRows(rows);
}

async function loadEventsForDate(date: string, signal?: AbortSignal): Promise<Map<string, LhbEventRow[]>> {
  const rows = await query(
    `SELECT ${EVENT_COLUMNS} FROM lhb_events WHERE trade_date = ? ORDER BY code ASC, COALESCE(trade_id, '') ASC`,
    [date],
    signal,
  );
  return groupEventRows(rows);
}

function tradeFromSeatDay(
  date: string,
  code: string,
  buyAmount: number,
  sellAmount: number,
  events: readonly LhbEventRow[] | undefined,
): SeatTrade {
  const sorted = sortEventsPrimaryFirst(events ?? []);
  const primary = sorted[0] ?? null;
  const reasons: string[] = [];
  for (const ev of sorted) {
    if (ev.reason_raw && !reasons.includes(ev.reason_raw)) reasons.push(ev.reason_raw);
  }
  const buy = roundTo(buyAmount, 2);
  const sell = roundTo(sellAmount, 2);
  const side: SeatTrade["side"] = buy > 0 && sell > 0 ? "both" : sell > 0 ? "sell" : "buy";
  return {
    date,
    code,
    name: primary?.name ?? "",
    board_type: primary?.board_type ?? null,
    buy_amount: buy,
    sell_amount: sell,
    net_amount: roundTo(buy - sell, 2),
    side,
    reasons,
    primary_reason: primary ? nonEmptyOrNull(primary.reason_raw) : null,
    pct_chg: primary?.pct_chg ?? null,
    d1_chg: primary?.d1_chg ?? null,
    d2_chg: primary?.d2_chg ?? null,
    d5_chg: primary?.d5_chg ?? null,
    d10_chg: primary?.d10_chg ?? null,
  };
}

export async function getLhbSeatTrades(
  params: {
    seat: string;
    from: string | null;
    to: string | null;
    side: "all" | "buy" | "sell";
    page: number;
    page_size: number;
  },
  signal?: AbortSignal,
): Promise<LhbSeatTradesResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const seat = await resolveSeatInner(params.seat, signal);
    const page = Math.max(1, Math.trunc(params.page));
    const pageSize = Math.min(100, Math.max(1, Math.trunc(params.page_size)));
    const whereParts = ["seat_name = ?"];
    const whereParams: DuckParam[] = [seat.name];
    if (params.from) {
      whereParts.push("trade_date >= ?");
      whereParams.push(params.from);
    }
    if (params.to) {
      whereParts.push("trade_date <= ?");
      whereParams.push(params.to);
    }
    if (params.side === "buy") whereParts.push("buy_amount > 0");
    else if (params.side === "sell") whereParts.push("sell_amount > 0");
    const whereSql = `WHERE ${whereParts.join(" AND ")}`;

    const countRow = await queryOne(
      `WITH ${SEAT_DAYS_CTES}
SELECT COUNT(*) AS total FROM seat_days ${whereSql}`,
      whereParams,
      signal,
    );
    const total = intOrNull(countRow?.total) ?? 0;

    const rows = await query(
      `WITH ${SEAT_DAYS_CTES}
SELECT trade_date, code, buy_amount, sell_amount
  FROM seat_days
 ${whereSql}
 ORDER BY trade_date DESC, code ASC
 LIMIT ? OFFSET ?`,
      [...whereParams, pageSize, (page - 1) * pageSize],
      signal,
    );

    const pairs = rows.map((r) => ({ date: strOf(r.trade_date), code: strOf(r.code) }));
    const eventsMap = await loadEventsForPairs(pairs, signal);
    const trades = rows.map((r) => {
      const date = strOf(r.trade_date);
      const code = strOf(r.code);
      return tradeFromSeatDay(
        date,
        code,
        numOrNull(r.buy_amount) ?? 0,
        numOrNull(r.sell_amount) ?? 0,
        eventsMap.get(`${date}|${code}`),
      );
    });

    return {
      seat,
      total,
      page,
      page_size: pageSize,
      page_count: Math.max(1, Math.ceil(total / pageSize)),
      from: params.from,
      to: params.to,
      side: params.side,
      trades,
      money_unit: MONEY_UNIT,
      generated_at: nowIso(),
    };
  }, signal);
}

// ---------------------------------------------------------------- 6) 席位联动

export interface RelatedSeat {
  seat: SeatRef;
  count: number;
  common_stocks: number;
  last_date: string;
  avg_lag_days: number | null;
  max_lag_days: number | null;
  examples: Array<{ date: string; code: string; name: string; other_date: string; lag_days: number }>;
}

export interface LhbSeatRelationsResult {
  seat: SeatRef;
  window: number;
  same_day: RelatedSeat[];
  follows: RelatedSeat[];
  leads: RelatedSeat[];
  notes: string[];
  generated_at: string;
}

export async function getLhbSeatRelations(
  seatInput: string,
  limitInput: number,
  windowInput: number,
  signal?: AbortSignal,
): Promise<LhbSeatRelationsResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const seat = await resolveSeatInner(seatInput, signal);
    const limit = Math.min(30, Math.max(1, Math.trunc(limitInput)));
    const window = normalizeLhbWindow(windowInput);
    const notes = [
      `same_day = 同一交易日与目标席位都买入同一股票（lag=0）；follows = 目标席位在 T 日买入、其他营业部席位在随后的 1..${window} 个交易日内买入同一股票；leads = 其他营业部席位在 T-k（1<=k<=${window}）个交易日内买入同一股票、目标席位在 T 日买入。`,
      "交易日序列取 lhb_events 中实际出现的交易日；仅统计普通营业部席位（排除机构专用 / 沪股通专用 / 深股通专用以及非营业部类型），按去重后的 (date, code, other_date) 联动对数量降序、共同股票数降序、席位名升序。last_date 为联动中较晚的日期；avg_lag_days / max_lag_days 为 lag_days（交易日间隔）的均值（保留 2 位）与最大值，无数据时为 null。",
      "examples 中 date 为目标席位买入日、other_date 为另一席位买入日（follows 的 other_date 晚于 date、leads 的 other_date 早于 date、same_day 两者相同），lag_days 为两者相差的交易日数；按 date 降序最多 3 条示例。仅描述已发生的公开龙虎榜数据，不构成投资建议。",
    ];
    if (isSummarySeat(seat.name, seat.kind)) {
      return {
        seat,
        window,
        same_day: [],
        follows: [],
        leads: [],
        notes: [
          "机构专用 / 沪股通专用 / 深股通专用等汇总通道不参与席位联动统计（不是单个营业部）。",
          ...notes,
        ],
        generated_at: nowIso(),
      };
    }

    const rows = await query(
      `WITH ${SEAT_DAYS_CTES},
days AS (
  SELECT trade_date,
         CAST(ROW_NUMBER() OVER (ORDER BY trade_date) AS BIGINT) AS day_idx
  FROM (SELECT DISTINCT trade_date FROM lhb_events)
),
target AS (
  SELECT o.trade_date, o.code, d.day_idx
  FROM ordinary o
  JOIN days d ON d.trade_date = o.trade_date
  WHERE o.seat_name = ? AND o.buy_amount > 0
),
target_codes AS (
  SELECT DISTINCT code FROM target
),
peer_buys AS (
  SELECT o.trade_date, o.code, o.seat_name, d.day_idx
  FROM ordinary o
  JOIN days d ON d.trade_date = o.trade_date
  JOIN target_codes tc ON tc.code = o.code
  WHERE o.buy_amount > 0 AND o.seat_name <> ?
),
rel AS (
  SELECT DISTINCT
    CASE WHEN b.day_idx = t.day_idx THEN 'same_day'
         WHEN b.day_idx > t.day_idx THEN 'follows'
         ELSE 'leads' END AS kind,
    b.seat_name AS peer,
    t.trade_date AS date,
    t.code AS code,
    b.trade_date AS other_date,
    CAST(ABS(b.day_idx - t.day_idx) AS BIGINT) AS lag_days
  FROM target t
  JOIN peer_buys b
    ON b.code = t.code
   AND b.day_idx >= t.day_idx - CAST(? AS BIGINT)
   AND b.day_idx <= t.day_idx + CAST(? AS BIGINT)
),
peer_rank AS (
  SELECT kind, peer,
         COUNT(*) AS cnt,
         COUNT(DISTINCT code) AS common_stocks,
         MAX(CASE WHEN date >= other_date THEN date ELSE other_date END) AS last_date,
         AVG(lag_days) AS avg_lag_days,
         MAX(lag_days) AS max_lag_days,
         ROW_NUMBER() OVER (PARTITION BY kind ORDER BY COUNT(*) DESC, COUNT(DISTINCT code) DESC, peer ASC) AS rn
  FROM rel
  GROUP BY kind, peer
),
top_peers AS (SELECT * FROM peer_rank WHERE rn <= ?),
rel_examples AS (
  SELECT r.kind, r.peer, r.date, r.code, r.other_date, r.lag_days,
         ROW_NUMBER() OVER (PARTITION BY r.kind, r.peer ORDER BY r.date DESC, r.code ASC, r.other_date DESC) AS ern
  FROM rel r
  JOIN top_peers p ON p.kind = r.kind AND p.peer = r.peer
),
event_names AS (
  SELECT trade_date, code, MAX(name) AS name FROM lhb_events GROUP BY 1, 2
)
SELECT p.kind, p.peer, p.cnt, p.common_stocks, p.last_date,
       p.avg_lag_days, p.max_lag_days,
       e.date, e.code, e.other_date, e.lag_days, n.name
  FROM top_peers p
  LEFT JOIN rel_examples e ON e.kind = p.kind AND e.peer = p.peer AND e.ern <= 3
  LEFT JOIN event_names n ON n.trade_date = e.date AND n.code = e.code
 ORDER BY p.kind ASC, p.cnt DESC, p.common_stocks DESC, p.peer ASC, e.date DESC, e.code ASC`,
      [seat.name, seat.name, window, window, limit],
      signal,
    );

    const groups = new Map<string, RelatedSeat>();
    for (const row of rows) {
      const kind = strOf(row.kind);
      const peer = strOf(row.peer);
      const key = `${kind}|${peer}`;
      let item = groups.get(key);
      if (!item) {
        const avgLag = numOrNull(row.avg_lag_days);
        item = {
          seat: seatRefOf(peer, "营业部"),
          count: intOrNull(row.cnt) ?? 0,
          common_stocks: intOrNull(row.common_stocks) ?? 0,
          last_date: strOf(row.last_date),
          avg_lag_days: avgLag === null ? null : roundTo(avgLag, 2),
          max_lag_days: intOrNull(row.max_lag_days),
          examples: [],
        };
        groups.set(key, item);
      }
      const date = nonEmptyOrNull(row.date);
      if (date && item.examples.length < 3) {
        item.examples.push({
          date,
          code: strOf(row.code),
          name: strOf(row.name),
          other_date: strOf(row.other_date),
          lag_days: intOrNull(row.lag_days) ?? 0,
        });
      }
    }

    const pick = (kind: string): RelatedSeat[] =>
      [...groups.entries()]
        .filter(([key]) => key.startsWith(`${kind}|`))
        .map(([, v]) => v)
        .sort((a, b) => {
          if (a.count !== b.count) return b.count - a.count;
          if (a.common_stocks !== b.common_stocks) return b.common_stocks - a.common_stocks;
          return a.seat.name < b.seat.name ? -1 : a.seat.name > b.seat.name ? 1 : 0;
        });

    return {
      seat,
      window,
      same_day: pick("same_day"),
      follows: pick("follows"),
      leads: pick("leads"),
      notes,
      generated_at: nowIso(),
    };
  }, signal);
}

// ---------------------------------------------------------------- 7) 双席位对比

export interface PairStats {
  count: number;
  common_stocks: number;
  last_date: string | null;
  avg_lag_days: number | null;
  max_lag_days: number | null;
  examples: Array<{ date: string; code: string; name: string; lag_days: number; b_date?: string }>;
}

export interface SharedActivityItem {
  date: string;
  code: string;
  name: string;
  seat: "a" | "b";
  side: "buy" | "sell" | "both";
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  primary_reason: string | null;
}

export interface LhbPairResult {
  a: SeatRef;
  b: SeatRef;
  window: number;
  same_day: PairStats;
  a_to_b: PairStats;
  b_to_a: PairStats;
  common_stocks: Array<{
    code: string;
    name: string;
    a_buy_count: number;
    b_buy_count: number;
    last_date: string;
  }>;
  timeline: Array<{
    date: string;
    code: string;
    name: string;
    type: "same_day" | "a_to_b" | "b_to_a";
    lag_days: number;
    b_date?: string;
  }>;
  shared_activity: SharedActivityItem[];
  notes: string[];
  generated_at: string;
}

function emptyPairStats(): PairStats {
  return { count: 0, common_stocks: 0, last_date: null, avg_lag_days: null, max_lag_days: null, examples: [] };
}

export async function getLhbPair(
  aInput: string,
  bInput: string,
  windowInput: number,
  signal?: AbortSignal,
): Promise<LhbPairResult> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const a = await resolveSeatInner(aInput, signal);
    const b = await resolveSeatInner(bInput, signal);
    if (a.id === b.id) throw new ServiceError("bad_query", "对比的两个席位不能相同");
    const window = normalizeLhbWindow(windowInput);

    const notes = [
      `same_day = A、B 同一交易日都买入同一股票（lag_days=0）；a_to_b = A 在 T 日买入、B 在随后的 1..${window} 个交易日内买入同一股票；b_to_a = B 在 T 日买入、A 在随后的 1..${window} 个交易日内买入同一股票。`,
      "日期口径：date 为较早买入日、b_date 为较晚买入日（same_day 时省略 b_date；a_to_b 时 date 为 A 买入日、b_date 为 B 买入日；b_to_a 时 date 为 B 买入日、b_date 为 A 买入日）；lag_days 为两者相隔的交易日数；交易日序列取 lhb_events 中实际出现的交易日。last_date 为联动中较晚的日期，avg_lag_days / max_lag_days 为交易日间隔的均值（保留 2 位）与最大值，无数据时为 null。",
      "common_stocks 为两席位历史上都曾买入（buy_amount > 0）的股票，含各自买入次数与最近日期；timeline 为最近 30 条联动事件（按 date 降序）；shared_activity 为共同股票池内两席位近期活动（含卖出），只供复盘核对，不构成投资建议。仅统计普通营业部席位，仅描述公开龙虎榜数据，不构成投资建议。",
    ];

    if (isSummarySeat(a.name, a.kind) || isSummarySeat(b.name, b.kind)) {
      return {
        a,
        b,
        window,
        same_day: emptyPairStats(),
        a_to_b: emptyPairStats(),
        b_to_a: emptyPairStats(),
        common_stocks: [],
        timeline: [],
        shared_activity: [],
        notes: ["机构专用 / 沪股通专用 / 深股通专用等汇总通道不参与席位联动对比（不是单个营业部）。", ...notes],
        generated_at: nowIso(),
      };
    }

    const baseCtes = `WITH ${SEAT_DAYS_CTES},
days AS (
  SELECT trade_date,
         CAST(ROW_NUMBER() OVER (ORDER BY trade_date) AS BIGINT) AS day_idx
  FROM (SELECT DISTINCT trade_date FROM lhb_events)
),
a_buys AS (
  SELECT o.trade_date, o.code, d.day_idx
  FROM ordinary o
  JOIN days d ON d.trade_date = o.trade_date
  WHERE o.seat_name = ? AND o.buy_amount > 0
),
b_buys AS (
  SELECT o.trade_date, o.code, d.day_idx
  FROM ordinary o
  JOIN days d ON d.trade_date = o.trade_date
  WHERE o.seat_name = ? AND o.buy_amount > 0
),
rel_raw AS (
  SELECT 'same_day' AS kind, a.trade_date AS date, a.code AS code,
         CAST(NULL AS VARCHAR) AS b_date, CAST(0 AS BIGINT) AS lag_days
  FROM a_buys a
  JOIN b_buys b ON a.trade_date = b.trade_date AND a.code = b.code
  UNION ALL
  SELECT 'a_to_b', a.trade_date, a.code, b.trade_date, b.day_idx - a.day_idx
  FROM a_buys a
  JOIN b_buys b
    ON b.code = a.code
   AND b.day_idx > a.day_idx
   AND b.day_idx <= a.day_idx + CAST(? AS BIGINT)
  UNION ALL
  SELECT 'b_to_a', b.trade_date, b.code, a.trade_date, a.day_idx - b.day_idx
  FROM b_buys b
  JOIN a_buys a
    ON a.code = b.code
   AND a.day_idx > b.day_idx
   AND a.day_idx <= b.day_idx + CAST(? AS BIGINT)
),
rel AS (
  SELECT DISTINCT kind, date, code, b_date, lag_days FROM rel_raw
)`;

    const pairParams = [a.name, b.name, window, window];
    const statRows = await query(
      `${baseCtes}
SELECT kind, COUNT(*) AS cnt, COUNT(DISTINCT code) AS common_stocks,
       MAX(CASE WHEN b_date IS NOT NULL AND b_date > date THEN b_date ELSE date END) AS last_date,
       AVG(lag_days) AS avg_lag_days, MAX(lag_days) AS max_lag_days
  FROM rel GROUP BY kind`,
      pairParams,
      signal,
    );

    const exampleRows = await query(
      `${baseCtes},
event_names AS (
  SELECT trade_date, code, MAX(name) AS name FROM lhb_events GROUP BY 1, 2
),
ranked AS (
  SELECT r.kind, r.date, r.code, r.b_date, r.lag_days, n.name,
         ROW_NUMBER() OVER (PARTITION BY r.kind ORDER BY r.date DESC, r.code ASC, COALESCE(r.b_date, '') DESC) AS rn
  FROM rel r
  LEFT JOIN event_names n ON n.trade_date = r.date AND n.code = r.code
)
SELECT kind, date, code, b_date, lag_days, name FROM ranked WHERE rn <= 3
 ORDER BY kind ASC, date DESC, code ASC`,
      pairParams,
      signal,
    );

    const commonRows = await query(
      `WITH ${SEAT_DAYS_CTES},
buys AS (
  SELECT trade_date, code, seat_name FROM ordinary WHERE buy_amount > 0
),
a_stocks AS (
  SELECT code, COUNT(*) AS a_buy_count, MAX(trade_date) AS a_last
  FROM buys WHERE seat_name = ? GROUP BY code
),
b_stocks AS (
  SELECT code, COUNT(*) AS b_buy_count, MAX(trade_date) AS b_last
  FROM buys WHERE seat_name = ? GROUP BY code
),
code_names AS (
  SELECT code, arg_max(name, trade_date) AS name FROM lhb_events GROUP BY code
)
SELECT a.code, COALESCE(n.name, '') AS name, a.a_buy_count, b.b_buy_count,
       GREATEST(a.a_last, b.b_last) AS last_date
  FROM a_stocks a
  JOIN b_stocks b USING (code)
  LEFT JOIN code_names n ON n.code = a.code
 ORDER BY last_date DESC, a.code ASC`,
      [a.name, b.name],
      signal,
    );

    const timelineRows = await query(
      `${baseCtes},
event_names AS (
  SELECT trade_date, code, MAX(name) AS name FROM lhb_events GROUP BY 1, 2
)
SELECT r.kind AS type, r.date, r.code, r.b_date, r.lag_days, COALESCE(n.name, '') AS name
  FROM rel r
  LEFT JOIN event_names n ON n.trade_date = r.date AND n.code = r.code
 ORDER BY r.date DESC, r.code ASC, r.kind ASC, COALESCE(r.b_date, '') DESC
 LIMIT 30`,
      pairParams,
      signal,
    );

    const sharedRows = await query(
      `WITH ${SEAT_DAYS_CTES}, ${PRIMARY_EVENT_CTES},
common_codes AS (
  SELECT a.code
  FROM (SELECT DISTINCT code FROM ordinary WHERE seat_name = ? AND buy_amount > 0) a
  JOIN (SELECT DISTINCT code FROM ordinary WHERE seat_name = ? AND buy_amount > 0) b
    USING (code)
),
activity AS (
  SELECT d.trade_date, d.code, d.seat_name, d.buy_amount, d.sell_amount
  FROM seat_days d
  JOIN common_codes c ON c.code = d.code
  WHERE d.seat_name IN (?, ?)
),
src_names AS (
  SELECT trade_date, code, MAX(name) AS name
  FROM lhb_seats
  GROUP BY 1, 2
)
SELECT a.trade_date AS date, a.code,
       CASE WHEN a.seat_name = ? THEN 'a' ELSE 'b' END AS seat,
       a.buy_amount, a.sell_amount,
       pe.reason_raw AS primary_reason,
       COALESCE(NULLIF(pe.name, ''), NULLIF(sn.name, ''), '') AS name
  FROM activity a
  LEFT JOIN primary_ev pe ON pe.trade_date = a.trade_date AND pe.code = a.code
  LEFT JOIN src_names sn ON sn.trade_date = a.trade_date AND sn.code = a.code
 ORDER BY a.trade_date DESC, seat ASC, a.code ASC
 LIMIT 120`,
      [a.name, b.name, a.name, b.name, a.name],
      signal,
    );

    const stats = {
      same_day: emptyPairStats(),
      a_to_b: emptyPairStats(),
      b_to_a: emptyPairStats(),
    };
    for (const row of statRows) {
      const kind = strOf(row.kind) as keyof typeof stats;
      if (!(kind in stats)) continue;
      const avgLag = numOrNull(row.avg_lag_days);
      stats[kind].count = intOrNull(row.cnt) ?? 0;
      stats[kind].common_stocks = intOrNull(row.common_stocks) ?? 0;
      stats[kind].last_date = nonEmptyOrNull(row.last_date);
      stats[kind].avg_lag_days = avgLag === null ? null : roundTo(avgLag, 2);
      stats[kind].max_lag_days = intOrNull(row.max_lag_days);
    }
    for (const row of exampleRows) {
      const kind = strOf(row.kind) as keyof typeof stats;
      if (!(kind in stats)) continue;
      const bDate = nonEmptyOrNull(row.b_date);
      const ex: { date: string; code: string; name: string; lag_days: number; b_date?: string } = {
        date: strOf(row.date),
        code: strOf(row.code),
        name: strOf(row.name),
        lag_days: intOrNull(row.lag_days) ?? 0,
      };
      if (bDate) ex.b_date = bDate;
      stats[kind].examples.push(ex);
    }

    const commonStocks = commonRows.map((r) => ({
      code: strOf(r.code),
      name: strOf(r.name),
      a_buy_count: intOrNull(r.a_buy_count) ?? 0,
      b_buy_count: intOrNull(r.b_buy_count) ?? 0,
      last_date: strOf(r.last_date),
    }));

    const timeline = timelineRows.map((r) => {
      const type = strOf(r.type) as "same_day" | "a_to_b" | "b_to_a";
      const bDate = nonEmptyOrNull(r.b_date);
      const item: {
        date: string;
        code: string;
        name: string;
        type: "same_day" | "a_to_b" | "b_to_a";
        lag_days: number;
        b_date?: string;
      } = {
        date: strOf(r.date),
        code: strOf(r.code),
        name: strOf(r.name),
        type,
        lag_days: intOrNull(r.lag_days) ?? 0,
      };
      if (bDate) item.b_date = bDate;
      return item;
    });

    const sharedActivity = sharedRows.map((r): SharedActivityItem => {
      const buy = roundTo(numOrNull(r.buy_amount) ?? 0, 2);
      const sell = roundTo(numOrNull(r.sell_amount) ?? 0, 2);
      const side: SharedActivityItem["side"] = buy > 0 && sell > 0 ? "both" : sell > 0 ? "sell" : "buy";
      return {
        date: strOf(r.date),
        code: strOf(r.code),
        name: strOf(r.name),
        seat: strOf(r.seat) === "a" ? "a" : "b",
        side,
        buy_amount: buy,
        sell_amount: sell,
        net_amount: roundTo(buy - sell, 2),
        primary_reason: nonEmptyOrNull(r.primary_reason),
      };
    });

    return {
      a,
      b,
      window,
      same_day: stats.same_day,
      a_to_b: stats.a_to_b,
      b_to_a: stats.b_to_a,
      common_stocks: commonStocks,
      timeline,
      shared_activity: sharedActivity,
      notes,
      generated_at: nowIso(),
    };
  }, signal);
}

// ---------------------------------------------------------------- 8) 关注席位辅助查询

export interface LhbWatchRange {
  first_date: string | null;
  latest_date: string | null;
}

export async function getLhbRange(signal?: AbortSignal): Promise<LhbWatchRange> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const row = await queryOne(
      "SELECT MIN(trade_date) AS first_date, MAX(trade_date) AS latest_date FROM lhb_events",
      [],
      signal,
    );
    return {
      first_date: nonEmptyOrNull(row?.first_date),
      latest_date: nonEmptyOrNull(row?.latest_date),
    };
  }, signal);
}

export async function lhbDateExists(date: string, signal?: AbortSignal): Promise<boolean> {
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const row = await queryOne("SELECT 1 AS ok FROM lhb_events WHERE trade_date = ? LIMIT 1", [date], signal);
    return !!row;
  }, signal);
}

export interface SeatWatchStats {
  last_seen: string | null;
  trade_days: number;
}

export async function getLhbWatchSeatStats(
  names: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, SeatWatchStats>> {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  const out = new Map<string, SeatWatchStats>();
  if (!unique.length) return out;
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const placeholders = unique.map(() => "?").join(", ");
    const rows = await query(
      `WITH ${SEAT_DAYS_CTES}
SELECT seat_name, MAX(trade_date) AS last_seen, COUNT(DISTINCT trade_date) AS trade_days
  FROM seat_days
 WHERE seat_name IN (${placeholders})
 GROUP BY seat_name`,
      unique,
      signal,
    );
    for (const r of rows) {
      out.set(strOf(r.seat_name), {
        last_seen: nonEmptyOrNull(r.last_seen),
        trade_days: intOrNull(r.trade_days) ?? 0,
      });
    }
    return out;
  }, signal);
}

export interface WatchSeatRef {
  seat_id: string;
  seat_name: string;
  short_name: string;
}

export interface LhbWatchMatch {
  seat_id: string;
  seat_name: string;
  short_name: string;
  trades: SeatTrade[];
}

export async function getLhbWatchMatches(
  date: string | null,
  watched: readonly WatchSeatRef[],
  signal?: AbortSignal,
): Promise<LhbWatchMatch[]> {
  if (!date) return [];
  const names = [...new Set(watched.map((w) => w.seat_name).filter(Boolean))];
  if (!names.length) return [];
  return withHistory(async () => {
    await ensureLhbTables(signal);
    const placeholders = names.map(() => "?").join(", ");
    const rows = await query(
      `WITH ${SEAT_DAYS_CTES}
SELECT seat_name, trade_date, code, buy_amount, sell_amount
  FROM seat_days
 WHERE trade_date = ? AND seat_name IN (${placeholders})
 ORDER BY seat_name ASC, code ASC`,
      [date, ...names],
      signal,
    );
    if (!rows.length) return [];
    const eventsMap = await loadEventsForDate(date, signal);
    const tradesByName = new Map<string, SeatTrade[]>();
    for (const r of rows) {
      const seatName = strOf(r.seat_name);
      const code = strOf(r.code);
      const trade = tradeFromSeatDay(
        strOf(r.trade_date),
        code,
        numOrNull(r.buy_amount) ?? 0,
        numOrNull(r.sell_amount) ?? 0,
        eventsMap.get(`${date}|${code}`),
      );
      const list = tradesByName.get(seatName) ?? [];
      list.push(trade);
      tradesByName.set(seatName, list);
    }
    const out: LhbWatchMatch[] = [];
    const seen = new Set<string>();
    for (const w of watched) {
      if (!w.seat_name || seen.has(w.seat_id)) continue;
      const trades = tradesByName.get(w.seat_name);
      if (!trades || !trades.length) continue;
      seen.add(w.seat_id);
      out.push({
        seat_id: w.seat_id,
        seat_name: w.seat_name,
        short_name: w.short_name,
        trades,
      });
    }
    return out;
  }, signal);
}
