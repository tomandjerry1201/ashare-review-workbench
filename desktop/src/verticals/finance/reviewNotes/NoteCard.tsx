/**
 * 复盘笔记卡片（「卡片」视图；纯展示，SSR 可测）。
 *
 * - 真正的圆角卡片：拖满网格高度、无毛玻璃 / 无 glow；标题 / 阅读全文 / 操作各自是独立交互，卡片本身不是 <a>；
 * - 内部层次：元信息 → 标题 → 正文预览（渐隐 + 阅读全文）→ 自动股票标签 chips → 交易引用紧凑卡片（最多 2 条 + +N）→ 附件摘要 → 底部操作；
 * - 自动股票标签来自标题 + 正文识别（含旧 stock refs 兼容），点击进入个股详情（StockLink）；
 * - 隐私模式：标题 / 正文过 maskPrivateText，交易引用遮价格 / 股数，卡片不渲染附件图片。
 */
import { Link } from "react-router-dom";
import {
  ArrowRight,
  BookOpen,
  Copy,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  ReceiptText,
  Share2,
  Trash2,
} from "lucide-react";
import { StockLink } from "@/components/StockLink";
import { cleanNoteRefs, type Note, type NoteRef } from "@/lib/notes";
import type { TradeRecord } from "@/lib/ledgerTrade";
import { maskPrivateText } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { NoteMarkdown } from "./NoteMarkdown";
import { TradeRefCard } from "./TradeRefCard";
import { formatBeijingDateTime } from "./format";
import { reviewNoteEditPath, reviewNotePath } from "./filter";
import { noteStockTags, stockTagLabel, type StockTag } from "./stockTags";
import { tradeRefHoverSummary } from "./tradeRefView";

const ACTION_BTN =
  "inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50";

export interface NoteCardProps {
  note: Note;
  /** 稳定楼层号（#001），由页面按全部复盘笔记升序编号后传入 */
  floor?: string;
  trades?: TradeRecord[];
  /** 自动识别的股票标签（由列表页用 detector 一次算好传入；不传时按旧数据兜底） */
  stockTags?: StockTag[];
  hide?: boolean;
  highlight?: boolean;
  onOpen?: (note: Note) => void;
  onEdit?: (note: Note) => void;
  onPin?: (note: Note) => void;
  onShare?: (note: Note) => void;
  onCopy?: (note: Note) => void;
  onDelete?: (note: Note) => void;
}

export function NoteCard({
  note,
  floor,
  trades = [],
  stockTags,
  hide = false,
  highlight = false,
  onOpen,
  onEdit,
  onPin,
  onShare,
  onCopy,
  onDelete,
}: NoteCardProps) {
  const shown = (text: string) => (hide ? maskPrivateText(text) : text);
  const refs = cleanNoteRefs(note.refs);
  const tradeRefs = refs.filter((r): r is Extract<NoteRef, { type: "trade" }> => r.type === "trade");
  const tradeMap = new Map(trades.map((t) => [t.id, t]));
  const shownTradeRefs = tradeRefs.slice(0, 2);
  const extraTradeRefs = tradeRefs.length - shownTradeRefs.length;
  const extraTradeTitle = tradeRefs
    .slice(2)
    .map((ref) => {
      const t = tradeMap.get(ref.trade_id);
      return t ? tradeRefHoverSummary(t, hide) : "交易记录已删除";
    })
    .join("\n");
  const attachments = note.attachments ?? [];
  const hiddenImages = attachments.filter((a) => a.kind === "image");
  const tags = stockTags ?? noteStockTags(note);
  const updated = note.updatedAt && note.updatedAt !== note.ts ? note.updatedAt : null;
  const detailHref = reviewNotePath(note.id);
  const editHref = reviewNoteEditPath(note.id);
  const titleId = `review-note-title-${note.id}`;
  const hasContent = Boolean(String(note.content ?? "").trim());

  const openLink = (e: React.MouseEvent) => {
    if (!onOpen) return;
    e.preventDefault();
    onOpen(note);
  };
  const editLink = (e: React.MouseEvent) => {
    if (!onEdit) return;
    e.preventDefault();
    onEdit(note);
  };

  return (
    <article
      id={`review-note-${note.id}`}
      data-note-id={note.id}
      aria-labelledby={titleId}
      className={cn(
        "group relative flex h-full min-w-0 flex-col rounded-2xl border border-border/65 bg-card/55 p-4 transition-colors hover:border-primary/35 hover:bg-card/70 sm:p-5",
        note.pinned && "before:absolute before:bottom-5 before:left-0 before:top-5 before:w-[2px] before:rounded-full before:bg-primary/60",
        highlight && "border-primary/45 bg-primary/[0.04] ring-1 ring-primary/25",
      )}
    >
      {/* 顶部元信息 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-5 text-muted-foreground">
        {floor && (
          <span className="font-mono text-[11px] tabular-nums tracking-tight text-muted-foreground/80">{floor}</span>
        )}
        {note.pinned && (
          <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-primary/90">
            <Pin className="h-3 w-3" aria-hidden="true" /> 置顶
          </span>
        )}
        {note.reviewDate && <span>复盘日 {note.reviewDate}</span>}
        {note.reviewDate && <span aria-hidden="true" className="text-muted-foreground/35">·</span>}
        <span>记录于 {formatBeijingDateTime(note.ts)}</span>
        {updated && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/35">·</span>
            <span>编辑于 {formatBeijingDateTime(updated)}</span>
          </>
        )}
      </div>

      {/* 标题 */}
      <h2 className="mt-1.5">
        <Link
          id={titleId}
          to={detailHref}
          onClick={openLink}
          className="break-words text-lg font-semibold leading-7 tracking-[-0.01em] text-foreground transition-colors hover:text-primary"
        >
          {shown(note.title)}
        </Link>
      </h2>

      {/* 正文预览 */}
      {hasContent && (
        <div className="mt-2.5">
          <div className="relative max-h-[5.6rem] overflow-hidden">
            <div className="pb-6">
              <NoteMarkdown content={shown(note.content)} hide={hide} className="note-prose-compact" />
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background via-background/75 to-transparent"
            />
          </div>
          <Link
            to={detailHref}
            onClick={openLink}
            className="mt-1 inline-flex items-center gap-1 text-[13px] font-medium text-primary/90 transition-colors hover:text-primary hover:underline hover:underline-offset-2"
          >
            阅读全文 <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
      )}

      {/* 中部信息区：自动股票标签 / 交易引用 / 附件摘要（flex-1 让底部操作对齐） */}
      <div className="mt-3 flex flex-1 flex-col gap-2.5">
        {tags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {tags.map((tag) => (
              <StockLink
                key={tag.symbol}
                symbol={tag.symbol}
                name={tag.name || undefined}
                title={tag.name ? `${tag.name} ${tag.symbol} 个股详情` : `${tag.symbol} 个股详情`}
                className="inline-flex max-w-[13rem] items-center truncate rounded-full bg-muted/45 px-2 py-0.5 text-[11.5px] text-foreground/85 no-underline hover:bg-muted hover:text-primary"
              >
                {stockTagLabel(tag)}
              </StockLink>
            ))}
          </div>
        )}

        {tradeRefs.length > 0 && (
          <div className="space-y-1.5" role="group" aria-label={`交易引用 ${tradeRefs.length}`}>
            <div className="flex items-center gap-1 text-[10.5px] text-muted-foreground/75">
              <ReceiptText className="h-3 w-3 text-muted-foreground/60" aria-hidden="true" />
              <span>交易引用 {tradeRefs.length}</span>
            </div>
            {shownTradeRefs.map((ref) => (
              <TradeRefCard
                key={`trade:${ref.trade_id}`}
                trade={tradeMap.get(ref.trade_id)}
                tradeId={ref.trade_id}
                variant="card"
                hide={hide}
              />
            ))}
            {extraTradeRefs > 0 && (
              <span
                className="inline-flex items-center rounded-full border border-border/55 bg-muted/25 px-1.5 py-0.5 text-[10.5px] tabular-nums text-muted-foreground/80"
                title={extraTradeTitle || undefined}
                aria-label={`还有 ${extraTradeRefs} 条交易引用`}
              >
                +{extraTradeRefs}
              </span>
            )}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground/85">
              <Paperclip className="h-3.5 w-3.5 text-muted-foreground/65" aria-hidden="true" />
              附件 {attachments.length} 个
              {hide && hiddenImages.length > 0 && (
                <span className="text-muted-foreground/65">· 图片已隐藏</span>
              )}
            </span>
          </div>
        )}
      </div>

      {/* 底部操作栏：图标按钮，右对齐 */}
      <footer className="-mr-1 mt-3 flex items-center justify-end gap-0.5 border-t border-border/35 pt-3 md:opacity-70 md:transition-opacity md:group-hover:opacity-100 md:group-focus-within:opacity-100">
        <Link to={detailHref} onClick={openLink} className={ACTION_BTN} aria-label="阅读" title="阅读">
          <BookOpen className="h-4 w-4" aria-hidden="true" />
        </Link>
        <Link to={editHref} onClick={editLink} className={ACTION_BTN} aria-label="编辑" title="编辑">
          <Pencil className="h-4 w-4" aria-hidden="true" />
        </Link>
        <button
          type="button"
          onClick={() => onShare?.(note)}
          className={ACTION_BTN}
          aria-label="生成分享图"
          title="生成分享图"
        >
          <Share2 className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => onCopy?.(note)}
          className={ACTION_BTN}
          aria-label="复制 Markdown"
          title="复制 Markdown"
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => onPin?.(note)}
          className={cn(ACTION_BTN, note.pinned && "text-primary/80")}
          aria-label={note.pinned ? "取消置顶" : "置顶"}
          aria-pressed={Boolean(note.pinned)}
          title={note.pinned ? "取消置顶" : "置顶"}
        >
          {note.pinned ? <PinOff className="h-4 w-4" aria-hidden="true" /> : <Pin className="h-4 w-4" aria-hidden="true" />}
        </button>
        <button
          type="button"
          onClick={() => onDelete?.(note)}
          className={cn(ACTION_BTN, "hover:text-destructive")}
          aria-label="删除"
          title="删除"
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
        </button>
      </footer>
    </article>
  );
}
