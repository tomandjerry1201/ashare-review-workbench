/**
 * 龙虎榜 · 每日榜单。
 * 纯展示 DailyView(可 SSR 测试) + 容器 DailyTab(读 URL ?date= / 筛选、加载、展开个股上榜明细、导出图片、AI 上下文)。
 * 默认隐藏 ST 股、显示创业板/科创板;筛选口径同时作用于摘要、榜单、导出图片与 AI 上下文。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Download, RotateCcw } from "lucide-react";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { EmptyState } from "@/components/ui/Feedback";
import { StockLink } from "@/components/StockLink";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { useAiDraft, useAiPage } from "../../../core/ai/pageContext";
import {
  applyDailyFilters, BUY_TEXT, dailyFilterNote, dailyNetLeaders, DEFAULT_DAILY_FILTERS, errorText, formatCompactSignedMoney, formatCount,
  formatMoney, formatPct, formatPlainPct, formatPrice, formatSignedMoney, isGemOrStarStock, isStStock, moneyColor, pctColor, SELL_TEXT,
  stockStatusText, type DailyFilters,
} from "./format";
import { AiDraftButton, ErrorBlock, LoadingBlock, NotesList, SeatKindBadge, Section } from "./Shared";
import { DAILY_AI_SUGGESTIONS, dailyAiContext, dailyDraftPrompt } from "./aiContext";
import { downloadLhbPoster } from "./poster";
import type {
  LhbDailyReason, LhbDailyResult, LhbDailyStock, LhbInstitution, LhbSeatPill, LhbStockResult, LhbStockSeatRow,
} from "./types";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const BTN = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40";

/** 从 URL 查询参数读筛选:st=1 显示 ST(缺省/0 隐藏);gem=0 隐藏创业板/科创板(缺省/1 显示) */
export function parseDailyFilterParams(params: URLSearchParams): DailyFilters {
  return {
    showSt: params.get("st") === "1",
    showGemStar: params.get("gem") !== "0",
  };
}

/** 把筛选写回 URL 查询参数(保留 date 与其他参数) */
export function applyDailyFilterParams(prev: URLSearchParams, filters: DailyFilters): URLSearchParams {
  const next = new URLSearchParams(prev);
  if (filters.showSt) next.set("st", "1"); else next.delete("st");
  if (!filters.showGemStar) next.set("gem", "0"); else next.delete("gem");
  return next;
}

export type StockDetailState =
  | { state: "loading" }
  | { state: "done"; data: LhbStockResult }
  | { state: "failed"; why: string };

export interface DailyViewProps {
  data: LhbDailyResult;
  expanded: Record<string, StockDetailState>;
  onToggle: (code: string) => void;
  onRetryDetail?: (code: string) => void;
  onDateChange?: (date: string) => void;
  onAiDraft?: (() => void) | null;
  filters?: DailyFilters;
  onFiltersChange?: (next: DailyFilters) => void;
  onExport?: ((filtered: LhbDailyResult) => void | Promise<void>) | null;
  exporting?: boolean;
  exportError?: string | null;
}

function primaryReasonOf(s: LhbDailyStock): string {
  return s.primary_reason || s.reasons?.[0]?.reason_raw || "—";
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right font-mono text-foreground">{children}</span>
    </div>
  );
}

function ReasonBlock({ reason, index }: { reason: LhbDailyReason; index: number }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card/60 p-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-xs font-medium">上榜原因 {index + 1}</span>
        <span className="text-xs">{reason.reason_raw || "—"}</span>
        {reason.reason_norm && reason.reason_norm !== reason.reason_raw && (
          <span className="text-[11px] text-muted-foreground">归类：{reason.reason_norm}</span>
        )}
      </div>
      <div className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-[11px] sm:grid-cols-2 lg:grid-cols-3">
        <Metric label="买入额"><span data-side="buy" className={BUY_TEXT}>{formatMoney(reason.lhb_buy_amount)}</span></Metric>
        <Metric label="卖出额"><span data-side="sell" className={SELL_TEXT}>{formatMoney(reason.lhb_sell_amount)}</span></Metric>
        <Metric label="净额"><span className={moneyColor(reason.lhb_net_amount)}>{formatSignedMoney(reason.lhb_net_amount)}</span></Metric>
        <Metric label="净买占比">{formatPlainPct(reason.net_ratio)}</Metric>
        <Metric label="成交占比">{formatPlainPct(reason.deal_ratio)}</Metric>
        <Metric label="买入席位">{formatCount(reason.buy_seat_count)}</Metric>
        <Metric label="卖出席位">{formatCount(reason.sell_seat_count)}</Metric>
        <Metric label="次日"><span className={pctColor(reason.d1_chg)}>{formatPct(reason.d1_chg)}</span></Metric>
        <Metric label="2日"><span className={pctColor(reason.d2_chg)}>{formatPct(reason.d2_chg)}</span></Metric>
        <Metric label="5日"><span className={pctColor(reason.d5_chg)}>{formatPct(reason.d5_chg)}</span></Metric>
        <Metric label="10日"><span className={pctColor(reason.d10_chg)}>{formatPct(reason.d10_chg)}</span></Metric>
      </div>
      {reason.explain && <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">说明：{reason.explain}</p>}
    </div>
  );
}

function InstitutionPanel({ institution }: { institution: LhbInstitution | null }) {
  return (
    <div className="rounded-lg border border-border/60 p-2.5">
      <p className="mb-1.5 text-xs font-medium">机构统计</p>
      {institution ? (
        <div className="grid grid-cols-1 gap-x-4 gap-y-1 text-[11px] sm:grid-cols-2 lg:grid-cols-3">
          <Metric label="机构买入次数">{formatCount(institution.inst_buy_count)}</Metric>
          <Metric label="机构卖出次数">{formatCount(institution.inst_sell_count)}</Metric>
          <Metric label="机构买入额"><span data-side="buy" className={BUY_TEXT}>{formatMoney(institution.inst_buy_amount)}</span></Metric>
          <Metric label="机构卖出额"><span data-side="sell" className={SELL_TEXT}>{formatMoney(institution.inst_sell_amount)}</span></Metric>
          <Metric label="机构净额"><span className={moneyColor(institution.inst_net_amount)}>{formatSignedMoney(institution.inst_net_amount)}</span></Metric>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">没有机构专用席位数据（—）。</p>
      )}
    </div>
  );
}

function SeatList({ title, rows, side }: { title: string; rows: LhbStockSeatRow[]; side: "BUY" | "SELL" }) {
  return (
    <div className="rounded-lg border border-border/60 p-2.5">
      <p className="mb-1.5 text-xs font-medium">{title}</p>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">没有{side === "BUY" ? "买入" : "卖出"}席位明细</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={`${r.seat_id}-${r.rank ?? i}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px]">
              <span className="min-w-0">
                <span className="mr-1 font-mono text-muted-foreground">{r.rank ?? i + 1}.</span>
                <Link to={`/lhb/seat?seat=${encodeURIComponent(r.seat_id)}`} className="font-medium text-foreground hover:text-primary">
                  {r.short_name || r.seat_name || "—"}
                </Link>
                {r.short_name && r.seat_name && r.seat_name !== r.short_name && (
                  <span className="ml-1 text-muted-foreground">{r.seat_name}</span>
                )}
                <SeatKindBadge kind={r.seat_kind} />
              </span>
              <span className="shrink-0 font-mono text-muted-foreground">
                买 <span data-side="buy" className={BUY_TEXT}>{formatMoney(r.buy_amount)}</span> · 卖{" "}
                <span data-side="sell" className={SELL_TEXT}>{formatMoney(r.sell_amount)}</span> · 净{" "}
                <span className={moneyColor(r.net_amount)}>{formatSignedMoney(r.net_amount)}</span>
                <span className="ml-1 text-[10px]">（占买 {formatPlainPct(r.buy_ratio)} · 占卖 {formatPlainPct(r.sell_ratio)}）</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 展开行:一只股票的全部上榜原因 + 机构统计 + 买入/卖出席位 Top5 */
export function StockDetailPanel({ code, state, onRetry }: {
  code: string;
  state: StockDetailState | undefined;
  onRetry?: () => void;
}) {
  if (!state) return null;
  if (state.state === "loading") {
    return <p role="status" className="text-xs text-muted-foreground">正在加载 {code} 的上榜明细…</p>;
  }
  if (state.state === "failed") {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-xs text-warning">上榜明细没取到：{state.why}</p>
        {onRetry && (
          <button type="button" onClick={onRetry} className="rounded-md border border-border/60 px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground">
            重试
          </button>
        )}
      </div>
    );
  }
  const d = state.data;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StockLink symbol={d.code} name={d.name || d.code} className="text-sm font-semibold">{d.name || d.code}</StockLink>
        <StockLink symbol={d.code} name={d.code} className="font-mono text-muted-foreground">{d.code}</StockLink>
        <span className="text-muted-foreground">{d.date} 上榜明细</span>
        <span className="text-muted-foreground">共 {formatCount(d.events.length)} 条上榜原因</span>
      </div>
      {d.events.length > 0 ? (
        <div className="space-y-2">
          {d.events.map((r, i) => <ReasonBlock key={`${r.reason_raw}-${i}`} reason={r} index={i} />)}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">没有上榜原因明细。</p>
      )}
      <InstitutionPanel institution={d.institution} />
      <div className="grid gap-3 md:grid-cols-2">
        <SeatList title="买入席位 Top5" rows={d.seats.buy.slice(0, 5)} side="BUY" />
        <SeatList title="卖出席位 Top5" rows={d.seats.sell.slice(0, 5)} side="SELL" />
      </div>
      <NotesList notes={d.notes} />
    </div>
  );
}

function seatPillTitle(p: LhbSeatPill): string {
  return `${p.seat_name || p.short_name || "—"}｜买入 ${formatMoney(p.buy_amount)}｜卖出 ${formatMoney(p.sell_amount)}｜净额 ${formatSignedMoney(p.net_amount)}`;
}

function SeatPill({ pill, side }: { pill: LhbSeatPill; side: "buy" | "sell" }) {
  const name = pill.short_name || pill.seat_name || "—";
  const amount = formatCompactSignedMoney(pill.net_amount);
  return (
    <Link
      to={`/lhb/seat?seat=${encodeURIComponent(pill.seat_id)}`}
      onClick={(e) => e.stopPropagation()}
      title={seatPillTitle(pill)}
      data-side={side}
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] transition-colors",
        side === "buy"
          ? "border-danger/30 bg-danger/10 text-danger hover:bg-danger/15"
          : "border-success/30 bg-success/10 text-success hover:bg-success/15",
      )}
    >
      <span className="min-w-0 truncate">{name}</span>
      <span className="shrink-0 font-mono">{amount}</span>
    </Link>
  );
}

function StockCard({ stock: s, index, open, detail, onToggle, onRetryDetail }: {
  stock: LhbDailyStock;
  index: number;
  open: boolean;
  detail: StockDetailState | undefined;
  onToggle: (code: string) => void;
  onRetryDetail?: (code: string) => void;
}) {
  const rank = index + 1;
  const st = isStStock(s);
  const gemStar = isGemOrStarStock(s);
  const boardBadge = s.board_type || (gemStar ? "创业板/科创板" : "");
  const status = stockStatusText(s);
  const buySeats = Array.isArray(s.top_buy_seats) ? s.top_buy_seats : [];
  const sellSeats = Array.isArray(s.top_sell_seats) ? s.top_sell_seats : [];
  const reason = primaryReasonOf(s);
  const reasonCount = s.reasons?.length ?? 0;
  return (
    <li className={cn(
      "rounded-xl border transition-colors",
      open ? "border-primary/40 bg-muted/15" : "border-border/60 bg-card/40",
    )}>
      <div className="flex items-start gap-3 p-3">
        <span
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border font-mono text-[11px] font-semibold tabular-nums",
            rank <= 3
              ? "border-danger/30 bg-danger/10 text-danger"
              : "border-border/50 bg-muted/30 text-muted-foreground",
          )}
          aria-label={`排名 ${rank}`}
        >
          {String(rank).padStart(2, "0")}
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                {s.name
                  ? <StockLink symbol={s.code} name={s.name} className="text-left text-sm font-semibold">{s.name}</StockLink>
                  : <span className="text-muted-foreground">—</span>}
                <StockLink symbol={s.code} name={s.code} className="font-mono text-[11px] text-muted-foreground">{s.code}</StockLink>
                {s.market && <span className="text-[10px] text-muted-foreground/80">{s.market}</span>}
                {boardBadge && (
                  <span className="rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                    {boardBadge}
                  </span>
                )}
                {st && (
                  <span className="rounded border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-warning" title="ST 股票">ST</span>
                )}
                <span className={cn("font-mono text-sm font-medium tabular-nums", pctColor(s.pct_chg))}>{formatPct(s.pct_chg)}</span>
                {status && <span className={cn("text-[11px] font-medium", pctColor(s.pct_chg))}>{status}</span>}
              </div>
              <p className="text-[11px] text-muted-foreground">
                换手率 <span className="font-mono">{formatPlainPct(s.turnover_rate)}</span>
                {" · "}成交额 <span className="font-mono">{formatMoney(s.amount)}</span>
                {" · "}流通市值 <span className="font-mono">{formatMoney(s.float_market_cap)}</span>
                {" · "}收盘 <span className="font-mono">{formatPrice(s.close)}</span>
              </p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                <span className="text-foreground/75">{reason}</span>
                {reasonCount > 1 && <span className="ml-1 whitespace-nowrap text-[10px] text-muted-foreground">共 {reasonCount} 条</span>}
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <span className="text-[10px] text-muted-foreground">龙虎榜净买额</span>
              <span className={cn("font-mono text-base font-semibold tabular-nums sm:text-lg", moneyColor(s.lhb_net_amount))}>
                {formatSignedMoney(s.lhb_net_amount)}
              </span>
              <button
                type="button"
                onClick={() => onToggle(s.code)}
                aria-expanded={open}
                aria-label={`${open ? "收起" : "展开"} ${s.name || s.code} 上榜明细`}
                title={open ? "收起上榜明细" : "展开上榜明细"}
                className="inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {open ? "收起" : "展开"}
                <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {buySeats.map((p, i) => <SeatPill key={`buy-${p.seat_id}-${i}`} pill={p} side="buy" />)}
            {sellSeats.map((p, i) => <SeatPill key={`sell-${p.seat_id}-${i}`} pill={p} side="sell" />)}
            {buySeats.length === 0 && sellSeats.length === 0 && (
              <button
                type="button"
                onClick={() => onToggle(s.code)}
                className="text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {open ? "收起上榜明细" : "展开查看席位明细"}
              </button>
            )}
          </div>
        </div>
      </div>
      {open && (
        <div className="border-t border-border/50 bg-muted/10 p-3">
          <StockDetailPanel code={s.code} state={detail} onRetry={() => onRetryDetail?.(s.code)} />
        </div>
      )}
    </li>
  );
}

/** 纯展示:日期/筛选工具栏 + 轻量摘要 + 卡片榜单 + 展开明细 */
export function DailyView({
  data, expanded, onToggle, onRetryDetail, onDateChange, onAiDraft,
  filters = DEFAULT_DAILY_FILTERS, onFiltersChange, onExport, exporting = false, exportError = null,
}: DailyViewProps) {
  const filtered = useMemo(() => applyDailyFilters(data, filters), [data, filters]);
  const rawCount = data.stocks?.length ?? 0;
  const filteredCount = filtered.stocks.length;
  const leaders = dailyNetLeaders(filtered.stocks);
  const hasWarning = !data.covered || data.trading_day === false;
  const toggle = (code: string) => onToggle(code);
  const changeFilter = (patch: Partial<DailyFilters>) => {
    onFiltersChange?.({ ...filters, ...patch });
  };
  const resetFilters = () => onFiltersChange?.(DEFAULT_DAILY_FILTERS);
  const handleExport = () => {
    if (exporting || filteredCount === 0 || !onExport) return;
    void Promise.resolve(onExport(filtered));
  };

  return (
    <div className="space-y-3">
      <div className="glass space-y-3 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CalendarPicker
              ariaLabel="龙虎榜日期"
              title="选择龙虎榜交易日"
              value={data.date}
              onChange={(d) => { if (d) onDateChange?.(d); }}
              min={data.first_date}
              max={data.latest_date}
              marked={data.latest_date}
              placeholder={data.date ?? "选择日期"}
              align="left"
            />
            <button
              type="button"
              onClick={() => { if (data.prev_date) onDateChange?.(data.prev_date); }}
              disabled={!data.prev_date}
              title={data.prev_date ? `上一交易日 ${data.prev_date}` : "没有更早的交易日"}
              className={BTN}
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />上一交易日
            </button>
            <button
              type="button"
              onClick={() => { if (data.next_date) onDateChange?.(data.next_date); }}
              disabled={!data.next_date}
              title={data.next_date ? `下一交易日 ${data.next_date}` : "没有更晚的交易日"}
              className={BTN}
            >
              下一交易日<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {data.latest_date && data.date !== data.latest_date && (
              <button
                type="button"
                onClick={() => { if (data.latest_date) onDateChange?.(data.latest_date); }}
                className={BTN}
                title="回到最新有数据的交易日"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />回到最新
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting || filteredCount === 0}
              title={filteredCount === 0 ? "当前没有可导出的上榜股票" : "导出当前筛选后的榜单前 15 名为 PNG 图片"}
              className="inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs text-primary transition-colors hover:bg-primary/15 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {exporting ? "导出中…" : "导出图片"}
            </button>
            <AiDraftButton label="让 AI 复盘今日榜单" onClick={onAiDraft} showHint />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border/50 pt-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={filters.showGemStar}
                onChange={(e) => changeFilter({ showGemStar: e.target.checked })}
                className="h-3.5 w-3.5 accent-primary"
              />
              显示创业板/科创板
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={filters.showSt}
                onChange={(e) => changeFilter({ showSt: e.target.checked })}
                className="h-3.5 w-3.5 accent-primary"
              />
              显示 ST 股
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span>数据日期 <b className="font-mono text-foreground">{data.date ?? "—"}</b></span>
            {data.latest_date && <span>最新有数据日 <b className="font-mono text-foreground">{data.latest_date}</b></span>}
            <span className={cn(
              "rounded border px-1.5 py-0.5",
              data.covered ? "border-border/60 text-muted-foreground" : "border-warning/40 bg-warning/10 text-warning",
            )}>
              {data.covered ? "历史库已覆盖" : "历史库未覆盖"}
            </span>
            <span className="rounded border border-border/60 px-1.5 py-0.5">
              {data.trading_day === true ? "交易日" : data.trading_day === false ? "非交易日" : "交易日未知"}
            </span>
            {data.covered && rawCount > 0 && (
              <span>显示 <b className="font-mono text-foreground">{filteredCount}</b> / {rawCount} 只</span>
            )}
          </div>
        </div>

        {exportError && (
          <p role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            {exportError}
          </p>
        )}
      </div>

      {hasWarning && (
        <div role="status" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">
          {!data.covered && <p className="font-medium">当前日期不在历史龙虎榜覆盖范围内。</p>}
          {data.trading_day === false && <p className="font-medium">当前日期不是交易日。</p>}
        </div>
      )}

      {data.notes.length > 0 && (
        <details className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
            数据口径与说明（{data.notes.length} 条）
          </summary>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px] leading-relaxed">
            {data.notes.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}
          </ul>
        </details>
      )}

      {data.covered && filteredCount > 0 && (
        <div className="glass flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2.5 py-1">
            上榜 <b className="font-mono text-xs text-foreground">{formatCount(filtered.counts.stocks)}</b> 只
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2.5 py-1">
            事件 <b className="font-mono text-xs text-foreground">{formatCount(filtered.counts.events)}</b> 条
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2.5 py-1">
            净买入 <b className="font-mono text-xs text-danger">{formatCount(filtered.counts.net_buy_stocks)}</b> 只
            {" / "}净卖出 <b className="font-mono text-xs text-success">{formatCount(filtered.counts.net_sell_stocks)}</b> 只
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2.5 py-1">
            主事件合计买入 <b data-side="buy" className={cn("font-mono text-xs", BUY_TEXT)}>{formatMoney(filtered.counts.total_buy)}</b>
            {" / "}卖出 <b data-side="sell" className={cn("font-mono text-xs", SELL_TEXT)}>{formatMoney(filtered.counts.total_sell)}</b>
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-danger/30 bg-danger/10 px-2.5 py-1 text-danger">
            净买第一
            {leaders.topBuy ? (
              <>
                <b className="text-foreground">{leaders.topBuy.name}</b>
                <b className="font-mono">{formatSignedMoney(leaders.topBuy.amount)}</b>
              </>
            ) : (
              <b className="font-mono">—</b>
            )}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-success/30 bg-success/10 px-2.5 py-1 text-success">
            净卖第一
            {leaders.topSell ? (
              <>
                <b className="text-foreground">{leaders.topSell.name}</b>
                <b className="font-mono">{formatSignedMoney(leaders.topSell.amount)}</b>
              </>
            ) : (
              <b className="font-mono">—</b>
            )}
          </span>
        </div>
      )}

      {!data.covered ? (
        <div className="glass p-4">
          <EmptyState
            icon={CalendarDays}
            title="该日期不在龙虎榜历史覆盖范围内"
            detail={data.notes[0] ?? "换一个已覆盖的交易日查看，或回到最新有数据的日期。"}
            action={data.latest_date && data.date !== data.latest_date ? (
              <button
                type="button"
                onClick={() => { if (data.latest_date) onDateChange?.(data.latest_date); }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs text-primary hover:bg-primary/15"
              >
                回到最新（{data.latest_date}）
              </button>
            ) : undefined}
          />
        </div>
      ) : rawCount === 0 ? (
        <div className="glass p-4">
          <EmptyState
            icon={CalendarDays}
            title="这一天没有龙虎榜上榜股票"
            detail={data.trading_day === false ? "当天不是交易日，没有榜单。" : "该交易日暂无上榜记录；可切换其他交易日查看。"}
          />
        </div>
      ) : filteredCount === 0 ? (
        <div className="glass p-4">
          <EmptyState
            icon={CalendarDays}
            title="当前筛选下没有上榜股票"
            detail={`该日共有 ${rawCount} 只上榜股票，但被筛选条件隐藏了（${dailyFilterNote(filters)}）。`}
            action={(
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs text-primary hover:bg-primary/15"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />重置筛选
              </button>
            )}
          />
        </div>
      ) : (
        <Section
          title="每日榜单"
          extra={<span>按龙虎榜净买额降序 · 共 {formatCount(filteredCount)} 只 · 点击卡片展开上榜明细</span>}
        >
          <ul className="space-y-2">
            {filtered.stocks.map((s, idx) => (
              <StockCard
                key={`${s.code}-${idx}`}
                stock={s}
                index={idx}
                open={Boolean(expanded[s.code])}
                detail={expanded[s.code]}
                onToggle={toggle}
                onRetryDetail={onRetryDetail}
              />
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

/** 容器:URL 的 ?date= / 筛选参数是单一真相;默认不传日期由后端给最新有数据日并写回地址 */
export function DailyTab() {
  const [params, setParams] = useSearchParams();
  const rawDate = params.get("date");
  const dateParam = rawDate && ISO_DAY.test(rawDate) ? rawDate : undefined;
  const stParam = params.get("st");
  const gemParam = params.get("gem");
  const filters = useMemo<DailyFilters>(
    () => ({ showSt: stParam === "1", showGemStar: gemParam !== "0" }),
    [stParam, gemParam],
  );
  const draft = useAiDraft();

  const [data, setData] = useState<LhbDailyResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, StockDetailState>>({});
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const seq = useRef(0);
  const detailCtl = useRef<Record<string, AbortController>>({});
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const dataRef = useRef<LhbDailyResult | null>(null);
  dataRef.current = data;
  const skipDateRef = useRef<string | null>(null);

  useEffect(() => {
    if (dateParam && skipDateRef.current === dateParam) {
      skipDateRef.current = null;
      return;
    }
    skipDateRef.current = null;
    const ctl = new AbortController();
    const my = ++seq.current;
    for (const c of Object.values(detailCtl.current)) c.abort();
    detailCtl.current = {};
    setExpanded({});
    setLoading(true);
    setError(null);
    setData(null);
    setExportError(null);
    backend.lhbDaily({ ...(dateParam ? { date: dateParam } : {}) }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setData(res);
        setLoading(false);
        if (!dateParam && res.date) {
          skipDateRef.current = res.date;
          setParams((prev) => {
            const next = new URLSearchParams(prev);
            if (next.get("date") !== res.date) next.set("date", res.date!);
            return next;
          }, { replace: true });
        }
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setLoading(false);
        setError(errorText(e));
      });
    return () => ctl.abort();
  }, [dateParam, reloadNonce, setParams]);

  useEffect(() => () => {
    for (const c of Object.values(detailCtl.current)) c.abort();
    detailCtl.current = {};
  }, []);

  const loadDetail = (code: string, day: string) => {
    detailCtl.current[code]?.abort();
    const ctl = new AbortController();
    detailCtl.current[code] = ctl;
    setExpanded((prev) => ({ ...prev, [code]: { state: "loading" } }));
    backend.lhbStock({ date: day, code }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted) return;
        setExpanded((prev) => (prev[code] ? { ...prev, [code]: { state: "done", data: res } } : prev));
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        setExpanded((prev) => (prev[code] ? { ...prev, [code]: { state: "failed", why: errorText(e) } } : prev));
      });
  };

  const toggle = (code: string) => {
    if (expandedRef.current[code]) {
      detailCtl.current[code]?.abort();
      delete detailCtl.current[code];
      setExpanded((prev) => {
        const next = { ...prev };
        delete next[code];
        return next;
      });
      return;
    }
    const day = dataRef.current?.date ?? dateParam;
    if (!day) {
      setExpanded((prev) => ({ ...prev, [code]: { state: "failed", why: "没有可用的交易日" } }));
      return;
    }
    loadDetail(code, day);
  };

  const changeDate = (next: string) => {
    if (!ISO_DAY.test(next)) return;
    setExportError(null);
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set("date", next);
      return p;
    }, { replace: true });
  };

  const changeFilters = (next: DailyFilters) => {
    if (next.showSt === filters.showSt && next.showGemStar === filters.showGemStar) return;
    setExportError(null);
    setParams((prev) => applyDailyFilterParams(prev, next), { replace: true });
  };

  const runExport = async (filtered: LhbDailyResult) => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      await downloadLhbPoster(filtered, { topN: 15 });
    } catch (e: unknown) {
      setExportError(`导出图片失败：${errorText(e)}`);
    } finally {
      setExporting(false);
    }
  };

  const filtered = useMemo(() => (data ? applyDailyFilters(data, filters) : null), [data, filters]);

  // 登记当前页给右上角「问 Agent」:筛选后的数据 + 筛选状态说明;key 按日期与筛选变化
  useAiPage(filtered ? {
    key: `lhb:daily:${filtered.date ?? dateParam ?? "unknown"}:${filters.showSt ? 1 : 0}:${filters.showGemStar ? 1 : 0}`,
    title: "龙虎榜 · 每日榜单",
    context: dailyAiContext(filtered, dailyFilterNote(filters)),
    suggestions: DAILY_AI_SUGGESTIONS,
  } : null);

  if (error) return <ErrorBlock title="龙虎榜每日榜单没取到" message={error} onRetry={() => setReloadNonce((n) => n + 1)} />;
  if (loading || !data) return <LoadingBlock label="龙虎榜每日榜单" />;
  return (
    <DailyView
      data={data}
      expanded={expanded}
      onToggle={toggle}
      onRetryDetail={(code) => {
        const day = dataRef.current?.date ?? dateParam;
        if (day) loadDetail(code, day);
      }}
      onDateChange={changeDate}
      onAiDraft={draft ? () => draft(dailyDraftPrompt(data.date)) : null}
      filters={filters}
      onFiltersChange={changeFilters}
      onExport={runExport}
      exporting={exporting}
      exportError={exportError}
    />
  );
}
