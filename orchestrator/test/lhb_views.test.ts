/**
 * 龙虎榜(龙虎榜视图)后端测试:全部使用 os.tmpdir() 下的合成 DuckDB 夹具,不读取真实行情库/.local。
 *
 * 覆盖:
 * - lhb_daily:默认最新日/指定历史日/多原因分组不跨原因加金额/主事件选择/机构匹配/空日与未覆盖 notes/prev-next;
 * - lhb_stock:买卖席位去重、同席位同时出现在买卖两侧、机构专用各 rank 保留、空记录;
 * - lhb_seats:搜索、分页、排序、普通席位 max 去重、汇总通道去重求和、非法参数回落;
 * - lhb_seat:席位 id/完整名/唯一子串解析、未找到/多匹配错误、style/premium(缺失不计 0、sample=0)、monthly、top_stocks;
 * - lhb_seat_trades:日期/side 过滤、分页、排序、无效参数;
 * - lhb_seat_relations / lhb_pair:同日、隔交易日 follows/leads、营业部排除汇总通道、对称性;
 * - lhb_watch:GET 默认/回退/指定日期、watch 幂等、unwatch(按 seat/id、多条都删)、参数错误、台账落盘;
 * - 错误:未设置 ASTOCK_HISTORY_DB、缺表、坏库路径不泄露、错误日期;
 * - 视图与台账种类注册。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register_tasks.ts";
import { FINANCE_LEDGER_KINDS } from "../src/finance/ledger_kinds.ts";
import { closeHistoryDuckDb, resetHistoryDuckDb } from "../src/finance/history_duckdb.ts";
import { aggregateSeatDayRows, seatId, shortSeatName } from "../src/finance/lhb/store.ts";
import { lhbWatchView } from "../src/finance/lhb/views.ts";
import { LedgerError, listRecords, upsertRecord } from "../src/ledger.ts";
import { ServiceError, serviceContext, type ServiceContext } from "../src/service.ts";
import { listViews, runView, runViewAction } from "../src/views.ts";
import { cleanupDataRoot, seedLedger } from "./helpers/storage.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const ORIGINAL_ENV = process.env.ASTOCK_HISTORY_DB;
const SIGNAL = new AbortController().signal;
const BASE_CTX = serviceContext({ repoRoot: REPO });

const A = "华泰证券股份有限公司深圳彩田路证券营业部";
const B = "财信证券股份有限公司长沙湘江中路证券营业部";
const C = "东方财富证券股份有限公司拉萨团结路第二证券营业部";
const D = "中银国际证券股份有限公司深圳彩田路证券营业部";
const INST = "机构专用";
const SZGT = "深股通专用";
const OTHER_CHANNEL = "某总部专用";
const X = "示例证券股份有限公司甲营业部";
const Y = "示例证券股份有限公司乙营业部";

// ---------------------------------------------------------------- 夹具构造

function sqlVal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return `'${String(v).replaceAll("'", "''")}'`;
}

function insertSql(table: string, cols: readonly string[], rows: ReadonlyArray<Record<string, unknown>>): string {
  if (!rows.length) return "";
  const tuples = rows.map((r) => `(${cols.map((c) => sqlVal(r[c])).join(", ")})`).join(",\n");
  return `INSERT INTO ${table}(${cols.join(", ")}) VALUES ${tuples}`;
}

const EVENT_COLS = [
  "trade_date", "code", "market", "name", "reason_raw", "reason_norm", "board_type",
  "close", "pct_chg", "turnover_rate", "amount", "float_market_cap",
  "lhb_buy_amount", "lhb_sell_amount", "lhb_net_amount", "lhb_total_amount",
  "net_ratio", "deal_ratio", "explain", "d1_chg", "d2_chg", "d5_chg", "d10_chg",
  "buy_seat_count", "sell_seat_count", "trade_id",
] as const;

const SEAT_COLS = [
  "trade_date", "code", "market", "name", "reason_raw", "side", "rank",
  "seat_name", "seat_kind", "buy_amount", "sell_amount", "net_amount",
  "buy_ratio", "sell_ratio", "trade_id",
] as const;

const INST_COLS = [
  "trade_date", "code", "market", "name", "inst_buy_count", "inst_sell_count",
  "inst_buy_amount", "inst_sell_amount", "inst_net_amount", "reason_raw",
] as const;

function ddl(): string[] {
  return [
    `CREATE TABLE lhb_events(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR,
      reason_raw VARCHAR, reason_norm VARCHAR, board_type VARCHAR,
      close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, amount DOUBLE, float_market_cap DOUBLE,
      lhb_buy_amount DOUBLE, lhb_sell_amount DOUBLE, lhb_net_amount DOUBLE, lhb_total_amount DOUBLE,
      net_ratio DOUBLE, deal_ratio DOUBLE, explain VARCHAR,
      d1_chg DOUBLE, d2_chg DOUBLE, d5_chg DOUBLE, d10_chg DOUBLE,
      buy_seat_count BIGINT, sell_seat_count BIGINT, trade_id VARCHAR
    )`,
    `CREATE TABLE lhb_seats(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR, reason_raw VARCHAR,
      side VARCHAR, rank BIGINT, seat_name VARCHAR, seat_kind VARCHAR,
      buy_amount DOUBLE, sell_amount DOUBLE, net_amount DOUBLE,
      buy_ratio DOUBLE, sell_ratio DOUBLE, trade_id VARCHAR
    )`,
    `CREATE TABLE lhb_institution(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR,
      inst_buy_count BIGINT, inst_sell_count BIGINT,
      inst_buy_amount DOUBLE, inst_sell_amount DOUBLE, inst_net_amount DOUBLE,
      reason_raw VARCHAR
    )`,
  ];
}

function calendarSql(dates: readonly string[]): string {
  return `INSERT INTO trading_calendar(trade_date, seq, source_id) VALUES ${dates
    .map((d, i) => `(DATE '${d}', ${i + 1}, 'test')`)
    .join(", ")}`;
}

interface EventPartial {
  d: string;
  code: string;
  name: string;
  reason: string;
  market?: string;
  reason_norm?: string | null;
  board_type?: string | null;
  close?: number | null;
  pct_chg?: number | null;
  turnover_rate?: number | null;
  amount?: number | null;
  float_market_cap?: number | null;
  lhb_buy_amount?: number | null;
  lhb_sell_amount?: number | null;
  lhb_net_amount?: number | null;
  lhb_total_amount?: number | null;
  net_ratio?: number | null;
  deal_ratio?: number | null;
  explain?: string | null;
  d1_chg?: number | null;
  d2_chg?: number | null;
  d5_chg?: number | null;
  d10_chg?: number | null;
  buy_seat_count?: number | null;
  sell_seat_count?: number | null;
  trade_id?: string | null;
}

function ev(p: EventPartial): Record<string, unknown> {
  return {
    trade_date: p.d,
    code: p.code,
    market: p.market ?? "SZ",
    name: p.name,
    reason_raw: p.reason,
    reason_norm: p.reason_norm ?? null,
    board_type: p.board_type ?? "主板",
    close: p.close ?? 10,
    pct_chg: p.pct_chg ?? null,
    turnover_rate: p.turnover_rate ?? null,
    amount: p.amount ?? null,
    float_market_cap: p.float_market_cap ?? null,
    lhb_buy_amount: p.lhb_buy_amount ?? null,
    lhb_sell_amount: p.lhb_sell_amount ?? null,
    lhb_net_amount: p.lhb_net_amount ?? null,
    lhb_total_amount: p.lhb_total_amount ?? null,
    net_ratio: p.net_ratio ?? null,
    deal_ratio: p.deal_ratio ?? null,
    explain: p.explain ?? null,
    d1_chg: p.d1_chg ?? null,
    d2_chg: p.d2_chg ?? null,
    d5_chg: p.d5_chg ?? null,
    d10_chg: p.d10_chg ?? null,
    buy_seat_count: p.buy_seat_count ?? null,
    sell_seat_count: p.sell_seat_count ?? null,
    trade_id: p.trade_id ?? null,
  };
}

interface SeatPartial {
  d: string;
  code: string;
  name: string;
  reason: string;
  side: "BUY" | "SELL";
  rank: number | null;
  seat: string;
  kind: string;
  buy: number | null;
  sell: number | null;
  net?: number | null;
  buy_ratio?: number | null;
  sell_ratio?: number | null;
  market?: string;
  trade_id?: string;
}

function seatRow(p: SeatPartial): Record<string, unknown> {
  const net = p.net !== undefined ? p.net : (p.buy ?? 0) - (p.sell ?? 0);
  return {
    trade_date: p.d,
    code: p.code,
    market: p.market ?? "SZ",
    name: p.name,
    reason_raw: p.reason,
    side: p.side,
    rank: p.rank,
    seat_name: p.seat,
    seat_kind: p.kind,
    buy_amount: p.buy,
    sell_amount: p.sell,
    net_amount: net,
    buy_ratio: p.buy_ratio ?? null,
    sell_ratio: p.sell_ratio ?? null,
    trade_id: p.trade_id ?? "seat-trade",
  };
}

function instRow(p: {
  d: string;
  code: string;
  name: string;
  reason: string;
  buy_count: number;
  sell_count: number;
  buy: number;
  sell: number;
  net: number;
}): Record<string, unknown> {
  return {
    trade_date: p.d,
    code: p.code,
    market: "SZ",
    name: p.name,
    inst_buy_count: p.buy_count,
    inst_sell_count: p.sell_count,
    inst_buy_amount: p.buy,
    inst_sell_amount: p.sell,
    inst_net_amount: p.net,
    reason_raw: p.reason,
  };
}

async function createDb(file: string, statements: string[]): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    for (const sql of statements) {
      if (sql.trim()) await conn.run(sql);
    }
  } finally {
    conn.disconnectSync();
    inst.closeSync();
  }
}

// -------------------- 每日榜单 / 个股 / 席位列表 夹具

const REASON_DAY_UP = "日涨幅偏离值达到7%的前5只证券";
const REASON_DAY_TURN = "日换手率达到20%的前5只证券";
const REASON_DAY_AMP = "日振幅值达到15%的前5只证券";
const REASON_CONT_UP = "连续三个交易日内，涨幅偏离值累计达到20%的证券";
const REASON_DAY_DOWN = "日跌幅偏离值达到7%的前5只证券";
const REASON_CONT_DOWN = "连续三个交易日内，跌幅偏离值累计达到20%的证券";
const REASON_NONST_CONT = "非ST、*ST和S证券连续三个交易日内收盘价格涨幅偏离值累计达到20%的证券";
const REASON_DAY_15 = "日涨幅达到15%的前5只证券";

function dailyFixtureStatements(): string[] {
  const events: Array<Record<string, unknown>> = [
    ev({
      d: "2026-12-24", code: "000000", name: "测试股", reason: REASON_DAY_UP, trade_id: "9000",
      close: 10, pct_chg: 1.0, turnover_rate: 2.0, amount: 100000, float_market_cap: 1_000_000_000,
      lhb_buy_amount: 1000, lhb_sell_amount: 500, lhb_net_amount: 500, lhb_total_amount: 1500,
      net_ratio: 1.0, deal_ratio: 5, explain: "测试", d1_chg: 1.0, d2_chg: null, d5_chg: 2.0, d10_chg: null,
      buy_seat_count: 1, sell_seat_count: 1,
    }),
    ev({
      d: "2026-12-28", code: "600009", market: "SH", name: "前期股", reason: REASON_DAY_UP, trade_id: "9001",
      close: 20, pct_chg: 3.0, turnover_rate: 4.0, amount: 200000, float_market_cap: 2_000_000_000,
      lhb_buy_amount: 2000, lhb_sell_amount: 1000, lhb_net_amount: 1000, lhb_total_amount: 3000,
      net_ratio: 1.5, deal_ratio: 5, explain: "前期", d1_chg: 0.5, buy_seat_count: 2, sell_seat_count: 1,
    }),
    ev({
      d: "2026-12-29", code: "000001", name: "甲股份", reason: REASON_DAY_UP, trade_id: "9100",
      close: 10.5, pct_chg: 10.0, turnover_rate: 13.0, amount: 1_000_000_000, float_market_cap: 12_000_000_000,
      lhb_buy_amount: 120000000, lhb_sell_amount: 70000000, lhb_net_amount: 50000000, lhb_total_amount: 190000000,
      net_ratio: 3.1, deal_ratio: 18.5, explain: "昨日上榜",
      d1_chg: 2.2, d2_chg: -1.1, d5_chg: 4.4, d10_chg: null, buy_seat_count: 5, sell_seat_count: 5,
    }),
    // 12-30 000001: 4 条原因,主事件应为 单日振幅(trade_id 1003,deal_ratio 25,与 1004 并列时取小 trade_id)
    ev({
      d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_UP, reason_norm: "日涨幅偏离",
      trade_id: "1002", close: 11.5, pct_chg: 10.0, turnover_rate: 15.0, amount: 1_500_000_000, float_market_cap: 14_000_000_000,
      lhb_buy_amount: 100000, lhb_sell_amount: 60000, lhb_net_amount: 40000, lhb_total_amount: 160000,
      net_ratio: 2.5, deal_ratio: 20, explain: "单日涨幅",
      d1_chg: 5.5, d2_chg: null, d5_chg: -2.0, d10_chg: null, buy_seat_count: 5, sell_seat_count: 4,
    }),
    ev({
      d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_CONT_UP, reason_norm: "连续三日涨幅",
      trade_id: "1001", close: 11.5, pct_chg: 10.0, turnover_rate: 15.0, amount: 1_500_000_000, float_market_cap: 14_000_000_000,
      lhb_buy_amount: 300000, lhb_sell_amount: 100000, lhb_net_amount: 200000, lhb_total_amount: 400000,
      net_ratio: 6.0, deal_ratio: 50, explain: "连续三日",
      d1_chg: 9.9, d2_chg: 8.8, d5_chg: 7.7, d10_chg: 6.6, buy_seat_count: 10, sell_seat_count: 9,
    }),
    ev({
      d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_TURN, reason_norm: "日换手率",
      trade_id: "1004", close: 11.5, pct_chg: 10.0, turnover_rate: 15.0, amount: 1_500_000_000, float_market_cap: 14_000_000_000,
      lhb_buy_amount: 120000, lhb_sell_amount: 70000, lhb_net_amount: 50000, lhb_total_amount: 190000,
      net_ratio: 3.0, deal_ratio: 25, explain: "单日换手",
      d1_chg: 6.6, d2_chg: 3.3, d5_chg: 1.1, d10_chg: -1.0, buy_seat_count: 6, sell_seat_count: 5,
    }),
    ev({
      d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, reason_norm: "日振幅",
      trade_id: "1003", close: 11.5, pct_chg: 10.0, turnover_rate: 15.0, amount: 1_500_000_000, float_market_cap: 14_000_000_000,
      lhb_buy_amount: 150000, lhb_sell_amount: 80000, lhb_net_amount: 70000, lhb_total_amount: 230000,
      net_ratio: 3.5, deal_ratio: 25, explain: "单日振幅",
      d1_chg: 7.7, d2_chg: 4.4, d5_chg: 2.2, d10_chg: 0.5, buy_seat_count: 7, sell_seat_count: 6,
    }),
    ev({
      d: "2026-12-30", code: "000002", name: "乙股份", reason: REASON_DAY_DOWN, reason_norm: "日跌幅偏离",
      trade_id: "1006", close: 8.0, pct_chg: -8.0, turnover_rate: 9.0, amount: 500_000_000, float_market_cap: 6_000_000_000,
      lhb_buy_amount: 20000, lhb_sell_amount: 70000, lhb_net_amount: -50000, lhb_total_amount: 90000,
      net_ratio: -4.0, deal_ratio: 10, explain: "单日跌幅",
      d1_chg: null, d2_chg: null, d5_chg: null, d10_chg: null, buy_seat_count: 3, sell_seat_count: 4,
    }),
    ev({
      d: "2026-12-30", code: "600003", market: "SH", name: "丙股份", reason: REASON_CONT_DOWN, reason_norm: "连续三日跌幅",
      trade_id: "1008", close: 20, pct_chg: 5.0, turnover_rate: 20.0, amount: 300_000_000, float_market_cap: 4_000_000_000,
      lhb_buy_amount: 30000, lhb_sell_amount: 10000, lhb_net_amount: 20000, lhb_total_amount: 40000,
      net_ratio: 1.0, deal_ratio: 5, explain: "连续跌幅",
      d1_chg: null, d2_chg: 1.5, d5_chg: null, d10_chg: null, buy_seat_count: 2, sell_seat_count: 2,
    }),
    ev({
      d: "2026-12-30", code: "600003", market: "SH", name: "丙股份", reason: REASON_NONST_CONT, reason_norm: "非ST连续涨幅",
      trade_id: "1009", close: 20, pct_chg: 5.0, turnover_rate: 20.0, amount: 300_000_000, float_market_cap: 4_000_000_000,
      lhb_buy_amount: 40000, lhb_sell_amount: 50000, lhb_net_amount: -10000, lhb_total_amount: 90000,
      net_ratio: -0.5, deal_ratio: null, explain: "非ST连续",
      d1_chg: 1.1, d2_chg: 2.2, d5_chg: 3.3, d10_chg: 4.4, buy_seat_count: 2, sell_seat_count: 2,
    }),
  ];

  const institutions: Array<Record<string, unknown>> = [
    instRow({
      d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_CONT_UP,
      buy_count: 10, sell_count: 10, buy: 20_000_000, sell: 10_000_000, net: 9_999_999,
    }),
    instRow({
      d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP,
      buy_count: 2, sell_count: 1, buy: 5000, sell: 2000, net: 3000,
    }),
    instRow({
      d: "2026-12-30", code: "000002", name: "乙股份", reason: REASON_DAY_AMP,
      buy_count: 1, sell_count: 0, buy: 1500, sell: 500, net: 1000,
    }),
    instRow({
      d: "2026-12-30", code: "000002", name: "乙股份", reason: REASON_DAY_UP,
      buy_count: 0, sell_count: 2, buy: 1000, sell: 6000, net: -5000,
    }),
  ];

  const seats: Array<Record<string, unknown>> = [];
  // 12-24 000000
  seats.push(seatRow({ d: "2026-12-24", code: "000000", name: "测试股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 100000, sell: 0 }));
  // 12-29 000001
  seats.push(seatRow({ d: "2026-12-29", code: "000001", name: "甲股份", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 200000, sell: 0 }));
  seats.push(seatRow({ d: "2026-12-29", code: "000001", name: "甲股份", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: B, kind: "营业部", buy: 150000, sell: 0 }));
  seats.push(seatRow({ d: "2026-12-29", code: "000001", name: "甲股份", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: INST, kind: "机构专用", buy: 300000, sell: 0 }));

  // 12-30 000001: 原因 D(主) 的原始行
  const rows30 = [
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 50_000_000, sell: 1_000_000, net: 49_000_000, buy_ratio: 10, sell_ratio: 0.2 }),
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "BUY", rank: 1, seat: INST, kind: "机构专用", buy: 30_000_000, sell: 5_000_000, net: 25_000_000 }),
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "BUY", rank: 4, seat: INST, kind: "机构专用", buy: 10_000_000, sell: 1_000_000, net: 9_000_000 }),
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "BUY", rank: 2, seat: B, kind: "营业部", buy: 20_000_000, sell: 0, net: 20_000_000 }),
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "BUY", rank: 3, seat: SZGT, kind: "深股通", buy: 15_000_000, sell: 12_000_000, net: 3_000_000 }),
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "SELL", rank: 2, seat: A, kind: "营业部", buy: 1_000_000, sell: 30_000_000, net: -29_000_000 }),
    seatRow({ d: "2026-12-30", code: "000001", name: "甲股份", reason: REASON_DAY_AMP, side: "SELL", rank: 1, seat: OTHER_CHANNEL, kind: "其他", buy: 0, sell: 8_000_000, net: -8_000_000 }),
  ];
  seats.push(...rows30);
  // 同一股票-日因另一条上榜原因重复出现的相同原始行(普通席位应取 max 不叠加;汇总通道去重再求和)
  for (const r of rows30) seats.push({ ...r, reason_raw: REASON_DAY_TURN });
  // 12-30 000002: 用于“彩田路”子串多匹配
  seats.push(seatRow({ d: "2026-12-30", code: "000002", name: "乙股份", reason: REASON_DAY_DOWN, side: "BUY", rank: 1, seat: D, kind: "营业部", buy: 500000, sell: 0 }));

  return [
    ...ddl(),
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    calendarSql(["2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30"]),
    insertSql("lhb_events", EVENT_COLS, events),
    insertSql("lhb_seats", SEAT_COLS, seats),
    insertSql("lhb_institution", INST_COLS, institutions),
  ];
}

// -------------------- 每日榜单扩展字段(is_st / is_gem_or_star / top seats)夹具

const PILL_DATE = "2026-12-30";
const P1 = "华泰证券股份有限公司南京一号证券营业部";
const P2 = "华泰证券股份有限公司南京二号证券营业部";
const P3 = "华泰证券股份有限公司南京三号证券营业部";
const P4 = "华泰证券股份有限公司南京四号证券营业部";
const P5 = "华泰证券股份有限公司南京五号证券营业部";
const P6 = "华泰证券股份有限公司南京六号证券营业部";
const N1 = "财信证券股份有限公司长沙一号证券营业部";
const N2 = "财信证券股份有限公司长沙二号证券营业部";
const N3 = "财信证券股份有限公司长沙三号证券营业部";
const N4 = "财信证券股份有限公司长沙四号证券营业部";
const HGT = "沪股通专用";
const T_BJ = "示例证券股份有限公司北京营业部";
const T_SH = "示例证券股份有限公司上海营业部";
const ROUND_SEAT = "示例证券股份有限公司小数营业部";

function pillFixtureStatements(): string[] {
  const events: Array<Record<string, unknown>> = [
    ev({ d: PILL_DATE, code: "000010", name: "普通股份", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1001" }),
    ev({ d: PILL_DATE, code: "000010", name: "普通股份", board_type: "主板", reason: REASON_CONT_UP, trade_id: "p1002" }),
    ev({ d: PILL_DATE, code: "300010", name: "ST国晟", board_type: "创业板", reason: REASON_DAY_UP, trade_id: "p1003" }),
    ev({ d: PILL_DATE, code: "301011", name: "*ST岭南", board_type: "", reason: REASON_DAY_UP, trade_id: "p1004" }),
    ev({ d: PILL_DATE, code: "002012", name: "退市整理名称", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1005" }),
    ev({ d: PILL_DATE, code: "002013", name: "某某退", board_type: "", reason: REASON_DAY_UP, trade_id: "p1006" }),
    ev({ d: PILL_DATE, code: "688010", name: "科创正常", board_type: "科创板", reason: REASON_DAY_UP, trade_id: "p1007" }),
    ev({ d: PILL_DATE, code: "689011", name: "科创CDR", board_type: "", reason: REASON_DAY_UP, trade_id: "p1008" }),
    ev({ d: PILL_DATE, code: "920010", name: "北交正常", board_type: "北交所", reason: REASON_DAY_UP, trade_id: "p1009" }),
    ev({ d: PILL_DATE, code: "830011", name: "北交空板", board_type: "", reason: REASON_DAY_UP, trade_id: "p1010" }),
    ev({ d: PILL_DATE, code: "000014", name: "深主空板", board_type: "", reason: REASON_DAY_UP, trade_id: "p1011" }),
    ev({ d: PILL_DATE, code: "300015", name: "创业空板", board_type: "", reason: REASON_DAY_UP, trade_id: "p1012" }),
    ev({ d: PILL_DATE, code: "688016", name: "科创未知板", board_type: "其他", reason: REASON_DAY_UP, trade_id: "p1013" }),
    ev({ d: PILL_DATE, code: "300999", name: "主板非创业", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1014" }),
    ev({ d: PILL_DATE, code: "600999", name: "创业非300", board_type: "创业板", reason: REASON_DAY_UP, trade_id: "p1015" }),
    ev({ d: PILL_DATE, code: "600018", name: "   ", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1016" }),
    ev({ d: PILL_DATE, code: "000020", name: "无席位股", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1017" }),
    ev({ d: PILL_DATE, code: "000030", name: "小数股", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1018" }),
    ev({ d: PILL_DATE, code: "000031", name: "同名净额股", board_type: "主板", reason: REASON_DAY_UP, trade_id: "p1019" }),
  ];

  const rich = [
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: P1, kind: "营业部", buy: 1000, sell: 200 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: P2, kind: "营业部", buy: 900, sell: 100 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 3, seat: P3, kind: "营业部", buy: 700, sell: 0 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 4, seat: P4, kind: "营业部", buy: 600, sell: 0 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 5, seat: P5, kind: "营业部", buy: 500, sell: 0 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 6, seat: P6, kind: "营业部", buy: 400, sell: 400 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: INST, kind: "机构专用", buy: 600, sell: 0 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: INST, kind: "机构专用", buy: 50, sell: 0 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: HGT, kind: "沪股通", buy: 100, sell: 100 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "SELL", rank: 1, seat: N1, kind: "营业部", buy: 0, sell: 1000 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "SELL", rank: 2, seat: N2, kind: "营业部", buy: 100, sell: 500 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "SELL", rank: 3, seat: N3, kind: "营业部", buy: 0, sell: 400 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "SELL", rank: 4, seat: N4, kind: "营业部", buy: 50, sell: 200 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "SELL", rank: 1, seat: SZGT, kind: "深股通", buy: 0, sell: 300 }),
    seatRow({ d: PILL_DATE, code: "000010", name: "普通股份", reason: REASON_DAY_UP, side: "SELL", rank: 2, seat: SZGT, kind: "深股通", buy: 0, sell: 150 }),
  ];
  const seats: Array<Record<string, unknown>> = [];
  for (const r of rich) {
    seats.push(r);
    // 同一条上榜原因(连续三日)重复出现:普通营业部取 max 不叠加,汇总通道去重后求和
    seats.push({ ...r, reason_raw: REASON_CONT_UP });
  }
  seats.push(
    seatRow({ d: PILL_DATE, code: "000030", name: "小数股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: ROUND_SEAT, kind: "营业部", buy: 100.126, sell: 20.004 }),
    seatRow({ d: PILL_DATE, code: "000031", name: "同名净额股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: T_BJ, kind: "营业部", buy: 300, sell: 100 }),
    seatRow({ d: PILL_DATE, code: "000031", name: "同名净额股", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: T_SH, kind: "营业部", buy: 300, sell: 100 }),
  );

  return [
    ...ddl(),
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    calendarSql([PILL_DATE]),
    insertSql("lhb_events", EVENT_COLS, events),
    insertSql("lhb_seats", SEAT_COLS, seats),
  ];
}

// -------------------- 席位详情 / 联动 / 关注 夹具

function relationFixtureStatements(): string[] {
  const events: Array<Record<string, unknown>> = [
    ev({
      d: "2026-11-30", code: "600001", market: "SH", name: "月初股", reason: REASON_DAY_UP, trade_id: "2001",
      pct_chg: 1.0, turnover_rate: 1.0, float_market_cap: 10, d1_chg: 1.0, d2_chg: 2.0, d5_chg: 3.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_DAY_UP, trade_id: "2002",
      pct_chg: 10.0, turnover_rate: 2.0, float_market_cap: 20, d1_chg: -1.0, d2_chg: null, d5_chg: 4.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_CONT_UP, reason_norm: "连续三日涨幅", trade_id: "2000",
      deal_ratio: 30, pct_chg: 10.0, turnover_rate: 2.0, float_market_cap: 20,
      d1_chg: 99, d2_chg: 99, d5_chg: 99, d10_chg: 99,
    }),
    ev({
      d: "2026-12-24", code: "000102", name: "乙科技", reason: REASON_DAY_TURN, trade_id: "2003",
      pct_chg: 10.0, turnover_rate: 3.0, float_market_cap: 30, d1_chg: 2.0, d2_chg: 1.0, d5_chg: null, d10_chg: null,
    }),
    ev({
      d: "2026-12-25", code: "000101", name: "甲科技", reason: REASON_DAY_UP, trade_id: "2004",
      pct_chg: 5.0, turnover_rate: 2.0, float_market_cap: 25, d1_chg: 1.0, d2_chg: 1.0, d5_chg: 1.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-25", code: "000102", name: "乙科技", reason: REASON_DAY_UP, trade_id: "2005",
      pct_chg: 20.0, turnover_rate: 4.0, float_market_cap: 40, d1_chg: 5.0, d2_chg: 3.0, d5_chg: 6.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-28", code: "000102", name: "乙科技", reason: REASON_DAY_UP, trade_id: "2006",
      pct_chg: 2.0, turnover_rate: 4.0, float_market_cap: 45, d1_chg: 0, d2_chg: 0, d5_chg: 0, d10_chg: null,
    }),
    ev({
      d: "2026-12-28", code: "000103", name: "丙科技", reason: REASON_DAY_15, trade_id: "2007",
      board_type: "创业板", pct_chg: 5.0, turnover_rate: 5.0, float_market_cap: 50,
      d1_chg: 3.0, d2_chg: -2.0, d5_chg: 2.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-28", code: "000104", name: "丁科技", reason: REASON_DAY_15, trade_id: "2008",
      board_type: "科创板", pct_chg: 1.0, turnover_rate: 6.0, float_market_cap: 55,
      d1_chg: 0, d2_chg: 0, d5_chg: 0, d10_chg: null,
    }),
    ev({
      d: "2026-12-29", code: "000103", name: "丙科技", reason: REASON_DAY_UP, trade_id: "2009",
      board_type: "创业板", pct_chg: 3.0, turnover_rate: 5.0, float_market_cap: 62,
      d1_chg: 1.0, d2_chg: 1.0, d5_chg: 1.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-29", code: "000104", name: "丁科技", reason: REASON_DAY_15, trade_id: "2010",
      board_type: "科创板", pct_chg: -5.0, turnover_rate: 6.0, float_market_cap: 60,
      d1_chg: null, d2_chg: 4.0, d5_chg: -1.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-30", code: "000103", name: "丙科技", reason: REASON_DAY_15, trade_id: "2011",
      board_type: "创业板", pct_chg: 15.0, turnover_rate: 7.0, float_market_cap: 70,
      d1_chg: 4.0, d2_chg: 5.0, d5_chg: 1.0, d10_chg: null,
    }),
    ev({
      d: "2026-12-30", code: "000104", name: "丁科技", reason: REASON_DAY_UP, trade_id: "2012",
      board_type: "科创板", pct_chg: 6.0, turnover_rate: 8.0, float_market_cap: 75,
      d1_chg: 2.5, d2_chg: 1.0, d5_chg: 1.0, d10_chg: null,
    }),
  ];

  const seats: Array<Record<string, unknown>> = [
    // A
    seatRow({ d: "2026-11-30", code: "600001", market: "SH", name: "月初股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 100000, sell: 0 }),
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 1000000, sell: 20000 }),
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_CONT_UP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 1000000, sell: 20000 }),
    seatRow({ d: "2026-12-24", code: "000102", name: "乙科技", reason: REASON_DAY_TURN, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 200000, sell: 0 }),
    seatRow({ d: "2026-12-25", code: "000102", name: "乙科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 400000, sell: 0 }),
    seatRow({ d: "2026-12-28", code: "000103", name: "丙科技", reason: REASON_DAY_15, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 300000, sell: 0 }),
    seatRow({ d: "2026-12-29", code: "000104", name: "丁科技", reason: REASON_DAY_15, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 500000, sell: 0 }),
    seatRow({ d: "2026-12-30", code: "000103", name: "丙科技", reason: REASON_DAY_15, side: "BUY", rank: 1, seat: A, kind: "营业部", buy: 700000, sell: 0 }),
    seatRow({ d: "2026-12-30", code: "000103", name: "丙科技", reason: REASON_DAY_15, side: "SELL", rank: 2, seat: A, kind: "营业部", buy: 0, sell: 30000 }),
    // B
    seatRow({ d: "2026-12-24", code: "000102", name: "乙科技", reason: REASON_DAY_TURN, side: "BUY", rank: 1, seat: B, kind: "营业部", buy: 150000, sell: 0 }),
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "SELL", rank: 1, seat: B, kind: "营业部", buy: 0, sell: 120000 }),
    seatRow({ d: "2026-12-25", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: B, kind: "营业部", buy: 400000, sell: 10000 }),
    seatRow({ d: "2026-12-28", code: "000102", name: "乙科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: B, kind: "营业部", buy: 600000, sell: 0 }),
    seatRow({ d: "2026-12-28", code: "000104", name: "丁科技", reason: REASON_DAY_15, side: "BUY", rank: 1, seat: B, kind: "营业部", buy: 250000, sell: 0 }),
    seatRow({ d: "2026-12-29", code: "000103", name: "丙科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: B, kind: "营业部", buy: 200000, sell: 0 }),
    seatRow({ d: "2026-12-30", code: "000104", name: "丁科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: B, kind: "营业部", buy: 350000, sell: 0 }),
    // C
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: C, kind: "营业部", buy: 300000, sell: 0 }),
    seatRow({ d: "2026-12-25", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: C, kind: "营业部", buy: 100000, sell: 0 }),
    seatRow({ d: "2026-12-29", code: "000103", name: "丙科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: C, kind: "营业部", buy: 120000, sell: 0 }),
    // D
    seatRow({ d: "2026-12-29", code: "000104", name: "丁科技", reason: REASON_DAY_15, side: "BUY", rank: 1, seat: D, kind: "营业部", buy: 30000, sell: 0 }),
    seatRow({ d: "2026-12-30", code: "000104", name: "丁科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: D, kind: "营业部", buy: 50000, sell: 0 }),
    // 汇总通道:机构专用,同两行在两个原因下重复,去重后求和
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: INST, kind: "机构专用", buy: 800000, sell: 200000 }),
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: INST, kind: "机构专用", buy: 200000, sell: 100000 }),
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_CONT_UP, side: "BUY", rank: 1, seat: INST, kind: "机构专用", buy: 800000, sell: 200000 }),
    seatRow({ d: "2026-12-24", code: "000101", name: "甲科技", reason: REASON_CONT_UP, side: "BUY", rank: 2, seat: INST, kind: "机构专用", buy: 200000, sell: 100000 }),
    // kind != 营业部 的汇总标签(仅卖出,用于 premium 样本为 0)
    seatRow({ d: "2026-12-30", code: "000103", name: "丙科技", reason: REASON_DAY_15, side: "SELL", rank: 1, seat: OTHER_CHANNEL, kind: "其他", buy: 0, sell: 50000 }),
  ];

  return [
    ...ddl(),
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    calendarSql(["2026-11-30", "2026-12-24", "2026-12-25", "2026-12-28", "2026-12-29", "2026-12-30"]),
    insertSql("lhb_events", EVENT_COLS, events),
    insertSql("lhb_seats", SEAT_COLS, seats),
  ];
}

// -------------------- 席位详情日/周/月序列夹具(跨月/跨年自然周、金额 round、重复原因去重)

const PERIOD_SEAT = "示例证券股份有限公司周期营业部";

function periodFixtureStatements(): string[] {
  const seats: Array<Record<string, unknown>> = [
    // 跨月自然周:2026-11-30(周一) 与 2026-12-01(周二) 同属 2026-11-30 周,但分属 11/12 月
    seatRow({ d: "2026-11-30", code: "000201", name: "周期股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: PERIOD_SEAT, kind: "营业部", buy: 1000, sell: 0 }),
    seatRow({ d: "2026-12-01", code: "000201", name: "周期股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: PERIOD_SEAT, kind: "营业部", buy: 100.124, sell: 20.004 }),
    seatRow({ d: "2026-12-01", code: "000202", name: "周期股二", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: PERIOD_SEAT, kind: "营业部", buy: 200, sell: 0 }),
    // 同一股票-日另一条上榜原因重复出现:普通营业部按 max 去重,不叠加金额也不增加 events
    seatRow({ d: "2026-12-01", code: "000202", name: "周期股二", reason: REASON_CONT_UP, side: "BUY", rank: 2, seat: PERIOD_SEAT, kind: "营业部", buy: 200, sell: 0 }),
    // 跨年自然周:2026-12-31(周四) 与 2027-01-01(周五) 同属 2026-12-28 周,但分属 2026-12 / 2027-01 月
    seatRow({ d: "2026-12-31", code: "000201", name: "周期股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: PERIOD_SEAT, kind: "营业部", buy: 500, sell: 50 }),
    seatRow({ d: "2027-01-01", code: "000202", name: "周期股二", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: PERIOD_SEAT, kind: "营业部", buy: 300, sell: 0 }),
    // 下一自然周:2027-01-04(周一)
    seatRow({ d: "2027-01-04", code: "000201", name: "周期股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: PERIOD_SEAT, kind: "营业部", buy: 150, sell: 30 }),
  ];
  return [...ddl(), insertSql("lhb_seats", SEAT_COLS, seats)];
}

// -------------------- 席位风格夹具(日线连板/触板/涨跌幅、卖出配对、无日线未匹配)

const STYLE_SEAT = "示例证券股份有限公司风格营业部";
const STYLE_DATES = [
  "2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24",
  "2026-12-25", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31",
];

function styleFixtureStatements(): string[] {
  interface StyleDaily {
    d: string; code: string; pct: number; open: number; high: number; low: number; pre: number;
    lup: number; ldp: number; lu: number; ldf: number;
  }
  const daily: StyleDaily[] = [];
  const base = { pre: 10, lup: 10, ldp: 9, ldf: 0 };
  // 000304:从 12-17 起连续 11 个交易日一字涨停,用于全市场最高板(12-30 为 10 板)
  for (const d of STYLE_DATES) {
    daily.push({ ...base, d, code: "000304", pct: 10, open: 10, high: 10, low: 10, lu: 1 });
  }
  // 000301:12-24/25/28 三连板(换手/T字/换手板);12-29 触板未封;12-30 下跌
  daily.push({ ...base, d: "2026-12-24", code: "000301", pct: 10, open: 9.5, high: 10, low: 9.4, lu: 1 });
  daily.push({ ...base, d: "2026-12-25", code: "000301", pct: 10, open: 10, high: 10, low: 9.8, lu: 1 });
  daily.push({ ...base, d: "2026-12-28", code: "000301", pct: 10, open: 9.5, high: 10, low: 9.3, lu: 1 });
  daily.push({ ...base, d: "2026-12-29", code: "000301", pct: 3, open: 9.8, high: 10, low: 9.6, lu: 0 });
  daily.push({ ...base, d: "2026-12-30", code: "000301", pct: -4, open: 9.8, high: 9.8, low: 9.8, lu: 0 });
  // 000305:12-29 跌 1%(低吸/其他)、12-30 涨 4%(半路/追涨)、12-31 触板未封
  daily.push({ ...base, d: "2026-12-29", code: "000305", pct: -1, open: 9.9, high: 9.9, low: 9.7, lu: 0 });
  daily.push({ ...base, d: "2026-12-30", code: "000305", pct: 4, open: 9.8, high: 9.9, low: 9.6, lu: 0 });
  daily.push({ ...base, d: "2026-12-31", code: "000305", pct: 3, open: 9.8, high: 10, low: 9.7, lu: 0 });

  const dailySql = `INSERT INTO daily(trade_date, code, pct_chg, open, high, low, pre_close, limit_up_price, limit_down_price, limit_up_flag, limit_down_flag, board_type, list_date, is_st) VALUES ${daily
    .map((r) => `(DATE '${r.d}', '${r.code}', ${r.pct}, ${r.open}, ${r.high}, ${r.low}, ${r.pre}, ${r.lup}, ${r.ldp}, ${r.lu}, ${r.ldf}, '主板', DATE '2015-01-01', 0)`)
    .join(", ")}`;

  const seats: Array<Record<string, unknown>> = [];
  for (const d of ["2026-12-24", "2026-12-25", "2026-12-28", "2026-12-29"]) {
    seats.push(seatRow({ d, code: "000301", name: "风格甲", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: STYLE_SEAT, kind: "营业部", buy: 1000, sell: 0 }));
  }
  // 12-29 同日卖出与买入合并成一个 seat_day;12-30 再卖一次
  seats.push(seatRow({ d: "2026-12-29", code: "000301", name: "风格甲", reason: REASON_DAY_UP, side: "SELL", rank: 2, seat: STYLE_SEAT, kind: "营业部", buy: 0, sell: 500 }));
  seats.push(seatRow({ d: "2026-12-30", code: "000301", name: "风格甲", reason: REASON_DAY_UP, side: "SELL", rank: 2, seat: STYLE_SEAT, kind: "营业部", buy: 0, sell: 300 }));
  for (const d of ["2026-12-29", "2026-12-30", "2026-12-31"]) {
    seats.push(seatRow({ d, code: "000305", name: "风格乙", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: STYLE_SEAT, kind: "营业部", buy: 800, sell: 0 }));
  }
  seats.push(seatRow({ d: "2026-12-30", code: "000304", name: "风格丁", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: STYLE_SEAT, kind: "营业部", buy: 900, sell: 0 }));
  // 北交所 920001 无 daily 行:单日榜买入榜净买入计入 unmatched,不计入风格样本
  seats.push(seatRow({ d: "2026-12-30", code: "920001", market: "BJ", name: "北交股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: STYLE_SEAT, kind: "营业部", buy: 700, sell: 0 }));

  return [
    ...ddl(),
    `CREATE TABLE daily(trade_date DATE, code VARCHAR, pct_chg DOUBLE, open DOUBLE, high DOUBLE, low DOUBLE, pre_close DOUBLE,
      limit_up_price DOUBLE, limit_down_price DOUBLE, limit_up_flag INTEGER, limit_down_flag INTEGER,
      board_type VARCHAR, list_date DATE, is_st INTEGER)`,
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    calendarSql(STYLE_DATES),
    dailySql,
    insertSql("lhb_seats", SEAT_COLS, seats),
  ];
}

// -------------------- 批量边界夹具(shared_activity 上限 120 / timeline 上限 30)

const BULK_DATES: readonly string[] = Array.from({ length: 65 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 0, 1 + i));
  return d.toISOString().slice(0, 10);
});

function bulkFixtureStatements(): string[] {
  const events: Array<Record<string, unknown>> = [];
  const seats: Array<Record<string, unknown>> = [];
  BULK_DATES.forEach((d, i) => {
    events.push(ev({ d, code: "000999", name: "批量股", reason: REASON_DAY_UP, trade_id: `bulk-${String(i).padStart(4, "0")}` }));
    seats.push(seatRow({ d, code: "000999", name: "批量股", reason: REASON_DAY_UP, side: "BUY", rank: 1, seat: X, kind: "营业部", buy: 1000, sell: 200 }));
    seats.push(seatRow({ d, code: "000999", name: "批量股", reason: REASON_DAY_UP, side: "BUY", rank: 2, seat: Y, kind: "营业部", buy: 2000, sell: 0 }));
  });
  return [insertSql("lhb_events", EVENT_COLS, events), insertSql("lhb_seats", SEAT_COLS, seats)];
}

// ---------------------------------------------------------------- 测试生命周期

let root = "";
let dailyDb = "";
let pillDb = "";
let relationDb = "";
let periodDb = "";
let styleDb = "";
let bulkDb = "";
let eventsOnlyDb = "";
let seatsOnlyDb = "";
let badDb = "";

before(async () => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "va-lhb-views-"));
  dailyDb = path.join(root, "daily.duckdb");
  pillDb = path.join(root, "pill.duckdb");
  relationDb = path.join(root, "relation.duckdb");
  periodDb = path.join(root, "period.duckdb");
  styleDb = path.join(root, "style.duckdb");
  bulkDb = path.join(root, "bulk.duckdb");
  eventsOnlyDb = path.join(root, "events-only.duckdb");
  seatsOnlyDb = path.join(root, "seats-only.duckdb");
  badDb = path.join(root, "bad.duckdb");
  await createDb(dailyDb, dailyFixtureStatements());
  await createDb(pillDb, pillFixtureStatements());
  await createDb(relationDb, relationFixtureStatements());
  await createDb(periodDb, periodFixtureStatements());
  await createDb(styleDb, styleFixtureStatements());
  await createDb(bulkDb, [...ddl(), ...bulkFixtureStatements()]);
  await createDb(eventsOnlyDb, [ddl()[0]!]);
  await createDb(seatsOnlyDb, [ddl()[1]!]);
  fs.writeFileSync(badDb, "this is not a DuckDB database file");
});

afterEach(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env.ASTOCK_HISTORY_DB;
  else process.env.ASTOCK_HISTORY_DB = ORIGINAL_ENV;
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env.ASTOCK_HISTORY_DB;
  else process.env.ASTOCK_HISTORY_DB = ORIGINAL_ENV;
  fs.rmSync(root, { recursive: true, force: true });
});

async function useDb(db: string | null): Promise<void> {
  await resetHistoryDuckDb();
  if (db === null) delete process.env.ASTOCK_HISTORY_DB;
  else process.env.ASTOCK_HISTORY_DB = db;
}

function ctxWith(dataRoot: string): ServiceContext {
  return { ...BASE_CTX, dataRoot };
}

async function expectServiceError(promise: Promise<unknown>, code: string, text?: RegExp | string): Promise<Error> {
  let caught: unknown;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, `应抛出错误(期望 ${code})`);
  assert.equal((caught as ServiceError).code, code, `错误码应为 ${code},实际:${caught.message}`);
  if (typeof text === "string") assert.ok(caught.message.includes(text), `错误信息应包含 ${text},实际:${caught.message}`);
  else if (text) assert.match(caught.message, text);
  return caught;
}

// ---------------------------------------------------------------- 注册 / 台账种类

test("注册:8 个龙虎榜视图与 lhb_seat_watch 台账种类已登记", () => {
  const ids = listViews().map((v) => v.id);
  for (const id of [
    "lhb_daily", "lhb_stock", "lhb_seats", "lhb_seat",
    "lhb_seat_trades", "lhb_seat_relations", "lhb_pair", "lhb_watch",
  ]) {
    assert.ok(ids.includes(id), `应注册视图 ${id}`);
  }
  const kind = FINANCE_LEDGER_KINDS.lhb_seat_watch!;
  assert.equal(kind.label, "龙虎榜关注席位");
  assert.equal(kind.hiddenFromAssistant, undefined);
  assert.deepEqual(kind.required, ["seat_id", "seat_name"]);
  assert.ok(kind.properties.seat_id && kind.properties.seat_name && kind.properties.short_name && kind.properties.note);
  // 契约:必填席位名缺失被拒绝
  const badRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "va-lhb-kind-"));
  try {
    assert.throws(
      () => upsertRecord(badRoot, "lhb_seat_watch", { seat_id: "x" }),
      (e: unknown) => e instanceof LedgerError && e.code === "bad_record",
    );
  } finally {
    cleanupDataRoot(badRoot);
  }
});

// ---------------------------------------------------------------- lhb_daily

test("lhb_daily:默认最新日、多原因分组不跨原因加金额、主事件与机构匹配", async () => {
  await useDb(dailyDb);
  const ctx = ctxWith(ctxWith(path.join(root, "data-daily")).dataRoot);
  const out = await runView(ctx, "lhb_daily", {}, SIGNAL) as Record<string, any>;

  assert.equal(out.date, "2026-12-30");
  assert.equal(out.first_date, "2026-12-24");
  assert.equal(out.latest_date, "2026-12-30");
  assert.equal(out.prev_date, "2026-12-29");
  assert.equal(out.next_date, null);
  assert.equal(out.covered, true);
  assert.equal(out.trading_day, true);
  assert.equal(out.money_unit, "yuan");
  assert.ok(!Number.isNaN(Date.parse(out.generated_at)));

  assert.deepEqual(out.counts, {
    stocks: 3,
    events: 7,
    net_buy_stocks: 2,
    net_sell_stocks: 1,
    total_buy: 200000,
    total_sell: 160000,
  });
  assert.deepEqual(out.stocks.map((s: any) => s.code), ["000001", "600003", "000002"]);

  const s1 = out.stocks.find((s: any) => s.code === "000001");
  // 主事件:单日类型优先于 deal_ratio 更高的“连续”原因;同为单日、deal_ratio 25 并列时取 trade_id 最小(1003)
  assert.equal(s1.primary_reason, REASON_DAY_AMP);
  assert.equal(s1.lhb_buy_amount, 150000);
  assert.equal(s1.lhb_sell_amount, 80000);
  assert.equal(s1.lhb_net_amount, 70000);
  assert.equal(s1.deal_ratio, 25);
  assert.equal(s1.d1_chg, 7.7);
  assert.equal(s1.d2_chg, 4.4);
  assert.equal(s1.d5_chg, 2.2);
  assert.equal(s1.d10_chg, 0.5);
  assert.equal(s1.buy_seat_count, 7);
  assert.equal(s1.sell_seat_count, 6);
  assert.deepEqual(s1.reasons.map((r: any) => r.reason_raw), [
    REASON_DAY_AMP, REASON_DAY_TURN, REASON_DAY_UP, REASON_CONT_UP,
  ]);
  // 金额不跨原因相加:total_buy/total_sell 只用主事件
  assert.notEqual(out.counts.total_buy, 150000 + 120000 + 100000 + 300000 + 20000 + 30000 + 40000);
  assert.deepEqual(s1.institution, {
    inst_buy_count: 2, inst_sell_count: 1,
    inst_buy_amount: 5000, inst_sell_amount: 2000, inst_net_amount: 3000,
  });

  // 没有单日原因时在全部原因中按 deal_ratio 选(5 > null)
  const s3 = out.stocks.find((s: any) => s.code === "600003");
  assert.equal(s3.primary_reason, REASON_CONT_DOWN);
  assert.equal(s3.lhb_net_amount, 20000);
  assert.equal(s3.d1_chg, null);
  assert.equal(s3.d2_chg, 1.5);
  assert.deepEqual(s3.reasons.map((r: any) => r.reason_raw), [REASON_CONT_DOWN, REASON_NONST_CONT]);
  assert.equal(s3.institution, null);
  // “非ST...连续...累计”含连续/累计,不算单日原因
  const s2 = out.stocks.find((s: any) => s.code === "000002");
  assert.deepEqual(s2.institution, {
    inst_buy_count: 0, inst_sell_count: 2,
    inst_buy_amount: 1000, inst_sell_amount: 6000, inst_net_amount: -5000,
  });
  assert.ok(out.notes.some((n: string) => n.includes("不跨原因相加")));
  assert.ok(out.notes.some((n: string) => n.includes("不构成投资建议")));
});

test("lhb_daily:指定历史日、YYYYMMDD 输入、prev/next 与空/未覆盖 notes", async () => {
  await useDb(dailyDb);
  const ctx = ctxWith(path.join(root, "data-daily"));

  const hist = await runView(ctx, "lhb_daily", { date: "20261229" }, SIGNAL) as Record<string, any>;
  assert.equal(hist.date, "2026-12-29");
  assert.equal(hist.prev_date, "2026-12-28");
  assert.equal(hist.next_date, "2026-12-30");
  assert.equal(hist.covered, true);
  assert.equal(hist.trading_day, true);
  assert.equal(hist.stocks.length, 1);
  assert.equal(hist.stocks[0].code, "000001");
  assert.equal(hist.counts.total_buy, 120000000);
  assert.equal(hist.counts.total_sell, 70000000);

  const after = await runView(ctx, "lhb_daily", { date: "2026-12-31" }, SIGNAL) as Record<string, any>;
  assert.equal(after.date, "2026-12-31");
  assert.equal(after.covered, false);
  assert.equal(after.trading_day, false);
  assert.equal(after.prev_date, "2026-12-30");
  assert.equal(after.next_date, null);
  assert.deepEqual(after.stocks, []);
  assert.deepEqual(after.counts, {
    stocks: 0, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: null, total_sell: null,
  });
  assert.ok(after.notes.join(" ").includes("不在龙虎榜历史数据覆盖范围"));
  assert.ok(after.notes.join(" ").includes("不把未覆盖日期当作 0 家上榜"));

  // 覆盖范围内周末:covered=true 但非交易日、无记录
  const weekend = await runView(ctx, "lhb_daily", { date: "2026-12-26" }, SIGNAL) as Record<string, any>;
  assert.equal(weekend.date, "2026-12-26");
  assert.equal(weekend.covered, true);
  assert.equal(weekend.trading_day, false);
  assert.equal(weekend.prev_date, "2026-12-24");
  assert.equal(weekend.next_date, "2026-12-28");
  assert.deepEqual(weekend.stocks, []);
  assert.deepEqual(weekend.counts, {
    stocks: 0, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: null, total_sell: null,
  });
  assert.ok(weekend.notes.join(" ").includes("不是交易日"));

  await expectServiceError(runView(ctx, "lhb_daily", { date: "2026-02-31" }, SIGNAL), "bad_query", /日期/);
  await expectServiceError(runView(ctx, "lhb_daily", { date: "abc" }, SIGNAL), "bad_query", /日期/);
});

test("lhb_daily:is_st / is_gem_or_star / top_buy_seats / top_sell_seats 口径", async () => {
  await useDb(pillDb);
  const ctx = ctxWith(path.join(root, "data-pill"));
  const out = await runView(ctx, "lhb_daily", { date: PILL_DATE }, SIGNAL) as Record<string, any>;
  const byCode = new Map<string, any>(out.stocks.map((s: any) => [s.code, s]));

  // is_st:ST / *ST / 退市 / 退 结尾 -> true;普通名与空白名 -> false
  assert.equal(byCode.get("300010").is_st, true, "ST国晟");
  assert.equal(byCode.get("301011").is_st, true, "*ST岭南");
  assert.equal(byCode.get("002012").is_st, true, "退市整理名称");
  assert.equal(byCode.get("002013").is_st, true, "某某退");
  assert.equal(byCode.get("000010").is_st, false);
  assert.equal(byCode.get("688010").is_st, false);
  assert.equal(byCode.get("600018").is_st, false, "空白名不是 ST");

  // is_gem_or_star:优先 board_type;空/未知时按 6 位代码前缀兜底
  const gemCases: Array<[string, boolean]> = [
    ["300010", true],   // board_type=创业板
    ["688010", true],   // board_type=科创板
    ["600999", true],   // board_type=创业板 优先于 600 代码
    ["301011", true],   // board_type 空 + 301
    ["300015", true],   // board_type 空 + 300
    ["689011", true],   // board_type 空 + 689
    ["688016", true],   // board_type 未知(其他) + 688 兜底
    ["000010", false],  // 主板
    ["002012", false],  // 主板
    ["300999", false],  // board_type=主板 优先于 300 代码
    ["920010", false],  // 北交所
    ["830011", false],  // board_type 空 + 830
    ["000014", false],  // board_type 空 + 000
  ];
  for (const [code, expected] of gemCases) {
    assert.equal(byCode.get(code).is_gem_or_star, expected, `is_gem_or_star ${code}`);
  }

  const s10 = byCode.get("000010");
  assert.deepEqual(s10.top_buy_seats.map((p: any) => p.seat_name), [P1, P2, P3, INST]);
  assert.equal(s10.top_buy_seats.length, 4, "最多 4 个");
  assert.deepEqual(s10.top_buy_seats[0], {
    seat_id: seatId(P1),
    seat_name: P1,
    short_name: "南京一号",
    buy_amount: 1000,
    sell_amount: 200,
    net_amount: 800,
  });
  // 并列净额 800 时 buy_amount 大在前;P1/P2 多原因重复行不叠加
  assert.equal(s10.top_buy_seats[1].seat_name, P2);
  assert.equal(s10.top_buy_seats[1].buy_amount, 900);
  assert.equal(s10.top_buy_seats[1].net_amount, 800);
  // 机构专用汇总通道:两个 rank 去重后求和 650,不是 1300
  assert.deepEqual(s10.top_buy_seats[3], {
    seat_id: seatId(INST),
    seat_name: INST,
    short_name: "机构专用",
    buy_amount: 650,
    sell_amount: 0,
    net_amount: 650,
  });
  assert.ok(s10.top_buy_seats.every((p: any) => p.net_amount > 0));

  assert.deepEqual(s10.top_sell_seats.map((p: any) => p.seat_name), [N1, SZGT, N2, N3]);
  assert.equal(s10.top_sell_seats.length, 4, "最多 4 个");
  assert.deepEqual(s10.top_sell_seats[0], {
    seat_id: seatId(N1),
    seat_name: N1,
    short_name: "长沙一号",
    buy_amount: 0,
    sell_amount: 1000,
    net_amount: -1000,
  });
  // 深股通专用汇总通道:两个 rank 去重后求和 450,不是 900
  assert.deepEqual(s10.top_sell_seats[1], {
    seat_id: seatId(SZGT),
    seat_name: SZGT,
    short_name: "深股通专用",
    buy_amount: 0,
    sell_amount: 450,
    net_amount: -450,
  });
  // net 同为 -400 时 abs(sell_amount) 大的在前
  assert.equal(s10.top_sell_seats[2].seat_name, N2);
  assert.equal(s10.top_sell_seats[2].buy_amount, 100);
  assert.equal(s10.top_sell_seats[2].sell_amount, 500);
  assert.equal(s10.top_sell_seats[2].net_amount, -400);
  assert.equal(s10.top_sell_seats[3].seat_name, N3);
  assert.equal(s10.top_sell_seats[3].sell_amount, 400);
  assert.equal(s10.top_sell_seats[3].net_amount, -400);
  assert.ok(s10.top_sell_seats.every((p: any) => p.net_amount < 0));

  // 净额 0 不进任何一组;P4/P5/N4 超出前 4 被截掉
  const pillNames = [...s10.top_buy_seats, ...s10.top_sell_seats].map((p: any) => p.seat_name);
  for (const name of [P4, P5, P6, HGT, N4]) {
    assert.equal(pillNames.includes(name), false, `${name} 不应出现在前 4`);
  }
  for (const p of [...s10.top_buy_seats, ...s10.top_sell_seats]) {
    assert.equal(p.net_amount, Number((p.buy_amount - p.sell_amount).toFixed(2)));
  }

  // 无席位 -> 两个空数组
  const s20 = byCode.get("000020");
  assert.deepEqual(s20.top_buy_seats, []);
  assert.deepEqual(s20.top_sell_seats, []);

  // 金额保留 2 位
  const s30 = byCode.get("000030");
  assert.deepEqual(s30.top_buy_seats, [
    {
      seat_id: seatId(ROUND_SEAT),
      seat_name: ROUND_SEAT,
      short_name: "小数",
      buy_amount: 100.13,
      sell_amount: 20,
      net_amount: 80.13,
    },
  ]);
  assert.deepEqual(s30.top_sell_seats, []);

  // 净额/买入都并列时按 seat_name 升序
  const s31 = byCode.get("000031");
  assert.deepEqual(s31.top_buy_seats.map((p: any) => p.seat_name), [T_SH, T_BJ]);
  assert.deepEqual(s31.top_buy_seats.map((p: any) => p.short_name), ["上海", "北京"]);

  assert.ok(
    out.notes.some((n: string) => n.includes("top_buy_seats / top_sell_seats 为当日该股席位按净额方向取前 4")),
  );
});

// ---------------------------------------------------------------- lhb_stock

test("lhb_stock:买卖席位去重、同席位两侧出现、机构专用各 rank 保留、未找到", async () => {
  await useDb(dailyDb);
  const ctx = ctxWith(path.join(root, "data-stock"));

  const out = await runView(ctx, "lhb_stock", { date: "2026-12-30", code: "000001" }, SIGNAL) as Record<string, any>;
  assert.equal(out.date, "2026-12-30");
  assert.equal(out.code, "000001");
  assert.equal(out.name, "甲股份");
  assert.equal(out.money_unit, "yuan");
  assert.equal(out.events.length, 4);
  assert.equal(out.events[0].reason_raw, REASON_DAY_AMP);
  assert.equal("reason_raw" in out.events[0], true);
  assert.deepEqual(out.institution, {
    inst_buy_count: 2, inst_sell_count: 1,
    inst_buy_amount: 5000, inst_sell_amount: 2000, inst_net_amount: 3000,
  });

  assert.equal(out.seats.buy.length, 5);
  assert.equal(out.seats.sell.length, 2);
  const aBuy = out.seats.buy.find((s: any) => s.seat_name === A)!;
  assert.ok(aBuy);
  assert.equal(aBuy.side, "BUY");
  assert.equal(aBuy.rank, 1);
  assert.equal(aBuy.seat_id, seatId(A));
  assert.equal(aBuy.short_name, "深圳彩田路");
  assert.equal(aBuy.seat_kind, "营业部");
  assert.equal(aBuy.buy_amount, 50_000_000);
  assert.equal(aBuy.sell_amount, 1_000_000);
  assert.equal(aBuy.net_amount, 49_000_000);
  assert.equal(aBuy.buy_ratio, 10);
  assert.equal(aBuy.sell_ratio, 0.2);
  assert.equal(aBuy.reason_raw, REASON_DAY_AMP);

  // 同一席位 A 同时在 SELL 侧出现
  const aSell = out.seats.sell.find((s: any) => s.seat_name === A)!;
  assert.ok(aSell);
  assert.equal(aSell.side, "SELL");
  assert.equal(aSell.rank, 2);
  assert.equal(aSell.buy_amount, 1_000_000);
  assert.equal(aSell.sell_amount, 30_000_000);
  assert.equal(aSell.net_amount, -29_000_000);

  // 普通席位 B 在两个原因下重复行只保留一行
  assert.equal(out.seats.buy.filter((s: any) => s.seat_name === B).length, 1);
  // 机构专用保留 rank 1 / rank 4 两行,且完全重复的行去重
  const instRows = out.seats.buy.filter((s: any) => s.seat_name === INST);
  assert.deepEqual(instRows.map((s: any) => s.rank), [1, 4]);
  assert.equal(instRows[0].short_name, "机构专用");
  assert.equal(instRows[0].seat_kind, "机构专用");
  assert.equal(instRows[0].buy_amount, 30_000_000);
  assert.equal(instRows[0].sell_amount, 5_000_000);
  assert.equal(instRows[1].buy_amount, 10_000_000);
  // 深股通专用按汇总通道保留 rank 3
  const szgt = out.seats.buy.find((s: any) => s.seat_name === SZGT)!;
  assert.equal(szgt.seat_kind, "深股通");
  assert.equal(szgt.short_name, "深股通专用");
  // 某总部专用(其他)按汇总通道保留 rank 1 SELL
  assert.equal(out.seats.sell[0].seat_name, OTHER_CHANNEL);
  assert.equal(out.seats.sell[0].rank, 1);
  // rank 升序
  const ranks = out.seats.buy.map((s: any) => s.rank);
  assert.deepEqual(ranks, [...ranks].sort((a: number, b: number) => a - b));

  // 未找到:返回空 + note(而非报错)
  const empty = await runView(ctx, "lhb_stock", { date: "2026-12-30", code: "999999" }, SIGNAL) as Record<string, any>;
  assert.equal(empty.name, null);
  assert.deepEqual(empty.events, []);
  assert.deepEqual(empty.seats, { buy: [], sell: [] });
  assert.equal(empty.institution, null);
  assert.ok(empty.notes.join(" ").includes("没有股票 999999 的龙虎榜记录"));

  await expectServiceError(runView(ctx, "lhb_stock", { date: "2026-12-30", code: "12345" }, SIGNAL), "bad_query", /代码/);
  await expectServiceError(runView(ctx, "lhb_stock", { code: "000001" }, SIGNAL), "bad_query", /日期/);
  await expectServiceError(runView(ctx, "lhb_stock", { date: "2026-13-01", code: "000001" }, SIGNAL), "bad_query", /日期/);
});

// ---------------------------------------------------------------- lhb_seats

test("lhb_seats:搜索、分页、排序、普通席位 max 去重与汇总通道去重求和", async () => {
  await useDb(dailyDb);
  const ctx = ctxWith(path.join(root, "data-seats"));

  const all = await runView(ctx, "lhb_seats", {}, SIGNAL) as Record<string, any>;
  assert.equal(all.total, 6);
  assert.equal(all.page, 1);
  assert.equal(all.page_size, 20);
  assert.equal(all.page_count, 1);
  assert.equal(all.sort, "activity");
  assert.equal(all.order, "desc");
  assert.equal(all.money_unit, "yuan");
  assert.equal(all.seats.length, 6);
  // 活跃度:A event_count 3 最高
  assert.equal(all.seats[0].name, A);
  assert.equal(all.seats[0].short_name, "深圳彩田路");
  assert.equal(all.seats[0].id, seatId(A));
  assert.equal(all.seats[0].kind, "营业部");
  assert.deepEqual(
    {
      first_date: all.seats[0].first_date,
      last_date: all.seats[0].last_date,
      trade_days: all.seats[0].trade_days,
      event_count: all.seats[0].event_count,
      buy_count: all.seats[0].buy_count,
      sell_count: all.seats[0].sell_count,
      buy_amount: all.seats[0].buy_amount,
      sell_amount: all.seats[0].sell_amount,
      net_amount: all.seats[0].net_amount,
    },
    {
      first_date: "2026-12-24",
      last_date: "2026-12-30",
      trade_days: 3,
      event_count: 3,
      buy_count: 3,
      sell_count: 1,
      buy_amount: 50_300_000,
      sell_amount: 30_000_000,
      net_amount: 20_300_000,
    },
  );

  // 机构专用:重复原因去重后求和(不是 max 也不是翻倍)
  const inst = all.seats.find((s: any) => s.name === INST)!;
  assert.ok(inst);
  assert.equal(inst.kind, "机构专用");
  assert.equal(inst.event_count, 2);
  assert.equal(inst.trade_days, 2);
  assert.equal(inst.buy_count, 2);
  assert.equal(inst.sell_count, 1);
  assert.equal(inst.buy_amount, 40_300_000);
  assert.equal(inst.sell_amount, 6_000_000);
  assert.equal(inst.net_amount, 34_300_000);
  assert.equal(inst.first_date, "2026-12-29");
  assert.equal(inst.last_date, "2026-12-30");

  // kind != 营业部 的汇总通道(其他)按汇总标签去重求和
  const other = all.seats.find((s: any) => s.name === OTHER_CHANNEL)!;
  assert.equal(other.kind, "其他");
  assert.equal(other.buy_amount, 0);
  assert.equal(other.sell_amount, 8_000_000);
  assert.equal(other.net_amount, -8_000_000);
  assert.equal(other.buy_count, 0);
  assert.equal(other.sell_count, 1);

  // 普通席位 B:重复原因取 max(20,000,000) 而非 40,000,000
  const b = all.seats.find((s: any) => s.name === B)!;
  assert.equal(b.buy_amount, 20_150_000);
  assert.equal(b.event_count, 2);

  // 搜索
  const q1 = await runView(ctx, "lhb_seats", { q: " 湘江中路 " }, SIGNAL) as Record<string, any>;
  assert.equal(q1.q, "湘江中路");
  assert.equal(q1.total, 1);
  assert.equal(q1.seats[0].name, B);
  assert.equal(q1.seats[0].short_name, "长沙湘江中路");

  const q2 = await runView(ctx, "lhb_seats", { q: "彩田路" }, SIGNAL) as Record<string, any>;
  assert.equal(q2.total, 2);
  assert.deepEqual(q2.seats.map((s: any) => s.name).sort(), [A, D].sort());

  const q3 = await runView(ctx, "lhb_seats", { q: "不存在席位" }, SIGNAL) as Record<string, any>;
  assert.equal(q3.total, 0);
  assert.deepEqual(q3.seats, []);
  assert.equal(q3.page_count, 1);

  // 分页
  const page1 = await runView(ctx, "lhb_seats", { page: "1", page_size: "2" }, SIGNAL) as Record<string, any>;
  assert.equal(page1.total, 6);
  assert.equal(page1.page_count, 3);
  assert.equal(page1.seats.length, 2);
  const page2 = await runView(ctx, "lhb_seats", { page: "2", page_size: "2" }, SIGNAL) as Record<string, any>;
  assert.equal(page2.seats.length, 2);
  assert.notEqual(page1.seats[0].name, page2.seats[0].name);
  const beyond = await runView(ctx, "lhb_seats", { q: "彩田路", page: "99", page_size: "1" }, SIGNAL) as Record<string, any>;
  assert.equal(beyond.total, 2, "超出页码仍应返回真实 total");
  assert.deepEqual(beyond.seats, []);
  assert.equal(beyond.page_count, 2);

  // 排序
  const netDesc = await runView(ctx, "lhb_seats", { sort: "net_amount", order: "desc" }, SIGNAL) as Record<string, any>;
  assert.equal(netDesc.seats[0].name, INST);
  assert.equal(netDesc.seats[1].name, A);
  assert.equal(netDesc.seats[netDesc.seats.length - 1].name, OTHER_CHANNEL);
  const netAsc = await runView(ctx, "lhb_seats", { sort: "net_amount", order: "asc" }, SIGNAL) as Record<string, any>;
  assert.equal(netAsc.seats[0].name, OTHER_CHANNEL);
  assert.equal(netAsc.seats[netAsc.seats.length - 1].name, INST);

  const namesAsc = all.seats.map((s: any) => s.name).sort();
  const nameAsc = await runView(ctx, "lhb_seats", { sort: "name" }, SIGNAL) as Record<string, any>;
  assert.equal(nameAsc.order, "asc", "name 排序缺省 asc");
  assert.deepEqual(nameAsc.seats.map((s: any) => s.name), namesAsc);
  const nameDesc = await runView(ctx, "lhb_seats", { sort: "name", order: "desc" }, SIGNAL) as Record<string, any>;
  assert.deepEqual(nameDesc.seats.map((s: any) => s.name), [...namesAsc].reverse());

  // 非法参数安全回落
  const fallback = await runView(ctx, "lhb_seats", { q: "彩田路", sort: "bogus", page: "abc", page_size: "xyz" }, SIGNAL) as Record<string, any>;
  assert.equal(fallback.sort, "activity");
  assert.equal(fallback.order, "desc");
  assert.equal(fallback.page, 1);
  assert.equal(fallback.page_size, 20);
  const clamped = await runView(ctx, "lhb_seats", { page_size: "999" }, SIGNAL) as Record<string, any>;
  assert.equal(clamped.page_size, 100);
  const zeroPage = await runView(ctx, "lhb_seats", { page: "0", page_size: "0" }, SIGNAL) as Record<string, any>;
  assert.equal(zeroPage.page, 1);
  assert.equal(zeroPage.page_size, 20);
});

// ---------------------------------------------------------------- lhb_seat

test("lhb_seat:席位解析(id/全名/唯一子串/多匹配/未找到)与日度夹具详情", async () => {
  await useDb(dailyDb);
  const ctx = ctxWith(path.join(root, "data-seat"));

  assert.equal(shortSeatName(A), "深圳彩田路");
  assert.equal(shortSeatName(B), "长沙湘江中路");
  assert.equal(shortSeatName(INST), "机构专用");

  const byId = await runView(ctx, "lhb_seat", { seat: seatId(A) }, SIGNAL) as Record<string, any>;
  assert.equal(byId.seat.name, A);
  assert.equal(byId.seat.id, seatId(A));
  assert.equal(byId.seat.short_name, "深圳彩田路");
  assert.equal(byId.seat.kind, "营业部");
  assert.equal(byId.money_unit, "yuan");
  assert.equal(byId.summary.first_date, "2026-12-24");
  assert.equal(byId.summary.last_date, "2026-12-30");
  assert.equal(byId.summary.trade_days, 3);
  assert.equal(byId.summary.event_count, 3);
  assert.equal(byId.summary.stock_count, 2);
  assert.equal(byId.summary.buy_count, 3);
  assert.equal(byId.summary.sell_count, 1);
  assert.equal(byId.summary.buy_amount, 50_300_000);
  assert.equal(byId.summary.sell_amount, 30_000_000);
  assert.equal(byId.summary.net_amount, 20_300_000);
  assert.equal(byId.summary.active_months, 1);

  assert.deepEqual(byId.style.board_types, [{ label: "主板", count: 3, share: 1 }]);
  assert.equal(byId.style.avg_pct_chg, 7);
  assert.equal(byId.style.avg_turnover, 10);
  assert.equal(byId.style.avg_float_market_cap, 9_000_000_000);
  assert.equal(byId.style.avg_buy_amount, 16_766_666.67);
  assert.equal(byId.style.avg_net_amount, 6_766_666.67);
  assert.equal(byId.style.labels.length, 3);
  const labelsByKey = Object.fromEntries(byId.style.labels.map((l: any) => [l.key, l]));
  assert.equal(labelsByKey.main_board.label, "主要板块");
  assert.equal(labelsByKey.main_board.value, "主板（100%）");
  assert.equal(labelsByKey.avg_pct_chg.label, "上榜时平均涨跌幅");
  assert.equal(labelsByKey.avg_pct_chg.value, "+7%");
  assert.equal(labelsByKey.active_span.value, "2026-12-24 至 2026-12-30");
  assert.ok(byId.style.labels.every((l: any) => !/[买卖建议预测]/.test(l.label)));

  // premium:缺失保持 null、不补 0
  assert.deepEqual(byId.premium.d1, { avg: 3.6333, median: 2.2, win_rate: 1, sample: 3, missing: 0 });
  assert.deepEqual(byId.premium.d2, { avg: 1.65, median: 1.65, win_rate: 0.5, sample: 2, missing: 1 });
  assert.deepEqual(byId.premium.d5, { avg: 2.8667, median: 2.2, win_rate: 1, sample: 3, missing: 0 });
  assert.deepEqual(byId.premium.d10, { avg: 0.5, median: 0.5, win_rate: 1, sample: 1, missing: 2 });
  assert.ok(byId.premium.note.includes("不构成投资建议"));

  assert.deepEqual(byId.daily, [
    { date: "2026-12-24", buy_amount: 100000, sell_amount: 0, net_amount: 100000, events: 1 },
    { date: "2026-12-29", buy_amount: 200000, sell_amount: 0, net_amount: 200000, events: 1 },
    { date: "2026-12-30", buy_amount: 50_000_000, sell_amount: 30_000_000, net_amount: 20_000_000, events: 1 },
  ]);
  // 12-24 属 2026-12-21 周;12-29、12-30 属 2026-12-28 周
  assert.deepEqual(byId.weekly, [
    { week: "2026-12-21", buy_amount: 100000, sell_amount: 0, net_amount: 100000, trade_days: 1, events: 1 },
    { week: "2026-12-28", buy_amount: 50_200_000, sell_amount: 30_000_000, net_amount: 20_200_000, trade_days: 2, events: 2 },
  ]);
  assert.deepEqual(byId.monthly, [
    { month: "2026-12", buy_amount: 50_300_000, sell_amount: 30_000_000, net_amount: 20_300_000, trade_days: 3, events: 3 },
  ]);
  assert.ok(byId.notes.includes("daily / weekly / monthly 均为同一席位去重口径；weekly 按自然周（周一起始）汇总，monthly 按自然月汇总。"));
  assert.equal(byId.top_stocks.length, 2);
  assert.equal(byId.top_stocks[0].code, "000001");
  assert.equal(byId.top_stocks[0].buy_count, 2);
  assert.equal(byId.top_stocks[0].sell_count, 1);
  assert.equal(byId.top_stocks[0].total_buy, 50_200_000);
  assert.equal(byId.top_stocks[0].total_sell, 30_000_000);
  assert.equal(byId.top_stocks[0].net_amount, 20_200_000);
  assert.equal(byId.top_stocks[0].repeat_buy, true);
  assert.equal(byId.top_stocks[1].code, "000000");
  assert.equal(byId.top_stocks[1].repeat_buy, false);

  // 唯一子串解析
  const bySub = await runView(ctx, "lhb_seat", { seat: "湘江中路" }, SIGNAL) as Record<string, any>;
  assert.equal(bySub.seat.name, B);
  assert.equal(bySub.seat.short_name, "长沙湘江中路");
  // 多匹配
  await expectServiceError(runView(ctx, "lhb_seat", { seat: "彩田路" }, SIGNAL), "bad_query", "匹配到多个席位，请从席位列表选择");
  // 未找到
  await expectServiceError(runView(ctx, "lhb_seat", { seat: "宇宙营业部" }, SIGNAL), "not_found");
  await expectServiceError(runView(ctx, "lhb_seat", {}, SIGNAL), "bad_query", /seat/);

  // 只有卖出、没有买入的汇总标签:premium sample=0 -> avg/median/win_rate 为 null
  const other = await runView(ctx, "lhb_seat", { seat: OTHER_CHANNEL }, SIGNAL) as Record<string, any>;
  assert.equal(other.seat.kind, "其他");
  assert.equal(other.summary.buy_count, 0);
  assert.equal(other.summary.sell_count, 1);
  assert.equal(other.summary.buy_amount, 0);
  assert.equal(other.summary.sell_amount, 8_000_000);
  for (const key of ["d1", "d2", "d5", "d10"]) {
    assert.deepEqual(other.premium[key], { avg: null, median: null, win_rate: null, sample: 0, missing: 0 });
  }
  assert.deepEqual(other.daily, [
    { date: "2026-12-30", buy_amount: 0, sell_amount: 8_000_000, net_amount: -8_000_000, events: 1 },
  ]);
  assert.deepEqual(other.weekly, [
    { week: "2026-12-28", buy_amount: 0, sell_amount: 8_000_000, net_amount: -8_000_000, trade_days: 1, events: 1 },
  ]);
  assert.deepEqual(other.monthly, [
    { month: "2026-12", buy_amount: 0, sell_amount: 8_000_000, net_amount: -8_000_000, trade_days: 1, events: 1 },
  ]);
  assert.ok(other.notes.join(" ").includes("汇总通道"));
});

test("lhb_seat:跨月 monthly、style 板块分布、premium 缺失与 d10 全空、top_stocks 重复买入", async () => {
  await useDb(relationDb);
  const ctx = ctxWith(path.join(root, "data-seat-rel"));

  const out = await runView(ctx, "lhb_seat", { seat: A }, SIGNAL) as Record<string, any>;
  assert.equal(out.seat.name, A);
  assert.equal(out.summary.first_date, "2026-11-30");
  assert.equal(out.summary.last_date, "2026-12-30");
  assert.equal(out.summary.trade_days, 6);
  assert.equal(out.summary.event_count, 7);
  assert.equal(out.summary.stock_count, 5);
  assert.equal(out.summary.buy_count, 7);
  assert.equal(out.summary.sell_count, 2);
  assert.equal(out.summary.buy_amount, 3_200_000);
  assert.equal(out.summary.sell_amount, 50_000);
  assert.equal(out.summary.net_amount, 3_150_000);
  assert.equal(out.summary.active_months, 2);

  assert.deepEqual(out.style.board_types, [
    { label: "主板", count: 4, share: 0.5714 },
    { label: "创业板", count: 2, share: 0.2857 },
    { label: "科创板", count: 1, share: 0.1429 },
  ]);
  assert.equal(out.style.avg_pct_chg, 8);
  assert.equal(out.style.avg_turnover, 4);
  assert.equal(out.style.avg_float_market_cap, 40);
  assert.equal(out.style.avg_buy_amount, 457142.86);
  assert.equal(out.style.avg_net_amount, 450000);

  assert.deepEqual(out.premium.d1, { avg: 2.3333, median: 2.5, win_rate: 0.8333, sample: 6, missing: 1 });
  assert.deepEqual(out.premium.d2, { avg: 2.1667, median: 2.5, win_rate: 0.8333, sample: 6, missing: 1 });
  assert.deepEqual(out.premium.d5, { avg: 2.5, median: 2.5, win_rate: 0.8333, sample: 6, missing: 1 });
  // d10 全为 null(含从非主事件忽略的 99):sample=0,missing=7,avg/median/win_rate=null
  assert.deepEqual(out.premium.d10, { avg: null, median: null, win_rate: null, sample: 0, missing: 7 });

  assert.deepEqual(out.daily, [
    { date: "2026-11-30", buy_amount: 100000, sell_amount: 0, net_amount: 100000, events: 1 },
    { date: "2026-12-24", buy_amount: 1_200_000, sell_amount: 20_000, net_amount: 1_180_000, events: 2 },
    { date: "2026-12-25", buy_amount: 400_000, sell_amount: 0, net_amount: 400_000, events: 1 },
    { date: "2026-12-28", buy_amount: 300_000, sell_amount: 0, net_amount: 300_000, events: 1 },
    { date: "2026-12-29", buy_amount: 500_000, sell_amount: 0, net_amount: 500_000, events: 1 },
    { date: "2026-12-30", buy_amount: 700_000, sell_amount: 30_000, net_amount: 670_000, events: 1 },
  ]);
  assert.deepEqual(out.weekly, [
    { week: "2026-11-30", buy_amount: 100000, sell_amount: 0, net_amount: 100000, trade_days: 1, events: 1 },
    { week: "2026-12-21", buy_amount: 1_600_000, sell_amount: 20_000, net_amount: 1_580_000, trade_days: 2, events: 3 },
    { week: "2026-12-28", buy_amount: 1_500_000, sell_amount: 30_000, net_amount: 1_470_000, trade_days: 3, events: 3 },
  ]);
  assert.deepEqual(out.monthly, [
    { month: "2026-11", buy_amount: 100000, sell_amount: 0, net_amount: 100000, trade_days: 1, events: 1 },
    { month: "2026-12", buy_amount: 3_100_000, sell_amount: 50_000, net_amount: 3_050_000, trade_days: 5, events: 6 },
  ]);

  assert.deepEqual(out.top_stocks.map((s: any) => [s.code, s.buy_count, s.sell_count, s.net_amount, s.repeat_buy]), [
    ["000103", 2, 1, 970000, true],
    ["000102", 2, 0, 600000, true],
    ["000101", 1, 1, 980000, false],
    ["000104", 1, 0, 500000, false],
    ["600001", 1, 0, 100000, false],
  ]);
  const t103 = out.top_stocks.find((s: any) => s.code === "000103");
  assert.equal(t103.name, "丙科技");
  assert.equal(t103.first_date, "2026-12-28");
  assert.equal(t103.last_date, "2026-12-30");
  assert.equal(t103.total_buy, 1_000_000);
  assert.equal(t103.total_sell, 30_000);
});

test("lhb_seat:日/周/月序列跨月跨年自然周、金额 round、事件计数与空数据", async () => {
  await useDb(periodDb);
  const ctx = ctxWith(path.join(root, "data-seat-period"));
  const out = await runView(ctx, "lhb_seat", { seat: PERIOD_SEAT }, SIGNAL) as Record<string, any>;
  assert.equal(out.seat.name, PERIOD_SEAT);

  assert.deepEqual(out.daily, [
    { date: "2026-11-30", buy_amount: 1000, sell_amount: 0, net_amount: 1000, events: 1 },
    { date: "2026-12-01", buy_amount: 300.12, sell_amount: 20, net_amount: 280.12, events: 2 },
    { date: "2026-12-31", buy_amount: 500, sell_amount: 50, net_amount: 450, events: 1 },
    { date: "2027-01-01", buy_amount: 300, sell_amount: 0, net_amount: 300, events: 1 },
    { date: "2027-01-04", buy_amount: 150, sell_amount: 30, net_amount: 120, events: 1 },
  ]);
  assert.deepEqual(out.weekly, [
    { week: "2026-11-30", buy_amount: 1300.12, sell_amount: 20, net_amount: 1280.12, trade_days: 2, events: 3 },
    { week: "2026-12-28", buy_amount: 800, sell_amount: 50, net_amount: 750, trade_days: 2, events: 2 },
    { week: "2027-01-04", buy_amount: 150, sell_amount: 30, net_amount: 120, trade_days: 1, events: 1 },
  ]);
  assert.deepEqual(out.monthly, [
    { month: "2026-11", buy_amount: 1000, sell_amount: 0, net_amount: 1000, trade_days: 1, events: 1 },
    { month: "2026-12", buy_amount: 800.12, sell_amount: 70, net_amount: 730.12, trade_days: 2, events: 3 },
    { month: "2027-01", buy_amount: 450, sell_amount: 30, net_amount: 420, trade_days: 2, events: 2 },
  ]);

  // weekly 的 week 必须是真实周一;跨月(11-30 周跨 11/12 月)、跨年(12-28 周跨 2026/2027)
  for (const w of out.weekly.map((x: any) => x.week)) {
    assert.equal(new Date(`${w}T00:00:00Z`).getUTCDay(), 1, `week ${w} 应为周一`);
  }
  assert.deepEqual(out.monthly.map((m: any) => m.month), ["2026-11", "2026-12", "2027-01"]);
  // 12-01 两只股票 => events=2;12-01 重复原因行按 max 去重,不叠加金额也不增加 events
  assert.equal(out.daily[1].events, 2);
  assert.equal(out.weekly[0].events, 3);

  // 空数据返回空数组
  assert.deepEqual(aggregateSeatDayRows([]), { daily: [], weekly: [], monthly: [] });
  // 乱序输入输出仍按日期 / 周 / 月升序
  const shuffled = aggregateSeatDayRows([
    { date: "2027-01-01", week_start: "2026-12-28", buy_amount: 300, sell_amount: 0, net_amount: 300, events: 1 },
    { date: "2026-11-30", week_start: "2026-11-30", buy_amount: 1000, sell_amount: 0, net_amount: 1000, events: 1 },
    { date: "2026-12-31", week_start: "2026-12-28", buy_amount: 500, sell_amount: 50, net_amount: 450, events: 1 },
  ]);
  assert.deepEqual(shuffled.daily.map((d) => d.date), ["2026-11-30", "2026-12-31", "2027-01-01"]);
  assert.deepEqual(shuffled.weekly.map((w) => w.week), ["2026-11-30", "2026-12-28"]);
  assert.deepEqual(shuffled.weekly[1], {
    week: "2026-12-28", buy_amount: 800, sell_amount: 50, net_amount: 750, trade_days: 2, events: 2,
  });
  assert.deepEqual(shuffled.monthly.map((m) => m.month), ["2026-11", "2026-12", "2027-01"]);
});

test("lhb_seat:席位风格按日线推导板位/卖出配对/阶段;无日线记录计入 unmatched", async () => {
  await useDb(styleDb);
  const ctx = ctxWith(path.join(root, "data-seat-style"));
  const out = await runView(ctx, "lhb_seat", { seat: STYLE_SEAT }, SIGNAL) as Record<string, any>;

  assert.equal(out.seat.name, STYLE_SEAT);
  assert.equal(out.summary.buy_count, 9);
  assert.equal(out.summary.sell_count, 2);

  const buy = out.style.buy_style;
  assert.equal(buy.available, true);
  assert.equal(buy.sample, 8, "北交所 920001 无 daily 行,不计入风格样本");
  assert.equal(buy.unmatched, 1);
  assert.equal(buy.sample_confidence, "insufficient");
  assert.ok(buy.note.includes("另有 1 条单日榜买入记录无日线数据"));
  const cats = Object.fromEntries(buy.categories.map((c: any) => [c.key, c.count]));
  // 000301:12-24 首板、12-25 一进二、12-28 二进三(3 连板,跨周末按交易日历连续)、12-29 触板未封;
  // 000305:12-29 低吸、12-30 半路、12-31 触板未封;000304:12-30 涨停但连板=10(高标且最高板)
  assert.deepEqual(cats, {
    first_board: 1, reversal_limit_up: 0, one_to_two: 1, two_to_three: 1, high_board: 1,
    broken_board: 2, half_way: 1, dip: 1, deep_dip: 0,
  });
  assert.equal(buy.top_key, "broken_board");
  assert.equal(buy.top_share, 0.25);
  assert.equal(buy.dominant_key, null, "样本 <20 不给主导手法");
  assert.equal(buy.mixed, false);
  assert.deepEqual(buy.tags, ["样本不足（<10 次），不归纳风格"]);
  assert.equal(buy.limit_up_share, 0.5);
  assert.equal(buy.avg_limit_up_boards, 4, "涨停买入样本连板 1+2+3+10=16 / 4 = 4");
  assert.equal(buy.leader_share, 0.125, "仅 000304 12-30 连板 10 等于全市场最高板 10");
  assert.equal(buy.categories.find((c: any) => c.key === "two_to_three").label, "二进三");
  assert.equal(buy.categories.find((c: any) => c.key === "high_board").label, "高标接力");
  assert.equal(buy.categories.find((c: any) => c.key === "dip").label, "低吸/其他");
  assert.equal(buy.categories.find((c: any) => c.key === "broken_board").label, "炸板/触板未封");
  assert.deepEqual(buy.board_shapes.map((b: any) => [b.key, b.count]), [["one_word", 1], ["t_board", 1], ["turnover_board", 2]]);
  assert.equal(buy.limit_up_shape_sample, 4);
  assert.equal(buy.both_side_count, 1, "000301 12-29 同时上买卖两榜且净买入");
  assert.equal(buy.both_side_share, 0.125);
  assert.equal(buy.ditian_count, 0);
  assert.equal(buy.twenty_cm_share, 0);

  const sell = out.style.sell_style;
  assert.equal(sell.sample, 1, "12-29 买入额 1000 > 卖出 500 为净买,不计卖出;只有 12-30 净卖出");
  assert.equal(sell.buy_sample, 8);
  assert.equal(sell.unmatched, 0);
  assert.deepEqual(sell.next_day_sell, { count: 1, rate: 0.125 });
  const hold = Object.fromEntries(sell.hold_buckets.map((b: any) => [b.key, b.count]));
  assert.deepEqual(hold, { next_day: 1, short: 3, swing: 0, unobserved: 4 });
  assert.equal(sell.observed_sample, 4);
  assert.equal(sell.avg_hold_days, 2.5);
  assert.equal(sell.median_hold_days, 2.5);
  const sellDay = Object.fromEntries(sell.sell_day_buckets.map((b: any) => [b.key, b.count]));
  assert.deepEqual(sellDay, { limit_up: 0, up: 0, down: 1, deep_down: 0, flat: 0, unknown: 0 });
  assert.deepEqual(sell.tags, ["样本不足（<10 次），不归纳卖出节奏"]);
  assert.ok(sell.note.includes("只统计单日榜"));

  assert.equal(out.style.period_granularity, "half_year");
  assert.equal(out.style.period_span_months, 1);
  assert.equal(out.style.periods.length, 1);
  assert.equal(out.style.periods[0].period, "2026H2");
  assert.equal(out.style.periods[0].label, "2026 下半年");
  assert.equal(out.style.periods[0].buy_sample, 8);
  assert.equal(out.style.periods[0].next_day_sell_count, 1);
  assert.equal(out.style.periods[0].next_day_sell_rate, 0.125);
  assert.equal(out.style.drift.detected, false);
  assert.equal(out.style.drift.level, "insufficient");
  assert.ok(out.style.drift.note.includes("买入样本仅 8 次"));
  assert.ok(out.notes.join(" ").includes("席位风格只使用单日榜记录"));
});

test("lhb_seat:历史库缺 daily 表时席位风格降级为 available=false 并写明原因", async () => {
  await useDb(dailyDb);
  const ctx = ctxWith(path.join(root, "data-seat-no-daily"));
  const out = await runView(ctx, "lhb_seat", { seat: A }, SIGNAL) as Record<string, any>;
  assert.equal(out.style.buy_style.available, false);
  assert.equal(out.style.buy_style.sample, 0);
  assert.equal(out.style.buy_style.dominant_key, null);
  assert.ok(out.style.buy_style.note.includes("未找到日线表 daily"));
  assert.equal(out.style.sell_style.next_day_sell.rate, null);
  assert.deepEqual(out.style.periods, []);
  assert.ok(out.style.drift.note.includes("未找到可用的日线样本"));
  assert.ok(out.notes.join(" ").includes("历史库缺少 daily 日线表"));
});

// ---------------------------------------------------------------- lhb_seat_trades

test("lhb_seat_trades:日期/side 过滤、分页、排序与无效参数", async () => {
  await useDb(relationDb);
  const ctx = ctxWith(path.join(root, "data-trades"));

  const all = await runView(ctx, "lhb_seat_trades", { seat: A }, SIGNAL) as Record<string, any>;
  assert.equal(all.seat.name, A);
  assert.equal(all.total, 7);
  assert.equal(all.page, 1);
  assert.equal(all.page_size, 20);
  assert.equal(all.page_count, 1);
  assert.equal(all.from, null);
  assert.equal(all.to, null);
  assert.equal(all.side, "all");
  assert.equal(all.money_unit, "yuan");
  assert.deepEqual(all.trades.map((t: any) => `${t.date}|${t.code}`), [
    "2026-12-30|000103",
    "2026-12-29|000104",
    "2026-12-28|000103",
    "2026-12-25|000102",
    "2026-12-24|000101",
    "2026-12-24|000102",
    "2026-11-30|600001",
  ]);
  const t30 = all.trades[0];
  assert.equal(t30.name, "丙科技");
  assert.equal(t30.board_type, "创业板");
  assert.equal(t30.buy_amount, 700000);
  assert.equal(t30.sell_amount, 30000);
  assert.equal(t30.net_amount, 670000);
  assert.equal(t30.side, "both");
  assert.deepEqual(t30.reasons, [REASON_DAY_15]);
  assert.equal(t30.primary_reason, REASON_DAY_15);
  assert.equal(t30.pct_chg, 15.0);
  assert.equal(t30.d1_chg, 4.0);
  assert.equal(t30.d2_chg, 5.0);
  assert.equal(t30.d5_chg, 1.0);
  assert.equal(t30.d10_chg, null);
  // 同一天 A 买入 000101 同时也在两条原因下出现,但普通席位去重(max)取一条;reasons 保留全部原因、主原因排前
  const t24 = all.trades.find((t: any) => t.date === "2026-12-24" && t.code === "000101");
  assert.equal(t24.side, "both");
  assert.equal(t24.buy_amount, 1_000_000);
  assert.equal(t24.sell_amount, 20_000);
  assert.equal(t24.primary_reason, REASON_DAY_UP);
  assert.deepEqual(t24.reasons, [REASON_DAY_UP, REASON_CONT_UP]);
  assert.equal(t24.d1_chg, -1.0, "收益取自主事件,不是 deal_ratio 更高的连续原因");

  const ranged = await runView(ctx, "lhb_seat_trades", { seat: A, from: "20261224", to: "2026-12-25" }, SIGNAL) as Record<string, any>;
  assert.equal(ranged.from, "2026-12-24");
  assert.equal(ranged.to, "2026-12-25");
  assert.equal(ranged.total, 3);
  assert.deepEqual(ranged.trades.map((t: any) => `${t.date}|${t.code}`), [
    "2026-12-25|000102",
    "2026-12-24|000101",
    "2026-12-24|000102",
  ]);

  const sells = await runView(ctx, "lhb_seat_trades", { seat: A, side: "sell" }, SIGNAL) as Record<string, any>;
  assert.equal(sells.side, "sell");
  assert.equal(sells.total, 2);
  assert.deepEqual(sells.trades.map((t: any) => `${t.date}|${t.code}`), ["2026-12-30|000103", "2026-12-24|000101"]);
  const buys = await runView(ctx, "lhb_seat_trades", { seat: A, side: "buy" }, SIGNAL) as Record<string, any>;
  assert.equal(buys.total, 7);

  const p1 = await runView(ctx, "lhb_seat_trades", { seat: A, page: "1", page_size: "2" }, SIGNAL) as Record<string, any>;
  assert.equal(p1.total, 7);
  assert.equal(p1.page_count, 4);
  assert.equal(p1.trades.length, 2);
  const p4 = await runView(ctx, "lhb_seat_trades", { seat: A, page: "4", page_size: "2" }, SIGNAL) as Record<string, any>;
  assert.equal(p4.trades.length, 1);
  assert.equal(p4.trades[0].date, "2026-11-30");
  const p5 = await runView(ctx, "lhb_seat_trades", { seat: A, page: "5", page_size: "2" }, SIGNAL) as Record<string, any>;
  assert.equal(p5.total, 7);
  assert.deepEqual(p5.trades, []);

  await expectServiceError(runView(ctx, "lhb_seat_trades", { seat: A, from: "2026-02-31" }, SIGNAL), "bad_query", /日期/);
  await expectServiceError(runView(ctx, "lhb_seat_trades", { seat: A, from: "2026-12-30", to: "2026-12-24" }, SIGNAL), "bad_query", /from/);
  await expectServiceError(runView(ctx, "lhb_seat_trades", { seat: A, side: "short" }, SIGNAL), "bad_query", /side/);
});

// ---------------------------------------------------------------- relations / pair

test("lhb_seat_relations:同日、隔交易日 follows/leads、只统计营业部、目标为汇总通道返回空", async () => {
  await useDb(relationDb);
  const ctx = ctxWith(path.join(root, "data-rel"));

  const out = await runView(ctx, "lhb_seat_relations", { seat: A }, SIGNAL) as Record<string, any>;
  assert.equal(out.seat.name, A);
  assert.equal(out.window, 20);
  assert.ok(!Number.isNaN(Date.parse(out.generated_at)));

  // same_day:B/C/D 各 1 次,lag=0
  assert.equal(out.same_day.length, 3);
  const sd = new Map<string, any>(out.same_day.map((r: any) => [r.seat.name, r]));
  for (const peer of [B, C, D]) {
    const item = sd.get(peer)!;
    assert.ok(item, `same_day 应包含 ${peer}`);
    assert.equal(item.count, 1);
    assert.equal(item.common_stocks, 1);
    assert.equal(item.avg_lag_days, 0);
    assert.equal(item.max_lag_days, 0);
    assert.equal(item.seat.id, seatId(peer));
    assert.equal(item.seat.kind, "营业部");
    assert.equal(item.examples.length, 1);
    assert.equal(item.examples[0].date, item.examples[0].other_date);
    assert.equal(item.examples[0].lag_days, 0);
  }
  assert.equal(sd.get(B)!.last_date, "2026-12-24");
  assert.equal(sd.get(B)!.examples[0].code, "000102");
  assert.equal(sd.get(D)!.last_date, "2026-12-29");
  assert.equal(sd.get(D)!.examples[0].code, "000104");

  // follows(window=20):B(5) > C(2) > D(1)
  assert.deepEqual(out.follows.map((r: any) => [r.seat.name, r.count, r.common_stocks, r.last_date]), [
    [B, 5, 4, "2026-12-30"],
    [C, 2, 2, "2026-12-29"],
    [D, 1, 1, "2026-12-30"],
  ]);
  assert.deepEqual(out.follows.map((r: any) => [r.seat.name, r.avg_lag_days, r.max_lag_days]), [
    [B, 1.2, 2],
    [C, 1, 1],
    [D, 1, 1],
  ]);
  assert.equal(out.follows[0].examples.length, 3);
  assert.deepEqual(out.follows[0].examples[0], {
    date: "2026-12-29", code: "000104", name: "丁科技", other_date: "2026-12-30", lag_days: 1,
  });
  assert.equal(out.follows[1].examples.length, 2);

  // leads(window=20):B(3) > C(1);D 不在
  assert.deepEqual(out.leads.map((r: any) => [r.seat.name, r.count, r.common_stocks, r.last_date]), [
    [B, 3, 3, "2026-12-30"],
    [C, 1, 1, "2026-12-30"],
  ]);
  assert.deepEqual(out.leads.map((r: any) => [r.seat.name, r.avg_lag_days, r.max_lag_days]), [
    [B, 1, 1],
    [C, 1, 1],
  ]);
  assert.deepEqual(out.leads[0].examples[0], {
    date: "2026-12-30", code: "000103", name: "丙科技", other_date: "2026-12-29", lag_days: 1,
  });
  assert.equal(out.leads[0].examples.length, 3);
  assert.equal(out.leads[1].examples[0].code, "000103");

  // limit=1 每组只留第一名
  const limited = await runView(ctx, "lhb_seat_relations", { seat: A, limit: "1" }, SIGNAL) as Record<string, any>;
  assert.equal(limited.same_day.length, 1);
  assert.equal(limited.follows.length, 1);
  assert.equal(limited.follows[0].seat.name, B);
  assert.equal(limited.leads.length, 1);
  assert.equal(limited.leads[0].seat.name, B);

  // 对称性:从 B 看,A 是 follows 3 次 / leads 5 次 / same_day 1 次(默认 window=20)
  const fromB = await runView(ctx, "lhb_seat_relations", { seat: B }, SIGNAL) as Record<string, any>;
  const bSame = fromB.same_day.find((r: any) => r.seat.name === A);
  const bFollows = fromB.follows.find((r: any) => r.seat.name === A);
  const bLeads = fromB.leads.find((r: any) => r.seat.name === A);
  assert.equal(bSame?.count, 1);
  assert.equal(bFollows?.count, 3);
  assert.equal(bLeads?.count, 5);

  // 汇总通道不参与联动
  const summary = await runView(ctx, "lhb_seat_relations", { seat: INST, window: "7" }, SIGNAL) as Record<string, any>;
  assert.equal(summary.window, 7);
  assert.deepEqual(summary.same_day, []);
  assert.deepEqual(summary.follows, []);
  assert.deepEqual(summary.leads, []);
  assert.ok(summary.notes.join(" ").includes("汇总通道不参与席位联动"));
});

test("lhb_pair:同日/a_to_b/b_to_a、common_stocks、timeline、汇总通道与同席位错误", async () => {
  await useDb(relationDb);
  const ctx = ctxWith(path.join(root, "data-pair"));

  const out = await runView(ctx, "lhb_pair", { a: A, b: B }, SIGNAL) as Record<string, any>;
  assert.equal(out.a.name, A);
  assert.equal(out.b.name, B);
  assert.equal(out.a.short_name, "深圳彩田路");
  assert.equal(out.b.short_name, "长沙湘江中路");
  assert.equal(out.window, 20);

  assert.equal(out.same_day.count, 1);
  assert.equal(out.same_day.common_stocks, 1);
  assert.equal(out.same_day.last_date, "2026-12-24");
  assert.equal(out.same_day.avg_lag_days, 0);
  assert.equal(out.same_day.max_lag_days, 0);
  assert.equal(out.same_day.examples.length, 1);
  assert.deepEqual(out.same_day.examples[0], { date: "2026-12-24", code: "000102", name: "乙科技", lag_days: 0 });
  assert.equal("b_date" in out.same_day.examples[0], false);

  assert.equal(out.a_to_b.count, 5);
  assert.equal(out.a_to_b.common_stocks, 4);
  assert.equal(out.a_to_b.last_date, "2026-12-30");
  assert.equal(out.a_to_b.avg_lag_days, 1.2);
  assert.equal(out.a_to_b.max_lag_days, 2);
  assert.equal(out.a_to_b.examples.length, 3);
  assert.deepEqual(out.a_to_b.examples[0], {
    date: "2026-12-29", code: "000104", name: "丁科技", b_date: "2026-12-30", lag_days: 1,
  });

  assert.equal(out.b_to_a.count, 3);
  assert.equal(out.b_to_a.common_stocks, 3);
  assert.equal(out.b_to_a.last_date, "2026-12-30");
  assert.equal(out.b_to_a.avg_lag_days, 1);
  assert.equal(out.b_to_a.max_lag_days, 1);
  assert.deepEqual(out.b_to_a.examples[0], {
    date: "2026-12-29", code: "000103", name: "丙科技", b_date: "2026-12-30", lag_days: 1,
  });

  assert.deepEqual(out.common_stocks.map((s: any) => [s.code, s.name, s.a_buy_count, s.b_buy_count, s.last_date]), [
    ["000103", "丙科技", 2, 1, "2026-12-30"],
    ["000104", "丁科技", 1, 2, "2026-12-30"],
    ["000102", "乙科技", 2, 2, "2026-12-28"],
    ["000101", "甲科技", 1, 1, "2026-12-25"],
  ]);

  assert.equal(out.timeline.length, 9);
  const typeCounts = out.timeline.reduce((acc: Record<string, number>, it: any) => {
    acc[it.type] = (acc[it.type] ?? 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(typeCounts, { same_day: 1, a_to_b: 5, b_to_a: 3 });
  assert.deepEqual(out.timeline[0], {
    date: "2026-12-29", code: "000103", name: "丙科技", type: "b_to_a", b_date: "2026-12-30", lag_days: 1,
  });
  assert.deepEqual(out.timeline[out.timeline.length - 1], {
    date: "2026-12-24", code: "000102", name: "乙科技", type: "same_day", lag_days: 0,
  });
  assert.ok(out.notes.join(" ").includes("b_to_a 时 date 为 B 买入日、b_date 为 A 买入日"));
  assert.ok(out.notes.join(" ").includes("不构成投资建议"));

  // shared_activity:共同股票池内两席位全部买卖事件,按 date desc, seat asc, code asc
  assert.equal(out.shared_activity.length, 13);
  assert.deepEqual(out.shared_activity[0], {
    date: "2026-12-30", code: "000103", name: "丙科技", seat: "a", side: "both",
    buy_amount: 700000, sell_amount: 30000, net_amount: 670000, primary_reason: REASON_DAY_15,
  });
  assert.deepEqual(out.shared_activity[1], {
    date: "2026-12-30", code: "000104", name: "丁科技", seat: "b", side: "buy",
    buy_amount: 350000, sell_amount: 0, net_amount: 350000, primary_reason: REASON_DAY_UP,
  });
  const sellOnly = out.shared_activity.find((x: any) => x.date === "2026-12-24" && x.seat === "b" && x.code === "000101");
  assert.deepEqual(sellOnly, {
    date: "2026-12-24", code: "000101", name: "甲科技", seat: "b", side: "sell",
    buy_amount: 0, sell_amount: 120000, net_amount: -120000, primary_reason: REASON_DAY_UP,
  });
  assert.equal(out.shared_activity.some((x: any) => x.code === "600001"), false, "非共同股票池的股票不应出现");
  const sorted = [...out.shared_activity].sort((a: any, b: any) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    if (a.seat !== b.seat) return a.seat < b.seat ? -1 : 1;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
  assert.deepEqual(out.shared_activity, sorted);
  assert.ok(out.notes.join(" ").includes("共同股票池"));
  assert.ok(out.notes.join(" ").includes("含卖出"));
  assert.ok(out.notes.join(" ").includes("只供复盘核对"));

  // 汇总通道参与:空 + note,不报错
  const summary = await runView(ctx, "lhb_pair", { a: A, b: INST, window: "7" }, SIGNAL) as Record<string, any>;
  assert.equal(summary.window, 7);
  assert.deepEqual(summary.same_day, {
    count: 0, common_stocks: 0, last_date: null, avg_lag_days: null, max_lag_days: null, examples: [],
  });
  assert.deepEqual(summary.a_to_b, {
    count: 0, common_stocks: 0, last_date: null, avg_lag_days: null, max_lag_days: null, examples: [],
  });
  assert.deepEqual(summary.b_to_a, {
    count: 0, common_stocks: 0, last_date: null, avg_lag_days: null, max_lag_days: null, examples: [],
  });
  assert.deepEqual(summary.common_stocks, []);
  assert.deepEqual(summary.timeline, []);
  assert.deepEqual(summary.shared_activity, []);
  assert.ok(summary.notes.join(" ").includes("汇总通道不参与"));

  await expectServiceError(runView(ctx, "lhb_pair", { a: A, b: A }, SIGNAL), "bad_query", /不能相同/);
  await expectServiceError(runView(ctx, "lhb_pair", { a: A, b: seatId(A) }, SIGNAL), "bad_query", /不能相同/);
  await expectServiceError(runView(ctx, "lhb_pair", { a: A }, SIGNAL), "bad_query", /b/);
});

test("lhb_seat_relations:window 交易日窗口(默认/夹取/回显)、window=1 vs 5、leads/follows 方向与 avg/max lag", async () => {
  await useDb(relationDb);
  const ctx = ctxWith(path.join(root, "data-rel-window"));

  const w1 = await runView(ctx, "lhb_seat_relations", { seat: A, window: "1" }, SIGNAL) as Record<string, any>;
  assert.equal(w1.window, 1);
  assert.deepEqual(w1.follows.map((r: any) => [r.seat.name, r.count, r.common_stocks, r.last_date, r.avg_lag_days, r.max_lag_days]), [
    [B, 4, 4, "2026-12-30", 1, 1],
    [C, 2, 2, "2026-12-29", 1, 1],
    [D, 1, 1, "2026-12-30", 1, 1],
  ]);
  assert.deepEqual(w1.leads.map((r: any) => [r.seat.name, r.count, r.common_stocks, r.last_date, r.avg_lag_days, r.max_lag_days]), [
    [B, 3, 3, "2026-12-30", 1, 1],
    [C, 1, 1, "2026-12-30", 1, 1],
  ]);

  const w5 = await runView(ctx, "lhb_seat_relations", { seat: A, window: "5" }, SIGNAL) as Record<string, any>;
  assert.equal(w5.window, 5);
  assert.deepEqual(w5.follows.map((r: any) => [r.seat.name, r.count, r.common_stocks, r.last_date, r.avg_lag_days, r.max_lag_days]), [
    [B, 5, 4, "2026-12-30", 1.2, 2],
    [C, 2, 2, "2026-12-29", 1, 1],
    [D, 1, 1, "2026-12-30", 1, 1],
  ]);
  // window=5 多出 A 12-24 000102 → B 12-28 000102(lag=2)
  assert.ok(w5.follows[0].count > w1.follows[0].count);
  assert.equal(w5.follows[0].max_lag_days, 2);
  assert.equal(w1.follows[0].max_lag_days, 1);

  // follows:date 为目标席位买入日 < other_date;leads:other_date < date;same_day 两者相等且 lag=0
  for (const item of w5.follows) {
    assert.ok(item.examples.length > 0);
    for (const ex of item.examples) {
      assert.ok(ex.date < ex.other_date, `follows 应 other_date 晚于 date:${JSON.stringify(ex)}`);
      assert.ok(ex.lag_days >= 1);
    }
  }
  for (const item of w5.leads) {
    for (const ex of item.examples) {
      assert.ok(ex.other_date < ex.date, `leads 应 other_date 早于 date:${JSON.stringify(ex)}`);
      assert.ok(ex.lag_days >= 1);
    }
  }
  for (const ex of w5.same_day.flatMap((item: any) => item.examples)) {
    assert.equal(ex.date, ex.other_date);
    assert.equal(ex.lag_days, 0);
  }
  assert.deepEqual(w5.leads[0].examples[0], {
    date: "2026-12-30", code: "000103", name: "丙科技", other_date: "2026-12-29", lag_days: 1,
  });

  // 缺省 / 非数字 / 越界夹取与回显
  const def = await runView(ctx, "lhb_seat_relations", { seat: A }, SIGNAL) as Record<string, any>;
  assert.equal(def.window, 20);
  assert.equal(def.follows[0].count, 5);
  const cases: Array<[string | undefined, number]> = [
    [undefined, 20], ["abc", 20], ["", 20], ["0", 1], ["-3", 1], ["1", 1], ["61", 60], ["999", 60], [" 7 ", 7],
  ];
  for (const [raw, expected] of cases) {
    const query: Record<string, string> = { seat: A };
    if (raw !== undefined) query.window = raw;
    const out = await runView(ctx, "lhb_seat_relations", query, SIGNAL) as Record<string, any>;
    assert.equal(out.window, expected, `window=${JSON.stringify(raw)} 应回显 ${expected}`);
  }
  const zero = await runView(ctx, "lhb_seat_relations", { seat: A, window: "0" }, SIGNAL) as Record<string, any>;
  assert.equal(zero.follows.find((r: any) => r.seat.name === B).count, 4);
});

test("lhb_pair:window 默认/夹取/回显、a_to_b 与 b_to_a 方向、timeline lag_days 与 shared_activity", async () => {
  await useDb(relationDb);
  const ctx = ctxWith(path.join(root, "data-pair-window"));

  const w1 = await runView(ctx, "lhb_pair", { a: A, b: B, window: "1" }, SIGNAL) as Record<string, any>;
  assert.equal(w1.window, 1);
  assert.equal(w1.a_to_b.count, 4);
  assert.equal(w1.a_to_b.avg_lag_days, 1);
  assert.equal(w1.a_to_b.max_lag_days, 1);
  assert.equal(w1.b_to_a.count, 3);
  assert.equal(w1.b_to_a.max_lag_days, 1);
  assert.equal(w1.timeline.length, 8);
  assert.deepEqual(w1.timeline.reduce((acc: Record<string, number>, it: any) => {
    acc[it.type] = (acc[it.type] ?? 0) + 1;
    return acc;
  }, {}), { same_day: 1, a_to_b: 4, b_to_a: 3 });

  const w20 = await runView(ctx, "lhb_pair", { a: A, b: B }, SIGNAL) as Record<string, any>;
  assert.equal(w20.window, 20);
  assert.equal(w20.a_to_b.count, 5);
  assert.equal(w20.a_to_b.avg_lag_days, 1.2);
  assert.equal(w20.a_to_b.max_lag_days, 2);
  assert.equal(w20.timeline.length, 9);

  // 方向与 lag_days:date 为较早买入日、b_date 为较晚买入日
  for (const it of w20.timeline) {
    assert.equal(typeof it.lag_days, "number");
    if (it.type === "same_day") {
      assert.equal(it.lag_days, 0);
      assert.equal("b_date" in it, false);
    } else {
      assert.equal(typeof it.b_date, "string");
      assert.ok(it.date < it.b_date, `${it.type} 应 date 早于 b_date`);
      assert.ok(it.lag_days >= 1);
    }
  }
  // a_to_b:date=A 买入日、b_date=B 买入日;b_to_a:date=B 买入日、b_date=A 买入日
  assert.deepEqual(w20.a_to_b.examples[0], {
    date: "2026-12-29", code: "000104", name: "丁科技", lag_days: 1, b_date: "2026-12-30",
  });
  assert.deepEqual(w20.b_to_a.examples[0], {
    date: "2026-12-29", code: "000103", name: "丙科技", lag_days: 1, b_date: "2026-12-30",
  });
  // 跨 2 个交易日的 a_to_b 联动:A 12-24 000102 → B 12-28 000102
  const lag2 = w20.timeline.find((it: any) => it.type === "a_to_b" && it.date === "2026-12-24" && it.code === "000102");
  assert.deepEqual(lag2, {
    date: "2026-12-24", code: "000102", name: "乙科技", type: "a_to_b", b_date: "2026-12-28", lag_days: 2,
  });
  assert.equal(w1.timeline.some((it: any) => it.type === "a_to_b" && it.code === "000102" && it.date === "2026-12-24"), false);

  // 缺省 / 越界夹取与回显
  const cases: Array<[string | undefined, number]> = [
    [undefined, 20], ["abc", 20], ["", 20], ["0", 1], ["-2", 1], ["999", 60], ["3", 3],
  ];
  for (const [raw, expected] of cases) {
    const query: Record<string, string> = { a: A, b: B };
    if (raw !== undefined) query.window = raw;
    const out = await runView(ctx, "lhb_pair", query, SIGNAL) as Record<string, any>;
    assert.equal(out.window, expected, `window=${JSON.stringify(raw)} 应回显 ${expected}`);
  }
  // 汇总通道:window 仍夹取回显,shared_activity 为空
  const summary = await runView(ctx, "lhb_pair", { a: A, b: INST, window: "999" }, SIGNAL) as Record<string, any>;
  assert.equal(summary.window, 60);
  assert.deepEqual(summary.shared_activity, []);
  assert.deepEqual(summary.timeline, []);

  // shared_activity:两席位在共同股票池的全部买卖事件;side 与 primary_reason 校验
  const act = w20.shared_activity;
  assert.equal(act.length, 13);
  const aBoth = act.find((x: any) => x.seat === "a" && x.date === "2026-12-30" && x.code === "000103");
  assert.deepEqual(aBoth, {
    date: "2026-12-30", code: "000103", name: "丙科技", seat: "a", side: "both",
    buy_amount: 700000, sell_amount: 30000, net_amount: 670000, primary_reason: REASON_DAY_15,
  });
  const bBuy = act.find((x: any) => x.seat === "b" && x.date === "2026-12-28" && x.code === "000104");
  assert.deepEqual(bBuy, {
    date: "2026-12-28", code: "000104", name: "丁科技", seat: "b", side: "buy",
    buy_amount: 250000, sell_amount: 0, net_amount: 250000, primary_reason: REASON_DAY_15,
  });
  const bSell = act.find((x: any) => x.seat === "b" && x.date === "2026-12-24" && x.code === "000101");
  assert.equal(bSell.side, "sell");
  assert.equal(bSell.buy_amount, 0);
  assert.equal(bSell.sell_amount, 120000);
  assert.equal(bSell.net_amount, -120000);
  assert.equal(bSell.primary_reason, REASON_DAY_UP);
  // 12-24 000101 有两条事件(单日原因优先),主事件 primary_reason 为日涨幅原因
  const aBoth101 = act.find((x: any) => x.seat === "a" && x.date === "2026-12-24" && x.code === "000101");
  assert.equal(aBoth101.side, "both");
  assert.equal(aBoth101.buy_amount, 1000000);
  assert.equal(aBoth101.sell_amount, 20000);
  assert.equal(aBoth101.net_amount, 980000);
  assert.equal(aBoth101.primary_reason, REASON_DAY_UP);
  // 共同股票池只含两席位都买过的股票:600001 不在其中
  assert.equal(act.some((x: any) => x.code === "600001"), false);
  assert.ok(act.every((x: any) => x.seat === "a" || x.seat === "b"));
  // 按 date desc, seat asc, code asc
  for (let i = 1; i < act.length; i++) {
    const prev = act[i - 1];
    const cur = act[i];
    const cmp = prev.date !== cur.date ? (prev.date > cur.date ? -1 : 1)
      : prev.seat !== cur.seat ? (prev.seat < cur.seat ? -1 : 1)
      : prev.code < cur.code ? -1 : prev.code > cur.code ? 1 : 0;
    assert.ok(cmp <= 0, `shared_activity 排序错误:${JSON.stringify(prev)} 在 ${JSON.stringify(cur)} 之前`);
  }
});

test("lhb_pair:shared_activity 上限 120 与 timeline 上限 30(批量合成夹具)", async () => {
  await useDb(bulkDb);
  const ctx = ctxWith(path.join(root, "data-pair-bulk"));
  const out = await runView(ctx, "lhb_pair", { a: X, b: Y }, SIGNAL) as Record<string, any>;
  assert.equal(out.window, 20);
  assert.equal(out.same_day.count, 65);
  assert.equal(out.same_day.avg_lag_days, 0);
  assert.equal(out.same_day.max_lag_days, 0);
  assert.equal(out.timeline.length, 30);
  for (let i = 1; i < out.timeline.length; i++) {
    assert.ok(out.timeline[i - 1].date >= out.timeline[i].date);
  }
  assert.equal(out.timeline[0].date, BULK_DATES[BULK_DATES.length - 1]);
  assert.equal(out.timeline[0].type, "same_day");
  assert.equal(out.timeline[0].lag_days, 0);

  const act = out.shared_activity;
  assert.equal(act.length, 120);
  assert.deepEqual(act[0], {
    date: BULK_DATES[64], code: "000999", name: "批量股", seat: "a", side: "both",
    buy_amount: 1000, sell_amount: 200, net_amount: 800, primary_reason: REASON_DAY_UP,
  });
  assert.deepEqual(act[1], {
    date: BULK_DATES[64], code: "000999", name: "批量股", seat: "b", side: "buy",
    buy_amount: 2000, sell_amount: 0, net_amount: 2000, primary_reason: REASON_DAY_UP,
  });
  // 120 条 = 最近 60 个交易日 × 2 席位,最后一条为第 61 个交易日(下标 5)的 b 席位
  assert.deepEqual(act[119], {
    date: BULK_DATES[5], code: "000999", name: "批量股", seat: "b", side: "buy",
    buy_amount: 2000, sell_amount: 0, net_amount: 2000, primary_reason: REASON_DAY_UP,
  });
  for (let i = 1; i < act.length; i++) {
    const prev = act[i - 1];
    const cur = act[i];
    const cmp = prev.date !== cur.date ? (prev.date > cur.date ? -1 : 1)
      : prev.seat !== cur.seat ? (prev.seat < cur.seat ? -1 : 1)
      : prev.code < cur.code ? -1 : prev.code > cur.code ? 1 : 0;
    assert.ok(cmp <= 0, `shared_activity 排序错误:index ${i}`);
  }
  // 关系视图在批量夹具上也有 window=20 的 same_day 计数
  const rel = await runView(ctx, "lhb_seat_relations", { seat: X, window: "20" }, SIGNAL) as Record<string, any>;
  assert.equal(rel.window, 20);
  const yItem = rel.same_day.find((r: any) => r.seat.name === Y)!;
  assert.equal(yItem.count, 65);
  assert.equal(yItem.common_stocks, 1);
  assert.equal(yItem.avg_lag_days, 0);
  assert.equal(yItem.max_lag_days, 0);
});

// ---------------------------------------------------------------- lhb_watch

test("lhb_watch:GET 默认今日/回退最近日/指定日期、watch 幂等、matches 与台账", async () => {
  await useDb(relationDb);
  const dataRoot = fs.mkdtempSync(path.join(root, "watch-data-"));
  const ctx = ctxWith(dataRoot);
  try {
    const empty = await lhbWatchView(ctx, {}, SIGNAL, new Date("2026-12-30T04:00:00Z")) as Record<string, any>;
    assert.equal(empty.date, "2026-12-30");
    assert.equal(empty.today, "2026-12-30");
    assert.equal(empty.is_today, true);
    assert.equal(empty.fallback_to_latest, false);
    assert.equal(empty.latest_date, "2026-12-30");
    assert.equal(empty.first_date, "2026-11-30");
    assert.deepEqual(empty.watched, []);
    assert.deepEqual(empty.matches, []);
    assert.equal(empty.total_matches, 0);
    assert.ok(empty.notes.join(" ").includes("尚未关注"));
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 0, "GET 不写台账");

    // watch:唯一子串解析成规范 seat_name,note trim；随后重复 watch 幂等
    const w1 = await runViewAction(ctx, "lhb_watch", { action: "watch", seat: "湘江中路", note: "  观察  " }, SIGNAL) as Record<string, any>;
    assert.equal(w1.ok, true);
    assert.equal(w1.record.seat_id, seatId(B));
    assert.equal(w1.record.seat_name, B);
    assert.equal(w1.record.short_name, "长沙湘江中路");
    assert.equal(w1.record.note, "观察");
    assert.ok(String(w1.record.id).startsWith("lhb_seat_watch-"));
    const w2 = await runViewAction(ctx, "lhb_watch", { action: "watch", seat: B, note: "不会覆盖" }, SIGNAL) as Record<string, any>;
    assert.equal(w2.record.id, w1.record.id, "同 seat_id 幂等返回已有记录");
    assert.equal(w2.record.note, "观察");
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 1);

    const w3 = await runViewAction(ctx, "lhb_watch", { action: "watch", seat: seatId(A) }, SIGNAL) as Record<string, any>;
    assert.equal(w3.record.seat_name, A);
    assert.equal(w3.record.seat_id, seatId(A));
    assert.equal(w3.record.note, "");
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 2);

    // GET 以固定“今天=2026-12-30”:两个关注席位当天都有交易
    const day = await lhbWatchView(ctx, {}, SIGNAL, new Date("2026-12-30T04:00:00Z")) as Record<string, any>;
    assert.equal(day.date, "2026-12-30");
    assert.equal(day.is_today, true);
    assert.equal(day.fallback_to_latest, false);
    assert.equal(day.watched.length, 2);
    const watchedB = day.watched.find((w: any) => w.seat_name === B);
    const watchedA = day.watched.find((w: any) => w.seat_name === A);
    assert.deepEqual(
      { id: watchedB.id, seat_id: watchedB.seat_id, seat_name: watchedB.seat_name, short_name: watchedB.short_name, note: watchedB.note, last_seen: watchedB.last_seen, trade_days: watchedB.trade_days },
      { id: w1.record.id, seat_id: seatId(B), seat_name: B, short_name: "长沙湘江中路", note: "观察", last_seen: "2026-12-30", trade_days: 5 },
    );
    assert.equal(watchedA.last_seen, "2026-12-30");
    assert.equal(watchedA.trade_days, 6);
    assert.equal(day.matches.length, 2);
    assert.equal(day.total_matches, 2);
    const matchA = day.matches.find((m: any) => m.seat_name === A)!;
    const matchB = day.matches.find((m: any) => m.seat_name === B)!;
    assert.ok(matchA && matchB);
    assert.equal(matchA.short_name, "深圳彩田路");
    assert.equal(matchA.trades.length, 1);
    assert.deepEqual(
      {
        date: matchA.trades[0].date, code: matchA.trades[0].code, name: matchA.trades[0].name,
        buy_amount: matchA.trades[0].buy_amount, sell_amount: matchA.trades[0].sell_amount,
        net_amount: matchA.trades[0].net_amount, side: matchA.trades[0].side,
      },
      { date: "2026-12-30", code: "000103", name: "丙科技", buy_amount: 700000, sell_amount: 30000, net_amount: 670000, side: "both" },
    );
    assert.equal(matchA.trades[0].primary_reason, REASON_DAY_15);
    assert.equal(matchB.trades[0].code, "000104");
    assert.equal(matchB.trades[0].side, "buy");
    assert.equal(matchB.trades[0].buy_amount, 350000);
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 2, "GET 不新增台账记录");

    // 今天不在库里 -> 回退到 latest_date
    const fallback = await lhbWatchView(ctx, {}, SIGNAL, new Date("2027-01-01T04:00:00Z")) as Record<string, any>;
    assert.equal(fallback.today, "2027-01-01");
    assert.equal(fallback.date, "2026-12-30");
    assert.equal(fallback.is_today, false);
    assert.equal(fallback.fallback_to_latest, true);
    assert.ok(fallback.notes.join(" ").includes("已回退到最近有数据的日期"));
    assert.equal(fallback.matches.length, 2);

    // 指定历史日 2026-12-29:A 买 000104(500000),B 买 000103(200000)
    const prev = await lhbWatchView(ctx, { date: "2026-12-29" }, SIGNAL, new Date("2027-01-01T04:00:00Z")) as Record<string, any>;
    assert.equal(prev.date, "2026-12-29");
    assert.equal(prev.is_today, false);
    assert.equal(prev.fallback_to_latest, false);
    assert.equal(prev.matches.length, 2);
    const prevA = prev.matches.find((m: any) => m.seat_name === A)!;
    const prevB = prev.matches.find((m: any) => m.seat_name === B)!;
    assert.equal(prevA.trades[0].code, "000104");
    assert.equal(prevA.trades[0].buy_amount, 500000);
    assert.equal(prevB.trades[0].code, "000103");
    assert.equal(prevB.trades[0].buy_amount, 200000);

    // 指定日 = 今天但库里没有该日记录
    const specifiedToday = await lhbWatchView(ctx, { date: "2026-12-31" }, SIGNAL, new Date("2026-12-31T04:00:00Z")) as Record<string, any>;
    assert.equal(specifiedToday.date, "2026-12-31");
    assert.equal(specifiedToday.is_today, true);
    assert.equal(specifiedToday.fallback_to_latest, false);
    assert.deepEqual(specifiedToday.matches, []);
    assert.ok(specifiedToday.notes.join(" ").includes("不在龙虎榜历史数据覆盖范围"));

    // 覆盖范围内但无记录的周末
    const weekend = await lhbWatchView(ctx, { date: "2026-12-27" }, SIGNAL, new Date("2027-01-01T04:00:00Z")) as Record<string, any>;
    assert.equal(weekend.date, "2026-12-27");
    assert.deepEqual(weekend.matches, []);
    assert.ok(weekend.notes.join(" ").includes("没有龙虎榜记录"));

    await expectServiceError(lhbWatchView(ctx, { date: "2026-02-31" }, SIGNAL), "bad_query", /日期/);
  } finally {
    cleanupDataRoot(dataRoot);
  }
});

test("lhb_watch act:unwatch 按 id/seat、同 seat_id 多条都删、参数与未找到错误、note 截断", async () => {
  await useDb(relationDb);
  const dataRoot = fs.mkdtempSync(path.join(root, "watch-act-"));
  const ctx = ctxWith(dataRoot);
  try {
    // note 截断到 200
    const longNote = "x".repeat(250);
    const created = await runViewAction(ctx, "lhb_watch", { action: "watch", seat: C, note: longNote }, SIGNAL) as Record<string, any>;
    assert.equal(created.record.note.length, 200);

    // 多匹配/未找到
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "watch", seat: "彩田路" }, SIGNAL), "bad_query", "匹配到多个席位，请从席位列表选择");
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "watch", seat: "宇宙营业部" }, SIGNAL), "not_found");
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "watch" }, SIGNAL), "bad_query", /seat/);
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "bogus", seat: B }, SIGNAL), "bad_query", /action/);

    // 先按 seat 取消 -> 删除 1 条
    const unwatchSeat = await runViewAction(ctx, "lhb_watch", { action: "unwatch", seat: "拉萨团结路第二" }, SIGNAL) as Record<string, any>;
    assert.deepEqual(unwatchSeat, { ok: true, removed: 1 });
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 0);
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "unwatch", seat: C }, SIGNAL), "not_found");

    // 同一 seat_id 有两条(历史遗留/手工写入)时按 seat 一次全删
    seedLedger(dataRoot, "lhb_seat_watch", [
      { seat_id: seatId(B), seat_name: B, short_name: "长沙湘江中路", note: "dup1" },
      { seat_id: seatId(B), seat_name: B, short_name: "长沙湘江中路", note: "dup2" },
    ]);
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 2);
    const removedDup = await runViewAction(ctx, "lhb_watch", { action: "unwatch", seat: B }, SIGNAL) as Record<string, any>;
    assert.deepEqual(removedDup, { ok: true, removed: 2 });
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 0);

    // 按 id 取消
    const wA = await runViewAction(ctx, "lhb_watch", { action: "watch", seat: seatId(A), note: "id 测试" }, SIGNAL) as Record<string, any>;
    const removedById = await runViewAction(ctx, "lhb_watch", { action: "unwatch", id: wA.record.id }, SIGNAL) as Record<string, any>;
    assert.deepEqual(removedById, { ok: true, removed: 1 });
    assert.equal(listRecords(dataRoot, "lhb_seat_watch").length, 0);
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "unwatch", id: wA.record.id }, SIGNAL), "not_found");

    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "unwatch" }, SIGNAL), "bad_query", /id 或 seat/);
    await expectServiceError(runViewAction(ctx, "lhb_watch", { action: "unwatch", id: 123 }, SIGNAL), "bad_query", /id/);
  } finally {
    cleanupDataRoot(dataRoot);
  }
});

// ---------------------------------------------------------------- 错误与健壮性

test("错误:未设置 ASTOCK_HISTORY_DB、缺表、坏库不泄露路径", async () => {
  const ctx = ctxWith(path.join(root, "data-errors"));

  await useDb(null);
  const noEnv = await expectServiceError(
    runView(ctx, "lhb_daily", {}, SIGNAL),
    "history_unavailable",
    "未配置历史行情库（ASTOCK_HISTORY_DB），无法读取龙虎榜数据",
  );
  assert.equal((noEnv as Error).message, "未配置历史行情库（ASTOCK_HISTORY_DB），无法读取龙虎榜数据");
  // lhb_watch 同样需要历史库
  await expectServiceError(runView(ctx, "lhb_watch", {}, SIGNAL), "history_unavailable", "未配置历史行情库");

  // 缺 lhb_seats
  await useDb(eventsOnlyDb);
  await expectServiceError(
    runView(ctx, "lhb_seats", {}, SIGNAL),
    "history_unavailable",
    "读取龙虎榜历史库失败：缺少表 lhb_seats",
  );
  // 缺 lhb_events
  await useDb(seatsOnlyDb);
  await expectServiceError(
    runView(ctx, "lhb_daily", {}, SIGNAL),
    "history_unavailable",
    "读取龙虎榜历史库失败：缺少表 lhb_events",
  );

  // 坏库:错误清洗,不暴露本机绝对路径
  await useDb(badDb);
  const corrupt = await expectServiceError(runView(ctx, "lhb_daily", {}, SIGNAL), "history_unavailable", /^读取龙虎榜历史库失败：/);
  assert.equal(corrupt.message.includes(badDb), false, "错误信息不得包含数据库绝对路径");
  assert.equal(corrupt.message.includes(root), false, "错误信息不得包含本机目录");
});
