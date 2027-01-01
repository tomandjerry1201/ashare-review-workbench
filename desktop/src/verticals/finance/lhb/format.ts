/**
 * 龙虎榜页面共用的格式化工具。
 * 约定:金额单位是元,展示时转亿/万;null / 缺失一律显示「—」,绝不把缺失显示成 0。
 * 百分比字段后端已经是百分数数值(10.0962 → +10.10%)。
 * 红涨绿跌:和整个工作台一致(红 = danger、绿 = success)。
 */
import type { LhbDailyResult, LhbDailyStock } from "./types.ts";

export function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** 元 → 亿 / 万 / 元;缺失返回「—」 */
export function formatMoney(v: number | null | undefined): string {
  const n = finiteNum(v);
  if (n == null) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e8) {
    return `${(n / 1e8).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 亿`;
  }
  if (abs >= 1e4) {
    return `${(n / 1e4).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 万`;
  }
  return `${n.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 元`;
}

/** 带正负号的金额(净额 / 净买入);正数前面加 +,缺失返回「—」 */
export function formatSignedMoney(v: number | null | undefined): string {
  const n = finiteNum(v);
  if (n == null) return "—";
  const text = formatMoney(n);
  return n > 0 ? `+${text}` : text;
}

/** 整数 / 计数;缺失返回「—」,0 如实显示 0 */
export function formatCount(v: number | null | undefined): string {
  const n = finiteNum(v);
  return n == null ? "—" : n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

/** 价格 / 股价 */
export function formatPrice(v: number | null | undefined, digits = 2): string {
  const n = finiteNum(v);
  return n == null ? "—" : n.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** 带正负号的涨跌幅(已经是百分数):10.0962 → +10.10%;缺失 →「—」 */
export function formatPct(v: number | null | undefined, digits = 2): string {
  const n = finiteNum(v);
  if (n == null) return "—";
  return `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
}

/** 不带正负号的百分比(换手率 / 占比):后端已是百分数;缺失 →「—」 */
export function formatPlainPct(v: number | null | undefined, digits = 2): string {
  const n = finiteNum(v);
  return n == null ? "—" : `${n.toFixed(digits)}%`;
}

/** 0~1 的比率 → 百分比文本(胜率 / 板块占比):0.555 → 55.5%;缺失 →「—」 */
export function formatRatePct(v: number | null | undefined, digits = 1): string {
  const n = finiteNum(v);
  return n == null ? "—" : `${(n * 100).toFixed(digits)}%`;
}

export function formatDate(v: string | null | undefined): string {
  return v ? v : "—";
}

/** 滞后交易日数(如 1.8):整数不带小数,缺失返回「—」 */
export function formatLagDays(v: number | null | undefined, digits = 1): string {
  const n = finiteNum(v);
  if (n == null) return "—";
  return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

export const UP_TEXT = "text-danger";
export const DOWN_TEXT = "text-success";
export const FLAT_TEXT = "text-muted-foreground";
/** 买入额统一红色、卖出额统一绿色(与 A 股红涨绿跌一致) */
export const BUY_TEXT = "text-danger";
export const SELL_TEXT = "text-success";

/** 红涨绿跌文字色;缺失用灰色 */
export function pctColor(v: number | null | undefined): string {
  const n = finiteNum(v);
  if (n == null) return FLAT_TEXT;
  return n > 0 ? UP_TEXT : n < 0 ? DOWN_TEXT : FLAT_TEXT;
}

/** 净额 / 金额方向色(正红负绿) */
export function moneyColor(v: number | null | undefined): string {
  return pctColor(v);
}

export function sideText(side: "buy" | "sell" | "both" | "all"): string {
  return side === "buy" ? "买入" : side === "sell" ? "卖出" : side === "both" ? "双向" : "全部";
}

/** 元 → 亿元(图表纵轴用,保留两位小数) */
export function toYi(v: number | null | undefined): number | null {
  const n = finiteNum(v);
  return n == null ? null : Math.round(n / 1e6) / 100;
}

/** 0~1 的占比 → 进度条宽度百分比,夹在 0~100 */
export function shareWidth(v: number | null | undefined): number {
  const n = finiteNum(v);
  return n == null ? 0 : Math.max(0, Math.min(100, n * 100));
}

/** 把错误对象收成一句用户能看懂的话(去掉异常类名前缀) */
export function errorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/^[A-Za-z_][\w.]*(Error|Exception|NotAvailable|Timeout)?:\s*/, "").trim() || "原因不明";
}

/* ---------------- 每日榜单:ST / 创业板科创板判定与筛选 ---------------- */

export type StockIdentity = Pick<LhbDailyStock, "name" | "code" | "market" | "board_type">
  & Partial<Pick<LhbDailyStock, "is_st" | "is_gem_or_star">>;

const ST_NAME_RE = /^(?:S\*?|\*)?ST|^退市|退$/;
const KNOWN_NON_GEM_BOARDS = new Set(["主板", "深市主板", "沪市主板", "北交所", "北证"]);

function isStLike(s: StockIdentity): boolean {
  if (typeof s.is_st === "boolean") return s.is_st;
  const name = String(s.name ?? "").replace(/[\s　]+/g, "");
  return name ? ST_NAME_RE.test(name) : false;
}

function isGemOrStarLike(s: StockIdentity): boolean {
  if (typeof s.is_gem_or_star === "boolean") return s.is_gem_or_star;
  const board = String(s.board_type ?? "").trim();
  if (board === "创业板" || board === "科创板") return true;
  if (KNOWN_NON_GEM_BOARDS.has(board)) return false;
  const code = String(s.code ?? "").trim();
  if (!/^\d{6}$/.test(code)) return false;
  return /^(?:300|301|688|689)/.test(code);
}

/** 是否 ST / 退市整理股:优先用后端 is_st,旧数据缺失时按名称正则兜底 */
export function isStStock(s: LhbDailyStock): boolean {
  return isStLike(s);
}

/** 是否创业板 / 科创板:优先用后端 is_gem_or_star,旧数据缺失时按 board_type / 代码前缀兜底 */
export function isGemOrStarStock(s: LhbDailyStock): boolean {
  return isGemOrStarLike(s);
}

export interface DailyFilters {
  showSt: boolean;
  showGemStar: boolean;
}

export const DEFAULT_DAILY_FILTERS: DailyFilters = { showSt: false, showGemStar: true };

/** 给 AI 上下文用的筛选状态说明 */
export function dailyFilterNote(filters: DailyFilters): string {
  return `当前筛选：ST 股=${filters.showSt ? "显示" : "隐藏"}；创业板/科创板=${filters.showGemStar ? "显示" : "隐藏"}`;
}

function sumNullableMoney(values: Array<number | null | undefined>): number | null {
  const present = values.map(finiteNum).filter((v): v is number => v != null);
  if (!present.length) return null;
  return Math.round(present.reduce((a, b) => a + b, 0) * 100) / 100;
}

/** 按筛选条件过滤每日榜单股票,并按筛选后股票重算 counts;其他字段与 notes 原样保留 */
export function applyDailyFilters(data: LhbDailyResult, filters: DailyFilters): LhbDailyResult {
  const stocks = (data.stocks ?? []).filter((s) => {
    if (!filters.showSt && isStStock(s)) return false;
    if (!filters.showGemStar && isGemOrStarStock(s)) return false;
    return true;
  });
  const events = stocks.reduce((n, s) => n + (Array.isArray(s.reasons) ? s.reasons.length : 0), 0);
  const netBuyStocks = stocks.filter((s) => {
    const n = finiteNum(s.lhb_net_amount);
    return n != null && n > 0;
  }).length;
  const netSellStocks = stocks.filter((s) => {
    const n = finiteNum(s.lhb_net_amount);
    return n != null && n < 0;
  }).length;
  return {
    ...data,
    stocks,
    counts: {
      stocks: stocks.length,
      events,
      net_buy_stocks: netBuyStocks,
      net_sell_stocks: netSellStocks,
      total_buy: sumNullableMoney(stocks.map((s) => s.lhb_buy_amount)),
      total_sell: sumNullableMoney(stocks.map((s) => s.lhb_sell_amount)),
    },
  };
}

/* ---------------- 每日榜单:涨跌状态与紧凑金额 ---------------- */

export type StockStatusInput = StockIdentity & Pick<LhbDailyStock, "pct_chg">;

/** 板块涨跌停幅度(%):北交所 30、创业板/科创板 20、ST(主板) 5、其余主板 10 */
export function stockLimitPct(s: StockStatusInput): number {
  const code = String(s.code ?? "").trim();
  const market = String(s.market ?? "").trim().toUpperCase();
  const board = String(s.board_type ?? "").trim();
  const isBj = market === "BJ" || /北交|北证/.test(board) || (board === "" && /^(?:4|8|920)/.test(code));
  if (isBj) return 30;
  if (isGemOrStarLike(s)) return 20;
  if (isStLike(s)) return 5;
  return 10;
}

/**
 * 简单涨跌状态词:涨停 / 大涨 / 上涨 / 平盘 / 下跌 / 大跌 / 跌停。
 * 涨停/跌停按板块幅度(留 0.5 个百分点容差);超过幅度(新股)或达到幅度一半算大涨/大跌;缺失返回空串。
 */
export function stockStatusText(s: StockStatusInput): string {
  const pct = finiteNum(s.pct_chg);
  if (pct == null) return "";
  if (pct === 0) return "平盘";
  const limit = stockLimitPct(s);
  const abs = Math.abs(pct);
  if (abs > limit + 0.5) return pct > 0 ? "大涨" : "大跌";
  if (abs >= limit - 0.5) return pct > 0 ? "涨停" : "跌停";
  if (abs >= limit * 0.5) return pct > 0 ? "大涨" : "大跌";
  return pct > 0 ? "上涨" : "下跌";
}

/** 紧凑金额(海报 / 胶囊用):亿保留 2 位,万取整,不足万写元;正数加 +、负数带 - */
export function formatCompactSignedMoney(v: number | null | undefined): string {
  const n = finiteNum(v);
  if (n == null) return "—";
  const abs = Math.abs(n);
  let body: string;
  if (abs >= 1e8) body = `${(abs / 1e8).toFixed(2)}亿`;
  else if (abs >= 1e4) body = `${Math.round(abs / 1e4)}万`;
  else body = `${Math.round(abs)}元`;
  if (n > 0) return `+${body}`;
  if (n < 0) return `-${body}`;
  return body;
}

export interface DailyNetLeader {
  code: string;
  name: string;
  amount: number;
}

/** 筛选后榜单里的净买额 / 净卖额第一(没有对应方向返回 null) */
export function dailyNetLeaders(stocks: readonly LhbDailyStock[]): { topBuy: DailyNetLeader | null; topSell: DailyNetLeader | null } {
  let topBuy: DailyNetLeader | null = null;
  let topSell: DailyNetLeader | null = null;
  for (const s of stocks) {
    const n = finiteNum(s.lhb_net_amount);
    if (n == null) continue;
    const name = s.name || s.code || "—";
    if (n > 0 && (!topBuy || n > topBuy.amount)) topBuy = { code: s.code, name, amount: n };
    if (n < 0 && (!topSell || n < topSell.amount)) topSell = { code: s.code, name, amount: n };
  }
  return { topBuy, topSell };
}
