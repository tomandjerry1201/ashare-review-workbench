/**
 * 后台预热测试:日历 / 慢源 / 页面 / 收盘补预热均可注入 fetch 与时钟,不联网、不等真实定时器。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import "../src/finance/register.ts";
import { FINANCE_PLUGIN } from "../src/finance/plugin.ts";
import { registerPlugin, resetPlugin, type Plugin, type PageQueryDef } from "../src/plugin.ts";
import {
  CLOSE_PREWARM_ENDPOINTS, PREWARM_PAGE_QUERIES, PREWARM_SLOW_TARGETS,
  prewarmBeat, prewarmCalendar, prewarmClose, prewarmEnabled, prewarmPageIntervalMs, prewarmPages,
  prewarmSlow, prewarmStatus, prewarmTimeoutMs, resetPrewarmForTests, triggerClosePrewarm,
} from "../src/finance/prewarm.ts";
import { cachedPageCalendarFacts, rememberPageCalendarFacts, resetPageCalendarCache } from "../src/finance/page_calendar.ts";
import type { FetchResult, ServiceContext } from "../src/service.ts";
import { cleanupDataRoot } from "./helpers/storage.ts";

const OK = { status: "ok", evidence: [{ field: "x", value: 1 }], extra: {} };
const CAL = (day = "2026-10-08", prev = "2026-10-07") => ({
  status: "ok",
  evidence: [
    { field: "last_trading_day", value: day },
    { field: "previous_trading_day", value: prev },
    { field: "is_today_trading_day", value: true },
    { field: "session_phase", value: "trading" },
  ],
});
const resultOf = (envelope: Record<string, unknown>): FetchResult => ({
  envelope, exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at: new Date().toISOString(),
});
function tmpCtx(): ServiceContext {
  return { repoRoot: "", dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "vra-prewarm-")), python: "python3", node: process.execPath };
}
async function waitIdle(ctx: ServiceContext, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (prewarmStatus(ctx).running.length === 0 && Object.keys(prewarmStatus(ctx).tasks).length > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`预热任务未收口:${JSON.stringify(prewarmStatus(ctx))}`);
}

after(() => {
  resetPlugin();
  registerPlugin(FINANCE_PLUGIN);
  resetPrewarmForTests();
  resetPageCalendarCache();
});

test("配置项默认值与环境变量解析", () => {
  assert.equal(prewarmEnabled({}), true);
  for (const v of ["0", "off", "false", "disabled", ""]) assert.equal(prewarmEnabled({ VRA_PREWARM_ENABLED: v }), false, v);
  assert.equal(prewarmPageIntervalMs({}), 120_000);
  assert.equal(prewarmPageIntervalMs({ VRA_PREWARM_PAGE_INTERVAL_SEC: "30" }), 30_000);
  assert.equal(prewarmPageIntervalMs({ VRA_PREWARM_PAGE_INTERVAL_SEC: "1" }), 30_000, "下限 30s");
  assert.equal(prewarmTimeoutMs({}), 60_000);
  assert.equal(prewarmTimeoutMs({ VRA_PREWARM_TIMEOUT_MS: "5000" }), 5_000);
  assert.equal(prewarmTimeoutMs({ VRA_PREWARM_TIMEOUT_MS: "999999" }), 300_000, "上限 300s");
  assert.deepEqual([...PREWARM_PAGE_QUERIES], ["today", "review", "sectors"]);
  assert.deepEqual(PREWARM_SLOW_TARGETS.map((t) => t.endpoint), ["gpu_rent_thermometer", "dram_spot_thermo", "rss_news"]);
  assert.deepEqual(PREWARM_SLOW_TARGETS[2]!.args, { industry: "ai", per_source: 10 });
});

test("prewarmCalendar:调用 fetch_trade_calendar(fresh) 并写入当天日历缓存;失败安静返回", async () => {
  resetPageCalendarCache();
  const ctx = tmpCtx();
  const calls: unknown[] = [];
  const now = new Date("2026-10-08T02:00:00Z"); // 北京 10:00
  try {
    const ok = await prewarmCalendar(ctx, {
      now: () => now,
      fetch: (async (_c: ServiceContext, req: unknown) => {
        calls.push(req);
        return resultOf(CAL());
      }) as never,
    });
    assert.equal(ok.ok, true);
    const req = calls[0] as { endpoint: string; consistency: { mode: string }; symbol: string; timeout_ms?: number };
    assert.equal(req.endpoint, "fetch_trade_calendar");
    assert.equal(req.symbol, "300308");
    assert.equal(req.consistency.mode, "fresh");
    assert.ok((req.timeout_ms ?? 999_999) <= 15_000);
    const cached = cachedPageCalendarFacts(ctx.dataRoot, now.toISOString());
    assert.equal(cached?.is_today_trading_day, true);
    assert.equal(cached?.last_trading_day, "2026-10-08");

    // 响应异常 / 抛错都安静返回 ok:false
    const bad = await prewarmCalendar(ctx, { now: () => now, fetch: (async () => resultOf({ status: "failed", evidence: [] })) as never });
    assert.equal(bad.ok, false);
    const boom = await prewarmCalendar(ctx, { now: () => now, fetch: (async () => { throw new Error("network down"); }) as never });
    assert.equal(boom.ok, false);
    assert.match(boom.detail, /network down/);
  } finally { cleanupDataRoot(ctx.dataRoot); }
});

test("prewarmSlow:一次并行预热三个慢源(fresh,60s 超时);部分失败如实记录且不抛", async () => {
  const ctx = tmpCtx();
  const calls: { endpoint: string; args?: Record<string, unknown>; consistency: { mode: string }; timeout_ms?: number }[] = [];
  try {
    const r = await prewarmSlow(ctx, {
      timeoutMs: 60_000,
      fetch: (async (_c: ServiceContext, req: { endpoint: string; args?: Record<string, unknown>; consistency: { mode: string }; timeout_ms?: number }) => {
        calls.push(req);
        if (req.endpoint === "dram_spot_thermo") return resultOf({ status: "partial", evidence: [{ field: "x", value: 1 }] });
        if (req.endpoint === "rss_news") throw new Error("rss timeout");
        return resultOf(OK);
      }) as never,
    });
    assert.deepEqual(calls.map((c) => c.endpoint).sort(), ["dram_spot_thermo", "gpu_rent_thermometer", "rss_news"]);
    assert.ok(calls.every((c) => c.consistency.mode === "fresh" && c.timeout_ms === 60_000));
    assert.deepEqual(calls.find((c) => c.endpoint === "rss_news")?.args, { industry: "ai", per_source: 10 });
    assert.equal(r.ok, false);
    assert.match(r.detail, /GPU 租金/);
    assert.match(r.detail, /DRAM 现货(部分)?/);
    assert.match(r.detail, /RSS 资讯\(rss timeout\)/);
    assert.equal(r.failures?.length, 1);

    const allBad = await prewarmSlow(ctx, { fetch: (async () => resultOf({ status: "failed", evidence: [], reason: "boom" })) as never });
    assert.equal(allBad.ok, false);
    assert.equal(allBad.failures?.length, 3);
  } finally { cleanupDataRoot(ctx.dataRoot); }
});

test("prewarmPages:按 refresh=true 刷新页面块;失败块记录但不抛,继续下一页", async () => {
  const ctx = tmpCtx();
  const calls: { endpoint: string; consistency?: { mode: string } }[] = [];
  const QUERIES: Record<string, PageQueryDef> = {
    p1: { title: "p1", intent: "t", blocks: [{ id: "a", title: "a", endpoint: "em_industry_comparison" }] },
    p2: { title: "p2", intent: "t", blocks: [
      { id: "b", title: "b", endpoint: "em_board_fund_flow", args: { board_type: "industry", period: "today", top_n: 500 } },
      { id: "c", title: "c", endpoint: "sina_board_flow", args: { board_type: "industry" } },
    ] },
  };
  resetPlugin();
  registerPlugin({ ...FINANCE_PLUGIN, pageQueries: QUERIES } as Plugin);
  try {
    const r = await prewarmPages(ctx, {
      pageQueries: ["p1", "p2"],
      fetch: (async (_c: ServiceContext, req: { endpoint: string; consistency?: { mode: string } }) => {
        calls.push(req);
        if (req.endpoint === "sina_board_flow") throw new Error("sina down");
        return resultOf(OK);
      }) as never,
    });
    assert.equal(r.ok, false);
    assert.match(r.detail, /已预热:p1/);
    assert.match(r.detail, /p2:c/);
    assert.match(r.detail, /已预热:p1/);
    assert.ok(calls.every((c) => c.consistency?.mode === "fresh"), "页面预热用 fresh 重新取数");
    assert.deepEqual(calls.map((c) => c.endpoint).sort(), ["em_board_fund_flow", "em_industry_comparison", "sina_board_flow"]);
  } finally {
    resetPlugin();
    registerPlugin(FINANCE_PLUGIN);
    cleanupDataRoot(ctx.dataRoot);
  }
});

test("prewarmClose:收盘后补预热短线页面端点(date=当天,fresh),逐端点隔离失败", async () => {
  const ctx = tmpCtx();
  const calls: { endpoint: string; args?: Record<string, unknown>; consistency: { mode: string }; timeout_ms?: number }[] = [];
  try {
    const r = await prewarmClose(ctx, "2026-10-08", {
      timeoutMs: 60_000,
      fetch: (async (_c: ServiceContext, req: { endpoint: string; args?: Record<string, unknown>; consistency: { mode: string }; timeout_ms?: number }) => {
        calls.push(req);
        if (req.endpoint === "cn_shortline_theme_rotation") return resultOf({ status: "failed", evidence: [], reason: "timeout" });
        if (req.endpoint === "cn_shortline_themes") return resultOf({ status: "partial", evidence: [{ field: "x", value: 1 }] });
        return resultOf(OK);
      }) as never,
    });
    assert.deepEqual(calls.map((c) => c.endpoint), CLOSE_PREWARM_ENDPOINTS.map((e) => e.endpoint));
    assert.ok(calls.every((c) => (c.args as { date: string }).date === "2026-10-08" && c.consistency.mode === "fresh" && c.timeout_ms === 60_000));
    assert.equal(r.ok, false);
    assert.match(r.detail, /题材事件树\(部分\)/);
    assert.match(r.detail, /题材轮动\(timeout\)/);
  } finally { cleanupDataRoot(ctx.dataRoot); }
});

test("prewarmBeat:启动首个 beat 触发日历+慢源;交易时段 gate open 才刷新页面;按间隔单飞不重复", async () => {
  resetPrewarmForTests();
  resetPageCalendarCache();
  const ctx = tmpCtx();
  const env = { VRA_PREWARM_PAGE_INTERVAL_SEC: "60", VRA_PREWARM_SLOW_INTERVAL_SEC: "600" };
  const calls: string[] = [];
  const fetch = (async (_c: ServiceContext, req: { endpoint: string }) => {
    calls.push(req.endpoint);
    if (req.endpoint === "fetch_trade_calendar") return resultOf(CAL());
    return resultOf(OK);
  }) as never;
  let gateCalls = 0;
  const gate = async () => { gateCalls++; return { status: "open" as const }; };
  try {
    const now0 = new Date("2026-10-08T02:00:00Z"); // 北京 10:00
    const beat = (minOffset: number, hm = "10:00") => prewarmBeat(
      { ctx, day: "2026-10-08", hm, now: new Date(now0.getTime() + minOffset * 60_000), gate },
      { fetch, env, pageQueries: ["sectors"], now: () => new Date(now0.getTime() + minOffset * 60_000) },
    );
    const n1 = await beat(0);
    assert.match(String(n1), /calendar/);
    assert.match(String(n1), /slow/);
    assert.match(String(n1), /pages/);
    await waitIdle(ctx);
    const st1 = prewarmStatus(ctx);
    assert.equal(st1.tasks.calendar?.ok, true);
    assert.equal(st1.tasks.slow?.ok, true);
    assert.equal(st1.tasks.pages?.ok, true);
    const firstCalls = calls.length;
    assert.equal(gateCalls, 1);
    // 慢源三个 + sectors 两个 + 日历一个
    assert.ok(calls.includes("gpu_rent_thermometer") && calls.includes("dram_spot_thermo") && calls.includes("rss_news"));
    assert.ok(calls.includes("em_industry_comparison"));

    // 30 秒后:间隔都未到,不触发、不再问门
    const n2 = await beat(0.5);
    assert.equal(n2, undefined);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls.length, firstCalls);
    assert.equal(gateCalls, 1);

    // 61 秒后:只有页面到期 → 只刷新页面,不重复日历/慢源
    const n3 = await beat(1.1);
    assert.equal(n3, "预热已触发:pages");
    await waitIdle(ctx);
    assert.equal(gateCalls, 2);
    assert.equal(calls.length, firstCalls + 2, "sectors 两个块被刷新");
    assert.equal(calls.filter((e) => e === "fetch_trade_calendar").length, 1, "日历同日只预热一次");
    assert.equal(calls.filter((e) => e === "gpu_rent_thermometer").length, 1);
  } finally {
    resetPrewarmForTests();
    cleanupDataRoot(ctx.dataRoot);
  }
});

test("prewarmBeat:非交易时段不请求 gate/不刷页面;gate closed 不刷页面;禁用时不触发", async () => {
  resetPrewarmForTests();
  const ctx = tmpCtx();
  const env = { VRA_PREWARM_PAGE_INTERVAL_SEC: "60", VRA_PREWARM_SLOW_INTERVAL_SEC: "600" };
  const calls: string[] = [];
  const fetch = (async (_c: ServiceContext, req: { endpoint: string }) => {
    calls.push(req.endpoint);
    if (req.endpoint === "fetch_trade_calendar") return resultOf(CAL("2026-10-08", "2026-10-07"));
    return resultOf(OK);
  }) as never;
  const gateCalls = { n: 0 };
  try {
    // 非交易时段(20:00):只触发日历/慢源,不请求 gate、不刷新页面
    const n = await prewarmBeat(
      { ctx, day: "2026-10-08", hm: "20:00", now: new Date("2026-10-08T12:00:00Z"), gate: async () => { gateCalls.n++; return { status: "open" }; } },
      { fetch, env, pageQueries: ["sectors"] },
    );
    assert.equal(n, "预热已触发:calendar,slow");
    await waitIdle(ctx);
    assert.equal(gateCalls.n, 0);
    assert.ok(!calls.includes("em_industry_comparison"));

    // 新一天 + 交易时段 + gate closed:不刷新页面
    resetPrewarmForTests();
    calls.length = 0;
    const n2 = await prewarmBeat(
      { ctx, day: "2026-10-09", hm: "10:00", now: new Date("2026-10-09T02:00:00Z"), gate: async () => { gateCalls.n++; return { status: "closed", reason: "休市" }; } },
      { fetch, env, pageQueries: ["sectors"] },
    );
    assert.equal(n2, "预热已触发:calendar,slow");
    await waitIdle(ctx);
    assert.equal(gateCalls.n, 1);
    assert.ok(!calls.includes("em_industry_comparison"));

    // 禁用:什么都不做
    resetPrewarmForTests();
    calls.length = 0;
    const n3 = await prewarmBeat(
      { ctx, day: "2026-10-09", hm: "10:00", now: new Date("2026-10-09T02:00:00Z"), gate: async () => ({ status: "open" }) },
      { fetch, env: { ...env, VRA_PREWARM_ENABLED: "0" } },
    );
    assert.equal(n3, undefined);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 0);
  } finally {
    resetPrewarmForTests();
    cleanupDataRoot(ctx.dataRoot);
  }
});

test("prewarmBeat:慢源失败记录在状态里但不抛;交易时段 gate 抛错也不拖垮 tick", async () => {
  resetPrewarmForTests();
  const ctx = tmpCtx();
  const env = { VRA_PREWARM_PAGE_INTERVAL_SEC: "60", VRA_PREWARM_SLOW_INTERVAL_SEC: "600" };
  try {
    const fetch = (async (_c: ServiceContext, req: { endpoint: string }) => {
      if (req.endpoint === "fetch_trade_calendar") return resultOf(CAL());
      if (["gpu_rent_thermometer", "dram_spot_thermo", "rss_news"].includes(req.endpoint)) {
        return resultOf({ status: "failed", evidence: [], reason: "上游 503" });
      }
      return resultOf(OK);
    }) as never;
    const n = await prewarmBeat(
      { ctx, day: "2026-10-08", hm: "10:00", now: new Date("2026-10-08T02:00:00Z"), gate: async () => { throw new Error("gate 挂了"); } },
      { fetch, env, pageQueries: ["sectors"] },
    );
    assert.equal(n, "预热已触发:calendar,slow");
    await waitIdle(ctx);
    const st = prewarmStatus(ctx);
    assert.equal(st.tasks.slow?.ok, false);
    assert.match(String(st.tasks.slow?.detail), /上游 503/);
    assert.equal(st.tasks.pages, undefined, "gate 抛错时不刷新页面");
    assert.equal(st.tasks.calendar?.ok, true);
  } finally {
    resetPrewarmForTests();
    cleanupDataRoot(ctx.dataRoot);
  }
});

test("triggerClosePrewarm:后台补预热单飞,同一天只触发一次,跨天可再次触发", async () => {
  resetPrewarmForTests();
  const ctx = tmpCtx();
  const calls: string[] = [];
  const fetch = (async (_c: ServiceContext, req: { endpoint: string }) => {
    calls.push(req.endpoint);
    await new Promise((r) => setTimeout(r, 15));
    return resultOf(OK);
  }) as never;
  try {
    const j1 = { ctx, day: "2026-10-08" };
    assert.equal(triggerClosePrewarm(j1, { fetch, env: {} }), true);
    assert.equal(triggerClosePrewarm(j1, { fetch, env: {} }), false, "同一天进行中/已完成不重复触发");
    const end = Date.now() + 3_000;
    while (Date.now() < end && prewarmStatus(ctx).running.length > 0) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, CLOSE_PREWARM_ENDPOINTS.map((e) => e.endpoint));
    assert.equal(prewarmStatus(ctx).tasks.close?.ok, true);
    assert.equal(triggerClosePrewarm({ ctx, day: "2026-10-08" }, { fetch, env: {} }), false, "同一天已完成不重复");
    assert.equal(triggerClosePrewarm({ ctx, day: "2026-10-09" }, { fetch, env: {} }), true, "新交易日可再次触发");
    const end2 = Date.now() + 3_000;
    while (Date.now() < end2 && prewarmStatus(ctx).running.length > 0) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, CLOSE_PREWARM_ENDPOINTS.length * 2);
  } finally {
    resetPrewarmForTests();
    cleanupDataRoot(ctx.dataRoot);
  }
});
