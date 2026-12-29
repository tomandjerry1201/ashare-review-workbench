/**
 * 页面业务日上下文的日历事实缓存 / 本地预检测试(全部用临时目录与合成 DuckDB,不联网)。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register.ts";
import { FINANCE_PAGE_CONTEXT } from "../src/finance/page_queries.ts";
import {
  beijingClock,
  cachedPageCalendarFacts,
  localSnapshotCalendarFacts,
  phaseAt,
  rememberPageCalendarFacts,
  resetPageCalendarCache,
  resolveLocalPageCalendar,
} from "../src/finance/page_calendar.ts";
import { resetHistoryDuckDb, HISTORY_DB_ENV } from "../src/finance/history_duckdb.ts";
import { clearHistoryStoreCaches } from "../src/finance/history_store.ts";
import { pageQuery, type FetchResult, type ServiceContext } from "../src/service.ts";

const ORIGINAL_DB_ENV = process.env[HISTORY_DB_ENV];
const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function beijingDay(offsetDays = 0): string {
  const d = new Date(Date.now() + 8 * 60 * 60 * 1000 + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function shiftDay(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function sq(v: string): string {
  return `'${v.replaceAll("'", "''")}'`;
}

async function createHistoryDb(file: string, statements: string[]): Promise<void> {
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

async function setHistoryDb(dbPath: string | null): Promise<void> {
  resetPageCalendarCache();
  clearHistoryStoreCaches();
  await resetHistoryDuckDb();
  if (dbPath === null) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = dbPath;
}

afterEach(async () => {
  await resetHistoryDuckDb();
  clearHistoryStoreCaches();
  resetPageCalendarCache();
  if (ORIGINAL_DB_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_DB_ENV;
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const ctxOf = (dataRoot: string): ServiceContext => ({
  repoRoot: process.cwd(), dataRoot, python: "python3", node: process.execPath,
});

const OK = { status: "ok", evidence: [{ field: "x", value: 1 }] };
function resultOf(envelope: Record<string, unknown>, fetchedAt = new Date().toISOString()): FetchResult {
  return { envelope, exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at: fetchedAt };
}
const CAL = (last: string, prev: string, todayTrading: boolean, phase: string) => ({
  status: "ok",
  evidence: [
    { field: "last_trading_day", value: last },
    { field: "previous_trading_day", value: prev },
    { field: "is_today_trading_day", value: todayTrading },
    { field: "session_phase", value: phase },
  ],
});

test("本地 DuckDB 覆盖今天且今天是交易日:本地直接确定上下文,不调用在线 fetch_trade_calendar", async () => {
  const today = beijingDay(0);
  const prev = beijingDay(-1);
  const dbFile = path.join(tmpDir("vra-cal-db-"), "astock.db");
  const tradingDays = [-4, -3, -2, -1, 0].map((n) => beijingDay(n));
  await createHistoryDb(dbFile, [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES ${tradingDays.map((d, i) => `(DATE ${sq(d)},${i + 1},'test')`).join(",")}`,
  ]);
  await setHistoryDb(dbFile);

  const calls: string[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
    calls.push(req.endpoint);
    if (req.endpoint === "fetch_trade_calendar") throw new Error("本地已能确定交易日,不应调用在线日历");
    return resultOf(OK);
  }) as never;
  const ctx = ctxOf(tmpDir("vra-cal-root-"));
  try {
    const clock = beijingClock(new Date().toISOString())!;
    const expectedReview = clock.minutes < 15 * 60 ? prev : today;
    for (let i = 0; i < 2; i += 1) {
      const r = await pageQuery(ctx, { query: "shortline" }, { fetch, log: () => {} });
      assert.equal(r.context?.last_trading_day, today);
      assert.equal(r.context?.previous_trading_day, prev);
      assert.equal(r.context?.is_today_trading_day, true);
      assert.equal(r.context?.session_phase, phaseAt(clock, true), "时段按当前北京时间重算");
      assert.equal(r.context?.review_date, expectedReview);
      assert.equal(r.context?.live_available, phaseAt(clock, true) === "trading");
      assert.equal(r.context?.realtime_matches_review_day, phaseAt(clock, true) === "post_close");
      assert.equal(r.context?.context_partial, undefined, "本地能证明时是正常成功,不是降级");
      assert.equal(r.blocks.find((b) => b.id === "emotion")?.status, "ok");
    }
    assert.ok(!calls.includes("fetch_trade_calendar"), "两次打开都不应触发在线日历");
  } finally {
    await setHistoryDb(null);
  }
});

test("本地 DuckDB 覆盖到今天且今天不在日历中:保守判为非交易日,不调用在线日历、不猜交易日", async () => {
  const today = beijingDay(0);
  const last = beijingDay(-1);
  const prev = beijingDay(-2);
  const dbFile = path.join(tmpDir("vra-cal-db-"), "astock.db");
  await createHistoryDb(dbFile, [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES
      (DATE ${sq(beijingDay(-4))},1,'test'),(DATE ${sq(beijingDay(-3))},2,'test'),
      (DATE ${sq(prev)},3,'test'),(DATE ${sq(last)},4,'test'),
      (DATE ${sq(beijingDay(5))},5,'test')`,
  ]);
  await setHistoryDb(dbFile);

  const calls: string[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
    calls.push(req.endpoint);
    if (req.endpoint === "fetch_trade_calendar") throw new Error("本地已能证明今天休市,不应调用在线日历");
    return resultOf(OK);
  }) as never;
  const ctx = ctxOf(tmpDir("vra-cal-root-"));
  try {
    const r = await pageQuery(ctx, { query: "shortline" }, { fetch, log: () => {} });
    assert.equal(r.context?.is_today_trading_day, false);
    assert.equal(r.context?.last_trading_day, last);
    assert.equal(r.context?.previous_trading_day, prev);
    assert.equal(r.context?.session_phase, "non_trading_day");
    assert.equal(r.context?.review_date, last);
    assert.equal(r.context?.live_available, false);
    assert.equal(r.context?.realtime_matches_review_day, true);
    assert.ok(!calls.includes("fetch_trade_calendar"));
  } finally {
    await setHistoryDb(null);
  }
});

test("本地 DuckDB 覆盖不到今天时不自作聪明判休市:回到在线探针并采用在线结果", async () => {
  const today = beijingDay(0);
  const prev = beijingDay(-1);
  const dbFile = path.join(tmpDir("vra-cal-db-"), "astock.db");
  await createHistoryDb(dbFile, [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES
      (DATE ${sq(beijingDay(-3))},1,'test'),(DATE ${sq(beijingDay(-2))},2,'test'),(DATE ${sq(prev)},3,'test')`,
  ]);
  await setHistoryDb(dbFile);

  const clock = beijingClock(new Date().toISOString())!;
  const phase = phaseAt(clock, true);
  const calls: string[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
    calls.push(req.endpoint);
    if (req.endpoint === "fetch_trade_calendar") return resultOf(CAL(today, prev, true, phase));
    return resultOf(OK);
  }) as never;
  const ctx = ctxOf(tmpDir("vra-cal-root-"));
  try {
    const r = await pageQuery(ctx, { query: "shortline" }, { fetch, log: () => {} });
    assert.equal(calls.filter((e) => e === "fetch_trade_calendar").length, 1, "本地证明不了时必须走在线探针");
    assert.equal(r.context?.last_trading_day, today);
    assert.equal(r.context?.is_today_trading_day, true);
    assert.equal(r.context?.session_phase, phase);
  } finally {
    await setHistoryDb(null);
  }
});

test("同一天第二次打开命中进程缓存不重复在线取日历;跨日缓存失效;dataRoot 隔离", async () => {
  await setHistoryDb(null);
  const today = beijingDay(0);
  const prev = beijingDay(-1);
  const clock = beijingClock(new Date().toISOString())!;
  const phase = phaseAt(clock, true);
  const calls: string[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
    calls.push(req.endpoint);
    if (req.endpoint === "fetch_trade_calendar") return resultOf(CAL(today, prev, true, phase));
    return resultOf(OK);
  }) as never;
  const rootA = tmpDir("vra-cal-root-a-");
  const rootB = tmpDir("vra-cal-root-b-");
  try {
    const expectedReview = phase === "post_close" ? today : prev;
    const r1 = await pageQuery(ctxOf(rootA), { query: "shortline" }, { fetch, log: () => {} });
    const r2 = await pageQuery(ctxOf(rootA), { query: "shortline" }, { fetch, log: () => {} });
    assert.equal(calls.filter((e) => e === "fetch_trade_calendar").length, 1, "同一天第二次不应再在线取日历");
    assert.equal(r1.context?.review_date, expectedReview);
    assert.equal(r2.context?.review_date, expectedReview);
    assert.equal(r1.context?.context_partial, undefined);
    assert.equal(r2.context?.context_partial, undefined);

    // 进程缓存按北京日期 + dataRoot 隔离:另一个数据根不能蹭到这份事实
    const otherRootAtSameTime = await resolveLocalPageCalendar({
      dataRoot: rootB,
      nowIso: new Date().toISOString(),
    });
    assert.equal(otherRootAtSameTime, null, "不同 dataRoot 不能串用缓存");

    // 同一天不同时段:缓存只复用日期事实,session_phase 按传入时刻重算
    const morningIso = `${today}T02:00:00.000Z`; // 北京 10:00
    const morning = await resolveLocalPageCalendar({ dataRoot: rootA, nowIso: morningIso });
    assert.equal(morning?.facts.session_phase, "trading");
    const afterCloseIso = `${today}T07:30:00.000Z`; // 北京 15:30
    const afterClose = await resolveLocalPageCalendar({ dataRoot: rootA, nowIso: afterCloseIso });
    assert.equal(afterClose?.facts.session_phase, "post_close");
    assert.equal(afterClose?.facts.last_trading_day, today);

    // 跨日:第二天同一个数据根不得复用昨天的事实
    const nextDayIso = `${shiftDay(today, 1)}T02:00:00.000Z`;
    const nextDay = await resolveLocalPageCalendar({ dataRoot: rootA, nowIso: nextDayIso });
    assert.equal(nextDay, null, "跨日缓存必须失效");
  } finally {
    await setHistoryDb(null);
  }
});

test("缓存事实的时段按当前北京时间重算(盘前/盘中/盘后),并支持 live 看法;跨日不返回旧事实", async () => {
  await setHistoryDb(null);
  const root = tmpDir("vra-cal-root-");
  try {
    assert.equal(rememberPageCalendarFacts(root, "2026-12-29T02:00:00Z", {
      last_trading_day: "2026-12-29", previous_trading_day: "2026-12-28",
      is_today_trading_day: true, session_phase: "pre_open",
    }), true);

    const preOpen = await FINANCE_PAGE_CONTEXT.localResolve!({ dataRoot: root, now: "2026-12-29T01:00:00Z" });
    assert.equal(preOpen?.values.session_phase, "pre_open");
    assert.equal(preOpen?.values.review_date, "2026-12-28");
    assert.equal(preOpen?.values.live_available, false);
    assert.equal(preOpen?.values.realtime_matches_review_day, false);

    const trading = await FINANCE_PAGE_CONTEXT.localResolve!({ dataRoot: root, now: "2026-12-29T02:00:00Z", mode: "live" });
    assert.equal(trading?.values.session_phase, "trading");
    assert.equal(trading?.values.review_date, "2026-12-29", "mode=live 盘中看今天");
    assert.equal(trading?.values.live, true);
    assert.equal(trading?.values.live_available, true);
    assert.deepEqual(trading?.inject, { date: "2026-12-29", date_compact: "20261229" });

    const postClose = await FINANCE_PAGE_CONTEXT.localResolve!({ dataRoot: root, now: "2026-12-29T07:30:00Z" });
    assert.equal(postClose?.values.session_phase, "post_close");
    assert.equal(postClose?.values.review_date, "2026-12-29", "收盘后看今天");
    assert.equal(postClose?.values.live_available, false);
    assert.equal(postClose?.values.realtime_matches_review_day, true);

    const nextDay = await FINANCE_PAGE_CONTEXT.localResolve!({ dataRoot: root, now: "2026-12-30T02:00:00Z" });
    assert.equal(nextDay, null, "跨日不返回昨天的缓存事实");

    // 与当前日期不自洽的事实不写入缓存(不会把昨天/别的日期当今天)
    assert.equal(rememberPageCalendarFacts(root, "2026-12-29T02:00:00Z", {
      last_trading_day: "2026-10-09", previous_trading_day: "2026-10-08",
      is_today_trading_day: true, session_phase: "trading",
    }), false);
    assert.equal(cachedPageCalendarFacts(root, "2026-10-09T02:00:00Z"), null);
  } finally {
    await setHistoryDb(null);
  }
});

test("本地无历史库且在线日历失败:保持原有 context_error 语义,不把失败当成正常日期", async () => {
  await setHistoryDb(null);
  const root = tmpDir("vra-cal-root-");
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
    if (req.endpoint === "fetch_trade_calendar") throw new Error("baostock 连接失败");
    return resultOf(OK);
  }) as never;
  const r = await pageQuery(ctxOf(root), { query: "shortline" }, { fetch, log: () => {} });
  assert.ok(r.context_error, "必须明确给出 context 错误");
  assert.match(String(r.context_error), /baostock 连接失败/);
  assert.equal(r.context?.review_date, undefined);
  assert.equal(r.context?.last_trading_day, undefined);
  assert.equal(r.context?.context_partial, undefined, "没推出来不能标 partial 成功");
  assert.equal(r.blocks.find((b) => b.id === "emotion")?.status, "missing");
});

test("昨天的日历快照不能伪造今天;当天快照回退时也按当前北京时间重算时段", () => {
  const clock = beijingClock("2026-12-29T07:30:00Z")!; // 北京 2026-12-29 15:30
  const env = CAL("2026-12-29", "2026-12-28", true, "trading");
  assert.equal(localSnapshotCalendarFacts({ envelope: env, fetched_at: "2026-12-28T15:00:00+08:00" }, clock), null, "昨天取的快照不能当今天");
  const sameDay = localSnapshotCalendarFacts({ envelope: env, fetched_at: "2026-12-29T09:00:00+08:00" }, clock);
  assert.equal(sameDay?.session_phase, "post_close", "快照里的旧 session_phase 不能被冻结");
  assert.equal(sameDay?.last_trading_day, "2026-12-29");
});
