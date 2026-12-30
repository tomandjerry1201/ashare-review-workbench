/**
 * 个股复盘 · 图表视图(视图 id `stock_review_chart`):
 * - day:本地历史库 daily 该股截至 date 最近 120 个交易日(不复权原始价,含成交额)
 * - intraday:该日 1 分钟线(t=HH:MM),c 画价格、avg=累计成交额/累计成交量(VWAP);1 分钟缺失时用 5 分钟近似并注明
 * - m1 / m5:该日 1 / 5 分钟 K 线(t="YYYY-MM-DD HH:MM");本地分钟库覆盖内的日期优先读本地 Parquet,
 *   否则按需从同花顺 `ths_kline` 取并缓存到 <dataRoot>/stock-review/minute/<date>/<code>_<mode>.json
 *
 * 无数据优先返回 200 空 bars + gaps(让前端能展示原因);只有 code / mode 等参数非法才抛 bad_request;
 * 未来日期 / 非交易日 / 未入库日期按 stock_review 同等规则拒绝。
 */
import { ServiceError, type ServiceContext } from "../../service.ts";
import {
  HistoryDbError,
  duckHasTable,
  duckQuery,
  isDuckDbHistoryEnabled,
  type DuckParam,
  type DuckRow,
} from "../history_duckdb.ts";
import { finiteNum, normalizeName, resolveStockReviewDate } from "./stock_review.ts";
import { loadChartMinute, type MinuteBar, type MinuteMode } from "./stock_review_minute.ts";

export interface ChartBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
  amount: number | null;
  avg?: number | null;
}

export interface ChartAuction {
  open_amount: number | null;
  close_amount: number | null;
  source: string;
}

export interface StockReviewChartResult {
  date: string;
  code: string;
  name: string;
  mode: "intraday" | "day" | "m1" | "m5";
  resolution: "m1" | "m5" | "day" | "intraday";
  source: string;
  source_label: string;
  cached: boolean;
  pre_close: number | null;
  pct_chg: number | null;
  bars: ChartBar[];
  auction: ChartAuction | null;
  notes: string[];
  gaps: string[];
  generated_at: string;
}

async function q(sql: string, params: DuckParam[] = [], signal?: AbortSignal): Promise<DuckRow[]> {
  try {
    return await duckQuery(sql, params, { timeoutMs: 30_000, ...(signal ? { signal } : {}) });
  } catch (e) {
    if (e instanceof HistoryDbError) {
      if (e.code === "aborted") throw new ServiceError("cancelled", "查询已取消");
      throw new ServiceError(`history_${e.code}`, e.message);
    }
    throw e;
  }
}

interface DailyBrief {
  name: string;
  pre_close: number | null;
  pct_chg: number | null;
  open_auction_amount: number | null;
  close_auction_amount: number | null;
}

async function loadDailyBrief(code: string, date: string, signal?: AbortSignal): Promise<{ row: DailyBrief | null; latestName: string }> {
  if (!(await duckHasTable("daily"))) return { row: null, latestName: "" };
  const rows = await q(
    `SELECT name, pre_close, pct_chg, open_auction_amount, close_auction_amount
       FROM daily WHERE code = ? AND trade_date = CAST(? AS DATE) LIMIT 1`,
    [code, date],
    signal,
  );
  let latestName = "";
  if (rows[0]) {
    const r = rows[0];
    latestName = normalizeName(r.name);
    return {
      row: {
        name: latestName,
        pre_close: finiteNum(r.pre_close),
        pct_chg: finiteNum(r.pct_chg),
        open_auction_amount: finiteNum(r.open_auction_amount),
        close_auction_amount: finiteNum(r.close_auction_amount),
      },
      latestName,
    };
  }
  const latest = await q(
    "SELECT name FROM daily WHERE code = ? AND trade_date <= CAST(? AS DATE) ORDER BY trade_date DESC LIMIT 1",
    [code, date],
    signal,
  );
  latestName = normalizeName(latest[0]?.name);
  return { row: null, latestName };
}

function hmOf(t: string): string | null {
  const raw = t.includes(" ") ? t.slice(t.indexOf(" ") + 1) : t;
  const m = /^(\d{1,2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function isSessionHm(hm: string): boolean {
  const hh = Number(hm.slice(0, 2)), mm = Number(hm.slice(3, 5));
  const mins = hh * 60 + mm;
  return (mins >= 9 * 60 + 30 && mins <= 11 * 60 + 30) || (mins >= 13 * 60 && mins <= 15 * 60);
}

/** 把分钟 K 线转成 intraday 用的 HH:MM 序列,并计算累计 VWAP(volume>0 且 amount 有效才累计) */
export function toIntradayBars(bars: MinuteBar[]): ChartBar[] {
  const sorted = [...bars].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  const out: ChartBar[] = [];
  let cumVol = 0;
  let cumAmt = 0;
  for (const b of sorted) {
    const hm = hmOf(b.t);
    if (!hm || !isSessionHm(hm)) continue;
    if (b.v !== null && b.v > 0 && b.amount !== null && b.amount > 0) {
      cumVol += b.v;
      cumAmt += b.amount;
    }
    const avg = cumVol > 0 ? Number((cumAmt / cumVol).toFixed(4)) : null;
    out.push({ t: hm, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, amount: b.amount, avg });
  }
  return out;
}

function auctionFromBars(bars: ChartBar[]): { open: ChartBar | null; close: ChartBar | null } {
  let open: ChartBar | null = null;
  let close: ChartBar | null = null;
  for (const b of bars) {
    const hm = hmOf(b.t);
    if (hm === "09:30") open = b;
    else if (hm === "15:00") close = b;
  }
  return { open, close };
}

function auctionFromDaily(row: DailyBrief | null): ChartAuction | null {
  if (!row) return null;
  if (row.open_auction_amount === null && row.close_auction_amount === null) return null;
  return { open_amount: row.open_auction_amount, close_amount: row.close_auction_amount, source: "daily" };
}

function auctionForMinuteBars(bars: ChartBar[], dailyRow: DailyBrief | null): ChartAuction | null {
  // daily 竞价字段由 tdx-auction/CryUshio 回补校正（2026-12-28 前），优先于分钟柱反推：
  // 分钟 09:30 柱在部分区间混入连续竞价，不代表开盘竞价，只有 daily 缺失时才回退 minute_bars。
  const fromDaily = auctionFromDaily(dailyRow);
  if (fromDaily) return fromDaily;
  const { open, close } = auctionFromBars(bars);
  if (open && close) {
    return { open_amount: open.amount, close_amount: close.amount, source: "minute_bars" };
  }
  return null;
}

export async function stockReviewChart(
  ctx: ServiceContext,
  query: Record<string, string>,
  signal: AbortSignal,
  now = new Date(),
): Promise<StockReviewChartResult> {
  const code = String(query.code ?? "").trim();
  if (!/^\d{6}$/.test(code)) throw new ServiceError("bad_request", "code 要写成 6 位数字");
  const modeRaw = String(query.mode ?? "intraday").trim();
  if (modeRaw !== "intraday" && modeRaw !== "day" && modeRaw !== "m1" && modeRaw !== "m5") {
    throw new ServiceError("bad_request", "mode 只能是 intraday / day / m1 / m5");
  }
  const mode = modeRaw as StockReviewChartResult["mode"];
  const requestedDate = query.date?.trim() || undefined;
  const { date } = await resolveStockReviewDate(ctx, requestedDate, now, signal);
  if (!isDuckDbHistoryEnabled()) {
    throw new ServiceError("history_unavailable", "未设置 ASTOCK_HISTORY_DB,个股复盘需要本地历史库(只读)");
  }

  const { row: dailyRow, latestName } = await loadDailyBrief(code, date, signal);
  const name = dailyRow?.name || latestName || "";
  const notes: string[] = [];
  const gaps: string[] = [];
  if (!dailyRow) gaps.push(`${code} 在 ${date} 没有日线行情(可能停牌 / 未上市 / 该代码不在本地历史库)`);

  const base = {
    date,
    code,
    name,
    mode,
    pre_close: dailyRow?.pre_close ?? null,
    pct_chg: dailyRow?.pct_chg ?? null,
    generated_at: now.toISOString(),
  };

  if (mode === "day") {
    if (!(await duckHasTable("daily"))) throw new ServiceError("no_data", "本地历史库缺少 daily 日线表");
    const rows = await q(
      `SELECT strftime(trade_date, '%Y-%m-%d') AS d, open, high, low, close, volume, amount
         FROM daily WHERE code = ? AND trade_date <= CAST(? AS DATE)
        ORDER BY trade_date DESC LIMIT 120`,
      [code, date],
      signal,
    );
    const bars: ChartBar[] = [];
    for (const r of rows.reverse()) {
      const t = typeof r.d === "string" ? r.d : "";
      const c = finiteNum(r.close);
      if (!t || c === null) continue;
      const o = finiteNum(r.open) ?? c;
      const h = finiteNum(r.high) ?? c;
      const l = finiteNum(r.low) ?? c;
      bars.push({ t, o, h, l, c, v: finiteNum(r.volume), amount: finiteNum(r.amount), avg: null });
    }
    if (!bars.length) gaps.push(`本地日线没有 ${code} 截至 ${date} 的数据`);
    notes.push("日 K 为本地历史库不复权原始价");
    return {
      ...base,
      resolution: "day",
      source: "history_duckdb:daily",
      source_label: "本地历史库日线(不复权)",
      cached: true,
      bars,
      auction: auctionFromDaily(dailyRow),
      notes: [...new Set(notes)],
      gaps: [...new Set(gaps)],
    };
  }

  if (mode === "m1" || mode === "m5") {
    const mm = mode as MinuteMode;
    const loaded = await loadChartMinute(ctx, date, code, mm, signal);
    const bars: ChartBar[] = loaded.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, amount: b.amount, avg: null }));
    notes.push(...loaded.notes);
    gaps.push(...loaded.gaps);
    if (bars.length && (mm === "m1" ? bars.length < 200 : bars.length < 40)) {
      notes.push(`该日 ${mm === "m1" ? "1" : "5"} 分钟线只有 ${bars.length} 根(完整交易日约 ${mm === "m1" ? 241 : 48} 根),可能不完整`);
    }
    if (!bars.length && !gaps.length) gaps.push(`没有取到 ${code} 在 ${date} 的 ${mm} 分钟线`);
    return {
      ...base,
      resolution: mm,
      source: loaded.source ?? "none",
      source_label: loaded.sourceLabel || "无",
      cached: loaded.cached,
      bars,
      auction: auctionForMinuteBars(bars, dailyRow),
      notes: [...new Set(notes)],
      gaps: [...new Set(gaps)],
    };
  }

  // intraday
  let loaded = await loadChartMinute(ctx, date, code, "m1", signal);
  let resolution: "m1" | "m5" = "m1";
  notes.push(...loaded.notes);
  gaps.push(...loaded.gaps);
  if (!loaded.bars.length) {
    const m5 = await loadChartMinute(ctx, date, code, "m5", signal);
    if (m5.bars.length) {
      loaded = m5;
      resolution = "m5";
      notes.push(...m5.notes, "该日 1 分钟线缺失，以 5 分钟线近似展示");
      gaps.push(...m5.gaps);
    } else {
      gaps.push(...m5.gaps);
    }
  }
  const bars = toIntradayBars(loaded.bars);
  const expected = resolution === "m1" ? 200 : 40;
  if (bars.length && bars.length < expected) {
    notes.push(`该日 ${resolution === "m1" ? "1" : "5"} 分钟线只有 ${bars.length} 根(完整交易日约 ${resolution === "m1" ? 241 : 48} 根),可能不完整`);
  }
  if (!bars.length && !gaps.length) gaps.push(`没有取到 ${code} 在 ${date} 的分时数据`);
  return {
    ...base,
    resolution: bars.length ? resolution : (resolution === "m5" ? "m5" : "m1"),
    source: loaded.source ?? "none",
    source_label: loaded.sourceLabel || "无",
    cached: loaded.cached,
    bars,
    auction: auctionForMinuteBars(bars, dailyRow),
    notes: [...new Set(notes)],
    gaps: [...new Set(gaps)],
  };
}
