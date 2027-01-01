// 个股详情页:纯展示组件 SSR 渲染断言 + 行情/笔记/交易筛选纯函数。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import {
  findQuote, fmtAmountYuan, fmtPct, noteDateText, noteMatchesStock, notesForStock, tradesForStock,
} from "../src/verticals/finance/stockDetail/helpers.ts";

const noop = () => {};

const QUOTE = {
  name: "贵州茅台", price: 1500, last_close: 1463.41, change_pct: 2.5, market: "CN", currency: "CNY",
  pe_ttm: 25, pb: 8, mcap_yi: 18000, turnover_pct: 1.5, limit_up: 1609.83, limit_down: 1317.13,
  float_mcap_yi: 18000, amount_yuan: 123000000, quote_time: "20261030150000",
  fetched_at: "2026-12-30T10:00:00Z", stale: true, stale_reason: "上游超时",
};

const NOTES = [
  { id: "n1", kind: "复盘", title: "茅台 2026 复盘", content: "", ts: Date.UTC(2026, 11, 30), refs: [{ type: "stock", symbol: "600519" }] },
  { id: "n2", kind: "复盘", title: "按顶层 symbol 关联", content: "", ts: Date.UTC(2026, 11, 29), symbol: "sh600519", review_date: "2026-12-29" },
  { id: "n3", kind: "复盘", title: "别的股票", content: "", ts: Date.UTC(2026, 11, 28), refs: [{ type: "stock", symbol: "000001" }] },
  { id: "n4", kind: "复盘", title: "交易引用不是股票", content: "", ts: Date.UTC(2026, 11, 28), refs: [{ type: "trade", trade_id: "t1" }] },
];

const TRADES = [
  {
    id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-12-30",
    shares: 100, price: 1500.5, fee: 5.3, broker: "世纪证券", source_ref: "sjzq1:abc",
    created_at: "2026-12-30T10:00:00Z",
  },
  {
    id: "t2", symbol: "sh600519", name: "贵州茅台", type: "dividend", date: "2026-12-20",
    amount: 320.5, created_at: "2026-12-20T09:00:00Z",
  },
  {
    id: "t3", symbol: "000001", name: "平安银行", type: "buy", date: "2026-12-30",
    shares: 1000, price: 10, fee: 1, created_at: "2026-12-30T09:00:00Z",
  },
];

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    symbol: "600519",
    name: "贵州茅台",
    quote: QUOTE,
    quoteLoading: false,
    quoteError: null,
    quoteRefreshing: false,
    onRefreshQuote: noop,
    inWatch: false,
    watchBusy: false,
    watchError: null,
    onToggleWatch: noop,
    notes: notesForStock(NOTES as any, "600519"),
    trades: tradesForStock(TRADES as any, "600519"),
    tradesLoading: false,
    tradesError: null,
    onRetryTrades: noop,
    hide: false,
    onBack: noop,
    ...overrides,
  };
}

async function withView(fn: (render: (props: Record<string, unknown>) => Promise<{ html: string; text: string }>, r: any) => Promise<void>) {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const mod = await r.load("/src/verticals/finance/stockDetail/StockDetailView.tsx");
    const render = async (props: Record<string, unknown>) => {
      const html = r.html(() => createElement(MemoryRouter, null, createElement(mod.StockDetailView, props)), {});
      return { html, text: textOf(html) };
    };
    await fn(render, r);
  });
}

test("个股详情纯展示:头部名称/代码/市场、操作链接、行情字段、stale/取数时间与关联内容", async () => {
  await withView(async (render) => {
    const { html, text } = await render(baseProps());

    // 头部与操作
    for (const s of ["返回", "贵州茅台", "600519", "A股", "加自选", "去个股深挖", "写复盘笔记"]) {
      assert.ok(text.includes(s), `应出现「${s}」`);
    }
    assert.match(html, /href="\/research\?symbol=600519"/);
    assert.ok(
      html.includes(`href="/review-notes/new?stock=600519&amp;name=${encodeURIComponent("贵州茅台")}"`),
      "写复盘笔记链接带股票名称",
    );

    // 行情指标(全部非空) + fetched_at / stale 提示
    for (const s of ["现价", "1500.00", "涨跌幅", "+2.50%", "昨收", "1463.41", "市盈率TTM", "25.00",
      "市净率", "8.00", "总市值", "18000.00 亿", "成交额", "1.23 亿", "换手率", "1.50%",
      "涨停价", "1609.83", "跌停价", "1317.13", "取数时间 2026-12-30 10:00", "旧快照", "上游超时",
      "行情成交时间 20261030150000"]) {
      assert.ok(text.includes(s), `行情区应出现「${s}」`);
    }

    // 关联笔记:只显示引用这只股票的两条;链接与日期正确;不显示无关笔记
    assert.match(text, /茅台 2026 复盘/);
    assert.match(text, /2026-12-30/);
    assert.match(text, /按顶层 symbol 关联/);
    assert.match(text, /2026-12-29/);
    assert.doesNotMatch(text, /别的股票/);
    assert.doesNotMatch(text, /交易引用不是股票/);
    assert.match(html, /href="\/review-notes\/n1"/);
    assert.match(html, /href="\/review-notes\/n2"/);

    // 我的相关交易:只显示 600519 的两笔,链接到 /trade/:id,来源徽标 title 完整
    assert.match(text, /共 2 笔/);
    assert.match(html, /href="\/trade\/t1"/);
    assert.match(html, /href="\/trade\/t2"/);
    assert.doesNotMatch(html, /href="\/trade\/t3"/);
    assert.doesNotMatch(text, /平安银行/);
    for (const s of ["2026-12-30", "2026-12-20", "买入", "现金分红", "交割单", "自行上传",
      "数量 100 股", "成交价 1,500.5", "费用 5.3", "到账金额 320.5"]) {
      assert.ok(text.includes(s), `交易区应出现「${s}」`);
    }
    assert.match(html, /title="世纪证券 交割单"/);
    assert.match(html, /title="自行上传\/记录"/);
  });
});

test("个股详情纯展示:行情为 null 时全部显示「—」而非 0;加载/失败有明确文案;自选状态与错误", async () => {
  await withView(async (render) => {
    const empty = await render(baseProps({ quote: null, notes: [], trades: [] }));
    for (const s of ["现价 —", "涨跌幅 —", "昨收 —", "市盈率TTM —", "市净率 —", "总市值 —",
      "成交额 —", "换手率 —", "涨停价 —", "跌停价 —"]) {
      assert.ok(empty.text.includes(s), `空行情应显示「${s}」`);
    }
    assert.doesNotMatch(empty.text, /0\.00|NaN|undefined/);
    assert.match(empty.text, /还没有引用这只股票的复盘笔记/);
    assert.match(empty.text, /还没有这只股票的交易记录/);

    const loading = await render(baseProps({ quote: null, quoteLoading: true, trades: [], tradesLoading: true }));
    assert.match(loading.text, /行情加载中…/);
    assert.match(loading.text, /交易记录加载中…/);
    assert.doesNotMatch(loading.text, /还没有这只股票的交易记录/);

    const failed = await render(baseProps({ quote: null, quoteError: "行情接口超时", trades: [], tradesError: "台账读不了" }));
    assert.match(failed.text, /行情没取到：行情接口超时/);
    assert.match(failed.text, /交易记录没取到：台账读不了/);
    assert.match(failed.text, /重试/);

    const watched = await render(baseProps({ inWatch: true, watchError: "保存失败" }));
    assert.match(watched.text, /已自选/);
    assert.match(watched.html, /aria-pressed="true"/);
    assert.match(watched.text, /自选操作失败：保存失败/);

    const refreshing = await render(baseProps({ quoteRefreshing: true }));
    assert.match(refreshing.text, /刷新中…/);
    assert.match(refreshing.html, /aria-label="刷新行情"|title="手动重新获取行情"/);
  });
});

test("个股详情纯展示:隐私模式遮住交易数量/价格/金额,公开行情不受影响", async () => {
  await withView(async (render) => {
    const { html, text } = await render(baseProps({ hide: true }));
    assert.match(text, /••••/);
    for (const hidden of ["数量 100 股", "成交价 1,500.5", "费用 5.3", "到账金额 320.5"]) {
      assert.equal(text.includes(hidden), false, `隐私模式不应显示「${hidden}」`);
    }
    assert.match(text, /数量 •••• 股/);
    assert.match(text, /成交价 ••••/);
    assert.match(text, /到账金额 ••••/);
    // 日期、类型、来源徽标、名称仍可见;公开行情也不遮
    for (const visible of ["2026-12-30", "买入", "交割单", "贵州茅台", "1500.00", "+2.50%"]) {
      assert.ok(text.includes(visible), `隐私模式仍应显示「${visible}」`);
    }
    assert.ok(html.includes("••••"));
  });
});

test("个股详情纯展示:港股/美股市场标签与无效代码空状态", async () => {
  await withView(async (render, r) => {
    const hk = await render(baseProps({ symbol: "00700.HK", name: "腾讯控股", quote: null, notes: [], trades: [] }));
    assert.match(hk.text, /腾讯控股/);
    assert.match(hk.text, /00700\.HK/);
    assert.match(hk.text, /港股/);

    const us = await render(baseProps({ symbol: "AAPL", name: "苹果", quote: null, notes: [], trades: [] }));
    assert.match(us.text, /美股/);

    const mod = await r.load("/src/verticals/finance/stockDetail/StockDetailView.tsx");
    const invalidHtml = r.html(mod.StockInvalidView, {
      value: "不存在的代码",
      search: createElement("input", { "aria-label": "搜索要查看的股票" }),
      onBack: noop,
    });
    const invalidText = textOf(invalidHtml);
    assert.match(invalidText, /没有找到这只股票/);
    assert.match(invalidText, /不存在的代码/);
    assert.match(invalidHtml, /aria-label="搜索要查看的股票"/);
    assert.doesNotMatch(invalidHtml, /href="\/stock\//);

    // 容器路由:无效代码直接进空状态并给出搜索框
    const { MemoryRouter, Routes, Route } = await r.load("react-router-dom");
    const { StockDetail } = await r.load("/src/verticals/finance/pages/StockDetail.tsx");
    const pageHtml = r.html(
      () => createElement(
        MemoryRouter,
        { initialEntries: ["/stock/not-a-code"] },
        createElement(Routes, null, createElement(Route, { path: "/stock/:symbol", element: createElement(StockDetail) })),
      ),
      {},
    );
    assert.match(textOf(pageHtml), /没有找到这只股票/);
    assert.match(pageHtml, /aria-label="搜索要查看的股票"/);
  });
});

test("个股详情纯函数:行情 key 规范化匹配、笔记/交易结构容错筛选、金额格式", () => {
  assert.equal(findQuote({ "sh600519": QUOTE as any }, "600519")?.name, "贵州茅台");
  assert.equal(findQuote({ "hk700": { name: "腾讯控股" } as any }, "00700.HK")?.name, "腾讯控股");
  assert.equal(findQuote({ "600519": QUOTE as any }, "000001"), null);
  assert.equal(findQuote(null, "600519"), null);

  assert.equal(noteMatchesStock(NOTES[0], "600519"), true);
  assert.equal(noteMatchesStock(NOTES[1], "600519"), true);
  assert.equal(noteMatchesStock(NOTES[2], "600519"), false);
  assert.equal(noteMatchesStock(NOTES[3], "600519"), false);
  assert.equal(noteMatchesStock(null, "600519"), false);
  assert.deepEqual(notesForStock(NOTES as any, "sh600519").map((n) => n.id), ["n1", "n2"]);
  assert.deepEqual(tradesForStock(TRADES as any, "600519").map((t) => t.id), ["t1", "t2"]);
  assert.deepEqual(tradesForStock(TRADES as any, "invalid"), []);

  // 自动股票标签：正文写名称 / 代码也能关联；目录与当前名称别名都能补全名称匹配
  const autoNotes = [
    { id: "a1", kind: "复盘", title: "紫金矿业放量", content: "", ts: 1 },
    { id: "a2", kind: "复盘", title: "盘面观察", content: "关注 300308 以及贵州茅台", ts: 2 },
    { id: "a3", kind: "复盘", title: "另外一只", content: "宁德时代", ts: 3 },
  ];
  const directory = [
    { symbol: "601899", name: "紫金矿业" },
    { symbol: "300308", name: "中际旭创" },
    { symbol: "600519", name: "贵州茅台" },
    { symbol: "300750", name: "宁德时代" },
  ];
  assert.equal(noteMatchesStock(autoNotes[0], "601899", { directory }), true);
  assert.equal(noteMatchesStock(autoNotes[0], "601899"), false, "无目录 / 名称时不能凭中文名猜");
  assert.equal(noteMatchesStock(autoNotes[1], "300308", { directory }), true);
  assert.equal(noteMatchesStock(autoNotes[1], "600519", { directory }), true);
  assert.equal(noteMatchesStock(autoNotes[1], "600519"), false);
  assert.equal(noteMatchesStock(autoNotes[1], "600519", { name: "贵州茅台" }), true, "传入 name 作为已知别名");
  assert.equal(noteMatchesStock(autoNotes[2], "300750", { name: "宁德时代" }), true);
  assert.deepEqual(notesForStock(autoNotes as any, "601899", { directory }).map((n) => n.id), ["a1"]);
  assert.deepEqual(notesForStock(autoNotes as any, "300308", { directory }).map((n) => n.id), ["a2"]);
  assert.deepEqual(
    notesForStock(autoNotes as any, "600519", { directory, name: "贵州茅台" }).map((n) => n.id),
    ["a2"],
  );
  assert.deepEqual(notesForStock(autoNotes as any, "999999", { directory }), []);

  assert.equal(noteDateText(NOTES[0]), "2026-12-30");
  assert.equal(noteDateText(NOTES[1]), "2026-12-29");
  assert.equal(noteDateText({ ts: 0 }), "");
  assert.equal(fmtPct(2.5), "+2.50%");
  assert.equal(fmtPct(-2.5), "-2.50%");
  assert.equal(fmtPct(null), "—");
  assert.equal(fmtAmountYuan(123000000), "1.23 亿");
  assert.equal(fmtAmountYuan(123456), "12.35 万");
  assert.equal(fmtAmountYuan(500), "500.00 元");
  assert.equal(fmtAmountYuan(null), "—");
});
