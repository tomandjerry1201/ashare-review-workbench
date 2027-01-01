// 复盘笔记独立阅读页（纯展示 NoteDetailView）SSR 测试：排版、自动股票标签、交易引用、附件去重、隐私与状态。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import type { Note } from "../src/verticals/finance/lib/notes.ts";
import type { TradeRecord } from "../src/verticals/finance/lib/ledgerTrade.ts";

const IMG_ID = "a".repeat(32);
const IMG2_ID = "d".repeat(32);
const FILE_ID = "b".repeat(32);
const MD_IMG_ID = "c".repeat(32);

const STOCK_DIRECTORY = [
  { symbol: "601899", name: "紫金矿业" },
  { symbol: "300308", name: "中际旭创" },
  { symbol: "600519", name: "贵州茅台" },
  { symbol: "300750", name: "宁德时代" },
];

const trade: TradeRecord = {
  id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-01-01",
  broker: "世纪证券", shares: 100, price: 1500, amount: 150000,
};

const DEFAULT_CONTENT = [
  "## 今日概览",
  "",
  "大盘 **震荡**，创业板指走弱；紫金矿业放量，中际旭创冲高回落。",
  "",
  "> 明日验证：开盘竞价量能与跌停家数",
  "",
  "- 观察一：涨停家数下降",
  "- 观察二：连板晋级率回落",
  "",
  "```ts",
  "const x = 1;",
  "```",
].join("\n");

function makeNote(over: Partial<Note> = {}): Note {
  return {
    id: "n1",
    kind: "复盘",
    title: "2026-01-01 复盘 · 高位分歧",
    content: DEFAULT_CONTENT,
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

async function withDetail(fn: (
  render: (props: Record<string, unknown>) => Promise<{ html: string; text: string }>,
  r: any,
) => Promise<void>) {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteDetailView } = await r.load("/src/verticals/finance/reviewNotes/NoteDetailView.tsx");
    const render = async (props: Record<string, unknown>) => {
      const html = r.html(
        () => createElement(MemoryRouter, null, createElement(NoteDetailView, props)),
        {},
      );
      return { html, text: textOf(html) };
    };
    await fn(render, r);
  });
}

test("阅读页：大标题 / 元信息 / 自动股票标签 / .note-prose 正文 / 仅交易引用 / 附件 / 操作与返回", async () => {
  await withDetail(async (render, r) => {
    const noteAssets = await r.load("/src/verticals/finance/lib/noteAssets.ts");
    const imgUrl = noteAssets.noteAssetUrl(IMG_ID);
    const fileUrl = noteAssets.noteAssetUrl(FILE_ID, { download: true });
    const { html, text } = await render({
      note: makeNote(),
      floor: "#001",
      trades: [trade],
      stockDirectory: STOCK_DIRECTORY,
    });

    // 标题与元信息
    assert.match(html, /<h1[^>]*>2026-01-01 复盘 · 高位分歧<\/h1>/);
    assert.match(text, /#001/);
    assert.match(text, /置顶/);
    assert.match(text, /复盘日 2026-01-01/);
    assert.match(text, /记录于 2026-01-01 12:00/);
    assert.match(text, /编辑于 2026-01-01 15:30/);
    assert.match(text, /\d+ 字/);
    assert.match(text, /约 \d+ 分钟/);

    // 完整 Markdown 渲染 + .note-prose 阅读排版
    assert.match(html, /class="[^"]*note-prose/);
    assert.match(text, /今日概览/);
    assert.ok(/<h2[^>]*>今日概览<\/h2>/.test(html), "Markdown 标题渲染为 h2");
    assert.ok(/<strong>震荡<\/strong>/.test(html), "**震荡** 渲染为 strong");
    assert.ok(/<blockquote>/.test(html), "引用块渲染为 blockquote");
    assert.ok(/<ul>/.test(html) && /<li>/.test(html), "列表渲染");
    assert.ok(/<pre><code class="language-ts">/.test(html), "代码块渲染");
    assert.match(text, /明日验证：开盘竞价量能与跌停家数/);

    // 自动股票标签：标题/正文识别 + 旧 stock ref 合并；点击进个股详情，不显示手动标签
    assert.match(html, /href="\/stock\/601899"/);
    assert.match(html, /href="\/stock\/300308"/);
    assert.match(html, /href="\/stock\/600519"/);
    assert.match(html, /title="紫金矿业 601899 个股详情"/);
    assert.match(html, /title="中际旭创 300308 个股详情"/);
    assert.match(html, /title="贵州茅台 600519 个股详情"/);
    assert.match(text, /紫金矿业/);
    assert.match(text, /中际旭创/);
    assert.match(text, /贵州茅台/);
    assert.doesNotMatch(text, /#大盘|#情绪/, "不再渲染旧手动标签");
    assert.doesNotMatch(html, /review-notes\?tag=/, "标签不再链接回旧手动标签筛选");

    // 返回与编辑链接（顶部 + 底部）
    assert.match(html, /href="\/review-notes"/);
    assert.match(html, /href="\/review-notes\/n1\/edit"/);
    assert.match(text, /全部复盘笔记/);
    assert.match(text, /编辑这篇笔记/);

    // 顶部操作
    assert.match(text, /生成分享图/);
    assert.match(text, /复制 Markdown/);
    assert.match(text, /取消置顶/);
    assert.match(text, /删除/);
    assert.match(html, /aria-pressed="true"/);

    // 引用区只显示交易记录（方向 / 股票 / 日期 / 成交句卡片）；旧 stock ref 不进入引用区
    assert.match(text, /引用交易记录/);
    assert.match(html, /href="\/trade\/t1"/);
    assert.match(text, /买入/);
    assert.match(text, /贵州茅台/);
    assert.match(text, /600519/);
    assert.match(text, /2026-01-01/);
    assert.match(text, /以 1,500 元买入 100 股/);
    assert.match(text, /交易记录已删除/);
    assert.doesNotMatch(text, /t-missing/);
    const refsStart = html.indexOf('id="note-detail-refs"');
    const attachmentsStart = html.indexOf('id="note-detail-attachments"');
    assert.ok(refsStart >= 0 && attachmentsStart > refsStart, "引用区应在附件区之前");
    const refsSection = html.slice(refsStart, attachmentsStart);
    assert.ok(!refsSection.includes('/stock/'), "股票由自动标签承接，不出现在引用区");
    assert.ok(!refsSection.includes("紫金矿业"));
    assert.match(refsSection, /sm:grid-cols-2/, "阅读页交易引用用双列小卡片网格");
    assert.match(refsSection, /rounded-xl/, "交易引用是卡片而不是小药丸");
    assert.match(refsSection, /查看详情/);

    // 附件：图片网格 + 文件下载
    assert.ok(html.includes("<img"), "图片附件应渲染");
    assert.ok(html.includes(`src="${imgUrl}"`), `图片使用 noteAssetUrl，实际：${html}`);
    assert.match(html, /alt="盘面截图\.png"/);
    assert.match(text, /交割单\.pdf/);
    assert.match(text, /4\.0 KB/);
    assert.match(text, /下载/);
    assert.ok(html.includes(fileUrl.replace(/&/g, "&amp;")), "文件下载链接带 download=1");

    assertNoNestedInteractive(html);
  });
});

test("引用区隐私模式：价格 / 股数遮成 ••••，方向 / 股票 / 日期保留；缺失交易不显示编号", async () => {
  await withDetail(async (render) => {
    const { html, text } = await render({
      note: makeNote({ content: "", attachments: [] }),
      trades: [trade],
      stockDirectory: STOCK_DIRECTORY,
      hide: true,
    });
    assert.match(text, /以 •••• 元买入 •••• 股/);
    assert.doesNotMatch(text, /1,500|100 股/);
    assert.match(text, /买入/);
    assert.match(text, /贵州茅台/);
    assert.match(text, /2026-01-01/);
    assert.match(html, /href="\/trade\/t1"/);
    assert.match(text, /交易记录已删除/);
    assert.doesNotMatch(text, /t-missing/);
    assertNoNestedInteractive(html);
  });
});

test("引用区：只有 stock ref 时显示自动股票标签，不渲染引用区；只有交易引用才显示引用区", async () => {
  await withDetail(async (render) => {
    const stockOnly = await render({
      note: makeNote({
        id: "n-stock",
        title: "无交易",
        content: "",
        refs: [{ type: "stock", symbol: "sh600519", name: "贵州茅台" }],
        attachments: [],
        tags: [],
      }),
    });
    assert.match(stockOnly.html, /href="\/stock\/600519"/);
    assert.match(stockOnly.text, /贵州茅台/);
    assert.doesNotMatch(stockOnly.text, /引用交易记录/, "没有交易引用时不渲染引用区");
    assert.doesNotMatch(stockOnly.html, /href="\/trade\//);

    const tradeOnly = await render({
      note: makeNote({
        id: "n-trade",
        title: "只有交易",
        content: "",
        refs: [{ type: "trade", trade_id: "t1" }, { type: "stock", symbol: "300308" }],
        attachments: [],
        tags: [],
      }),
      trades: [trade],
    });
    assert.match(tradeOnly.text, /引用交易记录/);
    assert.match(tradeOnly.html, /href="\/trade\/t1"/);
    assert.match(tradeOnly.html, /href="\/stock\/300308"/, "旧 stock ref 仍进自动股票标签");
    const start = tradeOnly.html.indexOf('id="note-detail-refs"');
    assert.ok(start >= 0);
    assert.ok(!tradeOnly.html.slice(start).includes('/stock/300308'), "stock ref 不进引用区");
  });
});

test("附件去重：正文已内嵌图片不重复渲染；未引用图片与文件保留；隐私模式遮罩正文并隐藏图片", async () => {
  await withDetail(async (render, r) => {
    const noteAssets = await r.load("/src/verticals/finance/lib/noteAssets.ts");
    const imgUrl = noteAssets.noteAssetUrl(IMG_ID);
    const img2Url = noteAssets.noteAssetUrl(IMG2_ID);
    const fileUrl = noteAssets.noteAssetUrl(FILE_ID, { download: true });

    // 1) 只嵌入了 IMG_ID：正文渲染一次内嵌图，附件区不再出现同一张图的缩略图；文件附件仍保留
    const embeddedOnly = makeNote({
      content: `![盘面](note-asset:${IMG_ID})`,
      refs: [], tags: [],
      attachments: [
        { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048 },
        { id: FILE_ID, name: "交割单.pdf", kind: "file", size: 4096 },
      ],
    });
    const one = await render({ note: embeddedOnly });
    assert.equal((one.html.match(new RegExp(`src="${imgUrl}"`, "g")) ?? []).length, 1, "同一张内嵌图只渲染一次");
    assert.ok(one.html.includes('alt="盘面"'), "正文内嵌图片正常显示");
    assert.ok(!one.html.includes(`<a href="${imgUrl}"`), "附件区不再为已内嵌图片渲染缩略图链接");
    assert.match(one.text, /交割单\.pdf/);
    assert.ok(one.html.includes(fileUrl.replace(/&/g, "&amp;")), "文件附件下载链接保留");

    // 2) 未在正文引用的 IMG2 仍显示在附件区；正文内嵌图也正常
    const mixed = makeNote({
      title: "复盘：成本 1500 元",
      content: `今日复盘：成本 1500 元，持有 100 股。\n\n![盘面](note-asset:${IMG_ID})`,
      refs: [], tags: [],
      attachments: [
        { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048 },
        { id: IMG2_ID, name: "持仓截图.png", kind: "image", size: 1024 },
      ],
    });
    const two = await render({ note: mixed });
    assert.equal((two.html.match(new RegExp(`src="${imgUrl}"`, "g")) ?? []).length, 1, "内嵌图不重复");
    assert.equal((two.html.match(new RegExp(`src="${img2Url}"`, "g")) ?? []).length, 1, "未引用图片显示缩略图");
    assert.ok(two.html.includes(`<a href="${img2Url}"`), "未引用图片在附件区有链接");
    assert.ok(two.html.includes('alt="持仓截图.png"'), "未引用图片缩略图使用附件名");

    // 3) 所有图片都已内嵌且没有文件：附件区整块不渲染
    const allEmbedded = makeNote({
      content: `![盘面](note-asset:${IMG_ID})\n![持仓](note-asset:${IMG2_ID})`,
      refs: [], tags: [],
      attachments: [
        { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048 },
        { id: IMG2_ID, name: "持仓截图.png", kind: "image", size: 1024 },
      ],
    });
    const three = await render({ note: allEmbedded });
    assert.ok(!three.html.includes(`<a href="${imgUrl}"`));
    assert.ok(!three.html.includes(`<a href="${img2Url}"`));
    assert.equal((three.html.match(/<img/g) ?? []).length, 2, "只剩正文内嵌的两张图");

    // 4) 隐私模式：正文内嵌图变隐藏说明；附件区说明只统计未引用的图片（1 个）；标题 / 正文金额股数遮罩
    const hidden = await render({ note: mixed, hide: true });
    assert.ok(!hidden.html.includes("<img"), "隐私模式不渲染任何图片");
    assert.ok(!hidden.html.includes(IMG_ID), "隐私模式不输出图片地址");
    assert.match(hidden.text, /\[图片已隐藏：盘面\]/);
    assert.match(hidden.text, /隐私模式下不显示图片附件（共 1 个）/);
    assert.doesNotMatch(hidden.text, /共 2 个/);
    assert.match(hidden.text, /复盘：成本 •••• 元/);
    assert.match(hidden.text, /成本 •••• 元/);
    assert.match(hidden.text, /持有 •••• 股/);
    assert.doesNotMatch(hidden.text, /成本 1500/);
    assert.doesNotMatch(hidden.text, /100 股/);

    // 全部已内嵌时隐私模式只在正文显示隐藏说明，附件区不再出现图片附件提示
    const hiddenAll = await render({ note: allEmbedded, hide: true });
    assert.match(hiddenAll.text, /\[图片已隐藏：盘面\]/);
    assert.match(hiddenAll.text, /\[图片已隐藏：持仓\]/);
    assert.doesNotMatch(hiddenAll.text, /隐私模式下不显示图片附件/);
  });
});

test("状态：加载中 / 未找到 / 取数失败 / 缓存兜底 / 已保存提示 / 操作反馈 / 空正文", async () => {
  await withDetail(async (render) => {
    const loading = await render({ note: null, loading: true });
    assert.match(loading.text, /正在读取复盘笔记…/);
    assert.match(loading.html, /role="status"/);
    assert.doesNotMatch(loading.html, /<article/);

    const missing = await render({ note: null, notFound: true });
    assert.match(missing.text, /没有找到这篇复盘笔记/);
    assert.match(missing.html, /href="\/review-notes"/);
    assert.match(missing.html, /href="\/review-notes\/new"/);
    assert.match(missing.text, /全部复盘笔记/);
    assert.match(missing.text, /写新笔记/);

    const failed = await render({ note: null, error: "台账读不了" });
    assert.match(failed.text, /复盘笔记没取到/);
    assert.match(failed.text, /台账读不了/);
    assert.match(failed.text, /重新读取/);

    // 有缓存内容时仍展示正文，并提示刷新失败
    const withCache = await render({ note: makeNote(), trades: [trade], error: "读取超时" });
    assert.match(withCache.text, /刷新失败：读取超时/);
    assert.match(withCache.text, /2026-01-01 复盘 · 高位分歧/);

    const saved = await render({ note: makeNote(), trades: [trade], savedNotice: true });
    assert.match(saved.text, /已保存/);
    assert.match(saved.html, /role="status"/);

    const feedback = await render({
      note: makeNote({ pinned: false }),
      notice: "已复制 Markdown",
      actionError: "置顶失败：网络错误",
    });
    assert.match(feedback.text, /已复制 Markdown/);
    assert.match(feedback.text, /置顶失败：网络错误/);
    assert.match(feedback.html, /role="alert"/);
    assert.match(feedback.text, /置顶/);
    assert.doesNotMatch(feedback.text, /取消置顶/);

    const noContent = await render({ note: makeNote({ content: "" }) });
    assert.match(noContent.text, /这篇笔记还没有正文/);
  });
});
