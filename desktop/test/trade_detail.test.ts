// 交易记录详情页:纯展示组件 SSR 渲染断言(字段/费用明细/关联笔记/隐私模式/状态) + 纯函数。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import {
  fmtMoney, fmtPrice, fmtRatio, fmtShares, noteMatchesTrade, notesForTrade, parseFeeDetail,
} from "../src/verticals/finance/tradeDetail/helpers.ts";

const noop = () => {};

const BROKER_BUY = {
  id: "t1", symbol: "600519", name: "贵州茅台", type: "buy", date: "2026-12-30",
  shares: 100, price: 1500.5, fee: 5.3, amount: null, ratio: null,
  account: "华泰证券 123456", broker: "世纪证券", source_ref: "sjzq1:abcdef1234567890",
  fee_detail: JSON.stringify({ commission: 5, regulatory: 0.2, stamp: 0, transfer: 0.1, settlement: 0, surcharge: 0 }),
  note: "成本 1500.5，计划内买入", migrated_from: "pos-001",
  created_at: "2026-12-30T10:00:00Z", updated_at: "2026-12-30T11:00:00Z",
};

const MANUAL_DIVIDEND = {
  id: "t2", symbol: "00700.HK", name: "腾讯控股", type: "dividend", date: "2026-12-20",
  amount: 320.5, note: "成本 320.5，核对后记录",
};

const SPLIT = { id: "t3", symbol: "AAPL", name: "苹果", type: "split", date: "2026-12-01", ratio: 1.5 };
const OPENING = {
  id: "t4", symbol: "600519", name: "贵州茅台", type: "opening", date: "2028-01-01",
  shares: 200, price: -3.5,
};

const NOTES = [
  { id: "n1", kind: "复盘", title: "买入复盘", content: "", ts: Date.UTC(2026, 11, 30), refs: [{ type: "trade", trade_id: "t1" }] },
  { id: "n2", kind: "复盘", title: "用 id 键引用", content: "", ts: Date.UTC(2026, 11, 29), review_date: "2026-12-29", refs: [{ type: "trade", id: "t1" }] },
  { id: "n3", kind: "复盘", title: "别的交易", content: "", ts: Date.UTC(2026, 11, 28), refs: [{ type: "trade", trade_id: "t2" }] },
  { id: "n4", kind: "复盘", title: "股票引用", content: "", ts: Date.UTC(2026, 11, 28), refs: [{ type: "stock", symbol: "600519" }] },
];

const RELATED_NOTES = NOTES.slice(0, 2);

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    trade: BROKER_BUY,
    notes: RELATED_NOTES,
    hide: false,
    loading: false,
    error: null,
    id: "t1",
    onBack: noop,
    onRetry: noop,
    ...overrides,
  };
}

async function withView(fn: (render: (props: Record<string, unknown>) => Promise<{ html: string; text: string }>) => Promise<void>) {
  await withRenderer(async (r) => {
    const { MemoryRouter } = await r.load("react-router-dom");
    const mod = await r.load("/src/verticals/finance/tradeDetail/TradeDetailView.tsx");
    const render = async (props: Record<string, unknown>) => {
      const html = r.html(() => createElement(MemoryRouter, null, createElement(mod.TradeDetailView, props)), {});
      return { html, text: textOf(html) };
    };
    await fn(render);
  });
}

test("交易详情:头部来源徽标/类型/个股链接、买卖字段、费用明细表、备注与关联链接", async () => {
  await withView(async (render) => {
    const { html, text } = await render(baseProps());

    // 头部
    for (const s of ["返回", "交易记录详情", "交割单", "买入", "贵州茅台", "600519"]) {
      assert.ok(text.includes(s), `头部应出现「${s}」`);
    }
    assert.match(html, /title="世纪证券 交割单"/);
    assert.match(html, /href="\/stock\/600519"/);

    // 买卖字段与来源/迁移信息
    for (const s of [
      "日期", "2026-12-30", "类型", "账号", "华泰证券 123456",
      "数量（股）", "100", "成交价", "1,500.5", "费用", "5.3",
      "来源", "世纪证券 交割单", "券商", "世纪证券", "来源编号", "sjzq1:abcdef1234567890",
      "迁移自旧持仓记录", "pos-001", "备注", "成本 1500.5，计划内买入",
    ]) {
      assert.ok(text.includes(s), `详情应出现「${s}」`);
    }

    // 费用明细 JSON 解析成表格
    for (const s of ["费用明细", "项目", "金额", "佣金", "交易规费", "印花税", "过户费", "结算费", "附加费"]) {
      assert.ok(text.includes(s), `费用明细应出现「${s}」`);
    }
    assert.match(text, /佣金\s+5\b/);
    assert.match(text, /交易规费\s+0\.2\b/);
    assert.match(text, /过户费\s+0\.1\b/);

    // 关联笔记(只显示传入的两条)
    for (const s of ["关联复盘笔记", "共 2 条", "买入复盘", "2026-12-30", "用 id 键引用", "2026-12-29"]) {
      assert.ok(text.includes(s), `笔记应出现「${s}」`);
    }
    assert.match(html, /href="\/review-notes\?note=n1"/);
    assert.match(html, /href="\/review-notes\?note=n2"/);
    assert.match(html, /href="\/review-notes\?new=1&amp;trade=t1"/);
    assert.match(text, /写笔记引用这笔交易/);

    // 其他链接与统计口径说明
    assert.match(html, /href="\/journal"/);
    assert.match(html, /href="\/portfolio"/);
    for (const s of ["查看交易记录", "去持仓看全部流水", "ETF", "不在交易日志统计内"]) {
      assert.ok(text.includes(s), `链接区应出现「${s}」`);
    }
  });
});

test("交易详情:分红/送转/期初持仓/自行上传与费用原文容错", async () => {
  await withView(async (render) => {
    const div = await render(baseProps({ trade: MANUAL_DIVIDEND, notes: [], id: "t2" }));
    for (const s of ["自行上传", "现金分红", "腾讯控股", "00700.HK", "到账金额", "320.5"]) {
      assert.ok(div.text.includes(s), `分红应出现「${s}」`);
    }
    assert.match(div.html, /title="自行上传\/记录"/);
    assert.match(div.html, /href="\/stock\/00700\.HK"/);
    assert.match(div.text, /还没有复盘笔记引用这笔交易/);
    assert.match(div.html, /href="\/review-notes\?new=1&amp;trade=t2"/);

    const split = await render(baseProps({ trade: SPLIT, notes: [], id: "t3" }));
    for (const s of ["送转/拆股", "送转比例", "1.5", "苹果", "AAPL"]) {
      assert.ok(split.text.includes(s), `送转应出现「${s}」`);
    }
    assert.match(split.html, /href="\/stock\/AAPL"/);

    const opening = await render(baseProps({ trade: OPENING, notes: [], id: "t4" }));
    for (const s of ["期初持仓", "数量（股）", "200", "每股成本", "-3.5"]) {
      assert.ok(opening.text.includes(s), `期初持仓应出现「${s}」`);
    }

    // fee_detail 不是 JSON:原文显示,不崩
    const rawFee = { ...MANUAL_DIVIDEND, fee_detail: "佣金 5 元；印花税 0.2 元" };
    const bad = await render(baseProps({ trade: rawFee, notes: [], id: "t2" }));
    assert.match(bad.text, /佣金 5 元/);
    assert.match(bad.text, /印花税 0\.2 元/);
    assert.doesNotMatch(bad.text, /NaN|undefined/);

    // 隐藏模式:解析失败的原文也不把数字露出来
    const hiddenBad = await render(baseProps({ trade: rawFee, notes: [], id: "t2", hide: true }));
    assert.doesNotMatch(hiddenBad.text, /佣金 5 元|印花税 0\.2 元/);
    assert.match(hiddenBad.text, /••••/);
  });
});

test("交易详情:隐私模式遮住账号/数量/价格/费用/金额/费用明细/备注里的金额", async () => {
  await withView(async (render) => {
    const { html, text } = await render(baseProps({ hide: true }));
    assert.match(text, /••••/);
    assert.equal(html.includes("华泰证券 123456"), false, "账号在隐私模式下遮罩");
    for (const hidden of ["1,500.5", "5.3", "成本 1500.5"]) {
      assert.equal(text.includes(hidden), false, `隐私模式不应显示「${hidden}」`);
    }
    assert.match(text, /成本 ••••/);
    assert.match(text, /数量（股）\s+••••/);
    assert.match(text, /成交价\s+••••/);
    assert.match(text, /费用\s+••••/);
    assert.match(text, /佣金\s+••••/);
    assert.match(text, /交易规费\s+••••/);
    assert.match(text, /印花税\s+••••/);
    // 来源编号、类型、来源徽标、日期等非金额字段照常显示
    for (const visible of ["sjzq1:abcdef1234567890", "2026-12-30", "交割单", "世纪证券 交割单", "贵州茅台"]) {
      assert.ok(text.includes(visible), `隐私模式仍应显示「${visible}」`);
    }

    const div = await render(baseProps({ trade: MANUAL_DIVIDEND, notes: [], id: "t2", hide: true }));
    assert.equal(div.text.includes("320.5"), false, "分红到账金额要遮");
    assert.match(div.text, /到账金额\s+••••/);
  });
});

test("交易详情:加载中 / 加载失败 / 不存在 / 缺编号都有明确状态与重试/返回", async () => {
  await withView(async (render) => {
    const loading = await render(baseProps({ trade: null, notes: [], loading: true }));
    for (const s of ["返回", "交易记录详情", "交易记录加载中…"]) assert.ok(loading.text.includes(s), s);

    const failed = await render(baseProps({ trade: null, notes: [], error: "本机台账读不了" }));
    for (const s of ["交易记录详情", "交易记录没取到", "本机台账读不了", "重试"]) assert.ok(failed.text.includes(s), s);

    const missing = await render(baseProps({ trade: null, notes: [], id: "missing-id" }));
    for (const s of ["交易记录详情", "没有找到这笔交易记录", "missing-id", "查看交易记录", "去持仓看全部流水"]) {
      assert.ok(missing.text.includes(s), s);
    }
    assert.match(missing.html, /href="\/journal"/);
    assert.match(missing.html, /href="\/portfolio"/);

    const noId = await render(baseProps({ trade: null, notes: [], id: "" }));
    assert.match(noId.text, /地址里缺少交易记录编号/);

    // 已有缓存但刷新失败:显示缓存内容并给出警告 + 重试
    const stale = await render(baseProps({ trade: BROKER_BUY, error: "刷新超时" }));
    for (const s of ["刷新交易记录失败", "刷新超时", "贵州茅台", "重试"]) {
      assert.ok(stale.text.includes(s), s);
    }
  });
});

test("交易详情纯函数:笔记引用两种键、费用明细解析与数字格式", () => {
  assert.equal(noteMatchesTrade(NOTES[0], "t1"), true);
  assert.equal(noteMatchesTrade(NOTES[1], "t1"), true);
  assert.equal(noteMatchesTrade(NOTES[2], "t1"), false);
  assert.equal(noteMatchesTrade(NOTES[3], "t1"), false);
  assert.equal(noteMatchesTrade(null, "t1"), false);
  assert.deepEqual(notesForTrade(NOTES as any, "t1").map((n) => n.id), ["n1", "n2"]);
  assert.deepEqual(notesForTrade(NOTES as any, ""), []);

  const fee = parseFeeDetail(BROKER_BUY.fee_detail);
  assert.equal(fee.parsed, true);
  assert.deepEqual(fee.rows.map((r) => r.label), ["佣金", "交易规费", "印花税", "过户费", "结算费", "附加费"]);
  assert.deepEqual(fee.rows.map((r) => r.value), ["5", "0.2", "0", "0.1", "0", "0"]);

  const custom = parseFeeDetail(JSON.stringify({ commission: 3, other_fee: 1.5 }));
  assert.equal(custom.parsed, true);
  assert.deepEqual(custom.rows.map((r) => r.label), ["佣金", "other_fee"]);
  assert.equal(parseFeeDetail("not json").parsed, false);
  assert.equal(parseFeeDetail("not json").raw, "not json");
  assert.equal(parseFeeDetail("").parsed, false);
  assert.equal(parseFeeDetail("[]").parsed, false);
  assert.equal(parseFeeDetail("{}").parsed, false);

  assert.equal(fmtMoney(5), "5");
  assert.equal(fmtMoney(null), "—");
  assert.equal(fmtPrice(1500.5), "1,500.5");
  assert.equal(fmtShares(100), "100");
  assert.equal(fmtRatio(1.5), "1.5");
});
