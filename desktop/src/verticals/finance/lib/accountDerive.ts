/**
 * 从世纪证券交割单推导投资账号的初始设置(纯本地、纯函数:不联网、不调 AI)。
 *
 * - 现金基准:取「剩余金额」列里日期最晚的一行(含银证转账等跳过行),记为 cash_anchor_date/amount;
 *   账号余额 = 该基准 + 基准日之后流水的现金变动。
 * - 费率:用可导入的买卖行按成交金额加权求平均;分母为 0 或费用全为 0 时不猜,返回 null。
 * - 推导值只作为账号「未设置」时的默认填充,不覆盖用户已经手动填过的数。
 */
import { BROKER_NAME, type BrokerStatementResult } from "./brokerStatement.ts";

export interface DerivedCashAnchor { date: string; amount: number }
export interface DerivedFeeRates {
  commission_rate: number | null;
  commission_min: number | null;
  stamp_tax_rate: number | null;
  transfer_fee_rate: number | null;
  regulatory_rate: number | null;
}
export interface BrokerAccountDerivation {
  broker: string;
  cash_anchor: DerivedCashAnchor | null;
  fee_rates: DerivedFeeRates;
  trade_count: number;
  last_trade_date: string | null;
  totals: {
    buy_amount: number;
    sell_amount: number;
    commission: number;
    regulatory: number;
    stamp: number;
    transfer: number;
    settlement: number;
    surcharge: number;
  };
}

const roundRate = (v: number): number | null => {
  if (!Number.isFinite(v) || v < 0) return null;
  const r = Math.round(v * 1e8) / 1e8;
  return Number.isFinite(r) ? r : null;
};

/** 交割单解析结果 → 账号推导值;无有效数据时对应字段为 null,不编造 */
export function deriveAccountFromBrokerStatement(result: BrokerStatementResult): BrokerAccountDerivation {
  const rows = result.rows;
  // 现金基准:所有带有效日期和剩余金额的行里日期最晚的一行(同日按原始行顺序靠后)
  let anchorRow: (typeof rows)[number] | null = null;
  for (const row of rows) {
    if (!row.date_ok || row.remain_amount === null || !Number.isFinite(row.remain_amount)) continue;
    if (!anchorRow || row.date > anchorRow.date || (row.date === anchorRow.date && row.index > anchorRow.index)) anchorRow = row;
  }
  const cash_anchor = anchorRow ? { date: anchorRow.date, amount: anchorRow.remain_amount! } : null;

  let buyAmount = 0, sellAmount = 0;
  let commission = 0, regulatory = 0, stamp = 0, transfer = 0, settlement = 0, surcharge = 0;
  let commissionMin: number | null = null;
  let lastDate: string | null = null;
  let tradeCount = 0;
  for (const row of rows) {
    if (!row.record || !row.fee_detail || row.amount === null || row.amount <= 0) continue;
    const rec = row.record;
    tradeCount++;
    if (!lastDate || rec.date > lastDate) lastDate = rec.date;
    if (rec.type === "buy") buyAmount += row.amount;
    else if (rec.type === "sell") sellAmount += row.amount;
    else continue;
    const d = row.fee_detail;
    commission += d.commission; regulatory += d.regulatory; stamp += d.stamp;
    transfer += d.transfer; settlement += d.settlement; surcharge += d.surcharge;
    if (d.commission > 0 && (commissionMin === null || d.commission < commissionMin)) commissionMin = d.commission;
  }
  const totalAmount = buyAmount + sellAmount;
  const rateOf = (fee: number, base: number) => (base > 0 && fee > 0 ? roundRate(fee / base) : null);
  return {
    broker: BROKER_NAME,
    cash_anchor,
    fee_rates: {
      commission_rate: rateOf(commission, totalAmount),
      commission_min: commissionMin === null ? null : Math.round(commissionMin * 100) / 100,
      stamp_tax_rate: rateOf(stamp, sellAmount),
      transfer_fee_rate: rateOf(transfer, totalAmount),
      regulatory_rate: rateOf(regulatory, totalAmount),
    },
    trade_count: tradeCount,
    last_trade_date: lastDate,
    totals: { buy_amount: buyAmount, sell_amount: sellAmount, commission, regulatory, stamp, transfer, settlement, surcharge },
  };
}

/** 传给后端 import 动作的 derive 字段(白名单:broker、成对的现金锚定、非 null 的费率) */
export type DerivePayload = Record<string, unknown> & {
  broker?: string;
  cash_anchor_date?: string;
  cash_anchor_amount?: number;
  commission_rate?: number;
  commission_min?: number;
  stamp_tax_rate?: number;
  transfer_fee_rate?: number;
  regulatory_rate?: number;
};

/**
 * 推导结果 → 后端 derive 字段:只放非 null 的项,anchor 日期/金额必须成对。
 * 后端只用它补账号**未设置**的字段,不覆盖已有设置。
 */
export function derivePayload(d: BrokerAccountDerivation): DerivePayload {
  const out: DerivePayload = {};
  if (d.broker) out.broker = d.broker;
  if (d.cash_anchor && d.cash_anchor.date && Number.isFinite(d.cash_anchor.amount)) {
    out.cash_anchor_date = d.cash_anchor.date;
    out.cash_anchor_amount = d.cash_anchor.amount;
  }
  const rates = d.fee_rates;
  const keys = ["commission_rate", "commission_min", "stamp_tax_rate", "transfer_fee_rate", "regulatory_rate"] as const;
  for (const k of keys) {
    const v = rates[k];
    if (v !== null && v !== undefined && Number.isFinite(v)) out[k] = v;
  }
  return out;
}
