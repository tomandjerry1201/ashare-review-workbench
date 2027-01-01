/**
 * 龙虎榜关注席位定时任务:每个交易日盘后检查用户关注的席位当天是否出现在龙虎榜,
 * 有命中时汇总成一条只列公开事实的提醒(由调度器写入收件箱并按设置推送)。
 *
 * - 关注席位存在台账 `lhb_seat_watch`(`seat_id` / `seat_name` / `short_name` / `note`),只读不改;
 * - 只读历史行情 DuckDB(`ASTOCK_HISTORY_DB`),复用 `store.ts` 的席位-股票-日去重与主事件口径,
 *   同一股票-日的多条上榜原因不会把金额叠加;
 * - 没有关注席位、未配置历史库、当天本地库无数据或没有命中时都不产生消息,只在任务说明里写原因;
 * - 文案只列公开龙虎榜事实,不给出任何投资建议。
 */
import { listRecords } from "../../ledger.ts";
import type { JobContext, JobResult, NotifyMessage } from "../../notify.ts";
import { duckQuery, isDuckDbHistoryEnabled, sanitizeHistoryError, type DuckRow } from "../history_duckdb.ts";
import { PRIMARY_EVENT_CTES, SEAT_DAYS_CTES } from "./store.ts";

export interface LhbWatchedTrade {
  seat_name: string;
  short_name: string;
  code: string;
  name: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  reason_raw: string;
}

export interface LhbWatchedSeatMatch {
  seat_name: string;
  short_name: string;
  trades: LhbWatchedTrade[];
}

const MAX_STOCKS_PER_SEAT = 10;
const MAX_SEATS = 20;

function strOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  return String(v);
}

function amountOf(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** 元 → 万 / 亿(绝对值达到 1 亿用亿,否则用万;0 / 缺失 / NaN 当 0)。 */
function fmtAmount(yuan: unknown): string {
  const n = amountOf(yuan);
  if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  return `${(n / 1e4).toFixed(1)} 万`;
}

/** 带符号金额:正数补 `+`,负数自带 `-`,0 写 `0.0 万`。 */
function fmtSignedAmount(yuan: unknown): string {
  const n = amountOf(yuan);
  if (n > 0) return `+${fmtAmount(n)}`;
  return fmtAmount(n);
}

/** 席位标题行:简称（完整席位名）;简称为空或与全名相同时只写全名,不带括号。 */
function seatHeading(seatName: string, shortName: string): string {
  const full = seatName.trim();
  const short = shortName.trim();
  if (!full) return short;
  if (!short || short === full) return full;
  return `${short}（${full}）`;
}

export function buildLhbWatchMessage(day: string, matches: LhbWatchedSeatMatch[]): NotifyMessage {
  const lines: string[] = [];
  for (const m of matches.slice(0, MAX_SEATS)) {
    lines.push(seatHeading(m.seat_name, m.short_name));
    for (const t of m.trades.slice(0, MAX_STOCKS_PER_SEAT)) {
      lines.push(
        `  ${t.name || "—"} ${t.code} 买入 ${fmtAmount(t.buy_amount)} / 卖出 ${fmtAmount(t.sell_amount)} / 净额 ${fmtSignedAmount(t.net_amount)} · 原因：${t.reason_raw || "—"}`,
      );
    }
    if (m.trades.length > MAX_STOCKS_PER_SEAT) {
      lines.push(`  另有 ${m.trades.length - MAX_STOCKS_PER_SEAT} 只，见「龙虎榜 → 关注提醒」`);
    }
  }
  if (matches.length > MAX_SEATS) {
    lines.push(`另有 ${matches.length - MAX_SEATS} 个关注席位命中，见「龙虎榜 → 关注提醒」`);
  }
  lines.push("只列公开龙虎榜事实，不构成投资建议。");
  return {
    title: `龙虎榜关注席位 ${day}：${matches.length} 个关注席位上榜`,
    lines,
    link: "/lhb/watch",
    dedupeKey: `lhb_seat_watch:${day}`,
  };
}

export async function lhbSeatWatchJob(j: JobContext): Promise<JobResult> {
  const watched = listRecords(j.ctx.dataRoot, "lhb_seat_watch");
  if (!watched.length) return { messages: [], note: "还没有关注的龙虎榜席位" };
  if (!isDuckDbHistoryEnabled()) {
    return { messages: [], note: "未配置历史行情库（ASTOCK_HISTORY_DB），跳过龙虎榜关注席位检查" };
  }

  const sql = `WITH ${SEAT_DAYS_CTES}, ${PRIMARY_EVENT_CTES}
SELECT d.trade_date, d.code, COALESCE(pe.name, '') AS name, d.seat_name,
       d.buy_amount, d.sell_amount, (d.buy_amount - d.sell_amount) AS net_amount,
       COALESCE(pe.reason_raw, '') AS reason_raw
FROM seat_days d
LEFT JOIN primary_ev pe ON pe.trade_date = d.trade_date AND pe.code = d.code
WHERE d.trade_date = ?
ORDER BY d.seat_name ASC, (d.buy_amount - d.sell_amount) DESC, d.code ASC`;

  let rows: DuckRow[];
  try {
    rows = await duckQuery(sql, [j.day], { signal: j.signal });
  } catch (e) {
    if (j.signal.aborted) throw e;
    throw new Error("龙虎榜关注席位检查失败：" + sanitizeHistoryError(e));
  }
  if (!rows.length) {
    return { messages: [], note: `${j.day} 本地库暂无龙虎榜数据，未生成关注席位提醒` };
  }

  const shortBySeat = new Map<string, string>();
  for (const r of watched) {
    const seatName = typeof r.seat_name === "string" ? r.seat_name : "";
    if (!seatName || shortBySeat.has(seatName)) continue;
    shortBySeat.set(seatName, typeof r.short_name === "string" ? r.short_name : "");
  }
  const watchedNames = new Set(shortBySeat.keys());
  const tradesBySeat = new Map<string, LhbWatchedTrade[]>();
  for (const row of rows) {
    const seatName = strOf(row.seat_name);
    if (!watchedNames.has(seatName)) continue;
    const trade: LhbWatchedTrade = {
      seat_name: seatName,
      short_name: shortBySeat.get(seatName) ?? "",
      code: strOf(row.code),
      name: strOf(row.name),
      buy_amount: amountOf(row.buy_amount),
      sell_amount: amountOf(row.sell_amount),
      net_amount: amountOf(row.net_amount),
      reason_raw: strOf(row.reason_raw),
    };
    const list = tradesBySeat.get(seatName);
    if (list) list.push(trade);
    else tradesBySeat.set(seatName, [trade]);
  }
  if (!tradesBySeat.size) {
    return { messages: [], note: `${j.day} 关注的 ${watched.length} 个席位当天没有上榜记录` };
  }

  const matches: LhbWatchedSeatMatch[] = [...tradesBySeat.entries()].map(([seatName, trades]) => ({
    seat_name: seatName,
    short_name: shortBySeat.get(seatName) ?? "",
    trades,
  }));
  return { messages: [buildLhbWatchMessage(j.day, matches)] };
}
