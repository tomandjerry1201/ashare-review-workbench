/**
 * 投资账号的展示 / 聚合纯函数(不取数、不写台账):
 * - 账号名、费率百分比换算、佣金「万X」文案;
 * - 单个账号的持仓市值 / 当日盈亏 / 总资产(复用首页 homeHoldings / homeTotals 的当日口径);
 * - 全部账号合计(总资产只在每个账号都已知时相加,现金合计只在每个账号都已知时相加,不把未知当 0);
 * - 账号管理表单 ↔ 后端 account_save 请求体、删除确认文案。
 */
import { homeHoldings, homeTotals, type HomeHolding, type HomeTotal } from "./homeDashboard.ts";
import {
  accountLabel, cnyTotal, DEFAULT_ACCOUNT, isRealDay,
  type AccountFeeRates, type AccountView, type CnyTotal, type FxRates, type HoldingRow, type Trade,
} from "./holdings.ts";
import { currencyOfSymbol, marketOfSymbol, normalizeMarketSymbol, type CurrencyCode, type MarketCode } from "./marketSymbol.ts";
import type { AccountSummary, ClosedHolding, Holding, Quote } from "./api.ts";

export { accountLabel, DEFAULT_ACCOUNT };

const round2 = (v: number) => Math.round(v * 100) / 100;

/** 费率(小数) → 表单里的百分数文本:0.00025 ↔ "0.025";空/非数 → "" */
export function rateToPercentText(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "";
  const pct = Number((rate * 100).toPrecision(12));
  return Number.isFinite(pct) ? String(pct) : "";
}

/** 表单里的百分数文本 → 费率(小数):空 → null;非法 → NaN(由调用方报错);范围在调用方检查 */
export function parsePercentToRate(text: string): number | null {
  const t = text.trim();
  if (t === "") return null;
  const n = Number(t);
  if (!Number.isFinite(n)) return NaN;
  const rate = Number((n / 100).toPrecision(12));
  return Number.isFinite(rate) ? rate : NaN;
}

/** 佣金费率文案里的「万X」:0.00025 → "万2.5";空/非数 → "" */
export function rateToWanText(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "";
  const wan = Number((rate * 10000).toPrecision(12));
  return Number.isFinite(wan) ? `万${wan}` : "";
}

export function hasFeeRates(rates: AccountFeeRates | null | undefined): boolean {
  if (!rates) return false;
  return rates.commission_rate !== null || rates.commission_min !== null || rates.stamp_tax_rate !== null
    || rates.transfer_fee_rate !== null || rates.regulatory_rate !== null;
}

export function marketOfCurrency(currency: CurrencyCode): MarketCode {
  return currency === "CNY" ? "CN" : currency === "HKD" ? "HK" : "US";
}

/** 后端 HoldingRow(带行情) → 页面用的 Holding(与 api.assemble 顶层同一口径) */
export function mapHoldingRows(rows: readonly HoldingRow[], quotes: Record<string, Quote>): Holding[] {
  return rows.flatMap((h) => {
    const code = normalizeMarketSymbol(h.symbol);
    const market = code ? marketOfSymbol(code) : null;
    const currency = code ? currencyOfSymbol(code) : null;
    if (!code || !market || !currency) return [];
    const q = quotes[code];
    // 🔴 拉不到行情(整只票缺席,或缺了 price 这一项)时一律 null —— 不拿成本冒充现价,也不填 0
    const price = q?.price != null && Number.isFinite(q.price) && q.price > 0 ? q.price : null;
    const mv = price === null ? null : price * h.shares;
    const pnl = mv === null ? null : mv - h.cost_total;
    return [{
      code, name: h.name || q?.name || "", market, currency, price,
      shares: h.shares, cost: Math.round(h.unit_cost * 1e4) / 1e4, cost_total: h.cost_total,
      opened_at: h.opened_at, realized_pnl: h.realized_pnl, dividends: h.dividends,
      market_value: mv === null ? null : round2(mv), pnl: pnl === null ? null : round2(pnl),
      pnl_pct: pnl !== null && h.cost_total > 0 ? round2((pnl / h.cost_total) * 100) : null,
    }];
  });
}

/** 各币种已实现盈亏 / 分红(持有中 + 已卖光;顺序按首次出现的币种) */
export function realizedTotalsOf(
  holdings: readonly Pick<Holding, "currency" | "realized_pnl" | "dividends">[],
  closed: readonly Pick<ClosedHolding, "currency" | "realized_pnl" | "dividends">[],
): { currency: CurrencyCode; pnl: number; dividends: number }[] {
  const map = new Map<CurrencyCode, { pnl: number; dividends: number }>();
  for (const r of [
    ...holdings.map((h) => ({ currency: h.currency, pnl: h.realized_pnl, dividends: h.dividends })),
    ...closed.map((c) => ({ currency: c.currency, pnl: c.realized_pnl, dividends: c.dividends })),
  ]) {
    const cur = map.get(r.currency) ?? { pnl: 0, dividends: 0 };
    map.set(r.currency, { pnl: cur.pnl + r.pnl, dividends: cur.dividends + r.dividends });
  }
  return [...map].map(([currency, v]) => ({ currency, pnl: round2(v.pnl), dividends: round2(v.dividends) }));
}

/** 顶部币种汇总(与 PortfolioData.totals 同形) */
export interface DisplayTotal {
  market: MarketCode; currency: CurrencyCode; label: string;
  market_value: number; cost: number; pnl: number; pnl_pct: number | null;
}

/** 人民币合计:每个用到的币种都有汇率才给;只有人民币或没有持仓时返回 null */
export function cnyOf(
  totals: readonly { currency: CurrencyCode; market_value: number; cost: number }[],
  fx: FxRates,
): (CnyTotal & { fx: FxRates }) | { missing: CurrencyCode[] } | null {
  const raw = totals.length > 1 || totals.some((t) => t.currency !== "CNY") ? cnyTotal(totals, fx) : null;
  if (raw === null) return null;
  if ("missing" in raw) return raw;
  return {
    market_value: round2(raw.market_value), cost: round2(raw.cost), pnl: round2(raw.pnl),
    pnl_pct: raw.pnl_pct === null ? null : round2(raw.pnl_pct), fx,
  };
}

export interface AccountMetrics {
  holdings: Holding[];
  home: HomeHolding[];
  totals: HomeTotal[];
  /** 总资产 = 现金 + 持仓市值;只在现金已知、全部 CNY、且没有没取到行情的持仓时给,否则 null + 原因 */
  total_assets: number | null;
  total_assets_note: string | null;
}

/**
 * 单个账号的行情派生结果。当日盈亏复用首页 homeHoldings / homeTotals 的口径:
 * `trades` 传该账号的流水(当日有买卖 / 送转时那只会显示算不了,而不是从昨收硬算)。
 */
export function accountMetrics(
  account: AccountView,
  quotes: Record<string, Quote>,
  trades: readonly Trade[] = [],
  at = new Date(),
): AccountMetrics {
  const rows = account.holdings ?? [];
  const holdings = mapHoldingRows(rows, quotes);
  const home = homeHoldings({ holdings: rows, trades: [...trades] }, quotes, at);
  const totals = homeTotals(home);
  const unquoted = totals.reduce((s, t) => s + t.unquoted, 0);
  const cash = account.cash ?? null;
  let total_assets: number | null = null;
  let note: string | null = null;
  if (cash === null) note = "账户余额未设置";
  else if (unquoted > 0) note = `有 ${unquoted} 只没取到行情`;
  else if (totals.some((t) => t.currency !== "CNY")) note = "含其他币种，不合并总资产";
  else {
    const mv = totals.filter((t) => t.currency === "CNY").reduce((s, t) => s + (t.market_value ?? 0), 0);
    total_assets = round2(cash + mv);
  }
  return { holdings, home, totals, total_assets, total_assets_note: note };
}

/** 单账号的顶部币种卡片数据(只保留拿到行情的币种;没行情的走 extraTotals 说明) */
export function accountDisplayTotals(account: Pick<AccountSummary, "totals">): DisplayTotal[] {
  return account.totals.flatMap((t) => (t.market_value === null ? [] : [{
    market: marketOfCurrency(t.currency), currency: t.currency, label: t.label,
    market_value: t.market_value, cost: t.cost ?? 0, pnl: t.pnl ?? 0, pnl_pct: t.pnl_pct,
  }]));
}

export function accountUnquoted(account: Pick<AccountSummary, "totals">): { currency: CurrencyCode; count: number }[] {
  return account.totals.filter((t) => t.unquoted > 0).map((t) => ({ currency: t.currency, count: t.unquoted }));
}

export function accountCny(
  account: Pick<AccountSummary, "totals">,
  fx: FxRates,
): (CnyTotal & { fx: FxRates }) | { missing: CurrencyCode[] } | null {
  return cnyOf(accountDisplayTotals(account), fx);
}

export interface CombinedAccounts {
  account_count: number;
  totals: HomeTotal[];
  /** 每个账号总资产都已知才相加;否则 null + 说明 */
  total_assets: number | null;
  total_assets_note: string | null;
  /** 每个账号账户余额都已知才相加;否则 null + 说明 */
  cash: number | null;
  cash_note: string | null;
  trade_count: number;
  holding_count: number;
  unquoted: number;
  day_missing: number;
}

/** 全部账号合计(纯函数):币种分开汇总,不跨币种相加,不把未知当 0 */
export function combineAccounts(accounts: readonly AccountSummary[]): CombinedAccounts {
  const totals = homeTotals(accounts.flatMap((a) => a.home ?? []));
  const count = accounts.length;
  let total_assets: number | null = null;
  let total_assets_note: string | null = null;
  if (count === 0) {
    total_assets_note = "还没有投资账号";
  } else if (accounts.every((a) => a.total_assets !== null)) {
    total_assets = round2(accounts.reduce((s, a) => s + (a.total_assets ?? 0), 0));
  } else {
    const unknown = accounts.filter((a) => a.total_assets === null);
    const reasons = [...new Set(unknown.map((a) => a.total_assets_note).filter((x): x is string => !!x))];
    total_assets_note = `有 ${unknown.length} 个账号总资产未知${reasons.length ? `（${reasons.join("；")}）` : ""}`;
  }
  let cash: number | null = null;
  let cash_note: string | null = null;
  if (count === 0) cash_note = "还没有投资账号";
  else if (accounts.every((a) => a.cash !== null)) cash = round2(accounts.reduce((s, a) => s + (a.cash ?? 0), 0));
  else cash_note = `有 ${accounts.filter((a) => a.cash === null).length} 个账号未设置账户余额`;
  return {
    account_count: count,
    totals,
    total_assets,
    total_assets_note,
    cash,
    cash_note,
    trade_count: accounts.reduce((s, a) => s + (a.trade_count ?? 0), 0),
    holding_count: accounts.reduce((s, a) => s + (a.holdings?.length ?? 0), 0),
    unquoted: totals.reduce((s, t) => s + t.unquoted, 0),
    day_missing: totals.reduce((s, t) => s + t.day_missing, 0),
  };
}

/** 当日盈亏算不了时给一句原因(有任一币种有当日盈亏就返回 null) */
export function dayPnlMissingReason(totals: readonly HomeTotal[]): string | null {
  if (!totals.length) return "没有持仓";
  if (totals.some((t) => t.day_pnl !== null)) return null;
  if (totals.some((t) => t.day_missing > 0)) return "当日有买卖、送转或没取到昨收";
  if (totals.some((t) => t.unquoted > 0)) return "没取到行情";
  return "算不出当日盈亏";
}

/* ---------------- 账号管理表单 ---------------- */

/** 保存投资账号的请求体(account_save 的扁平字段;编辑时全部字段一起发,未设的为 null) */
export interface SaveAccountInput {
  record_id?: string;
  name: string;
  broker: string;
  initial_cash: number | null;
  cash_anchor_date: string | null;
  cash_anchor_amount: number | null;
  commission_rate: number | null;
  commission_min: number | null;
  stamp_tax_rate: number | null;
  transfer_fee_rate: number | null;
  regulatory_rate: number | null;
  note: string;
}

export interface AccountForm {
  record_id: string;
  name: string;
  broker: string;
  initial_cash: string;
  cash_anchor_date: string;
  cash_anchor_amount: string;
  clear_anchor: boolean;
  commission_rate: string;
  commission_min: string;
  stamp_tax_rate: string;
  transfer_fee_rate: string;
  regulatory_rate: string;
  note: string;
}

export function emptyAccountForm(): AccountForm {
  return {
    record_id: "", name: "", broker: "", initial_cash: "",
    cash_anchor_date: "", cash_anchor_amount: "", clear_anchor: false,
    commission_rate: "", commission_min: "", stamp_tax_rate: "", transfer_fee_rate: "", regulatory_rate: "",
    note: "",
  };
}

/** 现有账号 → 编辑表单(把当前所有字段都带上:后端整条保存,未传的可选字段会清空) */
export function accountFormOf(a: AccountSummary): AccountForm {
  return {
    record_id: a.record_id ?? "",
    name: a.name,
    broker: a.broker ?? "",
    initial_cash: a.initial_cash === null || a.initial_cash === undefined ? "" : String(a.initial_cash),
    cash_anchor_date: a.cash_anchor?.date ?? "",
    cash_anchor_amount: a.cash_anchor ? String(a.cash_anchor.amount) : "",
    clear_anchor: false,
    commission_rate: rateToPercentText(a.fee_rates?.commission_rate),
    commission_min: a.fee_rates?.commission_min === null || a.fee_rates?.commission_min === undefined ? "" : String(a.fee_rates.commission_min),
    stamp_tax_rate: rateToPercentText(a.fee_rates?.stamp_tax_rate),
    transfer_fee_rate: rateToPercentText(a.fee_rates?.transfer_fee_rate),
    regulatory_rate: rateToPercentText(a.fee_rates?.regulatory_rate),
    note: a.note ?? "",
  };
}

const RATE_FIELDS: { key: "commission_rate" | "stamp_tax_rate" | "transfer_fee_rate" | "regulatory_rate"; label: string }[] = [
  { key: "commission_rate", label: "佣金费率" },
  { key: "stamp_tax_rate", label: "印花税" },
  { key: "transfer_fee_rate", label: "过户费" },
  { key: "regulatory_rate", label: "规费" },
];

type NumOrErr = number | null | { error: string };
const isErr = (v: NumOrErr): v is { error: string } => typeof v === "object" && v !== null;

/** 表单 → account_save 请求体(校验与后端同口径;anchor 成对;清空基准时发成对 null) */
export function accountFormPayload(f: AccountForm): { input: SaveAccountInput } | { error: string } {
  const name = f.name.trim();
  if (!name) return { error: "账号名称不能为空" };
  if (name.length > 40) return { error: `账号名称最多 40 字（现在 ${name.length} 字）` };
  const broker = f.broker.trim();
  if (broker.length > 40) return { error: `券商最多 40 字（现在 ${broker.length} 字）` };
  const note = f.note.trim();
  if (note.length > 1000) return { error: `备注最多 1000 字（现在 ${note.length} 字）` };
  const numText = (text: string, label: string, min?: number): NumOrErr => {
    const t = text.trim();
    if (t === "") return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return { error: `${label}要是数字` };
    if (min !== undefined && n < min) return { error: `${label}不能小于 ${min}` };
    return n;
  };
  const initial = numText(f.initial_cash, "初始资金", 0);
  if (isErr(initial)) return initial;
  const minFee = numText(f.commission_min, "单笔佣金最低", 0);
  if (isErr(minFee)) return minFee;
  const rates: Record<string, number | null> = {};
  for (const { key, label } of RATE_FIELDS) {
    const raw = parsePercentToRate(f[key]);
    if (raw !== null && Number.isNaN(raw)) return { error: `${label}要是数字（百分数，如 0.025 表示万2.5）` };
    if (raw !== null && (raw < 0 || raw > 1)) return { error: `${label}要在 0–100% 之间` };
    rates[key] = raw;
  }
  let anchorDate: string | null = null;
  let anchorAmount: number | null = null;
  if (!f.clear_anchor) {
    const d = f.cash_anchor_date.trim();
    const aText = f.cash_anchor_amount.trim();
    if ((d === "") !== (aText === "")) return { error: "现金锚定日和锚定日现金余额要成对填写（或都清空）" };
    if (d !== "") {
      if (!isRealDay(d)) return { error: "现金锚定日要是有效日期（YYYY-MM-DD）" };
      const amt = Number(aText);
      if (!Number.isFinite(amt)) return { error: "锚定日现金余额要是数字" };
      anchorDate = d;
      anchorAmount = amt;
    }
  }
  const recordId = f.record_id.trim();
  const input: SaveAccountInput = {
    ...(recordId ? { record_id: recordId } : {}),
    name, broker, initial_cash: initial, cash_anchor_date: anchorDate, cash_anchor_amount: anchorAmount,
    commission_rate: rates.commission_rate ?? null,
    commission_min: minFee,
    stamp_tax_rate: rates.stamp_tax_rate ?? null,
    transfer_fee_rate: rates.transfer_fee_rate ?? null,
    regulatory_rate: rates.regulatory_rate ?? null,
    note,
  };
  return { input };
}

/** 删除账号的确认文案(有交易时写明连同多少笔一起删、删除前会备份) */
export function accountDeleteConfirm(a: { name: string; trade_count: number }): string {
  return a.trade_count > 0
    ? `删除账号「${a.name}」会连同 ${a.trade_count} 笔交易一起删除（删除前会备份）。确定删除？`
    : `删除账号「${a.name}」（删除前会备份）。确定删除？`;
}

/** 账号卡片 / 表单展示用的费用费率文字(缺失显示「未设置」;百分比可显示) */
export function feeRateText(label: string, rate: number | null | undefined, opts: { wan?: boolean } = {}): string {
  if (rate === null || rate === undefined) return `${label}：未设置`;
  const pct = rateToPercentText(rate);
  const extra = opts.wan && rate > 0 ? `（${rateToWanText(rate)}）` : "";
  return `${label}：${pct}%${extra}`;
}
