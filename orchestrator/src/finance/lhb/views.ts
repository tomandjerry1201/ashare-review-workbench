/**
 * 龙虎榜视图 handler:只做参数校验/台账读写编排,取数与口径分析在 store.ts。
 * 读(run)永远不写盘;只有 lhb_watch 的 act 会写 `lhb_seat_watch` 台账。
 */
import { ServiceError, type ServiceContext } from "../../service.ts";
import { LedgerError, listRecords, removeRecord, upsertRecord, type LedgerRecord } from "../../ledger.ts";
import { localClock } from "../../notify.ts";
import {
  LHB_WINDOW_DEFAULT,
  LHB_WINDOW_MAX,
  LHB_WINDOW_MIN,
  SEAT_SORTS,
  type SeatSort,
  getLhbDaily,
  getLhbPair,
  getLhbRange,
  getLhbSeat,
  getLhbSeatRelations,
  getLhbSeatTrades,
  getLhbSeats,
  getLhbStock,
  getLhbWatchMatches,
  getLhbWatchSeatStats,
  lhbDateExists,
  parseLhbDate,
  resolveSeat,
  shortSeatName,
} from "./store.ts";

const WATCH_KIND = "lhb_seat_watch";

function badQuery(message: string): never {
  throw new ServiceError("bad_query", message);
}

function dateParam(raw: string | undefined, field: string, required: boolean): string | null {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) {
    if (required) badQuery(`缺少或非法日期参数 ${field}`);
    return null;
  }
  const parsed = parseLhbDate(v);
  if (!parsed) badQuery(`日期参数 ${field} 格式非法，应为 YYYY-MM-DD 或 YYYYMMDD`);
  return parsed;
}

function seatParam(query: Record<string, string>, key: string): string {
  const v = typeof query[key] === "string" ? query[key].trim() : "";
  if (!v) badQuery(`缺少席位参数 ${key}`);
  return v;
}

/** 非法数字/越界:安全回落默认值,并夹在 [min, max] 内(明确不回错误页)。 */
function intParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.trunc(n));
}

/** window 参数:缺失/非数字回落到默认 20,数字 <1 夹到 1、>60 夹到 60(并回显)。 */
function windowParam(raw: string | undefined): number {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return Math.min(LHB_WINDOW_MAX, Math.max(LHB_WINDOW_MIN, Math.trunc(n)));
  }
  return intParam(raw, LHB_WINDOW_DEFAULT, LHB_WINDOW_MIN, LHB_WINDOW_MAX);
}

function pageParams(query: Record<string, string>): { page: number; page_size: number } {
  return {
    page: intParam(query.page, 1, 1, 1_000_000),
    page_size: intParam(query.page_size, 20, 1, 100),
  };
}

function normalizeSort(raw: string | undefined): SeatSort {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (SEAT_SORTS as readonly string[]).includes(v) ? (v as SeatSort) : "activity";
}

function normalizeOrder(raw: string | undefined, sort: SeatSort): "asc" | "desc" {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "asc" || v === "desc") return v;
  return sort === "name" ? "asc" : "desc";
}

function normalizeSide(raw: string | undefined): "all" | "buy" | "sell" {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!v || v === "all") return "all";
  if (v === "buy" || v === "sell") return v;
  badQuery("side 只能是 all / buy / sell");
}

function mapLedgerError(e: unknown): never {
  if (e instanceof LedgerError) {
    const code = e.code === "not_found" ? "not_found" : "bad_query";
    throw new ServiceError(code, e.message);
  }
  throw e;
}

export async function lhbDaily(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const date = dateParam(query.date, "date", false);
  return getLhbDaily(date, signal);
}

export async function lhbStock(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const date = dateParam(query.date, "date", true)!;
  const code = typeof query.code === "string" ? query.code.trim() : "";
  if (!/^\d{6}$/.test(code)) badQuery("股票代码 code 应为 6 位数字");
  return getLhbStock(date, code, signal);
}

export async function lhbSeats(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const q = String(query.q ?? "").trim().slice(0, 80);
  const { page, page_size } = pageParams(query);
  const sort = normalizeSort(query.sort);
  const order = normalizeOrder(query.order, sort);
  return getLhbSeats({ q, page, page_size, sort, order }, signal);
}

export async function lhbSeat(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  return getLhbSeat(seatParam(query, "seat"), signal);
}

export async function lhbSeatTrades(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const seat = seatParam(query, "seat");
  const from = dateParam(query.from, "from", false);
  const to = dateParam(query.to, "to", false);
  if (from && to && from > to) badQuery("from 不能晚于 to");
  const side = normalizeSide(query.side);
  const { page, page_size } = pageParams(query);
  return getLhbSeatTrades({ seat, from, to, side, page, page_size }, signal);
}

export async function lhbSeatRelations(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const seat = seatParam(query, "seat");
  const limit = intParam(query.limit, 10, 1, 30);
  const window = windowParam(query.window);
  return getLhbSeatRelations(seat, limit, window, signal);
}

export async function lhbPair(_ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const a = seatParam(query, "a");
  const b = seatParam(query, "b");
  if (a === b) badQuery("对比的两个席位不能相同");
  const window = windowParam(query.window);
  return getLhbPair(a, b, window, signal);
}

export interface LhbWatchItem {
  id: string;
  seat_id: string;
  seat_name: string;
  short_name: string;
  note: string;
  last_seen: string | null;
  trade_days: number;
}

function watchRecordView(rec: LedgerRecord): { id: string; seat_id: string; seat_name: string; short_name: string; note: string } {
  const seat_name = typeof rec.seat_name === "string" ? rec.seat_name : "";
  const seat_id = typeof rec.seat_id === "string" ? rec.seat_id : "";
  const short_name =
    typeof rec.short_name === "string" && rec.short_name.trim() ? rec.short_name : shortSeatName(seat_name);
  const note = typeof rec.note === "string" ? rec.note : "";
  return { id: rec.id, seat_id, seat_name, short_name, note };
}

export async function lhbWatchView(
  ctx: ServiceContext,
  query: Record<string, string>,
  signal: AbortSignal,
  now: Date = new Date(),
): Promise<unknown> {
  const specified = dateParam(query.date, "date", false);
  const records = listRecords(ctx.dataRoot, WATCH_KIND).map(watchRecordView);
  const range = await getLhbRange(signal);
  const today = localClock(now, "Asia/Shanghai").day;

  let date: string | null = null;
  let is_today = false;
  let fallback_to_latest = false;
  if (specified) {
    date = specified;
    is_today = specified === today;
  } else if (range.latest_date) {
    if (await lhbDateExists(today, signal)) {
      date = today;
      is_today = true;
    } else {
      date = range.latest_date;
      fallback_to_latest = true;
    }
  }

  const stats = await getLhbWatchSeatStats(
    records.map((r) => r.seat_name),
    signal,
  );
  const watched: LhbWatchItem[] = records.map((r) => {
    const st = stats.get(r.seat_name);
    return {
      ...r,
      last_seen: st?.last_seen ?? null,
      trade_days: st?.trade_days ?? 0,
    };
  });
  const matches = date
    ? await getLhbWatchMatches(
        date,
        records.map((r) => ({ seat_id: r.seat_id, seat_name: r.seat_name, short_name: r.short_name })),
        signal,
      )
    : [];

  const notes: string[] = [];
  if (!range.latest_date) {
    notes.push("龙虎榜历史库暂无数据，无法匹配关注席位。");
  } else if (fallback_to_latest && date) {
    notes.push(`今日（${today}）暂无龙虎榜数据，已回退到最近有数据的日期 ${date}。`);
  }
  if (specified) {
    const covered =
      range.first_date !== null &&
      range.latest_date !== null &&
      specified >= range.first_date &&
      specified <= range.latest_date;
    if (!covered) {
      notes.push(`指定日期 ${specified} 不在龙虎榜历史数据覆盖范围内，无关注席位命中。`);
    } else if (!(await lhbDateExists(specified, signal))) {
      notes.push(`指定日期 ${specified} 没有龙虎榜记录。`);
    }
  }
  if (!records.length) notes.push("尚未关注任何龙虎榜席位。");
  notes.push(
    "matches 仅列出当天有交易的关注席位；total_matches 为命中的关注席位数，trades 中的金额单位为元（普通营业部按股票-日去重取最大值，汇总通道按源端标签去重求和）。仅统计公开龙虎榜数据，不构成投资建议。",
  );

  return {
    date,
    today,
    is_today,
    fallback_to_latest,
    latest_date: range.latest_date,
    first_date: range.first_date,
    watched,
    matches,
    total_matches: matches.length,
    notes,
    generated_at: now.toISOString(),
  };
}

export async function lhbWatchAct(
  ctx: ServiceContext,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw new ServiceError("cancelled", "取数已取消");
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action !== "watch" && action !== "unwatch") badQuery("action 只支持 watch / unwatch");

  try {
    if (action === "watch") {
      const seatInput = typeof body.seat === "string" ? body.seat.trim() : "";
      if (!seatInput) badQuery("watch 需要 seat 参数");
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
      const seat = await resolveSeat(seatInput, signal);
      const records = listRecords(ctx.dataRoot, WATCH_KIND);
      const existing = records.find((r) => r.seat_id === seat.id);
      if (existing) return { ok: true, record: existing };
      const record = upsertRecord(ctx.dataRoot, WATCH_KIND, {
        seat_id: seat.id,
        seat_name: seat.name,
        short_name: seat.short_name,
        note,
      });
      return { ok: true, record };
    }

    const idRaw = body.id;
    if (idRaw !== undefined && idRaw !== null && idRaw !== "") {
      if (typeof idRaw !== "string" || !idRaw.trim()) badQuery("id 必须是非空字符串");
      const id = idRaw.trim();
      const exists = listRecords(ctx.dataRoot, WATCH_KIND).some((r) => r.id === id);
      if (!exists) throw new ServiceError("not_found", `没有这条关注记录：${id}`);
      const removed = removeRecord(ctx.dataRoot, WATCH_KIND, id) ? 1 : 0;
      if (!removed) throw new ServiceError("not_found", `没有这条关注记录：${id}`);
      return { ok: true, removed };
    }

    const seatInput = typeof body.seat === "string" ? body.seat.trim() : "";
    if (!seatInput) badQuery("unwatch 需要 id 或 seat 参数");
    const seat = await resolveSeat(seatInput, signal);
    const targets = listRecords(ctx.dataRoot, WATCH_KIND).filter((r) => r.seat_id === seat.id);
    if (!targets.length) throw new ServiceError("not_found", "没有关注该席位");
    let removed = 0;
    for (const rec of targets) {
      if (removeRecord(ctx.dataRoot, WATCH_KIND, rec.id)) removed += 1;
    }
    return { ok: true, removed };
  } catch (e) {
    if (e instanceof ServiceError) throw e;
    mapLedgerError(e);
  }
}
