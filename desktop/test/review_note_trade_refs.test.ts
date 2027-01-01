// 复盘笔记交易引用展示 + 编辑页内联新增交易记录（数据层 / 表单 / 卡片）测试。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import {
  cachedTrades,
  createTradeRecord,
  findCachedTrade,
  mergeTradeRecords,
  parseCreatedTrade,
  type TradeRecord,
} from "../src/verticals/finance/lib/ledgerTrade.ts";
import { emptyTradeForm, type TradeForm } from "../src/verticals/finance/lib/holdings.ts";
import { localTodayIso } from "../src/verticals/finance/reviewNotes/format.ts";
import {
  formatTradeAmount,
  formatTradePrice,
  formatTradeShares,
  tradeRefHoverSummary,
  tradeRefParts,
  tradeRefSentence,
} from "../src/verticals/finance/reviewNotes/tradeRefView.ts";

const buy: TradeRecord = {
  id: "t1",
  symbol: "601899",
  name: "紫金矿业",
  type: "buy",
  date: "2026-12-29",
  shares: 1000,
  price: 18.62,
  fee: 5,
};

const sell: TradeRecord = {
  id: "t2",
  symbol: "300750",
  name: "宁德时代",
  type: "sell",
  date: "2026-12-30",
  shares: 500,
  price: 168.5,
  fee: 6,
};

test("tradeRefSentence：买卖 / 分红 / 送转 / 期初 / 未知类型、格式化与缺字段不伪造 0", () => {
  assert.equal(tradeRefSentence(buy), "以 18.62 元买入 1,000 股");
  assert.equal(tradeRefSentence(sell), "以 168.5 元卖出 500 股");

  assert.equal(tradeRefSentence({ ...buy, type: "dividend", amount: 320 }), "现金分红到账 320 元");
  assert.equal(tradeRefSentence({ ...buy, type: "split", ratio: 1.5 }), "每 1 股变为 1.5 股");
  assert.equal(
    tradeRefSentence({ ...buy, type: "opening", shares: 1000, price: 12.5 }),
    "期初持仓 1,000 股 · 成本 12.5 元",
  );

  // 数字格式：股数 / 金额最多 2 位，价格最多 3 位，未填不显示 0 / NaN
  assert.equal(formatTradeShares(1234.567), "1,234.57");
  assert.equal(formatTradePrice(18.6254), "18.625");
  assert.equal(formatTradePrice(168.5), "168.5");
  assert.equal(formatTradeAmount(1234.5), "1,234.5");
  assert.equal(formatTradeShares(null), null);
  assert.equal(formatTradePrice(undefined), null);

  assert.equal(
    tradeRefSentence({ ...buy, shares: null, price: 18.62 }),
    "以 18.62 元买入",
  );
  assert.equal(
    tradeRefSentence({ ...buy, shares: 1000, price: null }),
    "买入 1,000 股",
  );
  assert.equal(
    tradeRefSentence({ ...buy, shares: null, price: null }),
    "买入 · 成交明细未记录",
  );
  assert.equal(
    tradeRefSentence({ ...buy, type: "dividend", amount: null }),
    "现金分红到账 · 金额未记录",
  );
  assert.equal(
    tradeRefSentence({ ...buy, type: "split", ratio: null }),
    "送转/拆股 · 比例未记录",
  );
  assert.equal(
    tradeRefSentence({ ...buy, type: "opening", shares: null, price: null }),
    "期初持仓 · 数量与成本未记录",
  );
  assert.equal(
    tradeRefSentence({ ...buy, type: "weird", shares: 10, price: 2 }),
    "weird · 10 股 · 2 元",
  );
  for (const text of [
    tradeRefSentence({ ...buy, shares: null, price: 18.62 }),
    tradeRefSentence({ ...buy, shares: null, price: null }),
    tradeRefSentence({ ...buy, type: "dividend", amount: null }),
  ]) {
    assert.doesNotMatch(text, /(?:^|\D)0(?:\.0+)?(?:\D|$)|NaN/, `缺字段不应显示 0 / NaN：${text}`);
  }

  // 结构化字段
  const parts = tradeRefParts(buy);
  assert.equal(parts.action, "buy");
  assert.equal(parts.actionLabel, "买入");
  assert.equal(parts.tone, "buy");
  assert.equal(parts.stockLabel, "紫金矿业");
  assert.equal(parts.symbol, "601899");
  assert.equal(parts.dateText, "2026-12-29");
  assert.equal(parts.sentence, "以 18.62 元买入 1,000 股");
  assert.equal(tradeRefParts(sell).tone, "sell");
  assert.equal(tradeRefParts({ ...buy, type: "dividend" }).tone, "neutral");
  assert.equal(tradeRefParts(null).sentence, "交易记录");

  // 列表 hover / aria 摘要
  assert.equal(tradeRefHoverSummary(buy), "买入 紫金矿业 1,000 股 @ 18.62");
  assert.equal(tradeRefHoverSummary(sell), "卖出 宁德时代 500 股 @ 168.5");
  assert.equal(
    tradeRefHoverSummary({ ...buy, type: "dividend", amount: 320 }),
    "紫金矿业 · 现金分红到账 320 元",
  );
});

test("tradeRefSentence 隐私模式：只遮价格 / 股数 / 金额，日期 / 方向 / 股票不遮；送转比例不遮", () => {
  assert.equal(tradeRefSentence(buy, true), "以 •••• 元买入 •••• 股");
  assert.equal(tradeRefSentence(sell, true), "以 •••• 元卖出 •••• 股");
  assert.equal(
    tradeRefSentence({ ...buy, type: "dividend", amount: 320 }, true),
    "现金分红到账 •••• 元",
  );
  assert.equal(
    tradeRefSentence({ ...buy, type: "opening", shares: 1000, price: 12.5 }, true),
    "期初持仓 •••• 股 · 成本 •••• 元",
  );
  assert.equal(
    tradeRefSentence({ ...buy, type: "split", ratio: 1.5 }, true),
    "每 1 股变为 1.5 股",
  );
  assert.doesNotMatch(tradeRefSentence(buy, true), /18\.62|1,000/);
  assert.equal(tradeRefHoverSummary(buy, true), "买入 紫金矿业 •••• 股 @ ••••");
  assert.equal(tradeRefHoverSummary(sell, true), "卖出 宁德时代 •••• 股 @ ••••");

  const parts = tradeRefParts(buy, true);
  assert.equal(parts.stockLabel, "紫金矿业");
  assert.equal(parts.dateText, "2026-12-29");
  assert.equal(parts.actionLabel, "买入");
});

test("mergeTradeRecords / parseCreatedTrade：去重、按日期倒序、解析 trade_add 结果", () => {
  const merged = mergeTradeRecords([sell], [buy, { ...buy, shares: 2000 }]);
  assert.deepEqual(merged.map((t) => t.id), ["t2", "t1"]);
  assert.equal(merged.find((t) => t.id === "t1")?.shares, 2000);

  assert.deepEqual(parseCreatedTrade({ trade: { ...buy, created_at: "2026-12-29T10:00:00Z" } })?.id, "t1");
  assert.equal(parseCreatedTrade({ trade: { symbol: "601899", type: "buy", date: "2026-12-29" } }), null, "缺 id 不认");
  assert.equal(parseCreatedTrade(null), null);
});

test("createTradeRecord：校验失败不写台账；成功解析新交易并更新缓存；刷新失败保留新记录", async () => {
  const origAct = backend.holdingsAct;
  const origKind = backend.ledgerKind;
  const calls: unknown[] = [];
  try {
    // 1) 校验失败：抛给界面看的错误文字，不调后端
    const bad: TradeForm = {
      ...emptyTradeForm("buy"),
      account: "默认账户",
      symbol: "601899",
      name: "紫金矿业",
      date: "2026-12-29",
      shares: "0",
      price: "18.62",
    };
    await assert.rejects(() => createTradeRecord(bad), /买入数量要大于 0/);
    assert.equal(calls.length, 0);

    // 2) 成功：POST /view/holdings { action: "trade_add", method, record }，并入缓存
    let seq = 0;
    backend.holdingsAct = (async (body: Record<string, unknown>) => {
      calls.push(body);
      seq += 1;
      const record = body.record as Record<string, unknown>;
      const saved = {
        id: `t-new-${seq}`,
        symbol: record.symbol,
        name: record.name,
        account: record.account,
        type: record.type,
        date: record.date,
        shares: record.shares,
        price: record.price,
        fee: null,
        amount: null,
        ratio: null,
        created_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:00:00Z",
      };
      return { result: { trade: saved }, view: {} as never };
    }) as typeof backend.holdingsAct;
    const listed: TradeRecord[] = [
      { id: "t-old", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-12-20", shares: 100, price: 1500 },
    ];
    backend.ledgerKind = (async () => listed) as typeof backend.ledgerKind;

    const form: TradeForm = {
      ...emptyTradeForm("buy"),
      account: "默认账户",
      symbol: "sh601899",
      name: "紫金矿业",
      date: "2026-12-29",
      shares: "1000",
      price: "18.62",
      fee: "",
      note: "  复盘买入  ",
    };
    const saved = await createTradeRecord(form);
    assert.equal(saved.id, "t-new-1");
    assert.equal(saved.symbol, "601899");
    assert.equal(saved.name, "紫金矿业");
    assert.equal(saved.shares, 1000);
    assert.equal(saved.price, 18.62);

    assert.equal(calls.length, 1);
    const sent = calls[0] as {
      action: string; method: string; record: Record<string, unknown>;
    };
    assert.equal(sent.action, "trade_add");
    assert.equal(sent.method, "average");
    assert.equal(sent.record.symbol, "601899");
    assert.equal(sent.record.type, "buy");
    assert.equal(sent.record.date, "2026-12-29");
    assert.equal(sent.record.shares, 1000);
    assert.equal(sent.record.price, 18.62);
    assert.equal(sent.record.name, "紫金矿业");
    assert.equal(sent.record.account, "默认账户");
    assert.equal(sent.record.note, "复盘买入");
    assert.ok(!("fee" in sent.record), "没填费用不伪造 0");

    assert.ok(cachedTrades().some((t) => t.id === "t-new-1"), "新记录进入缓存");
    assert.equal(findCachedTrade("t-new-1")?.shares, 1000);

    // 3) 刷新失败：仍返回新记录，缓存保留它，不丢之前记录
    backend.ledgerKind = (async () => {
      throw new Error("台账暂时读不了");
    }) as typeof backend.ledgerKind;
    const offline = await createTradeRecord({
      ...emptyTradeForm("sell"),
      account: "默认账户",
      symbol: "300750",
      name: "宁德时代",
      date: "2026-12-30",
      shares: "500",
      price: "168.5",
    });
    assert.equal(offline.id, "t-new-2");
    assert.equal(findCachedTrade("t-new-2")?.name, "宁德时代");
    assert.ok(cachedTrades().some((t) => t.id === "t-new-1"), "刷新失败不冲掉之前缓存");

    // 4) 后端写入成功但结果缺 id：抛错，不把坏记录写进缓存
    backend.holdingsAct = (async () => ({
      result: { trade: { symbol: "601899", type: "buy", date: "2026-12-29" } },
      view: {} as never,
    })) as typeof backend.holdingsAct;
    await assert.rejects(
      () => createTradeRecord({
        ...emptyTradeForm("buy"),
        account: "默认账户",
        symbol: "601899",
        date: "2026-12-29",
        shares: "100",
        price: "10",
      }),
      /有效编号/,
    );
  } finally {
    backend.holdingsAct = origAct;
    backend.ledgerKind = origKind;
  }
});

test("内联添加表单：默认日期 / 股票目录名称补全 / Date 校验回退今天", async () => {
  await withRenderer(async (r) => {
    const { initialTradeForm, directoryNameFor } = await r.load(
      "/src/verticals/finance/reviewNotes/InlineTradeForm.tsx",
    );
    assert.equal(initialTradeForm("2026-12-29").date, "2026-12-29");
    assert.equal(initialTradeForm("2026-12-29").type, "buy");
    assert.equal(initialTradeForm("2026-02-30").date, localTodayIso());
    assert.equal(initialTradeForm("").date, localTodayIso());
    assert.equal(initialTradeForm(undefined).date, localTodayIso());
    assert.equal(
      directoryNameFor("sh601899", [{ symbol: "601899", name: "紫金矿业" }]),
      "紫金矿业",
    );
    assert.equal(directoryNameFor("00700.HK", [{ symbol: "00700.HK", name: "腾讯控股" }]), "腾讯控股");
    assert.equal(directoryNameFor("600000", [{ symbol: "601899", name: "紫金矿业" }]), "");
  });
});

test("RefPickerView 内联添加交易记录（SSR）：入口按钮、表单字段、隐私输入、保存中 / 错误态", async () => {
  await withRenderer(async (r) => {
    const { RefPickerView } = await r.load("/src/verticals/finance/reviewNotes/RefPicker.tsx");
    const props = {
      refs: [{ type: "trade", trade_id: "t1" }],
      tradeState: { loading: false, error: "", trades: [buy] },
      onRemove: () => {},
      onPickTrade: () => {},
      defaultDate: "2026-12-29",
      initialAdding: true,
      stockDirectory: [{ symbol: "601899", name: "紫金矿业" }],
    };
    const html = r.html(RefPickerView, props);
    const text = textOf(html);

    // 入口按钮与展开态
    assert.match(html, /aria-label="添加交易记录"/);
    assert.match(html, /aria-expanded="true"[^>]*aria-label="添加交易记录"|aria-label="添加交易记录"[^>]*aria-expanded="true"/);
    assert.match(text, /添加交易记录/);
    assert.match(html, /aria-controls="ref-picker-new-trade"/);
    assert.match(html, /id="ref-picker-new-trade"/);

    // 表单字段：类型 / 日期默认复盘日 / 股票搜索 / 名称 / 数量 / 成交价 / 费用 / 备注
    assert.match(html, /aria-label="添加交易记录表单"/);
    assert.match(html, /role="radiogroup" aria-label="交易类型"/);
    for (const label of ["买入", "卖出", "现金分红", "送转 / 拆股", "期初持仓"]) {
      assert.ok(text.includes(label), `缺少类型选项 ${label}`);
    }
    assert.match(html, /role="radio" aria-checked="true"[^>]*>买入<\/button>/);
    assert.match(html, /aria-label="交易日期"[^>]*value="2026-12-29"|value="2026-12-29"[^>]*aria-label="交易日期"/);
    assert.match(html, /aria-label="股票代码"/);
    assert.match(html, /aria-label="公司名称"/);
    assert.match(html, /aria-label="数量（股）"/);
    assert.match(html, /aria-label="成交价"/);
    assert.match(html, /aria-label="费用（选填）"/);
    assert.match(html, /aria-label="流水备注"/);
    assert.match(html, /<button[^>]*type="submit"[^>]*>[\s\S]*?保存并引用/);
    assert.match(text, /取消/);
    assert.doesNotMatch(text, /股票引用|搜索股票并引用/);
    assert.doesNotMatch(html, /role="dialog"/, "内联表单不是弹窗");

    // 隐私模式：数字输入框用密码样式
    const hiddenHtml = r.html(RefPickerView, { ...props, hide: true });
    assert.match(hiddenHtml, /-webkit-text-security:disc/);
    assert.ok((hiddenHtml.match(/-webkit-text-security:disc/g) ?? []).length >= 3, "股数 / 价格 / 费用输入遮成圆点");
    assert.match(textOf(hiddenHtml), /••••/);

    // 保存中 / 保存失败
    const busyHtml = r.html(RefPickerView, { ...props, creating: true });
    const busyText = textOf(busyHtml);
    assert.match(busyText, /保存中…/);
    const submitTag = busyHtml.match(/<button[^>]*type="submit"[^>]*>/)?.[0] ?? "";
    assert.match(submitTag, /disabled=""/);

    const errHtml = r.html(RefPickerView, { ...props, createError: "台账写入失败，请重试" });
    assert.match(textOf(errHtml), /台账写入失败，请重试/);
    assert.match(errHtml, /role="alert"/);

    // 未展开时只有入口按钮，不渲染表单
    const closedHtml = r.html(RefPickerView, { ...props, initialAdding: false });
    assert.match(closedHtml, /aria-expanded="false"[^>]*aria-label="添加交易记录"|aria-label="添加交易记录"[^>]*aria-expanded="false"/);
    assert.doesNotMatch(textOf(closedHtml), /保存并引用/);
    assert.doesNotMatch(closedHtml, /id="ref-picker-new-trade"/);
  });
});

test("NoteCard 卡片视图：交易引用最多展示 2 条 + +N，缺失不暴露编号", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const { NoteCard } = await r.load("/src/verticals/finance/reviewNotes/NoteCard.tsx");
    const note = {
      id: "n-many",
      kind: "复盘",
      title: "多笔交易引用",
      content: "",
      ts: Date.parse("2026-12-29T12:00:00+08:00"),
      category: "review",
      reviewDate: "2026-12-29",
      tags: [],
      refs: [
        { type: "trade", trade_id: "t1" },
        { type: "trade", trade_id: "t-missing" },
        { type: "trade", trade_id: "t2" },
      ],
      attachments: [],
    };
    const html = r.html(
      () => createElement(MemoryRouter, null, createElement(NoteCard, { note, trades: [buy, sell] })),
      {},
    );
    const text = textOf(html);
    assert.match(text, /交易引用 3/);
    assert.match(text, /以 18.62 元买入 1,000 股/);
    assert.match(text, /交易记录已删除/);
    assert.match(text, /\+1/);
    assert.match(html, /aria-label="还有 1 条交易引用"/);
    assert.doesNotMatch(text, /t-missing/);
    assert.doesNotMatch(html, /href="\/trade\//, "卡片里的交易引用是紧凑展示，不整卡跳转");
  });
});
