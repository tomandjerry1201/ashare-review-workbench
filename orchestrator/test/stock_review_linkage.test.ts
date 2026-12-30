import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";

import "../src/finance/register.ts";
import "../src/finance/register_tasks.ts";
import { FINANCE_LEDGER_KINDS } from "../src/finance/ledger_kinds.ts";
import { hmFromOrdinal } from "../src/finance/shortline/stock_review_linkage_calc.ts";
import {
  LEDGER_KIND,
  startStockReviewLinkage,
  stockReviewLinkage,
  stockReviewLinkageAct,
  type LinkageViewResult,
} from "../src/finance/shortline/stock_review_linkage.ts";
import { resetMinuteCaches } from "../src/finance/shortline/stock_review_minute.ts";
import { resetReviews, reviewFinished, type TurnFn } from "../src/finance/shortline/review.ts";
import { HISTORY_DB_ENV, closeHistoryDuckDb, resetHistoryDuckDb } from "../src/finance/history_duckdb.ts";
import { ServiceError, ledgerCheck, ledgerList } from "../src/service.ts";
import {
  createDuckDb,
  d,
  makeFakeRepo,
  num,
  sq,
  writeMinuteParquet,
  type FakeRepo,
  type MinuteRowInput,
} from "./helpers/stock_review_fixture.ts";

const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const DATE = "2026-08-06";
const NOW = new Date("2026-08-06T08:00:00Z"); // 北京时间 2026-08-06 16:00
const sig = () => new AbortController().signal;

let tmpDir = "";
let dbFile = "";
let fake: FakeRepo;

const RET_PATTERN = [0.003, -0.002, 0.004, -0.001, 0.002, -0.003, 0.005, -0.004, 0.001, -0.002, 0.003, -0.001];
function baseReturns(): Map<number, number> {
  const m = new Map<number, number>();
  for (let ord = 1; ord <= 240; ord++) m.set(ord, RET_PATTERN[ord % RET_PATTERN.length]!);
  m.set(10, 0.02); m.set(20, -0.02); m.set(60, 0.02); m.set(90, -0.02);
  return m;
}
function scaled(base: Map<number, number>, factor: number): Map<number, number> {
  const m = new Map<number, number>();
  for (const [k, v] of base) m.set(k, v * factor);
  return m;
}
function barsFromReturns(code: string, date: string, returns: Map<number, number>): MinuteRowInput[] {
  const rows: MinuteRowInput[] = [];
  let c = 100;
  rows.push({ code, tradeDate: date, timestamp: `${date} 09:30:00`, open: c, high: c, low: c, close: c, volume: 1000, amount: c * 1000 });
  for (let ord = 1; ord <= 240; ord++) {
    const hm = hmFromOrdinal(ord);
    c = c * (1 + (returns.get(ord) ?? 0));
    rows.push({ code, tradeDate: date, timestamp: `${date} ${hm}:00`, open: c, high: c, low: c, close: c, volume: 1000, amount: c * 1000 });
  }
  return rows;
}

function fixtureStatements(): string[] {
  const stmts: string[] = [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES (${d("2026-08-04")},1,'t'),(${d("2026-08-05")},2,'t'),(${d("2026-08-06")},3,'t'),(${d("2026-08-07")},4,'t')`,
    `CREATE TABLE daily(code VARCHAR, market VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT, is_suspended SMALLINT, pre_close DOUBLE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, pct_chg DOUBLE, amplitude DOUBLE, avg_price DOUBLE, limit_rule VARCHAR, volume DOUBLE, amount DOUBLE, volume_ratio_5d DOUBLE, turnover_rate DOUBLE, open_auction_amount DOUBLE, close_auction_amount DOUBLE, auction_amount_ratio DOUBLE, float_mv DOUBLE, total_mv DOUBLE)`,
    `CREATE TABLE zt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE, 封单金额 DOUBLE, 首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停原因 VARCHAR, 连续涨停天数 BIGINT, 几天几板 VARCHAR, 板型 VARCHAR, 涨停成交额_万 DOUBLE, 涨停最大封单额_万 DOUBLE, 封成比 DOUBLE, 封单量 DOUBLE, 原因揭秘 VARCHAR, 抓取时间 VARCHAR, 当日收盘 DOUBLE, 当日涨跌幅 DOUBLE, 收盘校验 VARCHAR)`,
    `CREATE TABLE zb_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)`,
    `CREATE TABLE dt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)`,
    `CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE)`,
  ];
  const addDaily = (code: string, date: string, name: string, pct = 10) => {
    stmts.push(`INSERT INTO daily VALUES (${sq(code)},${sq(code.startsWith("6") ? "SH" : "SZ")},${d(date)},${sq(name)},0,0,9,10,10.2,9.8,10,${num(pct)},5,10,'main_10',1000000,10000000,1.2,5,NULL,NULL,NULL,NULL,NULL)`);
  };
  const addZt = (date: string, code: string, name: string, boards: number, reason: string, first = "09:25:00") => {
    stmts.push(`INSERT INTO zt_pool VALUES (${sq(date.replaceAll("-", ""))},${sq(code)},${sq(name)},'1',10,100000,${sq(first)},${sq(first)},0,${sq(reason)},${boards},${sq(`${boards}天${boards}板`)},'换手板',100,20,0.5,1000,${sq(`${name}原因`)},'x',10,10,'ok')`);
  };
  // 2026-08-06:5 只涨停股(同题材/同行业 + 负相关对)
  addDaily("600001", DATE, "甲科技"); addDaily("600002", DATE, "乙科技"); addDaily("600003", DATE, "丙科技");
  addDaily("600004", DATE, "丁制造"); addDaily("600005", DATE, "戊材料");
  addZt(DATE, "600001", "甲科技", 2, "芯片.算力");
  addZt(DATE, "600002", "乙科技", 1, "芯片");
  addZt(DATE, "600003", "丙科技", 1, "芯片.算力");
  addZt(DATE, "600004", "丁制造", 1, "机器人");
  addZt(DATE, "600005", "戊材料", 1, "锂电");
  // 2026-08-04:3 只池内股票,但本地分钟只有 1 只 → 覆盖率不足
  addDaily("600001", "2026-08-04", "甲科技"); addDaily("600002", "2026-08-04", "乙科技"); addDaily("600003", "2026-08-04", "丙科技");
  addZt("2026-08-04", "600001", "甲科技", 1, "芯片");
  addZt("2026-08-04", "600002", "乙科技", 1, "芯片");
  addZt("2026-08-04", "600003", "丙科技", 1, "芯片");
  // 2026-08-05:2 只池内股票,没有本地分钟数据
  addDaily("600001", "2026-08-05", "甲科技"); addDaily("600002", "2026-08-05", "乙科技");
  addZt("2026-08-05", "600001", "甲科技", 1, "芯片");
  addZt("2026-08-05", "600002", "乙科技", 1, "芯片");
  stmts.push(`INSERT INTO stock_industry VALUES
    ('600001','申万一级(新浪)','电子',${d("2020-01-01")},NULL),
    ('600002','申万一级(新浪)','电子',${d("2020-01-01")},NULL),
    ('600003','申万一级(新浪)','电子',${d("2020-01-01")},NULL),
    ('600004','申万一级(新浪)','机械设备',${d("2020-01-01")},NULL),
    ('600005','申万一级(新浪)','有色金属',${d("2020-01-01")},NULL)`);
  return stmts;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-stock-linkage-"));
  dbFile = path.join(tmpDir, "astock.db");
  await createDuckDb(dbFile, fixtureStatements());
  const base = baseReturns();
  const rows: MinuteRowInput[] = [
    ...barsFromReturns("600001", DATE, base),
    ...barsFromReturns("600002", DATE, scaled(base, 1.1)),
    ...barsFromReturns("600003", DATE, scaled(base, 0.9)),
    ...barsFromReturns("600004", DATE, scaled(base, 0.4)),
    ...barsFromReturns("600005", DATE, scaled(base, -0.8)),
    // 2026-08-04 只有 600001 有分钟数据
    ...barsFromReturns("600001", "2026-08-04", base),
  ];
  await writeMinuteParquet(tmpDir, "m1", "2026", rows);
  fake = makeFakeRepo("vra-stock-linkage-repo-");
  fake.setCfg({});
  process.env[HISTORY_DB_ENV] = dbFile;
  resetMinuteCaches();
  await resetHistoryDuckDb();
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
  resetMinuteCaches();
  resetReviews();
  fake?.cleanup();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(() => resetReviews());

function makeTurn(opts: { texts?: Partial<Record<string, string>>; gate?: Promise<void> } = {}): TurnFn & { seen: { session: string; message: string }[] } {
  const seen: { session: string; message: string }[] = [];
  const fn = (async (message: string, session: string, signal?: AbortSignal) => {
    seen.push({ session, message });
    if (opts.gate) await opts.gate;
    if (signal?.aborted) throw new Error("aborted");
    if (opts.texts) {
      for (const [k, v] of Object.entries(opts.texts)) if (session.endsWith(`-${k}`)) return v!;
    }
    const idMatch = message.match(/\[(ev-[0-9a-f]{6,})\]/);
    const cite = idMatch ? `[${idMatch[1]}]` : "";
    if (session.endsWith("-sync")) return `同步与跟随: 数据见${cite}，另外引用了[ev-deadbeef0000]，算式 1+1=3。`;
    if (session.endsWith("-seesaw")) return "跷跷板与背离: 反向异动次数按证据如实写，次数为 0 的写未观察到。";
    if (session.endsWith("-summary")) return "汇总与反证: 归纳最可靠的线索，列出反证与缺口，并给条件式观察点。";
    throw new Error(`没给 ${session} 准备正文`);
  }) as TurnFn & { seen: typeof seen };
  fn.seen = seen;
  return fn;
}

test("GET 视图:分段 / meta / 方法口径 / 空台账;日期非交易日与非法 pool 报错", async () => {
  const v: LinkageViewResult = await stockReviewLinkage(fake.ctx, { date: DATE, pool: "zt" }, sig(), NOW);
  assert.equal(v.date, DATE);
  assert.equal(v.pool, "zt");
  assert.deepEqual(v.sections.map((s) => s.id), ["sync", "seesaw", "summary"]);
  assert.deepEqual(v.sections.map((s) => s.label), ["同步与跟随", "跷跷板与背离", "汇总与反证"]);
  assert.equal(v.meta.pool_total, 5);
  assert.equal(v.meta.local_minute_max_date, "2026-08-06");
  assert.match(v.meta.minute_source_note, /本地分钟库/);
  assert.match(v.method_note, /Pearson/);
  assert.match(v.method_note, /不是因果/);
  assert.match(v.method_note, /不构成投资建议/);
  assert.deepEqual(v.versions, []);
  assert.deepEqual(v.runs, []);

  await assert.rejects(stockReviewLinkage(fake.ctx, { date: "2026-08-08", pool: "zt" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
  await assert.rejects(stockReviewLinkage(fake.ctx, { date: DATE, pool: "all" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query");
  await assert.rejects(stockReviewLinkageAct(fake.ctx, { action: "rerun" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_request");
});

test("确定性计算 + AI 三段:证据编号与数字核对、存台账、versions 带 pool;汇总看到前两段", async () => {
  const turn = makeTurn();
  const started = await startStockReviewLinkage(fake.ctx, { date: DATE, pool: "zt", ai: "测试AI" }, sig(), NOW, turn);
  assert.equal(started.done, false);
  assert.equal(started.date, DATE);
  assert.deepEqual(started.stages.map((s) => s.id), ["sync", "seesaw", "summary"]);
  assert.ok(started.stages.every((s) => s.status === "pending" || s.status === "running"));
  assert.deepEqual(started.conditions, []);
  assert.equal(started.conditions_note, "");
  const r = await reviewFinished(started.id);
  assert.equal(r.outcome, "completed");
  assert.deepEqual(r.stages.map((s) => `${s.id}:${s.status}`), ["sync:done", "seesaw:done", "summary:done"]);
  assert.equal(r.stages[0]!.evidence_count > 0, true);
  assert.equal(r.stages[1]!.evidence_count > 0, true);
  assert.equal(r.stages[2]!.evidence_count > 0, true);
  assert.ok(r.saved_id, `应已保存: ${r.save_error}`);
  assert.equal(r.save_error, null);

  // 三个独立会话、每段提示词不同;汇总看到前两段正文与证据编号
  const msg = (sec: string) => turn.seen.find((x) => x.session.endsWith(`-${sec}`))!.message;
  assert.equal(new Set(turn.seen.map((x) => x.session)).size, 3);
  assert.match(msg("sync"), /同步与跟随/);
  assert.match(msg("sync"), /正相关对/);
  assert.match(msg("sync"), /同向异动/);
  assert.doesNotMatch(msg("sync"), /跷跷板反向异动/);
  assert.match(msg("seesaw"), /跷跷板与背离/);
  assert.match(msg("seesaw"), /负相关对/);
  assert.match(msg("seesaw"), /跷跷板反向异动/);
  assert.doesNotMatch(msg("seesaw"), /正相关对/);
  assert.match(msg("summary"), /汇总与反证/);
  assert.match(msg("summary"), /同步与跟随: 数据见/);
  assert.match(msg("summary"), /跷跷板与背离/);
  // 证据里有预期事件:正相关 r=1 对、负相关对、跷跷板反向次数、全池同步拉升/跳水、题材/行业同向异动
  assert.match(msg("sync"), /r=1;/);
  assert.match(msg("sync"), /全池同步拉升/);
  assert.match(msg("sync"), /全池同步跳水/);
  assert.match(msg("sync"), /题材同向异动|行业同向异动/);
  assert.match(msg("seesaw"), /合计=4次/);
  assert.match(msg("seesaw"), /r=-1;/);
  assert.match(msg("sync"), /本地分钟库 1 分钟线/);

  // 核对:引用了资料包里的编号 + 编造编号被单列;算式 1+1=3 被标出来
  const sync = r.stages.find((s) => s.id === "sync")!;
  assert.ok(sync.cited && sync.cited.length >= 1);
  assert.deepEqual(sync.unknown_cites, ["ev-deadbeef0000"]);
  assert.ok(sync.audit && sync.audit.bad_math.length >= 1, JSON.stringify(sync.audit));
  assert.ok(sync.audit!.bad_math.some((b) => b.stated === 3 && b.recomputed === 2));

  // 台账记录:kind / pool / sections 通过校验;GET versions 带回
  const records = ledgerList(fake.ctx, LEDGER_KIND)[LEDGER_KIND] ?? [];
  assert.equal(records.length, 1);
  const rec = records[0]!;
  assert.equal(rec.date, DATE);
  assert.equal(rec.pool, "zt");
  assert.equal(ledgerCheck(fake.ctx, LEDGER_KIND, rec), null);
  const secs = rec.sections as { id: string; status: string; text: string; audit?: unknown; cited?: unknown[] }[];
  assert.deepEqual(secs.map((s) => s.id), ["sync", "seesaw", "summary"]);
  assert.ok(secs.every((s) => s.status === "done" && s.text.length > 0));
  assert.ok(secs[0]!.audit && secs[0]!.cited);

  const v = await stockReviewLinkage(fake.ctx, { date: DATE, pool: "zt" }, sig(), NOW);
  assert.equal(v.versions.length, 1);
  assert.equal(v.versions[0]!.pool, "zt");
  assert.equal(v.versions[0]!.id, r.saved_id);
  assert.deepEqual(v.versions[0]!.sections.map((s) => s.label), ["同步与跟随", "跷跷板与背离", "汇总与反证"]);
  assert.ok(v.versions[0]!.sections[0]!.audit);
  // 另一 pool 的 versions 不混进来
  const other = await stockReviewLinkage(fake.ctx, { date: DATE, pool: "zb" }, sig(), NOW);
  assert.equal(other.meta.pool_total, 0);
  assert.deepEqual(other.versions, []);
});

test("同组并发被拒(review_busy);取消后 outcome=cancelled 且不存台账", async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  let turnStarted!: () => void;
  const startedP = new Promise<void>((r) => { turnStarted = r; });
  const gated: TurnFn = async (message, session, signal) => {
    turnStarted();
    if (session.endsWith("-sync")) await gate;
    return await makeTurn()(message, session, signal);
  };
  const run = await startStockReviewLinkage(fake.ctx, { date: DATE, pool: "zt" }, sig(), NOW, gated);
  await startedP;
  await assert.rejects(
    startStockReviewLinkage(fake.ctx, { date: DATE, pool: "zt" }, sig(), NOW, makeTurn()),
    (e: unknown) => e instanceof ServiceError && e.code === "review_busy",
  );
  releaseGate();
  const done = await reviewFinished(run.id);
  assert.equal(done.outcome, "completed");

  // 取消:AI 一直等,直到 signal 中止
  resetReviews();
  let cancelStarted!: () => void;
  const cancelStartedP = new Promise<void>((r) => { cancelStarted = r; });
  const hanging: TurnFn = async (_message, _session, signal) => {
    cancelStarted();
    return await new Promise<string>((_, reject) => {
      if (signal?.aborted) return reject(new Error("aborted"));
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  const run2 = await startStockReviewLinkage(fake.ctx, { date: DATE, pool: "zt" }, sig(), NOW, hanging);
  await cancelStartedP;
  const cancelled = await stockReviewLinkageAct(fake.ctx, { action: "cancel", id: run2.id }, sig(), NOW);
  assert.equal(cancelled.id, run2.id);
  const final = await reviewFinished(run2.id);
  assert.equal(final.outcome, "cancelled");
  assert.equal(final.saved_id, null);
});

test("无数据 / 覆盖不足:返回 no_data 并说明;未接 AI 不取分钟数据", async () => {
  // 2026-08-05 有 2 只池内股票但没有本地分钟数据 → no_data
  await assert.rejects(
    startStockReviewLinkage(fake.ctx, { date: "2026-08-05", pool: "zt" }, sig(), NOW, makeTurn()),
    (e: unknown) => e instanceof ServiceError && e.code === "no_data" && /本地 1 分钟库/.test(e.message),
  );
  // 2026-08-04 3 只股票只有 1 只有效分钟收益(>=60) → 覆盖率不足
  await assert.rejects(
    startStockReviewLinkage(fake.ctx, { date: "2026-08-04", pool: "zt" }, sig(), NOW, makeTurn()),
    (e: unknown) => e instanceof ServiceError && e.code === "no_data" && /覆盖不足/.test(e.message),
  );
  // 没接 AI(executionMode=direct)在取数前就报错
  await assert.rejects(
    stockReviewLinkageAct(fake.ctx, { action: "start", date: DATE, pool: "zt", executionMode: "direct" }, sig(), NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "agent_required",
  );
  // 日期非法
  await assert.rejects(
    startStockReviewLinkage(fake.ctx, { date: "2026-02-31", pool: "zt" }, sig(), NOW, makeTurn()),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_request",
  );
  await assert.rejects(
    startStockReviewLinkage(fake.ctx, { date: DATE, pool: "all" }, sig(), NOW, makeTurn()),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_request",
  );
  assert.equal(FINANCE_LEDGER_KINDS.stock_review_linkage!.required.includes("pool"), true);
});
