/**
 * 复盘笔记列表页的纯展示视图（SSR 可测；不依赖 URL / 网络 / 用户交互以外的状态）。
 *
 * 默认紧凑列表（NoteRow）：单行标题 + 日期 + 摘要 + 自动股票标签 chips，一屏能扫更多笔记；
 * 可切到卡片视图（NoteCard）。顶部工具条：搜索 / 排序 / 列表-卡片切换 / 自动股票标签筛选条。
 * 搜索 / 标签 / 排序 / 视图 / 置顶 / 楼层号等全部行为由外部状态和回调驱动。
 */
import { useMemo } from "react";
import { NotebookPen, PenLine, RefreshCw, Search, X } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState } from "@/components/ui/Feedback";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { Disclaimer } from "@/components/ui/Disclaimer";
import type { Note } from "@/lib/notes";
import type { TradeRecord } from "@/lib/ledgerTrade";
import { cn } from "@/lib/utils";
import { NoteCard } from "./NoteCard";
import { NoteRow } from "./NoteRow";
import {
  filterReviewNotes,
  floorNumbers,
  reviewNotesOf,
  sortReviewNotes,
  tagCounts,
  type ReviewDensity,
  type ReviewSort,
} from "./filter";
import {
  noteStockTags,
  stockTagDetectorFor,
  type StockDirectoryItem,
  type StockTag,
} from "./stockTags";

const BTN_PRIMARY =
  "inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";
const BTN_GHOST =
  "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:opacity-50";

export interface ReviewNotesViewProps {
  notes: Note[];
  trades?: TradeRecord[];
  /** 股票名称目录（用于把正文里的股票名称识别为标签；缺省时仍按代码 / 旧引用识别） */
  stockDirectory?: readonly StockDirectoryItem[];
  q?: string;
  selectedTags?: string[];
  sort?: ReviewSort;
  density?: ReviewDensity;
  highlightId?: string | null;
  hide?: boolean;
  refreshing?: boolean;
  refreshError?: string;
  actionError?: string;
  notice?: string;
  onQueryChange?: (q: string) => void;
  onToggleTag?: (tag: string) => void;
  onClearTags?: () => void;
  onClearFilters?: () => void;
  onSortChange?: (sort: ReviewSort) => void;
  onDensityChange?: (density: ReviewDensity) => void;
  onCreate?: () => void;
  onRefresh?: () => void;
  onOpen?: (note: Note) => void;
  onEdit?: (note: Note) => void;
  onPin?: (note: Note) => void;
  onDelete?: (note: Note) => void;
  onShare?: (note: Note) => void;
  onCopy?: (note: Note) => void;
}

export function ReviewNotesView({
  notes,
  trades = [],
  stockDirectory,
  q = "",
  selectedTags = [],
  sort = "new",
  density = "list",
  highlightId = null,
  hide = false,
  refreshing = false,
  refreshError = "",
  actionError = "",
  notice = "",
  onQueryChange,
  onToggleTag,
  onClearTags,
  onClearFilters,
  onSortChange,
  onDensityChange,
  onCreate,
  onRefresh,
  onOpen,
  onEdit,
  onPin,
  onDelete,
  onShare,
  onCopy,
}: ReviewNotesViewProps) {
  const reviewNotes = reviewNotesOf(notes);
  const floors = floorNumbers(reviewNotes);
  const counts = tagCounts(reviewNotes, stockDirectory);
  const filtered = filterReviewNotes(reviewNotes, { q, tags: selectedTags, stockDirectory });
  const sorted = sortReviewNotes(filtered, sort);
  const hasFilter = Boolean(q.trim() || selectedTags.length);
  const isCard = density === "card";

  const detector = useMemo(() => stockTagDetectorFor(stockDirectory), [stockDirectory]);
  const tagsByNote = useMemo(() => {
    const map = new Map<string, StockTag[]>();
    for (const note of reviewNotesOf(notes)) map.set(note.id, noteStockTags(note, detector));
    return map;
  }, [notes, detector]);

  return (
    <div className="mx-auto max-w-[1040px] pb-8">
      <PageHeader
        title="复盘笔记"
        subtitle="盘面观察、交易复盘与明日验证要点都记在本机；正文提到股票名称或代码会自动识别成标签，按股票、关键词或复盘日回看。"
        actions={
          <>
            <button type="button" onClick={() => onRefresh?.()} disabled={refreshing} className={BTN_GHOST} title="重新读取本机复盘笔记">
              <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} aria-hidden="true" />
              {refreshing ? "刷新中…" : "刷新"}
            </button>
            <button type="button" onClick={() => onCreate?.()} className={BTN_PRIMARY}>
              <PenLine className="h-4 w-4" aria-hidden="true" /> 写复盘笔记
            </button>
          </>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span role="status">
          共 {reviewNotes.length} 条复盘笔记{hasFilter ? ` · 已筛选 ${sorted.length} 条` : ""}
        </span>
        {hasFilter && (
          <button
            type="button"
            onClick={() => onClearFilters?.()}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground/80 transition-colors hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" /> 清空筛选
          </button>
        )}
      </div>

      {refreshError && (
        <p role="alert" className="mb-4 border-l-2 border-destructive/70 py-1 pl-3 text-xs text-destructive">
          刷新失败：{refreshError}
        </p>
      )}
      {actionError && (
        <p role="alert" className="mb-4 border-l-2 border-destructive/70 py-1 pl-3 text-xs text-destructive">
          {actionError}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-4 border-l-2 border-primary/60 py-1 pl-3 text-xs text-muted-foreground">
          {notice}
        </p>
      )}

      {/* 轻盈筛选工具条：细线分隔，不加厚重面板；桌面端滚动时吸顶 */}
      <div className="z-20 -mx-1 bg-background px-1 pb-2 pt-1 md:sticky md:top-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/60 pb-2.5">
          <div className="relative min-w-[200px] flex-1">
            <Search
              className="pointer-events-none absolute left-1 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/55"
              aria-hidden="true"
            />
            <input
              type="search"
              value={q}
              onChange={(e) => onQueryChange?.(e.target.value)}
              placeholder="搜索标题、正文或股票"
              aria-label="搜索复盘笔记"
              className="w-full border-b border-border/60 bg-transparent py-1.5 pl-6 pr-7 text-sm outline-none transition-colors placeholder:text-muted-foreground/50 focus:border-primary/60"
            />
            {q && (
              <button
                type="button"
                onClick={() => onQueryChange?.("")}
                aria-label="清除搜索"
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedToggle
              label="排序"
              value={sort}
              options={[{ key: "new", label: "最新" }, { key: "old", label: "最早" }]}
              onChange={(v) => onSortChange?.(v)}
            />
            <SegmentedToggle
              label="显示密度"
              value={density}
              options={[{ key: "list", label: "列表" }, { key: "card", label: "卡片" }]}
              onChange={(v) => onDensityChange?.(v)}
            />
          </div>
        </div>

        {counts.length > 0 && (
          <div className="flex items-center gap-2 border-b border-border/40 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5">
              {counts.map(({ tag, label, symbol, count }) => {
                const active = selectedTags.includes(tag) || selectedTags.includes(label) || selectedTags.includes(symbol);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    title={label !== symbol ? `${label} ${symbol}` : symbol}
                    onClick={() => onToggleTag?.(tag)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-xs transition-colors",
                      active
                        ? "bg-primary/12 font-medium text-primary"
                        : "text-muted-foreground hover:bg-muted/55 hover:text-foreground",
                    )}
                  >
                    {label}
                    <span className="font-mono text-[10px] tabular-nums opacity-60">{count}</span>
                  </button>
                );
              })}
            </div>
            {selectedTags.length > 0 && (
              <button
                type="button"
                onClick={() => onClearTags?.()}
                className="shrink-0 text-[11px] text-muted-foreground/80 transition-colors hover:text-foreground"
              >
                清空标签
              </button>
            )}
          </div>
        )}
      </div>

      {reviewNotes.length === 0 ? (
        <EmptyState
          className="mt-6"
          icon={NotebookPen}
          title="还没有复盘笔记"
          detail="把今天的盘面观察、复盘结论和明日验证要点写下来；写到股票名称或代码会自动成为标签，之后可以按股票、关键词或复盘日回看。"
          action={
            <button type="button" onClick={() => onCreate?.()} className={BTN_PRIMARY}>
              <PenLine className="h-4 w-4" aria-hidden="true" /> 写第一条复盘笔记
            </button>
          }
        />
      ) : sorted.length === 0 ? (
        <EmptyState
          className="mt-6"
          icon={Search}
          title="没有符合条件的笔记"
          detail="换个关键词，或清除股票标签筛选看看全部复盘笔记。"
          action={
            <button type="button" onClick={() => onClearFilters?.()} className={BTN_GHOST}>
              清除筛选
            </button>
          }
        />
      ) : isCard ? (
        <div className="mt-3 grid items-stretch gap-3.5 md:grid-cols-2">
          {sorted.map((note) => (
            <NoteCard
              key={note.id}
              note={note}
              floor={floors.get(note.id)}
              trades={trades}
              stockTags={tagsByNote.get(note.id) ?? []}
              hide={hide}
              highlight={Boolean(highlightId && highlightId === note.id)}
              onOpen={onOpen}
              onEdit={onEdit}
              onPin={onPin}
              onShare={onShare}
              onCopy={onCopy}
              onDelete={onDelete}
            />
          ))}
        </div>
      ) : (
        <div className="mt-2 border-t border-border/45">
          {sorted.map((note) => (
            <NoteRow
              key={note.id}
              note={note}
              floor={floors.get(note.id)}
              trades={trades}
              stockTags={tagsByNote.get(note.id) ?? []}
              hide={hide}
              highlight={Boolean(highlightId && highlightId === note.id)}
              onOpen={onOpen}
              onEdit={onEdit}
              onPin={onPin}
              onShare={onShare}
              onCopy={onCopy}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}

      <div className="mt-10 border-t border-border/40 pt-4">
        <Disclaimer compact />
      </div>
    </div>
  );
}
