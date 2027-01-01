// 龙虎榜界面测试:用 vite SSR 把纯展示组件渲染成 HTML,断言用户看得到什么(文案 / 表格内容 / 缺值「—」/ 不荐股)。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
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
  },
  premium: {
    d1: { avg: 1.2, median: 0.5, win_rate: 0.555, sample: 20, missing: 2 },
    d2: { avg: 2.4, median: 1.1, win_rate: 0.6, sample: 18, missing: 4 },
    d5: { avg: null, median: null, win_rate: null, sample: 0, missing: 22 },
    d10: { avg: -3.2, median: -2.5, win_rate: 0.352, sample: 15, missing: 7 },
    note: "上榜后涨跌幅口径参考东财；样本少于 5 次时不给均值。",
  },
  monthly: [
    { month: "2026-11", buy_amount: 400000000, sell_amount: 200000000, net_amount: 200000000, trade_days: 6, events: 8 },
    { month: "2026-12", buy_amount: 834567890, sell_amount: 256789000, net_amount: 577778890, trade_days: 6, events: 10 },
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

test("每日榜单:渲染摘要、股票、原因、机构、缺值「—」与展开明细;不出现荐股措辞", async () => {
  await withView(async (render) => {
    const { html, text } = await render("DailyTab.tsx", "DailyView", {
      data: DAILY,
      expanded: { "002369": { state: "done", data: STOCK_DETAIL }, "000001": { state: "failed", why: "东财超时" } },
      onToggle: noop,
      onRetryDetail: noop,
      onDateChange: noop,
      onAiDraft: noop,
    });

    // 日期控制与状态
    assert.match(html, /aria-label="龙虎榜日期"/);
    for (const s of ["上一交易日", "下一交易日", "数据日期 2026-12-30", "最新有数据日 2026-12-31", "历史库已覆盖", "交易日"]) {
      assert.ok(text.includes(s), `应出现「${s}」`);
    }
    // AI 预填按钮(有 draft 回调时显示)与提示文案
    assert.match(text, /让 AI 复盘今日榜单/);
    assert.match(text, /填入右上角「问 Agent」输入框，你可改后自行发送/);
    assert.match(html, /title="填入右上角「问 Agent」输入框，你可改后自行发送"/);
    assert.match(html, /aria-label="让 AI 复盘今日榜单（填入右上角「问 Agent」输入框，你可改后自行发送）"/);
    // 摘要卡
    for (const s of ["上榜股票数", "上榜事件数", "净买入股票数", "净卖出股票数", "主事件合计买入", "主事件合计卖出", "5.50 亿", "2.70 亿"]) {
      assert.ok(text.includes(s), `摘要应出现「${s}」`);
    }
    // 股票行 + 金额换算 + 涨跌颜色
    assert.match(text, /卓翼科技/);
    assert.match(text, /002369 · SZ · 主板/);
    assert.match(text, /\+10\.10%/);
    assert.match(text, /\+1\.70 亿/);
    assert.match(text, /买 2\.50 亿/);
    assert.match(text, /卖 8,000\.00 万/);
    assert.match(text, /日涨幅偏离值达到7%的前5只证券/);
    assert.match(text, /共 2 条/);
    assert.match(text, /12\.35 亿/);
    assert.match(text, /15\.20%/);
    assert.match(html, /class="[^"]*text-danger[^"]*">\+10\.10%</);
    // 缺失值显示 —,不显示成 0
    assert.match(text, /平安银行/);
    assert.match(text, /000001 · SZ/);
    const row2 = text.slice(text.indexOf("平安银行"), text.indexOf("平安银行") + 160);
    assert.match(row2, /—/);
    assert.doesNotMatch(row2, /\+0\.00%|0\.00 亿|0 只/);
    // 展开明细
    for (const s of ["买入席位 Top5", "卖出席位 Top5", "益田路", "绍兴", "拉萨团结路", "机构买入次数", "机构净额", "+6,000.00 万"]) {
      assert.ok(text.includes(s), `展开明细应出现「${s}」`);
    }
    assert.match(text, /连续三个交易日内收盘价格涨幅偏离值累计达到20%/);
    assert.match(text, /收盘涨幅 10\.10%，偏离值达到上榜标准/);
    assert.match(text, /说明：收盘涨幅 10\.10%，偏离值达到上榜标准/);
    assert.match(html, /href="\/lhb\/seat\?seat=s1"/);
    assert.match(html, /href="\/lhb\/seat\?seat=s3"/);
    // 失败的单只明细
    assert.match(text, /上榜明细没取到：东财超时/);
    assert.match(text, /重试/);
    assert.doesNotMatch(text, NO_ADVICE);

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
    const { text } = await render("DailyTab.tsx", "DailyView", { data: uncovered, expanded: {}, onToggle: noop, onDateChange: noop });
    assert.match(text, /当前日期不在历史龙虎榜覆盖范围内/);
    assert.match(text, /2026-09-01 不在历史龙虎榜覆盖范围内（覆盖从 2026-10-01 开始）/);
    assert.match(text, /该日期不在龙虎榜历史覆盖范围内/);
    assert.doesNotMatch(text, /上榜股票数|0 家涨停|0 只涨停/);
    assert.match(text, /回到最新（2026-12-31）/);

    const emptyCovered = {
      ...DAILY,
      stocks: [],
      counts: { stocks: 0, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: 0, total_sell: 0 },
      notes: ["该交易日没有上榜记录"],
    };
    const empty = await render("DailyTab.tsx", "DailyView", { data: emptyCovered, expanded: {}, onToggle: noop, onDateChange: noop });
    assert.match(empty.text, /这一天没有龙虎榜上榜股票/);
    assert.match(empty.text, /该交易日没有上榜记录/);
    assert.doesNotMatch(empty.text, /0 家涨停/);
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

test("席位详情(交易明细):渲染摘要、月度图替代表、溢价、风格、交易明细与免责口径", async () => {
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

    // 月度图:EChart 容器 + 可展开数据表(读屏替代)
    assert.match(html, /role="img" aria-label="月度买卖净额"/);
    assert.match(text, /查看数据表：月度买卖净额/);
    assert.match(text, /2026-12/);
    assert.match(text, /8\.35 亿/);
    assert.match(text, /\+5\.78 亿/);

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

    // 风格
    for (const s of ["买入风格", "板块类型分布", "主板", "12 次 · 60.0%", "创业板", "6 次 · 30.0%", "追涨强势股", "平均指标", "平均上榜涨跌幅", "平均换手率", "平均流通市值", "平均买入额", "平均净额"]) {
      assert.ok(text.includes(s), `风格应出现「${s}」`);
    }
    assert.match(text, /风格标签[：:]\s*追涨强势股/);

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
