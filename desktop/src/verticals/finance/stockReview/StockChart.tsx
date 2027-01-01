/**
 * 个股复盘 · 图表卡片：分时 / 日K / 1分钟K / 5分钟K。
 * 拆成纯展示 StockChartCard（便于 SSR 测试）+ 容器 StockChart（取数、取消旧请求、旧结果不覆盖新图）。
 * 🔴 红涨绿跌；只画行情，不画买卖点；数据取不到 / bars 为空给明确空态，不画空图。
 * 交互参考同花顺 / 通达信 / 东方财富：滚轮缩放、拖拽平移、底部滑条、双击复位；
 * 指标设置可开关均线 / 布林线 / 成交量并切换副图 MACD / KDJ / RSI，参数可改。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CandlestickChart, Loader2, RotateCcw, SlidersHorizontal, X, ZoomIn, ZoomOut } from "lucide-react";
import { EChart, type ChartDataTable, type EChartInstance } from "@/components/ui/EChart";
import { GlassCard } from "@/components/ui/GlassCard";
import { StockLink } from "@/components/StockLink";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { RetryButton } from "@/components/ui/Feedback";
import { usePalette } from "@/components/ui/chartPalette";
import type { ChartPalette } from "@/lib/backtestView";
import { backend } from "@/lib/backend";
import { cleanReason } from "@/shortline/api";
import { cn } from "@/lib/utils";
import { finite } from "@/shortline/format";
import { DASH, fmtAmount, fmtPct, fmtPrice, fmtVolumeHands, pctColor } from "./format";
import {
  BOLL_COLORS,
  barLabel,
  computeIndicators,
  defaultChartSettings,
  formatIndicatorValue,
  intradayTickIndices,
  stockChartOption,
  subSeriesLabel,
  type ChartIndicatorSettings,
  type ChartZoomRange,
  type ComputedIndicators,
  type SubIndicator,
} from "./chartOption";
import { sma } from "./indicators";
import type { ChartBar, ChartMode, StockChartResult } from "./types";

export { barLabel, computeIndicators, defaultChartSettings, intradayTickIndices, stockChartOption };
export { sma };

export const CHART_MODES: { key: ChartMode; label: string }[] = [
  { key: "intraday", label: "分时" },
  { key: "day", label: "日K" },
  { key: "m1", label: "1分钟K" },
  { key: "m5", label: "5分钟K" },
];

export const SUB_INDICATOR_OPTIONS: { key: SubIndicator; label: string }[] = [
  { key: "none", label: "无" },
  { key: "macd", label: "MACD" },
  { key: "kdj", label: "KDJ" },
  { key: "rsi", label: "RSI" },
];

export const chartModeLabel = (mode: ChartMode): string => CHART_MODES.find((m) => m.key === mode)?.label ?? mode;

function barNum(b: ChartBar, k: "o" | "h" | "l" | "c" | "v" | "avg" | "amount"): number | null {
  return finite(b[k]);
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

// ---------------------------------------------------------------- 指标设置

const SETTINGS_STORAGE_KEY = "astock.stockReview.chartIndicators.v1";

function readNum(v: unknown, min: number, max: number, fallback: number, integer: boolean): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.trunc(clamped) : clamped;
}

function readPeriods(v: unknown, fallback: number[], maxCount: number): number[] {
  if (!Array.isArray(v)) return fallback;
  const out: number[] = [];
  for (const x of v) {
    const n = typeof x === "number" ? x : typeof x === "string" ? Number(x) : NaN;
    if (!Number.isFinite(n)) continue;
    const t = Math.trunc(n);
    if (t >= 1 && t <= 250) out.push(t);
  }
  const uniq = [...new Set(out)];
  return uniq.length ? uniq.slice(0, maxCount) : fallback;
}

export function sanitizeChartSettings(raw: unknown, fallback: ChartIndicatorSettings): ChartIndicatorSettings {
  if (!raw || typeof raw !== "object") return fallback;
  const o = raw as Record<string, unknown>;
  const m = (o.macd && typeof o.macd === "object" ? o.macd : {}) as Record<string, unknown>;
  const k = (o.kdj && typeof o.kdj === "object" ? o.kdj : {}) as Record<string, unknown>;
  const sub: SubIndicator = o.sub === "none" || o.sub === "macd" || o.sub === "kdj" || o.sub === "rsi"
    ? o.sub
    : fallback.sub;
  return {
    ma: typeof o.ma === "boolean" ? o.ma : fallback.ma,
    maPeriods: readPeriods(o.maPeriods, fallback.maPeriods, 6),
    boll: typeof o.boll === "boolean" ? o.boll : fallback.boll,
    bollPeriod: readNum(o.bollPeriod, 2, 250, fallback.bollPeriod, true),
    bollMult: readNum(o.bollMult, 0.5, 5, fallback.bollMult, false),
    volume: typeof o.volume === "boolean" ? o.volume : fallback.volume,
    sub,
    macd: {
      fast: readNum(m.fast, 1, 250, fallback.macd.fast, true),
      slow: readNum(m.slow, 1, 250, fallback.macd.slow, true),
      signal: readNum(m.signal, 1, 250, fallback.macd.signal, true),
    },
    kdj: {
      n: readNum(k.n, 1, 250, fallback.kdj.n, true),
      k: readNum(k.k, 1, 100, fallback.kdj.k, true),
      d: readNum(k.d, 1, 100, fallback.kdj.d, true),
    },
    rsiPeriods: readPeriods(o.rsiPeriods, fallback.rsiPeriods, 4),
  };
}

function loadSavedSettings(mode: ChartMode): ChartIndicatorSettings | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    return sanitizeChartSettings(JSON.parse(raw), defaultChartSettings(mode));
  } catch {
    return null;
  }
}

function saveSettings(settings: ChartIndicatorSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 隐私模式 / 存储配额问题：本次会话仍然生效，不打断图表
  }
}

function clearSavedSettings(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
  } catch {
    // 忽略
  }
}

function NumberField({ label, value, min, max, step = 1, integer = true, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  integer?: boolean;
  onChange: (value: number) => void;
}) {
  // 输入过程中允许中间态（如 "1." / 空串），避免受控 number 输入每敲一位就被夹紧或丢失小数点
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  return (
    <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <span>{label}</span>
      <input
        type="number"
        value={text}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const raw = e.target.value;
          setText(raw);
          if (raw.trim() === "") return;
          const n = Number(raw);
          if (!Number.isFinite(n)) return;
          const clamped = Math.min(max, Math.max(min, n));
          const next = integer ? Math.trunc(clamped) : clamped;
          if (next !== value) onChange(next);
        }}
        onBlur={() => setText(String(value))}
        className="h-7 w-14 rounded-md border border-border bg-background px-1.5 text-right font-mono text-[11px] text-foreground focus:border-primary/60 focus:outline-none"
      />
    </label>
  );
}

const CHECKBOX = "h-3.5 w-3.5 rounded border-border accent-primary";

export interface IndicatorSettingsPanelProps {
  settings: ChartIndicatorSettings;
  onChange: (next: ChartIndicatorSettings) => void;
  onReset?: () => void;
  onClose?: () => void;
}

/** 指标设置面板（受控；SSR 可直接渲染测试） */
export function IndicatorSettingsPanel({ settings, onChange, onReset, onClose }: IndicatorSettingsPanelProps) {
  const update = (patch: Partial<ChartIndicatorSettings>) => onChange({ ...settings, ...patch });
  return (
    <div
      id="stock-chart-indicator-settings"
      role="group"
      aria-label="图表指标设置"
      className="absolute left-0 top-full z-40 mt-1.5 w-[min(23rem,calc(100vw-2rem))] rounded-xl border border-border bg-card p-3 text-left shadow-2xl"
    >
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-xs font-semibold text-foreground">指标设置</span>
        {onClose && (
          <button
            type="button"
            aria-label="关闭指标设置"
            onClick={onClose}
            className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="space-y-3">
        <section aria-label="主图叠加指标" className="space-y-2">
          <p className="text-[11px] font-medium text-muted-foreground">主图叠加</p>
          <label className="flex items-center gap-2 text-xs text-foreground">
            <input type="checkbox" className={CHECKBOX} checked={settings.ma}
              onChange={(e) => update({ ma: e.target.checked })} />
            均线 MA
            <span className="text-[11px] text-muted-foreground">({settings.maPeriods.join(" / ")})</span>
          </label>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <label className="inline-flex items-center gap-2 text-xs text-foreground">
              <input type="checkbox" className={CHECKBOX} checked={settings.boll}
                onChange={(e) => update({ boll: e.target.checked })} />
              布林线 BOLL
            </label>
            {settings.boll && (
              <>
                <NumberField label="周期" value={settings.bollPeriod} min={2} max={250}
                  onChange={(v) => update({ bollPeriod: v })} />
                <NumberField label="倍数" value={settings.bollMult} min={0.5} max={5} step={0.1} integer={false}
                  onChange={(v) => update({ bollMult: v })} />
              </>
            )}
          </div>
        </section>

        <section aria-label="副图指标设置" className="space-y-2 border-t border-border/60 pt-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-[11px] font-medium text-muted-foreground" htmlFor="stock-chart-sub-indicator">
              副图指标
            </label>
            <select
              id="stock-chart-sub-indicator"
              aria-label="副图指标"
              value={settings.sub}
              onChange={(e) => update({ sub: e.target.value as SubIndicator })}
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary/60 focus:outline-none"
            >
              {SUB_INDICATOR_OPTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
          </div>
          {settings.sub === "macd" && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <NumberField label="快线" value={settings.macd.fast} min={1} max={250}
                onChange={(v) => update({ macd: { ...settings.macd, fast: v } })} />
              <NumberField label="慢线" value={settings.macd.slow} min={1} max={250}
                onChange={(v) => update({ macd: { ...settings.macd, slow: v } })} />
              <NumberField label="信号" value={settings.macd.signal} min={1} max={250}
                onChange={(v) => update({ macd: { ...settings.macd, signal: v } })} />
            </div>
          )}
          {settings.sub === "kdj" && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <NumberField label="N" value={settings.kdj.n} min={1} max={250}
                onChange={(v) => update({ kdj: { ...settings.kdj, n: v } })} />
              <NumberField label="K 平滑" value={settings.kdj.k} min={1} max={100}
                onChange={(v) => update({ kdj: { ...settings.kdj, k: v } })} />
              <NumberField label="D 平滑" value={settings.kdj.d} min={1} max={100}
                onChange={(v) => update({ kdj: { ...settings.kdj, d: v } })} />
            </div>
          )}
          {settings.sub === "rsi" && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {settings.rsiPeriods.map((period, i) => (
                <NumberField
                  key={i}
                  label={`RSI${i + 1}`}
                  value={period}
                  min={1}
                  max={250}
                  onChange={(v) => update({ rsiPeriods: settings.rsiPeriods.map((x, j) => (j === i ? v : x)) })}
                />
              ))}
            </div>
          )}
        </section>

        <div className="flex items-center justify-between border-t border-border/60 pt-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-foreground">
            <input type="checkbox" className={CHECKBOX} checked={settings.volume}
              onChange={(e) => update({ volume: e.target.checked })} />
            成交量
          </label>
          {onReset && (
            <button
              type="button"
              onClick={onReset}
              className="rounded-md border border-border/60 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              恢复默认
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function IndicatorChip({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-muted-foreground">
      <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
      <span>{label}</span>
      <span className="font-mono text-foreground">{value}</span>
    </span>
  );
}

function indicatorReadout(data: StockChartResult, indicators: ComputedIndicators, palette: ChartPalette) {
  const last = (data.bars?.length ?? 0) - 1;
  if (last < 0) return null;
  return (
    <>
      {indicators.ma.map((m) => (
        <IndicatorChip key={`ma-${m.period}`} color={m.color} label={`MA${m.period}`}
          value={formatIndicatorValue(m.values[last], 2)} />
      ))}
      {indicators.boll && (
        <>
          <IndicatorChip color={BOLL_COLORS.upper} label="BOLL 上"
            value={formatIndicatorValue(indicators.boll.upper[last], 2)} />
          <IndicatorChip color={BOLL_COLORS.middle} label="中"
            value={formatIndicatorValue(indicators.boll.middle[last], 2)} />
          <IndicatorChip color={BOLL_COLORS.lower} label="下"
            value={formatIndicatorValue(indicators.boll.lower[last], 2)} />
        </>
      )}
      {indicators.sub?.hasData && indicators.sub.series.map((s) => {
        const v = s.values[last];
        const color = s.kind === "bar" && typeof v === "number" ? (v >= 0 ? palette.rise : palette.fall) : s.color;
        return (
          <IndicatorChip key={`${indicators.sub!.key}-${s.name}`} color={color}
            label={subSeriesLabel(indicators.sub!, s)}
            value={formatIndicatorValue(v, indicators.sub!.digits)} />
        );
      })}
    </>
  );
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
  const [state, setState] = useState<{ settings: ChartIndicatorSettings; customized: boolean }>(() => {
    const saved = loadSavedSettings(mode);
    return saved
      ? { settings: saved, customized: true }
      : { settings: defaultChartSettings(mode), customized: false };
  });
  const settings = state.settings;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsWrapRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartInstance | null>(null);
  const zoomRef = useRef<ChartZoomRange>({ start: 0, end: 100 });

  const bars = data?.bars ?? [];
  const dataKey = `${date}|${code}|${mode}|${data?.mode ?? ""}|${data?.resolution ?? ""}|${bars.length}`;
  const prevDataKeyRef = useRef(dataKey);
  if (prevDataKeyRef.current !== dataKey) {
    prevDataKeyRef.current = dataKey;
    zoomRef.current = { start: 0, end: 100 };
  }

  // 未手动改过设置时，切换模式跟随该模式默认指标（分时默认无 MACD，K 线默认 MA + MACD）
  useEffect(() => {
    setState((prev) => {
      if (prev.customized) return prev;
      const next = defaultChartSettings(mode);
      return JSON.stringify(prev.settings) === JSON.stringify(next) ? prev : { ...prev, settings: next };
    });
  }, [mode]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSettingsOpen(false); };
    const onDown = (e: PointerEvent) => {
      if (settingsWrapRef.current && !settingsWrapRef.current.contains(e.target as Node)) setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [settingsOpen]);

  const updateSettings = (next: ChartIndicatorSettings) => {
    setState({ settings: next, customized: true });
    saveSettings(next);
  };
  const resetSettings = () => {
    setState({ settings: defaultChartSettings(mode), customized: false });
    clearSavedSettings();
  };

  const option = useMemo(
    () => (data && bars.length > 0 ? stockChartOption(data, palette, settings, { ...zoomRef.current }) : null),
    // zoomRef.current 只在重算时带入当前缩放范围；缩放拖动本身不触发 React 重渲染
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, palette, settings],
  );
  const indicators = useMemo(
    () => (data && bars.length > 0 ? computeIndicators(data, settings) : null),
    [data, settings],
  );

  const handleReady = useCallback((chart: EChartInstance | null) => {
    const prev = chartRef.current;
    if (prev && prev !== chart) prev.off("dataZoom");
    chartRef.current = chart;
    if (!chart) return;
    chart.on("dataZoom", () => {
      const opt = chart.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> };
      const dz = opt.dataZoom?.[0];
      if (typeof dz?.start === "number" && typeof dz?.end === "number") {
        zoomRef.current = { start: dz.start, end: dz.end };
      }
    });
    chart.getZr().on("dblclick", () => {
      zoomRef.current = { start: 0, end: 100 };
      chart.dispatchAction({ type: "dataZoom", start: 0, end: 100 });
    });
  }, []);

  const applyZoom = (start: number, end: number) => {
    const s = Math.max(0, Math.min(100, start));
    const e = Math.max(s + 0.5, Math.min(100, end));
    zoomRef.current = { start: s, end: e };
    chartRef.current?.dispatchAction({ type: "dataZoom", start: s, end: e });
  };
  const zoomBy = (factor: number) => {
    const { start, end } = zoomRef.current;
    const span = Math.max(0.5, end - start);
    const nextSpan = Math.min(100, Math.max(2, span / factor));
    const center = (start + end) / 2;
    const nextStart = Math.max(0, Math.min(100 - nextSpan, center - nextSpan / 2));
    applyZoom(nextStart, nextStart + nextSpan);
  };
  const resetZoom = () => applyZoom(0, 100);

  const displayName = data?.name || name || code;
  const modeLabel = chartModeLabel(data?.mode ?? mode);
  const degradeNote = data && data.mode === "m1" && data.resolution === "m5"
    ? "1 分钟数据缺失，图内以 5 分钟数据近似。"
    : "";

  const hasVolumePanel = settings.volume && bars.some((b) => finite(b.v) !== null);
  const hasSubPanel = settings.sub !== "none" && Boolean(indicators?.sub?.hasData);
  const panelCount = 1 + (hasVolumePanel ? 1 : 0) + (hasSubPanel ? 1 : 0);
  const chartHeight = panelCount >= 3 ? 540 : panelCount === 2 ? 470 : 400;
  const lastIdx = bars.length - 1;
  const lastBar = lastIdx >= 0 ? bars[lastIdx]! : null;
  const lastPct = finite(data?.pct_chg) ?? (lastBar && data?.pre_close && data.pre_close > 0
    ? (lastBar.c / data.pre_close - 1) * 100
    : null);
  const subUnavailable = Boolean(
    data && settings.sub !== "none" && indicators?.sub && !indicators.sub.hasData,
  );
  const activeIndicators = [
    indicators && indicators.ma.length > 0 ? "均线" : "",
    indicators?.boll ? "布林线" : "",
    indicators?.sub ? indicators.sub.label : "",
  ].filter(Boolean).join("、");

  return (
    <GlassCard className="mb-3">
      <div className="mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
        <CandlestickChart className="h-4 w-4 text-primary" />
        <h3 className="font-semibold">个股走势</h3>
        <StockLink symbol={code} name={displayName} className="text-sm font-medium">{displayName}</StockLink>
        <StockLink symbol={code} name={code} className="font-mono text-sm">{code}</StockLink>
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
          {lastBar && (
            <div className="mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg border border-border/50 bg-muted/20 px-3 py-2 text-xs">
              <span className="text-[11px] font-medium text-muted-foreground">最新</span>
              {data.mode === "intraday" ? (
                <>
                  <span>价格 <b className={cn("font-mono text-sm", pctColor(lastPct))}>{fmtPrice(lastBar.c)}</b></span>
                  <span className={cn("font-mono", pctColor(lastPct))}>{fmtPct(lastPct)}</span>
                  <span className="text-muted-foreground">均价 <span className="font-mono text-foreground">{fmtPrice(lastBar.avg ?? null)}</span></span>
                </>
              ) : (
                <>
                  <span className="text-muted-foreground">开 <span className="font-mono text-foreground">{fmtPrice(lastBar.o)}</span></span>
                  <span className="text-muted-foreground">高 <span className="font-mono text-foreground">{fmtPrice(lastBar.h)}</span></span>
                  <span className="text-muted-foreground">低 <span className="font-mono text-foreground">{fmtPrice(lastBar.l)}</span></span>
                  <span>收 <b className={cn("font-mono text-sm", pctColor(lastPct))}>{fmtPrice(lastBar.c)}</b></span>
                  <span className={cn("font-mono", pctColor(lastPct))}>{fmtPct(lastPct)}</span>
                </>
              )}
              <span className="text-muted-foreground">量 <span className="font-mono text-foreground">{fmtVolumeHands(lastBar.v)}</span></span>
              <span className="text-muted-foreground">额 <span className="font-mono text-foreground">{fmtAmount(lastBar.amount)}</span></span>
            </div>
          )}

          <div className="mb-2.5 flex flex-wrap items-center gap-2">
            <div ref={settingsWrapRef} className="relative">
              <button
                type="button"
                aria-expanded={settingsOpen}
                aria-controls="stock-chart-indicator-settings"
                onClick={() => setSettingsOpen((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                  settingsOpen
                    ? "border-primary/50 bg-primary/10 text-primary"
                    : "border-border/60 text-muted-foreground hover:border-primary/40 hover:text-foreground",
                )}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                指标设置
              </button>
              {settingsOpen && (
                <IndicatorSettingsPanel
                  settings={settings}
                  onChange={updateSettings}
                  onReset={resetSettings}
                  onClose={() => setSettingsOpen(false)}
                />
              )}
            </div>

            <div role="group" aria-label="图表缩放"
              className="inline-flex items-center rounded-lg border border-border/70 bg-background/40 p-0.5">
              <button type="button" aria-label="放大图表" title="放大（滚轮也可以缩放）" onClick={() => zoomBy(1.4)}
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button type="button" aria-label="缩小图表" title="缩小" onClick={() => zoomBy(1 / 1.4)}
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="mx-0.5 h-4 w-px bg-border/70" aria-hidden="true" />
              <button type="button" aria-label="重置缩放" title="重置缩放（也可双击图表）" onClick={resetZoom}
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            </div>

            <span className="hidden text-[11px] text-muted-foreground sm:inline">
              滚轮缩放 · 拖拽平移 · 双击复位
            </span>
            <span className="ml-auto text-[11px] text-muted-foreground">
              {bars.length} 根{data.mode === "day" ? "日线" : data.mode === "intraday" ? "分时点" : "K 线"}
            </span>
          </div>

          {indicators && (indicators.ma.length > 0 || indicators.boll || indicators.sub?.hasData) && (
            <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums">
              {indicatorReadout(data, indicators, palette)}
            </div>
          )}

          <EChart
            option={option}
            height={chartHeight}
            onReady={handleReady}
            ariaLabel={`${displayName} ${modeLabel}图`}
            description={`${displayName}（${code}）${data.date} ${modeLabel}图，共 ${bars.length} 个数据点${data.pre_close !== null ? `，昨收 ${fmtPrice(data.pre_close)}` : ""}${data.mode === "intraday" ? "，含价格、均价与成交量" : "，含 K 线、均线与成交量"}${activeIndicators ? `，叠加 ${activeIndicators}` : ""}；红涨绿跌，可滚轮缩放、拖拽平移。`}
            dataTable={chartDataTable(data)}
          />
          {data.mode === "intraday" && data.resolution === "m5" && (
            <p className="mt-1 text-[11px] text-muted-foreground">分时以 5 分钟数据近似。</p>
          )}
        </>
      )}

      {data && (
        <div className="mt-2 space-y-0.5 text-[11px] leading-5 text-muted-foreground">
          {degradeNote && <p>{degradeNote}</p>}
          {data.mode !== "intraday" && settings.ma && (
            <p>均线为收盘价的简单移动平均（{settings.maPeriods.map((p) => `MA${p}`).join(" / ")}）。</p>
          )}
          {settings.boll && (
            <p>布林线 BOLL（{settings.bollPeriod} 周期，{settings.bollMult} 倍总体标准差；中轨为简单移动平均）。</p>
          )}
          {settings.sub === "macd" && (
            <p>副图 MACD（{settings.macd.fast},{settings.macd.slow},{settings.macd.signal}）：DIF = EMA(快线) − EMA(慢线)，DEA = EMA(DIF, 信号)，柱 = (DIF − DEA) × 2。</p>
          )}
          {settings.sub === "kdj" && (
            <p>副图 KDJ（{settings.kdj.n},{settings.kdj.k},{settings.kdj.d}）：RSV 按 {settings.kdj.n} 根高低，K / D 初值 50，J = 3K − 2D。</p>
          )}
          {settings.sub === "rsi" && (
            <p>副图 RSI（{settings.rsiPeriods.join(",")}）：简单平均涨跌幅，无下跌记为 100。</p>
          )}
          {subUnavailable && indicators?.sub && (
            <p>当前 K 线数量不足，{indicators.sub.label} 暂时无法计算。</p>
          )}
          {bars.length > 0 && (
            <p>图表支持滚轮缩放、拖拽平移、底部滑条与双击复位；悬停十字光标查看数值。只画行情，不构成买卖信号。</p>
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
