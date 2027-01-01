/**
 * 复盘笔记卡片（纯展示，SSR 可测；数据与回调全由外部传入）。
 *
 * - 全局精简 / 卡片 layout:"compact" → 默认只显示标题 + 标签，可点「展开正文」；
 * - 标签始终显示，点击按标签筛选（aria-pressed）；
 * - 引用：股票用 StockLink 跳 /stock/:symbol，交易用 Link 跳 /trade/:id；找不到交易显示「交易记录已删除」不可点；
 * - 隐私模式：标题 / 正文 / 交易标签过 maskPrivateText，图片附件不显示。
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { Copy, FileText, Pencil, Pin, PinOff, Share2, Trash2 } from "lucide-react";
import { GlassCard } from "@/components/ui/GlassCard";
import { StockLink } from "@/components/StockLink";
import { cleanNoteRefs, type Note, type NoteRef } from "@/lib/notes";
import { tradeRefLabel, type TradeRecord } from "@/lib/ledgerTrade";
import { noteAssetUrl } from "@/lib/noteAssets";
import { maskPrivateText } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { NoteMarkdown } from "./NoteMarkdown";
import { formatBeijingDateTime, formatBytes, isLongContent } from "./format";
import { imageAttachmentsForStrip } from "./attachments";
import type { ReviewDensity } from "./filter";

const ACTION_BTN =
  "inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground";

export interface NoteCardProps {
  note: Note;
  /** 稳定楼层号（#001），由页面按全部复盘笔记升序编号后传入 */
  floor?: string;
  trades?: TradeRecord[];
  density?: ReviewDensity;
  selectedTags?: string[];
  hide?: boolean;
  highlight?: boolean;
  onToggleTag?: (tag: string) => void;
  onPin?: (note: Note) => void;
  onEdit?: (note: Note) => void;
  onShare?: (note: Note) => void;
  onCopy?: (note: Note) => void;
  onDelete?: (note: Note) => void;
}

function displayRefsOf(note: Note): NoteRef[] {
  const refs = cleanNoteRefs(note.refs);
  if (note.symbol && !refs.some((r) => r.type === "stock")) {
    const legacy = cleanNoteRefs([{ type: "stock", symbol: note.symbol }]);
    if (legacy.length) return [...legacy, ...refs];
  }
  return refs;
}

export function NoteCard({
  note,
  floor,
  trades = [],
  density = "full",
  selectedTags = [],
  hide = false,
  highlight = false,
  onToggleTag,
  onPin,
  onEdit,
  onShare,
  onCopy,
  onDelete,
}: NoteCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [longOpen, setLongOpen] = useState(false);

  const shown = (text: string) => (hide ? maskPrivateText(text) : text);
  const compactCard = density === "compact" || note.layout === "compact";
  const collapsed = compactCard && !expanded;
  const longNote = isLongContent(note.content);
  const refs = displayRefsOf(note);
  const tradeMap = new Map(trades.map((t) => [t.id, t]));
  const attachments = note.attachments ?? [];
  // 正文里已经内嵌的图片不在附件区重复渲染缩略图；文件附件照常列出
  const images = imageAttachmentsForStrip(note);
  const files = attachments.filter((a) => a.kind === "file");
  const tags = note.tags ?? [];
  const updated = note.updatedAt && note.updatedAt !== note.ts ? note.updatedAt : null;

  return (
    <div id={`review-note-${note.id}`} data-note-id={note.id} className="scroll-mt-24">
      <GlassCard className={cn("!p-0 overflow-hidden", highlight && "border-primary/70 ring-2 ring-primary/50")}>
        <article>
          {/* 标题与元信息 */}
          <div className="px-4 pb-2 pt-3">
            <div className="flex flex-wrap items-start gap-2">
              <h2 className="min-w-0 flex-1 break-words text-[15px] font-semibold leading-6 text-foreground">{shown(note.title)}</h2>
              {note.pinned && (
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  <Pin className="h-3 w-3" aria-hidden="true" /> 置顶
                </span>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
              {floor && (
                <span className="rounded bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">{floor}</span>
              )}
              {note.reviewDate ? (
                <span>复盘日 {note.reviewDate}</span>
              ) : (
                <span>记录于 {formatBeijingDateTime(note.ts)}</span>
              )}
              {note.reviewDate && <span>记录于 {formatBeijingDateTime(note.ts)}</span>}
              {updated && <span>编辑于 {formatBeijingDateTime(updated)}</span>}
            </div>
          </div>

          {/* 正文 / 引用 / 附件（精简折叠时不渲染，只留标题 + 标签） */}
          {!collapsed && (
            <>
              <div className="px-4 pb-2">
                <div className={cn(!longOpen && longNote && "max-h-72 overflow-hidden")}>
                  <NoteMarkdown content={shown(note.content)} hide={hide} />
                </div>
                {longNote && (
                  <button
                    type="button"
                    onClick={() => setLongOpen((v) => !v)}
                    aria-expanded={longOpen}
                    className="mt-1 text-xs text-primary hover:underline"
                  >
                    {longOpen ? "收起" : "展开全文"}
                  </button>
                )}
              </div>

              {refs.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border/30 px-4 py-2.5 text-xs">
                  <span className="shrink-0 text-[11px] text-muted-foreground">引用</span>
                  {refs.map((ref) => {
                    if (ref.type === "stock") {
                      return (
                        <span
                          key={`stock:${ref.symbol}`}
                          className="inline-flex max-w-full items-center rounded-full border border-border/60 bg-muted/20 px-2 py-0.5"
                        >
                          <StockLink symbol={ref.symbol} name={ref.name} className="truncate text-xs">
                            {ref.name ? `${ref.name} ${ref.symbol}` : ref.symbol}
                          </StockLink>
                        </span>
                      );
                    }
                    const trade = tradeMap.get(ref.trade_id);
                    if (!trade) {
                      return (
                        <span
                          key={`trade:${ref.trade_id}`}
                          className="inline-flex items-center rounded-full border border-border/60 bg-muted/20 px-2 py-0.5 text-muted-foreground"
                        >
                          交易记录已删除
                        </span>
                      );
                    }
                    const label = tradeRefLabel(trade);
                    return (
                      <span
                        key={`trade:${ref.trade_id}`}
                        className="inline-flex max-w-full items-center rounded-full border border-border/60 bg-muted/20 px-2 py-0.5"
                      >
                        <Link
                          to={`/trade/${encodeURIComponent(ref.trade_id)}`}
                          className="truncate hover:text-primary hover:underline underline-offset-2"
                        >
                          {hide ? maskPrivateText(label) : label}
                        </Link>
                      </span>
                    );
                  })}
                </div>
              )}

              {(images.length > 0 || files.length > 0) && (
                <div className="border-t border-border/30 px-4 py-2.5">
                  {images.length > 0 && (
                    hide ? (
                      <p className="text-xs text-muted-foreground">隐私模式下不显示图片附件（共 {images.length} 个）</p>
                    ) : (
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {images.map((att) => (
                          <a
                            key={att.id}
                            href={noteAssetUrl(att.id)}
                            target="_blank"
                            rel="noreferrer"
                            title={att.name}
                            className="block overflow-hidden rounded-md border border-border/60"
                          >
                            <img
                              src={noteAssetUrl(att.id)}
                              alt={att.name}
                              loading="lazy"
                              className="h-28 w-full object-cover"
                            />
                          </a>
                        ))}
                      </div>
                    )
                  )}
                  {files.length > 0 && (
                    <ul className={cn("space-y-1.5", images.length > 0 && "mt-2")}>
                      {files.map((att) => (
                        <li
                          key={att.id}
                          className="flex items-center gap-2 rounded-md border border-border/60 px-2.5 py-1.5 text-xs"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate" title={att.name}>{att.name}</span>
                          {formatBytes(att.size) && (
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{formatBytes(att.size)}</span>
                          )}
                          <a
                            href={noteAssetUrl(att.id, { download: true })}
                            className="shrink-0 text-primary hover:underline"
                          >
                            下载
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}

          {/* 标签始终显示 */}
          {tags.length > 0 && (
            <div className={cn("flex flex-wrap gap-1.5 px-4 pb-3 pt-2", !collapsed && "border-t border-border/30")}>
              {tags.map((tag) => {
                const active = selectedTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onToggleTag?.(tag)}
                    className={cn(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                      active
                        ? "border-primary/60 bg-primary/15 text-primary"
                        : "border-border/60 bg-muted/20 text-muted-foreground hover:border-primary/40 hover:text-foreground",
                    )}
                  >
                    #{tag}
                  </button>
                );
              })}
            </div>
          )}

          {/* 底部操作 */}
          <div className="flex flex-wrap items-center gap-1 border-t border-border/40 px-4 py-2">
            {compactCard && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                className="inline-flex items-center rounded-md border border-border/60 px-2 py-1 text-[11px] text-primary hover:border-primary/50"
              >
                {expanded ? "收起正文" : "展开正文"}
              </button>
            )}
            <div className="ml-auto flex flex-wrap items-center gap-0.5">
              <button type="button" onClick={() => onPin?.(note)} className={ACTION_BTN} title={note.pinned ? "取消置顶" : "置顶"}>
                {note.pinned ? <PinOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Pin className="h-3.5 w-3.5" aria-hidden="true" />}
                {note.pinned ? "取消置顶" : "置顶"}
              </button>
              <button type="button" onClick={() => onEdit?.(note)} className={ACTION_BTN} title="编辑">
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> 编辑
              </button>
              <button type="button" onClick={() => onShare?.(note)} className={ACTION_BTN} title="生成分享图">
                <Share2 className="h-3.5 w-3.5" aria-hidden="true" /> 生成分享图
              </button>
              <button type="button" onClick={() => onCopy?.(note)} className={ACTION_BTN} title="复制 Markdown">
                <Copy className="h-3.5 w-3.5" aria-hidden="true" /> 复制 Markdown
              </button>
              <button
                type="button"
                onClick={() => onDelete?.(note)}
                className={cn(ACTION_BTN, "hover:text-destructive")}
                title="删除"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> 删除
              </button>
            </div>
          </div>
        </article>
      </GlassCard>
    </div>
  );
}
