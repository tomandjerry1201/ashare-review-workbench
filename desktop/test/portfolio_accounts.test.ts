/**
 * 投资账号展示 / 聚合纯函数、账号卡片 / 表单 / 流水编辑组件、以及后端请求体形状的测试。
 * 全部用合成数据(不含真实账号或交易)。
 */
import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";

import { backend } from "../src/verticals/finance/lib/backend.ts";
import type { AccountSummary, Quote } from "../src/verticals/finance/lib/api.ts";
import {
  EMPTY_FEE_RATES, type AccountView, type HoldingRow, type Trade,
} from "../src/verticals/finance/lib/holdings.ts";
import {
  accountCny, accountDeleteConfirm, accountDisplayTotals, accountFormOf, accountFormPayload, accountMetrics,
  accountUnquoted, combineAccounts, dayPnlMissingReason, emptyAccountForm, hasFeeRates,
} from "../src/verticals/finance/lib/accountSummary.ts";
import type { HomeHolding } from "../src/verticals/finance/lib/homeDashboard.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

const row = (symbol: string, name: string, shares: number, cost: number): HoldingRow => ({
  symbol, name, shares, unit_cost: cost / shares, cost_total: cost, opened_at: "2026-01-05",
  lots: [], realized_pnl: 0, dividends: 0, fees: 0, trade_count: 1,
});

const accountView = (over: Partial<AccountView> = {}): AccountView => ({
  method: "average", holdings: [], closed: [], realized: [], dividends: [], issues: [],
  name: "华泰", broker: "华泰证券", virtual: false, record_id: "a1", note: "",
  fee_rates: { ...EMPTY_FEE_RATES }, initial_cash: null, cash_anchor: null, cash: null,
  trade_count: 0, first_date: null, last_date: null, ...over,
});

const trade = (over: Partial<Trade> = {}): Trade => ({
  id: "t1", symbol: "600519", name: "茅台", account: "华泰", type: "buy", date: "2026-08-01",
  shares: 100, price: 10, fee: 0, amount: null, ratio: null, note: "", migrated_from: "", created_at: "2026-08-01T00:00:00Z",
  ...over,
});

const quote = (price: number, last_close: number | null = null, quote_time: string | null = null): Quote => ({
  name: "行情名", price, last_close, change_pct: null, market: "CN", currency: "CNY",
  pe_ttm: null, pb: null, mcap_yi: null, turnover_pct: null, limit_up: null, limit_down: null,
  float_mcap_yi: null, amount_yuan: null, quote_time,
});

const homeRow = (over: Partial<HomeHolding> = {}): HomeHolding => ({
  code: "600519", name: "茅台", market: "CN", currency: "CNY", shares: 100, cost_total: 1000,
  price: 12, change_pct: null, market_value: 1200, pnl: 200, pnl_pct: 20, day_pnl: 100, day_note: null, ...over,
});

const accountSummary = (over: Partial<AccountSummary> = {}): AccountSummary => ({
  name: "华泰", broker: "华泰证券", virtual: false, record_id: "a1", note: "",
  fee_rates: { ...EMPTY_FEE_RATES }, initial_cash: 5000, cash_anchor: null, cash: 5000,
  trade_count: 1, first_date: "2026-08-01", last_date: "2026-08-01",
  holdings: [], home: [], closed: [], issues: [], realized: [], dividends: [], realized_totals: [],
  totals: [], total_assets: 5000, total_assets_note: null, ...over,
});

/* ------------------------------------------------------------------ */
/* 1. 纯函数                                                            */
/* ------------------------------------------------------------------ */

test("单账号指标:持仓市值/当日盈亏复用首页口径;总资产只在现金已知、全 CNY、无缺行情时给", () => {
  const h = row("600519", "茅台", 100, 1000);
  const at = new Date("2026-09-01T06:00:00Z"); // 上海 14:00
  const q = { "600519": quote(12, 11, "2026-09-01 14:30:00") };
  const m = accountMetrics(accountView({ holdings: [h], cash: 5000 }), q, [trade({ date: "2026-08-01" })], at);
  assert.equal(m.holdings[0]!.market_value, 1200);
  assert.equal(m.totals[0]!.market_value, 1200);
  assert.equal(m.totals[0]!.day_pnl, 100, "(12-11)×100");
  assert.equal(m.totals[0]!.day_pnl_pct, 9.09);
  assert.equal(m.total_assets, 6200);
  assert.equal(m.total_assets_note, null);

  // 当日有买入 → 当日盈亏算不了,不拿昨收硬算
  const boughtToday = accountMetrics(accountView({ holdings: [h], cash: 5000 }), q, [trade({ date: "2026-09-01" })], at);
  assert.equal(boughtToday.totals[0]!.day_pnl, null);
  assert.equal(dayPnlMissingReason(boughtToday.totals), "当日有买卖、送转或没取到昨收");

  // 没取到行情 → 总资产未知,原因写清
  const noQuote = accountMetrics(accountView({ holdings: [h], cash: 5000 }), {}, [], at);
  assert.equal(noQuote.holdings[0]!.price, null);
  assert.equal(noQuote.total_assets, null);
  assert.equal(noQuote.total_assets_note, "有 1 只没取到行情");
  assert.equal(dayPnlMissingReason(noQuote.totals), "没取到行情");

  // 含其他币种 → 不合并总资产
  const hk = row("00700.HK", "腾讯控股", 10, 4200);
  const hkQuote = { "00700.HK": { ...quote(400, 390, null), market: "HK" as const, currency: "HKD" as const } };
  const mixed = accountMetrics(accountView({ holdings: [hk], cash: 1000 }), hkQuote, [], at);
  assert.equal(mixed.total_assets, null);
  assert.equal(mixed.total_assets_note, "含其他币种，不合并总资产");

  // 现金未设置 → 总资产未知(不是 0)
  const noCash = accountMetrics(accountView({ holdings: [h], cash: null }), q, [], at);
  assert.equal(noCash.total_assets, null);
  assert.equal(noCash.total_assets_note, "账户余额未设置");

  // 空账号 → 总资产 = 现金
  const empty = accountMetrics(accountView({ holdings: [], cash: 800 }), {}, [], at);
  assert.deepEqual(empty.holdings, []);
  assert.deepEqual(empty.totals, []);
  assert.equal(empty.total_assets, 800);
  assert.equal(empty.total_assets_note, null);
});

test("全部账号合计:只有每个账号都已知才相加;不把未知当 0,不跨币种", () => {
  const a = accountSummary({
    name: "华泰", total_assets: 6200, cash: 5000, trade_count: 2,
    holdings: [{ code: "600519", name: "茅台", shares: 100, cost: 10, cost_total: 1000, market: "CN", currency: "CNY", opened_at: "2026-01-05", realized_pnl: 0, dividends: 0, price: 12, market_value: 1200, pnl: 200, pnl_pct: 20 }],
    home: [homeRow({ day_pnl: 100 })],
    realized_totals: [{ currency: "CNY", pnl: 50, dividends: 8 }],
  });
  const b = accountSummary({
    name: "空账号", total_assets: 800, cash: 800, trade_count: 0, holdings: [], home: [],
    realized_totals: [],
  });
  const c = combineAccounts([a, b]);
  assert.equal(c.account_count, 2);
  assert.equal(c.total_assets, 7000);
  assert.equal(c.total_assets_note, null);
  assert.equal(c.cash, 5800);
  assert.equal(c.cash_note, null);
  assert.equal(c.trade_count, 2);
  assert.equal(c.holding_count, 1);
  assert.equal(c.totals.length, 1);
  assert.equal(c.totals[0]!.market_value, 1200);
  assert.equal(c.totals[0]!.day_pnl, 100);

  const unknown = accountSummary({ name: "港股", total_assets: null, total_assets_note: "含其他币种，不合并总资产", cash: null });
  const d = combineAccounts([a, unknown]);
  assert.equal(d.total_assets, null);
  assert.equal(d.total_assets_note, "有 1 个账号总资产未知（含其他币种，不合并总资产）");
  assert.equal(d.cash, null);
  assert.equal(d.cash_note, "有 1 个账号未设置账户余额");

  const empty = combineAccounts([]);
  assert.equal(empty.account_count, 0);
  assert.equal(empty.total_assets, null);
  assert.equal(empty.total_assets_note, "还没有投资账号");
  assert.equal(empty.cash, null);
  assert.equal(empty.cash_note, "还没有投资账号");
  assert.deepEqual(empty.totals, []);

  // 同币种当日盈亏合并后按合计昨收算涨跌%
  const dayA = combineAccounts([accountSummary({ name: "A", home: [homeRow({ code: "600519", market_value: 1200, day_pnl: 100, day_pnl_pct: 9.09 })] })]);
  const dayB = combineAccounts([accountSummary({ name: "B", home: [homeRow({ code: "000001", name: "平安", market_value: 2200, day_pnl: 100, day_pnl_pct: 4.76 })] })]);
  const both = combineAccounts([accountSummary({ name: "A", home: [homeRow({ code: "600519", market_value: 1200, day_pnl: 100, day_pnl_pct: 9.09 })] }), accountSummary({ name: "B", home: [homeRow({ code: "000001", name: "平安", market_value: 2200, day_pnl: 100, day_pnl_pct: 4.76 })] })]);
  assert.equal(dayA.totals[0]!.day_pnl, 100);
  assert.equal(dayB.totals[0]!.day_pnl, 100);
  assert.equal(both.totals[0]!.day_pnl, 200);
  assert.equal(both.totals[0]!.market_value, 3400);
  assert.equal(both.totals[0]!.day_pnl_pct, Math.round((200 / (3400 - 200)) * 100 * 100) / 100, "分母是昨收市值(今天市值−今天赚的)");
});

test("单账号展示数据:币种卡片只列有行情的;缺行情单独计数;人民币合计用账号自己的币种", () => {
  const acc = accountSummary({
    totals: [
      { currency: "CNY", label: "人民币", market_value: 1200, cost: 1000, pnl: 200, pnl_pct: 20, day_pnl: 100, day_pnl_pct: 9.09, day_missing: 0, unquoted: 1 },
      { currency: "USD", label: "美元", market_value: null, cost: null, pnl: null, pnl_pct: null, day_pnl: null, day_pnl_pct: null, day_missing: 0, unquoted: 2 },
    ],
  });
  assert.deepEqual(accountDisplayTotals(acc).map((t) => [t.currency, t.market, t.market_value]), [["CNY", "CN", 1200]]);
  assert.deepEqual(accountUnquoted(acc), [{ currency: "CNY", count: 1 }, { currency: "USD", count: 2 }]);
  const fx = { USD: 7, HKD: null, date: "2026-09-01", fetched_at: null };
  assert.equal(accountCny(acc, fx), null, "账号只有人民币有行情,不给折合人民币卡");
  const acc2 = accountSummary({
    totals: [
      { currency: "CNY", label: "人民币", market_value: 1200, cost: 1000, pnl: 200, pnl_pct: 20, day_pnl: null, day_pnl_pct: null, day_missing: 0, unquoted: 0 },
      { currency: "USD", label: "美元", market_value: 100, cost: 120, pnl: -20, pnl_pct: -16.67, day_pnl: null, day_pnl_pct: null, day_missing: 0, unquoted: 0 },
    ],
  });
  const cny = accountCny(acc2, fx);
  assert.ok(cny && !("missing" in cny));
  assert.equal(cny.market_value, 1200 + 700);
  assert.equal(cny.cost, 1000 + 840);
  assert.equal(cny.pnl, 60);
  assert.deepEqual(accountCny(acc2, { USD: null, HKD: null, date: null, fetched_at: null }), { missing: ["USD"] });
});

test("账号表单:整条保存带全部字段;空/非法/超范围报错;清空基准成对 null;删除确认写明交易笔数与备份", () => {
  const base = emptyAccountForm();
  assert.ok("error" in accountFormPayload(base) && /账号名称不能为空/.test((accountFormPayload(base) as { error: string }).error));
  assert.ok("error" in accountFormPayload({ ...base, name: "x".repeat(41) }) && /最多 40/.test((accountFormPayload({ ...base, name: "x".repeat(41) }) as { error: string }).error));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", broker: "x".repeat(41) }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", note: "x".repeat(1001) }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", initial_cash: "-1" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", initial_cash: "abc" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", commission_min: "-1" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", commission_rate: "abc" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", commission_rate: "-0.1" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", stamp_tax_rate: "101" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", cash_anchor_date: "2026-01-01" }) && /成对/.test((accountFormPayload({ ...base, name: "甲", cash_anchor_date: "2026-01-01" }) as { error: string }).error));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", cash_anchor_date: "2026-02-30", cash_anchor_amount: "100" }));
  assert.ok("error" in accountFormPayload({ ...base, name: "甲", cash_anchor_date: "2026-01-01", cash_anchor_amount: "abc" }));

  const ok = accountFormPayload({
    ...base, name: " 华泰 ", broker: "华泰证券", initial_cash: "10000",
    cash_anchor_date: "2026-01-01", cash_anchor_amount: "8000",
    commission_rate: "0.025", commission_min: "5", stamp_tax_rate: "0.05", transfer_fee_rate: "0.001", regulatory_rate: "0.002",
    note: " 主账户 ",
  });
  assert.ok("input" in ok);
  if ("input" in ok) {
    assert.deepEqual(ok.input, {
      name: "华泰", broker: "华泰证券", initial_cash: 10000, cash_anchor_date: "2026-01-01", cash_anchor_amount: 8000,
      commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002,
      note: "主账户",
    });
    assert.equal("record_id" in ok.input, false, "新建不带 record_id");
  }
  const blank = accountFormPayload({ ...base, name: "甲" });
  assert.ok("input" in blank);
  if ("input" in blank) {
    assert.equal(blank.input.initial_cash, null);
    assert.equal(blank.input.cash_anchor_date, null);
    assert.equal(blank.input.cash_anchor_amount, null);
    assert.equal(blank.input.commission_rate, null);
    assert.equal(blank.input.commission_min, null);
    assert.equal(blank.input.stamp_tax_rate, null);
  }

  const existing = accountSummary({
    name: "华泰", record_id: "acc1", initial_cash: 8000, cash_anchor: { date: "2026-03-06", amount: 23000.24 },
    fee_rates: { commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002 },
  });
  const form = accountFormOf(existing);
  assert.equal(form.record_id, "acc1");
  assert.equal(form.cash_anchor_date, "2026-03-06");
  assert.equal(form.cash_anchor_amount, "23000.24");
  assert.equal(form.commission_rate, "0.025");
  assert.equal(form.stamp_tax_rate, "0.05");
  const keep = accountFormPayload(form);
  assert.ok("input" in keep);
  if ("input" in keep) {
    assert.equal(keep.input.record_id, "acc1");
    assert.equal(keep.input.cash_anchor_date, "2026-03-06");
    assert.equal(keep.input.cash_anchor_amount, 23000.24);
    assert.equal(keep.input.commission_rate, 0.00025);
  }
  const cleared = accountFormPayload({ ...form, clear_anchor: true });
  assert.ok("input" in cleared);
  if ("input" in cleared) {
    assert.equal(cleared.input.cash_anchor_date, null);
    assert.equal(cleared.input.cash_anchor_amount, null);
    assert.equal(cleared.input.commission_rate, 0.00025, "其余字段仍按当前值发送");
    assert.equal(cleared.input.record_id, "acc1");
  }

  assert.equal(hasFeeRates(EMPTY_FEE_RATES), false);
  assert.equal(hasFeeRates({ ...EMPTY_FEE_RATES, commission_min: 5 }), true);
  assert.match(accountDeleteConfirm({ name: "华泰", trade_count: 3 }), /连同 3 笔交易一起删除（删除前会备份）/);
  assert.match(accountDeleteConfirm({ name: "华泰", trade_count: 0 }), /删除账号「华泰」（删除前会备份）/);
});

/* ------------------------------------------------------------------ */
/* 2. 组件渲染                                                          */
/* ------------------------------------------------------------------ */

test("账号卡片:全部账户汇总 + 每账号卡;未知总资产/余额给「—」+原因;隐私模式遮金额不遮百分比", async () => {
  await withRenderer(async (r) => {
    const { AccountCards } = await r.load("/src/verticals/finance/components/AccountCards.tsx");
    const ht = accountSummary({
      name: "华泰", broker: "华泰证券", cash: 5000, total_assets: 6200, trade_count: 2,
      holdings: [{ code: "600519", name: "茅台", shares: 100, cost: 10, cost_total: 1000, market: "CN", currency: "CNY", opened_at: "2026-01-05", realized_pnl: 0, dividends: 0, price: 12, market_value: 1200, pnl: 200, pnl_pct: 20 }],
      home: [homeRow({ day_pnl: 100, day_pnl_pct: 9.09 })],
      totals: [{ currency: "CNY", label: "人民币", market_value: 1200, cost: 1000, pnl: 200, pnl_pct: 20, day_pnl: 100, day_pnl_pct: 9.09, day_missing: 0, unquoted: 0 }],
      realized_totals: [{ currency: "CNY", pnl: 50, dividends: 8 }],
    });
    const v = accountSummary({
      name: "虚拟账号", virtual: true, broker: "", record_id: null, cash: null, total_assets: null,
      total_assets_note: "账户余额未设置", initial_cash: null, trade_count: 0, holdings: [],
    });
    const props = { accounts: [ht, v], selected: "华泰", hide: false, realizedTotals: [{ currency: "CNY" as const, pnl: 50, dividends: 8 }], onSelect: () => {}, onEdit: () => {}, onCreate: () => {} };
    const html = r.html(AccountCards, props);
    const t = textOf(html);
    assert.match(t, /投资账号/);
    assert.match(t, /新建账号/);
    assert.match(t, /全部账户/);
    assert.match(t, /2 个账号/);
    assert.match(t, /华泰/);
    assert.match(t, /华泰证券/);
    assert.match(t, /虚拟账号/);
    assert.match(t, /未认领/);
    assert.match(t, /总资产 ¥6,200/);
    assert.match(t, /账户余额 ¥5,000/);
    assert.match(t, /未设置/);
    assert.match(t, /点编辑设置初始资金或余额基准/);
    assert.match(t, /当日盈亏 CNY \+100\s*\(\+9\.09%\)/);
    assert.match(t, /浮动盈亏 CNY \+200/);
    assert.match(t, /已实现盈亏 CNY \+50/);
    assert.match(t, /分红 CNY 8/);
    assert.match(t, /2 笔 · 1 只/);
    assert.match(t, /有 1 个账号总资产未知（账户余额未设置）/, "有账号总资产未知时全部账户不给合计");
    assert.match(t, /有 1 个账号未设置账户余额/);
    assert.match(html, /aria-label="编辑账号 华泰"/);
    const pressed = html.match(/<button[^>]*aria-pressed="true"[^>]*>/g) ?? [];
    assert.equal(pressed.length, 1, "只有选中的账号卡 aria-pressed=true");
    assert.ok(html.slice(html.indexOf(pressed[0]!)).includes("华泰"), "选中的是华泰卡");

    const hidden = r.html(AccountCards, { ...props, hide: true });
    const masked = textOf(hidden);
    assert.match(masked, /••••/);
    for (const secret of ["6,200", "5,000", "1,200", "+200", "+100", "+50"]) {
      assert.equal(masked.includes(secret), false, `隐私模式下不应出现 ${secret}`);
    }
    assert.match(masked, /\+9\.09%/, "百分比不遮");

    // 没有账号时:空态 + 新建账号入口
    const empty = textOf(r.html(AccountCards, { accounts: [], selected: null, hide: false, onSelect: () => {}, onCreate: () => {} }));
    assert.match(empty, /还没有投资账号/);
    assert.match(empty, /新建账号/);

    // 当日盈亏算不了:显示「—」+ 原因,不显示 0
    const noDay = accountSummary({
      name: "当日未知", totals: [{ currency: "CNY", label: "人民币", market_value: 1200, cost: 1000, pnl: 200, pnl_pct: 20, day_pnl: null, day_pnl_pct: null, day_missing: 1, unquoted: 0 }],
    });
    const noDayText = textOf(r.html(AccountCards, { accounts: [noDay], selected: null, hide: false, onSelect: () => {} }));
    assert.match(noDayText, /当日有买卖、送转或没取到昨收/);
    const mixedDay = accountSummary({
      name: "混合", totals: [
        { currency: "CNY", label: "人民币", market_value: 1200, cost: 1000, pnl: 200, pnl_pct: 20, day_pnl: 100, day_pnl_pct: 9.09, day_missing: 0, unquoted: 0 },
        { currency: "USD", label: "美元", market_value: 100, cost: 100, pnl: 0, pnl_pct: 0, day_pnl: null, day_pnl_pct: null, day_missing: 1, unquoted: 0 },
      ],
    });
    const mixedText = textOf(r.html(AccountCards, { accounts: [mixedDay], selected: null, hide: false, onSelect: () => {} }));
    assert.match(mixedText, /另有 1 只当日盈亏算不了/);
  });
});

test("账号管理表单:新建/编辑字段与提示、现金基准与清除勾选、删除按钮;隐私模式遮金额、费率百分比可见", async () => {
  await withRenderer(async (r) => {
    const { AccountManager } = await r.load("/src/verticals/finance/components/AccountManager.tsx");
    const create = r.html(AccountManager, { method: "average", account: null, hide: false, onCancel: () => {}, onSaved: () => {} });
    const ct = textOf(create);
    assert.match(ct, /新建账号/);
    for (const label of ["账号名称", "券商", "初始资金", "佣金费率", "单笔佣金最低", "印花税", "过户费", "规费", "备注"]) {
      assert.ok(ct.includes(label), `缺字段 ${label}`);
    }
    assert.match(ct, /万2\.5 = 0\.025%/);
    assert.match(ct, /0\.05% = 千分之0\.5，仅卖出/);
    assert.doesNotMatch(ct, /删除账号/);
    assert.match(ct, /保存账号/);

    const acc = accountSummary({
      name: "华泰", broker: "华泰证券", record_id: "acc1", initial_cash: 10000,
      cash_anchor: { date: "2026-03-06", amount: 23000.24 },
      fee_rates: { commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002 },
      note: "主账户", trade_count: 2,
    });
    const edit = r.html(AccountManager, { method: "average", account: acc, hide: false, onCancel: () => {}, onSaved: () => {}, onDeleted: () => {} });
    const et = textOf(edit);
    assert.match(et, /编辑账号：华泰/);
    assert.match(et, /交割单推导余额基准：\s*¥23,000\.24\s*（截至 2026-03-06）/);
    assert.match(et, /清除余额基准（改用初始资金）/);
    assert.match(et, /删除账号/);
    assert.match(edit, /value="0\.025"/);
    assert.match(edit, /value="0\.05"/);
    assert.match(edit, /value="0\.001"/);
    assert.match(edit, /value="0\.002"/);
    assert.match(edit, /value="10000"/);
    assert.match(edit, /value="华泰证券"/);

    const hidden = r.html(AccountManager, { method: "average", account: acc, hide: true, onCancel: () => {}, onSaved: () => {} });
    const ht = textOf(hidden);
    assert.match(ht, /¥••••\s*（截至 2026-03-06）/);
    for (const secret of ["23,000.24", "10000"]) assert.equal(ht.includes(secret), false, `隐私模式下不应出现 ${secret}`);
    assert.match(hidden, /text-security/, "金额输入框用密码样式");
    assert.match(hidden, /value="0\.025"/, "费率百分比可见");
  });
});

test("流水编辑表单:按类型显示字段、账号可选、隐私模式数字用密码样式", async () => {
  await withRenderer(async (r) => {
    const { TradeEditor } = await r.load("/src/verticals/finance/components/TradeEditor.tsx");
    const t = trade({ id: "t1", account: "华泰", shares: 100, price: 12.5, fee: 5, note: "看中报" });
    const html = r.html(TradeEditor, { trade: t, accounts: ["华泰", "默认账户"], hide: false, method: "average", onSaved: () => {}, onCancel: () => {} });
    const text = textOf(html);
    assert.match(text, /修改这笔流水/);
    assert.match(text, /保存修改/);
    assert.match(text, /取消/);
    assert.match(text, /账号/);
    assert.match(html, /aria-label="流水类型"/);
    assert.match(text, /类型/);
    assert.match(text, /数量（股）/);
    assert.match(text, /成交价/);
    assert.match(text, /费用（选填）/);
    assert.match(html, /<option value="华泰" selected="">华泰<\/option>/);
    assert.match(html, /<option value="默认账户">默认账户<\/option>/);
    assert.match(html, /value="600519"/);
    assert.match(html, /value="12\.5"/);

    const div = r.html(TradeEditor, { trade: { ...t, type: "dividend", shares: null, price: null, fee: null, amount: 320 }, accounts: ["华泰"], hide: false, method: "average", onSaved: () => {}, onCancel: () => {} });
    const dt = textOf(div);
    assert.match(dt, /到账金额（税后）/);
    assert.doesNotMatch(dt, /数量（股）/);
    assert.doesNotMatch(dt, /成交价/);

    const hidden = r.html(TradeEditor, { trade: t, accounts: ["华泰"], hide: true, method: "average", onSaved: () => {}, onCancel: () => {} });
    const styleCount = (hidden.match(/text-security/g) ?? []).length;
    assert.ok(styleCount >= 3, `数量/价格/费用应遮,实际 ${styleCount} 处`);
  });
});

/* ------------------------------------------------------------------ */
/* 3. 请求体形状                                                        */
/* ------------------------------------------------------------------ */

test("后端请求体:import / import_preview 带 account 与 derive;不传时保持旧形状;holdingsAct 透传新动作", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), body });
    const payload = body?.action === "import_preview" ? { preview: [], existing_issues: [] } : { imported: { backup: "b", imported: 1, ids: [] }, result: {}, view: {} };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const rows = [{ symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1 }];
    await backend.holdingsImport(rows, "fifo");
    await backend.holdingsImport(rows, "fifo", { account: " 华泰 ", derive: { commission_rate: 0.00025 } });
    await backend.holdingsImportPreview(rows, [true]);
    await backend.holdingsImportPreview(rows, [true], undefined, "华泰");
    await backend.holdingsAct({ action: "trade_delete_many", method: "fifo", ids: ["t1", "t2"] });
    await backend.holdingsAct({ action: "account_save", method: "fifo", name: "华泰", commission_rate: null });
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls[0]!.url, "/api/view/holdings");
  assert.deepEqual(calls[0]!.body, { action: "import", rows: [{ symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1 }], method: "fifo" });
  assert.deepEqual(calls[1]!.body, {
    action: "import", rows: [{ symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1 }], method: "fifo",
    account: "华泰", derive: { commission_rate: 0.00025 },
  });
  assert.deepEqual(calls[2]!.body, { action: "import_preview", rows: [{ symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1 }], selected: [true] });
  assert.deepEqual(calls[3]!.body, { action: "import_preview", rows: [{ symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1 }], selected: [true], account: "华泰" });
  assert.deepEqual(calls[4]!.body, { action: "trade_delete_many", method: "fifo", ids: ["t1", "t2"] });
  assert.deepEqual(calls[5]!.body, { action: "account_save", method: "fifo", name: "华泰", commission_rate: null });
});

test("持仓页:顶部账号总览、记一笔账号下拉与费率估算、标题「持仓」、无账号时仍有新建与导入入口", async () => {
  await withRenderer(async (r) => {
    const { Portfolio } = await r.load("/src/verticals/finance/pages/Portfolio.tsx");
    const { MemoryRouter } = await r.load("react-router-dom");
    const { AiPageProvider } = await r.load("/src/core/ai/pageContext.tsx");
    const ht = accountSummary({
      name: "华泰", broker: "华泰证券", cash: 5000, total_assets: 6200, trade_count: 1,
      fee_rates: { commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002 },
      holdings: [{ code: "600519", name: "茅台", shares: 100, cost: 10, cost_total: 1000, market: "CN", currency: "CNY", opened_at: "2026-01-05", realized_pnl: 0, dividends: 0, price: 12, market_value: 1200, pnl: 200, pnl_pct: 20 }],
      home: [homeRow({ day_pnl: 100, day_pnl_pct: 9.09 })],
      totals: [{ currency: "CNY", label: "人民币", market_value: 1200, cost: 1000, pnl: 200, pnl_pct: 20, day_pnl: 100, day_pnl_pct: 9.09, day_missing: 0, unquoted: 0 }],
      realized_totals: [{ currency: "CNY", pnl: 0, dividends: 0 }],
    });
    const base = {
      method: "average", method_label: "移动加权平均",
      methods: [{ id: "fifo", label: "先进先出" }, { id: "average", label: "移动加权平均" }],
      holdings: ht.holdings, totals: accountDisplayTotals(ht), realized_totals: ht.realized_totals, cny: null,
      fx: { USD: null, HKD: null, date: null, fetched_at: null }, accounts: [ht], trades: [trade()],
      issues: [], closed: [], legacy: [], migration: null, migration_error: null, unquoted: [], legacy_closed: [],
      legacy_closed_invalid: 0, legacy_realized_totals: [], updated: "2026-09-01T00:00:00Z", last_refresh: null,
    };
    const page = (data: unknown) => () =>
      createElement(AiPageProvider, null, createElement(MemoryRouter, null, createElement(Portfolio, { initialData: data as never })));
    const html = r.html(page(base), {});
    const t = textOf(html);
    assert.match(t, /^持仓/);
    assert.match(t, /投资账号/);
    assert.match(t, /全部账户/);
    assert.match(t, /华泰证券/);
    assert.match(html, /<option value="华泰" selected="">华泰<\/option>/);
    assert.match(t, /按账号费率估算/);
    assert.match(t, /记一笔/);
    assert.match(t, /持仓明细/);

    const emptyHtml = r.html(page({ ...base, accounts: [], holdings: [], trades: [], totals: [], realized_totals: [], unquoted: [] }), {});
    const emptyText = textOf(emptyHtml);
    assert.match(emptyText, /还没有投资账号/);
    assert.match(emptyText, /新建账号/);
    assert.match(emptyText, /导入交割单/);
  });
});
