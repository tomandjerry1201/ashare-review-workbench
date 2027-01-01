/**
 * daily_update 各数据表阶段实现（daily / auction / pools / index / fund / derived / lhb / ref）。
 * 所有写库都在事务内替换目标日；失败回滚保留旧数据，成功后再写表级完成水位(markTableComplete)。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { markTableComplete, normalizeIsoDate, type SchemaConn } from "./astock_schema.ts";
import type { Fetcher, FetchEnvelope } from "./daily_update_fetch.ts";
import type { StageGap, StageName, StageResult, UpdateOptions } from "./daily_update_types.ts";
import {
  AUCTION_COLUMNS,
  AUCTION_FIELDS,
  DAILY_COLUMNS,
  DT_POOL_COLUMNS,
  LHB_EVENT_COLUMNS,
  LHB_INST_COLUMNS,
  LHB_SEAT_COLUMNS,
  ZB_POOL_COLUMNS,
  ZT_POOL_COLUMNS,
  addDaysIso,
  beijingClock,
  boardTypeOf,
  classifyReason,
  compactDate,
  floor2,
  isBjPoolRow,
  isTableComplete,
  limitPctOf,
  marketFromSecucode,
  marketOfCode,
  seatKindOf,
  sqlDateLit,
  sqlLit,
  sqlNum,
  tableCompletionWatermark,
  tableExists,
  toInt,
  toNum,
  textOrNull,
} from "./daily_update_util.ts";
import { buildShortlinePrecomputed } from "../../orchestrator/src/finance/history_precompute.ts";

export interface StageCtx {
  conn: SchemaConn;
  opts: UpdateOptions;
  fetcher: Fetcher | null;
  date: string;
  nowIso: string;
  batchId: string;
  force: boolean;
  dryRun: boolean;
  /** 本日 daily / pools 阶段是否实际写入了数据（决定 derived 是否需重算） */
  dirty: { daily: boolean; pools: boolean };
  /** 选择阶段与依赖失败信息（由 pipeline 传入） */
  dependencyFailures: Partial<Record<StageName, string>>;
}

export function emptyResult(date: string | null, stage: StageName, status: StageResult["status"] = "ok"): StageResult {
  return { date, stage, status, rows_written: 0, written: {}, gaps: [] };
}

export function skippedResult(
  date: string,
  stage: StageName,
  reason: string,
  gaps: StageGap[] = [],
  details?: Record<string, unknown>,
): StageResult {
  const r = emptyResult(date, stage, "skipped");
  r.skip_reason = reason;
  r.gaps = gaps;
  if (details) r.details = details;
  return r;
}

async function markCompleteIfNeeded(
  ctx: StageCtx,
  table: string,
  source: string,
  note: string,
): Promise<boolean> {
  if (await isTableComplete(ctx.conn, table, ctx.date)) return false;
  await markTableComplete(ctx.conn, table, ctx.date, {
    batchId: ctx.batchId,
    source,
    note,
    updatedAt: ctx.nowIso,
  });
  return true;
}

const DATE_COLUMNS = new Set(["trade_date", "list_date", "delist_date"]);

function sqlValue(column: string, v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return sqlNum(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (DATE_COLUMNS.has(column)) return sqlDateLit(String(v));
  return sqlLit(String(v));
}

function rowSql(cols: readonly string[], row: Record<string, unknown>): string {
  return `(${cols.map((c) => sqlValue(c, row[c])).join(",")})`;
}

async function insertRowsBatched(
  conn: SchemaConn,
  table: string,
  cols: readonly string[],
  rows: Record<string, unknown>[],
  batchSize = 200,
): Promise<void> {
  if (!rows.length) return;
  const colSql = cols.map((c) => `"${c}"`).join(",");
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    await conn.run(`INSERT INTO "${table}" (${colSql}) VALUES ${chunk.map((r) => rowSql(cols, r)).join(",")}`);
  }
}

async function countForDate(conn: SchemaConn, table: string, col: string, dateIso: string): Promise<number> {
  const row = (
    await conn.query(`SELECT COUNT(*) AS n FROM "${table}" WHERE CAST("${col}" AS VARCHAR) = ${sqlLit(dateIso)}`)
  )[0];
  return Number(row?.n ?? 0);
}

async function countForDateAny(conn: SchemaConn, table: string, col: string, dateIso: string): Promise<number> {
  if (!(await tableExists(conn, table))) return 0;
  const row = (
    await conn.query(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${col}" = CAST(? AS DATE)`, [dateIso])
  )[0];
  return Number(row?.n ?? 0);
}

// ================================================================ daily
const FIELD_SOURCES = {
  pre_close: "baostock", turnover_rate: "baostock", is_st: "baostock",
  pe_ttm: "baostock", pb: "baostock", ps_ttm: "baostock", pcf_ttm: "baostock",
  adj_factor: "baostock+noblechang",
  change: "derived", pct_chg: "derived", amplitude: "derived", avg_price: "derived",
  volume_ratio_5d: "derived", limit_up_price: "derived", limit_down_price: "derived",
  limit_up_flag: "derived", limit_down_flag: "derived",
  open_auction_price: "auction_table", open_auction_volume: "auction_table",
  open_auction_amount: "auction_table", close_auction_price: "auction_table",
  close_auction_volume: "auction_table", close_auction_amount: "auction_table",
  auction_volume_ratio: "auction_table", auction_amount_ratio: "auction_table",
};

const DERIVED_FROM = {
  change: ["close", "pre_close"], pct_chg: ["change", "pre_close"],
  amplitude: ["high", "low", "pre_close"], avg_price: ["amount", "volume"],
  volume_ratio_5d: ["volume", "previous 5 trading days"],
  limit_up_price: ["pre_close", "limit_rule"], limit_down_price: ["pre_close", "limit_rule"],
  limit_up_flag: ["close", "limit_up_price"], limit_down_flag: ["close", "limit_down_price"],
  adj_factor: ["ex-date back factor (as-of trade_date)"],
  auction_volume_ratio: ["open_auction_volume", "close_auction_volume", "volume"],
  auction_amount_ratio: ["open_auction_amount", "close_auction_amount", "amount"],
};

interface DailyRecord {
  code: string;
  market?: string;
  name?: string;
  list_date?: string | null;
  basic_missing?: boolean;
  fetched_at?: string;
  source?: string;
  rows_raw?: Record<string, unknown>[];
  rows_hfq?: Record<string, unknown>[];
  basics?: Record<string, unknown> | null;
}

function lowerBound(sorted: string[], x: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function loadDailyRecords(env: FetchEnvelope): Promise<DailyRecord[]> {
  let out: DailyRecord[];
  const inline = env.records;
  if (Array.isArray(inline)) {
    out = inline as DailyRecord[];
  } else {
    const recordsPath = textOrNull(env.records_path);
    if (!recordsPath) throw new Error("取数结果缺少 records / records_path");
    const fs = await import("node:fs");
    const text = fs.readFileSync(recordsPath, "utf8");
    out = [];
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      const parsed = JSON.parse(s) as DailyRecord;
      if (parsed && typeof parsed === "object" && parsed.code) out.push(parsed);
    }
  }
  // 合并 basics（helper 在基本资料稍后成功时可补充；fixture 可直接给 env.basics 对象）
  const basicsMap = new Map<string, Record<string, unknown>>();
  const inlineBasics = env.basics;
  if (inlineBasics && typeof inlineBasics === "object" && !Array.isArray(inlineBasics)) {
    for (const [code, v] of Object.entries(inlineBasics as Record<string, unknown>)) {
      if (v && typeof v === "object") basicsMap.set(code, v as Record<string, unknown>);
    }
  }
  const basicsPath = textOrNull(env.basics_path);
  if (basicsPath) {
    try {
      const fs = await import("node:fs");
      const parsed = JSON.parse(fs.readFileSync(basicsPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [code, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (v && typeof v === "object") basicsMap.set(code, v as Record<string, unknown>);
        }
      }
    } catch {
      /* basics 文件缺失/损坏不阻塞每日 K 线；name/上市日走兜底 */
    }
  }
  if (basicsMap.size) {
    for (const rec of out) {
      if (!rec.basics && basicsMap.has(rec.code)) rec.basics = basicsMap.get(rec.code) ?? null;
    }
  }
  return out;
}

async function buildDailyRows(
  conn: SchemaConn,
  date: string,
  records: DailyRecord[],
  batchId: string,
  nowIso: string,
): Promise<{ rows: Record<string, unknown>[]; errors: string[] }> {
  const errors: string[] = [];
  const calRows = await conn.query(
    "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar WHERE trade_date <= CAST(? AS DATE) ORDER BY trade_date",
    [date],
  );
  const calDates = calRows.map((r) => normalizeIsoDate(textOrNull(r.d))).filter((x): x is string => Boolean(x));
  const dateIdx = calDates.indexOf(date);
  const prevDatesAll = dateIdx >= 0 ? calDates.slice(0, dateIdx) : calDates.filter((d) => d < date);
  const prev5 = prevDatesAll.slice(-5);
  const histRows = prev5.length
    ? await conn.query(
        `SELECT code, CAST(trade_date AS VARCHAR) AS td, name, list_date, is_st, is_suspended, close, pre_close, volume, adj_factor
           FROM daily WHERE trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)`,
        [prev5[0]!, prev5[prev5.length - 1]!],
      )
    : [];
  const history = new Map<string, Record<string, unknown>>();
  const lastByCode = new Map<string, Record<string, unknown>>();
  for (const r of histRows) {
    const td = normalizeIsoDate(String(r.td ?? "").slice(0, 10));
    const code = String(r.code ?? "");
    if (!td || !code) continue;
    const rec = {
      name: textOrNull(r.name),
      list_date: normalizeIsoDate(String(r.list_date ?? "").slice(0, 10)),
      is_st: r.is_st === null || r.is_st === undefined ? null : Number(r.is_st),
      is_suspended: r.is_suspended === null || r.is_suspended === undefined ? null : Number(r.is_suspended),
      close: toNum(r.close),
      pre_close: toNum(r.pre_close),
      volume: toNum(r.volume),
      adj_factor: toNum(r.adj_factor),
      date: td,
    };
    history.set(`${code}|${td}`, rec);
    const prev = lastByCode.get(code);
    if (!prev || td > String(prev.date)) lastByCode.set(code, rec);
  }
  // 对最近 5 日完全缺席的代码，补一次历史末行（长停牌/新上市）
  const missingLast = [...new Set(records.map((r) => r.code))].filter((c) => !lastByCode.has(c));
  if (missingLast.length && missingLast.length <= 2000) {
    const ph = missingLast.map(() => "?").join(",");
    const fallback = await conn.query(
      `SELECT code, CAST(trade_date AS VARCHAR) AS td, name, list_date, is_st, is_suspended, close, pre_close, volume, adj_factor
         FROM daily WHERE code IN (${ph}) AND trade_date < CAST(? AS DATE)
         QUALIFY row_number() OVER (PARTITION BY code ORDER BY trade_date DESC) = 1`,
      [...missingLast, date],
    );
    for (const r of fallback) {
      const td = normalizeIsoDate(String(r.td ?? "").slice(0, 10));
      const code = String(r.code ?? "");
      if (!td || !code) continue;
      lastByCode.set(code, {
        name: textOrNull(r.name),
        list_date: normalizeIsoDate(String(r.list_date ?? "").slice(0, 10)),
        is_st: r.is_st === null || r.is_st === undefined ? null : Number(r.is_st),
        is_suspended: r.is_suspended === null || r.is_suspended === undefined ? null : Number(r.is_suspended),
        close: toNum(r.close),
        pre_close: toNum(r.pre_close),
        volume: toNum(r.volume),
        adj_factor: toNum(r.adj_factor),
        date: td,
      });
    }
  }

  const rowByDate = new Map<string, Record<string, unknown>>();
  const hfqByDate = new Map<string, number | null>();
  const rows: Record<string, unknown>[] = [];
  for (const rec of records) {
    const code = String(rec.code ?? "");
    if (!/^\d{6}$/.test(code)) {
      errors.push(`${date} 非法代码: ${code}`);
      continue;
    }
    const rawList = Array.isArray(rec.rows_raw) ? rec.rows_raw : [];
    const raw = rawList.find((x) => String(x.date ?? "").slice(0, 10) === date);
    if (!raw) {
      errors.push(`${date} ${code}: 缺少 baostock 当日记录`);
      continue;
    }
    const hfq = (Array.isArray(rec.rows_hfq) ? rec.rows_hfq : []).find(
      (x) => String(x.date ?? "").slice(0, 10) === date,
    );
    const market = rec.market || marketOfCode(code);
    const last = lastByCode.get(code);
    const basics = rec.basics ?? null;
    let name = String(last?.name ?? "") || String(rec.name ?? "") || String(basics?.code_name ?? "") || "";
    let listDate: string | null =
      normalizeIsoDate(String(last?.list_date ?? "").slice(0, 10)) ??
      normalizeIsoDate(String(rec.list_date ?? "").slice(0, 10));
    if (basics && String(basics.ipoDate ?? "").trim()) {
      const ld = normalizeIsoDate(String(basics.ipoDate).slice(0, 10));
      if (ld) listDate = ld;
      if (!name) name = String(basics.code_name ?? "");
    }
    const tradestatus = String(raw.tradestatus ?? "");
    const isSuspended = tradestatus === "0" ? 1 : 0;
    const isStRaw = String(raw.isST ?? "");
    const isSt = isStRaw === "0" || isStRaw === "1" ? Number(isStRaw) : name.includes("ST") ? 1 : 0;
    const preClose = toNum(raw.preclose);
    const open = toNum(raw.open);
    const high = toNum(raw.high);
    const low = toNum(raw.low);
    const close = toNum(raw.close);
    const volume = isSuspended ? null : toNum(raw.volume);
    const amount = isSuspended ? null : toNum(raw.amount);
    const turnover = isSuspended ? null : toNum(raw.turn);
    let change: number | null = null;
    let pctChg: number | null = null;
    let amplitude: number | null = null;
    let avgPrice: number | null = null;
    if (!isSuspended) {
      change = close !== null && preClose !== null ? close - preClose : null;
      pctChg = change !== null && preClose ? (change / preClose) * 100 : null;
      amplitude = high !== null && low !== null && preClose ? ((high - low) / preClose) * 100 : null;
      avgPrice = amount !== null && volume ? amount / volume : null;
    }
    let limitRule: string;
    if (isSuspended) {
      limitRule = "suspended";
    } else {
      let nSince: number | null = null;
      if (listDate) {
        const lo = lowerBound(calDates, listDate);
        const hi = dateIdx >= 0 ? dateIdx : lowerBound(calDates, date) - 1;
        nSince = hi >= lo ? hi - lo + 1 : 0;
      }
      if (nSince !== null && nSince >= 1 && nSince <= 5) {
        limitRule = "new_listing_no_limit";
      } else if (!listDate && !last) {
        // 新股 basic 查询失败且无历史：保守按上市初期无涨跌幅限制处理，避免误判涨跌停
        limitRule = "new_listing_no_limit";
      } else {
        const bt = boardTypeOf(code);
        if (bt === "主板") limitRule = isSt ? "main_st_5" : "main_10";
        else if (bt === "创业板") limitRule = "chinext_20";
        else if (bt === "科创板") limitRule = "star_20";
        else limitRule = "main_10";
      }
    }
    const lpct = limitPctOf(limitRule);
    let limitUpPrice: number | null = null;
    let limitDownPrice: number | null = null;
    if (lpct !== null && preClose !== null) {
      limitUpPrice = floor2(preClose * (1 + lpct / 100));
      limitDownPrice = floor2(preClose * (1 - lpct / 100));
    }
    let limitUpFlag = 0;
    let limitDownFlag = 0;
    if (close !== null && limitUpPrice !== null) {
      limitUpFlag = close >= limitUpPrice - 0.0001 ? 1 : 0;
      limitDownFlag = limitDownPrice !== null && close <= limitDownPrice + 0.0001 ? 1 : 0;
    }
    let vr5: number | null = null;
    let vr5Reason: string | null = null;
    if (isSuspended) {
      vr5Reason = "suspended";
    } else {
      let priorDays: number | null = null;
      if (listDate) {
        const lo = lowerBound(calDates, listDate);
        const hi = dateIdx >= 0 ? dateIdx : lowerBound(calDates, date);
        priorDays = hi >= lo ? hi - lo : 0;
      }
      const vals: number[] = [];
      let ok = true;
      for (const d2 of prev5) {
        const h = history.get(`${code}|${d2}`);
        if (!h || Boolean(h.is_suspended) || h.volume === null || h.volume === undefined) {
          ok = false;
          break;
        }
        vals.push(Number(h.volume));
      }
      if (ok && vals.length === 5 && volume !== null && vals.reduce((a, b) => a + b, 0) > 0) {
        vr5 = volume / (vals.reduce((a, b) => a + b, 0) / 5);
      } else if (priorDays !== null && priorDays < 5) {
        vr5Reason = "insufficient_5d_history";
      } else {
        vr5Reason = "suspended_in_lookback";
      }
    }
    // adj_factor 延续现有后复权因子序列
    let adjFactor: number | null = null;
    const hfqClose = hfq ? toNum(hfq.close) : null;
    const prevFactor = toNum(last?.adj_factor);
    const prevClose = toNum(last?.close);
    if (prevFactor !== null && prevClose !== null && prevClose > 0 && preClose !== null && preClose > 0) {
      adjFactor = Math.abs(preClose - prevClose) < 1e-9 ? prevFactor : Number((prevFactor * prevClose / preClose).toFixed(6));
    } else if (hfqClose !== null && close !== null && close > 0) {
      adjFactor = Number((hfqClose / close).toFixed(6));
    } else if (listDate && listDate === date) {
      adjFactor = 1.0;
    }
    const fields: Record<string, unknown> = {
      code, market, trade_date: date, name, board_type: boardTypeOf(code),
      list_date: listDate, delist_date: null, is_st: isSt, is_suspended: isSuspended,
      price_carried_forward: isSuspended, pre_close: preClose, open, high, low, close,
      change, pct_chg: pctChg, amplitude, avg_price: avgPrice,
      limit_up_price: limitUpPrice, limit_down_price: limitDownPrice,
      limit_up_flag: limitUpFlag, limit_down_flag: limitDownFlag, limit_rule: limitRule,
      volume, amount, volume_ratio_5d: vr5, volume_ratio_source: null,
      turnover_rate: turnover, turnover_rate_free: null,
      total_shares: null, float_shares: null, total_mv: null, float_mv: null,
      pe_ttm: toNum(raw.peTTM), pe_static: null, pb: toNum(raw.pbMRQ),
      ps_ttm: toNum(raw.psTTM), pcf_ttm: toNum(raw.pcfNcfTTM),
      open_auction_price: null, open_auction_volume: null, open_auction_amount: null,
      close_auction_price: null, close_auction_volume: null, close_auction_amount: null,
      auction_volume_ratio: null, auction_amount_ratio: null,
      auction_derived_from: "",
      auction_flags: isSuspended ? "suspended;source_gap" : "source_gap",
      adj_factor: adjFactor, source_id: rec.source || "baostock",
      conflict_flag: 0, conflict_sources: "",
    };
    const mr: Record<string, string> = {};
    if (fields.delist_date === null) mr.delist_date = "not_delisted";
    if (!listDate) mr.list_date = "basic_unavailable";
    for (const k of ["float_mv", "float_shares", "pe_static", "total_mv", "total_shares", "turnover_rate_free", "volume_ratio_source"]) {
      mr[k] = "source_not_available";
    }
    const suspendedKeys = [
      "amount", "amplitude", "avg_price", "change", "pct_chg", "turnover_rate", "volume",
      "volume_ratio_5d", "limit_down_price", "limit_up_price",
    ];
    if (isSuspended) {
      for (const k of suspendedKeys) mr[k] = "suspended";
    } else {
      if (vr5 === null) mr.volume_ratio_5d = vr5Reason || "source_null";
      if (limitUpPrice === null) mr.limit_up_price = limitRule === "new_listing_no_limit" ? "no_price_limit" : "source_null";
      if (limitDownPrice === null) mr.limit_down_price = limitRule === "new_listing_no_limit" ? "no_price_limit" : "source_null";
    }
    for (const k of [
      "open", "high", "low", "close", "pre_close", "change", "pct_chg", "amplitude", "avg_price",
      "volume", "amount", "turnover_rate", "pe_ttm", "pb", "ps_ttm", "pcf_ttm", "adj_factor",
    ]) {
      if ((fields[k] === null || fields[k] === undefined) && !(k in mr)) mr[k] = "source_null";
    }
    for (const k of AUCTION_FIELDS) mr[k] = isSuspended ? "suspended" : "source_gap";
    fields.field_sources = JSON.stringify(FIELD_SOURCES);
    fields.derived_from = JSON.stringify(DERIVED_FROM);
    fields.batch_id = batchId;
    fields.fetched_at = rec.fetched_at || nowIso;
    fields.missing_reason = JSON.stringify(mr);
    rows.push(fields);
    history.set(`${code}|${date}`, {
      name, list_date: listDate, is_st: isSt, is_suspended: isSuspended,
      close, pre_close: preClose, volume, adj_factor: adjFactor, date,
    });
    const prev = lastByCode.get(code);
    if (!prev || date > String(prev.date)) {
      lastByCode.set(code, {
        name, list_date: listDate, is_st: isSt, is_suspended: isSuspended,
        close, pre_close: preClose, volume, adj_factor: adjFactor, date,
      });
    }
    rowByDate.set(code, fields);
    hfqByDate.set(code, hfqClose);
  }
  return { rows, errors };
}

export async function stageDaily(ctx: StageCtx): Promise<StageResult> {
  const { conn, date, opts, fetcher } = ctx;
  const existing = await countForDateAny(conn, "daily", "trade_date", date);
  const complete = await isTableComplete(conn, "daily", date);
  const basicMissingRow = await conn.query(
    "SELECT COUNT(*) AS n FROM daily WHERE trade_date = CAST(? AS DATE) AND missing_reason LIKE '%basic_unavailable%'",
    [date],
  );
  const basicMissingCount = Number(basicMissingRow[0]?.n ?? 0);
  if (ctx.dryRun) {
    if (!ctx.force && existing > 0 && complete && basicMissingCount === 0) {
      return skippedResult(date, "daily", "already_present", [], { existing_rows: existing });
    }
    return {
      ...emptyResult(date, "daily", "planned"),
      details: {
        existing_rows: existing, complete, basic_missing_rows: basicMissingCount,
        action: basicMissingCount > 0 ? "retry_basic_and_refresh_daily" : existing > 0 && !ctx.force ? "mark_complete_only" : "fetch_baostock",
      },
    };
  }
  if (!ctx.force && existing > 0 && complete && basicMissingCount === 0) {
    return skippedResult(date, "daily", "already_present", [], { existing_rows: existing });
  }
  if (!ctx.force && existing > 0 && !complete && basicMissingCount === 0) {
    await markCompleteIfNeeded(ctx, "daily", "baostock", "daily_update: 已有目标日行，补写完成水位");
    return skippedResult(date, "daily", "already_present_marker_refreshed", [], { existing_rows: existing });
  }
  if (!fetcher) return { ...emptyResult(date, "daily", "failed"), error: "fetcher 不可用" };
  const knownRows = await conn.query("SELECT DISTINCT code FROM daily");
  const knownCodes = knownRows.map((r) => String(r.code ?? "")).filter(Boolean);
  const env = await fetcher.run({
    task: "daily",
    date,
    args: { date, known_codes: knownCodes, force: ctx.force },
  });
  if (env.ok === false || env.status === "failed") {
    const r = emptyResult(date, "daily", "failed");
    r.gaps.push({ code: "daily_fetch_failed", message: String(env.error ?? "baostock 日K取数失败") });
    return r;
  }
  if (env.status === "partial") {
    const errors = Array.isArray(env.errors) ? env.errors : [];
    const r = emptyResult(date, "daily", "failed");
    r.gaps.push({
      code: "daily_fetch_partial",
      message: `baostock 日K部分失败(${errors.length} 只)，保留旧数据不写入`,
    });
    r.details = { errors: errors.slice(0, 10) };
    return r;
  }
  let records: DailyRecord[];
  try {
    records = await loadDailyRecords(env);
  } catch (e) {
    const r = emptyResult(date, "daily", "failed");
    r.gaps.push({ code: "daily_records_unreadable", message: e instanceof Error ? e.message : String(e) });
    return r;
  }
  if (!records.length) {
    const r = emptyResult(date, "daily", "failed");
    r.gaps.push({ code: "daily_empty", message: "日K返回空结果，不写入" });
    return r;
  }
  const seen = new Set<string>();
  const deduped: DailyRecord[] = [];
  for (const rec of records) {
    if (seen.has(rec.code)) continue;
    seen.add(rec.code);
    deduped.push(rec);
  }
  const { rows, errors } = await buildDailyRows(conn, date, deduped, ctx.batchId, ctx.nowIso);
  if (errors.length || !rows.length) {
    const r = emptyResult(date, "daily", "failed");
    r.gaps.push({
      code: "daily_build_incomplete",
      message: errors.length ? `日K有 ${errors.length} 只缺记录，保留旧数据不写入` : "日K无有效行",
    });
    r.details = { errors: errors.slice(0, 10) };
    return r;
  }
  try {
    await conn.run("BEGIN TRANSACTION");
    await conn.run(`DELETE FROM daily WHERE trade_date = ${sqlDateLit(date)}`);
    await insertRowsBatched(conn, "daily", DAILY_COLUMNS, rows, 150);
    await conn.run("COMMIT");
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    const r = emptyResult(date, "daily", "failed");
    r.gaps.push({ code: "daily_write_failed", message: e instanceof Error ? e.message : String(e) });
    return r;
  }
  ctx.dirty.daily = true;
  await markCompleteIfNeeded(ctx, "daily", "baostock", "daily_update baostock 日K");
  const r = emptyResult(date, "daily", "ok");
  r.rows_written = rows.length;
  r.written = { daily: rows.length };
  const basicErrors = Array.isArray(env.basic_errors) ? (env.basic_errors as unknown[]) : [];
  if (basicErrors.length) {
    r.gaps.push({
      code: "daily_basic_missing",
      message: `有 ${basicErrors.length} 只股票 basic 查询失败：按 universe name/保守涨跌停规则写入 daily，后续重跑重试 basic`,
    });
    r.notes = ["basic 失败不阻塞全市场日K；list_date 缺失时保守使用 new_listing_no_limit 并记 missing_reason=list_date:basic_unavailable"];
  }
  r.details = {
    source: "baostock", records: deduped.length, skipped_stocks: 0,
    basic_missing_count: basicErrors.length,
    refreshed_basic_missing_rows: basicMissingCount,
  };
  return r;
}

// ================================================================ auction
export async function stageAuction(ctx: StageCtx): Promise<StageResult> {
  const { conn, date } = ctx;
  const existing = await countForDateAny(conn, "auction", "trade_date", date);
  const complete = await isTableComplete(conn, "auction", date);
  if (ctx.dryRun) {
    if (!ctx.force && existing > 0 && complete) return skippedResult(date, "auction", "already_present", [], { existing_rows: existing });
    return { ...emptyResult(date, "auction", "planned"), details: { existing_rows: existing, complete, action: "build_gap_grid_from_daily" } };
  }
  if (!ctx.force && existing > 0 && complete) {
    return skippedResult(date, "auction", "already_present", [], { existing_rows: existing });
  }
  const dailyGrid = await conn.query("SELECT code, market, is_suspended FROM daily WHERE trade_date = CAST(? AS DATE)", [date]);
  if (!dailyGrid.length) {
    const r = emptyResult(date, "auction", "failed");
    r.gaps.push({ code: "daily_missing", message: "daily 无目标日网格，无法建立 auction 行" });
    return r;
  }
  const existingRows = await conn.query(
    `SELECT code, market, ${AUCTION_FIELDS.join(", ")} FROM auction WHERE trade_date = CAST(? AS DATE)`,
    [date],
  );
  const existingByKey = new Map<string, Record<string, unknown>>();
  const validKeys = new Set<string>();
  for (const r of existingRows) {
    const key = `${String(r.code)}|${String(r.market)}`;
    existingByKey.set(key, r);
    if (AUCTION_FIELDS.some((f) => r[f] !== null && r[f] !== undefined)) validKeys.add(key);
  }
  const grid = dailyGrid.map((r) => ({
    key: `${String(r.code)}|${String(r.market)}`,
    code: String(r.code),
    market: String(r.market),
    suspended: Number(r.is_suspended ?? 0) === 1,
  }));
  const toWrite: typeof grid = [];
  for (const g of grid) {
    if (validKeys.has(g.key)) continue; // 绝不覆盖已有有效竞价
    if (ctx.force) toWrite.push(g);
    else if (!existingByKey.has(g.key)) toWrite.push(g);
  }
  if (!toWrite.length) {
    await markCompleteIfNeeded(ctx, "auction", "daily_grid", "daily_update auction 网格补齐");
    return skippedResult(date, "auction", "no_missing_rows", [], { preserved_valid: validKeys.size, existing_rows: existingByKey.size });
  }
  const rows: Record<string, unknown>[] = toWrite.map((g) => {
    const fields: Record<string, unknown> = {
      code: g.code, market: g.market, trade_date: date,
      source_id: "daily_grid", derived_from: "min1.0930/1500", rule_version: "auction-v2",
      flags: g.suspended ? "suspended;source_gap" : "source_gap",
      batch_id: ctx.batchId, fetched_at: ctx.nowIso,
    };
    const mr: Record<string, string> = {};
    for (const f of AUCTION_FIELDS) {
      fields[f] = null;
      mr[f] = g.suspended ? "suspended" : "source_gap";
    }
    fields.missing_reason = JSON.stringify(mr);
    return fields;
  });
  try {
    await conn.run("BEGIN TRANSACTION");
    if (ctx.force) {
      const cond = toWrite
        .map((g) => `(code = ${sqlLit(g.code)} AND market = ${sqlLit(g.market)})`)
        .join(" OR ");
      if (cond) {
        await conn.run(`DELETE FROM auction WHERE trade_date = ${sqlDateLit(date)} AND (${cond})`);
      }
    }
    await insertRowsBatched(ctx.conn, "auction", AUCTION_COLUMNS, rows, 200);
    await conn.run("COMMIT");
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    const r = emptyResult(date, "auction", "failed");
    r.gaps.push({ code: "auction_write_failed", message: e instanceof Error ? e.message : String(e) });
    return r;
  }
  await markCompleteIfNeeded(ctx, "auction", "daily_grid", "daily_update auction 无可靠竞价源，按 daily 网格写 source_gap");
  const r = emptyResult(date, "auction", "ok");
  r.rows_written = rows.length;
  r.written = { auction: rows.length };
  r.details = { preserved_valid: validKeys.size, source_gap_rows: rows.length };
  r.notes = ["竞价源不可用时按 daily 网格建行，竞价字段 NULL + flags=source_gap，不填 0"];
  return r;
}

// ================================================================ pools
type PoolLog = [string, string, string, string, string, string, string, string, string];

function valStr(v: unknown): string {
  return v === null || v === undefined ? "None" : String(v);
}

function buildPoolsFromEnvelope(
  env: FetchEnvelope,
  date: string,
  dailyByCode: Map<string, Record<string, unknown>>,
  nowIso: string,
): { zt: Record<string, unknown>[]; zb: Record<string, unknown>[]; dt: Record<string, unknown>[]; logs: PoolLog[]; errors: string[]; rawRefs: Record<string, unknown> } {
  const errors: string[] = [];
  const logs: PoolLog[] = [];
  const out = {
    zt: [] as Record<string, unknown>[], zb: [] as Record<string, unknown>[], dt: [] as Record<string, unknown>[],
  };
  const pools = (env.pools ?? {}) as Record<string, Record<string, unknown>>;
  const rawRefs: Record<string, unknown> = {};
  const dateCompact = compactDate(date);
  const changedAt = nowIso;
  for (const key of ["zt", "zb", "dt"] as const) {
    const pool = pools[key];
    if (!pool || !Array.isArray(pool.rows)) {
      errors.push(`缺少 ${key} 池结果`);
      continue;
    }
    const pag = (pool.pagination ?? {}) as Record<string, unknown>;
    if (pag.complete !== true) {
      errors.push(`${key} 池分页未完成: ${JSON.stringify(pag)}`);
      continue;
    }
    if (pag.fetched !== undefined && Number(pag.fetched) !== (pool.rows as unknown[]).length) {
      errors.push(`${key} 池 fetched=${pag.fetched} 与行数 ${(pool.rows as unknown[]).length} 不一致`);
      continue;
    }
    rawRefs[key] = pool.raw_ref ?? null;
    const fetchTime = String(pool.fetched_at ?? nowIso);
    const rows = pool.rows as Record<string, unknown>[];
    for (const r of rows) {
      const rawDay = String(r["发生日期"] ?? "").replaceAll(".", "-");
      if (rawDay !== date) {
        errors.push(`${key} 池存在非目标日行: ${rawDay || "空"}`);
        break;
      }
      const code = String(r.sec_code ?? "");
      const name = String(r.sec_name ?? "");
      const market = String(r.market ?? "");
      if (isBjPoolRow(r)) {
        const table = key === "zt" ? "zt_pool" : key === "zb" ? "zb_pool" : "dt_pool";
        logs.push([table, dateCompact, code, "__row__", "present", "DROPPED_BJ", "rule",
          "北交所(920xxx/43/83/87)不保留（只要沪深创科创）", changedAt]);
        continue;
      }
      const d = dailyByCode.get(code);
      if (!d) {
        errors.push(`${key} 池股票 ${code} 在 ${date} daily 网格中缺失`);
        continue;
      }
      const close = toNum(d.close);
      const pctFull = toNum(d.pct_chg);
      const pct2 = pctFull !== null ? Number(pctFull.toFixed(2)) : null;
      const rawNow = toNum(r.now_price);
      const rawChg = toNum(r.chg);
      if (key === "zt") {
        const row: Record<string, unknown> = {
          date: dateCompact, 代码: code, 名称: name, 市场: market,
          最新价: close,
          封单金额: toNum(r["封单金额0#"]),
          首次涨停时间: r["首次涨停时间"] ?? null,
          最近涨停时间: r["最近涨停时间"] ?? null,
          涨停打开次数: toInt(r["涨停打开次数"]),
          涨停原因: r["涨停原因"] ?? null,
          连续涨停天数: toInt(r["连续涨停天数"]),
          几天几板: r["几天几板"] ?? null,
          板型: r["板型"] === null || r["板型"] === undefined ? "" : r["板型"],
          涨停成交额_万: toNum(r["涨停成交额(万)"]),
          涨停最大封单额_万: toNum(r["涨停最大封单额(万)"]),
          封成比: toNum(r["封成比"]),
          封单量: toNum(r["封单量"]),
          原因揭秘: r["原因揭秘"] ?? null,
          抓取时间: fetchTime,
          当日收盘: close,
          当日涨跌幅: pct2,
          收盘校验: "ok",
        };
        out.zt.push(row);
        const src = "baostock_daily";
        const rule = "baostock kdata close; pct=(close/pre_close-1)*100";
        if (rawNow !== null && close !== null && Math.abs(rawNow - close) > 0.005) {
          logs.push(["zt_pool", dateCompact, code, "最新价", String(rawNow), String(close), src, rule, changedAt]);
        }
        logs.push(["zt_pool", dateCompact, code, "当日收盘", "None", valStr(close), src, rule, changedAt]);
        logs.push(["zt_pool", dateCompact, code, "当日涨跌幅", "None", valStr(pct2), src, rule, changedAt]);
        logs.push(["zt_pool", dateCompact, code, "收盘校验", "None", "ok", src, rule, changedAt]);
      } else if (key === "zb") {
        const row: Record<string, unknown> = {
          date: dateCompact, 代码: code, 名称: name, 市场: market,
          最新价: close,
          首次涨停时间: r["首次涨停时间"] ?? null,
          最近涨停时间: r["最近涨停时间"] ?? null,
          涨停打开次数: toInt("涨停打开次数0#" in r ? r["涨停打开次数0#"] : r["涨停打开次数"]),
          涨停成交额_万: toNum(r["涨停成交额(万)"]),
          涨停最大封单额_万: toNum(r["涨停最大封单额(万)"]),
          原因揭秘: r["原因揭秘"] ?? null,
          抓取时间: fetchTime, 数据源: "通达信问小达", 更新时间: fetchTime,
          收盘价: close, 涨跌幅: pct2, 待补标记: null,
        };
        out.zb.push(row);
        const src = "baostock_daily";
        const rule = "baostock kdata close; pct=(close/pre_close-1)*100";
        if (rawNow !== null && close !== null && Math.abs(rawNow - close) > 0.005) {
          logs.push(["zb_pool", dateCompact, code, "最新价", String(rawNow), String(close), src, rule, changedAt]);
        }
        logs.push(["zb_pool", dateCompact, code, "收盘价", "None", valStr(close), src, rule, changedAt]);
        if (rawChg !== null && pct2 !== null && Math.abs(rawChg - pct2) > 0.005) {
          logs.push(["zb_pool", dateCompact, code, "涨跌幅", String(rawChg), String(pct2), src, rule, changedAt]);
        }
      } else {
        let industry: unknown = r["所属行业"] ?? null;
        if (typeof industry === "string") industry = industry.replace(/^@+|@+$/g, "");
        const row: Record<string, unknown> = {
          date: dateCompact, 代码: code, 名称: name, 市场: market, 所属行业: industry,
          封单金额: toNum(r["封单金额0#"]),
          首次跌停时间: r["首次跌停时间"] ?? null,
          最近跌停时间: r["最近跌停时间"] ?? null,
          跌停打开次数: toInt(r["跌停打开次数"]),
          短线主题名称: r["短线主题名称"] ?? null,
          连续跌停天数: toInt(r["连续跌停天数"]),
          板型: r["板型"] === null || r["板型"] === undefined ? "" : r["板型"],
          封单量: toNum(r["封单量"]),
          封成比: toNum(r["封成比"]),
          原因揭秘: r["原因揭秘"] ?? null,
          是否ST: d.is_st === null || d.is_st === undefined ? (name.includes("ST") ? 1 : 0) : Number(d.is_st),
          收盘价: close,
          涨跌幅: pctFull,
          成交额: toNum(d.amount),
          换手率: toNum(d.turnover_rate),
          流通市值: null,
          数据源: "通达信问小达",
          抓取时间: fetchTime,
        };
        out.dt.push(row);
        const src = "baostock_daily";
        const rule = "baostock kdata close/pct/amount/turnover; 涨跌幅=full pct_chg";
        if (rawNow !== null && close !== null && Math.abs(rawNow - close) > 0.005) {
          logs.push(["dt_pool", dateCompact, code, "收盘价", String(rawNow), String(close), src, rule, changedAt]);
        }
      }
    }
  }
  return { ...out, logs, errors, rawRefs };
}

export async function stagePools(ctx: StageCtx): Promise<StageResult> {
  const { conn, date, fetcher } = ctx;
  const tables = ["zt_pool", "zb_pool", "dt_pool"] as const;
  const existingCounts: Record<string, number> = {};
  const completeFlags: boolean[] = [];
  const dateCompact = compactDate(date);
  for (const t of tables) {
    existingCounts[t] = await countForDate(conn, t, "date", dateCompact);
    completeFlags.push(await isTableComplete(conn, t, date));
  }
  const allComplete = completeFlags.every(Boolean);
  if (ctx.dryRun) {
    if (!ctx.force && allComplete) return skippedResult(date, "pools", "already_complete", [], { existing_counts: existingCounts });
    return {
      ...emptyResult(date, "pools", "planned"),
      details: { existing_counts: existingCounts, complete: allComplete, action: "fetch_tdx_pools" },
    };
  }
  if (!ctx.force && allComplete) {
    return skippedResult(date, "pools", "already_complete", [], { existing_counts: existingCounts });
  }
  if (!fetcher) return { ...emptyResult(date, "pools", "failed"), error: "fetcher 不可用" };
  const dailyRows = await conn.query(
    "SELECT code, is_st, close, pct_chg, amount, turnover_rate FROM daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  if (!dailyRows.length) {
    const r = emptyResult(date, "pools", "failed");
    r.gaps.push({ code: "daily_missing", message: "daily 无目标日数据，三池无法回填价格" });
    return r;
  }
  const dailyByCode = new Map<string, Record<string, unknown>>();
  for (const r of dailyRows) dailyByCode.set(String(r.code ?? ""), r);
  const env = await fetcher.run({ task: "pools", date, args: { date } });
  if (env.ok === false || env.status === "failed") {
    const r = emptyResult(date, "pools", "failed");
    r.gaps.push({ code: "pools_fetch_failed", message: String(env.error ?? "通达信三池取数失败") });
    return r;
  }
  if (env.status === "partial") {
    const r = emptyResult(date, "pools", "failed");
    r.gaps.push({ code: "pools_fetch_partial", message: String(env.error ?? "通达信三池部分失败，保留旧数据") });
    return r;
  }
  const built = buildPoolsFromEnvelope(env, date, dailyByCode, ctx.nowIso);
  if (built.errors.length) {
    const r = emptyResult(date, "pools", "failed");
    r.gaps.push({ code: "pools_build_failed", message: built.errors.slice(0, 5).join("; ") });
    r.details = { errors: built.errors.slice(0, 10) };
    return r;
  }
  try {
    await conn.run("BEGIN TRANSACTION");
    for (const [table, cols, rows] of [
      ["zt_pool", ZT_POOL_COLUMNS, built.zt],
      ["zb_pool", ZB_POOL_COLUMNS, built.zb],
      ["dt_pool", DT_POOL_COLUMNS, built.dt],
    ] as const) {
      await conn.run(`DELETE FROM "${table}" WHERE date = ${sqlLit(dateCompact)}`);
      await insertRowsBatched(conn, table, cols, rows, 150);
    }
    // change_log：按目标日去重后追加
    const maxIdRow = (await conn.query("SELECT COALESCE(MAX(id), 0) AS m FROM change_log"))[0];
    let nextId = Number(maxIdRow?.m ?? 0) + 1;
    const existingLogs = await conn.query(
      "SELECT table_name, date, 代码, column_name, COALESCE(old_value, '') AS old_v, COALESCE(new_value, '') AS new_v, COALESCE(source, '') AS src FROM change_log WHERE date = ?",
      [dateCompact],
    );
    const seenLog = new Set<string>();
    for (const l of existingLogs) {
      seenLog.add(`${l.table_name}|${l.date}|${l.代码}|${l.column_name}|${l.old_v}|${l.new_v}|${l.src}`);
      if (l.column_name === "__row__") seenLog.add(`${l.table_name}|${l.date}|${l.代码}|__row__`);
    }
    const logRows: Record<string, unknown>[] = [];
    for (const [table, dt, code, col, oldV, newV, src, rule, ts] of built.logs) {
      const key = col === "__row__"
        ? `${table}|${dt}|${code}|__row__`
        : `${table}|${dt}|${code}|${col}|${oldV}|${newV}|${src}`;
      if (seenLog.has(key)) continue;
      seenLog.add(key);
      logRows.push({
        id: nextId++, table_name: table, date: dt, 代码: code, column_name: col,
        old_value: oldV, new_value: newV, source: src, rule, changed_at: ts,
      });
    }
    if (logRows.length) {
      await insertRowsBatched(conn, "change_log", [
        "id", "table_name", "date", "代码", "column_name", "old_value", "new_value", "source", "rule", "changed_at",
      ], logRows, 200);
    }
    await conn.run("COMMIT");
    ctx.dirty.pools = true;
    await markCompleteIfNeeded(ctx, "zt_pool", "tdx_wenda_mcp", "daily_update 通达信三池");
    await markCompleteIfNeeded(ctx, "zb_pool", "tdx_wenda_mcp", "daily_update 通达信三池");
    await markCompleteIfNeeded(ctx, "dt_pool", "tdx_wenda_mcp", "daily_update 通达信三池");
    const r = emptyResult(date, "pools", "ok");
    r.rows_written = built.zt.length + built.zb.length + built.dt.length;
    r.written = {
      zt_pool: built.zt.length, zb_pool: built.zb.length, dt_pool: built.dt.length,
      change_log: logRows.length,
    };
    r.details = { raw_refs: built.rawRefs, zero_dt: built.dt.length === 0 };
    r.notes = ["零跌停/空池日期仍写入表级完成水位"];
    return r;
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    const r = emptyResult(date, "pools", "failed");
    r.gaps.push({ code: "pools_write_failed", message: e instanceof Error ? e.message : String(e) });
    return r;
  }
}

// ================================================================ index
export interface IndexSpec {
  code: string;
  market: string;
  name: string;
  prefix: string;
  prefer: "tx" | "ths";
}

export const INDEX_SPECS: readonly IndexSpec[] = [
  { code: "000001", market: "SH", name: "上证指数", prefix: "sh000001", prefer: "tx" },
  { code: "000002", market: "SH", name: "上证A股", prefix: "sh000002", prefer: "tx" },
  { code: "399001", market: "SZ", name: "深证成指", prefix: "sz399001", prefer: "tx" },
  { code: "399006", market: "SZ", name: "创业板指", prefix: "sz399006", prefer: "tx" },
  { code: "000300", market: "SH", name: "沪深300", prefix: "sh000300", prefer: "tx" },
  { code: "000905", market: "SH", name: "中证500", prefix: "sh000905", prefer: "tx" },
  { code: "000852", market: "SH", name: "中证1000", prefix: "sh000852", prefer: "tx" },
  { code: "000688", market: "SH", name: "科创50", prefix: "sh000688", prefer: "tx" },
  { code: "899050", market: "BJ", name: "北证50", prefix: "bj899050", prefer: "ths" },
  { code: "399303", market: "SZ", name: "国证2000", prefix: "sz399303", prefer: "tx" },
];

function rowForTarget(rows: unknown, date: string): { row: Record<string, unknown> | null; prev: Record<string, unknown> | null } {
  if (!Array.isArray(rows)) return { row: null, prev: null };
  const normalized = rows
    .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object")
    .map((r) => ({ ...r, date: normalizeIsoDate(String(r.date ?? "").slice(0, 10)) }))
    .filter((r) => Boolean(r.date))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const target = normalized.find((r) => r.date === date) ?? null;
  const prev = [...normalized].reverse().find((r) => String(r.date) < date) ?? null;
  return { row: target, prev };
}

export async function stageIndex(ctx: StageCtx): Promise<StageResult> {
  const { conn, date, fetcher } = ctx;
  if (ctx.dryRun && !(await tableExists(conn, "index_daily"))) {
    return {
      ...emptyResult(date, "index", "planned"),
      details: { table_exists: false, action: "migration_would_create_index_daily_then_fetch" },
    };
  }
  const existingRows = await conn.query(
    "SELECT code, market FROM index_daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  const existingKeys = new Set(existingRows.map((r) => `${String(r.code)}|${String(r.market)}`));
  const missing = INDEX_SPECS.filter((s) => !existingKeys.has(`${s.code}|${s.market}`));
  const complete = await isTableComplete(conn, "index_daily", date);
  if (ctx.dryRun) {
    if (!ctx.force && missing.length === 0 && complete) return skippedResult(date, "index", "already_present", [], { existing: existingKeys.size });
    return {
      ...emptyResult(date, "index", "planned"),
      details: { existing_codes: existingKeys.size, missing_codes: ctx.force ? INDEX_SPECS.length : missing.length, complete, action: "fetch_tx_kline/ths_kline" },
    };
  }
  if (!ctx.force && missing.length === 0 && complete) {
    return skippedResult(date, "index", "already_present", [], { existing: existingKeys.size });
  }
  if (!ctx.force && missing.length === 0 && !complete) {
    await markCompleteIfNeeded(ctx, "index_daily", "tx_kline;ths_kline", "daily_update 10 指数已齐，补写完成水位");
    return skippedResult(date, "index", "already_present_marker_refreshed", [], { existing: existingKeys.size });
  }
  if (!fetcher) return { ...emptyResult(date, "index", "failed"), error: "fetcher 不可用" };
  const targetSpecs = ctx.force ? [...INDEX_SPECS] : missing;
  const start = addDaysIso(date, -14);
  const env = await fetcher.run({
    task: "index",
    date,
    args: { date, start, end: date, indices: targetSpecs },
  });
  const results = Array.isArray(env.results) ? (env.results as Record<string, unknown>[]) : [];
  const missingEnv = Array.isArray(env.missing) ? (env.missing as Record<string, unknown>[]) : [];
  if (!results.length && env.ok === false) {
    const r = emptyResult(date, "index", "failed");
    r.gaps.push({ code: "index_fetch_failed", message: String(env.error ?? "指数取数失败") });
    return r;
  }
  const writtenRows: Record<string, unknown>[] = [];
  const gaps: StageGap[] = [];
  for (const res of results) {
    const code = String(res.code ?? "");
    const spec = INDEX_SPECS.find((s) => s.code === code);
    if (!spec) continue;
    const { row, prev } = rowForTarget(res.rows, date);
    if (!row) {
      gaps.push({ code: "index_target_row_missing", message: `${spec.name}(${code}) 返回中无目标日行` });
      continue;
    }
    let preClose = prev ? toNum(prev.close) : null;
    if (preClose === null) {
      const prevDb = await conn.query(
        `SELECT close FROM index_daily WHERE code = ? AND market = ? AND trade_date < CAST(? AS DATE) ORDER BY trade_date DESC LIMIT 1`,
        [code, spec.market, date],
      );
      preClose = prevDb.length ? toNum(prevDb[0]?.close) : null;
    }
    const close = toNum(row.close);
    const high = toNum(row.high);
    const low = toNum(row.low);
    const pct = close !== null && preClose ? ((close / preClose - 1) * 100) : null;
    const amp = high !== null && low !== null && preClose ? ((high - low) / preClose) * 100 : null;
    const missingFields: Record<string, string> = {};
    if (preClose === null) missingFields.pre_close = "no_previous_close";
    if (pct === null) missingFields.pct_chg = preClose ? "source_null" : "no_previous_close";
    if (amp === null) missingFields.amplitude = "source_null";
    writtenRows.push({
      code, name: String(res.name ?? spec.name), market: spec.market, trade_date: date,
      open: toNum(row.open), high, low, close, pre_close: preClose,
      volume: toNum(row.volume), amount: toNum(row.amount),
      pct_chg: pct === null ? null : Number(pct.toFixed(4)),
      amplitude: amp === null ? null : Number(amp.toFixed(4)),
      source_id: String(res.source_id ?? res.endpoint ?? "tx_kline"),
      endpoint: String(res.endpoint ?? res.source_id ?? "tx_kline"),
      fetched_at: String(res.fetched_at ?? ctx.nowIso),
      batch_id: ctx.batchId,
      raw_ref: res.raw_ref ? String(res.raw_ref) : null,
      missing_reason: Object.keys(missingFields).length ? JSON.stringify(missingFields) : null,
    });
  }
  for (const m of missingEnv) {
    const code = String(m.code ?? "");
    const spec = INDEX_SPECS.find((s) => s.code === code);
    gaps.push({
      code: "index_missing",
      message: `${spec?.name ?? code}(${code}) 未取到: ${JSON.stringify(m.attempts ?? m.reason ?? "unknown").slice(0, 300)}`,
    });
  }
  for (const s of targetSpecs) {
    if (!results.some((r) => String(r.code) === s.code) && !missingEnv.some((m) => String(m.code) === s.code)) {
      gaps.push({ code: "index_missing", message: `${s.name}(${s.code}) 未返回结果` });
    }
  }
  if (writtenRows.length) {
    try {
      await conn.run("BEGIN TRANSACTION");
      for (const r of writtenRows) {
        await conn.run(
          `DELETE FROM index_daily WHERE code = ${sqlLit(r.code)} AND market = ${sqlLit(r.market)} AND trade_date = ${sqlDateLit(date)}`,
        );
      }
      await insertRowsBatched(conn, "index_daily", [
        "code", "name", "market", "trade_date", "open", "high", "low", "close", "pre_close",
        "volume", "amount", "pct_chg", "amplitude", "source_id", "endpoint", "fetched_at",
        "batch_id", "raw_ref", "missing_reason",
      ], writtenRows, 50);
      await conn.run("COMMIT");
    } catch (e) {
      await conn.run("ROLLBACK").catch(() => undefined);
      const r = emptyResult(date, "index", "failed");
      r.gaps.push({ code: "index_write_failed", message: e instanceof Error ? e.message : String(e) });
      return r;
    }
  }
  const finalRows = await conn.query(
    "SELECT code, market FROM index_daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  const finalKeys = new Set(finalRows.map((r) => `${String(r.code)}|${String(r.market)}`));
  const stillMissing = INDEX_SPECS.filter((s) => !finalKeys.has(`${s.code}|${s.market}`));
  let status: StageResult["status"] = "ok";
  if (stillMissing.length) status = writtenRows.length || existingKeys.size ? "partial" : "failed";
  if (status === "ok") await markCompleteIfNeeded(ctx, "index_daily", "tx_kline;ths_kline", "daily_update 10 指数");
  const r = emptyResult(date, "index", status);
  r.rows_written = writtenRows.length;
  r.written = { index_daily: writtenRows.length };
  r.gaps = gaps;
  r.details = { existing_before: existingKeys.size, missing_before: targetSpecs.map((s) => s.code), still_missing: stillMissing.map((s) => s.code) };
  return r;
}

// ================================================================ fund
export function normalizeFundCode(code: string): string | null {
  const c = code.trim();
  if (!/^\d{6}$/.test(c)) return null;
  if (!/^(15|16|18|50|51|52|56|58)/.test(c)) return null;
  return c;
}

function fundMarket(code: string): string {
  return code.startsWith("5") ? "SH" : "SZ";
}

function fundPrefix(code: string): string {
  return `${fundMarket(code).toLowerCase()}${code}`;
}

export async function stageFund(ctx: StageCtx): Promise<StageResult> {
  const { conn, date, fetcher, opts } = ctx;
  const codes = opts.fundCodes;
  if (!codes.length) {
    const r = skippedResult(date, "fund", "fund_codes_not_configured", [
      { code: "fund_codes_not_configured", message: "未提供 --fund-codes / --fund-codes-file / ASTOCK_FUND_CODES；跳过 fund 阶段" },
    ]);
    r.notes = ["fund 代码清单只从调用参数或本地私有配置读取，不写入仓库/测试夹具"];
    return r;
  }
  const requiredPairs = codes.flatMap((code) => ["none", "qfq"].map((adjustment) => ({ code, adjustment })));
  if (ctx.dryRun && !(await tableExists(conn, "fund_daily"))) {
    return {
      ...emptyResult(date, "fund", "planned"),
      details: { table_exists: false, pairs_required: requiredPairs.length, action: "migration_would_create_fund_daily_then_fetch" },
    };
  }
  const existingRows = await conn.query(
    "SELECT code, adjustment FROM fund_daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  const existingKeys = new Set(existingRows.map((r) => `${String(r.code)}|${String(r.adjustment)}`));
  const missingPairs = requiredPairs.filter((p) => !existingKeys.has(`${p.code}|${p.adjustment}`));
  const complete = await isTableComplete(conn, "fund_daily", date);
  if (ctx.dryRun) {
    if (!ctx.force && missingPairs.length === 0 && complete) {
      return skippedResult(date, "fund", "already_complete", [], { codes: codes.length, existing_pairs: existingKeys.size });
    }
    return {
      ...emptyResult(date, "fund", "planned"),
      details: { codes: codes.length, existing_pairs: existingKeys.size, missing_pairs: ctx.force ? requiredPairs.length : missingPairs.length, complete },
    };
  }
  if (!ctx.force && missingPairs.length === 0 && complete) {
    return skippedResult(date, "fund", "already_complete", [], { codes: codes.length, existing_pairs: existingKeys.size });
  }
  if (!ctx.force && missingPairs.length === 0 && !complete) {
    await markCompleteIfNeeded(ctx, "fund_daily", "tx_kline;ths_kline", "daily_update fund 已齐，补写完成水位");
    return skippedResult(date, "fund", "already_complete_marker_refreshed", [], { codes: codes.length, existing_pairs: existingKeys.size });
  }
  if (!fetcher) return { ...emptyResult(date, "fund", "failed"), error: "fetcher 不可用" };
  const pairsToFetch = ctx.force ? requiredPairs : missingPairs;
  const start = addDaysIso(date, -14);
  let env: FetchEnvelope;
  try {
    env = await fetcher.run({
      task: "fund",
      date,
      args: {
        date, start, end: date,
        pairs: pairsToFetch.map((p) => ({ code: p.code, adjustment: p.adjustment, market: fundMarket(p.code), prefix: fundPrefix(p.code) })),
      },
    });
  } catch {
    const r = emptyResult(date, "fund", "failed");
    r.gaps.push({ code: "fund_fetch_failed", message: "基金日线取数异常(不打印代码/键值)" });
    return r;
  }
  const results = Array.isArray(env.results) ? (env.results as Record<string, unknown>[]) : [];
  const missingEnv = Array.isArray(env.missing) ? (env.missing as Record<string, unknown>[]) : [];
  if (!results.length && env.ok === false) {
    const r = emptyResult(date, "fund", "failed");
    r.gaps.push({ code: "fund_fetch_failed", message: "基金日线取数失败(原始错误见本地取数记录；不打印代码)" });
    return r;
  }
  const names = new Map<string, string>();
  const existingNameRows = await conn.query("SELECT DISTINCT code, name FROM fund_daily WHERE name IS NOT NULL");
  for (const r of existingNameRows) names.set(String(r.code), String(r.name));
  const writtenRows: Record<string, unknown>[] = [];
  const gaps: StageGap[] = [];
  let targetRowMissing = 0;
  for (const res of results) {
    const code = String(res.code ?? "");
    const adjustment = String(res.adjustment ?? "none");
    if (adjustment !== "none" && adjustment !== "qfq") continue;
    const { row, prev } = rowForTarget(res.rows, date);
    if (!row) {
      targetRowMissing += 1;
      continue;
    }
    let preClose = prev ? toNum(prev.close) : null;
    if (preClose === null) {
      const prevDb = await conn.query(
        "SELECT close FROM fund_daily WHERE code = ? AND adjustment = ? AND trade_date < CAST(? AS DATE) ORDER BY trade_date DESC LIMIT 1",
        [code, adjustment, date],
      );
      preClose = prevDb.length ? toNum(prevDb[0]?.close) : null;
    }
    const close = toNum(row.close);
    const open = toNum(row.open);
    const high = toNum(row.high);
    const low = toNum(row.low);
    const amount = toNum(row.amount);
    const pct = close !== null && preClose ? ((close / preClose - 1) * 100) : null;
    const missingFields: Record<string, string> = {};
    if (preClose === null) missingFields.pre_close = "no_previous_close";
    if (amount === null) missingFields.amount = "source_null";
    if (!open || !high || !low || !close) {
      for (const [k, v] of [["open", open], ["high", high], ["low", low], ["close", close]] as const) {
        if (v === null) missingFields[k] = "source_null";
      }
    }
    const name = String(res.name ?? names.get(code) ?? "") || null;
    writtenRows.push({
      code, name, market: String(res.market ?? fundMarket(code)), trade_date: date,
      open, high, low, close, pre_close: preClose,
      volume: toNum(row.volume), amount,
      pct_chg: pct === null ? null : Number(pct.toFixed(4)),
      adjustment,
      source_id: String(res.source_id ?? res.endpoint ?? "tx_kline"),
      endpoint: String(res.endpoint ?? res.source_id ?? "tx_kline"),
      fetched_at: String(res.fetched_at ?? ctx.nowIso),
      batch_id: ctx.batchId,
      raw_ref: res.raw_ref ? String(res.raw_ref) : null,
      missing_reason: Object.keys(missingFields).length ? JSON.stringify(missingFields) : null,
      status: open !== null && high !== null && low !== null && close !== null && amount !== null ? "ok" : "partial",
    });
  }
  if (targetRowMissing > 0) {
    gaps.push({ code: "fund_target_row_missing", message: `有 ${targetRowMissing} 个基金/复权口径返回中无目标日行(不打印代码)` });
  }
  if (missingEnv.length > 0) {
    gaps.push({ code: "fund_missing", message: `有 ${missingEnv.length} 个基金代码/复权口径未取到(不打印代码)` });
  }
  if (writtenRows.length) {
    try {
      await conn.run("BEGIN TRANSACTION");
      for (const r of writtenRows) {
        await conn.run(
          `DELETE FROM fund_daily WHERE code = ${sqlLit(r.code)} AND adjustment = ${sqlLit(r.adjustment)} AND trade_date = ${sqlDateLit(date)}`,
        );
      }
      await insertRowsBatched(conn, "fund_daily", [
        "code", "name", "market", "trade_date", "open", "high", "low", "close", "pre_close",
        "volume", "amount", "pct_chg", "adjustment", "source_id", "endpoint", "fetched_at",
        "batch_id", "raw_ref", "missing_reason", "status",
      ], writtenRows, 50);
      await conn.run("COMMIT");
    } catch (e) {
      await conn.run("ROLLBACK").catch(() => undefined);
      const r = emptyResult(date, "fund", "failed");
      r.gaps.push({ code: "fund_write_failed", message: "fund_daily 写入失败已回滚，保留旧数据(不打印代码/键值)" });
      return r;
    }
  }
  const finalRows = await conn.query(
    "SELECT code, adjustment FROM fund_daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  const finalKeys = new Set(finalRows.map((r) => `${String(r.code)}|${String(r.adjustment)}`));
  const stillMissing = requiredPairs.filter((p) => !finalKeys.has(`${p.code}|${p.adjustment}`));
  let status: StageResult["status"] = "ok";
  if (stillMissing.length) status = writtenRows.length || existingKeys.size ? "partial" : "failed";
  if (status === "ok") await markCompleteIfNeeded(ctx, "fund_daily", "tx_kline;ths_kline", "daily_update ETF/LOF 日线");
  const r = emptyResult(date, "fund", status);
  r.rows_written = writtenRows.length;
  r.written = { fund_daily: writtenRows.length };
  r.gaps = gaps.slice(0, 10);
  r.details = {
    codes_count: codes.length,
    pairs_required: requiredPairs.length,
    pairs_written: writtenRows.length,
    still_missing_count: stillMissing.length,
  };
  return r;
}

// ================================================================ derived
async function poolDateCovered(conn: SchemaConn, table: "zt_pool" | "zb_pool", date: string): Promise<boolean> {
  if (!(await tableExists(conn, table))) return false;
  try {
    const row = (await conn.query(`SELECT MIN(date) AS mi, MAX(date) AS ma FROM "${table}"`))[0];
    const mi = normalizeIsoDate(String(row?.mi ?? "").slice(0, 10));
    const ma = normalizeIsoDate(String(row?.ma ?? "").slice(0, 10));
    if (!mi) return false;
    const wm = await tableCompletionWatermark(conn, table);
    const effMax = ma && wm ? (wm > ma ? wm : ma) : (wm ?? ma);
    return Boolean(effMax && date >= mi && date <= effMax);
  } catch {
    return false;
  }
}

export async function stageDerived(ctx: StageCtx): Promise<StageResult> {
  const { conn, date } = ctx;
  const completeFlags = {
    breadth: await isTableComplete(conn, "market_breadth", date),
    readings: await isTableComplete(conn, "app_daily_readings", date),
    settled: await isTableComplete(conn, "app_settled_pool", date),
  };
  const dailyCount = await countForDateAny(conn, "daily", "trade_date", date);
  let breadthCount = 0;
  if (await tableExists(conn, "market_breadth")) {
    const breadthRows = await conn.query(
      "SELECT COUNT(*) AS n FROM market_breadth WHERE date = CAST(? AS DATE)",
      [date],
    );
    breadthCount = Number(breadthRows[0]?.n ?? 0);
  }
  if (ctx.dryRun) {
    const allComplete = completeFlags.breadth && completeFlags.readings && completeFlags.settled;
    if (!ctx.force && !ctx.dirty.daily && !ctx.dirty.pools && allComplete && breadthCount >= 2) {
      return skippedResult(date, "derived", "already_complete", [], { daily_rows: dailyCount, breadth_rows: breadthCount });
    }
    return {
      ...emptyResult(date, "derived", "planned"),
      details: { daily_rows: dailyCount, breadth_rows: breadthCount, complete: completeFlags, action: "recompute market_breadth/app_daily_readings/app_settled_pool" },
      gaps: dailyCount > 0 ? [] : [{ code: "daily_missing", message: "daily 无目标日数据，derived 需先完成 daily" }],
    };
  }
  if (ctx.dependencyFailures.daily) {
    const r = emptyResult(date, "derived", "failed");
    r.gaps.push({ code: "dependency_daily_failed", message: "daily 阶段失败，derived 不写入（保留旧值）" });
    return r;
  }
  if (ctx.dependencyFailures.pools) {
    const r = emptyResult(date, "derived", "failed");
    r.gaps.push({ code: "dependency_pools_failed", message: "pools 阶段失败，derived 不写入（保留旧值）" });
    return r;
  }
  if (!dailyCount) {
    const r = emptyResult(date, "derived", "failed");
    r.gaps.push({ code: "daily_missing", message: "daily 无目标日数据，无法派生" });
    return r;
  }
  const allComplete = completeFlags.breadth && completeFlags.readings && completeFlags.settled;
  if (
    !ctx.force && !ctx.dirty.daily && !ctx.dirty.pools && allComplete &&
    breadthCount >= 2
  ) {
    return skippedResult(date, "derived", "already_complete", [], { daily_rows: dailyCount });
  }
  // 1) 计算 market_breadth（先算不写，等 app 预计算成功后再落盘）
  const daily = await conn.query(
    "SELECT is_st, is_suspended, pct_chg, limit_up_flag, limit_down_flag FROM daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  if (!daily.length) {
    const r = emptyResult(date, "derived", "failed");
    r.gaps.push({ code: "daily_missing", message: "daily 无目标日数据" });
    return r;
  }
  const breadthOut: Record<string, unknown>[] = [];
  let missingPct = 0;
  for (const r of daily) {
    if (Number(r.is_suspended ?? 0) !== 1 && toNum(r.pct_chg) === null) missingPct += 1;
  }
  for (const caliber of ["hs_a_ex_st", "hs_a_incl_st"] as const) {
    const includeSt = caliber === "hs_a_incl_st";
    let up = 0, down = 0, flat = 0, suspended = 0, limitUp = 0, limitDown = 0;
    for (const r of daily) {
      if (!includeSt && Number(r.is_st ?? 0) === 1) continue;
      if (Number(r.is_suspended ?? 0) === 1) {
        suspended += 1;
        continue;
      }
      const pct = toNum(r.pct_chg);
      if (pct === null) continue;
      if (pct > 0) up += 1;
      else if (pct < 0) down += 1;
      else flat += 1;
      if (Number(r.limit_up_flag ?? 0) === 1) limitUp += 1;
      if (Number(r.limit_down_flag ?? 0) === 1) limitDown += 1;
    }
    const total = up + down + flat;
    const mr: Record<string, string> = {};
    if (total === 0) mr.up_ratio = "no_trading_rows";
    if (missingPct > 0) mr.pct_chg = `non_suspended_missing_pct_chg:${missingPct}`;
    breadthOut.push({
      date, caliber, universe: "沪深A股", include_st: includeSt,
      total, up, down, flat, suspended, limit_up: limitUp, limit_down: limitDown,
      up_ratio: total > 0 ? Number((up / total).toFixed(6)) : null,
      rule_version: "breadth-v1", source_id: "derived;daily", computed_at: ctx.nowIso,
      missing_reason: Object.keys(mr).length ? JSON.stringify(mr) : null,
    });
  }
  // 2) app_daily_readings / app_settled_pool（复用 history_precompute）
  // 调用前先判定 zt/zb 表级完成覆盖：覆盖不足时不调用 precompute（避免 DELETE 已有有效行）
  const ztWm = await tableCompletionWatermark(conn, "zt_pool");
  const zbWm = await tableCompletionWatermark(conn, "zb_pool");
  const ztCovered = await poolDateCovered(conn, "zt_pool", date);
  const zbCovered = await poolDateCovered(conn, "zb_pool", date);
  let pre: { dates: number; daily_rows: number; settled_rows: number; preserved_ok_dates?: string[] } | null = null;
  if (ztCovered && zbCovered) {
    try {
      pre = await buildShortlinePrecomputed(
        {
          query: (sql, params = []) => conn.query(sql, params),
          run: async (sql) => {
            await conn.run(sql);
          },
        },
        {
          start: date,
          end: date,
          declaredMax: { zt_pool: ztWm, zb_pool: zbWm },
          preserveExistingOk: true,
        },
      );
    } catch (e) {
      const r = emptyResult(date, "derived", "failed");
      r.gaps.push({ code: "derived_precompute_failed", message: e instanceof Error ? e.message : String(e) });
      return r;
    }
  }

  // 写 market_breadth（先删后插；它只依赖 daily，失败不影响下面 app 判断）
  try {
    await conn.run("BEGIN TRANSACTION");
    await conn.run(`DELETE FROM market_breadth WHERE date = ${sqlDateLit(date)}`);
    await insertRowsBatched(conn, "market_breadth", [
      "date", "caliber", "universe", "include_st", "total", "up", "down", "flat", "suspended",
      "limit_up", "limit_down", "up_ratio", "rule_version", "source_id", "computed_at", "missing_reason",
    ], breadthOut, 10);
    await conn.run("COMMIT");
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    const r = emptyResult(date, "derived", "failed");
    r.gaps.push({ code: "market_breadth_write_failed", message: e instanceof Error ? e.message : String(e) });
    return r;
  }
  await markCompleteIfNeeded(ctx, "market_breadth", "derived;daily", "daily_update market_breadth");

  if (!pre || !pre.dates) {
    // 池表覆盖不足 / 交易日历无目标日 / 预计算未产出目标日：
    // 不调用 precompute 覆盖行；不伪造 0；写 partial(NULL) 前先检查已有有效派生行。
    const existingRows = await conn.query(
      `SELECT status, limit_up, highest_board, broken_rate, money_effect_median, loss_deep5_count,
              money_effect_sample, promotion_base, promotion_promoted, promotion_1to2
         FROM app_daily_readings WHERE date = CAST(? AS DATE)`,
      [date],
    );
    const existing = existingRows[0];
    const existingValid = Boolean(
      existing &&
        (String(existing.status) === "ok" ||
          existing.limit_up !== null ||
          existing.highest_board !== null ||
          existing.broken_rate !== null ||
          existing.money_effect_median !== null ||
          existing.loss_deep5_count !== null ||
          existing.promotion_1to2 !== null),
    );
    let wrotePartial = false;
    if (!existingValid) {
      const calPrev = await conn.query(
        "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar WHERE trade_date < CAST(? AS DATE) ORDER BY trade_date DESC LIMIT 1",
        [date],
      );
      const prevDate = calPrev.length ? normalizeIsoDate(String(calPrev[0]?.d ?? "")) : null;
      try {
        await conn.run("BEGIN TRANSACTION");
        await conn.run(`DELETE FROM app_daily_readings WHERE date = ${sqlDateLit(date)}`);
        await insertRowsBatched(conn, "app_daily_readings", [
          "date", "prev_date", "limit_up", "highest_board", "broken_rate", "money_effect_median",
          "loss_deep5_count", "money_effect_sample", "promotion_base", "promotion_promoted",
          "promotion_1to2", "zt_source", "zb_source", "source_date", "computed_at", "status", "note",
        ], [{
          date, prev_date: prevDate, limit_up: null, highest_board: null, broken_rate: null,
          money_effect_median: null, loss_deep5_count: null, money_effect_sample: null,
          promotion_base: null, promotion_promoted: null, promotion_1to2: null,
          zt_source: null, zb_source: null, source_date: date, computed_at: ctx.nowIso,
          status: "partial",
          note: "交易日历/池表覆盖不足，缺数保持 NULL(不伪造 0)",
        }], 10);
        await conn.run("COMMIT");
        wrotePartial = true;
      } catch (e) {
        await conn.run("ROLLBACK").catch(() => undefined);
        const r = emptyResult(date, "derived", "failed");
        r.gaps.push({ code: "derived_partial_write_failed", message: e instanceof Error ? e.message : String(e) });
        return r;
      }
    }
    const r = emptyResult(date, "derived", "partial");
    r.rows_written = breadthOut.length + (wrotePartial ? 1 : 0);
    r.written = { market_breadth: breadthOut.length, app_daily_readings: wrotePartial ? 1 : 0, app_settled_pool: 0 };
    r.gaps.push({
      code: "pools_not_covered_for_date",
      message: existingValid
        ? "池表覆盖不足/预计算未覆盖目标日，保留已有有效 app_daily_readings 与 app_settled_pool；不标记 app 表完成"
        : "池表覆盖不足/预计算未覆盖目标日，写 partial(NULL) app_daily_readings；不标记 app 表完成",
    });
    r.details = {
      dates: 0, fallback_partial: true, existing_preserved: existingValid,
      pools_covered: { zt: ztCovered, zb: zbCovered },
    };
    return r;
  }

  const appRows = await conn.query(
    `SELECT status, note, limit_up, highest_board, broken_rate, money_effect_median, loss_deep5_count,
            money_effect_sample, promotion_base, promotion_promoted, promotion_1to2, zt_source, zb_source
       FROM app_daily_readings WHERE date = CAST(? AS DATE)`,
    [date],
  );
  const appRow = appRows[0];
  const appStatus = appRow ? String(appRow.status ?? "") : "";
  const appOk = appStatus === "ok";
  const preserved = Boolean(pre.preserved_ok_dates?.includes(date));
  const canMark = appOk && !preserved;
  if (canMark) {
    await markCompleteIfNeeded(ctx, "app_daily_readings", "derived;zt_pool;zb_pool;daily", "daily_update app_daily_readings");
    await markCompleteIfNeeded(ctx, "app_settled_pool", "derived;zt_pool;daily;stock_industry", "daily_update app_settled_pool");
  }
  const r = emptyResult(date, "derived", canMark ? "ok" : "partial");
  r.rows_written = breadthOut.length + pre.daily_rows + pre.settled_rows;
  r.written = {
    market_breadth: breadthOut.length,
    app_daily_readings: pre.daily_rows,
    app_settled_pool: pre.settled_rows,
  };
  if (preserved) {
    r.gaps.push({
      code: "existing_ok_preserved_partial",
      message: "新预计算结果为 partial，已保留已有有效 app_daily_readings/app_settled_pool 行，不标记完成",
    });
  } else if (!appOk) {
    r.gaps.push({
      code: "app_daily_readings_partial",
      message: `app_daily_readings 状态为 ${appStatus || "缺失"}（${String(appRow?.note ?? "缺数保持 NULL")}），不标记 app 表完成`,
    });
  }
  r.details = {
    dates: pre.dates, range_start: date, range_end: date,
    app_status: appStatus || null, app_marked_complete: canMark,
    preserved_existing_ok: preserved,
  };
  return r;
}

// ================================================================ lhb
function sha1(s: string): string {
  return crypto.createHash("sha1").update(s, "utf8").digest("hex");
}

interface LhbBuild {
  events: Record<string, unknown>[];
  seats: Record<string, unknown>[];
  institution: Record<string, unknown>[];
  rawEvents: number;
  aEvents: number;
  errors: string[];
}

async function buildLhbRows(
  conn: SchemaConn,
  date: string,
  env: FetchEnvelope,
  batchId: string,
  nowIso: string,
): Promise<LhbBuild> {
  const errors: string[] = [];
  const docs = (env.documents ?? {}) as Record<string, Record<string, unknown>>;
  const need = ["events", "seats_buy", "seats_sell", "institution"];
  for (const k of need) {
    if (!docs[k] || !Array.isArray(docs[k]!.rows)) {
      errors.push(`缺少龙虎榜文档 ${k}`);
    }
  }
  if (errors.length) return { events: [], seats: [], institution: [], rawEvents: 0, aEvents: 0, errors };
  const knownRows = await tableExists(conn, "lhb_events")
    ? await conn.query("SELECT DISTINCT reason_raw, reason_norm FROM lhb_events")
    : [];
  const knownReasons = new Map<string, string>();
  for (const r of knownRows) knownReasons.set(String(r.reason_raw ?? ""), String(r.reason_norm ?? ""));
  const eventsDoc = docs.events!;
  const buyDoc = docs.seats_buy!;
  const sellDoc = docs.seats_sell!;
  const instDoc = docs.institution!;
  const fetchedAt = String(eventsDoc.fetched_at ?? nowIso);
  const rawEvents = eventsDoc.rows as Record<string, unknown>[];
  const aEvents = rawEvents.filter((e) => {
    const stype = String(e.SECURITY_TYPE_CODE ?? "");
    const code = String(e.SECURITY_CODE ?? "");
    if (stype) return stype === "058001001";
    return !/^(200|201|900|901|110|113|123|127|128)/.test(code);
  });
  const eventByKey = new Map<string, Record<string, unknown>>();
  for (const e of aEvents) {
    const key = `${String(e.SECURITY_CODE ?? "")}|${String(e.TRADE_ID ?? "")}|${String(e.EXPLANATION ?? "")}`;
    eventByKey.set(key, e);
  }
  const seats: Record<string, unknown>[] = [];
  const seatCounts = new Map<string, number>();
  for (const [side, doc, amtCol] of [
    ["BUY", buyDoc, "BUY"],
    ["SELL", sellDoc, "SELL"],
  ] as const) {
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const r of (doc.rows as Record<string, unknown>[])) {
      const code = String(r.SECURITY_CODE ?? "");
      const tid = String(r.TRADE_ID ?? "");
      const reason = String(r.EXPLANATION ?? "");
      const k = `${code}|${tid}|${reason}`;
      if (!eventByKey.has(k)) continue;
      const list = groups.get(k) ?? [];
      list.push(r);
      groups.set(k, list);
    }
    for (const [k, grp] of groups) {
      const [code, tid, reason] = k.split("|");
      const e = eventByKey.get(k)!;
      const sorted = [...grp].sort((a, b) => {
        const va = toNum(a[amtCol]) ?? 0;
        const vb = toNum(b[amtCol]) ?? 0;
        return vb - va;
      });
      sorted.forEach((r, i) => {
        const rank = i + 1;
        const buyAmt = toNum(r.BUY);
        const sellAmt = toNum(r.SELL);
        const netAmt = toNum(r.NET);
        const brRaw = toNum(r.TOTAL_BUYRIO);
        const srRaw = toNum(r.TOTAL_SELLRIO);
        const br = brRaw === null ? null : brRaw * 100;
        const sr = srRaw === null ? null : srRaw * 100;
        const seatName = String(r.OPERATEDEPT_NAME ?? "");
        const [sk, sks] = seatKindOf(seatName);
        const skey = sha1([date, code, reason, tid, side, String(rank), seatName].join("|"));
        const missing: Record<string, string> = {};
        if (br === null) missing.buy_ratio = "source_null";
        if (sr === null) missing.sell_ratio = "source_null";
        seats.push({
          trade_date: date, code, market: marketFromSecucode(e.SECUCODE, e.MARKET),
          name: String(e.SECURITY_NAME_ABBR ?? ""), reason_raw: reason, side, rank,
          seat_name: seatName, seat_kind: sk, seat_kind_source: sks,
          buy_amount: buyAmt, sell_amount: sellAmt, net_amount: netAmt,
          buy_ratio: br, sell_ratio: sr, trade_id: tid, rank_source: "derived", seat_key: skey,
          source_id: "eastmoney_lhb_seats", batch_id: batchId, fetched_at: fetchedAt,
          raw_ref: String(r._raw ?? ""),
          missing_reason: Object.keys(missing).length ? JSON.stringify(missing) : "{}",
        });
        const ck = `${date}|${code}|${reason}|${tid}|${side}`;
        seatCounts.set(ck, (seatCounts.get(ck) ?? 0) + 1);
      });
    }
  }
  const events: Record<string, unknown>[] = [];
  for (const e of aEvents) {
    const code = String(e.SECURITY_CODE ?? "");
    const tid = String(e.TRADE_ID ?? "");
    const reason = String(e.EXPLANATION ?? "");
    const changeType = String(e.CHANGE_TYPE ?? "");
    const eventKey = sha1([date, code, tid, reason, changeType].join("|"));
    const d1 = toNum(e.D1_CLOSE_ADJCHRATE);
    const d2 = toNum(e.D2_CLOSE_ADJCHRATE);
    const d5 = toNum(e.D5_CLOSE_ADJCHRATE);
    const d10 = toNum(e.D10_CLOSE_ADJCHRATE);
    const bcnt = seatCounts.get(`${date}|${code}|${reason}|${tid}|BUY`) ?? null;
    const scnt = seatCounts.get(`${date}|${code}|${reason}|${tid}|SELL`) ?? null;
    const missing: Record<string, string> = {};
    for (const [k, v] of [["d1_chg", d1], ["d2_chg", d2], ["d5_chg", d5], ["d10_chg", d10]] as const) {
      if (v === null) missing[k] = "source_null";
    }
    if (bcnt === null) missing.buy_seat_count = "source_null";
    if (scnt === null) missing.sell_seat_count = "source_null";
    events.push({
      trade_date: date, code,
      market: marketFromSecucode(e.SECUCODE, e.MARKET),
      name: String(e.SECURITY_NAME_ABBR ?? ""),
      reason_raw: reason,
      reason_norm: classifyReason(reason, knownReasons),
      board_type: boardTypeOf(code),
      close: toNum(e.CLOSE_PRICE), pct_chg: toNum(e.CHANGE_RATE),
      turnover_rate: toNum(e.TURNOVERRATE), amount: toNum(e.ACCUM_AMOUNT),
      float_market_cap: toNum(e.FREE_MARKET_CAP),
      lhb_buy_amount: toNum(e.BILLBOARD_BUY_AMT),
      lhb_sell_amount: toNum(e.BILLBOARD_SELL_AMT),
      lhb_net_amount: toNum(e.BILLBOARD_NET_AMT),
      lhb_total_amount: toNum(e.BILLBOARD_DEAL_AMT),
      net_ratio: toNum(e.DEAL_NET_RATIO), deal_ratio: toNum(e.DEAL_AMOUNT_RATIO),
      explain: String(e.EXPLAIN ?? ""),
      d1_chg: d1, d2_chg: d2, d5_chg: d5, d10_chg: d10,
      buy_seat_count: bcnt, sell_seat_count: scnt,
      trade_id: tid, trade_market: String(e.TRADE_MARKET ?? ""), event_key: eventKey,
      source_id: "eastmoney_lhb_events", batch_id: batchId, fetched_at: fetchedAt,
      raw_ref: String(e._raw ?? ""),
      missing_reason: Object.keys(missing).length ? JSON.stringify(missing) : "{}",
      conflict_flag: 0, conflict_sources: "",
    });
  }
  const aKeys = new Set(aEvents.map((e) => `${String(e.SECURITY_CODE ?? "")}|${String(e.EXPLANATION ?? "")}`));
  const institution: Record<string, unknown>[] = [];
  const seenInst = new Set<string>();
  for (const r of (instDoc.rows as Record<string, unknown>[])) {
    const code = String(r.SECURITY_CODE ?? "");
    const reason = String(r.EXPLANATION ?? "");
    if (!aKeys.has(`${code}|${reason}`)) continue;
    const instKey = `${code}|${reason}`;
    if (seenInst.has(instKey)) continue;
    seenInst.add(instKey);
    const vals = {
      inst_buy_count: toInt(r.BUY_COUNT),
      inst_sell_count: toInt(r.SELL_COUNT),
      inst_buy_amount: toNum(r.BUY_AMT),
      inst_sell_amount: toNum(r.SELL_AMT),
      inst_net_amount: toNum(r.NET_BUY_AMT),
    };
    const missing: Record<string, string> = {};
    for (const [k, v] of Object.entries(vals)) {
      if (v === null) missing[k] = "source_null";
    }
    institution.push({
      trade_date: date, code, market: marketFromSecucode(r.SECUCODE, r.MARKET),
      name: String(r.SECURITY_NAME_ABBR ?? ""),
      ...vals, reason_raw: reason,
      source_id: "eastmoney_lhb_institution", batch_id: batchId,
      fetched_at: String(instDoc.fetched_at ?? fetchedAt),
      raw_ref: String(r._raw ?? ""),
      missing_reason: Object.keys(missing).length ? JSON.stringify(missing) : "{}",
    });
  }
  // 批内去重
  const dedupe = (rows: Record<string, unknown>[], key: (r: Record<string, unknown>) => string) => {
    const seen = new Set<string>();
    return rows.filter((r) => {
      const k = key(r);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  return {
    events: dedupe(events, (r) => String(r.event_key)),
    seats: dedupe(seats, (r) => String(r.seat_key)),
    institution,
    rawEvents: rawEvents.length,
    aEvents: aEvents.length,
    errors,
  };
}

export async function stageLhb(ctx: StageCtx): Promise<StageResult> {
  const { conn, date, fetcher } = ctx;
  const tables = ["lhb_events", "lhb_seats", "lhb_institution"] as const;
  const completeFlags: boolean[] = [];
  const existingCounts: Record<string, number> = {};
  for (const t of tables) {
    completeFlags.push(await isTableComplete(conn, t, date));
    existingCounts[t] = await countForDate(conn, t, "trade_date", date);
  }
  const allComplete = completeFlags.every(Boolean);
  const clock = beijingClock(ctx.opts.now);
  const isToday = date === clock.day;
  const beforePublish = isToday && clock.hm < "17:05";
  if (ctx.dryRun) {
    if (!ctx.force && allComplete) return skippedResult(date, "lhb", "already_complete", [], { existing_counts: existingCounts });
    if (beforePublish) {
      return {
        ...emptyResult(date, "lhb", "planned"),
        gaps: [{ code: "lhb_before_publish_time", message: `当前 ${clock.hm} < 17:05，龙虎榜尚未到抓取时点` }],
        details: { existing_counts: existingCounts, action: "would_wait_until_17:05" },
      };
    }
    return {
      ...emptyResult(date, "lhb", "planned"),
      details: { existing_counts: existingCounts, complete: allComplete, action: "fetch_eastmoney_lhb" },
    };
  }
  if (!ctx.force && allComplete) {
    return skippedResult(date, "lhb", "already_complete", [], { existing_counts: existingCounts });
  }
  if (beforePublish) {
    const r = emptyResult(date, "lhb", "not_ready");
    r.gaps.push({ code: "lhb_before_publish_time", message: `当前 ${clock.hm} < 17:05，龙虎榜尚未到抓取时点` });
    return r;
  }
  if (!fetcher) return { ...emptyResult(date, "lhb", "failed"), error: "fetcher 不可用" };
  const env = await fetcher.run({ task: "lhb", date, args: { date } });
  if (env.ok === false || env.status === "failed") {
    const r = emptyResult(date, "lhb", "failed");
    r.gaps.push({ code: "lhb_fetch_failed", message: String(env.error ?? "东财龙虎榜取数失败") });
    return r;
  }
  const built = await buildLhbRows(conn, date, env, ctx.batchId, ctx.nowIso);
  if (built.errors.length) {
    const r = emptyResult(date, "lhb", "failed");
    r.gaps.push({ code: "lhb_documents_incomplete", message: built.errors.join("; ") });
    return r;
  }
  const confirmedEmpty = built.events.length === 0;
  if (confirmedEmpty) {
    const finalizeHm = ctx.opts.lhbFinalizeHm;
    const finalized = date < clock.day || (isToday && clock.hm >= finalizeHm);
    if (!finalized) {
      const r = emptyResult(date, "lhb", "not_ready");
      r.gaps.push({
        code: "lhb_not_published_yet",
        message: `东财返回空事件，当前 ${clock.hm} 未到日终确认时点(${finalizeHm})，保持未就绪`,
      });
      return r;
    }
    const anyExisting = Object.values(existingCounts).some((n) => n > 0);
    if (anyExisting) {
      const r = emptyResult(date, "lhb", "failed");
      r.gaps.push({
        code: "lhb_source_empty_with_existing_rows",
        message: "东财返回空事件但库内已有该日龙虎榜行，疑似源异常；保留旧数据不标完成",
      });
      return r;
    }
    await markCompleteIfNeeded(ctx, "lhb_events", "eastmoney_lhb_events", `daily_update 日终确认无龙虎榜(${built.rawEvents} 原始事件)`);
    await markCompleteIfNeeded(ctx, "lhb_seats", "eastmoney_lhb_seats", "daily_update 日终确认无龙虎榜");
    await markCompleteIfNeeded(ctx, "lhb_institution", "eastmoney_lhb_institution", "daily_update 日终确认无龙虎榜");
    const r = emptyResult(date, "lhb", "ok");
    r.details = { zero_row_confirmed: true, raw_events: built.rawEvents, a_events: built.aEvents, clock: clock.hm };
    r.notes = ["日终确认无 A 股龙虎榜事件：不写零行，仅写表级完成水位"];
    return r;
  }
  try {
    await conn.run("BEGIN TRANSACTION");
    for (const t of tables) {
      await conn.run(`DELETE FROM ${t} WHERE trade_date = ${sqlLit(date)}`);
    }
    await insertRowsBatched(conn, "lhb_events", LHB_EVENT_COLUMNS, built.events, 150);
    await insertRowsBatched(conn, "lhb_seats", LHB_SEAT_COLUMNS, built.seats, 150);
    await insertRowsBatched(conn, "lhb_institution", LHB_INST_COLUMNS, built.institution, 150);
    // 重建 lhb_reason_dim（全表聚合）
    const stats = await conn.query(
      "SELECT reason_raw, COUNT(*) AS c, MIN(trade_date) AS mn, MAX(trade_date) AS mx, ANY_VALUE(reason_norm) AS norm FROM lhb_events GROUP BY reason_raw",
    );
    const dimRows = await conn.query(
      "SELECT reason_raw, n_events, first_seen_date, last_seen_date FROM lhb_reason_dim",
    );
    const dimMap = new Map(dimRows.map((r) => [String(r.reason_raw ?? ""), r]));
    const statReasons = new Set(stats.map((s) => String(s.reason_raw ?? "")));
    for (const raw of dimMap.keys()) {
      if (!statReasons.has(raw)) {
        await conn.run(`DELETE FROM lhb_reason_dim WHERE reason_raw = ${sqlLit(raw)}`);
      }
    }
    for (const s of stats) {
      const raw = String(s.reason_raw ?? "");
      const cnt = Number(s.c ?? 0);
      const mn = String(s.mn ?? "");
      const mx = String(s.mx ?? "");
      const old = dimMap.get(raw);
      if (old) {
        if (Number(old.n_events) !== cnt || String(old.first_seen_date ?? "") !== mn || String(old.last_seen_date ?? "") !== mx) {
          await conn.run(
            `UPDATE lhb_reason_dim SET n_events = ${sqlLit(cnt)}, first_seen_date = ${sqlLit(mn)}, last_seen_date = ${sqlLit(mx)} WHERE reason_raw = ${sqlLit(raw)}`,
          );
        }
      } else {
        await conn.run(
          `INSERT INTO lhb_reason_dim (reason_raw, reason_norm, n_events, first_seen_date, last_seen_date) VALUES (${sqlLit(raw)}, ${sqlLit(String(s.norm ?? ""))}, ${sqlLit(cnt)}, ${sqlLit(mn)}, ${sqlLit(mx)})`,
        );
      }
    }
    await conn.run("COMMIT");
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    const r = emptyResult(date, "lhb", "failed");
    r.gaps.push({ code: "lhb_write_failed", message: e instanceof Error ? e.message : String(e) });
    return r;
  }
  await markCompleteIfNeeded(ctx, "lhb_events", "eastmoney_lhb_events", "daily_update 龙虎榜");
  await markCompleteIfNeeded(ctx, "lhb_seats", "eastmoney_lhb_seats", "daily_update 龙虎榜");
  await markCompleteIfNeeded(ctx, "lhb_institution", "eastmoney_lhb_institution", "daily_update 龙虎榜");
  const r = emptyResult(date, "lhb", "ok");
  r.rows_written = built.events.length + built.seats.length + built.institution.length;
  r.written = {
    lhb_events: built.events.length, lhb_seats: built.seats.length,
    lhb_institution: built.institution.length,
  };
  r.details = { raw_events: built.rawEvents, a_events: built.aEvents, zero_institution: built.institution.length === 0 };
  return r;
}

// ================================================================ ref
function refMarket(code: string): string | null {
  if (/^(92|43|83|87|88)/.test(code)) return "BJ";
  if (/^(60|68|90)/.test(code)) return "SH";
  if (/^(00|30|20)/.test(code)) return "SZ";
  return null;
}

function buildRefPoolRows(
  poolType: "zt" | "zb" | "dt",
  rawRows: Record<string, unknown>[],
  date: string,
  batchId: string,
  nowIso: string,
  rawRefFallback: string | null,
): Record<string, unknown>[] {
  const endpoint = `em_${poolType}_pool`;
  const rows: Record<string, unknown>[] = [];
  const seenCodes = new Set<string>();
  for (const r of rawRows) {
    const code = String(r.code ?? "");
    if (!code || seenCodes.has(code)) continue;
    seenCodes.add(code);
    const name = String(r.name ?? "");
    const missing: Record<string, string> = {};
    const pick = (key: string, v: unknown): unknown => {
      if (v === null || v === undefined) missing[key] = "source_null";
      return v ?? null;
    };
    const close = pick("close", toNum(r.price));
    const pct = pick("pct_chg", toNum(r.pct));
    const turnover = pick("turnover_rate", toNum(r.turnover));
    const amount = pick("amount", toNum(r.amount));
    const floatMv = pick("float_mv", toNum(r.float_cap));
    const firstTime = r.first_seal ?? null;
    const lastTime = r.last_seal ?? null;
    const openTimes = toInt(r.break_times ?? r.open_times);
    const boardCount = toInt(r.limit_days ?? r.dt_days);
    rows.push({
      trade_date: date, pool_type: poolType, code, name, market: refMarket(code),
      close, pct_chg: pct, turnover_rate: turnover, amount,
      total_mv: r.total_cap !== undefined ? toNum(r.total_cap) : null,
      float_mv: floatMv,
      industry: r.industry !== undefined ? String(r.industry ?? "") : null,
      first_limit_time: firstTime,
      last_limit_time: lastTime,
      open_times: openTimes,
      board_count: boardCount,
      reason: r.reason !== undefined ? String(r.reason ?? "") : (r.zt_stat !== undefined ? String(r.zt_stat ?? "") : null),
      is_st: /ST/i.test(name),
      source_id: "eastmoney",
      endpoint,
      fetched_at: String(r.fetched_at ?? nowIso),
      batch_id: batchId,
      raw_ref: r._raw ? String(r._raw) : rawRefFallback,
      raw_json: JSON.stringify(r),
      missing_reason: Object.keys(missing).length ? JSON.stringify(missing) : null,
    });
  }
  return rows;
}

export async function stageRef(ctx: StageCtx): Promise<StageResult> {
  const { conn, date, fetcher } = ctx;
  const dailyRefGap: StageGap = {
    code: "ref_eastmoney_daily_endpoint_not_registered",
    message: "已登记端点中没有东财个股日K参考端点，ref_eastmoney_daily 本次留空（需补登记 endpoint）",
  };
  const types = ["zt", "zb", "dt"] as const;
  const tableReady = await tableExists(conn, "ref_eastmoney_pool");
  const existingTypes = new Set<string>();
  let existingCount = 0;
  if (tableReady) {
    const rows = await conn.query(
      "SELECT pool_type, COUNT(*) AS n FROM ref_eastmoney_pool WHERE trade_date = CAST(? AS DATE) GROUP BY pool_type",
      [date],
    );
    for (const r of rows) {
      const n = Number(r.n ?? 0);
      if (n > 0) {
        existingTypes.add(String(r.pool_type ?? ""));
        existingCount += n;
      }
    }
  }
  const targetTypes = ctx.force ? [...types] : types.filter((t) => !existingTypes.has(t));
  if (ctx.dryRun) {
    return {
      ...emptyResult(date, "ref", "planned"),
      gaps: [dailyRefGap],
      details: {
        table_exists: tableReady,
        existing_rows: existingCount,
        existing_types: [...existingTypes],
        missing_types: targetTypes,
        action: tableReady && targetTypes.length === 0 && !ctx.force ? "skip_existing" : "fetch_eastmoney_three_pools",
      },
    };
  }
  if (!ctx.force && targetTypes.length === 0) {
    return skippedResult(date, "ref", "already_present", [dailyRefGap], {
      existing_rows: existingCount, existing_types: [...existingTypes],
    });
  }
  if (!fetcher) return { ...emptyResult(date, "ref", "failed"), error: "fetcher 不可用" };
  const env = await fetcher.run({ task: "ref", date, args: { date } });
  const pools = (env.pools ?? {}) as Record<string, Record<string, unknown>>;
  const errors = Array.isArray(env.errors) ? (env.errors as Record<string, unknown>[]) : [];
  const gaps: StageGap[] = [dailyRefGap];
  for (const e of errors) {
    gaps.push({ code: `ref_${String(e.pool ?? "?")}_failed`, message: String(e.error ?? "东财参考池取数失败") });
  }
  if (!Object.keys(pools).length) {
    const r = emptyResult(date, "ref", "failed");
    r.gaps = gaps;
    r.error = String(env.error ?? "东财三池参考取数失败");
    return r;
  }
  const written: Record<string, number> = {};
  const succeededTypes: string[] = [];
  const failedTypes: string[] = [];
  let totalWritten = 0;
  try {
    await conn.run("BEGIN TRANSACTION");
    for (const poolType of targetTypes) {
      const pool = pools[poolType];
      if (!pool || !Array.isArray(pool.rows)) {
        failedTypes.push(poolType);
        continue;
      }
      const rows = buildRefPoolRows(
        poolType,
        pool.rows as Record<string, unknown>[],
        date,
        ctx.batchId,
        ctx.nowIso,
        pool.raw_ref ? String(pool.raw_ref) : null,
      );
      await conn.run(
        `DELETE FROM ref_eastmoney_pool WHERE trade_date = ${sqlDateLit(date)} AND pool_type = ${sqlLit(poolType)}`,
      );
      await insertRowsBatched(conn, "ref_eastmoney_pool", [
        "trade_date", "pool_type", "code", "name", "market", "close", "pct_chg",
        "turnover_rate", "amount", "total_mv", "float_mv", "industry", "first_limit_time",
        "last_limit_time", "open_times", "board_count", "reason", "is_st", "source_id",
        "endpoint", "fetched_at", "batch_id", "raw_ref", "raw_json", "missing_reason",
      ], rows, 100);
      totalWritten += rows.length;
      written[`ref_eastmoney_pool_${poolType}`] = rows.length;
      succeededTypes.push(poolType);
    }
    await conn.run("COMMIT");
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    const r = emptyResult(date, "ref", "failed");
    r.gaps = [...gaps, { code: "ref_write_failed", message: e instanceof Error ? e.message : String(e) }];
    return r;
  }
  // 目标池中缺少的也算失败（即使 helper 未在 errors 里显式列出）
  for (const poolType of targetTypes) {
    if (!succeededTypes.includes(poolType) && !failedTypes.includes(poolType)) {
      failedTypes.push(poolType);
    }
  }
  const status: StageResult["status"] =
    failedTypes.length === 0 ? "ok" : succeededTypes.length || existingCount > 0 ? "partial" : "failed";
  const r = emptyResult(date, "ref", status);
  r.rows_written = totalWritten;
  r.written = { ref_eastmoney_pool: totalWritten, ...written };
  r.gaps = gaps;
  r.details = {
    target_types: targetTypes,
    succeeded_types: succeededTypes,
    failed_types: failedTypes,
    existing_preserved_types: [...existingTypes].filter((t) => !targetTypes.includes(t as (typeof types)[number])),
    daily_ref: "unavailable(endpoint_not_registered)",
  };
  r.notes = ["参考层不参与默认展示/主表完成；daily 参考端点未登记作为已知 gap 上报，不影响本阶段状态"];
  return r;
}

// ================================================================ minute
/**
 * 全市场分钟线（同花顺 m1）+ 竞价回填：
 * - 调用 helper minute 任务并发抓取当日全部非停牌沪深 A 股 m1，写
 *   `<minuteDir>/min1/year=YYYY/part-ths-YYYYMMDD.parquet` 与按本地口径聚合的 min5；
 * - 用 09:30 / 15:00 柱回填当日 auction 与 daily 的竞价字段（仅填空，不覆盖已有有效竞价）；
 * - minute 不属于主表完成水位/校验必需表，抓取失败或部分缺口只记 gaps，不阻塞核心日更切换。
 */
export async function stageMinute(ctx: StageCtx): Promise<StageResult> {
  const { conn, date } = ctx;
  const compact = compactDate(date);
  const year = date.slice(0, 4);
  const minuteDir = path.resolve(
    process.env.ASTOCK_MINUTE_DIR?.trim() || path.join(path.dirname(ctx.opts.dbPath), "minute"),
  );
  const min1Dir = path.join(minuteDir, "min1", `year=${year}`);
  const min5Dir = path.join(minuteDir, "min5", `year=${year}`);
  const min1File = path.join(min1Dir, `part-ths-${compact}.parquet`);
  const min5File = path.join(min5Dir, `part-ths-${compact}.parquet`);

  const dailyRows = await conn.query(
    "SELECT code, market, is_suspended FROM daily WHERE trade_date = CAST(? AS DATE)",
    [date],
  );
  if (!dailyRows.length) {
    return skippedResult(date, "minute", "daily_missing", [
      { code: "daily_missing", message: "daily 无目标日网格，minute 阶段跳过" },
    ]);
  }
  const active = dailyRows
    .filter((r) => Number(r.is_suspended ?? 0) !== 1)
    .map((r) => ({ code: String(r.code), market: String(r.market) }));
  if (!active.length) {
    return skippedResult(date, "minute", "no_active_symbols", [], { daily_rows: dailyRows.length });
  }
  const filesReady = fs.existsSync(min1File) && fs.existsSync(min5File);
  if (ctx.dryRun) {
    if (!ctx.force && filesReady) {
      return skippedResult(date, "minute", "already_present", [], { min1_file: min1File, min5_file: min5File });
    }
    return {
      ...emptyResult(date, "minute", "planned"),
      details: {
        action: "fetch_ths_m1_write_parquet_and_fill_auction",
        codes: active.length,
        min1_file: min1File,
        min5_file: min5File,
      },
    };
  }

  let fetchedNow = false;
  let fetchInfo: Record<string, unknown> = {};
  const gaps: StageGap[] = [];
  if (!filesReady || ctx.force) {
    if (!ctx.fetcher) {
      return skippedResult(date, "minute", "fetcher_unavailable", [
        { code: "minute_source_unavailable", message: "fetcher 不可用，跳过分钟线抓取" },
      ]);
    }
    const workers = Math.max(1, Math.min(8, Number(process.env.ASTOCK_MINUTE_WORKERS ?? 4) || 4));
    const env = await ctx.fetcher.run({ task: "minute", date, args: { codes: active, workers } });
    if (env.ok === false || env.status === "failed" || !env.m1_file) {
      const msg = String(env.error ?? "同花顺 m1 取数失败或无结果");
      return skippedResult(
        date,
        "minute",
        "source_unavailable",
        [{ code: "minute_source_unavailable", message: msg.slice(0, 300) }],
        { codes: active.length },
      );
    }
    const srcFile = String(env.m1_file);
    if (!fs.existsSync(srcFile)) {
      return skippedResult(date, "minute", "source_unavailable", [
        { code: "minute_source_unavailable", message: "取数 helper 返回的分钟文件中不存在" },
      ]);
    }
    fetchedNow = true;
    const fetchedAt = String(env.fetched_at ?? ctx.nowIso);
    fetchInfo = {
      codes_requested: Number(env.codes_requested ?? active.length),
      codes_fetched: Number(env.codes_fetched ?? 0),
      codes_missing: Number(env.codes_missing ?? 0),
      fetch_rows: Number(env.rows ?? 0),
    };
    const writeTmp = async (): Promise<void> => {
      fs.mkdirSync(min1Dir, { recursive: true, mode: 0o750 });
      fs.mkdirSync(min5Dir, { recursive: true, mode: 0o750 });
      const tmp1 = path.join(min1Dir, `.part-ths-${compact}.${process.pid}.tmp`);
      const tmp5 = path.join(min5Dir, `.part-ths-${compact}.${process.pid}.tmp`);
      try {
        await conn.run(
          `COPY (
             SELECT code, market, CAST(trade_date AS DATE) AS trade_date, CAST(timestamp AS TIMESTAMP) AS timestamp,
               CAST(open AS DOUBLE) AS open, CAST(high AS DOUBLE) AS high, CAST(low AS DOUBLE) AS low,
               CAST(close AS DOUBLE) AS close, CAST(volume AS BIGINT) AS volume, CAST(amount AS DOUBLE) AS amount,
               COALESCE(j.source_id, 'ths_kline') AS source_id, ${sqlLit(`ths_kline-${compact}`)} AS snapshot_id,
               ${sqlLit(ctx.batchId)} AS batch_id, ${sqlLit(fetchedAt)} AS fetched_at,
               '' AS missing_reason, CAST(${year} AS BIGINT) AS year
             FROM read_json(${sqlLit(srcFile)}, format = 'newline_delimited', columns = {
               'code': 'VARCHAR', 'market': 'VARCHAR', 'trade_date': 'VARCHAR', 'timestamp': 'VARCHAR',
               'open': 'DOUBLE', 'high': 'DOUBLE', 'low': 'DOUBLE', 'close': 'DOUBLE',
               'volume': 'BIGINT', 'amount': 'DOUBLE', 'source_id': 'VARCHAR'
             }) AS j
             WHERE j.trade_date = ${sqlLit(date)}
           ) TO ${sqlLit(tmp1)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
        const check = await conn.query(
          `SELECT COUNT(*) AS n, COUNT(DISTINCT code) AS codes FROM read_parquet(${sqlLit(tmp1)})`,
        );
        const n = Number(check[0]?.n ?? 0);
        if (n <= 0) throw new Error("生成的 min1 Parquet 为空");
        await conn.run(
          `COPY (
             WITH x AS (
               SELECT *, CASE WHEN CAST(strftime(timestamp, '%H') AS INTEGER) < 12 THEN 1 ELSE 0 END AS am,
                 CASE WHEN CAST(strftime(timestamp, '%H') AS INTEGER) < 12
                   THEN CAST(floor((epoch(timestamp) - epoch(CAST(trade_date AS TIMESTAMP) + INTERVAL 9 HOUR + INTERVAL 30 MINUTE)) / 60) AS BIGINT)
                   ELSE CAST(floor((epoch(timestamp) - epoch(CAST(trade_date AS TIMESTAMP) + INTERVAL 13 HOUR)) / 60) AS BIGINT)
                 END AS off
               FROM read_parquet(${sqlLit(tmp1)})
             ), y AS (
               SELECT *, CAST(CASE WHEN off <= 5 THEN 5 ELSE ceil(off / 5.0) * 5 END AS BIGINT) AS boff FROM x
             ), z AS (
               SELECT code, market, trade_date,
                 CASE WHEN am = 1 THEN CAST(trade_date AS TIMESTAMP) + INTERVAL 9 HOUR + INTERVAL 30 MINUTE + CAST(boff AS INTEGER) * INTERVAL 1 MINUTE
                      ELSE CAST(trade_date AS TIMESTAMP) + INTERVAL 13 HOUR + CAST(boff AS INTEGER) * INTERVAL 1 MINUTE END AS bucket_ts,
                 timestamp, open, high, low, close, volume, amount
               FROM y
             )
             SELECT code, market, trade_date, bucket_ts AS timestamp,
               arg_min(open, timestamp) AS open, max(high) AS high, min(low) AS low,
               arg_max(close, timestamp) AS close, CAST(sum(volume) AS BIGINT) AS volume,
               CAST(sum(amount) AS DOUBLE) AS amount,
               CASE WHEN COUNT(DISTINCT source_id) = 1 THEN ANY_VALUE(source_id) ELSE 'ths_kline+tx_kline_approx' END AS source_id,
               'minute_1m_5m_aggregate' AS derived_from,
               ${sqlLit(`ths_kline-${compact}`)} AS snapshot_id, ${sqlLit(ctx.batchId)} AS batch_id,
               ${sqlLit(fetchedAt)} AS fetched_at, '' AS missing_reason, CAST(${year} AS BIGINT) AS year
             FROM z
             GROUP BY code, market, trade_date, bucket_ts
           ) TO ${sqlLit(tmp5)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
        fs.renameSync(tmp1, min1File);
        fs.renameSync(tmp5, min5File);
      } catch (e) {
        for (const f of [tmp1, tmp5]) {
          try {
            fs.rmSync(f, { force: true });
          } catch {
            /* ignore */
          }
        }
        throw e;
      }
    };
    try {
      await writeTmp();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return skippedResult(date, "minute", "parquet_write_failed", [
        { code: "minute_parquet_write_failed", message: msg.slice(0, 300) },
      ]);
    }
    if (fetchInfo.codes_missing && Number(fetchInfo.codes_missing) > 0) {
      gaps.push({
        code: "minute_partial",
        message: `${fetchInfo.codes_missing}/${fetchInfo.codes_requested} 只股票未取到当日分钟线（停牌/源缺/超时）`,
      });
    }
  }

  // 用本地 min1 的 09:30 / 15:00 柱回填当日竞价字段（仅填空，不覆盖已有有效竞价）。
  let updated = 0;
  let dailyUpdated = 0;
  let auctionRemaining = 0;
  try {
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ths_min_bars AS
       SELECT code, market,
         any_value(source_id) AS source_id,
         max(CASE WHEN strftime(timestamp, '%H:%M') = '09:30' THEN close END) AS open_price,
         max(CASE WHEN strftime(timestamp, '%H:%M') = '09:30' THEN CAST(volume AS DOUBLE) END) AS open_volume,
         max(CASE WHEN strftime(timestamp, '%H:%M') = '09:30' THEN CAST(amount AS DOUBLE) END) AS open_amount,
         max(CASE WHEN strftime(timestamp, '%H:%M') = '15:00' THEN close END) AS close_price,
         max(CASE WHEN strftime(timestamp, '%H:%M') = '15:00' THEN CAST(volume AS DOUBLE) END) AS close_volume,
         max(CASE WHEN strftime(timestamp, '%H:%M') = '15:00' THEN CAST(amount AS DOUBLE) END) AS close_amount
       FROM read_parquet(${sqlLit(min1File)})
       WHERE trade_date = CAST(${sqlLit(date)} AS DATE)
       GROUP BY code, market`,
    );
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ths_auction_upd AS
       WITH base AS (
         SELECT a.code, a.market,
           a.open_auction_price, a.open_auction_volume, a.open_auction_amount,
           a.close_auction_price, a.close_auction_volume, a.close_auction_amount,
           a.auction_volume_ratio AS old_vr, a.auction_amount_ratio AS old_ar,
           a.derived_from AS old_df,
           b.source_id AS b_sid,
           b.open_price AS b_op, b.open_volume AS b_ov, b.open_amount AS b_oa,
           b.close_price AS b_cp, b.close_volume AS b_cv, b.close_amount AS b_ca,
           d.volume AS d_vol, d.amount AS d_amt
         FROM auction a
         LEFT JOIN ths_min_bars b ON b.code = a.code AND b.market = a.market
         LEFT JOIN daily d ON d.code = a.code AND d.market = a.market AND d.trade_date = a.trade_date
         WHERE a.trade_date = CAST(${sqlLit(date)} AS DATE)
       ), calc AS (
         SELECT *,
           (open_auction_amount IS NULL AND b_oa IS NOT NULL) AS fill_open,
           (close_auction_amount IS NULL AND b_ca IS NOT NULL) AS fill_close,
           CASE WHEN open_auction_amount IS NULL AND b_oa IS NOT NULL THEN b_op ELSE open_auction_price END AS new_op,
           CASE WHEN open_auction_amount IS NULL AND b_oa IS NOT NULL THEN b_ov ELSE open_auction_volume END AS new_ov,
           CASE WHEN open_auction_amount IS NULL AND b_oa IS NOT NULL THEN b_oa ELSE open_auction_amount END AS new_oa,
           CASE WHEN close_auction_amount IS NULL AND b_ca IS NOT NULL THEN b_cp ELSE close_auction_price END AS new_cp,
           CASE WHEN close_auction_amount IS NULL AND b_ca IS NOT NULL THEN b_cv ELSE close_auction_volume END AS new_cv,
           CASE WHEN close_auction_amount IS NULL AND b_ca IS NOT NULL THEN b_ca ELSE close_auction_amount END AS new_ca
         FROM base
       ), calc2 AS (
         SELECT *,
           (fill_open OR fill_close) AS changed,
           CASE WHEN fill_open OR fill_close THEN
             CASE WHEN new_ov IS NOT NULL AND new_cv IS NOT NULL AND d_vol > 0
               THEN (new_ov + new_cv) / d_vol * 100.0 ELSE NULL END
             ELSE old_vr END AS new_vr,
           CASE WHEN fill_open OR fill_close THEN
             CASE WHEN new_oa IS NOT NULL AND new_ca IS NOT NULL AND d_amt > 0
               THEN (new_oa + new_ca) / d_amt * 100.0 ELSE NULL END
             ELSE old_ar END AS new_ar
         FROM calc
       )
       SELECT code, market,
         new_op AS open_auction_price, new_ov AS open_auction_volume, new_oa AS open_auction_amount,
         new_cp AS close_auction_price, new_cv AS close_auction_volume, new_ca AS close_auction_amount,
         new_vr AS auction_volume_ratio, new_ar AS auction_amount_ratio,
         COALESCE(b_sid, 'ths_kline') AS source_id,
         CASE WHEN fill_open AND fill_close THEN 'open:' || COALESCE(b_sid, 'ths_kline') || ' m1 09:30; close:' || COALESCE(b_sid, 'ths_kline') || ' m1 15:00'
              WHEN fill_open THEN 'open:' || COALESCE(b_sid, 'ths_kline') || ' m1 09:30'
              WHEN fill_close THEN 'close:' || COALESCE(b_sid, 'ths_kline') || ' m1 15:00'
              ELSE old_df END AS derived_from,
         'auction-v3' AS rule_version,
         CASE WHEN new_op IS NOT NULL AND new_oa IS NOT NULL AND new_cp IS NOT NULL AND new_ca IS NOT NULL THEN '' ELSE 'source_gap' END AS flags,
         CASE WHEN new_op IS NOT NULL AND new_oa IS NOT NULL AND new_cp IS NOT NULL AND new_ca IS NOT NULL THEN '{}'
              WHEN new_op IS NOT NULL AND new_oa IS NOT NULL THEN '{"close_auction_price":"source_gap","close_auction_volume":"source_gap","close_auction_amount":"source_gap","auction_volume_ratio":"source_gap","auction_amount_ratio":"source_gap"}'
              ELSE '{"open_auction_price":"source_gap","open_auction_volume":"source_gap","open_auction_amount":"source_gap","auction_volume_ratio":"source_gap","auction_amount_ratio":"source_gap"}' END AS missing_reason
       FROM calc2
       WHERE changed`,
    );
    const nRow = (await conn.query("SELECT COUNT(*) AS n FROM ths_auction_upd"))[0];
    updated = Number(nRow?.n ?? 0);
    await conn.run("BEGIN TRANSACTION");
    try {
      if (updated > 0) {
        await conn.run(
          `UPDATE auction SET
             open_auction_price = u.open_auction_price, open_auction_volume = u.open_auction_volume,
             open_auction_amount = u.open_auction_amount, close_auction_price = u.close_auction_price,
             close_auction_volume = u.close_auction_volume, close_auction_amount = u.close_auction_amount,
             auction_volume_ratio = u.auction_volume_ratio, auction_amount_ratio = u.auction_amount_ratio,
             source_id = u.source_id, derived_from = u.derived_from, rule_version = u.rule_version,
             flags = u.flags, batch_id = ${sqlLit(ctx.batchId)}, fetched_at = ${sqlLit(ctx.nowIso)},
             missing_reason = u.missing_reason
           FROM ths_auction_upd AS u
           WHERE auction.trade_date = CAST(${sqlLit(date)} AS DATE)
             AND auction.code = u.code AND auction.market = u.market`,
        );
        await conn.run(
          `UPDATE daily SET
             open_auction_price = u.open_auction_price, open_auction_volume = u.open_auction_volume,
             open_auction_amount = u.open_auction_amount, close_auction_price = u.close_auction_price,
             close_auction_volume = u.close_auction_volume, close_auction_amount = u.close_auction_amount,
             auction_volume_ratio = u.auction_volume_ratio, auction_amount_ratio = u.auction_amount_ratio,
             auction_derived_from = u.derived_from, auction_flags = u.flags
           FROM ths_auction_upd AS u
           WHERE daily.trade_date = CAST(${sqlLit(date)} AS DATE)
             AND daily.code = u.code AND daily.market = u.market`,
        );
        const dRow = (
          await conn.query(
            `SELECT COUNT(*) AS n FROM daily d JOIN ths_auction_upd u ON u.code = d.code AND u.market = d.market
             WHERE d.trade_date = CAST(${sqlLit(date)} AS DATE)`,
          )
        )[0];
        dailyUpdated = Number(dRow?.n ?? 0);
      }
      const remRow = (
        await conn.query(
          `SELECT COUNT(*) AS n FROM auction a JOIN daily d ON d.code = a.code AND d.market = a.market AND d.trade_date = a.trade_date
           WHERE a.trade_date = CAST(${sqlLit(date)} AS DATE) AND COALESCE(d.is_suspended, 0) = 0
             AND (a.open_auction_amount IS NULL OR a.close_auction_amount IS NULL)`,
        )
      )[0];
      auctionRemaining = Number(remRow?.n ?? 0);
      await conn.run("COMMIT");
    } catch (e) {
      await conn.run("ROLLBACK").catch(() => undefined);
      throw e;
    }
    if (auctionRemaining > 0) {
      gaps.push({
        code: "auction_minute_partial",
        message: `仍有 ${auctionRemaining} 只非停牌股票竞价字段为空（分钟缺 09:30/15:00 柱或该股未取到）`,
      });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return skippedResult(date, "minute", "auction_fill_failed", [
      ...gaps,
      { code: "minute_auction_fill_failed", message: msg.slice(0, 300) },
    ], { min1_file: min1File, min5_file: min5File, ...fetchInfo });
  } finally {
    await conn.run("DROP TABLE IF EXISTS ths_auction_upd").catch(() => undefined);
    await conn.run("DROP TABLE IF EXISTS ths_min_bars").catch(() => undefined);
  }

  if (!fetchedNow && !ctx.force && updated === 0) {
    return skippedResult(date, "minute", "already_present", gaps, {
      min1_file: min1File,
      min5_file: min5File,
      auction_remaining: auctionRemaining,
    });
  }
  const r = emptyResult(date, "minute", "ok");
  r.rows_written = updated;
  r.written = { auction: updated, daily: dailyUpdated };
  r.gaps = gaps;
  r.details = {
    min1_file: min1File,
    min5_file: min5File,
    ...fetchInfo,
    auction_filled: updated,
    daily_auction_updated: dailyUpdated,
    auction_remaining: auctionRemaining,
  };
  r.notes = [
    "分钟线来自同花顺 ths_kline m1（并发抓取全市场非停牌沪深 A 股），min5 按本地口径聚合；",
    "竞价字段取 09:30（开盘集合竞价）与 15:00（收盘集合竞价）柱，仅填空不覆盖已有有效竞价",
  ];
  return r;
}
