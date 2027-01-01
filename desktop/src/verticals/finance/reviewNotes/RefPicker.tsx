/**
 * 复盘笔记「引用交易记录」选择器（交易专用；股票由正文自动识别，不再有股票选择 / 股票引用）。
 * 纯展示 RefPickerView 负责渲染与纯函数过滤，容器 RefPicker 负责 loadTrades 与状态。
 * 交易列表不展示金额，隐私模式下股数 / 价格遮成 ••••；最多显示最近 50 条。
 *
 * 选择器内可直接「添加交易记录」：内联表单（不弹窗）写入本机 trade 台账并自动引用到当前笔记，
 * 无需跳到交易日志页；交易本身仍只在本机、不进 AI，笔记台账只保存 trade_id。
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Search, X } from "lucide-react";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import {
  cachedTrades,
  createTradeRecord,
  loadTrades,
  mergeTradeRecords,
  tradeRefLabel,
  tradeSourceKind,
  tradeSourceLabel,
  tradeSourceShort,
  tradeTypeLabel,
  type TradeRecord,
} from "@/lib/ledgerTrade";
import type { TradeForm } from "@/lib/holdings";
import { hideIf } from "@/lib/privacy";
import { useStockDirectory } from "@/lib/stockDirectory";
import { cleanNoteRefs, type NoteRef } from "@/lib/notes";
import { cn } from "@/lib/utils";
import { InlineTradeForm } from "./InlineTradeForm";
import type { StockDirectoryItem } from "./stockTags";

export type TradeSourceFilter = "all" | "broker" | "manual";

export const TRADE_LIST_LIMIT = 50;

/** 交易列表过滤：来源（全部 / 交割单 / 自行上传）+ 关键词（日期 / 代码 / 名称），按日期倒序，最多 limit 条 */
export function filterTradeOptions(
  trades: TradeRecord[],
  opts: { source?: TradeSourceFilter; query?: string; limit?: number } = {},
): TradeRecord[] {
  const source = opts.source ?? "all";
  const tokens = String(opts.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const limit = opts.limit === undefined ? TRADE_LIST_LIMIT : opts.limit;
  const matched = trades.filter((t) => {
    if (source !== "all" && tradeSourceKind(t) !== source) return false;
    if (!tokens.length) return true;
    const hay = `${t.date} ${t.symbol} ${t.name ?? ""}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
  return matched
    .slice()
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      const ac = a.created_at ?? "";
      const bc = b.created_at ?? "";
      if (ac !== bc) return ac < bc ? 1 : -1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .slice(0, limit);
}

function sameRefKey(a: NoteRef, b: NoteRef): boolean {
  if (a.type !== b.type) return false;
  return a.type === "stock" ? b.type === "stock" && a.symbol === b.symbol : b.type === "trade" && a.trade_id === b.trade_id;
}

export interface TradeListState {
  loading: boolean;
  error: string;
  trades: TradeRecord[];
}

export interface RefPickerViewProps {
  refs: NoteRef[];
  onRemove?: (ref: NoteRef) => void;
  tradeState?: TradeListState;
  onRetryTrades?: () => void;
  tradeSource?: TradeSourceFilter;
  onTradeSourceChange?: (source: TradeSourceFilter) => void;
  tradeQuery?: string;
  onTradeQueryChange?: (query: string) => void;
  onPickTrade?: (trade: TradeRecord) => void;
  hide?: boolean;
  /** 是否在选择器内重复展示已引用 chips（侧栏已有独立引用区时传 false） */
  showRefs?: boolean;
  className?: string;
  /** 内联新增交易的默认日期（笔记复盘日；不合法则本地今天） */
  defaultDate?: string;
  /** SSR 测试用：初始就展开内联添加表单 */
  initialAdding?: boolean;
  /** 本地股票目录（用于选择代码后自动带出名称） */
  stockDirectory?: readonly StockDirectoryItem[];
  /** 保存内联新增的交易（容器里调 createTradeRecord；成功后返回新记录用于提示） */
  onCreateTrade?: (form: TradeForm) => Promise<TradeRecord | void> | TradeRecord | void;
  /** 外部控制的保存中 / 保存错误（SSR 测试用） */
  creating?: boolean;
  createError?: string;
}

export function RefPickerView({
  refs,
  onRemove,
  tradeState = { loading: false, error: "", trades: [] },
  onRetryTrades,
  tradeSource = "all",
  onTradeSourceChange,
  tradeQuery = "",
  onTradeQueryChange,
  onPickTrade,
  hide = false,
  showRefs = true,
  className,
  defaultDate,
  initialAdding = false,
  stockDirectory,
  onCreateTrade,
  creating = false,
  createError = "",
}: RefPickerViewProps) {
  const [adding, setAdding] = useState(Boolean(initialAdding));
  const [notice, setNotice] = useState("");

  const cleanRefs = cleanNoteRefs(refs).filter(
    (ref): ref is Extract<NoteRef, { type: "trade" }> => ref.type === "trade",
  );
  const tradesById = useMemo(() => new Map(tradeState.trades.map((t) => [t.id, t])), [tradeState.trades]);
  const allMatched = filterTradeOptions(tradeState.trades, {
    source: tradeSource,
    query: tradeQuery,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const shownTrades = allMatched.slice(0, TRADE_LIST_LIMIT);
  const hasTrades = tradeState.trades.length > 0;

  const toggleAdding = () => {
    if (!adding) setNotice("");
    setAdding((prev) => !prev);
  };

  const handleCreate = async (form: TradeForm) => {
    const result = onCreateTrade ? await onCreateTrade(form) : undefined;
    const created = result && typeof result === "object" ? result : null;
    const label = created
      ? tradeRefLabel(created)
      : `${form.date} ${tradeTypeLabel(form.type)} ${form.name.trim() || form.symbol.trim()}`.trim();
    setNotice(`已添加并引用 ${label}`.trim());
    setAdding(false);
  };

  return (
    <div className={cn("w-full min-w-0 rounded-lg border border-border/60 bg-background/40 p-2.5", className)}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={toggleAdding}
          aria-label="添加交易记录"
          aria-expanded={adding}
          aria-controls="ref-picker-new-trade"
          title="直接添加一笔交易记录并引用到当前笔记"
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors",
            adding
              ? "border-primary/50 bg-primary/[0.08] text-primary"
              : "border-border/60 text-muted-foreground hover:border-primary/40 hover:text-foreground",
          )}
        >
          <Plus className="h-3 w-3" aria-hidden="true" /> 添加交易记录
        </button>
        {cleanRefs.length > 0 && (
          <span className="text-[11px] text-muted-foreground">已引用 {cleanRefs.length} 笔交易</span>
        )}
      </div>

      {notice && (
        <p
          role="status"
          className="mb-2 rounded-md border border-primary/25 bg-primary/[0.06] px-2 py-1.5 text-[11px] leading-4 text-primary"
        >
          {notice}
        </p>
      )}

      {adding && (
        <div id="ref-picker-new-trade" className="mb-2.5">
          <InlineTradeForm
            defaultDate={defaultDate}
            hide={hide}
            stockDirectory={stockDirectory}
            onSubmit={handleCreate}
            onCancel={() => setAdding(false)}
            creating={creating}
            externalError={createError}
          />
        </div>
      )}

      {showRefs && cleanRefs.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {cleanRefs.map((ref) => {
            const trade = tradesById.get(ref.trade_id);
            const label = trade ? tradeRefLabel(trade) : "交易记录";
            return (
              <span
                key={`trade:${ref.trade_id}`}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2 py-0.5 text-[11px]"
              >
                <span className="truncate">{label}</span>
                <button
                  type="button"
                  onClick={() => onRemove?.(ref)}
                  aria-label={`移除引用 ${ref.trade_id}`}
                  title="移除引用"
                  className="shrink-0 text-muted-foreground hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="space-y-2">
        <div className="flex flex-col gap-2">
          <SegmentedToggle
            label="交易来源"
            value={tradeSource}
            options={[
              { key: "all", label: "全部" },
              { key: "broker", label: "交割单" },
              { key: "manual", label: "自行上传" },
            ]}
            onChange={(v) => onTradeSourceChange?.(v)}
          />
          <div className="relative w-full min-w-0">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" aria-hidden="true" />
            <input
              value={tradeQuery}
              onChange={(e) => onTradeQueryChange?.(e.target.value)}
              placeholder="搜索日期、代码或名称"
              aria-label="搜索交易记录"
              className="w-full rounded-lg border border-border bg-background/60 py-1.5 pl-8 pr-2 text-xs outline-none focus:border-primary/60"
            />
          </div>
        </div>

        {tradeState.loading && tradeState.trades.length === 0 ? (
          <p role="status" className="flex items-center gap-1.5 py-3 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> 正在读取交易记录…
          </p>
        ) : (
          <>
            {tradeState.error && (
              <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/[0.06] px-2.5 py-2 text-xs text-destructive">
                <p>交易记录没读到：{tradeState.error}</p>
                <button
                  type="button"
                  onClick={() => onRetryTrades?.()}
                  className="mt-1 inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-0.5 text-[11px] hover:bg-destructive/10"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" /> 重试
                </button>
              </div>
            )}
            {shownTrades.length === 0 ? (
              tradeState.error ? null : (
                <p className="py-3 text-xs text-muted-foreground">
                  {hasTrades ? "没有匹配的交易记录" : "还没有交易记录"}
                </p>
              )
            ) : (
              <>
                <p className="text-[11px] text-muted-foreground">
                  共 {allMatched.length} 条，显示最近 {shownTrades.length} 条（最多 {TRADE_LIST_LIMIT} 条）
                </p>
                <ul className="max-h-64 space-y-1 overflow-y-auto overscroll-contain pr-0.5">
                  {shownTrades.map((t) => {
                    const ref: NoteRef = { type: "trade", trade_id: t.id };
                    const already = cleanRefs.some((r) => sameRefKey(r, ref));
                    const shares = t.shares != null ? `${t.shares} 股` : "—";
                    const price = t.price != null ? `${t.price} 元` : "—";
                    return (
                      <li key={t.id}>
                        <button
                          type="button"
                          disabled={already}
                          onClick={() => onPickTrade?.(t)}
                          title={tradeSourceLabel(t)}
                          className={cn(
                            "flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-border/50 px-2 py-1.5 text-left text-[11px] transition-colors",
                            already ? "cursor-default opacity-60" : "hover:border-primary/50 hover:bg-muted/30",
                          )}
                        >
                          <span className="font-mono tabular-nums text-foreground">{t.date}</span>
                          <span className="rounded bg-muted/50 px-1 py-0.5 text-[10px] text-muted-foreground">{tradeTypeLabel(t.type)}</span>
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {t.name ? `${t.name} ${t.symbol}` : t.symbol}
                          </span>
                          <span className="rounded-full border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {tradeSourceShort(t)}
                          </span>
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {hideIf(hide, shares)} · {hideIf(hide, price)}
                          </span>
                          {already && <span className="text-[10px] text-primary">已引用</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export interface RefPickerProps {
  refs: NoteRef[];
  onAdd: (ref: NoteRef) => void;
  onRemove: (ref: NoteRef) => void;
  hide?: boolean;
  showRefs?: boolean;
  className?: string;
  /** 内联新增交易的默认日期（笔记复盘日） */
  defaultDate?: string;
  /** 新交易写入台账并引用后通知调用方更新 trades（编辑页引用卡片即时显示） */
  onTradeCreated?: (trade: TradeRecord) => void;
}

/** 引用选择器容器：挂载时读取交易台账（loadTrades），选中只回调交易引用 */
export function RefPicker({
  refs,
  onAdd,
  onRemove,
  hide = false,
  showRefs = true,
  className,
  defaultDate,
  onTradeCreated,
}: RefPickerProps) {
  const [tradeSource, setTradeSource] = useState<TradeSourceFilter>("all");
  const [tradeQuery, setTradeQuery] = useState("");
  const [tradeState, setTradeState] = useState<TradeListState>(() => ({
    loading: true,
    error: "",
    trades: cachedTrades(),
  }));
  const [reloadTick, setReloadTick] = useState(0);
  const { items: stockDirectory } = useStockDirectory();

  useEffect(() => {
    const ctl = new AbortController();
    setTradeState((s) => ({ ...s, loading: true, error: "" }));
    loadTrades({ refresh: reloadTick > 0, signal: ctl.signal })
      .then((list) => {
        if (ctl.signal.aborted) return;
        setTradeState({ loading: false, error: "", trades: list });
      })
      .catch((e) => {
        if (ctl.signal.aborted) return;
        const why = e instanceof Error ? e.message : String(e);
        setTradeState((s) => ({ ...s, loading: false, error: why }));
      });
    return () => ctl.abort();
  }, [reloadTick]);

  const addTrade = (t: TradeRecord) => {
    onAdd({ type: "trade", trade_id: t.id });
  };

  const createTrade = async (form: TradeForm) => {
    const saved = await createTradeRecord(form);
    setTradeState((prev) => ({
      loading: false,
      error: "",
      trades: mergeTradeRecords(prev.trades, saved),
    }));
    onAdd({ type: "trade", trade_id: saved.id });
    onTradeCreated?.(saved);
    return saved;
  };

  return (
    <RefPickerView
      refs={refs}
      onRemove={onRemove}
      tradeState={tradeState}
      onRetryTrades={() => setReloadTick((n) => n + 1)}
      tradeSource={tradeSource}
      onTradeSourceChange={setTradeSource}
      tradeQuery={tradeQuery}
      onTradeQueryChange={setTradeQuery}
      onPickTrade={addTrade}
      hide={hide}
      showRefs={showRefs}
      className={className}
      defaultDate={defaultDate}
      stockDirectory={stockDirectory}
      onCreateTrade={createTrade}
    />
  );
}
