import assert from "node:assert/strict";
import test from "node:test";
import { deriveAccountFromBrokerStatement, derivePayload } from "../src/verticals/finance/lib/accountDerive.ts";
import { accountLabel, parsePercentToRate, rateToPercentText, rateToWanText } from "../src/verticals/finance/lib/accountSummary.ts";
import type { BrokerStatementResult, BrokerStatementRow, BrokerFeeDetail } from "../src/verticals/finance/lib/brokerStatement.ts";

const fee = (p: Partial<BrokerFeeDetail> = {}): BrokerFeeDetail => ({ commission: 0, regulatory: 0, stamp: 0, transfer: 0, settlement: 0, surcharge: 0, ...p });
function row(i: number, p: Partial<BrokerStatementRow> = {}): BrokerStatementRow {
  return {
    index: i, line: i + 1, file: "a.xls", file_index: i, business: "证券买入", action: "buy", skip_kind: null, status: "importable",
    date: "2026-03-04", date_ok: true, symbol: "000001", name: "合成甲", price: 10, price_raw: "10.000", shares: 100, amount: 1000,
    clearing_amount: -1005, remain_amount: 9000, clearing_expected: -1005, fee: 5, fee_detail: fee({ commission: 5 }), fee_mismatch: false,
    deal_no: "", source_ref: "r", duplicate: null, duplicate_of: null, merged_from: [], merged_into: null, reason: null, skip_reason: null,
    record: { symbol: "000001", type: "buy", date: "2026-03-04", shares: 100, price: 10, fee: 5, account: "世纪证券", broker: "世纪证券", source_ref: "r", fee_detail: "{}" },
    raw: { date: "20260304", business: "证券买入", symbol: "000001", name: "合成甲", price: "10.000", shares: "100", amount: "1000", clearing_amount: "-1005", deal_no: "" },
    ...p,
  };
}
const result = (rows: BrokerStatementRow[]): BrokerStatementResult => ({
  ok: true, error: null, rows, records: rows.flatMap((r) => (r.record ? [r.record] : [])),
  summary: { total: rows.length, importable: 0, duplicate: 0, skipped: 0, pending: 0, unknown: 0, problem: 0, invalid: 0, merged: 0, fee_mismatch: 0, dividend_merged: 0, header_rows: 0, blank_rows: 0 },
  files: [],
});

test("账号推导:现金基准取日期最晚的剩余金额(含跳过行),费率按成交金额加权", () => {
  const rows = [
    row(0, { date: "2026-03-04", remain_amount: 9000, amount: 1000, fee_detail: fee({ commission: 5, regulatory: 0.2 }), record: { ...row(0).record!, fee_detail: "{}" } }),
    row(1, { date: "2026-03-05", action: "sell", business: "证券卖出", amount: 4100, remain_amount: 13000.24, fee_detail: fee({ commission: 5, regulatory: 0.2, stamp: 2.05, transfer: 0.01 }), record: { symbol: "600123", type: "sell", date: "2026-03-05", shares: 200, price: 20.5, fee: 7.26, account: "世纪证券", broker: "世纪证券", source_ref: "r2", fee_detail: "{}" } }),
    // 银证转账没有 record,但剩余金额是最新的,必须作为现金基准
    row(2, { date: "2026-03-06", business: "银证转账", action: "skip", skip_kind: "transfer", status: "skipped", remain_amount: 23000.24, fee: null, fee_detail: null, record: null }),
    // 坏日期行不能当基准
    row(3, { date: "坏日期", date_ok: false, remain_amount: 99999, record: null }),
  ];
  const d = deriveAccountFromBrokerStatement(result(rows));
  assert.equal(d.broker, "世纪证券");
  assert.deepEqual(d.cash_anchor, { date: "2026-03-06", amount: 23000.24 });
  assert.equal(d.trade_count, 2);
  assert.equal(d.last_trade_date, "2026-03-05");
  assert.equal(d.fee_rates.commission_rate, Math.round((10 / 5100) * 1e8) / 1e8);
  assert.equal(d.fee_rates.commission_min, 5);
  assert.equal(d.fee_rates.stamp_tax_rate, Math.round((2.05 / 4100) * 1e8) / 1e8);
  assert.equal(d.fee_rates.transfer_fee_rate, Math.round((0.01 / 5100) * 1e8) / 1e8);
  assert.equal(d.fee_rates.regulatory_rate, Math.round((0.4 / 5100) * 1e8) / 1e8);
});

test("账号推导:没有剩余金额、没有卖出行或费用全是 0 时不猜", () => {
  const d = deriveAccountFromBrokerStatement(result([
    row(0, { remain_amount: null, fee_detail: fee(), fee: 0 }),
  ]));
  assert.equal(d.cash_anchor, null);
  assert.deepEqual(d.fee_rates, { commission_rate: null, commission_min: null, stamp_tax_rate: null, transfer_fee_rate: null, regulatory_rate: null });
  assert.equal(d.trade_count, 1);
  assert.deepEqual(deriveAccountFromBrokerStatement(result([])).cash_anchor, null);
});

test("账号推导 → 后端 derive 字段:只带非 null 的费率与成对的现金锚定", () => {
  const full = deriveAccountFromBrokerStatement(result([
    row(0, { date: "2026-03-04", remain_amount: 9000, amount: 1000, fee_detail: fee({ commission: 5, regulatory: 0.2 }) }),
    row(1, {
      date: "2026-03-05", action: "sell", business: "证券卖出", amount: 4100, remain_amount: 13000.24,
      fee_detail: fee({ commission: 5, regulatory: 0.2, stamp: 2.05, transfer: 0.01 }),
      record: { symbol: "600123", type: "sell", date: "2026-03-05", shares: 200, price: 20.5, fee: 7.26, account: "世纪证券", broker: "世纪证券", source_ref: "r2", fee_detail: "{}" },
    }),
  ]));
  const payload = derivePayload(full);
  assert.equal(payload.broker, "世纪证券");
  assert.equal(payload.cash_anchor_date, "2026-03-05");
  assert.equal(payload.cash_anchor_amount, 13000.24);
  assert.equal(payload.commission_rate, Math.round((10 / 5100) * 1e8) / 1e8);
  assert.equal(payload.commission_min, 5);
  assert.equal(payload.stamp_tax_rate, Math.round((2.05 / 4100) * 1e8) / 1e8);
  assert.equal(payload.transfer_fee_rate, Math.round((0.01 / 5100) * 1e8) / 1e8);
  assert.equal(payload.regulatory_rate, Math.round((0.4 / 5100) * 1e8) / 1e8);
  assert.deepEqual(Object.keys(payload).sort(), [
    "broker", "cash_anchor_amount", "cash_anchor_date", "commission_min", "commission_rate", "regulatory_rate", "stamp_tax_rate", "transfer_fee_rate",
  ]);

  const none = derivePayload(deriveAccountFromBrokerStatement(result([
    row(0, { remain_amount: null, fee_detail: fee(), fee: 0 }),
  ])));
  assert.deepEqual(none, { broker: "世纪证券" }, "推导不出的字段不带,不传 0 冒充");
  assert.deepEqual(derivePayload(deriveAccountFromBrokerStatement(result([]))), { broker: "世纪证券" });
});

test("费率百分比换算与账号名:0.00025 ↔ 0.025,万2.5;空 → null/空串;非法 → NaN", () => {
  assert.equal(rateToPercentText(0.00025), "0.025");
  assert.equal(rateToPercentText(0.0005), "0.05");
  assert.equal(rateToPercentText(0.00001), "0.001");
  assert.equal(rateToPercentText(0.00002), "0.002");
  assert.equal(rateToPercentText(0), "0");
  assert.equal(rateToPercentText(1), "100");
  assert.equal(rateToPercentText(null), "");
  assert.equal(rateToPercentText(undefined), "");
  assert.equal(rateToPercentText(NaN), "");

  assert.equal(parsePercentToRate("0.025"), 0.00025);
  assert.equal(parsePercentToRate(" 0.05 "), 0.0005);
  assert.equal(parsePercentToRate("0.001"), 0.00001);
  assert.equal(parsePercentToRate("0"), 0);
  assert.equal(parsePercentToRate("100"), 1);
  assert.equal(parsePercentToRate(""), null);
  assert.equal(parsePercentToRate("   "), null);
  assert.ok(Number.isNaN(parsePercentToRate("abc")));
  assert.ok(Number.isNaN(parsePercentToRate("1e999")));
  assert.equal(parsePercentToRate(rateToPercentText(0.00025)), 0.00025, "往返一致");

  assert.equal(rateToWanText(0.00025), "万2.5");
  assert.equal(rateToWanText(0.0003), "万3");
  assert.equal(rateToWanText(null), "");
  assert.equal(accountLabel(""), "默认账户");
  assert.equal(accountLabel("   "), "默认账户");
  assert.equal(accountLabel(" 华泰 "), "华泰");
});
