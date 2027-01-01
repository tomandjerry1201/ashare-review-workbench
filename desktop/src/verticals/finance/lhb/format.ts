/**
 * 龙虎榜页面共用的格式化工具。
 * 约定:金额单位是元,展示时转亿/万;null / 缺失一律显示「—」,绝不把缺失显示成 0。
 * 百分比字段后端已经是百分数数值(10.0962 → +10.10%)。
 * 红涨绿跌:和整个工作台一致(红 = danger、绿 = success)。
 */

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
