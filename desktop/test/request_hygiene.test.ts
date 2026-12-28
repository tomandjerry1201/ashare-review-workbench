// 前端请求卫生：超时/取消、在途去重、启动 hydration 合并、轮询重叠、并发上限、stale 标记。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";

import { api, ApiError } from "../src/verticals/finance/lib/api.ts";
import { backend, type FetchResult } from "../src/verticals/finance/lib/backend.ts";
import { hydrateCaches } from "../src/verticals/finance/lib/hydration.ts";
import { loadNotes } from "../src/verticals/finance/lib/notes.ts";
import { loadWatch } from "../src/verticals/finance/lib/watchlist.ts";
import { createUnreadPoller } from "../src/verticals/finance/lib/unreadPoller.ts";
import { gatherWatchFeed } from "../src/verticals/finance/lib/watchFeed.ts";
import { mapLimit } from "../src/verticals/finance/lib/request.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

function hangingFetch() {
  const prev = globalThis.fetch;
  const seen: { url: string; signal?: AbortSignal | null }[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), signal: init?.signal });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      if (signal?.aborted) fail();
      else signal?.addEventListener("abort", fail, { once: true });
    });
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = prev; } };
}

test("backend.call 超时给出可识别的友好错误；外部取消保留 AbortError", async () => {
  const f = hangingFetch();
  try {
    await assert.rejects(
      backend.notify({ timeoutMs: 25 }),
      (e: unknown) => e instanceof ApiError && e.code === "timeout" && /超时/.test(e.message),
      "普通 API 超时不是永远 loading",
    );
    const ctl = new AbortController();
    const pending = backend.notify({ signal: ctl.signal, timeoutMs: 5000 });
    ctl.abort();
    await assert.rejects(pending, (e: unknown) => e instanceof Error && e.name === "AbortError");
    assert.ok(f.seen.every((x) => x.signal instanceof AbortSignal), "fetch 使用组合后的取消信号");
  } finally {
    f.restore();
  }
});

test("只读请求在途去重；写请求与刷新请求不合并", async () => {
  const prev = globalThis.fetch;
  let count = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
    count++;
    await new Promise((r) => setTimeout(r, 15));
    return new Response(JSON.stringify({ ok: true, records: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const [a, b] = await Promise.all([backend.ledger(), backend.ledger()]);
    assert.deepEqual(a, b);
    assert.equal(count, 1, "并发 GET /ledger 共享一次请求");

    count = 0;
    await Promise.all([
      backend.notifyAction("inbox/read", { all: true }),
      backend.notifyAction("inbox/read", { all: true }),
    ]);
    assert.equal(count, 2, "写请求不合并");

    count = 0;
    await Promise.all([
      backend.page("review", { refresh: true }),
      backend.page("review", { refresh: true }),
    ]);
    assert.equal(count, 2, "刷新请求不合并");

    count = 0;
    await Promise.all([backend.page("review", {}), backend.page("review", {})]);
    assert.equal(count, 1, "非刷新只读 POST /page 合并");
  } finally {
    globalThis.fetch = prev;
  }
});

test("启动 hydration 合并为一次 /ledger；超时给出可重试错误，恢复后可重来", async () => {
  const prev = globalThis.fetch;
  let count = 0;
  let mode: "ok" | "hang" = "ok";
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("/api/ledger")) return Promise.reject(new Error(`不该请求 ${url}`));
    count++;
    if (mode === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });
    }
    return Promise.resolve(new Response(JSON.stringify({
      kinds: {},
      labels: { fields: {}, enums: { review: "复盘" } },
      records: {
        note: [{ id: "n1", kind: "note", created_at: "2026-10-09T00:00:00Z", updated_at: "2026-10-09T00:00:00Z", category: "review", title: "复盘标题", body: "正文" }],
        watch: [{ id: "w1", kind: "watch", created_at: "2026-10-09T00:00:00Z", updated_at: "2026-10-09T00:00:00Z", symbol: "600519" }],
      },
      issues: {},
    }), { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  try {
    await hydrateCaches();
    assert.equal(count, 1, "研究记录与自选共用一次 /ledger");
    assert.equal(loadNotes()[0]?.title, "复盘标题");
    assert.deepEqual(loadWatch(), ["600519"]);

    count = 0;
    mode = "hang";
    await assert.rejects(
      hydrateCaches({ timeoutMs: 25 }),
      (e: unknown) => e instanceof ApiError && e.code === "timeout" && /超时/.test(e.message),
    );
    assert.equal(count, 1);

    mode = "ok";
    count = 0;
    await hydrateCaches();
    assert.equal(count, 1, "超时后可重试成功");
  } finally {
    globalThis.fetch = prev;
  }

  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.match(main, /hydrateCaches\(\)/);
  assert.doesNotMatch(main, /Promise\.all\(\[hydrateNotes\(\), hydrateWatch\(\)\]\)/, "不再并发两次 /ledger");
  assert.match(main, /\.catch\(\(e: unknown\) => \{\s*fatal\("连不上后端,先不渲染界面"/);
  assert.match(main, /retry\.textContent = "重新连接"/, "失败界面可重试");
  assert.match(main, /window\.location\.reload\(\)/);
});

test("useNotifyUnread 轮询：在飞不叠加、隐藏/卸载取消、旧结果不覆盖新结果", async () => {
  let hidden = true;
  const calls: AbortSignal[] = [];
  const deferreds: { resolve: (v: { inbox: { unread: number } }) => void }[] = [];
  const seen: number[] = [];
  const poller = createUnreadPoller({
    notify: (signal) => {
      calls.push(signal);
      return new Promise((resolve) => deferreds.push({ resolve }));
    },
    onUnread: (n) => seen.push(n),
    isHidden: () => hidden,
  });

  poller.refresh();
  assert.equal(calls.length, 0, "页面隐藏时不发请求");

  hidden = false;
  poller.refresh();
  poller.refresh();
  poller.refresh();
  assert.equal(calls.length, 1, "慢请求在飞时定时/可见性事件不叠加");

  poller.forceRefresh();
  assert.equal(calls.length, 2, "收件箱变化事件取消旧请求并立刻重发");
  assert.equal(calls[0]!.aborted, true, "被取代的旧请求取消");

  deferreds[1]!.resolve({ inbox: { unread: 7 } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seen, [7]);
  deferreds[0]!.resolve({ inbox: { unread: 2 } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seen, [7], "被取消/过期的迟到结果不覆盖");

  poller.refresh();
  assert.equal(calls.length, 3);
  hidden = true;
  poller.refresh();
  assert.equal(calls[2]!.aborted, true, "页面隐藏时取消在飞请求");
  deferreds[2]!.resolve({ inbox: { unread: 9 } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seen, [7], "隐藏后迟到结果不进状态");

  hidden = false;
  poller.refresh();
  assert.equal(calls.length, 4);
  poller.dispose();
  assert.equal(calls[3]!.aborted, true, "卸载时取消在飞请求");
  poller.refresh();
  poller.forceRefresh();
  assert.equal(calls.length, 4, "卸载后不再发请求");
});

test("mapLimit 限制并发峰值；取消后不再启动新任务", async () => {
  let active = 0;
  let peak = 0;
  const results = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 2;
  });
  assert.equal(peak, 2);
  assert.deepEqual(results.map((r) => (r.ok ? r.value : null)), [2, 4, 6, 8, 10, 12]);

  const ctl = new AbortController();
  let started = 0;
  const pending = mapLimit([1, 2, 3, 4, 5], 2, async () => {
    started++;
    await new Promise((r) => setTimeout(r, 5));
    return 1;
  }, ctl.signal);
  ctl.abort();
  const settled = await pending;
  assert.equal(started, 2, "取消后不再启动排队中的任务");
  assert.equal(settled.filter((r) => !r.ok).length, 3);
});

test("radarOf 并发峰值受限、单行业失败不影响其它，并保留 stale 元数据", async () => {
  const original = backend.fetch;
  const list = Array.from({ length: 8 }, (_, i) => ({ key: `k${i}`, name: `行业${i}` }));
  let active = 0;
  let peak = 0;
  backend.fetch = (async (_endpoint: string, opts: { args?: { industry?: string } }) => {
    const ind = opts.args?.industry ?? "";
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (ind === "k3") throw new ApiError("RSS 超时", 504);
    return {
      cached: false,
      fetched_at: "2026-10-09T00:00:00Z",
      ...(ind === "k1" ? { stale: true, stale_reason: "上游失败" } : {}),
      envelope: {
        fetched_at: "2026-10-09T00:00:00Z", evidence: [], errors: [],
        extra: ind === "ai" ? { industries: list } : {},
      },
    } as unknown as FetchResult;
  }) as typeof backend.fetch;
  try {
    const r = await api.radar();
    assert.ok(peak <= 2, `同时最多 2 个行业，实际峰值 ${peak}`);
    assert.equal(peak, 2, "确实并发而不是串行");
    assert.equal(r.industries.length, 8);
    assert.equal(r.industries[0]!.key, "k0");
    assert.equal(r.industries.find((i) => i.key === "k3")?.error, "RSS 超时");
    assert.equal(r.industries.find((i) => i.key === "k1")?.stale, true);
    assert.equal(r.stale, true);
    assert.equal(r.stale_reason, "上游失败");
    assert.equal(r.stats.failed_industries, 1);
  } finally {
    backend.fetch = original;
  }
});

test("gatherWatchFeed 并发上限 4，失败项单独记、结果保持原顺序", async () => {
  const codes = Array.from({ length: 12 }, (_, i) => `c${i}`);
  let active = 0;
  let peak = 0;
  const g = await gatherWatchFeed(codes, async (c) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (c === "c2") throw new Error("超时");
    return [c];
  });
  assert.equal(peak, 4);
  assert.deepEqual(g.failed, ["c2"]);
  assert.equal(g.got.length, 11);
  assert.equal(g.got[0]!.code, "c0", "结果按原顺序返回");
});

test("stale 响应在界面上有可见旧快照标记（Slot / StaleBadge / panelOf）", async () => {
  await withRenderer(async (r) => {
    const { StaleBadge } = await r.load("/src/verticals/finance/components/ui/StaleBadge.tsx");
    const badge = r.html(StaleBadge, { at: "2026-10-09T08:00:00Z", reason: "上游超时" });
    assert.match(textOf(badge), /旧快照 2026-10-09 08:00/);
    assert.match(badge, /title="上游超时"/);

    const { Slot } = await r.load("/src/verticals/finance/shortline/TodayTab.tsx");
    const panel = {
      state: "done", status: "ok", result: { ok: 1 }, why: "", settled: null,
      cached: true, fetched_at: "2026-10-09T08:00:00Z", stale: true, stale_reason: "上游失败",
    };
    const Content = () => createElement(Slot, { p: panel as never, title: "盘面事实" }, () => createElement("span", null, "盘面内容"));
    const t = textOf(r.html(Content, {}));
    assert.match(t, /旧快照 2026-10-09 08:00/);
    assert.match(t, /盘面内容/);

    const { panelOf } = await r.load("/src/verticals/finance/shortline/api.ts");
    const p = panelOf({
      id: "facts", status: "ok", stale: true, stale_reason: "上游失败",
      fetched_at: "2026-10-09T08:00:00Z", cached: true, envelope: { extra: { result: { x: 1 } } },
    });
    assert.equal(p.stale, true);
    assert.equal(p.stale_reason, "上游失败");
    assert.equal(p.cached, true);
  });
});

test("刷新/轮询/页面卸载都有 AbortController 清理，且 Intel 滚动刷新有延迟", () => {
  const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
  const archive = src("core/data/useArchiveThenRefresh.ts");
  assert.match(archive, /new AbortController\(\)/);
  assert.match(archive, /loadRef\.current\(false, ctl\.signal\)/);
  assert.match(archive, /loadRef\.current\(true, signal\)/);
  assert.match(archive, /ctl\.abort\(\)/);
  assert.match(archive, /autoRefreshDelayMs/);

  const live = src("verticals/finance/hooks/useLiveQuotes.ts");
  assert.match(live, /abortRef\.current\?\.abort\(\)/);
  assert.match(live, /api\.quote\(requested, true, ctl\.signal\)/);
  assert.match(live, /if \(ctl\.signal\.aborted \|\| !mountedRef\.current\) return false;/);

  const daily = src("verticals/finance/pages/DailyReview.tsx");
  assert.match(daily, /pageCtlRef\.current\?\.abort\(\)/);
  assert.match(daily, /backend\.reviewTiers\(\{ date: day, refresh, signal: ctl\.signal \}\)/);
  assert.match(daily, /mountedRef\.current = false/);
  assert.doesNotMatch(daily, /setPageMeta\(null\)/, "刷新不再清空旧内容");

  const portfolio = src("verticals/finance/pages/Portfolio.tsx");
  assert.match(portfolio, /loadCtl\.current\?\.abort\(\)/);
  assert.match(portfolio, /api\.portfolio\(method, \{ signal: ctl\.signal \}\)/);
  assert.match(portfolio, /api\.refreshPortfolio\(method, \{ signal: ctl\.signal \}\)/);
  assert.match(portfolio, /clearInterval\(t\)/);

  const intel = src("verticals/finance/pages/Intel.tsx");
  assert.match(intel, /autoRefreshDelayMs: 800/);
  assert.match(intel, /gatherWatchFeed<Announcement>\(cs, \(c\) => api\.announcements\(c, doRefresh, signal\), \{ concurrency: 4, signal \}\)/);
});
