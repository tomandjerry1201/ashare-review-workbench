// 个股复盘（短线）:表格 / 图表 / 分时联动纯展示组件渲染断言 + 历史日期请求参数。
// 契约字段照后端视图 stock_review / stock_review_chart / stock_review_linkage。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import { backend } from "../src/verticals/finance/lib/backend.ts";

const noop = () => {};

/** 表头文字（按出现顺序） */
function headerLabels(html: string): string[] {
  const start = html.indexOf("<thead");
  const end = html.indexOf("</thead>");
  if (start < 0 || end < 0) return [];
  return [...html.slice(start, end).matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) => textOf(m[1] ?? ""));
}

const ROW_ZT: Record<string, unknown> = {
  code: "000001", name: "测试涨停", market: "SZ", industry: "电池",
  pct_chg: 10.0, close: 11.0, open: 10.1, high: 11.0, low: 10.05, pre_close: 10.0, avg_price: 10.6,
  amplitude: 9.5, turnover_rate: 12.34, volume: 12_340_000, amount: 130_000_000, volume_ratio: 2.5,
  open_auction_amount: 5_000_000, close_auction_amount: 3_000_000, auction_amount_ratio: 6.15,
  float_mv: 5_000_000_000, total_mv: 6_000_000_000, float_mv_source: "东财",
  is_st: false, limit_rule: "10cm", boards: 2, board_label: "2板", zt_stat: "2天2板", plate_type: "换手板",
  first_seal: "09:31:00", last_seal: "14:30:00", open_times: 1,
  seal_fund: 120_000_000, max_seal_fund: 150_000_000, seal_ratio: 8.5, seal_volume: 10_000_000,
  limit_up_amount: 80_000_000, reason: "锂电池+固态电池", reason_detail: "锂电池+固态电池+业绩预增",
  theme: "固态电池", close_check: null, prev_boards: null, consecutive_down: null,
};

// 大量字段为 null：界面必须显示「—」并说明缺失，不能填 0
const ROW_ZT_NULL: Record<string, unknown> = {
  ...ROW_ZT, code: "000002", name: "缺失样例", pct_chg: null, close: null, open: null, high: null, low: null,
  pre_close: null, avg_price: null, amplitude: null, turnover_rate: null, volume: null, amount: null,
  volume_ratio: null, open_auction_amount: null, close_auction_amount: null, auction_amount_ratio: null,
  float_mv: null, total_mv: null, boards: null, board_label: null, zt_stat: null, plate_type: null,
  first_seal: null, last_seal: null, open_times: null, seal_fund: null, seal_ratio: null,
  limit_up_amount: null, reason: null, reason_detail: null, theme: null, industry: null,
};

const ROW_ZB: Record<string, unknown> = {
  ...ROW_ZT, code: "000003", name: "炸板样例", industry: "电子", pct_chg: 5.5, close: 10.55,
  boards: null, board_label: null, zt_stat: null, first_seal: "10:00:00", last_seal: "13:00:00",
  open_times: 2, max_seal_fund: 50_000_000, seal_fund: null, seal_ratio: 3.2,
  limit_up_amount: 40_000_000, prev_boards: 3, reason: "炸板原因", reason_detail: "炸板原因明细",
};

const ROW_DT: Record<string, unknown> = {
  ...ROW_ZT, code: "000004", name: "跌停样例", industry: "地产", pct_chg: -10.0, close: 9.0,
  boards: null, board_label: null, zt_stat: null, first_seal: "09:30:00", last_seal: "14:50:00",
  open_times: 0, seal_fund: 20_000_000, seal_ratio: 2.1, theme: "短线主题", plate_type: "一字板",
  reason: "跌停原因", reason_detail: "跌停原因明细", consecutive_down: 3,
};

const ROW_ALL: Record<string, unknown> = {
  ...ROW_ZT, code: "000005", name: "全市场样例", pct_chg: 6.01, close: 10.6, limit_rule: "10cm",
  boards: null, board_label: null, zt_stat: null, first_seal: null, last_seal: null, open_times: null,
  seal_fund: null, seal_ratio: null, limit_up_amount: null, reason: null, reason_detail: null,
};

const COUNTS = { zt: 2, zb: 1, dt: 1, all: 3, up: 2, down: 1 };
const AUCTION_OK = { covered: true, last_date: "2026-10-09", note: "" };
const AUCTION_MISSING = { covered: false, last_date: "2026-10-08", note: "本地集合竞价表只到 10-08" };

const dataFor = (pool: string, rows: unknown[], extra: Record<string, unknown> = {}) => ({
  date: "2026-10-09", prev_date: "2026-10-08", pool, filter: "all", include_st: false,
  page: 1, page_size: 50, total: 120, total_pages: 3,
  counts: COUNTS, rows, auction: AUCTION_OK, source: "东财 / 本地行情库", gaps: ["有一项缺口说明"], generated_at: "2026-10-10T10:00:00Z",
  ...extra,
});

const STOCK_TABLE = "/src/verticals/finance/stockReview/StockTable.tsx";
const STOCK_CHART = "/src/verticals/finance/stockReview/StockChart.tsx";
const LINKAGE = "/src/verticals/finance/stockReview/LinkagePanel.tsx";

test("个股复盘表格：四个池页签与计数、列顺序参考情绪复盘三池、排序 aria-sort、格式化与红涨绿跌、三池表格样式", async () => {
  await withRenderer(async (r) => {
    const { StockReviewPanel } = await r.load(STOCK_TABLE);
    const props = {
      data: dataFor("zt", [ROW_ZT, ROW_ZT_NULL]), pool: "zt", filter: "all", pageSize: 50,
      sort: { key: "pct_chg", dir: "desc" }, selectedCode: "000001",
      onPoolChange: noop, onFilterChange: noop, onSort: noop, onSortReset: noop, onPageChange: noop, onPageSizeChange: noop, onSelect: noop,
    };
    const html = r.html(StockReviewPanel, props);
    const t = textOf(html);
    assert.match(html, /role="tablist" aria-label="股票池"/);
    assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>涨停/);
    assert.match(html, /role="tab"[^>]*aria-selected="false"[^>]*>炸板/);
    assert.match(html, /role="tab"[^>]*aria-selected="false"[^>]*>跌停/);
    assert.match(html, /role="tab"[^>]*aria-selected="false"[^>]*>全市场/);
    assert.match(t, /涨停 2/);
    assert.match(t, /炸板 1/);
    assert.match(t, /跌停 1/);
    assert.match(t, /全市场 3/);

    // 列顺序：基础行情列在前，各池专属列在后（和情绪复盘三池表格一致）
    const baseCols = ["代码", "名称", "涨幅%", "收盘", "开盘", "最高", "最低", "昨收", "均价", "振幅%", "换手率%", "成交量(万手)", "成交额", "量比", "竞价金额", "尾盘竞价金额", "竞价占比%", "流通市值", "总市值", "行业"];
    const ztCols = ["连板", "几天几板", "板型", "首封", "末封", "开板", "封单金额", "封成比", "涨停成交额", "涨停原因"];
    assert.deepEqual(headerLabels(html), [...baseCols, ...ztCols]);
    assert.doesNotMatch(t, /昨日板数/, "昨日板数是炸板专属列");

    // 复用情绪复盘三池表格样式：pool-scroll / pool-table / 吸顶表头 / 吸附列 / 滚动条交互
    assert.match(html, /class="pool-scroll max-h-\[32rem\] overflow-auto rounded-md border border-border\/50"/);
    assert.match(html, /class="pool-table w-full min-w-max text-\[12px\]" aria-label="个股复盘数据表"/);
    assert.match(html, /class="[^"]*sticky top-0 z-10 bg-card[^"]*"/);
    assert.match(html, /<th[^>]*class="[^"]*pool-sticky/);
    assert.match(html, /<td[^>]*class="[^"]*pool-sticky/);
    assert.match(html, /data-scrollbar-near="false"/);
    assert.match(html, /role="region" aria-label="个股复盘数据表（可横向滚动）"/);

    // 表头排序与 aria-sort
    assert.match(html, /aria-sort="descending"/);
    assert.match(t, /排序：\s*涨幅%\s*降序/);
    assert.match(html, /text-danger[^>]*>\+10\.00%/, "涨用红");
    // 格式化：金额亿/万、成交量万手、时间 HH:MM:SS、换手率/振幅 2 位
    assert.match(t, /\+10\.00%/);
    assert.match(t, /11\.00/);
    assert.match(t, /12\.34%/);
    assert.match(t, /9\.50%/);
    assert.match(t, /1\.30亿/);
    assert.match(t, /12\.34万手/);
    assert.match(t, /09:31:00/);
    assert.match(t, /14:30:00/);
    assert.match(t, /500\.0万/);
    assert.match(t, /300\.0万/);
    assert.match(t, /50\.00亿/);
    assert.match(t, /60\.00亿/);
    assert.match(t, /2板/);
    assert.match(t, /2天2板/);
    assert.match(t, /封单金额[^]*?1\.20亿/);
    assert.match(t, /换手率%/, "换手率列");
    assert.match(t, /成交量\(万手\)/, "成交量列写明万手");
    // null 显示「—」并带 title 说明；这一行没有任何 0 填充
    const rowNull = html.split("<tr").find((x) => x.includes("000002")) ?? "";
    assert.ok(rowNull, "渲染了缺失样例行");
    assert.match(rowNull, /—/);
    assert.match(rowNull, /title="收盘缺失（停牌或数据源缺口）"/);
    assert.match(rowNull, /title="封单金额缺失（停牌或数据源缺口）"/);
    assert.doesNotMatch(rowNull, /0\.00/, "null 不显示成 0");
    // 竞价表已覆盖但该行为空：title 用停牌/源缺口
    assert.match(rowNull, /title="竞价金额缺失（停牌或数据源缺口）"/);

    // 工具条：共 N 只 · 第 x/y 页、排序状态、每页下拉（默认 50）、Pagination 组件
    assert.match(t, /涨停池/);
    assert.match(t, /共 120 只 · 第 1\/3 页/);
    assert.match(html, /<select[^>]*aria-label="每页条数"/);
    assert.match(html, /<option value="50" selected="">50<\/option>/);
    assert.match(html, /<nav aria-label="个股复盘分页"/);
    assert.match(t, /第 1 \/ 3 页 · 共 120 条 · 每页 50 条/);
    const prevBtn = html.split("<button").find((x) => x.includes('aria-label="上一页"'))!;
    const nextBtn = html.split("<button").find((x) => x.includes('aria-label="下一页"'))!;
    assert.match(prevBtn, /disabled=""/, "第一页禁用上一页");
    assert.doesNotMatch(nextBtn, /disabled=""/, "第一页下一页可用");
    // 数据缺口与来源
    assert.match(t, /⚠️ 有一项缺口说明/);
    assert.match(t, /来源：东财 \/ 本地行情库/);

    // 分页边界：最后一页下一页禁用、上一页可用
    const lastHtml = r.html(StockReviewPanel, { ...props, data: dataFor("zt", [ROW_ZT], { page: 3, total_pages: 3 }) });
    const lastNext = lastHtml.split("<button").find((x) => x.includes('aria-label="下一页"'))!;
    const lastPrev = lastHtml.split("<button").find((x) => x.includes('aria-label="上一页"'))!;
    assert.match(lastNext, /disabled=""/, "最后一页禁用下一页");
    assert.doesNotMatch(lastPrev, /disabled=""/);
  });
});

test("ST 开关：默认剔除 ST（按钮未选中），选中后才显示 ST；计数与表格同口径由后端给", async () => {
  await withRenderer(async (r) => {
    const { StockReviewPanel, STOCK_REVIEW_CALIBER } = await r.load(STOCK_TABLE);
    assert.match(STOCK_REVIEW_CALIBER, /ST 股默认剔除/);
    assert.match(STOCK_REVIEW_CALIBER, /显示 ST/);
    const base = {
      data: dataFor("zt", [ROW_ZT]), pool: "zt", filter: "all", pageSize: 50, sort: null,
      onPoolChange: noop, onFilterChange: noop, onSort: noop, onPageChange: noop, onPageSizeChange: noop, onSelect: noop,
    };
    const off = r.html(StockReviewPanel, { ...base, includeSt: false, onIncludeStChange: noop });
    const offBtn = off.split("<button").find((x) => x.includes("显示 ST"))!;
    assert.ok(offBtn, "渲染了显示 ST 按钮");
    assert.match(offBtn, /aria-pressed="false"/);
    assert.match(offBtn, /title="默认剔除 ST 股；选中后显示 ST 股（页签计数、筛选与分页同步包含 ST）"/);

    const on = r.html(StockReviewPanel, { ...base, includeSt: true, onIncludeStChange: noop });
    const onBtn = on.split("<button").find((x) => x.includes("显示 ST"))!;
    assert.match(onBtn, /aria-pressed="true"/);
    assert.match(onBtn, /border-warning/);
  });
});

test("炸板 / 跌停专属列、红跌绿、空结果文案", async () => {
  await withRenderer(async (r) => {
    const { StockReviewPanel } = await r.load(STOCK_TABLE);
    const base = { filter: "all", pageSize: 50, sort: null, onPoolChange: noop, onFilterChange: noop, onSort: noop, onPageChange: noop, onPageSizeChange: noop, onSelect: noop };
    const zb = r.html(StockReviewPanel, { ...base, data: dataFor("zb", [ROW_ZB]), pool: "zb" });
    const zbt = textOf(zb);
    assert.deepEqual(headerLabels(zb), [
      "代码", "名称", "涨幅%", "收盘", "开盘", "最高", "最低", "昨收", "均价", "振幅%", "换手率%", "成交量(万手)", "成交额", "量比",
      "竞价金额", "尾盘竞价金额", "竞价占比%", "流通市值", "总市值", "行业",
      "昨日板数", "首封", "末封", "开板次数", "封单额", "封成比", "涨停成交额", "炸板原因",
    ]);
    assert.match(zbt, /5000\.0万/);
    assert.match(zb, /<span>3<\/span>/, "昨日板数 3");

    const dt = r.html(StockReviewPanel, { ...base, data: dataFor("dt", [ROW_DT]), pool: "dt" });
    const dtt = textOf(dt);
    assert.deepEqual(headerLabels(dt), [
      "代码", "名称", "涨幅%", "收盘", "开盘", "最高", "最低", "昨收", "均价", "振幅%", "换手率%", "成交量(万手)", "成交额", "量比",
      "竞价金额", "尾盘竞价金额", "竞价占比%", "流通市值", "总市值", "行业",
      "连续跌停", "首封", "末封", "开板次数", "封单金额", "封成比", "短线主题", "板型", "跌停原因",
    ]);
    assert.match(dt, /text-success[^>]*>-10\.00%/, "跌用绿");
    assert.match(dtt, /2000\.0万/, "封单金额 2000 万");
    // 跌停没有涨停的连板列
    assert.doesNotMatch(dtt, /几天几板/);

    // 空结果文案
    const emptyDt = textOf(r.html(StockReviewPanel, { ...base, data: dataFor("dt", [], { total: 0, total_pages: 0 }), pool: "dt" }));
    assert.match(emptyDt, /该日没有跌停股/);
    const emptyAllUp = textOf(r.html(StockReviewPanel, { ...base, data: dataFor("all", [], { total: 0, total_pages: 0, filter: "up" }), pool: "all", filter: "up" }));
    assert.match(emptyAllUp, /该日没有涨幅 >5% 的个股/);
  });
});

test("全市场：严格阈值文案（>5% 或 <-5%，正好 ±5% 不纳入）、三个筛选与计数、无首封/尾封/连板列", async () => {
  await withRenderer(async (r) => {
    const { StockReviewPanel } = await r.load(STOCK_TABLE);
    const html = r.html(StockReviewPanel, {
      data: dataFor("all", [ROW_ALL], { filter: "all" }), pool: "all", filter: "all", pageSize: 50, sort: null,
      onPoolChange: noop, onFilterChange: noop, onSort: noop, onPageChange: noop, onPageSizeChange: noop, onSelect: noop,
    });
    const t = textOf(html);
    assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>全市场/);
    assert.match(html, /role="group" aria-label="全市场涨跌幅筛选"/);
    assert.match(t, /全部\(>5% 或 <-5%\)/);
    assert.match(t, /涨幅 >5%/);
    assert.match(t, /跌幅 < -5%/);
    assert.match(t, /全市场只展示涨跌幅绝对值大于 5% 的个股/);
    assert.match(t, /正好 \+5% \/ -5% 以及中间的涨跌不在此页列出/);
    assert.match(t, /涨幅 >5% 2/);
    assert.match(t, /跌幅 < -5% 1/);
    assert.doesNotMatch(t, /≥\s*5%|≤\s*-?\s*5%|不低于|不高于/, "全市场严格阈值文案不能用 ≥ / ≤ 类说法");
    assert.deepEqual(headerLabels(html), [
      "代码", "名称", "涨幅%", "收盘", "开盘", "最高", "最低", "昨收", "均价", "振幅%", "换手率%", "成交量(万手)", "成交额", "量比",
      "竞价金额", "尾盘竞价金额", "竞价占比%", "流通市值", "总市值", "行业", "涨跌停规则", "|涨幅|%",
    ]);
    assert.doesNotMatch(t, /首封|末封|几天几板|连板/, "全市场不显示涨跌停专属列");
  });
});

test("全市场：不显示原因/封单等专属列；严格阈值边界不靠前端过滤（只展示后端返回）", async () => {
  await withRenderer(async (r) => {
    const { StockReviewPanel } = await r.load(STOCK_TABLE);
    const html = r.html(StockReviewPanel, {
      data: dataFor("all", [ROW_ALL]), pool: "all", filter: "all", pageSize: 50, sort: null,
      onPoolChange: noop, onFilterChange: noop, onSort: noop, onPageChange: noop, onPageSizeChange: noop, onSelect: noop,
    });
    const t = textOf(html);
    assert.doesNotMatch(t, /涨停原因|炸板原因|跌停原因|封单金额|封成比|涨停成交额/);
    assert.match(t, /6\.01%/);
    assert.match(t, /\|涨幅\|%/);
    assert.match(t, /涨跌停规则/);
  });
});

test("竞价表覆盖提示：covered=false 出现并包含 last_date；covered=true 不出现", async () => {
  await withRenderer(async (r) => {
    const { StockReviewPanel } = await r.load(STOCK_TABLE);
    const base = { pool: "zt", filter: "all", pageSize: 50, sort: null, onPoolChange: noop, onFilterChange: noop, onSort: noop, onPageChange: noop, onPageSizeChange: noop, onSelect: noop };
    const missingHtml = r.html(StockReviewPanel, { ...base, data: dataFor("zt", [ROW_ZT_NULL], { auction: AUCTION_MISSING }) });
    const mt = textOf(missingHtml);
    assert.match(missingHtml, /role="status"/);
    assert.match(mt, /本地集合竞价表覆盖至 2026-10-08/);
    assert.match(mt, /之后日期的早盘 \/ 尾盘竞价金额暂缺/);
    assert.match(mt, /09:30 \/ 15:00 分钟柱/);
    assert.match(mt, /本地集合竞价表只到 10-08/);
    assert.match(missingHtml, /title="竞价金额缺失（集合竞价表未覆盖该日（覆盖至 2026-10-08））"/);

    const okHtml = r.html(StockReviewPanel, { ...base, data: dataFor("zt", [ROW_ZT_NULL], { auction: AUCTION_OK }) });
    assert.doesNotMatch(textOf(okHtml), /本地集合竞价表覆盖至/);
    assert.match(okHtml, /title="竞价金额缺失（停牌或数据源缺口）"/);
  });
});

const CHART_INTRADAY = {
  date: "2026-10-08", code: "000001", name: "测试股票", mode: "intraday", resolution: "intraday",
  source: "local_minute", source_label: "东财分钟", cached: true, pre_close: 10.0, pct_chg: 2.5,
  bars: [
    { t: "09:30", o: 10.0, h: 10.1, l: 9.99, c: 10.05, v: 1_000_000, amount: 10_000_000, avg: 10.02 },
    { t: "09:31", o: 10.05, h: 10.2, l: 10.04, c: 10.15, v: 2_000_000, amount: 20_000_000, avg: 10.08 },
    { t: "13:00", o: 10.15, h: 10.3, l: 10.1, c: 10.25, v: 1_500_000, amount: 15_000_000, avg: 10.13 },
    { t: "15:00", o: 10.25, h: 10.26, l: 10.24, c: 10.25, v: 500_000, amount: 5_000_000, avg: 10.14 },
  ],
  auction: { open_amount: 1_000_000, close_amount: 2_000_000, source: "minute" },
  notes: ["成交量为分钟柱合计"], gaps: ["缺口示例"], generated_at: "2026-10-10T10:00:00Z",
};

const CHART_DAY = {
  ...CHART_INTRADAY, mode: "day", resolution: "day", source_label: "本地日线", cached: false,
  bars: CHART_INTRADAY.bars.map((b, i) => ({ ...b, t: `2026-10-0${i + 5}` })),
  auction: null,
};

test("图表卡片：四个模式文案、分时图 ariaLabel/说明/竞价/来源/缓存/notes，分时 option 含均价与昨收线", async () => {
  await withRenderer(async (r) => {
    const { StockChartCard, CHART_MODES, stockChartOption } = await r.load(STOCK_CHART);
    assert.deepEqual(CHART_MODES.map((m: { label: string }) => m.label), ["分时", "日K", "1分钟K", "5分钟K"]);
    const html = r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "测试股票", mode: "intraday", data: CHART_INTRADAY,
      loading: false, error: null, onModeChange: noop, onRetry: noop,
    });
    const t = textOf(html);
    for (const label of ["分时", "日K", "1分钟K", "5分钟K"]) assert.match(t, new RegExp(label), label);
    assert.match(html, /aria-label="图表模式"/);
    assert.match(html, /aria-pressed="true"[^>]*>分时/);
    assert.match(t, /测试股票/);
    assert.match(t, /000001/);
    assert.match(t, /2026-10-08/);
    assert.match(t, /昨收 10\.00/);
    assert.match(t, /涨跌幅 \+2\.50%/);
    assert.match(t, /来源 东财分钟/);
    assert.match(t, /缓存/);
    assert.match(t, /早盘竞价 100\.0万 · 尾盘竞价 200\.0万/);
    assert.match(html, /role="img" aria-label="测试股票 分时图"/);
    assert.match(t, /共 4 个数据点/);
    assert.match(t, /昨收 10\.00/);
    assert.match(t, /成交量为分钟柱合计/);
    assert.match(t, /⚠️ 缺口示例/);
    assert.match(t, /查看数据表：测试股票 分时（共 4 条）/);
    const option = stockChartOption(CHART_INTRADAY, { text: "#000", grid: "#111", axis: "#222", strong: "#333", primary: "#f00", benchmark: "#999", rise: "#e00", fall: "#0a0", neutral: "#eee", tooltipBg: "#fff", tooltipText: "#000" });
    const series = option.series as Array<Record<string, unknown>>;
    assert.equal(series[0]!.name, "价格");
    assert.equal(series[1]!.name, "均价");
    const markLine = (series[0] as { markLine?: { data?: { yAxis?: number }[] } }).markLine;
    assert.equal(markLine?.data?.[0]?.yAxis, 10, "以昨收为基准画虚线");
    assert.equal(series[2]!.name, "成交量");

    // 日K 模式：均线说明 + 均线序列
    const dayHtml = r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "测试股票", mode: "day", data: CHART_DAY,
      loading: false, error: null, onModeChange: noop, onRetry: noop,
    });
    assert.match(textOf(dayHtml), /均线为收盘价的简单移动平均/);
    assert.match(dayHtml, /aria-label="测试股票 日K图"/);
    const dayOption = stockChartOption(CHART_DAY, { text: "#000", grid: "#111", axis: "#222", strong: "#333", primary: "#f00", benchmark: "#999", rise: "#e00", fall: "#0a0", neutral: "#eee", tooltipBg: "#fff", tooltipText: "#000" });
    const daySeries = dayOption.series as Array<{ name?: string; type?: string }>;
    assert.ok(daySeries.some((s) => s.name === "MA5") && daySeries.some((s) => s.name === "MA20"));
    assert.ok(daySeries.some((s) => s.type === "candlestick"));

    // 1 分钟缺失以 5 分钟近似：要说明
    const degrade = r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "测试股票", mode: "m1",
      data: { ...CHART_INTRADAY, mode: "m1", resolution: "m5" }, loading: false, error: null,
    });
    assert.match(textOf(degrade), /1 分钟数据缺失，图内以 5 分钟数据近似/);
  });
});

test("图表空态 / 错误 / 未选股占位", async () => {
  await withRenderer(async (r) => {
    const { StockChartCard, StockChart } = await r.load(STOCK_CHART);
    const empty = textOf(r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "停牌股", mode: "intraday",
      data: { ...CHART_INTRADAY, bars: [] }, loading: false, error: null,
    }));
    assert.match(empty, /该股票在这一天没有可画的分时数据/);
    assert.doesNotMatch(empty, /查看数据表/);

    const errHtml = r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "测试", mode: "intraday", data: null, loading: false, error: "东财超时", onRetry: noop,
    });
    assert.match(errHtml, /role="alert"/);
    assert.match(textOf(errHtml), /图画不出来：东财超时/);
    assert.match(textOf(errHtml), /重新取/);

    const loading = textOf(r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "测试", mode: "intraday", data: null, loading: true, error: null,
    }));
    assert.match(loading, /正在取图…/);

    const placeholder = textOf(r.html(StockChart, { date: "2026-10-08", selected: null }));
    assert.match(placeholder, /点击表格中的股票查看分时 \/ 日K \/ 1分钟K \/ 5分钟K/);
  });
});

const LINKAGE_STAGE_SYNC = {
  id: "sync", label: "同步相关性", desc: "当日 1 分钟收益相关", status: "done", evidence_count: 1,
  text: "涨停池同步拉升[ev-aaaaaaaaaaaa]。",
  cited: [{ id: "ev-aaaaaaaaaaaa", line: "sync_corr = 0.62 [ev-aaaaaaaaaaaa]" }],
  audit: { total: 1, bound: 1, derived: 0, loose: 0, bad_math: [] },
};
const LINKAGE_STAGE_SEESAW = { id: "seesaw", label: "跷跷板", desc: "负相关 + 反向异动", status: "done", evidence_count: 0, text: "没有明显跷跷板。" };
const LINKAGE_STAGE_SUMMARY = { id: "summary", label: "汇总", desc: "最重要的几点", status: "done", evidence_count: 0, text: "同步性中等。" };
const LINKAGE_VERSION_LATE = {
  id: "v2", date: "2026-10-08", pool: "zt", ai: "Claude订阅", started_at: "2026-10-10T10:00:00.000Z",
  finished_at: "2026-10-10T10:05:00.000Z", created_at: "2026-10-10T10:05:00.000Z",
  sections: [LINKAGE_STAGE_SUMMARY, LINKAGE_STAGE_SYNC, LINKAGE_STAGE_SEESAW], gaps: ["1 分钟数据 09:45 缺一根"], settled: true,
};
const LINKAGE_VERSION_EARLY = {
  ...LINKAGE_VERSION_LATE, id: "v1", finished_at: "2026-10-10T09:00:00.000Z", created_at: "2026-10-10T09:00:00.000Z",
  sections: [{ ...LINKAGE_STAGE_SYNC, text: "旧版同步正文。" }],
};
const LINKAGE_BASE = {
  date: "2026-10-08", pool: "zt",
  sections: [
    { id: "sync", label: "同步相关性", desc: "当日 1 分钟收益相关" },
    { id: "seesaw", label: "跷跷板", desc: "负相关 + 反向异动" },
    { id: "summary", label: "汇总", desc: "最重要的几点" },
  ],
  versions: [LINKAGE_VERSION_EARLY, LINKAGE_VERSION_LATE], runs: [],
  meta: { pool_total: 69, local_minute_max_date: "2026-10-07", minute_source_note: "1 分钟数据来自本地分钟库" },
  method_note: "相关系数只说明同步性，不代表因果。", generated_at: "2026-10-10T10:06:00.000Z",
};

async function renderLinkage(r: { load: (p: string) => Promise<Record<string, any>>; html: (c: any, p: any) => string }, props: Record<string, unknown>) {
  const { LinkageView } = await r.load(LINKAGE);
  const { MemoryRouter } = await r.load("react-router-dom");
  return r.html(() => createElement(MemoryRouter, null, createElement(LinkageView, props)), {});
}

test("分时联动：非全市场面板显示说明/按钮/版本切换/段落引用核对与缺口方法说明；未配置提示去设置", async () => {
  await withRenderer(async (r) => {
    const html = await renderLinkage(r, { date: "2026-10-08", pool: "zt", data: LINKAGE_BASE, onStart: noop, onStop: noop });
    const t = textOf(html);
    assert.match(t, /分时联动 · AI 分析/);
    assert.match(t, /1 分钟收益/);
    assert.match(t, /同步相关性/);
    assert.match(t, /跷跷板/);
    assert.match(t, /不代表因果/);
    assert.match(t, /不构成投资建议/);
    assert.match(t, /再分析一版/);
    assert.match(t, /该池共 69 只/);
    assert.match(t, /本地分钟数据覆盖至 2026-10-07/);
    assert.match(t, /1 分钟数据来自本地分钟库/);
    assert.match(t, /这一天写过 2 版:/);
    assert.match(t, /10-10 18:05\(最新\)/);
    assert.match(t, /10-10 17:00/);
    assert.match(t, /Claude订阅 写 · 10-10 18:05 写完/);
    assert.match(t, /涨停池同步拉升 \[1\]/);
    assert.match(t, /查看依据\(1 条\)/);
    assert.match(t, /数字 1 个: 1 个对得上资料包/);
    assert.match(t, /同步性中等。/);
    assert.match(t, /1 分钟数据 09:45 缺一根/);
    assert.match(t, /方法说明：相关系数只说明同步性/);

    const older = textOf(await renderLinkage(r, { date: "2026-10-08", pool: "zt", data: LINKAGE_BASE, onStart: noop, pick: "v1", onPick: noop }));
    assert.match(older, /旧版同步正文/);
    assert.doesNotMatch(older, /涨停池同步拉升/, "选了旧版就不显示最新版正文");

    const empty = textOf(await renderLinkage(r, {
      date: "2026-10-08", pool: "zt", data: { ...LINKAGE_BASE, versions: [], runs: [] }, onStart: noop,
    }));
    assert.match(empty, /这一天还没有做过分时联动分析/);
    assert.match(empty, /让 AI 分析分时联动/);

    const need = await renderLinkage(r, {
      date: "2026-10-08", pool: "zt", data: { ...LINKAGE_BASE, versions: [], runs: [] }, onStart: noop, needConfig: true,
    });
    assert.match(textOf(need), /还没有接入 AI/);
    assert.match(textOf(need), /先到设置/);
    assert.match(need, /href="\/settings"/);

    const err = await renderLinkage(r, {
      date: "2026-10-08", pool: "zt", data: LINKAGE_BASE, onStart: noop, error: "模型超时", onRetry: noop,
    });
    assert.match(err, /role="alert"/);
    assert.match(textOf(err), /模型超时/);
  });
});

test("分时联动：运行中显示进度和停止，不显示再分析；纯展示组件对 pool=all 不渲染", async () => {
  await withRenderer(async (r) => {
    const run = {
      id: "run1", date: "2026-10-08", settled: true, ai: "Codex订阅版", started_at: "2026-10-10T10:10:00.000Z",
      finished_at: null, done: false, outcome: "running", saved_id: null, save_error: null, gaps: [],
      stages: [
        { ...LINKAGE_STAGE_SYNC, status: "done" },
        { id: "seesaw", label: "跷跷板", desc: "负相关 + 反向异动", status: "running", text: "", evidence_count: 0 },
        { id: "summary", label: "汇总", desc: "最重要的几点", status: "pending", text: "", evidence_count: 0 },
      ],
    };
    const running = await renderLinkage(r, {
      date: "2026-10-08", pool: "zt", data: { ...LINKAGE_BASE, versions: [LINKAGE_VERSION_LATE], runs: [run] }, onStart: noop, onStop: noop,
    });
    const t = textOf(running);
    assert.match(t, /正在写 1\/3 段/);
    assert.match(t, /停止/);
    assert.match(t, /Codex订阅版 写 · 10-10 18:10 开始/);
    assert.match(t, /涨停池同步拉升/);
    assert.match(t, /跷跷板[^]*?在写…/);
    assert.match(t, /汇总[^]*?排队中/);
    assert.doesNotMatch(t, /再分析一版/);

    const { LinkagePanel } = await r.load(LINKAGE);
    const all = r.html(LinkagePanel, { date: "2026-10-08", pool: "all" });
    assert.equal(all, "", "全市场不渲染分时联动面板");
  });
});

test("历史日期：表格 / 图表 / 分时联动三个 GET 接口都把 date 带上", async () => {
  const prev = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ date: "2026-10-08", rows: [], versions: [], runs: [] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await backend.stockReview({ date: "2026-10-08", pool: "zt", filter: "all", page: 2, page_size: 20, sort: "pct_chg", order: "desc" });
    await backend.stockReviewChart({ date: "2026-10-08", code: "000001", mode: "m1" });
    await backend.stockReviewLinkage({ date: "2026-10-08", pool: "zb" });
    await backend.stockReview({ date: "2026-10-08", pool: "zt", include_st: true });
    await backend.stockReview({ date: "2026-10-08", pool: "zt", include_st: false });
    assert.equal(urls.length, 5);
    assert.match(urls[0]!, /\/view\/stock_review\?/);
    assert.match(urls[0]!, /date=2026-10-08/);
    assert.match(urls[0]!, /pool=zt/);
    assert.match(urls[0]!, /filter=all/);
    assert.match(urls[0]!, /page=2/);
    assert.match(urls[0]!, /page_size=20/);
    assert.match(urls[0]!, /sort=pct_chg/);
    assert.match(urls[0]!, /order=desc/);
    assert.match(urls[1]!, /\/view\/stock_review_chart\?/);
    assert.match(urls[1]!, /date=2026-10-08/);
    assert.match(urls[1]!, /code=000001/);
    assert.match(urls[1]!, /mode=m1/);
    assert.match(urls[2]!, /\/view\/stock_review_linkage\?/);
    assert.match(urls[2]!, /date=2026-10-08/);
    assert.match(urls[2]!, /pool=zb/);
    assert.match(urls[3]!, /\/view\/stock_review\?/);
    assert.match(urls[3]!, /include_st=1/);
    assert.match(urls[4]!, /include_st=0/);
    // 不给 date 时前端不传 date，让后端解析默认复盘日
    await backend.stockReviewLinkage({ pool: "zt" });
    assert.equal(urls.length, 6);
    assert.match(urls[5]!, /\/view\/stock_review_linkage\?pool=zt$/);
    assert.doesNotMatch(urls[5]!, /date=/);
  } finally {
    globalThis.fetch = prev;
  }
});

test("默认选中：无选中 / 选中不在当前页 → 当前页第一只；已选中保持；用户手选不被自动覆盖", async () => {
  await withRenderer(async (r) => {
    const { pickDefaultSelected } = await r.load("/src/verticals/finance/stockReview/selection.ts");
    const rows = [{ code: "000001", name: "甲" }, { code: "000002", name: "乙" }];
    assert.deepEqual(pickDefaultSelected(rows, null), { code: "000001", name: "甲" }, "没有选中时选第一只");
    assert.deepEqual(pickDefaultSelected(rows, { code: "000002", name: "乙" }), { code: "000002", name: "乙" }, "选中的在当前页时保持");
    assert.deepEqual(pickDefaultSelected(rows, { code: "000009", name: "旧" }), { code: "000001", name: "甲" }, "选中的不在当前页时选第一只");
    assert.deepEqual(pickDefaultSelected(rows, { code: "000009", name: "旧" }, { keepUserPicked: true }), { code: "000009", name: "旧" }, "用户手选的不被覆盖（即使不在当前页）");
    assert.deepEqual(pickDefaultSelected([], null), null);
    assert.deepEqual(pickDefaultSelected([], { code: "000009", name: "旧" }), { code: "000009", name: "旧" });
    // 页面也导出同一个 helper（测试与外部引用）
    const page = await r.load("/src/verticals/finance/pages/StockReview.tsx");
    assert.equal(typeof page.pickDefaultSelected, "function");
  });
});

test("个股复盘：不再内嵌分时联动；工具区有分时联动链接；下方默认展示选中股的分时图", async () => {
  await withRenderer(async (r) => {
    const source = readFileSync(new URL("../src/verticals/finance/pages/StockReview.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(source, /LinkagePanel|linkageSummary|分时联动分析只对涨停/);
    const { StockReviewContent } = await r.load("/src/verticals/finance/pages/StockReview.tsx");
    const { MemoryRouter } = await r.load("react-router-dom");
    const data = dataFor("zt", [ROW_ZT, ROW_ZT_NULL]);
    const selected = { code: ROW_ZT.code as string, name: ROW_ZT.name as string };
    const html = r.html(() => createElement(MemoryRouter, null, createElement(StockReviewContent, {
      data, pool: "zt", filter: "all", pageSize: 50, sort: null, selected,
      linkageHref: "/stock-linkage?date=2026-10-09&pool=zt",
      onSelect: noop, onPoolChange: noop, onFilterChange: noop, onSort: noop, onSortReset: noop,
      onPageChange: noop, onPageSizeChange: noop,
    })), {});
    const t = textOf(html);
    assert.match(html, /href="\/stock-linkage\?date=2026-10-09(?:&amp;|&)pool=zt"/);
    assert.match(t, /分时联动 →/);
    assert.match(t, /默认展示当前页第一只的分时图/);
    assert.match(t, /点击表格任意一行切换股票/);
    // StockChart 收到 selected：卡片头部显示该股与日期，默认分时模式
    assert.match(t, /测试涨停/);
    assert.match(t, /000001/);
    assert.match(t, /2026-10-09/);
    assert.match(t, /正在取图…/);
    assert.match(html, /aria-pressed="true"[^>]*>分时/);
    assert.doesNotMatch(t, /分时联动 · AI 分析/, "个股复盘不再内嵌分时联动面板");
    assert.doesNotMatch(t, /全市场不提供/);

    // 全市场时链接指向默认涨停池
    const allHtml = r.html(() => createElement(MemoryRouter, null, createElement(StockReviewContent, {
      data: dataFor("all", [ROW_ALL]), pool: "all", filter: "all", pageSize: 50, sort: null, selected: null,
      linkageHref: "/stock-linkage?date=2026-10-09&pool=zt",
      onSelect: noop,
    })), {});
    assert.match(allHtml, /href="\/stock-linkage\?date=2026-10-09(?:&amp;|&)pool=zt"/);
  });
});

test("分时联动页纯展示：三池切换（无全市场）、口径说明；AI 上下文含摘要与边界", async () => {
  await withRenderer(async (r) => {
    const { LinkagePoolTabs, LinkageIntro, LINKAGE_NOTE } = await r.load("/src/verticals/finance/pages/StockLinkage.tsx");
    for (const phrase of ["1 分钟收益", "领先滞后", "同步", "跷跷板", "不代表因果", "不构成投资建议"]) {
      assert.ok(LINKAGE_NOTE.includes(phrase), `口径说明缺「${phrase}」`);
    }
    const intro = r.html(LinkageIntro, { pool: "zt", onPoolChange: noop });
    const t = textOf(intro);
    assert.match(intro, /role="tablist" aria-label="分时联动股票池"/);
    assert.match(intro, /role="tab"[^>]*aria-selected="true"[^>]*>涨停/);
    assert.match(intro, /role="tab"[^>]*aria-selected="false"[^>]*>炸板/);
    assert.match(intro, /role="tab"[^>]*aria-selected="false"[^>]*>跌停/);
    assert.doesNotMatch(t, /全市场/);
    assert.match(t, /分时联动/);
    assert.match(t, /分钟收益相关/);
    assert.match(t, /不代表因果/);
    assert.match(t, /不构成投资建议/);

    const zb = r.html(LinkagePoolTabs, { value: "zb" });
    assert.match(zb, /role="tab"[^>]*aria-selected="true"[^>]*>炸板/);
    assert.match(zb, /role="tab"[^>]*aria-selected="false"[^>]*>涨停/);

    const { stockLinkageAiContext } = await r.load("/src/verticals/finance/stockReview/context.ts");
    const ctx = stockLinkageAiContext({ date: "2026-10-08", pool: "zt", summary: "2026-10-08 涨停池分时联动：同步性中等。" });
    assert.match(ctx, /分时联动 2026-10-08 · 涨停池/);
    assert.match(ctx, /不代表因果/);
    assert.match(ctx, /当前分析摘要：2026-10-08 涨停池分时联动/);
  });
});


test("指标计算：MA/EMA/MACD/BOLL/KDJ/RSI 与 calc 口径一致，缺失不填 0", async () => {
  await withRenderer(async (r) => {
    const { sma, ema, macd, boll, kdj, rsi } = await r.load("/src/verticals/finance/stockReview/indicators.ts");
    const approx = (a: number | null, b: number, eps = 1e-9, msg = "") => {
      assert.ok(a !== null && Math.abs(a - b) < eps, `${msg} got ${a} expected ${b}`);
    };
    assert.deepEqual(sma([1, 2, 3, 4, 5], 2), [null, 1.5, 2.5, 3.5, 4.5]);
    assert.equal(sma([1, null, 3], 2)[2], null, "窗口内有缺失 → null");
    const e2 = ema([10, 11, 12], 2);
    approx(e2[0], 10);
    approx(e2[1], 10 + 2 / 3);
    approx(e2[2], (10 + 2 / 3) * 1 / 3 + 12 * 2 / 3);
    assert.equal(ema([10, 11], 0)[0], null);

    const closes = Array.from({ length: 40 }, (_, i) => i + 1);
    const m = macd(closes, 12, 26, 9);
    const e12 = ema(closes, 12), e26 = ema(closes, 26);
    approx(m.dif[39], e12[39] - e26[39]);
    approx(m.dea[39], ema(m.dif, 9)[39]);
    approx(m.hist[39], (m.dif[39] - m.dea[39]) * 2);
    assert.ok(m.dif.every((v: number | null) => v !== null), "EMA 以首值为种子，MACD 全程有值");
    assert.ok(m.hist[39] > 0, "单边上涨 DIF > DEA");

    const b = boll([1, 2, 3, 4, 5], 3, 2);
    assert.equal(b.middle[1], null, "不足周期给 null");
    approx(b.middle[4], 4);
    approx(b.upper[4], 4 + 2 * Math.sqrt(2 / 3));
    approx(b.lower[4], 4 - 2 * Math.sqrt(2 / 3));

    const k = kdj([1.5, 2.5, 3.5, 4.5], [0.5, 1.5, 2.5, 3.5], [1, 2, 3, 4], 3, 3, 3);
    assert.equal(k.k[1], null, "KDJ 前 n-1 根为 null");
    // i=2 窗口 0..2: high=3.5 low=0.5 close=3 → RSV=83.3333，K = 50*2/3 + RSV/3
    const rsv = (3 - 0.5) / (3.5 - 0.5) * 100;
    const k2 = 50 * 2 / 3 + rsv / 3;
    const d2 = 50 * 2 / 3 + k2 / 3;
    approx(k.k[2], k2);
    approx(k.d[2], d2);
    approx(k.j[2], 3 * k2 - 2 * d2);
    const flat = kdj([10, 10], [10, 10], [10, 10], 2, 3, 3);
    approx(flat.k[1], 50);
    approx(flat.d[1], 50);
    approx(flat.j[1], 50);

    const upR = rsi([1, 2, 3, 4, 5, 6, 7], 3);
    assert.equal(upR[2], null, "RSI 不足 period 个变动为 null");
    approx(upR[6], 100, 1e-9, "只涨不跌 RSI=100");
    const downR = rsi([7, 6, 5, 4, 3, 2, 1], 3);
    approx(downR[6], 0, 1e-9, "只跌不涨 RSI=0");
  });
});

test("图表 option：布林线 / MACD / KDJ / RSI / 均线可配置，dataZoom 支持滚轮缩放与拖拽平移", async () => {
  await withRenderer(async (r) => {
    const mod = await r.load(STOCK_CHART);
    const { stockChartOption, defaultChartSettings, sanitizeChartSettings, computeIndicators, intradayTickIndices } = mod;
    const palette = { text: "#000", grid: "#111", axis: "#222", strong: "#333", primary: "#f00", benchmark: "#999", rise: "#e00", fall: "#0a0", neutral: "#eee", tooltipBg: "#fff", tooltipText: "#000" };
    const bars = Array.from({ length: 40 }, (_, i) => ({
      t: `2026-10-0${(i % 9) + 1}`,
      o: 10 + i * 0.1, h: 10.2 + i * 0.1, l: 9.9 + i * 0.1, c: 10.1 + i * 0.1,
      v: 1_000_000 + i * 1000, amount: 10_000_000 + i * 1000, avg: 10 + i * 0.05,
    }));
    const data = { ...CHART_DAY, bars };
    const def = defaultChartSettings("day");
    assert.equal(def.ma, true);
    assert.equal(def.boll, false);
    assert.equal(def.volume, true);
    assert.equal(def.sub, "macd");

    const opt = stockChartOption(data, palette, { ...def, boll: true, ma: true, sub: "macd" }, { start: 20, end: 80 });
    const series = opt.series as Array<{ name?: string; type?: string; markLine?: unknown; xAxisIndex?: number }>;
    assert.ok(series.some((s) => s.name === "K 线"));
    assert.ok(series.some((s) => s.name === "MA5"));
    assert.ok(series.some((s) => s.name === "MA60"));
    assert.ok(series.some((s) => s.name === "BOLL(20,2) 上轨"));
    assert.ok(series.some((s) => s.name === "BOLL(20,2) 下轨"));
    assert.ok(series.some((s) => s.name === "成交量"));
    assert.ok(series.some((s) => s.name === "MACD DIF"));
    assert.ok(series.some((s) => s.name === "MACD DEA"));
    assert.ok(series.some((s) => s.name === "MACD 柱" && s.type === "bar"));
    assert.equal((opt.grid as unknown[]).length, 3, "主图 + 成交量 + 副图");
    const dz = opt.dataZoom as Array<Record<string, unknown>>;
    assert.equal(dz[0]!.type, "inside");
    assert.equal(dz[0]!.zoomOnMouseWheel, true, "滚轮缩放");
    assert.equal(dz[0]!.moveOnMouseMove, true, "拖拽平移");
    assert.equal(dz[0]!.start, 20);
    assert.equal(dz[0]!.end, 80);
    assert.equal(dz[1]!.type, "slider");

    const kdjOpt = stockChartOption(data, palette, { ...def, boll: false, sub: "kdj" });
    const kdjSeries = kdjOpt.series as Array<{ name?: string }>;
    assert.ok(kdjSeries.some((s) => s.name === "KDJ K"));
    assert.ok(kdjSeries.some((s) => s.name === "KDJ D"));
    assert.ok(kdjSeries.some((s) => s.name === "KDJ J"));
    assert.equal((kdjOpt.grid as unknown[]).length, 3);

    const rsiOpt = stockChartOption(data, palette, { ...def, sub: "rsi" });
    const rsiSeries = rsiOpt.series as Array<{ name?: string }>;
    assert.ok(rsiSeries.some((s) => s.name === "RSI6"));
    assert.ok(rsiSeries.some((s) => s.name === "RSI24"));

    const noVolNoSub = stockChartOption(data, palette, { ...def, volume: false, sub: "none" });
    assert.equal((noVolNoSub.grid as unknown[]).length, 1, "关掉成交量和副图只留主图");
    assert.ok(!(noVolNoSub.series as Array<{ name?: string }>).some((s) => s.name === "成交量"));

    // 分时默认不带 MA / 副图，符合传统分时；打开后也可叠加 BOLL / MACD
    const intradayDef = defaultChartSettings("intraday");
    assert.equal(intradayDef.ma, false);
    assert.equal(intradayDef.sub, "none");
    const intradayOpt = stockChartOption(CHART_INTRADAY, palette, intradayDef);
    const iSeries = intradayOpt.series as Array<{ name?: string }>;
    assert.deepEqual(iSeries.slice(0, 3).map((s) => s.name), ["价格", "均价", "成交量"]);
    assert.equal((intradayOpt.grid as unknown[]).length, 2);
    const intradayWithInd = stockChartOption(CHART_INTRADAY, palette, { ...intradayDef, ma: true, boll: true, sub: "macd" });
    const iAll = intradayWithInd.series as Array<{ name?: string }>;
    assert.ok(iAll.some((s) => s.name === "MA5"));
    assert.ok(iAll.some((s) => s.name === "BOLL(20,2) 上轨"));
    assert.ok(iAll.some((s) => s.name === "MACD DIF"));

    // 指标计算：数据不足返回 null，不造 0
    const short = computeIndicators(CHART_INTRADAY, { ...def, boll: true, sub: "rsi" });
    assert.equal(short.boll!.middle[3], null, "4 根数据不够 BOLL(20)");
    assert.ok(short.sub!.series.every((s: { values: Array<number | null> }) => s.values.every((v) => v === null)), "4 根数据不够 RSI(6)");

    // 配置清洗：越界参数夹紧，非法枚举回退
    const cleaned = sanitizeChartSettings({ ma: false, maPeriods: [-1, 5, 5, 999], boll: true, bollPeriod: 1, bollMult: 99, sub: "bogus", volume: false, macd: { fast: 0, slow: 300, signal: "x" }, kdj: { n: 0, k: 0, d: 0 }, rsiPeriods: [] }, def);
    assert.equal(cleaned.ma, false);
    assert.deepEqual(cleaned.maPeriods, [5], "越界周期丢弃，重复去重");
    assert.equal(cleaned.bollPeriod, 2);
    assert.equal(cleaned.bollMult, 5);
    assert.equal(cleaned.sub, def.sub);
    assert.equal(cleaned.volume, false);
    assert.equal(cleaned.macd.fast, 1);
    assert.equal(cleaned.macd.slow, 250);
    assert.equal(cleaned.macd.signal, def.macd.signal);
    assert.equal(cleaned.kdj.n, 1);
    assert.deepEqual(cleaned.rsiPeriods, def.rsiPeriods);

    // 分时关键刻度：09:30 / 10:30 / 11:30 / 13:00 / 14:00 / 15:00 附近
    const ticks = intradayTickIndices(CHART_INTRADAY.bars);
    assert.ok(ticks.size >= 2);
  });
});

test("图表卡片：指标设置 / 缩放按钮 / 最新行情条 / 指标读数与设置面板字段", async () => {
  await withRenderer(async (r) => {
    const { StockChartCard, IndicatorSettingsPanel, defaultChartSettings } = await r.load(STOCK_CHART);
    const html = r.html(StockChartCard, {
      date: "2026-10-08", code: "000001", name: "测试股票", mode: "day", data: CHART_DAY,
      loading: false, error: null, onModeChange: noop, onRetry: noop,
    });
    const t = textOf(html);
    assert.match(t, /指标设置/);
    assert.match(html, /aria-label="放大图表"/);
    assert.match(html, /aria-label="缩小图表"/);
    assert.match(html, /aria-label="重置缩放"/);
    assert.match(t, /滚轮缩放 · 拖拽平移 · 双击复位/);
    assert.match(t, /最新/);
    assert.match(t, /MA5/);
    assert.match(t, /MACD DIF/);
    assert.match(t, /布林线 BOLL|副图 MACD/);
    assert.match(t, /图表支持滚轮缩放、拖拽平移、底部滑条与双击复位/);

    const settings = { ...defaultChartSettings("day"), boll: true, sub: "macd" };
    const panel = r.html(IndicatorSettingsPanel, { settings, onChange: noop, onReset: noop, onClose: noop });
    const pt = textOf(panel);
    assert.match(panel, /role="group" aria-label="图表指标设置"/);
    assert.match(pt, /均线 MA/);
    assert.match(pt, /5 \/ 10 \/ 20 \/ 60/);
    assert.match(pt, /布林线 BOLL/);
    assert.match(pt, /周期/);
    assert.match(pt, /倍数/);
    assert.match(pt, /副图指标/);
    assert.match(panel, /<option value="none">无<\/option>/);
    assert.match(panel, /<option value="macd" selected="">MACD<\/option>/);
    assert.match(panel, /<option value="kdj">KDJ<\/option>/);
    assert.match(panel, /<option value="rsi">RSI<\/option>/);
    assert.match(pt, /快线/);
    assert.match(pt, /慢线/);
    assert.match(pt, /信号/);
    assert.match(pt, /成交量/);
    assert.match(pt, /恢复默认/);
    assert.match(panel, /aria-label="关闭指标设置"/);

    const kdjPanel = textOf(r.html(IndicatorSettingsPanel, {
      settings: { ...defaultChartSettings("day"), sub: "kdj" }, onChange: noop,
    }));
    assert.match(kdjPanel, /N/);
    assert.match(kdjPanel, /K 平滑/);
    assert.match(kdjPanel, /D 平滑/);
    assert.doesNotMatch(kdjPanel, /快线/);

    const rsiPanel = textOf(r.html(IndicatorSettingsPanel, {
      settings: { ...defaultChartSettings("day"), sub: "rsi" }, onChange: noop,
    }));
    assert.match(rsiPanel, /RSI1/);
    assert.match(rsiPanel, /RSI3/);
  });
});
