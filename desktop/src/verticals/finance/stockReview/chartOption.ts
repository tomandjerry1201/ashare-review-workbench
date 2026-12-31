/**
 * 个股复盘 · 图表 ECharts option 构建（纯函数，便于测试与复用）。
 * - 分时：价格 / 均价 / 成交量；可选均线、布林线、副图指标（MACD / KDJ / RSI）。
 * - 日K / 1分钟K / 5分钟K：蜡烛图 + 均线 / 布林线 + 成交量 + 副图指标。
 * - 支持 dataZoom（滚轮缩放、拖拽平移、底部滑条）；红涨绿跌；只画行情，不画买卖点。
 * - 缺失值一律不画（null → "-"），不填 0。
 */
import { finite } from "@/shortline/format";
import { fmtAmount } from "./format";
import type { ChartPalette } from "@/lib/backtestView";
import { boll, kdj, macd, rsi, sma, type MaybeNum } from "./indicators";
import type { ChartBar, ChartMode, StockChartResult } from "./types";

export type SubIndicator = "none" | "macd" | "kdj" | "rsi";

export interface ChartIndicatorSettings {
  ma: boolean;
  maPeriods: number[];
  boll: boolean;
  bollPeriod: number;
  bollMult: number;
  volume: boolean;
  sub: SubIndicator;
  macd: { fast: number; slow: number; signal: number };
  kdj: { n: number; k: number; d: number };
  rsiPeriods: number[];
}

export const DEFAULT_MA_PERIODS = [5, 10, 20, 60];
export const DEFAULT_RSI_PERIODS = [6, 12, 24];

/** 各模式默认指标：分时只留价格 / 均价 / 成交量；K 线默认 MA + 成交量 + MACD */
export function defaultChartSettings(mode: ChartMode): ChartIndicatorSettings {
  return {
    ma: mode !== "intraday",
    maPeriods: [...DEFAULT_MA_PERIODS],
    boll: false,
    bollPeriod: 20,
    bollMult: 2,
    volume: true,
    sub: mode === "intraday" ? "none" : "macd",
    macd: { fast: 12, slow: 26, signal: 9 },
    kdj: { n: 9, k: 3, d: 3 },
    rsiPeriods: [...DEFAULT_RSI_PERIODS],
  };
}

export const MA_COLORS = ["#f59e0b", "#38bdf8", "#a78bfa", "#f472b6", "#34d399", "#fb7185"];
export const BOLL_COLORS = { upper: "#94a3b8", middle: "#f59e0b", lower: "#94a3b8" };
export const SUB_COLORS = { dif: "#f59e0b", dea: "#38bdf8", k: "#f59e0b", d: "#38bdf8", j: "#a78bfa" };
export const RSI_COLORS = ["#f59e0b", "#38bdf8", "#a78bfa", "#f472b6"];

export interface SubSeriesSpec {
  name: string;
  values: MaybeNum[];
  kind: "line" | "bar";
  color: string;
  /** 用于柱状图（MACD）按正负着红 / 绿 */
  signed?: boolean;
}

export interface ComputedSub {
  key: "macd" | "kdj" | "rsi";
  label: string;
  params: string;
  series: SubSeriesSpec[];
  levels: number[];
  digits: number;
  hasData: boolean;
}

export interface ComputedIndicators {
  ma: { period: number; values: MaybeNum[]; color: string }[];
  boll: { period: number; mult: number; upper: MaybeNum[]; middle: MaybeNum[]; lower: MaybeNum[] } | null;
  sub: ComputedSub | null;
}

export interface ChartZoomRange {
  start: number;
  end: number;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const hasAny = (arrays: MaybeNum[][]): boolean => arrays.some((a) => a.some(isNum));

const toData = (values: MaybeNum[]): Array<number | "-"> => values.map((v) => (isNum(v) ? v : "-"));

const escape = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** 分钟时刻：后端给 "YYYY-MM-DD HH:MM"，x 轴/数据表显示 HH:MM；日K 原样 YYYY-MM-DD */
export function barLabel(t: string, mode: ChartMode): string {
  if (mode === "day") return t;
  const i = t.indexOf(" ");
  return i >= 0 ? t.slice(i + 1) : t;
}

export function computeIndicators(data: StockChartResult, settings: ChartIndicatorSettings): ComputedIndicators {
  const bars = data.bars ?? [];
  const closes = bars.map((b) => finite(b.c));
  const highs = bars.map((b) => finite(b.h));
  const lows = bars.map((b) => finite(b.l));

  const ma = settings.ma
    ? settings.maPeriods.map((period, i) => ({
      period,
      values: sma(closes, period),
      color: MA_COLORS[i % MA_COLORS.length]!,
    }))
    : [];

  const bollRes = settings.boll ? boll(closes, settings.bollPeriod, settings.bollMult) : null;
  const bollOut = bollRes
    ? { period: settings.bollPeriod, mult: settings.bollMult, upper: bollRes.upper, middle: bollRes.middle, lower: bollRes.lower }
    : null;

  let sub: ComputedSub | null = null;
  if (settings.sub === "macd") {
    const m = macd(closes, settings.macd.fast, settings.macd.slow, settings.macd.signal);
    sub = {
      key: "macd",
      label: "MACD",
      params: `${settings.macd.fast},${settings.macd.slow},${settings.macd.signal}`,
      series: [
        { name: "DIF", values: m.dif, kind: "line", color: SUB_COLORS.dif },
        { name: "DEA", values: m.dea, kind: "line", color: SUB_COLORS.dea },
        { name: "柱", values: m.hist, kind: "bar", color: SUB_COLORS.dif, signed: true },
      ],
      levels: [0],
      digits: 3,
      hasData: hasAny([m.dif, m.dea, m.hist]),
    };
  } else if (settings.sub === "kdj") {
    const k = kdj(highs, lows, closes, settings.kdj.n, settings.kdj.k, settings.kdj.d);
    sub = {
      key: "kdj",
      label: "KDJ",
      params: `${settings.kdj.n},${settings.kdj.k},${settings.kdj.d}`,
      series: [
        { name: "K", values: k.k, kind: "line", color: SUB_COLORS.k },
        { name: "D", values: k.d, kind: "line", color: SUB_COLORS.d },
        { name: "J", values: k.j, kind: "line", color: SUB_COLORS.j },
      ],
      levels: [20, 80],
      digits: 2,
      hasData: hasAny([k.k, k.d, k.j]),
    };
  } else if (settings.sub === "rsi") {
    const series: SubSeriesSpec[] = settings.rsiPeriods.map((period, i) => ({
      name: `RSI${period}`,
      values: rsi(closes, period),
      kind: "line",
      color: RSI_COLORS[i % RSI_COLORS.length]!,
    }));
    sub = {
      key: "rsi",
      label: "RSI",
      params: settings.rsiPeriods.join(","),
      series,
      levels: [30, 70],
      digits: 2,
      hasData: hasAny(series.map((s) => s.values)),
    };
  }

  return { ma, boll: bollOut, sub };
}

function gridLayout(panelCount: number, intraday: boolean): Record<string, unknown>[] {
  const left = intraday ? 64 : 14;
  const right = intraday ? 64 : 68;
  if (panelCount <= 1) return [{ left, right, top: 36, bottom: 48 }];
  if (panelCount === 2) {
    return [
      { left, right, top: 36, height: "56%" },
      { left, right, top: "72%", height: "14%" },
    ];
  }
  return [
    { left, right, top: 36, height: "44%" },
    { left, right, top: "55%", height: "12%" },
    { left, right, top: "72%", height: "12%" },
  ];
}

function minuteOf(t: string): number | null {
  const raw = t.includes(" ") ? t.slice(t.indexOf(" ") + 1) : t;
  const m = /^(\d{1,2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm)) return null;
  return hh * 60 + mm;
}

/** 分时 X 轴只标关键时点（09:30 / 10:30 / 11:30 / 13:00 / 14:00 / 15:00 附近最接近的柱子） */
export function intradayTickIndices(bars: ChartBar[]): Set<number> {
  const targets = [9 * 60 + 30, 10 * 60 + 30, 11 * 60 + 30, 13 * 60, 14 * 60, 15 * 60];
  const out = new Set<number>();
  for (const target of targets) {
    let best = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < bars.length; i++) {
      const m = minuteOf(bars[i]!.t);
      if (m === null) continue;
      const diff = Math.abs(m - target);
      if (diff < bestDiff) { bestDiff = diff; best = i; }
    }
    if (best >= 0 && bestDiff <= 35) out.add(best);
  }
  if (!out.size && bars.length) {
    const step = Math.max(1, Math.floor(bars.length / 5));
    for (let i = 0; i < bars.length; i += step) out.add(i);
  }
  return out;
}

function tooltipRow(k: string, val: string, color?: string): string {
  return `<div style="display:flex;justify-content:space-between;gap:16px"><span style="opacity:.7">${escape(k)}</span><span style="font-variant-numeric:tabular-nums${color ? `;color:${color}` : ""}">${val}</span></div>`;
}

export function formatIndicatorValue(v: MaybeNum | undefined, digits = 2): string {
  return isNum(v) ? v.toFixed(digits) : "—";
}

/** 指标系列显示名：MACD/KDJ 带指标前缀，RSI 已经是 RSI6 这种完整名，不再重复前缀 */
export function subSeriesLabel(sub: ComputedSub, s: SubSeriesSpec): string {
  return sub.key === "rsi" ? s.name : `${sub.label} ${s.name}`;
}

function fmtSubAxis(x: number, key: "macd" | "kdj" | "rsi"): string {
  if (key === "macd") return Number.isFinite(x) ? x.toFixed(2) : "—";
  return Number.isFinite(x) ? String(Math.round(x)) : "—";
}

/** 主图价格坐标范围：分时以昨收为中心上下对称；K 线交给 ECharts 自适应 */
function intradayRange(closes: MaybeNum[], avg: MaybeNum[], overlays: MaybeNum[], pre: number | null): { min: number; max: number } | null {
  const vals = [...closes, ...avg, ...overlays].filter(isNum);
  if (!vals.length) return null;
  let min = Math.min(...vals);
  let max = Math.max(...vals);
  if (pre !== null && pre > 0) {
    const dev = Math.max(Math.abs(max - pre), Math.abs(min - pre));
    const span = Math.max(dev * 1.08, pre * 0.01);
    return { min: pre - span, max: pre + span };
  }
  if (max <= min) { min -= 0.1; max += 0.1; }
  else { const pad = (max - min) * 0.06; min -= pad; max += pad; }
  return { min, max };
}

export function stockChartOption(
  data: StockChartResult,
  palette: ChartPalette,
  settings: ChartIndicatorSettings = defaultChartSettings(data.mode),
  zoom: ChartZoomRange = { start: 0, end: 100 },
): Record<string, unknown> {
  const p = palette;
  const bars = data.bars ?? [];
  const intraday = data.mode === "intraday";
  const pre = finite(data.pre_close);
  const closes = bars.map((b) => finite(b.c));
  const avg = bars.map((b) => finite(b.avg));
  const labels = bars.map((b) => barLabel(b.t, data.mode));
  const ind = computeIndicators(data, settings);

  const hasVolume = settings.volume && bars.some((b) => finite(b.v) !== null);
  const hasSub = settings.sub !== "none" && ind.sub !== null && ind.sub.hasData;
  const panelCount = 1 + (hasVolume ? 1 : 0) + (hasSub ? 1 : 0);
  const grids = gridLayout(panelCount, intraday);

  const mainOverlays: MaybeNum[] = [
    ...ind.ma.flatMap((m) => m.values),
    ...(ind.boll ? [...ind.boll.upper, ...ind.boll.middle, ...ind.boll.lower] : []),
  ];

  // ---------------- 坐标轴
  const xAxes: Record<string, unknown>[] = [];
  const yAxes: Record<string, unknown>[] = [];
  const tickSet = intraday ? intradayTickIndices(bars) : null;
  const lastGrid = grids.length - 1;

  for (let gi = 0; gi < grids.length; gi++) {
    const showLabels = gi === lastGrid;
    xAxes.push({
      type: "category",
      gridIndex: gi,
      data: labels,
      boundaryGap: !intraday,
      axisLine: { lineStyle: { color: p.axis } },
      axisTick: { show: false },
      axisLabel: showLabels
        ? {
          color: p.text, fontSize: 11, hideOverlap: true,
          ...(tickSet ? { interval: (index: number) => tickSet.has(index) } : {}),
          formatter: (value: string) => (data.mode === "day" && value.length >= 10 ? value.slice(5) : value),
        }
        : { show: false },
      splitLine: { show: false },
      axisPointer: { label: { show: showLabels } },
    });
  }

  const priceAxisIndex = 0;
  const range = intraday ? intradayRange(closes, avg, mainOverlays, pre) : null;

  if (intraday) {
    yAxes.push({
      type: "value", gridIndex: 0, scale: false, position: "left", splitNumber: 4,
      min: range?.min, max: range?.max,
      axisLabel: { color: p.text, fontSize: 11, formatter: (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—") },
      axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } },
      axisPointer: { label: { formatter: (o: { value: number }) => (Number.isFinite(o.value) ? o.value.toFixed(2) : "") } },
    });
    if (pre !== null && pre > 0 && range) {
      yAxes.push({
        type: "value", gridIndex: 0, position: "right", splitNumber: 4,
        min: ((range.min / pre) - 1) * 100, max: ((range.max / pre) - 1) * 100,
        axisLabel: {
          color: p.text, fontSize: 11,
          formatter: (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(2)}%`,
        },
        axisLine: { show: false }, splitLine: { show: false },
      });
    }
  } else {
    yAxes.push({
      type: "value", gridIndex: 0, scale: true, position: "right", splitNumber: 4,
      axisLabel: { color: p.text, fontSize: 11, formatter: (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—") },
      axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } },
      axisPointer: { label: { formatter: (o: { value: number }) => (Number.isFinite(o.value) ? o.value.toFixed(2) : "") } },
    });
  }

  let volGridIndex: number | null = null;
  let volAxisIndex: number | null = null;
  let subGridIndex: number | null = null;
  let subAxisIndex: number | null = null;
  let nextGrid = 1;
  if (hasVolume) {
    volGridIndex = nextGrid++;
    volAxisIndex = yAxes.length;
    yAxes.push({
      type: "value", gridIndex: volGridIndex, splitNumber: 2, position: "right",
      axisLabel: { color: p.text, fontSize: 10, formatter: (x: number) => (Number.isFinite(x) ? `${(x / 1e6).toFixed(2)}万手` : "—") },
      axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } },
    });
  }
  if (hasSub && ind.sub) {
    const sub = ind.sub;
    subGridIndex = nextGrid++;
    subAxisIndex = yAxes.length;
    yAxes.push({
      type: "value", gridIndex: subGridIndex, scale: true, splitNumber: 2, position: "right",
      axisLabel: { color: p.text, fontSize: 10, formatter: (x: number) => fmtSubAxis(x, sub.key) },
      axisLine: { show: false }, splitLine: { lineStyle: { color: p.grid } },
    });
  }

  // ---------------- 系列
  const series: Record<string, unknown>[] = [];

  if (intraday) {
    series.push({
      name: "价格", type: "line", xAxisIndex: 0, yAxisIndex: priceAxisIndex,
      data: toData(closes), showSymbol: false, smooth: false, connectNulls: false,
      lineStyle: { width: 1.6, color: p.primary }, itemStyle: { color: p.primary },
      emphasis: { scale: false },
      ...(pre !== null
        ? {
          markLine: {
            silent: true, symbol: "none", lineStyle: { type: "dashed", color: p.benchmark },
            label: { formatter: `昨收 ${pre.toFixed(2)}`, color: p.text, fontSize: 10, position: "insideEndTop" },
            data: [{ yAxis: pre }],
          },
        }
        : {}),
    });
    series.push({
      name: "均价", type: "line", xAxisIndex: 0, yAxisIndex: priceAxisIndex,
      data: toData(avg), showSymbol: false, smooth: false, connectNulls: false,
      lineStyle: { width: 1, color: p.benchmark }, itemStyle: { color: p.benchmark },
    });
  } else {
    series.push({
      name: "K 线", type: "candlestick", xAxisIndex: 0, yAxisIndex: priceAxisIndex,
      data: bars.map((b) => [
        finite(b.o) ?? "-", finite(b.c) ?? "-", finite(b.l) ?? "-", finite(b.h) ?? "-",
      ]),
      barMaxWidth: 14,
      itemStyle: { color: p.rise, color0: p.fall, borderColor: p.rise, borderColor0: p.fall },
    });
  }

  // 均线 / 布林线（叠加在主图）
  for (const m of ind.ma) {
    series.push({
      name: `MA${m.period}`, type: "line", xAxisIndex: 0, yAxisIndex: priceAxisIndex,
      data: toData(m.values), showSymbol: false, smooth: false, connectNulls: false,
      lineStyle: { width: 1, color: m.color }, itemStyle: { color: m.color },
    });
  }
  if (ind.boll) {
    const b = ind.boll;
    const specs: { name: string; values: MaybeNum[]; color: string; dashed: boolean }[] = [
      { name: `BOLL(${b.period},${b.mult}) 上轨`, values: b.upper, color: BOLL_COLORS.upper, dashed: true },
      { name: `BOLL(${b.period},${b.mult}) 中轨`, values: b.middle, color: BOLL_COLORS.middle, dashed: false },
      { name: `BOLL(${b.period},${b.mult}) 下轨`, values: b.lower, color: BOLL_COLORS.lower, dashed: true },
    ];
    for (const s of specs) {
      series.push({
        name: s.name, type: "line", xAxisIndex: 0, yAxisIndex: priceAxisIndex,
        data: toData(s.values), showSymbol: false, smooth: false, connectNulls: false,
        lineStyle: { width: 1, color: s.color, type: s.dashed ? "dashed" : "solid" }, itemStyle: { color: s.color },
      });
    }
  }

  // 成交量
  if (hasVolume && volGridIndex !== null && volAxisIndex !== null) {
    const volData = bars.map((b, i) => {
      const v = finite(b.v);
      if (v === null) return "-";
      let up: boolean;
      if (intraday) {
        const prevClose = i > 0 ? closes[i - 1] ?? pre : pre;
        up = closes[i] !== null && prevClose !== null ? closes[i]! >= prevClose : true;
      } else {
        const o = finite(b.o), c = finite(b.c);
        up = o !== null && c !== null ? c >= o : true;
      }
      return { value: v, itemStyle: { color: up ? p.rise : p.fall, opacity: 0.68 } };
    });
    series.push({
      name: "成交量", type: "bar", xAxisIndex: volGridIndex, yAxisIndex: volAxisIndex,
      barMaxWidth: intraday ? 4 : 12, data: volData,
    });
  }

  // 副图指标
  if (hasSub && ind.sub && subGridIndex !== null && subAxisIndex !== null) {
    const sub = ind.sub;
    sub.series.forEach((s, si) => {
      const data = s.kind === "bar"
        ? s.values.map((v) => (isNum(v) ? { value: v, itemStyle: { color: v >= 0 ? p.rise : p.fall, opacity: 0.72 } } : "-"))
        : toData(s.values);
      const item: Record<string, unknown> = {
        name: subSeriesLabel(sub, s), type: s.kind === "bar" ? "bar" : "line",
        xAxisIndex: subGridIndex, yAxisIndex: subAxisIndex, data,
        barMaxWidth: 6, showSymbol: false, smooth: false, connectNulls: false,
        lineStyle: { width: 1, color: s.color }, itemStyle: { color: s.color },
      };
      if (si === 0 && sub.levels.length) {
        item.markLine = {
          silent: true, symbol: "none",
          lineStyle: { color: p.axis, type: "dashed", opacity: 0.55 },
          label: { show: false },
          data: sub.levels.map((yAxis) => ({ yAxis })),
        };
      }
      series.push(item);
    });
  }

  // ---------------- 提示框
  const tooltipFormatter = (params: unknown) => {
    const first = Array.isArray(params) ? params[0] : params;
    const i = first && typeof first === "object" && typeof (first as { dataIndex?: unknown }).dataIndex === "number"
      ? (first as { dataIndex: number }).dataIndex : -1;
    if (i < 0 || i >= bars.length) return "";
    const b = bars[i]!;
    const rows: string[] = [`<div style="font-weight:600;margin-bottom:4px">${escape(b.t)}</div>`];
    const c = closes[i] ?? null;
    if (intraday) {
      const pc = c !== null && pre !== null && pre > 0 ? (c / pre - 1) * 100 : null;
      const tone = pc === null ? p.tooltipText : pc > 0 ? p.rise : pc < 0 ? p.fall : p.tooltipText;
      rows.push(tooltipRow("价格", c === null ? "—" : c.toFixed(2), tone));
      rows.push(tooltipRow("涨幅", pc === null ? "—" : `${pc > 0 ? "+" : ""}${pc.toFixed(2)}%`, tone));
      rows.push(tooltipRow("均价", avg[i] === null || avg[i] === undefined ? "—" : (avg[i] as number).toFixed(2)));
      rows.push(tooltipRow("成交量", finite(b.v) === null ? "—" : `${(finite(b.v)! / 1e6).toFixed(2)}万手`));
      rows.push(tooltipRow("成交额", fmtAmount(b.amount)));
    } else {
      const o = finite(b.o), h = finite(b.h), l = finite(b.l), amt = finite(b.amount);
      const prevClose = (i > 0 ? closes[i - 1] : pre) ?? null;
      const pc = c !== null && prevClose !== null && prevClose > 0 ? (c / prevClose - 1) * 100 : null;
      const tone = o !== null && c !== null ? (c > o ? p.rise : c < o ? p.fall : p.tooltipText) : p.tooltipText;
      rows.push(tooltipRow("开盘", o === null ? "—" : o.toFixed(2)));
      rows.push(tooltipRow("最高", h === null ? "—" : h.toFixed(2)));
      rows.push(tooltipRow("最低", l === null ? "—" : l.toFixed(2)));
      rows.push(tooltipRow("收盘", c === null ? "—" : c.toFixed(2), tone));
      if (pc !== null) rows.push(tooltipRow("涨跌幅", `${pc > 0 ? "+" : ""}${pc.toFixed(2)}%`, pc > 0 ? p.rise : pc < 0 ? p.fall : p.tooltipText));
      rows.push(tooltipRow("成交量", finite(b.v) === null ? "—" : `${(finite(b.v)! / 1e6).toFixed(2)}万手`));
      rows.push(tooltipRow("成交额", fmtAmount(amt)));
    }
    const indicatorRows: string[] = [];
    for (const m of ind.ma) {
      indicatorRows.push(tooltipRow(`MA${m.period}`, formatIndicatorValue(m.values[i], 2), m.color));
    }
    if (ind.boll) {
      const b = ind.boll;
      indicatorRows.push(tooltipRow("BOLL 上轨", formatIndicatorValue(b.upper[i], 2), BOLL_COLORS.upper));
      indicatorRows.push(tooltipRow("BOLL 中轨", formatIndicatorValue(b.middle[i], 2), BOLL_COLORS.middle));
      indicatorRows.push(tooltipRow("BOLL 下轨", formatIndicatorValue(b.lower[i], 2), BOLL_COLORS.lower));
    }
    if (hasSub && ind.sub) {
      const sub = ind.sub;
      for (const s of sub.series) {
        const col = s.kind === "bar" && isNum(s.values[i]) ? ((s.values[i] as number) >= 0 ? p.rise : p.fall) : s.color;
        indicatorRows.push(tooltipRow(subSeriesLabel(sub, s), formatIndicatorValue(s.values[i], sub.digits), col));
      }
    }
    if (indicatorRows.length) {
      rows.push(`<div style="height:1px;background:${p.grid};margin:4px 0"></div>`);
      rows.push(...indicatorRows);
    }
    return rows.join("");
  };

  // ---------------- dataZoom（滚轮缩放 + 拖拽平移 + 底部滑条）
  const xIndices = Array.from({ length: grids.length }, (_, i) => i);
  const dataZoom = [
    {
      type: "inside", xAxisIndex: xIndices, start: zoom.start, end: zoom.end,
      zoomOnMouseWheel: true, moveOnMouseMove: true, moveOnMouseWheel: false, zoomOnTouch: true,
      minValueSpan: intraday ? 12 : 5, throttle: 30,
    },
    {
      type: "slider", xAxisIndex: xIndices, start: zoom.start, end: zoom.end,
      height: 16, bottom: 8, borderColor: "transparent", backgroundColor: "transparent",
      fillerColor: p.neutral, handleStyle: { color: p.primary, borderColor: p.primary },
      moveHandleStyle: { color: p.primary }, textStyle: { color: p.text, fontSize: 10 },
      brushSelect: false, showDetail: false,
      dataBackground: { lineStyle: { color: p.axis }, areaStyle: { color: p.grid } },
      selectedDataBackground: { lineStyle: { color: p.primary }, areaStyle: { color: p.neutral } },
    },
  ];

  return {
    animation: false,
    backgroundColor: "transparent",
    axisPointer: {
      link: [{ xAxisIndex: "all" }],
      label: { backgroundColor: p.tooltipBg, color: p.tooltipText, fontSize: 11 },
      lineStyle: { color: p.axis, type: "dashed" },
      crossStyle: { color: p.axis, type: "dashed" },
    },
    tooltip: {
      trigger: "axis", confine: true,
      axisPointer: { type: "cross" },
      backgroundColor: p.tooltipBg, borderColor: p.axis, borderWidth: 1,
      padding: [8, 10], textStyle: { color: p.tooltipText, fontSize: 12 },
      extraCssText: "border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.25);",
      formatter: tooltipFormatter,
    },
    grid: grids,
    xAxis: xAxes,
    yAxis: yAxes,
    dataZoom,
    series,
  };
}
