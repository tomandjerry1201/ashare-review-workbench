import assert from "node:assert/strict";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import { beijingToday, intervalText, newsCopyText, newsTimeText, nextPollText, stockTag } from "../src/verticals/finance/lib/newsFlash.ts";
import { pageWindow, paginate } from "../src/verticals/finance/lib/pagination.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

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
    await backend.newsFlash({ q: "半导体", favorite: true, page: 2, limit: 20 });
    await backend.newsFlashFavorite("202612301000000000001", true);
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls[0]!.url, "/api/view/news_flash?q=%E5%8D%8A%E5%AF%BC%E4%BD%93&before=123&limit=50");
  assert.equal(calls[0]!.init?.method, undefined);
  assert.equal(calls[1]!.url, "/api/view/news_flash");
  assert.equal(calls[1]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), { action: "refresh" });
  assert.equal(calls[2]!.url, "/api/view/news_flash?q=%E5%8D%8A%E5%AF%BC%E4%BD%93&favorite=1&page=2&limit=20");
  assert.equal(calls[3]!.url, "/api/view/news_flash");
  assert.equal(calls[3]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[3]!.init?.body)), { action: "favorite", id: "202612301000000000001", favorite: true });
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

test("新闻快讯:复制文案包含时间、标题、正文与链接", () => {
  const item = {
    id: "202612301000000000001", published_at: "2026-12-30 11:44:00", sort_key: 1,
    title: "半导体设备订单", summary: "正文内容", url: "https://finance.eastmoney.com/a/1.html",
    source: "eastmoney", stocks: [], fetched_at: "2026-12-30T03:44:00.000Z", favorite: false,
  };
  assert.equal(newsCopyText(item), "【2026-12-30 11:44:00】半导体设备订单\n正文内容\nhttps://finance.eastmoney.com/a/1.html");
  assert.equal(newsCopyText({ ...item, summary: item.title }), "【2026-12-30 11:44:00】半导体设备订单\nhttps://finance.eastmoney.com/a/1.html");
});

test("分页工具:页码窗口保留首尾与当前页附近，数组切片越界自动夹回", () => {
  assert.deepEqual(pageWindow(1, 1), [1]);
  assert.deepEqual(pageWindow(2, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(pageWindow(4, 10), [1, "ellipsis-l", 3, 4, 5, "ellipsis-r", 10]);
  const paged = paginate([1, 2, 3, 4, 5], 2, 2);
  assert.deepEqual(paged.rows, [3, 4]);
  assert.equal(paged.page, 2);
  assert.equal(paged.pageCount, 3);
  const clamped = paginate([1, 2, 3], 99, 2);
  assert.equal(clamped.page, 2);
  assert.deepEqual(clamped.rows, [3]);
});

test("新闻快讯界面:时间轴左侧时间与右侧标题对齐，收藏/复制按钮与分页控件可见", async () => {
  await withRenderer(async (r) => {
    const { NewsFlashTimeline } = await r.load("/src/verticals/finance/pages/NewsFlash.tsx");
    const { Pagination } = await r.load("/src/verticals/finance/components/ui/Pagination.tsx");
    const items = [
      {
        id: "202612301000000000001", published_at: "2026-12-30 11:44:00", sort_key: 2,
        title: "半导体设备订单", summary: "正文内容", url: "https://finance.eastmoney.com/a/1.html",
        source: "eastmoney", stocks: ["1.600717"], fetched_at: "2026-12-30T03:44:00.000Z", favorite: true,
      },
      {
        id: "202612301000000000002", published_at: "2026-12-30 10:20:00", sort_key: 1,
        title: "港口吞吐量", summary: "", url: "https://finance.eastmoney.com/a/2.html",
        source: "eastmoney", stocks: [], fetched_at: "2026-12-30T02:20:00.000Z", favorite: false,
      },
    ];
    const html = r.html(NewsFlashTimeline, {
      items, today: "2026-12-30", onToggleFavorite: () => {}, onCopy: () => {},
      copiedId: "202612301000000000002", pendingFavIds: new Set(),
    });
    const text = textOf(html);
    assert.match(text, /11:44/);
    assert.match(text, /半导体设备订单/);
    assert.match(text, /正文内容/);
    assert.match(text, /600717\.SH/);
    assert.match(text, /已收藏/);
    assert.match(text, /复制/);
    assert.match(html, /<ol[^>]*aria-label="新闻快讯时间轴"/);
    assert.match(html, /aria-pressed="true"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /aria-label="复制：半导体设备订单"/);
    assert.match(html, /aria-label="复制：港口吞吐量"/);
    assert.match(html, /已复制/);
    assert.match(html, /<time[^>]*class="[^"]*leading-6/);
    assert.match(html, /class="[^"]*text-sm font-medium leading-6/);

    const phtml = r.html(Pagination, {
      page: 2, pageCount: 5, total: 95, pageSize: 20, onChange: () => {}, label: "新闻快讯分页",
    });
    const ptext = textOf(phtml);
    assert.match(ptext, /第 2 \/ 5 页 · 共 95 条 · 每页 20 条/);
    assert.match(ptext, /上一页/);
    assert.match(ptext, /下一页/);
    assert.match(phtml, /aria-current="page"/);
    assert.match(phtml, /aria-label="第 2 页"/);
    const single = r.html(Pagination, { page: 1, pageCount: 1, total: 5, pageSize: 20, onChange: () => {} });
    assert.equal(single, "");
  });
});
