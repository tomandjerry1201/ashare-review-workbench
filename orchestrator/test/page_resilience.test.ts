/**
 * 页面查询的韧性:上下文探针有界超时 + 本地安全回退、单块超时不阻塞其它块、整页 deadline、
 * 每块结构化日志。全程 fake fetch,不联网、不依赖真实上游。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { FINANCE_PLUGIN } from "../src/finance/plugin.ts";
import { registerPlugin, resetPlugin, type Plugin, type PageQueryDef } from "../src/plugin.ts";
import { fetchEndpoint, pageQuery, type FetchResult, type PageBlockLog, type ServiceContext } from "../src/service.ts";
import { readSnapshot, resetSnapshotMemory, snapshotKey, writeSnapshot } from "../src/snapshot.ts";
import { cleanupDataRoot, updateSnapshotRow } from "./helpers/storage.ts";

const QUERIES: Record<string, PageQueryDef> = {
  ctx: {
    title: "上下文测试页", intent: "测上下文超时与降级", needsContext: true,
    blocks: [
      { id: "withctx", title: "吃上下文的块", endpoint: "em_limit_up_sentiment", injectContext: true, injectAs: { date_compact: "date" } },
      { id: "plain", title: "不吃上下文的块", endpoint: "em_market_breadth" },
    ],
  },
  slowblock: {
    title: "单块超时", intent: "测单块超时不阻塞其它块", needsContext: false,
    blocks: [
      { id: "slow", title: "慢块", endpoint: "em_zt_pool" },
      { id: "fast", title: "快块", endpoint: "em_yzt_pool" },
    ],
  },
  deadline: {
    title: "整页 deadline", intent: "测整页 deadline", needsContext: false,
    blocks: [
      { id: "a", title: "慢 A", endpoint: "em_zt_pool" },
      { id: "b", title: "慢 B", endpoint: "em_yzt_pool" },
    ],
  },
  fallback: {
    title: "快速切备源", intent: "测主源超时后快速走 fallback", needsContext: false,
    blocks: [
      { id: "flow", title: "资金流", endpoint: "em_board_fund_flow", fallback: { endpoint: "sina_board_flow", args: {}, note: "备源口径不同,只作降级展示" } },
    ],
  },
};

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const use = () => { resetPlugin(); registerPlugin({ ...FINANCE_PLUGIN, pageQueries: QUERIES } as Plugin); };
after(() => { resetPlugin(); registerPlugin(FINANCE_PLUGIN); });

const OK = { status: "ok", evidence: [{ field: "x", value: 1 }] };
const resultOf = (envelope: Record<string, unknown>, fetched_at = "2026-10-09T13:00:00+08:00"): FetchResult =>
  ({ envelope, exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at });

const never = <T>() => new Promise<T>(() => {});
const tmpRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "vra-page-resilience-"));

function beijingNow(): { date: string; minutes: number } {
  const d = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
function shiftDate(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
const CAL = (last: string, prev: string, todayTrading: boolean) => ({
  status: "ok",
  evidence: [
    { field: "last_trading_day", value: last },
    { field: "previous_trading_day", value: prev },
    { field: "is_today_trading_day", value: todayTrading },
    { field: "session_phase", value: "trading" },
  ],
});

test("🔴 上下文探针超时不会让整页 400:不吃上下文的块照常返回,吃上下文的块如实标缺失", async () => {
  use();
  const dataRoot = tmpRoot();
  const ctx: ServiceContext = { repoRoot: "", dataRoot, python: "python3", node: process.execPath };
  const seen: { endpoint: string; timeout_ms?: number }[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string; timeout_ms?: number }): Promise<FetchResult> => {
    seen.push({ endpoint: req.endpoint, timeout_ms: req.timeout_ms });
    if (req.endpoint === "fetch_trade_calendar") return never<FetchResult>();
    return resultOf(OK);
  }) as never;
  try {
    const t0 = Date.now();
    const r = await pageQuery(ctx, { query: "ctx" }, { fetch, timeouts: { contextMs: 30, blockMs: 500, deadlineMs: 1_000 }, log: () => {} });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `上下文超时后应很快返回整页,实际 ${elapsed}ms`);
    assert.ok(seen.some((c) => c.endpoint === "fetch_trade_calendar" && c.timeout_ms !== undefined && c.timeout_ms <= 30), "探针要带短 timeout");
    assert.ok((r.context as { error?: string })?.error, "context 要明确写拿不到");
    assert.match(String(r.context_error), /超时|timeout|中止|上下文/i);
    const withctx = r.blocks.find((b) => b.id === "withctx")!;
    const plain = r.blocks.find((b) => b.id === "plain")!;
    assert.equal(withctx.status, "missing", "吃上下文的块不许按端点默认日期偷偷取数");
    assert.match(String(withctx.error), /上下文|日历/);
    assert.equal(plain.status, "ok", "不吃上下文的块照常可用");
  } finally {
    cleanupDataRoot(dataRoot);
  }
});

test("上下文超时后:用当天成功保存的日历快照 + 当前北京时间安全回退业务日,并明确标 partial/原因", async () => {
  use();
  const dataRoot = tmpRoot();
  const ctx: ServiceContext = { repoRoot: "", dataRoot, python: "python3", node: process.execPath };
  try {
    const now = beijingNow();
    const prev = shiftDate(now.date, -1);
    // 模拟今天刚成功取过日历(快照 fetched_at 由 writeSnapshot 写成当前时间)
    const key = snapshotKey("fetch_trade_calendar", "300308", {});
    assert.ok(writeSnapshot(dataRoot, key, { endpoint: "fetch_trade_calendar", symbol: "300308" },
      resultOf(CAL(now.date, prev, true)), () => true));
    const seenArgs: Record<string, unknown>[] = [];
    const fetch = (async (_ctx: ServiceContext, req: { endpoint: string; args?: Record<string, unknown> }): Promise<FetchResult> => {
      if (req.endpoint === "fetch_trade_calendar") throw new Error("baostock 连接超时");
      if (req.endpoint === "em_limit_up_sentiment") seenArgs.push(req.args ?? {});
      return resultOf(OK);
    }) as never;
    const r = await pageQuery(ctx, { query: "ctx" }, { fetch, timeouts: { contextMs: 30, blockMs: 500, deadlineMs: 1_000 }, log: () => {} });
    const expectedDay = now.minutes < 15 * 60 ? prev : now.date;
    assert.equal(r.context?.review_date, expectedDay, "按北京时间(收盘前看上一个交易日,收盘后看今天)推算,不是照抄旧时段");
    assert.equal(r.context_partial, true, "要明确标出这是本地回退的上下文");
    assert.match(String(r.context_error), /超时/);
    assert.match(String(r.context?.review_reason), /本地交易日历|本地数据|北京时间/);
    const withctx = r.blocks.find((b) => b.id === "withctx")!;
    assert.equal(withctx.status, "ok");
    // 注入的参数也要跟着回退出来的业务日走
    assert.deepEqual(seenArgs, [{ date: expectedDay.replaceAll("-", "") }]);
    assert.equal(r.blocks.find((b) => b.id === "plain")!.status, "ok");
  } finally {
    cleanupDataRoot(dataRoot);
  }
});

test("🔴 旧缓存日期不会被当成今天:缓存过期的日历回退失败,页面仍返回可返回的块 + 明确 context error", async () => {
  use();
  const dataRoot = tmpRoot();
  const ctx: ServiceContext = { repoRoot: "", dataRoot, python: "python3", node: process.execPath };
  try {
    const key = snapshotKey("fetch_trade_calendar", "300308", {});
    assert.ok(writeSnapshot(dataRoot, key, { endpoint: "fetch_trade_calendar", symbol: "300308" },
      resultOf(CAL("2020-01-03", "2020-01-02", true)), () => true));
    const snap = readSnapshot<FetchResult>(dataRoot, key)!;
    const oldIso = "2020-01-03T02:00:00.000Z";
    updateSnapshotRow(dataRoot, key, { fetched_at: oldIso, payload: JSON.stringify({ ...snap, fetched_at: oldIso }) });
    resetSnapshotMemory();
    const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
      if (req.endpoint === "fetch_trade_calendar") throw new Error("timeout");
      return resultOf(OK);
    }) as never;
    const r = await pageQuery(ctx, { query: "ctx" }, { fetch, timeouts: { contextMs: 30, blockMs: 500, deadlineMs: 1_000 }, log: () => {} });
    assert.equal(r.context?.review_date, undefined, "旧缓存日期不能被当成今天");
    assert.equal(r.context?.last_trading_day, undefined);
    assert.ok(r.context_error, "要明确给出 context 错误");
    assert.equal(r.context_partial, undefined, "没推出来就不能标 partial 成功");
    assert.equal(r.blocks.find((b) => b.id === "withctx")!.status, "missing");
    assert.equal(r.blocks.find((b) => b.id === "plain")!.status, "ok", "可返回的块照常返回");
  } finally {
    cleanupDataRoot(dataRoot);
  }
});

test("单块超时不阻塞其它块,并记录每块的 endpoint / 耗时 / timeout 状态", async () => {
  use();
  const ctx = { repoRoot: "", dataRoot: tmpRoot() } as ServiceContext;
  const logs: PageBlockLog[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
    if (req.endpoint === "em_zt_pool") return never<FetchResult>();
    return resultOf(OK);
  }) as never;
  try {
    const t0 = Date.now();
    const r = await pageQuery(ctx, { query: "slowblock" }, {
      fetch, timeouts: { blockMs: 35, deadlineMs: 500 }, log: (e) => logs.push(e),
    });
    assert.ok(Date.now() - t0 < 300, "慢块超时应尽快收口");
    const slow = r.blocks.find((b) => b.id === "slow")!;
    const fast = r.blocks.find((b) => b.id === "fast")!;
    assert.equal(slow.status, "missing");
    assert.match(String(slow.error), /超时|timeout/);
    assert.equal(fast.status, "ok", "其它块不受慢块影响");
    const slowLog = logs.find((l) => l.block === "slow")!;
    const fastLog = logs.find((l) => l.block === "fast")!;
    assert.equal(slowLog.endpoint, "em_zt_pool");
    assert.equal(slowLog.status, "missing");
    assert.equal(slowLog.timeout, true);
    assert.ok(slowLog.duration_ms >= 0);
    assert.equal(fastLog.endpoint, "em_yzt_pool");
    assert.equal(fastLog.status, "ok");
    assert.equal(fastLog.timeout, false);
    assert.equal(fastLog.stale, false);
    assert.equal(fastLog.cached, false);
  } finally {
    cleanupDataRoot(ctx.dataRoot);
  }
});

test("页面层块超时:有可接受旧快照时显式标 stale 返回旧快照,并记短时熔断避免每次重试", async () => {
  use();
  const dataRoot = tmpRoot();
  const ctx: ServiceContext = { repoRoot: REPO, dataRoot, python: "python3", node: process.execPath };
  try {
    const key = snapshotKey("em_zt_pool", "", {});
    // partial 快照标记 + 3 分钟前的 fetched_at:已过 2 分钟缓存 TTL,但仍在 10 分钟 stale 上限内
    assert.ok(writeSnapshot(dataRoot, key, { endpoint: "em_zt_pool", symbol: "" }, resultOf(OK), () => true, { partial: true }));
    const snap = readSnapshot<FetchResult>(dataRoot, key)!;
    const old = new Date(Date.now() - 3 * 60_000).toISOString();
    updateSnapshotRow(dataRoot, key, { fetched_at: old, payload: JSON.stringify({ ...snap, fetched_at: old }) });
    resetSnapshotMemory();
    const logs: PageBlockLog[] = [];
    const fetch = (async (_ctx: ServiceContext, req: { endpoint: string }): Promise<FetchResult> => {
      if (req.endpoint === "em_zt_pool") return never<FetchResult>();
      return resultOf(OK);
    }) as never;
    const t0 = Date.now();
    const r = await pageQuery(ctx, { query: "slowblock" }, {
      fetch, timeouts: { blockMs: 35, deadlineMs: 500 }, log: (e) => logs.push(e),
    });
    assert.ok(Date.now() - t0 < 400, "超时后应尽快返回旧快照");
    const slow = r.blocks.find((b) => b.id === "slow")!;
    assert.equal(slow.status, "ok");
    assert.equal(slow.cached, true);
    assert.equal(slow.stale, true);
    assert.match(String(slow.stale_reason), /超时|timeout/);
    assert.equal(slow.fetched_at, old, "必须带旧快照的 fetched_at");
    const slowLog = logs.find((l) => l.block === "slow")!;
    assert.equal(slowLog.stale, true);
    assert.equal(slowLog.timeout, true);
    assert.equal(slowLog.status, "ok");
    assert.equal(r.blocks.find((b) => b.id === "fast")!.status, "ok");
    // 熔断已记录:紧接着再取同端点不再起子进程(用不存在的解释器验证不会尝试 spawn)
    const again = await fetchEndpoint({ ...ctx, python: "/nonexistent-vra-python" }, { endpoint: "em_zt_pool" });
    assert.equal(again.cached, true);
    assert.equal(again.stale, true);
    assert.match(String(again.stale_reason), /熔断/);
  } finally {
    cleanupDataRoot(dataRoot);
  }
});

test("整页 deadline 到点后剩余块统一超时收口,不会一直等到 per-block 25 秒", async () => {
  use();
  const ctx = { repoRoot: "", dataRoot: tmpRoot() } as ServiceContext;
  const fetch = (async (): Promise<FetchResult> => never<FetchResult>()) as never;
  try {
    const t0 = Date.now();
    const r = await pageQuery(ctx, { query: "deadline" }, {
      fetch, timeouts: { blockMs: 5_000, deadlineMs: 70 }, log: () => {},
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 600, `整页 deadline 应远早于 blockMs 收口,实际 ${elapsed}ms`);
    for (const b of r.blocks) {
      assert.equal(b.status, "missing");
      assert.match(String(b.error), /整页取数超过|超时|timeout/);
    }
  } finally {
    cleanupDataRoot(ctx.dataRoot);
  }
});

test("带备源的块在主源超时后快速走 fallback(主源用更短的 fallbackPrimaryMs)", async () => {
  use();
  const ctx = { repoRoot: "", dataRoot: tmpRoot() } as ServiceContext;
  const calls: string[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { endpoint: string; timeout_ms?: number }): Promise<FetchResult> => {
    calls.push(req.endpoint);
    if (req.endpoint === "em_board_fund_flow") return never<FetchResult>();
    assert.equal(req.endpoint, "sina_board_flow");
    return resultOf(OK);
  }) as never;
  try {
    const t0 = Date.now();
    const r = await pageQuery(ctx, { query: "fallback" }, {
      fetch, timeouts: { blockMs: 500, fallbackPrimaryMs: 30, deadlineMs: 500 }, log: () => {},
    });
    assert.ok(Date.now() - t0 < 300, "主源超时后应尽快切备源");
    const b = r.blocks[0]!;
    assert.equal(b.status, "ok");
    assert.equal(b.via_fallback?.primary_status, "missing");
    assert.match(String(b.via_fallback?.primary_error), /超时|timeout/);
    assert.deepEqual(calls, ["em_board_fund_flow", "sina_board_flow"]);
  } finally {
    cleanupDataRoot(ctx.dataRoot);
  }
});
