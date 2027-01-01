import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import "../src/finance/register.ts";
import "../src/finance/register_tasks.ts";
import { stockReviewChart, toIntradayBars } from "../src/finance/shortline/stock_review_chart.ts";
import { localMinuteMaxDate, resetMinuteCaches } from "../src/finance/shortline/stock_review_minute.ts";
import { HISTORY_DB_ENV, closeHistoryDuckDb, resetHistoryDuckDb } from "../src/finance/history_duckdb.ts";
import { ServiceError } from "../src/service.ts";
import {
  createDuckDb,
  d,
  makeFakeRepo,
  num,
  sessionTimes,
  sq,
  writeMinuteParquet,
  type FakeRepo,
  type MinuteRowInput,
} from "./helpers/stock_review_fixture.ts";

const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const sig = () => new AbortController().signal;
const NOW = new Date("2026-12-30T08:00:00Z"); // 北京时间 2026-12-30 16:00

let tmpDir = "";
let dbFile = "";
let fake: FakeRepo;

function dailyStmt(code: string, date: string, o: { name?: string; preClose?: number; pct?: number; close?: number; openAuc?: number | null; closeAuc?: number | null; suspended?: number } = {}): string {
  return `INSERT INTO daily VALUES (${sq(code)},${sq(code.startsWith("6") ? "SH" : "SZ")},${d(date)},${sq(o.name ?? "平安银行")},0,${num(o.suspended ?? 0)},${num(o.preClose ?? 9.9)},${num(o.preClose ?? 9.9)},${num((o.close ?? 10.5))},${num(9.8)},${num(o.close ?? 10.5)},${num(o.pct ?? 1.0)},2,10.1,'main_10',1000,10000,1.2,5,${num(o.openAuc ?? null)},${num(o.closeAuc ?? null)},NULL,NULL,NULL)`;
}

function minuteRows(code: string, date: string, closes: { hhmm: string; c: number }[], volume = 1000): MinuteRowInput[] {
  return closes.map((x, i) => ({
    code, tradeDate: date, timestamp: `${date} ${x.hhmm}:00`,
    open: x.c, high: x.c, low: x.c, close: x.c,
    volume: volume, amount: Math.round(x.c * volume),
  }));
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-stock-chart-"));
  dbFile = path.join(tmpDir, "astock.db");
  const stmts: string[] = [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES (${d("2025-01-02")},1,'t'),(${d("2026-08-03")},1,'t'),(${d("2026-08-04")},2,'t'),(${d("2026-08-05")},3,'t'),(${d("2026-08-06")},4,'t'),(${d("2026-08-07")},5,'t'),(${d("2026-12-30")},6,'t')`,
    `CREATE TABLE daily(code VARCHAR, market VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT, is_suspended SMALLINT, pre_close DOUBLE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, pct_chg DOUBLE, amplitude DOUBLE, avg_price DOUBLE, limit_rule VARCHAR, volume DOUBLE, amount DOUBLE, volume_ratio_5d DOUBLE, turnover_rate DOUBLE, open_auction_amount DOUBLE, close_auction_amount DOUBLE, auction_amount_ratio DOUBLE, float_mv DOUBLE, total_mv DOUBLE)`,
  ];
  for (const day of ["2026-08-04", "2026-08-05", "2026-08-06"]) {
    const close = day === "2026-08-04" ? 9.5 : day === "2026-08-05" ? 10.0 : 10.5;
    // 08-06 的 daily 竞价值来自回补校正，优先于分钟 09:30/15:00 柱反推
    stmts.push(dailyStmt("000001", day, day === "2026-08-06"
      ? { preClose: 9.9, pct: 1.48, close, openAuc: 48000, closeAuc: 39000 }
      : { preClose: 9.9, pct: 1.48, close }));
    stmts.push(dailyStmt("000003", day, { name: "三分时", preClose: 20, pct: 2.0, close: 21 }));
  }
  stmts.push(dailyStmt("000001", "2025-01-02", { preClose: 9.9, pct: 1.0, close: 10.0 }));
  stmts.push(dailyStmt("000001", "2026-08-07", { preClose: 10.5, pct: 2.0, close: 10.71 }));
  stmts.push(dailyStmt("000001", "2026-12-30", { preClose: 10.5, pct: 2.0, close: 10.71 }));
  await createDuckDb(dbFile, stmts);

  // 本地 1 分钟 Parquet:2026-08-06 的 000001(241 根,09:30 竞价 + 15:00 尾盘竞价)
  const times = sessionTimes();
  const m1Closes = times.map((x, i) => ({ hhmm: x.t, c: Number((10 + i * 0.01).toFixed(2)) }));
  const rows: MinuteRowInput[] = minuteRows("000001", "2026-08-06", m1Closes, 1000);
  // 09:30 与 15:00 用不同量额,方便验证竞价与 VWAP
  rows[0]!.volume = 5000; rows[0]!.amount = 50000;
  const last = rows[rows.length - 1]!;
  last.volume = 2000; last.amount = 40000;
  await writeMinuteParquet(tmpDir, "m1", "2026", rows);

  // 本地 5 分钟 Parquet:2026-08-06 的 000002(48 根)与 000003(只有 m5,用来测 intraday 降级)
  const m5Times: string[] = [];
  for (let m = 575; m <= 690; m += 5) m5Times.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  for (let m = 785; m <= 900; m += 5) m5Times.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  const m5Rows2 = m5Times.map((t, i) => ({ code: "000002", tradeDate: "2026-08-06", timestamp: `2026-08-06 ${t}:00`, open: 20 + i * 0.01, high: 20 + i * 0.01, low: 20 + i * 0.01, close: 20 + i * 0.01, volume: 1000, amount: 20000 + i }));
  const m5Rows3 = m5Times.map((t, i) => ({ code: "000003", tradeDate: "2026-08-06", timestamp: `2026-08-06 ${t}:00`, open: 21 + i * 0.01, high: 21 + i * 0.01, low: 21 + i * 0.01, close: 21 + i * 0.01, volume: 1000, amount: 21000 + i }));
  await writeMinuteParquet(tmpDir, "m5", "2026", [...m5Rows2, ...m5Rows3]);

  fake = makeFakeRepo("vra-stock-chart-repo-");
  fake.setCfg({
    ths_kline: {
      "sz000001": { rows: m1Closes.map((x) => ({ code: "sz000001", datetime: `2026-08-07 ${x.hhmm}`, open: x.c, high: x.c, low: x.c, close: x.c, volume: 1000, amount: 1000 * x.c })) },
      "sz000003": { failed: true, reason: "同花顺没有该区间 m1 K 线" },
      // 000688 同时是沪市科创50指数:裸码会被同花顺解析成 sh000688,这里给 sh000688 假数据验证不会被当成个股
      "sz000688": {
        rows: m1Closes.map((x) => ({ code: "sz000688", datetime: `2026-08-07 ${x.hhmm}`, open: x.c, high: x.c, low: x.c, close: x.c, volume: 1000, amount: 1000 * x.c })),
      },
      "sh000688": {
        rows: m1Closes.map((x) => ({ code: "sh000688", datetime: `2026-08-07 ${x.hhmm}`, open: 1207.63, high: 1207.63, low: 1207.63, close: 1207.63, volume: 3815100, amount: 354105420 })),
      },
      // 请求 sz000016 但上游串成沪市指数返回:必须被前缀校验拦下
      "sz000016": {
        rows: m1Closes.map((x) => ({ code: "sh000016", datetime: `2026-08-07 ${x.hhmm}`, open: 2800, high: 2800, low: 2800, close: 2800, volume: 1000, amount: 2800000 })),
      },
    },
  });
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

test("本地分钟库最大日期与纯函数 VWAP", async () => {
  assert.equal(await localMinuteMaxDate("m1"), "2026-08-06");
  assert.equal(await localMinuteMaxDate("m5"), "2026-08-06");
  const bars = toIntradayBars([
    { t: "2026-08-06 09:30", o: 10, h: 10, l: 10, c: 10, v: 100, amount: 1000 },
    { t: "2026-08-06 09:31", o: 10, h: 11, l: 10, c: 11, v: 0, amount: 0 },
    { t: "2026-08-06 09:32", o: 11, h: 12, l: 11, c: 12, v: 100, amount: 1300 },
  ]);
  assert.deepEqual(bars.map((b) => b.t), ["09:30", "09:31", "09:32"]);
  assert.equal(bars[0]!.avg, 10);
  assert.equal(bars[1]!.avg, 10, "volume=0 的 bar 不累计,avg 沿用");
  assert.equal(bars[2]!.avg, 11.5);
});

test("day 模式:截至 date 最近 120 个交易日不复权日线,含 amount", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000001", mode: "day" }, sig(), NOW);
  assert.equal(r.date, "2026-08-06");
  assert.equal(r.code, "000001");
  assert.equal(r.name, "平安银行");
  assert.equal(r.mode, "day");
  assert.equal(r.resolution, "day");
  assert.equal(r.source, "history_duckdb:daily");
  assert.equal(r.cached, true);
  assert.deepEqual(r.bars.map((b) => b.t), ["2025-01-02", "2026-08-04", "2026-08-05", "2026-08-06"]);
  assert.equal(r.bars[3]!.c, 10.5);
  assert.equal(r.bars[3]!.amount, 10000);
  assert.equal(r.pre_close, 9.9);
  assert.equal(r.pct_chg, 1.48);
  assert.deepEqual(r.auction, { open_amount: 48000, close_amount: 39000, source: "daily" }, "daily 竞价字段有值时返回 daily 校正值");
  assert.ok(r.notes.some((n) => /不复权/.test(n)));
});

test("day 模式:daily 竞价字段为 null 时 auction 为 null", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-07", code: "000001", mode: "day" }, sig(), NOW);
  assert.equal(r.auction, null);
});

test("intraday 模式:本地 1 分钟线(t=HH:MM,VWAP,09:30/15:00 竞价),pre_close 取 daily", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000001", mode: "intraday" }, sig(), NOW);
  assert.equal(r.mode, "intraday");
  assert.equal(r.resolution, "m1");
  assert.equal(r.source, "local_minute");
  assert.equal(r.cached, true);
  assert.equal(r.bars.length, 241);
  assert.equal(r.bars[0]!.t, "09:30");
  assert.equal(r.bars[r.bars.length - 1]!.t, "15:00");
  const i1130 = r.bars.findIndex((b) => b.t === "11:30");
  assert.equal(r.bars[i1130 + 1]!.t, "13:01", "午休不补空");
  assert.ok(!r.bars.some((b) => b.t > "11:30" && b.t < "13:01"));
  assert.equal(r.bars[0]!.avg, 10, "09:30 柱 amount 50000 / volume 5000");
  assert.equal(r.pre_close, 9.9);
  assert.equal(r.pct_chg, 1.48);
  assert.deepEqual(r.auction, { open_amount: 48000, close_amount: 39000, source: "daily" });
  assert.ok(!r.notes.some((n) => /可能不完整/.test(n)));
});

test("m1 / m5 模式:本地 Parquet 的 t=YYYY-MM-DD HH:MM,带成交额;m5 无 09:30 时 auction 回退 null", async () => {
  const m1 = await stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000001", mode: "m1" }, sig(), NOW);
  assert.equal(m1.resolution, "m1");
  assert.equal(m1.source, "local_minute");
  assert.equal(m1.bars.length, 241);
  assert.equal(m1.bars[0]!.t, "2026-08-06 09:30");
  assert.equal(m1.bars[m1.bars.length - 1]!.t, "2026-08-06 15:00");
  assert.ok(m1.bars.every((b) => typeof b.amount === "number"));
  assert.equal(m1.auction?.source, "daily", "daily 已有竞价字段时优先 daily，而不是分钟柱反推");

  const m5 = await stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000002", mode: "m5" }, sig(), NOW);
  assert.equal(m5.resolution, "m5");
  assert.equal(m5.source, "local_minute");
  assert.equal(m5.bars.length, 48);
  assert.equal(m5.bars[0]!.t, "2026-08-06 09:35");
  assert.equal(m5.bars[m5.bars.length - 1]!.t, "2026-08-06 15:00");
  assert.equal(m5.auction, null, "daily 无竞价金额 → null(不填 0)");
});

test("intraday 降级:1 分钟缺失但 5 分钟可用时用 5 分钟近似,并在 notes 明说", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000003", mode: "intraday" }, sig(), NOW);
  assert.equal(r.resolution, "m5");
  assert.equal(r.source, "local_minute");
  assert.equal(r.bars.length, 48);
  assert.ok(r.notes.includes("该日 1 分钟线缺失，以 5 分钟线近似展示"));
  assert.equal(r.bars[0]!.t, "09:35");
  assert.equal(r.pre_close, 20);
  assert.ok(r.gaps.some((g) => /1 分钟线/.test(g)));
});

test("本地覆盖内某股无行:返回 200 空 bars + gaps,不填 0", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000009", mode: "m1" }, sig(), NOW);
  assert.deepEqual(r.bars, []);
  assert.equal(r.source, "none");
  assert.ok(r.gaps.some((g) => /本地分钟库/.test(g)));
  assert.ok(r.gaps.some((g) => /同花顺/.test(g)));
});

test("日期 > 本地分钟库最大日期:按需从 ths_kline 取并缓存;第二次命中缓存不再取数", async () => {
  const before = fake.calls().length;
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-07", code: "000001", mode: "m1" }, sig(), NOW);
  assert.equal(r.resolution, "m1");
  assert.equal(r.source, "ths_kline");
  assert.equal(r.cached, false);
  assert.equal(r.bars.length, 241);
  assert.equal(r.bars[0]!.t, "2026-08-07 09:30");
  assert.equal(r.bars[r.bars.length - 1]!.t, "2026-08-07 15:00");
  assert.equal(r.bars[0]!.amount, 10000, "10 × 1000");
  assert.equal(r.auction?.source, "minute_bars");
  const callsAfterFirst = fake.calls().filter((c) => c.ep === "ths_kline" && c.sym === "sz000001").length;
  assert.ok(callsAfterFirst > 0);
  // 缓存文件落在 <dataRoot>/stock-review/minute/<date>/<code>_<mode>.json
  const cacheFile = path.join(fake.ctx.dataRoot, "stock-review", "minute", "2026-08-07", "000001_m1.json");
  assert.ok(fs.existsSync(cacheFile));
  assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o644);

  const r2 = await stockReviewChart(fake.ctx, { date: "2026-08-07", code: "000001", mode: "m1" }, sig(), NOW);
  assert.equal(r2.cached, true);
  assert.ok(r2.notes.some((n) => /缓存/.test(n)));
  assert.deepEqual(r2.bars.map((b) => b.t), r.bars.map((b) => b.t));
  const callsAfterSecond = fake.calls().filter((c) => c.ep === "ths_kline" && c.sym === "sz000001").length;
  assert.equal(callsAfterSecond, callsAfterFirst, "第二次走文件缓存,不再调取数器");
  void before;
});

test("歧义代码(000688):按深市个股 sz000688 取数,不带前缀会被解析成科创50指数", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-07", code: "000688", mode: "m1" }, sig(), NOW);
  assert.equal(r.source, "ths_kline");
  assert.equal(r.bars.length, 241);
  assert.ok(r.bars.every((b) => b.c < 100), "不能拿到 sh000688 指数的 1200 多点");
  const calls = fake.calls().filter((c) => c.ep === "ths_kline" && c.args?.period === "m1");
  assert.ok(calls.some((c) => c.sym === "sz000688"));
  assert.ok(!calls.some((c) => c.sym === "000688" || c.sym === "sh000688"));
});

test("THS 返回的市场前缀与请求不一致时按取不到处理,不静默画错标的", async () => {
  // 请求 sz000016,上游返回的却是 sh000016(沪市指数);若校验缺失就会把指数当成深市个股
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-07", code: "000016", mode: "m1" }, sig(), NOW);
  assert.deepEqual(r.bars, []);
  assert.equal(r.source, "none");
  assert.ok(r.gaps.some((g) => /同花顺/.test(g)));
});

test("旧缓存缺少 symbol 字段时不信任,重新取数并补写", async () => {
  // 模拟修复前写入的错配缓存(sh000688 价格写在 000688 名下)
  const dir = path.join(fake.ctx.dataRoot, "stock-review", "minute", "2026-08-07");
  fs.mkdirSync(dir, { recursive: true });
  const legacy = path.join(dir, "000695_m1.json");
  fs.writeFileSync(legacy, JSON.stringify({
    date: "2026-08-07", code: "000695", mode: "m1", source: "ths_kline",
    bars: [{ t: "2026-08-07 09:30", o: 1210, h: 1210, l: 1210, c: 1210, v: 100, amount: 121000 }],
  }));
  fake.setCfg({
    ...JSON.parse(fs.readFileSync(path.join((fake.ctx.repoRoot), "cfg.json"), "utf8")),
    ths_kline: {
      ...JSON.parse(fs.readFileSync(path.join((fake.ctx.repoRoot), "cfg.json"), "utf8")).ths_kline,
      "sz000695": { rows: [{ code: "sz000695", datetime: "2026-08-07 09:31", open: 10.31, high: 10.31, low: 10.31, close: 10.31, volume: 100, amount: 1031 }] },
    },
  });
  const r = await stockReviewChart(fake.ctx, { date: "2026-08-07", code: "000695", mode: "m1" }, sig(), NOW);
  assert.equal(r.bars[0]?.c, 10.31, "旧缓存被忽略,用新取到的正确价格");
  const rewritten = JSON.parse(fs.readFileSync(path.join(dir, "000695_m1.json"), "utf8")) as { symbol?: string };
  assert.equal(rewritten.symbol, "sz000695");
});

test("THS 取不到:返回 200 空 bars + gaps 与深度建议;更早日期同样优雅报错", async () => {
  const r = await stockReviewChart(fake.ctx, { date: "2026-12-30", code: "000001", mode: "m1" }, sig(), NOW);
  assert.deepEqual(r.bars, []);
  assert.equal(r.source, "none");
  assert.ok(r.gaps.some((g) => /2 个月/.test(g)));

  const old = await stockReviewChart(fake.ctx, { date: "2025-01-02", code: "000001", mode: "m1" }, sig(), NOW);
  assert.deepEqual(old.bars, []);
  assert.ok(old.gaps.some((g) => /同花顺/.test(g)));
});

test("参数与日期拒绝:code 非 6 位 / mode 非法 bad_request;未来 / 非交易日 / 未入库日期 bad_query", async () => {
  await assert.rejects(stockReviewChart(fake.ctx, { date: "2026-08-06", code: "abc" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_request");
  await assert.rejects(stockReviewChart(fake.ctx, { date: "2026-08-06", code: "000001", mode: "m15" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_request");
  await assert.rejects(stockReviewChart(fake.ctx, { date: "2026-08-08", code: "000001" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
  await assert.rejects(stockReviewChart(fake.ctx, { date: "2026-08-03", code: "000001" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
  await assert.rejects(stockReviewChart(fake.ctx, { date: "2026-12-31", code: "000001" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
});
