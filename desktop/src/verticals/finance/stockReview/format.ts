/**
 * 个股复盘表格 / 图表共用的格式化与缺失值语义。
 * 🔴 null 一律显示「—」并说明缺失，不填 0；红涨绿跌，和整个工作台一致。
 * 单位：金额元 → 万/亿；成交量股 → 万手（1 手 = 100 股）；比例都是百分数（2 位小数）。
 */
import { finite, pctColor, signed } from "../shortline/format.ts";

export { pctColor };

export const DASH = "—";

/** 缺失值的 title 说明（停牌 / 数据源缺口） */
export const missingTitle = (label: string, extra?: string | null): string =>
  `${label}缺失（${extra || "停牌或数据源缺口"}）`;

/** 涨跌幅（已经是百分数）→ 带正负号、2 位小数；null 给「—」 */
export const fmtPct = (v: number | null | undefined): string => signed(v, 2);

/** 普通百分比（换手率 / 振幅 / 封成比 / 竞价占比）→ 2 位小数，不带正负号 */
export function fmtPercent(v: number | null | undefined): string {
  const n = finite(v);
  return n === null ? DASH : `${n.toFixed(2)}%`;
}

/** 价格：2 位小数 */
export function fmtPrice(v: number | null | undefined): string {
  const n = finite(v);
  return n === null ? DASH : n.toFixed(2);
}

/** 金额（元）：上亿写「亿」，上万写「万」，保留 1–2 位小数 */
export function fmtAmount(v: number | null | undefined): string {
  const n = finite(v);
  if (n === null) return DASH;
  const a = Math.abs(n);
  if (a >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (a >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  return n.toFixed(0);
}

/** 成交量（股）→ 万手（1 手 = 100 股），全表统一按万手显示 */
export function fmtVolumeHands(v: number | null | undefined): string {
  const n = finite(v);
  if (n === null) return DASH;
  return `${(n / 1e6).toFixed(2)}万手`;
}

/** 整数（连板 / 开板次数 / 连续跌停） */
export function fmtInt(v: number | null | undefined): string {
  const n = finite(v);
  return n === null ? DASH : String(Math.trunc(n));
}

/** 时间：契约给 HH:MM:SS；兼容 093000 / 0931 这类旧写法，认不出原样返回 */
export function fmtTime(t: string | null | undefined): string {
  if (!t) return DASH;
  const s = t.trim();
  if (!s) return DASH;
  if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4)}`;
  if (/^\d{4}$/.test(s)) return `${s.slice(0, 2)}:${s.slice(2)}:00`;
  return s;
}

/** 文本值；空串 / null 显示「—」 */
export function fmtText(v: string | null | undefined): string {
  return v && v.trim() ? v : DASH;
}

/** 连板：优先 board_label（如「3板」），否则 boards 数字 */
export function fmtBoards(boards: number | null | undefined, label: string | null | undefined): string {
  if (label && label.trim()) return label;
  const n = finite(boards);
  return n === null ? DASH : `${Math.trunc(n)}板`;
}
