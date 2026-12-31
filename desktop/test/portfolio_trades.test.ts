import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { api, ApiError, SAVED_REFRESH_FAILED } from "../src/verticals/finance/lib/api.ts";
import { backend, type FetchResult } from "../src/verticals/finance/lib/backend.ts";
import {
  cnyTotal, emptyTradeForm, estimateTradeFee, fxFromEnvelope, isRealDay, tradeDetail, tradeFormOf, tradeRecord,
  type AccountView, type HoldingsView, type MigrationResult, type Trade, type TradeForm,
} from "../src/verticals/finance/lib/holdings.ts";

const form = (patch: Partial<TradeForm>): TradeForm => ({ ...emptyTradeForm(), symbol: "600519", date: "2026-09-01", ...patch });

test("「记一笔 / 导入」默认开不开只在第一次拿到数据时定：记下第一笔、导入完成后不自己收起", () => {
  const page = fs.readFileSync(new URL("../src/verticals/finance/pages/Portfolio.tsx", import.meta.url), "utf8");
  assert.match(page, /useEffect\(\(\) => \{\n    if \(entryOpen === null && data !== null\) setEntryOpen\(trades\.length === 0 && legacy\.length === 0\);/);
  assert.match(page, /\}, \[data\]\);/);
  assert.match(page, /aria-controls="portfolio-entry"/);
  assert.match(page, /<div id="portfolio-entry" hidden=\{!entryShown\}>/);
});

test("记一笔:每类只交自己的字段;不对的写原因,空着不当 0", () => {
  assert.deepEqual(tradeRecord(form({ type: "buy", shares: "100", price: "12.5", fee: "5", amount: "999", ratio: "2", name: " 贵州茅台 ", note: " 看中报 " })),
    { record: { symbol: "600519", type: "buy", date: "2026-09-01", shares: 100, price: 12.5, fee: 5, name: "贵州茅台", note: "看中报" } });
  assert.deepEqual(tradeRecord(form({ type: "sell", shares: "100", price: "13" })), { record: { symbol: "600519", type: "sell", date: "2026-09-01", shares: 100, price: 13 } }, "费用没填就不写,不写成 0");
  assert.deepEqual(tradeRecord(form({ type: "opening", symbol: "aapl", shares: "10", price: "-3.2" })), { record: { symbol: "AAPL", type: "opening", date: "2026-09-01", shares: 10, price: -3.2 } }, "期初成本可以是负数");
  assert.deepEqual(tradeRecord(form({ type: "dividend", amount: "320", shares: "100" })), { record: { symbol: "600519", type: "dividend", date: "2026-09-01", amount: 320 } });
  assert.deepEqual(tradeRecord(form({ type: "split", symbol: "700", ratio: "1.5" })), { record: { symbol: "00700.HK", type: "split", date: "2026-09-01", ratio: 1.5 } });
  const bad: [Partial<TradeForm>, RegExp][] = [
    [{ symbol: "" }, /代码/],
    [{ date: "2026-02-30" }, /有效日期/],
    [{ date: "2026/09/01" }, /有效日期/],
    [{ type: "buy", shares: "", price: "1" }, /数量要大于 0/],
    [{ type: "buy", shares: "0", price: "1" }, /数量要大于 0/],
    [{ type: "sell", shares: "10", price: "abc" }, /成交价要大于 0/],
    [{ type: "buy", shares: "10", price: "1", fee: "-1" }, /费用不能是负数/],
    [{ type: "buy", shares: "10", price: "1", fee: "x" }, /费用不能是负数/],
    [{ type: "opening", shares: "10", price: "" }, /每股成本/],
    [{ type: "dividend", amount: "0" }, /到账金额/],
    [{ type: "split", ratio: "-1" }, /比例/],
  ];
  for (const [patch, why] of bad) {
    const r = tradeRecord(form(patch));
    assert.ok("error" in r && why.test(r.error), `${JSON.stringify(patch)} 应报 ${why}`);
  }
  assert.equal(isRealDay("2024-02-29"), true);
  assert.equal(isRealDay("2025-02-29"), false);
  const t = { shares: 100, price: 12.5, fee: 0, amount: null, ratio: null } as unknown as Trade;
  assert.equal(tradeDetail({ ...t, type: "buy" }), "100 股 × 12.5", "费用 0 不显示");
  assert.equal(tradeDetail({ ...t, type: "sell", fee: 5 }), "100 股 × 12.5,费用 5");
  assert.equal(tradeDetail({ ...t, type: "split", ratio: null }), "每 1 股变 ? 股", "缺数显示问号,不显示 0");
});

test("人民币合计:每个用到的币种都有汇率才给,缺哪个说哪个", () => {
  const fx = fxFromEnvelope({ evidence: [
    { field: "fx_usd_cny", value: 7.1, period: "2026-09-01" },
    { field: "fx_hkd_cny", value: 0, period: "2026-09-01" },
  ] } as never, "2026-09-01T08:00:00Z");
  assert.deepEqual(fx, { USD: 7.1, HKD: null, date: "2026-09-01", fetched_at: "2026-09-01T08:00:00Z" }, "汇率 0 当没取到");
  assert.deepEqual(fxFromEnvelope(null), { USD: null, HKD: null, date: null, fetched_at: null });
  const cny = { currency: "CNY" as const, market_value: 1000, cost: 800 };
  const usd = { currency: "USD" as const, market_value: 100, cost: 120 };
  assert.deepEqual(cnyTotal([cny, { currency: "HKD", market_value: 50, cost: 40 }], fx), { missing: ["HKD"] });
  const ok = cnyTotal([cny, usd], fx);
  assert.ok(!("missing" in ok));
  assert.equal(ok.market_value, 1710);
  assert.equal(ok.cost, 1652);
  assert.ok(Math.abs(ok.pnl - 58) < 1e-9);
  assert.equal(cnyTotal([{ currency: "CNY", market_value: 10, cost: 0 }], fx).hasOwnProperty("missing"), false);
  assert.equal((cnyTotal([{ currency: "CNY", market_value: 10, cost: 0 }], fx) as { pnl_pct: number | null }).pnl_pct, null, "成本 ≤ 0 不给比例");
});

const holding = (symbol: string, name: string, shares: number, cost: number, extra: Partial<HoldingsView["holdings"][number]> = {}) =>
  ({ symbol, name, shares, unit_cost: cost / shares, cost_total: cost, opened_at: "2026-01-05", lots: [], realized_pnl: 0, dividends: 0, fees: 0, trade_count: 1, ...extra });

const viewOf = (patch: Partial<HoldingsView> = {}): HoldingsView => ({
  method: "average", method_label: "移动加权平均", methods: [{ id: "fifo", label: "先进先出" }, { id: "average", label: "移动加权平均" }],
  holdings: [], closed: [], realized: [], dividends: [], issues: [], trades: [], legacy: [], migration_pending: 0, today: "2026-09-01",
  accounts: [],
  ...patch,
});

function stub(views: { first: HoldingsView; after?: HoldingsView; migration?: MigrationResult; result?: unknown }, fxEvidence: unknown[] | null, closedRecords: Record<string, unknown>[] = []) {
  const original = { holdings: backend.holdings, act: backend.holdingsAct, fetch: backend.fetch, ledger: backend.ledger, save: backend.ledgerSave, del: backend.ledgerDelete };
  const calls: unknown[] = [];
  backend.holdings = async (method) => { calls.push(["holdings", method]); return views.first; };
  backend.holdingsAct = async (body) => {
    calls.push(["act", body]);
    const action = (body as { action?: string }).action;
    const result = action === "migrate" || action === "adopt" || action === "discard"
      ? views.migration ?? { backup: null, migrated: [], removed_stale: [], failed: [] }
      : views.result ?? {};
    return { result, view: views.after ?? views.first };
  };
  backend.fetch = async (endpoint, opts) => {
    calls.push(["fetch", endpoint, opts]);
    if (endpoint === "tx_quotes_batch") return { cached: false, fetched_at: "t", envelope: { evidence: [
      { record_key: "600519", field: "price", value: 12, period: "2026-09-01" },
      { record_key: "600519", field: "security_name", value: "行情名", period: "2026-09-01" },
      { record_key: "hk00700", field: "price", value: 400, period: "2026-09-01" },
    ] } } as unknown as FetchResult;
    if (endpoint === "fx_rates" && fxEvidence) return { cached: false, fetched_at: "2026-09-01T08:00:00Z", envelope: { evidence: fxEvidence } } as unknown as FetchResult;
    throw new Error(`不该取 ${endpoint}`);
  };
  backend.ledger = async () => ({ records: { closed_position: closedRecords } }) as never;
  backend.ledgerSave = async (kind, record) => { calls.push(["save", kind, record]); return { ...record, id: "new" } as never; };
  backend.ledgerDelete = async (kind, id) => { calls.push(["delete", kind, id]); return { removed: true } as never; };
  return { calls, restore: () => Object.assign(backend, { holdings: original.holdings, holdingsAct: original.act, fetch: original.fetch, ledger: original.ledger, ledgerSave: original.save, ledgerDelete: original.del }) };
}

test("持仓页数据:有旧记录先迁移;缺行情的不进合计;按币种分开,人民币合计缺汇率就不给", async () => {
  const migration: MigrationResult = { backup: "ledger/持仓迁移备份-2026-09-01", migrated: [{ position_id: "p1", trade_id: "t1", symbol: "600519" }], removed_stale: [], failed: [] };
  const after = viewOf({
    holdings: [
      holding("600519", "", 100, 1000, { realized_pnl: 50, dividends: 8 }),
      holding("00700.HK", "腾讯控股", 10, 4200),
      holding("AAPL", "苹果", 5, 900, { realized_pnl: -20 }),
    ],
    closed: [{ symbol: "MSFT", name: "微软", realized_pnl: 30, dividends: 2, fees: 1, last_date: "2026-08-01" }],
  });
  const s = stub({ first: viewOf({ migration_pending: 1 }), after, migration }, [{ field: "fx_usd_cny", value: 7, period: "2026-09-01" }], [
    { id: "c1", symbol: "600519", name: "茅台", price: 1200, shares: 1, cost: 1000, closed_at: "2026-08-01" },
    { id: "damaged", symbol: "600519", price: null, shares: 1, cost: 0, closed_at: "2026-08-01" },
  ]);
  try {
    const d = await api.portfolio("fifo");
    assert.deepEqual(s.calls.slice(0, 2), [["holdings", "fifo"], ["act", { action: "migrate", method: "fifo" }]]);
    assert.equal(d.migration, migration);
    assert.equal(d.migration?.backup, "ledger/持仓迁移备份-2026-09-01", "backup 标识原样带回");
    const [mt, tc, ap] = d.holdings;
    assert.equal(mt!.name, "行情名", "流水没写名称时用行情的名称");
    assert.equal(mt!.market_value, 1200);
    assert.equal(mt!.pnl, 200);
    assert.equal(mt!.pnl_pct, 20);
    assert.equal(mt!.cost, 10);
    assert.equal(tc!.pnl, -200);
    assert.equal(ap!.price, null, "拉不到行情是 null,不是成本也不是 0");
    assert.equal(ap!.pnl, null);
    assert.deepEqual(d.totals.map((t) => [t.currency, t.market_value, t.cost]), [["CNY", 1200, 1000], ["HKD", 4000, 4200]], "没行情的 AAPL 不进合计");
    assert.deepEqual(d.cny, { missing: ["HKD"] }, "缺港元汇率就不给人民币合计");
    assert.deepEqual(d.realized_totals, [{ currency: "CNY", pnl: 50, dividends: 8 }, { currency: "HKD", pnl: 0, dividends: 0 }, { currency: "USD", pnl: 10, dividends: 2 }],
      "持有中和已卖光的已实现按币种相加;流水算出来的 0 是真 0,照样列");
    assert.deepEqual(d.closed.map((c) => [c.code, c.currency, c.realized_pnl]), [["MSFT", "USD", 30]]);
    assert.deepEqual(d.legacy_closed.map((c) => [c.id, c.pnl]), [["c1", 200]]);
    assert.equal(d.legacy_closed_invalid, 1, "格式不对的旧清仓记录只计数,不删");
    assert.deepEqual(d.legacy_realized_totals, [{ currency: "CNY", pnl: 200 }], "旧清仓单独汇总,不并进流水的已实现");
    assert.deepEqual(d.unquoted, [{ currency: "USD", count: 1 }], "没取到行情的按币种计数,页面据此说明合计里少了几只");
    assert.equal(d.migration_error, null);
  } finally { s.restore(); }
});

test("持仓页数据:自动迁移失败不让整页空白,照常显示已有流水并带上原因", async () => {
  const first = viewOf({ migration_pending: 2, holdings: [holding("600519", "茅台", 100, 1000)] });
  const s = stub({ first }, null);
  backend.holdingsAct = async () => { throw new ApiError("台账文件被占用", 500); };
  try {
    const d = await api.portfolio("fifo");
    assert.equal(d.migration, null);
    assert.equal(d.migration_error, "台账文件被占用");
    assert.deepEqual(d.holdings.map((h) => [h.code, h.market_value]), [["600519", 1200]], "已有流水照常算");
    assert.deepEqual(d.unquoted, []);
  } finally { s.restore(); }
});

test("持仓页数据:汇率都有才折人民币;只有 A 股不取汇率", async () => {
  const both = viewOf({ holdings: [holding("600519", "茅台", 100, 1000), holding("00700.HK", "腾讯控股", 10, 4200)] });
  let s = stub({ first: both }, [{ field: "fx_hkd_cny", value: 0.9, period: "2026-09-01" }]);
  try {
    const d = await api.refreshPortfolio();
    assert.ok(d.cny && !("missing" in d.cny));
    assert.equal(d.cny.market_value, 1200 + 4000 * 0.9);
    assert.equal(d.cny.cost, 1000 + 4200 * 0.9);
    assert.equal(d.cny.fx.date, "2026-09-01");
    assert.equal(s.calls.filter((c) => (c as unknown[])[0] === "act").length, 0, "没有待迁移就不调写动作");
    assert.deepEqual(s.calls.find((c) => (c as unknown[])[1] === "tx_quotes_batch"), ["fetch", "tx_quotes_batch", { args: { codes: ["600519", "hk00700"] }, refresh: true }]);
  } finally { s.restore(); }
  s = stub({ first: viewOf({ holdings: [holding("600519", "茅台", 100, 1000)] }) }, null);
  try {
    const d = await api.portfolio();
    assert.equal(d.cny, null, "只有人民币就不另给一行");
    assert.ok(!s.calls.some((c) => (c as unknown[])[1] === "fx_rates"));
  } finally { s.restore(); }
});

test("记一笔 / 改流水 / 删流水 / 处理旧记录 / 删旧清仓都走对的台账与动作", async () => {
  const s = stub({ first: viewOf() }, null);
  try {
    await assert.rejects(api.addTrade(form({ type: "buy", shares: "", price: "1" }), "fifo"), (e) => e instanceof ApiError && /数量/.test(e.message));
    assert.ok(!s.calls.some((c) => (c as unknown[])[0] === "act"), "表单不对不写台账");
    await api.addTrade(form({ type: "dividend", amount: "50" }), "fifo");
    assert.deepEqual(s.calls.find((c) => (c as unknown[])[0] === "act"), ["act", { action: "trade_add", method: "fifo", record: { symbol: "600519", type: "dividend", date: "2026-09-01", amount: 50 } }]);
    s.calls.length = 0;
    await api.addTrade(form({ type: "buy", shares: "100", price: "10", account: " 华泰 " }), "fifo");
    assert.deepEqual((s.calls[0] as unknown[])[1], { action: "trade_add", method: "fifo", record: { symbol: "600519", type: "buy", date: "2026-09-01", shares: 100, price: 10, account: "华泰" } });
    s.calls.length = 0;
    await api.updateTrade("t8", form({ type: "sell", shares: "50", price: "12", fee: "3", account: "华泰" }), "fifo");
    assert.deepEqual((s.calls[0] as unknown[])[1], { action: "trade_update", method: "fifo", id: "t8", record: { symbol: "600519", type: "sell", date: "2026-09-01", shares: 50, price: 12, fee: 3, account: "华泰" } });
    s.calls.length = 0;
    await api.removeTrade("t9", "fifo");
    await api.removeTrades(["t1", "t2"], "fifo");
    await api.removeClosed("c1", "fifo");
    assert.deepEqual(s.calls.filter((c) => (c as unknown[])[0] === "delete"), [["delete", "closed_position", "c1"]]);
    assert.deepEqual(s.calls.filter((c) => (c as unknown[])[0] === "act").map((c) => (c as unknown[])[1]), [
      { action: "trade_delete_many", method: "fifo", ids: ["t9"] },
      { action: "trade_delete_many", method: "fifo", ids: ["t1", "t2"] },
    ]);
    s.calls.length = 0;
    await api.resolveLegacy("adopt", "p2", "fifo");
    assert.deepEqual(s.calls[0], ["act", { action: "adopt", id: "p2", method: "fifo" }]);
    assert.ok(!s.calls.some((c) => (c as unknown[])[0] === "holdings"), "写动作已带回新视图,不再多读一次");
  } finally { s.restore(); }
});

test("投资账号:保存整条发字段、删除带 record_id / name、导入可带 account 与 derive", async () => {
  const s = stub({
    first: viewOf(), after: viewOf(),
    result: { account: { id: "acc1", name: "华泰" }, backup: "ledger/持仓数据备份-2026-09-01", renamed_trades: 2 },
  }, null);
  try {
    const full = {
      name: "华泰", broker: "华泰证券", initial_cash: 10000, cash_anchor_date: "2026-01-01", cash_anchor_amount: 8000,
      commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002, note: "主账户",
    };
    const r = await api.saveAccount(full, "fifo");
    assert.equal(r.result.renamed_trades, 2);
    assert.deepEqual((s.calls[0] as unknown[])[1], { action: "account_save", method: "fifo", ...full });
    assert.deepEqual(r.data.accounts, []);
    s.calls.length = 0;
    await api.saveAccount({
      record_id: "acc1", name: "华泰新", broker: "", initial_cash: null, cash_anchor_date: null, cash_anchor_amount: null,
      commission_rate: null, commission_min: null, stamp_tax_rate: null, transfer_fee_rate: null, regulatory_rate: null, note: "",
    }, "fifo");
    const editBody = (s.calls[0] as unknown[])[1] as Record<string, unknown>;
    assert.equal(editBody.record_id, "acc1");
    assert.equal(editBody.cash_anchor_date, null);
    assert.equal(editBody.cash_anchor_amount, null);
    s.calls.length = 0;
    await api.deleteAccount({ record_id: "acc1", name: "华泰", delete_trades: true }, "fifo");
    assert.deepEqual((s.calls[0] as unknown[])[1], { action: "account_delete", method: "fifo", name: "华泰", record_id: "acc1", delete_trades: true });
    s.calls.length = 0;
    await api.deleteAccount({ name: "虚拟账号" }, "fifo");
    assert.deepEqual((s.calls[0] as unknown[])[1], { action: "account_delete", method: "fifo", name: "虚拟账号" });

    const origImport = backend.holdingsImport;
    const importCalls: unknown[] = [];
    backend.holdingsImport = async (rows, method, opts) => { importCalls.push([rows, method, opts]); return { imported: { backup: "b", imported: 1, ids: ["x"] }, view: viewOf() }; };
    try {
      const row = { symbol: "600519", type: "buy", date: "2026-09-01", shares: 1, price: 1 };
      await api.importTrades([row], "fifo");
      await api.importTrades([row], "fifo", { account: "华泰", derive: { commission_rate: 0.00025 } });
      assert.deepEqual(importCalls[0], [[row], "fifo", {}]);
      assert.deepEqual(importCalls[1], [[row], "fifo", { account: "华泰", derive: { commission_rate: 0.00025 } }]);
    } finally { backend.holdingsImport = origImport; }
  } finally { s.restore(); }
});

test("写进台账以后重读持仓失败：报「已经记下」而不是「记录失败」，表单照样清掉，只写一次（审计 C4）", async () => {
  const s = stub({ first: viewOf() }, null);
  try {
    // 写动作已带回新视图：组装新视图时读台账失败
    backend.ledger = async () => { throw new ApiError("服务器开小差", 500, "internal"); };
    for (const [job, says] of [
      [() => api.addTrade(form({ type: "buy", shares: "100", price: "12" }), "fifo"), /这笔已经记下.*服务器开小差.*不用重做/],
      [() => api.removeTrade("t9", "fifo"), /这笔流水已经删掉/],
    ] as const) {
      s.calls.length = 0;
      await assert.rejects(job(), (e) => e instanceof ApiError && e.code === SAVED_REFRESH_FAILED && says.test(e.message) && e.status === 500);
      assert.equal(s.calls.filter((c) => (c as unknown[])[0] === "act").length, 1, "只写一次");
    }
    // 删清仓记录仍走重读持仓
    backend.holdings = async () => { throw new ApiError("服务器开小差", 500, "internal"); };
    s.calls.length = 0;
    await assert.rejects(api.removeClosed("c1", "fifo"), (e) => e instanceof ApiError && e.code === SAVED_REFRESH_FAILED && /这条清仓记录已经删掉/.test(e.message) && e.status === 500);
    assert.equal(s.calls.filter((c) => (c as unknown[])[0] === "delete").length, 1, "只写一次");
    // 写台账本身失败：不是这个码，照常报失败
    backend.ledger = async () => ({ records: { closed_position: [] } }) as never;
    backend.holdingsAct = async () => { throw new ApiError("写不进去", 500, "internal"); };
    await assert.rejects(api.addTrade(form({ type: "buy", shares: "100", price: "12" }), "fifo"), (e) => e instanceof ApiError && e.code === "internal");
  } finally { s.restore(); }
  const page = fs.readFileSync(new URL("../src/verticals/finance/pages/Portfolio.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(e instanceof ApiError && e\.code === SAVED_REFRESH_FAILED\) setForm\(emptyTradeForm\(form\.type\)\);/, "已经记下就清表单");
  assert.match(page, /setErr\(savedButStale\(e\) \?\? "删除流水失败，请重试"\)/);
  assert.match(page, /setErr\(savedButStale\(e\) \?\? "删除清仓记录失败，请重试"\)/);
});

test("界面:备注在隐私模式下遮;缺行情的只数写在合计旁;只有已实现的币种也有卡片;迁移失败有提示;对不上的旧记录可替换", () => {
  const page = fs.readFileSync(new URL("../src/verticals/finance/pages/Portfolio.tsx", import.meta.url), "utf8");
  assert.match(page, /\{show\(t\.note\)\}/, "流水备注遮");
  assert.match(page, /\{show\(c\.note\)\}/, "旧清仓备注遮");
  assert.ok(!/\{(t|c)\.note\}/.test(page), "不留没遮的备注");
  assert.match(page, /另有 \{uq\} 只没取到行情，没算进上面的市值和成本/);
  assert.match(page, /另有 \{unquotedAll\} 只没取到行情，没算进来/);
  assert.match(page, /\(totals\.length > 0 \|\| extraTotals\.length > 0\) &&/, "全都没行情时汇总区照样出来");
  assert.match(page, /只持有中，没取到行情，市值和浮动盈亏暂缺/);
  assert.match(page, /\{data\?\.migration_error && \(/);
  assert.match(page, /没能自动转成流水：\{show\(data\.migration_error\)\}/);
  assert.match(page, /l\.migrated_trade \? "按它现在的数替换那笔期初持仓" : "按它补一笔期初持仓"/);
  assert.doesNotMatch(page, /原文件备份|备份在数据目录|里面有恢复说明/, "备份不再是磁盘目录/README 语义");
});

test("界面:迁移/导入前的备份提示展示数据库备份标识，不冒充数据目录文件", async () => {
  const { withRenderer, textOf } = await import("./helpers/render.ts");
  await withRenderer(async (r) => {
    const { BackupNotice } = await r.load("/src/verticals/finance/pages/Portfolio.tsx");
    const migrated = textOf(r.html(BackupNotice, { when: "改动前", backup: "ledger/持仓迁移备份-2026-09-01" }));
    assert.match(migrated, /改动前的数据已在本机数据库留备份（备份标识：\s*ledger\/持仓迁移备份-2026-09-01\s*），需要回退时可按该备份标识从数据库导出恢复/);
    assert.doesNotMatch(migrated, /原文件|数据目录|README|恢复说明/);
    const imported = textOf(r.html(BackupNotice, { when: "导入前", backup: "ledger/持仓导入备份-2026-10-09", extra: "也可以直接在下面的流水列表里逐笔删" }));
    assert.match(imported, /导入前的数据已在本机数据库留备份（备份标识：\s*ledger\/持仓导入备份-2026-10-09\s*），需要回退时可按该备份标识从数据库导出恢复；也可以直接在下面的流水列表里逐笔删/);
    assert.doesNotMatch(imported, /原文件|数据目录|README|恢复说明/);
  });
});

test("给 AI 的持仓：没取到现价直说，不写「现价null」；汇总说清有几只没算进去（第四轮审计 C4）", async () => {
  const { withRenderer } = await import("./helpers/render.ts");
  const { holdingContextLine } = await withRenderer((r) => r.load("/src/verticals/finance/pages/Portfolio.tsx"));
  const h = { code: "600519", name: "示例", shares: 100, cost: 10, cost_total: 1000, market: "a_share", currency: "CNY",
    opened_at: "2026-01-05", realized_pnl: 0, dividends: 0, price: null, market_value: null, pnl: null, pnl_pct: null };
  const line = holdingContextLine(h);
  assert.doesNotMatch(line, /null/);
  assert.match(line, /现价没取到/);
  assert.match(holdingContextLine({ ...h, price: 12, market_value: 1200, pnl: 200, pnl_pct: 20 }), /现价12 浮盈200\(20%\)/);
  const page = fs.readFileSync(new URL("../src/verticals/finance/pages/Portfolio.tsx", import.meta.url), "utf8");
  assert.match(page, /另有 \$\{unquotedOf\(t\.currency\)\} 只没取到现价/);
});

test("删清仓记录要按两次（第四轮审计 C5）", () => {
  const page = fs.readFileSync(new URL("../src/verticals/finance/pages/Portfolio.tsx", import.meta.url), "utf8");
  const fn = page.slice(page.indexOf("const removeClosed = async"), page.indexOf("const holdings = data?.holdings"));
  assert.ok(fn.indexOf("setConfirmDel(`closed:${id}`); return;") >= 0 && fn.indexOf("setConfirmDel(`closed:${id}`); return;") < fn.indexOf("api.removeClosed"),
    "第一次只变成「再按一次删除」，不调删除接口");
  assert.match(page, /confirmDel === `closed:\$\{c\.id\}` \? "再按一次删除"/);
});

test("B 股（900、200 开头）记一笔就拦下，和后端重放同一句话（第四轮审计 C1）", () => {
  for (const symbol of ["900901", "sh900901", "200002"]) {
    const r = tradeRecord(form({ type: "buy", symbol, shares: "100", price: "1" }));
    assert.ok("error" in r && r.error.startsWith("B 股"), symbol);
  }
  assert.ok("record" in tradeRecord(form({ type: "buy", symbol: "600900", shares: "100", price: "1" })), "600900 是沪市主板，不是 B 股");
  assert.ok("record" in tradeRecord(form({ type: "buy", symbol: "002000", shares: "100", price: "1" })));
  const ts = fs.readFileSync(new URL("../../orchestrator/src/finance/holdings.ts", import.meta.url), "utf8");
  const msg = /B_SHARE_UNSUPPORTED = "([^"]+)"/.exec(ts)?.[1];
  const r = tradeRecord(form({ type: "buy", symbol: "900901", shares: "100", price: "1" }));
  assert.equal("error" in r ? r.error : "", msg);
});

test("记一笔的账号:非空才写、超 40 字报错;tradeFormOf 回填;按账号费率估算费用", () => {
  assert.deepEqual(tradeRecord(form({ type: "buy", shares: "100", price: "10", account: "  华泰  " })),
    { record: { symbol: "600519", type: "buy", date: "2026-09-01", shares: 100, price: 10, account: "华泰" } });
  const long = tradeRecord(form({ type: "buy", shares: "100", price: "10", account: "x".repeat(41) }));
  assert.ok("error" in long && /账号最多 40 字/.test(long.error));
  const t: Trade = { id: "t1", symbol: "600519", name: "茅台", account: "华泰", type: "buy", date: "2026-09-01", shares: 100, price: 12.5, fee: 5, amount: null, ratio: null, note: "备注", migrated_from: "", created_at: "x" };
  assert.deepEqual(tradeFormOf(t), { type: "buy", account: "华泰", symbol: "600519", name: "茅台", date: "2026-09-01", shares: "100", price: "12.5", fee: "5", amount: "", ratio: "", note: "备注" });
  assert.deepEqual(tradeFormOf({ ...t, type: "dividend", shares: null, price: null, fee: null, amount: 320 }),
    { type: "dividend", account: "华泰", symbol: "600519", name: "茅台", date: "2026-09-01", shares: "", price: "", fee: "", amount: "320", ratio: "", note: "备注" });

  const rates = { commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002 };
  assert.equal(estimateTradeFee({ type: "buy", shares: 1000, price: 10 }, rates), 5.3, "1 万:佣金取最低 5 + 过户 0.1 + 规费 0.2");
  assert.equal(estimateTradeFee({ type: "sell", shares: 1000, price: 10 }, rates), 10.3, "卖出再加印花税 5");
  assert.equal(estimateTradeFee({ type: "buy", shares: "100", price: "10" }, rates), 5.03);
  assert.equal(estimateTradeFee({ type: "buy", shares: 100000, price: 10 }, rates), 280, "10 万:佣金 250 + 过户 10 + 规费 20");
  assert.equal(estimateTradeFee({ type: "sell", shares: 100000, price: 10 }, rates), 780);
  assert.equal(estimateTradeFee({ type: "buy", shares: 100, price: 10 }, null), null, "没有费率不算");
  assert.equal(estimateTradeFee({ type: "buy", shares: 100, price: 10 }, { ...rates, commission_rate: null, commission_min: null, transfer_fee_rate: null, regulatory_rate: null }), null);
  assert.equal(estimateTradeFee({ type: "sell", shares: 100, price: 10 }, { ...rates, commission_rate: null, commission_min: null, transfer_fee_rate: null, regulatory_rate: null }), 0.5, "只设印花税就只算印花税");
  assert.equal(estimateTradeFee({ type: "dividend", amount: 50 } as never, rates), null);
  assert.equal(estimateTradeFee({ type: "buy", shares: "", price: "10" }, rates), null);
  assert.equal(estimateTradeFee({ type: "buy", shares: 100, price: 0 }, rates), null);
});

const acctView = (over: Partial<AccountView> = {}): AccountView => ({
  method: "average", holdings: [], closed: [], realized: [], dividends: [], issues: [],
  name: "华泰", broker: "华泰证券", virtual: false, record_id: "a1", note: "",
  fee_rates: { commission_rate: null, commission_min: null, stamp_tax_rate: null, transfer_fee_rate: null, regulatory_rate: null },
  initial_cash: null, cash_anchor: null, cash: null, trade_count: 0, first_date: null, last_date: null,
  ...over,
});

test("持仓页数据:按账号给出持仓/币种合计/总资产(不跨币种、不把未知当 0),空账号也保留", async () => {
  const hCny = holding("600519", "茅台", 100, 1000);
  const hHkd = holding("00700.HK", "腾讯控股", 10, 4200);
  const hUnq = holding("AAPL", "苹果", 5, 900);
  const view = viewOf({
    holdings: [hCny, hHkd, hUnq],
    accounts: [
      acctView({ name: "华泰", record_id: "a1", holdings: [hCny], cash: 5000, trade_count: 1, first_date: "2026-01-05", last_date: "2026-01-05" }),
      acctView({ name: "港股", record_id: "a2", holdings: [hHkd], cash: 100, trade_count: 2 }),
      acctView({ name: "没行情", record_id: "a3", holdings: [hUnq], cash: 50, trade_count: 1 }),
      acctView({ name: "空账号", record_id: "a4", holdings: [], cash: 800, trade_count: 0 }),
      acctView({ name: "余额未设", record_id: null, virtual: true, holdings: [], cash: null, trade_count: 0 }),
    ],
    trades: [
      { id: "t1", symbol: "600519", name: "茅台", account: "", type: "buy", date: "2026-01-05", shares: 100, price: 10, fee: 0, amount: null, ratio: null, note: "", migrated_from: "", created_at: "2026-01-05T00:00:00Z" },
      { id: "t2", symbol: "600519", name: "茅台", account: "华泰", type: "buy", date: "2026-01-05", shares: 100, price: 10, fee: 0, amount: null, ratio: null, note: "", migrated_from: "", created_at: "2026-01-05T00:00:00Z" },
    ],
  });
  const s = stub({ first: view }, [{ field: "fx_hkd_cny", value: 0.9, period: "2026-09-01" }]);
  try {
    const d = await api.portfolio("fifo");
    assert.equal(d.accounts.length, 5, "空账号也保留");
    const ht = d.accounts.find((a) => a.name === "华泰")!;
    assert.equal(ht.holdings.length, 1);
    assert.equal(ht.holdings[0]!.market_value, 1200);
    assert.equal(ht.totals[0]!.market_value, 1200);
    assert.equal(ht.totals[0]!.currency, "CNY");
    assert.equal(ht.total_assets, 6200);
    assert.equal(ht.total_assets_note, null);
    assert.deepEqual(ht.realized_totals, [{ currency: "CNY", pnl: 0, dividends: 0 }]);
    const hk = d.accounts.find((a) => a.name === "港股")!;
    assert.equal(hk.total_assets, null);
    assert.equal(hk.total_assets_note, "含其他币种，不合并总资产");
    assert.equal(hk.totals[0]!.currency, "HKD");
    const unq = d.accounts.find((a) => a.name === "没行情")!;
    assert.equal(unq.holdings[0]!.price, null);
    assert.equal(unq.total_assets, null);
    assert.match(unq.total_assets_note ?? "", /有 1 只没取到行情/);
    const empty = d.accounts.find((a) => a.name === "空账号")!;
    assert.deepEqual(empty.holdings, []);
    assert.deepEqual(empty.totals, []);
    assert.equal(empty.total_assets, 800);
    const noCash = d.accounts.find((a) => a.name === "余额未设")!;
    assert.equal(noCash.total_assets, null);
    assert.equal(noCash.total_assets_note, "账户余额未设置");
    assert.equal(d.trades.length, 2, "顶层 trades 仍是全账号汇总");
  } finally { s.restore(); }
});
