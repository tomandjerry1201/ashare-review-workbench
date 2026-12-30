/**
 * 新闻快讯：东财 7x24 解析、落业务 SQLite、幂等去重、失败退避与自适应档位。
 * 全部注入假 fetch / 时钟，不访问真实网络。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { closeDb, openDb } from "../src/db.ts";
import {
  NEWS_FLASH_HEADERS, NEWS_FLASH_STATE_KEY, newsFlashAct, newsFlashView, parseNewsFlashResponse,
  refreshNewsFlash, resetNewsFlashRuntimeForTests, scheduleOf,
} from "../src/finance/news_flash.ts";
import type { ServiceContext } from "../src/service.ts";

const tmpRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "vra-news-flash-"));
const ctxOf = (root: string): ServiceContext => ({ repoRoot: process.cwd(), dataRoot: root, python: "python3", node: process.execPath });
const now0 = new Date("2026-12-30T02:00:00Z"); // 北京时间 10:00，交易日盘中

function item(i: number, over: Record<string, unknown> = {}) {
  return {
    code: `20261230${String(1000000000000 + i)}`,
    title: `快讯标题 ${i}`,
    summary: `【快讯标题 ${i}】正文 ${i}`,
    showTime: "2026-12-30 09:59:00",
    realSort: String(1798600000000000 + i),
    stockList: i === 1 ? ["1.600717"] : [],
    ...over,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

test("新闻快讯:按北京时间与交易日分档(盘前适中、盘中快速、盘后适中、非交易日缓慢)", () => {
  const at = (iso: string) => new Date(iso);
  const trading = (iso: string) => scheduleOf(at(iso), true);
  assert.equal(trading("2026-12-30T00:00:00Z").period, "pre_market");   // 08:00
  assert.equal(trading("2026-12-30T00:00:00Z").interval_ms, 5 * 60_000);
  assert.equal(trading("2026-12-30T01:30:00Z").period, "trading");      // 09:30
  assert.equal(trading("2026-12-30T01:30:00Z").interval_ms, 60_000);
  assert.equal(trading("2026-12-30T03:30:00Z").period, "lunch");        // 11:30
  assert.equal(trading("2026-12-30T05:00:00Z").period, "trading");      // 13:00
  assert.equal(trading("2026-12-30T07:00:00Z").period, "post_market");  // 15:00
  assert.equal(trading("2026-12-30T07:00:00Z").interval_ms, 5 * 60_000);
  assert.equal(trading("2026-12-30T13:00:00Z").period, "off_hours");    // 21:00
  assert.equal(trading("2026-12-30T13:00:00Z").interval_ms, 30 * 60_000);
  const holiday = scheduleOf(at("2026-12-30T02:00:00Z"), false);
  assert.equal(holiday.period, "non_trading_day");
  assert.equal(holiday.interval_ms, 30 * 60_000);
});

test("新闻快讯:解析响应、去掉重复的【标题】前缀、补出文章链接", () => {
  const items = parseNewsFlashResponse({
    code: "1",
    data: {
      fastNewsList: [
        item(1),
        { code: "bad", title: "", showTime: "2026-12-30 09:59:00" },
        { code: "20261230abcdef01", title: "旧接口", showtime: "2026-12-30 09:00:00", sort: "1798600000000001", digest: "旧正文" },
      ],
    },
  }, "2026-12-30T02:00:00.000Z");
  assert.equal(items.length, 2);
  assert.equal(items[0]!.id, "202612301000000000001");
  assert.equal(items[0]!.summary, "正文 1");
  assert.deepEqual(items[0]!.stocks, ["1.600717"]);
  assert.equal(items[0]!.url, "https://finance.eastmoney.com/a/202612301000000000001.html");
  assert.equal(items[0]!.sort_key, 1798600000000001);
  assert.equal(items[1]!.title, "旧接口");
  assert.throws(() => parseNewsFlashResponse({ code: "0", message: "boom" }), /快讯接口返回失败/);
});

test("新闻快讯:刷新固定指纹、幂等写入业务 SQLite、重复抓取不重复插入", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return jsonResponse({ code: "1", data: { fastNewsList: [item(1), item(2)] } });
  }) as typeof fetch;
  try {
    const r1 = await refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} });
    assert.equal(r1.ok, true);
    assert.equal(r1.inserted, 2);
    assert.equal(r1.pages, 1);
    assert.equal(calls.length, 1);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    assert.deepEqual(headers, NEWS_FLASH_HEADERS, "固定浏览器指纹，不轮换 UA");
    const url = new URL(calls[0]!.url);
    assert.equal(url.hostname, "np-listapi.eastmoney.com");
    assert.equal(url.searchParams.get("fastColumn"), "102");
    assert.equal(url.searchParams.get("pageSize"), "50");
    assert.equal(url.searchParams.get("page_index"), "1");

    const r2 = await refreshNewsFlash(ctx, { fetchImpl, now: () => new Date(now0.getTime() + 60_000), sleep: async () => {} });
    assert.equal(r2.ok, true);
    assert.equal(r2.inserted, 0, "同一条 foot 快讯不会重复写");

    const view = await newsFlashView(ctx, { limit: "10" }, undefined, now0);
    assert.equal(view.items.length, 2);
    assert.equal(view.total, 2);
    assert.equal(view.has_more, false);
    assert.equal(view.items[0]!.title, "快讯标题 2");
    assert.equal(view.state.last_error, null);
    assert.equal(view.state.last_success_at, r2.fetched_at);
    assert.equal(view.schedule.period, "trading");
    } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("新闻快讯:翻页带上源端 sortEnd 游标，直到页面不满或遇到已入库快讯", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  const calls: string[] = [];
  const page1 = Array.from({ length: 50 }, (_, i) => item(i + 1, { realSort: String(1798600000000000 + i) }));
  const page2 = [item(1001, { realSort: "1798500000000001" }), item(1002, { realSort: "1798500000000002" })];
  const fetchImpl = (async (url: string) => {
    calls.push(String(url));
    const u = new URL(String(url));
    const index = Number(u.searchParams.get("page_index"));
    if (index === 1) return jsonResponse({ code: "1", data: { sortEnd: "1798599999999999", fastNewsList: page1 } });
    return jsonResponse({ code: "1", data: { sortEnd: "1798499999999999", fastNewsList: page2 } });
  }) as typeof fetch;
  try {
    const r = await refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} });
    assert.equal(r.ok, true);
    assert.equal(r.pages, 2);
    assert.equal(r.inserted, 52);
    assert.equal(new URL(calls[0]!).searchParams.get("sortEnd"), "");
    assert.equal(new URL(calls[1]!).searchParams.get("sortEnd"), "1798599999999999");
    const view = await newsFlashView(ctx, { limit: "200" }, undefined, now0);
    assert.equal(view.items.length, 52);
  } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("新闻快讯:关键词搜索、游标翻页与手动刷新动作", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  const list = [item(1, { title: "半导体设备订单", summary: "【半导体设备订单】正文" }), item(2, { title: "港口吞吐量" }), item(3, { title: "AI 模型发布" })];
  const fetchImpl = (async () => jsonResponse({ code: "1", data: { fastNewsList: list } })) as typeof fetch;
  try {
    await refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} });
    const page1 = await newsFlashView(ctx, { limit: "2" }, undefined, now0);
    assert.equal(page1.items.length, 2);
    assert.equal(page1.has_more, true);
    assert.equal(page1.total, 3);
    const page2 = await newsFlashView(ctx, { limit: "2", before: String(page1.items[page1.items.length - 1]!.sort_key) }, undefined, now0);
    assert.equal(page2.items.length, 1);
    assert.equal(page2.has_more, false);
    const searched = await newsFlashView(ctx, { q: "半导体" }, undefined, now0);
    assert.deepEqual(searched.items.map((x) => x.title), ["半导体设备订单"]);
    assert.equal(searched.total, 1);

    const acted = await newsFlashAct(ctx, { action: "refresh" }, new AbortController().signal, { fetchImpl, now: () => now0, sleep: async () => {} });
    assert.equal(acted.refresh.ok, true);
    assert.equal(acted.refresh.inserted, 0);
    await assert.rejects(() => newsFlashAct(ctx, { action: "bad" }, new AbortController().signal), /action 只能是 refresh/);
  } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("新闻快讯:收藏、取消收藏、收藏筛选与页码分页", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  const list = [1, 2, 3, 4, 5].map((i) => item(i, { realSort: String(1798600000000000 + i), title: `快讯 ${i}` }));
  const fetchImpl = (async () => jsonResponse({ code: "1", data: { fastNewsList: list } })) as typeof fetch;
  try {
    await refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} });
    const first = await newsFlashView(ctx, { limit: "2", page: "1" }, undefined, now0);
    assert.equal(first.items.length, 2);
    assert.equal(first.total, 5);
    assert.equal(first.page_count, 3);
    assert.equal(first.page, 1);
    assert.equal(first.favorite_total, 0);
    assert.equal(first.has_more, true);
    assert.equal(first.items[0]!.favorite, false);
    const last = await newsFlashView(ctx, { limit: "2", page: "99" }, undefined, now0);
    assert.equal(last.page, 3, "页码超出时退回最后一页");
    assert.equal(last.items.length, 1);
    assert.equal(last.has_more, false);

    const favId = first.items[0]!.id;
    const fav = await newsFlashAct(ctx, { action: "favorite", id: favId, favorite: true }, new AbortController().signal, { now: () => now0 });
    assert.deepEqual(fav, { ok: true, id: favId, favorite: true });
    const favorited = await newsFlashView(ctx, { limit: "2", page: "1", favorite: "1" }, undefined, now0);
    assert.equal(favorited.total, 1);
    assert.equal(favorited.favorite_total, 1);
    assert.equal(favorited.items.length, 1);
    assert.equal(favorited.items[0]!.id, favId);
    assert.equal(favorited.items[0]!.favorite, true);
    const all = await newsFlashView(ctx, { limit: "2", page: "1" }, undefined, now0);
    assert.equal(all.favorite_total, 1);
    assert.equal(all.items[0]!.favorite, true);

    await newsFlashAct(ctx, { action: "favorite", id: favId, favorite: false }, new AbortController().signal, { now: () => now0 });
    const after = await newsFlashView(ctx, { favorite: "1" }, undefined, now0);
    assert.equal(after.total, 0);
    assert.equal(after.favorite_total, 0);

    await assert.rejects(
      () => newsFlashAct(ctx, { action: "favorite", id: "missing100", favorite: true }, new AbortController().signal),
      /不存在|过期/,
    );
    await assert.rejects(
      () => newsFlashAct(ctx, { action: "favorite", id: favId, favorite: "yes" }, new AbortController().signal),
      /favorite 必须是/,
    );
  } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("新闻快讯:收藏的快讯不随保留期清理，未收藏的照常清理", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  const list = [item(1, { title: "收藏保留" }), item(2, { title: "普通清理" })];
  const fetchImpl = (async () => jsonResponse({ code: "1", data: { fastNewsList: list } })) as typeof fetch;
  try {
    await refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} });
    const view = await newsFlashView(ctx, {}, undefined, now0);
    const keepId = view.items.find((x) => x.title === "收藏保留")!.id;
    const dropId = view.items.find((x) => x.title === "普通清理")!.id;
    await newsFlashAct(ctx, { action: "favorite", id: keepId, favorite: true }, new AbortController().signal, { now: () => now0 });
    const db = openDb(root);
    db.prepare("UPDATE news_flash SET published_at = ? WHERE id IN (?, ?)").run("2026-01-01 00:00:00", keepId, dropId);
    const emptyFetch = (async () => jsonResponse({ code: "1", data: { fastNewsList: [] } })) as typeof fetch;
    await refreshNewsFlash(ctx, { fetchImpl: emptyFetch, now: () => now0, sleep: async () => {} });
    const rows = db.prepare("SELECT id FROM news_flash ORDER BY id").all() as Array<{ id: string }>;
    assert.deepEqual(rows.map((r) => r.id), [keepId]);
    const after = await newsFlashView(ctx, {}, undefined, now0);
    assert.equal(after.total, 1);
    assert.equal(after.favorite_total, 1);
    assert.equal(after.items[0]!.favorite, true);
  } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("新闻快讯:固定指纹之外遵守重试边界——403 不重试，429 按 Retry-After 退避，失败保留旧数据", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  try {
    await refreshNewsFlash(ctx, {
      fetchImpl: (async () => jsonResponse({ code: "1", data: { fastNewsList: [item(1)] } })) as typeof fetch,
      now: () => now0, sleep: async () => {},
    });
    let count = 0;
    const blocked = (async () => {
      count += 1;
      return jsonResponse({}, 403);
    }) as typeof fetch;
    const r403 = await refreshNewsFlash(ctx, { fetchImpl: blocked, now: () => new Date(now0.getTime() + 120_000), sleep: async () => {} });
    assert.equal(r403.ok, false);
    assert.match(r403.error ?? "", /403/);
    assert.equal(count, 1, "403 不重试");
    const after403 = await newsFlashView(ctx, {}, undefined, now0);
    assert.equal(after403.items.length, 1, "抓取失败保留原有快讯");
    assert.match(after403.state.last_error ?? "", /403/);

    let count429 = 0;
    const limited = (async () => {
      count429 += 1;
      return jsonResponse({}, 429, { "Retry-After": "120" });
    }) as typeof fetch;
    const r429 = await refreshNewsFlash(ctx, { fetchImpl: limited, now: () => new Date(now0.getTime() + 180_000), sleep: async () => {} });
    assert.equal(r429.ok, false);
    assert.match(r429.error ?? "", /限流/);
    assert.equal(count429, 1);
    const blockedByBackoff = await refreshNewsFlash(ctx, {
      fetchImpl: limited, now: () => new Date(now0.getTime() + 190_000), sleep: async () => {},
    });
    assert.equal(blockedByBackoff.ok, false);
    assert.match(blockedByBackoff.error ?? "", /退避中/);
    assert.equal(count429, 1, "Retry-After 窗口内不再发请求");
  } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("新闻快讯:单飞，同时来的刷新共用同一轮抓取", async () => {
  const root = tmpRoot();
  const ctx = ctxOf(root);
  resetNewsFlashRuntimeForTests();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return jsonResponse({ code: "1", data: { fastNewsList: [item(1)] } });
  }) as typeof fetch;
  try {
    const [a, b] = await Promise.all([
      refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} }),
      refreshNewsFlash(ctx, { fetchImpl, now: () => now0, sleep: async () => {} }),
    ]);
    assert.equal(calls, 1);
    assert.equal(a.inserted, 1);
    assert.equal(b.inserted, 1);
    assert.equal(NEWS_FLASH_STATE_KEY, "news_flash_state");
  } finally {
    resetNewsFlashRuntimeForTests();
    closeDb(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
