/**
 * DuckDB 历史库接入运行时测试(全部使用 os.tmpdir() 下的合成库,不读取真实行情库/.local):
 * - 只读打开、mtime/内容不变、缺少/损坏/锁冲突错误不暴露本机路径、锁释放后自动重开;
 * - history_store: coverage / 交易日窗口 / LHB 日表与席位 / backfill / health;
 * - history_derived: 六项读数、涨停/炸板/跌停池、ST 默认排除、日期边界、缺口不造 0;
 * - history_endpoints: 历史日期 LHB 与三池/情绪端点(今日/非交易日/未覆盖返回 null);
 * - 未设置 ASTOCK_HISTORY_DB 时保留旧 SQLite/`.local/history` 回退路径。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register.ts";
import { detectPython } from "../src/init.ts";
import { validateFetchEnvelope } from "../src/schemas.ts";
import {
  HISTORY_ARCHIVE_SOURCE,
  HISTORY_DUCKDB_SCHEMA_VERSION,
  historyCoverage,
  historyStoreHealth,
  historyTradingWindow,
  readBackfillKline,
  readHistoryTradingDays,
  readLhbDaily,
  readLhbSeat,
} from "../src/finance/history_store.ts";
import {
  readHistoryDaily,
  readHistoryPoolDoc,
  readHistoryPools,
  readHistorySettled,
} from "../src/finance/history_derived.ts";
import {
  HistoryDbError,
  closeHistoryDuckDb,
  duckDbGeneration,
  duckQuery,
  historyDuckDbPath,
  historyDuckDbStatus,
  isDuckDbHistoryEnabled,
  resetHistoryDuckDb,
  sanitizeHistoryError,
  HISTORY_DB_ENV,
} from "../src/finance/history_duckdb.ts";
import { historyEndpointResult } from "../src/finance/history_endpoints.ts";
import { valuesOf } from "../src/finance/shortline/history.ts";
import { parsePool, reviewTiers } from "../src/finance/review_tiers.ts";
import { readSnapshot, resetSnapshotMemory, snapshotKey, writeSnapshot } from "../src/snapshot.ts";
import { fetchEndpoint, pageQuery, resetFetchBreaker, type FetchResult, type ServiceContext } from "../src/service.ts";
import { updateSnapshotRow } from "./helpers/storage.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const ORCH = path.join(REPO, "orchestrator");
const NOW_AFTER = new Date("2026-12-29T02:00:00Z"); // 北京时间 2026-12-29 10:00

const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];

function sq(v: string | null): string {
  return v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`;
}
function num(v: number | null): string {
  return v === null ? "NULL" : String(v);
}
function d(v: string | null): string {
  return v === null ? "NULL" : `DATE ${sq(v)}`;
}

async function createDuckDb(file: string, statements: string[]): Promise<void> {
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

async function setDuckEnv(dbPath: string | null): Promise<void> {
  await resetHistoryDuckDb();
  if (dbPath === null) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = dbPath;
}

afterEach(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ztRow(
  date: string,
  code: string,
  name: string,
  boards: number,
  seal: string,
  reason: string,
  ztStat = "",
): string {
  return `INSERT INTO zt_pool(date,代码,名称,最新价,封单金额,首次涨停时间,最近涨停时间,涨停打开次数,涨停原因,连续涨停天数,几天几板,涨停成交额_万,当日涨跌幅)
    VALUES (${sq(date)},${sq(code)},${sq(name)},10.0,1000000,${sq(seal)},${sq(seal)},0,${sq(reason)},${boards},${sq(ztStat)},1000.0,10.0)`;
}

function zbRow(date: string, code: string, name: string, broken: number, seal: string, pct: number): string {
  return `INSERT INTO zb_pool(date,代码,名称,最新价,首次涨停时间,最近涨停时间,涨停打开次数,涨停成交额_万,原因揭秘,涨跌幅)
    VALUES (${sq(date)},${sq(code)},${sq(name)},10.0,${sq(seal)},${sq(seal)},${broken},1000.0,'炸板原因',${pct})`;
}

function fullFixtureStatements(): string[] {
  return [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES
      (${d("2026-12-23")},1,'test'),(${d("2026-12-24")},2,'test'),
      (${d("2026-12-25")},3,'test'),(${d("2026-12-28")},4,'test')`,
    `CREATE TABLE build_info(key VARCHAR, value VARCHAR)`,
    `INSERT INTO build_info VALUES ('built_at','2026-12-28T15:04:36+08:00'),('source_date','2026-12-28')`,
    `CREATE TABLE daily(
      code VARCHAR, market VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT,
      close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, amplitude DOUBLE, adj_factor DOUBLE
    )`,
    `INSERT INTO daily(code,market,trade_date,name,is_st,close,pct_chg,turnover_rate,amplitude,adj_factor) VALUES
      ('000001','SZ',${d("2026-12-24")},'甲股份',0,10.0,0,1.0,1.0,1.0),
      ('000002','SZ',${d("2026-12-24")},'乙股份',0,10.0,0,1.0,1.0,1.0),
      ('000006','SZ',${d("2026-12-24")},'丙股份',0,10.0,0,1.0,1.0,1.0),
      ('000001','SZ',${d("2026-12-25")},'甲股份',0,11.0,10,2.0,2.0,1.0),
      ('000002','SZ',${d("2026-12-25")},'乙股份',0,9.5,-5,3.0,5.0,1.0),
      ('000006','SZ',${d("2026-12-25")},'丙股份',0,5.5,10,4.0,6.0,2.0),
      ('000004','SZ',${d("2026-12-25")},'丁股份',0,11.0,10,5.0,7.0,1.0),
      ('000007','SZ',${d("2026-12-25")},'庚股份',0,20.0,10,6.0,8.0,1.0),
      ('000008','SZ',${d("2026-12-25")},'辛股份',0,10.0,0,7.0,9.0,1.0),
      ('000009','SZ',${d("2026-12-25")},'壬股份',1,10.0,0,8.0,10.0,1.0),
      ('000001','SZ',${d("2026-12-28")},'甲股份',0,12.1,10,9.0,11.0,1.0),
      ('000004','SZ',${d("2026-12-28")},'丁股份',0,12.1,10,10.0,12.0,1.0),
      ('000007','SZ',${d("2026-12-28")},'庚股份',0,22.0,10,11.0,13.0,1.0),
      ('000008','SZ',${d("2026-12-28")},'辛股份',0,10.5,5,12.0,14.0,1.0),
      ('000013','SZ',${d("2026-12-28")},'寅股份',0,10.0,10,13.0,15.0,1.0),
      ('000014','SZ',${d("2026-12-28")},'合成股',1,5.0,5,14.0,16.0,1.0),
      ('000031','SZ',${d("2026-12-28")},'合成跌停',1,2.0,5,15.0,17.0,1.0)`,
    `CREATE TABLE zt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 最新价 DOUBLE, 封单金额 DOUBLE,
      首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停原因 VARCHAR,
      连续涨停天数 BIGINT, 几天几板 VARCHAR, 涨停成交额_万 DOUBLE, 当日涨跌幅 DOUBLE
    )`,
    ztRow("20261223", "000010", "ST合成", 1, "09:30:00", "人工"),
    ztRow("20261223", "000011", "正常股", 1, "09:31:00", "ST板块"),
    ztRow("20261223", "000012", "普通股", 1, "09:32:00", "人工"),
    ztRow("20261224", "000001", "甲股份", 1, "09:30:00", "芯片"),
    ztRow("20261224", "000002", "乙股份", 2, "09:25:00", "芯片"),
    ztRow("20261224", "000006", "丙股份", 1, "09:40:00", "算力"),
    ztRow("20261225", "000001", "甲股份", 2, "09:25:00", "芯片", "1天2板"),
    ztRow("20261225", "000004", "丁股份", 1, "09:30:00", "银行"),
    ztRow("20261225", "000007", "庚股份", 1, "09:31:00", "光伏"),
    ztRow("20261225", "000008", "辛股份", 1, "09:32:00", "算力"),
    ztRow("20261225", "000009", "壬股份", 2, "09:33:00", "芯片"),
    ztRow("20261228", "000001", "甲股份", 3, "09:25:00", "芯片", "1天3板"),
    ztRow("20261228", "000004", "丁股份", 2, "09:30:00", "银行"),
    ztRow("20261228", "000013", "寅股份", 1, "10:00:00", "其它"),
    ztRow("20261228", "000014", "合成股", 1, "10:05:00", "人工"),
    `CREATE TABLE zb_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 最新价 DOUBLE, 首次涨停时间 VARCHAR,
      最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停成交额_万 DOUBLE, 原因揭秘 VARCHAR, 涨跌幅 DOUBLE
    )`,
    zbRow("20261223", "000015", "ST炸板", 1, "10:00:00", 3.0),
    zbRow("20261225", "000030", "炸板股", 2, "10:00:00", 5.5),
    zbRow("20261228", "000020", "炸板股", 1, "10:10:00", 4.0),
    zbRow("20261228", "000021", "ST炸板", 2, "10:12:00", 4.0),
    `CREATE TABLE dt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 所属行业 VARCHAR, 封单金额 DOUBLE,
      首次跌停时间 VARCHAR, 最近跌停时间 VARCHAR, 跌停打开次数 BIGINT, 连续跌停天数 BIGINT,
      是否ST BIGINT, 收盘价 DOUBLE, 涨跌幅 DOUBLE, 成交额 DOUBLE, 换手率 DOUBLE, 流通市值 DOUBLE
    )`,
    `INSERT INTO dt_pool VALUES
      ('20261228','000030','跌停股','银行',5000000,'09:30:00','09:30:00',1,2,0,4.0,-10.0,1000000,0.5,NULL),
      ('20261228','000031','合成跌停','其它',6000000,'09:31:00','09:31:00',0,1,0,2.0,-10.0,1000000,0.6,NULL),
      ('20261228','000032','ST跌停','其它',7000000,'09:32:00','09:32:00',0,1,1,2.0,-10.0,1000000,0.7,NULL)`,
    `CREATE TABLE lhb_events(
      trade_date VARCHAR, code VARCHAR, name VARCHAR, reason_raw VARCHAR, reason_norm VARCHAR,
      close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, lhb_buy_amount DOUBLE,
      lhb_sell_amount DOUBLE, lhb_net_amount DOUBLE
    )`,
    `INSERT INTO lhb_events VALUES
      ('2026-12-25','000555','神州信息','日涨幅偏离值达到7%的前5只证券','日涨幅偏离',14.14,10.0389,23.2357,402602389.23,153377955.43,249224433.8),
      ('2026-12-25','000555','神州信息','日振幅值达到15%的前5只证券','日振幅',14.14,10.0389,23.2357,20000000,10000000,10000000),
      ('2026-12-25','000078','ST海王','','日振幅',5.0,-3.214,5.678,1000000,13345678,-12345678),
      ('2026-12-24','000001','甲股份','日涨幅偏离值达到7%的前5只证券','日涨幅偏离',10.0,10.0,10.0,5000000,1000000,4000000)`,
    `CREATE TABLE lhb_seats(
      trade_date VARCHAR, code VARCHAR, name VARCHAR, side VARCHAR, rank BIGINT,
      seat_name VARCHAR, seat_kind VARCHAR, buy_amount DOUBLE, sell_amount DOUBLE, net_amount DOUBLE
    )`,
    `INSERT INTO lhb_seats VALUES
      ('2026-12-25','000555','神州信息','BUY',1,'机构专用','机构专用',102803493.6,20873598,81929895.6),
      ('2026-12-25','000555','神州信息','SELL',2,'某营业部','营业部',377420,5377420,-5000000),
      ('2026-12-25','000078','ST海王','buy',1,'另一营业部','营业部',1000000,2000000,-1000000)`,
    `CREATE TABLE stock_industry(
      code VARCHAR, system VARCHAR, industry_l1 VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE
    )`,
    `INSERT INTO stock_industry VALUES
      ('000001','同花顺行业','电子','半导体',${d("2020-01-01")},NULL),
      ('000001','申万一级(新浪)','电子','电子',${d("2020-01-01")},NULL),
      ('000004','申万一级(新浪)','银行','银行',${d("2020-01-01")},NULL),
      ('000007','同花顺行业','电力设备','光伏设备',${d("2026-01-01")},NULL),
      ('000001','同花顺行业','旧行业','旧半导体',${d("2010-01-01")},${d("2019-12-31")})`,
    `CREATE TABLE fund_daily(
      code VARCHAR, trade_date DATE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE,
      volume DOUBLE, amount DOUBLE, adjustment VARCHAR, source VARCHAR, fetched_at VARCHAR, status VARCHAR
    )`,
    `INSERT INTO fund_daily VALUES
      ('510300',${d("2026-12-24")},4.0,4.1,3.9,4.0,100,400,'qfq','test','2026-12-25T10:00:00+08:00','ok'),
      ('510300',${d("2026-12-25")},4.1,4.2,4.0,4.1,110,440,'qfq','test','2026-12-25T10:00:00+08:00','ok'),
      ('510300',${d("2026-12-24")},3.9,4.0,3.8,3.9,90,390,'none','test','2026-12-25T10:00:00+08:00','ok')`,
  ];
}

interface Fixture {
  dir: string;
  file: string;
  cleanup: () => Promise<void>;
}

async function makeFixture(statements: string[], opts: { applyEnv?: boolean } = {}): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-history-"));
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, statements);
  if (opts.applyEnv !== false) await setDuckEnv(file);
  return {
    dir,
    file,
    cleanup: async () => {
      await closeHistoryDuckDb();
      if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
      else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
      await resetHistoryDuckDb();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function fullFixture(): Promise<Fixture> {
  return makeFixture(fullFixtureStatements());
}

test("DuckDB 历史层:路径解析、只读冒烟与 mtime/内容不变", async () => {
  const fx = await fullFixture();
  try {
    assert.equal(isDuckDbHistoryEnabled(), true);
    assert.equal(historyDuckDbPath(), fx.file);
    assert.match(duckDbGeneration(), /^\d+:/);
    assert.ok(duckDbGeneration().endsWith("astock.db"));
    const stGen = fs.statSync(fx.file);
    assert.ok(duckDbGeneration().includes(`${stGen.mtimeMs}:${stGen.size}`), "generation 纳入 mtime/size");

    const mtimeBefore = fs.statSync(fx.file).mtimeMs;
    const hashBefore = sha256(fx.file);
    const filesBefore = fs.readdirSync(fx.dir).sort();

    const cov = await historyCoverage("/nonexistent-data-root");
    assert.equal(cov.available, true);
    assert.equal(cov.min_date, "2026-12-23");
    assert.equal(cov.max_date, "2026-12-28");
    assert.equal(cov.trading_days, 4);
    assert.equal(cov.schema_version, HISTORY_DUCKDB_SCHEMA_VERSION);
    assert.equal(cov.source_date, "2026-12-28");
    assert.equal(cov.built_at, "2026-12-28T15:04:36+08:00");
    assert.equal(cov.pack_available, true);
    assert.equal(cov.derived_path, fx.file);
    assert.equal(cov.pack_dir, fx.dir);
    assert.equal(cov.reason, undefined);

    const hw = await historyTradingWindow("/nonexistent-data-root", "2026-12-28", 3);
    assert.deepEqual(hw.window, ["2026-12-24", "2026-12-25", "2026-12-28"]);
    assert.equal(hw.available, true);
    assert.equal(hw.includes_end_date, true);
    assert.deepEqual(await readHistoryTradingDays("/nonexistent-data-root", "2026-12-26", 3), [
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
    ]);

    const health = await historyStoreHealth("/nonexistent-data-root");
    assert.equal(health.status, "warn", health.detail);
    assert.match(health.detail, /2026-12-23~2026-12-28/);
    assert.match(health.detail, /4 交易日/);
    assert.match(health.detail, /lhb_events 4 行/);
    assert.ok(!health.detail.includes(fx.dir), "health detail 不暴露本机路径");
    assert.ok(!(health.fix ?? "").includes(fx.dir), "health fix 不暴露本机路径");

    await closeHistoryDuckDb();
    assert.equal(fs.statSync(fx.file).mtimeMs, mtimeBefore, "只读不得改 mtime");
    assert.equal(sha256(fx.file), hashBefore, "只读不得改库文件内容");
    assert.deepEqual(fs.readdirSync(fx.dir).sort(), filesBefore, "只读不得产生 WAL/临时文件");
  } finally {
    await fx.cleanup();
  }
});

test("history_store DuckDB:LHB 日表/席位字段映射、单位换算与日期排序", async () => {
  const fx = await fullFixture();
  try {
    const lhb = await readLhbDaily("/nonexistent", "2026-12-25");
    assert.equal(lhb.available, true);
    assert.equal(lhb.source, HISTORY_ARCHIVE_SOURCE);
    assert.equal(lhb.total_records, 3);
    assert.deepEqual(
      lhb.stocks.map((s) => [s.code, s.name, s.close, s.change_pct, s.net_buy_wan, s.buy_wan, s.sell_wan, s.turnover_pct]),
      [
        ["000555", "神州信息", 14.14, 10.04, 24922.4, 40260.2, 15337.8, 23.24],
        ["000555", "神州信息", 14.14, 10.04, 1000, 2000, 1000, 23.24],
        ["000078", "ST海王", 5, -3.21, -1234.6, 100, 1334.6, 5.68],
      ],
    );
    assert.equal(lhb.stocks[2]!.reason, "日振幅", "reason_raw 为空时回退 reason_norm");
    assert.match(lhb.note, /DuckDB lhb_events/);

    const empty = await readLhbDaily("/nonexistent", "2026-12-26");
    assert.equal(empty.available, false);
    assert.equal(empty.total_records, 0);
    assert.deepEqual(empty.stocks, []);
    assert.match(empty.note, /无历史龙虎榜记录/);
    const badDate = await readLhbDaily("/nonexistent", "2026-02-30");
    assert.equal(badDate.available, false);
    assert.match(String(badDate.reason), /日期/);

    const seats = await readLhbSeat("/nonexistent", "2026-12-25");
    assert.equal(seats.available, true);
    assert.equal(seats.total_records, 3);
    assert.deepEqual(
      seats.seats.map((s) => [s.code, s.side, s.rank, s.seat_kind, s.buy_wan, s.sell_wan, s.net_wan]),
      [
        ["000078", "buy", 1, "营业部", 100, 200, -100],
        ["000555", "buy", 1, "机构专用", 10280.3, 2087.4, 8193],
        ["000555", "sell", 2, "营业部", 37.7, 537.7, -500],
      ],
    );
    assert.equal(seats.seats[1]!.buy_amount_yuan, 102803493.6);
    assert.equal(seats.seats[1]!.net_amount_yuan, 81929895.6);
    const filtered = await readLhbSeat("/nonexistent", "2026-12-25", "000555");
    assert.equal(filtered.available, true);
    assert.equal(filtered.total_records, 2);
    assert.deepEqual(filtered.seats.map((s) => s.side), ["buy", "sell"]);
    const noSeat = await readLhbSeat("/nonexistent", "2026-12-25", "999999");
    assert.equal(noSeat.available, false);
    assert.match(noSeat.note, /无历史龙虎榜席位记录/);
  } finally {
    await fx.cleanup();
  }
});

test("history_store DuckDB:backfill 读取 fund_daily(优先 qfq、按日期升序)", async () => {
  const fx = await fullFixture();
  try {
    const bf = await readBackfillKline("/nonexistent", "510300", "2026-12-24", "2026-12-25");
    assert.equal(bf.available, true);
    assert.equal(bf.adjustment, "qfq");
    assert.deepEqual(bf.available_adjustments, ["none", "qfq"]);
    assert.equal(bf.source, "local-history");
    assert.deepEqual(bf.rows.map((r) => [r.date, r.close, r.adjustment, r.source, r.status]), [
      ["2026-12-24", 4, "qfq", "test", "ok"],
      ["2026-12-25", 4.1, "qfq", "test", "ok"],
    ]);
    assert.equal(bf.rows[0]!.volume, 100);
    assert.equal(bf.rows[0]!.amount, 400);
    const none = await readBackfillKline("/nonexistent", "510300", "2026-12-25", "2026-12-25");
    assert.equal(none.rows.length, 1);
    const out = await readBackfillKline("/nonexistent", "510300", "2027-01-01", "2027-01-02");
    assert.equal(out.available, false);
    assert.deepEqual(out.rows, []);
    assert.match(String(out.reason), /无该代码\/区间的日线/);
  } finally {
    await fx.cleanup();
  }
});

test("history_derived DuckDB:六项读数/池映射/ST 排除/日期边界", async () => {
  const fx = await fullFixture();
  try {
    const d25 = await readHistoryDaily("/nonexistent", "2026-12-25");
    assert.equal(d25.available, true);
    assert.equal(d25.status, "ok");
    assert.equal(d25.source, HISTORY_ARCHIVE_SOURCE);
    assert.deepEqual(valuesOf(d25.envelope), {
      limit_up: 4,
      highest_board: 2,
      broken_rate: 0.2,
      money_effect: 10,
      deep_loss: 1,
      promotion_1to2: 0.5,
    });
    assert.equal(d25.envelope!.extra.date, "2026-12-25");
    assert.equal(d25.envelope!.extra.prev_date, "2026-12-24");
    assert.equal(d25.envelope!.extra.archive_derived, true);
    assert.equal(d25.envelope!.extra.settled, true);
    assert.equal(d25.envelope!.extra.source_date, "2026-12-28");
    assert.match(String(d25.envelope!.extra.note), /排除 ST 涨停 1 只/);
    assert.ok(d25.envelope!.evidence.every((e) => e.source === "archive-derived"));
    assert.ok(d25.envelope!.evidence.some((e) => e.field === "promotion_rate" && e.record_key === "1进2" && e.value === 0.5));
    const result25 = (d25.envelope!.extra.result as { readings: Record<string, unknown> }).readings;
    assert.equal(result25.promotion_base, 2);
    assert.equal(result25.promotion_promoted, 1);
    assert.equal(result25.sample, 3);

    const d28 = await readHistoryDaily("/nonexistent", "2026-12-28");
    assert.equal(d28.available, true);
    assert.equal(d28.status, "ok");
    assert.deepEqual(valuesOf(d28.envelope), {
      limit_up: 3,
      highest_board: 3,
      broken_rate: 0.25,
      money_effect: 10,
      deep_loss: 0,
      promotion_1to2: 0.333,
    });
    assert.match(String(d28.envelope!.extra.note), /排除 ST 涨停 1 只/);
    assert.match(String(d28.envelope!.extra.note), /排除 ST 炸板 1 只/);
    const result28 = (d28.envelope!.extra.result as { readings: Record<string, unknown> }).readings;
    assert.equal(result28.promotion_base, 3);
    assert.equal(result28.promotion_promoted, 1);
    assert.equal(result28.sample, 4);

    // 无 daily 的日期:按池名称/涨停原因补充判 ST,且缺口诚实(partial/null)
    const d23 = await readHistoryDaily("/nonexistent", "2026-12-23");
    assert.equal(d23.available, true);
    assert.equal(d23.status, "partial");
    assert.equal(valuesOf(d23.envelope).limit_up, 1, "ST合成(名称)与 ST板块(原因)均被默认排除");
    assert.equal(valuesOf(d23.envelope).highest_board, 1);
    assert.equal(valuesOf(d23.envelope).money_effect, null);
    assert.equal(valuesOf(d23.envelope).promotion_1to2, null);
    assert.match(String(d23.envelope!.extra.note), /排除 ST 涨停 2 只/);
    assert.match(String(d23.envelope!.extra.note), /排除 ST 炸板 1 只/);
    assert.ok(d23.envelope!.missing.some((m) => m.field === "money_effect_median_ret"));

    const weekend = await readHistoryDaily("/nonexistent", "2026-12-26");
    assert.equal(weekend.available, false);
    assert.equal(weekend.envelope, null);
    assert.equal(weekend.status, "missing");
    assert.match(String(weekend.reason), /未覆盖/);
    const before = await readHistoryDaily("/nonexistent", "2025-01-01");
    assert.equal(before.available, false);
    assert.match(String(before.reason), /未覆盖/);
    const bad = await readHistoryDaily("/nonexistent", "not-a-date");
    assert.equal(bad.available, false);
    assert.match(String(bad.reason), /日期/);

    // 池映射 + ST 排除 + 行业表(同花顺优先/申万回退)
    const p28 = await readHistoryPools("/nonexistent", "2026-12-28");
    assert.equal(p28.available, true);
    assert.equal(p28.source, HISTORY_ARCHIVE_SOURCE);
    assert.equal(p28.zb_source, "tdx_zb_daily");
    assert.equal(p28.zt?.length, 3);
    assert.equal(p28.zb?.length, 1);
    assert.deepEqual(
      p28.zt?.map((s) => [s.symbol, s.name, s.industry, s.boards, s.first_seal, s.broken_times]),
      [
        ["000001", "甲股份", "半导体", 3, "09:25:00", 0],
        ["000004", "丁股份", "银行", 2, "09:30:00", 0],
        ["000013", "寅股份", "未分类", 1, "10:00:00", 0],
      ],
    );
    assert.deepEqual(p28.zb?.[0], {
      symbol: "000020",
      name: "炸板股",
      industry: "未分类",
      boards: null,
      first_seal: "10:10:00",
      broken_times: 1,
    });
    assert.match(p28.note, /炸板池来自通达信/);
    assert.match(p28.note, /排除 ST 涨停 1 只/);
    assert.match(p28.note, /排除 ST 炸板 1 只/);

    const p23 = await readHistoryPools("/nonexistent", "2026-12-23");
    assert.equal(p23.available, true);
    assert.deepEqual(p23.zt?.map((s) => s.symbol), ["000012"]);
    assert.equal(p23.zb, null, "炸板池仅 ST 记录 → 不伪装空池");
    assert.match(p23.note, /排除 ST 涨停 2 只/);

    const doc28 = await readHistoryPoolDoc("/nonexistent", "em_zt_pool", "2026-12-28");
    assert.equal(doc28.data?.pool.length, 3);
    assert.equal(doc28.data?.pool[0]?.c, "000001");
    assert.equal(doc28.data?.pool[0]?.fbt, 92500);
    assert.deepEqual(parsePool(doc28), p28.zt);
    const docZb = await readHistoryPoolDoc("/nonexistent", "em_zb_pool", "2026-12-28");
    assert.equal(docZb.data?.pool.length, 1);
    assert.equal(docZb.note, "炸板池来自通达信(字段较少)");
    assert.deepEqual(parsePool(docZb), p28.zb);
    const doc23 = await readHistoryPoolDoc("/nonexistent", "em_zb_pool", "2026-12-23");
    assert.equal(doc23.data, null);
    assert.equal(parsePool(doc23), null);
    const docBad = await readHistoryPoolDoc("/nonexistent", "em_unknown", "2026-12-28");
    assert.equal(docBad.data, null);
    assert.match(docBad.note, /不支持/);
    const pWeekend = await readHistoryPools("/nonexistent", "2026-12-26");
    assert.equal(pWeekend.available, false);
    assert.equal(pWeekend.zt, null);
    assert.match(pWeekend.note, /未收录/);

    const settled28 = await readHistorySettled("/nonexistent", "2026-12-28");
    assert.equal(settled28.available, true);
    assert.equal(settled28.prev_date, "2026-12-25");
    assert.equal(settled28.sample, 4);
    assert.equal(settled28.expected_sample, 4);
    assert.equal(settled28.partial, false);
    assert.deepEqual(
      settled28.rows.map((r) => [r.code, r.ret, r.prev_boards, r.seal_time, r.sector, r.limit_up]),
      [
        ["000001", 10, 2, "092500", "半导体", true],
        ["000004", 10, 1, "093000", "银行", true],
        ["000007", 10, 1, "093100", "光伏设备", true],
        ["000008", 5, 1, "093200", "", false],
      ],
    );
    const settled23 = await readHistorySettled("/nonexistent", "2026-12-23");
    assert.equal(settled23.available, false);
    assert.match(String(settled23.reason), /无 2026-12-23 的昨日涨停股表现/);
  } finally {
    await fx.cleanup();
  }
});

test("history_endpoints DuckDB:历史 LHB 与三池端点;今日/非交易日/未覆盖返回 null", async () => {
  const fx = await fullFixture();
  try {
    const lhb = await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-25" }, NOW_AFTER);
    assert.ok(lhb, "过去日期应命中 DuckDB LHB");
    const lhbEnv = lhb!.envelope as unknown as {
      status: string; primary_source: string; used_sources: string[]; evidence: Record<string, unknown>[];
      extra: Record<string, unknown>;
    };
    assert.equal(lhbEnv.status, "ok");
    assert.equal(lhbEnv.primary_source, HISTORY_ARCHIVE_SOURCE);
    assert.deepEqual(lhbEnv.used_sources, [HISTORY_ARCHIVE_SOURCE]);
    assert.equal(lhbEnv.extra.raw_binding, "duckdb-lhb");
    assert.equal(lhbEnv.extra.raw_ref, "astock.db#lhb_events");
    assert.equal(lhbEnv.extra.total_records, 3);
    assert.equal(lhb!.out_dir, "astock.db#lhb_events");
    assert.equal(lhb!.cached, true);
    assert.deepEqual(validateFetchEnvelope(lhbEnv), []);
    const netEvs = lhbEnv.evidence.filter((e) => e.field === "dragon_tiger_market_net_buy");
    assert.deepEqual(netEvs.map((e) => e.value), [24922.4, 1000, -1234.6]);
    assert.equal(netEvs[0]!.record_key, "000555|日涨幅偏离值达到7%的前5只证券");
    assert.match(String(netEvs[0]!.endpoint), /DuckDB lhb_events/);
    const countEv = lhbEnv.evidence.find((e) => e.field === "dragon_tiger_market_count")!;
    assert.equal(countEv.value, 3);
    const stocksEv = lhbEnv.evidence.find((e) => e.field === "dragon_tiger_market_stocks")!;
    assert.equal(stocksEv.value, 2);

    // 今日 / 未来 / 覆盖外 / 无记录 → null
    assert.equal(await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-29" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-30" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2025-01-01" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-26" }, NOW_AFTER), null);
    // 北京时间当天边界:北京时间 14:59 还没到定稿时点(走实时/null);15:06 后且 DB 已写入今天 → 读 DB;
    // UTC 16:30 已是北京次日 00:30(25 变成过去)
    assert.equal(
      await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-25" }, new Date("2026-12-25T06:59:00Z")),
      null,
    );
    assert.ok(
      await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-25" }, new Date("2026-12-25T15:59:00Z")),
      "今天收盘后且 DB 已有目标日数据 → 读 DB",
    );
    assert.ok(
      await historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-25" }, new Date("2026-12-25T16:30:00Z")),
    );

    const zt = await historyEndpointResult("/nonexistent", "em_zt_pool", { date: "20261228" }, NOW_AFTER);
    assert.ok(zt);
    const ztEnv = zt!.envelope as unknown as {
      status: string; evidence: Record<string, unknown>[]; extra: Record<string, unknown>;
    };
    assert.equal(ztEnv.status, "ok");
    assert.equal(ztEnv.extra.pool, "limit_up_pool");
    assert.equal(ztEnv.extra.date, "2026-12-28");
    assert.deepEqual(validateFetchEnvelope(ztEnv), []);
    const ztCount = ztEnv.evidence.find((e) => e.field === "limit_up_pool_count")!;
    assert.equal(ztCount.value, 3);
    const ztCodes = new Set(
      ztEnv.evidence.filter((e) => typeof e.record_key === "string").map((e) => e.record_key),
    );
    assert.deepEqual([...ztCodes].sort(), ["000001", "000004", "000013"]);
    const zt000001 = ztEnv.evidence.find((e) => e.record_key === "000001" && e.field === "pool_limit_days");
    assert.equal(zt000001?.value, 3);
    assert.equal(zt000001?.currency, "n/a");
    assert.match(String(zt000001?.note), /半导体/);

    const zb = await historyEndpointResult("/nonexistent", "em_zb_pool", { date: "20261228" }, NOW_AFTER);
    assert.ok(zb);
    const zbEvs = (zb!.envelope as { evidence: { field: string; value: number; record_key?: string }[] }).evidence;
    assert.equal(zbEvs.find((e) => e.field === "break_board_pool_count")?.value, 1);
    assert.equal(zbEvs.some((e) => e.record_key === "000021"), false, "ST 炸板默认排除");

    const dt = await historyEndpointResult("/nonexistent", "em_dt_pool", { date: "2026-12-28" }, NOW_AFTER);
    assert.ok(dt);
    const dtEvs = (dt!.envelope as { evidence: { field: string; value: number; record_key?: string }[] }).evidence;
    assert.equal(dtEvs.find((e) => e.field === "limit_down_pool_count")?.value, 1);
    assert.equal(dtEvs.some((e) => e.record_key === "000031"), false, "daily.is_st 优先于池内字段");
    assert.equal(dtEvs.some((e) => e.record_key === "000032"), false, "无 daily 时回退 是否ST");
    assert.equal(dtEvs.find((e) => e.record_key === "000030" && e.field === "pool_limit_down_days")?.value, 2);

    const yzt = await historyEndpointResult("/nonexistent", "em_yzt_pool", { date: "2026-12-28" }, NOW_AFTER);
    assert.ok(yzt);
    const yztEvs = (yzt!.envelope as { evidence: { field: string; value: number; record_key?: string }[] }).evidence;
    assert.equal(yztEvs.find((e) => e.field === "yesterday_limit_up_pool_count")?.value, 4);
    assert.equal(
      yztEvs.find((e) => e.record_key === "000001" && e.field === "pool_y_limit_days")?.value,
      2,
    );

    const sent = await historyEndpointResult("/nonexistent", "em_limit_up_sentiment", { date: "2026-12-28" }, NOW_AFTER);
    assert.ok(sent);
    const sentEvs = (sent!.envelope as { evidence: { field: string; value: number }[] }).evidence;
    assert.deepEqual(
      sentEvs.map((e) => [e.field, e.value]),
      [["limit_up_count", 3], ["break_board_count", 1], ["limit_down_count", 1]],
    );

    // 今日、非交易日、未覆盖、缺参数/坏日期、未知端点均返回 null
    assert.equal(await historyEndpointResult("/nonexistent", "em_zt_pool", { date: "20261229" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_zt_pool", { date: "20261226" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_zt_pool", { date: "2025-01-01" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_zt_pool", {}, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "em_zt_pool", { date: "bad" }, NOW_AFTER), null);
    assert.equal(await historyEndpointResult("/nonexistent", "no_such_endpoint", { date: "20261228" }, NOW_AFTER), null);
  } finally {
    await fx.cleanup();
  }
});

test("缺表/缺 fund_daily/缺日期诚实返回缺口或 null,不造假", async () => {
  // 空库(只有无关表):核心表缺失
  const empty = await makeFixture(["CREATE TABLE dummy(id INTEGER)"]);
  try {
    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, false);
    assert.match(String(cov.reason), /缺少表 trading_calendar/);
    assert.ok(!String(cov.reason).includes(empty.dir));

    const health = await historyStoreHealth("/nonexistent");
    assert.equal(health.status, "fail");
    assert.match(health.detail, /不可用/);
    assert.ok(!health.detail.includes(empty.dir));

    const daily = await readHistoryDaily("/nonexistent", "2026-12-28");
    assert.equal(daily.available, false);
    assert.match(String(daily.reason), /缺少表 daily/);
    const pools = await readHistoryPools("/nonexistent", "2026-12-28");
    assert.equal(pools.available, false);
    assert.match(pools.note, /缺少表 zt_pool/);
    const lhb = await readLhbDaily("/nonexistent", "2026-12-28");
    assert.equal(lhb.available, false);
    assert.match(String(lhb.reason), /缺少表 lhb_events/);
    const seat = await readLhbSeat("/nonexistent", "2026-12-28");
    assert.equal(seat.available, false);
    assert.match(String(seat.reason), /缺少表 lhb_seats/);
    const bf = await readBackfillKline("/nonexistent", "510300", "2026-12-24", "2026-12-25");
    assert.equal(bf.available, false);
    assert.deepEqual(bf.rows, []);
    assert.match(String(bf.reason), /未包含 ETF\/LOF 补全表/);
    assert.equal(cov.error_code, "unavailable");
    await assert.rejects(
      () => historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-28" }, NOW_AFTER),
      (e: unknown) => e instanceof HistoryDbError && e.code === "unavailable",
    );
  } finally {
    await empty.cleanup();
  }

  // 只有日历+日线:池/LHB/fund_daily 缺失 → 读数 partial/null + 缺口说明
  const partial = await makeFixture([
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES (${d("2026-12-24")},1,'t'),(${d("2026-12-25")},2,'t')`,
    `CREATE TABLE daily(code VARCHAR, trade_date DATE, is_st SMALLINT, close DOUBLE, adj_factor DOUBLE)`,
    `INSERT INTO daily VALUES ('000001',${d("2026-12-25")},0,11.0,1.0)`,
  ]);
  try {
    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, true);
    assert.equal(cov.max_date, "2026-12-25");
    const health = await historyStoreHealth("/nonexistent");
    assert.equal(health.status, "warn");
    assert.match(health.detail, /运行时缺表/);
    assert.match(health.detail, /lhb_events/);
    assert.ok(!health.detail.includes(partial.dir));

    const daily = await readHistoryDaily("/nonexistent", "2026-12-25");
    assert.equal(daily.available, true);
    assert.equal(daily.status, "partial");
    assert.equal(valuesOf(daily.envelope).limit_up, null, "缺少 zt_pool 不得写成 0");
    assert.equal(valuesOf(daily.envelope).broken_rate, null);
    assert.match(String(daily.envelope!.extra.note), /缺少表 zt_pool/);
    assert.match(String(daily.envelope!.extra.note), /缺少表 zb_pool/);

    const pools = await readHistoryPools("/nonexistent", "2026-12-25");
    assert.equal(pools.available, false);
    assert.equal(pools.zt, null);
    assert.match(pools.note, /缺少表 zt_pool/);
    const settled = await readHistorySettled("/nonexistent", "2026-12-25");
    assert.equal(settled.available, false);
    assert.equal(settled.rows.length, 0);
    const lhb = await readLhbDaily("/nonexistent", "2026-12-25");
    assert.equal(lhb.available, false);
    assert.match(String(lhb.reason), /缺少表 lhb_events/);
    const bf = await readBackfillKline("/nonexistent", "510300", "2026-12-24", "2026-12-25");
    assert.equal(bf.available, false);
    assert.match(String(bf.reason), /未包含 ETF\/LOF 补全表/);
  } finally {
    await partial.cleanup();
  }

  // 配置路径不存在
  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-missing-"));
  try {
    const missingFile = path.join(missingDir, "nope.db");
    await setDuckEnv(missingFile);
    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, false);
    assert.match(String(cov.reason), /历史数据库不存在/);
    assert.ok(!String(cov.reason).includes(missingDir));
    const health = await historyStoreHealth("/nonexistent");
    assert.equal(health.status, "fail");
    assert.match(health.detail, /历史数据库不可用/);
    assert.ok(!health.detail.includes(missingDir));
    const lhb = await readLhbDaily("/nonexistent", "2026-12-25");
    assert.equal(lhb.available, false);
    assert.ok(!String(lhb.reason).includes(missingDir));
    const daily = await readHistoryDaily("/nonexistent", "2026-12-25");
    assert.equal(daily.available, false);
    assert.ok(!String(daily.reason).includes(missingDir));
    const bf = await readBackfillKline("/nonexistent", "510300", "2026-12-24", "2026-12-25");
    assert.equal(bf.available, false);
    assert.ok(!String(bf.reason).includes(missingDir));
  } finally {
    await setDuckEnv(null);
    fs.rmSync(missingDir, { recursive: true, force: true });
  }

  // 损坏的 DuckDB 文件:失败原因不暴露本机绝对路径
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-corrupt-"));
  try {
    const corruptFile = path.join(corruptDir, "broken.db");
    fs.writeFileSync(corruptFile, "this is not a duckdb database file");
    await setDuckEnv(corruptFile);
    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, false);
    assert.ok(cov.reason && cov.reason.length > 0);
    assert.ok(!String(cov.reason).includes(corruptDir), `原因不得含本机路径: ${cov.reason}`);
    assert.ok(!String(cov.reason).includes(corruptFile));
    const health = await historyStoreHealth("/nonexistent");
    assert.equal(health.status, "fail");
    assert.ok(!health.detail.includes(corruptDir));
    const lhb = await readLhbDaily("/nonexistent", "2026-12-25");
    assert.equal(lhb.available, false);
    assert.ok(!String(lhb.reason).includes(corruptDir));
    const daily = await readHistoryDaily("/nonexistent", "2026-12-25");
    assert.equal(daily.available, false);
    assert.ok(!String(daily.reason).includes(corruptDir));
  } finally {
    await setDuckEnv(null);
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }
});

test("DuckDB 锁冲突:锁定归类 + 负缓存、不暴露路径;释放并过负缓存后自动重开", async () => {
  const savedNeg = process.env.ASTOCK_HISTORY_NEG_TTL_MS;
  process.env.ASTOCK_HISTORY_NEG_TTL_MS = "800";
  const fx = await makeFixture(
    [
      `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
      `INSERT INTO trading_calendar VALUES (${d("2026-12-25")},1,'t')`,
      `CREATE TABLE daily(code VARCHAR, trade_date DATE, is_st SMALLINT, close DOUBLE, adj_factor DOUBLE)`,
      `INSERT INTO daily VALUES ('000001',${d("2026-12-25")},0,11.0,1.0)`,
    ],
    { applyEnv: false },
  );
  let child: ChildProcess | null = null;
  try {
    const code = `
      import { DuckDBInstance } from "@duckdb/node-api";
      const inst = await DuckDBInstance.create(process.argv[1]);
      const conn = await inst.connect();
      await conn.run("SELECT 1");
      console.log("READY");
      await new Promise((r) => setTimeout(r, 15000));
      conn.closeSync(); inst.closeSync();
    `;
    child = spawn(process.execPath, ["--input-type=module", "-e", code, fx.file], {
      cwd: ORCH,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      let err = "";
      const timer = setTimeout(() => reject(new Error(`子进程未就绪:${err}`)), 8000);
      child!.stderr!.on("data", (d) => { err += String(d); });
      child!.stdout!.on("data", (d) => {
        if (String(d).includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child!.on("exit", (codeNum) => {
        clearTimeout(timer);
        reject(new Error(`子进程提前退出 ${codeNum}:${err}`));
      });
    });
    await setDuckEnv(fx.file);

    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, false);
    assert.equal(cov.error_code, "locked");
    assert.match(String(cov.reason), /占用|锁定|lock/i);
    assert.ok(!String(cov.reason).includes(fx.dir), "锁错误不得暴露本机路径");
    const status = historyDuckDbStatus();
    assert.equal(status.state, "degraded");
    assert.equal(status.code, "locked");
    const daily = await readHistoryDaily("/nonexistent", "2026-12-25");
    assert.equal(daily.available, false);
    assert.equal(daily.error_code, "locked");
    assert.ok(!String(daily.reason).includes(fx.dir));
    await assert.rejects(
      () => historyEndpointResult("/nonexistent", "em_daily_dragon_tiger", { trade_date: "2026-12-25" }, NOW_AFTER),
      (e: unknown) => e instanceof HistoryDbError && e.code === "locked",
    );

    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child = null;
    // 负缓存窗口内仍返回同一分类错误(不风暴重开)
    const cached = await historyCoverage("/nonexistent");
    assert.equal(cached.available, false);
    assert.equal(cached.error_code, "locked");
    // 等负缓存过期后自动重开
    await new Promise((r) => setTimeout(r, 900));
    const after = await historyCoverage("/nonexistent");
    assert.equal(after.available, true, `锁释放后应自动重开: ${after.reason ?? ""}`);
    assert.equal(after.max_date, "2026-12-25");
    assert.equal(historyDuckDbStatus().state, "ready");
  } finally {
    if (savedNeg === undefined) delete process.env.ASTOCK_HISTORY_NEG_TTL_MS;
    else process.env.ASTOCK_HISTORY_NEG_TTL_MS = savedNeg;
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    }
    await fx.cleanup();
  }
});

test("维护锁文件:维护中返回 maintenance 负缓存,释放后立即恢复;脚本原子锁/状态/释放", async () => {
  const fx = await fullFixture();
  const savedLock = process.env.ASTOCK_HISTORY_LOCK_FILE;
  const savedPurpose = process.env.ASTOCK_HISTORY_NEG_TTL_MS;
  delete process.env.ASTOCK_HISTORY_LOCK_FILE;
  const lockPath = `${fx.file}.maintenance.lock`;
  try {
    const warm = await historyCoverage("/nonexistent");
    assert.equal(warm.available, true, "先填充覆盖度短缓存");
    const expires = new Date(Date.now() + 60_000).toISOString();
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        version: 1, pid: 424242, purpose: "test-maintenance",
        started_at: new Date().toISOString(), expires_at: expires, token: "fixture-token",
      }),
      { mode: 0o600 },
    );
    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, false);
    assert.equal(cov.error_code, "maintenance");
    assert.match(String(cov.reason), /维护/);
    const st = historyDuckDbStatus();
    assert.equal(st.state, "degraded");
    assert.equal(st.code, "maintenance");
    assert.equal(st.maintenance?.active, true);
    const cov2 = await historyCoverage("/nonexistent");
    assert.equal(cov2.error_code, "maintenance", "维护中重复调用命中负缓存");
    await assert.rejects(
      () => historyEndpointResult("/nonexistent", "em_zt_pool", { date: "20261228" }, NOW_AFTER),
      (e: unknown) => e instanceof HistoryDbError && e.code === "maintenance",
    );
    fs.unlinkSync(lockPath);
    const cov3 = await historyCoverage("/nonexistent");
    assert.equal(cov3.available, true, "维护锁移除后应立即恢复");
    assert.equal(cov3.max_date, "2026-12-28");

    // 真实维护锁脚本(临时目录下的库文件,持久锁文件在库同目录,不是 /tmp 固定路径)
    const script = path.join(REPO, "scripts", "astock", "maintenance_lock.py");
    const py = process.env.VRA_PYTHON?.trim() || detectPython(REPO) || detectPython(path.join(REPO, "..")) || "python3";
    const acq = spawnSync(py, [script, "acquire", "--db", fx.file, "--purpose", "unit-test", "--ttl-minutes", "5"], {
      encoding: "utf8",
    });
    assert.equal(acq.status, 0, `acquire 失败: ${acq.stderr || acq.stdout}`);
    const acqInfo = JSON.parse(acq.stdout) as { ok: boolean; token: string; path: string };
    assert.equal(acqInfo.ok, true);
    assert.equal(acqInfo.path, lockPath);
    const again = spawnSync(py, [script, "acquire", "--db", fx.file, "--purpose", "second"], { encoding: "utf8" });
    assert.equal(again.status, 2, "并发 acquire 应被原子锁拒绝");
    const statusCli = spawnSync(py, [script, "status", "--db", fx.file], { encoding: "utf8" });
    assert.equal(statusCli.status, 0);
    assert.match(statusCli.stdout, /"active": true/);
    const covCli = await historyCoverage("/nonexistent");
    assert.equal(covCli.error_code, "maintenance", "运行时应识别脚本维护锁");
    const badRelease = spawnSync(py, [script, "release", "--db", fx.file, "--token", "wrong"], { encoding: "utf8" });
    assert.equal(badRelease.status, 2);
    const rel = spawnSync(py, [script, "release", "--db", fx.file, "--token", acqInfo.token], { encoding: "utf8" });
    assert.equal(rel.status, 0, rel.stderr || rel.stdout);
    const covAfter = await historyCoverage("/nonexistent");
    assert.equal(covAfter.available, true, "脚本释放维护锁后应恢复读取");
    const hint = spawnSync(
      py,
      ["-c", "import sys; sys.path.insert(0, sys.argv[1]); from maintenance_lock import write_conflict_hint; print(write_conflict_hint('/x/astock.db', 'lock conflict'))", path.join(REPO, "scripts", "astock")],
      { encoding: "utf8" },
    );
    assert.equal(hint.status, 0, hint.stderr);
    assert.match(hint.stdout, /停止服务|维护锁/);
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    if (savedLock === undefined) delete process.env.ASTOCK_HISTORY_LOCK_FILE;
    else process.env.ASTOCK_HISTORY_LOCK_FILE = savedLock;
    if (savedPurpose === undefined) delete process.env.ASTOCK_HISTORY_NEG_TTL_MS;
    else process.env.ASTOCK_HISTORY_NEG_TTL_MS = savedPurpose;
    await fx.cleanup();
  }
});

test("DuckDB 双向锁:运行时读连接占用时写入进程失败;优雅关闭后可写", async () => {
  const fx = await makeFixture(
    [
      `CREATE TABLE probe(id INTEGER)`,
      `INSERT INTO probe VALUES (1)`,
    ],
    { applyEnv: false },
  );
  try {
    await setDuckEnv(fx.file);
    const rows = await duckQuery("SELECT COUNT(*) AS n FROM probe");
    assert.equal(Number(rows[0]?.n), 1);
    const writer = `
      import { DuckDBInstance } from "@duckdb/node-api";
      const inst = await DuckDBInstance.create(process.argv[1]);
      const conn = await inst.connect();
      await conn.run("CREATE TABLE IF NOT EXISTS write_probe(x INTEGER)");
      console.log("WROTE");
      conn.closeSync(); inst.closeSync();
    `;
    const r1 = spawnSync(process.execPath, ["--input-type=module", "-e", writer, fx.file], {
      cwd: ORCH, encoding: "utf8", timeout: 8000,
    });
    assert.notEqual(r1.status, 0, "只读连接占用时写入应失败");
    assert.match(`${r1.stderr}
${r1.stdout}`, /lock|conflict|占用|锁定/i);
    await closeHistoryDuckDb();
    const r2 = spawnSync(process.execPath, ["--input-type=module", "-e", writer, fx.file], {
      cwd: ORCH, encoding: "utf8", timeout: 8000,
    });
    assert.equal(r2.status, 0, `关闭读连接后应可写: ${r2.stderr || r2.stdout}`);
    assert.match(r2.stdout, /WROTE/);
  } finally {
    await fx.cleanup();
  }
});

test("异步查询非阻塞事件循环;并发串行正确;取消与超时中断并丢弃连接", async () => {
  const fx = await makeFixture(["CREATE TABLE t(x INTEGER)", "INSERT INTO t VALUES (1),(2),(3)"]);
  const savedNeg = process.env.ASTOCK_HISTORY_NEG_TTL_MS;
  try {
    // 1) 慢查询期间事件循环保持响应(setInterval 继续运行,主线程波动很小)
    let ticks = 0;
    let maxLag = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      maxLag = Math.max(maxLag, now - last - 10);
      last = now;
      ticks += 1;
    }, 10);
    const t0 = Date.now();
    const slow = await duckQuery(
      "SELECT COUNT(*) AS n FROM range(6000000) a(x) WHERE sin(a.x) > 0.5",
      [],
      { timeoutMs: 15_000 },
    );
    const dur = Date.now() - t0;
    clearInterval(timer);
    assert.ok(Number(slow[0]?.n) > 0);
    assert.ok(ticks >= 2, `慢查询(${dur}ms)期间事件循环应有多次 tick,实际 ${ticks}`);
    assert.ok(maxLag < 250, `事件循环最大延迟 ${maxLag}ms 过高(查询 ${dur}ms)`);

    // 2) 并发查询走单连接串行队列,结果不串
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => duckQuery("SELECT ? AS i", [i])),
    );
    assert.deepEqual(results.map((r) => Number(r[0]?.i)), [0, 1, 2, 3, 4, 5, 6, 7]);

    // 3) AbortSignal:中断查询并丢弃坏连接,下一次查询自动重开
    const ac = new AbortController();
    const abortP = duckQuery(
      "SELECT COUNT(*) AS n FROM range(12000000) a(x) WHERE sin(a.x) > 0.5",
      [],
      { signal: ac.signal, timeoutMs: 15_000 },
    );
    setTimeout(() => ac.abort(), 40);
    await assert.rejects(
      abortP,
      (e: unknown) => e instanceof HistoryDbError && e.code === "aborted",
    );
    const ok = await duckQuery("SELECT 7 AS x", [], { timeoutMs: 2000 });
    assert.equal(Number(ok[0]?.x), 7);

    // 4) 查询超时:interrupt + 负缓存短暂命中 + 过期后重开可用
    process.env.ASTOCK_HISTORY_NEG_TTL_MS = "120";
    await assert.rejects(
      () => duckQuery(
        "SELECT COUNT(*) AS n FROM range(12000000) a(x) WHERE sin(a.x) > 0.5",
        [],
        { timeoutMs: 60 },
      ),
      (e: unknown) => e instanceof HistoryDbError && e.code === "timeout",
    );
    await assert.rejects(
      () => duckQuery("SELECT 1 AS x", [], { timeoutMs: 2000 }),
      (e: unknown) => e instanceof HistoryDbError && e.code === "timeout",
      "负缓存窗口内应快速失败",
    );
    await new Promise((r) => setTimeout(r, 160));
    const ok2 = await duckQuery("SELECT 9 AS x", [], { timeoutMs: 2000 });
    assert.equal(Number(ok2[0]?.x), 9);
  } finally {
    if (savedNeg === undefined) delete process.env.ASTOCK_HISTORY_NEG_TTL_MS;
    else process.env.ASTOCK_HISTORY_NEG_TTL_MS = savedNeg;
    await fx.cleanup();
  }
});

test("DuckDB 路径逐级符号链接被拒且不泄露绝对路径", async () => {
  const fx = await fullFixture();
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-link-"));
  try {
    const linkFile = path.join(dir2, "link.db");
    fs.symlinkSync(fx.file, linkFile, "file");
    await setDuckEnv(linkFile);
    const cov = await historyCoverage("/nonexistent");
    assert.equal(cov.available, false);
    assert.equal(cov.error_code, "unavailable");
    assert.match(String(cov.reason), /符号链接/);
    assert.ok(!String(cov.reason).includes(dir2), "错误不得暴露绝对路径");

    const realDir = path.join(dir2, "real");
    fs.mkdirSync(realDir);
    fs.copyFileSync(fx.file, path.join(realDir, "a.db"));
    const linkDir = path.join(dir2, "dirlink");
    fs.symlinkSync(realDir, linkDir, "dir");
    await setDuckEnv(path.join(linkDir, "a.db"));
    const cov2 = await historyCoverage("/nonexistent");
    assert.equal(cov2.available, false);
    assert.equal(cov2.error_code, "unavailable");
    assert.match(String(cov2.reason), /符号链接/);
    const daily = await readHistoryDaily("/nonexistent", "2026-12-28");
    assert.equal(daily.available, false);
    assert.match(String(daily.reason), /符号链接/);
  } finally {
    await setDuckEnv(null);
    await fx.cleanup();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("sanitizeHistoryError:锁冲突统一改写;未设置环境变量时走旧 .local/history 回退", async () => {
  const lockMsg = new Error('IO Error: Could not set lock on file "/tmp/x/a.db": Conflicting lock is held');
  assert.equal(sanitizeHistoryError(lockMsg, "/tmp/x/a.db"), "历史数据库被其他进程占用/锁定(只读连接不可用)");
  assert.equal(sanitizeHistoryError(new Error("boom /tmp/x/a.db detail"), "/tmp/x/a.db"), "boom <history-db> detail");

  await setDuckEnv(null);
  assert.equal(isDuckDbHistoryEnabled(), false);
  assert.equal(historyDuckDbPath(), null);
  assert.equal(duckDbGeneration(), "legacy");
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-legacy-"));
  try {
    const cov = await historyCoverage(dataRoot);
    assert.equal(cov.available, false);
    assert.equal(cov.pack_dir, path.join(dataRoot, "history", "pack-20261224-v2"));
    assert.equal(cov.derived_path, path.join(dataRoot, "history", "derived.sqlite3"));
    assert.deepEqual(await readHistoryTradingDays(dataRoot, "2026-12-28", 5), []);
    assert.equal((await historyStoreHealth(dataRoot)).status, "skip");
    assert.equal((await readHistoryDaily(dataRoot, "2026-12-28")).available, false);
    assert.match(String((await readHistoryDaily(dataRoot, "2026-12-28")).reason), /历史派生库不可用/);
    assert.equal(await historyEndpointResult(dataRoot, "em_daily_dragon_tiger", { trade_date: "2026-12-25" }, NOW_AFTER), null);
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("review_tiers DuckDB:过去日期直接读历史池与前两交易日,不再走 em_zt_pool/tx_kline 实时", async () => {
  const fx = await fullFixture();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-tiers-"));
  try {
    fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
    fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
    const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
    fs.mkdirSync(scripts, { recursive: true });
    const callsPath = path.join(repo, "calls.log");
    const fake = `import json, sys
ep = sys.argv[sys.argv.index('--endpoint') + 1]
open(${JSON.stringify(callsPath)}, 'a', encoding='utf-8').write(ep + '\\n')
env = {"script": ep, "symbol": "MARKET", "market": "CN", "status": "failed",
       "fetched_at": "2026-12-29T10:00:00+08:00", "primary_source": "fake",
       "used_sources": ["fake"], "evidence": [], "extra": {},
       "errors": [{"source": "fake", "error": "fake failed"}], "missing": []}
print(json.dumps(env))
`;
    fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), fake, { mode: 0o700 });
    const dataRoot = path.join(repo, ".local");
    fs.mkdirSync(dataRoot, { recursive: true });
    const py = process.env.VRA_PYTHON?.trim() || detectPython(REPO) || detectPython(path.join(REPO, "..")) || "python3";
    const ctx = { repoRoot: repo, dataRoot, python: py, node: process.execPath };
    const r = await reviewTiers(ctx, { date: "2026-12-28" }, new AbortController().signal, NOW_AFTER);
    assert.equal(r.date, "2026-12-28");
    assert.deepEqual(r.prev_dates, ["2026-12-25", "2026-12-24"]);
    assert.equal(r.total, 3);
    assert.equal(r.cached, true);
    assert.equal(r.fetched_at, "2026-12-28T15:04:36+08:00");
    const byIndustry = new Map(r.groups.map((g) => [g.industry, g]));
    assert.deepEqual(
      ["半导体", "银行", "未分类"].map((k) => [k, byIndustry.get(k)?.today, byIndustry.get(k)?.prev]),
      [["半导体", 1, [1, 1]], ["银行", 1, [1, 0]], ["未分类", 1, [1, 2]]],
    );
    assert.ok(r.gaps.some((g) => g.includes("同花顺题材标签没取到")), "只有题材标签走实时且失败");
    const calls = fs.readFileSync(callsPath, "utf8").split("\n").filter(Boolean);
    assert.deepEqual(calls, ["ths_hot_reason"], "历史池与交易日历不得调用 em_zt_pool / tx_kline");
  } finally {
    await fx.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

/** 假实时取数器:记录每次子进程调用;日历返回固定业务日 2026-12-28(非交易日口径,不依赖本机时钟) */
function fakeFetchRepo(): {
  ctx: ServiceContext;
  calls: () => { ep: string; args: Record<string, unknown> }[];
  cleanup: () => void;
} {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-duck-fetch-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const callsPath = path.join(repo, "calls.log");
  const fake = `import json, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1]
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
with open(${JSON.stringify(callsPath)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': ep, 'args': args}, ensure_ascii=False) + '\\n')
def ev(field, value, period):
    return {'id': 'ev-' + field, 'symbol': 'MARKET', 'market': 'CN', 'field': field, 'value': value,
            'unit': 'x', 'currency': 'n/a', 'period': period, 'as_of': period, 'source': 'fake',
            'endpoint': ep, 'fetched_at': '2026-12-29T10:00:00+08:00',
            'adjustment': 'not_applicable', 'raw_ref': None}
if ep == 'fetch_trade_calendar':
    evs = [
        ev('last_trading_day', '2026-12-28', '2026-12-28'),
        ev('previous_trading_day', '2026-12-25', '2026-12-25'),
        ev('is_today_trading_day', False, '2026-12-28'),
        ev('session_phase', 'non_trading_day', '2026-12-28'),
    ]
else:
    evs = [ev('fake_marker', 1, '2026-12-29')]
env = {'script': ep, 'symbol': 'MARKET', 'market': 'CN', 'status': 'ok',
       'fetched_at': '2026-12-29T10:00:00+08:00', 'primary_source': 'fake',
       'used_sources': ['fake'], 'evidence': evs, 'extra': {'live_fake': True},
       'errors': [], 'missing': []}
print(json.dumps(env, ensure_ascii=False))
`;
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), fake, { mode: 0o700 });
  // fetch_trade_calendar 是 legacy 脚本(不经过 fetch_endpoint.py),页面上下文探针要能走通
  const calendarFake = `import json, sys
with open(${JSON.stringify(callsPath)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': 'fetch_trade_calendar', 'args': {}}, ensure_ascii=False) + '\\n')
def ev(field, value, period):
    return {'id': 'ev-' + field, 'symbol': 'MARKET', 'market': 'CN', 'field': field, 'value': value,
            'unit': 'x', 'currency': 'n/a', 'period': period, 'as_of': period, 'source': 'fake',
            'endpoint': 'fetch_trade_calendar', 'fetched_at': '2026-12-29T10:00:00+08:00',
            'adjustment': 'not_applicable', 'raw_ref': None}
env = {'script': 'fetch_trade_calendar', 'symbol': '300308', 'market': 'CN', 'status': 'ok',
       'fetched_at': '2026-12-29T10:00:00+08:00', 'primary_source': 'fake',
       'used_sources': ['fake'],
       'evidence': [
           ev('last_trading_day', '2026-12-28', '2026-12-28'),
           ev('previous_trading_day', '2026-12-25', '2026-12-25'),
           ev('is_today_trading_day', False, '2026-12-28'),
           ev('session_phase', 'non_trading_day', '2026-12-28'),
       ],
       'extra': {'live_fake': True}, 'errors': [], 'missing': []}
print(json.dumps(env, ensure_ascii=False))
`;
  fs.writeFileSync(path.join(scripts, "fetch_trade_calendar.py"), calendarFake, { mode: 0o700 });
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  const py = process.env.VRA_PYTHON?.trim() || detectPython(REPO) || detectPython(path.join(REPO, "..")) || "python3";
  return {
    ctx: { repoRoot: repo, dataRoot, python: py, node: process.execPath },
    calls: () => {
      try {
        return fs.readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean)
          .map((l) => JSON.parse(l) as { ep: string; args: Record<string, unknown> });
      } catch {
        return [];
      }
    },
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

test("fetchEndpoint 历史分流 gate:date/trade_date 命中 DuckDB;fresh 仍读 DB;今日/非交易日/未覆盖走实时", async () => {
  const fx = await fullFixture();
  const live = fakeFetchRepo();
  try {
    // date_compact(上下文注入的中间写法)也能被历史适配层识别
    assert.ok(await historyEndpointResult("/nonexistent", "em_zt_pool", { date_compact: "20261228" }, NOW_AFTER));

    for (const [endpoint, args, binding] of [
      ["em_zt_pool", { date: "20261228" }, "duckdb"],
      ["em_zb_pool", { date: "2026-12-28" }, "duckdb"],
      ["em_dt_pool", { date: "20261228", limit: 10 }, "duckdb"],
      ["em_yzt_pool", { date: "20261228" }, "duckdb"],
      ["em_limit_up_sentiment", { date: "20261228" }, "duckdb"],
      ["em_daily_dragon_tiger", { trade_date: "2026-12-25" }, "duckdb-lhb"],
    ] as const) {
      const r = await fetchEndpoint(live.ctx, { endpoint, args: { ...args } });
      const extra = (r.envelope as { extra?: Record<string, unknown> }).extra ?? {};
      assert.equal(extra.raw_binding, binding, `${endpoint} 应命中 DuckDB 历史分流`);
      assert.equal(extra.archive_derived, true);
      assert.equal(r.cached, true);
    }
    assert.deepEqual(live.calls(), [], "命中历史库不得启动实时取数子进程");

    const liveMarker = (r: FetchResult) => (r.envelope as { extra?: Record<string, unknown> }).extra?.live_fake === true;

    // fresh 只绕过快照缓存重新读取来源:已定稿日期仍读 DuckDB 主口径,不触发实时取数
    const fresh = await fetchEndpoint(live.ctx, {
      endpoint: "em_zt_pool", args: { date: "20261228" }, consistency: { mode: "fresh" },
    });
    const freshExtra = (fresh.envelope as { extra?: Record<string, unknown> }).extra ?? {};
    assert.equal(freshExtra.raw_binding, "duckdb", "fresh 不应切回实时口径");
    assert.equal(freshExtra.archive_derived, true);
    assert.deepEqual(live.calls(), [], "fresh 读 DB 不得启动实时取数子进程");

    // 今日(北京时间当天,且历史库未覆盖今天):不命中历史库
    const todayCompact = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replaceAll("-", "");
    const today = await fetchEndpoint(live.ctx, { endpoint: "em_zt_pool", args: { date: todayCompact } });
    assert.ok(liveMarker(today), "今日日期应走实时");
    assert.equal((today.envelope as { extra?: Record<string, unknown> }).extra?.provisional, true, "实时回退标 provisional");

    // 非交易日(不在 trading_calendar)
    const weekend = await fetchEndpoint(live.ctx, { endpoint: "em_zt_pool", args: { date: "20261226" } });
    assert.ok(liveMarker(weekend), "非交易日应走实时");

    // 覆盖范围外
    const uncovered = await fetchEndpoint(live.ctx, { endpoint: "em_zt_pool", args: { date: "20250101" } });
    assert.ok(liveMarker(uncovered), "未覆盖日期应走实时");

    assert.deepEqual(live.calls().map((c) => c.ep), ["em_zt_pool", "em_zt_pool", "em_zt_pool"]);
  } finally {
    live.cleanup();
    await fx.cleanup();
  }
});

test("SnapshotScope:legacy 旧快照不被 DuckDB 作用域命中;DuckDB 历史命中按同一作用域读写", async () => {
  const fx = await fullFixture();
  const live = fakeFetchRepo();
  try {
    const baseKey = snapshotKey("em_zt_pool", "", { date: "20261228" });
    const legacyEnvelope = {
      script: "em_zt_pool", symbol: "MARKET", market: "CN", status: "ok",
      fetched_at: "2026-12-01T00:00:00+08:00", primary_source: "legacy", used_sources: ["legacy"],
      evidence: [{
        id: "ev-legacy", symbol: "MARKET", market: "CN", field: "legacy_marker", value: 1,
        unit: "x", currency: "n/a", period: "2026-12-28", as_of: "2026-12-28", source: "legacy",
        endpoint: "em_zt_pool", fetched_at: "2026-12-01T00:00:00+08:00", adjustment: "not_applicable", raw_ref: null,
      }],
      extra: { raw_binding: "archive-pack", legacy_marker: true }, errors: [], missing: [],
    };
    const legacyPayload: FetchResult = {
      envelope: legacyEnvelope, exit_code: 0, out_dir: "legacy", duration_ms: 1, stderr_tail: "",
      cached: false, fetched_at: "2026-12-01T00:00:00.000Z",
    };
    assert.ok(writeSnapshot(live.ctx.dataRoot, baseKey, { endpoint: "em_zt_pool", symbol: "" }, legacyPayload, () => true));

    const r = await fetchEndpoint(live.ctx, { endpoint: "em_zt_pool", args: { date: "20261228" } });
    const extra = (r.envelope as { extra?: Record<string, unknown> }).extra ?? {};
    assert.equal(extra.raw_binding, "duckdb", "启用 DuckDB 后命中历史库,不被旧无作用域快照遮蔽");
    assert.equal(extra.legacy_marker, undefined);
    assert.deepEqual(live.calls(), [], "命中历史库不得启动实时取数子进程");

    const legacyAfter = readSnapshot<FetchResult>(live.ctx.dataRoot, baseKey);
    assert.equal((legacyAfter?.payload.envelope as { extra?: Record<string, unknown> }).extra?.legacy_marker, true, "旧无作用域快照保持不动");

    const scope = { namespace: "duckdb-v2", source: "history_duckdb", version: duckDbGeneration() };
    const scopedKey = snapshotKey("em_zt_pool", "", { date: "20261228" }, scope);
    const scoped = readSnapshot<FetchResult>(live.ctx.dataRoot, scopedKey);
    assert.ok(scoped, "DuckDB 历史命中写入带作用域的快照");
    assert.equal(scoped.namespace, "duckdb-v2");
    assert.equal(scoped.source, "history_duckdb");
    assert.equal(scoped.version, scope.version);
    assert.equal((scoped.payload.envelope as { extra?: Record<string, unknown> }).extra?.raw_binding, "duckdb");

    resetSnapshotMemory();
    const r2 = await fetchEndpoint(live.ctx, { endpoint: "em_zt_pool", args: { date: "20261228" } });
    assert.equal(r2.cached, true);
    assert.equal((r2.envelope as { extra?: Record<string, unknown> }).extra?.raw_binding, "duckdb");
    assert.deepEqual(live.calls(), []);
  } finally {
    live.cleanup();
    await fx.cleanup();
  }
});

test("SnapshotScope:DuckDB 历史失败时 stale 兜底与正常写入使用同一作用域快照键", async () => {
  const live = fakeFetchRepo();
  try {
    await setDuckEnv(path.join(os.tmpdir(), `vra-duck-missing-${process.pid}-${Date.now()}.db`));
    const scope = { namespace: "duckdb-v2", source: "history_duckdb", version: duckDbGeneration() };
    const key = snapshotKey("em_zt_pool", "", { date: "20261228" }, scope);
    const payload: FetchResult = {
      envelope: {
        script: "em_zt_pool", symbol: "MARKET", market: "CN", status: "partial",
        fetched_at: "2026-12-28T15:00:00+08:00", primary_source: "archive-derived", used_sources: ["archive-derived"],
        evidence: [{
          id: "ev-scope", symbol: "MARKET", market: "CN", field: "limit_up_pool_count", value: 1,
          unit: "只", currency: "n/a", period: "2026-12-28", as_of: "2026-12-28", source: "archive-derived",
          endpoint: "em_zt_pool", fetched_at: "2026-12-28T15:00:00+08:00", adjustment: "not_applicable", raw_ref: null,
        }],
        extra: { raw_binding: "duckdb" }, errors: [], missing: [],
      },
      exit_code: 2, out_dir: "astock.db#zt_pool", duration_ms: 1, stderr_tail: "", cached: true,
      fetched_at: "2026-12-28T15:00:00+08:00",
    };
    assert.ok(writeSnapshot(live.ctx.dataRoot, key, { endpoint: "em_zt_pool", symbol: "", ...scope }, payload, () => true, { partial: true }));
    const saved = readSnapshot<FetchResult>(live.ctx.dataRoot, key)!;
    const oldIso = new Date(Date.now() - 5 * 60_000).toISOString();
    updateSnapshotRow(live.ctx.dataRoot, key, { fetched_at: oldIso, payload: JSON.stringify({ ...saved, fetched_at: oldIso }) });
    resetSnapshotMemory();
    resetFetchBreaker();

    const r = await fetchEndpoint(live.ctx, { endpoint: "em_zt_pool", args: { date: "20261228" } });
    assert.equal(r.cached, true, "历史库失败时返回带作用域旧快照");
    assert.equal(r.stale, true);
    assert.equal(r.fetched_at, oldIso);
    assert.match(String(r.stale_reason), /历史库/);
    assert.deepEqual(live.calls(), [], "不应回落到实时取数");
  } finally {
    live.cleanup();
    await setDuckEnv(null);
  }
});

test("pageQuery review:历史业务日下带 date 的池块经 fetchEndpoint 命中 DuckDB,实时块照常走取数器", async () => {
  const fx = await fullFixture();
  const live = fakeFetchRepo();
  try {
    const r = await pageQuery(live.ctx, { query: "review" }, {
      log: () => {},
      timeouts: { contextMs: 8_000, blockMs: 8_000, deadlineMs: 20_000 },
    });
    assert.equal((r.context as Record<string, unknown> | null)?.review_date, "2026-12-28");
    for (const id of ["sentiment", "zt_pool", "yzt"]) {
      const b = r.blocks.find((x) => x.id === id)!;
      const extra = (b.envelope as { extra?: Record<string, unknown> } | undefined)?.extra ?? {};
      assert.equal(b.status, "ok", `${id} 应命中历史库:${b.error ?? ""}`);
      assert.equal(extra.archive_derived, true);
      assert.equal(extra.raw_binding, "duckdb");
    }
    const calls = live.calls();
    const eps = calls.map((c) => c.ep);
    for (const histEp of ["em_limit_up_sentiment", "em_zt_pool", "em_yzt_pool"]) {
      assert.ok(!eps.includes(histEp), `命中历史库的端点不应起实时取数:${histEp}`);
    }
    assert.ok(eps.includes("em_market_breadth"), "不带业务日的实时块照常取数");
    assert.ok(eps.includes("em_board_fund_flow"), "不带业务日的实时块照常取数");
    // 2026-12-28 无 LHB 行且该夹具没有表级完成标记 → 未覆盖,回落实时取数(不伪造空集)
    const dragon = calls.find((c) => c.ep === "em_daily_dragon_tiger");
    assert.ok(dragon, "无表级完成标记时 2026-12-28 无 LHB 应回落实时取数");
    assert.deepEqual(dragon!.args, { trade_date: "2026-12-28" }, "上下文 date 按 injectAs 改名为 trade_date");
  } finally {
    live.cleanup();
    await fx.cleanup();
  }
});

// 防止 import 清单里的未使用项被误删:确认导出名存在(性能回退路径依赖)
test("history_store 导出包含 readHistoryTradingDays", async () => {
  assert.equal(typeof readHistoryTradingDays, "function");
});
