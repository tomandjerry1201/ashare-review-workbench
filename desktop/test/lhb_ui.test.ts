// 龙虎榜界面测试:用 vite SSR 把纯展示组件渲染成 HTML,断言用户看得到什么(文案 / 表格内容 / 缺值「—」/ 不荐股)。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { LHB_STYLE_FIXTURE } from "./helpers/lhbStyleFixture.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

const noop = () => {};

async function withView(fn: (render: (file: string, name: string, props: Record<string, unknown>) => Promise<{ html: string; text: string }>) => Promise<void>) {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const cache = new Map<string, Record<string, any>>();
    const load = async (file: string) => {
      if (!cache.has(file)) cache.set(file, await r.load(`/src/verticals/finance/lhb/${file}`));
      return cache.get(file)!;
    };
    const render = async (file: string, name: string, props: Record<string, unknown>) => {
      const mod = await load(file);
      const html = r.html(() => createElement(MemoryRouter, null, createElement(mod[name], props)), {});
      return { html, text: textOf(html) };
    };
    await fn(render);
  });
}

/** 带 data-side 的金额元素(span / td / b),用于断言买红卖绿 */
function sideTags(html: string, side: "buy" | "sell"): string[] {
  return html.match(new RegExp(`<(span|td|b)\\b[^>]*data-side="${side}"[^>]*>[\\s\\S]*?<\\/\\1>`, "g")) ?? [];
}

/** 按 aria-label 找开始标签(用于缩放按钮 disabled 判断) */
function buttonByAria(html: string, label: string): string {
  return html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? "";
}

/* ---------------- 夹具 ---------------- */

const NO_ADVICE = /建议买入|推荐买入|目标价|建议卖出|择时买入/;

const seatA = { id: "s1", name: "华泰证券股份有限公司深圳益田路荣超商务中心证券营业部", short_name: "益田路", kind: "营业部" };
const seatB = { id: "s2", name: "中国银河证券股份有限公司绍兴证券营业部", short_name: "绍兴", kind: "营业部" };
const seatC = { id: "s3", name: "东方财富证券股份有限公司拉萨团结路第二证券营业部", short_name: "拉萨团结路", kind: "营业部" };

const REASON_1 = {
  reason_raw: "日涨幅偏离值达到7%的前5只证券",
  reason_norm: "涨幅偏离",
  lhb_buy_amount: 250000000,
  lhb_sell_amount: 80000000,
  lhb_net_amount: 170000000,
  net_ratio: 10.0962,
  deal_ratio: 12.5,
  d1_chg: 3.21,
  d2_chg: -1.2,
  d5_chg: -2.5,
  d10_chg: 4.8,
  buy_seat_count: 5,
  sell_seat_count: 4,
  explain: "收盘涨幅 10.10%，偏离值达到上榜标准",
};
const REASON_2 = {
  ...REASON_1,
  reason_raw: "连续三个交易日内收盘价格涨幅偏离值累计达到20%",
  reason_norm: "三日累计偏离",
  lhb_buy_amount: 300000000,
  lhb_sell_amount: 100000000,
  lhb_net_amount: 200000000,
  explain: null,
};

const STOCK_1 = {
  code: "002369",
  name: "卓翼科技",
  market: "SZ",
  board_type: "主板",
  is_st: false,
  is_gem_or_star: false,
  close: 12.34,
  pct_chg: 10.0962,
  turnover_rate: 15.2,
  amount: 1234567890,
  float_market_cap: 5600000000,
  lhb_buy_amount: 250000000,
  lhb_sell_amount: 80000000,
  lhb_net_amount: 170000000,
  lhb_total_amount: 330000000,
  net_ratio: 10.0962,
  deal_ratio: 12.5,
  d1_chg: 3.21,
  d2_chg: -1.2,
  d5_chg: -2.5,
  d10_chg: 4.8,
  buy_seat_count: 5,
  sell_seat_count: 4,
  primary_reason: "日涨幅偏离值达到7%的前5只证券",
  reasons: [REASON_1, REASON_2],
  institution: { inst_buy_count: 2, inst_sell_count: 1, inst_buy_amount: 90000000, inst_sell_amount: 30000000, inst_net_amount: 60000000 },
  top_buy_seats: [
    { seat_id: "s1", seat_name: seatA.name, short_name: seatA.short_name, buy_amount: 120000000, sell_amount: 0, net_amount: 120000000 },
    { seat_id: "s2", seat_name: seatB.name, short_name: seatB.short_name, buy_amount: 80000000, sell_amount: 0, net_amount: 80000000 },
  ],
  top_sell_seats: [
    { seat_id: "s3", seat_name: seatC.name, short_name: seatC.short_name, buy_amount: 0, sell_amount: 60000000, net_amount: -60000000 },
  ],
};
const STOCK_2 = {
  code: "000001",
  name: "平安银行",
  market: "SZ",
  board_type: null,
  close: 10.5,
  pct_chg: null,
  turnover_rate: null,
  amount: null,
  float_market_cap: null,
  lhb_buy_amount: null,
  lhb_sell_amount: null,
  lhb_net_amount: null,
  lhb_total_amount: null,
  net_ratio: null,
  deal_ratio: null,
  d1_chg: null,
  d2_chg: null,
  d5_chg: null,
  d10_chg: null,
  buy_seat_count: null,
  sell_seat_count: null,
  primary_reason: null,
  reasons: [],
  institution: null,
};

const DAILY = {
  date: "2026-12-30",
  first_date: "2026-10-01",
  latest_date: "2026-12-31",
  prev_date: "2026-12-29",
  next_date: null,
  covered: true,
  trading_day: true,
  counts: { stocks: 2, events: 3, net_buy_stocks: 1, net_sell_stocks: 1, total_buy: 550000000, total_sell: 270000000 },
  stocks: [STOCK_1, STOCK_2],
  notes: ["金额单位为元，页面按亿 / 万换算。", "龙虎榜为交易所公开披露数据，仅用于复盘。"],
  money_unit: "yuan",
  generated_at: "2026-12-30T19:30:00+08:00",
};

const STOCK_DETAIL = {
  date: "2026-12-30",
  code: "002369",
  name: "卓翼科技",
  events: [REASON_1, REASON_2],
  institution: STOCK_1.institution,
  seats: {
    buy: [
      {
        seat_id: "s1", seat_name: seatA.name, short_name: seatA.short_name, seat_kind: "营业部", side: "BUY", rank: 1,
        buy_amount: 120000000, sell_amount: 0, net_amount: 120000000, buy_ratio: 36.5, sell_ratio: 0, reason_raw: REASON_1.reason_raw,
      },
      {
        seat_id: "s2", seat_name: seatB.name, short_name: seatB.short_name, seat_kind: "营业部", side: "BUY", rank: 2,
        buy_amount: 70000000, sell_amount: 0, net_amount: 70000000, buy_ratio: 20.1, sell_ratio: 0, reason_raw: REASON_1.reason_raw,
      },
    ],
    sell: [
      {
        seat_id: "s3", seat_name: seatC.name, short_name: seatC.short_name, seat_kind: "营业部", side: "SELL", rank: 1,
        buy_amount: 0, sell_amount: 60000000, net_amount: -60000000, buy_ratio: 0, sell_ratio: 30.1, reason_raw: REASON_1.reason_raw,
      },
    ],
  },
  notes: ["上榜原因原文来自交易所披露。"],
  money_unit: "yuan",
  generated_at: "2026-12-30T19:30:00+08:00",
};

const SEAT_SUM_1 = {
  ...seatA, first_date: "2026-10-08", last_date: "2026-12-30", trade_days: 12, event_count: 18,
  buy_count: 15, sell_count: 5, buy_amount: 1234567890, sell_amount: 456789000, net_amount: 777778890,
};
const SEAT_SUM_2 = {
  ...seatB, first_date: null, last_date: "2026-12-29", trade_days: 3, event_count: 4,
  buy_count: 2, sell_count: 2, buy_amount: 50000000, sell_amount: 80000000, net_amount: -30000000,
};
const SEATS = {
  total: 12, page: 1, page_size: 20, page_count: 2, q: "", sort: "activity", order: "desc",
  seats: [SEAT_SUM_1, SEAT_SUM_2],
  notes: ["席位按营业部 / 机构专用归类。"],
  money_unit: "yuan",
  generated_at: "2026-12-30T19:30:00+08:00",
};

const DETAIL = {
  seat: seatA,
  summary: {
    first_date: "2026-10-08", last_date: "2026-12-30", trade_days: 12, event_count: 18,
    buy_count: 15, sell_count: 5, buy_amount: 1234567890, sell_amount: 456789000, net_amount: 777778890, active_months: 3,
    stock_count: 128,
  },
  style: {
    board_types: [{ label: "主板", count: 12, share: 0.6 }, { label: "创业板", count: 6, share: 0.3 }, { label: "科创板", count: 2, share: 0.1 }],
    avg_pct_chg: 2.34, avg_turnover: 8.2, avg_float_market_cap: 5600000000, avg_buy_amount: 120000000, avg_net_amount: 34000000,
    labels: [{ key: "focus", label: "风格标签", value: "追涨强势股" }],
    ...LHB_STYLE_FIXTURE,
  },
  premium: {
    d1: { avg: 1.2, median: 0.5, win_rate: 0.555, sample: 20, missing: 2 },
    d2: { avg: 2.4, median: 1.1, win_rate: 0.6, sample: 18, missing: 4 },
    d5: { avg: null, median: null, win_rate: null, sample: 0, missing: 22 },
    d10: { avg: -3.2, median: -2.5, win_rate: 0.352, sample: 15, missing: 7 },
    note: "上榜后涨跌幅口径参考东财；样本少于 5 次时不给均值。",
  },
  daily: [
    { date: "2026-11-02", buy_amount: 200000000, sell_amount: 100000000, net_amount: 100000000, events: 4 },
    { date: "2026-11-09", buy_amount: 200000000, sell_amount: 100000000, net_amount: 100000000, events: 4 },
    { date: "2026-12-14", buy_amount: 500000000, sell_amount: 150000000, net_amount: 350000000, events: 6 },
    { date: "2026-12-28", buy_amount: 334567890, sell_amount: 106789000, net_amount: 227778890, events: 4 },
  ],
  weekly: [
    { week: "2026-11-02", buy_amount: 200000000, sell_amount: 100000000, net_amount: 100000000, trade_days: 1, events: 4 },
    { week: "2026-11-09", buy_amount: 200000000, sell_amount: 100000000, net_amount: 100000000, trade_days: 1, events: 4 },
    { week: "2026-12-14", buy_amount: 500000000, sell_amount: 150000000, net_amount: 350000000, trade_days: 1, events: 6 },
    { week: "2026-12-28", buy_amount: 334567890, sell_amount: 106789000, net_amount: 227778890, trade_days: 1, events: 4 },
  ],
  monthly: [
    { month: "2026-11", buy_amount: 400000000, sell_amount: 200000000, net_amount: 200000000, trade_days: 2, events: 8 },
    { month: "2026-12", buy_amount: 834567890, sell_amount: 256789000, net_amount: 577778890, trade_days: 2, events: 10 },
  ],
  top_stocks: [
    {
      code: "002369", name: "卓翼科技", buy_count: 3, sell_count: 1, total_buy: 360000000, total_sell: 80000000,
      net_amount: 280000000, first_date: "2026-10-08", last_date: "2026-12-30", repeat_buy: true,
    },
    {
      code: "000001", name: "平安银行", buy_count: 1, sell_count: 0, total_buy: 50000000, total_sell: 0,
      net_amount: 50000000, first_date: "2026-12-01", last_date: "2026-12-01", repeat_buy: false,
    },
  ],
  notes: ["席位按公开营业部名称归类；金额单位元。"],
  money_unit: "yuan",
  generated_at: "2026-12-30T19:30:00+08:00",
};

const TRADE_1 = {
  date: "2026-12-30", code: "002369", name: "卓翼科技", board_type: "主板",
  buy_amount: 120000000, sell_amount: 0, net_amount: 120000000, side: "buy",
  reasons: ["日涨幅偏离值达到7%的前5只证券", "连续三个交易日内收盘价格涨幅偏离值累计达到20%"],
  primary_reason: "日涨幅偏离值达到7%的前5只证券",
  pct_chg: 10.0962, d1_chg: 3.21, d2_chg: null, d5_chg: -2.5, d10_chg: null,
};
const TRADE_2 = {
  date: "2026-12-29", code: "000001", name: "平安银行", board_type: null,
  buy_amount: 50000000, sell_amount: 50000000, net_amount: 0, side: "both",
  reasons: ["日振幅值达到15%的前5只证券"],
  primary_reason: null,
  pct_chg: null, d1_chg: null, d2_chg: null, d5_chg: null, d10_chg: null,
};
const TRADES = {
  seat: seatA, total: 25, page: 1, page_size: 20, page_count: 2, from: null, to: null, side: "all",
  trades: [TRADE_1, TRADE_2],
  money_unit: "yuan",
  generated_at: "2026-12-30T19:30:00+08:00",
};

const RELATED_1 = {
  seat: seatB, count: 4, common_stocks: 3, last_date: "2026-12-30",
  avg_lag_days: 0, max_lag_days: 0,
  examples: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", other_date: "2026-12-30", lag_days: 0 }],
};
const RELATED_2 = {
  seat: seatC, count: 2, common_stocks: 2, last_date: "2026-12-29",
  avg_lag_days: 1.5, max_lag_days: 3,
  examples: [{ date: "2026-12-29", code: "002369", name: "卓翼科技", other_date: "2026-12-30", lag_days: 1 }],
};
const RELATIONS = {
  seat: seatA, window: 20, same_day: [RELATED_1], follows: [RELATED_2], leads: [],
  notes: ["联动按同日 / 相邻交易日公开上榜记录统计。"],
  generated_at: "2026-12-30T19:30:00+08:00",
};

const PAIR = {
  a: seatA,
  b: seatB,
  window: 20,
  same_day: { count: 4, common_stocks: 3, last_date: "2026-12-30", avg_lag_days: 0, max_lag_days: 0, examples: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", lag_days: 0 }] },
  a_to_b: { count: 2, common_stocks: 2, last_date: "2026-12-29", avg_lag_days: 1.8, max_lag_days: 3, examples: [] },
  b_to_a: { count: 1, common_stocks: 1, last_date: "2026-12-28", avg_lag_days: 2.5, max_lag_days: 5, examples: [] },
  common_stocks: [{ code: "002369", name: "卓翼科技", a_buy_count: 3, b_buy_count: 2, last_date: "2026-12-30" }],
  shared_activity: [
    {
      date: "2026-12-30", code: "002369", name: "卓翼科技", seat: "a", side: "buy",
      buy_amount: 120000000, sell_amount: 0, net_amount: 120000000, primary_reason: "日涨幅偏离值达到7%的前5只证券",
    },
    {
      date: "2026-12-29", code: "002369", name: "卓翼科技", seat: "b", side: "sell",
      buy_amount: 0, sell_amount: 50000000, net_amount: -50000000, primary_reason: null,
    },
    {
      date: "2026-12-28", code: "002369", name: "卓翼科技", seat: "b", side: "both",
      buy_amount: 30000000, sell_amount: 20000000, net_amount: 10000000, primary_reason: "日振幅值达到15%的前5只证券",
    },
  ],
  timeline: [
    { date: "2026-12-30", code: "002369", name: "卓翼科技", type: "same_day", lag_days: 0 },
    { date: "2026-12-30", code: "002369", name: "卓翼科技", type: "a_to_b", b_date: "2026-12-29", lag_days: 1 },
  ],
  notes: ["只呈现历史共现，不代表协同。"],
  generated_at: "2026-12-30T19:30:00+08:00",
};

const WATCH = {
  date: "2026-12-30",
  today: "2026-12-31",
  is_today: false,
  fallback_to_latest: true,
  latest_date: "2026-12-30",
  first_date: "2026-10-01",
  watched: [{
    id: "w1", seat_id: "s1", seat_name: seatA.name, short_name: seatA.short_name,
    note: "老牌游资，重点观察", last_seen: "2026-12-30", trade_days: 12,
  }],
  matches: [{ seat_id: "s1", seat_name: seatA.name, short_name: seatA.short_name, trades: [TRADE_1] }],
  total_matches: 1,
  notes: ["每天 19:10 自动检查一次，程序没运行时会补跑。"],
  generated_at: "2026-12-31T09:00:00+08:00",
};

/* ---------------- 格式化纯函数 ---------------- */

test("龙虎榜格式化:元→亿/万、缺失显示「—」不显示 0、百分比带符号", async () => {
  const f = await import("../src/verticals/finance/lhb/format.ts");
  assert.equal(f.formatMoney(250000000), "2.50 亿");
  assert.equal(f.formatMoney(-80000000), "-8,000.00 万");
  assert.equal(f.formatMoney(1234567890), "12.35 亿");
  assert.equal(f.formatMoney(0), "0 元");
  assert.equal(f.formatMoney(null), "—");
  assert.equal(f.formatMoney(undefined), "—");
  assert.equal(f.formatSignedMoney(170000000), "+1.70 亿");
  assert.equal(f.formatSignedMoney(-170000000), "-1.70 亿");
  assert.equal(f.formatSignedMoney(null), "—");
  assert.equal(f.formatPct(10.0962), "+10.10%");
  assert.equal(f.formatPct(-2.5), "-2.50%");
  assert.equal(f.formatPct(0), "0.00%");
  assert.equal(f.formatPct(null), "—");
  assert.equal(f.formatPlainPct(55.5, 1), "55.5%");
  assert.equal(f.formatPlainPct(null), "—");
  assert.equal(f.formatRatePct(0.555, 1), "55.5%");
  assert.equal(f.formatRatePct(0.6, 1), "60.0%");
  assert.equal(f.formatRatePct(1, 1), "100.0%");
  assert.equal(f.formatRatePct(null), "—");
  assert.equal(f.shareWidth(0.6), 60);
  assert.equal(f.shareWidth(null), 0);
  assert.equal(f.formatCount(null), "—");
  assert.equal(f.formatCount(0), "0");
  assert.equal(f.pctColor(1), "text-danger");
  assert.equal(f.pctColor(-1), "text-success");
  assert.equal(f.pctColor(null), "text-muted-foreground");
  assert.equal(f.sideText("both"), "双向");
});

/* ---------------- 每日榜单 ---------------- */

test("每日榜单:渲染摘要 chip、卡片、席位胶囊、原因、机构、缺值「—」与展开明细;不出现荐股措辞", async () => {
  await withView(async (render) => {
    const { html, text } = await render("DailyTab.tsx", "DailyView", {
      data: DAILY,
      expanded: { "002369": { state: "done", data: STOCK_DETAIL }, "000001": { state: "failed", why: "东财超时" } },
      onToggle: noop,
      onRetryDetail: noop,
      onDateChange: noop,
      onAiDraft: noop,
      onExport: noop,
    });

    // 日期控制与状态
    assert.match(html, /aria-label="龙虎榜日期"/);
    for (const s of ["上一交易日", "下一交易日", "数据日期 2026-12-30", "最新有数据日 2026-12-31", "历史库已覆盖", "交易日", "显示 2 / 2 只"]) {
      assert.ok(text.includes(s), `应出现「${s}」`);
    }
    // 正常情况:notes 收进默认折叠的 details,原文仍在 DOM/页面文本中;warnings 不出现
    assert.match(text, /数据口径与说明（2 条）/);
    assert.match(text, /金额单位为元，页面按亿 \/ 万换算。/);
    assert.match(text, /龙虎榜为交易所公开披露数据，仅用于复盘。/);
    assert.match(html, /<details(?![^>]*\bopen\b)[^>]*>/);
    assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
    assert.doesNotMatch(text, /当前日期不在历史龙虎榜覆盖范围内|当前日期不是交易日/);
    // 筛选控件:真实 checkbox,默认显示创业板/科创板、隐藏 ST 股
    for (const s of ["显示创业板/科创板", "显示 ST 股", "导出图片"]) {
      assert.ok(text.includes(s), `应出现「${s}」`);
    }
    const labels = html.match(/<label[^>]*>[\s\S]*?<\/label>/g) ?? [];
    const gemLabel = labels.find((l) => l.includes("显示创业板/科创板")) ?? "";
    const stLabel = labels.find((l) => l.includes("显示 ST 股")) ?? "";
    assert.match(gemLabel, /type="checkbox"[^>]*checked=""/, "默认勾选显示创业板/科创板");
    assert.doesNotMatch(stLabel, /checked=""/, "默认不勾选显示 ST 股");
    // AI 预填按钮(有 draft 回调时显示)与提示文案
    assert.match(text, /让 AI 复盘今日榜单/);
    assert.match(text, /填入右上角「问 Agent」输入框，你可改后自行发送/);
    assert.match(html, /title="填入右上角「问 Agent」输入框，你可改后自行发送"/);
    assert.match(html, /aria-label="让 AI 复盘今日榜单（填入右上角「问 Agent」输入框，你可改后自行发送）"/);
    // 轻量摘要(筛选后重算 counts)
    for (const s of [
      "上榜 2 只", "事件 2 条", "净买入 1 只", "净卖出 0 只", "主事件合计买入 2.50 亿", "卖出 8,000.00 万",
      "净买第一 卓翼科技 +1.70 亿", "净卖第一 —",
    ]) {
      assert.ok(text.includes(s), `摘要应出现「${s}」`);
    }
    // 卡片:排名、股票、板块、涨跌幅/状态、次要指标、原因
    assert.match(html, /aria-label="排名 1"/);
    assert.match(text, /01/);
    assert.match(text, /卓翼科技/);
    assert.match(text, /002369/);
    assert.match(text, /SZ/);
    assert.match(text, /主板/);
    assert.match(text, /\+10\.10%/);
    assert.match(text, /涨停/);
    assert.match(text, /换手率 15\.20%/);
    assert.match(text, /12\.35 亿/);
    assert.match(text, /日涨幅偏离值达到7%的前5只证券/);
    assert.match(text, /共 2 条/);
    assert.match(html, /class="[^"]*text-danger[^"]*">\+10\.10%</);
    // 右侧净买额 + 展开按钮
    assert.match(text, /龙虎榜净买额/);
    assert.match(text, /\+1\.70 亿/);
    assert.match(html, /aria-expanded="true"/);
    assert.match(html, /aria-label="收起 卓翼科技 上榜明细"/);
    assert.match(html, /title="收起上榜明细"/);
    // 席位胶囊:买入红、卖出绿、简称+紧凑金额、title 含全名明细、点击跳席位页
    for (const s of ["益田路 +1.20亿", "绍兴 +8000万", "拉萨团结路 -6000万"]) {
      assert.ok(text.includes(s), `席位胶囊应出现「${s}」`);
    }
    assert.match(html, /title="[^"]*华泰证券股份有限公司深圳益田路荣超商务中心证券营业部[^"]*买入 1\.20 亿[^"]*卖出 0 元[^"]*净额 \+1\.20 亿[^"]*"/);
    assert.match(html, /class="[^"]*border-danger\/30[^"]*"/);
    assert.match(html, /class="[^"]*border-success\/30[^"]*"/);
    assert.match(html, /href="\/lhb\/seat\?seat=s1"/);
    assert.match(html, /href="\/lhb\/seat\?seat=s3"/);
    // 缺失值显示 —,不显示成 0;无席位胶囊时显示「展开查看席位明细」
    assert.match(text, /平安银行/);
    assert.match(text, /000001/);
    const row2Start = text.indexOf("平安银行");
    const row2 = text.slice(row2Start, row2Start + 220);
    assert.match(row2, /—/);
    assert.doesNotMatch(row2, /\+0\.00%|0\.00 亿|0 只/);
    // 展开明细
    for (const s of ["买入席位 Top5", "卖出席位 Top5", "益田路", "绍兴", "拉萨团结路", "机构买入次数", "机构净额", "+6,000.00 万"]) {
      assert.ok(text.includes(s), `展开明细应出现「${s}」`);
    }
    assert.match(text, /连续三个交易日内收盘价格涨幅偏离值累计达到20%/);
    assert.match(text, /收盘涨幅 10\.10%，偏离值达到上榜标准/);
    assert.match(text, /说明：收盘涨幅 10\.10%，偏离值达到上榜标准/);
    // 失败的单只明细
    assert.match(text, /上榜明细没取到：东财超时/);
    assert.match(text, /重试/);
    assert.doesNotMatch(text, NO_ADVICE);

    // 买红卖绿:展开明细席位列表、原因 / 机构 / 摘要合计的买入金额带 text-danger、卖出金额带 text-success
    const dailyBuy = sideTags(html, "buy");
    const dailySell = sideTags(html, "sell");
    assert.ok(dailyBuy.length > 0, "应有买入金额元素");
    assert.ok(dailyBuy.every((el) => /text-danger/.test(el)), "所有买入金额应带 text-danger");
    assert.ok(dailyBuy.some((el) => el.startsWith("<span") && el.includes("1.20 亿")), "展开明细席位列表买入额应为红色");
    assert.ok(dailySell.length > 0, "应有卖出金额元素");
    assert.ok(dailySell.every((el) => /text-success/.test(el)), "所有卖出金额应带 text-success");
    assert.ok(dailySell.some((el) => el.startsWith("<span") && el.includes("6,000.00 万")), "展开明细席位列表卖出额应为绿色");

    // 未展开的卡片:aria-expanded=false、title 展开上榜明细、无席位时显示「展开查看席位明细」
    const closed = await render("DailyTab.tsx", "DailyView", {
      data: DAILY,
      expanded: {},
      onToggle: noop,
      onExport: noop,
    });
    assert.match(closed.html, /aria-expanded="false"/);
    assert.match(closed.html, /aria-label="展开 卓翼科技 上榜明细"/);
    assert.match(closed.html, /title="展开上榜明细"/);
    assert.match(closed.text, /展开查看席位明细/);

    // 加载中的展开行
    const loading = await render("DailyTab.tsx", "DailyView", {
      data: DAILY,
      expanded: { "002369": { state: "loading" } },
      onToggle: noop,
    });
    assert.match(loading.text, /正在加载 002369 的上榜明细…/);
    assert.doesNotMatch(loading.text, /让 AI 复盘今日榜单/, "没有 useAiDraft 时不渲染按钮");
  });
});

test("每日榜单:非覆盖日/空榜单显著显示 notes,不出现「0 家涨停」等误导表述", async () => {
  await withView(async (render) => {
    const uncovered = {
      ...DAILY,
      date: "2026-09-01",
      covered: false,
      trading_day: null,
      counts: { stocks: 0, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: null, total_sell: null },
      stocks: [],
      notes: ["2026-09-01 不在历史龙虎榜覆盖范围内（覆盖从 2026-10-01 开始）"],
    };
    const { html, text } = await render("DailyTab.tsx", "DailyView", { data: uncovered, expanded: {}, onToggle: noop, onDateChange: noop });
    assert.match(text, /当前日期不在历史龙虎榜覆盖范围内/);
    assert.match(text, /2026-09-01 不在历史龙虎榜覆盖范围内（覆盖从 2026-10-01 开始）/);
    assert.match(text, /该日期不在龙虎榜历史覆盖范围内/);
    assert.doesNotMatch(text, /上榜股票数|0 家涨停|0 只涨停/);
    assert.match(text, /回到最新（2026-12-31）/);
    // warning 在顶部直接可见,普通 notes 放进默认折叠的 details,不与 warning 混在一起
    assert.match(text, /数据口径与说明（1 条）/);
    assert.match(html, /role="status"[^>]*>[\s\S]*?当前日期不在历史龙虎榜覆盖范围内/);
    const detailsStart = html.indexOf("<details");
    assert.ok(detailsStart >= 0, "notes 应放在 details 中");
    assert.ok(html.indexOf("当前日期不在历史龙虎榜覆盖范围内") < detailsStart, "warning 应直接显示在 details 之前");
    const detailsHtml = html.slice(detailsStart, html.indexOf("</details>", detailsStart));
    assert.match(detailsHtml, /2026-09-01 不在历史龙虎榜覆盖范围内（覆盖从 2026-10-01 开始）/);
    assert.doesNotMatch(detailsHtml, /当前日期不在历史龙虎榜覆盖范围内/, "warning 不应被折叠进 details");
    assert.doesNotMatch(html, /<details[^>]*\bopen\b/, "details 默认折叠");

    const nonTrading = {
      ...DAILY,
      trading_day: false,
      notes: ["当日休市，无龙虎榜数据。"],
    };
    const nt = await render("DailyTab.tsx", "DailyView", { data: nonTrading, expanded: {}, onToggle: noop, onDateChange: noop });
    assert.match(nt.text, /当前日期不是交易日/);
    assert.match(nt.text, /数据口径与说明（1 条）/);
    assert.match(nt.text, /当日休市，无龙虎榜数据。/);
    assert.match(nt.html, /role="status"[^>]*>[\s\S]*?当前日期不是交易日/);
    assert.doesNotMatch(nt.html, /<details[^>]*\bopen\b/);

    const emptyCovered = {
      ...DAILY,
      stocks: [],
      counts: { stocks: 0, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: 0, total_sell: 0 },
      notes: ["该交易日没有上榜记录"],
    };
    const empty = await render("DailyTab.tsx", "DailyView", { data: emptyCovered, expanded: {}, onToggle: noop, onDateChange: noop });
    assert.match(empty.text, /这一天没有龙虎榜上榜股票/);
    assert.match(empty.text, /该交易日没有上榜记录/);
    assert.match(empty.text, /数据口径与说明（1 条）/);
    assert.doesNotMatch(empty.html, /<details[^>]*\bopen\b/);
    assert.doesNotMatch(empty.text, /0 家涨停/);
  });
});

function dailyFilterStocks() {
  const main = {
    ...STOCK_1,
    code: "600001",
    name: "主板正常",
    pct_chg: 7.14,
    lhb_net_amount: 434000000,
    lhb_buy_amount: 500000000,
    lhb_sell_amount: 66000000,
    reasons: [REASON_1],
    primary_reason: REASON_1.reason_raw,
  };
  const st = {
    ...STOCK_1,
    code: "600002",
    name: "ST测试",
    is_st: true,
    is_gem_or_star: false,
    pct_chg: 4.98,
    lhb_net_amount: 90000000,
    lhb_buy_amount: 100000000,
    lhb_sell_amount: 10000000,
    reasons: [REASON_1],
    top_buy_seats: [],
    top_sell_seats: [],
  };
  const gem = {
    ...STOCK_1,
    code: "300001",
    name: "创业板测试",
    board_type: "创业板",
    is_st: false,
    is_gem_or_star: true,
    pct_chg: 19.99,
    lhb_net_amount: 150000000,
    lhb_buy_amount: 180000000,
    lhb_sell_amount: 30000000,
    reasons: [REASON_1],
  };
  const star = {
    ...STOCK_1,
    code: "688001",
    name: "科创板测试",
    board_type: "科创板",
    is_st: false,
    is_gem_or_star: true,
    pct_chg: -19.99,
    lhb_net_amount: -120000000,
    lhb_buy_amount: 30000000,
    lhb_sell_amount: 150000000,
    reasons: [REASON_1],
    top_buy_seats: [],
    top_sell_seats: [],
  };
  return { main, st, gem, star };
}

test("每日榜单筛选:默认隐藏 ST、默认显示创业板/科创板;切换筛选、空态与重置筛选", async () => {
  await withView(async (render) => {
    const { main, st, gem, star } = dailyFilterStocks();
    const data = {
      ...DAILY,
      counts: { stocks: 4, events: 4, net_buy_stocks: 3, net_sell_stocks: 1, total_buy: 810000000, total_sell: 250000000 },
      stocks: [main, gem, st, star],
    };

    // 默认筛选:ST 隐藏,创业板/科创板(含科创板)显示
    const def = await render("DailyTab.tsx", "DailyView", { data, expanded: {}, onToggle: noop, onExport: noop });
    assert.match(def.text, /主板正常/);
    assert.match(def.text, /创业板测试/);
    assert.match(def.text, /科创板测试/);
    assert.doesNotMatch(def.text, /ST测试/);
    for (const s of [
      "显示 3 / 4 只", "上榜 3 只", "事件 3 条", "净买入 2 只", "净卖出 1 只",
      "主事件合计买入 7.10 亿", "卖出 2.46 亿", "净买第一 主板正常 +4.34 亿", "净卖第一 科创板测试 -1.20 亿",
    ]) {
      assert.ok(def.text.includes(s), `默认筛选应出现「${s}」`);
    }
    assert.match(htmlLabel(def.html, "显示创业板/科创板"), /checked=""/);
    assert.doesNotMatch(htmlLabel(def.html, "显示 ST 股"), /checked=""/);

    // 勾选显示 ST:ST 股出现
    const withSt = await render("DailyTab.tsx", "DailyView", {
      data, expanded: {}, onToggle: noop, onExport: noop,
      filters: { showSt: true, showGemStar: true },
    });
    assert.match(withSt.text, /ST测试/);
    assert.match(withSt.text, /显示 4 \/ 4 只/);
    assert.match(withSt.text, /上榜 4 只/);
    assert.match(htmlLabel(withSt.html, "显示 ST 股"), /checked=""/);
    assert.match(withSt.html, /title="ST 股票"/);
    assert.match(withSt.text, /涨停/);

    // 取消勾选创业板/科创板:只留主板(并且 ST 仍按当前勾选状态)
    const noGem = await render("DailyTab.tsx", "DailyView", {
      data, expanded: {}, onToggle: noop, onExport: noop,
      filters: { showSt: false, showGemStar: false },
    });
    assert.match(noGem.text, /主板正常/);
    assert.doesNotMatch(noGem.text, /创业板测试|科创板测试|ST测试/);
    assert.match(noGem.text, /显示 1 \/ 4 只/);
    for (const s of ["上榜 1 只", "事件 1 条", "净买入 1 只", "净卖出 0 只", "净卖第一 —"]) {
      assert.ok(noGem.text.includes(s), `隐藏创业板/科创板后应出现「${s}」`);
    }
  });
});

function htmlLabel(html: string, labelText: string): string {
  const labels = html.match(/<label[^>]*>[\s\S]*?<\/label>/g) ?? [];
  return labels.find((l) => l.includes(labelText)) ?? "";
}

test("每日榜单筛选:原始有股票但筛选后为空时显示友好空态与「重置筛选」按钮", async () => {
  await withView(async (render) => {
    const { st } = dailyFilterStocks();
    const onlySt = {
      ...DAILY,
      counts: { stocks: 1, events: 1, net_buy_stocks: 1, net_sell_stocks: 0, total_buy: 100000000, total_sell: 10000000 },
      stocks: [st],
    };
    const empty = await render("DailyTab.tsx", "DailyView", { data: onlySt, expanded: {}, onToggle: noop, onExport: noop });
    assert.match(empty.text, /当前筛选下没有上榜股票/);
    assert.match(empty.text, /该日共有 1 只上榜股票，但被筛选条件隐藏了/);
    assert.match(empty.text, /当前筛选：ST 股=隐藏；创业板\/科创板=显示/);
    assert.match(empty.text, /重置筛选/);
    assert.doesNotMatch(empty.text, /ST测试/);
    assert.doesNotMatch(empty.text, /这一天没有龙虎榜上榜股票/);
    assert.match(empty.html, /<button[^>]*>.*重置筛选|重置筛选/);
    // 筛选后无数据时导出按钮禁用
    const exportBtn = buttonTag(empty.html, "导出图片");
    assert.match(exportBtn, /disabled=""/);
  });
});

function buttonTag(html: string, text: string): string {
  const idx = html.indexOf(text);
  if (idx < 0) return "";
  const start = html.lastIndexOf("<button", idx);
  const end = html.indexOf(">", start);
  return start >= 0 && end >= 0 ? html.slice(start, end + 1) : "";
}

test("每日榜单导出:按钮状态(导出中/错误提示/无数据禁用)与筛选后导出数据口径", async () => {
  await withView(async (render) => {
    const { main, st, gem } = dailyFilterStocks();
    const data = {
      ...DAILY,
      counts: { stocks: 3, events: 3, net_buy_stocks: 2, net_sell_stocks: 1, total_buy: 780000000, total_sell: 190000000 },
      stocks: [main, gem, st],
    };
    const ready = await render("DailyTab.tsx", "DailyView", {
      data, expanded: {}, onToggle: noop, onExport: noop, exporting: false, exportError: null,
    });
    assert.match(ready.text, /导出图片/);
    assert.doesNotMatch(buttonTag(ready.html, "导出图片"), /disabled=""/);
    assert.match(buttonTag(ready.html, "导出图片"), /title="导出当前筛选后的榜单前 15 名为 PNG 图片"/);

    const busy = await render("DailyTab.tsx", "DailyView", {
      data, expanded: {}, onToggle: noop, onExport: noop, exporting: true,
    });
    assert.match(busy.text, /导出中…/);
    assert.match(buttonTag(busy.html, "导出中…"), /disabled=""/);

    const failed = await render("DailyTab.tsx", "DailyView", {
      data, expanded: {}, onToggle: noop, onExport: noop, exportError: "导出图片失败：Canvas 不可用",
    });
    assert.match(failed.text, /导出图片失败：Canvas 不可用/);
    assert.match(failed.html, /role="alert"/);

    const noData = await render("DailyTab.tsx", "DailyView", {
      data: { ...DAILY, stocks: [], covered: true },
      expanded: {}, onToggle: noop, onExport: noop,
    });
    assert.match(buttonTag(noData.html, "导出图片"), /disabled=""/);
  });
});

test("每日榜单筛选工具与 URL 参数:ST/创业板科创板判定、applyDailyFilters 重算 counts、st/gem 持久化", async () => {
  const f = await import("../src/verticals/finance/lhb/format.ts");
  // 优先用后端布尔字段
  assert.equal(f.isStStock({ ...STOCK_1, name: "*ST 测试", is_st: false }), false);
  assert.equal(f.isStStock({ ...STOCK_1, name: "平安银行", is_st: true }), true);
  // 旧数据缺失布尔字段时按名称正则兜底
  for (const name of ["*ST 测试", "ST 测试", "S*ST测试", "退市整理", "某某退"]) {
    assert.equal(f.isStStock({ ...STOCK_1, name, is_st: undefined }), true, name);
  }
  assert.equal(f.isStStock({ ...STOCK_1, name: "平安银行", is_st: undefined }), false);
  // 创业板/科创板:优先布尔字段,缺失按 board_type / 代码前缀
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, board_type: "创业板", is_gem_or_star: false }), false);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, board_type: "主板", is_gem_or_star: true }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, board_type: "创业板", is_gem_or_star: undefined }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, board_type: "科创板", is_gem_or_star: undefined }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, code: "300001", board_type: null, is_gem_or_star: undefined }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, code: "301001", board_type: null, is_gem_or_star: undefined }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, code: "688001", board_type: null, is_gem_or_star: undefined }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, code: "689009", board_type: null, is_gem_or_star: undefined }), true);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, code: "300001", board_type: "主板", is_gem_or_star: undefined }), false);
  assert.equal(f.isGemOrStarStock({ ...STOCK_1, code: "600001", board_type: null, is_gem_or_star: undefined }), false);

  // applyDailyFilters:过滤并重算 counts;其他字段与 notes 保留
  const { main, st, gem, star } = dailyFilterStocks();
  const raw = {
    ...DAILY,
    notes: ["金额单位为元。", "仅用于复盘。"],
    counts: { stocks: 99, events: 99, net_buy_stocks: 99, net_sell_stocks: 99, total_buy: 1, total_sell: 1 },
    stocks: [main, gem, st, star],
  };
  assert.deepEqual(f.DEFAULT_DAILY_FILTERS, { showSt: false, showGemStar: true });
  const def = f.applyDailyFilters(raw, f.DEFAULT_DAILY_FILTERS);
  assert.deepEqual(def.stocks.map((s: { code: string }) => s.code), ["600001", "300001", "688001"]);
  assert.deepEqual(def.counts, {
    stocks: 3,
    events: 3,
    net_buy_stocks: 2,
    net_sell_stocks: 1,
    total_buy: 710000000,
    total_sell: 246000000,
  });
  assert.equal(def.date, raw.date);
  assert.deepEqual(def.notes, raw.notes);
  assert.equal(def.money_unit, "yuan");
  const all = f.applyDailyFilters(raw, { showSt: true, showGemStar: false });
  assert.deepEqual(all.stocks.map((s: { code: string }) => s.code), ["600001", "600002"]);
  assert.equal(all.counts.stocks, 2);
  assert.equal(all.counts.events, 2);
  // 金额全空时 total_buy/total_sell 为 null,不写成 0
  const nulls = f.applyDailyFilters({
    ...DAILY,
    stocks: [STOCK_2],
  }, f.DEFAULT_DAILY_FILTERS);
  assert.equal(nulls.counts.total_buy, null);
  assert.equal(nulls.counts.total_sell, null);
  assert.equal(nulls.counts.events, 0);
  assert.equal(nulls.counts.net_buy_stocks, 0);
  assert.equal(nulls.counts.net_sell_stocks, 0);

  // URL 参数持久化:st=1 显示 ST(缺省/0 隐藏);gem=0 隐藏创业板/科创板(缺省/1 显示)
  await withRenderer(async (r) => {
    const mod = await r.load("/src/verticals/finance/lhb/DailyTab.tsx");
    assert.deepEqual(mod.parseDailyFilterParams(new URLSearchParams("")), { showSt: false, showGemStar: true });
    assert.deepEqual(mod.parseDailyFilterParams(new URLSearchParams("date=2026-12-30")), { showSt: false, showGemStar: true });
    assert.deepEqual(mod.parseDailyFilterParams(new URLSearchParams("st=1&gem=1")), { showSt: true, showGemStar: true });
    assert.deepEqual(mod.parseDailyFilterParams(new URLSearchParams("st=0&gem=0")), { showSt: false, showGemStar: false });
    assert.deepEqual(mod.parseDailyFilterParams(new URLSearchParams("st=1&gem=0")), { showSt: true, showGemStar: false });

    const hide = mod.applyDailyFilterParams(new URLSearchParams("date=2026-12-30&foo=bar&st=1&gem=1"), { showSt: false, showGemStar: false });
    assert.equal(hide.get("date"), "2026-12-30");
    assert.equal(hide.get("foo"), "bar");
    assert.equal(hide.has("st"), false);
    assert.equal(hide.get("gem"), "0");
    const show = mod.applyDailyFilterParams(new URLSearchParams("date=2026-12-30&gem=0&foo=bar"), { showSt: true, showGemStar: true });
    assert.equal(show.get("date"), "2026-12-30");
    assert.equal(show.get("foo"), "bar");
    assert.equal(show.get("st"), "1");
    assert.equal(show.has("gem"), false);
  });
});

/* ---------------- 席位列表 ---------------- */

test("席位列表:渲染搜索、排序、席位行、关注按钮、金额换算与分页;空结果显示空态", async () => {
  await withView(async (render) => {
    const baseProps = {
      data: SEATS,
      query: "",
      watchedIds: new Set(["s1"]),
      pendingWatchIds: new Set(["s2"]),
      onQueryChange: noop,
      onSubmitQuery: noop,
      onClearQuery: noop,
      onSortChange: noop,
      onOrderToggle: noop,
      onPageChange: noop,
      onPageSizeChange: noop,
      onToggleWatch: noop,
    };
    const { html, text } = await render("SeatsTab.tsx", "SeatsView", baseProps);
    assert.match(html, /aria-label="搜索席位"/);
    assert.match(html, /placeholder="按席位简称或全名搜索，如 彩田路、湘江中路"/);
    for (const s of ["活跃度", "净买额", "买入额", "卖出额", "最近上榜", "降序", "共 12 个席位", "当前按活跃度降序", "20 条/页", "50 条/页"]) {
      assert.ok(text.includes(s), `应出现「${s}」`);
    }
    assert.match(html, /aria-label="切换排序方向（当前降序）"/);
    for (const s of ["席位列表", "席位", "类型", "上榜天数", "买入 / 卖出次数", "最近上榜日", "关注"]) assert.ok(text.includes(s), s);
    assert.match(text, /益田路/);
    assert.match(text, new RegExp(seatA.name));
    assert.match(text, /营业部/);
    assert.match(text, /买 15 次/);
    assert.match(text, /卖 5 次/);
    assert.match(text, /12\.35 亿/);
    assert.match(text, /4\.57 亿/);
    assert.match(text, /\+7\.78 亿/);
    assert.match(text, /2026-12-30/);
    assert.match(text, /首次 2026-10-08/);
    assert.match(text, /绍兴/);
    assert.match(text, /首次 —/);
    assert.match(html, /href="\/lhb\/seat\?seat=s1"/);
    assert.match(html, /aria-label="已关注：益田路"/);
    assert.match(html, /已关注/);
    assert.match(html, /aria-label="关注：绍兴"/);
    assert.match(html, />关注</);
    assert.match(text, /第 1 \/ 2 页/);
    assert.match(text, /共 12 条/);
    assert.match(text, /每页 20 条/);
    assert.match(text, /席位按营业部 \/ 机构专用归类/);
    assert.doesNotMatch(text, NO_ADVICE);

    // 席位列表买入额红、卖出额绿
    const seatBuy = sideTags(html, "buy").filter((el) => el.startsWith("<td"));
    const seatSell = sideTags(html, "sell").filter((el) => el.startsWith("<td"));
    assert.ok(seatBuy.length >= 2 && seatBuy.every((c) => /text-danger/.test(c)), "席位列表买入额应带 text-danger");
    assert.ok(seatBuy.some((c) => c.includes("12.35 亿")));
    assert.ok(seatSell.length >= 2 && seatSell.every((c) => /text-success/.test(c)), "席位列表卖出额应带 text-success");
    assert.ok(seatSell.some((c) => c.includes("4.57 亿")));

    const empty = await render("SeatsTab.tsx", "SeatsView", {
      ...baseProps,
      data: { ...SEATS, total: 0, page_count: 1, seats: [], q: "不存在" },
      query: "不存在",
    });
    assert.match(empty.text, /没有匹配的席位/);
    assert.match(empty.text, /没有找到包含「不存在」的席位/);
    assert.match(empty.text, /清空搜索/);
  });
});

/* ---------------- 席位详情 / 交易明细 / 偏爱股池 / 联动与对比 ---------------- */

function detailProps(overrides: Record<string, unknown> = {}) {
  return {
    detail: DETAIL,
    sub: "trades",
    onSubChange: noop,
    watched: true,
    watchPending: false,
    watchError: null,
    onToggleWatch: noop,
    onAiDraftSeat: noop,
    switchSearch: { query: "", onQueryChange: noop, results: [], loading: false, error: null, onPick: noop },
    trades: {
      side: "all", from: null, to: null,
      state: { state: "done", data: TRADES },
      onSideChange: noop, onFromChange: noop, onToChange: noop, onPageChange: noop, onRetry: noop,
    },
    onlyRepeat: false,
    onToggleOnlyRepeat: noop,
    relations: {
      state: { state: "done", data: RELATIONS },
      onRetry: noop,
      windowDays: 20,
      onWindowChange: noop,
      onAiDraft: noop,
    },
    pair: {
      seatName: seatA.short_name,
      windowDays: 20,
      search: { query: "", onQueryChange: noop, results: [], loading: false, error: null },
      otherSeat: null,
      onPickOther: noop,
      onClearOther: noop,
      state: { state: "idle" },
      onRetry: noop,
    },
    ...overrides,
  };
}

test("席位详情(交易明细):渲染摘要、买卖净额图与周期切换、溢价、风格、交易明细与免责口径", async () => {
  await withView(async (render) => {
    const { html, text } = await render("SeatDetailTab.tsx", "SeatDetailView", detailProps({
      switchSearch: { query: "绍兴", onQueryChange: noop, results: [seatB], loading: false, error: null, onPick: noop },
    }));

    // 头部 + 关注 + 切换搜索
    for (const s of ["席位列表", "益田路", seatA.name, "营业部", "首次上榜 2026-10-08", "最近上榜 2026-12-30", "已关注"]) {
      assert.ok(text.includes(s), `头部应出现「${s}」`);
    }
    assert.match(html, /aria-label="已关注：益田路"/);
    assert.match(text, /让 AI 分析该席位/);
    assert.match(html, /aria-label="让 AI 分析该席位（填入右上角「问 Agent」输入框，你可改后自行发送）"/);
    assert.match(html, /aria-label="切换席位"/);
    assert.match(text, /切换席位/);
    assert.match(text, /绍兴/);

    // 摘要
    for (const s of [
      "上榜天数", "涉及股票数", "上榜事件数", "买入 / 卖出次数", "累计买入", "累计卖出", "累计净额",
      "平均上榜涨跌幅", "平均换手率", "平均流通市值", "活跃月份数",
      "128", "去重股票数（含买卖）", "12.35 亿", "4.57 亿", "+7.78 亿", "+2.34%", "8.20%", "56.00 亿", "15 / 5",
    ]) assert.ok(text.includes(s), `摘要应出现「${s}」`);
    assert.doesNotMatch(text, /≥30/, "有 stock_count 时不再显示「≥30」");
    assert.match(html, /class="[^"]*text-danger[^"]*">\+2\.34%</);

    // 买卖净额图:默认月度的 EChart 容器 + 可展开数据表(读屏替代)
    assert.match(html, /role="img" aria-label="月度买卖净额"/);
    assert.match(text, /查看数据表：月度买卖净额/);
    assert.match(text, /2026-12/);
    assert.match(text, /8\.35 亿/);
    assert.match(text, /\+5\.78 亿/);

    // 周期切换工具栏:日 / 周 / 月(默认月),红买入绿卖出提示
    assert.match(html, /aria-label="买卖净额统计周期"/);
    assert.match(html, /aria-pressed="false"[^>]*>日<\/button>/);
    assert.match(html, /aria-pressed="false"[^>]*>周<\/button>/);
    assert.match(html, /aria-pressed="true"[^>]*>月<\/button>/);
    assert.match(html, />买卖净额<\/h2>/, "卡片标题应为「买卖净额」");
    assert.ok(text.includes("红 = 买入，绿 = 卖出"), "应有买红卖绿提示");

    // 缩放按钮:默认 0-100 时放大可用、缩小与重置禁用
    assert.match(html, /aria-label="放大买卖净额图"/);
    assert.match(html, /aria-label="缩小买卖净额图"/);
    assert.match(html, /aria-label="重置买卖净额图缩放"/);
    assert.match(html, /title="放大买卖净额图（显示更少周期）"/);
    assert.match(html, /title="缩小买卖净额图（显示更多周期）"/);
    assert.match(html, /title="重置缩放（显示全部周期）"/);
    assert.doesNotMatch(buttonByAria(html, "放大买卖净额图"), /disabled=""/);
    assert.match(buttonByAria(html, "缩小买卖净额图"), /disabled=""/);
    assert.match(buttonByAria(html, "重置买卖净额图缩放"), /disabled=""/);

    // 交易明细表:买入额红、卖出额绿
    const tradeBuyCells = sideTags(html, "buy").filter((el) => el.startsWith("<td"));
    const tradeSellCells = sideTags(html, "sell").filter((el) => el.startsWith("<td"));
    assert.ok(tradeBuyCells.length >= 2, "交易明细应有买入额单元格");
    assert.ok(tradeBuyCells.every((c) => /text-danger/.test(c)), "买入额应带 text-danger");
    assert.ok(tradeBuyCells.some((c) => c.includes("1.20 亿")));
    assert.ok(tradeSellCells.length >= 2, "交易明细应有卖出额单元格");
    assert.ok(tradeSellCells.every((c) => /text-success/.test(c)), "卖出额应带 text-success");
    // 摘要卡片累计买入 / 累计卖出同样买红卖绿
    const summaryBuy = sideTags(html, "buy").filter((el) => el.startsWith("<span"));
    const summarySell = sideTags(html, "sell").filter((el) => el.startsWith("<span"));
    assert.ok(summaryBuy.some((c) => /text-danger/.test(c) && c.includes("12.35 亿")));
    assert.ok(summarySell.some((c) => /text-success/.test(c) && c.includes("4.57 亿")));

    // 溢价口径与统计
    for (const s of [
      "赚钱效应与溢价", "只统计该席位买入的股票-日", "东财上榜后 N 日涨跌幅口径", "样本数 / 缺失数", "仅为历史统计，不构成投资建议",
      "上榜后 1 日", "上榜后 2 日", "上榜后 5 日", "上榜后 10 日", "+1.20%", "中位数 +0.50%", "胜率 55.5%", "样本数 20", "缺失数 2",
      "+2.40%", "-3.20%", "样本数 0", "缺失数 22", "上榜后涨跌幅口径参考东财；样本少于 5 次时不给均值。",
    ]) assert.ok(text.includes(s), `溢价应出现「${s}」`);
    // d5 全缺显示 —,不是 0
    const d5 = text.slice(text.indexOf("上榜后 5 日"), text.indexOf("上榜后 10 日"));
    assert.match(d5, /—/);
    assert.doesNotMatch(d5, /\+0\.00%|胜率 0\.0%/);

    // 席位风格:买入手法 + 卖出节奏 + 风格变化;基础画像保留在折叠区
    for (const s of [
      "席位风格", "买入手法偏好", "样本 20 次 · 中等可信 · 未计入 2 条（无日线）", "主导手法：首板（40.0%）",
      "反包/弱转强", "首板", "8 次 · 40.0%", "一进二", "5 次 · 25.0%", "二进三", "高标接力", "2 次 · 10.0%",
      "炸板/触板未封", "半路/追涨", "低吸/其他", "深水低吸/反核",
      "涨停日买入占比", "65.0%", "涨停平均连板", "1.60 板", "参与当日最高板", "5.0%",
      "涨停日板型（样本 13 次）", "一字板", "3 次 · 23.1%", "T字板", "4 次 · 30.8%", "换手板", "6 次 · 46.2%",
      "同日双向榜（3 次）", "15.0%", "20cm 占比", "25.0%", "次新股占比", "10.0%", "地天板次数", "1 次", "ST 占比", "2.0%",
      "涨停日买入为主", "首板为主", "次日兑现倾向较高", "短线快进快出",
      "卖出节奏与可观察持有", "卖出样本 15 次 · 买入样本 20 次", "可见次日卖出率", "30.0%",
      "平均可观察持有", "3.20 日", "中位可观察持有", "2 日",
      "买入后下一次进入卖出榜的间隔（次日卖出 6 / 20 次买入）", "次日卖出", "6 次 · 30.0%", "2–5 个交易日", "5 次 · 25.0%", "20 日内未再上榜卖出",
      "卖出日状态", "涨停日卖出", "4 次 · 26.7%", "上涨日卖出（未涨停）", "3 次 · 20.0%",
      "下跌日卖出（-5%~0）", "2 次 · 13.3%", "大跌/跌停日卖出（≤-5%）", "平盘卖出",
      "风格变化（按半年）", "样本区间 24 个月 · 最近阶段 vs 更早历史",
      "风格变化：更早历史（2024H2–2025H2）以「高标接力」为主（63.6%），近期（2026H1–2026H2）转为「首板」为主（60.0%）",
      "另有 1 个时间段买入样本少于 5 次，未列出", "2025 上半年", "2026 上半年", "2026 下半年",
      "样本 10 · 次日卖出 30%", "样本 10 · 次日卖出 20%",
      "只统计单日榜；买入手法按日线计算；另有 2 条无日线未计入。",
      "只统计单日榜；持有节奏只统计买入后同一股票再次上榜卖出；未上榜卖出不可见。",
      "基础画像：板块分布与平均指标", "板块类型分布", "主板", "12 次 · 60.0%", "创业板", "6 次 · 30.0%", "追涨强势股",
      "平均指标", "平均上榜涨跌幅", "平均换手率", "平均流通市值", "平均买入额", "平均净额",
    ]) {
      assert.ok(text.includes(s), `席位风格应出现「${s}」`);
    }
    // 买入样本<5 的 2024 下半年不列入阶段行;卖出日状态 count=0 的「涨跌幅缺失」不展示
    assert.ok(!text.includes("2024 下半年"), "样本<5 的时间段不应列为阶段行");
    assert.ok(!text.includes("涨跌幅缺失"), "count=0 的隐藏桶不应展示");
    assert.match(html, /aria-label="买入手法分布"/);
    assert.match(html, /aria-label="涨停日板型"/);
    assert.match(html, /aria-label="可观察持有间隔"/);
    assert.match(html, /aria-label="卖出日状态"/);
    assert.match(html, /aria-label="席位风格标签"/);
    assert.match(text, /风格标签[：:]\s*追涨强势股/);
    // 平均买入额用买入红色
    assert.match(html, /平均买入额<\/div>\s*<div class="[^"]*text-danger[^"]*">1\.20 亿<\/div>/, "平均买入额应带 text-danger");

    // 子页签与交易明细
    for (const s of ["交易明细", "偏爱股池", "联动席位", "全部", "买入", "卖出", "共 25 条"]) {
      assert.ok(text.includes(s), `交易明细应出现「${s}」`);
    }
    assert.match(html, /aria-label="交易方向"/);
    assert.match(html, /aria-label="交易明细开始日期"/);
    assert.match(html, /aria-label="交易明细结束日期"/);
    for (const s of ["日期", "股票", "方向", "买入额", "卖出额", "净额", "上榜原因", "当日涨跌", "次日", "5日"]) assert.ok(text.includes(s), s);
    assert.match(text, /卓翼科技/);
    assert.match(text, /002369 · 主板/);
    assert.match(text, /1\.20 亿/);
    assert.match(text, /\+1\.20 亿/);
    assert.match(text, /日涨幅偏离值达到7%的前5只证券/);
    assert.match(text, /共 2 条/);
    assert.match(text, /\+10\.10%/);
    assert.match(text, /\+3\.21%/);
    assert.match(text, /-2\.50%/);
    assert.match(text, /平安银行/);
    assert.match(text, /双向/);
    assert.match(html, /href="\/lhb\/daily\?date=2026-12-30"/);
    assert.match(text, /第 1 \/ 2 页/);
    assert.match(text, /共 25 条/);
    assert.doesNotMatch(text, NO_ADVICE);
  });
});

test("席位买卖净额图:日 / 周 / 月切换显示对应数据与可访问标签;无数据 / 单点时禁用缩放并给空态提示", async () => {
  await withView(async (render) => {
    const day = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: DETAIL, initialGranularity: "day" });
    assert.match(day.html, /aria-pressed="true"[^>]*>日<\/button>/);
    assert.match(day.html, /aria-pressed="false"[^>]*>周<\/button>/);
    assert.match(day.html, /aria-pressed="false"[^>]*>月<\/button>/);
    assert.match(day.html, /role="img" aria-label="日度买卖净额"/);
    assert.match(day.text, /查看数据表：日度买卖净额/);
    assert.match(day.text, /2026-11-02/);
    assert.match(day.text, /2026-12-28/);
    assert.match(day.text, /日期 买入额 卖出额 净额 上榜天数 上榜次数/);
    assert.match(day.text, /3\.35 亿/);
    assert.match(day.text, /1\.07 亿/);
    assert.match(day.text, /\+2\.28 亿/);
    const dayRow = day.text.slice(day.text.indexOf("2026-12-28"), day.text.indexOf("2026-12-28") + 80);
    assert.match(dayRow, /3\.35 亿 1\.07 亿 \+2\.28 亿 1 4/, "日度行上榜天数为 1、次数为 4");

    const week = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: DETAIL, initialGranularity: "week" });
    assert.match(week.html, /aria-pressed="true"[^>]*>周<\/button>/);
    assert.match(week.html, /role="img" aria-label="周度买卖净额"/);
    assert.match(week.text, /查看数据表：周度买卖净额/);
    assert.match(week.text, /周起始日 买入额 卖出额 净额 上榜天数 上榜次数/);
    assert.match(week.text, /2026-11-02 周/);
    assert.match(week.text, /2026-12-28 周/);

    const month = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: DETAIL });
    assert.match(month.html, /aria-pressed="true"[^>]*>月<\/button>/);
    assert.match(month.html, /role="img" aria-label="月度买卖净额"/);
    assert.match(month.text, /月份 买入额 卖出额 净额 上榜天数 上榜次数/);
    assert.match(month.text, /2026-11/);
    assert.match(month.text, /2026-12/);

    // 旧数据没有 daily / weekly:日 / 周空提示,不渲染图,缩放全部禁用
    const monthlyOnly = { ...DETAIL, daily: undefined, weekly: undefined };
    const dayEmpty = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: monthlyOnly, initialGranularity: "day" });
    assert.match(dayEmpty.text, /还没有日度上榜数据。/);
    assert.doesNotMatch(dayEmpty.html, /role="img"/);
    for (const label of ["放大买卖净额图", "缩小买卖净额图", "重置买卖净额图缩放"]) {
      assert.match(buttonByAria(dayEmpty.html, label), /disabled=""/, `${label} 无数据时应禁用`);
    }
    const weekEmpty = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: monthlyOnly, initialGranularity: "week" });
    assert.match(weekEmpty.text, /还没有周度上榜数据。/);
    const monthOnly = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: monthlyOnly });
    assert.match(monthOnly.html, /role="img" aria-label="月度买卖净额"/);

    // 单点数据:可渲染,但缩放按钮全部禁用
    const onePoint = await render("SeatDetailTab.tsx", "SeatFlowChart", { detail: { ...DETAIL, monthly: [DETAIL.monthly[0]!] } });
    assert.match(onePoint.html, /role="img" aria-label="月度买卖净额"/);
    for (const label of ["放大买卖净额图", "缩小买卖净额图", "重置买卖净额图缩放"]) {
      assert.match(buttonByAria(onePoint.html, label), /disabled=""/, `${label} 单点时禁用`);
    }
  });
});

test("席位详情(偏爱股池):反复买入徽标与「只看反复买入」筛选;缺值显示「—」", async () => {
  await withView(async (render) => {
    const { html, text } = await render("SeatDetailTab.tsx", "SeatDetailView", detailProps({ sub: "stocks" }));
    for (const s of ["偏爱股池", "只看反复买入", "反复买入", "卓翼科技", "平安银行", "上榜次数", "买入次数", "卖出次数", "累计买入", "累计卖出", "净额", "首次 / 最近"]) {
      assert.ok(text.includes(s), `偏爱股池应出现「${s}」`);
    }
    assert.match(text, /3\.60 亿/);
    assert.match(text, /8,000\.00 万/);
    assert.match(text, /\+2\.80 亿/);
    assert.match(text, /2026-10-08/);
    assert.match(text, /2026-12-01/);
    assert.doesNotMatch(text, NO_ADVICE);

    // 偏爱股池表:累计买入红、累计卖出绿
    const topBuy = sideTags(html, "buy").filter((el) => el.startsWith("<td"));
    const topSell = sideTags(html, "sell").filter((el) => el.startsWith("<td"));
    assert.ok(topBuy.length >= 2 && topBuy.every((c) => /text-danger/.test(c)), "偏爱股池累计买入应带 text-danger");
    assert.ok(topBuy.some((c) => c.includes("3.60 亿")));
    assert.ok(topSell.length >= 2 && topSell.every((c) => /text-success/.test(c)), "偏爱股池累计卖出应带 text-success");
    assert.ok(topSell.some((c) => c.includes("8,000.00 万")));

    const filtered = await render("SeatDetailTab.tsx", "SeatDetailView", detailProps({ sub: "stocks", onlyRepeat: true }));
    assert.match(filtered.text, /卓翼科技/);
    assert.doesNotMatch(filtered.text, /平安银行/);
    assert.match(filtered.html, /type="checkbox"[^>]*checked/);
  });
});

test("席位详情(联动席位):窗口选择、三组联动滞后、双席位对比与时间线", async () => {
  await withView(async (render) => {
    const props = detailProps({
      sub: "relations",
      pair: {
        seatName: seatA.short_name,
        windowDays: 20,
        search: { query: "绍兴", onQueryChange: noop, results: [seatB], loading: false, error: null },
        otherSeat: seatB,
        onPickOther: noop,
        onClearOther: noop,
        state: { state: "done", data: PAIR },
        onRetry: noop,
      },
    });
    const { html, text } = await render("SeatDetailTab.tsx", "SeatDetailView", props);

    // 窗口选择器与口径文案
    assert.match(html, /aria-label="联动时间窗（交易日）"/);
    assert.match(html, /aria-pressed="true"[^>]*>20日<\/button>/, "默认 20 日选中");
    assert.match(html, /aria-pressed="false"[^>]*>5日<\/button>/);
    for (const s of ["5日", "10日", "20日", "60日", "统计口径：同天共同买入 / 之后 20 个交易日内跟随买入 / 之前 20 个交易日内领先买入。"]) {
      assert.ok(text.includes(s), `窗口控件应出现「${s}」`);
    }
    // AI 预填按钮
    assert.match(text, /让 AI 解读联动/);
    assert.match(html, /aria-label="让 AI 解读联动（填入右上角「问 Agent」输入框，你可改后自行发送）"/);

    for (const s of [
      "联动席位", "同天共同买入", "同一天也买入本席位买入股票的其他席位（同日，滞后 0 交易日）",
      "跟随买入", "本席位买入后的 20 个交易日内，其他席位也买入同一只股票",
      "领先买入", "其他席位在本席位买入前的 20 个交易日内先买入同一只股票", "暂无领先买入记录。",
      "绍兴", seatB.name, "拉萨团结路", seatC.name,
      "平均 / 最大滞后", "平均滞后 0 交易日 · 最大滞后 0 交易日", "平均滞后 1.5 交易日 · 最大滞后 3 交易日",
      "2026-12-30 卓翼科技（滞后 0 交易日）", "2026-12-29 卓翼科技（对方 2026-12-30，滞后 1 交易日）",
      "联动按同日 / 相邻交易日公开上榜记录统计。",
    ]) assert.ok(text.includes(s), `联动应出现「${s}」`);

    for (const s of [
      "两个席位对比", "彩田路 vs 湘江中路", "历史公开数据里的共现关系", "不构成投资建议",
      "当前对比", "清除对比", "益田路 vs 绍兴", "时间窗：20 个交易日", "同天共同买入", "A→B 跟随买入", "B→A 跟随买入",
      "4 次", "2 次", "1 次", "平均滞后 1.8 交易日", "最大滞后 3 交易日", "平均滞后 2.5 交易日", "最大滞后 5 交易日",
      "共同买入过的股票", "最近联动时间线", "滞后天数", "0 交易日", "1 交易日", "2026-12-29", "只呈现历史共现，不代表协同。",
      "共同股票池内两席位活动（含卖出）", "方向", "买入额", "卖出额", "净额", "上榜原因",
      "1.20 亿", "-5,000.00 万", "+1,000.00 万", "日振幅值达到15%的前5只证券",
    ]) assert.ok(text.includes(s), `双席位对比应出现「${s}」`);
    assert.match(html, /aria-label="搜索对比席位"/);
    assert.match(text, /对比席位候选/);
    assert.match(html, /href="\/lhb\/seat\?seat=s2"/);
    assert.match(text, /3/);
    assert.doesNotMatch(text, NO_ADVICE);

    // 共同活动表买红卖绿
    const activityBuy = sideTags(html, "buy").filter((el) => el.startsWith("<td"));
    const activitySell = sideTags(html, "sell").filter((el) => el.startsWith("<td"));
    assert.ok(activityBuy.length > 0 && activityBuy.every((c) => /text-danger/.test(c)), "活动表买入额应带 text-danger");
    assert.ok(activityBuy.some((c) => c.includes("1.20 亿")));
    assert.ok(activitySell.length > 0 && activitySell.every((c) => /text-success/.test(c)), "活动表卖出额应带 text-success");
    assert.ok(activitySell.some((c) => c.includes("5,000.00 万")));
  });
});

test("联动窗口 60 日随窗口变化文案;旧数据缺 window/滞后字段时显示「—」且不崩", async () => {
  await withView(async (render) => {
    const props60 = detailProps({
      sub: "relations",
      relations: {
        state: { state: "done", data: { ...RELATIONS, window: 60 } },
        onRetry: noop,
        windowDays: 60,
        onWindowChange: noop,
        onAiDraft: noop,
      },
      pair: {
        seatName: seatA.short_name,
        windowDays: 60,
        search: { query: "", onQueryChange: noop, results: [], loading: false, error: null },
        otherSeat: seatB,
        onPickOther: noop,
        onClearOther: noop,
        state: { state: "done", data: { ...PAIR, window: 60 } },
        onRetry: noop,
      },
    });
    const sixty = await render("SeatDetailTab.tsx", "SeatDetailView", props60);
    for (const s of [
      "统计口径：同天共同买入 / 之后 60 个交易日内跟随买入 / 之前 60 个交易日内领先买入。",
      "本席位买入后的 60 个交易日内，其他席位也买入同一只股票",
      "其他席位在本席位买入前的 60 个交易日内先买入同一只股票",
      "时间窗：60 个交易日",
    ]) assert.ok(sixty.text.includes(s), `60 日窗口应出现「${s}」`);

    const oldRelations = {
      seat: seatA,
      same_day: [{
        seat: seatB, count: 1, common_stocks: 1, last_date: "2026-12-30",
        examples: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", other_date: "2026-12-30" }],
      }],
      follows: [], leads: [], notes: [], generated_at: "2026-12-30T19:30:00+08:00",
    };
    const oldPair = {
      a: seatA, b: seatB,
      same_day: { count: 1, common_stocks: 1, last_date: "2026-12-30", examples: [] },
      a_to_b: { count: 0, common_stocks: 0, last_date: null, examples: [] },
      b_to_a: { count: 0, common_stocks: 0, last_date: null, examples: [] },
      common_stocks: [],
      timeline: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", type: "a_to_b" }],
      notes: [], generated_at: "2026-12-30T19:30:00+08:00",
    };
    const old = await render("SeatDetailTab.tsx", "SeatRelationsSection", {
      state: { state: "done", data: oldRelations },
      onRetry: noop,
      windowDays: 20,
      onWindowChange: noop,
      onAiDraft: null,
      pair: {
        seatName: seatA.short_name,
        windowDays: 20,
        search: { query: "", onQueryChange: noop, results: [], loading: false, error: null },
        otherSeat: seatB,
        onPickOther: noop,
        onClearOther: noop,
        state: { state: "done", data: oldPair },
        onRetry: noop,
      },
    });
    assert.match(old.text, /平均滞后 — 交易日 · 最大滞后 — 交易日/);
    assert.match(old.text, /时间窗：20 个交易日/);
    assert.match(old.text, /滞后天数/);
    assert.match(old.text, /A→B 跟随买入/);
    assert.match(old.text, /该对比没有共同股票活动或席位为汇总通道。/);
    assert.doesNotMatch(old.text, /让 AI 解读联动/, "没有 useAiDraft 时不渲染按钮");
    assert.doesNotMatch(old.text, /NaN|undefined/);
  });
});

test("席位摘要:涉及股票数优先用 summary.stock_count,缺失才回退偏爱股池口径且不出现「≥30」", async () => {
  await withView(async (render) => {
    const withCount = await render("SeatDetailTab.tsx", "SeatSummaryCards", { detail: DETAIL });
    assert.match(withCount.text, /涉及股票数 128 去重股票数（含买卖）/);
    assert.doesNotMatch(withCount.text, /≥30/);

    const noCount = { ...DETAIL, summary: { ...DETAIL.summary, stock_count: undefined } };
    const fallback = await render("SeatDetailTab.tsx", "SeatSummaryCards", { detail: noCount });
    assert.match(fallback.text, /涉及股票数 2 按偏爱股池统计/);
    assert.doesNotMatch(fallback.text, /≥30/);

    const top30 = Array.from({ length: 30 }, (_, i) => ({ ...DETAIL.top_stocks[0]!, code: String(600000 + i), name: `样例${i + 1}` }));
    const fallback30 = await render("SeatDetailTab.tsx", "SeatSummaryCards", {
      detail: { ...noCount, top_stocks: top30 },
    });
    assert.match(fallback30.text, /涉及股票数 30 按偏爱股池统计 · 偏爱股池最多列 30 只/);
    assert.doesNotMatch(fallback30.text, /≥30/);

    const zero = await render("SeatDetailTab.tsx", "SeatSummaryCards", {
      detail: { ...DETAIL, summary: { ...DETAIL.summary, stock_count: 0 } },
    });
    assert.match(zero.text, /涉及股票数 0 去重股票数（含买卖）/);
  });
});

test("双席位对比:共同股票池内活动(含卖出)表格最多 20 条并注明总数;空数组有说明", async () => {
  await withView(async (render) => {
    const activity = Array.from({ length: 22 }, (_, i) => ({
      date: `2026-12-${String(28 - (i % 20)).padStart(2, "0")}`,
      code: "002369",
      name: `活动股${i + 1}`,
      seat: i % 2 === 0 ? "a" : "b",
      side: i % 3 === 0 ? "buy" : i % 3 === 1 ? "sell" : "both",
      buy_amount: 10000000 * (i + 1),
      sell_amount: 2000000 * (i + 1),
      net_amount: i % 3 === 1 ? -100000000 : 100000000,
      primary_reason: i === 0 ? null : "上榜原因样本",
    }));
    const pairLong = { ...PAIR, shared_activity: activity };
    const basePair = detailProps().pair as Record<string, unknown>;
    const long = await render("SeatDetailTab.tsx", "SeatDetailView", detailProps({
      sub: "relations",
      pair: { ...basePair, otherSeat: seatB, state: { state: "done", data: pairLong } },
    }));
    assert.match(long.text, /共同股票池内两席位活动（含卖出）/);
    assert.match(long.text, /共 22 条，仅显示最近 20 条，完整数据见 AI 上下文\/接口。/);
    assert.match(long.text, /活动股1/);
    assert.match(long.text, /活动股20/);
    assert.doesNotMatch(long.text, /活动股21|活动股22/);
    assert.match(long.text, /上榜原因样本/);
    assert.match(long.html, /class="[^"]*text-danger[^"]*">\+1\.00 亿</, "活动表 net 为正用红色");
    assert.match(long.html, /class="[^"]*text-success[^"]*">-1\.00 亿</, "活动表 net 为负用绿色");

    const empty = await render("SeatDetailTab.tsx", "SeatDetailView", detailProps({
      sub: "relations",
      pair: { ...basePair, otherSeat: seatB, state: { state: "done", data: { ...PAIR, shared_activity: [] } } },
    }));
    assert.match(empty.text, /该对比没有共同股票活动或席位为汇总通道。/);
    assert.doesNotMatch(empty.text, /活动股/);
  });
});

test("席位详情的子块:加载中 / 失败 / 空 / 日期倒置 / 空联动与空对比都有明确文案", async () => {
  await withView(async (render) => {
    const loading = await render("SeatDetailTab.tsx", "TradesSection", {
      controls: { side: "all", from: null, to: null, state: { state: "loading" } },
      onSideChange: noop, onFromChange: noop, onToChange: noop, onPageChange: noop, onRetry: noop,
    });
    assert.match(loading.text, /交易明细加载中…/);

    const failed = await render("SeatDetailTab.tsx", "TradesSection", {
      controls: { side: "all", from: null, to: null, state: { state: "failed", why: "本地库超时" } },
      onSideChange: noop, onFromChange: noop, onToChange: noop, onPageChange: noop, onRetry: noop,
    });
    assert.match(failed.text, /交易明细没取到/);
    assert.match(failed.text, /本地库超时/);
    assert.match(failed.text, /重新刷新/);

    const empty = await render("SeatDetailTab.tsx", "TradesSection", {
      controls: { side: "buy", from: null, to: null, state: { state: "done", data: { ...TRADES, total: 0, page_count: 1, trades: [] } } },
      onSideChange: noop, onFromChange: noop, onToChange: noop, onPageChange: noop, onRetry: noop,
    });
    assert.match(empty.text, /这个条件下没有交易记录/);

    const invalid = await render("SeatDetailTab.tsx", "TradesSection", {
      controls: { side: "all", from: "2026-12-30", to: "2026-12-01", state: { state: "idle" } },
      onSideChange: noop, onFromChange: noop, onToChange: noop, onPageChange: noop, onRetry: noop,
    });
    assert.match(invalid.text, /开始日期不能晚于结束日期/);

    const relLoading = await render("SeatDetailTab.tsx", "SeatRelationsSection", {
      state: { state: "loading" },
      onRetry: noop,
      windowDays: 20,
      onWindowChange: noop,
      onAiDraft: null,
      pair: detailProps().pair as unknown as Record<string, unknown>,
    });
    assert.match(relLoading.text, /联动席位加载中…/);
    assert.match(relLoading.text, /统计口径：同天共同买入 \/ 之后 20 个交易日内跟随买入 \/ 之前 20 个交易日内领先买入。/);

    const relEmpty = await render("SeatDetailTab.tsx", "SeatRelationsSection", {
      state: { state: "done", data: { ...RELATIONS, same_day: [], follows: [], leads: [], notes: [] } },
      onRetry: noop,
      windowDays: 20,
      onWindowChange: noop,
      onAiDraft: null,
      pair: {
        seatName: seatA.short_name,
        windowDays: 20,
        search: { query: "", onQueryChange: noop, results: [], loading: false, error: null },
        otherSeat: seatB,
        onPickOther: noop,
        onClearOther: noop,
        state: { state: "failed", why: "汇总通道暂不可用" },
        onRetry: noop,
      },
    });
    for (const s of ["暂无同天共同买入记录。", "暂无跟随买入记录。", "暂无领先买入记录。", "席位联动对比没取到", "汇总通道暂不可用"]) {
      assert.ok(relEmpty.text.includes(s), `应出现「${s}」`);
    }

    const picker = await render("SeatDetailTab.tsx", "SeatPickerView", {
      query: "", onQueryChange: noop, onSearch: noop, results: [SEAT_SUM_1, SEAT_SUM_2], loading: false, error: null, onRetry: noop, onPick: noop,
    });
    for (const s of ["选择席位", "近期活跃席位", "益田路", "绍兴", seatA.name]) assert.ok(picker.text.includes(s), `席位选择应出现「${s}」`);
    assert.match(picker.html, /aria-label="搜索席位"/);

    const pickerEmpty = await render("SeatDetailTab.tsx", "SeatPickerView", {
      query: "不存在", onQueryChange: noop, onSearch: noop, results: [], loading: false, error: null, onRetry: noop, onPick: noop,
    });
    assert.match(pickerEmpty.text, /没有匹配的席位/);

    const pickerError = await render("SeatDetailTab.tsx", "SeatPickerView", {
      query: "彩田路", onQueryChange: noop, onSearch: noop, results: [], loading: false, error: "后端没响应", onRetry: noop, onPick: noop,
    });
    assert.match(pickerError.text, /席位搜索没取到/);
    assert.match(pickerError.text, /后端没响应/);
  });
});

/* ---------------- 关注提醒 ---------------- */

test("关注提醒:渲染 19:10 说明、收件箱链接、回退提示、已关注列表、命中记录与搜索添加", async () => {
  await withView(async (render) => {
    const { html, text } = await render("WatchTab.tsx", "WatchView", {
      data: WATCH,
      pendingUnwatchIds: new Set(),
      actionError: null,
      search: { query: "绍兴", onQueryChange: noop, onSubmit: noop, results: [seatB], loading: false, error: null, onPick: noop, pendingId: null },
      onPickDate: noop,
      onResetDate: noop,
      onUnwatch: noop,
      onAiDraft: noop,
    });

    assert.match(text, /每天 19:10 自动检查关注席位当日龙虎榜记录/);
    assert.match(text, /程序没运行时会补跑/);
    assert.match(text, /让 AI 梳理关注席位/);
    assert.match(html, /aria-label="让 AI 梳理关注席位（填入右上角「问 Agent」输入框，你可改后自行发送）"/);
    assert.match(html, /href="\/inbox"/);
    assert.match(text, /查看提醒收件箱/);
    assert.match(text, /今天（2026-12-31）本地库还没有龙虎榜数据，下面显示最近有数据的交易日 2026-12-30。/);
    for (const s of ["2026-12-31", "当前查看日期 2026-12-30", "历史日期", "最新有数据日 2026-12-30"]) {
      assert.ok(text.includes(s), `日期状态应出现「${s}」`);
    }
    assert.match(html, /aria-label="关注提醒日期"/);

    // 已关注席位
    for (const s of ["已关注席位", "共 1 个", "益田路", seatA.name, "老牌游资，重点观察", "最近上榜 2026-12-30", "上榜天数 12", "取消关注"]) {
      assert.ok(text.includes(s), `已关注应出现「${s}」`);
    }
    assert.match(html, /aria-label="取消关注：益田路"/);

    // 搜索添加
    for (const s of ["添加关注席位", "选择要关注的席位", "绍兴", seatB.name]) {
      assert.ok(text.includes(s), `添加关注应出现「${s}」`);
    }
    assert.match(html, /aria-label="搜索要关注的席位"/);

    // 当日命中
    for (const s of ["当日命中记录", "关注席位 1 个", "命中席位 1 个", "命中交易 1 条", "共 1 条交易", "卓翼科技", "002369 · 主板", "买入", "1.20 亿", "+1.20 亿", "日涨幅偏离值达到7%的前5只证券", "+10.10%", "查看席位详情"]) {
      assert.ok(text.includes(s), `命中记录应出现「${s}」`);
    }
    assert.match(html, /href="\/lhb\/seat\?seat=s1"/);
    assert.match(text, /每天 19:10 自动检查一次，程序没运行时会补跑。/);
    assert.doesNotMatch(text, NO_ADVICE);

    // 命中交易表:买入额红、卖出额绿
    const watchBuy = sideTags(html, "buy").filter((el) => el.startsWith("<td"));
    const watchSell = sideTags(html, "sell").filter((el) => el.startsWith("<td"));
    assert.ok(watchBuy.length > 0 && watchBuy.every((c) => /text-danger/.test(c)), "命中表买入额应带 text-danger");
    assert.ok(watchBuy.some((c) => c.includes("1.20 亿")));
    assert.ok(watchSell.length > 0 && watchSell.every((c) => /text-success/.test(c)), "命中表卖出额应带 text-success");
    assert.ok(watchSell.some((c) => c.includes("0 元")));
  });
});

test("关注提醒:空关注 / 有关注但无命中 / 今天有数据的提示各不相同", async () => {
  await withView(async (render) => {
    const noWatched = {
      ...WATCH,
      date: "2026-12-31", today: "2026-12-31", is_today: true, fallback_to_latest: false,
      latest_date: "2026-12-30", watched: [], matches: [], total_matches: 0, notes: [],
    };
    const empty = await render("WatchTab.tsx", "WatchView", {
      data: noWatched,
      search: { query: "", onQueryChange: noop, onSubmit: noop, results: [], loading: false, error: null, onPick: noop },
      onPickDate: noop,
      onUnwatch: noop,
    });
    for (const s of ["今天", "还没有关注任何席位", "去席位列表挑选", "还没有关注任何席位，所以没有命中记录"]) {
      assert.ok(empty.text.includes(s), `空关注应出现「${s}」`);
    }
    assert.match(empty.html, /href="\/lhb\/seats"/);
    assert.doesNotMatch(empty.text, /本地库还没有龙虎榜数据/);
    assert.doesNotMatch(empty.text, /该日关注的席位没有上榜记录/);

    const noMatch = { ...noWatched, date: "2026-12-30", is_today: false, watched: WATCH.watched, matches: [], total_matches: 0 };
    const none = await render("WatchTab.tsx", "WatchView", {
      data: noMatch,
      search: { query: "", onQueryChange: noop, onSubmit: noop, results: [], loading: false, error: null, onPick: noop },
      onPickDate: noop,
      onUnwatch: noop,
    });
    assert.match(none.text, /该日关注的席位没有上榜记录/);
    assert.match(none.text, /2026-12-30 没有关注席位的龙虎榜记录/);
    assert.doesNotMatch(none.text, /还没有关注任何席位，所以没有命中记录/);
    assert.doesNotMatch(none.text, /让 AI 梳理关注席位/, "没有 useAiDraft 时不渲染按钮");
  });
});

test("席位风格:混杂/散户聚集席位不给主导标签;无日线样本时降级说明", async () => {
  await withView(async (render) => {
    const mixedStyle = {
      ...DETAIL.style,
      buy_style: {
        ...LHB_STYLE_FIXTURE.buy_style,
        sample: 20938, unmatched: 3010, sample_confidence: "high",
        top_key: "dip", top_label: "低吸/其他", top_share: 0.56,
        dominant_key: null, dominant_label: null, dominant_share: null,
        mixed: true, mixed_reason: "retail_aggregation",
        tags: ["散户聚集席位（多账户汇总）", "风格混杂（无单一主导）"],
      },
      sell_style: {
        ...LHB_STYLE_FIXTURE.sell_style,
        sample: 19848, unmatched: 4100, buy_sample: 20938,
        next_day_sell: { count: 5519, rate: 0.2636 },
        tags: ["次日兑现倾向较高", "短线快进快出"],
      },
      drift: {
        ...LHB_STYLE_FIXTURE.drift,
        detected: false, level: "mixed",
        note: "该席位为散户聚集/多账户汇总席位，风格混杂，不判断主导风格变化。",
      },
    };
    const mixed = await render("SeatDetailTab.tsx", "StyleSection", { style: mixedStyle });
    for (const s of [
      "席位风格", "散户聚集席位（多账户汇总）", "风格混杂（无单一主导）",
      "风格混杂/分散，不以单一标签归纳；首位为「低吸/其他」56.0%",
      "样本 20,938 次 · 高可信 · 未计入 3,010 条（无日线）",
      "该席位为散户聚集/多账户汇总席位，风格混杂，不判断主导风格变化。",
      "卖出样本 19,848 次 · 买入样本 20,938 次", "可见次日卖出率", "26.4%",
    ]) assert.ok(mixed.text.includes(s), `混杂席位应出现「${s}」`);
    assert.ok(!mixed.text.includes("主导手法："), "混杂席位不应给主导手法标签");

    const noDailyStyle = {
      ...DETAIL.style,
      buy_style: {
        ...LHB_STYLE_FIXTURE.buy_style,
        available: false, sample: 0, unmatched: 5, sample_confidence: "insufficient",
        categories: LHB_STYLE_FIXTURE.buy_style.categories.map((c) => ({ ...c, count: 0, share: 0 })),
        top_key: null, top_label: null, top_share: null,
        dominant_key: null, dominant_label: null, dominant_share: null,
        mixed: false, mixed_reason: null, tags: ["暂无日线样本"],
        avg_limit_up_boards: null, limit_up_share: null, leader_share: null,
        note: "未找到日线表 daily，无法统计席位买入手法与卖出节奏。",
      },
      sell_style: {
        ...LHB_STYLE_FIXTURE.sell_style,
        available: false, sample: 0, unmatched: 0, buy_sample: 0,
        next_day_sell: { count: 0, rate: null }, observed_sample: 0,
        avg_hold_days: null, median_hold_days: null,
        tags: ["暂无日线样本"],
        note: "未找到日线表 daily，无法统计卖出节奏。",
      },
      periods: [],
      drift: { ...LHB_STYLE_FIXTURE.drift, detected: false, level: "insufficient", note: "未找到可用的日线样本，暂不判断风格变化。" },
    };
    const none = await render("SeatDetailTab.tsx", "StyleSection", { style: noDailyStyle });
    assert.ok(none.text.includes("席位风格"));
    assert.ok(none.text.includes("未找到日线表 daily，无法统计席位买入手法与卖出节奏。"));
    assert.ok(!none.text.includes("涨停日买入占比"), "无日线样本时不渲染买入手法图");
    assert.ok(!none.text.includes("卖出日状态"), "无日线样本时不渲染卖出节奏图");
    assert.ok(none.text.includes("基础画像：板块分布与平均指标"), "基础画像仍保留");
  });
});

test("席位风格:小样本/季度分段/待确认变化的动态文案", async () => {
  await withView(async (render) => {
    const quarterPeriod = {
      ...LHB_STYLE_FIXTURE.periods[3],
      period: "2026Q2", label: "2026年二季度", start_date: "2026-04-01", end_date: "2026-06-30",
      buy_sample: 12,
    };
    const style = {
      ...DETAIL.style,
      period_granularity: "quarter",
      period_span_months: 10,
      buy_style: {
        ...LHB_STYLE_FIXTURE.buy_style,
        sample: 8, unmatched: 0, sample_confidence: "insufficient",
        top_share: 0.25, dominant_key: null, dominant_label: null, dominant_share: null,
        tags: ["样本不足（<10 次），不归纳风格"],
      },
      sell_style: {
        ...LHB_STYLE_FIXTURE.sell_style,
        buy_sample: 8,
        tags: ["样本不足（<10 次），不归纳卖出节奏"],
      },
      periods: [quarterPeriod],
      drift: {
        ...LHB_STYLE_FIXTURE.drift,
        detected: false, level: "warning",
        note: "主导手法有变化但暂未达确认阈值（更早 首板 100.0%，近期 高标接力 35.0%，旧主导近期 30.0%），标为待确认。",
      },
    };
    const r = await render("SeatDetailTab.tsx", "StyleSection", { style });
    for (const s of [
      "样本 8 次 · 样本不足", "样本不足/有限，暂不归纳主导手法；首位：首板（25.0%）",
      "风格变化（按季度）", "样本区间 10 个月 · 最近阶段 vs 更早历史",
      "2026年二季度", "样本 12 · 次日卖出 30%",
      "主导手法有变化但暂未达确认阈值", "标为待确认", "样本不足（<10 次），不归纳卖出节奏",
    ]) assert.ok(r.text.includes(s), `小样本/季度界面应出现「${s}」`);
    // 季度分段下，配色图例仍包含新增的 8 类手法
    for (const s of ["反包/弱转强", "二进三", "炸板/触板未封", "深水低吸/反核"]) {
      assert.ok(r.text.includes(s), `阶段图例应包含「${s}」`);
    }
  });
});
