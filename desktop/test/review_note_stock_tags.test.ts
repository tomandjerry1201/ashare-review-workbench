// 复盘笔记自动股票标签：代码/名称识别、误报边界、显式配对、旧引用兼容、顺序去重、tagCounts / filter。
import assert from "node:assert/strict";
import test from "node:test";
import {
  createStockTagDetector,
  detectStockTags,
  noteStockTags,
  stockTagLabel,
  type StockDirectoryItem,
  type StockTag,
} from "../src/verticals/finance/reviewNotes/stockTags.ts";
import {
  filterReviewNotes,
  legacyReviewNoteTarget,
  readReviewQuery,
  refsFromQuery,
  stockPrefillMarkdown,
  stockTagFromQuery,
  tagCounts,
} from "../src/verticals/finance/reviewNotes/filter.ts";
import type { Note } from "../src/verticals/finance/lib/notes.ts";

const DIRECTORY: StockDirectoryItem[] = [
  { symbol: "600519", name: "贵州茅台" },
  { symbol: "300308", name: "中际旭创" },
  { symbol: "601899", name: "紫金矿业" },
  { symbol: "000001", name: "平安银行" },
  { symbol: "00700.HK", name: "腾讯控股" },
  { symbol: "300750", name: "宁德时代" },
];

function makeNote(over: Partial<Note> = {}): Note {
  return {
    id: "n1",
    kind: "复盘",
    title: "复盘",
    content: "",
    ts: Date.UTC(2026, 0, 1),
    category: "review",
    reviewDate: "2026-01-01",
    tags: [],
    refs: [],
    ...over,
  };
}

test("stockTagLabel：有名称显示名称，无名称回退代码", () => {
  assert.equal(stockTagLabel({ symbol: "601899", name: "紫金矿业" }), "紫金矿业");
  assert.equal(stockTagLabel({ symbol: "601899", name: "" }), "601899");
});

test("代码识别：A 股前缀/后缀/裸 6 位、港股、美股显式写法与全角归一化", () => {
  assert.deepEqual(detectStockTags("sh600519", "")[0], { symbol: "600519", name: "" });
  assert.deepEqual(detectStockTags("", "sz000001 走强")[0], { symbol: "000001", name: "" });
  assert.deepEqual(detectStockTags("", "bj920000")[0], { symbol: "920000", name: "" });
  assert.deepEqual(detectStockTags("", "600519.SH")[0], { symbol: "600519", name: "" });
  assert.deepEqual(detectStockTags("", "601899 突破")[0], { symbol: "601899", name: "" });
  assert.deepEqual(detectStockTags("", "300750")[0], { symbol: "300750", name: "" });
  assert.deepEqual(detectStockTags("", "000001 银行")[0], { symbol: "000001", name: "" });
  assert.deepEqual(detectStockTags("", "６００５１９ 涨停")[0], { symbol: "600519", name: "" });

  for (const raw of ["hk00700", "00700.HK", "700.HK"]) {
    assert.deepEqual(detectStockTags("", raw)[0], { symbol: "00700.HK", name: "" }, raw);
  }

  assert.deepEqual(detectStockTags("", "US:AAPL")[0], { symbol: "AAPL", name: "" });
  assert.deepEqual(detectStockTags("", "usAAPL")[0], { symbol: "AAPL", name: "" });
  assert.deepEqual(detectStockTags("", "usBRK-B")[0], { symbol: "BRK.B", name: "" });
  assert.deepEqual(detectStockTags("", "US:BRK.B")[0], { symbol: "BRK.B", name: "" });

  // 纯大写单词 / 普通英文不认作美股
  assert.deepEqual(detectStockTags("APPLE 和 US 都是普通词", ""), []);
  assert.deepEqual(detectStockTags("", "Apple AAPL Tesla"), []);
});

test("边界与误报：指数写法、日期、金额、纯数字、10 位数字、小数不认作股票", () => {
  for (const raw of ["sh000001", "sz399001", "000001.SH", "399001.SZ"]) {
    assert.deepEqual(detectStockTags("", raw), [], `${raw} 是指数写法`);
  }
  const falseCases = [
    "2026-01-01 复盘",
    "20260101",
    "100000 元",
    "150000 元",
    "123456",
    "000000",
    "1234567890",
    "6018990000",
    "12.600519",
    "金额 700000 元",
    "申购 730000",
    "300000.00",
  ];
  for (const raw of falseCases) {
    assert.deepEqual(detectStockTags("", raw), [], `误报：${raw}`);
  }
  // 边界内相邻中文 / 标点可以识别，但拆分长数字不行
  assert.deepEqual(detectStockTags("", "贵州茅台600519涨停")[0], { symbol: "600519", name: "" });
  assert.deepEqual(detectStockTags("", "收盘600519。"), [{ symbol: "600519", name: "" }]);
  assert.deepEqual(detectStockTags("", "1600519"), []);
  assert.deepEqual(detectStockTags("", "6005199"), []);
});

test("名称识别：目录名称、最长匹配、去重、标题优先顺序、代码+名称合并", () => {
  const tags = detectStockTags("紫金矿业大涨", "关注中际旭创和宁德时代，紫金矿业 601899 再次出现", {
    directory: DIRECTORY,
  });
  assert.deepEqual(tags, [
    { symbol: "601899", name: "紫金矿业" },
    { symbol: "300308", name: "中际旭创" },
    { symbol: "300750", name: "宁德时代" },
  ]);

  // 最长匹配：短名称不会在长名称内重复触发
  const longer: StockDirectoryItem[] = [
    { symbol: "601899", name: "紫金矿业" },
    { symbol: "000001", name: "紫金" },
  ];
  assert.deepEqual(detectStockTags("紫金矿业涨停", "", { directory: longer }), [
    { symbol: "601899", name: "紫金矿业" },
  ]);

  // 港股名称 + 代码；同代码只输出一次
  assert.deepEqual(detectStockTags("腾讯控股", "00700.HK 继续观察", { directory: DIRECTORY }), [
    { symbol: "00700.HK", name: "腾讯控股" },
  ]);

  // 已知别名（known）
  assert.deepEqual(
    detectStockTags("", "茅台走强", { known: [{ symbol: "600519", name: "茅台" }] }),
    [{ symbol: "600519", name: "茅台" }],
  );
});

test("目录缺失时的显式配对：名称(代码) / 名称（代码） / 名称 代码；不把代码后的措辞当名称", () => {
  assert.deepEqual(detectStockTags("", "紫金矿业（601899）涨停"), [{ symbol: "601899", name: "紫金矿业" }]);
  assert.deepEqual(detectStockTags("", "中际旭创(300308) 放量"), [{ symbol: "300308", name: "中际旭创" }]);
  assert.deepEqual(detectStockTags("", "紫金矿业 601899"), [{ symbol: "601899", name: "紫金矿业" }]);
  assert.deepEqual(detectStockTags("", "贵州茅台 600519 涨停"), [{ symbol: "600519", name: "贵州茅台" }]);
  assert.deepEqual(detectStockTags("", "腾讯控股 00700.HK 小幅反弹"), [{ symbol: "00700.HK", name: "腾讯控股" }]);
  assert.deepEqual(detectStockTags("", "今日腾讯控股 00700.HK 走强"), [{ symbol: "00700.HK", name: "腾讯控股" }]);
  assert.deepEqual(detectStockTags("", "关注紫金矿业 601899"), [{ symbol: "601899", name: "紫金矿业" }]);
  assert.deepEqual(detectStockTags("", "腾讯控股(00700.HK)"), [{ symbol: "00700.HK", name: "腾讯控股" }]);
  // 代码后面的中文不当作名称（否则「小幅反弹」会被清成「小幅」误当股票名）
  assert.deepEqual(detectStockTags("", "601899 紫金矿业"), [{ symbol: "601899", name: "" }]);
  assert.deepEqual(detectStockTags("", "00700.HK 小幅反弹"), [{ symbol: "00700.HK", name: "" }]);

  // 目录里已有名称时以目录为准
  assert.deepEqual(detectStockTags("", "紫金矿业（601899）", { directory: DIRECTORY }), [
    { symbol: "601899", name: "紫金矿业" },
  ]);
  // 没有合法代码 / 名称过短的配对不补名称（代码本身仍会被代码规则识别）
  assert.deepEqual(detectStockTags("", "复盘(2026)"), []);
  assert.deepEqual(detectStockTags("", "复盘(2026) 和 (601899)"), [{ symbol: "601899", name: "" }]);
  assert.deepEqual(detectStockTags("", "31（600519）"), [{ symbol: "600519", name: "" }]);
  // 常见盘面措辞不会被当成名称；带前缀/后缀措辞时清洗出股票名
  assert.deepEqual(detectStockTags("", "sz000001 走强"), [{ symbol: "000001", name: "" }]);
  assert.deepEqual(detectStockTags("", "600519 涨停"), [{ symbol: "600519", name: "" }]);
  assert.deepEqual(detectStockTags("", "600519 白酒"), [{ symbol: "600519", name: "" }]);
  assert.deepEqual(detectStockTags("", "关注紫金矿业（601899）"), [{ symbol: "601899", name: "紫金矿业" }]);
  assert.deepEqual(detectStockTags("", "紫金矿业 601899 涨停"), [{ symbol: "601899", name: "紫金矿业" }]);
});

test("legacyRefs / noteStockTags：旧 stock 引用与顶层 symbol 合并，名称只做兜底", () => {
  const legacy = detectStockTags("", "", {
    legacyRefs: [
      { type: "stock", symbol: "sh600519", name: "贵州茅台" },
      { type: "stock", symbol: "600519", name: "重复" },
      { type: "trade", trade_id: "t1" },
    ],
  });
  assert.deepEqual(legacy, [{ symbol: "600519", name: "贵州茅台" }]);

  const note = makeNote({
    title: "今日复盘",
    content: "紫金矿业走强，关注 300308",
    symbol: "600519",
    refs: [
      { type: "stock", symbol: "sh600519", name: "贵州茅台" },
      { type: "trade", trade_id: "t1" },
    ],
  });
  assert.deepEqual(noteStockTags(note, DIRECTORY), [
    { symbol: "601899", name: "紫金矿业" },
    { symbol: "300308", name: "中际旭创" },
    { symbol: "600519", name: "贵州茅台" },
  ]);

  // 传入 detector 复用索引
  const detector = createStockTagDetector(DIRECTORY);
  assert.deepEqual(detector.detect("中际旭创", ""), [{ symbol: "300308", name: "中际旭创" }]);
  assert.deepEqual(noteStockTags(note, detector).map((t) => t.symbol), ["601899", "300308", "600519"]);

  // 没有目录时靠代码 + 旧引用名称
  assert.deepEqual(noteStockTags(makeNote({ title: "601899", refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }] })), [
    { symbol: "601899", name: "" },
    { symbol: "600519", name: "贵州茅台" },
  ]);
});

test("tagCounts：只统计自动股票标签，按次数降序 / 同次数按 label、symbol 稳定排序", () => {
  const notes = [
    makeNote({ id: "n1", title: "紫金矿业 601899", content: "中际旭创", date: "2026-01-01" }),
    makeNote({ id: "n2", title: "紫金矿业复盘", content: "无", tags: ["手动标签"] }),
    makeNote({ id: "n3", title: "平安银行", content: "贵州茅台 600519", tags: ["紫金矿业"] }),
    makeNote({ id: "n4", title: "宁德时代", content: "紫金矿业" }),
  ];
  const counts = tagCounts(notes, DIRECTORY);
  assert.deepEqual(counts, [
    { tag: "601899", label: "紫金矿业", symbol: "601899", count: 3 },
    { tag: "300308", label: "中际旭创", symbol: "300308", count: 1 },
    { tag: "300750", label: "宁德时代", symbol: "300750", count: 1 },
    { tag: "000001", label: "平安银行", symbol: "000001", count: 1 },
    { tag: "600519", label: "贵州茅台", symbol: "600519", count: 1 },
  ]);
  assert.ok(!counts.some((c) => c.label === "手动标签"), "旧手动标签不再计入展示标签");
});

test("filterReviewNotes：关键词匹配标题 / 正文 / 复盘日 / 自动股票标签（名称与代码）/ 旧标签；标签多选 AND", () => {
  const notes = [
    makeNote({
      id: "n1",
      title: "紫金矿业放量",
      content: "关注 **中际旭创**",
      reviewDate: "2026-01-02",
      tags: ["旧标签"],
      refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }],
    }),
    makeNote({ id: "n2", title: "腾讯控股复盘", content: "00700.HK", reviewDate: "2026-01-03" }),
    makeNote({ id: "n3", title: "无股票", content: "纯文字", reviewDate: "2026-01-04" }),
  ];
  const opts = { stockDirectory: DIRECTORY };
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "紫金矿业" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "601899" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "300308" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "腾讯控股" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "00700.hk" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "600519" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "旧标签" }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "2026-01-03" }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "紫金 中际" }).map((n) => n.id), ["n1"], "多词 AND");
  assert.deepEqual(filterReviewNotes(notes, { ...opts, q: "紫金 腾讯" }), []);

  // 标签筛选：按 symbol / 名称 / 旧手动标签；多选 AND
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["601899"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["紫金矿业"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["00700.HK", "腾讯控股"] }).map((n) => n.id), ["n2"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["601899", "300308"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["601899", "00700.HK"] }), []);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["旧标签"] }).map((n) => n.id), ["n1"]);
  assert.deepEqual(filterReviewNotes(notes, { ...opts, tags: ["不存在"] }), []);
  assert.equal(filterReviewNotes(notes, opts).length, 3);
});

test("URL 预填：stock 只预填正文自动标签、trade 仍生成交易引用；旧地址保留 name", () => {
  assert.deepEqual(refsFromQuery(["sh600519", "00700"], ["t1", "t1"]), [{ type: "trade", trade_id: "t1" }]);
  assert.deepEqual(stockTagFromQuery([" ", "sh601899"], " 紫金矿业 "), { symbol: "601899", name: "紫金矿业" });
  assert.deepEqual(stockTagFromQuery(["00700"], ""), { symbol: "00700.HK", name: "" });
  assert.equal(stockTagFromQuery(["not-a-code"]), null);
  assert.equal(stockPrefillMarkdown({ symbol: "601899", name: "紫金矿业" }), "关联标的：紫金矿业（601899）\n\n");
  assert.equal(stockPrefillMarkdown({ symbol: "601899", name: "" }), "关联标的：601899\n\n");

  const query = readReviewQuery(new URLSearchParams("q=abc&tag=601899&date=2026-01-02&stock=601899&name=%E7%B4%AB%E9%87%91%E7%9F%BF%E4%B8%9A&trade=t1"));
  assert.equal(query.stockName, "紫金矿业");
  assert.deepEqual(query.stock, ["601899"]);
  assert.deepEqual(query.trade, ["t1"]);

  assert.equal(
    legacyReviewNoteTarget("?new=1&date=2026-01-02&stock=601899&name=%E7%B4%AB%E9%87%91%E7%9F%BF%E4%B8%9A&trade=t1"),
    "/review-notes/new?date=2026-01-02&stock=601899&name=%E7%B4%AB%E9%87%91%E7%9F%BF%E4%B8%9A&trade=t1",
  );
});
