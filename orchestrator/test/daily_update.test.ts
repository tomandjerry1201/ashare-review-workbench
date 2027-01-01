/**
 * daily_update CLI 测试（全部使用 os.tmpdir() 临时 DuckDB + 夹具，不接触真实 astock.db 或 .local）：
 * - dry-run 不加锁/不写盘/不改文件 hash；
 * - 幂等重复执行同一天结果一致、无重复行、不改其他日期；
 * - 失败阶段保留旧数据、不写完成水位；缺表/坏 schema 失败清晰；
 * - 零行日（dt_pool 零跌停/无 LHB）仍写表级完成水位并被 history_coverage 识别；
 * - 池价格回填 + change_log；派生表不写假 0；LHB 未公布/有数据；ref 不碰主表；
 * - --date/--start/--end/阶段选择/非交易日跳过/fund 无配置跳过/schema 幂等迁移。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import {
  closeHistoryDuckDb,
  resetHistoryDuckDb,
  HISTORY_DB_ENV,
} from "../src/finance/history_duckdb.ts";
import {
  clearHistoryCoverageCaches,
  effectiveCoverageCovers,
  loadEffectiveTableCoverage,
} from "../src/finance/history_coverage.ts";
import {
  acquireMaintenanceLock,
  LockHeldError,
  readLock,
} from "../../scripts/astock/maintenance_lock.ts";
import { openSchemaDb } from "../../scripts/astock/astock_schema.ts";
import { stageDerived } from "../../scripts/astock/daily_update_stages.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(REPO, "scripts", "astock", "daily_update.ts");
const TARGET = "2026-12-29";
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

afterEach(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
  clearHistoryCoverageCaches();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createDb(file: string, statements: string[]): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    for (const sql of statements) await conn.run(sql);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

async function queryDb(file: string, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const inst = await DuckDBInstance.create(file, { access_mode: "READ_ONLY", memory_limit: "256MB", threads: "1" });
  const conn = await inst.connect();
  try {
    const reader = await conn.runAndReadAll(sql, params as never);
    try {
      return reader.getRowObjectsJson() as Record<string, unknown>[];
    } finally {
      reader.closeSync();
    }
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

async function execDb(file: string, sql: string): Promise<void> {
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    await conn.run(sql);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
}

const CAL_DATES = [
  "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22",
  "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27",
  "2026-12-28", "2026-12-29", "2026-12-30",
];
const TRADING_BEFORE_TARGET = [
  "2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28",
];
const TRADING_ALL = [...TRADING_BEFORE_TARGET, "2026-12-29", "2026-12-30"];

function schemaStatements(): string[] {
  return [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `CREATE TABLE daily(
      code VARCHAR, market VARCHAR, trade_date DATE, name VARCHAR, board_type VARCHAR,
      list_date DATE, delist_date DATE, is_st SMALLINT, is_suspended SMALLINT,
      price_carried_forward SMALLINT, pre_close DOUBLE, open DOUBLE, high DOUBLE, low DOUBLE,
      close DOUBLE, change DOUBLE, pct_chg DOUBLE, amplitude DOUBLE, avg_price DOUBLE,
      limit_up_price DOUBLE, limit_down_price DOUBLE, limit_up_flag SMALLINT,
      limit_down_flag SMALLINT, limit_rule VARCHAR, volume DOUBLE, amount DOUBLE,
      volume_ratio_5d DOUBLE, volume_ratio_source DOUBLE, turnover_rate DOUBLE,
      turnover_rate_free DOUBLE, total_shares DOUBLE, float_shares DOUBLE, total_mv DOUBLE,
      float_mv DOUBLE, pe_ttm DOUBLE, pe_static DOUBLE, pb DOUBLE, ps_ttm DOUBLE,
      pcf_ttm DOUBLE, open_auction_price DOUBLE, open_auction_volume DOUBLE,
      open_auction_amount DOUBLE, close_auction_price DOUBLE, close_auction_volume DOUBLE,
      close_auction_amount DOUBLE, auction_volume_ratio DOUBLE, auction_amount_ratio DOUBLE,
      auction_derived_from VARCHAR, auction_flags VARCHAR, adj_factor DOUBLE,
      source_id VARCHAR, field_sources VARCHAR, derived_from VARCHAR, batch_id VARCHAR,
      fetched_at VARCHAR, missing_reason VARCHAR, conflict_flag INTEGER,
      conflict_sources VARCHAR
    )`,
    `CREATE TABLE auction(
      code VARCHAR, market VARCHAR, trade_date DATE, open_auction_price DOUBLE,
      open_auction_volume DOUBLE, open_auction_amount DOUBLE, close_auction_price DOUBLE,
      close_auction_volume DOUBLE, close_auction_amount DOUBLE, auction_volume_ratio DOUBLE,
      auction_amount_ratio DOUBLE, source_id VARCHAR, derived_from VARCHAR,
      rule_version VARCHAR, flags VARCHAR, batch_id VARCHAR, fetched_at VARCHAR,
      missing_reason VARCHAR
    )`,
    `CREATE TABLE zt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE, 封单金额 DOUBLE,
      首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停原因 VARCHAR,
      连续涨停天数 BIGINT, 几天几板 VARCHAR, 板型 VARCHAR, 涨停成交额_万 DOUBLE,
      涨停最大封单额_万 DOUBLE, 封成比 DOUBLE, 封单量 DOUBLE, 原因揭秘 VARCHAR,
      抓取时间 VARCHAR, 当日收盘 DOUBLE, 当日涨跌幅 DOUBLE, 收盘校验 VARCHAR
    )`,
    `CREATE TABLE zb_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE,
      首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR, 涨停打开次数 BIGINT,
      涨停成交额_万 DOUBLE, 涨停最大封单额_万 DOUBLE, 原因揭秘 VARCHAR, 抓取时间 VARCHAR,
      数据源 VARCHAR, 更新时间 VARCHAR, 收盘价 DOUBLE, 涨跌幅 DOUBLE, 待补标记 VARCHAR
    )`,
    `CREATE TABLE dt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 所属行业 VARCHAR,
      封单金额 DOUBLE, 首次跌停时间 VARCHAR, 最近跌停时间 VARCHAR, 跌停打开次数 BIGINT,
      短线主题名称 VARCHAR, 连续跌停天数 BIGINT, 板型 VARCHAR, 封单量 DOUBLE,
      封成比 DOUBLE, 原因揭秘 VARCHAR, 是否ST BIGINT, 收盘价 DOUBLE, 涨跌幅 DOUBLE,
      成交额 DOUBLE, 换手率 DOUBLE, 流通市值 DOUBLE, 数据源 VARCHAR, 抓取时间 VARCHAR
    )`,
    `CREATE TABLE lhb_events(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR, reason_raw VARCHAR,
      reason_norm VARCHAR, board_type VARCHAR, close DOUBLE, pct_chg DOUBLE,
      turnover_rate DOUBLE, amount DOUBLE, float_market_cap DOUBLE, lhb_buy_amount DOUBLE,
      lhb_sell_amount DOUBLE, lhb_net_amount DOUBLE, lhb_total_amount DOUBLE,
      net_ratio DOUBLE, deal_ratio DOUBLE, explain VARCHAR, d1_chg DOUBLE, d2_chg DOUBLE,
      d5_chg DOUBLE, d10_chg DOUBLE, buy_seat_count BIGINT, sell_seat_count BIGINT,
      trade_id VARCHAR, trade_market VARCHAR, event_key VARCHAR, source_id VARCHAR,
      batch_id VARCHAR, fetched_at VARCHAR, raw_ref VARCHAR, missing_reason VARCHAR,
      conflict_flag BIGINT, conflict_sources VARCHAR
    )`,
    `CREATE TABLE lhb_seats(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR, reason_raw VARCHAR,
      side VARCHAR, rank BIGINT, seat_name VARCHAR, seat_kind VARCHAR,
      seat_kind_source VARCHAR, buy_amount DOUBLE, sell_amount DOUBLE, net_amount DOUBLE,
      buy_ratio DOUBLE, sell_ratio DOUBLE, trade_id VARCHAR, rank_source VARCHAR,
      seat_key VARCHAR, source_id VARCHAR, batch_id VARCHAR, fetched_at VARCHAR,
      raw_ref VARCHAR, missing_reason VARCHAR
    )`,
    `CREATE TABLE lhb_institution(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR, inst_buy_count BIGINT,
      inst_sell_count BIGINT, inst_buy_amount DOUBLE, inst_sell_amount DOUBLE,
      inst_net_amount DOUBLE, reason_raw VARCHAR, source_id VARCHAR, batch_id VARCHAR,
      fetched_at VARCHAR, raw_ref VARCHAR, missing_reason VARCHAR
    )`,
    `CREATE TABLE lhb_reason_dim(
      reason_raw VARCHAR, reason_norm VARCHAR, n_events BIGINT,
      first_seen_date VARCHAR, last_seen_date VARCHAR
    )`,
    `CREATE TABLE change_log(
      id BIGINT, table_name VARCHAR, date VARCHAR, 代码 VARCHAR, column_name VARCHAR,
      old_value VARCHAR, new_value VARCHAR, source VARCHAR, rule VARCHAR, changed_at VARCHAR
    )`,
    `CREATE TABLE data_notes(
      id BIGINT, section VARCHAR, item VARCHAR, note VARCHAR, updated_at VARCHAR
    )`,
    `CREATE TABLE dataset_catalog(
      dataset VARCHAR, table_name VARCHAR, description VARCHAR, source_ids VARCHAR,
      rows BIGINT, date_min VARCHAR, date_max VARCHAR, granularity VARCHAR,
      price_adjustment VARCHAR, key_columns VARCHAR, notes VARCHAR
    )`,
    `CREATE TABLE build_info(key VARCHAR, value VARCHAR)`,
  ];
}

const CODES: Record<string, { name: string; market: string; isSt: number; isSusp: number; pre: number; close: number; high: number; low: number; vol: number | null }> = {
  "000001": { name: "测试股份A", market: "SZ", isSt: 0, isSusp: 0, pre: 10, close: 11, high: 11, low: 10, vol: 1_000_000 },
  "000002": { name: "ST测试B", market: "SZ", isSt: 1, isSusp: 0, pre: 5, close: 5.25, high: 5.25, low: 5, vol: 500_000 },
  "300001": { name: "创业测试C", market: "SZ", isSt: 0, isSusp: 0, pre: 20, close: 24, high: 24, low: 19.5, vol: 800_000 },
  "688001": { name: "科创测试D", market: "SH", isSt: 0, isSusp: 0, pre: 30, close: 31.5, high: 32, low: 29.8, vol: 300_000 },
  "600001": { name: "主板测试E", market: "SH", isSt: 0, isSusp: 0, pre: 8, close: 7.2, high: 8, low: 7.2, vol: 600_000 },
  "600002": { name: "停牌测试F", market: "SH", isSt: 0, isSusp: 1, pre: 6, close: 6, high: 6, low: 6, vol: null },
};

function seedStatements(): string[] {
  const stmts: string[] = [];
  let seq = 0;
  for (const d of TRADING_BEFORE_TARGET) {
    seq += 1;
    stmts.push(`INSERT INTO trading_calendar VALUES (DATE '${d}', ${seq}, 'noblechang')`);
  }
  // 目标日之前的日 K（5 个交易日前开始，供 prev5 量比 / 收盘 / adj_factor 回看）
  const lookback = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28"];
  for (const d of lookback) {
    for (const [code, c] of Object.entries(CODES)) {
      const close = c.pre; // 上日收盘 = 目标日 pre_close
      stmts.push(
        `INSERT INTO daily (code, market, trade_date, name, board_type, list_date, is_st, is_suspended, price_carried_forward, pre_close, open, high, low, close, change, pct_chg, amplitude, avg_price, limit_up_price, limit_down_price, limit_up_flag, limit_down_flag, limit_rule, volume, amount, volume_ratio_5d, turnover_rate, pe_ttm, pb, ps_ttm, pcf_ttm, source_id, adj_factor, conflict_flag, conflict_sources) VALUES ` +
        `('${code}', '${c.market}', DATE '${d}', '${c.name}', '${code.startsWith("30") ? "创业板" : code.startsWith("68") ? "科创板" : "主板"}', DATE '2020-01-02', ${c.isSt}, ${c.isSusp}, ${c.isSusp}, ${c.pre}, ${c.pre}, ${c.pre}, ${c.pre}, ${close}, 0, 0, 0, ${close}, ${c.pre * 1.1}, ${c.pre * 0.9}, 0, 0, 'main_10', ${c.vol === null ? "NULL" : c.vol}, ${c.vol === null ? "NULL" : c.pre * c.vol}, 1.0, 1.0, 10, 1, 1, 1, 'noblechang', 1.0, 0, '')`,
      );
    }
    // 昨日涨停池（供 app_settled_pool 计算）：2026-12-28 000001 涨停
    if (d === "2026-12-28") {
      stmts.push(
        `INSERT INTO zt_pool (date, 代码, 名称, 市场, 最新价, 首次涨停时间, 最近涨停时间, 涨停打开次数, 连续涨停天数, 几天几板, 当日涨跌幅, 当日收盘) VALUES ('20261228', '000001', '测试股份A', '0', 10, '093000', '093000', 0, 1, '1天1板', 10, 10)`,
      );
    }
  }
  stmts.push(
    `INSERT INTO dataset_catalog (dataset, table_name, description, source_ids, rows, date_min, date_max, granularity, price_adjustment, key_columns, notes) VALUES
      ('fullmarket-2020-2026', 'daily', '日K', 'noblechang_free_data_v0', 0, '2020-01-02', '2026-12-28', '日频', '不复权', 'code, market, trade_date', ''),
      ('limitpools', 'zt_pool', '涨停池', 'tdx_wenda_mcp', 0, '20240102', '20261228', '股票×交易日', '不复权', 'date, 代码', ''),
      ('limitpools', 'zb_pool', '炸板池', 'tdx_wenda_mcp', 0, '20240102', '20261228', '股票×交易日', '不复权', 'date, 代码', ''),
      ('limitpools', 'dt_pool', '跌停池', 'tdx_wenda_mcp', 0, '20240102', '20261228', '股票×交易日', '不复权', 'date, 代码', ''),
      ('lhb-2020-2026', 'lhb_events', '龙虎榜', 'eastmoney_lhb_events', 0, '2020-01-02', '2026-12-28', '事件', '不复权', 'event_key', ''),
      ('lhb-2020-2026', 'lhb_seats', '席位', 'eastmoney_lhb_seats', 0, '2020-01-02', '2026-12-28', '席位', '不复权', 'seat_key', ''),
      ('lhb-2020-2026', 'lhb_institution', '机构', 'eastmoney_lhb_institution', 0, '2020-01-02', '2026-12-28', '股票×交易日', '不复权', 'trade_date, code, reason_raw', ''),
      ('limitpools', 'change_log', '修改记录', 'rule', 0, '20240102', '20261228', '单元格', '不复权', 'id', ''),
      ('limitpools', 'data_notes', '说明', 'derived', 0, NULL, NULL, '说明', '', 'id', '')`,
  );
  stmts.push(
    `INSERT INTO build_info VALUES ('built_at', '2026-12-28T15:04:36+08:00')`,
  );
  return stmts;
}

function calendarFixture(target = TARGET): Record<string, unknown> {
  const trading = new Set(TRADING_ALL);
  if (target === "2026-12-30") trading.add("2026-12-30");
  const rows = CAL_DATES.map((d) => ({ calendar_date: d, is_trading_day: trading.has(d) ? "1" : "0" }));
  return { ok: true, status: "ok", source: "baostock", fetched_at: "2026-12-29T16:00:00+08:00", raw_ref: "fixture://calendar", rows };
}

function dailyFixture(target = TARGET): Record<string, unknown> {
  const records = Object.entries(CODES).map(([code, c]) => {
    const raw = {
      date: target,
      open: c.pre,
      high: c.high,
      low: c.low,
      close: c.close,
      preclose: c.pre,
      volume: c.isSusp ? null : c.vol,
      amount: c.isSusp ? null : c.close * (c.vol ?? 0),
      turn: c.isSusp ? null : 1.5,
      tradestatus: c.isSusp ? "0" : "1",
      pctChg: c.isSusp ? null : Number((((c.close - c.pre) / c.pre) * 100).toFixed(4)),
      isST: String(c.isSt),
      peTTM: 12.3,
      pbMRQ: 1.2,
      psTTM: 2.1,
      pcfNcfTTM: 8.0,
    };
    const hfq = { date: target, close: c.close };
    return {
      code,
      market: c.market,
      name: c.name,
      source: "baostock",
      fetched_at: "2026-12-29T16:05:00+08:00",
      basics: null,
      rows_raw: [raw],
      rows_hfq: [hfq],
    };
  });
  return {
    ok: true,
    status: "ok",
    source: "baostock",
    fetched_at: "2026-12-29T16:05:00+08:00",
    raw_ref: "fixture://daily",
    records,
  };
}

function tdxRow(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    发生日期: "2026.12.29",
    sec_code: "000001",
    sec_name: "测试股份A",
    market: "0",
    now_price: 10.9,
    "封单金额0#": 12345678,
    首次涨停时间: "093000",
    最近涨停时间: "143000",
    涨停打开次数: 1,
    涨停原因: "测试题材A",
    连续涨停天数: 1,
    几天几板: "1天1板",
    板型: "换手板",
    "涨停成交额(万)": 5000,
    "涨停最大封单额(万)": 2000,
    封成比: 0.12,
    封单量: 100000,
    原因揭秘: "测试原因",
    所属行业: "@测试行业@",
    首次跌停时间: "093500",
    最近跌停时间: "145500",
    跌停打开次数: 2,
    短线主题名称: "测试主题",
    连续跌停天数: 1,
    chg: 10.0,
    ...overrides,
  };
}

function poolsFixture(opts: { dtRows?: Record<string, unknown>[]; ztRows?: Record<string, unknown>[]; zbRows?: Record<string, unknown>[]; complete?: boolean } = {}): Record<string, unknown> {
  const ztRows = opts.ztRows ?? [
    tdxRow({ sec_code: "000001", sec_name: "测试股份A", now_price: 10.9, 涨停打开次数: 1, chg: 10.0 }),
    tdxRow({ sec_code: "000002", sec_name: "ST测试B", now_price: 5.25, 连续涨停天数: 2, 几天几板: "2天2板", chg: 5.0 }),
    tdxRow({ sec_code: "920001", sec_name: "北交测试", market: "2", now_price: 15 }),
  ];
  const zbRows = opts.zbRows ?? [
    tdxRow({
      sec_code: "300001", sec_name: "创业测试C", market: "0", now_price: 23.5, chg: 17.5,
      涨停打开次数: 3, "涨停打开次数0#": 3, 首次涨停时间: "100000", 最近涨停时间: "143000",
    }),
  ];
  const dtRows = opts.dtRows ?? [
    tdxRow({
      sec_code: "600001", sec_name: "主板测试E", market: "1", now_price: 7.1,
      跌停打开次数: 2, 连续跌停天数: 1, 所属行业: "@测试行业@", 首次跌停时间: "094000", 最近跌停时间: "150000",
    }),
  ];
  const complete = opts.complete ?? true;
  return {
    ok: true,
    status: "ok",
    source: "tdx-mcp",
    fetched_at: "2026-12-29T16:00:00+08:00",
    pools: {
      zt: { rows: ztRows, pagination: { complete, fetched: ztRows.length, total: ztRows.length }, raw_ref: "fixture://pools/zt", fetched_at: "2026-12-29T16:00:00+08:00" },
      zb: { rows: zbRows, pagination: { complete, fetched: zbRows.length, total: zbRows.length }, raw_ref: "fixture://pools/zb", fetched_at: "2026-12-29T16:00:00+08:00" },
      dt: { rows: dtRows, pagination: { complete, fetched: dtRows.length, total: dtRows.length }, raw_ref: "fixture://pools/dt", fetched_at: "2026-12-29T16:00:00+08:00" },
    },
  };
}

const INDEX_FIXTURE_SPECS = [
  ["000001", "SH", "上证指数", "tx_kline"], ["000002", "SH", "上证A股", "tx_kline"],
  ["399001", "SZ", "深证成指", "tx_kline"], ["399006", "SZ", "创业板指", "tx_kline"],
  ["000300", "SH", "沪深300", "tx_kline"], ["000905", "SH", "中证500", "tx_kline"],
  ["000852", "SH", "中证1000", "tx_kline"], ["000688", "SH", "科创50", "tx_kline"],
  ["899050", "BJ", "北证50", "ths_kline"], ["399303", "SZ", "国证2000", "tx_kline"],
] as const;

function indexFixture(target = TARGET): Record<string, unknown> {
  const prev = "2026-12-28";
  const results = INDEX_FIXTURE_SPECS.map(([code, market, name, sourceId], i) => {
    const base = 1000 + i * 100;
    return {
      code, market, name,
      source_id: sourceId,
      endpoint: sourceId,
      raw_ref: `fixture://index/${code}`,
      fetched_at: "2026-12-29T16:10:00+08:00",
      rows: [
        { date: prev, open: base, high: base, low: base, close: base, volume: 1000, amount: 1000000 },
        { date: target, open: base, high: base + 12, low: base - 3, close: base + 10, volume: 1200, amount: 1200000 },
      ],
    };
  });
  return { ok: true, status: "ok", source: "tencent+ths", fetched_at: "2026-12-29T16:10:00+08:00", results, missing: [] };
}

function fundFixture(target = TARGET): Record<string, unknown> {
  const prev = "2026-12-28";
  const results = ["none", "qfq"].map((adj) => ({
    code: "589998",
    market: "SH",
    name: "测试ETF",
    adjustment: adj,
    source_id: "tx_kline",
    endpoint: "tx_kline",
    raw_ref: `fixture://fund/589998/${adj}`,
    fetched_at: "2026-12-29T16:10:00+08:00",
    rows: [
      { date: prev, open: 4.0, high: 4.0, low: 4.0, close: 4.0, volume: 1000000, amount: 4000000 },
      { date: target, open: 4.0, high: 4.1, low: 3.95, close: 4.05, volume: 1200000, amount: 4860000 },
    ],
  }));
  return { ok: true, status: "ok", source: "tencent+ths", fetched_at: "2026-12-29T16:10:00+08:00", results, missing: [] };
}

function lhbFixture(empty = false): Record<string, unknown> {
  const fetchedAt = "2026-12-29T17:30:00+08:00";
  if (empty) {
    return {
      ok: true, status: "ok", source: "eastmoney", fetched_at: fetchedAt,
      documents: {
        events: { rows: [], pages: [], fetched_at: fetchedAt },
        seats_buy: { rows: [], pages: [], fetched_at: fetchedAt },
        seats_sell: { rows: [], pages: [], fetched_at: fetchedAt },
        institution: { rows: [], pages: [], fetched_at: fetchedAt },
      },
    };
  }
  const reason = "日涨幅偏离值达7%的证券";
  const event = {
    TRADE_DATE: TARGET, SECURITY_CODE: "000001", SECUCODE: "000001.SZ", MARKET: "SZ",
    SECURITY_NAME_ABBR: "测试股份A", EXPLANATION: reason, CHANGE_TYPE: "1",
    SECURITY_TYPE_CODE: "058001001", TRADE_ID: "T1", CLOSE_PRICE: "11.0",
    CHANGE_RATE: "10.0", TURNOVERRATE: "1.5", ACCUM_AMOUNT: "10500000",
    FREE_MARKET_CAP: "1000000000", BILLBOARD_BUY_AMT: "10000000", BILLBOARD_SELL_AMT: "5000000",
    BILLBOARD_NET_AMT: "5000000", BILLBOARD_DEAL_AMT: "15000000", DEAL_NET_RATIO: "10",
    DEAL_AMOUNT_RATIO: "20", EXPLAIN: "测试说明", D1_CLOSE_ADJCHRATE: null,
    D2_CLOSE_ADJCHRATE: null, D5_CLOSE_ADJCHRATE: null, D10_CLOSE_ADJCHRATE: null,
    TRADE_MARKET: "1", _raw: "fixture://lhb/events/1",
  };
  const ignored = {
    ...event, SECURITY_CODE: "200001", SECURITY_TYPE_CODE: "058001002", TRADE_ID: "T2",
    _raw: "fixture://lhb/events/2",
  };
  const seat = (side: string, name: string) => ({
    SECURITY_CODE: "000001", TRADE_ID: "T1", EXPLANATION: reason,
    OPERATEDEPT_NAME: name, BUY: side === "BUY" ? "10000000" : "0",
    SELL: side === "SELL" ? "5000000" : "0",
    NET: side === "BUY" ? "10000000" : "-5000000",
    TOTAL_BUYRIO: "0.05", TOTAL_SELLRIO: "0.03",
    _raw: `fixture://lhb/seats/${side}`,
  });
  const inst = {
    SECURITY_CODE: "000001", SECUCODE: "000001.SZ", SECURITY_NAME_ABBR: "测试股份A",
    EXPLANATION: reason, BUY_COUNT: 1, SELL_COUNT: 1, BUY_AMT: "10000000",
    SELL_AMT: "5000000", NET_BUY_AMT: "5000000", _raw: "fixture://lhb/institution/1",
  };
  return {
    ok: true, status: "ok", source: "eastmoney", fetched_at: fetchedAt,
    documents: {
      events: { rows: [event, ignored], pages: ["fixture://lhb/events"], fetched_at: fetchedAt },
      seats_buy: { rows: [seat("BUY", "机构专用")], pages: ["fixture://lhb/buy"], fetched_at: fetchedAt },
      seats_sell: { rows: [seat("SELL", "某证券营业部")], pages: ["fixture://lhb/sell"], fetched_at: fetchedAt },
      institution: { rows: [inst], pages: ["fixture://lhb/inst"], fetched_at: fetchedAt },
    },
  };
}

function refFixture(): Record<string, unknown> {
  const row = (code: string, name: string, price: number) => ({
    code, name, price, pct: 10.0, amount: 100000000, float_cap: 5000000000,
    turnover: 5.2, limit_days: 1, first_seal: "093000", last_seal: "143000",
    break_times: 0, industry: "测试行业", zt_stat: "1/1", _raw: `fixture://ref/zt/${code}`,
  });
  return {
    ok: true, status: "ok", source: "eastmoney", fetched_at: "2026-12-29T16:20:00+08:00",
    pools: {
      zt: { rows: [row("000001", "测试股份A", 11), row("920001", "北交测试", 15)], raw_ref: "fixture://ref/zt", fetched_at: "2026-12-29T16:20:00+08:00" },
      zb: { rows: [], raw_ref: "fixture://ref/zb", fetched_at: "2026-12-29T16:20:00+08:00" },
      dt: { rows: [{ ...row("600001", "主板测试E", 7.2), pct: -10.0, limit_days: null, first_seal: null, last_seal: "145500", _raw: "fixture://ref/dt/600001" }], raw_ref: "fixture://ref/dt", fetched_at: "2026-12-29T16:20:00+08:00" },
    },
    errors: [],
    eastmoney_daily: { status: "unavailable", reason: "endpoint_not_registered" },
  };
}

function writeFixtures(
  dir: string,
  overrides: Record<string, unknown> = {},
  target = TARGET,
): void {
  fs.mkdirSync(dir, { recursive: true });
  const files: Record<string, unknown> = {
    calendar: calendarFixture(target),
    [`daily_${target}`]: dailyFixture(target),
    [`pools_${target}`]: poolsFixture(),
    [`index_${target}`]: indexFixture(target),
    [`fund_${target}`]: fundFixture(target),
    [`lhb_${target}`]: lhbFixture(false),
    [`ref_${target}`]: refFixture(),
    ...overrides,
  };
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data, null, 1));
  }
}

async function setupDb(extraStatements: string[] = []): Promise<{ dir: string; db: string; fx: string; work: string }> {
  const dir = tempDir("vra-daily-update-");
  const db = path.join(dir, "astock.db");
  const fx = path.join(dir, "fixtures");
  const work = path.join(dir, "work");
  await createDb(db, [...schemaStatements(), ...seedStatements(), ...extraStatements]);
  writeFixtures(fx);
  return { dir, db, fx, work };
}

async function runUpdate(
  ctx: { db: string; fx: string; work: string },
  args: string[] = [],
  env: Record<string, string | undefined> = {},
) {
  const res = runCli([
    "--db", ctx.db,
    "--fetch-fixture-dir", ctx.fx,
    "--work-dir", ctx.work,
    ...args,
  ], env);
  let summary: Record<string, any> | null = null;
  try {
    summary = JSON.parse(res.stdout) as Record<string, any>;
  } catch {
    summary = null;
  }
  return { res, summary };
}

const BASELINE_STAGES = "calendar,daily,auction,pools,index,fund,derived,lhb,ref";
const MAIN_STAGES = "calendar,daily,auction,pools,index,fund,derived,lhb";

test("CLI 参数/环境校验：--help、无 --db、缺库、符号链接、非法日期/阶段/窗口、未来日期", async () => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法: node scripts\/astock\/daily_update\.ts --db <path>/);

  const noDb = runCli([]);
  assert.equal(noDb.status, 2);
  assert.match(noDb.stderr, /--db/);

  const ctx = await setupDb();
  const missing = runCli(["--db", path.join(ctx.dir, "missing.db")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /不存在/);

  const link = path.join(ctx.dir, "link.db");
  fs.symlinkSync(ctx.db, link);
  const linked = runCli(["--db", link, "--fetch-fixture-dir", ctx.fx]);
  assert.equal(linked.status, 2);
  assert.match(linked.stderr, /符号链接/);
  fs.unlinkSync(link);

  for (const bad of [
    ["--date", "2026-13-40"],
    ["--date", "2026-12-29", "--start", "2026-12-28", "--end", "2026-12-29"],
    ["--start", "2026-12-28"],
    ["--stages", "calendar,bogus"],
    ["--date", "2099-01-01"],
    ["--start", "2026-12-01", "--end", "2026-12-29", "--max-window-days", "5"],
  ]) {
    const r = runCli(["--db", ctx.db, "--fetch-fixture-dir", ctx.fx, ...bad]);
    assert.equal(r.status, 2, `应拒绝 ${bad.join(" ")}: ${r.stderr}`);
  }
});

test("dry-run：只读预览、不加锁、不改文件 hash、不取数、不创建新表", async () => {
  const ctx = await setupDb();
  const hashBefore = sha256(ctx.db);
  const dry = await runUpdate(ctx, ["--date", TARGET, "--dry-run", "--fund-codes", "589998", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(dry.res.status, 0, dry.res.stderr);
  assert.ok(dry.summary);
  assert.equal(dry.summary!.dry_run, true);
  assert.equal(dry.summary!.exit_code, 0);
  assert.deepEqual(dry.summary!.stages_requested, [
    "calendar", "daily", "auction", "pools", "index", "fund", "derived", "minute", "ref",
  ], "默认核心阶段不含 lhb");
  assert.ok(dry.summary!.migration.created_tables.includes("index_daily"));
  assert.ok(dry.summary!.migration.created_tables.includes("ref_eastmoney_pool"));
  const dailyPlan = dry.summary!.results.find((r: any) => r.stage === "daily");
  assert.equal(dailyPlan.status, "planned");
  for (const st of ["index", "fund", "ref"]) {
    const plan: any = dry.summary!.results.find((r: any) => r.stage === st);
    assert.ok(plan, `dry-run 应规划 ${st}`);
    assert.equal(plan.status, "planned", `未迁移旧库 ${st} dry-run 应为 planned: ${JSON.stringify(plan)}`);
  }
  assert.equal(dry.summary!.results.some((r: any) => r.status === "failed"), false, "dry-run 不应 stage_exception/failed");
  const regIds = dry.summary!.needs_registration.map((x: any) => x.id);
  for (const id of [
    "baostock_direct_queries",
    "sina_daily_kline_endpoint",
    "eastmoney_lhb_fullmarket_registry_endpoint",
    "eastmoney_daily_kline_ref_endpoint",
  ]) {
    assert.ok(regIds.includes(id), `needs_registration 缺少 ${id}`);
  }
  assert.match(String(dry.summary!.source_call_mode), /fetch_endpoint/);
  assert.equal(sha256(ctx.db), hashBefore, "dry-run 不修改库文件");
  assert.equal(fs.existsSync(`${ctx.db}.maintenance.lock`), false, "dry-run 不加锁");
  const tables = await queryDb(ctx.db, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main'");
  assert.equal(tables.some((r) => r.table_name === "index_daily"), false, "dry-run 不建新表");

  // all 阶段包含 lhb（dry-run 无副作用）
  const dryAll = await runUpdate(ctx, ["--date", TARGET, "--stages", "all", "--dry-run", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(dryAll.res.status, 0, dryAll.res.stderr);
  assert.ok(dryAll.summary!.stages_requested.includes("lhb"));
  assert.equal(sha256(ctx.db), hashBefore);
});

test("主流程：全部阶段写入、价格回填 change_log、派生表、完成水位与元数据；重复运行幂等", async () => {
  const ctx = await setupDb();
  const originalHash = sha256(ctx.db);
  const first = await runUpdate(
    ctx,
    ["--date", TARGET, "--stages", MAIN_STAGES, "--fund-codes", "589998", "--now", "2026-12-29T17:30:00+08:00"],
  );
  assert.equal(first.res.status, 0, `${first.res.stderr}\n${first.res.stdout}`);
  assert.ok(first.summary);
  const byStage = new Map<string, any>(first.summary!.results.map((r: any) => [String(r.stage), r]));
  for (const st of ["calendar", "daily", "auction", "pools", "index", "fund", "derived", "lhb"]) {
    assert.equal(byStage.get(st)?.status, "ok", `${st}: ${JSON.stringify(byStage.get(st))}`);
  }
  assert.deepEqual(first.summary!.validation.errors, []);
  // 首次写入前备份（默认同目录 .bak-YYYYMMDD），内容等于运行前库
  const backupPath = `${ctx.db}.bak-20261229`;
  assert.equal(first.summary!.backup.created, true);
  assert.equal(fs.existsSync(backupPath), true);
  assert.equal(sha256(backupPath), originalHash, "备份应保存写入前库内容");
  // 个人基金代码不得出现在摘要/数据说明
  assert.equal(JSON.stringify(first.summary).includes("589998"), false, "摘要不得泄露基金代码");
  const allNotes = await queryDb(ctx.db, "SELECT note FROM data_notes WHERE section='daily_update'");
  for (const n of allNotes) assert.equal(String(n.note).includes("589998"), false, "data_notes 不得泄露基金代码");

  // schema 幂等迁移建新表
  const newTables = ["index_daily", "fund_daily", "market_breadth", "app_daily_readings", "app_settled_pool"];
  const tbls = (await queryDb(ctx.db, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main' ORDER BY table_name")).map((r) => String(r.table_name));
  for (const t of newTables) assert.ok(tbls.includes(t), `应创建新表 ${t}`);

  // daily
  const daily = await queryDb(ctx.db, "SELECT * FROM daily WHERE trade_date = DATE '2026-12-29' ORDER BY code");
  assert.equal(daily.length, 6);
  const byCode = new Map(daily.map((r) => [String(r.code), r]));
  const d1 = byCode.get("000001")!;
  assert.equal(Number(d1.close), 11);
  assert.equal(Number(d1.limit_up_flag), 1);
  assert.equal(Number(d1.limit_down_flag), 0);
  assert.equal(String(d1.source_id), "baostock");
  assert.equal(Number(d1.adj_factor), 1.0);
  assert.equal(Number(d1.volume_ratio_5d), 1, "5 日均量比可计算");
  assert.ok(String(d1.missing_reason).includes("float_mv"));
  const dSusp = byCode.get("600002")!;
  assert.equal(Number(dSusp.is_suspended), 1);
  assert.equal(dSusp.volume, null);
  assert.equal(dSusp.pct_chg, null);
  assert.equal(dSusp.volume_ratio_5d, null);
  assert.ok(String(dSusp.missing_reason).includes("suspended"));
  assert.ok(String(dSusp.auction_flags).includes("suspended"));
  const dDt = byCode.get("600001")!;
  assert.equal(Number(dDt.limit_down_flag), 1);
  assert.equal(Number(dDt.limit_up_flag), 0);

  // auction 网格（不填 0）
  const auction = await queryDb(ctx.db, "SELECT * FROM auction WHERE trade_date = DATE '2026-12-29' ORDER BY code");
  assert.equal(auction.length, 6);
  for (const r of auction) {
    assert.equal(r.open_auction_price, null);
    assert.ok(String(r.flags).includes("source_gap"));
  }
  const asc = auction.find((r) => r.code === "600002")!;
  assert.match(String(asc.flags), /suspended/);

  // pools：北交所剔除、ST保留、价格回填 + change_log
  const zt = await queryDb(ctx.db, "SELECT * FROM zt_pool WHERE date='20261229' ORDER BY 代码");
  assert.deepEqual(zt.map((r) => r.代码), ["000001", "000002"]);
  assert.equal(Number(zt[0]!.当日收盘), 11);
  assert.equal(Number(zt[0]!.当日涨跌幅), 10);
  assert.equal(zt[0]!.收盘校验, "ok");
  const dropped = await queryDb(ctx.db, "SELECT * FROM change_log WHERE table_name='zt_pool' AND date='20261229' AND 代码='920001' AND column_name='__row__'");
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0]!.new_value, "DROPPED_BJ");
  const priceFix = await queryDb(ctx.db, "SELECT * FROM change_log WHERE table_name='zt_pool' AND date='20261229' AND 代码='000001' AND column_name='最新价'");
  assert.equal(priceFix.length, 1);
  assert.equal(priceFix[0]!.old_value, "10.9");
  assert.equal(priceFix[0]!.new_value, "11");
  const zb = await queryDb(ctx.db, "SELECT * FROM zb_pool WHERE date='20261229'");
  assert.equal(zb.length, 1);
  assert.equal(Number(zb[0]!.收盘价), 24);
  const zbChgLog = await queryDb(ctx.db, "SELECT * FROM change_log WHERE table_name='zb_pool' AND date='20261229' AND 代码='300001' AND column_name='涨跌幅'");
  assert.equal(zbChgLog.length, 1);
  const dt = await queryDb(ctx.db, "SELECT * FROM dt_pool WHERE date='20261229'");
  assert.equal(dt.length, 1);
  assert.equal(dt[0]!.所属行业, "测试行业");
  assert.equal(dt[0]!.流通市值, null);
  assert.equal(Number(dt[0]!.是否ST), 0);

  // index monthly 10
  const idx = await queryDb(ctx.db, "SELECT * FROM index_daily WHERE trade_date = DATE '2026-12-29' ORDER BY code");
  assert.equal(idx.length, 10);
  const bjIdx = idx.find((r) => r.code === "899050")!;
  assert.equal(bjIdx.market, "BJ");
  assert.equal(bjIdx.source_id, "ths_kline");
  assert.ok(Number(bjIdx.pct_chg) > 0);

  // fund 2 adjustment
  const fund = await queryDb(ctx.db, "SELECT * FROM fund_daily WHERE trade_date = DATE '2026-12-29' ORDER BY adjustment");
  assert.equal(fund.length, 2);
  assert.deepEqual(fund.map((r) => r.adjustment), ["none", "qfq"]);
  assert.equal(Number(fund[0]!.close), 4.05);
  assert.equal(Number(fund[0]!.volume), 1200000);
  assert.equal(fund[0]!.status, "ok");

  // derived market_breadth（ex_st 排除 ST；incl 包含；停牌不计入 up/down/flat）
  const breadth = await queryDb(ctx.db, "SELECT * FROM market_breadth WHERE date = DATE '2026-12-29' ORDER BY caliber");
  assert.equal(breadth.length, 2);
  const ex = breadth.find((r) => r.caliber === "hs_a_ex_st")!;
  const incl = breadth.find((r) => r.caliber === "hs_a_incl_st")!;
  assert.equal(Number(ex.total), 4); // 000001/300001/688001/600001 (000002 ST 排除, 600002 停牌)
  assert.equal(Number(ex.up), 3); // 000001,300001,688001
  assert.equal(Number(ex.down), 1); // 600001
  assert.equal(Number(ex.suspended), 1);
  assert.equal(Number(incl.total), 5);
  assert.equal(Number(incl.suspended), 1);
  assert.ok(ex.up_ratio !== null && Number(ex.up_ratio) > 0 && Number(ex.up_ratio) < 1);
  assert.equal(Number(ex.limit_up), 2); // 000001 + 300001(20% 涨停)
  assert.equal(Number(ex.limit_down), 1);
  const appDaily = await queryDb(ctx.db, "SELECT * FROM app_daily_readings WHERE date = DATE '2026-12-29'");
  assert.equal(appDaily.length, 1);
  assert.ok(["ok", "partial"].includes(String(appDaily[0]!.status)));
  assert.notEqual(appDaily[0]!.limit_up, null); // 目标日有 zt_pool 数据
  const settled = await queryDb(ctx.db, "SELECT * FROM app_settled_pool WHERE date = DATE '2026-12-29'");
  assert.equal(settled.length, 1); // 昨日涨停 000001
  assert.equal(settled[0]!.code, "000001");
  assert.ok(settled[0]!.ret !== null);

  // lhb
  const ev = await queryDb(ctx.db, "SELECT * FROM lhb_events WHERE trade_date='2026-12-29'");
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.code, "000001");
  assert.equal(Number(ev[0]!.buy_seat_count), 1);
  assert.equal(Number(ev[0]!.sell_seat_count), 1);
  assert.ok(String(ev[0]!.event_key).length === 40);
  const seats = await queryDb(ctx.db, "SELECT * FROM lhb_seats WHERE trade_date='2026-12-29' ORDER BY side");
  assert.equal(seats.length, 2);
  const inst = await queryDb(ctx.db, "SELECT * FROM lhb_institution WHERE trade_date='2026-12-29'");
  assert.equal(inst.length, 1);
  const dim = await queryDb(ctx.db, "SELECT * FROM lhb_reason_dim");
  assert.equal(dim.length, 1);
  assert.match(String(dim[0]!.reason_norm), /涨幅/);

  // 完成水位：dataset_catalog.date_max + build_info 表级键；格式按表保留
  const cat = await queryDb(ctx.db, "SELECT table_name, rows, date_min, date_max FROM dataset_catalog ORDER BY table_name");
  const catBy = new Map<string, any>(cat.map((r) => [String(r.table_name), r]));
  assert.equal(catBy.get("zt_pool")!.date_max, "20261229", "池表目录日期保持紧凑格式");
  assert.ok(Number(catBy.get("zt_pool")!.rows) > 0);
  assert.equal(catBy.get("daily")!.date_max, "2026-12-29");
  const bi = await queryDb(ctx.db, "SELECT key, value FROM build_info ORDER BY key");
  const biMap = new Map<string, string>(bi.map((r) => [String(r.key), String(r.value)]));
  for (const t of ["daily", "auction", "zt_pool", "zb_pool", "dt_pool", "index_daily", "fund_daily", "market_breadth", "app_daily_readings", "app_settled_pool", "lhb_events", "lhb_seats", "lhb_institution"]) {
    assert.equal(biMap.get(`${t}_date_max`), "2026-12-29", `build_info ${t}_date_max`);
  }
  // 前一日数据不被修改
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-28'"))[0]!.n), 6);
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM zt_pool WHERE date='20261228'"))[0]!.n), 1);

  // 第二次运行（不加 --force）不产生新行/不改数据
  const snapshotTables = ["daily", "auction", "zt_pool", "zb_pool", "dt_pool", "index_daily", "fund_daily", "market_breadth", "app_daily_readings", "app_settled_pool", "lhb_events", "lhb_seats", "lhb_institution", "change_log", "ref_eastmoney_pool"];
  const snap1: Record<string, unknown> = {};
  for (const t of snapshotTables) {
    snap1[t] = await queryDb(ctx.db, `SELECT * FROM ${t} ORDER BY ALL`);
  }
  const second = await runUpdate(
    ctx,
    ["--date", TARGET, "--stages", MAIN_STAGES, "--fund-codes", "589998", "--now", "2026-12-29T17:35:00+08:00"],
  );
  assert.equal(second.res.status, 0, `${second.res.stderr}\n${second.res.stdout}`);
  assert.equal(second.summary!.backup.reused, true, "同日已有备份应复用");
  assert.equal(second.summary!.backup.created, false);
  const byStage2 = new Map<string, any>(second.summary!.results.map((r: any) => [String(r.stage), r]));
  assert.equal(byStage2.get("daily")?.status, "skipped");
  assert.equal(byStage2.get("pools")?.status, "skipped");
  assert.equal(byStage2.get("derived")?.status, "skipped");
  assert.equal(byStage2.get("lhb")?.status, "skipped");
  assert.deepEqual(
    (second.summary!.migration as any).existing_tables.sort(),
    ["app_daily_readings", "app_settled_pool", "fund_daily", "index_daily", "market_breadth", "ref_eastmoney_daily", "ref_eastmoney_pool"],
    "迁移幂等：第二次不再建表",
  );
  for (const t of snapshotTables) {
    assert.deepEqual(await queryDb(ctx.db, `SELECT * FROM ${t} ORDER BY ALL`), snap1[t], `${t} 重复运行应保持一致`);
  }
});

test("零行日：dt_pool 零跌停 + 无 LHB 仍写表级完成水位，并被 history_coverage 识别", async () => {
  const ctx = await setupDb([
    "INSERT INTO dt_pool (date, 代码, 名称, 市场) VALUES ('20261228', '600001', '主板测试E', '1')",
    "INSERT INTO lhb_events (trade_date, code, name, reason_raw, reason_norm, event_key) VALUES ('2026-12-28', '000001', '测试股份A', 'r', 'n', 'old-event')",
    "INSERT INTO lhb_seats (trade_date, code, seat_name, seat_key) VALUES ('2026-12-28', '000001', '机构专用', 'old-seat')",
    "INSERT INTO lhb_institution (trade_date, code, reason_raw) VALUES ('2026-12-28', '000001', 'r')",
  ]);
  writeFixtures(ctx.fx, {
    [`pools_${TARGET}`]: poolsFixture({ dtRows: [] }),
    [`lhb_${TARGET}`]: lhbFixture(true),
  });
  const run = await runUpdate(
    ctx,
    ["--date", TARGET, "--stages", "calendar,daily,auction,pools,derived,lhb", "--now", "2026-12-30T10:00:00+08:00"],
  );
  assert.equal(run.res.status, 0, `${run.res.stderr}\n${run.res.stdout}`);
  const dt = await queryDb(ctx.db, "SELECT COUNT(*) n FROM dt_pool WHERE date='20261229'");
  assert.equal(Number(dt[0]!.n), 0, "零跌停日不写零行");
  for (const t of ["lhb_events", "lhb_seats", "lhb_institution"]) {
    assert.equal(Number((await queryDb(ctx.db, `SELECT COUNT(*) n FROM ${t} WHERE trade_date='2026-12-29'`))[0]!.n), 0);
  }
  const lhbResult = run.summary!.results.find((r: any) => r.stage === "lhb");
  assert.equal(lhbResult.status, "ok");
  assert.equal(lhbResult.details.zero_row_confirmed, true);
  // build_info 表级水位
  const bi = await queryDb(ctx.db, "SELECT key, value FROM build_info");
  const biMap = new Map<string, string>(bi.map((r) => [String(r.key), String(r.value)]));
  for (const t of ["dt_pool", "lhb_events", "lhb_seats", "lhb_institution"]) {
    assert.equal(biMap.get(`${t}_date_max`), "2026-12-29", `${t} 零行日完成水位`);
  }
  // history_coverage 识别
  await resetHistoryDuckDb();
  process.env[HISTORY_DB_ENV] = ctx.db;
  clearHistoryCoverageCaches();
  for (const t of ["dt_pool", "lhb_events", "lhb_seats", "lhb_institution"] as const) {
    const cov = await loadEffectiveTableCoverage(t);
    assert.equal(cov.declaredMax, "2026-12-29", `${t} declaredMax`);
    assert.equal(effectiveCoverageCovers(cov, "2026-12-29"), true, `${t} 覆盖零行日`);
    assert.equal(effectiveCoverageCovers(cov, "2026-12-30"), false);
  }
});

test("LHB 未公布：17:05–18:30 空结果 not_ready 不写零/不标完成；随后有数据可写入", async () => {
  const ctx = await setupDb();
  writeFixtures(ctx.fx);
  // 先写空夹具，17:10 运行 -> not_ready
  fs.writeFileSync(path.join(ctx.fx, `lhb_${TARGET}.json`), JSON.stringify(lhbFixture(true), null, 1));
  const nr = await runUpdate(
    ctx,
    ["--date", TARGET, "--stages", "calendar,lhb", "--now", "2026-12-29T17:10:00+08:00"],
  );
  assert.equal(nr.res.status, 3, `${nr.res.stderr}\n${nr.res.stdout}`);
  const lhbNr = nr.summary!.results.find((r: any) => r.stage === "lhb");
  assert.equal(lhbNr.status, "not_ready");
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM lhb_events WHERE trade_date='2026-12-29'"))[0]!.n), 0);
  const bi0 = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(bi0.get("lhb_events_date_max") ?? null, null, "未就绪不得标完成");

  // 18:30 后仍未公布 -> 日终确认空，标记完成
  writeFixtures(ctx.fx, { [`lhb_${TARGET}`]: lhbFixture(true) });
  const zr = await runUpdate(
    ctx,
    ["--date", TARGET, "--stages", "lhb", "--now", "2026-12-29T18:45:00+08:00"],
  );
  assert.equal(zr.res.status, 0, `${zr.res.stderr}\n${zr.res.stdout}`);
  const bi1 = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(bi1.get("lhb_events_date_max"), "2026-12-29");

  // 独立库：17:30 有数据 -> 写入 + marker
  const ctx2 = await setupDb();
  writeFixtures(ctx2.fx);
  const ok = await runUpdate(
    ctx2,
    ["--date", TARGET, "--stages", "calendar,lhb", "--now", "2026-12-29T17:30:00+08:00"],
  );
  assert.equal(ok.res.status, 0, `${ok.res.stderr}\n${ok.res.stdout}`);
  assert.equal(Number((await queryDb(ctx2.db, "SELECT COUNT(*) n FROM lhb_events WHERE trade_date='2026-12-29'"))[0]!.n), 1);
  const bi2 = new Map<string, string>((await queryDb(ctx2.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(bi2.get("lhb_events_date_max"), "2026-12-29");
});

test("失败语义：取数失败/分页不完整保留旧数据且不标完成；坏 schema 失败清晰", async () => {
  const ctx = await setupDb();
  // 先成功运行 daily + pools
  const ok = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar,daily,pools", "--now", "2026-12-29T16:10:00+08:00"]);
  assert.equal(ok.res.status, 0, `${ok.res.stderr}\n${ok.res.stdout}`);
  const dailyBefore = await queryDb(ctx.db, "SELECT * FROM daily WHERE trade_date = DATE '2026-12-29' ORDER BY code");
  const ztBefore = await queryDb(ctx.db, "SELECT * FROM zt_pool WHERE date='20261229' ORDER BY 代码");
  const biBefore = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));

  // 失败夹具：daily 失败 + pools 分页未完成，强制再跑
  writeFixtures(ctx.fx, {
    [`daily_${TARGET}`]: { ok: false, status: "failed", error: "baostock 模拟失败" },
    [`pools_${TARGET}`]: poolsFixture({ complete: false }),
  });
  const fail = await runUpdate(
    ctx,
    ["--date", TARGET, "--stages", "calendar,daily,pools", "--force", "--now", "2026-12-29T16:20:00+08:00"],
  );
  assert.equal(fail.res.status, 3, `${fail.res.stderr}\n${fail.res.stdout}`);
  const byStage = new Map<string, any>(fail.summary!.results.map((r: any) => [String(r.stage), r]));
  assert.equal(byStage.get("daily").status, "failed");
  assert.equal(byStage.get("pools").status, "failed");
  assert.deepEqual(await queryDb(ctx.db, "SELECT * FROM daily WHERE trade_date = DATE '2026-12-29' ORDER BY code"), dailyBefore);
  assert.deepEqual(await queryDb(ctx.db, "SELECT * FROM zt_pool WHERE date='20261229' ORDER BY 代码"), ztBefore);
  const biAfter = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(biAfter.get("daily_date_max"), biBefore.get("daily_date_max"));
  assert.equal(biAfter.get("zt_pool_date_max"), biBefore.get("zt_pool_date_max"));

  // 坏 schema：缺列
  const badDir = tempDir("vra-daily-bad-");
  const badDb = path.join(badDir, "bad.db");
  await createDb(badDb, ["CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER)", "CREATE TABLE daily(code VARCHAR, trade_date DATE)"]);
  const bad = runCli(["--db", badDb, "--date", TARGET, "--fetch-fixture-dir", ctx.fx, "--work-dir", path.join(badDir, "work")]);
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stderr, /schema_error|缺少/);
  assert.equal(fs.existsSync(`${badDb}.maintenance.lock`), false, "失败也要释放维护锁");

  // 缺表：pools 阶段需要 zt_pool/zb_pool/dt_pool
  const missDir = tempDir("vra-daily-miss-");
  const missDb = path.join(missDir, "miss.db");
  await createDb(missDb, [
    ...schemaStatements(),
    "DROP TABLE zt_pool", "DROP TABLE zb_pool", "DROP TABLE dt_pool",
  ]);
  const miss = runCli(["--db", missDb, "--date", TARGET, "--stages", "pools", "--fetch-fixture-dir", ctx.fx, "--work-dir", path.join(missDir, "work")]);
  assert.equal(miss.status, 1, miss.stderr);
  assert.match(miss.stderr, /缺少必要表/);
  assert.equal(fs.existsSync(`${missDb}.maintenance.lock`), false);
});

test("ref 参考层：写入 ref_eastmoney_pool 但不改主表、不写主表完成水位；仍报告东财日K缺口", async () => {
  const ctx = await setupDb();
  const res = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar,ref", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(res.res.status, 0, `${res.res.stderr}\n${res.res.stdout}`);
  const ref = res.summary!.results.find((r: any) => r.stage === "ref");
  assert.equal(ref.status, "ok", "ref 池成功后应为 ok，daily 参考端点缺失只记 gap");
  const rows = await queryDb(ctx.db, "SELECT * FROM ref_eastmoney_pool WHERE trade_date = DATE '2026-12-29' ORDER BY pool_type, code");
  assert.equal(rows.length, 3); // zt 2(含北交所) + zb 0 + dt 1
  assert.ok(rows.some((r) => r.code === "920001"), "参考层保留北交所原始快照");
  assert.ok(rows.every((r) => r.source_id === "eastmoney" && r.raw_json && r.batch_id && r.endpoint));
  for (const t of ["zt_pool", "zb_pool", "dt_pool"]) {
    assert.equal(Number((await queryDb(ctx.db, `SELECT COUNT(*) n FROM ${t} WHERE date='20261229'`))[0]!.n), 0, `${t} 主表不得被 ref 触碰`);
  }
  const bi = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(bi.get("zt_pool_date_max") ?? null, null);
  assert.ok(ref.gaps.some((g: any) => g.code === "ref_eastmoney_daily_endpoint_not_registered"));
  const refCat = await queryDb(ctx.db, "SELECT rows, date_min, date_max FROM dataset_catalog WHERE table_name='ref_eastmoney_pool'");
  assert.equal(Number(refCat[0]!.rows), 3);
  assert.equal(refCat[0]!.date_max, "2026-12-29");
});

test("fund 无配置跳过并记缺口；非交易日跳过；--start/--end 窗口与阶段选择", async () => {
  const ctx = await setupDb();
  const noFund = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar,fund", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(noFund.res.status, 0, `${noFund.res.stderr}\n${noFund.res.stdout}`);
  const f = noFund.summary!.results.find((r: any) => r.stage === "fund");
  assert.equal(f.status, "skipped");
  assert.equal(f.skip_reason, "fund_codes_not_configured");
  assert.ok(f.gaps.some((g: any) => g.code === "fund_codes_not_configured"));
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM fund_daily"))[0]!.n), 0);
  const notes = await queryDb(ctx.db, "SELECT * FROM data_notes WHERE section='daily_update'");
  assert.ok(notes.length >= 1, "缺口写入 data_notes");

  // 非交易日（2026-12-26 周六）安全跳过，不产出数据
  const nonTradingDir = tempDir("vra-daily-nontrading-");
  const nonTradingDb = path.join(nonTradingDir, "astock.db");
  await createDb(nonTradingDb, [...schemaStatements(), ...seedStatements()]);
  const fx = path.join(nonTradingDir, "fixtures");
  writeFixtures(fx);
  const non = await runUpdate({ db: nonTradingDb, fx, work: path.join(nonTradingDir, "work") },
    ["--date", "2026-12-26", "--stages", "calendar,daily,derived", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(non.res.status, 0, `${non.res.stderr}\n${non.res.stdout}`);
  assert.deepEqual(non.summary!.dates, []);
  assert.deepEqual(non.summary!.non_trading_dates, ["2026-12-26"]);
  assert.equal(Number((await queryDb(nonTradingDb, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-26'"))[0]!.n), 0);
  const skippedStages = non.summary!.results.filter((r: any) => r.skip_reason === "non_trading_day");
  assert.ok(skippedStages.length >= 2);

  // --start/--end 窗口（12-27 周日非交易日跳过；12-28/12-29 交易日处理）
  const win = await runUpdate(ctx, [
    "--start", "2026-12-27", "--end", "2026-12-29", "--stages", "calendar,daily,auction",
    "--now", "2026-12-29T16:30:00+08:00",
  ]);
  assert.equal(win.res.status, 0, `${win.res.stderr}\n${win.res.stdout}`);
  assert.ok(win.summary!.dates.includes(TARGET));
  assert.equal(win.summary!.dates.includes("2026-12-27"), false);
  assert.ok(win.summary!.non_trading_dates.includes("2026-12-27"));
  const fundNoteAfterWin = await queryDb(ctx.db, "SELECT item FROM data_notes WHERE section='daily_update' AND item LIKE '% fund 更新缺口'");
  assert.ok(fundNoteAfterWin.length >= 1, "其他阶段运行后的清理不得误删 fund 阶段缺口备注");
});

test("--start/--end 批量：处理窗口内所有交易日（12-28 已有行跳过 + 12-29 写入）", async () => {
  const ctx = await setupDb();
  // 让 12-28 的 daily 缺失，观察窗口补齐
  await execDb(ctx.db, "DELETE FROM daily WHERE trade_date = DATE '2026-12-28'");
  writeFixtures(ctx.fx);
  fs.writeFileSync(path.join(ctx.fx, "daily_2026-12-28.json"), JSON.stringify(dailyFixture("2026-12-28"), null, 1));
  const win = await runUpdate(ctx, [
    "--start", "2026-12-28", "--end", "2026-12-29", "--stages", "calendar,daily,auction",
    "--now", "2026-12-29T16:40:00+08:00",
  ]);
  assert.equal(win.res.status, 0, `${win.res.stderr}\n${win.res.stdout}`);
  assert.deepEqual(win.summary!.dates, ["2026-12-28", "2026-12-29"]);
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-28'"))[0]!.n), 6);
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-29'"))[0]!.n), 6);
});

test("派生表不写假 0：涨停池缺失时 app_daily_readings 为 partial/NULL 而非 0；auction 不覆盖已有有效竞价", async () => {
  const ctx = await setupDb();
  // 目标日 daily 已有，但三池为空（未完成 pools 阶段）-> derived 仍可基于空池计算 partial
  // 先只跑 calendar,daily
  const d = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar,daily", "--now", "2026-12-29T16:10:00+08:00"]);
  assert.equal(d.res.status, 0, `${d.res.stderr}\n${d.res.stdout}`);
  // 在 auction 预置一行有效竞价，auction 阶段不得覆盖
  await execDb(ctx.db, `INSERT INTO auction (code, market, trade_date, open_auction_price, source_id) VALUES ('000001', 'SZ', DATE '${TARGET}', 10.5, 'manual')`);
  const a = await runUpdate(ctx, ["--date", TARGET, "--stages", "auction", "--now", "2026-12-29T16:11:00+08:00"]);
  assert.equal(a.res.status, 0, `${a.res.stderr}\n${a.res.stdout}`);
  const preserved = await queryDb(ctx.db, "SELECT * FROM auction WHERE trade_date = DATE '2026-12-29' AND code='000001'");
  assert.equal(Number(preserved[0]!.open_auction_price), 10.5);
  assert.equal(preserved[0]!.source_id, "manual");
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM auction WHERE trade_date = DATE '2026-12-29'"))[0]!.n), 6);

  // derived 在没有目标日三池数据时：app_daily_readings status=partial 且 limit_up 不伪造为 0
  const der = await runUpdate(ctx, ["--date", TARGET, "--stages", "derived", "--now", "2026-12-29T16:12:00+08:00"]);
  assert.equal(der.res.status, 3, `${der.res.stderr}\n${der.res.stdout}`);
  const derStage = der.summary!.results.find((r: any) => r.stage === "derived");
  assert.equal(derStage.status, "partial");
  assert.ok(derStage.gaps.some((g: any) => g.code === "pools_not_covered_for_date"));
  const app = await queryDb(ctx.db, "SELECT * FROM app_daily_readings WHERE date = DATE '2026-12-29'");
  assert.equal(app.length, 1);
  assert.equal(app[0]!.status, "partial");
  assert.equal(app[0]!.limit_up, null, "缺失涨停池不能写假 0");
  const biPartial = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(biPartial.get("app_daily_readings_date_max") ?? null, null, "partial 不得标 app_daily 完成");
  assert.equal(biPartial.get("app_settled_pool_date_max") ?? null, null, "partial 不得标 app_settled 完成");
  // market_breadth 仍由 daily 正确派生（2 个口径）
  const breadth2 = await queryDb(ctx.db, "SELECT * FROM market_breadth WHERE date = DATE '2026-12-29'");
  assert.equal(breadth2.length, 2);
});

test("重跑 --force 幂等：整日替换不产生重复行，change_log 不重复追加", async () => {
  const ctx = await setupDb();
  const args = ["--date", TARGET, "--stages", "calendar,daily,auction,pools,derived,lhb", "--now", "2026-12-29T17:30:00+08:00"];
  const r1 = await runUpdate(ctx, args);
  assert.equal(r1.res.status, 0, `${r1.res.stderr}\n${r1.res.stdout}`);
  const counts1 = {
    daily: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-29'"))[0]!.n),
    zt: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM zt_pool WHERE date='20261229'"))[0]!.n),
    log: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM change_log WHERE date='20261229'"))[0]!.n),
    lhb: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM lhb_events WHERE trade_date='2026-12-29'"))[0]!.n),
    app: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM app_daily_readings WHERE date = DATE '2026-12-29'"))[0]!.n),
  };
  const r2 = await runUpdate(ctx, [...args, "--force"]);
  assert.equal(r2.res.status, 0, `${r2.res.stderr}\n${r2.res.stdout}`);
  const counts2 = {
    daily: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-29'"))[0]!.n),
    zt: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM zt_pool WHERE date='20261229'"))[0]!.n),
    log: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM change_log WHERE date='20261229'"))[0]!.n),
    lhb: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM lhb_events WHERE trade_date='2026-12-29'"))[0]!.n),
    app: Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM app_daily_readings WHERE date = DATE '2026-12-29'"))[0]!.n),
  };
  assert.deepEqual(counts2, counts1);
});


test("默认日期推断（本地日历+北京 15:05）、活动维护锁拒绝写入(exit 2)", async () => {
  const ctx = await setupDb();
  // 把 2026-12-29 加入日历，模拟当天；15:06 默认取当天，14:00 默认取上一交易日
  await execDb(ctx.db, "INSERT INTO trading_calendar VALUES (DATE '2026-12-29', 8, 'baostock')");
  const afterClose = await runUpdate(ctx, ["--dry-run", "--stages", "daily", "--now", "2026-12-29T15:06:00+08:00"]);
  assert.equal(afterClose.res.status, 0, afterClose.res.stderr);
  assert.deepEqual(afterClose.summary!.dates, ["2026-12-29"]);
  const beforeClose = await runUpdate(ctx, ["--dry-run", "--stages", "daily", "--now", "2026-12-29T14:00:00+08:00"]);
  assert.equal(beforeClose.res.status, 0, beforeClose.res.stderr);
  assert.deepEqual(beforeClose.summary!.dates, ["2026-12-28"]);

  // 活动维护锁：非 dry-run 拒绝写入，退出码 2，不动数据库
  const hash = sha256(ctx.db);
  const lockPath = `${ctx.db}.maintenance.lock`;
  fs.writeFileSync(lockPath, JSON.stringify({
    version: 1, pid: 1, host: "test", purpose: "other maintenance",
    started_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    token: "other", db_path: ctx.db,
  }), { mode: 0o600 });
  const locked = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar", "--now", "2026-12-29T16:00:00+08:00"]);
  assert.equal(locked.res.status, 2, `${locked.res.stderr}\n${locked.res.stdout}`);
  assert.match(locked.res.stderr, /维护锁已被占用/);
  assert.equal(sha256(ctx.db), hash, "锁被占用不写库");
  assert.equal(fs.existsSync(lockPath), true, "不动别人的锁");
  fs.unlinkSync(lockPath);
});

test("默认阶段与 --no-backup：默认核心阶段不含 lhb、ref ok 时 exit 0、显式跳过备份", async () => {
  const ctx = await setupDb();
  const res = await runUpdate(ctx, [
    "--date", TARGET, "--no-backup", "--now", "2026-12-29T17:30:00+08:00",
  ]);
  assert.equal(res.res.status, 0, `${res.res.stderr}\n${res.res.stdout}`);
  assert.deepEqual(res.summary!.stages_requested, [
    "calendar", "daily", "auction", "pools", "index", "fund", "derived", "minute", "ref",
  ]);
  assert.equal(res.summary!.backup.skipped, true);
  assert.equal(fs.existsSync(`${ctx.db}.bak-20261229`), false, "--no-backup 不创建备份");
  const byStage = new Map<string, any>(res.summary!.results.map((r: any) => [String(r.stage), r]));
  assert.equal(byStage.get("ref")?.status, "ok");
  assert.equal(byStage.get("fund")?.status, "skipped");
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM lhb_events WHERE trade_date='2026-12-29'"))[0]!.n), 0, "默认不跑 lhb");
  assert.ok(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM ref_eastmoney_pool WHERE trade_date = DATE '2026-12-29'"))[0]!.n) > 0);
});

test("默认日期推断推进：日历止于前一日时先更新日历并推进到今天；15:05 前回落到上一交易日", async () => {
  const ctx = await setupDb();
  writeFixtures(ctx.fx);
  const res = await runUpdate(ctx, [
    "--stages", "calendar,daily", "--now", "2026-12-29T17:00:00+08:00",
  ]);
  assert.equal(res.res.status, 0, `${res.res.stderr}\n${res.res.stdout}`);
  assert.deepEqual(res.summary!.dates, [TARGET], "日历更新后默认目标应推进到今天");
  assert.ok(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM trading_calendar WHERE trade_date = DATE '2026-12-29'"))[0]!.n) === 1);
  assert.equal(Number((await queryDb(ctx.db, "SELECT COUNT(*) n FROM daily WHERE trade_date = DATE '2026-12-29'"))[0]!.n), 6);

  const ctx2 = await setupDb();
  writeFixtures(ctx2.fx);
  const res2 = await runUpdate(ctx2, [
    "--stages", "calendar,daily", "--now", "2026-12-29T14:00:00+08:00",
  ]);
  assert.equal(res2.res.status, 0, `${res2.res.stderr}\n${res2.res.stdout}`);
  assert.deepEqual(res2.summary!.dates, ["2026-12-28"], "15:05 前默认取上一交易日");
  assert.equal(Number((await queryDb(ctx2.db, "SELECT COUNT(*) n FROM trading_calendar WHERE trade_date = DATE '2026-12-29'"))[0]!.n), 1, "仍应更新日历到今天");
});

test("derived：zb_pool 零行 + 完成水位按合法空集计算并标完成", async () => {
  const ctx = await setupDb([
    "INSERT INTO zb_pool (date, 代码, 名称, 市场) VALUES ('20261228', '300001', '创业测试C', '0')",
  ]);
  writeFixtures(ctx.fx, {
    [`pools_${TARGET}`]: poolsFixture({ zbRows: [] }),
  });
  const res = await runUpdate(ctx, [
    "--date", TARGET, "--stages", "calendar,daily,auction,pools,derived", "--now", "2026-12-29T17:00:00+08:00",
  ]);
  assert.equal(res.res.status, 0, `${res.res.stderr}\n${res.res.stdout}`);
  const byStage = new Map<string, any>(res.summary!.results.map((r: any) => [String(r.stage), r]));
  assert.equal(byStage.get("derived")?.status, "ok", JSON.stringify(byStage.get("derived")));
  const zb = await queryDb(ctx.db, "SELECT COUNT(*) n FROM zb_pool WHERE date='20261229'");
  assert.equal(Number(zb[0]!.n), 0, "零行炸板池不写行");
  const app = await queryDb(ctx.db, "SELECT * FROM app_daily_readings WHERE date = DATE '2026-12-29'");
  assert.equal(app.length, 1);
  assert.equal(app[0]!.status, "ok");
  assert.equal(Number(app[0]!.limit_up), 1);
  assert.equal(Number(app[0]!.broken_rate), 0, "零行炸板池按合法空集算 broken_rate=0");
  assert.equal(app[0]!.zb_source, "zb_pool(通达信)");
  const bi = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  for (const t of ["market_breadth", "app_daily_readings", "app_settled_pool"]) {
    assert.equal(bi.get(`${t}_date_max`), "2026-12-29", `${t} 完成水位`);
  }
});

test("derived fallback：预计算未覆盖目标日时不覆盖已有有效 app_daily_readings、不标 app_settled_pool 完成", async () => {
  const ctx = await setupDb();
  const calRun = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(calRun.res.status, 0, calRun.res.stderr);
  await execDb(ctx.db, `DELETE FROM trading_calendar WHERE trade_date = DATE '${TARGET}'`);
  await execDb(ctx.db, `INSERT INTO daily (code, market, trade_date, is_st, is_suspended, pct_chg, limit_up_flag, limit_down_flag) VALUES ('000001', 'SZ', DATE '${TARGET}', 0, 0, 1.0, 0, 0)`);
  await execDb(ctx.db, `INSERT INTO app_daily_readings (date, prev_date, limit_up, highest_board, broken_rate, money_effect_median, loss_deep5_count, money_effect_sample, promotion_base, promotion_promoted, promotion_1to2, zt_source, zb_source, source_date, computed_at, status, note) VALUES (DATE '${TARGET}', DATE '2026-12-28', 999, 5, 0.1, 2.5, 0, 1, 1, 1, 0.5, '通达信', 'zb_pool(通达信)', DATE '${TARGET}', '2026-12-29T16:00:00+08:00', 'ok', 'preexisting')`);
  const handle = await openSchemaDb(ctx.db);
  try {
    const res = await stageDerived({
      conn: handle.conn,
      opts: { date: TARGET } as any,
      fetcher: null,
      date: TARGET,
      nowIso: "2026-12-29T16:40:00+08:00",
      batchId: "fallback-test",
      force: false,
      dryRun: false,
      dirty: { daily: false, pools: false },
      dependencyFailures: {},
    });
    assert.equal(res.status, "partial");
    assert.ok(res.gaps.some((g) => g.code === "pools_not_covered_for_date"));
    const app = await handle.conn.query("SELECT status, limit_up, note FROM app_daily_readings WHERE date = CAST(? AS DATE)", [TARGET]);
    assert.equal(app.length, 1);
    assert.equal(app[0]!.status, "ok", "已有有效派生行必须保留");
    assert.equal(Number(app[0]!.limit_up), 999);
    assert.equal(app[0]!.note, "preexisting");
    const breadth = await handle.conn.query("SELECT * FROM market_breadth WHERE date = CAST(? AS DATE)", [TARGET]);
    assert.equal(breadth.length, 2);
    const bi = await handle.conn.query("SELECT key, value FROM build_info");
    const biMap = new Map<string, string>(bi.map((r) => [String(r.key), String(r.value)]));
    assert.equal(biMap.get("app_settled_pool_date_max") ?? null, null, "未实际计算不得标 app_settled_pool 完成");
    assert.equal(biMap.get("app_daily_readings_date_max") ?? null, null);
    assert.equal(biMap.get("market_breadth_date_max"), TARGET);
  } finally {
    handle.close();
  }
});

test("dataset_catalog 刷新：零行 app_settled_pool 的 date_max 不被回退到 NULL", async () => {
  const ctx = await setupDb([
    "INSERT INTO build_info VALUES ('app_settled_pool_date_max', '2026-12-29')",
    "INSERT INTO build_info VALUES ('ref_eastmoney_pool_date_max', '2026-12-29')",
    "INSERT INTO build_info VALUES ('change_log_date_max', '2026-12-29')",
  ]);
  const res = await runUpdate(ctx, [
    "--date", TARGET, "--stages", "calendar", "--now", "2026-12-29T16:30:00+08:00",
  ]);
  assert.equal(res.res.status, 0, `${res.res.stderr}\n${res.res.stdout}`);
  const cat = await queryDb(ctx.db, "SELECT rows, date_max FROM dataset_catalog WHERE table_name='app_settled_pool'");
  assert.equal(cat.length, 1);
  assert.equal(Number(cat[0]!.rows), 0);
  assert.equal(cat[0]!.date_max, "2026-12-29", "有表级完成水位时 catalog.date_max 取 max(实际, 水位)");
  const refCat = await queryDb(ctx.db, "SELECT rows, date_max FROM dataset_catalog WHERE table_name='ref_eastmoney_pool'");
  assert.equal(refCat[0]!.date_max, null, "ref_* 普通表按实际行 MAX(0行=NULL)，不被 build_info 键拖住");
  const logCat = await queryDb(ctx.db, "SELECT rows, date_max FROM dataset_catalog WHERE table_name='change_log'");
  assert.equal(logCat[0]!.date_max, null, "change_log 同样按实际行 MAX");
});

test("ref 按 pool_type 补齐缺失池：部分成功后再运行只补缺失类型、不覆盖已有池", async () => {
  const ctx = await setupDb();
  const base = refFixture() as any;
  const first = JSON.parse(JSON.stringify(base));
  delete first.pools.zb;
  first.status = "partial";
  first.errors = [{ pool: "zb", error: "simulated zb failure" }];
  fs.writeFileSync(path.join(ctx.fx, `ref_${TARGET}.json`), JSON.stringify(first, null, 1));
  const r1 = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar,ref", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(r1.res.status, 3, `${r1.res.stderr}\n${r1.res.stdout}`);
  const ref1 = r1.summary!.results.find((r: any) => r.stage === "ref");
  assert.equal(ref1.status, "partial");
  assert.deepEqual(ref1.details.target_types, ["zt", "zb", "dt"]);
  const ztBefore = await queryDb(ctx.db, "SELECT * FROM ref_eastmoney_pool WHERE trade_date = DATE '2026-12-29' AND pool_type='zt' ORDER BY code");

  const second = JSON.parse(JSON.stringify(base));
  second.pools.zt.rows = second.pools.zt.rows.map((x: any) => ({ ...x, price: 99 }));
  second.pools.zb.rows = [{
    code: "300001", name: "创业测试C", price: 24, pct: 20, amount: 1000000, float_cap: 100000000,
    turnover: 3.3, limit_days: null, first_seal: "100000", last_seal: "143000", break_times: 3,
    industry: "测试行业", zt_stat: "", _raw: "fixture://ref/zb/300001",
  }];
  fs.writeFileSync(path.join(ctx.fx, `ref_${TARGET}.json`), JSON.stringify(second, null, 1));
  const r2 = await runUpdate(ctx, ["--date", TARGET, "--stages", "ref", "--now", "2026-12-29T16:35:00+08:00"]);
  assert.equal(r2.res.status, 0, `${r2.res.stderr}\n${r2.res.stdout}`);
  const ref2 = r2.summary!.results.find((r: any) => r.stage === "ref");
  assert.equal(ref2.status, "ok");
  assert.deepEqual(ref2.details.target_types, ["zb"], "只补缺失的 zb 池");
  const ztAfter = await queryDb(ctx.db, "SELECT * FROM ref_eastmoney_pool WHERE trade_date = DATE '2026-12-29' AND pool_type='zt' ORDER BY code");
  assert.deepEqual(ztAfter, ztBefore, "已有 zt 池不被覆盖");
  const zb = await queryDb(ctx.db, "SELECT * FROM ref_eastmoney_pool WHERE trade_date = DATE '2026-12-29' AND pool_type='zb'");
  assert.equal(zb.length, 1);
  assert.equal(zb[0]!.code, "300001");
});

test("fund 隐私：失败夹具/异常/摘要/data_notes 不泄露基金代码", async () => {
  const ctx = await setupDb();
  fs.writeFileSync(path.join(ctx.fx, `fund_${TARGET}.json`), JSON.stringify({
    ok: false, status: "failed", error: "boom for 589998 key=secret",
  }, null, 1));
  const res = await runUpdate(ctx, [
    "--date", TARGET, "--stages", "fund", "--fund-codes", "589998", "--now", "2026-12-29T16:30:00+08:00",
  ]);
  assert.equal(res.res.status, 3, `${res.res.stderr}\n${res.res.stdout}`);
  const fundStage = res.summary!.results.find((r: any) => r.stage === "fund");
  assert.equal(fundStage.status, "failed");
  const summaryText = JSON.stringify(res.summary);
  assert.equal(summaryText.includes("589998"), false, "摘要不得含基金代码");
  assert.equal(summaryText.includes("secret"), false, "摘要不得含异常键值/原始错误");
  const notes = await queryDb(ctx.db, "SELECT note FROM data_notes WHERE section='daily_update'");
  assert.ok(notes.length >= 1);
  for (const n of notes) {
    assert.equal(String(n.note).includes("589998"), false, "data_notes 不得含基金代码");
    assert.equal(String(n.note).includes("secret"), false);
  }
});

test("维护锁：心跳续租、活动锁拒绝、过期锁原子回收且旧 handle 不删新锁", async () => {
  const dir = tempDir("vra-daily-lock-");
  const db = path.join(dir, "astock.db");
  fs.writeFileSync(db, "dummy");
  const lockPath = `${db}.maintenance.lock`;
  const h1 = acquireMaintenanceLock(db, { ttlMinutes: 1, purpose: "t1" });
  assert.equal(fs.existsSync(lockPath), true);
  const s1 = readLock(lockPath);
  assert.equal(s1.active, true);
  assert.throws(() => acquireMaintenanceLock(db, { ttlMinutes: 1 }), LockHeldError);
  const exp1 = String(readLock(lockPath).info?.expires_at ?? "");
  assert.equal(h1.renew(), true);
  const exp2 = String(readLock(lockPath).info?.expires_at ?? "");
  assert.ok(Date.parse(exp2) >= Date.parse(exp1), "renew 应延长 expires_at");
  // 模拟过期锁（旧 token）
  const expired = { ...(readLock(lockPath).info as any), token: "old-token", expires_at: new Date(Date.now() - 5000).toISOString() };
  fs.writeFileSync(lockPath, JSON.stringify(expired), { mode: 0o600 });
  assert.equal(h1.renew(), false, "token 不匹配时 renew 必须失败(调用方据此中止任务)");
  const h2 = acquireMaintenanceLock(db, { ttlMinutes: 1, purpose: "t2" });
  assert.notEqual(h2.token, "old-token");
  assert.equal(readLock(lockPath).info?.token, h2.token);
  h1.release();
  assert.equal(readLock(lockPath).exists, true, "旧 handle 释放不得删除新锁");
  assert.equal(readLock(lockPath).info?.token, h2.token);
  h2.release();
  assert.equal(readLock(lockPath).exists, false);
});

test("Python 取数 helper 离线单测：空记录续跑/新股 basic/主源缺目标日备源", () => {
  const py = fs.existsSync(path.join(REPO, ".venv", "bin", "python"))
    ? path.join(REPO, ".venv", "bin", "python")
    : "python3";
  const script = path.join(REPO, "scripts", "astock", "tests", "test_daily_update_fetch.py");
  const res = spawnSync(py, [script], { cwd: REPO, encoding: "utf8", timeout: 120_000 });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /OK/);
});


test("derived 覆盖不足（日历含目标日）不删已有有效 app 行、不标完成、status partial", async () => {
  const ctx = await setupDb();
  const cal = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(cal.res.status, 0, cal.res.stderr);
  await execDb(ctx.db, `INSERT INTO daily (code, market, trade_date, is_st, is_suspended, pct_chg, limit_up_flag, limit_down_flag) VALUES ('000001', 'SZ', DATE '${TARGET}', 0, 0, 1.0, 0, 0)`);
  await execDb(ctx.db, `INSERT INTO app_daily_readings (date, prev_date, limit_up, highest_board, broken_rate, money_effect_median, loss_deep5_count, money_effect_sample, promotion_base, promotion_promoted, promotion_1to2, zt_source, zb_source, source_date, computed_at, status, note) VALUES (DATE '${TARGET}', DATE '2026-12-28', 888, 4, 0.2, 1.5, 1, 3, 1, 1, 1.0, '通达信', 'zb_pool(通达信)', DATE '${TARGET}', '2026-12-29T16:00:00+08:00', 'ok', 'old-ok')`);
  await execDb(ctx.db, `INSERT INTO app_settled_pool (date, prev_date, code, name, ret, prev_boards, seal_time, sector, limit_up) VALUES (DATE '${TARGET}', DATE '2026-12-28', '000001', '测试股份A', 9.9, 1, '093000', '', FALSE)`);
  const res = await runUpdate(ctx, ["--date", TARGET, "--stages", "derived", "--now", "2026-12-29T16:35:00+08:00"]);
  assert.equal(res.res.status, 3, `${res.res.stderr}\n${res.res.stdout}`);
  const st = res.summary!.results.find((r: any) => r.stage === "derived");
  assert.equal(st.status, "partial");
  assert.ok(st.gaps.some((g: any) => g.code === "pools_not_covered_for_date"));
  const app = await queryDb(ctx.db, "SELECT status, limit_up, note FROM app_daily_readings WHERE date = DATE '2026-12-29'");
  assert.equal(app.length, 1);
  assert.equal(app[0]!.status, "ok", "已有有效 app_daily_readings 必须保留");
  assert.equal(Number(app[0]!.limit_up), 888);
  assert.equal(app[0]!.note, "old-ok");
  const settled = await queryDb(ctx.db, "SELECT code, ret FROM app_settled_pool WHERE date = DATE '2026-12-29'");
  assert.equal(settled.length, 1);
  assert.equal(Number(settled[0]!.ret), 9.9);
  const bi = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(bi.get("app_daily_readings_date_max") ?? null, null);
  assert.equal(bi.get("app_settled_pool_date_max") ?? null, null);
  assert.equal(bi.get("market_breadth_date_max"), "2026-12-29");
});

test("derived 覆盖充分但新结果 partial 时不替换旧 ok app 行、不标完成", async () => {
  const ctx = await setupDb([
    "INSERT INTO zb_pool (date, 代码, 名称, 市场) VALUES ('20261228', '300001', '创业测试C', '0')",
  ]);
  const cal = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar", "--now", "2026-12-29T16:30:00+08:00"]);
  assert.equal(cal.res.status, 0, cal.res.stderr);
  await execDb(ctx.db, "INSERT INTO build_info VALUES ('zt_pool_date_max', '2026-12-29')");
  await execDb(ctx.db, "INSERT INTO build_info VALUES ('zb_pool_date_max', '2026-12-29')");
  await execDb(ctx.db, `INSERT INTO daily (code, market, trade_date, is_st, is_suspended, pct_chg, limit_up_flag, limit_down_flag) VALUES ('000001', 'SZ', DATE '${TARGET}', 0, 0, 1.0, 0, 0)`);
  await execDb(ctx.db, `INSERT INTO app_daily_readings (date, prev_date, limit_up, highest_board, broken_rate, money_effect_median, loss_deep5_count, money_effect_sample, promotion_base, promotion_promoted, promotion_1to2, zt_source, zb_source, source_date, computed_at, status, note) VALUES (DATE '${TARGET}', DATE '2026-12-28', 777, 3, 0.3, 2.0, 0, 2, 1, 1, 0.5, '通达信', 'zb_pool(通达信)', DATE '${TARGET}', '2026-12-29T16:00:00+08:00', 'ok', 'old-ok-2')`);
  await execDb(ctx.db, `INSERT INTO app_settled_pool (date, prev_date, code, name, ret, prev_boards, seal_time, sector, limit_up) VALUES (DATE '${TARGET}', DATE '2026-12-28', '000001', '测试股份A', 8.8, 1, '093000', '', FALSE)`);
  const res = await runUpdate(ctx, ["--date", TARGET, "--stages", "derived", "--now", "2026-12-29T16:35:00+08:00"]);
  assert.equal(res.res.status, 3, `${res.res.stderr}\n${res.res.stdout}`);
  const st = res.summary!.results.find((r: any) => r.stage === "derived");
  assert.equal(st.status, "partial");
  assert.ok(st.gaps.some((g: any) => g.code === "existing_ok_preserved_partial"), JSON.stringify(st.gaps));
  const app = await queryDb(ctx.db, "SELECT status, limit_up, note FROM app_daily_readings WHERE date = DATE '2026-12-29'");
  assert.equal(app.length, 1);
  assert.equal(Number(app[0]!.limit_up), 777, "新 partial 不得替换旧 ok 行");
  assert.equal(app[0]!.note, "old-ok-2");
  const settled = await queryDb(ctx.db, "SELECT ret FROM app_settled_pool WHERE date = DATE '2026-12-29'");
  assert.equal(settled.length, 1);
  assert.equal(Number(settled[0]!.ret), 8.8, "app_settled_pool 旧 ok 行也保留");
  const bi = new Map<string, string>((await queryDb(ctx.db, "SELECT key, value FROM build_info")).map((r) => [String(r.key), String(r.value)]));
  assert.equal(bi.get("app_daily_readings_date_max") ?? null, null);
  assert.equal(bi.get("app_settled_pool_date_max") ?? null, null);
});

test("新股 basic 失败：不阻塞 daily 写入、保守涨跌停规则、摘要/data_notes 有缺口；重跑 basic 成功补全", async () => {
  const ctx = await setupDb();
  const fx1 = dailyFixture() as any;
  fx1.records.push({
    code: "301001", market: "SZ", name: "新股测试", basics: null, source: "baostock",
    fetched_at: "2026-12-29T16:05:00+08:00",
    rows_raw: [{
      date: TARGET, open: 10, high: 12, low: 10, close: 12, preclose: 10, volume: 1000,
      amount: 12000, turn: 1.0, tradestatus: "1", pctChg: 20, isST: "0",
      peTTM: 20, pbMRQ: 2, psTTM: 3, pcfNcfTTM: 5,
    }],
    rows_hfq: [{ date: TARGET, close: 12 }],
  });
  fx1.basic_errors = [{ code: "301001", kind: "basic", error: "basic boom" }];
  writeFixtures(ctx.fx, { [`daily_${TARGET}`]: fx1 });
  const r1 = await runUpdate(ctx, ["--date", TARGET, "--stages", "calendar,daily", "--now", "2026-12-29T17:00:00+08:00"]);
  assert.equal(r1.res.status, 0, `${r1.res.stderr}\n${r1.res.stdout}`);
  const daily1 = r1.summary!.results.find((r: any) => r.stage === "daily");
  assert.equal(daily1.status, "ok");
  assert.ok(daily1.gaps.some((g: any) => g.code === "daily_basic_missing"));
  const newRow1 = await queryDb(ctx.db, "SELECT name, list_date, limit_rule, limit_up_flag, limit_down_flag, missing_reason FROM daily WHERE trade_date = DATE '2026-12-29' AND code='301001'");
  assert.equal(newRow1.length, 1);
  assert.equal(newRow1[0]!.name, "新股测试");
  assert.equal(newRow1[0]!.list_date, null);
  assert.equal(newRow1[0]!.limit_rule, "new_listing_no_limit", "list_date 缺失的新股保守按无涨跌幅限制");
  assert.equal(Number(newRow1[0]!.limit_up_flag), 0);
  assert.equal(Number(newRow1[0]!.limit_down_flag), 0);
  assert.match(String(newRow1[0]!.missing_reason), /basic_unavailable/);
  const notes1 = await queryDb(ctx.db, "SELECT item, note FROM data_notes WHERE section='daily_update'");
  assert.ok(notes1.some((n) => String(n.note).includes("daily_basic_missing")), "data_notes 应记录 basic 缺口");

  // 重跑：basic 成功（fixture 提供 basics map），即使 daily 已完成也应补全
  const fx2 = dailyFixture() as any;
  fx2.records.push({
    code: "301001", market: "SZ", name: "新股测试", basics: null, source: "baostock",
    fetched_at: "2026-12-29T17:05:00+08:00",
    rows_raw: fx1.records.at(-1).rows_raw,
    rows_hfq: fx1.records.at(-1).rows_hfq,
  });
  fx2.basics = { "301001": { ipoDate: "2026-12-25", code_name: "新股测试" } };
  fx2.basic_errors = [];
  writeFixtures(ctx.fx, { [`daily_${TARGET}`]: fx2 });
  const r2 = await runUpdate(ctx, ["--date", TARGET, "--stages", "daily", "--now", "2026-12-29T17:06:00+08:00"]);
  assert.equal(r2.res.status, 0, `${r2.res.stderr}\n${r2.res.stdout}`);
  const daily2 = r2.summary!.results.find((r: any) => r.stage === "daily");
  assert.equal(daily2.status, "ok");
  assert.equal(daily2.gaps.some((g: any) => g.code === "daily_basic_missing"), false);
  const newRow2 = await queryDb(ctx.db, "SELECT name, list_date, missing_reason FROM daily WHERE trade_date = DATE '2026-12-29' AND code='301001'");
  assert.equal(newRow2[0]!.list_date, "2026-12-25", "basic 成功后应补全 list_date");
  assert.equal(String(newRow2[0]!.missing_reason).includes("basic_unavailable"), false);
  const notes2 = await queryDb(ctx.db, "SELECT note FROM data_notes WHERE section='daily_update'");
  assert.equal(notes2.some((n) => String(n.note).includes("daily_basic_missing")), false, "重跑无缺口后清理旧阶段备注");
});
