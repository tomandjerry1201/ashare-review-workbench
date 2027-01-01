// 龙虎榜导出海报模型测试(纯函数,不测真实 canvas 像素)。
import assert from "node:assert/strict";
import test from "node:test";
import { buildLhbPosterModel, LHB_POSTER_FOOTER } from "../src/verticals/finance/lhb/poster.ts";
import { applyDailyFilters, DEFAULT_DAILY_FILTERS, formatCompactSignedMoney, stockStatusText } from "../src/verticals/finance/lhb/format.ts";

function stock(overrides: Record<string, unknown> = {}) {
  return {
    code: "002369",
    name: "卓翼科技",
    market: "SZ",
    board_type: "主板",
    is_st: false,
    is_gem_or_star: false,
    close: 12.34,
    pct_chg: 9.97,
    turnover_rate: 15.2,
    amount: 1234567890,
    float_market_cap: 5600000000,
    lhb_buy_amount: 250000000,
    lhb_sell_amount: 80000000,
    lhb_net_amount: 170000000,
    lhb_total_amount: 330000000,
    net_ratio: 10,
    deal_ratio: 12.5,
    d1_chg: null,
    d2_chg: null,
    d5_chg: null,
    d10_chg: null,
    buy_seat_count: 5,
    sell_seat_count: 4,
    primary_reason: "日涨幅偏离值达到7%的前5只证券",
    reasons: [],
    institution: null,
    top_buy_seats: [],
    top_sell_seats: [],
    ...overrides,
  };
}

function daily(stocks: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  return {
    date: "2026-12-31",
    first_date: "2026-10-01",
    latest_date: "2026-12-31",
    prev_date: "2026-12-30",
    next_date: null,
    covered: true,
    trading_day: true,
    counts: { stocks: stocks.length, events: 0, net_buy_stocks: 0, net_sell_stocks: 0, total_buy: null, total_sell: null },
    stocks,
    notes: [],
    money_unit: "yuan" as const,
    generated_at: "2026-12-31T19:30:00+08:00",
    ...overrides,
  };
}

test("海报模型:默认取前 15 名、标题/副标题/note、顺序保持不变", () => {
  const stocks = Array.from({ length: 20 }, (_, i) => stock({
    code: String(600000 + i),
    name: `样例${String(i + 1).padStart(2, "0")}`,
    lhb_net_amount: (20 - i) * 10000000,
  }));
  const model = buildLhbPosterModel(daily(stocks));
  assert.equal(model.title, "龙虎榜每日榜单 TOP15");
  assert.equal(model.rows.length, 15);
  assert.equal(model.total, 20);
  assert.equal(model.topN, 15);
  assert.equal(model.subtitle, "共 20 只，展示前 15 名");
  assert.equal(model.note, "共 20 只，展示前 15 名");
  assert.deepEqual(model.rows.map((r) => r.rank), Array.from({ length: 15 }, (_, i) => i + 1));
  assert.deepEqual(model.rows.map((r) => r.name), stocks.slice(0, 15).map((s) => s.name));
  assert.equal(model.footer, "公开数据整理，不构成任何投资建议，股市有风险，入市需谨慎");
  assert.equal(model.footer, LHB_POSTER_FOOTER);
});

test("海报模型:不足 15 只时展示全部、topN 可自定义、空榜单不崩", () => {
  const stocks = Array.from({ length: 3 }, (_, i) => stock({
    code: String(600000 + i), name: `少量${i + 1}`, lhb_net_amount: (3 - i) * 10000000,
  }));
  const three = buildLhbPosterModel(daily(stocks));
  assert.equal(three.title, "龙虎榜每日榜单 TOP3");
  assert.equal(three.rows.length, 3);
  assert.equal(three.subtitle, "共 3 只");
  assert.equal(three.note, undefined);

  const five = buildLhbPosterModel(daily(stocks), { topN: 5 });
  assert.equal(five.rows.length, 3);
  assert.equal(five.topN, 5);

  const twenty = Array.from({ length: 20 }, (_, i) => stock({ code: String(600000 + i), name: `甲${i}` }));
  const custom = buildLhbPosterModel(daily(twenty), { topN: 5 });
  assert.equal(custom.title, "龙虎榜每日榜单 TOP5");
  assert.equal(custom.rows.length, 5);
  assert.equal(custom.subtitle, "共 20 只，展示前 5 名");

  const empty = buildLhbPosterModel(daily([]));
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.title, "龙虎榜每日榜单 TOP0");
  assert.equal(empty.summary[0], "今日上榜 0 只");
  assert.equal(empty.summary[1], "净买第一 —");
  assert.equal(empty.summary[2], "净卖第一 —");
});

test("海报摘要:今日上榜数、净买第一/净卖第一(最大正净额/最小负净额),无方向写「—」", () => {
  const model = buildLhbPosterModel(daily([
    stock({ code: "000001", name: "甲股", lhb_net_amount: 434000000 }),
    stock({ code: "000002", name: "乙股", lhb_net_amount: -401000000 }),
    stock({ code: "000003", name: "丙股", lhb_net_amount: 50000000 }),
    stock({ code: "000004", name: "丁股", lhb_net_amount: -200000000 }),
    stock({ code: "000005", name: "戊股", lhb_net_amount: null }),
  ]));
  assert.deepEqual(model.summary, [
    "今日上榜 5 只",
    "净买第一 甲股 +4.34亿",
    "净卖第一 乙股 -4.01亿",
  ]);
  assert.equal(model.rows[0]!.name, "甲股");
  assert.equal(model.rows[0]!.rank, 1);

  const noDirection = buildLhbPosterModel(daily([
    stock({ code: "000001", name: "平股", lhb_net_amount: 0 }),
    stock({ code: "000002", name: "缺股", lhb_net_amount: null }),
  ]));
  assert.deepEqual(noDirection.summary, ["今日上榜 2 只", "净买第一 —", "净卖第一 —"]);

  // 只有净卖出、没有净买入时净买第一仍写「—」
  const onlySell = buildLhbPosterModel(daily([stock({ name: "卖股", lhb_net_amount: -123456789 })]));
  assert.deepEqual(onlySell.summary, ["今日上榜 1 只", "净买第一 —", "净卖第一 卖股 -1.23亿"]);
});

test("海报摘要取筛选后的榜单口径,并保留筛选后顺序", () => {
  const raw = daily([
    stock({ code: "000001", name: "主板股", is_st: false, is_gem_or_star: false, lhb_net_amount: 300000000 }),
    stock({ code: "000002", name: "ST股", is_st: true, is_gem_or_star: false, lhb_net_amount: 900000000 }),
    stock({ code: "300001", name: "创业板股", is_st: false, is_gem_or_star: true, lhb_net_amount: -500000000 }),
  ]);
  assert.deepEqual(raw.stocks.map((s) => s.name), ["主板股", "ST股", "创业板股"]);
  const filtered = applyDailyFilters(raw, DEFAULT_DAILY_FILTERS);
  const model = buildLhbPosterModel(filtered);
  assert.equal(model.total, 2);
  assert.deepEqual(model.rows.map((r) => r.name), ["主板股", "创业板股"]);
  assert.deepEqual(model.summary, [
    "今日上榜 2 只",
    "净买第一 主板股 +3.00亿",
    "净卖第一 创业板股 -5.00亿",
  ]);
});

test("海报席位胶囊:金额紧凑格式(亿/万/元/符号)、简称回退全名、最多各 4 个、title 含明细", () => {
  const fullName = "华泰证券股份有限公司深圳益田路荣超商务中心证券营业部";
  const model = buildLhbPosterModel(daily([
    stock({
      name: "胶囊股",
      top_buy_seats: [
        { seat_id: "s1", seat_name: fullName, short_name: "益田路", buy_amount: 143000000, sell_amount: 0, net_amount: 143000000 },
        { seat_id: "s2", seat_name: "机构专用", short_name: "", buy_amount: 80960000, sell_amount: 0, net_amount: 80960000 },
        { seat_id: "s3", seat_name: "某营业部", short_name: "某部", buy_amount: 12000000, sell_amount: 0, net_amount: 12000000 },
        { seat_id: "s4", seat_name: "小单营业部", short_name: "小单", buy_amount: 9500, sell_amount: 0, net_amount: 9500 },
        { seat_id: "s5", seat_name: "被截断营业部", short_name: "截断", buy_amount: 99000000, sell_amount: 0, net_amount: 99000000 },
      ],
      top_sell_seats: [
        { seat_id: "s6", seat_name: "拉萨营业部", short_name: "拉萨", buy_amount: 0, sell_amount: 120000000, net_amount: -120000000 },
        { seat_id: "s7", seat_name: "某卖出营业部", short_name: "某卖", buy_amount: 0, sell_amount: 81020000, net_amount: -81020000 },
        { seat_id: "s8", seat_name: "小卖营业部", short_name: "小卖", buy_amount: 0, sell_amount: 5000, net_amount: -5000 },
        { seat_id: "s9", seat_name: "十二万营业部", short_name: "十二万", buy_amount: 0, sell_amount: 120000, net_amount: -120000 },
        { seat_id: "s10", seat_name: "被截断卖方", short_name: "截卖", buy_amount: 0, sell_amount: 70000000, net_amount: -70000000 },
      ],
    }),
  ]));
  const row = model.rows[0]!;
  assert.equal(row.buySeats.length, 4);
  assert.equal(row.sellSeats.length, 4);
  assert.deepEqual(row.buySeats.map((x) => [x.name, x.amountText, x.positive]), [
    ["益田路", "+1.43亿", true],
    ["机构专用", "+8096万", true],
    ["某部", "+1200万", true],
    ["小单", "+9500元", true],
  ]);
  assert.deepEqual(row.sellSeats.map((x) => [x.name, x.amountText, x.positive]), [
    ["拉萨", "-1.20亿", false],
    ["某卖", "-8102万", false],
    ["小卖", "-5000元", false],
    ["十二万", "-12万", false],
  ]);
  assert.ok(row.buySeats[0]!.title?.includes(fullName));
  assert.match(row.buySeats[0]!.title ?? "", /买入 1\.43 亿/);
  assert.match(row.buySeats[0]!.title ?? "", /卖出 0 元/);
  assert.match(row.buySeats[0]!.title ?? "", /净额 \+1\.43 亿/);
  assert.match(row.sellSeats[0]!.title ?? "", /净额 -1\.20 亿/);
});

test("紧凑金额格式:亿两位、万取整、元取整、符号与缺失", () => {
  assert.equal(formatCompactSignedMoney(143000000), "+1.43亿");
  assert.equal(formatCompactSignedMoney(-120000000), "-1.20亿");
  assert.equal(formatCompactSignedMoney(80960000), "+8096万");
  assert.equal(formatCompactSignedMoney(-81020000), "-8102万");
  assert.equal(formatCompactSignedMoney(12000000), "+1200万");
  assert.equal(formatCompactSignedMoney(-120000), "-12万");
  assert.equal(formatCompactSignedMoney(9500), "+9500元");
  assert.equal(formatCompactSignedMoney(-5000), "-5000元");
  assert.equal(formatCompactSignedMoney(0), "0元");
  assert.equal(formatCompactSignedMoney(null), "—");
  assert.equal(formatCompactSignedMoney(undefined), "—");
});

test("海报行:涨跌幅文本/方向与涨跌状态判定(主板/20cm/ST/北交所/新股超幅度/缺失)", () => {
  const cases: Array<{ label: string; s: Record<string, unknown>; pctText: string; dir: "up" | "down" | "flat"; status: string }> = [
    { label: "主板涨停", s: { pct_chg: 9.97 }, pctText: "+9.97%", dir: "up", status: "涨停" },
    { label: "主板大涨", s: { pct_chg: 7.14 }, pctText: "+7.14%", dir: "up", status: "大涨" },
    { label: "主板上涨", s: { pct_chg: 3.16 }, pctText: "+3.16%", dir: "up", status: "上涨" },
    { label: "平盘", s: { pct_chg: 0 }, pctText: "0.00%", dir: "flat", status: "平盘" },
    { label: "主板下跌", s: { pct_chg: -1.29 }, pctText: "-1.29%", dir: "down", status: "下跌" },
    { label: "主板大跌", s: { pct_chg: -7.0 }, pctText: "-7.00%", dir: "down", status: "大跌" },
    { label: "主板跌停", s: { pct_chg: -9.98 }, pctText: "-9.98%", dir: "down", status: "跌停" },
    {
      label: "创业板 20cm 涨停", s: { code: "300001", board_type: "创业板", is_gem_or_star: true, pct_chg: 19.99 },
      pctText: "+19.99%", dir: "up", status: "涨停",
    },
    {
      label: "科创板 20cm 跌停", s: { code: "688001", board_type: "科创板", is_gem_or_star: true, pct_chg: -19.98 },
      pctText: "-19.98%", dir: "down", status: "跌停",
    },
    {
      label: "ST 主板 5cm 涨停", s: { name: "*ST 测试", board_type: "主板", is_st: true, pct_chg: 4.98 },
      pctText: "+4.98%", dir: "up", status: "涨停",
    },
    {
      label: "北交所 30cm 涨停", s: { code: "830001", market: "BJ", board_type: "北交所", is_gem_or_star: false, pct_chg: 29.9 },
      pctText: "+29.90%", dir: "up", status: "涨停",
    },
    {
      label: "新股超幅度大涨", s: { name: "新股测试", pct_chg: 330.57 },
      pctText: "+330.57%", dir: "up", status: "大涨",
    },
    {
      label: "超出幅度大跌", s: { name: "异常大跌", pct_chg: -30 },
      pctText: "-30.00%", dir: "down", status: "大跌",
    },
    { label: "缺失涨跌幅", s: { pct_chg: null }, pctText: "—", dir: "flat", status: "" },
  ];
  const model = buildLhbPosterModel(daily(cases.map((c, i) => stock({
    code: String(600000 + i), name: `状态${i}`, ...c.s,
  }))));
  cases.forEach((c, i) => {
    const row = model.rows[i]!;
    assert.equal(row.pctText, c.pctText, `${c.label} pctText`);
    assert.equal(row.pctDir, c.dir, `${c.label} pctDir`);
    assert.equal(row.statusText, c.status, `${c.label} statusText`);
  });
  // 直接测状态函数(与海报共用);缺失 is_st 时按名称正则判定 ST
  assert.equal(stockStatusText(stock({ name: "ST 测试", board_type: "主板", pct_chg: 4.98, is_st: undefined }) as never), "涨停");
  assert.equal(stockStatusText(stock({ name: "平安银行", board_type: "主板", pct_chg: 0 }) as never), "平盘");
  assert.equal(stockStatusText(stock({ name: "平安银行", board_type: "主板", pct_chg: null }) as never), "");
});

test("海报模型:旧数据缺失新增字段时用名称/板块/代码前缀兜底,席位缺失按空数组", () => {
  const legacySt = stock({
    code: "600001", name: "*ST 旧数据", board_type: "主板", pct_chg: 4.98,
    is_st: undefined, is_gem_or_star: undefined, top_buy_seats: undefined, top_sell_seats: undefined,
  });
  const legacyGem = stock({
    code: "300001", name: "创业板旧数据", board_type: null, pct_chg: 19.99,
    is_st: undefined, is_gem_or_star: undefined, top_buy_seats: undefined, top_sell_seats: undefined,
  });
  const legacyStar = stock({
    code: "688001", name: "科创板旧数据", board_type: null, pct_chg: -19.99,
    is_st: undefined, is_gem_or_star: undefined, top_buy_seats: undefined, top_sell_seats: undefined,
  });
  const noFields = stock({ code: "000001", name: "退市测试退", board_type: "主板", pct_chg: 4.95, is_st: undefined });
  const model = buildLhbPosterModel(daily([legacySt, legacyGem, legacyStar, noFields]));
  assert.equal(model.rows[0]!.statusText, "涨停");
  assert.equal(model.rows[1]!.statusText, "涨停");
  assert.equal(model.rows[2]!.statusText, "跌停");
  assert.equal(model.rows[3]!.statusText, "涨停");
  for (const row of model.rows) {
    assert.deepEqual(row.buySeats, []);
    assert.deepEqual(row.sellSeats, []);
  }
});

test("海报日期:日期标签 MM.DD、星期按 UTC 计算、年份;非法日期回退原值", () => {
  const thursday = buildLhbPosterModel(daily([stock()], { date: "2026-12-31" }));
  assert.equal(thursday.dateLabel, "12.31");
  assert.equal(thursday.weekday, "周四");
  assert.equal(thursday.year, "2026");

  const monday = buildLhbPosterModel(daily([stock()], { date: "2026-01-05" }));
  assert.equal(monday.dateLabel, "01.05");
  assert.equal(monday.weekday, "周一");
  assert.equal(monday.year, "2026");

  const bad = buildLhbPosterModel(daily([stock()], { date: "2026/12/31" }));
  assert.equal(bad.dateLabel, "2026/12/31");
  assert.equal(bad.weekday, "—");
  assert.equal(bad.year, "");

  const nullDate = buildLhbPosterModel(daily([stock()], { date: null }));
  assert.equal(nullDate.dateLabel, "—");
  assert.equal(nullDate.weekday, "—");
  assert.equal(nullDate.year, "");
});
