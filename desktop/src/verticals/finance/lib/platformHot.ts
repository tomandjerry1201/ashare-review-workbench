/**
 * 平台热榜（后端见 orchestrator/src/finance/platform_hot.ts）。
 *
 * 只展示公开关注度榜单与名次折算的综合热度；不是资金流向，不是基本面，也不构成推荐或预测。
 */
export type PlatformHotSourceKey = "eastmoney" | "ths";

export interface PlatformHotSourceStatus {
  key: PlatformHotSourceKey;
  label: string;
  ok: boolean;
  count: number;
  fetched_at: string | null;
  cached: boolean;
  error: string | null;
}

export interface PlatformHotSourceRef {
  key: PlatformHotSourceKey;
  label: string;
  rank: number;
  score: number;
  rank_chg: number | null;
  heat: number | null;
  pct: number | null;
}

export interface PlatformHotRow {
  rank: number;
  code: string;
  name: string;
  score: number;
  pct: number | null;
  price: number | null;
  source_count: number;
  sources: PlatformHotSourceRef[];
  concepts: string[];
  tag: string;
}

export interface PlatformHotView {
  rows: PlatformHotRow[];
  sources: PlatformHotSourceStatus[];
  generated_at: string;
  gaps: string[];
  formula: string;
}

export function sourceOf(row: PlatformHotRow, key: PlatformHotSourceKey): PlatformHotSourceRef | null {
  return row.sources.find((s) => s.key === key) ?? null;
}

export function platformPctText(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
}

export function platformPctTone(v: number | null): string {
  if (v === null || !Number.isFinite(v) || v === 0) return "text-muted-foreground";
  return v > 0 ? "text-danger" : "text-success";
}

export function platformPriceText(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return v >= 100 ? v.toFixed(2) : v.toFixed(v >= 10 ? 2 : 3);
}

export function platformRankChgText(v: number | null): string {
  if (v === null || !Number.isFinite(v) || v === 0) return "";
  return v > 0 ? `↑${Math.trunc(v)}` : `↓${Math.abs(Math.trunc(v))}`;
}

export function platformUpdatedText(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}
