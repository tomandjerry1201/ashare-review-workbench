/**
 * 复盘笔记独立阅读页的纯展示视图（SSR 可测；不依赖 effect / 路由请求）。
 *
 * 阅读优先：居中 820px 阅读栏（正文 760px），大标题、留白、细线分隔；
 * 顶部返回 + 操作，正文 .note-prose 排版，引用 / 附件轻量展示。
 * 隐私模式：标题 / 正文 / 交易标签过 maskPrivateText，内嵌图与附件图不显示。
 */
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  CheckCircle2,
  Clock3,
  Copy,
  FileText,
  Link2,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  ReceiptText,
  Share2,
  Trash2,
} from "lucide-react";
import { StockLink } from "@/components/StockLink";
import { EmptyState, LoadingState, RetryButton } from "@/components/ui/Feedback";
import type { Note } from "@/lib/notes";
import { tradeRefLabel, type TradeRecord } from "@/lib/ledgerTrade";
import { noteAssetUrl } from "@/lib/noteAssets";
import { maskPrivateText } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { NoteMarkdown } from "./NoteMarkdown";
import { formatBeijingDateTime, formatBytes, noteCharCount, noteReadingMinutes } from "./format";
import { displayRefsOf, reviewNoteEditPath } from "./filter";
import { imageAttachmentsForStrip } from "./attachments";

const ACTION =
  "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:opacity-50";

export interface NoteDetailViewProps {
  note: Note | null;
  floor?: string;
  trades?: TradeRecord[];
  hide?: boolean;
  loading?: boolean;
  notFound?: boolean;
  error?: string | null;
  savedNotice?: boolean;
  notice?: string;
  actionError?: string;
  onEdit?: (note: Note) => void;
  onShare?: (note: Note) => void;
  onTogglePin?: (note: Note) => void;
  onDelete?: (note: Note) => void;
  onCopy?: (note: Note) => void;
  onRetry?: () => void;
}

export function NoteDetailView({
  note,
  floor,
  trades = [],
  hide = false,
  loading = false,
  notFound = false,
  error = null,
  savedNotice = false,
  notice = "",
  actionError = "",
  onEdit,
  onShare,
  onTogglePin,
  onDelete,
  onCopy,
  onRetry,
}: NoteDetailViewProps) {
  const topBar = (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <Link
        to="/review-notes"
        className="inline-flex items-center gap-1.5 rounded-lg py-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" /> 全部复盘笔记
      </Link>
      {note && (
        <div className="-mr-1 flex flex-wrap items-center justify-end gap-0.5">
          <Link
            to={reviewNoteEditPath(note.id)}
            onClick={(e) => {
              if (!onEdit) return;
              e.preventDefault();
              onEdit(note);
            }}
            className={cn(ACTION, "text-foreground")}
            title="编辑这篇复盘笔记"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> 编辑
          </Link>
          <button type="button" onClick={() => onShare?.(note)} className={ACTION} title="生成分享图">
            <Share2 className="h-3.5 w-3.5" aria-hidden="true" /> 生成分享图
          </button>
          <button type="button" onClick={() => onCopy?.(note)} className={ACTION} title="复制 Markdown">
            <Copy className="h-3.5 w-3.5" aria-hidden="true" /> 复制 Markdown
          </button>
          <button
            type="button"
            onClick={() => onTogglePin?.(note)}
            className={cn(ACTION, note.pinned && "text-primary/90")}
            aria-pressed={Boolean(note.pinned)}
            title={note.pinned ? "取消置顶" : "置顶"}
          >
            {note.pinned ? <PinOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Pin className="h-3.5 w-3.5" aria-hidden="true" />}
            {note.pinned ? "取消置顶" : "置顶"}
          </button>
          <button
            type="button"
            onClick={() => onDelete?.(note)}
            className={cn(ACTION, "hover:text-destructive")}
            title="删除这篇复盘笔记"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> 删除
          </button>
        </div>
      )}
    </div>
  );

  if (loading && !note) {
    return (
      <div className="mx-auto max-w-[820px] pb-12">
        {topBar}
        <LoadingState className="mt-6" message="正在读取复盘笔记…" minH="min-h-[12rem]" rows={4} />
      </div>
    );
  }

  if (error && !note) {
    return (
      <div className="mx-auto max-w-[820px] pb-12">
        {topBar}
        <EmptyState
          className="mt-6"
          tone="error"
          title="复盘笔记没取到"
          detail={error}
          action={<RetryButton onClick={() => onRetry?.()} label="重新读取" />}
        />
      </div>
    );
  }

  if (notFound || !note) {
    return (
      <div className="mx-auto max-w-[820px] pb-12">
        {topBar}
        <EmptyState
          className="mt-6"
          title="没有找到这篇复盘笔记"
          detail="它可能已经被删除，或者地址里的编号不对。可以回到全部复盘笔记，或写一篇新的。"
          action={
            <div className="flex flex-wrap items-center justify-center gap-3 text-xs">
              <Link to="/review-notes" className="font-medium text-primary hover:underline">全部复盘笔记</Link>
              <Link to="/review-notes/new" className="font-medium text-primary hover:underline">写新笔记</Link>
            </div>
          }
        />
      </div>
    );
  }

  const shown = (text: string) => (hide ? maskPrivateText(text) : text);
  const refs = displayRefsOf(note);
  const tradeMap = new Map(trades.map((t) => [t.id, t]));
  const attachments = note.attachments ?? [];
  // 正文里已经内嵌的图片不在附件区重复渲染缩略图；文件附件照常列出
  const images = imageAttachmentsForStrip(note);
  const files = attachments.filter((a) => a.kind === "file");
  const tags = note.tags ?? [];
  const updated = note.updatedAt && note.updatedAt !== note.ts ? note.updatedAt : null;
  const chars = noteCharCount(note.content);
  const minutes = noteReadingMinutes(note.content);
  const hasContent = Boolean(String(note.content ?? "").trim());

  return (
    <div className="mx-auto max-w-[820px] pb-12">
      {topBar}

      <article className="mx-auto mt-6 max-w-[760px]">
        {/* 元信息 */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground">
          {floor && (
            <span className="font-mono text-[11px] tabular-nums tracking-tight text-muted-foreground/80">{floor}</span>
          )}
          {note.pinned && (
            <span className="inline-flex items-center gap-0.5 font-medium text-primary/90">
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
          {chars > 0 && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/35">·</span>
              <span className="inline-flex items-center gap-1">
                <Clock3 className="h-3 w-3" aria-hidden="true" />
                {chars} 字 · 约 {minutes} 分钟
              </span>
            </>
          )}
        </div>

        {/* 标题 */}
        <h1 className="mt-3 break-words text-3xl font-semibold leading-[1.28] tracking-[-0.02em] text-foreground sm:text-[2.05rem]">
          {shown(note.title)}
        </h1>

        {/* 标签 */}
        {tags.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <Link
                key={tag}
                to={`/review-notes?tag=${encodeURIComponent(tag)}`}
                className="inline-flex items-center rounded-full bg-muted/45 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-primary/12 hover:text-primary"
              >
                #{tag}
              </Link>
            ))}
          </div>
        )}

        {(savedNotice || notice || actionError) && (
          <div className="mt-4 space-y-1.5">
            {savedNotice && (
              <p role="status" className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> 已保存
              </p>
            )}
            {notice && (
              <p role="status" className="border-l-2 border-primary/60 py-0.5 pl-3 text-xs text-muted-foreground">
                {notice}
              </p>
            )}
            {actionError && (
              <p role="alert" className="border-l-2 border-destructive/70 py-0.5 pl-3 text-xs text-destructive">
                {actionError}
              </p>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="mt-4 border-l-2 border-warning/70 py-0.5 pl-3 text-xs text-warning">
            刷新失败：{error}（下面是本机缓存里读到的内容）
          </p>
        )}

        {/* 正文 */}
        <div className="mt-7">
          {hasContent ? (
            <NoteMarkdown content={shown(note.content)} hide={hide} />
          ) : (
            <p className="text-sm italic text-muted-foreground">这篇笔记还没有正文。</p>
          )}
        </div>

        {/* 引用 */}
        {refs.length > 0 && (
          <section aria-labelledby="note-detail-refs" className="mt-9 border-t border-border/45 pt-5">
            <h2 id="note-detail-refs" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" /> 引用
            </h2>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {refs.map((ref) => {
                if (ref.type === "stock") {
                  return (
                    <StockLink
                      key={`stock:${ref.symbol}`}
                      symbol={ref.symbol}
                      name={ref.name}
                      className="inline-flex max-w-full items-center truncate rounded-full bg-muted/45 px-2.5 py-1 text-xs text-foreground/90 hover:bg-muted hover:text-primary"
                    >
                      {ref.name ? `${ref.name} ${ref.symbol}` : ref.symbol}
                    </StockLink>
                  );
                }
                const trade = tradeMap.get(ref.trade_id);
                if (!trade) {
                  return (
                    <span
                      key={`trade:${ref.trade_id}`}
                      className="inline-flex items-center gap-1 rounded-full bg-muted/35 px-2.5 py-1 text-xs text-muted-foreground/80"
                    >
                      <ReceiptText className="h-3.5 w-3.5" aria-hidden="true" /> 交易记录已删除
                    </span>
                  );
                }
                return (
                  <Link
                    key={`trade:${ref.trade_id}`}
                    to={`/trade/${encodeURIComponent(ref.trade_id)}`}
                    className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-muted/45 px-2.5 py-1 text-xs text-foreground/90 transition-colors hover:bg-muted hover:text-primary"
                  >
                    <ReceiptText className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
                    <span className="truncate">{maskPrivateText(tradeRefLabel(trade))}</span>
                  </Link>
                );
              })}
            </div>
          </section>
        )}

        {/* 附件 */}
        {(images.length > 0 || files.length > 0) && (
          <section aria-labelledby="note-detail-attachments" className="mt-9 border-t border-border/45 pt-5">
            <h2 id="note-detail-attachments" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Paperclip className="h-3.5 w-3.5" aria-hidden="true" /> 附件
            </h2>
            {images.length > 0 && (
              <div className="mt-3">
                {hide ? (
                  <p className="text-xs text-muted-foreground">隐私模式下不显示图片附件（共 {images.length} 个）</p>
                ) : (
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {images.map((att) => (
                      <a
                        key={att.id}
                        href={noteAssetUrl(att.id)}
                        target="_blank"
                        rel="noreferrer"
                        title={att.name}
                        className="block overflow-hidden rounded-lg bg-muted/30"
                      >
                        <img
                          src={noteAssetUrl(att.id)}
                          alt={att.name}
                          loading="lazy"
                          className="h-36 w-full object-cover transition-transform duration-200 hover:scale-[1.02]"
                        />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            )}
            {files.length > 0 && (
              <ul className={cn("space-y-1", images.length > 0 && "mt-3")}>
                {files.map((att) => (
                  <li key={att.id} className="flex items-center gap-2 rounded-md px-1 py-1 text-xs">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-foreground/90" title={att.name}>{att.name}</span>
                    {formatBytes(att.size) && (
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{formatBytes(att.size)}</span>
                    )}
                    <a
                      href={noteAssetUrl(att.id, { download: true })}
                      className="shrink-0 text-primary hover:underline underline-offset-2"
                    >
                      下载
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* 底部细线 + 编辑按钮 */}
        <footer className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-5">
          <Link
            to="/review-notes"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> 回到全部复盘笔记
          </Link>
          <Link
            to={reviewNoteEditPath(note.id)}
            onClick={(e) => {
              if (!onEdit) return;
              e.preventDefault();
              onEdit(note);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> 编辑这篇笔记
          </Link>
        </footer>
      </article>
    </div>
  );
}
