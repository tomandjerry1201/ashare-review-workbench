/**
 * 个股复盘登记给右下角 AI 面板的简洁摘要：当前日期 / 池 / 筛选 / 总数 / 当前页主要股票或选中股票，
 * 有分时联动摘要时附一行；不塞全表。
 */
import { fmtAmount, fmtBoards, fmtInt, fmtPercent, fmtPct, fmtPrice, fmtText, fmtTime, fmtVolumeHands } from "./format";
import { MARKET_FILTERS, POOL_LABEL } from "./StockTable";
import type { LinkagePool, PoolFilter, PoolKey, StockReviewResult, StockReviewRow } from "./types";

const reasonBrief = (row: StockReviewRow, n = 60): string => {
  const s = (row.reason_detail || row.reason || "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

function basicRow(row: StockReviewRow): string {
  return `${row.code ?? "—"} ${row.name ?? ""} ${fmtPct(row.pct_chg)}`.trim();
}

function detailedRow(row: StockReviewRow, pool: PoolKey): string {
  const parts: string[] = [
    `${row.code ?? "—"} ${row.name ?? ""}`.trim(),
    `涨幅 ${fmtPct(row.pct_chg)}`,
    `收盘 ${fmtPrice(row.close)}`,
    `换手 ${fmtPercent(row.turnover_rate)}`,
    `成交额 ${fmtAmount(row.amount)}`,
  ];
  if (pool === "zt") {
    parts.push(`连板 ${fmtBoards(row.boards, row.board_label)}`, `几天几板 ${fmtText(row.zt_stat)}`,
      `首封 ${fmtTime(row.first_seal)}`, `开板 ${fmtInt(row.open_times)} 次`,
      `封单 ${fmtAmount(row.seal_fund)}`, `封成比 ${fmtPercent(row.seal_ratio)}`);
    const r = reasonBrief(row);
    if (r) parts.push(`原因 ${r}`);
  } else if (pool === "zb") {
    parts.push(`首封 ${fmtTime(row.first_seal)}`, `开板 ${fmtInt(row.open_times)} 次`,
      `封单额 ${fmtAmount(row.max_seal_fund)}`, `封成比 ${fmtPercent(row.seal_ratio)}`, `昨日连板 ${fmtInt(row.prev_boards)}`);
    const r = reasonBrief(row);
    if (r) parts.push(`原因 ${r}`);
  } else if (pool === "dt") {
    parts.push(`连续跌停 ${fmtInt(row.consecutive_down)}`,
      `首封 ${fmtTime(row.first_seal)}`, `封单 ${fmtAmount(row.seal_fund)}`, `封成比 ${fmtPercent(row.seal_ratio)}`,
      `短线主题 ${fmtText(row.theme)}`);
    const r = reasonBrief(row);
    if (r) parts.push(`原因 ${r}`);
  } else {
    parts.push(`开盘 ${fmtPrice(row.open)}`, `最高 ${fmtPrice(row.high)}`, `最低 ${fmtPrice(row.low)}`,
      `成交量 ${fmtVolumeHands(row.volume)}`, `行业 ${fmtText(row.industry)}`);
  }
  return parts.join("，");
}

export function stockReviewAiContext(input: {
  data: StockReviewResult | null;
  pool: PoolKey;
  filter: PoolFilter;
  selected: { code: string; name: string | null } | null;
  linkageSummary?: string | null;
}): string {
  const { data, pool, filter, selected, linkageSummary } = input;
  if (!data) return "个股复盘:还没有取到数据。";
  const filterText = pool === "all"
    ? `；筛选 ${MARKET_FILTERS.find((f) => f.key === filter)?.label ?? filter}（全市场只展示严格 >5% 或 <-5% 的个股）`
    : "";
  const lines: string[] = [
    `个股复盘 ${data.date}${data.prev_date ? `（前一交易日 ${data.prev_date}）` : ""}`,
    `当前池：${POOL_LABEL[pool]}${filterText}；ST：${data.include_st ? "包含 ST" : "默认剔除 ST"}；共 ${data.total} 只，第 ${data.page}/${Math.max(1, data.total_pages)} 页，每页 ${data.page_size} 只。`,
    `池内数量：涨停 ${data.counts?.zt ?? 0} / 炸板 ${data.counts?.zb ?? 0} / 跌停 ${data.counts?.dt ?? 0}；全市场严格异动 ${data.counts?.all ?? 0}（涨幅 >5% ${data.counts?.up ?? 0}，跌幅 < -5% ${data.counts?.down ?? 0}）。`,
  ];
  const rows = data.rows ?? [];
  if (selected) {
    const row = rows.find((r) => r.code === selected.code);
    if (row) lines.push(`选中股票：${detailedRow(row, pool)}。`);
    else lines.push(`选中股票：${selected.code} ${selected.name ?? ""}`.trim() + "。");
  }
  const brief = rows.slice(0, 10).map(basicRow);
  if (brief.length) {
    lines.push(`当前页主要股票（前 ${brief.length} 只${rows.length > brief.length ? `，共 ${rows.length} 只` : ""}）：\n${brief.join("\n")}`);
    if (rows.length > brief.length) lines.push(`另有 ${rows.length - brief.length} 只未列出，请用户在页面表格中查看。`);
  } else {
    lines.push("当前页没有股票。");
  }
  if (data.gaps?.length) lines.push(`数据缺口：${data.gaps.join("；")}`);
  if (data.auction && !data.auction.covered) {
    lines.push(`集合竞价表未覆盖该日（覆盖至 ${data.auction.last_date ?? "—"}），竞价金额列可能为空。`);
  }
  if (linkageSummary) lines.push(`分时联动：${linkageSummary}`);
  return lines.join("\n");
}

/** 分时联动页登记给 AI 面板的摘要：日期 / 池 / 口径 / 当前分析摘要（不塞全文） */
export function stockLinkageAiContext(input: {
  date: string | null;
  pool: LinkagePool;
  summary: string | null;
}): string {
  const lines: string[] = [
    `分时联动 ${input.date ?? "（日期待定）"} · ${POOL_LABEL[input.pool]}池`,
    "口径：用该池当日全部个股的 1 分钟收益计算分钟收益相关、领先滞后、同步拉升 / 跳水与跷跷板（负相关 + 反向异动）；由程序计算、AI 只解读。相关只说明同步性，不代表因果，不构成投资建议。",
  ];
  if (input.summary) lines.push(`当前分析摘要：${input.summary}`);
  else lines.push("这一天这一池还没有可用的分时联动分析摘要（可让 AI 生成或查看已有版本）。");
  return lines.join("\n");
}
