// 股票链接 / 附件工具 / 交易流水归一化与缓存的纯函数与行为测试。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import {
  MAX_NOTE_ASSET_BYTES, assetKindOf, fileToBase64, noteAssetUrl, removeNoteAsset, uploadNoteAsset,
} from "../src/verticals/finance/lib/noteAssets.ts";
import {
  cachedTrades, findCachedTrade, loadTrades, tradeRefLabel, tradeSourceKind, tradeSourceLabel,
  tradeSourceShort, tradeTypeLabel,
} from "../src/verticals/finance/lib/ledgerTrade.ts";

test("StockLink:规范代码生成 /stock/:code,showCode 附代码,无效代码降级普通文本", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const mod = await r.load("/src/verticals/finance/components/StockLink.tsx");
    const render = (props: Record<string, unknown>) => {
      const html = r.html(() => createElement(MemoryRouter, null, createElement(mod.StockLink, props)), {});
      return { html, text: textOf(html) };
    };

    assert.equal(mod.stockHref("sh600519"), "/stock/600519");
    assert.equal(mod.stockHref("600519"), "/stock/600519");
    assert.equal(mod.stockHref("hk700"), "/stock/00700.HK");
    assert.equal(mod.stockHref("usAAPL"), "/stock/AAPL");
    assert.equal(mod.stockHref("not a code!"), "");
    assert.equal(mod.stockHref(""), "");

    const full = render({ symbol: "600519", name: "贵州茅台", showCode: true, className: "font-medium" });
    assert.match(full.html, /href="\/stock\/600519"/);
    assert.match(full.html, /title="查看 贵州茅台 个股详情"/);
    assert.match(full.text, /贵州茅台\s*600519/);
    assert.match(full.html, /class="[^"]*hover:text-primary[^"]*"/);

    const noName = render({ symbol: "00700.HK", showCode: true });
    assert.match(noName.html, /href="\/stock\/00700\.HK"/);
    assert.match(noName.text, /00700\.HK/);
    assert.match(noName.html, /title="查看 00700\.HK 个股详情"/);

    const child = render({ symbol: "AAPL", name: "苹果", children: "自定义文字", showCode: true });
    assert.match(child.html, /href="\/stock\/AAPL"/);
    assert.match(child.text, /自定义文字/);
    assert.doesNotMatch(child.text, /贵州茅台/);

    const invalid = render({ symbol: "not a code!", name: "无效股", className: "muted" });
    assert.doesNotMatch(invalid.html, /href=/);
    assert.doesNotMatch(invalid.html, /<a\b/);
    assert.match(invalid.text, /无效股/);
    assert.match(invalid.html, /<span[^>]*class="muted"/);

    // 不在 Router 里的纯 SSR 渲染(现有纯展示测试)退化成普通 <a>,不因取不到 Router 上下文崩溃
    const bareHtml = r.html(mod.StockLink, { symbol: "600519", name: "贵州茅台", showCode: true });
    assert.match(bareHtml, /<a\s/);
    assert.match(bareHtml, /href="\/stock\/600519"/);
    assert.match(textOf(bareHtml), /贵州茅台\s*600519/);
  });
});

test("noteAssets:类型判定、同源地址、base64 无 data 前缀、上传/删除请求体", async () => {
  assert.equal(MAX_NOTE_ASSET_BYTES, 25 * 1024 * 1024);
  assert.equal(assetKindOf("a.PNG"), "image");
  assert.equal(assetKindOf("a.jpeg"), "image");
  assert.equal(assetKindOf("a.webp"), "image");
  assert.equal(assetKindOf("a.gif"), "image");
  assert.equal(assetKindOf("a.pdf"), "file");
  assert.equal(assetKindOf("a.txt", "image/png"), "image");
  assert.equal(assetKindOf("a.png", "application/octet-stream"), "image");
  assert.equal(assetKindOf("", "text/plain"), "file");
  assert.equal(noteAssetUrl("id/1"), "/api/note-assets/id%2F1");
  assert.equal(noteAssetUrl("a1", { download: true }), "/api/note-assets/a1?download=1");

  const file = new File([new Uint8Array([1, 2, 3])], "图表.PNG", { type: "image/png" });
  assert.equal(await fileToBase64(file), "AQID");

  const prev = globalThis.fetch;
  const calls: { url: string; method: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body });
    if (url.endsWith("/note-assets")) {
      return new Response(JSON.stringify({ id: "a1", name: "图表.PNG", kind: "image", mime: "image/png", size: 3 }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ removed: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const uploaded = await uploadNoteAsset(file);
    assert.deepEqual(uploaded, { id: "a1", name: "图表.PNG", kind: "image", mime: "image/png", size: 3 });
    assert.equal(calls[0]!.url, "/api/note-assets");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(calls[0]!.body, { name: "图表.PNG", content_base64: "AQID" });

    assert.equal(await removeNoteAsset("a1"), true);
    assert.equal(calls[1]!.url, "/api/note-assets/a1/delete");
    assert.equal(calls[1]!.method, "POST");
    assert.deepEqual(calls[1]!.body, { id: "a1" });

    await assert.rejects(() => uploadNoteAsset(new File([], "empty.txt")), /空/);
  } finally {
    globalThis.fetch = prev;
  }
});

test("交易流水标签:来源(券商/指纹/手工)、类型与引用文本不含金额", () => {
  assert.equal(tradeSourceKind({ broker: "世纪证券" }), "broker");
  assert.equal(tradeSourceKind({ source_ref: "sjzq1:abc" }), "broker");
  assert.equal(tradeSourceKind({ broker: "  ", source_ref: "  " }), "manual");
  assert.equal(tradeSourceKind({}), "manual");
  assert.equal(tradeSourceLabel({ broker: "世纪证券", source_ref: "x" }), "世纪证券 交割单");
  assert.equal(tradeSourceLabel({ source_ref: "sjzq1:abc" }), "交割单导入");
  assert.equal(tradeSourceLabel({}), "自行上传/记录");
  assert.equal(tradeSourceShort({ broker: "世纪证券" }), "交割单");
  assert.equal(tradeSourceShort({ source_ref: "sjzq1:abc" }), "交割单");
  assert.equal(tradeSourceShort({}), "自行上传");

  assert.equal(tradeTypeLabel("buy"), "买入");
  assert.equal(tradeTypeLabel("sell"), "卖出");
  assert.equal(tradeTypeLabel("dividend"), "现金分红");
  assert.equal(tradeTypeLabel("split"), "送转/拆股");
  assert.equal(tradeTypeLabel("opening"), "期初持仓");
  assert.equal(tradeTypeLabel("weird"), "weird");

  const label = tradeRefLabel({
    id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-12-30",
    shares: 100, price: 1500, fee: 5, amount: null, ratio: null,
  });
  assert.equal(label, "2026-12-30 买入 贵州茅台");
  assert.doesNotMatch(label, /100|1500|5/);
});

test("backend.ledgerKind 拆出 {[kind]: 记录[]} 信封;loadTrades 能读到记录并归一化", async () => {
  const prev = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({
      trade: [
        {
          id: "t-old", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-12-29",
          shares: 100, price: 1500, fee: 5, amount: null, ratio: null, created_at: "2026-12-29T10:00:00Z",
        },
        {
          id: "t-bad-symbol", symbol: "不是代码", type: "buy", date: "2026-12-30",
        },
        {
          id: "t-newer", symbol: "sh600519", name: "贵州茅台", type: "sell", date: "2026-12-30",
          shares: "200", price: "1600.5", fee: "6", broker: "世纪证券", source_ref: "sjzq1:abc",
          fee_detail: "{\"commission\":5}", note: " 卖出一半 ", created_at: "2026-12-30T09:00:00Z",
        },
        {
          id: "t-same-day-later", symbol: "00700.HK", name: "腾讯控股", type: "buy", date: "2026-12-30",
          shares: 100, price: 400, fee: 1, created_at: "2026-12-30T10:00:00Z",
        },
        { id: "", symbol: "600519", type: "buy", date: "2026-12-30" },
        null,
      ],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const direct = await backend.ledgerKind("trade");
    assert.ok(Array.isArray(direct));
    assert.equal(direct.length, 6);
    assert.match(calls[0]!, /\/api\/ledger\/trade$/);

    const trades = await loadTrades({ refresh: true });
    assert.equal(trades.length, 3, "无效记录被过滤,只留可解析的 3 笔");
    assert.deepEqual(trades.map((t) => t.id), ["t-same-day-later", "t-newer", "t-old"]);
    const newer = trades.find((t) => t.id === "t-newer")!;
    assert.equal(newer.symbol, "600519");
    assert.equal(newer.shares, 200);
    assert.equal(newer.price, 1600.5);
    assert.equal(newer.fee, 6);
    assert.equal(newer.broker, "世纪证券");
    assert.equal(newer.source_ref, "sjzq1:abc");
    assert.equal(newer.note, "卖出一半");
    assert.equal(newer.amount, null);
    assert.equal(trades.find((t) => t.id === "t-same-day-later")!.symbol, "00700.HK");

    assert.equal(cachedTrades().length, 3);
    assert.equal(findCachedTrade("t-newer")?.name, "贵州茅台");
    assert.equal(findCachedTrade("missing"), null);
  } finally {
    globalThis.fetch = prev;
  }
});

test("loadTrades:失败不缓存成空数组,旧缓存保留;并发非刷新请求共享一次在途请求", async () => {
  const prev = globalThis.fetch;
  let mode: "ok" | "fail" = "ok";
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    if (mode === "fail") {
      return new Response(JSON.stringify({ error: "boom", message: "本机台账暂时读不了" }), {
        status: 500, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      trade: [{ id: "t-keep", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-12-30", shares: 100, price: 1500, fee: 5, created_at: "2026-12-30T09:00:00Z" }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const a = await loadTrades({ refresh: true });
    assert.equal(a.length, 1);
    assert.equal(fetches, 1);

    mode = "fail";
    await assert.rejects(() => loadTrades({ refresh: true }), /本机台账暂时读不了/);
    assert.equal(cachedTrades().length, 1, "读取失败后旧缓存不能变成空");
    assert.equal(findCachedTrade("t-keep")?.name, "贵州茅台");

    // 在途去重:同一轮并发(无 refresh / 无 signal)只发一次请求
    mode = "ok";
    fetches = 0;
    const p1 = loadTrades();
    const p2 = loadTrades();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(fetches, 1);
    assert.equal(r1.length, 1);
    assert.equal(r2[0]!.id, "t-keep");
  } finally {
    globalThis.fetch = prev;
  }
});
