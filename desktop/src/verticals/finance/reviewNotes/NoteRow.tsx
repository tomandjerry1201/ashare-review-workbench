/**
 * 复盘笔记紧凑列表行（纯展示，SSR 可测；默认列表视图）。
 *
 * 设计目标：一屏能扫到更多笔记，编辑部式密集行 —— 细线分隔、单行标题 + 右侧日期、
 * 单行纯文本摘要 + 自动股票标签 chips + 交易/附件数量；操作按钮弱化、hover/focus 显现。
 *
 * - article 本身不是链接，标题 / 股票 chip / 操作按钮各自独立，没有嵌套交互；
 * - 隐私模式：标题 / 摘要注意 maskPrivateText；不渲染附件图片；
 * - 不暴露交易编号、金额、附件文件名。
 */
import { Link } from "react-router-dom";
import {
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
import { formatBeijingDate } from "./format";
import { tradeRefHoverSummary } from "./tradeRefView";
import { reviewNoteEditPath, reviewNotePath } from "./filter";
import { noteStockTags, stockTagLabel, type StockTag } from "./stockTags";

const ACTION_BTN =
  "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50";

/** 正文 Markdown → 单行纯文本摘要（去掉标记、合并空白） */
function plainSummary(content: string): string {
  const raw = String(content ?? "");
  if (!raw.trim()) return "";
  let text = raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, " $1 ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_~`|>#]+/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  return text;
}

export interface NoteRowProps {
  note: Note;
  /** 稳定楼层号（#001） */
  floor?: string;
  /** 自动识别的股票标签；不传时按旧数据 refs / 顶层 symbol 兜底计算 */
  stockTags?: StockTag[];
  /** 交易流水缓存（仅用于「交易引用 N」hover 摘要，不在行内展示金额 / 股数） */
  trades?: TradeRecord[];
  hide?: boolean;
  highlight?: boolean;
  onOpen?: (note: Note) => void;
  onEdit?: (note: Note) => void;
  onPin?: (note: Note) => void;
  onShare?: (note: Note) => void;
  onCopy?: (note: Note) => void;
  onDelete?: (note: Note) => void;
}

export function NoteRow({
  note,
  floor,
  stockTags,
  trades = [],
  hide = false,
  highlight = false,
  onOpen,
  onEdit,
  onPin,
  onShare,
  onCopy,
  onDelete,
}: NoteRowProps) {
  const shown = (text: string) => (hide ? maskPrivateText(text) : text);
  const tags = stockTags ?? noteStockTags(note);
  const shownTags = tags.slice(0, 3);
  const moreTags = tags.length - shownTags.length;
  const tradeRefs = cleanNoteRefs(note.refs).filter(
    (r): r is Extract<NoteRef, { type: "trade" }> => r.type === "trade",
  );
  const tradeCount = tradeRefs.length;
  const tradeMap = new Map(trades.map((t) => [t.id, t]));
  const tradeSummaries = tradeRefs.map((ref) => {
    const t = tradeMap.get(ref.trade_id);
    return t ? tradeRefHoverSummary(t, hide) : "交易记录已删除";
  });
  const tradeTitle = tradeSummaries.length ? tradeSummaries.join("\n") : undefined;
  const tradeAria = tradeSummaries.length
    ? `交易引用 ${tradeCount}：${tradeSummaries.join("；")}`
    : `交易引用 ${tradeCount}`;
  const attachments = note.attachments ?? [];
  const attachmentCount = attachments.length;
  const hiddenImages = attachments.filter((a) => a.kind === "image").length;
  const hasContent = Boolean(String(note.content ?? "").trim());
  const summary = hasContent
    ? plainSummary(hide ? maskPrivateText(String(note.content ?? "")) : String(note.content ?? ""))
    : "";
  const dateText = note.reviewDate || formatBeijingDate(note.ts);
  const dateTitle = note.reviewDate
    ? `复盘日 ${note.reviewDate}`
    : dateText ? `记录于 ${dateText}` : undefined;
  const detailHref = reviewNotePath(note.id);
  const editHref = reviewNoteEditPath(note.id);
  const titleId = `review-note-title-${note.id}`;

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
        "group relative scroll-mt-24 border-b border-border/45 px-1 py-2.5 transition-colors last:border-b-0 hover:bg-muted/[0.15] sm:px-2",
        note.pinned && "pl-4 sm:pl-5",
        note.pinned && "before:absolute before:bottom-2.5 before:left-0 before:top-2.5 before:w-[2px] before:rounded-full before:bg-primary/55",
        highlight && "bg-primary/[0.035]",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {floor && (
          <span className="hidden shrink-0 font-mono text-[10.5px] tabular-nums tracking-tight text-muted-foreground/55 sm:inline">
            {floor}
          </span>
        )}
        {note.pinned && (
          <span className="inline-flex shrink-0 items-center text-primary/85" title="置顶">
            <Pin className="h-3 w-3" aria-hidden="true" />
            <span className="sr-only">置顶</span>
          </span>
        )}
        <Link
          id={titleId}
          to={detailHref}
          onClick={openLink}
          className="min-w-0 flex-1 truncate text-[14.5px] font-medium leading-6 tracking-[-0.005em] text-foreground transition-colors hover:text-primary focus-visible:text-primary focus-visible:outline-none focus-visible:underline"
        >
          {shown(note.title)}
        </Link>
        {dateText && (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/75"
            title={dateTitle}
          >
            {dateText}
          </span>
        )}
        <div className="-mr-1 flex shrink-0 items-center gap-0.5 opacity-100 md:opacity-55 md:transition-opacity md:group-hover:opacity-100 md:group-focus-within:opacity-100">
          <Link to={detailHref} onClick={openLink} className={ACTION_BTN} aria-label="阅读" title="阅读">
            <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
          <Link to={editHref} onClick={editLink} className={ACTION_BTN} aria-label="编辑" title="编辑">
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
          <button
            type="button"
            onClick={() => onShare?.(note)}
            className={ACTION_BTN}
            aria-label="生成分享图"
            title="生成分享图"
          >
            <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onCopy?.(note)}
            className={ACTION_BTN}
            aria-label="复制 Markdown"
            title="复制 Markdown"
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onPin?.(note)}
            className={cn(ACTION_BTN, note.pinned && "text-primary/80")}
            aria-label={note.pinned ? "取消置顶" : "置顶"}
            aria-pressed={Boolean(note.pinned)}
            title={note.pinned ? "取消置顶" : "置顶"}
          >
            {note.pinned ? <PinOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Pin className="h-3.5 w-3.5" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={() => onDelete?.(note)}
            className={cn(ACTION_BTN, "hover:text-destructive")}
            aria-label="删除"
            title="删除"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <p
          className={cn(
            "min-w-0 flex-1 basis-[12rem] truncate text-xs leading-5",
            hasContent && summary ? "text-muted-foreground/80" : "italic text-muted-foreground/45",
          )}
          title={hasContent && summary ? summary : undefined}
        >
          {hasContent ? (summary || "…") : "无正文"}
        </p>
        {(shownTags.length > 0 || tradeCount > 0 || attachmentCount > 0) && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {shownTags.map((tag) => (
              <StockLink
                key={tag.symbol}
                symbol={tag.symbol}
                name={tag.name || undefined}
                title={tag.name ? `${tag.name} ${tag.symbol} 个股详情` : `${tag.symbol} 个股详情`}
                className="inline-flex max-w-[9.5rem] items-center truncate rounded-full bg-muted/45 px-1.5 py-0.5 text-[10.5px] leading-4 text-foreground/80 no-underline hover:bg-muted hover:text-primary"
              >
                {stockTagLabel(tag)}
              </StockLink>
            ))}
            {moreTags > 0 && (
              <span
                className="text-[10.5px] text-muted-foreground/70"
                title={tags.slice(3).map(stockTagLabel).join("、")}
              >
                +{moreTags}
              </span>
            )}
            {tradeCount > 0 && (
              <span
                className="inline-flex items-center gap-0.5 text-[10.5px] text-muted-foreground/75"
                title={tradeTitle}
                aria-label={tradeAria}
              >
                <ReceiptText className="h-3 w-3" aria-hidden="true" />
                <span aria-hidden="true" className="font-mono tabular-nums">{tradeCount}</span>
                <span className="sr-only">交易引用 {tradeCount}</span>
              </span>
            )}
            {attachmentCount > 0 && (
              <span
                className="inline-flex items-center gap-0.5 text-[10.5px] text-muted-foreground/75"
                title={`附件 ${attachmentCount} 个${hide && hiddenImages > 0 ? " · 图片已隐藏" : ""}`}
              >
                <Paperclip className="h-3 w-3" aria-hidden="true" />
                <span aria-hidden="true" className="font-mono tabular-nums">{attachmentCount}</span>
                <span className="sr-only">附件 {attachmentCount} 个</span>
              </span>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
