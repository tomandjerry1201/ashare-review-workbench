/**
 * 复盘日校验:用户选了某一天看复盘时,先确认那天是可以复盘的交易日。
 *
 * 为什么不在页面猜:非交易日 / 未来的日期必须直接拒绝,不能让上游返回空池后被显示成「0 家涨停」。
 * 本地历史库覆盖范围内的日期按 trading_calendar 判定;覆盖范围外(例如日历还没补到最新)只做周末兜底,
 * 具体块能不能取到由取数层如实说明。
 */
import { localClock } from "../notify.ts";
import { ServiceError, type ServiceContext } from "../service.ts";
import { historyCoverage, historyTradingWindow } from "./history_store.ts";
import { SCHEDULE_TZ } from "./schedule.ts";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function validDay(date: string): boolean {
  if (!ISO_DAY.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

export async function reviewDay(
  ctx: ServiceContext,
  query: Record<string, string>,
  signal: AbortSignal,
  now = new Date(),
): Promise<{ date: string; trading_day: true; checked: "history" | "weekday" }> {
  const date = String(query.date ?? "").trim();
  if (!validDay(date)) throw new ServiceError("bad_query", "date 要写成 YYYY-MM-DD");
  const today = localClock(now, SCHEDULE_TZ).day;
  if (date > today) throw new ServiceError("bad_query", `${date} 还没到`);
  const opts = { ...(signal ? { signal } : {}), referenceNow: now };
  let known: boolean | null = null;
  const cov = await historyCoverage(ctx.dataRoot, opts).catch(() => null);
  if (cov?.available && cov.min_date && cov.max_date && date >= cov.min_date && date <= cov.max_date) {
    const win = await historyTradingWindow(ctx.dataRoot, date, 1, opts).catch(() => null);
    if (win?.available) known = win.window.at(-1) === date;
  }
  if (known === false) throw new ServiceError("bad_query", `${date} 不是交易日`);
  if (known === null) {
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) throw new ServiceError("bad_query", `${date} 不是交易日`);
  }
  return { date, trading_day: true, checked: known === true ? "history" : "weekday" };
}
