/**
 * 复盘笔记里「交易引用」的纯格式化工具（SSR 可测；不碰 DOM / 网络）。
 *
 * - `tradeRefSentence` 把一笔交易写成优雅的成交句：以 18.62 元买入 1,000 股；
 * - 隐私模式下只遮价格 / 股数 / 金额（`••••`），日期、方向、股票名 / 代码不遮；
 * - 缺字段不伪造 0：缺就省略或写「未记录」；
 * - 送转比例不是金额（与持仓页同一口径），隐私模式下不遮。
 */
import { tradeTypeLabel, type TradeRecord } from "../lib/ledgerTrade.ts";
import { MASK } from "../lib/privacy.ts";

const finiteNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

function formatNumber(value: unknown, maximumFractionDigits: number): string | null {
  const n = finiteNumber(value);
  if (n === null) return null;
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits }).format(n);
}

/** 股数 / 数量：zh-CN 千分位，最多 2 位小数（1000 → 1,000） */
export function formatTradeShares(value: unknown): string | null {
  return formatNumber(value, 2);
}

/** 价格：最多 3 位小数（18.62、168.5） */
export function formatTradePrice(value: unknown): string | null {
  return formatNumber(value, 3);
}

/** 金额：最多 2 位小数 */
export function formatTradeAmount(value: unknown): string | null {
  return formatNumber(value, 2);
}

/** 送转比例：最多 4 位小数 */
export function formatTradeRatio(value: unknown): string | null {
  return formatNumber(value, 4);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export type TradeRefTone = "buy" | "sell" | "neutral";

/** 方向语气：A 股买方红（danger）、卖方绿（success），其余中性 */
export function tradeRefTone(type: unknown): TradeRefTone {
  const raw = text(type);
  if (raw === "buy") return "buy";
  if (raw === "sell") return "sell";
  return "neutral";
}

/** 私有值：有数才显示，hide 时遮成 ••••；没填返回 null（不伪造 0） */
function privateValue(value: unknown, maximumFractionDigits: number, hide: boolean): string | null {
  const formatted = formatNumber(value, maximumFractionDigits);
  if (formatted === null) return null;
  return hide ? MASK : formatted;
}

/** 一笔交易的成交句（阅读页 / 编辑页 / 卡片 / 列表 tooltip 共用） */
export function tradeRefSentence(trade: TradeRecord | null | undefined, hide = false): string {
  if (!trade || typeof trade !== "object") return "交易记录";
  const type = text(trade.type);

  if (type === "buy" || type === "sell") {
    const action = tradeTypeLabel(type);
    const shares = privateValue(trade.shares, 2, hide);
    const price = privateValue(trade.price, 3, hide);
    if (price !== null && shares !== null) return `以 ${price} 元${action} ${shares} 股`;
    if (price !== null) return `以 ${price} 元${action}`;
    if (shares !== null) return `${action} ${shares} 股`;
    return `${action} · 成交明细未记录`;
  }

  if (type === "dividend") {
    const amount = privateValue(trade.amount, 2, hide);
    return amount !== null ? `现金分红到账 ${amount} 元` : "现金分红到账 · 金额未记录";
  }

  if (type === "split") {
    const ratio = formatTradeRatio(trade.ratio);
    return ratio !== null ? `每 1 股变为 ${ratio} 股` : "送转/拆股 · 比例未记录";
  }

  if (type === "opening") {
    const shares = privateValue(trade.shares, 2, hide);
    const price = privateValue(trade.price, 3, hide);
    if (shares !== null && price !== null) return `期初持仓 ${shares} 股 · 成本 ${price} 元`;
    if (shares !== null) return `期初持仓 ${shares} 股 · 成本未记录`;
    if (price !== null) return `期初持仓 · 成本 ${price} 元`;
    return "期初持仓 · 数量与成本未记录";
  }

  // 不认识的类型：保留原始类型名，有数就逐项列出，保持可读
  const label = tradeTypeLabel(type) || "交易记录";
  const shares = privateValue(trade.shares, 2, hide);
  const price = privateValue(trade.price, 3, hide);
  const amount = privateValue(trade.amount, 2, hide);
  const extras: string[] = [];
  if (shares !== null) extras.push(`${shares} 股`);
  if (price !== null) extras.push(`${price} 元`);
  if (amount !== null) extras.push(`金额 ${amount} 元`);
  return extras.length ? `${label} · ${extras.join(" · ")}` : label;
}

export interface TradeRefParts {
  /** 原始类型（buy / sell / dividend / split / opening / 未知） */
  action: string;
  actionLabel: string;
  tone: TradeRefTone;
  /** 股票名优先，缺失回退代码 */
  stockLabel: string;
  symbol: string;
  dateText: string;
  sentence: string;
}

/** 结构化展示字段（徽标、股票、日期、成交句），便于组件和测试复用 */
export function tradeRefParts(trade: TradeRecord | null | undefined, hide = false): TradeRefParts {
  const safe = trade && typeof trade === "object" ? trade : ({} as Partial<TradeRecord>);
  const action = text(safe.type);
  const symbol = text(safe.symbol);
  const name = text(safe.name);
  return {
    action,
    actionLabel: tradeTypeLabel(action) || "交易记录",
    tone: tradeRefTone(action),
    stockLabel: name || symbol || "未知股票",
    symbol,
    dateText: text(safe.date),
    sentence: tradeRefSentence(trade, hide),
  };
}

/**
 * 列表行 hover / aria 用的紧凑摘要：
 * 买卖 `买入 紫金矿业 1,000 股 @ 18.62`，其他类型 `贵州茅台 · 现金分红到账 320 元`。
 */
export function tradeRefHoverSummary(trade: TradeRecord | null | undefined, hide = false): string {
  if (!trade || typeof trade !== "object") return "交易记录";
  const parts = tradeRefParts(trade, hide);
  const type = parts.action;
  if (type === "buy" || type === "sell") {
    const shares = privateValue(trade.shares, 2, hide);
    const price = privateValue(trade.price, 3, hide);
    const bits = [parts.actionLabel, parts.stockLabel];
    if (shares !== null) bits.push(`${shares} 股`);
    if (price !== null) bits.push(`@ ${price}`);
    return bits.join(" ");
  }
  return `${parts.stockLabel} · ${parts.sentence}`;
}
