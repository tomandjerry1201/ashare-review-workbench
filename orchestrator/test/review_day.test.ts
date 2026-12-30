import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register.ts";
import "../src/finance/register_tasks.ts";
import { reviewDay } from "../src/finance/review_day.ts";
import { clearHistoryStoreCaches } from "../src/finance/history_store.ts";
import { resetHistoryDuckDb, HISTORY_DB_ENV } from "../src/finance/history_duckdb.ts";
import { ServiceError, type ServiceContext } from "../src/service.ts";
import { listViews } from "../src/views.ts";
import { pageQuery, type FetchResult } from "../src/service.ts";

const ORIGINAL_DB_ENV = process.env[HISTORY_DB_ENV];
const tempDirs: string[] = [];
const ctxOf = (dataRoot: string): ServiceContext => ({ repoRoot: process.cwd(), dataRoot, python: "python3", node: process.execPath });

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await resetHistoryDuckDb();
  clearHistoryStoreCaches();
  if (ORIGINAL_DB_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_DB_ENV;
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function createCalendarDb(file: string, days: string[]): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    await conn.run("CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)");
    await conn.run("CREATE TABLE daily(trade_date DATE, code VARCHAR)");
    if (days.length) {
      await conn.run(`INSERT INTO trading_calendar VALUES ${days.map((d, i) => `(DATE '${d}', ${i + 1}, 'test')`).join(",")}`);
    }
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

const sig = () => new AbortController().signal;
const rejectWith = (re: RegExp) => (e: unknown) => e instanceof ServiceError && e.code === "bad_query" && re.test(e.message);

test("复盘日校验已注册;历史库覆盖内非交易日拒绝,交易日放行", async () => {
  assert.ok(listViews().some((v) => v.id === "review_day"));
  const dbFile = path.join(tmpDir("vra-review-day-"), "astock.db");
  await createCalendarDb(dbFile, ["2026-10-08", "2026-10-09", "2026-10-12", "2026-10-23"]);
  process.env[HISTORY_DB_ENV] = dbFile;
  const ctx = ctxOf(tmpDir("vra-review-root-"));
  const now = new Date("2026-10-15T04:00:00.000Z");
  assert.deepEqual(await reviewDay(ctx, { date: "2026-10-09" }, sig(), now), { date: "2026-10-09", trading_day: true, checked: "history" });
  // 2026-10-10 是周六,且在覆盖区间内但不在交易日历里
  await assert.rejects(reviewDay(ctx, { date: "2026-10-10" }, sig(), now), rejectWith(/不是交易日/));
  // 覆盖区间内的平日、但日历里没有 → 不是交易日(节假日)
  await assert.rejects(reviewDay(ctx, { date: "2026-10-13" }, sig(), now), rejectWith(/不是交易日/));
  await assert.rejects(reviewDay(ctx, { date: "2026-10-16" }, sig(), now), rejectWith(/还没到/));
});

test("没有历史库时:_format / 未来 / 周末直接拒绝,工作日放行", async () => {
  delete process.env[HISTORY_DB_ENV];
  const ctx = ctxOf(tmpDir("vra-review-root-"));
  const now = new Date("2026-10-15T04:00:00.000Z");
  await assert.rejects(reviewDay(ctx, { date: "2026-2-3" }, sig(), now), rejectWith(/YYYY-MM-DD/));
  await assert.rejects(reviewDay(ctx, { date: "2026-02-30" }, sig(), now), rejectWith(/YYYY-MM-DD/));
  await assert.rejects(reviewDay(ctx, { date: "2026-10-16" }, sig(), now), rejectWith(/还没到/));
  await assert.rejects(reviewDay(ctx, { date: "2026-10-10" }, sig(), now), rejectWith(/不是交易日/));
  assert.deepEqual(await reviewDay(ctx, { date: "2026-10-08" }, sig(), now), { date: "2026-10-08", trading_day: true, checked: "weekday" });
});

test("pageQuery review:日期覆盖白名单真的把所选日期交给端点,其它参数扔掉", async () => {
  const calls: { endpoint: string; args?: Record<string, unknown> }[] = [];
  const CAL = {
    status: "ok",
    evidence: [
      { field: "last_trading_day", value: "2026-10-09" },
      { field: "previous_trading_day", value: "2026-10-08" },
      { field: "is_today_trading_day", value: true },
      { field: "session_phase", value: "trading" },
    ],
  };
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string; args?: Record<string, unknown> }): Promise<FetchResult> => {
    calls.push({ endpoint: req.endpoint, args: req.args });
    return { envelope: req.endpoint === "fetch_trade_calendar" ? CAL : { status: "ok", evidence: [{ field: "x", value: 1 }] }, exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at: "2026-10-09T13:00:00+08:00" };
  }) as never;
  await pageQuery(ctxOf(tmpDir("vra-review-root-")), {
    query: "review",
    blockArgs: {
      sentiment: { date: "20261008", lookback: 99 },
      zt_pool: { date: "20261008" },
      yzt: { date: "20261008" },
      reason: { date: "2026-10-08" },
      dragon: { trade_date: "2026-10-08" },
      trend: { end: "2026-10-08" },
      margin: { days: 250 },
      breadth: { date: "2026-10-08" }, // 未声明 userArgs → 丢掉
    },
  }, { fetch, log: () => {} });
  const arg = (ep: string) => calls.find((c) => c.endpoint === ep)?.args;
  assert.deepEqual(arg("em_limit_up_sentiment"), { date: "20261008" });
  assert.deepEqual(arg("em_zt_pool"), { date: "20261008" });
  assert.deepEqual(arg("em_yzt_pool"), { date: "20261008" });
  assert.deepEqual(arg("ths_hot_reason"), { date: "2026-10-08" });
  assert.deepEqual(arg("em_daily_dragon_tiger"), { trade_date: "2026-10-08" });
  assert.deepEqual(arg("em_market_trend"), { days: 300, end: "2026-10-08" });
  assert.deepEqual(arg("em_market_margin"), { days: 250 });
  assert.deepEqual(arg("em_market_breadth"), {});
});
