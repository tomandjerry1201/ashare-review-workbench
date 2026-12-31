import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register_tasks.ts";
import { getLedgerBackup, listLedgerBackups, type LedgerRecord } from "../src/ledger.ts";
import { ServiceError, ledgerList, ledgerUpsert, type ServiceContext } from "../src/service.ts";
import { eventCalendar } from "../src/finance/events.ts";
import { DEFAULT_ACCOUNT, accountCash, accountOf, cashFlow, groupTradesByAccount, heldFromLedger, replayAccounts, replayTrades, tradeOf, type CostMethod, type Trade } from "../src/finance/holdings.ts";
import { convertOne, holdingsAct, holdingsPerf, holdingsView, legacyAct, type HoldingsView } from "../src/finance/holdings_view.ts";
import { createApiServer } from "../src/api.ts";
import { cleanupDataRoot, resetStorage, seedLedger, updateLedgerRecord } from "./helpers/storage.ts";

after(() => resetStorage());

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let n = 0;
const rec = (fields: Record<string, unknown>): LedgerRecord => {
  n += 1;
  const at = new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
  return { id: `trade-${String(n).padStart(4, "0")}`, kind: "trade", created_at: at, updated_at: at, ...fields };
};
const tr = (fields: Record<string, unknown>): Trade => tradeOf(rec({ symbol: "600519", ...fields }));
const close = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ""} ${a} ≠ ${b}`);

/**
 * 手算场景(两种成本法同一组流水):
 *   1/2 买 100 @10 费 5 → 批次 1:100 股,每股 10.05(总 1005)
 *   2/3 买 200 @13 费 6 → 批次 2:200 股,每股 13.03(总 2606)
 *   3/4 卖 150 @15 费 7.5 → 所得 2250 − 7.5 = 2242.5
 *       先进先出成本 = 100×10.05 + 50×13.03 = 1656.5 → 盈亏 586
 *       加权平均成本 = 150 × 3611/300 = 1805.5 → 盈亏 437
 *   4/1 现金分红 30(收入,不改成本)
 *   5/6 10 转 5(比例 1.5)→ 持有 150 → 225
 *       先进先出剩批次 2 的 150 股 → 225 股,每股 13.03/1.5,总成本 1954.5 不变
 *       加权平均剩余总成本 3611 − 1805.5 = 1805.5 不变
 */
function scenario(): Trade[] {
  return [
    tr({ type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 5, name: "贵州茅台" }),
    tr({ type: "buy", date: "2025-02-03", shares: 200, price: 13, fee: 6 }),
    tr({ type: "sell", date: "2025-03-04", shares: 150, price: 15, fee: 7.5 }),
    tr({ type: "dividend", date: "2025-04-01", amount: 30 }),
    tr({ type: "split", date: "2025-05-06", ratio: 1.5 }),
  ];
}

test("重放:先进先出与加权平均按手算结果;分红单列、不改成本;送转按比例换算", () => {
  const expect: Record<CostMethod, { realized: number; cost: number; cost_basis: number }> = {
    fifo: { realized: 586, cost: 1954.5, cost_basis: 1656.5 },
    average: { realized: 437, cost: 1805.5, cost_basis: 1805.5 },
  };
  for (const method of ["fifo", "average"] as const) {
    const r = replayTrades(scenario(), method);
    assert.equal(r.method, method);
    assert.deepEqual(r.issues, [], method);
    assert.equal(r.holdings.length, 1);
    const h = r.holdings[0]!;
    assert.equal(h.symbol, "600519");
    assert.equal(h.name, "贵州茅台");
    close(h.shares, 225, method);
    close(h.cost_total, expect[method].cost, `${method} 成本`);
    close(h.unit_cost, expect[method].cost / 225, `${method} 每股成本`);
    close(h.realized_pnl, expect[method].realized, `${method} 已实现`);
    close(h.dividends, 30);
    close(h.fees, 18.5);
    assert.equal(h.opened_at, "2025-01-02");
    assert.equal(h.trade_count, 5);
    assert.equal(r.realized.length, 1);
    close(r.realized[0]!.proceeds, 2242.5);
    close(r.realized[0]!.cost, expect[method].cost_basis);
    assert.deepEqual(r.dividends.map((d) => [d.date, d.amount]), [["2025-04-01", 30]]);
    assert.deepEqual(r.closed, []);
  }
  const fifo = replayTrades(scenario(), "fifo").holdings[0]!;
  assert.equal(fifo.lots.length, 1);
  close(fifo.lots[0]!.shares, 225);
  close(fifo.lots[0]!.unit_cost, 13.03 / 1.5);
  assert.equal(fifo.lots[0]!.date, "2025-02-03");
  assert.deepEqual(replayTrades(scenario(), "average").holdings[0]!.lots, []);
});

test("重放:输入顺序不影响结果;同一天先送转再成交(哪怕送转录得更晚)", () => {
  const base = replayTrades(scenario(), "fifo");
  const shuffled = replayTrades([...scenario()].reverse(), "fifo");
  // id / 录入时间不同,只比数
  const nums = (r: typeof base) => r.holdings.map((h) => [h.symbol, h.shares, h.cost_total, h.realized_pnl, h.dividends]);
  assert.deepEqual(nums(shuffled), nums(base));

  const sellFirst = tr({ type: "buy", date: "2025-01-02", shares: 100, price: 10 });
  const sameDaySell = tr({ type: "sell", date: "2025-05-06", shares: 150, price: 8 });
  const lateSplit = tr({ type: "split", date: "2025-05-06", ratio: 1.5 });
  const r = replayTrades([sellFirst, sameDaySell, lateSplit], "average");
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.holdings, []);
  close(r.realized[0]!.cost, 1000);
  assert.deepEqual(r.closed.map((c) => [c.symbol, c.last_date]), [["600519", "2025-05-06"]]);
  close(r.closed[0]!.realized_pnl, 200);
});

test("重放:数据不对的流水逐条说原因、不参与计算", () => {
  const ok = tr({ type: "buy", date: "2025-01-02", shares: 100, price: 10 });
  const bad = [
    tr({ type: "sell", date: "2025-01-03", shares: 150, price: 11 }),
    tr({ type: "buy", date: "2025-01-04", shares: 10 }),
    tr({ type: "buy", date: "2025-01-04", shares: 10, price: 0 }),
    tr({ type: "buy", date: "2025-01-04", shares: 0, price: 9 }),
    tr({ type: "buy", date: "2025-01-04", shares: 10, price: 9, fee: -1 }),
    tr({ type: "buy", date: "2026-02-31", shares: 10, price: 9 }),
    tr({ type: "transfer", date: "2025-01-04", shares: 10 }),
    tr({ type: "dividend", date: "2025-01-04" }),
    tr({ type: "split", date: "2025-01-04", ratio: 0 }),
    tr({ type: "opening", date: "2025-01-04", shares: 10 }),
    tr({ symbol: "", type: "buy", date: "2025-01-04", shares: 10, price: 9 }),
  ];
  // 空仓时记的送转照收、不改股数(港美股算收益率要靠它还原拆股前的价格),不算数据不对
  const flatSplit = tr({ symbol: "000001", type: "split", date: "2025-01-04", ratio: 2 });
  const r = replayTrades([ok, ...bad, flatSplit], "fifo");
  assert.deepEqual(r.issues.map((i) => i.id).sort(), bad.map((t) => t.id).sort());
  const why = Object.fromEntries(r.issues.map((i) => [i.id, i.why]));
  assert.match(why[bad[0]!.id]!, /卖出 150 股,超过当时持有的 100 股/);
  assert.match(why[bad[1]!.id]!, /成交价/);
  assert.match(why[bad[2]!.id]!, /成交价/);
  assert.match(why[bad[3]!.id]!, /数量/);
  assert.match(why[bad[4]!.id]!, /费用不能是负数/);
  assert.match(why[bad[5]!.id]!, /不是有效日期/);
  assert.match(why[bad[6]!.id]!, /不认识/);
  assert.match(why[bad[7]!.id]!, /到账金额/);
  assert.match(why[bad[8]!.id]!, /比例/);
  assert.match(why[bad[9]!.id]!, /每股成本/);
  assert.match(why[bad[10]!.id]!, /没有代码/);
  // 跳过的不影响有效的那笔
  assert.deepEqual(r.holdings.map((h) => [h.symbol, h.shares, h.cost_total, h.trade_count]), [["600519", 100, 1000, 1]]);
});

test("重放:期初持仓成本可以是负数;卖光后再买从新的一天算;小数股不误报卖超", () => {
  const r = replayTrades([tr({ type: "opening", date: "2024-06-01", shares: 100, price: -2 })], "average");
  close(r.holdings[0]!.cost_total, -200);
  close(r.holdings[0]!.unit_cost, -2);

  const again = replayTrades([
    tr({ type: "buy", date: "2025-01-02", shares: 100, price: 10 }),
    tr({ type: "sell", date: "2025-02-01", shares: 100, price: 12 }),
    tr({ type: "buy", date: "2025-03-01", shares: 50, price: 11 }),
  ], "fifo");
  assert.equal(again.holdings[0]!.opened_at, "2025-03-01");
  close(again.holdings[0]!.cost_total, 550);
  close(again.holdings[0]!.realized_pnl, 200);

  const frac = replayTrades([
    tr({ symbol: "AAPL", type: "buy", date: "2025-01-02", shares: 0.3, price: 100 }),
    tr({ symbol: "AAPL", type: "sell", date: "2025-01-03", shares: 0.1, price: 110 }),
    tr({ symbol: "AAPL", type: "sell", date: "2025-01-04", shares: 0.2, price: 120 }),
  ], "fifo");
  assert.deepEqual(frac.issues, []);
  assert.deepEqual(frac.holdings, []);
  close(frac.closed[0]!.realized_pnl, 0.1 * 10 + 0.2 * 20);

  // 卖光后的分红(登记日在卖出之前)照样记收入,进清仓清单
  const div = replayTrades([
    tr({ symbol: "000001", type: "buy", date: "2025-01-02", shares: 100, price: 10 }),
    tr({ symbol: "000001", type: "sell", date: "2025-06-01", shares: 100, price: 10 }),
    tr({ symbol: "000001", type: "dividend", date: "2025-06-20", amount: 25 }),
  ], "average");
  assert.deepEqual(div.closed.map((c) => [c.symbol, c.realized_pnl, c.dividends]), [["000001", 0, 25]]);
});

test("现在持有:流水重放后数量 > 0 的,加上还没迁成流水的旧持有记录", () => {
  const pos = (id: string, fields: Record<string, unknown>): LedgerRecord => ({ id, kind: "position", created_at: "", updated_at: "", ...fields });
  const held = heldFromLedger({
    trade: [
      rec({ symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10, name: "贵州茅台" }),
      rec({ symbol: "000858", type: "buy", date: "2025-01-02", shares: 100, price: 10, name: "五粮液" }),
      rec({ symbol: "000858", type: "sell", date: "2025-02-02", shares: 100, price: 11 }),
      rec({ symbol: "000002", type: "opening", date: "2025-01-02", shares: 10, price: 5, migrated_from: "position-old" }),
      rec({ symbol: "000002", type: "sell", date: "2025-03-02", shares: 10, price: 5 }),
    ],
    position: [
      pos("position-old", { symbol: "000002", shares: 10, cost: 5 }),
      pos("position-new", { symbol: "601318", name: "中国平安", shares: 10, cost: 50 }),
      pos("position-zero", { symbol: "000333", shares: 0, cost: 50 }),
      pos("position-dup", { symbol: "600519", name: "茅台(旧)", shares: 5, cost: 50 }),
    ],
  });
  assert.deepEqual(held, [{ symbol: "600519", name: "贵州茅台" }, { symbol: "601318", name: "中国平安" }]);
  // 字段不合台账规则的流水不算持有(与持仓页同口径)
  const odd = rec({ symbol: "300750", type: "buy", date: "2025-01-02", shares: 100, price: 10 });
  assert.deepEqual(heldFromLedger({ trade: [odd] }).map((h) => h.symbol), ["300750"]);
  assert.deepEqual(heldFromLedger({ trade: [odd] }, { trade: [{ id: odd.id, why: "手改坏了" }] }), []);
});

test("台账:交易流水种类已注册;日期 / 类型必填,数量、比例、金额要大于 0,费用不能为负,期初成本可以为负", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-trade-"));
  const ctx: ServiceContext = { repoRoot: REPO, dataRoot, python: "false", node: process.execPath };
  try {
    const good = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "opening", date: "2025-01-02", shares: 100, price: -3 } });
    assert.equal(good.kind, "trade");
    for (const record of [
      { symbol: "600519", type: "buy", shares: 1, price: 1 },
      { symbol: "600519", date: "2025-01-02", shares: 1, price: 1 },
      { symbol: "600519", type: "swap", date: "2025-01-02" },
      { symbol: "600519", type: "buy", date: "2025-02-31", shares: 1, price: 1 },
      { symbol: "600519", type: "buy", date: "2025-01-02", shares: 0, price: 1 },
      { symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1, fee: -1 },
      { symbol: "600519", type: "split", date: "2025-01-02", ratio: 0 },
      { symbol: "600519", type: "dividend", date: "2025-01-02", amount: -1 },
      { symbol: "hk00700", type: "buy", date: "2025-01-02", shares: 1, price: 1 },
    ]) {
      assert.throws(() => ledgerUpsert(ctx, { kind: "trade", record }), (e: unknown) => e instanceof ServiceError, JSON.stringify(record));
    }
    assert.equal(ledgerList(ctx, "trade").trade!.length, 1);
  } finally { cleanupDataRoot(dataRoot); }
});

test("事件日历:持有按流水重放算,卖光的只算自选;没迁的旧持有记录照样算持有", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-trade-cal-"));
  const ctx: ServiceContext = { repoRoot: REPO, dataRoot, python: "false", node: process.execPath };
  try {
    ledgerUpsert(ctx, { kind: "trade", record: { symbol: "300308", name: "中际旭创", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
    ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", name: "五粮液", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
    ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", type: "sell", date: "2025-02-02", shares: 100, price: 11 } });
    ledgerUpsert(ctx, { kind: "watch", record: { symbol: "000858", name: "五粮液" } });
    ledgerUpsert(ctx, { kind: "position", record: { symbol: "601318", name: "中国平安", shares: 10, cost: 50 } });
    const r = await eventCalendar(ctx, { days: "30" }, new AbortController().signal, new Date("2026-10-08T09:00:00Z"));
    assert.deepEqual(r.symbols.map((s) => [s.symbol, s.name, s.origin]), [["300308", "中际旭创", ["持有"]], ["601318", "中国平安", ["持有"]], ["000858", "五粮液", ["自选"]]]);
  } finally { cleanupDataRoot(dataRoot); }
});

function withRoot(fn: (ctx: ServiceContext) => Promise<void>) {
  return async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-hold-"));
    try { await fn({ repoRoot: REPO, dataRoot, python: "false", node: process.execPath }); } finally { cleanupDataRoot(dataRoot); }
  };
}
const NOW = new Date("2026-10-09T06:00:00Z"); // 新加坡 14:00
const sig = new AbortController().signal;
const backups = (ctx: ServiceContext) => listLedgerBackups(ctx.dataRoot, "ledger/持仓迁移备份").map((b) => b.id).sort();

test("迁移:旧持有记录转成期初持仓流水;先备份原样文件;数量为 0、同代码已有流水的不动;再跑一次什么都不写", withRoot(async (ctx) => {
  const a = ledgerUpsert(ctx, { kind: "position", record: { symbol: "600519", name: "贵州茅台", account: "华泰", shares: 100, cost: 1500.5, opened_at: "2024-05-01", note: "长线" } });
  const b = ledgerUpsert(ctx, { kind: "position", record: { symbol: "00700.HK", name: "腾讯控股", shares: 200, cost: -3 } });
  const c = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000333", shares: 0, cost: 50 } });
  const d = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000858", name: "五粮液", shares: 300, cost: 120 } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", type: "buy", date: "2025-03-03", shares: 100, price: 130 } });
  const posBefore = ledgerList(ctx, "position").position ?? [];
  const tradeBefore = ledgerList(ctx, "trade").trade ?? [];

  const before = await holdingsView(ctx, {}, sig, NOW);
  assert.equal(before.migration_pending, 2);
  assert.deepEqual(before.legacy.map((l) => [l.symbol, l.state]), [["600519", "pending"], ["00700.HK", "pending"], ["000333", "skipped"], ["000858", "conflict"]]);

  const { result, view } = await legacyAct(ctx, { action: "migrate" }, sig, NOW);
  assert.equal(result.backup, "ledger/持仓迁移备份-2026-10-09");
  const bk = getLedgerBackup(ctx.dataRoot, result.backup!)!;
  assert.deepEqual(Object.keys(bk.payload).sort(), ["investment_account", "position", "trade"]);
  assert.deepEqual(bk.payload.position, posBefore, "备份是迁移前的持有记录快照");
  assert.deepEqual(bk.payload.trade, tradeBefore, "备份是迁移前的流水快照");
  assert.match(bk.reason, /持仓改成按交易流水计算/);
  assert.deepEqual(result.migrated.map((m) => [m.symbol, m.position_id]), [["600519", a.id], ["00700.HK", b.id]]);
  assert.deepEqual(result.failed, []);

  const trades = ledgerList(ctx, "trade").trade!;
  const ta = trades.find((t) => t.migrated_from === a.id)!;
  assert.deepEqual([ta.symbol, ta.name, ta.account, ta.type, ta.date, ta.shares, ta.price, ta.note], ["600519", "贵州茅台", "华泰", "opening", "2024-05-01", 100, 1500.5, "长线\n从旧持有记录迁移"]);
  const tb = trades.find((t) => t.migrated_from === b.id)!;
  assert.deepEqual([tb.date, tb.price, tb.note], ["2026-10-09", -3, "从旧持有记录迁移;旧记录没写建立日期,按迁移当天记"]);
  assert.deepEqual(ledgerList(ctx, "position").position!.map((p) => p.id).sort(), [c.id, d.id].sort());

  // 迁移后持仓数与成本和迁移前一致(平均法)
  const hold = Object.fromEntries(view.holdings.map((h) => [h.symbol, [h.shares, h.unit_cost]]));
  assert.deepEqual(hold["600519"], [100, 1500.5]);
  assert.deepEqual(hold["00700.HK"], [200, -3]);
  assert.deepEqual(hold["000858"], [100, 130], "冲突的旧记录不进流水");
  assert.equal(view.method, "average");
  assert.equal(view.migration_pending, 0);
  assert.deepEqual(view.legacy.map((l) => [l.symbol, l.state]), [["000333", "skipped"], ["000858", "conflict"]]);

  const again = await legacyAct(ctx, { action: "migrate" }, sig, NOW);
  assert.deepEqual(again.result, { backup: null, migrated: [], removed_stale: [], failed: [] });
  assert.equal(backups(ctx).length, 1, "没有要做的就不备份");
  assert.equal(ledgerList(ctx, "trade").trade!.length, 3);

  // 迁完之后截图导入又写进同一只的持有记录(常是总持仓):不自动叠加;同一代码两条新记录也不自动迁
  const e = ledgerUpsert(ctx, { kind: "position", record: { symbol: "600519", shares: 150, cost: 1480 } });
  const f1 = ledgerUpsert(ctx, { kind: "position", record: { symbol: "601318", shares: 100, cost: 45 } });
  const f2 = ledgerUpsert(ctx, { kind: "position", record: { symbol: "601318", shares: 300, cost: 46 } });
  const later = await legacyAct(ctx, { action: "migrate" }, sig, NOW);
  assert.deepEqual(later.result, { backup: null, migrated: [], removed_stale: [], failed: [] });
  const st = Object.fromEntries(later.view.legacy.map((l) => [l.id, [l.state, l.why]]));
  assert.equal(st[e.id]![0], "conflict");
  assert.match(st[e.id]![1] as string, /已经有交易流水/);
  assert.deepEqual([st[f1.id]![0], st[f2.id]![0]], ["conflict", "conflict"]);
  assert.match(st[f1.id]![1] as string, /有 2 条旧持有记录/);
  assert.deepEqual(Object.fromEntries(later.view.holdings.map((h) => [h.symbol, h.shares]))["600519"], 100, "持有数不被叠成 250");
  // 选一条补上:另一条随即因已有流水仍是冲突
  const picked = await legacyAct(ctx, { action: "adopt", id: f2.id }, sig, NOW);
  assert.deepEqual(picked.result.migrated.map((m) => m.position_id), [f2.id]);
  assert.deepEqual(picked.view.legacy.find((l) => l.id === f1.id)?.state, "conflict");
  assert.equal(picked.view.holdings.find((h) => h.symbol === "601318")?.shares, 300);
}));

test("迁移:中途断掉留下「流水已写、旧记录还在」的,下次只删旧记录;数对不上算冲突、不删", withRoot(async (ctx) => {
  const p = ledgerUpsert(ctx, { kind: "position", record: { symbol: "600519", shares: 100, cost: 10 } });
  const q = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000001", shares: 100, cost: 10 } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "opening", date: "2026-10-09", shares: 100, price: 10, migrated_from: p.id } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "opening", date: "2026-10-09", shares: 50, price: 10, migrated_from: q.id } });
  const v = await holdingsView(ctx, {}, sig, NOW);
  assert.deepEqual(v.legacy.map((l) => [l.symbol, l.state]), [["600519", "stale"], ["000001", "conflict"]]);
  const oldOpening = ledgerList(ctx, "trade").trade!.find((t) => t.migrated_from === q.id)!;
  assert.deepEqual(v.legacy.map((l) => l.migrated_trade), [null, oldOpening.id], "对不上的那条带上已转过的那笔,界面据此说「替换」");
  assert.match(v.legacy[1]!.why, /替换那笔/);
  const { result } = await legacyAct(ctx, { action: "migrate" }, sig, NOW);
  assert.deepEqual([result.removed_stale, result.migrated], [[p.id], []]);
  assert.deepEqual(ledgerList(ctx, "position").position!.map((r) => r.id), [q.id]);
  assert.equal(ledgerList(ctx, "trade").trade!.length, 2, "不另写流水");
  // 现在持有:stale 的旧记录不重复算;冲突的旧记录照样算持有
  assert.deepEqual(heldFromLedger(ledgerList(ctx)).map((h) => h.symbol), ["000001", "600519"]);
  // 确认转换 = 替换那笔期初(按旧记录现在的 100 股),不是再补一笔
  await legacyAct(ctx, { action: "adopt", id: q.id }, sig, NOW);
  const openings = ledgerList(ctx, "trade").trade!.filter((t) => t.symbol === "000001");
  assert.deepEqual(openings.map((t) => [t.type, t.shares, t.migrated_from]), [["opening", 100, q.id]]);
  assert.equal(openings[0]!.id, oldOpening.id, "原地改写那一笔(审计第二轮 B3)");
}));

test("迁移:写完流水发现旧记录已被别处改了 —— 撤回刚写的流水、旧记录不删", withRoot(async (ctx) => {
  const p = ledgerUpsert(ctx, { kind: "position", record: { symbol: "600519", shares: 100, cost: 10 } });
  ledgerUpsert(ctx, { kind: "position", record: { ...p, shares: 150 } });
  const r = convertOne(ctx, p, "2026-10-09");
  assert.ok("why" in r && /被别处改了/.test(r.why), JSON.stringify(r));
  assert.deepEqual(ledgerList(ctx, "trade").trade ?? [], []);
  assert.equal(ledgerList(ctx, "position").position![0]!.shares, 150);
  const gone = { ...p, id: "position-gone" };
  const r2 = convertOne(ctx, gone, "2026-10-09");
  assert.ok("why" in r2 && /被别处删了/.test(r2.why));
  assert.deepEqual(ledgerList(ctx, "trade").trade ?? [], []);
}));

test("冲突由用户选:按它补一笔期初持仓,或删掉;两次都先备份(同一天第二个备份加时分秒)", withRoot(async (ctx) => {
  const d = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000858", name: "五粮液", shares: 300, cost: 120 } });
  const c = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000333", shares: 0, cost: 50 } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", type: "buy", date: "2025-03-03", shares: 100, price: 130 } });
  await assert.rejects(legacyAct(ctx, { action: "adopt", id: c.id }, sig, NOW), /没法转/);
  await assert.rejects(legacyAct(ctx, { action: "adopt", id: "position-nope" }, sig, NOW), /没有这条旧持有记录/);
  assert.equal(backups(ctx).length, 0, "拒绝的动作不备份");

  const adopted = await legacyAct(ctx, { action: "adopt", id: d.id }, sig, NOW);
  assert.equal(adopted.result.backup, "ledger/持仓迁移备份-2026-10-09");
  assert.equal(adopted.result.migrated.length, 1);
  const h = adopted.view.holdings.find((x) => x.symbol === "000858")!;
  assert.equal(h.shares, 400);
  assert.equal(h.cost_total, 300 * 120 + 100 * 130);

  const discarded = await legacyAct(ctx, { action: "discard", id: c.id }, sig, NOW);
  assert.equal(discarded.result.backup, "ledger/持仓迁移备份-2026-10-09-140000");
  assert.deepEqual(discarded.result.removed_stale, [c.id]);
  assert.deepEqual(ledgerList(ctx, "position").position ?? [], []);
  assert.deepEqual(discarded.view.legacy, []);
  // 第二份备份里是删除前的旧记录
  const kept = getLedgerBackup(ctx.dataRoot, discarded.result.backup!)!;
  assert.deepEqual(kept.payload.position!.map((r) => r.id), [c.id]);
}));

test("持仓视图:成本法可选、写错报参数错误;动作写错报错;手改坏的流水说原因、不参与计算", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "buy", date: "2025-02-02", shares: 100, price: 20 } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "sell", date: "2025-03-02", shares: 100, price: 30 } });
  const avg = await holdingsView(ctx, {}, sig, NOW);
  const fifo = await holdingsView(ctx, { method: "fifo" }, sig, NOW);
  assert.deepEqual([avg.method, avg.method_label, avg.holdings[0]!.cost_total, avg.holdings[0]!.realized_pnl], ["average", "移动加权平均", 1500, 1500]);
  assert.deepEqual([fifo.method, fifo.method_label, fifo.holdings[0]!.cost_total, fifo.holdings[0]!.realized_pnl], ["fifo", "先进先出", 2000, 2000]);
  assert.deepEqual(avg.methods.map((m) => m.id), ["fifo", "average"]);
  assert.deepEqual(avg.trades.map((t) => t.date), ["2025-01-02", "2025-02-02", "2025-03-02"]);
  await assert.rejects(holdingsView(ctx, { method: "lifo" }, sig, NOW), (e: unknown) => e instanceof ServiceError && e.code === "bad_request");
  await assert.rejects(holdingsAct(ctx, { action: "wipe" }, sig, NOW), (e: unknown) => e instanceof ServiceError && e.code === "bad_request");

  const tradeIds = ledgerList(ctx, "trade").trade!.map((t) => t.id);
  updateLedgerRecord(ctx.dataRoot, "trade", tradeIds[1]!, (r) => { r.symbol = "hk00700"; });
  const v = await holdingsView(ctx, {}, sig, NOW);
  assert.deepEqual(v.issues.map((i) => [i.symbol, /字段不合台账规则/.test(i.why)]), [["hk00700", true]]);
  // 坏的那笔被排除:买 100 卖 100 正好卖光,进清仓清单(30 − 10)× 100
  assert.deepEqual(v.holdings, []);
  assert.deepEqual(v.closed.map((c) => [c.symbol, c.realized_pnl]), [["600519", 2000]]);
}));

test("收益率:服务端读台账流水交给收益率工具;手改坏的流水不送、只送计算要的字段", withRoot(async (ctx) => {
  // 假 Python:把收到的参数和 stdin 原样记下来,回一个合法结果 —— 只验「送了什么」,收益率本身在 backtest/tests 里验
  const seen = path.join(ctx.dataRoot, "seen.json");
  const fake = path.join(ctx.dataRoot, "fake-python.sh");
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s ' "$@" > '${seen}.args'\ncat > '${seen}'\necho '{"ok":true,"result":{"groups":[]}}'\n`, { mode: 0o755 });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", name: "贵州茅台", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 5, note: "备注不送" } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "00700.HK", type: "split", date: "2025-02-02", ratio: 5 } });
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "AAPL", type: "dividend", date: "2025-03-02", amount: 3 } });
  const perfTradeIds = ledgerList(ctx, "trade").trade!.map((t) => t.id);
  updateLedgerRecord(ctx.dataRoot, "trade", perfTradeIds[2]!, (r) => { r.amount = "3"; });   // 手改坏
  const out = await holdingsPerf({ ...ctx, python: fake }, {}, sig);
  assert.deepEqual(out, { ok: true, result: { groups: [] } });
  assert.equal(fs.readFileSync(`${seen}.args`, "utf8").trim(), "-m backtest.portfolio_perf");
  const sent = JSON.parse(fs.readFileSync(seen, "utf8")) as { charts: boolean; trades: Record<string, unknown>[] };
  assert.equal(sent.charts, true);
  assert.deepEqual(sent.trades.map((t) => t.symbol), ["600519", "00700.HK"]);
  assert.deepEqual(Object.keys(sent.trades[0]!).sort(), ["amount", "created_at", "date", "fee", "id", "name", "price", "ratio", "shares", "symbol", "type"]);
  assert.deepEqual([sent.trades[0]!.shares, sent.trades[0]!.fee, sent.trades[0]!.amount, sent.trades[1]!.ratio], [100, 5, null, 5]);
}));

const importBackups = (ctx: ServiceContext) => listLedgerBackups(ctx.dataRoot, "ledger/持仓导入备份").map((b) => b.id).sort();
type Preview = { problem: string | null; duplicate: string | null; duplicate_of: number | null; skip_reason: string | null }[];

test("导入预览:逐行说数据对不对、和已记的是否一样、表格里重复、写进去以后会不会算不了;只看不写", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  const before = ledgerList(ctx, "trade").trade ?? [];
  const rows = [
    { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 0 }, // 和已记的一样(没写费用 = 费用 0)
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 130, fee: 5 },
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 130, fee: 5 }, // 表格里和上一行一样
    { symbol: "000858", type: "sell", date: "2025-03-01", shares: 300, price: 140 }, // 超过持有
    { symbol: "000858", type: "buy", date: "2025-03-02", shares: 100, price: 0 },
    { symbol: "abc!!", type: "buy", date: "2025-03-02", shares: 100, price: 1 },
    { symbol: "600519", type: "sell", date: "2025-01-02", shares: 50, price: 11 }, // 和已记的买入同一天:排在它后面,能卖
    { symbol: "600519", type: "sell", date: "2025-01-03", shares: 100, price: 11 }, // 第 1 行(重复)默认不勾 ⇒ 只剩 50
  ];
  const { preview } = (await holdingsAct(ctx, { action: "import_preview", rows }, sig, NOW)) as { preview: Preview };
  assert.deepEqual(preview.map((r) => [r.duplicate, r.duplicate_of]), [["existing", null], [null, null], ["table", 1], [null, null], [null, null], [null, null], [null, null], [null, null]]);
  assert.deepEqual(preview.slice(0, 4).map((r) => r.problem), [null, null, null, null]);
  assert.equal(preview[6]!.skip_reason, null, "同一天:导入的排在已记的后面");
  assert.match(preview[7]!.skip_reason!, /卖出 100 股,超过当时持有的 50 股/, "和已记重复的那行默认不算进去");
  assert.match(preview[4]!.problem!, /买入要写大于 0 的成交价/);
  assert.match(preview[5]!.problem!, /字段不合台账规则/);
  // 默认勾选 = 数据对、且不和已记的重复:第 2、3 行都买 ⇒ 卖 300 超过 200
  assert.deepEqual(preview.map((r) => r.skip_reason === null), [true, true, true, false, true, true, true, false]);
  assert.match(preview[3]!.skip_reason!, /卖出 300 股,超过当时持有的 200 股/);
  // 界面改了勾选:只勾第 2 行和卖出那行 ⇒ 当时只持有 100
  const re = (await holdingsAct(ctx, { action: "import_preview", rows, selected: [true, true, false, true, false, false, true, true] }, sig, NOW)) as { preview: Preview };
  assert.match(re.preview[3]!.skip_reason!, /超过当时持有的 100 股/);
  assert.equal(re.preview[7]!.skip_reason, null, "勾上重复那行 ⇒ 当时持有 150,够卖");
  assert.deepEqual(ledgerList(ctx, "trade").trade ?? [], before, "预览不写数据库");
  assert.deepEqual(importBackups(ctx), [], "预览不备份");
}));

test("导入预览:已记的流水会因为这批新流水变成算不了的,单独列出来;本来就算不了的不重复说", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  const sold = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "sell", date: "2025-03-03", shares: 100, price: 12 } });
  const brokenAlready = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", type: "sell", date: "2025-03-03", shares: 10, price: 12 } });
  type Full = { preview: Preview; existing_issues: { id: string; symbol: string; date: string; why: string }[] };
  const rows = [{ symbol: "600519", type: "sell", date: "2025-02-03", shares: 50, price: 11 }];
  const r = (await holdingsAct(ctx, { action: "import_preview", rows }, sig, NOW)) as Full;
  assert.equal(r.preview[0]!.skip_reason, null, "表格里这笔本身能算");
  assert.deepEqual(r.existing_issues.map((x) => [x.id, x.symbol, x.date]), [[sold.id, "600519", "2025-03-03"]]);
  assert.match(r.existing_issues[0]!.why, /卖出 100 股,超过当时持有的 50 股/);
  assert.ok(!r.existing_issues.some((x) => x.id === brokenAlready.id), "导入前就算不了的不算新问题");
  // 不勾这一行 ⇒ 没有新问题
  const none = (await holdingsAct(ctx, { action: "import_preview", rows, selected: [false] }, sig, NOW)) as Full;
  assert.deepEqual(none.existing_issues, []);
}));

test("导入:先备份原样文件,再一次写进去;只收流水字段;同一天按表格顺序;写完视图跟着变", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120 } });
  const before = ledgerList(ctx, "trade").trade ?? [];
  const rows = [
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 130, fee: 5, note: "表格第一行", id: "trade-偷塞", created_at: "1999", migrated_from: "position-x", 多余: 1 },
    { symbol: "000858", type: "sell", date: "2025-02-03", shares: 150, price: 140 },
    { symbol: "000858", type: "dividend", date: "2025-06-01", amount: 25 },
  ];
  const out = (await holdingsAct(ctx, { action: "import", rows, method: "fifo" }, sig, NOW)) as { imported: { backup: string; imported: number; ids: string[] }; view: { method: string; holdings: { symbol: string; shares: number }[]; issues: unknown[] } };
  assert.equal(out.imported.backup, "ledger/持仓导入备份-2026-10-09");
  const bk = getLedgerBackup(ctx.dataRoot, out.imported.backup)!;
  assert.deepEqual(bk.payload.trade, before, "备份是导入前的流水快照");
  assert.deepEqual(bk.payload.position, [], "导入前没有持有记录也记空数组");
  assert.match(bk.reason, /从表格导入 3 笔交易流水/);
  assert.equal(out.imported.imported, 3);
  const saved = ledgerList(ctx, "trade").trade!.filter((t) => out.imported.ids.includes(t.id));
  assert.equal(saved.length, 3);
  assert.ok(!saved.some((t) => t.id === "trade-偷塞" || "migrated_from" in t || "多余" in t), "只收流水字段");
  assert.equal(saved[0]!.note, "表格第一行");
  assert.ok(saved[0]!.created_at < saved[1]!.created_at, "同一天:表格里先买后卖,重放也先买后卖");
  assert.deepEqual([out.view.method, out.view.issues, out.view.holdings.map((h) => [h.symbol, h.shares])], ["fifo", [], [["000858", 50]]]);
}));

test("🔴 导入有一行不对就一条不写、也不留备份;空表、超过上限、不是数组都拒", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  const before = ledgerList(ctx, "trade").trade ?? [];
  const good = { symbol: "600519", type: "buy", date: "2025-02-03", shares: 1, price: 10 };
  const bad = (msg: RegExp) => (e: unknown) => e instanceof ServiceError && e.code === "bad_request" && msg.test(e.message);
  await assert.rejects(holdingsAct(ctx, { action: "import", rows: [good, { ...good, date: "2025-02-31" }, { ...good, type: "转入" }] }, sig, NOW),
    bad(/有 2 条数据不对,这次一条都没写:第 2 条:日期「2025-02-31」不是有效日期;第 3 条:类型「转入」不认识/));
  // 月份不存在的日期:以前 toISOString 直接抛错(500),要和别的坏日期一样逐条说
  await assert.rejects(holdingsAct(ctx, { action: "import", rows: [{ ...good, date: "2025-13-01" }] }, sig, NOW), bad(/第 1 条:日期「2025-13-01」不是有效日期/));
  await assert.rejects(holdingsAct(ctx, { action: "import", rows: [] }, sig, NOW), bad(/没有要导入的流水/));
  await assert.rejects(holdingsAct(ctx, { action: "import", rows: "600519,buy" }, sig, NOW), bad(/没有要导入的流水/));
  await assert.rejects(holdingsAct(ctx, { action: "import", rows: Array.from({ length: 1001 }, () => good) }, sig, NOW), bad(/一次最多导入 1000 行,这次有 1001 行/));
  await assert.rejects(holdingsAct(ctx, { action: "import_preview", rows: [good, 5] }, sig, NOW), bad(/第 2 条不是一笔流水/));
  assert.deepEqual(ledgerList(ctx, "trade").trade ?? [], before, "一条未动");
  assert.deepEqual(importBackups(ctx), [], "没写就不备份");
  // 上限那一档本身能导
  const ok = (await holdingsAct(ctx, { action: "import", rows: Array.from({ length: 1000 }, () => good) }, sig, NOW)) as { imported: { imported: number } };
  assert.equal(ok.imported.imported, 1000);
}));

test("接口:GET /view/holdings 读、POST /view/holdings 迁移;没有写动作的视图 POST 报参数错误", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "position", record: { symbol: "600519", shares: 100, cost: 10 } });
  const server = createApiServer(ctx, { token: "t-test-token-0123456789" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: "Bearer t-test-token-0123456789", "content-type": "application/json" };
  try {
    const g = await fetch(`${base}/view/holdings?method=fifo`, { headers });
    assert.equal(g.status, 200);
    assert.equal(((await g.json()) as { migration_pending: number }).migration_pending, 1);
    assert.equal(ledgerList(ctx, "position").position!.length, 1, "读不写盘");
    const p = await fetch(`${base}/view/holdings`, { method: "POST", headers, body: JSON.stringify({ action: "migrate", method: "fifo" }) });
    assert.equal(p.status, 200);
    const body = (await p.json()) as { result: { migrated: unknown[] }; view: { method: string; holdings: { symbol: string }[] } };
    assert.deepEqual([body.result.migrated.length, body.view.method, body.view.holdings.map((h) => h.symbol)], [1, "fifo", ["600519"]]);
    const pre = await fetch(`${base}/view/holdings`, { method: "POST", headers, body: JSON.stringify({ action: "import_preview", rows: [{ symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 10 }] }) });
    assert.deepEqual([pre.status, ((await pre.json()) as { preview: unknown[] }).preview.length], [200, 1]);
    const noAct = await fetch(`${base}/view/calendar`, { method: "POST", headers, body: "{}" });
    assert.deepEqual([noAct.status, ((await noAct.json()) as { error: string }).error], [400, "bad_request"]);
    const form = await fetch(`${base}/view/holdings`, { method: "POST", headers: { authorization: headers.authorization, "content-type": "text/plain" }, body: "{}" });
    assert.equal(form.status, 415, "写动作与台账写入同一套防护:非 JSON 拒");
  } finally { server.close(); }
}));

test("🔴 已转过期初、旧记录后来被改成 0 股:确认转换要当场拒绝,原来那笔期初不能先被删掉(审计 B3)", withRoot(async (ctx) => {
  const q = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000001", shares: 100, cost: 10 } });
  const opening = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "opening", date: "2026-10-09", shares: 100, price: 10, migrated_from: q.id } });
  const zero = ledgerUpsert(ctx, { kind: "position", record: { ...q, shares: 0 } });
  const v = await holdingsView(ctx, {}, sig, NOW);
  assert.equal(v.legacy.find((l) => l.id === q.id)?.state, "conflict", "前提:分类成冲突(先于数量检查)");
  await assert.rejects(legacyAct(ctx, { action: "adopt", id: q.id }, sig, NOW), /数量是 0/);
  assert.deepEqual(ledgerList(ctx, "trade").trade!.map((t) => t.id), [opening.id], "原来那笔期初还在");
  assert.equal(backups(ctx).length, 0, "拒绝的动作不备份");
  ledgerUpsert(ctx, { kind: "position", record: { ...zero, shares: 120 } });
  // 改回有效数量:照常替换 —— 原地改写原来那笔(同一个 id),一次写盘,中途出错也不会留下两笔(审计第二轮 B3)
  const ok = await legacyAct(ctx, { action: "adopt", id: q.id }, sig, NOW);
  assert.equal(ok.result.migrated.length, 1);
  assert.deepEqual(ledgerList(ctx, "trade").trade!.map((t) => [t.id, t.shares, t.migrated_from]), [[opening.id, 120, q.id]]);
  assert.equal(ok.result.migrated[0]!.trade_id, opening.id);
  assert.equal(ledgerList(ctx, "position").position!.length, 0, "旧记录删了");
}));

test("🔴 替换改写之后、删旧记录之前进程退出:下次打开归为「已转过」自动删旧记录,始终只有一笔期初(审计第二轮 B3)", withRoot(async (ctx) => {
  const q = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000001", shares: 120, cost: 10 } });
  const opening = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "opening", date: "2026-10-09", shares: 100, price: 10, migrated_from: q.id } });
  // 模拟 convertOne 只做完第一步:原来那笔已改写成 120 股,旧记录还没删
  const posNow = ledgerList(ctx, "position").position![0]!;
  ledgerUpsert(ctx, { kind: "trade", record: { ...opening, shares: 120 } });
  assert.equal(posNow.id, q.id);
  const v = await holdingsView(ctx, {}, sig, NOW);
  assert.equal(v.legacy.find((l) => l.id === q.id)?.state, "stale", "流水已和旧记录一致 ⇒ 已转过,不是冲突");
  const { result } = await legacyAct(ctx, { action: "migrate" }, sig, NOW);
  assert.deepEqual(result.removed_stale, [q.id]);
  assert.deepEqual(ledgerList(ctx, "trade").trade!.map((t) => [t.id, t.shares]), [[opening.id, 120]], "只有一笔期初");
  assert.equal(ledgerList(ctx, "position").position!.length, 0, "自动迁移把已转过的旧记录删了");
}));

test("🔴 替换时旧记录被别处改了:原地改写的那笔期初写回原样,旧记录不删(审计第二轮 B3)", withRoot(async (ctx) => {
  const q = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000001", shares: 120, cost: 10 } });
  const opening = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "opening", date: "2026-10-09", shares: 100, price: 10, migrated_from: q.id } });
  const stalePos = { ...q, shares: 130 };   // 调用方手里的旧版本 ≠ 磁盘上的现状
  const r = convertOne(ctx, stalePos as LedgerRecord, "2026-10-10", opening);
  assert.ok("why" in r && /被别处改了/.test(r.why));
  const t = ledgerList(ctx, "trade").trade!;
  assert.deepEqual(t.map((x) => [x.id, x.shares, x.price, x.date]), [[opening.id, 100, 10, "2026-10-09"]], "写回原样");
  assert.equal(ledgerList(ctx, "position").position!.length, 1);
}));

test("🔴 已转过期初、旧记录字段被手改坏:确认转换当场拒绝,原来那笔期初保留(审计 B3)", withRoot(async (ctx) => {
  const q = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000001", shares: 100, cost: 10 } });
  const opening = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "opening", date: "2026-10-09", shares: 100, price: 10, migrated_from: q.id } });
  updateLedgerRecord(ctx.dataRoot, "position", q.id, (r) => { Object.assign(r, { shares: 120, opened_at: "2025-02-31" }); });
  await assert.rejects(legacyAct(ctx, { action: "adopt", id: q.id }, sig, NOW), /字段不合台账规则/);
  assert.deepEqual(ledgerList(ctx, "trade").trade!.map((t) => t.id), [opening.id]);
  assert.equal(backups(ctx).length, 0, "拒绝的动作不备份");
}));

test("🔴 替换时新那笔写不进去:原来那笔期初不能先被删掉(先写新的、写成了再撤旧的,审计 B3)", withRoot(async (ctx) => {
  const q = ledgerUpsert(ctx, { kind: "position", record: { symbol: "000001", shares: 100, cost: 10 } });
  const opening = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "opening", date: "2026-10-09", shares: 100, price: 10, migrated_from: q.id } });
  // 手改过的台账:旧记录 id 超过流水 migrated_from 的 80 字上限 ⇒ 新流水一定写不进去(字段本身都合规)
  const longId = `position-${"x".repeat(90)}`;
  const renameIds = (rs: LedgerRecord[]) => rs.map((r) => JSON.parse(JSON.stringify(r).split(q.id).join(longId)) as LedgerRecord);
  seedLedger(ctx.dataRoot, "position", renameIds(ledgerList(ctx, "position").position!), { clear: true });
  seedLedger(ctx.dataRoot, "trade", renameIds(ledgerList(ctx, "trade").trade!), { clear: true });
  updateLedgerRecord(ctx.dataRoot, "position", longId, (r) => { r.shares = 120; });
  const r = await legacyAct(ctx, { action: "adopt", id: longId }, sig, NOW);
  assert.equal(r.result.migrated.length, 0);
  assert.match(r.result.failed[0]?.why ?? "", /写入流水失败/);
  assert.deepEqual(ledgerList(ctx, "trade").trade!.map((t) => [t.id, t.migrated_from]), [[opening.id, longId]], "原来那笔期初还在");
}));

/* ---------------- 投资账号(多账号持仓) ---------------- */

const badRequest = (re: RegExp) => (e: unknown) => e instanceof ServiceError && e.code === "bad_request" && re.test(e.message);

test("投资账号:账号名归一、现金计算(初始金额 / 现金锚定 / 未设置)、两账号同代码独立重放与合并", () => {
  assert.equal(accountOf(""), DEFAULT_ACCOUNT);
  assert.equal(accountOf("   "), DEFAULT_ACCOUNT);
  assert.equal(accountOf(" 华泰 "), "华泰");
  assert.equal(accountOf({ account: " 华泰 " }), "华泰");
  assert.equal(accountOf({ account: "" }), DEFAULT_ACCOUNT);
  assert.equal(accountOf(null), DEFAULT_ACCOUNT);

  assert.equal(cashFlow({ type: "buy", shares: 100, price: 10, fee: 5 }), -1005);
  assert.equal(cashFlow({ type: "sell", shares: 100, price: 12, fee: 3.5 }), 1196.5);
  assert.equal(cashFlow({ type: "dividend", amount: 30 }), 30);
  assert.equal(cashFlow({ type: "opening", shares: 100, price: 10 }), 0);
  assert.equal(cashFlow({ type: "split", ratio: 2 }), 0);
  assert.equal(cashFlow({ type: "buy", shares: null, price: 10 }), 0);
  assert.equal(cashFlow({ type: "dividend", amount: null }), 0);

  const flows = [
    tr({ account: "A", type: "opening", date: "2025-01-01", shares: 100, price: 10 }),
    tr({ account: "A", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 5 }),
    tr({ account: "A", type: "sell", date: "2025-01-03", shares: 50, price: 12, fee: 3 }),
    tr({ account: "A", type: "dividend", date: "2025-01-04", amount: 10 }),
    tr({ account: "A", type: "split", date: "2025-01-05", ratio: 2 }),
    tr({ account: "B", type: "buy", date: "2025-01-02", shares: 10, price: 20, fee: 1 }),
  ];
  // A 的净现金流 = -1005 + 597 + 10 = -398
  close(accountCash({ name: "A", initial_cash: 10000 }, flows)!, 9602);
  // 现金锚定:只算严格晚于锚定日的流水(锚定日当天及之前已含在余额里)
  close(accountCash({ name: "A", initial_cash: 999, cash_anchor_date: "2025-01-03", cash_anchor_amount: 5000 }, flows)!, 5010);
  close(accountCash({ name: "A", cash_anchor_date: "2025-01-02", cash_anchor_amount: 5000 }, flows)!, 5607);
  close(accountCash({ name: "A", cash_anchor_date: "2025-01-03", cash_anchor_amount: 0 }, flows)!, 10);
  // 锚定日非法 / 缺金额时不走锚定,退回初始金额
  close(accountCash({ name: "A", initial_cash: 100, cash_anchor_date: "2025-02-31", cash_anchor_amount: 5000 }, flows)!, -298);
  close(accountCash({ name: "A", initial_cash: 100, cash_anchor_date: "2025-01-03" }, flows)!, -298);
  // 未设置返回 null(不是 0);另一个没有流水的账号有初始金额就是初始金额
  assert.equal(accountCash({ name: "A" }, flows), null);
  assert.equal(accountCash({ name: "C" }, flows), null);
  assert.equal(accountCash({ name: "C", initial_cash: 0 }, flows), 0);

  assert.deepEqual([...groupTradesByAccount(flows).keys()], ["A", "B"]);
  const trades = [
    tr({ account: "A", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 5 }),
    tr({ account: "A", type: "sell", date: "2025-02-02", shares: 100, price: 12, fee: 3 }),
    tr({ account: "B", type: "buy", date: "2025-01-03", shares: 200, price: 20, fee: 6 }),
  ];
  const { accounts, merged } = replayAccounts(trades, "average");
  const a = accounts.find((x) => x.account === "A")!;
  const b = accounts.find((x) => x.account === "B")!;
  assert.equal(a.holdings.length, 0);
  assert.deepEqual(a.realized.map((r) => r.symbol), ["600519"]);
  close(a.realized[0]!.pnl, 192);
  close(a.closed[0]!.realized_pnl, 192);
  assert.equal(b.holdings.length, 1);
  assert.equal(b.holdings[0]!.shares, 200);
  close(b.holdings[0]!.cost_total, 4006);
  close(merged.holdings[0]!.shares, 200);
  close(merged.holdings[0]!.cost_total, 4006);
  assert.equal(merged.closed.length, 1);
  assert.equal(merged.realized.length, 1);

  // 跨账号不串账:A 账号卖超不会吃掉 B 账号的持仓
  const cross = [
    tr({ account: "B", type: "buy", date: "2025-01-02", shares: 100, price: 10 }),
    tr({ account: "A", type: "sell", date: "2025-01-03", shares: 100, price: 12 }),
  ];
  const r = replayAccounts(cross, "average");
  assert.equal(r.accounts.find((x) => x.account === "B")!.holdings[0]!.shares, 100);
  assert.match(r.accounts.find((x) => x.account === "A")!.issues[0]!.why, /超过当时持有/);
  assert.equal(r.merged.holdings[0]!.shares, 100);
  const led = [
    rec({ symbol: "600519", account: "B", type: "buy", date: "2025-01-02", shares: 100, price: 10 }),
    rec({ symbol: "600519", account: "A", type: "sell", date: "2025-01-03", shares: 100, price: 12 }),
  ];
  assert.deepEqual(heldFromLedger({ trade: led }).map((h) => h.symbol), ["600519"]);
});

test("投资账号:保存/校验/唯一性/改名连带改写流水/视图 accounts 与虚拟账号", withRoot(async (ctx) => {
  type SaveResp = { result: { account: LedgerRecord; backup: string; renamed_trades: number }; view: HoldingsView };
  const created = (await holdingsAct(ctx, {
    action: "account_save", name: " 华泰 ", broker: "华泰证券", initial_cash: 10000,
    commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002, note: "主账户",
  }, sig, NOW)) as SaveResp;
  const acc = created.result.account;
  assert.deepEqual([acc.name, acc.broker, acc.initial_cash, acc.note], ["华泰", "华泰证券", 10000, "主账户"]);
  assert.deepEqual([acc.commission_rate, acc.commission_min, acc.stamp_tax_rate, acc.transfer_fee_rate, acc.regulatory_rate], [0.00025, 5, 0.0005, 0.00001, 0.00002]);
  assert.ok(created.result.backup.startsWith("ledger/持仓数据备份-"));
  assert.equal(created.result.renamed_trades, 0);
  const first = created.view.accounts[0]!;
  assert.deepEqual([first.name, first.broker, first.virtual, first.record_id, first.note, first.initial_cash, first.cash, first.trade_count, first.first_date, first.last_date],
    ["华泰", "华泰证券", false, acc.id, "主账户", 10000, 10000, 0, null, null]);
  assert.deepEqual(first.fee_rates, { commission_rate: 0.00025, commission_min: 5, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002 });
  assert.equal(first.cash_anchor, null);

  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "华泰" }, sig, NOW), badRequest(/同名/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "   " }, sig, NOW), badRequest(/不能为空/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "x".repeat(41) }, sig, NOW), badRequest(/最多 40/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", commission_rate: 1.2 }, sig, NOW), badRequest(/不能大于 1/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", stamp_tax_rate: -0.1 }, sig, NOW), badRequest(/不能小于 0/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", initial_cash: -1 }, sig, NOW), badRequest(/不能小于 0/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", commission_min: -1 }, sig, NOW), badRequest(/不能小于 0/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", cash_anchor_date: "2025-01-02" }, sig, NOW), badRequest(/成对/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", cash_anchor_date: "2025-02-31", cash_anchor_amount: 10 }, sig, NOW), badRequest(/有效日期/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", note: "x".repeat(1001) }, sig, NOW), badRequest(/最多 1000/));
  await assert.rejects(holdingsAct(ctx, { action: "account_save", name: "坏", broker: "x".repeat(41) }, sig, NOW), badRequest(/最多 40/));
  assert.equal(ledgerList(ctx, "investment_account").investment_account!.length, 1, "拒绝的保存不落账");

  const added = (await holdingsAct(ctx, {
    action: "trade_add", record: { symbol: "600519", name: "贵州茅台", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 5, account: "华泰" },
  }, sig, NOW)) as { result: { trade: LedgerRecord }; view: HoldingsView };
  assert.equal(added.result.trade.account, "华泰");
  const hc = added.view.accounts.find((a) => a.name === "华泰")!;
  assert.equal(hc.cash, 8995);
  assert.deepEqual([hc.trade_count, hc.first_date, hc.last_date], [1, "2025-01-02", "2025-01-02"]);
  assert.deepEqual(hc.holdings.map((h) => [h.symbol, h.shares]), [["600519", 100]]);
  await assert.rejects(holdingsAct(ctx, { action: "trade_add", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1, id: "偷塞" } }, sig, NOW), badRequest(/不认识/));
  await assert.rejects(holdingsAct(ctx, { action: "trade_add", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 0, price: 1 } }, sig, NOW), badRequest(/写不进去/));

  const virtualAdd = (await holdingsAct(ctx, {
    action: "trade_add", record: { symbol: "000001", type: "buy", date: "2025-01-03", shares: 10, price: 5, account: "虚拟账号" },
  }, sig, NOW)) as { result: { trade: LedgerRecord }; view: HoldingsView };
  assert.deepEqual(virtualAdd.view.accounts.map((a) => [a.name, a.virtual, a.record_id, a.cash]), [["华泰", false, acc.id, 8995], ["虚拟账号", true, null, null]]);
  assert.equal(virtualAdd.view.accounts[1]!.holdings[0]!.shares, 10);

  // 改名:保留 id,连带把该账号名下的流水改为新名;没传的可选字段(费率)清空
  const renamed = (await holdingsAct(ctx, {
    action: "account_save", record_id: acc.id, name: "华泰新", broker: "华泰证券", initial_cash: 9000,
    cash_anchor_date: "2025-01-01", cash_anchor_amount: 8000,
  }, sig, NOW)) as SaveResp;
  assert.equal(renamed.result.account.id, acc.id);
  assert.equal(renamed.result.renamed_trades, 1);
  assert.equal(renamed.result.account.commission_rate, undefined);
  const tradeAfter = ledgerList(ctx, "trade").trade!.find((t) => t.id === added.result.trade.id)!;
  assert.equal(tradeAfter.account, "华泰新");
  assert.equal(tradeAfter.created_at, added.result.trade.created_at);
  const hcn = renamed.view.accounts.find((a) => a.name === "华泰新")!;
  assert.equal(hcn.record_id, acc.id);
  assert.equal(hcn.cash, 6995, "锚定日余额 8000 + 锚定日之后的那笔买入 -1005");
  assert.deepEqual(renamed.view.accounts.map((a) => a.name), ["华泰新", "虚拟账号"], "配置账号排前、虚拟账号排后");

  // 新名已经是另一个有交易的虚拟账号、旧账号也有交易 ⇒ 拒绝合并
  const other = (await holdingsAct(ctx, { action: "account_save", name: "冲突甲" }, sig, NOW)) as SaveResp;
  await holdingsAct(ctx, { action: "trade_add", record: { symbol: "600000", type: "buy", date: "2025-02-01", shares: 10, price: 10, account: "冲突甲" } }, sig, NOW);
  await assert.rejects(holdingsAct(ctx, { action: "account_save", record_id: other.result.account.id, name: "虚拟账号" }, sig, NOW), badRequest(/合成一个/));
  assert.equal(ledgerList(ctx, "trade").trade!.find((t) => t.symbol === "600000")!.account, "冲突甲");

  // 默认账号(存储为空字符串)改名也一并处理
  const defTrade = (await holdingsAct(ctx, { action: "trade_add", record: { symbol: "000002", type: "buy", date: "2025-03-01", shares: 5, price: 5 } }, sig, NOW)) as { result: { trade: LedgerRecord }; view: HoldingsView };
  assert.equal(defTrade.view.accounts.find((a) => a.name === DEFAULT_ACCOUNT)!.virtual, true);
  const defAcc = (await holdingsAct(ctx, { action: "account_save", name: DEFAULT_ACCOUNT }, sig, NOW)) as SaveResp;
  const renamedDef = (await holdingsAct(ctx, { action: "account_save", record_id: defAcc.result.account.id, name: "主账户" }, sig, NOW)) as SaveResp;
  assert.equal(renamedDef.result.renamed_trades, 1);
  assert.equal(ledgerList(ctx, "trade").trade!.find((t) => t.id === defTrade.result.trade.id)!.account, "主账户");
  assert.equal(renamedDef.view.accounts.some((a) => a.name === DEFAULT_ACCOUNT), false);
  assert.equal(renamedDef.view.accounts.find((a) => a.name === "主账户")!.virtual, false);
}));

test("投资账号:删除无 delete_trades 时拒绝并保留;delete_trades 先备份再删;虚拟账号也支持", withRoot(async (ctx) => {
  type DelResp = { result: { removed_accounts: number; removed_trades: number; backup: string }; view: HoldingsView };
  const acc = (await holdingsAct(ctx, { action: "account_save", name: "甲", broker: "某券商", initial_cash: 5000 }, sig, NOW)) as { result: { account: LedgerRecord; backup: string; renamed_trades: number }; view: HoldingsView };
  assert.equal(acc.view.accounts[0]!.cash, 5000);
  const t1 = (await holdingsAct(ctx, { action: "trade_add", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10, account: "甲" } }, sig, NOW)) as { result: { trade: LedgerRecord }; view: HoldingsView };
  const before = ledgerList(ctx, "trade").trade!;
  const editBackups = () => listLedgerBackups(ctx.dataRoot, "ledger/持仓数据备份").length;
  const bkBefore = editBackups();
  await assert.rejects(holdingsAct(ctx, { action: "account_delete", name: "甲" }, sig, NOW), badRequest(/还有 1 笔交易/));
  assert.equal(ledgerList(ctx, "trade").trade!.length, before.length);
  assert.equal(ledgerList(ctx, "investment_account").investment_account!.length, 1);
  assert.equal(editBackups(), bkBefore, "拒绝时不备份");
  await assert.rejects(holdingsAct(ctx, { action: "account_delete", name: "甲", delete_trades: "yes" }, sig, NOW), badRequest(/true \/ false/));
  const del = (await holdingsAct(ctx, { action: "account_delete", name: "甲", delete_trades: true }, sig, NOW)) as DelResp;
  assert.deepEqual([del.result.removed_accounts, del.result.removed_trades], [1, 1]);
  assert.ok(del.result.backup.startsWith("ledger/持仓数据备份-"));
  const bk = getLedgerBackup(ctx.dataRoot, del.result.backup)!;
  assert.equal(bk.payload.trade!.length, before.length);
  assert.equal(bk.payload.investment_account!.length, 1);
  assert.equal(ledgerList(ctx, "investment_account").investment_account!.length, 0);
  assert.equal(ledgerList(ctx, "trade").trade!.length, 0);
  assert.deepEqual(del.view.accounts, []);

  // 虚拟账号:没有账号记录,只有流水,也能连带删
  const v = (await holdingsAct(ctx, { action: "trade_add", record: { symbol: "000001", type: "buy", date: "2025-01-02", shares: 10, price: 5, account: "乙" } }, sig, NOW)) as { result: { trade: LedgerRecord }; view: HoldingsView };
  assert.equal(v.view.accounts.find((a) => a.name === "乙")!.virtual, true);
  const dv = (await holdingsAct(ctx, { action: "account_delete", name: "乙", delete_trades: true }, sig, NOW)) as DelResp;
  assert.deepEqual([dv.result.removed_accounts, dv.result.removed_trades], [0, 1]);
  assert.deepEqual(dv.view.accounts, []);
  assert.equal(t1.result.trade.id !== undefined, true);
  await assert.rejects(holdingsAct(ctx, { action: "account_delete", name: "乙" }, sig, NOW), (e: unknown) => e instanceof ServiceError && e.code === "not_found");
}));

test("流水编辑:trade_update 保留 created_at/migrated_from/来源指纹并改账号生效;批量删除先备份、不存在计入 not_found", withRoot(async (ctx) => {
  const t1 = ledgerUpsert(ctx, {
    kind: "trade",
    record: {
      symbol: "600519", name: "贵州茅台", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 5, account: "甲",
      broker: "世纪证券", source_ref: "sjzq1:abc", fee_detail: "{\"commission\":1}", migrated_from: "position-old",
    },
  });
  const t2 = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000858", type: "buy", date: "2025-01-03", shares: 10, price: 100, account: "甲" } });
  const t3 = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "000001", type: "buy", date: "2025-01-04", shares: 10, price: 5, account: "乙" } });
  const upd = (await holdingsAct(ctx, {
    action: "trade_update", id: t1.id,
    record: { symbol: "600519", name: "贵州茅台", type: "buy", date: "2025-01-02", shares: 120, price: 11, fee: 6, account: "乙", note: "改过" },
  }, sig, NOW)) as { result: { trade: LedgerRecord; backup: string }; view: HoldingsView };
  assert.equal(upd.result.trade.id, t1.id);
  assert.equal(upd.result.trade.created_at, t1.created_at);
  assert.deepEqual([upd.result.trade.account, upd.result.trade.shares, upd.result.trade.price, upd.result.trade.note], ["乙", 120, 11, "改过"]);
  assert.deepEqual([upd.result.trade.broker, upd.result.trade.source_ref, upd.result.trade.fee_detail, upd.result.trade.migrated_from],
    ["世纪证券", "sjzq1:abc", "{\"commission\":1}", "position-old"]);
  assert.ok(upd.result.backup.startsWith("ledger/持仓数据备份-"));
  assert.deepEqual(upd.view.accounts.find((a) => a.name === "甲")!.holdings.map((h) => [h.symbol, h.shares]), [["000858", 10]]);
  assert.equal(upd.view.accounts.find((a) => a.name === "乙")!.holdings.find((h) => h.symbol === "600519")!.shares, 120);
  await assert.rejects(holdingsAct(ctx, { action: "trade_update", id: t1.id, record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1, foo: 1 } }, sig, NOW), badRequest(/不认识/));
  await assert.rejects(holdingsAct(ctx, { action: "trade_update", id: t1.id, record: { symbol: "600519", type: "buy", date: "2025-02-31", shares: 1, price: 1 } }, sig, NOW), badRequest(/写不进去/));
  await assert.rejects(holdingsAct(ctx, { action: "trade_update", id: "trade-nope", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 1, price: 1 } }, sig, NOW),
    (e: unknown) => e instanceof ServiceError && e.code === "not_found");

  const before = ledgerList(ctx, "trade").trade!;
  const del = (await holdingsAct(ctx, { action: "trade_delete_many", ids: [t1.id, t2.id, "trade-missing"] }, sig, NOW)) as {
    result: { removed: number; removed_ids: string[]; not_found: number; not_found_ids: string[]; backup: string }; view: HoldingsView;
  };
  assert.deepEqual([del.result.removed, del.result.not_found], [2, 1]);
  assert.deepEqual(del.result.removed_ids, [t1.id, t2.id]);
  assert.deepEqual(del.result.not_found_ids, ["trade-missing"]);
  assert.ok(del.result.backup.startsWith("ledger/持仓数据备份-"));
  const bk = getLedgerBackup(ctx.dataRoot, del.result.backup)!;
  assert.deepEqual(bk.payload.trade!.map((t) => t.id), before.map((t) => t.id));
  assert.deepEqual(ledgerList(ctx, "trade").trade!.map((t) => t.id), [t3.id]);
  assert.deepEqual(del.view.accounts.map((a) => a.name), ["乙"]);

  const single = (await holdingsAct(ctx, { action: "trade_delete", id: t3.id }, sig, NOW)) as { result: { removed: number; backup: string }; view: HoldingsView };
  assert.equal(single.result.removed, 1);
  assert.equal(ledgerList(ctx, "trade").trade!.length, 0);
  await assert.rejects(holdingsAct(ctx, { action: "trade_delete_many", ids: [] }, sig, NOW), badRequest(/1\.\.500/));
  await assert.rejects(holdingsAct(ctx, { action: "trade_delete_many", ids: Array.from({ length: 501 }, (_, i) => `x${i}`) }, sig, NOW), badRequest(/最多删除 500/));
}));

test("导入带账号与交割单推导:新建账号记录、只补空缺不覆盖已有、derive 与 account 校验", withRoot(async (ctx) => {
  type ImpResp = { imported: { backup: string; imported: number; ids: string[]; skipped_duplicates: number; account?: string }; view: HoldingsView };
  const rows = [
    { symbol: "600519", type: "buy", date: "2025-01-03", shares: 100, price: 10, fee: 5, broker: "世纪证券", source_ref: "sjzq1:aa" },
    { symbol: "600519", type: "sell", date: "2025-01-04", shares: 40, price: 12, fee: 3, broker: "世纪证券", source_ref: "sjzq1:ab" },
  ];
  const out = (await holdingsAct(ctx, {
    action: "import", account: "世纪账户", rows,
    derive: {
      broker: "世纪证券", cash_anchor_date: "2025-01-02", cash_anchor_amount: 5000,
      commission_rate: 0.0003, commission_min: 1, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002,
    },
  }, sig, NOW)) as ImpResp;
  assert.equal(out.imported.imported, 2);
  assert.equal(out.imported.account, "世纪账户");
  assert.equal(out.imported.backup, "ledger/持仓导入备份-2026-10-09");
  assert.ok(ledgerList(ctx, "trade").trade!.every((t) => t.account === "世纪账户"), "body.account 覆盖所有导入行");
  const acc = out.view.accounts.find((a) => a.name === "世纪账户")!;
  assert.equal(acc.virtual, false);
  assert.equal(acc.record_id !== null, true);
  assert.equal(acc.broker, "世纪证券");
  assert.deepEqual(acc.cash_anchor, { date: "2025-01-02", amount: 5000 });
  assert.equal(acc.initial_cash, null);
  assert.deepEqual(acc.fee_rates, { commission_rate: 0.0003, commission_min: 1, stamp_tax_rate: 0.0005, transfer_fee_rate: 0.00001, regulatory_rate: 0.00002 });
  assert.equal(acc.cash, 5000 - 1005 + 477, "锚定余额 + 买入 -1005 + 卖出 480-3");
  assert.deepEqual([acc.trade_count, acc.first_date, acc.last_date], [2, "2025-01-03", "2025-01-04"]);
  assert.equal(acc.holdings[0]!.shares, 60);
  const bk = getLedgerBackup(ctx.dataRoot, out.imported.backup)!;
  assert.deepEqual(bk.payload.investment_account, [], "导入前的投资账号快照");
  assert.deepEqual(bk.payload.trade, [], "导入前的流水快照");

  // 已有账号记录:只补未设置的字段,不覆盖 initial_cash / 费率 / 现金锚定 / 券商
  const old = ledgerUpsert(ctx, {
    kind: "investment_account",
    record: {
      name: "老账号", initial_cash: 8000, commission_rate: 0.00025, cash_anchor_date: "2025-01-01", cash_anchor_amount: 7000, broker: "旧券商",
    },
  });
  const rows2 = [{ symbol: "000001", type: "buy", date: "2025-02-02", shares: 100, price: 5, fee: 1, account: "老账号", source_ref: "sjzq1:ba" }];
  const imp2 = (await holdingsAct(ctx, {
    action: "import", rows: rows2, account: "老账号",
    derive: { broker: "新券商", cash_anchor_date: "2025-02-01", cash_anchor_amount: 9999, commission_rate: 0.0009, commission_min: 2, stamp_tax_rate: 0.001 },
  }, sig, NOW)) as ImpResp;
  assert.equal(imp2.imported.account, "老账号");
  const rec = ledgerList(ctx, "investment_account").investment_account!.find((r) => r.name === "老账号")!;
  assert.equal(rec.id, old.id);
  assert.deepEqual([rec.initial_cash, rec.commission_rate, rec.cash_anchor_date, rec.cash_anchor_amount, rec.broker],
    [8000, 0.00025, "2025-01-01", 7000, "旧券商"]);
  assert.deepEqual([rec.commission_min, rec.stamp_tax_rate, rec.transfer_fee_rate], [2, 0.001, undefined]);
  const oldView = imp2.view.accounts.find((a) => a.name === "老账号")!;
  assert.equal(oldView.cash, 7000 - 501, "现金锚定日 2025-01-01 之后的买入 -501");
  assert.equal(oldView.initial_cash, 8000);

  // 没传 body.account、但所有行同一个 account:也认领/创建账号记录,broker 取自表格行
  const rows3 = [{ symbol: "600000", type: "buy", date: "2025-03-03", shares: 10, price: 10, account: "统一账号", broker: "某券商", source_ref: "sjzq1:ca" }];
  const imp3 = (await holdingsAct(ctx, { action: "import", rows: rows3 }, sig, NOW)) as ImpResp;
  assert.equal(imp3.imported.account, "统一账号");
  const uni = ledgerList(ctx, "investment_account").investment_account!.find((r) => r.name === "统一账号")!;
  assert.equal(uni.broker, "某券商");
  assert.equal(imp3.view.accounts.find((a) => a.name === "统一账号")!.virtual, false);

  // 非法参数:不写任何东西
  const beforeTrades = ledgerList(ctx, "trade").trade!.length;
  const beforeBackups = importBackups(ctx).length;
  await assert.rejects(holdingsAct(ctx, { action: "import", account: "  ", rows: [{ ...rows3[0], source_ref: "sjzq1:cb" }] }, sig, NOW), badRequest(/account 不能为空/));
  await assert.rejects(holdingsAct(ctx, { action: "import", account: "坏", rows: [{ ...rows3[0], source_ref: "sjzq1:cc" }], derive: { commission_rate: 2 } }, sig, NOW), badRequest(/不能大于 1/));
  await assert.rejects(holdingsAct(ctx, { action: "import", account: "坏", rows: [{ ...rows3[0], source_ref: "sjzq1:cd" }], derive: { nope: 1 } }, sig, NOW), badRequest(/不认识的字段/));
  assert.equal(ledgerList(ctx, "trade").trade!.length, beforeTrades);
  assert.equal(importBackups(ctx).length, beforeBackups);
}));
