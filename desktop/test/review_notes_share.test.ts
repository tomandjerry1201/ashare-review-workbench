// 复盘笔记分享图（假 canvas）/ Markdown 工具栏纯函数 / 引用选择器过滤测试。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import {
  drawReviewCard,
  measureReviewCardHeight,
  markdownBlocks,
  reviewShareFilename,
  reviewShareText,
  shareStockLabels,
  shareTradeCount,
  stripInlineMarkdown,
  REVIEW_CARD_MAX_HEIGHT,
  REVIEW_CARD_MIN_HEIGHT,
  type ReviewShareCtx,
} from "../src/verticals/finance/reviewNotes/shareCard.ts";
import {
  applyMarkdownAction,
  assetMarkdown,
  insertMarkdownAtCursor,
  removeNoteAssetRefs,
  validateMarkdown,
} from "../src/verticals/finance/reviewNotes/markdownEdit.ts";
import type { Note } from "../src/verticals/finance/lib/notes.ts";

type Drawn = { text: string; x: number; y: number; size: number; w: number; align: string; color: string };

function fakeCtx() {
  const texts: Drawn[] = [];
  const fills: { x: number; y: number; w: number; h: number; color: string }[] = [];
  const sizeOf = (font: string) => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 10);
  const ctx = {
    font: "10px sans-serif",
    fillStyle: "#000" as string,
    strokeStyle: "#000",
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "top",
    measureText(t: string) {
      const s = sizeOf(this.font);
      return { width: [...t].reduce((a, ch) => a + (ch.codePointAt(0)! > 0x2e80 ? s : s * 0.56), 0) };
    },
    fillText(t: string, x: number, y: number) {
      texts.push({ text: t, x, y, size: sizeOf(this.font), w: this.measureText(t).width, align: this.textAlign, color: String(this.fillStyle) });
    },
    fillRect(x: number, y: number, w: number, h: number) {
      fills.push({ x, y, w, h, color: String(this.fillStyle) });
    },
  };
  return { ctx: ctx as unknown as ReviewShareCtx, texts, fills };
}

const NOW = Date.parse("2026-01-02T09:05:00+08:00");

function makeNote(over: Partial<Note> = {}): Note {
  return {
    id: "n1",
    kind: "复盘",
    title: "2026-01-01 复盘 · 高位分歧",
    content: [
      "## 今日概览",
      "大盘 **震荡**，创业板指走弱。",
      "",
      "- 观察一：涨停家数下降",
      "- 观察二：昨日连板晋级率回落",
      "",
      "> 明日验证：开盘竞价量能与跌停家数",
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n"),
    ts: Date.parse("2026-01-01T12:00:00+08:00"),
    category: "review",
    reviewDate: "2026-01-01",
    tags: ["大盘", "情绪", "周期"],
    refs: [
      { type: "stock", symbol: "600519", name: "贵州茅台" },
      { type: "stock", symbol: "300308", name: "中际旭创" },
      { type: "trade", trade_id: "t1" },
      { type: "trade", trade_id: "t2" },
    ],
    pinned: true,
    layout: "full",
    updatedAt: Date.parse("2026-01-01T15:30:00+08:00"),
    ...over,
  };
}

function checkBounds(texts: Drawn[], width: number, height: number) {
  const P = 88;
  for (const t of texts) {
    const left = t.align === "right" ? t.x - t.w : t.x;
    const right = t.align === "right" ? t.x : t.x + t.w;
    assert.ok(left >= P - 0.5, `文字越出左边距：${t.text} @${left}`);
    assert.ok(right <= width - P + 0.5, `文字越出右边距：${t.text} @${right}`);
    assert.ok(t.y >= 0 && t.y + t.size <= height, `文字越出画面：${t.text} @${t.y}`);
  }
}

test("分享图（竖版）：标题 / 标签全部 / 股票引用 / 交易只计数 / 页脚 / 不泄交易明细", () => {
  const { ctx, texts } = fakeCtx();
  const note = makeNote();
  const res = drawReviewCard(ctx, note, "portrait", { floor: "#001", now: NOW });
  assert.deepEqual(res, { width: 1080, height: 1440 });
  const all = texts.map((t) => t.text).join("\n");
  const flat = texts.map((t) => t.text).join("");

  assert.ok(flat.includes("复盘笔记"), "页眉含「复盘笔记」");
  assert.ok(flat.includes("Ashare Review Workbench"), "页眉 / 页脚含产品名");
  assert.ok(flat.includes("2026-01-01 复盘 · 高位分歧"), "标题画出");
  assert.ok(flat.includes("复盘日 2026-01-01"), "复盘日画出");
  assert.ok(flat.includes("#001"), "楼层画出");
  assert.ok(flat.includes("今日概览"), "Markdown 标题去掉 # 后画出");
  assert.ok(flat.includes("震荡"), "正文画出");
  assert.ok(flat.includes("观察一：涨停家数下降"), "列表去掉标记后画出");
  assert.ok(flat.includes("明日验证：开盘竞价量能与跌停家数"), "引用画出");
  assert.ok(flat.includes("const x = 1;"), "代码块保留内容");
  assert.doesNotMatch(all, /##|\*\*|```|^- /m, "Markdown 标记被去掉");

  for (const tag of ["大盘", "情绪", "周期"]) assert.ok(texts.some((t) => t.text === tag), `标签画出：${tag}`);
  assert.ok(flat.includes("贵州茅台 600519"), "股票引用名称 + 代码画出");
  assert.ok(flat.includes("中际旭创 300308"), "股票引用全部画出");
  assert.ok(flat.includes("含 2 条交易记录引用"), "交易引用只写数量");
  assert.ok(!flat.includes("t1") && !flat.includes("t2"), "交易 id 不出现在分享图");
  assert.ok(flat.includes("仅供复盘记录，不构成投资建议"), "页脚声明");
  assert.ok(flat.includes("生成时间 2026-01-02 09:05"), "页脚生成时间");

  checkBounds(texts, 1080, 1440);
  assert.ok(texts.length > 5);
});

test("分享图：长文竖版截断并提示全文，长图自动增高；最大高度封顶", () => {
  const longContent = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 段复盘内容，记录盘面结构、情绪变化与需要继续验证的要点。`).join("\n\n");
  const note = makeNote({ content: longContent, refs: [], tags: [], title: "长文复盘" });

  const p = fakeCtx();
  drawReviewCard(p.ctx, note, "portrait", { floor: "#002", now: NOW });
  const pAll = p.texts.map((t) => t.text).join("\n");
  assert.match(pAll, /全文见原笔记/, "竖版放不下时提示全文见原笔记");
  assert.ok(!pAll.includes("第 30 段"), "竖版不展示全部长文");
  checkBounds(p.texts, 1080, 1440);

  const l = fakeCtx();
  const res = drawReviewCard(l.ctx, note, "long", { floor: "#002", now: NOW });
  assert.equal(res.width, 1080);
  assert.ok(res.height > 1440, "长图应比高版高");
  assert.ok(res.height <= REVIEW_CARD_MAX_HEIGHT, "长图有最大高度上限");
  assert.ok(res.height >= REVIEW_CARD_MIN_HEIGHT);
  const lAll = l.texts.map((t) => t.text).join("\n");
  assert.ok(lAll.includes("第 30 段"), "长图完整展示长文");
  checkBounds(l.texts, 1080, res.height);

  // 测量函数与 draw 返回值一致
  const m = fakeCtx();
  assert.equal(measureReviewCardHeight(m.ctx, note, "long", { floor: "#002", now: NOW }), res.height);

  // 极大内容封顶，不会爆掉
  const huge = makeNote({ content: Array.from({ length: 800 }, (_, i) => `第 ${i + 1} 段很长的复盘记录内容用来测试最大高度封顶。`).join("\n\n"), refs: [], tags: [] });
  const h = fakeCtx();
  const hugeRes = drawReviewCard(h.ctx, huge, "long", { now: NOW });
  assert.equal(hugeRes.height, REVIEW_CARD_MAX_HEIGHT);
  checkBounds(h.texts, 1080, hugeRes.height);
});

test("分享图隐私模式：标题 / 正文 / 标签金额与股数遮成 ••••；文字版与文件名", () => {
  const note = makeNote({
    title: "复盘：成本 1500 元",
    content: "今日复盘：成本 1500 元，持有 100 股，浮盈 20000 元。\n\n- 计划明天观察成本 1500 元",
    tags: ["成本 1500"],
    refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }, { type: "trade", trade_id: "t-deleted" }],
  });
  const { ctx, texts } = fakeCtx();
  drawReviewCard(ctx, note, "portrait", { floor: "#003", hide: true, now: NOW });
  const all = texts.map((t) => t.text).join("\n");
  assert.match(all, /••••/);
  assert.ok(!all.includes("1500"), "标题 / 正文里的金额不出现");
  assert.ok(!all.includes("100 股"), "股数不出现");
  assert.ok(!all.includes("20000"), "浮盈金额不出现");
  assert.ok(all.includes("含 1 条交易记录引用"), "缺失交易仍只计数，不泄明细");
  assert.ok(!all.includes("t-deleted"), "交易 id 不出现");

  const text = reviewShareText(note, { floor: "#003", hide: true, now: NOW });
  assert.match(text, /成本 ••••/);
  assert.match(text, /持有 •••• 股/);
  assert.doesNotMatch(text, /1500|20000/);
  assert.match(text, /含 1 条交易记录引用/);
  assert.match(text, /仅供复盘记录，不构成投资建议/);
  assert.doesNotMatch(text, /t-deleted/);

  const plain = reviewShareText(makeNote(), { floor: "#001", now: NOW });
  assert.match(plain, /【复盘笔记】/);
  assert.match(plain, /标签：大盘、情绪、周期/);
  assert.match(plain, /股票引用：贵州茅台 600519 · 中际旭创 300308/);
  assert.doesNotMatch(plain, /##|\*\*|```/);

  assert.equal(shareTradeCount(note), 1);
  assert.deepEqual(shareStockLabels(note).map((s) => s.symbol), ["600519"]);
  assert.deepEqual(shareStockLabels(note, true).map((s) => s.name), ["贵州茅台"]);

  const name = reviewShareFilename({ title: '2026/01/01:*?"<>| 复盘' }, "portrait");
  assert.match(name, /^复盘笔记-/);
  assert.match(name, /-竖版\.png$/);
  assert.doesNotMatch(name, /[\\/:*?"<>|]/);
  assert.equal(reviewShareFilename({ title: '  ' }, "long"), "复盘笔记-未命名-长图.png");
});

test("分享图自动股票标签：优先 stockTags（标签 chips 用 label，文字版含股票引用），隐私遮名称", () => {
  const note = makeNote({ tags: ["手动标签"], refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }, { type: "trade", trade_id: "t1" }] });
  const stockTags = [
    { symbol: "601899", name: "紫金矿业" },
    { symbol: "300308", name: "中际旭创" },
  ];

  const text = reviewShareText(note, { floor: "#001", now: NOW, stockTags });
  assert.match(text, /标签：紫金矿业、中际旭创/);
  assert.doesNotMatch(text, /手动标签/, "有自动股票标签时不再显示旧手动标签");
  assert.match(text, /股票引用：紫金矿业 601899 · 中际旭创 300308/);
  assert.doesNotMatch(text, /贵州茅台/, "优先用传入自动标签，不回退旧 stock refs");
  assert.match(text, /含 1 条交易记录引用/);

  const { ctx, texts } = fakeCtx();
  drawReviewCard(ctx, note, "portrait", { floor: "#001", now: NOW, stockTags });
  const all = texts.map((t) => t.text).join("\n");
  assert.ok(texts.some((t) => t.text === "紫金矿业"), "标签 chips 用自动股票标签 label");
  assert.ok(texts.some((t) => t.text === "中际旭创"));
  assert.ok(!all.includes("手动标签"));
  assert.ok(all.includes("股票引用：紫金矿业 601899 · 中际旭创 300308"));
  assert.ok(!all.includes("贵州茅台"));
  checkBounds(texts, 1080, 1440);

  // 隐私模式遮名称里的金额/股数
  const hidden = makeNote({ title: "隐私", content: "正文", tags: [], refs: [] });
  const hiddenTags = [{ symbol: "601899", name: "成本 1500" }];
  const hiddenText = reviewShareText(hidden, { now: NOW, hide: true, stockTags: hiddenTags });
  assert.match(hiddenText, /成本 ••••/);
  assert.doesNotMatch(hiddenText, /1500/);

  assert.deepEqual(shareStockLabels(note, false, stockTags).map((s) => s.symbol), ["601899", "300308"]);
  assert.deepEqual(shareStockLabels(note, false).map((s) => s.symbol), ["600519"], "未传 stockTags 回退旧 refs");
});

test("Markdown → 可读块：去掉标记，保留标题 / 列表 / 引用 / 代码内容", () => {
  const blocks = markdownBlocks([
    "# 大标题",
    "段落里有 **粗体**、*斜体*、~~删除线~~、`inline` 和 [链接](https://example.com)。",
    "",
    "> 引用一",
    "> 引用二",
    "",
    "- [ ] 待办一",
    "- [x] 待办二",
    "1. 有序项",
    "",
    "```python",
    "print('hi')",
    "```",
  ].join("\n"));
  assert.ok(blocks.some((b) => b.kind === "heading" && b.text === "大标题" && b.level === 1));
  const para = blocks.find((b) => b.kind === "paragraph")!;
  assert.match(para.text, /段落里有 粗体、斜体、删除线、inline 和 链接。/);
  assert.doesNotMatch(para.text, /\*\*|~~|`|\[|\]\(/);
  const quote = blocks.find((b) => b.kind === "quote")!;
  assert.equal(quote.text, "引用一\n引用二");
  const lists = blocks.filter((b) => b.kind === "list").map((b) => b.text);
  assert.deepEqual(lists, ["• ☐ 待办一", "• ☑ 待办二", "1. 有序项"]);
  const code = blocks.find((b) => b.kind === "code")!;
  assert.equal(code.text, "print('hi')");
  assert.equal(stripInlineMarkdown("![图](note-asset:x) 文字"), "[图片：图] 文字");
});

test("markdownEdit：选区包裹 / 行前缀 / 代码块 / 链接 / 附件引用与校验", () => {
  // 粗体 / 斜体 / 删除线 / 行内代码
  assert.equal(
    applyMarkdownAction({ value: "hello world", selectionStart: 0, selectionEnd: 5 }, "bold").value,
    "**hello** world",
  );
  assert.equal(
    applyMarkdownAction({ value: "hello", selectionStart: 0, selectionEnd: 5 }, "italic").value,
    "*hello*",
  );
  assert.equal(
    applyMarkdownAction({ value: "hello", selectionStart: 0, selectionEnd: 5 }, "strike").value,
    "~~hello~~",
  );
  assert.equal(
    applyMarkdownAction({ value: "hello", selectionStart: 0, selectionEnd: 5 }, "code").value,
    "`hello`",
  );
  const boldEmpty = applyMarkdownAction({ value: "", selectionStart: 0, selectionEnd: 0 }, "bold");
  assert.equal(boldEmpty.value, "**粗体文字**");
  assert.deepEqual([boldEmpty.selectionStart, boldEmpty.selectionEnd], [2, 6]);

  // 标题 / 引用 / 列表
  assert.equal(applyMarkdownAction({ value: "标题", selectionStart: 0, selectionEnd: 0 }, "h2").value, "## 标题");
  assert.equal(applyMarkdownAction({ value: "## 标题", selectionStart: 0, selectionEnd: 0 }, "h2").value, "标题");
  assert.equal(applyMarkdownAction({ value: "标题", selectionStart: 0, selectionEnd: 0 }, "h3").value, "### 标题");
  assert.equal(applyMarkdownAction({ value: "行", selectionStart: 0, selectionEnd: 0 }, "quote").value, "> 行");
  assert.equal(applyMarkdownAction({ value: "行", selectionStart: 0, selectionEnd: 0 }, "ul").value, "- 行");
  assert.equal(applyMarkdownAction({ value: "行", selectionStart: 0, selectionEnd: 0 }, "todo").value, "- [ ] 行");
  assert.equal(
    applyMarkdownAction({ value: "甲\n乙", selectionStart: 0, selectionEnd: 3 }, "ol").value,
    "1. 甲\n2. 乙",
  );
  // 多行选区
  const multi = applyMarkdownAction({ value: "甲\n乙", selectionStart: 0, selectionEnd: 3 }, "ul");
  assert.equal(multi.value, "- 甲\n- 乙");

  // 代码块与链接
  const cb = applyMarkdownAction({ value: "code", selectionStart: 0, selectionEnd: 4 }, "codeBlock");
  assert.equal(cb.value, "```\ncode\n```");
  const link = applyMarkdownAction({ value: "文档", selectionStart: 0, selectionEnd: 2 }, "link");
  assert.equal(link.value, "[文档](https://)");

  // 附件 markdown：文件转义 ]
  assert.equal(assetMarkdown("盘面.png", "abc", "image"), "![盘面.png](note-asset:abc)");
  assert.equal(assetMarkdown("a]b.txt", "abc", "file"), "[a\\]b.txt](note-asset:abc)");

  // 光标处插入 + 移除附件引用
  const ins = insertMarkdownAtCursor({ value: "前文后文", selectionStart: 2, selectionEnd: 2 }, "![图](note-asset:a1)");
  assert.equal(ins.value, "前文![图](note-asset:a1)后文");
  assert.equal(ins.selectionStart, 2 + "![图](note-asset:a1)".length);
  const removed = removeNoteAssetRefs("前 ![图](note-asset:a1) 中 [文件](note-asset:a1) 后 ![别的](note-asset:b2)", "a1");
  assert.equal(removed, "前  中  后 ![别的](note-asset:b2)");

  // Markdown 校验：围栏成对通过，未闭合报错
  assert.equal(validateMarkdown("普通正文\n\n```ts\nconst x = 1;\n```"), null);
  assert.match(validateMarkdown("```ts\nconst x = 1;") ?? "", /没有闭合/);
  assert.equal(validateMarkdown("~~~\ncode\n~~~"), null);
});

test("引用选择器：过滤函数（来源 / 关键词 / 排序 / 上限 50）与纯展示渲染", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const mod = await r.load("/src/verticals/finance/reviewNotes/RefPicker.tsx");
    const { RefPickerView, filterTradeOptions } = mod;

    const trades = [
      { id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-01-02", broker: "世纪证券", shares: 100, price: 1500 },
      { id: "t2", symbol: "300308", name: "中际旭创", type: "sell", date: "2026-01-03", shares: 200, price: 80 },
      { id: "t3", symbol: "AAPL", name: "Apple", type: "buy", date: "2026-01-01", shares: 5, price: 200 },
    ];
    assert.deepEqual(filterTradeOptions(trades).map((t) => t.id), ["t2", "t1", "t3"]);
    assert.deepEqual(filterTradeOptions(trades, { source: "broker" }).map((t) => t.id), ["t1"]);
    assert.deepEqual(filterTradeOptions(trades, { source: "manual" }).map((t) => t.id), ["t2", "t3"]);
    assert.deepEqual(filterTradeOptions(trades, { query: "茅台" }).map((t) => t.id), ["t1"]);
    assert.deepEqual(filterTradeOptions(trades, { query: "600519" }).map((t) => t.id), ["t1"]);
    assert.deepEqual(filterTradeOptions(trades, { query: "2026-01-01" }).map((t) => t.id), ["t3"]);
    assert.deepEqual(filterTradeOptions(trades, { source: "broker", query: "apple" }), []);

    const many = Array.from({ length: 60 }, (_, i) => ({
      id: `m${i}`, symbol: "600519", name: `股票${i}`, type: "buy", date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    }));
    assert.equal(filterTradeOptions(many).length, 50);
    assert.equal(filterTradeOptions(many, { limit: 100 }).length, 60);

    // 纯展示：交易列表、来源徽标、隐私遮股数 / 价格、已引用禁用
    const html = r.html(() => createElement(MemoryRouter, null, createElement(RefPickerView, {
      refs: [{ type: "trade", trade_id: "t1" }],
      tradeState: { loading: false, error: "", trades },
      tradeSource: "all",
      tradeQuery: "",
      onPickTrade: () => {},
      onRemove: () => {},
      hide: true,
    })), {});
    const text = textOf(html);
    assert.match(text, /全部/);
    assert.match(text, /交割单/);
    assert.match(text, /自行上传/);
    assert.match(text, /共 3 条，显示最近 3 条/);
    assert.match(text, /贵州茅台 600519/);
    assert.match(text, /中际旭创 300308/);
    assert.match(text, /2026-01-03/);
    assert.match(text, /卖出/);
    assert.match(text, /••••/, "隐私模式遮股数 / 价格");
    assert.doesNotMatch(text, /100 股|1500 元/, "隐私模式不显示股数 / 价格");
    assert.match(text, /已引用/);
    assert.doesNotMatch(html, /搜索股票|aria-label="引用类型"|>股票<\/button>/, "引用选择器不再有股票 tab / 股票搜索");

    const errHtml = r.html(() => createElement(MemoryRouter, null, createElement(RefPickerView, {
      refs: [],
      tradeState: { loading: false, error: "网络失败", trades: [] },
      onRetryTrades: () => {},
    })), {});
    const errText = textOf(errHtml);
    assert.match(errText, /交易记录没读到：网络失败/);
    assert.match(errText, /重试/);

    const noMatch = textOf(r.html(() => createElement(MemoryRouter, null, createElement(RefPickerView, {
      refs: [],
      tradeState: { loading: false, error: "", trades },
      tradeQuery: "不存在",
    })), {}));
    assert.match(noMatch, /没有匹配的交易记录/);

    const loadingText = textOf(r.html(() => createElement(MemoryRouter, null, createElement(RefPickerView, {
      refs: [],
      tradeState: { loading: true, error: "", trades: [] },
    })), {}));
    assert.match(loadingText, /正在读取交易记录/);
  });
});
