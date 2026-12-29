/**
 * 页面业务日上下文的**日历事实缓存与本地预检**(金融垂类)。
 *
 * 目标:同一北京日历日内只取得一次"今天是交易日吗 / 最近交易日 / 上一个交易日"这些**日期事实**,
 * 避免每次打开需要上下文的页面都走 baostock 在线日历(固定约 1.4s)。
 *
 * 🔴 **只缓存日期事实,绝不缓存 `session_phase`**:
 *    `session_phase` 必须每次按当前北京时间用 `phaseAt` 重算 —— 上午存成 `trading`,晚上还不能变,
 *    否则"复盘看哪一天"会整页错(见 session.ts 顶部约束)。
 *
 * 取得顺序(保守优先):
 *   1. 本地历史库 `trading_calendar` 能证明今天是否交易日(覆盖到今天/未来日历)时直接用;
 *   2. 进程内当天缓存(同北京日期 + 同 dataRoot / 历史库路径,不跨日/不串数据根);
 *   3. 当天成功保存的日历快照(必须今天取的且日期事实自洽);
 *   4. 都没有 ⇒ 返回 null,由调用方走现有在线 `fetch_trade_calendar`;
 *      在线成功后调用 `rememberPageCalendarFacts` 写入当天缓存。
 *
 * 无法证明今天是否交易日时**不猜**:既不把今天当交易日,也不靠昨天快照伪造今天。
 */
import { readHistoryTradingDays } from "./history_store.ts";
import { historyDuckDbPath, isDuckDbHistoryEnabled } from "./history_duckdb.ts";
import { calendarFromEnvelope, type CalendarFacts, type SessionPhase } from "./session.ts";

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface BeijingClock {
  date: string;
  minutes: number;
}

/** 当前北京时间(UTC+8 无夏令时)的日期与分钟数;时间非法返回 null */
export function beijingClock(iso: string): BeijingClock | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + BEIJING_OFFSET_MS);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function phaseAt(clock: { minutes: number }, isTodayTrading: boolean): SessionPhase {
  if (!isTodayTrading) return "non_trading_day";
  if (clock.minutes < 9 * 60 + 30) return "pre_open";
  if (clock.minutes < 15 * 60) return "trading";
  return "post_close";
}

export interface CalendarSnapshot {
  envelope?: unknown;
  fetched_at?: string;
}

type CalendarDayFacts = Omit<CalendarFacts, "session_phase">;
type CalendarSource = "history" | "snapshot" | "online";

interface CacheEntry {
  date: string;
  facts: CalendarDayFacts;
  source: CalendarSource;
}

/** 进程内当天日历事实缓存。键含北京日期 + dataRoot + 历史库路径,值只存日期事实 */
const calendarCache = new Map<string, CacheEntry>();

/** 测试 / 环境切换用:清空进程内日历事实缓存 */
export function resetPageCalendarCache(): void {
  calendarCache.clear();
}

function dbKey(): string {
  return isDuckDbHistoryEnabled() ? historyDuckDbPath() ?? "duckdb" : "legacy";
}

function cacheKeyOf(date: string, dataRoot: string): string {
  return JSON.stringify([date, dataRoot, dbKey()]);
}

function factsConsistent(facts: CalendarFacts | CalendarDayFacts, clock: BeijingClock): boolean {
  if (!DATE_RE.test(facts.last_trading_day) || !DATE_RE.test(facts.previous_trading_day)) return false;
  return facts.is_today_trading_day
    ? facts.last_trading_day === clock.date
    : facts.last_trading_day <= clock.date;
}

function dayFactsOf(facts: CalendarFacts): CalendarDayFacts {
  return {
    last_trading_day: facts.last_trading_day,
    previous_trading_day: facts.previous_trading_day,
    is_today_trading_day: facts.is_today_trading_day,
  };
}

/**
 * 本地历史库 `trading_calendar` 推算当天日期事实。
 * 只有能证明今天是否交易日时才返回;覆盖不到今天/失败一律 null(不猜节假日)。
 */
export async function localHistoryCalendarFacts(dataRoot: string, clock: BeijingClock): Promise<CalendarFacts | null> {
  // 旧路径需要 dataRoot;DuckDB 路径由 ASTOCK_HISTORY_DB 指定,不依赖 dataRoot
  if (!dataRoot && !isDuckDbHistoryEnabled()) return null;
  try {
    const recent = await readHistoryTradingDays(dataRoot, clock.date, 5);
    if (!recent.length) return null;
    const last = recent[recent.length - 1]!;
    const prev = recent[recent.length - 2];
    if (last === clock.date) {
      if (!prev) return null;
      return {
        last_trading_day: clock.date,
        previous_trading_day: prev,
        is_today_trading_day: true,
        session_phase: phaseAt(clock, true),
      };
    }
    // 最近交易日早于今天:只有本地日历明确覆盖到今天及之后,才能断言今天不是交易日
    const future = await readHistoryTradingDays(dataRoot, "9999-12-31", 5);
    const latest = future[future.length - 1];
    if (!latest || latest < clock.date || !prev) return null;
    return {
      last_trading_day: last,
      previous_trading_day: prev,
      is_today_trading_day: false,
      session_phase: "non_trading_day",
    };
  } catch {
    return null;
  }
}

/**
 * 最近成功保存的日历快照回退:必须**就是今天取的**且日期事实自洽;
 * 时段按当前北京时间重算,绝不沿用快照里的旧 `session_phase`,也不把昨天的缓存日期当今天。
 */
export function localSnapshotCalendarFacts(cached: CalendarSnapshot | null | undefined, clock: BeijingClock): CalendarFacts | null {
  if (!cached?.envelope || typeof cached.fetched_at !== "string") return null;
  const fetchedClock = beijingClock(cached.fetched_at);
  if (fetchedClock?.date !== clock.date) return null;
  const facts = calendarFromEnvelope(cached.envelope as never);
  if (!facts || !factsConsistent(facts, clock)) return null;
  return { ...facts, session_phase: phaseAt(clock, facts.is_today_trading_day) };
}

/**
 * 写入当天缓存。只接受与当前北京日期自洽的事实;没有 dataRoot 不缓存(避免测试/调用方串数据根)。
 * 返回是否写入。
 */
export function rememberPageCalendarFacts(dataRoot: string, nowIso: string, facts: CalendarFacts, source: CalendarSource = "online"): boolean {
  if (!dataRoot) return false;
  const clock = beijingClock(nowIso);
  if (!clock) return false;
  if (!factsConsistent(facts, clock)) return false;
  for (const [k, entry] of calendarCache) {
    if (entry.date !== clock.date) calendarCache.delete(k);
  }
  calendarCache.set(cacheKeyOf(clock.date, dataRoot), {
    date: clock.date,
    facts: dayFactsOf(facts),
    source,
  });
  return true;
}

/** 读取同北京日期 + 同 dataRoot 的进程内缓存;`session_phase` 按传入时刻重算 */
export function cachedPageCalendarFacts(dataRoot: string, nowIso: string): CalendarFacts | null {
  if (!dataRoot) return null;
  const clock = beijingClock(nowIso);
  if (!clock) return null;
  const entry = calendarCache.get(cacheKeyOf(clock.date, dataRoot));
  if (!entry || entry.date !== clock.date) return null;
  if (!factsConsistent(entry.facts, clock)) return null;
  return { ...entry.facts, session_phase: phaseAt(clock, entry.facts.is_today_trading_day) };
}

export interface LocalCalendarInput {
  dataRoot: string;
  nowIso: string;
  /** 调用方已读到的日历快照(可选);未给且提供 loader 时在第三优先级才读取 */
  cachedSnapshot?: CalendarSnapshot | null;
  loadSnapshot?: () => Promise<CalendarSnapshot | null> | CalendarSnapshot | null;
}

export interface LocalCalendarResult {
  facts: CalendarFacts;
  source: "history" | "cache" | "snapshot";
}

/**
 * 本地预检:按「本地历史库 → 当天进程缓存 → 当天快照」顺序取得今天可用的日历事实。
 * 三者都证明不了时返回 null(由调用方走在线探针),绝不编日期。
 */
export async function resolveLocalPageCalendar(input: LocalCalendarInput): Promise<LocalCalendarResult | null> {
  const clock = beijingClock(input.nowIso);
  if (!clock) return null;

  const fromHistory = await localHistoryCalendarFacts(input.dataRoot, clock);
  if (fromHistory) {
    rememberPageCalendarFacts(input.dataRoot, input.nowIso, fromHistory, "history");
    return { facts: fromHistory, source: "history" };
  }

  const fromCache = cachedPageCalendarFacts(input.dataRoot, input.nowIso);
  if (fromCache) return { facts: fromCache, source: "cache" };

  const snapshot = input.cachedSnapshot !== undefined
    ? input.cachedSnapshot
    : input.loadSnapshot
      ? await input.loadSnapshot()
      : null;
  const fromSnapshot = localSnapshotCalendarFacts(snapshot, clock);
  if (fromSnapshot) {
    rememberPageCalendarFacts(input.dataRoot, input.nowIso, fromSnapshot, "snapshot");
    return { facts: fromSnapshot, source: "snapshot" };
  }
  return null;
}
