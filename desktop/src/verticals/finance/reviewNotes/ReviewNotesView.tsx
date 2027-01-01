/**
 * 复盘笔记页的纯展示视图（SSR 可测；不依赖 URL / 网络 / 用户交互以外的状态）。
 */
import { NotebookPen, Plus, RefreshCw, Search, X } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { EmptyState } from "@/components/ui/Feedback";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { Disclaimer } from "@/components/ui/Disclaimer";
import type { Note } from "@/lib/notes";
import type { TradeRecord } from "@/lib/ledgerTrade";
import { NoteCard } from "./NoteCard";
import {
  filterReviewNotes,
  floorNumbers,
  reviewNotesOf,
  sortReviewNotes,
  tagCounts,
  type ReviewDensity,
  type ReviewSort,
} from "./filter";

const BTN_PRIMARY =
  "inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";
const BTN_GHOST =
  "inline-flex items-center gap-1.5 rounded-lg border border-border/70 px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50";

export interface ReviewNotesViewProps {
  notes: Note[];
  trades?: TradeRecord[];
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
  onEdit?: (note: Note) => void;
  onPin?: (note: Note) => void;
  onDelete?: (note: Note) => void;
  onShare?: (note: Note) => void;
  onCopy?: (note: Note) => void;
}

export function ReviewNotesView({
  notes,
  trades = [],
  q = "",
  selectedTags = [],
  sort = "new",
  density = "full",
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
  onEdit,
  onPin,
  onDelete,
  onShare,
  onCopy,
}: ReviewNotesViewProps) {
  const reviewNotes = reviewNotesOf(notes);
  const floors = floorNumbers(reviewNotes);
  const counts = tagCounts(reviewNotes);
  const filtered = filterReviewNotes(reviewNotes, { q, tags: selectedTags });
  const sorted = sortReviewNotes(filtered, sort);
  const hasFilter = Boolean(q.trim() || selectedTags.length);

  return (
    <div>
      <PageHeader
        title="复盘笔记"
        subtitle="把每日盘面、交易复盘和明日验证要点记在本机；支持 Markdown、股票 / 交易引用与附件，记录只保存在自己的数据里。"
        actions={
          <>
            <button type="button" onClick={() => onRefresh?.()} disabled={refreshing} className={BTN_GHOST}>
              <RefreshCw className={refreshing ? "h-4 w-4 animate-spin" : "h-4 w-4"} aria-hidden="true" />
              {refreshing ? "刷新中…" : "刷新"}
            </button>
            <button type="button" onClick={() => onCreate?.()} className={BTN_PRIMARY}>
              <Plus className="h-4 w-4" aria-hidden="true" /> 写复盘笔记
            </button>
          </>
        }
      />

      {refreshError && (
        <p role="alert" className="mb-3 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive">
          刷新失败：{refreshError}
        </p>
      )}
      {actionError && (
        <p role="alert" className="mb-3 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive">
          {actionError}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
          {notice}
        </p>
      )}

      <div className="mb-4 space-y-3 rounded-xl border border-border/60 bg-card/40 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" aria-hidden="true" />
            <input
              type="search"
              value={q}
              onChange={(e) => onQueryChange?.(e.target.value)}
              placeholder="搜索标题、正文、标签、股票或复盘日"
              aria-label="搜索复盘笔记"
              className="w-full rounded-lg border border-border bg-background/60 py-1.5 pl-8 pr-8 text-sm outline-none focus:border-primary/60"
            />
            {q && (
              <button
                type="button"
                onClick={() => onQueryChange?.("")}
                aria-label="清除搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <SegmentedToggle
            label="排序"
            value={sort}
            options={[{ key: "new", label: "最新" }, { key: "old", label: "最早" }]}
            onChange={(v) => onSortChange?.(v)}
          />
          <SegmentedToggle
            label="显示密度"
            value={density}
            options={[{ key: "full", label: "完整" }, { key: "compact", label: "精简" }]}
            onChange={(v) => onDensityChange?.(v)}
          />
          <span role="status" className="text-xs text-muted-foreground">
            共 {reviewNotes.length} 条复盘笔记，当前显示 {sorted.length} 条
          </span>
          {hasFilter && (
            <button
              type="button"
              onClick={() => onClearFilters?.()}
              className="inline-flex items-center gap-1 rounded-lg border border-border/60 px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" aria-hidden="true" /> 清空筛选
            </button>
          )}
        </div>

        {counts.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-[11px] text-muted-foreground">标签</span>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-1">
              {counts.map(({ tag, count }) => {
                const active = selectedTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onToggleTag?.(tag)}
                    className={
                      "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs transition-colors " +
                      (active
                        ? "border-primary/60 bg-primary/15 text-primary"
                        : "border-border/60 bg-muted/20 text-muted-foreground hover:border-primary/40 hover:text-foreground")
                    }
                  >
                    #{tag}
                    <span className="font-mono text-[10px] opacity-70">{count}</span>
                  </button>
                );
              })}
            </div>
            {selectedTags.length > 0 && (
              <button
                type="button"
                onClick={() => onClearTags?.()}
                className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
              >
                清空标签
              </button>
            )}
          </div>
        )}
      </div>

      {reviewNotes.length === 0 ? (
        <GlassCard>
          <EmptyState
            icon={NotebookPen}
            title="还没有复盘笔记"
            detail="把今天的盘面观察、复盘结论和明日验证要点写下来，之后可以按标签、股票或复盘日回看。"
            action={
              <button type="button" onClick={() => onCreate?.()} className={BTN_PRIMARY}>
                <Plus className="h-4 w-4" aria-hidden="true" /> 写第一条复盘笔记
              </button>
            }
          />
        </GlassCard>
      ) : sorted.length === 0 ? (
        <GlassCard>
          <EmptyState
            icon={Search}
            title="没有符合条件的笔记"
            detail="换个关键词，或清除标签筛选看看全部复盘笔记。"
            action={
              <button type="button" onClick={() => onClearFilters?.()} className={BTN_GHOST}>
                清除筛选
              </button>
            }
          />
        </GlassCard>
      ) : (
        <div className="space-y-3">
          {sorted.map((note) => (
            <NoteCard
              key={note.id}
              note={note}
              floor={floors.get(note.id)}
              trades={trades}
              density={density}
              selectedTags={selectedTags}
              hide={hide}
              highlight={Boolean(highlightId && highlightId === note.id)}
              onToggleTag={onToggleTag}
              onPin={onPin}
              onEdit={onEdit}
              onShare={onShare}
              onCopy={onCopy}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}

      <Disclaimer />
    </div>
  );
}
