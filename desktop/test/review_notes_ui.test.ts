// 复盘笔记界面测试：用 vite SSR 真正渲染组件，断言用户看得到什么。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import {
  filterReviewNotes,
  floorNumbers,
  refsFromQuery,
  sortReviewNotes,
  tagCounts,
} from "../src/verticals/finance/reviewNotes/filter.ts";
import type { Note } from "../src/verticals/finance/lib/notes.ts";
import type { TradeRecord } from "../src/verticals/finance/lib/ledgerTrade.ts";

const IMG_ID = "a".repeat(32);
const FILE_ID = "b".repeat(32);
const MD_IMG_ID = "c".repeat(32);
const IMG2_ID = "d".repeat(32);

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

test("笔记卡片（完整模式）：标题 / 正文 / 标签 / 楼层号 / 引用链接 / 缺失交易提示 / 附件", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const noteAssets = await r.load("/src/verticals/finance/lib/noteAssets.ts");
    const imgUrl = noteAssets.noteAssetUrl(IMG_ID);
    const fileUrl = noteAssets.noteAssetUrl(FILE_ID, { download: true });
    const note = makeNote();
    const html = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note, floor: "#001", trades: [trade] })), {});
    const text = textOf(html);

    assert.match(text, /2026-01-01 复盘 · 高位分歧/);
    assert.match(text, /今日 大盘 震荡/);
    assert.ok(/<strong>大盘<\/strong>/.test(html), "**大盘** 应渲染成 <strong>");
    assert.match(text, /#001/);
    assert.match(text, /复盘日 2026-01-01/);
    assert.match(text, /编辑于 2026-01-01 15:30/);
    assert.match(text, /置顶/);
    assert.match(text, /#大盘/);
    assert.match(text, /#情绪/);

    // 引用：股票 / 交易链接与缺失交易提示
    assert.match(html, /href="\/stock\/600519"/);
    assert.match(html, /href="\/stock\/300308"/);
    assert.match(text, /贵州茅台 600519/);
    assert.match(html, /href="\/trade\/t1"/);
    assert.match(text, /2026-01-01 买入 贵州茅台/);
    assert.match(text, /交易记录已删除/);
    assert.doesNotMatch(text, /t-missing/);

    // 附件：图片网格 + 文件卡片（含 download=1 下载链接）
    assert.ok(html.includes("<img"), "图片附件应渲染为图片");
    assert.ok(html.includes(`src="${imgUrl}"`), `图片使用 noteAssetUrl，实际：${html}`);
    assert.match(text, /交割单\.pdf/);
    assert.match(text, /4\.0 KB/);
    assert.match(text, /下载/);
    assert.ok(html.includes(fileUrl.replace(/&/g, "&amp;")), "文件下载链接应带 download=1");
  });
});

test("附件区去重：正文已内嵌的图片不重复渲染缩略图；未引用图片和文件附件保留；隐私模式同样过滤", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const noteAssets = await r.load("/src/verticals/finance/lib/noteAssets.ts");
    const imgUrl = noteAssets.noteAssetUrl(IMG_ID);
    const img2Url = noteAssets.noteAssetUrl(IMG2_ID);
    const fileUrl = noteAssets.noteAssetUrl(FILE_ID, { download: true });
    const render = (note: Note, hide = false) => r.html(
      () => createElement(MemoryRouter, null, createElement(NoteCard, { note, floor: "#001", hide })), {},
    );

    // 1) 只嵌入了 IMG_ID：正文渲染一次内嵌图，附件区不再出现同一张图的缩略图；文件附件仍保留
    const embeddedOnly = makeNote({
      content: `![盘面](note-asset:${IMG_ID})`,
      refs: [], tags: [],
      attachments: [
        { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048 },
        { id: FILE_ID, name: "交割单.pdf", kind: "file", size: 4096 },
      ],
    });
    const html1 = render(embeddedOnly);
    assert.equal((html1.match(new RegExp(`src="${imgUrl}"`, "g")) ?? []).length, 1, "同一张内嵌图只渲染一次");
    assert.ok(html1.includes('alt="盘面"'), "正文内嵌图片正常显示");
    assert.ok(!html1.includes(`<a href="${imgUrl}"`), "附件区不再为已内嵌图片渲染缩略图链接");
    assert.match(textOf(html1), /交割单\.pdf/);
    assert.ok(html1.includes(fileUrl.replace(/&/g, "&amp;")), "文件附件下载链接保留");

    // 2) 未在正文引用的 IMG2 仍显示在附件区；正文内嵌图也正常
    const mixed = makeNote({
      content: `![盘面](note-asset:${IMG_ID})`,
      refs: [], tags: [],
      attachments: [
        { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048 },
        { id: IMG2_ID, name: "持仓截图.png", kind: "image", size: 1024 },
      ],
    });
    const html2 = render(mixed);
    assert.equal((html2.match(new RegExp(`src="${imgUrl}"`, "g")) ?? []).length, 1, "内嵌图不重复");
    assert.equal((html2.match(new RegExp(`src="${img2Url}"`, "g")) ?? []).length, 1, "未引用图片显示缩略图");
    assert.ok(html2.includes(`<a href="${img2Url}"`), "未引用图片在附件区有链接");
    assert.ok(html2.includes('alt="持仓截图.png"'), "未引用图片缩略图使用附件名");

    // 3) 所有图片都已内嵌且没有文件：附件区整块不渲染
    const allEmbedded = makeNote({
      content: `![盘面](note-asset:${IMG_ID})\n![持仓](note-asset:${IMG2_ID})`,
      refs: [], tags: [],
      attachments: [
        { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048 },
        { id: IMG2_ID, name: "持仓截图.png", kind: "image", size: 1024 },
      ],
    });
    const html3 = render(allEmbedded);
    assert.ok(!html3.includes(`<a href="${imgUrl}"`));
    assert.ok(!html3.includes(`<a href="${img2Url}"`));
    assert.equal((html3.match(/<img/g) ?? []).length, 2, "只剩正文内嵌的两张图");

    // 4) 隐私模式：正文内嵌图变隐藏说明；附件区说明只统计未引用的图片（1 个），不重复提醒已内嵌那张
    const htmlHide = render(mixed, true);
    assert.ok(!htmlHide.includes("<img"), "隐私模式不渲染任何图片");
    const textHide = textOf(htmlHide);
    assert.match(textHide, /\[图片已隐藏：盘面\]/);
    assert.match(textHide, /隐私模式下不显示图片附件（共 1 个）/);
    assert.doesNotMatch(textHide, /共 2 个/);

    // 全部已内嵌时隐私模式只在正文显示隐藏说明，附件区不再出现图片附件提示
    const textHideAll = textOf(render(allEmbedded, true));
    assert.match(textHideAll, /\[图片已隐藏：盘面\]/);
    assert.match(textHideAll, /\[图片已隐藏：持仓\]/);
    assert.doesNotMatch(textHideAll, /隐私模式下不显示图片附件/);
  });
});

test("精简模式：全局精简或卡片 layout:compact 默认只显示标题 + 标签，但可展开正文", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");

    const compactNote = makeNote({ layout: "compact" });
    const cardHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note: compactNote, floor: "#001", trades: [trade] })), {});
    const cardText = textOf(cardHtml);
    assert.match(cardText, /2026-01-01 复盘 · 高位分歧/);
    assert.match(cardText, /#大盘/);
    assert.match(cardText, /展开正文/);
    assert.doesNotMatch(cardText, /今日 大盘 震荡/, "compact 卡片默认不显示正文");
    assert.doesNotMatch(cardText, /贵州茅台 600519/, "compact 卡片默认只展示标题 + 标签");

    const fullNote = makeNote({ layout: "full" });
    const viewHtml = r.html(() => createElement(MemoryRouter, null, createElement(ReviewNotesView, {
      notes: [fullNote], trades: [trade], density: "compact",
    })), {});
    const viewText = textOf(viewHtml);
    assert.match(viewText, /展开正文/);
    assert.match(viewText, /#大盘/);
    assert.doesNotMatch(viewText, /今日 大盘 震荡/, "全局精简不显示正文");
  });
});

test("隐私模式：正文金额 / 股数遮成 ••••，图片附件不显示并给出说明", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const note = makeNote({
      content: "今日复盘：成本 1500 元，持有 100 股，现价 1700，盈亏比例 +13.3%。",
      title: "复盘：成本 1500 元",
      refs: [],
      tags: [],
    });
    const html = r.html(() => createElement(MemoryRouter, null, createElement(NoteCard, { note, floor: "#001", hide: true })), {});
    const text = textOf(html);
    assert.match(text, /••••/);
    assert.doesNotMatch(text, /成本 1500/);
    assert.doesNotMatch(text, /100 股/);
    assert.match(text, /成本 •••• 元/);
    assert.match(text, /持有 •••• 股/);
    assert.match(text, /现价 1700/, "公开现价不遮");
    assert.match(text, /\+13\.3%/, "百分比不遮");
    assert.ok(!html.includes("<img"), "隐私模式不渲染附件图片");
    assert.ok(!html.includes(IMG_ID), "隐私模式不输出图片地址");
    assert.match(text, /隐私模式下不显示图片附件/);
  });
});

test("Markdown：note-asset 图片 / 附件链接放行，远程图片不加载，危险协议被拒", async () => {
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

    // urlTransform 纯函数：只放行 http(s)、站内 /、note-asset:
    assert.equal(noteUrlTransform(`note-asset:${MD_IMG_ID}`), `note-asset:${MD_IMG_ID}`);
    assert.equal(noteUrlTransform("javascript:alert(1)"), "");
    assert.equal(noteUrlTransform("//evil.example/x"), "");
    assert.equal(noteUrlTransform("data:text/html,hi"), "");
    assert.equal(noteUrlTransform("https://example.com"), "https://example.com");
    assert.equal(noteUrlTransform("/stock/600519"), "/stock/600519");
  });
});

test("空状态与筛选：无笔记 CTA、无匹配 CTA、标签与关键词筛选、楼层号稳定", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ReviewNotesView } = await r.load("/src/verticals/finance/reviewNotes/ReviewNotesView.tsx");
    const render = (props: Record<string, unknown>) => r.html(
      () => createElement(MemoryRouter, null, createElement(ReviewNotesView, props)), {},
    );

    const emptyText = textOf(render({ notes: [] }));
    assert.match(emptyText, /还没有复盘笔记/);
    assert.match(emptyText, /写第一条复盘笔记/);
    assert.match(emptyText, /共 0 条复盘笔记/);

    const n1 = makeNote({ id: "n1", title: "第一篇", ts: 1000, tags: ["大盘"], refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }], pinned: false });
    const n2 = makeNote({ id: "n2", title: "第二篇", ts: 2000, tags: ["情绪"], refs: [], pinned: false, reviewDate: "2026-01-02" });
    const n3 = makeNote({ id: "n3", title: "第三篇", ts: 3000, tags: ["大盘", "情绪"], refs: [{ type: "stock", symbol: "AAPL", name: "Apple" }], pinned: true });
    const nonReview = makeNote({ id: "x1", title: "今日要点记录", category: "highlight", kind: "今日要点" });

    const filteredText = textOf(render({ notes: [n1, n2, n3, nonReview], q: "不存在的关键词" }));
    assert.match(filteredText, /没有符合条件的笔记/);
    assert.match(filteredText, /清除筛选/);

    const listHtml = render({ notes: [n1, n2, n3, nonReview], selectedTags: ["大盘"] });
    const listText = textOf(listHtml);
    assert.doesNotMatch(listText, /今日要点记录/, "只展示复盘类笔记");
    assert.match(listText, /共 3 条复盘笔记，当前显示 2 条/);
    assert.match(listText, /第一篇/);
    assert.match(listText, /第三篇/);
    assert.doesNotMatch(listText, /第二篇/);

    // 置顶永远在前；楼层号按创建时间升序且不随筛选改变
    const allText = textOf(render({ notes: [n1, n2, n3, nonReview], sort: "new" }));
    assert.ok(allText.indexOf("第三篇") < allText.indexOf("第二篇"), "最新排序");
    assert.ok(allText.indexOf("第三篇") < allText.indexOf("第一篇"), "置顶在前");
    assert.match(allText, /#001/);
    assert.match(allText, /#003/);
  });
});

test("纯函数：筛选 / 标签计数 / 楼层号 / 排序 / URL 预填", () => {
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
});

test("分享图弹窗与编辑弹窗首屏：控件、文字版与隐私遮罩", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { ShareImageDialog } = await r.load("/src/verticals/finance/reviewNotes/ShareImageDialog.tsx");
    const { NoteEditor } = await r.load("/src/verticals/finance/reviewNotes/NoteEditor.tsx");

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

    const editorHtml = r.html(() => createElement(MemoryRouter, null, createElement(NoteEditor, {
      note, tagSuggestions: ["大盘", "情绪", "新标签"], initialDate: "2026-01-03",
    })), {});
    const editorText = textOf(editorHtml);
    assert.match(editorHtml, /role="dialog"/);
    assert.match(editorHtml, /aria-modal="true"/);
    assert.match(editorText, /编辑复盘笔记/);
    assert.match(editorText, /标题/);
    assert.match(editorText, /复盘日/);
    assert.match(editorText, /标签/);
    assert.match(editorText, /引用股票 \/ 交易/);
    assert.match(editorText, /上传图片/);
    assert.match(editorText, /上传文件/);
    assert.match(editorText, /置顶/);
    assert.match(editorText, /仅标题\+标签/);
    assert.match(editorHtml, /aria-label="二级标题"/);
    assert.match(editorHtml, /title="二级标题"/);
    assert.match(editorHtml, /aria-label="插入图片"/);
    assert.match(editorHtml, /aria-label="插入引用"/);
    assert.match(editorText, /保存复盘笔记/);
    assert.match(editorText, /已有标签/);
    assert.match(editorText, /#大盘/);
    assert.match(editorText, /#新标签/);
    assert.match(editorText, /2\.0 KB/);
    assert.match(editorText, /交易记录/, "已有交易引用回显");
    assert.match(editorHtml, /aria-label="移除引用 t1"/);
    assert.match(editorHtml, /aria-label="粗体"/);
    assert.match(editorHtml, /title="粗体"/);
  });
});
