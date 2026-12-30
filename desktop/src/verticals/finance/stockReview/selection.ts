/**
 * 个股复盘：表格拿到数据后默认选中哪一只。
 * 没有选中、或选中的不在当前页时选当前页第一只；已选中的在当前页保持。
 * 用户主动点过某一只后（keepUserPicked）不被自动逻辑覆盖，即使它不在当前页。
 */
import type { StockReviewRow } from "./types";

export interface SelectedStock {
  code: string;
  name: string | null;
}

export function pickDefaultSelected(
  rows: readonly Pick<StockReviewRow, "code" | "name">[],
  current: SelectedStock | null,
  opts: { keepUserPicked?: boolean } = {},
): SelectedStock | null {
  if (opts.keepUserPicked && current) return current;
  if (current && rows.some((r) => r.code === current.code)) return current;
  const first = rows.find((r) => typeof r.code === "string" && r.code.trim() !== "");
  if (!first || !first.code) return current;
  return { code: first.code, name: first.name ?? null };
}
