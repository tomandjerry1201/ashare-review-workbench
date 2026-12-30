import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import {
  platformPctText, platformPctTone, platformPriceText, platformRankChgText, sourceOf, type PlatformHotRow,
} from "../src/verticals/finance/lib/platformHot.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

const ROW: PlatformHotRow = {
  rank: 1, code: "600519", name: "贵州茅台", score: 75, pct: 1.25, price: 1500,
  source_count: 2,
  sources: [
    { key: "eastmoney", label: "东方财富 / 股吧人气榜", rank: 1, score: 100, rank_chg: 2, heat: null, pct: 1.25 },
    { key: "ths", label: "同花顺热榜", rank: 2, score: 50, rank_chg: -1, heat: 9999, pct: 1.05 },
  ],
  concepts: ["白酒", "消费"], tag: "人气龙头",
};

test("平台热榜:前端接口走 GET /view/platform_hot，refresh 带 refresh=1", async () => {
  const prev = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ rows: [], sources: [], generated_at: "", gaps: [], formula: "" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await backend.platformHot();
    await backend.platformHot({ refresh: true });
  } finally { globalThis.fetch = prev; }
  assert.deepEqual(urls, ["/api/view/platform_hot", "/api/view/platform_hot?refresh=1"]);
});

test("平台热榜:展示辅助函数的文案与涨跌色", () => {
  assert.equal(platformPctText(1.25), "+1.25%");
  assert.equal(platformPctText(-0.5), "-0.50%");
  assert.equal(platformPctText(null), "—");
  assert.equal(platformPctTone(1.25), "text-danger");
  assert.equal(platformPctTone(-0.5), "text-success");
  assert.equal(platformPctTone(null), "text-muted-foreground");
  assert.equal(platformPriceText(1500), "1500.00");
  assert.equal(platformPriceText(null), "—");
  assert.equal(platformRankChgText(2), "↑2");
  assert.equal(platformRankChgText(-1), "↓1");
  assert.equal(platformRankChgText(0), "");
  assert.equal(sourceOf(ROW, "ths")?.rank, 2);
  assert.equal(sourceOf(ROW, "eastmoney")?.rank, 1);
});

test("平台热榜界面:表格画出综合热度、两个来源排名、涨跌幅、价格与概念标签", async () => {
  await withRenderer(async (r) => {
    const { PlatformHotTable } = await r.load("/src/verticals/finance/pages/PlatformHot.tsx");
    const { MemoryRouter } = await r.load("react-router-dom");
    const html = r.html(() => createElement(MemoryRouter, null, createElement(PlatformHotTable, { rows: [ROW] })), {});
    const text = textOf(html);
    assert.match(text, /贵州茅台/);
    assert.match(text, /600519/);
    assert.match(text, /75\.0/);
    assert.match(text, /东财 \/ 股吧/);
    assert.match(text, /同花顺/);
    assert.match(text, /#1/);
    assert.match(text, /#2/);
    assert.match(text, /人气 9999/);
    assert.match(text, /\+1\.25%/);
    assert.match(text, /1500\.00/);
    assert.match(text, /人气龙头/);
    assert.match(text, /白酒/);
    assert.match(html, /href="\/research\?symbol=600519"/);
  });
});
