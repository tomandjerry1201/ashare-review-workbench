/**
 * 个股复盘 · 图表卡片：分时 / 日K / 1分钟K / 5分钟K。
 * 拆成纯展示 StockChartCard（便于 SSR 测试）+ 容器 StockChart（取数、取消旧请求、旧结果不覆盖新图）。
 * 🔴 红涨绿跌；只画行情，不画买卖点；数据取不到 / bars 为空给明确空态，不画空图。
 */
import { useEffect, useMemo, useState } from "react";
import { CandlestickChart, Loader2 } from "lucide-react";
import { EChart, type ChartDataTable } from "@/components/ui/EChart";
import { GlassCard } from "@/components/ui/GlassCard";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { RetryButton } from "@/components/ui/Feedback";
import { usePalette } from "@/components/ui/chartPalette";
import type { ChartPalette } from "@/lib/backtestView";
import { backend } from "@/lib/backend";
import { cleanReason } from "@/shortline/api";
import { finite } from "@/shortline/format";
import { DASH, fmtAmount, fmtPct, fmtPrice, fmtVolumeHands, pctColor } from "./format";
import type { ChartBar, ChartMode, StockChartResult } from "./types";

export const CHART_MODES: { key: ChartMode; label: string }[] = [
  { key: "intraday", label: "分时" },
  { key: "day", label: "日K" },
  { key: "m1", label: "1分钟K" },
  { key: "m5", label: "5分钟K" },
];

export const chartModeLabel = (mode: ChartMode): string => CHART_MODES.find((m) => m.key === mode)?.label ?? mode;

/** 简单移动平均（收盘价）；不足周期或窗口内有缺失给 null */
export function sma(values: (number | null)[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period <= 0) return out;
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      const v = values[j];
      if (v === null || v === undefined || !Number.isFinite(v)) { ok = false; break; }
      sum += v;
    }
    if (ok) out[i] = sum / period;
  }
  return out;
}

const escape = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** 分钟时刻：后端给 "YYYY-MM-DD HH:MM"，x 轴/数据表显示 HH:MM；日K 原样 YYYY-MM-DD */
export function barLabel(t: string, mode: ChartMode): string {
  if (mode === "day") return t;
  const i = t.indexOf(" ");
  return i >= 0 ? t.slice(i + 1) : t;
}

function barNum(b: ChartBar, k: "o" | "h" | "l" | "c" | "v" | "avg" | "amount"): number | null {
  return finite(b[k]);
}

function tooltipRow(k: string, val: string, color?: string): string {
  return `<div style="display:flex;justify-content:space-between;gap:16px"><span style="opacity:.7">${escape(k)}</span><span style="font-variant-numeric:tabular-nums${color ? `;color:${color}` : ""}">${val}</span></div>`;
}

function intradayOption(data: StockChartResult, p: ChartPalette): Record<string, unknown> {
  const bars = data.bars ?? [];
  const times = bars.map((b) => b.t);
  const pre = finite(data.pre_close);
  const close = bars.map((b) => barNum(b, "c"));
  const avg = bars.map((b) => barNum(b, "avg"));
  const pct = close.map((c) => (c === null || pre === null || pre <= 0 ? null : (c / pre - 1) * 100));
  const prices = [...close, ...avg, ...(pre !== null ? [pre] : [])].filter((n): n is number => n !== null);
  let min = prices.length ? Math.min(...prices) : 0;
  let max = prices.length ? Math.max(...prices) : 1;
  if (max <= min) { min -= 0.1; max += 0.1; }
  else { const pad = (max - min) * 0.05; min -= pad; max += pad; }

  const vol = bars.map((b, i) => {
    const v = barNum(b, "v");
    const c = close[i] ?? null;
    const prev = i > 0 ? close[i - 1] ?? pre : pre;
    const up = c !== null && prev !== null ? c >= prev : true;
    return v === null ? "-" : { value: v, itemStyle: { color: up ? p.rise : p.fall, opacity: 0.7 } };
  });

  const tooltipFormatter = (params: unknown) => {
    const first = Array.isArray(params) ? params[0] : params;
    const i = first && typeof first === "object" && typeof (first as { dataIndex?: unknown }).dataIndex === "number"
      ? (first as { dataIndex: number }).dataIndex : -1;
    if (i < 0 || i >= bars.length) return "";
    const b = bars[i]!;
    const c = close[i] ?? null;
    const pc = pct[i] ?? null;
    const tone = pc === null ? p.tooltipText : pc > 0 ? p.rise : pc < 0 ? p.fall : p.tooltipText;
    return [
      `<div style="font-weight:600;margin-bottom:4px">${escape(b.t)}</div>`,
      tooltipRow("价格", fmtPrice(c), tone),
      tooltipRow("涨幅", pc === null ? DASH : `${pc > 0 ? "+" : ""}${pc.toFixed(2)}%`, tone),
      tooltipRow("均价", fmtPrice(avg[i] ?? null)),
      tooltipRow("成交量", fmtVolumeHands(b.v)),
      tooltipRow("成交额", fmtAmount(b.amount)),
    ].join("");
  };

  return {
    animation: false,
    legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 2, textStyle: { color: p.text, fontSize: 11 }, data: ["价格", "均价"] },
    axisPointer: { link: [{ xAxisIndex: "all" }], label: { backgroundColor: p.tooltipBg, color: p.tooltipText } },
    tooltip: {
      trigger: "axis", axisPointer: { type: "cross" }, formatter: tooltipFormatter,
      backgroundColor: p.tooltipBg, borderColor: p.axis, textStyle: { color: p.tooltipText, fontSize: 12 },
    },
    grid: [
      { left: 64, right: 60, top: 28, height: "56%" },
      { left: 64, right: 60, top: "72%", height: "16%" },
    ],
    xAxis: [
      { type: "category", data: times, boundaryGap: false, axisLine: { lineStyle: { color: p.axis } }, axisTick: { show: false },
        axisLabel: { show: false }, splitLine: { show: false } },
      { type: "category", gridIndex: 1, data: times, boundaryGap: false, axisLine: { lineStyle: { color: p.axis } },
        axisTick: { show: false }, axisLabel: { color: p.text, fontSize: 11 }, splitLine: { show: false } },
    ],
    yAxis: [
      { type: "value", gridIndex: 0, scale: true, min, max, axisLabel: { color: p.text, fontSize: 11, formatter: (x: number) => fmtPrice(x) },
        axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } } },
      { type: "value", gridIndex: 0, position: "right", min: pre !== null && pre > 0 ? ((min / pre) - 1) * 100 : undefined,
        max: pre !== null && pre > 0 ? ((max / pre) - 1) * 100 : undefined, show: pre !== null,
        axisLabel: {
          color: p.text, fontSize: 11,
          formatter: (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(2)}%`,
        },
        axisLine: { show: false }, splitLine: { show: false } },
      { type: "value", gridIndex: 1, splitNumber: 2, axisLabel: { color: p.text, fontSize: 11, formatter: (x: number) => fmtVolumeHands(x) },
        axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } } },
    ],
    series: [
      {
        name: "价格", type: "line", data: close.map((n) => n ?? "-"), showSymbol: false, smooth: false,
        lineStyle: { width: 1.5, color: p.primary }, itemStyle: { color: p.primary },
        ...(pre !== null ? {
          markLine: {
            silent: true, symbol: "none", lineStyle: { type: "dashed", color: p.benchmark },
            label: { formatter: `昨收 ${fmtPrice(pre)}`, color: p.text, fontSize: 10 },
            data: [{ yAxis: pre }],
          },
        } : {}),
      },
      {
        name: "均价", type: "line", data: avg.map((n) => n ?? "-"), showSymbol: false, smooth: false,
        lineStyle: { width: 1, color: p.benchmark }, itemStyle: { color: p.benchmark },
      },
      {
        name: "成交量", type: "bar", xAxisIndex: 1, yAxisIndex: 2, barMaxWidth: 6,
        data: vol,
      },
    ],
  };
}

function klineOption(data: StockChartResult, p: ChartPalette): Record<string, unknown> {
  const bars = data.bars ?? [];
  const n = bars.length;
  const labels = bars.map((b) => barLabel(b.t, data.mode));
  const closes = bars.map((b) => barNum(b, "c"));
  const candles = bars.map((b) => [barNum(b, "o") ?? "-", barNum(b, "c") ?? "-", barNum(b, "l") ?? "-", barNum(b, "h") ?? "-"]);
  const hasVolume = bars.some((b) => barNum(b, "v") !== null);
  const maPeriods = data.mode === "day" ? [5, 10, 20] : [5, 10];
  const ma = maPeriods.map((period) => ({ period, values: sma(closes, period) }));
  const MA_COLORS = ["#8b8f98", "#d4a017", "#a855f7"];
  const visible = 120;
  const startValue = Math.max(0, n - visible);

  const vol = bars.map((b) => {
    const v = barNum(b, "v");
    const o = barNum(b, "o");
    const c = barNum(b, "c");
    const up = o !== null && c !== null ? c >= o : true;
    return v === null ? "-" : { value: v, itemStyle: { color: up ? p.rise : p.fall, opacity: 0.7 } };
  });

  const series: Record<string, unknown>[] = [
    {
      name: "K 线", type: "candlestick", data: candles, barMaxWidth: 14,
      itemStyle: { color: p.rise, color0: p.fall, borderColor: p.rise, borderColor0: p.fall },
    },
    ...ma.map((m, i) => ({
      name: `MA${m.period}`, type: "line", data: m.values.map((x) => x ?? "-"), showSymbol: false, smooth: false,
      lineStyle: { width: 1, color: MA_COLORS[i % MA_COLORS.length] }, itemStyle: { color: MA_COLORS[i % MA_COLORS.length] },
    })),
  ];
  if (hasVolume) series.push({
    name: "成交量", type: "bar", xAxisIndex: 1, yAxisIndex: 1, barMaxWidth: 14, data: vol,
  });

  const tooltipFormatter = (params: unknown) => {
    const first = Array.isArray(params) ? params[0] : params;
    const i = first && typeof first === "object" && typeof (first as { dataIndex?: unknown }).dataIndex === "number"
      ? (first as { dataIndex: number }).dataIndex : -1;
    if (i < 0 || i >= n) return "";
    const b = bars[i]!;
    const o = barNum(b, "o"), h = barNum(b, "h"), l = barNum(b, "l"), c = barNum(b, "c");
    const tone = o !== null && c !== null ? (c > o ? p.rise : c < o ? p.fall : p.tooltipText) : p.tooltipText;
    return [
      `<div style="font-weight:600;margin-bottom:4px">${escape(b.t)}</div>`,
      tooltipRow("开盘", fmtPrice(o)), tooltipRow("最高", fmtPrice(h)), tooltipRow("最低", fmtPrice(l)),
      tooltipRow("收盘", fmtPrice(c), tone),
      ...(hasVolume ? [tooltipRow("成交量", fmtVolumeHands(b.v)), tooltipRow("成交额", fmtAmount(b.amount))] : []),
      ...(barNum(b, "avg") !== null ? [tooltipRow("均价", fmtPrice(b.avg ?? null))] : []),
      ...ma.map((m) => tooltipRow(`MA${m.period}`, fmtPrice(m.values[i] ?? null))),
    ].join("");
  };

  const axisLabel = { color: p.text, fontSize: 11 };
  return {
    animation: false,
    legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 2, textStyle: { color: p.text, fontSize: 11 }, data: ma.map((m) => `MA${m.period}`) },
    axisPointer: { link: [{ xAxisIndex: "all" }], label: { backgroundColor: p.tooltipBg, color: p.tooltipText } },
    tooltip: {
      trigger: "axis", axisPointer: { type: "cross" }, formatter: tooltipFormatter,
      backgroundColor: p.tooltipBg, borderColor: p.axis, textStyle: { color: p.tooltipText, fontSize: 12 },
    },
    grid: hasVolume
      ? [{ left: 60, right: 16, top: 28, height: "56%" }, { left: 60, right: 16, top: "72%", height: "14%" }]
      : [{ left: 60, right: 16, top: 28, bottom: 64 }],
    xAxis: [
      { type: "category", data: labels, boundaryGap: true, axisLine: { lineStyle: { color: p.axis } }, axisTick: { show: false },
        axisLabel: hasVolume ? { show: false } : axisLabel, splitLine: { show: false } },
      ...(hasVolume ? [{
        type: "category", gridIndex: 1, data: labels, boundaryGap: true, axisLine: { lineStyle: { color: p.axis } },
        axisTick: { show: false }, axisLabel, splitLine: { show: false },
      }] : []),
    ],
    yAxis: [
      { type: "value", scale: true, axisLabel: { ...axisLabel, formatter: (x: number) => fmtPrice(x) },
        axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } } },
      ...(hasVolume ? [{
        type: "value", gridIndex: 1, splitNumber: 2, axisLabel: { ...axisLabel, formatter: (x: number) => fmtVolumeHands(x) },
        axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } },
      }] : []),
    ],
    dataZoom: [
      { type: "inside", xAxisIndex: hasVolume ? [0, 1] : [0], startValue, endValue: n - 1, zoomOnMouseWheel: "ctrl", moveOnMouseWheel: false },
      { type: "slider", xAxisIndex: hasVolume ? [0, 1] : [0], startValue, endValue: n - 1, height: 18, bottom: 8,
        borderColor: p.axis, textStyle: { color: p.text } },
    ],
    series,
  };
}

export function stockChartOption(data: StockChartResult, palette: ChartPalette): Record<string, unknown> {
  return data.mode === "intraday" ? intradayOption(data, palette) : klineOption(data, palette);
}

/** 可展开的数据表：日K全量，分钟/分时只列前 60 行（并在标题里说明） */
export function chartDataTable(data: StockChartResult): ChartDataTable {
  const bars = data.bars ?? [];
  const isMinute = data.mode !== "day";
  const limit = isMinute ? 60 : bars.length;
  const shown = bars.slice(0, limit);
  const pre = finite(data.pre_close);
  const headers = data.mode === "intraday"
    ? ["时间", "价格", "涨幅%", "均价", "成交量(万手)", "成交额"]
    : ["时间", "开盘", "最高", "最低", "收盘", "成交量(万手)", "成交额"];
  const rows = shown.map((b) => {
    const c = barNum(b, "c");
    if (data.mode === "intraday") {
      const pc = c !== null && pre !== null && pre > 0 ? ((c / pre - 1) * 100) : null;
      return [b.t, fmtPrice(c), pc === null ? DASH : fmtPct(pc), fmtPrice(barNum(b, "avg")),
        fmtVolumeHands(b.v), fmtAmount(b.amount)];
    }
    return [b.t, fmtPrice(barNum(b, "o")), fmtPrice(barNum(b, "h")), fmtPrice(barNum(b, "l")), fmtPrice(c),
      fmtVolumeHands(b.v), fmtAmount(b.amount)];
  });
  const extra = bars.length > limit ? `，仅列前 ${limit} 条` : "";
  return {
    caption: `${data.name || data.code} ${chartModeLabel(data.mode)}（共 ${bars.length} 条${extra}）`,
    headers,
    rows,
  };
}

export interface StockChartCardProps {
  date: string;
  code: string;
  name?: string | null;
  mode: ChartMode;
  onModeChange?: (mode: ChartMode) => void;
  data?: StockChartResult | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

/** 纯展示图表卡片：接收已加载的数据 / loading / error */
export function StockChartCard({ date, code, name, mode, onModeChange, data, loading, error, onRetry }: StockChartCardProps) {
  const palette = usePalette();
  const option = useMemo(() => (data && (data.bars?.length ?? 0) > 0 ? stockChartOption(data, palette) : null), [data, palette]);
  const displayName = data?.name || name || code;
  const modeLabel = chartModeLabel(data?.mode ?? mode);
  const bars = data?.bars ?? [];
  const degradeNote = data && data.mode === "m1" && data.resolution === "m5"
    ? "1 分钟数据缺失，图内以 5 分钟数据近似。"
    : "";

  return (
    <GlassCard className="mb-3">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <CandlestickChart className="h-4 w-4 text-primary" />
        <h3 className="font-semibold">个股走势</h3>
        <span className="text-sm font-medium">{displayName}</span>
        <span className="font-mono text-sm">{code}</span>
        <span className="text-xs text-muted-foreground">{date}</span>
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-label="正在取图" />}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SegmentedToggle label="图表模式" value={mode} options={CHART_MODES} onChange={(m) => onModeChange?.(m)} />
        </div>
      </div>

      {data && (
        <div className="mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
          <span className="text-muted-foreground">{data.date}</span>
          <span>模式 <b className="font-medium text-foreground">{chartModeLabel(data.mode)}</b></span>
          {data.pre_close !== null && <span className="text-muted-foreground">昨收 <span className="font-mono text-foreground">{fmtPrice(data.pre_close)}</span></span>}
          {data.pct_chg !== null && <span className={pctColor(data.pct_chg)}>涨跌幅 <b className="font-mono">{fmtPct(data.pct_chg)}</b></span>}
          {data.source_label && <span className="text-muted-foreground">来源 {data.source_label}</span>}
          {data.cached && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">缓存</span>}
          {data.auction && (
            <span className="text-muted-foreground">
              早盘竞价 <span className="font-mono text-foreground">{fmtAmount(data.auction.open_amount)}</span> ·
              尾盘竞价 <span className="font-mono text-foreground">{fmtAmount(data.auction.close_amount)}</span>
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span role="alert">图画不出来：{error}</span>
          {onRetry && <RetryButton onClick={onRetry} busy={loading} label="重新取" />}
        </div>
      )}
      {!error && loading && !data && <p role="status" className="text-sm text-muted-foreground">正在取图…</p>}
      {!error && data && bars.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          该股票在这一天没有可画的{modeLabel}数据（停牌或数据源未覆盖）。
        </p>
      )}
      {!error && data && bars.length > 0 && option && (
        <>
          <EChart option={option} height={420}
            ariaLabel={`${displayName} ${modeLabel}图`}
            description={`${displayName}（${code}）${data.date} ${modeLabel}图，共 ${bars.length} 个数据点${data.pre_close !== null ? `，昨收 ${fmtPrice(data.pre_close)}` : ""}${data.mode === "intraday" ? "，含价格、均价与成交量" : "，含 K 线、均线与成交量"}；红涨绿跌。`}
            dataTable={chartDataTable(data)} />
          {data.mode === "intraday" && data.resolution === "m5" && (
            <p className="mt-1 text-[11px] text-muted-foreground">分时以 5 分钟数据近似。</p>
          )}
        </>
      )}

      {data && (
        <div className="mt-2 space-y-0.5 text-[11px] leading-5 text-muted-foreground">
          {degradeNote && <p>{degradeNote}</p>}
          {data.mode !== "intraday" && (
            <p>均线为收盘价的简单移动平均（{data.mode === "day" ? "MA5 / MA10 / MA20" : "MA5 / MA10"}）。</p>
          )}
          {(data.notes ?? []).map((n) => <p key={n}>{n}</p>)}
          {(data.gaps ?? []).map((g) => <p key={g} role="status" className="text-warning">⚠️ {g}</p>)}
        </div>
      )}
      {!data && !error && !loading && (
        <p className="text-[11px] text-muted-foreground">选择股票后显示分时 / 日K / 1分钟K / 5分钟K。</p>
      )}
    </GlassCard>
  );
}

/** 容器：选中股票后取图；切换模式、股票、日期时取消旧请求，旧请求晚回不覆盖新图 */
export function StockChart({ date, selected }: {
  date: string;
  selected: { code: string; name: string | null } | null;
}) {
  const [mode, setMode] = useState<ChartMode>("intraday");
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; loading: boolean; data: StockChartResult | null; error: string | null }>({
    key: "", loading: false, data: null, error: null,
  });
  const code = selected?.code ?? "";
  const name = selected?.name ?? null;
  const key = selected ? `${date}|${code}|${mode}` : `${date}|none`;

  useEffect(() => {
    if (!selected || !code) return;
    const ctl = new AbortController();
    setState({ key, loading: true, data: null, error: null });
    backend.stockReviewChart({ date, code, mode }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted) return;
        setState({ key, loading: false, data: res, error: null });
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        setState({ key, loading: false, data: null, error: cleanReason(e instanceof Error ? e.message : String(e)) });
      });
    return () => ctl.abort();
    // selected 对象引用会变，按 code 依赖就够
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, code, mode, tick, key]);

  if (!selected) {
    return (
      <GlassCard className="mb-3">
        <p role="status" className="text-sm text-muted-foreground">点击表格中的股票查看分时 / 日K / 1分钟K / 5分钟K</p>
      </GlassCard>
    );
  }

  const cur = state.key === key ? state : null;
  return (
    <StockChartCard
      date={date} code={code} name={name} mode={mode} onModeChange={setMode}
      data={cur?.data ?? null} loading={!cur || cur.loading} error={cur?.error ?? null}
      onRetry={() => setTick((n) => n + 1)}
    />
  );
}
