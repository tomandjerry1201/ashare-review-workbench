import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import "../src/finance/register.ts";
import "../src/finance/register_tasks.ts";
import { FINANCE_LEDGER_KINDS } from "../src/finance/ledger_kinds.ts";
import {
  deriveFloatMv,
  inferStFromText,
  isStRow,
  normalizeSealTime,
  parseIncludeSt,
  sortStockReviewRows,
  stockReview,
  type StockReviewRow,
} from "../src/finance/shortline/stock_review.ts";
import { buildReturns, correlateStocks, leadLag, makeCalcStock, poolSyncEvents, seesawStats } from "../src/finance/shortline/stock_review_linkage_calc.ts";
import { HISTORY_DB_ENV, closeHistoryDuckDb, resetHistoryDuckDb } from "../src/finance/history_duckdb.ts";
import { resetMinuteCaches } from "../src/finance/shortline/stock_review_minute.ts";
import { ServiceError } from "../src/service.ts";
import { listViews } from "../src/views.ts";
import {
  createDuckDb,
  d,
  makeFakeRepo,
  num,
  sq,
  type FakeRepo,
} from "./helpers/stock_review_fixture.ts";

const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const sig = () => new AbortController().signal;

function fixtureStatements(): string[] {
  const stmts: string[] = [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES
      (${d("2023-12-29")},1,'test'),(${d("2024-01-02")},2,'test'),
      (${d("2026-08-05")},3,'test'),(${d("2026-08-06")},4,'test'),(${d("2026-08-07")},5,'test')`,
    `CREATE TABLE daily(
      code VARCHAR, market VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT, is_suspended SMALLINT,
      pre_close DOUBLE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, pct_chg DOUBLE,
      amplitude DOUBLE, avg_price DOUBLE, limit_rule VARCHAR, volume DOUBLE, amount DOUBLE,
      volume_ratio_5d DOUBLE, turnover_rate DOUBLE, open_auction_amount DOUBLE, close_auction_amount DOUBLE,
      auction_amount_ratio DOUBLE, float_mv DOUBLE, total_mv DOUBLE
    )`,
    `CREATE TABLE zt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE, 封单金额 DOUBLE,
      首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停原因 VARCHAR,
      连续涨停天数 BIGINT, 几天几板 VARCHAR, 板型 VARCHAR, 涨停成交额_万 DOUBLE, 涨停最大封单额_万 DOUBLE,
      封成比 DOUBLE, 封单量 DOUBLE, 原因揭秘 VARCHAR, 抓取时间 VARCHAR, 当日收盘 DOUBLE, 当日涨跌幅 DOUBLE, 收盘校验 VARCHAR
    )`,
    `CREATE TABLE zb_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE, 首次涨停时间 VARCHAR,
      最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停成交额_万 DOUBLE, 涨停最大封单额_万 DOUBLE,
      原因揭秘 VARCHAR, 抓取时间 VARCHAR, 数据源 VARCHAR, 更新时间 VARCHAR, 收盘价 DOUBLE, 涨跌幅 DOUBLE, 待补标记 VARCHAR
    )`,
    `CREATE TABLE dt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 所属行业 VARCHAR, 封单金额 DOUBLE,
      首次跌停时间 VARCHAR, 最近跌停时间 VARCHAR, 跌停打开次数 BIGINT, 短线主题名称 VARCHAR,
      连续跌停天数 BIGINT, 板型 VARCHAR, 封单量 DOUBLE, 封成比 DOUBLE, 原因揭秘 VARCHAR, 是否ST BIGINT,
      收盘价 DOUBLE, 涨跌幅 DOUBLE, 成交额 DOUBLE, 换手率 DOUBLE, 流通市值 DOUBLE, 数据源 VARCHAR, 抓取时间 VARCHAR
    )`,
    `CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE)`,
    `CREATE TABLE ref_eastmoney_pool(
      trade_date DATE, pool_type VARCHAR, code VARCHAR, name VARCHAR, market VARCHAR, close DOUBLE, pct_chg DOUBLE,
      turnover_rate DOUBLE, amount DOUBLE, total_mv DOUBLE, float_mv DOUBLE, industry VARCHAR,
      first_limit_time VARCHAR, last_limit_time VARCHAR, open_times BIGINT, board_count BIGINT,
      reason VARCHAR, is_st BOOLEAN, fetched_at VARCHAR
    )`,
  ];

  const daily = (o: {
    code: string; date: string; name?: string; pct: number | null; close?: number; open?: number; high?: number; low?: number;
    pre_close?: number; volume?: number; amount?: number; turnover?: number | null; volume_ratio?: number | null;
    open_auction?: number | null; close_auction?: number | null; auction_ratio?: number | null;
    float_mv?: number | null; total_mv?: number | null; suspended?: number; is_st?: number; market?: string;
    amplitude?: number | null; avg_price?: number | null; limit_rule?: string | null;
  }) =>
    `INSERT INTO daily VALUES (${sq(o.code)},${sq(o.market ?? (o.code.startsWith("6") ? "SH" : "SZ"))},${d(o.date)},${sq(o.name ?? `股${o.code}`)},${num(o.is_st ?? 0)},${num(o.suspended ?? 0)},${num(o.pre_close ?? 10)},${num(o.open ?? 10)},${num(o.high ?? 11)},${num(o.low ?? 9)},${num(o.close ?? 10)},${num(o.pct)},${num(o.amplitude ?? 2)},${num(o.avg_price ?? 10.2)},${sq(o.limit_rule ?? "main_10")},${num(o.volume ?? 1000000)},${num(o.amount ?? 10000000)},${num(o.volume_ratio ?? 1.2)},${num(o.turnover ?? 5)},${num(o.open_auction ?? null)},${num(o.close_auction ?? null)},${num(o.auction_ratio ?? null)},${num(o.float_mv ?? null)},${num(o.total_mv ?? null)})`;

  // 2026-08-07:边界与停牌 / 空涨幅
  stmts.push(
    daily({ code: "000001", date: "2026-08-07", name: "平安银行", pct: 1.48, close: 12.32, pre_close: 12.14, volume: 134236006, amount: 1645152043.92, turnover: 0.6917 }),
    daily({ code: "000002", date: "2026-08-07", pct: 5.0, close: 10.5 }), // 严格 >5:排除
    daily({ code: "000003", date: "2026-08-07", pct: -5.0, close: 9.5 }), // 严格 <-5:排除
    daily({ code: "000004", date: "2026-08-07", pct: 5.0001, close: 10.5 }),
    daily({ code: "000005", date: "2026-08-07", pct: -5.0001, close: 9.5 }),
    daily({ code: "000006", date: "2026-08-07", pct: 9.5, suspended: 1 }), // 停牌排除
    daily({ code: "000007", date: "2026-08-07", pct: null }), // 涨幅为空排除
    // 涨停池
    daily({ code: "600001", date: "2026-08-07", name: "甲 涨停", pct: 10.01, close: 11, volume: 10_000_000, turnover: 5, float_mv: null, amount: 110000000 }),
    daily({ code: "600002", date: "2026-08-07", name: "乙涨停", pct: 10.0, close: 20, volume: 1_000_000, turnover: 2, float_mv: null }),
    daily({ code: "600003", date: "2026-08-07", pct: 9.9, close: 30, volume: 500_000, turnover: 3, float_mv: null }),
    daily({ code: "600004", date: "2026-08-07", pct: 10.02, close: 40, volume: 200_000, turnover: 4, float_mv: null }),
    // 炸板池
    daily({ code: "600010", date: "2026-08-07", pct: 6.5, close: 15, volume: 1_000_000, turnover: 5 }),
    daily({ code: "600011", date: "2026-08-07", pct: 4.0, close: 10, volume: 1_000_000, turnover: 5 }),
    // 跌停池
    daily({ code: "600020", date: "2026-08-07", pct: -10, close: 5, volume: 10_000_000, turnover: 1.5, float_mv: null }),
  );
  // 2026-08-06:竞价金额有值;以及前一日涨停池(用于 zb.prev_boards)
  stmts.push(
    daily({ code: "600001", date: "2026-08-06", pct: 10, close: 10, open_auction: 1234500, close_auction: null }),
    daily({ code: "600010", date: "2026-08-06", pct: 10, close: 12, open_auction: 1234500 }),
  );
  // 2023-12-29(三池历史起点之前,但 daily 有数据)
  stmts.push(
    daily({ code: "000001", date: "2023-12-29", name: "平安银行", pct: 6.0, close: 9.5 }),
  );
  // 2024-01-02:ST 过滤专用夹具(默认剔除;include_st=1 才展示/统计)
  stmts.push(
    daily({ code: "600090", date: "2024-01-02", name: "ST日线", pct: 10.0, close: 11, is_st: 1 }),
    daily({ code: "600091", date: "2024-01-02", name: "正常涨停", pct: 10.0, close: 11 }),
    daily({ code: "600094", date: "2024-01-02", name: "ST异动", pct: 6.5, close: 10.65, is_st: 1 }),
    daily({ code: "600095", date: "2024-01-02", name: "正常异动", pct: 6.2, close: 10.62 }),
    daily({ code: "600096", date: "2024-01-02", name: "正常下跌", pct: -6.5, close: 9.35 }),
    daily({ code: "600098", date: "2024-01-02", name: "ST炸板日线", pct: 7.0, close: 10.7, is_st: 1 }),
  );
  stmts.push(`INSERT INTO zt_pool VALUES
    ('20240102','600090','ST日线','1',11,10000,'09:30:00','09:30:00',0,'ST板块反弹',1,'1天1板','换手板',100,10,0.5,100,'ST日线原因','x',11,10.0,'ok'),
    ('20240102','600091','正常涨停','1',11,10000,'09:31:00','09:31:00',0,'芯片',1,'1天1板','换手板',100,10,0.5,100,'正常原因','x',11,10.0,'ok'),
    ('20240102','600092','*ST名称股','1',5,5000,'09:32:00','09:32:00',0,'军工',1,'1天1板','换手板',50,5,0.5,50,'名称兜底','x',5,10.0,'ok'),
    ('20240102','600093','正常无日线','1',8,8000,'09:33:00','09:33:00',0,'化工',1,'1天1板','换手板',80,8,0.5,80,'无日线正常','x',8,10.0,'ok'),
    ('20240102','600097','原因含ST板块','1',6,6000,'09:34:00','09:34:00',0,'ST板块反弹',1,'1天1板','换手板',60,6,0.5,60,'原因兜底','x',6,10.0,'ok')`);
  stmts.push(`INSERT INTO zb_pool VALUES
    ('20240102','600098','ST炸板日线','1',10.7,'09:40:00','10:00:00',1,100,50,'炸板原因','x','src','x',10.7,7.0,NULL),
    ('20240102','600099','正常炸板','0',9.8,'09:50:00','11:00:00',2,80,30,'正常炸板原因','x','src','x',9.8,5.5,NULL)`);
  stmts.push(`INSERT INTO dt_pool VALUES
    ('20240102','600100','跌停无日线ST','1','银行',1000,'09:30:00','09:30:00',0,'题材',1,'一字板',100,0.5,'跌停原因',1,5,-10,100000,1.0,NULL,'src','x'),
    ('20240102','600101','普通跌停','1','银行',2000,'09:31:00','09:31:00',0,'题材',1,'换手板',200,0.5,'跌停原因',0,5,-10,200000,2.0,NULL,'src','x')`);

  stmts.push(`INSERT INTO zt_pool VALUES
    ('20260807','600004','丁涨停','1',40,50000,'09:35:00','09:35:00',0,'算力',3,'3天3板','换手板',300,50,0.5,1000,'丁原因','x',40,10.02,'ok'),
    ('20260807','600001','甲涨停','1',11,100000,'09:25:00','09:25:00',0,'芯片.算力',2,'2天2板','一字板',100,20,0.4,2000,'甲原因','x',11,10.01,'ok'),
    ('20260807','600002','乙涨停','0',20,200000,'093000','10:15',2,'芯片',1,'1天1板','换手板',200,30,0.5,3000,'乙原因','x',20,10.0,'ok'),
    ('20260807','600003','丙涨停','1',30,NULL,NULL,NULL,NULL,'军工',1,'1天1板','换手板',NULL,NULL,NULL,NULL,'丙原因','x',30,9.9,'ok'),
    ('20260806','600010','炸板股','0',12,0,'09:25:00','09:25:00',0,'旧涨停',2,'2天2板','换手板',100,10,0.5,100,'昨','x',12,10,'ok')`);
  stmts.push(`INSERT INTO zb_pool VALUES
    ('20260807','600010','炸板股','0',15,'09:40:00','14:20:00',4,200,100,'炸板原因','x','src','x',14.9,6.5,NULL),
    ('20260807','600011','炸板二','1',10,'10:00:00','10:00:00',1,50,20,'炸板二原因','x','src','x',10,4.0,NULL)`);
  stmts.push(`INSERT INTO dt_pool VALUES
    ('20260807','600020','跌停股','1','银行',100000,'09:30:00','09:30:00',0,'电力.回购',2,'一字板',500,0.6,'个股调整',0,5,-10,1000000,1.5,NULL,'src','x')`);
  stmts.push(`INSERT INTO stock_industry VALUES
    ('600001','申万一级(新浪)','电子',${d("2020-01-01")},NULL),
    ('000004','申万一级(新浪)','计算机',${d("2020-01-01")},NULL),
    ('600020','申万一级(新浪)','公用事业',${d("2020-01-01")},NULL)`);
  stmts.push(`INSERT INTO ref_eastmoney_pool VALUES
    (${d("2026-08-07")},'zt','600002','乙涨停','SZ',20,10.0,2,500000,3000000000,1500000000,'电子','09:30:00','10:15:00',2,1,'1天1板',false,'2026-08-07T09:00:00Z'),
    (${d("2026-08-07")},'zt','600003','丙涨停','SH',30,9.9,4.5,123456,5000000000,3000000000,'国防军工','11:00:00','14:00:00',3,1,'1天1板',false,'2026-08-07T09:00:00Z')`);
  return stmts;
}

let tmpDir = "";
let fake: FakeRepo;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-stock-review-"));
  const dbFile = path.join(tmpDir, "astock.db");
  await createDuckDb(dbFile, fixtureStatements());
  fake = makeFakeRepo();
  process.env[HISTORY_DB_ENV] = dbFile;
  resetMinuteCaches();
  await resetHistoryDuckDb();
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
  resetMinuteCaches();
  fake?.cleanup();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 纯函数
test("时间规范化:HH:MM:SS / HH:MM / HHMMSS(含丢前导 0)/ 非法 → null", () => {
  assert.equal(normalizeSealTime("09:25:00"), "09:25:00");
  assert.equal(normalizeSealTime("9:5:3"), null);
  assert.equal(normalizeSealTime("09:25"), "09:25:00");
  assert.equal(normalizeSealTime("133925"), "13:39:25");
  assert.equal(normalizeSealTime("92500"), "09:25:00");
  assert.equal(normalizeSealTime(93000), "09:30:00");
  assert.equal(normalizeSealTime(""), null);
  assert.equal(normalizeSealTime(null), null);
  assert.equal(normalizeSealTime("25:00:00"), null);
  assert.equal(normalizeSealTime("hello"), null);
});

test("float_mv 推导:close×volume÷(turnover/100);缺项 / 非正数给 null 不填 0", () => {
  assert.equal(deriveFloatMv(11, 10_000_000, 5), 2_200_000_000);
  assert.equal(deriveFloatMv(5, 10_000_000, 1.5), 3_333_333_333.33);
  assert.equal(deriveFloatMv(null, 10, 5), null);
  assert.equal(deriveFloatMv(10, 0, 5), null);
  assert.equal(deriveFloatMv(10, 100, 0), null);
  assert.equal(deriveFloatMv(-1, 100, 5), null);
});

test("排序白名单:非法 sort 回退默认;非法 order 按 desc;null 永远排最后;默认排序按池", () => {
  const row = (code: string, boards: number | null, seal: number | null, first: string | null): StockReviewRow => ({
    code, name: code, market: "SH", industry: null, pct_chg: 10, close: 10, open: 10, high: 10, low: 10, pre_close: 9,
    avg_price: null, amplitude: null, turnover_rate: null, volume: 1, amount: 1, volume_ratio: null,
    open_auction_amount: null, close_auction_amount: null, auction_amount_ratio: null, float_mv: null, total_mv: null,
    float_mv_source: null, is_st: false, limit_rule: null, boards, board_label: null, zt_stat: null, plate_type: null,
    first_seal: first, last_seal: null, open_times: null, seal_fund: seal, max_seal_fund: null, seal_ratio: null,
    seal_volume: null, limit_up_amount: null, reason: null, reason_detail: null, theme: null, close_check: null,
    prev_boards: null, consecutive_down: null,
  });
  const rows = [row("600003", 1, null, "11:00:00"), row("600001", 2, 100, "09:25:00"), row("600004", 3, 50, "09:35:00"), row("600002", 1, 200, "09:30:00")];
  assert.deepEqual(sortStockReviewRows(rows, "zt").map((r) => r.code), ["600004", "600001", "600002", "600003"]);
  assert.deepEqual(sortStockReviewRows(rows, "zt", "seal_fund", "desc").map((r) => r.code), ["600002", "600001", "600004", "600003"]);
  assert.deepEqual(sortStockReviewRows(rows, "zt", "seal_fund", "asc").map((r) => r.code), ["600004", "600001", "600002", "600003"], "null 仍排最后");
  assert.deepEqual(sortStockReviewRows(rows, "zt", "boards", "asc").map((r) => r.code), ["600002", "600003", "600001", "600004"]);
  assert.deepEqual(sortStockReviewRows(rows, "zt", "no_such_field", "asc").map((r) => r.code), ["600004", "600001", "600002", "600003"], "非法 sort 回退默认(方向也按默认)");
  assert.deepEqual(sortStockReviewRows(rows, "zt", "boards", "sideways").map((r) => r.code), ["600004", "600001", "600002", "600003"], "非法 order 按 desc");
});

test("相关性 / 领先滞后 / 同步事件 / 跷跷板纯函数:合成序列结果合理,缺失不填 0", () => {
  // 构造 120 个交易分钟的 1 分钟收益序列(09:31..11:30)
  const times = Array.from({ length: 120 }, (_, i) => {
    const m = 571 + i;
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  });
  const closes = (rets: (number | null)[]) => {
    const bars: { t: string; c: number }[] = [{ t: "09:30", c: 100 }];
    let c = 100;
    for (let i = 0; i < rets.length; i++) {
      const r = rets[i];
      if (r === null) continue; // 缺失分钟:不造 bar,不补 0
      c = c * (1 + r);
      bars.push({ t: times[i]!, c });
    }
    return bars;
  };
  // 基础信号(非零、起伏)
  const sig: number[] = Array.from({ length: 120 }, (_, i) => (i % 7 === 0 ? 0.004 : i % 5 === 0 ? -0.003 : i % 3 === 0 ? 0.002 : -0.001));
  const a = makeCalcStock({ code: "600001", name: "甲", industry: "电子", theme: "芯片", pct_chg: 10, boards: 2, consecutive_down: null, first_seal: null, last_seal: null, open_times: 0 }, closes(sig));
  const b = makeCalcStock({ code: "600002", name: "乙", industry: "电子", theme: "芯片", pct_chg: 10, boards: 1, consecutive_down: null, first_seal: null, last_seal: null, open_times: 0 }, closes(sig.map((x) => x * 2)));
  assert.ok(a.returns.size >= 119, "邻近分钟都有收益");
  assert.equal(a.barCount, 121);
  const corr = correlateStocks([a, b]);
  assert.equal(corr.positive.length, 1);
  assert.equal(corr.positive[0]!.r, 1, "同向线性变换应完全正相关");
  assert.equal(corr.positive[0]!.n, a.returns.size);
  assert.deepEqual(corr.negative, []);

  // 负相关 + 跷跷板事件:某些分钟 A 涨 1.5% B 跌 1.5%
  const negA: number[] = [...sig];
  const negB: number[] = sig.map((x) => -x);
  negA[10] = 0.015; negB[10] = -0.015;
  negA[20] = -0.02; negB[20] = 0.02;
  const na = makeCalcStock({ code: "600003", name: "丙", industry: "电子", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(negA));
  const nb = makeCalcStock({ code: "600004", name: "丁", industry: "电子", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(negB));
  const negCorr = correlateStocks([na, nb]);
  assert.equal(negCorr.negative.length, 1);
  assert.ok(negCorr.negative[0]!.r <= -0.35);
  const ss = seesawStats(na.returns, nb.returns);
  assert.equal(ss.aUpBDown, 1);
  assert.equal(ss.aDownBUp, 1);
  assert.equal(ss.total, 2);
  assert.ok(ss.within1m >= 2);
  assert.deepEqual(ss.examples.map((e) => e.direction), ["a_up_b_down", "a_down_b_up"]);

  // 只负相关但从未 >=1% 反向异动:total 必须如实为 0
  const smallB = makeCalcStock({ code: "600005", name: "戊", industry: "电子", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(sig.map((x) => -x * 0.1)));
  const smallNeg = seesawStats(a.returns, smallB.returns);
  assert.equal(smallNeg.total, 0);
  assert.deepEqual(smallNeg.examples, []);

  // 同步事件:同一分钟全池平均收益 >=0.5% 且同向占比达标
  const syncA: number[] = [...sig]; const syncB: number[] = [...sig]; const syncC: number[] = [...sig];
  syncA[15] = 0.02; syncB[15] = 0.015; syncC[15] = 0.018;
  const syncStocks = [
    makeCalcStock({ code: "600010", name: "甲", industry: "银行", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(syncA)),
    makeCalcStock({ code: "600011", name: "乙", industry: "银行", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(syncB)),
    makeCalcStock({ code: "600012", name: "丙", industry: "银行", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(syncC)),
  ];
  const sync = poolSyncEvents(syncStocks);
  assert.ok(sync.up.some((e) => e.hm === times[15] && e.n === 3 && e.mean > 0.015), JSON.stringify(sync.up));
  assert.ok(sync.up.every((e) => Math.abs(e.mean) >= 0.005));

  // 缺失收益不补 0:删掉前 60 分钟的一只股票 → 共同有效分钟不足 60,不进相关对
  const sparse = makeCalcStock({ code: "600006", name: "稀", industry: "电子", theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(sig.map((r, i) => (i < 70 ? null : r))));
  const sparseCorr = correlateStocks([a, sparse]);
  assert.equal(sparseCorr.positive.length, 0);
  assert.equal(sparseCorr.negative.length, 0);
  const ret = buildReturns([{ t: "09:30", c: 10 }, { t: "09:31", c: 10 }, { t: "09:33", c: 11 }]);
  assert.equal(ret.returns.size, 1, "跳过断层:09:31 收益为 0 有效,09:33 与 09:31 不连续被剔除");

  // 5 分钟领先滞后:A 领先 B 5 分钟
  const blockSignals = Array.from({ length: 24 }, (_, i) => (i % 4 === 0 ? 0.01 : i % 4 === 1 ? -0.008 : i % 4 === 2 ? 0.006 : -0.004));
  const expand = (blockRets: number[]) => {
    const out: number[] = [];
    for (const br of blockRets) {
      // 5 个 1 分钟收益,合成约等于 br
      const each = (1 + br) ** (1 / 5) - 1;
      for (let k = 0; k < 5; k++) out.push(each);
    }
    return out;
  };
  const leadA = makeCalcStock({ code: "600020", name: "领", industry: null, theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(expand(blockSignals)));
  const leadB = makeCalcStock({ code: "600021", name: "随", industry: null, theme: null, pct_chg: null, boards: null, consecutive_down: null, first_seal: null, last_seal: null, open_times: null }, closes(expand([0, ...blockSignals.slice(0, -1)])));
  const ll = leadLag(leadA.returns, leadB.returns);
  assert.ok(ll, "应当识别出领先滞后");
  assert.equal(ll!.lag_minutes, 5);
  assert.equal(ll!.leader, "a");
  assert.equal(ll!.lead_minutes, 5);
  assert.ok(ll!.corr >= 0.9, `corr=${ll!.corr}`);
});

// ---------------------------------------------------------------- 视图层
test("视图已登记;个股复盘与联动台账种类注册", () => {
  const ids = listViews().map((v) => v.id);
  for (const id of ["stock_review", "stock_review_chart", "stock_review_linkage"]) assert.ok(ids.includes(id), id);
  assert.equal(FINANCE_LEDGER_KINDS.stock_review_linkage?.label, "个股复盘 · 分时联动");
  assert.equal(FINANCE_LEDGER_KINDS.stock_review_linkage?.managedWrites, true);
});

test("日期解析:15:05 前用上一交易日;15:05 后 daily 有今天用今天;daily 落后时回退;显式非交易日/未入库报错", async () => {
  // 北京时间 2026-08-07 10:00 → 上一交易日 2026-08-06
  const before = await stockReview(fake.ctx, { date: "2026-08-07" }, sig(), new Date("2026-08-07T02:00:00Z"));
  assert.equal(before.date, "2026-08-07");
  assert.equal(before.prev_date, "2026-08-06");
  const defBefore = await stockReview(fake.ctx, {}, sig(), new Date("2026-08-07T02:00:00Z"));
  assert.equal(defBefore.date, "2026-08-06", "15:05 前默认上一交易日");
  // 北京时间 2026-08-07 16:00 → 今天已写入
  const defAfter = await stockReview(fake.ctx, {}, sig(), new Date("2026-08-07T08:00:00Z"));
  assert.equal(defAfter.date, "2026-08-07");
  // 北京时间 2026-08-10 16:00(周一):daily 最新 08-07 < 候选日 08-10 → 退到 08-07
  const rolled = await stockReview(fake.ctx, {}, sig(), new Date("2026-08-10T08:00:00Z"));
  assert.equal(rolled.date, "2026-08-07");

  await assert.rejects(stockReview(fake.ctx, { date: "2026-08-08" }, sig(), new Date("2026-08-10T08:00:00Z")),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query" && /不是交易日/.test(e.message));
  await assert.rejects(stockReview(fake.ctx, { date: "2026-08-05" }, sig(), new Date("2026-08-07T08:00:00Z")),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query" && /还没有入库/.test(e.message));
  await assert.rejects(stockReview(fake.ctx, { date: "2027-01-01" }, sig(), new Date("2026-08-07T08:00:00Z")),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query" && /还没到/.test(e.message));
  await assert.rejects(stockReview(fake.ctx, { date: "2026/08/07" }, sig()), (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
  await assert.rejects(stockReview(fake.ctx, { pool: "xx" }, sig()), (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
  await assert.rejects(stockReview(fake.ctx, { filter: "xx" }, sig()), (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
});

test("涨停池:默认排序 / 分页 / 字段来源(daily + ref 补齐 + 流通市值推导)/ 时间规范化 / 名称去空格", async () => {
  const now = new Date("2026-08-07T08:00:00Z");
  const r = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zt" }, sig(), now);
  assert.equal(r.pool, "zt");
  assert.equal(r.filter, "all");
  assert.equal(r.total, 4);
  assert.equal(r.total_pages, 1);
  assert.deepEqual(r.rows.map((x) => x.code), ["600004", "600001", "600002", "600003"]);
  assert.deepEqual(r.counts, { zt: 4, zb: 2, dt: 1, all: 8, up: 6, down: 2 });

  const row = r.rows.find((x) => x.code === "600001")!;
  assert.equal(row.name, "甲涨停", "daily.name 优先并去掉多余空格");
  assert.equal(row.boards, 2);
  assert.equal(row.zt_stat, "2天2板");
  assert.equal(row.first_seal, "09:25:00");
  assert.equal(row.last_seal, "09:25:00");
  assert.equal(row.open_times, 0);
  assert.equal(row.seal_fund, 100000);
  assert.equal(row.max_seal_fund, 200000, "万 → 元");
  assert.equal(row.limit_up_amount, 1000000, "万 → 元");
  assert.equal(row.float_mv_source, "derived_turnover");
  assert.equal(row.float_mv, 2_200_000_000);
  assert.equal(row.industry, "电子");
  assert.equal(row.open_auction_amount, null, "竞价金额缺失返回 null 不填 0");
  assert.equal(row.close_auction_amount, null);
  assert.equal(row.pre_close, 10);
  assert.equal(row.amplitude, 2);
  assert.equal(row.avg_price, 10.2);
  assert.equal(row.volume_ratio, 1.2);
  assert.equal(row.is_st, false);
  assert.equal(row.limit_rule, "main_10");

  const b = r.rows.find((x) => x.code === "600002")!;
  assert.equal(b.first_seal, "09:30:00", "HHMMSS 规范化");
  assert.equal(b.last_seal, "10:15:00", "HH:MM 规范化");
  assert.equal(b.float_mv_source, "ref_eastmoney_pool");
  assert.equal(b.float_mv, 1_500_000_000);
  assert.equal(b.total_mv, 3_000_000_000);
  assert.equal(b.open_times, 2, "主表有值优先于 ref");

  const c = r.rows.find((x) => x.code === "600003")!;
  assert.equal(c.first_seal, "11:00:00", "主表缺时间用 ref 补");
  assert.equal(c.last_seal, "14:00:00");
  assert.equal(c.open_times, 3, "主表缺开板次数用 ref 补");
  assert.equal(c.industry, "国防军工", "ref industry 补行业");
  assert.equal(c.float_mv_source, "ref_eastmoney_pool");
  assert.equal(c.turnover_rate, 3, "daily 有换手率优先于 ref 的 4.5");
  assert.equal(c.amount, 10000000, "daily 有成交额优先于 ref");

  // 分页与排序
  const p2 = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zt", page: "2", page_size: "2" }, sig(), now);
  assert.deepEqual(p2.rows.map((x) => x.code), ["600002", "600003"]);
  assert.equal(p2.total_pages, 2);
  const sorted = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zt", sort: "seal_fund", order: "desc" }, sig(), now);
  assert.deepEqual(sorted.rows.map((x) => x.code), ["600002", "600001", "600004", "600003"], "null 排最后");
  const fallback = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zt", sort: "bogus", order: "asc" }, sig(), now);
  assert.deepEqual(fallback.rows.map((x) => x.code), ["600004", "600001", "600002", "600003"], "非法 sort 回退默认");
  const clamped = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zt", page_size: "999" }, sig(), now);
  assert.equal(clamped.page_size, 200);
});

test("债板池 / 跌停池:zb.prev_boards 来自前一交易日 zt_pool+1;dt 连续跌停 / 题材 / 行业", async () => {
  const now = new Date("2026-08-07T08:00:00Z");
  const zb = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zb" }, sig(), now);
  assert.deepEqual(zb.rows.map((x) => x.code), ["600010", "600011"], "默认按开板次数 desc");
  const z1 = zb.rows[0]!;
  assert.equal(z1.prev_boards, 3, "前一日 2 板 + 1");
  assert.equal(z1.board_label, "若封板3板");
  assert.equal(z1.first_seal, "09:40:00");
  assert.equal(z1.last_seal, "14:20:00");
  assert.equal(z1.reason, "炸板原因");
  assert.equal(z1.open_times, 4);
  assert.equal(z1.max_seal_fund, 1_000_000);
  assert.equal(z1.limit_up_amount, 2_000_000);
  const z2 = zb.rows[1]!;
  assert.equal(z2.prev_boards, null, "前一日不在涨停池 → null");
  assert.equal(z2.board_label, null);

  const dt = await stockReview(fake.ctx, { date: "2026-08-07", pool: "dt" }, sig(), now);
  assert.equal(dt.rows.length, 1);
  const d1 = dt.rows[0]!;
  assert.equal(d1.code, "600020");
  assert.equal(d1.consecutive_down, 2);
  assert.equal(d1.board_label, "2连跌");
  assert.equal(d1.theme, "电力.回购");
  assert.equal(d1.reason, "个股调整");
  assert.equal(d1.industry, "银行", "dt_pool.所属行业 优先于 stock_industry");
  assert.equal(d1.first_seal, "09:30:00");
  assert.equal(d1.seal_fund, 100000);
  assert.equal(d1.float_mv_source, "derived_turnover");
  assert.equal(d1.float_mv, 3_333_333_333.33);
  assert.equal(d1.is_st, false);
  assert.equal(d1.turnover_rate, 1.5);
  assert.equal(d1.amount, 10000000, "daily 有成交额优先于 dt_pool 的 1,000,000");
});

test("全市场池:严格 >5 / <-5(±5.0 边界排除),排除停牌与空涨幅;filter 与 counts 同口径", async () => {
  const now = new Date("2026-08-07T08:00:00Z");
  const all = await stockReview(fake.ctx, { date: "2026-08-07", pool: "all", filter: "all", page_size: "200" }, sig(), now);
  assert.deepEqual(all.rows.map((x) => x.code).sort(), ["000004", "000005", "600001", "600002", "600003", "600004", "600010", "600020"]);
  assert.ok(!all.rows.some((x) => x.code === "000002" || x.code === "000003"), "正好 +5.0 / -5.0 不纳入");
  assert.ok(!all.rows.some((x) => x.code === "000006" || x.code === "000007"), "停牌与空涨幅排除");
  assert.deepEqual(all.counts, { zt: 4, zb: 2, dt: 1, all: 8, up: 6, down: 2 });
  const x = all.rows.find((r) => r.code === "000004")!;
  assert.equal(x.pct_chg, 5.0001);
  assert.equal(x.industry, "计算机");
  assert.equal(x.float_mv_source, "derived_turnover", "daily 无 float_mv 时按换手率推导");
  assert.equal(x.name, "股000004");

  const up = await stockReview(fake.ctx, { date: "2026-08-07", pool: "all", filter: "up", page_size: "200" }, sig(), now);
  assert.deepEqual(up.rows.map((r) => r.code).sort(), ["000004", "600001", "600002", "600003", "600004", "600010"]);
  assert.equal(up.total, 6);
  assert.equal(up.counts.all, 8, "counts 不受 filter / page 影响");
  const down = await stockReview(fake.ctx, { date: "2026-08-07", pool: "all", filter: "down", page_size: "200" }, sig(), now);
  assert.deepEqual(down.rows.map((r) => r.code).sort(), ["000005", "600020"]);
  assert.equal(down.total, 2);

  // 全市场也支持排序 abs_pct / 分页
  const absSorted = await stockReview(fake.ctx, { date: "2026-08-07", pool: "all", sort: "abs_pct", order: "desc" }, sig(), now);
  assert.equal(absSorted.rows[0]!.code, "600004");
  assert.equal(absSorted.rows[absSorted.rows.length - 1]!.code, "000005");
  const paged = await stockReview(fake.ctx, { date: "2026-08-07", pool: "all", page: "2", page_size: "3" }, sig(), now);
  assert.equal(paged.total, 8);
  assert.equal(paged.total_pages, 3);
  assert.equal(paged.rows.length, 3);
});

test("竞价覆盖:covered 按最后一个有 open_auction_amount 的交易日;之后为 null 不填 0", async () => {
  const now = new Date("2026-08-07T08:00:00Z");
  const covered = await stockReview(fake.ctx, { date: "2026-08-06", pool: "zt" }, sig(), now);
  assert.equal(covered.auction.covered, true);
  assert.equal(covered.auction.last_date, "2026-08-06");
  assert.match(covered.auction.note, /2026-08-06/);
  assert.equal(covered.rows[0]!.open_auction_amount, 1234500);
  const notCovered = await stockReview(fake.ctx, { date: "2026-08-07", pool: "zt" }, sig(), now);
  assert.equal(notCovered.auction.covered, false);
  assert.equal(notCovered.auction.last_date, "2026-08-06");
  assert.ok(notCovered.rows.every((r) => r.open_auction_amount === null));
  assert.ok(notCovered.gaps.some((g) => /竞价金额/.test(g)));
});

test("ST 判定与 include_st 参数:默认剔除,include_st=1 才显示;名称 / 原因 / 是否ST 兜底", () => {
  assert.equal(parseIncludeSt(undefined), false);
  assert.equal(parseIncludeSt("0"), false);
  assert.equal(parseIncludeSt("1"), true);
  assert.equal(parseIncludeSt("true"), true);
  assert.equal(inferStFromText("ST中安", null, null), true);
  assert.equal(inferStFromText("*ST海投", null, null), true);
  assert.equal(inferStFromText("普通股", "ST板块反弹", null), true);
  assert.equal(inferStFromText("普通股", "芯片", null), false);
  const base: StockReviewRow = {
    code: "600000", name: "普通股", market: "SH", industry: null, pct_chg: null, close: null, open: null,
    high: null, low: null, pre_close: null, avg_price: null, amplitude: null, turnover_rate: null, volume: null,
    amount: null, volume_ratio: null, open_auction_amount: null, close_auction_amount: null, auction_amount_ratio: null,
    float_mv: null, total_mv: null, float_mv_source: null, is_st: null, limit_rule: null, boards: null,
    board_label: null, zt_stat: null, plate_type: null, first_seal: null, last_seal: null, open_times: null,
    seal_fund: null, max_seal_fund: null, seal_ratio: null, seal_volume: null, limit_up_amount: null, reason: null,
    reason_detail: null, theme: null, close_check: null, prev_boards: null, consecutive_down: null,
  };
  assert.equal(isStRow(base), false, "无依据不臆断 ST");
  assert.equal(isStRow({ ...base, is_st: true, name: "普通股" }), true, "daily.is_st 优先");
  assert.equal(isStRow({ ...base, is_st: false, name: "ST名称股" }), false, "daily 有权威值时不被名称覆盖");
  assert.equal(isStRow({ ...base, name: "ST名称股" }), true, "无 daily 时名称兜底");
  assert.equal(isStRow({ ...base, reason: "ST板块反弹" }), true, "无 daily 时原因兜底");
});

test("ST 过滤:默认剔除 ST 的行与计数;include_st=1 包含 ST;三池与全市场/筛选同口径", async () => {
  const now = new Date("2026-08-07T08:00:00Z");
  const zt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "zt", page_size: "200" }, sig(), now);
  assert.equal(zt.include_st, false);
  assert.deepEqual(zt.rows.map((r) => r.code).sort(), ["600091", "600093"]);
  assert.deepEqual(zt.counts, { zt: 2, zb: 1, dt: 1, all: 3, up: 2, down: 1 });
  assert.equal(zt.total, 2);

  const ztSt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "zt", include_st: "1", page_size: "200" }, sig(), now);
  assert.equal(ztSt.include_st, true);
  assert.deepEqual(ztSt.rows.map((r) => r.code).sort(), ["600090", "600091", "600092", "600093", "600097"]);
  assert.deepEqual(ztSt.counts, { zt: 5, zb: 2, dt: 2, all: 6, up: 5, down: 1 });
  assert.equal(ztSt.rows.find((r) => r.code === "600092")!.is_st, true, "名称兜底把 is_st 标成 true");
  assert.equal(ztSt.rows.find((r) => r.code === "600097")!.is_st, true, "原因兜底把 is_st 标成 true");

  const zb = await stockReview(fake.ctx, { date: "2024-01-02", pool: "zb", page_size: "200" }, sig(), now);
  assert.deepEqual(zb.rows.map((r) => r.code), ["600099"]);
  const zbSt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "zb", include_st: "true", page_size: "200" }, sig(), now);
  assert.deepEqual(zbSt.rows.map((r) => r.code).sort(), ["600098", "600099"]);

  const dt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "dt", page_size: "200" }, sig(), now);
  assert.deepEqual(dt.rows.map((r) => r.code), ["600101"], "dt_pool.是否ST 兜底剔除");
  const dtSt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "dt", include_st: "1", page_size: "200" }, sig(), now);
  assert.deepEqual(dtSt.rows.map((r) => r.code).sort(), ["600100", "600101"]);

  const all = await stockReview(fake.ctx, { date: "2024-01-02", pool: "all", page_size: "200" }, sig(), now);
  assert.deepEqual(all.rows.map((r) => r.code).sort(), ["600091", "600095", "600096"]);
  assert.deepEqual(all.counts, { zt: 2, zb: 1, dt: 1, all: 3, up: 2, down: 1 });
  const up = await stockReview(fake.ctx, { date: "2024-01-02", pool: "all", filter: "up", page_size: "200" }, sig(), now);
  assert.deepEqual(up.rows.map((r) => r.code).sort(), ["600091", "600095"]);
  const down = await stockReview(fake.ctx, { date: "2024-01-02", pool: "all", filter: "down", page_size: "200" }, sig(), now);
  assert.deepEqual(down.rows.map((r) => r.code), ["600096"]);
  const allSt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "all", include_st: "1", page_size: "200" }, sig(), now);
  assert.deepEqual(allSt.rows.map((r) => r.code).sort(), ["600090", "600091", "600094", "600095", "600096", "600098"]);
  assert.deepEqual(allSt.counts, { zt: 5, zb: 2, dt: 2, all: 6, up: 5, down: 1 });
  const upSt = await stockReview(fake.ctx, { date: "2024-01-02", pool: "all", filter: "up", include_st: "1", page_size: "200" }, sig(), now);
  assert.deepEqual(upSt.rows.map((r) => r.code).sort(), ["600090", "600091", "600094", "600095", "600098"]);
});

test("历史日期 2023-12-29:三池空集合法,不报错;gaps 说明三池历史从 2024-01-02 开始", async () => {
  const r = await stockReview(fake.ctx, { date: "2023-12-29", pool: "zt" }, sig(), new Date("2026-08-07T08:00:00Z"));
  assert.equal(r.total, 0);
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.counts, { zt: 0, zb: 0, dt: 0, all: 1, up: 1, down: 0 });
  assert.ok(r.gaps.some((g) => g.includes("三池历史从 2024-01-02 开始")));
  const all = await stockReview(fake.ctx, { date: "2023-12-29", pool: "all" }, sig(), new Date("2026-08-07T08:00:00Z"));
  assert.equal(all.total, 1);
  assert.equal(all.rows[0]!.code, "000001");
});
