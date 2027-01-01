/**
 * 龙虎榜 · 席位详情。
 * 纯展示组件(SeatDetailView / 各 Section,可 SSR 测试) 与数据加载容器(SeatDetailTab)分开。
 * 席位变化时容器整体重挂(key=seat),子页签数据、筛选与双席位对比状态随之重置,旧请求随卸载中止。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Activity, ArrowLeft, ListFilter, Radar, RotateCcw, Star, TrendingUp, ZoomIn, ZoomOut } from "lucide-react";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { EmptyState } from "@/components/ui/Feedback";
import { StockLink } from "@/components/StockLink";
import { EChart, type ChartDataTable, type EChartInstance } from "@/components/ui/EChart";
import { PageTabs, type PageTab } from "@/components/ui/PageTabs";
import { Pagination } from "@/components/ui/Pagination";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { usePalette } from "@/components/ui/chartPalette";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { useAiDraft, useAiPage } from "../../../core/ai/pageContext";
import {
  BUY_TEXT, SELL_TEXT, errorText, formatCount, formatDate, formatLagDays, formatMoney, formatPct, formatPlainPct, formatRatePct, formatSignedMoney, moneyColor, pctColor, shareWidth, toYi,
} from "./format";
import { SEAT_GRANULARITIES, seatFlowPoints, zoomWindow, type SeatGranularity, type ZoomWindow } from "./seatFlow";
import { AiDraftButton, ErrorBlock, LoadableSlot, LoadingBlock, NotesList, SeatKindBadge, Section, SideBadge, StatCard, WatchButton } from "./Shared";
import { SeatSearchBox, SeatSearchResults, useSeatSearch } from "./SeatSearch";
import { SEAT_AI_SUGGESTIONS, relationsDraftPrompt, seatAiContext, seatDraftPrompt } from "./aiContext";
import {
  LHB_DEFAULT_WINDOW, LHB_WINDOWS,
  type LhbPairResult, type LhbRelatedSeat, type LhbSeatBuyStyle, type LhbSeatDetail, type LhbSeatRef,
  type LhbSeatRelationsResult, type LhbSeatSellStyle, type LhbSeatStylePeriod, type LhbSeatTradesResult,
  type LhbStat, type LhbStyleBucket, type LhbWatchRecord, type LhbWindow, type Loadable,
} from "./types";

const BTN = "inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50";
const ZOOM_BTN = "inline-flex items-center justify-center rounded-md border border-border/60 p-1.5 text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40";
const MIN_ZOOM_SPAN = 8;

const FLOW_WORD: Record<SeatGranularity, string> = { day: "日度", week: "周度", month: "月度" };
const FLOW_EMPTY: Record<SeatGranularity, string> = {
  day: "还没有日度上榜数据。",
  week: "还没有周度上榜数据。",
  month: "还没有月度上榜数据。",
};
const FLOW_FIRST_HEADER: Record<SeatGranularity, string> = { day: "日期", week: "周起始日", month: "月份" };

export type SeatSubTab = "trades" | "stocks" | "relations";
const SEAT_SUBS: PageTab<SeatSubTab>[] = [
  { key: "trades", label: "交易明细", icon: ListFilter },
  { key: "stocks", label: "偏爱股池", icon: Star },
  { key: "relations", label: "联动席位", icon: Radar },
];
const parseSub = (v: string | null): SeatSubTab => (v === "stocks" || v === "relations" ? v : "trades");

/* ---------------- 席位选择 ---------------- */

export interface SeatPickerProps {
  query: string;
  onQueryChange: (v: string) => void;
  onSearch: () => void;
  results: LhbSeatRef[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onPick: (seat: LhbSeatRef) => void;
  heading?: string;
}

export function SeatPickerView({ query, onQueryChange, onSearch, results, loading, error, onRetry, onPick, heading }: SeatPickerProps) {
  return (
    <div className="space-y-3">
      <Section title="选择席位" icon={Radar}>
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          输入席位简称或全名搜索；下面默认列出近期活跃席位，点一个进入席位详情（交易明细、偏爱股池、联动席位与双席位对比）。
        </p>
        <div className="space-y-2">
          <SeatSearchBox
            value={query}
            onChange={onQueryChange}
            onSubmit={onSearch}
            ariaLabel="搜索席位"
            placeholder="输入席位简称或全名，如 彩田路、湘江中路"
          />
          {error ? (
            <ErrorBlock title="席位搜索没取到" message={error} onRetry={onRetry} />
          ) : (
            <SeatSearchResults
              results={results}
              loading={loading}
              onPick={onPick}
              heading={heading ?? (query.trim() ? "搜索结果" : "近期活跃席位")}
              emptyText="没有匹配的席位"
            />
          )}
        </div>
      </Section>
      <p className="text-[11px] text-muted-foreground">
        找不到？也可以直接从 <Link to="/lhb/seats" className="text-primary hover:underline">席位列表</Link> 浏览全部席位。
      </p>
    </div>
  );
}

/* ---------------- 头部 / 摘要 / 图表 / 风格与溢价 ---------------- */

export interface SeatSwitchSearch {
  query: string;
  onQueryChange: (v: string) => void;
  onSubmit?: () => void;
  results: LhbSeatRef[];
  loading: boolean;
  error: string | null;
  onPick: (seat: LhbSeatRef) => void;
}

export interface SeatDetailHeaderProps {
  seat: LhbSeatRef;
  firstDate: string | null;
  lastDate: string | null;
  watched: boolean;
  watchPending?: boolean;
  watchError?: string | null;
  onToggleWatch?: () => void;
  onAiDraft?: (() => void) | null;
  switchSearch?: SeatSwitchSearch;
}

export function SeatDetailHeader({
  seat, firstDate, lastDate, watched, watchPending, watchError, onToggleWatch, onAiDraft, switchSearch,
}: SeatDetailHeaderProps) {
  return (
    <div className="glass p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/lhb/seats" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />席位列表
            </Link>
            <span className="text-muted-foreground/50" aria-hidden="true">/</span>
            <h2 className="text-lg font-semibold">{seat.short_name || seat.name}</h2>
            <SeatKindBadge kind={seat.kind} />
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{seat.name}</p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            首次上榜 <span className="font-mono text-foreground">{formatDate(firstDate)}</span>
            {" · "}最近上榜 <span className="font-mono text-foreground">{formatDate(lastDate)}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <AiDraftButton label="让 AI 分析该席位" onClick={onAiDraft} />
          <WatchButton watched={watched} pending={watchPending} name={seat.short_name || seat.name} onClick={onToggleWatch} />
        </div>
      </div>
      {watchError && <p role="alert" className="mt-2 text-xs text-warning">关注操作没成功：{watchError}</p>}
      {switchSearch && (
        <div className="mt-3 space-y-2 border-t border-border/60 pt-3">
          <SeatSearchBox
            value={switchSearch.query}
            onChange={switchSearch.onQueryChange}
            onSubmit={switchSearch.onSubmit}
            ariaLabel="切换席位"
            placeholder="切换席位：输入简称或全名搜索另一个席位"
          />
          {switchSearch.query.trim().length > 0 && (
            <SeatSearchResults
              results={switchSearch.results}
              loading={switchSearch.loading}
              error={switchSearch.error}
              onPick={switchSearch.onPick}
              heading="切换席位"
            />
          )}
        </div>
      )}
    </div>
  );
}

export function SeatSummaryCards({ detail }: { detail: LhbSeatDetail }) {
  const s = detail.summary;
  const st = detail.style;
  const hasStockCount = typeof s.stock_count === "number" && Number.isFinite(s.stock_count);
  const stockCountText = hasStockCount ? formatCount(s.stock_count) : formatCount(detail.top_stocks.length);
  const stockCountSub = hasStockCount
    ? "去重股票数（含买卖）"
    : `按偏爱股池统计${detail.top_stocks.length >= 30 ? " · 偏爱股池最多列 30 只" : ""}`;
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
      <StatCard label="上榜天数" value={formatCount(s.trade_days)} sub="有上榜记录的交易日数" />
      <StatCard label="涉及股票数" value={stockCountText} sub={stockCountSub} />
      <StatCard label="上榜事件数" value={formatCount(s.event_count)} sub="同一股票可按多条原因上榜" />
      <StatCard label="买入 / 卖出次数" value={`${formatCount(s.buy_count)} / ${formatCount(s.sell_count)}`} sub="买 / 卖" />
      <StatCard label="累计买入" value={<span data-side="buy" className={BUY_TEXT}>{formatMoney(s.buy_amount)}</span>} />
      <StatCard label="累计卖出" value={<span data-side="sell" className={SELL_TEXT}>{formatMoney(s.sell_amount)}</span>} />
      <StatCard label="累计净额" value={<span className={moneyColor(s.net_amount)}>{formatSignedMoney(s.net_amount)}</span>} />
      <StatCard label="平均上榜涨跌幅" value={<span className={pctColor(st.avg_pct_chg)}>{formatPct(st.avg_pct_chg)}</span>} sub="上榜当日涨跌幅均值" />
      <StatCard label="平均换手率" value={formatPlainPct(st.avg_turnover)} />
      <StatCard label="平均流通市值" value={formatMoney(st.avg_float_market_cap)} />
      <StatCard label="活跃月份数" value={formatCount(s.active_months)} sub="有上榜记录的月份数" />
    </div>
  );
}

/**
 * 席位买卖净额图:日 / 周 / 月切换 + 缩放(放大 / 缩小 / 重置)。
 * 买入红(palette.rise)、卖出绿(palette.fall)、净额折线用主色;默认月度。
 */
export function SeatFlowChart({ detail, initialGranularity = "month" }: {
  detail: LhbSeatDetail;
  /** 初始粒度(默认 month;测试可指定) */
  initialGranularity?: SeatGranularity;
}) {
  const palette = usePalette();
  const [granularity, setGranularity] = useState<SeatGranularity>(initialGranularity);
  const [zoom, setZoom] = useState<ZoomWindow>({ start: 0, end: 100 });
  const zoomRef = useRef<ZoomWindow>({ start: 0, end: 100 });
  const chartRef = useRef<EChartInstance | null>(null);

  const points = useMemo(() => seatFlowPoints(detail, granularity), [detail, granularity]);
  const canZoom = points.length > 1;
  const zoomSpan = zoom.end - zoom.start;
  const zoomInDisabled = !canZoom || zoomSpan <= MIN_ZOOM_SPAN;
  const zoomOutDisabled = !canZoom || zoomSpan >= 100;
  const resetDisabled = !canZoom || (zoom.start <= 0 && zoom.end >= 100);

  const handleReady = useCallback((chart: EChartInstance | null) => {
    const prev = chartRef.current;
    if (prev && prev !== chart) prev.off("datazoom");
    chartRef.current = chart;
    if (!chart) return;
    chart.on("datazoom", () => {
      const opt = chart.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> } | undefined;
      const dz = opt?.dataZoom?.[0];
      if (typeof dz?.start === "number" && typeof dz?.end === "number" && Number.isFinite(dz.start) && Number.isFinite(dz.end)) {
        const next = {
          start: Math.round(dz.start * 100) / 100,
          end: Math.round(dz.end * 100) / 100,
        };
        zoomRef.current = next;
        setZoom(next);
      }
    });
  }, []);

  const changeGranularity = (next: SeatGranularity) => {
    if (next === granularity) return;
    const reset = { start: 0, end: 100 };
    zoomRef.current = reset;
    setZoom(reset);
    setGranularity(next);
  };

  const applyZoom = (action: "in" | "out" | "reset") => {
    if (!canZoom) return;
    const next = zoomWindow(zoom, action, MIN_ZOOM_SPAN);
    if (next.start === zoom.start && next.end === zoom.end) return;
    zoomRef.current = next;
    setZoom(next);
    chartRef.current?.dispatchAction({ type: "dataZoom", start: next.start, end: next.end });
  };

  const option = useMemo(() => {
    const zoomEnabled = points.length > 1;
    const currentZoom = zoomRef.current;
    return {
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.tooltipBg,
        borderColor: palette.grid,
        textStyle: { color: palette.tooltipText },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const idx = Number((list[0] as { dataIndex?: number } | undefined)?.dataIndex);
          const p = Number.isInteger(idx) ? points[idx] : undefined;
          if (!p) return "";
          return [
            `<div style="margin-bottom:2px;font-weight:600">${p.fullLabel}</div>`,
            `买入：${formatMoney(p.buy_amount)}`,
            `卖出：${formatMoney(p.sell_amount)}`,
            `净额：${formatSignedMoney(p.net_amount)}`,
            `上榜 ${p.trade_days} 天 · ${p.events} 次`,
          ].join("<br/>");
        },
      },
      legend: { top: 0, right: 0, data: ["买入额", "卖出额", "净额"], textStyle: { color: palette.text } },
      grid: { left: 52, right: 16, top: 30, bottom: zoomEnabled ? 42 : 24 },
      xAxis: {
        type: "category",
        data: points.map((p) => p.label),
        axisLabel: { color: palette.text, fontSize: 10 },
        axisLine: { lineStyle: { color: palette.axis } },
      },
      yAxis: {
        type: "value",
        name: "亿元",
        nameTextStyle: { color: palette.text, fontSize: 10 },
        axisLabel: { color: palette.text, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.grid } },
      },
      ...(zoomEnabled
        ? {
          dataZoom: [
            { type: "inside", start: currentZoom.start, end: currentZoom.end, minValueSpan: 1 },
            { type: "slider", start: currentZoom.start, end: currentZoom.end, height: 14, bottom: 4, showDetail: false },
          ],
        }
        : {}),
      series: [
        { name: "买入额", type: "bar", data: points.map((p) => toYi(p.buy_amount)), itemStyle: { color: palette.rise }, barMaxWidth: 18 },
        { name: "卖出额", type: "bar", data: points.map((p) => toYi(p.sell_amount)), itemStyle: { color: palette.fall }, barMaxWidth: 18 },
        {
          name: "净额", type: "line", data: points.map((p) => toYi(p.net_amount)),
          itemStyle: { color: palette.primary }, lineStyle: { color: palette.primary, width: 2 }, symbolSize: 4,
        },
      ],
    };
  }, [points, palette]);

  const chartLabel = `${FLOW_WORD[granularity]}买卖净额`;
  const dataTable: ChartDataTable = {
    caption: chartLabel,
    headers: [FLOW_FIRST_HEADER[granularity], "买入额", "卖出额", "净额", "上榜天数", "上榜次数"],
    rows: points.map((p) => [
      p.fullLabel, formatMoney(p.buy_amount), formatMoney(p.sell_amount), formatSignedMoney(p.net_amount), p.trade_days, p.events,
    ]),
  };

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <SegmentedToggle
          label="买卖净额统计周期"
          value={granularity}
          options={SEAT_GRANULARITIES.map((g) => ({ key: g.key, label: g.label }))}
          onChange={changeGranularity}
        />
        <span className="text-[11px] text-muted-foreground">红 = 买入，绿 = 卖出</span>
        <div role="group" aria-label="买卖净额图缩放" className="ml-auto inline-flex items-center gap-1">
          <button
            type="button"
            aria-label="放大买卖净额图"
            title="放大买卖净额图（显示更少周期）"
            disabled={zoomInDisabled}
            onClick={() => applyZoom("in")}
            className={ZOOM_BTN}
          >
            <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="缩小买卖净额图"
            title="缩小买卖净额图（显示更多周期）"
            disabled={zoomOutDisabled}
            onClick={() => applyZoom("out")}
            className={ZOOM_BTN}
          >
            <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="重置买卖净额图缩放"
            title="重置缩放（显示全部周期）"
            disabled={resetDisabled}
            onClick={() => applyZoom("reset")}
            className={ZOOM_BTN}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
      {points.length === 0 ? (
        <p className="text-xs text-muted-foreground">{FLOW_EMPTY[granularity]}</p>
      ) : (
        <EChart
          key={granularity}
          option={option}
          height={280}
          ariaLabel={chartLabel}
          dataTable={dataTable}
          onReady={handleReady}
        />
      )}
    </div>
  );
}

/** 兼容旧引用:界面统一使用 SeatFlowChart */
export const MonthlyChart = SeatFlowChart;

const PREMIUM_HORIZONS: { key: "d1" | "d2" | "d5" | "d10"; label: string }[] = [
  { key: "d1", label: "上榜后 1 日" },
  { key: "d2", label: "上榜后 2 日" },
  { key: "d5", label: "上榜后 5 日" },
  { key: "d10", label: "上榜后 10 日" },
];

function HorizonCard({ label, stat }: { label: string; stat: LhbStat }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{label}</span>
        <span className={cn("font-mono text-base font-semibold", pctColor(stat.avg))}>{formatPct(stat.avg)}</span>
      </div>
      <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
        <span>中位数 <b className="font-mono text-foreground">{formatPct(stat.median)}</b></span>
        <span>胜率 <b className="font-mono text-foreground">{formatRatePct(stat.win_rate, 1)}</b></span>
        <span>样本数 <b className="font-mono text-foreground">{formatCount(stat.sample)}</b></span>
        <span>缺失数 <b className="font-mono text-foreground">{formatCount(stat.missing)}</b></span>
      </div>
    </div>
  );
}

export function PremiumSection({ premium }: { premium: LhbSeatDetail["premium"] }) {
  return (
    <Section title="赚钱效应与溢价" icon={TrendingUp}>
      <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">
        只统计该席位买入的股票-日；东财上榜后 N 日涨跌幅口径；每张卡片列出样本数 / 缺失数；仅为历史统计，不构成投资建议。
      </p>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {PREMIUM_HORIZONS.map((h) => <HorizonCard key={h.key} label={h.label} stat={premium[h.key]} />)}
      </div>
      {premium.note && <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{premium.note}</p>}
    </Section>
  );
}

function StyleMetric({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card/60 px-2.5 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={cn("mt-0.5 font-mono text-sm font-semibold", tone)}>{value}</div>
    </div>
  );
}

const STYLE_CATEGORY_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["first_board", "首板"],
  ["reversal_limit_up", "反包/弱转强"],
  ["one_to_two", "一进二"],
  ["two_to_three", "二进三"],
  ["high_board", "高标接力"],
  ["broken_board", "炸板/触板未封"],
  ["half_way", "半路/追涨"],
  ["dip", "低吸/其他"],
  ["deep_dip", "深水低吸/反核"],
];

const STYLE_CATEGORY_COLOR: Record<string, string> = {
  first_board: "bg-danger",
  reversal_limit_up: "bg-warning",
  one_to_two: "bg-primary",
  two_to_three: "bg-primary/60",
  high_board: "bg-info",
  broken_board: "bg-muted-foreground/70",
  half_way: "bg-muted-foreground/50",
  dip: "bg-muted-foreground/30",
  deep_dip: "bg-info/50",
};

const STYLE_BOARD_SHAPE_COLOR: Record<string, string> = {
  one_word: "bg-danger",
  t_board: "bg-warning",
  turnover_board: "bg-primary",
};

const HOLD_BAR_COLOR: Record<string, string> = {
  next_day: "bg-success",
  short: "bg-success/70",
  swing: "bg-success/40",
  unobserved: "bg-muted-foreground/30",
};

const SELL_DAY_BAR_COLOR: Record<string, string> = {
  limit_up: "bg-success",
  up: "bg-success/70",
  down: "bg-success/45",
  deep_down: "bg-success/25",
  flat: "bg-muted-foreground/40",
  unknown: "bg-muted-foreground/25",
};

const SAMPLE_CONFIDENCE_LABEL: Record<string, string> = {
  insufficient: "样本不足",
  low: "低可信",
  medium: "中等可信",
  medium_high: "中高可信",
  high: "高可信",
};

const GRANULARITY_LABEL: Record<string, string> = { month: "月", quarter: "季度", half_year: "半年" };

function styleTagClass(text: string): string {
  if (/混杂|分散|较少|暂无|无明显/.test(text)) return "border-warning/40 bg-warning/10 text-warning";
  if (/汇总通道/.test(text)) return "border-border/60 bg-muted/30 text-muted-foreground";
  return "border-primary/40 bg-primary/10 text-primary";
}

function StyleBucketList({ buckets, colors, hideZero = false, ariaLabel }: {
  buckets: LhbStyleBucket[];
  colors?: Record<string, string>;
  hideZero?: boolean;
  ariaLabel?: string;
}) {
  const list = hideZero ? buckets.filter((b) => b.count > 0) : buckets;
  if (!list.length) return <p className="text-[11px] text-muted-foreground">暂无数据。</p>;
  return (
    <ul className="space-y-1.5" aria-label={ariaLabel}>
      {list.map((b) => {
        const color = colors?.[b.key] ?? "bg-primary/70";
        return (
          <li key={b.key}>
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className={cn("inline-block h-2 w-2 shrink-0 rounded-sm", color)} aria-hidden="true" />
                <span className="truncate">{b.label || "—"}</span>
              </span>
              <span className="font-mono text-muted-foreground">{formatCount(b.count)} 次 · {formatRatePct(b.share, 1)}</span>
            </div>
            <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-muted/50" aria-hidden="true">
              <div className={cn("h-full rounded", color)} style={{ width: `${shareWidth(b.share)}%` }} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function PeriodStyleRow({ p }: { p: LhbSeatStylePeriod }) {
  const segments = p.categories.filter((c) => c.count > 0);
  return (
    <div className="grid gap-1 text-[11px] sm:grid-cols-[6rem_1fr_9rem] sm:items-center sm:gap-2">
      <span className="font-mono text-muted-foreground">{p.label}</span>
      <div
        className="flex h-2.5 w-full overflow-hidden rounded bg-muted/40"
        role="img"
        aria-label={`${p.label} 买入手法分布：${segments.map((c) => `${c.label} ${formatRatePct(c.share, 0)}`).join("、")}`}
      >
        {segments.map((c) => (
          <span
            key={c.key}
            className={cn("h-full", STYLE_CATEGORY_COLOR[c.key] ?? "bg-primary/70")}
            style={{ width: `${c.share * 100}%`, minWidth: c.share > 0 ? "2px" : undefined }}
            title={`${c.label}：${formatCount(c.count)} 次（${formatRatePct(c.share, 1)}）`}
          />
        ))}
      </div>
      <span className="font-mono text-muted-foreground sm:text-right">
        样本 {formatCount(p.buy_sample)} · 次日卖出 {formatRatePct(p.next_day_sell_rate, 0)}
        {p.buy_sample < 10 ? " · 观察" : ""}
      </span>
    </div>
  );
}

function BuyStyleBlock({ buy }: { buy: LhbSeatBuyStyle }) {
  const confidence = SAMPLE_CONFIDENCE_LABEL[buy.sample_confidence ?? ""] ?? "";
  const lowConfidence = buy.sample_confidence === "insufficient" || buy.sample_confidence === "low";
  const statusLine = buy.sample === 0
    ? "暂无买入样本"
    : buy.dominant_label
      ? `主导手法：${buy.dominant_label}（${formatRatePct(buy.dominant_share, 1)}）`
      : buy.mixed
        ? `风格混杂/分散，不以单一标签归纳${buy.top_label ? `；首位为「${buy.top_label}」${formatRatePct(buy.top_share, 1)}` : ""}`
        : buy.top_label
          ? `${lowConfidence ? "样本不足/有限，暂不归纳主导手法" : "未形成单一主导"}；首位：${buy.top_label}（${formatRatePct(buy.top_share, 1)}）`
          : "暂无买入样本";
  const shapes = buy.board_shapes ?? [];
  const shapeSample = buy.limit_up_shape_sample ?? 0;
  const bothCount = buy.both_side_count ?? null;
  const ditianCount = buy.ditian_count ?? null;
  const stShare = buy.st_share ?? null;
  return (
    <div className="rounded-lg border border-border/60 bg-card/40 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium">买入手法偏好</h3>
        <span className="text-[11px] text-muted-foreground">
          样本 {formatCount(buy.sample)} 次{confidence ? ` · ${confidence}` : ""}
          {buy.unmatched > 0 ? ` · 未计入 ${formatCount(buy.unmatched)} 条（无日线）` : ""}
        </span>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">{statusLine}</p>
      <div className="mt-2">
        <StyleBucketList buckets={buy.categories} colors={STYLE_CATEGORY_COLOR} ariaLabel="买入手法分布" />
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2">
        <StyleMetric label="涨停日买入占比" value={formatRatePct(buy.limit_up_share, 1)} />
        <StyleMetric label="涨停平均连板" value={buy.avg_limit_up_boards === null ? "—" : `${formatLagDays(buy.avg_limit_up_boards, 2)} 板`} />
        <StyleMetric label="参与当日最高板" value={formatRatePct(buy.leader_share, 1)} />
      </div>
      {shapeSample > 0 && shapes.length > 0 && (
        <div className="mt-3 border-t border-border/60 pt-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <p className="mb-1 text-[11px] text-muted-foreground">涨停日板型（样本 {formatCount(shapeSample)} 次）</p>
              <StyleBucketList buckets={shapes} colors={STYLE_BOARD_SHAPE_COLOR} hideZero ariaLabel="涨停日板型" />
            </div>
            <div>
              <p className="mb-1 text-[11px] text-muted-foreground">其他属性</p>
              <div className="grid grid-cols-2 gap-2">
                <StyleMetric
                  label={`同日双向榜${bothCount === null ? "" : `（${formatCount(bothCount)} 次）`}`}
                  value={formatRatePct(buy.both_side_share ?? null, 1)}
                />
                <StyleMetric label="20cm 占比" value={formatRatePct(buy.twenty_cm_share ?? null, 1)} />
                <StyleMetric label="次新股占比" value={formatRatePct(buy.new_stock_share ?? null, 1)} />
                <StyleMetric label="地天板次数" value={ditianCount === null ? "—" : `${formatCount(ditianCount)} 次`} />
                {stShare !== null && stShare > 0 && (
                  <StyleMetric label="ST 占比" value={formatRatePct(stShare, 1)} />
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{buy.note}</p>
    </div>
  );
}

function SellStyleBlock({ sell }: { sell: LhbSeatSellStyle }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card/40 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium">卖出节奏与可观察持有</h3>
        <span className="text-[11px] text-muted-foreground">
          卖出样本 {formatCount(sell.sample)} 次 · 买入样本 {formatCount(sell.buy_sample)} 次
        </span>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2">
        <StyleMetric
          label="可见次日卖出率"
          value={formatRatePct(sell.next_day_sell.rate, 1)}
          tone={sell.next_day_sell.rate !== null && sell.next_day_sell.rate >= 0.25 ? "text-warning" : undefined}
        />
        <StyleMetric label="平均可观察持有" value={sell.avg_hold_days === null ? "—" : `${formatLagDays(sell.avg_hold_days, 2)} 日`} />
        <StyleMetric label="中位可观察持有" value={sell.median_hold_days === null ? "—" : `${formatLagDays(sell.median_hold_days, 2)} 日`} />
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">
        买入后下一次进入卖出榜的间隔（次日卖出 {formatCount(sell.next_day_sell.count)} / {formatCount(sell.buy_sample)} 次买入）
      </p>
      <div className="mt-1">
        <StyleBucketList buckets={sell.hold_buckets} colors={HOLD_BAR_COLOR} ariaLabel="可观察持有间隔" />
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">卖出日状态（卖出当日行情）</p>
      <div className="mt-1">
        <StyleBucketList buckets={sell.sell_day_buckets} colors={SELL_DAY_BAR_COLOR} hideZero ariaLabel="卖出日状态" />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{sell.note}</p>
    </div>
  );
}

export function StyleSection({ style }: { style: LhbSeatDetail["style"] }) {
  const buy = style.buy_style;
  const sell = style.sell_style;
  const allPeriods = style.periods ?? [];
  const periods = allPeriods.filter((p) => p.buy_sample >= 5);
  const hiddenPeriods = allPeriods.length - periods.length;
  const drift = style.drift;
  const granLabel = GRANULARITY_LABEL[style.period_granularity ?? "half_year"] ?? "半年";
  const spanText = typeof style.period_span_months === "number" ? `样本区间 ${style.period_span_months} 个月` : "样本区间 —";
  const hasStyleDetail = Boolean(buy && sell && (buy.available || sell.available || buy.sample > 0 || sell.sample > 0));
  return (
    <Section title="席位风格" icon={Activity}>
      <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">
        席位是营业部通道，不代表固定个人，同一通道可能由不同资金使用，不同市场环境下手法也可能变化；以下按{ granLabel }自适应分段，只用单日榜的买入榜 / 卖出榜事件统计。
        只描述历史行为，不预测未来，不构成投资建议。
      </p>
      {buy && sell && hasStyleDetail ? (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-1.5" aria-label="席位风格标签">
            {buy.tags.map((t) => (
              <span key={`buy-${t}`} className={cn("rounded border px-1.5 py-0.5 text-[11px]", styleTagClass(t))}>{t}</span>
            ))}
            {sell.tags.map((t) => (
              <span key={`sell-${t}`} className={cn("rounded border px-1.5 py-0.5 text-[11px]", styleTagClass(t))}>{t}</span>
            ))}
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            <BuyStyleBlock buy={buy} />
            <SellStyleBlock sell={sell} />
          </div>
          <div className="mt-3 rounded-lg border border-border/60 bg-card/40 p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-medium">风格变化（按{granLabel}）</h3>
              <span className="text-[11px] text-muted-foreground">{spanText} · 最近阶段 vs 更早历史</span>
            </div>
            {drift && (
              <p className={cn(
                "mt-1 text-[11px] leading-relaxed",
                drift.detected || drift.level === "drift" || drift.level === "warning" ? "text-warning" : "text-muted-foreground",
              )}>
                {drift.note}
              </p>
            )}
            {periods.length > 0 ? (
              <div className="mt-2 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                  {STYLE_CATEGORY_KEYS.map(([key, label]) => (
                    <span key={key} className="inline-flex items-center gap-1">
                      <span className={cn("inline-block h-2 w-2 rounded-sm", STYLE_CATEGORY_COLOR[key])} aria-hidden="true" />{label}
                    </span>
                  ))}
                </div>
                {periods.map((p) => <PeriodStyleRow key={p.period} p={p} />)}
                {hiddenPeriods > 0 && (
                  <p className="text-[11px] text-muted-foreground">另有 {hiddenPeriods} 个时间段买入样本少于 5 次，未列出。</p>
                )}
              </div>
            ) : (
              <p className="mt-2 text-[11px] text-muted-foreground">暂无可展示的分阶段样本。</p>
            )}
          </div>
        </>
      ) : (
        <p role="status" className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
          {buy?.note || "暂无席位风格统计（历史库缺少日线 daily 数据）。"}
        </p>
      )}
      <details className="mt-4 rounded-lg border border-border/60 bg-card/30 p-3">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground">基础画像：板块分布与平均指标</summary>
        <div className="mt-3 grid gap-4 lg:grid-cols-2">
          <div>
            <p className="mb-1.5 text-xs font-medium">板块类型分布</p>
            {style.board_types.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">没有板块类型分布数据。</p>
            ) : (
              <ul className="space-y-1.5">
                {style.board_types.map((b, i) => (
                  <li key={`${b.label}-${i}`}>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span>{b.label || "—"}</span>
                      <span className="font-mono text-muted-foreground">{formatCount(b.count)} 次 · {formatRatePct(b.share, 1)}</span>
                    </div>
                    <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-muted/50" aria-hidden="true">
                      <div className="h-full rounded bg-primary/70" style={{ width: `${shareWidth(b.share)}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {style.labels.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {style.labels.map((l) => (
                  <span key={l.key} className="rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 text-[11px]">
                    <span className="text-muted-foreground">{l.label}：</span>{l.value}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div>
            <p className="mb-1.5 text-xs font-medium">平均指标</p>
            <div className="grid grid-cols-2 gap-2">
              <StyleMetric label="平均上榜涨跌幅" value={formatPct(style.avg_pct_chg)} tone={pctColor(style.avg_pct_chg)} />
              <StyleMetric label="平均换手率" value={formatPlainPct(style.avg_turnover)} />
              <StyleMetric label="平均流通市值" value={formatMoney(style.avg_float_market_cap)} />
              <StyleMetric label="平均买入额" value={formatMoney(style.avg_buy_amount)} tone={BUY_TEXT} />
              <StyleMetric label="平均净额" value={formatSignedMoney(style.avg_net_amount)} tone={moneyColor(style.avg_net_amount)} />
            </div>
          </div>
        </div>
      </details>
    </Section>
  );
}

/* ---------------- 交易明细 ---------------- */

export interface TradesSectionProps {
  controls: {
    side: "all" | "buy" | "sell";
    from: string | null;
    to: string | null;
    minDate?: string | null;
    maxDate?: string | null;
    state: Loadable<LhbSeatTradesResult>;
  };
  onSideChange: (side: "all" | "buy" | "sell") => void;
  onFromChange: (date: string | null) => void;
  onToChange: (date: string | null) => void;
  onPageChange: (page: number) => void;
  onRetry: () => void;
}

export function TradesSection({
  controls, onSideChange, onFromChange, onToChange, onPageChange, onRetry,
}: TradesSectionProps) {
  const invalidRange = Boolean(controls.from && controls.to && controls.from > controls.to);
  return (
    <Section
      title="交易明细"
      extra={<span>{controls.state.state === "done" ? `共 ${formatCount(controls.state.data.total)} 条` : ""}</span>}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedToggle
          label="交易方向"
          value={controls.side}
          options={[{ key: "all", label: "全部" }, { key: "buy", label: "买入" }, { key: "sell", label: "卖出" }]}
          onChange={onSideChange}
        />
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>从</span>
          <CalendarPicker
            ariaLabel="交易明细开始日期"
            title="选择开始日期"
            value={controls.from}
            onChange={onFromChange}
            min={controls.minDate ?? null}
            max={controls.maxDate ?? null}
            placeholder="开始日期"
            align="left"
          />
          <span>到</span>
          <CalendarPicker
            ariaLabel="交易明细结束日期"
            title="选择结束日期"
            value={controls.to}
            onChange={onToChange}
            min={controls.minDate ?? null}
            max={controls.maxDate ?? null}
            placeholder="结束日期"
            align="left"
          />
        </div>
        {(controls.from || controls.to) && (
          <button type="button" onClick={() => { onFromChange(null); onToChange(null); }} className={BTN}>清空日期</button>
        )}
      </div>
      {invalidRange ? (
        <p role="status" className="text-xs text-warning">开始日期不能晚于结束日期，请调整后再看。</p>
      ) : (
        <LoadableSlot state={controls.state} label="交易明细" onRetry={onRetry}>
          {(res) => res.trades.length === 0 ? (
            <EmptyState compact title="这个条件下没有交易记录" detail="换一个方向或日期范围，或清空筛选。" />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="data-table min-w-[1080px]">
                  <thead>
                    <tr>
                      <th scope="col">日期</th>
                      <th scope="col">股票</th>
                      <th scope="col">方向</th>
                      <th scope="col" className="text-right">买入额</th>
                      <th scope="col" className="text-right">卖出额</th>
                      <th scope="col" className="text-right">净额</th>
                      <th scope="col">上榜原因</th>
                      <th scope="col" className="text-right">当日涨跌</th>
                      <th scope="col" className="text-right">次日</th>
                      <th scope="col" className="text-right">5日</th>
                    </tr>
                  </thead>
                  <tbody>
                    {res.trades.map((t, i) => (
                      <tr key={`${t.date}-${t.code}-${i}`}>
                        <td className="whitespace-nowrap font-mono text-xs">
                          <Link to={`/lhb/daily?date=${encodeURIComponent(t.date)}`} className="text-primary hover:underline">{t.date}</Link>
                        </td>
                        <td>
                          {t.name ? <StockLink symbol={t.code} name={t.name} className="font-medium">{t.name}</StockLink> : <span className="text-muted-foreground">—</span>}
                          <span className="block font-mono text-[11px] text-muted-foreground">
                            <StockLink symbol={t.code} name={t.code}>{t.code}</StockLink>{t.board_type ? ` · ${t.board_type}` : ""}
                          </span>
                        </td>
                        <td><SideBadge side={t.side} /></td>
                        <td className={cn("text-right font-mono", BUY_TEXT)} data-side="buy">{formatMoney(t.buy_amount)}</td>
                        <td className={cn("text-right font-mono", SELL_TEXT)} data-side="sell">{formatMoney(t.sell_amount)}</td>
                        <td className={cn("text-right font-mono font-medium", moneyColor(t.net_amount))}>{formatSignedMoney(t.net_amount)}</td>
                        <td className="max-w-[16rem] text-xs">
                          <span>{t.primary_reason || t.reasons?.[0] || "—"}</span>
                          {(t.reasons?.length ?? 0) > 1 && (
                            <span className="ml-1 text-[10px] text-muted-foreground">共 {t.reasons.length} 条</span>
                          )}
                        </td>
                        <td className={cn("text-right font-mono", pctColor(t.pct_chg))}>{formatPct(t.pct_chg)}</td>
                        <td className={cn("text-right font-mono", pctColor(t.d1_chg))}>{formatPct(t.d1_chg)}</td>
                        <td className={cn("text-right font-mono", pctColor(t.d5_chg))}>{formatPct(t.d5_chg)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination
                className="mt-3"
                page={res.page}
                pageCount={res.page_count}
                total={res.total}
                pageSize={res.page_size}
                onChange={onPageChange}
                label="交易明细分页"
              />
            </>
          )}
        </LoadableSlot>
      )}
    </Section>
  );
}

/* ---------------- 偏爱股池 ---------------- */

export interface TopStocksSectionProps {
  stocks: LhbSeatDetail["top_stocks"];
  onlyRepeat: boolean;
  onToggleOnlyRepeat: () => void;
}

export function TopStocksSection({ stocks, onlyRepeat, onToggleOnlyRepeat }: TopStocksSectionProps) {
  const rows = onlyRepeat ? stocks.filter((s) => s.repeat_buy) : stocks;
  return (
    <Section
      title="偏爱股池"
      extra={(
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={onlyRepeat} onChange={onToggleOnlyRepeat} className="h-3.5 w-3.5" />
          只看反复买入
        </label>
      )}
    >
      <p className="mb-2 text-[11px] text-muted-foreground">
        按历史买入 / 卖出次数与净额汇总的常客股票；「反复买入」表示该席位多次买入同一只股票。
      </p>
      {rows.length === 0 ? (
        <EmptyState
          compact
          title={onlyRepeat ? "没有反复买入的股票" : "还没有偏爱股数据"}
          detail={onlyRepeat ? "取消「只看反复买入」查看全部。" : undefined}
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="data-table min-w-[900px]">
            <thead>
              <tr>
                <th scope="col">股票</th>
                <th scope="col" className="text-right">上榜次数</th>
                <th scope="col" className="text-right">买入次数</th>
                <th scope="col" className="text-right">卖出次数</th>
                <th scope="col" className="text-right">累计买入</th>
                <th scope="col" className="text-right">累计卖出</th>
                <th scope="col" className="text-right">净额</th>
                <th scope="col">首次 / 最近</th>
                <th scope="col">标记</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s, i) => (
                <tr key={`${s.code}-${i}`}>
                  <td>
                    {s.name ? <StockLink symbol={s.code} name={s.name} className="font-medium">{s.name}</StockLink> : <span className="text-muted-foreground">—</span>}
                    <span className="block font-mono text-[11px] text-muted-foreground"><StockLink symbol={s.code} name={s.code}>{s.code}</StockLink></span>
                  </td>
                  <td className="text-right font-mono" title="买入次数 + 卖出次数">{formatCount(s.buy_count + s.sell_count)}</td>
                  <td className="text-right font-mono">{formatCount(s.buy_count)}</td>
                  <td className="text-right font-mono">{formatCount(s.sell_count)}</td>
                  <td className={cn("text-right font-mono", BUY_TEXT)} data-side="buy">{formatMoney(s.total_buy)}</td>
                  <td className={cn("text-right font-mono", SELL_TEXT)} data-side="sell">{formatMoney(s.total_sell)}</td>
                  <td className={cn("text-right font-mono font-medium", moneyColor(s.net_amount))}>{formatSignedMoney(s.net_amount)}</td>
                  <td className="font-mono text-xs">
                    <span className="block">{formatDate(s.first_date)}</span>
                    <span className="block text-[11px] text-muted-foreground">{formatDate(s.last_date)}</span>
                  </td>
                  <td>
                    {s.repeat_buy && (
                      <span className="inline-flex rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">反复买入</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

/* ---------------- 联动席位 & 两个席位对比 ---------------- */

/** 「平均滞后 1.8 交易日 · 最大滞后 3 交易日」;旧数据缺字段时显示「—」 */
function lagSummary(avg: number | null | undefined, max: number | null | undefined): string {
  return `平均滞后 ${formatLagDays(avg)} 交易日 · 最大滞后 ${formatLagDays(max)} 交易日`;
}

function exampleText(e: LhbRelatedSeat["examples"][number]): string {
  const base = `${e.date} ${e.name || e.code}`;
  const parts: string[] = [];
  if (e.other_date && e.other_date !== e.date) parts.push(`对方 ${e.other_date}`);
  if (typeof e.lag_days === "number") parts.push(`滞后 ${formatLagDays(e.lag_days)} 交易日`);
  return parts.length ? `${base}（${parts.join("，")}）` : base;
}

function ExampleList({ examples }: { examples: LhbRelatedSeat["examples"] }) {
  if (!examples.length) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="text-[11px] text-muted-foreground">
      {examples.slice(0, 3).map(exampleText).join("；")}
    </span>
  );
}

function RelationGroup({ title, description, rows, emptyText }: {
  title: string;
  description: string;
  rows: LhbRelatedSeat[];
  emptyText: string;
}) {
  return (
    <div className="rounded-lg border border-border/60 p-3">
      <h3 className="text-xs font-semibold">{title}</h3>
      <p className="mt-0.5 text-[11px] text-muted-foreground">{description}</p>
      {rows.length === 0 ? (
        <p className="mt-2 text-[11px] text-muted-foreground">{emptyText}</p>
      ) : (
        <div className="mt-2 overflow-x-auto">
          <table className="data-table min-w-[720px]">
            <thead>
              <tr>
                <th scope="col">席位</th>
                <th scope="col" className="text-right">次数</th>
                <th scope="col" className="text-right">涉及股票</th>
                <th scope="col">平均 / 最大滞后</th>
                <th scope="col">最近日期</th>
                <th scope="col">示例</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.seat.id}-${i}`}>
                  <td>
                    <Link to={`/lhb/seat?seat=${encodeURIComponent(r.seat.id)}`} className="font-medium hover:text-primary">
                      {r.seat.short_name || r.seat.name}
                    </Link>
                    <span className="block text-[11px] text-muted-foreground">{r.seat.name}</span>
                    <SeatKindBadge kind={r.seat.kind} />
                  </td>
                  <td className="text-right font-mono">{formatCount(r.count)}</td>
                  <td className="text-right font-mono">{formatCount(r.common_stocks)}</td>
                  <td className="whitespace-nowrap text-xs">{lagSummary(r.avg_lag_days, r.max_lag_days)}</td>
                  <td className="whitespace-nowrap font-mono text-xs">{formatDate(r.last_date)}</td>
                  <td><ExampleList examples={r.examples} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export interface PairSearchState {
  query: string;
  onQueryChange: (v: string) => void;
  onSubmit?: () => void;
  results: LhbSeatRef[];
  loading: boolean;
  error: string | null;
}

export interface PairCompareProps {
  seatName: string;
  /** 当前联动时间窗(交易日);后端返回的 pair.window 优先,旧数据缺省时用它兜底 */
  windowDays: number;
  search: PairSearchState;
  otherSeat: LhbSeatRef | null;
  onPickOther: (seat: LhbSeatRef) => void;
  onClearOther: () => void;
  state: Loadable<LhbPairResult>;
  onRetry: () => void;
}

const TIMELINE_LABEL: Record<LhbPairResult["timeline"][number]["type"], string> = {
  same_day: "同天共同买入",
  a_to_b: "A→B 跟随买入",
  b_to_a: "B→A 跟随买入",
};

export function PairCompare({
  search, otherSeat, onPickOther, onClearOther, state, onRetry, windowDays,
}: PairCompareProps) {
  return (
    <Section title="两个席位对比" icon={Radar}>
      <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
        选择另一个席位，在 {windowDays} 个交易日时间窗内核对同天共同买入、A→B 跟随、B→A 跟随与共同买入过的股票，用来验证类似「彩田路 vs 湘江中路」的联动猜想。
        仅呈现历史公开数据里的共现关系，不代表席位之间存在协同或会继续同买，不构成投资建议。
      </p>
      <div className="space-y-2">
        <SeatSearchBox
          value={search.query}
          onChange={search.onQueryChange}
          onSubmit={search.onSubmit}
          ariaLabel="搜索对比席位"
          placeholder="输入第二个席位的简称或全名（如 湘江中路）"
          buttonLabel="查找"
        />
        {search.query.trim().length > 0 && (
          <SeatSearchResults
            results={search.results}
            loading={search.loading}
            error={search.error}
            onPick={onPickOther}
            heading="对比席位候选"
            pickedId={otherSeat?.id ?? null}
          />
        )}
        {otherSeat && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">当前对比</span>
            <span className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 font-medium text-primary">
              {otherSeat.short_name || otherSeat.name}（{otherSeat.name}）
            </span>
            <button type="button" onClick={onClearOther} className={BTN}>清除对比</button>
          </div>
        )}
      </div>
      {!otherSeat ? (
        <p className="mt-3 text-xs text-muted-foreground">
          还没有选择对比席位。选一个后查看同天共同买入、A→B 与 B→A 的跟随买入（当前时间窗 {windowDays} 个交易日）。
        </p>
      ) : (
        <div className="mt-3">
          <LoadableSlot state={state} label="席位联动对比" onRetry={onRetry}>
            {(pair) => {
              const effectiveWindow = pair.window ?? windowDays;
              const aName = pair.a.short_name || pair.a.name || "A";
              const bName = pair.b.short_name || pair.b.name || "B";
              return (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <h3 className="text-sm font-semibold">
                      {aName} vs {bName}
                    </h3>
                    <span className="text-[11px] text-muted-foreground">{pair.a.name} 与 {pair.b.name}</span>
                    <span className="rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      时间窗：{effectiveWindow} 个交易日
                    </span>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <StatCard
                      label="同天共同买入"
                      value={`${formatCount(pair.same_day.count)} 次`}
                      sub={`涉及 ${formatCount(pair.same_day.common_stocks)} 只 · ${lagSummary(pair.same_day.avg_lag_days, pair.same_day.max_lag_days)} · 最近 ${formatDate(pair.same_day.last_date)}`}
                    />
                    <StatCard
                      label="A→B 跟随买入"
                      value={`${formatCount(pair.a_to_b.count)} 次`}
                      sub={`${aName} 买入后 ${effectiveWindow} 个交易日内 ${bName} 买入 · 涉及 ${formatCount(pair.a_to_b.common_stocks)} 只 · ${lagSummary(pair.a_to_b.avg_lag_days, pair.a_to_b.max_lag_days)}`}
                    />
                    <StatCard
                      label="B→A 跟随买入"
                      value={`${formatCount(pair.b_to_a.count)} 次`}
                      sub={`${bName} 买入后 ${effectiveWindow} 个交易日内 ${aName} 买入 · 涉及 ${formatCount(pair.b_to_a.common_stocks)} 只 · ${lagSummary(pair.b_to_a.avg_lag_days, pair.b_to_a.max_lag_days)}`}
                    />
                  </div>
                  <div>
                    <h4 className="mb-1 text-xs font-medium">共同买入过的股票</h4>
                    {pair.common_stocks.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">两个席位没有共同买入过的股票。</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="data-table min-w-[600px]">
                          <thead>
                            <tr>
                              <th scope="col">股票</th>
                              <th scope="col" className="text-right">{aName} 买入次数</th>
                              <th scope="col" className="text-right">{bName} 买入次数</th>
                              <th scope="col">最近同日</th>
                            </tr>
                          </thead>
                          <tbody>
                            {pair.common_stocks.map((s, i) => (
                              <tr key={`${s.code}-${i}`}>
                                <td>
                                  {s.name ? <StockLink symbol={s.code} name={s.name} className="font-medium">{s.name}</StockLink> : <span className="text-muted-foreground">—</span>}
                                  <span className="block font-mono text-[11px] text-muted-foreground"><StockLink symbol={s.code} name={s.code}>{s.code}</StockLink></span>
                                </td>
                                <td className="text-right font-mono">{formatCount(s.a_buy_count)}</td>
                                <td className="text-right font-mono">{formatCount(s.b_buy_count)}</td>
                                <td className="font-mono text-xs">{formatDate(s.last_date)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                  <div>
                    <h4 className="mb-1 text-xs font-medium">共同股票池内两席位活动（含卖出）</h4>
                    {(() => {
                      const shared = Array.isArray(pair.shared_activity) ? pair.shared_activity : [];
                      if (!shared.length) {
                        return <p className="text-[11px] text-muted-foreground">该对比没有共同股票活动或席位为汇总通道。</p>;
                      }
                      const shown = shared.slice(0, 20);
                      return (
                        <>
                          <div className="overflow-x-auto">
                            <table className="data-table min-w-[980px]">
                              <thead>
                                <tr>
                                  <th scope="col">日期</th>
                                  <th scope="col">席位</th>
                                  <th scope="col">股票</th>
                                  <th scope="col">方向</th>
                                  <th scope="col" className="text-right">买入额</th>
                                  <th scope="col" className="text-right">卖出额</th>
                                  <th scope="col" className="text-right">净额</th>
                                  <th scope="col">上榜原因</th>
                                </tr>
                              </thead>
                              <tbody>
                                {shown.map((x, i) => {
                                  const sideName = x.seat === "a" ? aName : bName;
                                  const seatTag = x.seat === "a" ? "A" : "B";
                                  return (
                                    <tr key={`${x.date}-${x.seat}-${x.code}-${x.side}-${i}`}>
                                      <td className="whitespace-nowrap font-mono text-xs">{x.date}</td>
                                      <td>
                                        <span className="inline-flex items-center gap-1">
                                          <span className="rounded border border-border/60 bg-muted/30 px-1 text-[10px] text-muted-foreground">{seatTag}</span>
                                          <span className="font-medium">{sideName}</span>
                                        </span>
                                      </td>
                                      <td>
                                        {x.name ? <StockLink symbol={x.code} name={x.name} className="font-medium">{x.name}</StockLink> : <span className="text-muted-foreground">—</span>}
                                        <span className="block font-mono text-[11px] text-muted-foreground"><StockLink symbol={x.code} name={x.code}>{x.code}</StockLink></span>
                                      </td>
                                      <td><SideBadge side={x.side} /></td>
                                      <td className={cn("text-right font-mono", BUY_TEXT)} data-side="buy">{formatMoney(x.buy_amount)}</td>
                                      <td className={cn("text-right font-mono", SELL_TEXT)} data-side="sell">{formatMoney(x.sell_amount)}</td>
                                      <td className={cn("text-right font-mono font-medium", moneyColor(x.net_amount))}>{formatSignedMoney(x.net_amount)}</td>
                                      <td className="max-w-[16rem] text-xs">{x.primary_reason || "—"}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          {shared.length > 20 && (
                            <p className="mt-1 text-[11px] text-muted-foreground">
                              共 {formatCount(shared.length)} 条，仅显示最近 20 条，完整数据见 AI 上下文/接口。
                            </p>
                          )}
                        </>
                      );
                    })()}
                  </div>
                  <div>
                    <h4 className="mb-1 text-xs font-medium">最近联动时间线</h4>
                    {pair.timeline.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">暂无联动记录。</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="data-table min-w-[620px]">
                          <thead>
                            <tr>
                              <th scope="col">日期</th>
                              <th scope="col">股票</th>
                              <th scope="col">类型</th>
                              <th scope="col" className="text-right">滞后天数</th>
                              <th scope="col">对方日期</th>
                            </tr>
                          </thead>
                          <tbody>
                            {pair.timeline.map((t, i) => (
                              <tr key={`${t.date}-${t.code}-${t.type}-${i}`}>
                                <td className="whitespace-nowrap font-mono text-xs">{t.date}</td>
                                <td>
                                  {t.name ? <StockLink symbol={t.code} name={t.name}>{t.name}</StockLink> : "—"}{" "}
                                  <StockLink symbol={t.code} name={t.code} className="font-mono text-[11px] text-muted-foreground">{t.code}</StockLink>
                                </td>
                                <td className="text-xs">{TIMELINE_LABEL[t.type] ?? t.type}</td>
                                <td className="whitespace-nowrap text-right font-mono text-xs">
                                  {typeof t.lag_days === "number" ? `${formatLagDays(t.lag_days)} 交易日` : "—"}
                                </td>
                                <td className="font-mono text-xs">{t.b_date ?? "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                  <NotesList notes={pair.notes} />
                </div>
              );
            }}
          </LoadableSlot>
        </div>
      )}
    </Section>
  );
}

export interface SeatRelationsSectionProps {
  state: Loadable<LhbSeatRelationsResult>;
  onRetry: () => void;
  windowDays: number;
  onWindowChange: (window: LhbWindow) => void;
  onAiDraft?: (() => void) | null;
  pair: PairCompareProps;
}

export function SeatRelationsSection({
  state, onRetry, windowDays, onWindowChange, onAiDraft, pair,
}: SeatRelationsSectionProps) {
  return (
    <div className="space-y-3">
      <Section title="联动席位" icon={Radar} extra={<AiDraftButton label="让 AI 解读联动" onClick={onAiDraft} />}>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-muted-foreground">联动时间窗</span>
          <SegmentedToggle
            label="联动时间窗（交易日）"
            value={String(windowDays)}
            options={LHB_WINDOWS.map((n) => ({ key: String(n), label: `${n}日` }))}
            onChange={(v) => onWindowChange(Number(v) as LhbWindow)}
          />
          <span className="text-[11px] text-muted-foreground">
            统计口径：同天共同买入 / 之后 {windowDays} 个交易日内跟随买入 / 之前 {windowDays} 个交易日内领先买入。
          </span>
        </div>
        <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">
          按历史上榜记录归纳同天共同买入、之后 {windowDays} 个交易日内跟随买入、之前 {windowDays} 个交易日内领先买入的席位；只是公开数据的共现统计，不代表席位之间存在协同或未来会继续同买。
        </p>
        <LoadableSlot state={state} label="联动席位" onRetry={onRetry}>
          {(rel) => {
            const shownWindow = rel.window ?? windowDays;
            return (
              <div className="space-y-3">
                <RelationGroup
                  title="同天共同买入"
                  description="同一天也买入本席位买入股票的其他席位（同日，滞后 0 交易日）"
                  rows={rel.same_day}
                  emptyText="暂无同天共同买入记录。"
                />
                <RelationGroup
                  title="跟随买入"
                  description={`本席位买入后的 ${shownWindow} 个交易日内，其他席位也买入同一只股票`}
                  rows={rel.follows}
                  emptyText="暂无跟随买入记录。"
                />
                <RelationGroup
                  title="领先买入"
                  description={`其他席位在本席位买入前的 ${shownWindow} 个交易日内先买入同一只股票`}
                  rows={rel.leads}
                  emptyText="暂无领先买入记录。"
                />
                <NotesList notes={rel.notes} />
              </div>
            );
          }}
        </LoadableSlot>
      </Section>
      <PairCompare
        seatName={pair.seatName}
        windowDays={pair.windowDays}
        search={pair.search}
        otherSeat={pair.otherSeat}
        onPickOther={pair.onPickOther}
        onClearOther={pair.onClearOther}
        state={pair.state}
        onRetry={pair.onRetry}
      />
    </div>
  );
}

/* ---------------- 整页展示 ---------------- */

export interface SeatDetailViewProps {
  detail: LhbSeatDetail;
  sub: SeatSubTab;
  onSubChange: (sub: SeatSubTab) => void;
  watched: boolean;
  watchPending?: boolean;
  watchError?: string | null;
  onToggleWatch?: () => void;
  onAiDraftSeat?: (() => void) | null;
  switchSearch?: SeatSwitchSearch;
  trades: {
    side: "all" | "buy" | "sell";
    from: string | null;
    to: string | null;
    state: Loadable<LhbSeatTradesResult>;
    onSideChange: (side: "all" | "buy" | "sell") => void;
    onFromChange: (date: string | null) => void;
    onToChange: (date: string | null) => void;
    onPageChange: (page: number) => void;
    onRetry: () => void;
  };
  onlyRepeat: boolean;
  onToggleOnlyRepeat: () => void;
  relations: {
    state: Loadable<LhbSeatRelationsResult>;
    onRetry: () => void;
    windowDays: number;
    onWindowChange: (window: LhbWindow) => void;
    onAiDraft?: (() => void) | null;
  };
  pair: PairCompareProps;
}

export function SeatDetailView({
  detail, sub, onSubChange, watched, watchPending, watchError, onToggleWatch, onAiDraftSeat, switchSearch,
  trades, onlyRepeat, onToggleOnlyRepeat, relations, pair,
}: SeatDetailViewProps) {
  return (
    <div className="space-y-3">
      <SeatDetailHeader
        seat={detail.seat}
        firstDate={detail.summary.first_date}
        lastDate={detail.summary.last_date}
        watched={watched}
        watchPending={watchPending}
        watchError={watchError}
        onToggleWatch={onToggleWatch}
        onAiDraft={onAiDraftSeat}
        switchSearch={switchSearch}
      />
      <SeatSummaryCards detail={detail} />
      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="买卖净额" icon={Activity}>
          <SeatFlowChart detail={detail} />
        </Section>
        <PremiumSection premium={detail.premium} />
      </div>
      <StyleSection style={detail.style} />
      <PageTabs label="席位详情的分页" value={sub} onChange={onSubChange} options={SEAT_SUBS} />
      {sub === "trades" && (
        <TradesSection
          controls={{
            side: trades.side,
            from: trades.from,
            to: trades.to,
            minDate: detail.summary.first_date,
            maxDate: detail.summary.last_date,
            state: trades.state,
          }}
          onSideChange={trades.onSideChange}
          onFromChange={trades.onFromChange}
          onToChange={trades.onToChange}
          onPageChange={trades.onPageChange}
          onRetry={trades.onRetry}
        />
      )}
      {sub === "stocks" && (
        <TopStocksSection stocks={detail.top_stocks} onlyRepeat={onlyRepeat} onToggleOnlyRepeat={onToggleOnlyRepeat} />
      )}
      {sub === "relations" && (
        <SeatRelationsSection
          state={relations.state}
          onRetry={relations.onRetry}
          windowDays={relations.windowDays}
          onWindowChange={relations.onWindowChange}
          onAiDraft={relations.onAiDraft}
          pair={pair}
        />
      )}
      <NotesList notes={detail.notes} />
    </div>
  );
}

/* ---------------- 容器 ---------------- */

function SeatPickerContainer() {
  const navigate = useNavigate();
  useAiPage(null);
  const [query, setQuery] = useState("");
  const search = useSeatSearch(query, { enabled: true, pageSize: query.trim() ? 20 : 10, debounceMs: 300 });
  const pick = (seat: LhbSeatRef) => navigate(`/lhb/seat?seat=${encodeURIComponent(seat.id)}`);
  return (
    <SeatPickerView
      query={query}
      onQueryChange={setQuery}
      onSearch={search.reload}
      results={search.results}
      loading={search.loading}
      error={search.error}
      onRetry={search.reload}
      onPick={pick}
      heading={query.trim() ? "搜索结果" : "近期活跃席位"}
    />
  );
}

function SeatDetailContainer({ seat, sub, onSubChange }: {
  seat: string;
  sub: SeatSubTab;
  onSubChange: (sub: SeatSubTab) => void;
}) {
  const navigate = useNavigate();
  const draft = useAiDraft();
  const [detailState, setDetailState] = useState<Loadable<LhbSeatDetail>>({ state: "loading" });
  const [detailReload, setDetailReload] = useState(0);

  const [watched, setWatched] = useState<LhbWatchRecord[]>([]);
  const [watchPending, setWatchPending] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    backend.lhbWatch({}, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setWatched(Array.isArray(res.watched) ? res.watched : []); })
      .catch(() => { if (!ctl.signal.aborted) setWatched([]); });
    return () => ctl.abort();
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    setDetailState({ state: "loading" });
    backend.lhbSeat({ seat }, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setDetailState({ state: "done", data: res }); })
      .catch((e: unknown) => { if (!ctl.signal.aborted) setDetailState({ state: "failed", why: errorText(e) }); });
    return () => ctl.abort();
  }, [seat, detailReload]);

  const [switchQuery, setSwitchQuery] = useState("");
  const switchSearch = useSeatSearch(switchQuery, { enabled: switchQuery.trim().length > 0, pageSize: 20, debounceMs: 300 });

  const [tradesSide, setTradesSide] = useState<"all" | "buy" | "sell">("all");
  const [tradesFrom, setTradesFrom] = useState<string | null>(null);
  const [tradesTo, setTradesTo] = useState<string | null>(null);
  const [tradesPage, setTradesPage] = useState(1);
  const [tradesState, setTradesState] = useState<Loadable<LhbSeatTradesResult>>({ state: "idle" });
  const [tradesReload, setTradesReload] = useState(0);
  const invalidRange = Boolean(tradesFrom && tradesTo && tradesFrom > tradesTo);

  useEffect(() => {
    if (sub !== "trades" || invalidRange) return;
    const ctl = new AbortController();
    setTradesState({ state: "loading" });
    backend.lhbSeatTrades({
      seat,
      ...(tradesFrom ? { from: tradesFrom } : {}),
      ...(tradesTo ? { to: tradesTo } : {}),
      side: tradesSide,
      page: tradesPage,
      pageSize: 20,
    }, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setTradesState({ state: "done", data: res }); })
      .catch((e: unknown) => { if (!ctl.signal.aborted) setTradesState({ state: "failed", why: errorText(e) }); });
    return () => ctl.abort();
  }, [seat, sub, invalidRange, tradesFrom, tradesTo, tradesSide, tradesPage, tradesReload]);

  const [onlyRepeat, setOnlyRepeat] = useState(false);

  const [relationsWindow, setRelationsWindow] = useState<LhbWindow>(LHB_DEFAULT_WINDOW);
  const [relationsState, setRelationsState] = useState<Loadable<LhbSeatRelationsResult>>({ state: "idle" });
  const [relationsReload, setRelationsReload] = useState(0);
  useEffect(() => {
    if (sub !== "relations") return;
    const ctl = new AbortController();
    setRelationsState({ state: "loading" });
    backend.lhbSeatRelations({ seat, limit: 10, window: relationsWindow }, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setRelationsState({ state: "done", data: res }); })
      .catch((e: unknown) => { if (!ctl.signal.aborted) setRelationsState({ state: "failed", why: errorText(e) }); });
    return () => ctl.abort();
  }, [seat, sub, relationsReload, relationsWindow]);

  const [otherQuery, setOtherQuery] = useState("");
  const [otherSeat, setOtherSeat] = useState<LhbSeatRef | null>(null);
  const [pairState, setPairState] = useState<Loadable<LhbPairResult>>({ state: "idle" });
  const [pairReload, setPairReload] = useState(0);
  const otherSearch = useSeatSearch(otherQuery, { enabled: sub === "relations" && otherQuery.trim().length > 0, pageSize: 10, debounceMs: 300 });
  const currentSeatId = detailState.state === "done" ? detailState.data.seat.id : null;
  useEffect(() => {
    if (!otherSeat || !currentSeatId) return;
    const ctl = new AbortController();
    setPairState({ state: "loading" });
    backend.lhbPair({ a: currentSeatId, b: otherSeat.id, window: relationsWindow }, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setPairState({ state: "done", data: res }); })
      .catch((e: unknown) => { if (!ctl.signal.aborted) setPairState({ state: "failed", why: errorText(e) }); });
    return () => ctl.abort();
  }, [currentSeatId, otherSeat, pairReload, relationsWindow]);

  // 登记当前页给右上角「问 Agent」:数据未就绪传 null;key 按席位 + 子页签变化
  useAiPage(detailState.state === "done" ? {
    key: `lhb:seat:${detailState.data.seat.id}:${sub}`,
    title: `龙虎榜 · 席位 · ${detailState.data.seat.short_name || detailState.data.seat.name}`,
    context: seatAiContext(
      detailState.data,
      tradesState.state === "done" ? tradesState.data : null,
      relationsState.state === "done" ? relationsState.data : null,
      pairState.state === "done" ? pairState.data : null,
      relationsWindow,
    ),
    suggestions: SEAT_AI_SUGGESTIONS,
  } : null);

  const toggleWatch = async () => {
    if (!currentSeatId || watchPending) return;
    setWatchPending(true);
    setWatchError(null);
    try {
      const rec = watched.find((w) => w.seat_id === currentSeatId);
      await backend.lhbWatchAct(rec ? { action: "unwatch", id: rec.id } : { action: "watch", seat: currentSeatId });
      const fresh = await backend.lhbWatch({});
      setWatched(Array.isArray(fresh.watched) ? fresh.watched : []);
    } catch (e: unknown) {
      setWatchError(errorText(e));
    } finally {
      setWatchPending(false);
    }
  };

  if (detailState.state === "failed") {
    return <ErrorBlock title="席位详情没取到" message={detailState.why} onRetry={() => setDetailReload((n) => n + 1)} />;
  }
  if (detailState.state !== "done") return <LoadingBlock label="席位详情" />;
  const detail = detailState.data;
  const watchedFlag = watched.some((w) => w.seat_id === detail.seat.id);

  const switchPayload: SeatSwitchSearch = {
    query: switchQuery,
    onQueryChange: setSwitchQuery,
    onSubmit: switchSearch.reload,
    results: switchSearch.results.filter((s) => s.id !== detail.seat.id),
    loading: switchSearch.loading,
    error: switchSearch.error,
    onPick: (s) => navigate(`/lhb/seat?seat=${encodeURIComponent(s.id)}`),
  };

  const pairPayload: PairCompareProps = {
    seatName: detail.seat.short_name || detail.seat.name,
    windowDays: relationsWindow,
    search: {
      query: otherQuery,
      onQueryChange: setOtherQuery,
      onSubmit: otherSearch.reload,
      results: otherSearch.results.filter((s) => s.id !== detail.seat.id),
      loading: otherSearch.loading,
      error: otherSearch.error,
    },
    otherSeat,
    onPickOther: (s) => { setOtherSeat(s); setOtherQuery(""); },
    onClearOther: () => { setOtherSeat(null); setPairState({ state: "idle" }); },
    state: pairState,
    onRetry: () => setPairReload((n) => n + 1),
  };
  const seatName = detail.seat.name || detail.seat.short_name;

  return (
    <SeatDetailView
      detail={detail}
      sub={sub}
      onSubChange={onSubChange}
      watched={watchedFlag}
      watchPending={watchPending}
      watchError={watchError}
      onToggleWatch={() => { void toggleWatch(); }}
      onAiDraftSeat={draft ? () => draft(seatDraftPrompt(seatName)) : null}
      switchSearch={switchPayload}
      trades={{
        side: tradesSide,
        from: tradesFrom,
        to: tradesTo,
        state: tradesState,
        onSideChange: (next) => { setTradesSide(next); setTradesPage(1); },
        onFromChange: (d) => { setTradesFrom(d); setTradesPage(1); },
        onToChange: (d) => { setTradesTo(d); setTradesPage(1); },
        onPageChange: setTradesPage,
        onRetry: () => setTradesReload((n) => n + 1),
      }}
      onlyRepeat={onlyRepeat}
      onToggleOnlyRepeat={() => setOnlyRepeat((v) => !v)}
      relations={{
        state: relationsState,
        onRetry: () => setRelationsReload((n) => n + 1),
        windowDays: relationsWindow,
        onWindowChange: setRelationsWindow,
        onAiDraft: draft ? () => draft(relationsDraftPrompt(seatName, relationsWindow)) : null,
      }}
      pair={pairPayload}
    />
  );
}

export function SeatDetailTab() {
  const [params, setParams] = useSearchParams();
  const seat = (params.get("seat") ?? "").trim();
  const sub = parseSub(params.get("sub"));
  const changeSub = (next: SeatSubTab) => {
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      if (next === "trades") p.delete("sub"); else p.set("sub", next);
      return p;
    }, { replace: true });
  };
  if (!seat) return <SeatPickerContainer />;
  return <SeatDetailContainer key={seat} seat={seat} sub={sub} onSubChange={changeSub} />;
}
