/**
 * 事件日历的界面数据(后端见 orchestrator/src/finance/events.ts)。
 * 只列来源给的日期和事实;取不到的在 gaps 里,不当成"没有事件"。
 */
export type EventKind = "disclosure" | "lockup" | "dividend" | "earnings" | "macro" | "event" | "criterion" | "review" | "action";

export interface CalendarEvent {
  date: string;
  /** HH:MM 北京时间;整日事件为 null / 不填 */
  time?: string | null;
  kind: EventKind;
  symbol: string | null;
  name: string;
  title: string;
  detail: string[];
  source: string;
  fetched_at: string | null;
  estimated?: boolean;
  ref?: string;
}

export interface CalendarResult {
  window: { from: string; to: string; days: number };
  generated_at: string;
  symbols: { symbol: string; name: string; origin: ("自选" | "持有")[] }[];
  events: CalendarEvent[];
  overdue: CalendarEvent[];
  gaps: string[];
}

export type EventGroup = "company" | "ledger" | "macro";

/**
 * 发给 AI 的事件:只因为在持仓里才进日历的股票(不在自选里),它的公司事件不给 ——
 * Ashare Review Workbench 不把持仓发给 AI(见 brand.ts PERSONAL_TRADES_TO_AI)。自己写的论点、判据、待办和宏观照常给。
 */
export function aiVisibleEvents(r: Pick<CalendarResult, "symbols">, events: readonly CalendarEvent[], sendHoldings: boolean): CalendarEvent[] {
  if (sendHoldings) return [...events];
  const heldOnly = new Set(r.symbols.filter((s) => !s.origin.includes("自选")).map((s) => s.symbol));
  return events.filter((e) => !(e.symbol && heldOnly.has(e.symbol) && KIND_META[e.kind].group === "company"));
}

export const KIND_META: Record<EventKind, { label: string; group: EventGroup; tone: string }> = {
  disclosure: { label: "定期报告", group: "company", tone: "border-sky-500/40 text-sky-600 dark:text-sky-300" },
  earnings: { label: "财报日", group: "company", tone: "border-sky-500/40 text-sky-600 dark:text-sky-300" },
  dividend: { label: "除权除息", group: "company", tone: "border-violet-500/40 text-violet-600 dark:text-violet-300" },
  lockup: { label: "解禁", group: "company", tone: "border-amber-500/50 text-amber-700 dark:text-amber-300" },
  criterion: { label: "我的判据", group: "ledger", tone: "border-primary/50 text-primary" },
  review: { label: "我的论点", group: "ledger", tone: "border-primary/50 text-primary" },
  action: { label: "我的待办", group: "ledger", tone: "border-primary/50 text-primary" },
  macro: { label: "宏观", group: "macro", tone: "border-border text-muted-foreground" },
  event: { label: "事件", group: "macro", tone: "border-slate-500/40 text-slate-600 dark:text-slate-300" },
};

export const GROUP_LABEL: Record<EventGroup, string> = { company: "公司事件", ledger: "我的台账", macro: "宏观与事件" };

/** 按日期分组,保持传入顺序(时间轴先按 compareEventsDesc 排好再分组) */
export function groupByDate(events: CalendarEvent[]): { date: string; items: CalendarEvent[] }[] {
  const out: { date: string; items: CalendarEvent[] }[] = [];
  for (const e of events) {
    const last = out.at(-1);
    if (last && last.date === e.date) last.items.push(e);
    else out.push({ date: e.date, items: [e] });
  }
  return out;
}

const HTIME = /^\d{2}:\d{2}$/;

/** 事件时间:HH:MM 北京时间;没有具体时刻(整日 / 来源只给日期)显示「全天」 */
export function eventTimeLabel(e: Pick<CalendarEvent, "time">): string {
  return typeof e.time === "string" && HTIME.test(e.time) ? e.time : "全天";
}

const eventTimeKey = (e: Pick<CalendarEvent, "time">): string => (typeof e.time === "string" && HTIME.test(e.time) ? e.time : "00:00");

const KIND_ORDER: EventKind[] = ["criterion", "review", "action", "disclosure", "earnings", "dividend", "lockup", "macro", "event"];
const kindRank = (k: EventKind): number => {
  const i = KIND_ORDER.indexOf(k);
  return i < 0 ? KIND_ORDER.length : i;
};

/**
 * 时间轴倒序:日期从新到旧;同日按时间从晚到早(没有具体时间的当 00:00,排在当天最后);
 * 同时间按 kind / symbol 保持稳定顺序。
 */
export function compareEventsDesc(a: CalendarEvent, b: CalendarEvent): number {
  return b.date.localeCompare(a.date)
    || eventTimeKey(b).localeCompare(eventTimeKey(a))
    || kindRank(a.kind) - kindRank(b.kind)
    || String(a.symbol ?? "").localeCompare(String(b.symbol ?? ""));
}

/** 某一天的事件,按时间倒序(同一天里晚间在上、早间在下、全天最后) */
export function eventsOnDate(events: readonly CalendarEvent[], date: string): CalendarEvent[] {
  return events.filter((e) => e.date === date).sort(compareEventsDesc);
}

/** 全部事件按日期从新到旧、同日时间倒序 */
export function eventsByDateDesc(events: readonly CalendarEvent[]): CalendarEvent[] {
  return [...events].sort(compareEventsDesc);
}

/** 每天的事件条数(给月历标圆点 / 条数) */
export function countsByDate(events: readonly CalendarEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of events) out[e.date] = (out[e.date] ?? 0) + 1;
  return out;
}

const BJ_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

/** 某个时刻对应的北京时间日期(YYYY-MM-DD);不拿浏览器本地时区猜 */
export function beijingDay(at: string | Date = new Date()): string {
  const d = typeof at === "string" ? new Date(at) : at;
  if (!Number.isFinite(d.getTime())) return "";
  const p = Object.fromEntries(BJ_DAY.formatToParts(d).map((x) => [x.type, x.value]));
  return p.year && p.month && p.day ? `${p.year}-${p.month}-${p.day}` : "";
}

const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 「10月12日 周一 · 4 天后」。today 是后端给的窗口起点(北京时间日期),不拿浏览器时区猜 */
export function dayLabel(date: string, today: string): { main: string; rel: string } {
  const d = new Date(`${date}T00:00:00Z`);
  const t = new Date(`${today}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || Number.isNaN(t.getTime())) return { main: date, rel: "" };
  const diff = Math.round((d.getTime() - t.getTime()) / 86_400_000);
  const rel = diff === 0 ? "今天" : diff === 1 ? "明天" : diff > 1 ? `${diff} 天后` : `${-diff} 天前`;
  return { main: `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${WEEK[d.getUTCDay()]}`, rel };
}
