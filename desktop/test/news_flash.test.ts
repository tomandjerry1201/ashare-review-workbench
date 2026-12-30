import assert from "node:assert/strict";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import { beijingToday, intervalText, newsTimeText, nextPollText, stockTag } from "../src/verticals/finance/lib/newsFlash.ts";

test("新闻快讯:前端接口走 GET /view/news_flash 与 POST 刷新动作", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ items: [], total: 0, has_more: false, source: "eastmoney", generated_at: "", state: {}, schedule: {} }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await backend.newsFlash({ q: "半导体", before: 123, limit: 50 });
    await backend.newsFlashRefresh();
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls[0]!.url, "/api/view/news_flash?q=%E5%8D%8A%E5%AF%BC%E4%BD%93&before=123&limit=50");
  assert.equal(calls[0]!.init?.method, undefined);
  assert.equal(calls[1]!.url, "/api/view/news_flash");
  assert.equal(calls[1]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), { action: "refresh" });
});

test("新闻快讯:时间、档位与股票代码展示", () => {
  const t = newsTimeText("2026-12-30 11:44:00", "2026-12-30");
  assert.deepEqual(t, { time: "11:44", date: "2026-12-30", isToday: true });
  assert.equal(newsTimeText("2026-12-29 15:00:00", "2026-12-30").isToday, false);
  assert.equal(intervalText(60_000), "1 分钟");
  assert.equal(intervalText(30 * 60_000), "30 分钟");
  assert.equal(intervalText(90 * 60_000), "1.5 小时");
  assert.equal(nextPollText(null), "等待调度");
  assert.equal(nextPollText(new Date(Date.now() + 30_000).toISOString()), "30 秒后");
  assert.equal(nextPollText(new Date(Date.now() + 300_000).toISOString()), "5 分钟后");
  assert.equal(stockTag("1.600717"), "600717.SH");
  assert.equal(stockTag("0.000001"), "000001.SZ");
  assert.equal(stockTag("90.BK0450"), "BK0450");
  assert.match(beijingToday(new Date("2026-12-30T18:00:00Z")), /^2026-12-31$/);
});
