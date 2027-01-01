/**
 * 龙虎榜页面给右上角「问 Agent」登记的上下文文本与预填提示词(纯函数,便于单测)。
 * 约束:只陈述页面上的公开数据、区分事实与推断、缺失写「—」不写成 0,不给出买卖建议或预测。
 * 所有文本都带口径说明与「仅基于页面公开数据、不构成投资建议」。
 */
import {
  formatCount, formatDate, formatLagDays, formatMoney, formatPct, formatPlainPct, formatPrice, formatRatePct, formatSignedMoney,
} from "./format.ts";
import {
  LHB_DEFAULT_WINDOW,
  type LhbDailyResult, type LhbPairResult, type LhbPairStats, type LhbRelatedSeat, type LhbSeatDetail, type LhbSeatRelationsResult,
  type LhbSeatsResult, type LhbSeatTrade, type LhbSeatTradesResult, type LhbStat, type LhbWatchResult,
} from "./types.ts";

export const LHB_AI_CONTEXT_MAX = 12000;
const TRUNC_MARK = "…（内容过长已截断）";

export const LHB_AI_FOOTER =
  "口径说明：数据来自本地历史库公开龙虎榜数据（交易所公开披露）；金额单位原始为元，页面按亿/万换算；百分比/胜率等按页面口径展示，缺失值以「—」表示、不按 0 处理；仅可核对事实与复盘研究，仅基于页面公开数据、不构成投资建议。";

function clipWithFooter(body: string, footer = LHB_AI_FOOTER, max = LHB_AI_CONTEXT_MAX): string {
  const full = `${body}\n\n${footer}`;
  if (full.length <= max) return full;
  const budget = Math.max(0, max - footer.length - 2 - TRUNC_MARK.length);
  const clipped = body.slice(0, budget).replace(/\s+$/, "");
  return `${clipped}${TRUNC_MARK}\n\n${footer}`;
}

function sideLabel(side: LhbSeatTrade["side"]): string {
  return side === "buy" ? "买入" : side === "sell" ? "卖出" : "双向";
}

function tradeLine(t: LhbSeatTrade): string {
  const reason = t.primary_reason || t.reasons?.[0] || "—";
  const extra = (t.reasons?.length ?? 0) > 1 ? `（共 ${t.reasons.length} 条原因）` : "";
  return `${t.date} ${t.name || "—"} ${t.code}${t.board_type ? `（${t.board_type}）` : ""} ${sideLabel(t.side)} `
    + `买入 ${formatMoney(t.buy_amount)} / 卖出 ${formatMoney(t.sell_amount)} / 净额 ${formatSignedMoney(t.net_amount)}；`
    + `原因：${reason}${extra}；当日 ${formatPct(t.pct_chg)} / 次日 d1 ${formatPct(t.d1_chg)} / 5日 d5 ${formatPct(t.d5_chg)}`;
}

/* ---------------- 每日榜单 ---------------- */

export function dailyAiContext(data: LhbDailyResult, filterNote?: string | null): string {
  const lines: string[] = [];
  lines.push(
    `【龙虎榜每日榜单】交易日 ${data.date ?? "—"}（最新有数据日 ${data.latest_date ?? "—"}；历史库覆盖：${data.covered ? "是" : "否"}；`
    + `交易日：${data.trading_day === true ? "是" : data.trading_day === false ? "否" : "未知"}）。`,
  );
  const note = typeof filterNote === "string" ? filterNote.trim() : "";
  if (note) lines.push(note.startsWith("当前筛选") ? note : `当前筛选：${note}`);
  lines.push(
    `统计：上榜股票 ${formatCount(data.counts.stocks)} 只，上榜事件 ${formatCount(data.counts.events)} 条，`
    + `净买入股票 ${formatCount(data.counts.net_buy_stocks)} 只，净卖出股票 ${formatCount(data.counts.net_sell_stocks)} 只，`
    + `主事件合计买入 ${formatMoney(data.counts.total_buy)}，合计卖出 ${formatMoney(data.counts.total_sell)}。`,
  );
  const list = data.stocks.slice(0, 30);
  if (!list.length) {
    lines.push("上榜股票：该日没有上榜股票。");
  } else {
    lines.push(
      `上榜股票（前 ${list.length} 只${data.stocks.length > list.length ? `，共 ${data.stocks.length} 只，已截断只列前 30 只` : ""}）：`,
    );
    list.forEach((s, i) => {
      const instNet = s.institution?.inst_net_amount ?? null;
      const reason = s.primary_reason || s.reasons?.[0]?.reason_raw || "—";
      const extra = (s.reasons?.length ?? 0) > 1 ? `（共 ${s.reasons.length} 条原因）` : "";
      lines.push(
        `${i + 1}. ${s.name || "—"} ${s.code}（${s.market || "—"}${s.board_type ? ` · ${s.board_type}` : ""}）`
        + `涨跌幅 ${formatPct(s.pct_chg)}；收盘 ${s.close == null ? "—" : `${formatPrice(s.close)} 元`}；换手率 ${formatPlainPct(s.turnover_rate)}；`
        + `龙虎榜净额 ${formatSignedMoney(s.lhb_net_amount)}（买入 ${formatMoney(s.lhb_buy_amount)} / 卖出 ${formatMoney(s.lhb_sell_amount)}）；`
        + `机构净额 ${formatSignedMoney(instNet)}；上榜原因：${reason}${extra}；`
        + `次日 ${formatPct(s.d1_chg)} / 5日 ${formatPct(s.d5_chg)}；净买占比 ${formatPlainPct(s.net_ratio)}。`,
      );
    });
  }
  if (data.notes.length) lines.push(`数据说明：${data.notes.join("；")}`);
  return clipWithFooter(lines.join("\n"));
}

/* ---------------- 席位列表 ---------------- */

export function seatsAiContext(result: LhbSeatsResult): string {
  const lines: string[] = [];
  lines.push(
    `【龙虎榜席位列表】搜索词「${result.q || "—"}」；排序 ${result.sort || "—"} ${result.order === "asc" ? "升序" : "降序"}；`
    + `第 ${formatCount(result.page)} / ${formatCount(result.page_count)} 页，每页 ${formatCount(result.page_size)} 条，共 ${formatCount(result.total)} 个席位。`,
  );
  if (!result.seats.length) {
    lines.push("当前页没有匹配的席位。");
  } else {
    lines.push("当前页席位：");
    result.seats.forEach((s, i) => {
      lines.push(
        `${i + 1}. ${s.short_name || s.name}（${s.name}，${s.kind || "—"}）`
        + `上榜天数 ${formatCount(s.trade_days)} / 事件 ${formatCount(s.event_count)} / 买 ${formatCount(s.buy_count)} 次 / 卖 ${formatCount(s.sell_count)} 次 / `
        + `买入额 ${formatMoney(s.buy_amount)} / 卖出额 ${formatMoney(s.sell_amount)} / 净额 ${formatSignedMoney(s.net_amount)} / `
        + `首次 ${formatDate(s.first_date)} / 最近 ${formatDate(s.last_date)}。`,
      );
    });
  }
  if (result.notes.length) lines.push(`数据说明：${result.notes.join("；")}`);
  return clipWithFooter(lines.join("\n"));
}

/* ---------------- 席位详情 / 交易明细 / 联动 / 双席位对比 ---------------- */

function statLine(label: string, x: LhbStat): string {
  return `${label} 均值 ${formatPct(x.avg)} / 中位 ${formatPct(x.median)} / 胜率 ${formatRatePct(x.win_rate)} / 样本 ${formatCount(x.sample)} / 缺失 ${formatCount(x.missing)}`;
}

function relationLine(r: LhbRelatedSeat): string {
  const examples = r.examples.slice(0, 3).map((e) => {
    const parts: string[] = [];
    if (e.other_date && e.other_date !== e.date) parts.push(`对方 ${e.other_date}`);
    if (typeof e.lag_days === "number") parts.push(`滞后 ${formatLagDays(e.lag_days)} 交易日`);
    return `${e.date} ${e.name || e.code}${parts.length ? `（${parts.join("，")}）` : ""}`;
  }).join("；");
  return `${r.seat.short_name || r.seat.name}（${r.seat.name}，${r.seat.kind || "—"}）`
    + `次数 ${formatCount(r.count)} / 涉及股票 ${formatCount(r.common_stocks)} / `
    + `平均滞后 ${formatLagDays(r.avg_lag_days)} 交易日 / 最大滞后 ${formatLagDays(r.max_lag_days)} 交易日 / `
    + `最近 ${formatDate(r.last_date)} / 示例：${examples || "—"}`;
}

function relationGroup(title: string, rows: LhbRelatedSeat[]): string {
  return `${title}：${rows.length ? rows.map(relationLine).join(" || ") : "无"}`;
}

function pairStatLine(label: string, x: LhbPairStats): string {
  return `${label} ${formatCount(x.count)} 次 / 涉及 ${formatCount(x.common_stocks)} 只 / `
    + `平均滞后 ${formatLagDays(x.avg_lag_days)} 交易日 / 最大滞后 ${formatLagDays(x.max_lag_days)} 交易日 / 最近 ${formatDate(x.last_date)}`;
}

const STYLE_CONFIDENCE_LABEL: Record<string, string> = {
  insufficient: "样本不足",
  low: "低可信（10–19 次）",
  medium: "中等可信（20–49 次）",
  medium_high: "中高可信（50–99 次）",
  high: "高可信（≥100 次）",
};
const STYLE_GRANULARITY_LABEL: Record<string, string> = { month: "月", quarter: "季度", half_year: "半年" };
const STYLE_DRIFT_LEVEL_LABEL: Record<string, string> = {
  drift: "已确认变化",
  warning: "待确认变化",
  stable: "未检测到主导切换",
  insufficient: "样本不足未判断",
  mixed: "混杂/汇总通道不判断",
};

function seatStyleContextLines(st: LhbSeatDetail["style"]): string[] {
  const lines: string[] = [];
  const buy = st.buy_style;
  const sell = st.sell_style;
  if (!buy) {
    lines.push("席位风格：当前接口未返回买入手法/卖出节奏明细，仅有板块分布与均值。");
    return lines;
  }
  const cats = buy.categories.length
    ? buy.categories.map((c) => `${c.label || "—"} ${formatCount(c.count)} 次（${formatRatePct(c.share)}）`).join("、")
    : "—";
  const buyMode = buy.dominant_label
    ? `主导手法 ${buy.dominant_label}（${formatRatePct(buy.dominant_share)}）`
    : buy.mixed
      ? `风格混杂/分散，无单一主导${buy.top_label ? `（首位 ${buy.top_label} ${formatRatePct(buy.top_share)}）` : ""}`
      : buy.top_label
        ? `未形成单一主导（首位 ${buy.top_label} ${formatRatePct(buy.top_share)}）`
        : "样本不足，暂不归纳主导手法";
  const confidence = buy.sample_confidence ? STYLE_CONFIDENCE_LABEL[buy.sample_confidence] ?? "" : "";
  lines.push(
    `席位风格·买入手法（单日榜买入榜净买入样本 ${formatCount(buy.sample)} 次`
    + `${confidence ? `，${confidence}` : ""}`
    + `${buy.unmatched ? `，另有 ${formatCount(buy.unmatched)} 条无日线未计入` : ""}）：`
    + `${cats}；${buyMode}；涨停日买入占比 ${formatRatePct(buy.limit_up_share)}；`
    + `涨停买入平均连板 ${buy.avg_limit_up_boards === null ? "—" : buy.avg_limit_up_boards}；`
    + `参与当日最高板占比 ${formatRatePct(buy.leader_share)}；标签：${buy.tags.join("、") || "—"}。`,
  );
  if (buy.board_shapes?.length && (buy.limit_up_shape_sample ?? 0) > 0) {
    const shapes = buy.board_shapes
      .map((b) => `${b.label} ${formatCount(b.count)} 次（${formatRatePct(b.share)}）`)
      .join("、");
    lines.push(
      `席位风格·涨停板型（涨停日买入样本 ${formatCount(buy.limit_up_shape_sample ?? 0)} 次）：${shapes}；`
      + `同日双向榜 ${formatCount(buy.both_side_count ?? 0)} 次（${formatRatePct(buy.both_side_share ?? null)}）；`
      + `地天板 ${formatCount(buy.ditian_count ?? 0)} 次（${formatRatePct(buy.ditian_share ?? null)}）；`
      + `20cm 占比 ${formatRatePct(buy.twenty_cm_share ?? null)}；次新股占比 ${formatRatePct(buy.new_stock_share ?? null)}；`
      + `ST 占比 ${formatRatePct(buy.st_share ?? null)}。`,
    );
  }
  if (sell) {
    const hold = sell.hold_buckets.map((b) => `${b.label} ${formatCount(b.count)} 次（${formatRatePct(b.share)}）`).join("、") || "—";
    const sellDay = sell.sell_day_buckets
      .filter((b) => b.count > 0)
      .map((b) => `${b.label} ${formatCount(b.count)} 次（${formatRatePct(b.share)}）`)
      .join("、") || "—";
    lines.push(
      `席位风格·卖出节奏（单日榜卖出榜净卖出样本 ${formatCount(sell.sample)} 次；买入样本 ${formatCount(sell.buy_sample)} 次）：`
      + `可见次日卖出 ${formatCount(sell.next_day_sell.count)} 次（${formatRatePct(sell.next_day_sell.rate)}）；`
      + `可观察持有间隔：${hold}；观察样本 ${formatCount(sell.observed_sample)} 次，`
      + `平均 ${sell.avg_hold_days === null ? "—" : `${formatLagDays(sell.avg_hold_days, 2)} 交易日`} / `
      + `中位 ${sell.median_hold_days === null ? "—" : `${formatLagDays(sell.median_hold_days, 2)} 交易日`}；`
      + `卖出日状态：${sellDay}；标签：${sell.tags.join("、") || "—"}。`,
    );
  }
  const periods = st.periods ?? [];
  const granLabel = STYLE_GRANULARITY_LABEL[st.period_granularity ?? "half_year"] ?? "半年";
  if (periods.length) {
    const shown = periods.filter((p) => p.buy_sample >= 5);
    const tail = shown.slice(-8);
    const periodText = tail.length
      ? tail.map((p) => `${p.label}（n=${formatCount(p.buy_sample)}）首位 ${p.top_label || "—"} ${formatRatePct(p.top_share)} / 次日卖出 ${formatRatePct(p.next_day_sell_rate)}`).join("；")
      : `无买入样本≥5 的${granLabel}阶段`;
    const span = typeof st.period_span_months === "number" ? `${st.period_span_months} 个月` : "—";
    lines.push(`席位风格·分阶段（样本区间 ${span}，按${granLabel}自适应分段；最新 ${tail.length} 个样本≥5 的阶段；首位手法 / 次日卖出率）：${periodText}。`);
  }
  if (st.drift) {
    const levelKey = st.drift.level ?? (st.drift.detected ? "drift" : "stable");
    lines.push(`席位风格变化（${STYLE_DRIFT_LEVEL_LABEL[levelKey] ?? "—"}）：${st.drift.note.replace(/^风格变化：/, "")}`);
  }
  if (buy.note) lines.push(`席位风格口径：${buy.note}`);
  if (sell?.note) lines.push(`卖出节奏口径：${sell.note}`);
  return lines;
}

export function seatAiContext(
  detail: LhbSeatDetail,
  trades: LhbSeatTradesResult | null | undefined,
  relations: LhbSeatRelationsResult | null | undefined,
  pair?: LhbPairResult | null,
  windowDays?: number,
): string {
  const s = detail.summary;
  const st = detail.style;
  const p = detail.premium;
  const preTrade: string[] = [];

  preTrade.push(
    `【龙虎榜席位详情】席位：${detail.seat.name}（短名：${detail.seat.short_name || "—"}；类型：${detail.seat.kind || "—"}；席位ID：${detail.seat.id}）`,
  );
  preTrade.push(
    `摘要：首次上榜 ${formatDate(s.first_date)} / 最近上榜 ${formatDate(s.last_date)} / 上榜天数 ${formatCount(s.trade_days)} / `
    + `涉及股票数 ${typeof s.stock_count === "number" ? formatCount(s.stock_count) : "—"}（含买卖） / `
    + `上榜事件 ${formatCount(s.event_count)} / 买入次数 ${formatCount(s.buy_count)} / 卖出次数 ${formatCount(s.sell_count)} / `
    + `活跃月份 ${formatCount(s.active_months)} / 累计买入 ${formatMoney(s.buy_amount)} / 累计卖出 ${formatMoney(s.sell_amount)} / `
    + `累计净额 ${formatSignedMoney(s.net_amount)}。`,
  );

  const boards = st.board_types.map((b) => `${b.label || "—"} ${formatCount(b.count)} 次（占比 ${formatRatePct(b.share)}）`).join("、") || "—";
  const labels = st.labels.map((l) => `${l.label}=${l.value}`).join("；") || "—";
  preTrade.push(
    `席位风格·基础画像：板块分布 ${boards}；平均上榜涨跌幅 ${formatPct(st.avg_pct_chg)}；平均换手率 ${formatPlainPct(st.avg_turnover)}；`
    + `平均流通市值 ${formatMoney(st.avg_float_market_cap)}；平均买入额 ${formatMoney(st.avg_buy_amount)}；平均净额 ${formatSignedMoney(st.avg_net_amount)}；`
    + `特征标签：${labels}。`,
  );
  for (const line of seatStyleContextLines(st)) preTrade.push(line);

  preTrade.push(
    `赚钱效应与溢价（只统计该席位买入的股票-日，东财上榜后 N 日涨跌幅口径）：`
    + `${statLine("D1", p.d1)}；${statLine("D2", p.d2)}；${statLine("D5", p.d5)}；${statLine("D10", p.d10)}。`
    + (p.note ? `口径：${p.note}` : ""),
  );

  if (!detail.top_stocks.length) {
    preTrade.push("偏爱股池：暂无数据。");
  } else {
    const repeats = detail.top_stocks.filter((x) => x.repeat_buy);
    const others = detail.top_stocks.filter((x) => !x.repeat_buy);
    preTrade.push(`偏爱股池（共列 ${detail.top_stocks.length} 只，其中反复买入 ${repeats.length} 只；反复买入优先列出）：`);
    [...repeats, ...others].forEach((x, i) => {
      preTrade.push(
        `${i + 1}. ${x.name || "—"} ${x.code}：买入 ${formatCount(x.buy_count)} 次 / 卖出 ${formatCount(x.sell_count)} 次；`
        + `累计买入 ${formatMoney(x.total_buy)} / 累计卖出 ${formatMoney(x.total_sell)} / 净额 ${formatSignedMoney(x.net_amount)}；`
        + `首次 ${formatDate(x.first_date)} / 最近 ${formatDate(x.last_date)}${x.repeat_buy ? "；[反复买入]" : ""}。`,
      );
    });
  }

  const postTrade: string[] = [];
  if (!relations) {
    postTrade.push(`联动席位（时间窗 ${windowDays ?? LHB_DEFAULT_WINDOW} 个交易日）：当前未加载或不在联动页签。`);
  } else {
    const w = relations.window ?? windowDays ?? LHB_DEFAULT_WINDOW;
    postTrade.push(
      `联动席位（时间窗 ${w} 个交易日；同天共同买入 / 之后 ${w} 个交易日内跟随买入 / 之前 ${w} 个交易日内领先买入）：`,
    );
    postTrade.push(relationGroup("同天共同买入", relations.same_day));
    postTrade.push(relationGroup("跟随买入", relations.follows));
    postTrade.push(relationGroup("领先买入", relations.leads));
    if (relations.notes.length) postTrade.push(`联动说明：${relations.notes.join("；")}`);
  }

  if (pair) {
    const w = pair.window ?? windowDays ?? LHB_DEFAULT_WINDOW;
    const aName = pair.a.short_name || pair.a.name || "A";
    const bName = pair.b.short_name || pair.b.name || "B";
    postTrade.push(`双席位对比（时间窗 ${w} 个交易日）：A=${pair.a.name}（${aName}） vs B=${pair.b.name}（${bName}）`);
    postTrade.push(pairStatLine("同天共同买入", pair.same_day));
    postTrade.push(pairStatLine(`A→B 跟随买入（${aName} 买入后 ${w} 个交易日内 ${bName} 买入）`, pair.a_to_b));
    postTrade.push(pairStatLine(`B→A 跟随买入（${bName} 买入后 ${w} 个交易日内 ${aName} 买入）`, pair.b_to_a));
    if (pair.common_stocks.length) {
      postTrade.push(
        `共同买入过的股票：${pair.common_stocks.map((x) => `${x.name || "—"} ${x.code}（${aName} 买 ${formatCount(x.a_buy_count)} 次 / ${bName} 买 ${formatCount(x.b_buy_count)} 次 / 最近同日 ${formatDate(x.last_date)}）`).join("；")}。`,
      );
    } else {
      postTrade.push("共同买入过的股票：无。");
    }
    const shared = Array.isArray(pair.shared_activity) ? pair.shared_activity : [];
    if (shared.length) {
      const shownShared = shared.slice(0, 40).map((x) => {
        const seatLabel = x.seat === "a" ? `${aName}(A)` : `${bName}(B)`;
        return `${x.date} ${seatLabel} ${x.name || "—"} ${x.code} 方向 ${sideLabel(x.side)}；`
          + `买入额 ${formatMoney(x.buy_amount)} / 卖出额 ${formatMoney(x.sell_amount)} / 净额 ${formatSignedMoney(x.net_amount)}；`
          + `原因：${x.primary_reason || "—"}`;
      }).join("；");
      const more = shared.length > 40 ? `；仅列前 40 条，其余 ${shared.length - 40} 条略` : "";
      postTrade.push(`共同股票池内两席位活动（含卖出，共 ${shared.length} 条${more}）：${shownShared}。`);
    } else {
      postTrade.push("共同股票池内两席位活动（含卖出）：无（没有共同股票活动或席位为汇总通道）。");
    }
    if (pair.timeline.length) {
      const shown = pair.timeline.slice(0, 20).map((t) => {
        const type = t.type === "same_day" ? "同天共同买入" : t.type === "a_to_b" ? "A→B 跟随买入" : "B→A 跟随买入";
        const lag = typeof t.lag_days === "number" ? `滞后 ${formatLagDays(t.lag_days)} 交易日` : "滞后 —";
        return `${t.date} ${t.name || "—"} ${t.code} ${type} ${lag}${t.b_date ? `（对方日期 ${t.b_date}）` : ""}`;
      }).join("；");
      postTrade.push(`最近联动时间线：${shown}${pair.timeline.length > 20 ? `；其余 ${pair.timeline.length - 20} 条略` : ""}。`);
    } else {
      postTrade.push("最近联动时间线：暂无联动记录。");
    }
    if (pair.notes.length) postTrade.push(`对比说明：${pair.notes.join("；")}`);
  } else {
    postTrade.push("双席位对比：尚未选择对比席位或对比结果未加载。");
  }
  if (detail.notes.length) postTrade.push(`席位口径说明：${detail.notes.join("；")}`);

  // 交易明细放在风格 / 溢价 / 偏爱股池之后、联动与对比之前;过长时只截断交易明细并注明
  const footer = LHB_AI_FOOTER;
  const pre = preTrade.join("\n");
  const post = postTrade.join("\n");
  if (!trades) {
    return clipWithFooter(`${pre}\n\n当前交易明细：尚未加载或不在交易明细页签。\n\n${post}`, footer);
  }
  const head = `当前交易明细页（第 ${formatCount(trades.page)} / ${formatCount(trades.page_count)} 页，每页 ${formatCount(trades.page_size)} 条，共 ${formatCount(trades.total)} 条；`
    + `筛选 side=${trades.side}；日期 ${trades.from ?? "—"} 至 ${trades.to ?? "—"}）：`;
  if (!trades.trades.length) {
    return clipWithFooter(`${pre}\n\n${head}\n（当前页没有交易明细）\n\n${post}`, footer);
  }
  const tradeLines = trades.trades.map(tradeLine);
  const fullTrade = `${head}\n${tradeLines.join("\n")}`;
  const full = `${pre}\n\n${fullTrade}\n\n${post}\n\n${footer}`;
  if (full.length <= LHB_AI_CONTEXT_MAX) return full;

  const fixed = pre.length + 2 + head.length + 2 + post.length + 2 + footer.length + 2;
  let remain = LHB_AI_CONTEXT_MAX - fixed;
  const included: string[] = [];
  for (const line of tradeLines) {
    if (remain - (line.length + 1) < 90) break;
    included.push(line);
    remain -= line.length + 1;
  }
  const note = `（交易明细已截断：仅列前 ${included.length} 条，当前页共 ${tradeLines.length} 条）`;
  const tradeBlock = included.length ? `${head}\n${included.join("\n")}\n${note}` : `${head}\n${note}`;
  return clipWithFooter(`${pre}\n\n${tradeBlock}\n\n${post}`, footer);
}

/* ---------------- 关注提醒 ---------------- */

export function watchAiContext(result: LhbWatchResult): string {
  const lines: string[] = [];
  lines.push(
    `【龙虎榜关注提醒】查看日期 ${result.date ?? "—"}；今天 ${result.today || "—"}；是否今天：${result.is_today ? "是" : "否"}；`
    + `回退到最近有数据日：${result.fallback_to_latest ? `是（${result.latest_date ?? "—"}）` : "否"}；最新有数据日 ${result.latest_date ?? "—"}。`,
  );
  lines.push(`关注席位（${result.watched.length} 个）：`);
  if (!result.watched.length) {
    lines.push("（尚未关注任何席位）");
  } else {
    result.watched.forEach((w, i) => {
      lines.push(
        `${i + 1}. ${w.short_name || w.seat_name}（${w.seat_name}）最近上榜 ${formatDate(w.last_seen)} / `
        + `上榜天数 ${formatCount(w.trade_days)}${w.note ? ` / 备注：${w.note}` : ""}。`,
      );
    });
  }
  lines.push(`当日命中：命中席位 ${result.matches.length} 个（后端计数 ${formatCount(result.total_matches)}）：`);
  if (!result.matches.length) {
    lines.push(result.watched.length ? "该日关注的席位没有上榜记录。" : "还没有关注任何席位，所以没有命中记录。");
  } else {
    result.matches.forEach((m, i) => {
      lines.push(`命中 ${i + 1}. ${m.short_name || m.seat_name}（${m.seat_name}）共 ${m.trades.length} 条交易：`);
      if (!m.trades.length) lines.push("（这个席位当天没有交易明细）");
      else m.trades.forEach((t) => lines.push(tradeLine(t)));
    });
  }
  if (result.notes.length) lines.push(`说明：${result.notes.join("；")}`);
  return clipWithFooter(lines.join("\n"));
}

/* ---------------- 预填提示词 ---------------- */

export const LHB_DRAFT_RULES =
  "只依据本页数据，区分事实与推断，列出数据缺口，从复盘角度分析已经发生的市场现象，不给出买卖建议、目标价或预测，不构成投资建议。";

export function dailyDraftPrompt(date?: string | null): string {
  return `请复盘${date ? ` ${date} ` : "本页"}的龙虎榜每日榜单：结合本页提供的上榜股票、净买卖额、机构席位、上榜原因与数据缺口，梳理当日榜单结构、资金分歧和需要后续核验的事实。${LHB_DRAFT_RULES}`;
}

export function seatDraftPrompt(seatName: string): string {
  return `请基于本页数据分析龙虎榜席位「${seatName}」：结合席位摘要、席位风格（买入板位偏好、卖出节奏与可观察持有、分阶段变化）、上榜后溢价分布、偏爱股池与联动席位，并结合共同活动时间线（含卖出）区分事实与推断，归纳其历史行为特征、风格变化、样本局限与数据缺口。${LHB_DRAFT_RULES}`;
}

export function relationsDraftPrompt(seatName: string, windowDays: number = LHB_DEFAULT_WINDOW): string {
  return `请基于本页数据解读席位「${seatName}」在 ${windowDays} 个交易日时间窗内的联动席位：核对同天共同买入、之后 ${windowDays} 个交易日内跟随买入、之前 ${windowDays} 个交易日内领先买入的次数、平均滞后与示例，并结合共同活动时间线（含卖出）区分事实与推断，说明这只能作为公开数据的共现关系、不能证明席位协同。${LHB_DRAFT_RULES}`;
}

export function watchDraftPrompt(date?: string | null): string {
  return `请基于本页数据梳理${date ? ` ${date} ` : "当前"}关注席位的龙虎榜命中记录：逐席位核对当日交易、上榜原因与数据缺口，从复盘角度归纳关注席位的上榜特征。${LHB_DRAFT_RULES}`;
}

export const DRAFT_PROMPTS = {
  daily: dailyDraftPrompt,
  seat: seatDraftPrompt,
  relations: relationsDraftPrompt,
  watch: watchDraftPrompt,
} as const;

/* ---------------- 建议问题(中性复盘向,不写买卖倾向) ---------------- */

export const DAILY_AI_SUGGESTIONS = [
  "这份榜单里净买入与净卖出的结构有什么特征？",
  "机构专用席位上榜的股票与游资席位有何区别？",
  "哪些数据缺失或口径限制会影响结论？",
];

export const SEATS_AI_SUGGESTIONS = [
  "当前页席位的活跃度与净买卖分布有什么特征？",
  "这些席位的上榜天数与金额差异说明了什么？",
  "列表里有哪些数据缺口需要补查？",
];

export const SEAT_AI_SUGGESTIONS = [
  "该席位的席位风格（买入板位、卖出节奏、风格变化）与溢价分布有什么特征？",
  "偏爱股池里反复买入的股票有哪些共性与样本局限？",
  "联动席位的滞后天数应如何核对，有哪些数据缺口？",
];

export const WATCH_AI_SUGGESTIONS = [
  "关注席位当日命中的交易有哪些共同特征？",
  "哪些关注席位没有命中，可能是什么口径或数据原因？",
  "这份关注提醒里有哪些数据缺口需要补齐？",
];
