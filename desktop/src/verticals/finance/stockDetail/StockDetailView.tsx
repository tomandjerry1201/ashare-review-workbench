/**
 * 个股详情纯展示组件:头部(名称/代码/市场/操作)、行情指标卡、K 线插槽、关联笔记与我的相关交易。
 * 不依赖 effect / 路由请求,SSR 测试直接传 props 即可渲染。
 */
import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, CandlestickChart, NotebookPen, RefreshCw, Star } from "lucide-react";

import { GlassCard } from "@/components/ui/GlassCard";
import { StaleBadge } from "@/components/ui/StaleBadge";
import type { Quote } from "@/lib/api";
import { normalizeMarketSymbol } from "@/lib/marketSymbol";
import type { Note } from "@/lib/notes";
import { tradeSourceLabel, tradeSourceShort, tradeTypeLabel, type TradeRecord } from "@/lib/ledgerTrade";
import { reviewNotePath } from "@/reviewNotes/filter";
import { cn } from "@/lib/utils";
import {
  fmtAmountYuan, fmtMarketCapYi, fmtMultiple, fmtPct, fmtPctPlain, fmtPrice, fmtTime,
  marketLabelOf, noteDateText, toneClass, tradeSummaryParts,
} from "./helpers";

const BTN = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50";

export interface StockDetailViewProps {
  /** 规范代码(A 股 6 位 / 港股 00700.HK / 美股 AAPL) */
  symbol: string;
  name?: string | null;
  quote?: Quote | null;
  quoteLoading?: boolean;
  quoteError?: string | null;
  quoteRefreshing?: boolean;
  onRefreshQuote?: () => void;
  inWatch: boolean;
  watchBusy?: boolean;
  watchError?: string | null;
  onToggleWatch?: () => void;
  notes?: readonly Note[];
  trades?: readonly TradeRecord[];
  tradesLoading?: boolean;
  tradesError?: string | null;
  onRetryTrades?: () => void;
  hide?: boolean;
  onBack?: () => void;
  /** 行情/指标区左侧的 K 线插槽(页面容器传入 KlineCard,测试可省略) */
  kline?: ReactNode;
}

const QUOTE_TILES: {
  label: string;
  value: (q: Quote | null) => string;
  tone?: (q: Quote | null) => string;
}[] = [
  { label: "现价", value: (q) => fmtPrice(q?.price) },
  { label: "涨跌幅", value: (q) => fmtPct(q?.change_pct), tone: (q) => toneClass(q?.change_pct) },
  { label: "昨收", value: (q) => fmtPrice(q?.last_close) },
  { label: "市盈率TTM", value: (q) => fmtMultiple(q?.pe_ttm) },
  { label: "市净率", value: (q) => fmtMultiple(q?.pb) },
  { label: "总市值", value: (q) => fmtMarketCapYi(q?.mcap_yi) },
  { label: "成交额", value: (q) => fmtAmountYuan(q?.amount_yuan) },
  { label: "换手率", value: (q) => fmtPctPlain(q?.turnover_pct) },
  { label: "涨停价", value: (q) => fmtPrice(q?.limit_up) },
  { label: "跌停价", value: (q) => fmtPrice(q?.limit_down) },
];

function QuotePanel({
  quote, loading, error, refreshing, onRefresh,
}: {
  quote: Quote | null;
  loading: boolean;
  error: string | null;
  refreshing: boolean;
  onRefresh?: () => void;
}) {
  const fetchedAt = fmtTime(quote?.fetched_at);
  return (
    <GlassCard className="h-fit">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">行情指标</h2>
        {fetchedAt && <span className="text-[11px] text-muted-foreground">取数时间 {fetchedAt}</span>}
        {quote?.stale && <StaleBadge at={quote.fetched_at} reason={quote.stale_reason} />}
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading || refreshing}
          title="手动重新获取行情"
          className={cn(BTN, "ml-auto")}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", (loading || refreshing) && "animate-spin")} />
          {refreshing ? "刷新中…" : "刷新行情"}
        </button>
      </div>

      {loading && <p role="status" className="mb-2 text-xs text-muted-foreground">行情加载中…</p>}
      {error && <p role="alert" className="mb-2 text-xs text-warning">行情没取到：{error}</p>}
      {!quote && !loading && !error && (
        <p className="mb-2 text-xs text-muted-foreground">暂无行情数据，下面各项显示「—」。</p>
      )}
      {quote?.stale && (
        <p className="mb-2 text-[11px] leading-relaxed text-warning">
          当前显示的是旧快照{quote.stale_reason ? `（${quote.stale_reason}）` : ""}，不是最新成交。
        </p>
      )}

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2">
        {QUOTE_TILES.map((tile) => (
          <div key={tile.label} className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-[11px] text-muted-foreground">{tile.label}</dt>
            <dd className={cn("mt-0.5 font-mono text-sm tabular-nums", tile.tone?.(quote) ?? "")}>{tile.value(quote)}</dd>
          </div>
        ))}
      </dl>
      {quote?.quote_time && (
        <p className="mt-2 text-[11px] text-muted-foreground">行情成交时间 {quote.quote_time}</p>
      )}
    </GlassCard>
  );
}

function NotesSection({ notes }: { notes: readonly Note[] }) {
  return (
    <GlassCard>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">关联复盘笔记</h2>
        {notes.length > 0 && <span className="text-[11px] text-muted-foreground">共 {notes.length} 条</span>}
      </div>
      {notes.length === 0 ? (
        <p className="text-xs text-muted-foreground">还没有引用这只股票的复盘笔记</p>
      ) : (
        <ul className="space-y-2">
          {notes.map((note, i) => {
            const raw = note as unknown as Record<string, unknown>;
            const id = typeof raw.id === "string" ? raw.id : "";
            const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "未命名笔记";
            const date = noteDateText(note);
            const body = (
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0 truncate text-sm">{title}</span>
                {date && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{date}</span>}
              </div>
            );
            return (
              <li key={id || i}>
                {id ? (
                  <Link
                    to={reviewNotePath(id)}
                    className="block rounded-lg border border-border/60 px-3 py-2 transition-colors hover:border-primary/50 hover:bg-muted/20"
                  >
                    {body}
                  </Link>
                ) : (
                  <div className="rounded-lg border border-border/60 px-3 py-2">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </GlassCard>
  );
}

function TradesSection({
  trades, loading, error, hide, onRetry,
}: {
  trades: readonly TradeRecord[];
  loading: boolean;
  error: string | null;
  hide: boolean;
  onRetry?: () => void;
}) {
  return (
    <GlassCard>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">我的相关交易</h2>
        {trades.length > 0 && <span className="text-[11px] text-muted-foreground">共 {trades.length} 笔</span>}
      </div>
      {loading && <p role="status" className="mb-2 text-xs text-muted-foreground">交易记录加载中…</p>}
      {error && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-xs text-warning">
          <span>交易记录没取到：{error}</span>
          {onRetry && (
            <button type="button" onClick={onRetry} className={BTN}>
              <RefreshCw className="h-3.5 w-3.5" /> 重试
            </button>
          )}
        </div>
      )}
      {!loading && !error && trades.length === 0 ? (
        <p className="text-xs text-muted-foreground">还没有这只股票的交易记录</p>
      ) : null}
      {trades.length > 0 && (
        <ul className="space-y-2">
          {trades.map((t) => {
            const code = normalizeMarketSymbol(t.symbol) ?? t.symbol;
            const name = (t.name || "").trim();
            const summary = tradeSummaryParts(t, hide);
            const body = (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">{t.date || "—"}</span>
                  <span className="rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground">{tradeTypeLabel(t.type)}</span>
                  <span
                    title={tradeSourceLabel(t)}
                    className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    {tradeSourceShort(t)}
                  </span>
                  <span className="ml-auto text-[11px] text-muted-foreground">查看详情 →</span>
                </div>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium">{name || code}</span>
                  {name && name !== code && <span className="font-mono text-xs text-muted-foreground">{code}</span>}
                </div>
                {summary.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    {summary.map((part, i) => (
                      <span key={i}>{i > 0 ? `· ${part}` : part}</span>
                    ))}
                  </div>
                )}
              </>
            );
            return (
              <li key={t.id}>
                {t.id ? (
                  <Link
                    to={`/trade/${encodeURIComponent(t.id)}`}
                    className="block rounded-lg border border-border/60 px-3 py-2 transition-colors hover:border-primary/50 hover:bg-muted/20"
                  >
                    {body}
                  </Link>
                ) : (
                  <div className="rounded-lg border border-border/60 px-3 py-2">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </GlassCard>
  );
}

export function StockDetailView({
  symbol,
  name,
  quote = null,
  quoteLoading = false,
  quoteError = null,
  quoteRefreshing = false,
  onRefreshQuote,
  inWatch,
  watchBusy = false,
  watchError = null,
  onToggleWatch,
  notes = [],
  trades = [],
  tradesLoading = false,
  tradesError = null,
  onRetryTrades,
  hide = false,
  onBack,
  kline,
}: StockDetailViewProps) {
  const canonical = normalizeMarketSymbol(symbol) ?? String(symbol ?? "").trim();
  const market = marketLabelOf(canonical);
  const q = quote ?? null;
  const displayName = (typeof name === "string" && name.trim()) || q?.name?.trim() || canonical;
  const relatedNotes = notes;
  const relatedTrades = trades;

  return (
    <div className="space-y-4">
      <div>
        <button
          type="button"
          onClick={onBack}
          title="返回上一页"
          className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> 返回
        </button>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-2">
              <h1 className="workspace-title">{displayName}</h1>
              {displayName !== canonical && (
                <span className="font-mono text-sm text-muted-foreground">{canonical}</span>
              )}
              {market && (
                <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {market}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onToggleWatch}
              disabled={watchBusy}
              aria-pressed={inWatch}
              title={inWatch ? "点击从自选移除" : "加入自选"}
              className={cn(
                BTN,
                inWatch && "border-primary/50 bg-primary/15 text-primary hover:bg-primary/20",
              )}
            >
              <Star className={cn("h-3.5 w-3.5", inWatch && "fill-current")} />
              {inWatch ? "已自选" : "加自选"}
            </button>
            <Link to={`/research?symbol=${encodeURIComponent(canonical)}`} className={BTN}>
              <CandlestickChart className="h-3.5 w-3.5" /> 去个股深挖
            </Link>
            <Link
              to={`/review-notes/new?stock=${encodeURIComponent(canonical)}&name=${encodeURIComponent(displayName)}`}
              className={BTN}
            >
              <NotebookPen className="h-3.5 w-3.5" /> 写复盘笔记
            </Link>
          </div>
        </div>
        {watchError && (
          <p role="alert" className="mt-2 text-xs text-warning">自选操作失败：{watchError}</p>
        )}
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">{kline}</div>
        <QuotePanel
          quote={q}
          loading={quoteLoading}
          error={quoteError}
          refreshing={quoteRefreshing}
          onRefresh={onRefreshQuote}
        />
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <NotesSection notes={relatedNotes} />
        <TradesSection
          trades={relatedTrades}
          loading={tradesLoading}
          error={tradesError}
          hide={hide}
          onRetry={onRetryTrades}
        />
      </div>
    </div>
  );
}

/** 代码无效 / 缺失时的纯展示空状态(容器在下面挂 SymbolSearch) */
export function StockInvalidView({
  value,
  search,
  onBack,
}: {
  value?: string | null;
  search?: ReactNode;
  onBack?: () => void;
}) {
  const raw = typeof value === "string" ? value.trim() : "";
  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={onBack}
        title="返回上一页"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" /> 返回
      </button>
      <GlassCard>
        <div className="space-y-3">
          <div>
            <h1 className="workspace-title">没有找到这只股票</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {raw
                ? `「${raw}」不是可识别的股票代码（支持 A 股 6 位代码、港股代码 .HK、美股代码）。`
                : "地址里缺少股票代码。"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">可以在下面搜索代码或名称，重新选一只股票。</p>
          </div>
          {search ?? (
            <p className="text-xs text-muted-foreground">请从页面顶部或下方搜索框重新选择股票。</p>
          )}
        </div>
      </GlassCard>
    </div>
  );
}
