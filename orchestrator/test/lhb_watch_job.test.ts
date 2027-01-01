/**
 * 龙虎榜关注席位定时任务测试(全部使用 os.tmpdir() 下的合成 DuckDB 与独立数据根,不读真实行情库/.local):
 * - 无关注席位 / 未配置历史库 / 当天无数据 / 当天无命中 → 不生成消息,只在 note 说明;
 * - 关注席位当天上榜 → 汇总成一条提醒,金额按席位-股票-日去重不翻倍,附原因与免责声明;
 * - 多席位分组、每席位 10 只 / 最多 20 席位截断、0 金额与空简称等边界;
 * - 调度表含 lhb_seat_watch 且校验通过。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register.ts";
import "../src/finance/register_tasks.ts";
import { FINANCE_SCHEDULE } from "../src/finance/schedule.ts";
import {
  buildLhbWatchMessage,
  type LhbWatchedSeatMatch,
  type LhbWatchedTrade,
} from "../src/finance/lhb/watch_job.ts";
import { closeHistoryDuckDb, HISTORY_DB_ENV, resetHistoryDuckDb } from "../src/finance/history_duckdb.ts";
import { validateSchedule } from "../src/notify.ts";
import { ledgerUpsert, type ServiceContext } from "../src/service.ts";
import { cleanupDataRoot } from "./helpers/storage.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
  await resetHistoryDuckDb();
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* 清理阶段忽略异常 */
    }
  }
});

function makeCtx(): ServiceContext {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lhb-watch-ctx-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "data");
  fs.mkdirSync(dataRoot);
  cleanups.push(() => cleanupDataRoot(dataRoot));
  return { repoRoot: REPO, dataRoot, python: "python3", node: process.execPath };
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

async function useFixture(statements: string[]): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-lhb-watch-db-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, statements);
  await resetHistoryDuckDb();
  process.env[HISTORY_DB_ENV] = file;
  return file;
}

const sq = (v: string) => `'${v.replaceAll("'", "''")}'`;

function schemaSql(): string[] {
  return [
    `CREATE TABLE lhb_events(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR, reason_raw VARCHAR, reason_norm VARCHAR,
      board_type VARCHAR, close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, amount DOUBLE, float_market_cap DOUBLE,
      lhb_buy_amount DOUBLE, lhb_sell_amount DOUBLE, lhb_net_amount DOUBLE, lhb_total_amount DOUBLE,
      net_ratio DOUBLE, deal_ratio DOUBLE, explain VARCHAR, d1_chg DOUBLE, d2_chg DOUBLE, d5_chg DOUBLE, d10_chg DOUBLE,
      buy_seat_count BIGINT, sell_seat_count BIGINT, trade_id VARCHAR
    )`,
    `CREATE TABLE lhb_seats(
      trade_date VARCHAR, code VARCHAR, market VARCHAR, name VARCHAR, reason_raw VARCHAR, side VARCHAR, rank BIGINT,
      seat_name VARCHAR, seat_kind VARCHAR, buy_amount DOUBLE, sell_amount DOUBLE, net_amount DOUBLE,
      buy_ratio DOUBLE, sell_ratio DOUBLE, trade_id VARCHAR
    )`,
  ];
}

function eventSql(o: { date: string; code: string; name: string; reason: string; dealRatio?: number; tradeId: string }): string {
  const values = [
    sq(o.date), sq(o.code), sq("SZ"), sq(o.name), sq(o.reason), sq(""), sq("单日"),
    "10", "10", "5", "1000", "100",
    "100", "50", "50", "150",
    "5", o.dealRatio === undefined ? "NULL" : String(o.dealRatio), sq(""),
    "NULL", "NULL", "NULL", "NULL",
    "1", "1", sq(o.tradeId),
  ];
  return `INSERT INTO lhb_events VALUES (${values.join(", ")})`;
}

function seatSql(o: {
  date: string;
  code: string;
  name: string;
  reason: string;
  side: string;
  rank: number;
  seatName: string;
  seatKind: string;
  buy: number;
  sell: number;
  tradeId: string;
}): string {
  const values = [
    sq(o.date), sq(o.code), sq("SZ"), sq(o.name), sq(o.reason), sq(o.side), String(o.rank),
    sq(o.seatName), sq(o.seatKind), String(o.buy), String(o.sell), String(o.buy - o.sell),
    "0", "0", sq(o.tradeId),
  ];
  return `INSERT INTO lhb_seats VALUES (${values.join(", ")})`;
}

function addWatch(ctx: ServiceContext, seatId: string, seatName: string, shortName: string): void {
  ledgerUpsert(ctx, {
    kind: "lhb_seat_watch",
    record: { seat_id: seatId, seat_name: seatName, short_name: shortName, note: "" },
  });
}

function runWatch(ctx: ServiceContext, day: string) {
  const job = FINANCE_SCHEDULE.jobs.find((x) => x.id === "lhb_seat_watch");
  assert.ok(job, "lhb_seat_watch 任务应已注册");
  return job.run({
    ctx,
    day,
    now: new Date(`${day}T11:10:00Z`),
    signal: new AbortController().signal,
    state: undefined,
    manual: false,
  });
}

test("无关注席位:不生成消息,说明还没有关注", async () => {
  const ctx = makeCtx();
  const r = await runWatch(ctx, "2026-10-12");
  assert.deepEqual(r.messages, []);
  assert.equal(r.note, "还没有关注的龙虎榜席位");
});

test("未配置 ASTOCK_HISTORY_DB:跳过关注席位检查", async () => {
  const ctx = makeCtx();
  addWatch(ctx, "id1", "华泰证券股份有限公司上海武定路证券营业部", "华泰上海武定路");
  delete process.env[HISTORY_DB_ENV];
  await resetHistoryDuckDb();
  const r = await runWatch(ctx, "2026-10-12");
  assert.deepEqual(r.messages, []);
  assert.match(r.note ?? "", /未配置/);
  assert.equal(r.note, "未配置历史行情库（ASTOCK_HISTORY_DB），跳过龙虎榜关注席位检查");
});

test("当天本地库无数据:不生成提醒", async () => {
  const ctx = makeCtx();
  addWatch(ctx, "id1", "某证券营业部", "某证券");
  const reason = "日涨幅偏离值达到7%的前5只证券";
  await useFixture([
    ...schemaSql(),
    eventSql({ date: "2026-10-09", code: "000001", name: "其他股", reason, tradeId: "t0" }),
    seatSql({ date: "2026-10-09", code: "000001", name: "其他股", reason, side: "BUY", rank: 1, seatName: "某证券营业部", seatKind: "营业部", buy: 100000, sell: 0, tradeId: "t0" }),
  ]);
  const r = await runWatch(ctx, "2026-10-12");
  assert.deepEqual(r.messages, []);
  assert.match(r.note ?? "", /暂无龙虎榜数据/);
  assert.equal(r.note, "2026-10-12 本地库暂无龙虎榜数据，未生成关注席位提醒");
});

test("关注席位当天上榜:汇总为一条提醒,重复 reason 与买卖双行不把金额翻倍", async () => {
  const ctx = makeCtx();
  const full = "华泰证券股份有限公司上海武定路证券营业部";
  const short = "华泰上海武定路";
  addWatch(ctx, "id1", full, short);
  const reason = "日涨幅偏离值达到7%的前5只证券";
  await useFixture([
    ...schemaSql(),
    // 同股多条上榜原因:主事件按规则选出,但席位金额按 席位-股票-日 去重
    eventSql({ date: "2026-10-12", code: "300308", name: "中际旭创", reason, dealRatio: 0.4, tradeId: "ev1" }),
    eventSql({ date: "2026-10-12", code: "300308", name: "中际旭创", reason, dealRatio: 0.2, tradeId: "ev2" }),
    // 同一普通营业部同股重复 BUY 行 + SELL 行:取最大值,不叠加
    seatSql({ date: "2026-10-12", code: "300308", name: "中际旭创", reason, side: "BUY", rank: 1, seatName: full, seatKind: "营业部", buy: 150000000, sell: 0, tradeId: "ev1" }),
    seatSql({ date: "2026-10-12", code: "300308", name: "中际旭创", reason, side: "BUY", rank: 1, seatName: full, seatKind: "营业部", buy: 150000000, sell: 0, tradeId: "ev2" }),
    seatSql({ date: "2026-10-12", code: "300308", name: "中际旭创", reason, side: "SELL", rank: 2, seatName: full, seatKind: "营业部", buy: 0, sell: 20000000, tradeId: "ev1" }),
  ]);
  const r = await runWatch(ctx, "2026-10-12");
  assert.equal(r.messages.length, 1);
  const m = r.messages[0]!;
  assert.equal(m.title, "龙虎榜关注席位 2026-10-12：1 个关注席位上榜");
  assert.equal(m.dedupeKey, "lhb_seat_watch:2026-10-12");
  assert.equal(m.link, "/lhb/watch");
  assert.deepEqual(m.lines, [
    `${short}（${full}）`,
    "  中际旭创 300308 买入 1.50 亿 / 卖出 2000.0 万 / 净额 +1.30 亿 · 原因：日涨幅偏离值达到7%的前5只证券",
    "只列公开龙虎榜事实，不构成投资建议。",
  ]);
  const text = m.lines.join("\n");
  assert.doesNotMatch(text, /建议买|推荐|目标价|看好/);
  assert.doesNotMatch(text, /3\.00 亿|4000\.0 万|2\.60 亿/, "重复行不能把金额翻倍");
});

test("关注席位当天没有记录:不发消息", async () => {
  const ctx = makeCtx();
  addWatch(ctx, "id1", "关注的营业部", "关注营业部");
  const reason = "日涨幅偏离值达到7%的前5只证券";
  await useFixture([
    ...schemaSql(),
    eventSql({ date: "2026-10-12", code: "000001", name: "平安银行", reason, tradeId: "e1" }),
    seatSql({ date: "2026-10-12", code: "000001", name: "平安银行", reason, side: "BUY", rank: 1, seatName: "别家营业部", seatKind: "营业部", buy: 1000000, sell: 0, tradeId: "e1" }),
  ]);
  const r = await runWatch(ctx, "2026-10-12");
  assert.deepEqual(r.messages, []);
  assert.match(r.note ?? "", /没有上榜记录/);
  assert.equal(r.note, "2026-10-12 关注的 1 个席位当天没有上榜记录");
});

test("多席位分组与截断:每席位最多列 10 只,空简称只写全名", async () => {
  const ctx = makeCtx();
  const seatA = "甲证券股份有限公司营业部";
  const seatAShort = "甲证券";
  const seatB = "乙证券营业部";
  addWatch(ctx, "idb", seatB, "");
  addWatch(ctx, "ida", seatA, seatAShort);
  const reason = "日涨幅偏离值达到7%的前5只证券";
  const statements = [...schemaSql()];
  for (let i = 1; i <= 11; i++) {
    const code = String(600000 + i);
    const name = `样本${String(i).padStart(2, "0")}`;
    statements.push(eventSql({ date: "2026-10-12", code, name, reason, tradeId: `a${i}` }));
    statements.push(seatSql({ date: "2026-10-12", code, name, reason, side: "BUY", rank: 1, seatName: seatA, seatKind: "营业部", buy: 12345678 + i, sell: 0, tradeId: `a${i}` }));
  }
  statements.push(eventSql({ date: "2026-10-12", code: "000002", name: "零金额股", reason: "", tradeId: "b1" }));
  statements.push(seatSql({ date: "2026-10-12", code: "000002", name: "零金额股", reason: "", side: "BUY", rank: 1, seatName: seatB, seatKind: "营业部", buy: 0, sell: 0, tradeId: "b1" }));
  await useFixture(statements);

  const r = await runWatch(ctx, "2026-10-12");
  assert.equal(r.messages.length, 1);
  const m = r.messages[0]!;
  assert.equal(m.title, "龙虎榜关注席位 2026-10-12：2 个关注席位上榜");
  assert.deepEqual(m.lines.slice(0, 3), [
    seatB,
    "  零金额股 000002 买入 0.0 万 / 卖出 0.0 万 / 净额 0.0 万 · 原因：—",
    `${seatAShort}（${seatA}）`,
  ]);
  const stockLines = m.lines.filter((l) => l.startsWith("  样本"));
  assert.equal(stockLines.length, 10);
  assert.ok(!m.lines.some((l) => l.includes("样本01 ")), "第 11 只不逐条列出");
  assert.ok(m.lines.includes("  另有 1 只，见「龙虎榜 → 关注提醒」"));
  assert.equal(m.lines.at(-1), "只列公开龙虎榜事实，不构成投资建议。");
});

test("buildLhbWatchMessage 边界:0/缺失金额、空或相同简称、超过 20 个席位", () => {
  const trade = (over: Partial<LhbWatchedTrade> = {}): LhbWatchedTrade => ({
    seat_name: "某证券营业部",
    short_name: "",
    code: "000001",
    name: "",
    buy_amount: 0,
    sell_amount: 0,
    net_amount: 0,
    reason_raw: "",
    ...over,
  });
  const m = buildLhbWatchMessage("2026-10-12", [
    { seat_name: "某证券营业部", short_name: "", trades: [trade()] },
    {
      seat_name: "同名营业部",
      short_name: "同名营业部",
      trades: [trade({ seat_name: "同名营业部", short_name: "同名营业部", code: "000002", name: "零", buy_amount: 10000, sell_amount: 30000, net_amount: -20000, reason_raw: "日跌幅偏离值达到7%" })],
    },
    {
      seat_name: "亿元营业部",
      short_name: "亿元",
      trades: [trade({ seat_name: "亿元营业部", short_name: "亿元", code: "000003", name: "大额", buy_amount: 250000000, sell_amount: 50000000, net_amount: 200000000, reason_raw: "日振幅值达到15%" })],
    },
    {
      seat_name: "缺失金额营业部",
      short_name: "缺失",
      trades: [trade({ seat_name: "缺失金额营业部", short_name: "缺失", name: "缺", buy_amount: undefined as unknown as number, sell_amount: Number.NaN, net_amount: null as unknown as number })],
    },
  ]);
  assert.equal(m.title, "龙虎榜关注席位 2026-10-12：4 个关注席位上榜");
  assert.deepEqual(m.lines, [
    "某证券营业部",
    "  — 000001 买入 0.0 万 / 卖出 0.0 万 / 净额 0.0 万 · 原因：—",
    "同名营业部",
    "  零 000002 买入 1.0 万 / 卖出 3.0 万 / 净额 -2.0 万 · 原因：日跌幅偏离值达到7%",
    "亿元（亿元营业部）",
    "  大额 000003 买入 2.50 亿 / 卖出 5000.0 万 / 净额 +2.00 亿 · 原因：日振幅值达到15%",
    "缺失（缺失金额营业部）",
    "  缺 000001 买入 0.0 万 / 卖出 0.0 万 / 净额 0.0 万 · 原因：—",
    "只列公开龙虎榜事实，不构成投资建议。",
  ]);

  const many: LhbWatchedSeatMatch[] = Array.from({ length: 21 }, (_, i) => ({
    seat_name: `席位${i + 1}`,
    short_name: `简称${i + 1}`,
    trades: [trade({ seat_name: `席位${i + 1}`, short_name: `简称${i + 1}`, code: String(600000 + i), name: `股${i + 1}` })],
  }));
  const manyMsg = buildLhbWatchMessage("2026-10-12", many);
  assert.equal(manyMsg.title, "龙虎榜关注席位 2026-10-12：21 个关注席位上榜");
  assert.equal(manyMsg.dedupeKey, "lhb_seat_watch:2026-10-12");
  assert.equal(manyMsg.lines.filter((l) => l.includes("（席位")).length, 20);
  assert.ok(!manyMsg.lines.some((l) => l.startsWith("简称21（")), "只列前 20 个席位");
  assert.ok(manyMsg.lines.includes("另有 1 个关注席位命中，见「龙虎榜 → 关注提醒」"));
  assert.equal(manyMsg.lines.at(-1), "只列公开龙虎榜事实，不构成投资建议。");
});

test("调度注册:含 lhb_seat_watch 且 validateSchedule 通过", () => {
  const def = FINANCE_SCHEDULE.jobs.find((x) => x.id === "lhb_seat_watch");
  assert.ok(def);
  assert.equal(def.label, "龙虎榜关注席位");
  assert.equal(def.at, "19:10");
  assert.equal(def.defaultEnabled, true);
  assert.match(def.description, /不构成投资建议/);
  validateSchedule(FINANCE_SCHEDULE);
});
