// 复盘笔记界面测试：用 vite SSR 真正渲染组件，断言用户看得到什么。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import {
  filterReviewNotes,
  floorNumbers,
  legacyReviewNoteTarget,
  refsFromQuery,
  reviewNoteEditPath,
  reviewNotePath,
  sortReviewNotes,
  tagCounts,
} from "../src/verticals/finance/reviewNotes/filter.ts";
import { noteCharCount, noteReadingMinutes } from "../src/verticals/finance/reviewNotes/format.ts";
import { noteStockTags } from "../src/verticals/finance/reviewNotes/stockTags.ts";
import type { Note } from "../src/verticals/finance/lib/notes.ts";
import type { TradeRecord } from "../src/verticals/finance/lib/ledgerTrade.ts";

const IMG_ID = "a".repeat(32);
const FILE_ID = "b".repeat(32);
const MD_IMG_ID = "c".repeat(32);

const STOCK_DIRECTORY = [
  { symbol: "600519", name: "贵州茅台" },
  { symbol: "300308", name: "中际旭创" },
  { symbol: "601899", name: "紫金矿业" },
  { symbol: "000001", name: "平安银行" },
  { symbol: "300750", name: "宁德时代" },
  { symbol: "00700.HK", name: "腾讯控股" },
];

const trade: TradeRecord = {
  id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-01-01",
  broker: "世纪证券", shares: 100, price: 1500, amount: 150000,
};

function makeNote(over: Partial<Note> = {}): Note {
  return {
    id: "n1",
    kind: "复盘",
    title: "复盘 · 紫金矿业高位分歧",
    content: "今日**大盘**震荡，关注中际旭创与宁德时代。\n\n- 观察一\n- 观察二",
    ts: Date.parse("2026-01-01T12:00:00+08:00"),
    category: "review",
    reviewDate: "2026-01-01",
    tags: ["大盘", "情绪"],
    refs: [
      { type: "stock", symbol: "600519", name: "贵州茅台" },
      { type: "trade", trade_id: "t1" },
      { type: "trade", trade_id: "t-missing" },
    ],
    attachments: [
      { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048, mime: "image/png" },
      { id: FILE_ID, name: "交割单.pdf", kind: "file", size: 4096, mime: "application/pdf" },
    ],
    pinned: true,
    layout: "full",
    updatedAt: Date.parse("2026-01-01T15:30:00+08:00"),
    ...over,
  };
}

/** 扫描 HTML，确认没有 <a> / <button> 互相嵌套 */
function assertNoNestedInteractive(html: string): void {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)(a|button)\b[^>]*>/g)) {
    const closing = m[1] === "/";
    const tag = m[2]!;
    if (closing) {
      const idx = stack.lastIndexOf(tag);
      if (idx >= 0) stack.splice(idx, 1);
      continue;
    }
    assert.equal(stack.length, 0, `不应嵌套交互元素：<${stack.join("><")}> 里又出现 <${tag}>`);
    stack.push(tag);
  }
}

function assertActionControls(html: string): void {
  assert.match(html, /href="\/review-notes\/n1"/);
  assert.match(html, /href="\/review-notes\/n1\/edit"/);
  for (const label of ["阅读", "编辑", "生成分享图", "复制 Markdown", "删除"]) {
    assert.ok(html.includes(`aria-label="${label}"`), `缺少操作按钮 ${label}`);
    assert.ok(html.includes(`title="${label}"`), `缺少操作按钮 title ${label}`);
  }
  assert.match(html, /aria-label="取消置顶"/);
  assert.match(html, /title="取消置顶"/);
}

test("列表视图（默认）：紧凑行显示标题 / 日期 / 摘要 / 自动股票标签 / 交易与附件计数 / 操作", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");
    const note = makeNote();
    const html = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [note], trades: [trade], stockDirectory: STOCK_DIRECTORY,
    })), {});
    const text = textOf(html);

    assert.ok(!html.includes('data-testid="note-card"'), "默认不是卡片布局");
    assert.match(html, /data-note-id="n1"/);
    assert.match(text, /复盘 · 紫金矿业高位分歧/);
    assert.match(text, /2026-01-01/);
    assert.match(text, /今日 大盘 震荡/);
    assert.doesNotMatch(text, /\*\*/, "摘要去掉 Markdown 标记");
    assert.match(text, /#001/);
    assert.match(text, /置顶/);
    assert.doesNotMatch(text, /#大盘|#情绪/, "不再显示手动标签");

    // 自动股票标签（最多 3 个 + +N）；chip 用 StockLink 进个股详情，title 含名称+代码
    assert.match(html, /href="\/stock\/601899"/);
    assert.match(html, /href="\/stock\/300308"/);
    assert.match(html, /href="\/stock\/300750"/);
    assert.match(text, /紫金矿业/);
    assert.match(text, /中际旭创/);
    assert.match(text, /宁德时代/);
    assert.match(html, /title="紫金矿业 601899 个股详情"/);
    assert.match(text, /\+1/);
    assert.doesNotMatch(text, /贵州茅台 600519/, "第 4 个股票折叠为 +N");

    // 交易引用 / 附件仅数量，不暴露交易编号、金额、附件名；hover title / aria 列出成交摘要
    assert.match(text, /交易引用 2/);
    assert.match(html, /title="[^"]*买入 贵州茅台 100 股 @ 1,500/);
    assert.match(html, /aria-label="交易引用 2：买入 贵州茅台 100 股 @ 1,500；交易记录已删除"/);
    assert.doesNotMatch(text, /t-missing/);
    assert.match(text, /附件 2 个/);
    assert.doesNotMatch(text, /盘面截图\.png|交割单\.pdf/);
    assert.ok(!html.includes("<img"), "列表行不渲染附件图片");

    assertActionControls(html);
    assertNoNestedInteractive(html);
  });
});

test("列表视图：搜索框、排序、列表/卡片切换、自动股票标签筛选条（按 symbol 高亮）", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");

    const n1 = makeNote({ id: "n1", title: "紫金矿业放量", content: "关注中际旭创", refs: [], attachments: [], pinned: false });
    const n2 = makeNote({ id: "n2", title: "贵州茅台复盘", content: "消费股", refs: [], attachments: [], pinned: false, reviewDate: "2026-01-02" });
    const n3 = makeNote({ id: "n3", title: "纯文字复盘", content: "没有股票", refs: [], attachments: [], pinned: false, reviewDate: "2026-01-03" });

    const html = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [n1, n2, n3], stockDirectory: STOCK_DIRECTORY, selectedTags: ["601899"],
    })), {});
    const text = textOf(html);
    assert.match(html, /placeholder="搜索标题、正文或股票"/);
    assert.match(html, /aria-label="搜索复盘笔记"/);
    assert.match(html, /aria-label="排序"/);
    assert.match(html, /aria-label="显示密度"/);
    assert.match(html, />列表<\/button>/);
    assert.match(html, />卡片<\/button>/);
    assert.match(html, /<button[^>]*aria-pressed="true"[^>]*>列表<\/button>/);

    // 标签条：显示名称 + 计数；按 symbol 选中的 pill aria-pressed=true
    assert.match(text, /紫金矿业\s*1/);
    assert.match(text, /中际旭创\s*1/);
    assert.match(text, /贵州茅台\s*1/);
    assert.match(html, /aria-pressed="true"[^>]*title="紫金矿业 601899"[^>]*>紫金矿业|title="紫金矿业 601899"[^>]*aria-pressed="true"[\s\S]*?>紫金矿业/);
    assert.match(text, /共 3 条复盘笔记 · 已筛选 1 条/);
    assert.match(text, /紫金矿业放量/);
    assert.doesNotMatch(text, /贵州茅台复盘/);
    assert.doesNotMatch(text, /纯文字复盘/);

    // 关键词筛选（正文 / 股票名称 / 代码）
    const byName = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [n1, n2, n3], stockDirectory: STOCK_DIRECTORY, q: "中际旭创",
    })), {});
    assert.match(textOf(byName), /紫金矿业放量/);
    assert.doesNotMatch(textOf(byName), /贵州茅台复盘/);

    const byCode = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [n1, n2, n3], stockDirectory: STOCK_DIRECTORY, q: "00700.HK 腾讯",
    })), {});
    assert.ok(!textOf(byCode).includes("紫金矿业放量"));

    const noStock = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [n3], stockDirectory: STOCK_DIRECTORY,
    })), {});
    assert.ok(!textOf(noStock).includes("紫金矿业 1"), "没有股票标签时不显示标签条");
  });
});

test("卡片视图：NoteCard 显示正文预览与自动股票标签 chips、交易引用与附件数，操作不变", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");
    const note = makeNote();
    const stockTags = noteStockTags(note, STOCK_DIRECTORY);
    assert.deepEqual(stockTags.map((t) => t.symbol), ["601899", "300308", "300750", "600519"]);

    const html = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, {
      note, floor: "#001", trades: [trade], stockTags,
    })), {});
    const text = textOf(html);

    assert.match(text, /复盘 · 紫金矿业高位分歧/);
    assert.match(text, /今日 大盘 震荡/);
    assert.ok(/<strong>大盘<\/strong>/.test(html), "**大盘** 应渲染成 <strong>");
    assert.match(html, /class="[^"]*note-prose[^"]*note-prose-compact/);
    assert.match(text, /#001/);
    assert.match(text, /复盘日 2026-01-01/);
    assert.match(text, /编辑于 2026-01-01 15:30/);
    assert.match(text, /置顶/);
    assert.match(text, /阅读全文/);
    assert.doesNotMatch(text, /#大盘|#情绪/, "卡片不再显示手动标签");

    // 自动股票标签全部展示（卡片不折叠），点击进个股详情
    for (const symbol of ["601899", "300308", "300750", "600519"]) {
      assert.ok(html.includes(`href="/stock/${symbol}"`), `缺少股票链接 ${symbol}`);
    }
    assert.match(text, /贵州茅台/);
    assert.match(html, /title="贵州茅台 600519 个股详情"/);

    assert.match(text, /交易引用 2/);
    assert.match(text, /买入/);
    assert.match(text, /贵州茅台/);
    assert.match(text, /600519/);
    assert.match(text, /以 1,500 元买入 100 股/);
    assert.match(text, /交易记录已删除/);
    assert.doesNotMatch(text, /t-missing/);
    assert.match(text, /附件 2 个/);
    assert.ok(!html.includes("<img"), "卡片不渲染附件图片");
    assert.doesNotMatch(text, /盘面截图\.png|交割单\.pdf/);

    // 真正的卡片外观：圆角卡片容器、撑满高度、无毛玻璃 / glow
    const cardTag = html.match(/<article[^>]*id="review-note-n1"[^>]*>/)?.[0] ?? "";
    assert.match(cardTag, /rounded-2xl/);
    assert.match(cardTag, /border-border\/65/);
    assert.match(cardTag, /bg-card\/55/);
    assert.match(cardTag, /flex/);
    assert.match(cardTag, /h-full/);
    assert.doesNotMatch(cardTag, /backdrop-blur|shadow-glow/);

    assertActionControls(html);
    assertNoNestedInteractive(html);

    // 列表页切到卡片模式：双列网格
    const viewHtml = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [note], trades: [trade], stockDirectory: STOCK_DIRECTORY, density: "card",
    })), {});
    assert.match(textOf(viewHtml), /阅读全文/);
    assert.match(viewHtml, /<strong>大盘<\/strong>/);
    assert.match(viewHtml, /grid[^"]*md:grid-cols-2/);
    assert.match(viewHtml, /gap-3\.5/);
    assert.match(viewHtml, /items-stretch/);
    assertNoNestedInteractive(viewHtml);
  });
});

test("隐私模式：标题 / 摘要金额与股数遮成 ••••，列表行与卡片不渲染图片", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteRow } = await r.load("/src/verticals/finance/reviewNotes/NoteRow.tsx");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const note = makeNote({
      id: "n-hide",
      title: "复盘：成本 1500 元",
      content: "今日复盘：成本 1500 元，持有 100 股，现价 1700，盈亏比例 +13.3%。",
      refs: [],
      tags: [],
      attachments: [{ id: IMG_ID, name: "持仓截图.png", kind: "image", size: 1024 }],
    });
    const stockTags = noteStockTags(note, STOCK_DIRECTORY);

    const rowHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteRow, {
      note, floor: "#001", stockTags, hide: true,
    })), {});
    const rowText = textOf(rowHtml);
    assert.match(rowText, /••••/);
    assert.doesNotMatch(rowText, /成本 1500/);
    assert.doesNotMatch(rowText, /100 股/);
    assert.match(rowText, /复盘：成本 •••• 元/);
    assert.match(rowText, /成本 •••• 元/);
    assert.match(rowText, /持有 •••• 股/);
    assert.match(rowText, /现价 1700/, "公开现价不遮");
    assert.match(rowText, /\+13\.3%/, "百分比不遮");
    assert.match(rowText, /附件 1 个/);
    assert.ok(!rowHtml.includes("<img"), "列表行不渲染图片");
    assert.ok(!rowHtml.includes(IMG_ID), "隐私模式不输出图片地址");

    const cardHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, {
      note, floor: "#001", stockTags, hide: true,
    })), {});
    const cardText = textOf(cardHtml);
    assert.match(cardText, /成本 •••• 元/);
    assert.match(cardText, /持有 •••• 股/);
    assert.match(cardText, /附件 1 个/);
    assert.match(cardText, /图片已隐藏/);
    assert.ok(!cardHtml.includes("<img"), "卡片不渲染附件图片");
    assert.ok(!cardHtml.includes(IMG_ID), "隐私模式不输出图片地址");

    // 交易引用在隐私模式下同样遮价格 / 股数（卡片与列表行 tooltip）
    const tradeNote = makeNote({ id: "n-trade-hide", refs: [{ type: "trade", trade_id: "t1" }], attachments: [] });
    const tradeCardHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, {
      note: tradeNote, trades: [trade], hide: true,
    })), {});
    const tradeCardText = textOf(tradeCardHtml);
    assert.match(tradeCardText, /以 •••• 元买入 •••• 股/);
    assert.doesNotMatch(tradeCardText, /1,500|100 股/);

    const tradeRowHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteRow, {
      note: tradeNote, trades: [trade], hide: true,
    })), {});
    assert.match(tradeRowHtml, /title="[^"]*买入 贵州茅台 •••• 股 @ ••••/);
    assert.ok(!tradeRowHtml.includes("1,500") && !tradeRowHtml.includes("100 股"), "隐私模式 tooltip 也不暴露价格 / 股数");
  });
});

test("Markdown：note-asset 图片 / 附件链接放行，远程图片不加载，危险协议被拒，排版使用 note-prose", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteMarkdown, noteUrlTransform } = await r.load("/src/verticals/finance/reviewNotes/NoteMarkdown.tsx");
    const noteAssets = await r.load("/src/verticals/finance/lib/noteAssets.ts");
    const imgUrl = noteAssets.noteAssetUrl(MD_IMG_ID);
    const fileUrl = noteAssets.noteAssetUrl(FILE_ID, { download: true });
    const content = [
      `![盘面](note-asset:${MD_IMG_ID})`,
      `[交割单](note-asset:${FILE_ID})`,
      "[外链](https://example.com/x)",
      "[站内](/stock/600519)",
      "[坏链接](javascript:alert(1))",
      "![远程](https://tracker.example/p.gif?d=600519)",
    ].join("\n\n");
    const html = r.html(() => createElement(MemoryRouter, null, createElement(NoteMarkdown, { content })), {});
    const text = textOf(html);

    assert.match(html, /class="[^"]*note-prose[^"]*text-foreground/);
    assert.ok(html.includes(`src="${imgUrl}"`), `note-asset 图片必须映射为 noteAssetUrl，实际：${html}`);
    assert.match(html, /alt="盘面"/);
    assert.ok(html.includes(fileUrl.replace(/&/g, "&amp;")), "note-asset 链接使用 download=true 地址");
    assert.match(html, /href="https:\/\/example\.com\/x"[^>]*target="_blank"[^>]*rel="noreferrer noopener"|href="https:\/\/example\.com\/x"[^>]*rel="noreferrer noopener"[^>]*target="_blank"/);
    assert.match(html, /<a[^>]*href="\/stock\/600519"/);
    assert.match(text, /外链/);
    assert.match(text, /站内/);
    assert.match(text, /坏链接/);
    assert.doesNotMatch(html, /javascript:/i, "危险协议不得出现在 href 中");
    assert.doesNotMatch(html, /tracker\.example/, "远程图片不发请求、不出现地址");
    assert.match(text, /\[图片未加载：远程\]/);

    // 传入紧凑类名时只追加，不破坏 note-prose
    const compactHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteMarkdown, { content: "预览正文", className: "note-prose-compact" })), {});
    assert.match(compactHtml, /class="[^"]*note-prose[^"]*note-prose-compact/);

    // urlTransform 纯函数：只放行 http(s)、站内 /、note-asset:
    assert.equal(noteUrlTransform(`note-asset:${MD_IMG_ID}`), `note-asset:${MD_IMG_ID}`);
    assert.equal(noteUrlTransform("javascript:alert(1)"), "");
    assert.equal(noteUrlTransform("//evil.example/x"), "");
    assert.equal(noteUrlTransform("data:text/html,hi"), "");
    assert.equal(noteUrlTransform("https://example.com"), "https://example.com");
    assert.equal(noteUrlTransform("/stock/600519"), "/stock/600519");
  });
});

test("空状态与筛选：无笔记 CTA、无匹配 CTA、楼层号稳定、自动标签说明", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");
    const render = (props: Record<string, unknown>) => r.html(
      () => createElement(MemoryRouter, null, createElement(ReviewNotesView, props)), {},
    );

    const emptyHtml = render({ notes: [] });
    const emptyText = textOf(emptyHtml);
    assert.match(emptyText, /还没有复盘笔记/);
    assert.match(emptyText, /写第一条复盘笔记/);
    assert.match(emptyText, /共 0 条复盘笔记/);
    assert.match(emptyText, /写复盘笔记/);
    assert.match(emptyText, /刷新/);
    assert.match(emptyText, /写到股票名称或代码会自动成为标签/);

    const n1 = makeNote({ id: "n1", title: "第一篇", content: "紫金矿业", ts: 1000, refs: [], pinned: false });
    const n2 = makeNote({ id: "n2", title: "第二篇", content: "", ts: 2000, refs: [], pinned: false, reviewDate: "2026-01-02" });
    const n3 = makeNote({ id: "n3", title: "第三篇", content: "腾讯控股", ts: 3000, refs: [], pinned: true });
    const nonReview = makeNote({ id: "x1", title: "今日要点记录", category: "highlight", kind: "今日要点" });

    const filteredText = textOf(render({ notes: [n1, n2, n3, nonReview], stockDirectory: STOCK_DIRECTORY, q: "不存在的关键词" }));
    assert.match(filteredText, /没有符合条件的笔记/);
    assert.match(filteredText, /清除筛选/);
    assert.match(filteredText, /共 3 条复盘笔记 · 已筛选 0 条/);

    const listHtml = render({ notes: [n1, n2, n3, nonReview], stockDirectory: STOCK_DIRECTORY, selectedTags: ["601899"] });
    const listText = textOf(listHtml);
    assert.doesNotMatch(listText, /今日要点记录/, "只展示复盘类笔记");
    assert.match(listText, /共 3 条复盘笔记 · 已筛选 1 条/);
    assert.match(listText, /第一篇/);
    assert.doesNotMatch(listText, /第三篇/);
    assert.match(listHtml, /aria-label="搜索复盘笔记"/);
    assert.match(listHtml, /aria-label="排序"/);
    assert.match(listHtml, /aria-label="显示密度"/);

    // 置顶永远在前；楼层号按创建时间升序且不随筛选改变
    const allText = textOf(render({ notes: [n1, n2, n3, nonReview], stockDirectory: STOCK_DIRECTORY, sort: "new" }));
    assert.ok(allText.indexOf("第三篇") < allText.indexOf("第二篇"), "最新排序");
    assert.ok(allText.indexOf("第三篇") < allText.indexOf("第一篇"), "置顶在前");
    assert.match(allText, /#001/);
    assert.match(allText, /#003/);
  });
});

test("纯函数：筛选 / 自动标签计数 / 楼层号 / 排序 / URL 预填 / 旧地址跳转 / 字数与阅读时长", () => {
  const n1 = makeNote({ id: "n1", title: "紫金矿业复盘", content: "", ts: 1000, tags: ["a", "b"], refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }], reviewDate: "2026-01-01", pinned: false });
  const n2 = makeNote({ id: "n2", title: "腾讯控股复盘", content: "00700.HK", ts: 2000, tags: ["b"], refs: [], reviewDate: "2026-01-02", pinned: false });
  const n3 = makeNote({ id: "n3", title: "无股票", content: "", ts: 1000, tags: [], refs: [], reviewDate: "", pinned: false });
  const nonReview = makeNote({ id: "x", title: "不是复盘", ts: 500, category: "highlight", kind: "今日要点" });

  // 楼层号：按 ts 升序，同时间按 id；筛选后编号不变
  const floors = floorNumbers([n3, n2, n1, nonReview]);
  assert.equal(floors.get("n1"), "#001");
  assert.equal(floors.get("n3"), "#002");
  assert.equal(floors.get("n2"), "#003");
  assert.ok(!floors.has("x"));
  const kept = filterReviewNotes([n1, n2, n3, nonReview], { q: "紫金矿业", stockDirectory: STOCK_DIRECTORY });
  assert.equal(kept.length, 1);
  assert.equal(floors.get(kept[0]!.id), "#001", "筛选后仍使用全部复盘笔记的楼层号");

  // 自动股票标签计数：旧手动标签不计入
  const counts = tagCounts([n1, n2, n3, nonReview], STOCK_DIRECTORY);
  assert.deepEqual(counts.map((c) => c.symbol), ["601899", "00700.HK", "600519"]);
  assert.equal(counts[0]!.label, "紫金矿业");
  assert.equal(counts[0]!.tag, "601899");
  assert.equal(counts[0]!.count, 1);
  assert.ok(counts.every((c) => c.label !== "a" && c.label !== "b"));

  // 过滤：股票标签 AND；旧手动标签兼容
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { stockDirectory: STOCK_DIRECTORY, tags: ["601899", "600519"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { stockDirectory: STOCK_DIRECTORY, tags: ["腾讯控股"] }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { stockDirectory: STOCK_DIRECTORY, tags: ["a", "b"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { stockDirectory: STOCK_DIRECTORY, tags: ["a", "z"] }), []);

  // 关键词：标题 / 正文 / 自动股票名称与代码 / 复盘日 / 大小写不敏感
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "紫金矿业", stockDirectory: STOCK_DIRECTORY }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "601899", stockDirectory: STOCK_DIRECTORY }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "600519", stockDirectory: STOCK_DIRECTORY }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "腾讯", stockDirectory: STOCK_DIRECTORY }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "00700.hk", stockDirectory: STOCK_DIRECTORY }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "2026-01-02" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "无股票" }).map((n) => n.id), ["n3"]);
  assert.equal(filterReviewNotes([n1, n2, n3, nonReview], {}).length, 3);

  // 排序：置顶永远在前
  const pinned = { ...n1, id: "np", pinned: true };
  assert.deepEqual(sortReviewNotes([n1, n2, n3, pinned], "new").map((n) => n.id), ["np", "n2", "n1", "n3"]);
  assert.deepEqual(sortReviewNotes([n1, n2, n3, pinned], "old").map((n) => n.id), ["np", "n1", "n3", "n2"]);
  const sortedOld = sortReviewNotes([n1, n2, n3], "old").map((n) => n.id);
  assert.deepEqual(sortedOld, ["n1", "n3", "n2"]);

  // URL 预填：股票不再生成引用，只预填交易引用；旧地址同时保留 name
  assert.deepEqual(refsFromQuery(["sh600519", "00700"], ["t1", "t1"]), [{ type: "trade", trade_id: "t1" }]);
  assert.equal(
    legacyReviewNoteTarget("?new=1&date=2026-01-02&stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0&trade=t1&q=abc&tag=大盘"),
    "/review-notes/new?date=2026-01-02&stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0&trade=t1",
  );
  assert.equal(legacyReviewNoteTarget("?new=1"), "/review-notes/new");
  assert.equal(legacyReviewNoteTarget("?note=n1&q=abc"), "/review-notes/n1");
  assert.equal(legacyReviewNoteTarget("?note=n%2F2"), "/review-notes/n%2F2");
  assert.equal(legacyReviewNoteTarget("?note="), null);
  assert.equal(legacyReviewNoteTarget("?q=abc&tag=大盘"), null);
  assert.equal(legacyReviewNoteTarget(""), null);
  assert.equal(reviewNotePath("n1"), "/review-notes/n1");
  assert.equal(reviewNotePath("a/b"), "/review-notes/a%2Fb");
  assert.equal(reviewNoteEditPath("n1"), "/review-notes/n1/edit");

  // 字数与阅读时长
  assert.equal(noteReadingMinutes(""), 0);
  assert.equal(noteCharCount("## 标题\n\n**正文** `code`"), [..."标题正文code"].length);
  assert.equal(noteReadingMinutes("短复盘"), 1);
  assert.ok(noteReadingMinutes("复盘内容。".repeat(200)) >= 2);
});

test("分享图弹窗：自动股票标签文字版与隐私遮罩", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ShareImageDialog } = await r.load("/src/verticals/finance/reviewNotes/ShareImageDialog.tsx");

    const note = makeNote({
      content: "今日复盘：紫金矿业成本 1500 元，持有 100 股。",
      refs: [{ type: "trade", trade_id: "t1" }, { type: "trade", trade_id: "t-missing" }],
      tags: [],
    });
    const stockTags = noteStockTags(note, STOCK_DIRECTORY);
    const shareHtml = r.html(() => createElement(MemoryRouter, null, createElement(ShareImageDialog, {
      note, floor: "#001", hide: true, stockTags, onClose: () => {},
    })), {});
    const shareText = textOf(shareHtml);
    assert.match(shareHtml, /role="dialog"[^>]*aria-label="分享复盘笔记图"|aria-label="分享复盘笔记图"[^>]*role="dialog"/);
    assert.match(shareText, /下载 PNG/);
    assert.match(shareText, /复制图片/);
    assert.match(shareText, /复制文字版/);
    assert.match(shareText, /竖版/);
    assert.match(shareText, /长图/);
    assert.match(shareText, /【复盘笔记】/);
    assert.match(shareText, /••••/);
    assert.doesNotMatch(shareText, /成本 1500/);
    assert.match(shareText, /紫金矿业/);
    assert.match(shareText, /含 2 条交易记录引用/);
    assert.doesNotMatch(shareText, /2026-01-01 买入/, "分享图不展示交易明细");
    assert.match(shareText, /仅供复盘记录，不构成投资建议/);
  });
});
