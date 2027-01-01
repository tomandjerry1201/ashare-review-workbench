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
import type { Note } from "../src/verticals/finance/lib/notes.ts";
import type { TradeRecord } from "../src/verticals/finance/lib/ledgerTrade.ts";

const IMG_ID = "a".repeat(32);
const FILE_ID = "b".repeat(32);
const MD_IMG_ID = "c".repeat(32);

const trade: TradeRecord = {
  id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-01-01",
  broker: "世纪证券", shares: 100, price: 1500, amount: 150000,
};

function makeNote(over: Partial<Note> = {}): Note {
  return {
    id: "n1",
    kind: "复盘",
    title: "2026-01-01 复盘 · 高位分歧",
    content: "今日**大盘**震荡。\n\n- 观察一\n- 观察二",
    ts: Date.parse("2026-01-01T12:00:00+08:00"),
    category: "review",
    reviewDate: "2026-01-01",
    tags: ["大盘", "情绪"],
    refs: [
      { type: "stock", symbol: "600519", name: "贵州茅台" },
      { type: "stock", symbol: "300308", name: "中际旭创" },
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

test("笔记卡片（完整模式）：标题 / 正文 / 标签 / 楼层号 / 引用与附件摘要 / 阅读与编辑链接 / 操作", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const note = makeNote();
    const html = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note, floor: "#001", trades: [trade] })), {});
    const text = textOf(html);

    assert.match(text, /2026-01-01 复盘 · 高位分歧/);
    assert.match(text, /今日 大盘 震荡/);
    assert.ok(/<strong>大盘<\/strong>/.test(html), "**大盘** 应渲染成 <strong>");
    assert.match(html, /class="[^"]*note-prose[^"]*note-prose-compact/);
    assert.match(text, /#001/);
    assert.match(text, /复盘日 2026-01-01/);
    assert.match(text, /编辑于 2026-01-01 15:30/);
    assert.match(text, /置顶/);
    assert.match(text, /#大盘/);
    assert.match(text, /#情绪/);
    assert.match(text, /阅读全文/);

    // 标题 / 阅读全文 / 编辑 / 操作链接
    assert.match(html, /href="\/review-notes\/n1"/);
    assert.match(html, /href="\/review-notes\/n1\/edit"/);
    assert.match(html, /aria-label="阅读"/);
    assert.match(html, /aria-label="编辑"/);
    assert.match(html, /aria-label="生成分享图"/);
    assert.match(html, /aria-label="复制 Markdown"/);
    assert.match(html, /aria-label="取消置顶"/);
    assert.match(html, /aria-label="删除"/);
    assert.match(html, /title="阅读"/);
    assert.match(html, /title="编辑"/);
    assert.match(html, /title="删除"/);

    // 引用摘要：最多 2 个股票 chip、交易计数与缺失提示；不暴露缺失交易编号
    assert.match(html, /href="\/stock\/600519"/);
    assert.match(html, /href="\/stock\/300308"/);
    assert.match(text, /贵州茅台 600519/);
    assert.match(text, /中际旭创 300308/);
    assert.match(text, /交易引用 2/);
    assert.match(text, /1 条交易记录已删除/);
    assert.doesNotMatch(text, /t-missing/);

    // 附件在列表里只显示轻量摘要，不铺图片 / 文件明细
    assert.match(text, /附件 2 个/);
    assert.ok(!html.includes("<img"), "列表卡片不渲染附件图片");
    assert.doesNotMatch(text, /盘面截图\.png/);
    assert.doesNotMatch(text, /交割单\.pdf/);

    assertNoNestedInteractive(html);
  });
});

test("引用摘要：超过 2 个股票显示 +N；精简模式折叠时只保留标题 + 标签，可展开正文", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");

    const manyStocks = makeNote({
      id: "n-many",
      refs: [
        { type: "stock", symbol: "600519", name: "贵州茅台" },
        { type: "stock", symbol: "300308", name: "中际旭创" },
        { type: "stock", symbol: "000001", name: "平安银行" },
        { type: "stock", symbol: "600036", name: "招商银行" },
      ],
      attachments: [],
      layout: "full",
    });
    const manyText = textOf(r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note: manyStocks, floor: "#002" })), {}));
    assert.match(manyText, /贵州茅台 600519/);
    assert.match(manyText, /中际旭创 300308/);
    assert.doesNotMatch(manyText, /平安银行 000001/, "最多只显示 2 个股票 chip");
    assert.match(manyText, /\+2/);

    const compactNote = makeNote({ layout: "compact" });
    const cardHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note: compactNote, floor: "#001", trades: [trade] })), {});
    const cardText = textOf(cardHtml);
    assert.match(cardText, /2026-01-01 复盘 · 高位分歧/);
    assert.match(cardText, /#大盘/);
    assert.match(cardText, /展开正文/);
    assert.match(cardHtml, /aria-expanded="false"/);
    assert.doesNotMatch(cardText, /今日 大盘 震荡/, "compact 卡片默认不显示正文");
    assert.doesNotMatch(cardText, /贵州茅台 600519/, "compact 卡片默认只展示标题 + 标签");
    assert.doesNotMatch(cardText, /附件 2 个/);
    assert.doesNotMatch(cardText, /阅读全文/);
    assert.match(cardHtml, /href="\/review-notes\/n1"/, "折叠时标题仍可点进阅读页");

    // 空正文的精简卡片：不显示「展开正文」（没有可展开的内容）
    const emptyCompact = makeNote({ layout: "compact", content: "" });
    const emptyCompactHtml = r.html(
      () => createElement(MemoryRouter, null, createElement(NoteCard, { note: emptyCompact, floor: "#003" })),
      {},
    );
    const emptyCompactText = textOf(emptyCompactHtml);
    assert.match(emptyCompactText, /2026-01-01 复盘 · 高位分歧/);
    assert.match(emptyCompactText, /#大盘/);
    assert.doesNotMatch(emptyCompactText, /展开正文/);
    assert.doesNotMatch(emptyCompactText, /收起正文/);
    assert.doesNotMatch(emptyCompactHtml, /aria-expanded=/);

    const fullNote = makeNote({ layout: "full" });
    const viewHtml = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [fullNote], trades: [trade], density: "compact",
    })), {});
    const viewText = textOf(viewHtml);
    assert.match(viewText, /展开正文/);
    assert.match(viewText, /#大盘/);
    assert.doesNotMatch(viewText, /今日 大盘 震荡/, "全局精简不显示正文");
    assertNoNestedInteractive(viewHtml);
  });
});

test("隐私模式：标题 / 正文金额与股数遮成 ••••，卡片不渲染图片并提示图片已隐藏", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const note = makeNote({
      content: "今日复盘：成本 1500 元，持有 100 股，现价 1700，盈亏比例 +13.3%。",
      title: "复盘：成本 1500 元",
      refs: [],
      tags: [],
      attachments: [{ id: IMG_ID, name: "持仓截图.png", kind: "image", size: 1024 }],
    });
    const html = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note, floor: "#001", hide: true })), {});
    const text = textOf(html);
    assert.match(text, /••••/);
    assert.doesNotMatch(text, /成本 1500/);
    assert.doesNotMatch(text, /100 股/);
    assert.match(text, /复盘：成本 •••• 元/);
    assert.match(text, /成本 •••• 元/);
    assert.match(text, /持有 •••• 股/);
    assert.match(text, /现价 1700/, "公开现价不遮");
    assert.match(text, /\+13\.3%/, "百分比不遮");
    assert.match(text, /附件 1 个/);
    assert.match(text, /图片已隐藏/);
    assert.ok(!html.includes("<img"), "列表卡片本就不渲染附件图片");
    assert.ok(!html.includes(IMG_ID), "隐私模式不输出图片地址");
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

test("空状态与筛选：无笔记 CTA、无匹配 CTA、标签与关键词筛选、楼层号稳定、统计文案", async () => {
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

    const n1 = makeNote({ id: "n1", title: "第一篇", ts: 1000, tags: ["大盘"], refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }], pinned: false });
    const n2 = makeNote({ id: "n2", title: "第二篇", ts: 2000, tags: ["情绪"], refs: [], pinned: false, reviewDate: "2026-01-02" });
    const n3 = makeNote({ id: "n3", title: "第三篇", ts: 3000, tags: ["大盘", "情绪"], refs: [{ type: "stock", symbol: "AAPL", name: "Apple" }], pinned: true });
    const nonReview = makeNote({ id: "x1", title: "今日要点记录", category: "highlight", kind: "今日要点" });

    const filteredText = textOf(render({ notes: [n1, n2, n3, nonReview], q: "不存在的关键词" }));
    assert.match(filteredText, /没有符合条件的笔记/);
    assert.match(filteredText, /清除筛选/);
    assert.match(filteredText, /共 3 条复盘笔记 · 已筛选 0 条/);

    const listHtml = render({ notes: [n1, n2, n3, nonReview], selectedTags: ["大盘"] });
    const listText = textOf(listHtml);
    assert.doesNotMatch(listText, /今日要点记录/, "只展示复盘类笔记");
    assert.match(listText, /共 3 条复盘笔记 · 已筛选 2 条/);
    assert.match(listText, /第一篇/);
    assert.match(listText, /第三篇/);
    assert.doesNotMatch(listText, /第二篇/);
    assert.match(listHtml, /aria-pressed="true"[^>]*>#大盘/);
    assert.match(listHtml, /aria-label="搜索复盘笔记"/);
    assert.match(listHtml, /aria-label="排序"/);
    assert.match(listHtml, /aria-label="显示密度"/);

    // 置顶永远在前；楼层号按创建时间升序且不随筛选改变
    const allText = textOf(render({ notes: [n1, n2, n3, nonReview], sort: "new" }));
    assert.ok(allText.indexOf("第三篇") < allText.indexOf("第二篇"), "最新排序");
    assert.ok(allText.indexOf("第三篇") < allText.indexOf("第一篇"), "置顶在前");
    assert.match(allText, /#001/);
    assert.match(allText, /#003/);
  });
});

test("纯函数：筛选 / 标签计数 / 楼层号 / 排序 / URL 预填 / 旧地址跳转 / 字数与阅读时长", () => {
  const n1 = makeNote({ id: "n1", title: "茅台复盘", ts: 1000, tags: ["a", "b"], refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }], reviewDate: "2026-01-01", pinned: false });
  const n2 = makeNote({ id: "n2", title: "APPLE 复盘", ts: 2000, tags: ["b"], refs: [{ type: "stock", symbol: "AAPL", name: "Apple" }], reviewDate: "2026-01-02", pinned: false });
  const n3 = makeNote({ id: "n3", title: "无标签", ts: 1000, tags: [], refs: [], reviewDate: "", pinned: false });
  const nonReview = makeNote({ id: "x", title: "不是复盘", ts: 500, category: "highlight", kind: "今日要点" });

  // 楼层号：按 ts 升序，同时间按 id；筛选后编号不变
  const floors = floorNumbers([n3, n2, n1, nonReview]);
  assert.equal(floors.get("n1"), "#001");
  assert.equal(floors.get("n3"), "#002");
  assert.equal(floors.get("n2"), "#003");
  assert.ok(!floors.has("x"));
  const kept = filterReviewNotes([n1, n2, n3, nonReview], { q: "茅台" });
  assert.equal(kept.length, 1);
  assert.equal(floors.get(kept[0]!.id), "#001", "筛选后仍使用全部复盘笔记的楼层号");

  // 标签计数与 AND 筛选
  const counts = tagCounts([n1, n2, n3, nonReview]);
  assert.deepEqual(counts, [{ tag: "b", count: 2 }, { tag: "a", count: 1 }]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { tags: ["a", "b"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { tags: ["a", "z"] }), []);

  // 关键词：标签 / 股票名 / 代码 / 复盘日 / 大小写不敏感
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "茅台" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "600519" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "apple" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "aapl" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "2026-01-02" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes([n1, n2, n3], { q: "无标签" }).map((n) => n.id), ["n3"]);
  assert.equal(filterReviewNotes([n1, n2, n3, nonReview], {}).length, 3);

  // 排序：置顶永远在前
  const pinned = { ...n1, id: "np", pinned: true };
  assert.deepEqual(sortReviewNotes([n1, n2, n3, pinned], "new").map((n) => n.id), ["np", "n2", "n1", "n3"]);
  assert.deepEqual(sortReviewNotes([n1, n2, n3, pinned], "old").map((n) => n.id), ["np", "n1", "n3", "n2"]);
  const sortedOld = sortReviewNotes([n1, n2, n3], "old").map((n) => n.id);
  assert.deepEqual(sortedOld, ["n1", "n3", "n2"]);

  // URL 预填：stock 规范、trade 只存 id
  assert.deepEqual(refsFromQuery(["sh600519", "00700"], ["t1", "t1"]), [
    { type: "stock", symbol: "600519" },
    { type: "stock", symbol: "00700.HK" },
    { type: "trade", trade_id: "t1" },
  ]);

  // 旧地址兼容：?new=1 保留预填参数（不带 q/tag）；?note=<id> 跳阅读页
  assert.equal(
    legacyReviewNoteTarget("?new=1&date=2026-01-02&stock=600519&stock=sh600519&trade=t1&q=abc&tag=大盘"),
    "/review-notes/new?date=2026-01-02&stock=600519&stock=sh600519&trade=t1",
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

test("分享图弹窗：控件、文字版与隐私遮罩", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ShareImageDialog } = await r.load("/src/verticals/finance/reviewNotes/ShareImageDialog.tsx");

    const note = makeNote({
      content: "今日复盘：成本 1500 元，持有 100 股。",
      refs: [{ type: "trade", trade_id: "t1" }, { type: "trade", trade_id: "t-missing" }],
    });
    const shareHtml = r.html(() => createElement(MemoryRouter, null, createElement(ShareImageDialog, {
      note, floor: "#001", hide: true, onClose: () => {},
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
    assert.match(shareText, /含 2 条交易记录引用/);
    assert.doesNotMatch(shareText, /2026-01-01 买入/, "分享图不展示交易明细");
    assert.match(shareText, /仅供复盘记录，不构成投资建议/);
  });
});
