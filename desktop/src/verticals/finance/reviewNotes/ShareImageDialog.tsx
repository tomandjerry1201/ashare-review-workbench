/**
 * 复盘笔记分享图弹窗：canvas 预览、竖版 / 长图切换、下载 PNG、复制图片、复制文字版。
 * 分享图只画文字，不嵌入附件图片；交易引用只显示数量。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Download, X } from "lucide-react";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { saveBlob } from "@/lib/download";
import type { Note } from "@/lib/notes";
import type { StockTag } from "./stockTags";
import {
  drawReviewCard,
  measureReviewCardHeight,
  reviewShareFilename,
  reviewShareText,
  REVIEW_CARD_SIZE,
  type ReviewCardLayout,
} from "./shareCard";

const BTN =
  "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50";

export interface ShareImageDialogProps {
  note: Note;
  floor?: string;
  hide?: boolean;
  /** 自动识别的股票标签（不传则回退旧 stock refs / 旧手动 tags） */
  stockTags?: readonly StockTag[];
  onClose?: () => void;
}

export function ShareImageDialog({ note, floor, hide = false, stockTags, onClose }: ShareImageDialogProps) {
  const [layout, setLayout] = useState<ReviewCardLayout>("portrait");
  const [notice, setNotice] = useState("");
  const [now] = useState(() => Date.now());
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stockTagKey = (stockTags ?? []).map((tag) => `${tag.symbol}:${tag.name}`).join("|");

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose?.();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ctx = el.getContext("2d");
    if (!ctx) return;
    const opts = { hide, floor, now, stockTags };
    const height = measureReviewCardHeight(ctx, note, layout, opts);
    el.width = REVIEW_CARD_SIZE[layout].w;
    el.height = height;
    drawReviewCard(ctx, note, layout, opts);
    // note/layout/hide/floor/自动股票标签变了就重画；canvas 是命令式绘制，不参与 React 渲染
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.id, note.title, note.content, note.reviewDate, note.tags, note.refs, note.updatedAt, layout, hide, floor, now, stockTagKey]);

  const download = () => {
    const el = canvasRef.current;
    if (!el) {
      setNotice("图片还没准备好，请稍后重试");
      return;
    }
    el.toBlob((blob) => {
      if (!blob) {
        setNotice("图片没生成出来，请稍后重试");
        return;
      }
      saveBlob(blob, reviewShareFilename(note, layout));
      setNotice("已生成 PNG，开始下载");
    }, "image/png");
  };

  const copyImage = async () => {
    const el = canvasRef.current;
    const Ctor = typeof globalThis !== "undefined"
      ? (globalThis as unknown as { ClipboardItem?: new (items: Record<string, Blob>) => ClipboardItem }).ClipboardItem
      : undefined;
    if (!el || typeof navigator === "undefined" || !navigator.clipboard?.write || !Ctor) {
      setNotice("当前浏览器不支持复制图片，请改用下载 PNG");
      return;
    }
    try {
      const blob = await new Promise<Blob | null>((resolve) => el.toBlob(resolve, "image/png"));
      if (!blob) {
        setNotice("图片没生成出来，请改用下载 PNG");
        return;
      }
      await navigator.clipboard.write([new Ctor({ "image/png": blob })]);
      setNotice("图片已复制到剪贴板");
    } catch {
      setNotice("复制图片失败，请改用下载 PNG");
    }
  };

  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(reviewShareText(note, { hide, floor, now, stockTags }));
      setNotice("文字版已复制");
    } catch {
      setNotice("浏览器没让写剪贴板，可以在下面「文字版」里手动选中复制");
    }
  };

  const body = (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" data-testid="share-image-overlay">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="分享复盘笔记图"
        className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-xl border border-border bg-card p-4 shadow-xl"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">生成分享图</h2>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{note.title}</p>
          </div>
          <SegmentedToggle
            label="分享图版式"
            value={layout}
            options={[
              { key: "portrait", label: "竖版" },
              { key: "long", label: "长图" },
            ]}
            onChange={setLayout}
          />
        </div>

        <div className="flex justify-center overflow-hidden rounded-md border border-border/40 bg-muted/20 p-2">
          <canvas
            ref={canvasRef}
            aria-label={`复盘笔记分享图预览（${layout === "long" ? "长图" : "竖版"}）`}
            className={layout === "portrait" ? "h-auto w-full max-w-[360px]" : "h-auto w-full max-w-[420px]"}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" onClick={download} className={BTN}>
            <Download className="h-3.5 w-3.5" aria-hidden="true" /> 下载 PNG
          </button>
          <button type="button" onClick={() => void copyImage()} className={BTN}>
            <Copy className="h-3.5 w-3.5" aria-hidden="true" /> 复制图片
          </button>
          <button type="button" onClick={() => void copyText()} className={BTN}>
            <Copy className="h-3.5 w-3.5" aria-hidden="true" /> 复制文字版
          </button>
          <button type="button" onClick={() => onClose?.()} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground">
            <X className="h-3.5 w-3.5" aria-hidden="true" /> 关闭
          </button>
        </div>

        {notice && (
          <p role="status" className="mt-2 text-xs text-primary">
            {notice}
          </p>
        )}

        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">文字版</summary>
          <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted/30 p-2 font-sans leading-5">
            {reviewShareText(note, { hide, floor, now, stockTags })}
          </pre>
        </details>
      </div>
    </div>
  );

  if (typeof document !== "undefined") return createPortal(body, document.body);
  return body;
}
