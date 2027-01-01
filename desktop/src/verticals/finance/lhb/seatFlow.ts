/**
 * 席位「买卖净额」图表的纯函数:日 / 周 / 月统一取数、缺失回退与缩放窗口计算。
 * 后端 `lhb_seat` 的 daily / weekly 为可选字段(旧数据可能缺省):
 * - 周度缺失时按 daily 用周一(UTC)聚合兜底;
 * - 月度缺失时按 daily 的 YYYY-MM 聚合兜底;
 * - 都无则返回空数组。
 * 数值缺失 / NaN 一律按 0,net_amount 缺失时按 buy - sell;输出按时间升序。
 */

export type SeatGranularity = "day" | "week" | "month";

export const SEAT_GRANULARITIES: ReadonlyArray<{ key: SeatGranularity; label: string }> = [
  { key: "day", label: "日" },
  { key: "week", label: "周" },
  { key: "month", label: "月" },
];

interface FlowRowInput {
  buy_amount?: number | null;
  sell_amount?: number | null;
  net_amount?: number | null;
  events?: number | null;
  trade_days?: number | null;
}

export interface SeatFlowDetailInput {
  daily?: readonly (FlowRowInput & { date?: string | null })[] | null;
  weekly?: readonly (FlowRowInput & { week?: string | null })[] | null;
  monthly?: readonly (FlowRowInput & { month?: string | null })[] | null;
}

export interface SeatFlowPoint {
  key: string;
  label: string;
  fullLabel: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  trade_days: number;
  events: number;
}

export interface ZoomWindow {
  start: number;
  end: number;
}

export type ZoomAction = "in" | "out" | "reset";

const MIN_ZOOM_SPAN_DEFAULT = 8;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const MONTH_RE = /^(\d{4})-(\d{2})/;

function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function num(v: unknown): number {
  return finiteNum(v) ?? 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface FlowNumbers {
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  trade_days: number;
  events: number;
}

function numbersOf(row: FlowRowInput): FlowNumbers {
  const buy = num(row.buy_amount);
  const sell = num(row.sell_amount);
  const net = finiteNum(row.net_amount);
  return {
    buy_amount: round2(buy),
    sell_amount: round2(sell),
    net_amount: round2(net == null ? buy - sell : net),
    trade_days: Math.max(0, num(row.trade_days)),
    events: Math.max(0, num(row.events)),
  };
}

/** YYYY-MM-DD → MM-DD;格式不符时原样返回 */
function shortDate(date: string): string {
  return DATE_RE.test(date) ? date.slice(5, 10) : date;
}

function dayPoints(daily: SeatFlowDetailInput["daily"]): SeatFlowPoint[] {
  if (!Array.isArray(daily)) return [];
  const rows: Array<{ key: string; label: string; fullLabel: string; nums: FlowNumbers }> = [];
  for (const row of daily) {
    const date = String(row?.date ?? "").trim();
    if (!date) continue;
    rows.push({
      key: date,
      label: shortDate(date),
      fullLabel: date,
      nums: { ...numbersOf(row ?? {}), trade_days: 1 },
    });
  }
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows.map((r) => ({ key: r.key, label: r.label, fullLabel: r.fullLabel, ...r.nums }));
}

function weekPoints(weekly: SeatFlowDetailInput["weekly"]): SeatFlowPoint[] {
  if (!Array.isArray(weekly)) return [];
  const rows: SeatFlowPoint[] = [];
  for (const row of weekly) {
    const week = String(row?.week ?? "").trim();
    if (!week) continue;
    rows.push({
      key: week,
      label: `${shortDate(week)} 周`,
      fullLabel: `${week} 周`,
      ...numbersOf(row ?? {}),
    });
  }
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows;
}

function monthPoints(monthly: SeatFlowDetailInput["monthly"]): SeatFlowPoint[] {
  if (!Array.isArray(monthly)) return [];
  const rows: SeatFlowPoint[] = [];
  for (const row of monthly) {
    const month = String(row?.month ?? "").trim();
    if (!month) continue;
    rows.push({
      key: month,
      label: month,
      fullLabel: month,
      ...numbersOf(row ?? {}),
    });
  }
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows;
}

/** 日期所在周的周一(UTC);跨月 / 跨年按真实日历归属 */
function mondayOf(date: string): string | null {
  const m = DATE_RE.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (!Number.isFinite(dt.getTime())) return null;
  const offset = (dt.getUTCDay() + 6) % 7; // 周一 = 0 … 周日 = 6
  dt.setUTCDate(dt.getUTCDate() - offset);
  return dt.toISOString().slice(0, 10);
}

function monthOf(date: string): string | null {
  const m = MONTH_RE.exec(date);
  if (!m) return null;
  const mo = Number(m[2]);
  return mo >= 1 && mo <= 12 ? date.slice(0, 7) : null;
}

interface Aggregate {
  buy: number;
  sell: number;
  net: number;
  events: number;
  dates: Set<string>;
}

/** 按 daily 聚合出周 / 月;trade_days 为区间内去重交易日数 */
function aggregateDaily(
  daily: SeatFlowDetailInput["daily"],
  keyOf: (date: string) => string | null,
  labelOf: (key: string) => { label: string; fullLabel: string },
): SeatFlowPoint[] {
  if (!Array.isArray(daily)) return [];
  const buckets = new Map<string, Aggregate>();
  for (const row of daily) {
    const date = String(row?.date ?? "").trim();
    if (!date) continue;
    const key = keyOf(date);
    if (!key) continue;
    const nums = numbersOf(row ?? {});
    let agg = buckets.get(key);
    if (!agg) {
      agg = { buy: 0, sell: 0, net: 0, events: 0, dates: new Set() };
      buckets.set(key, agg);
    }
    agg.buy += nums.buy_amount;
    agg.sell += nums.sell_amount;
    agg.net += nums.net_amount;
    agg.events += nums.events;
    agg.dates.add(date);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, agg]) => {
      const { label, fullLabel } = labelOf(key);
      return {
        key,
        label,
        fullLabel,
        buy_amount: round2(agg.buy),
        sell_amount: round2(agg.sell),
        net_amount: round2(agg.net),
        trade_days: agg.dates.size,
        events: round2(agg.events),
      };
    });
}

/**
 * 取某个粒度的买卖净额序列(统一形状,按 key 升序)。
 * day 只认 detail.daily;week 优先 detail.weekly,否则按 daily 周一聚合;
 * month 优先 detail.monthly,否则按 daily 的 YYYY-MM 聚合。
 */
export function seatFlowPoints(detail: SeatFlowDetailInput | null | undefined, granularity: SeatGranularity): SeatFlowPoint[] {
  if (!detail) return [];
  if (granularity === "day") return dayPoints(detail.daily);
  if (granularity === "week") {
    const direct = weekPoints(detail.weekly);
    if (direct.length > 0) return direct;
    return aggregateDaily(detail.daily, mondayOf, (week) => ({
      label: `${shortDate(week)} 周`,
      fullLabel: `${week} 周`,
    }));
  }
  const direct = monthPoints(detail.monthly);
  if (direct.length > 0) return direct;
  return aggregateDaily(detail.daily, monthOf, (month) => ({ label: month, fullLabel: month }));
}

function normalizeZoomWindow(start: number, end: number): ZoomWindow {
  let s = Number.isFinite(start) ? start : 0;
  let e = Number.isFinite(end) ? end : 100;
  if (e < s) [s, e] = [e, s];
  s = Math.max(0, Math.min(100, s));
  e = Math.max(0, Math.min(100, e));
  s = round2(s);
  e = round2(e);
  if (e <= s) {
    // 退化窗口扩成最小可分辨区间,优先向右、不够再向左
    if (s < 100) {
      e = round2(Math.min(100, s + 0.01));
    } else {
      e = 100;
      s = 99.99;
    }
  }
  return { start: s, end: e };
}

function fitAround(center: number, span: number): ZoomWindow {
  let s = center - span / 2;
  let e = center + span / 2;
  if (s < 0) {
    e -= s;
    s = 0;
  }
  if (e > 100) {
    s -= e - 100;
    e = 100;
  }
  return normalizeZoomWindow(s, e);
}

/**
 * 图表缩放窗口计算(百分比 0~100):
 * - in: 以中心缩到 span * 0.7,不小于 minSpan;span <= minSpan 时不变;
 * - out: 以中心扩到 span / 0.7,最大 100;
 * - reset: 回到 0~100。
 * 结果保留 2 位小数且满足 0 <= start < end <= 100。
 */
export function zoomWindow(
  current: { start: number; end: number },
  action: ZoomAction,
  minSpan = MIN_ZOOM_SPAN_DEFAULT,
): ZoomWindow {
  if (action === "reset") return { start: 0, end: 100 };
  const base = normalizeZoomWindow(current?.start ?? 0, current?.end ?? 100);
  const span = base.end - base.start;
  const center = (base.start + base.end) / 2;
  if (action === "in") {
    if (span <= minSpan) return base;
    const nextSpan = Math.max(minSpan, span * 0.7);
    return fitAround(center, nextSpan);
  }
  const nextSpan = Math.min(100, span / 0.7);
  return fitAround(center, nextSpan);
}
