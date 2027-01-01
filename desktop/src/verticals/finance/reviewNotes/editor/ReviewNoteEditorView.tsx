/**
 * 复盘笔记独立编辑页的纯展示组件（SSR 可测；不读 localStorage、不导航、不请求网络）。
 *
 * 设计：Bear 式「正文即界面」——大标题与正文无边框、留白优先；
 * 主写作列（约 820px）+ 可收起的右侧信息栏（300px）；顶部细状态栏 + 粘性极简工具栏。
 * 所有弹层（日历、引用选择器）都由现有子组件自己管理，本页本身没有 modal/overlay。
 */
import {
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  ArrowLeft,
  AtSign,
  Bold,
  CalendarDays,
  Check,
  ChevronRight,
  Clock,
  Code,
  CodeXml,
  FileText,
  Heading2,
  Heading3,
  History,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Loader2,
  Maximize2,
  Minimize2,
  NotebookPen,
  Pin,
  Plus,
  Quote,
  Save,
  Strikethrough,
  Type,
  Upload,
  X,
  type LucideIcon,
} from "lucide-react";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { EmptyState } from "@/components/ui/Feedback";
import { StockLink } from "@/components/StockLink";
import type { Note, NoteAttachment, NoteLayout, NoteRef } from "@/lib/notes";
import { assetKindOf } from "@/lib/noteAssets";
import { tradeRefLabel, type TradeRecord } from "@/lib/ledgerTrade";
import { maskPrivateText } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { RefPicker } from "../RefPicker";
import { NoteMarkdown } from "../NoteMarkdown";
import { formatBeijingDateTime, formatBytes } from "../format";
import type { MarkdownAction } from "../markdownEdit";
import { formatNoteStats, noteStats } from "./stats";
import { formatDraftTime } from "./draft";
import { MAX_ATTACHMENT_MB } from "./attachments";

export type EditorMode = "write" | "split" | "preview";
export type EditorSaveState = "new" | "saved" | "dirty" | "draft-saved" | "saving" | "error";
export type EditorAutoFocus = "title" | "content" | null;

export interface EditorSaveStatus {
  state: EditorSaveState;
  /** 已保存 / 草稿保存 / 最近一次尝试的时间戳(ms) */
  at?: number;
  /** 本地草稿是否可用；false 时界面诚实显示草稿不可用 */
  draftAvailable?: boolean;
}

export interface DraftBannerInfo {
  savedAt: number;
}

export interface ReviewNoteEditorViewProps {
  editing: boolean;
  note?: Note | null;
  missing?: boolean;

  title: string;
  content: string;
  reviewDate: string;
  tags: string[];
  tagSuggestions?: string[];
  refs: NoteRef[];
  attachments: NoteAttachment[];
  pinned: boolean;
  layout: NoteLayout;
  trades?: TradeRecord[];
  hide?: boolean;

  onTitleChange: (value: string) => void;
  onContentChange: (value: string) => void;
  onReviewDateChange: (value: string) => void;
  onAddTag: (raw: string) => void;
  onRemoveTag: (tag: string) => void;
  onAddRef: (ref: NoteRef) => void;
  onRemoveRef: (ref: NoteRef) => void;
  onPickFiles: (files: File[]) => void;
  onRemoveAttachment: (att: NoteAttachment) => void;
  uploading?: boolean;
  uploadError?: string;
  onPinnedChange: (value: boolean) => void;
  onLayoutChange: (layout: NoteLayout) => void;

  mode: EditorMode;
  onModeChange: (mode: EditorMode) => void;
  focusMode: boolean;
  onToggleFocus: () => void;
  onMarkdownAction: (action: MarkdownAction) => void;
  onEditorKeyDown?: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  titleRef?: RefObject<HTMLInputElement | null>;
  autoFocus?: EditorAutoFocus;

  onSave: () => void;
  saving?: boolean;
  saveStatus: EditorSaveStatus;
  error?: string;
  titleError?: string;

  backTo: string;
  onBackClick?: (e: ReactMouseEvent<HTMLAnchorElement>) => void;

  draftBanner?: DraftBannerInfo | null;
  onRestoreDraft?: () => void;
  onDiscardDraft?: () => void;

  refPickerOpen?: boolean;
  onToggleRefPicker?: () => void;
  lastEditedAt?: number | null;
}

interface ToolDef {
  action: MarkdownAction;
  label: string;
  shortcut?: string;
  icon: LucideIcon;
}

const TOOL_GROUPS: ToolDef[][] = [
  [
    { action: "h2", label: "二级标题", icon: Heading2 },
    { action: "h3", label: "三级标题", icon: Heading3 },
  ],
  [
    { action: "bold", label: "粗体", shortcut: "⌘/Ctrl+B", icon: Bold },
    { action: "italic", label: "斜体", shortcut: "⌘/Ctrl+I", icon: Italic },
    { action: "strike", label: "删除线", icon: Strikethrough },
  ],
  [{ action: "quote", label: "引用", icon: Quote }],
  [
    { action: "ul", label: "无序列表", icon: List },
    { action: "ol", label: "有序列表", icon: ListOrdered },
    { action: "todo", label: "待办列表", icon: ListTodo },
  ],
  [
    { action: "code", label: "行内代码", icon: Code },
    { action: "codeBlock", label: "代码块", icon: CodeXml },
  ],
  [{ action: "link", label: "链接", shortcut: "⌘/Ctrl+K", icon: Link2 }],
];

const MODE_OPTIONS: { key: EditorMode; label: string }[] = [
  { key: "write", label: "写作" },
  { key: "split", label: "分屏" },
  { key: "preview", label: "预览" },
];

const DISPLAY_OPTIONS: { key: NoteLayout; label: string }[] = [
  { key: "full", label: "完整（标题+正文+标签）" },
  { key: "compact", label: "仅标题+标签" },
];

const BTN_PRIMARY =
  "inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60";
const TOP_BTN =
  "inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground";
const SIDE_BTN =
  "inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50";
const TOOL_BTN =
  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35";
const SECTION = "border-b border-border/40 py-4 last:border-b-0 last:pb-0";
const SECTION_TITLE = "mb-2.5 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";

/** 保存状态文案（安静、明确区分本地草稿与已保存到笔记） */
export function saveStatusText(status: EditorSaveStatus): string {
  switch (status.state) {
    case "saving":
      return "保存中…";
    case "error":
      return "保存失败";
    case "dirty":
      return "有未保存修改";
    case "draft-saved":
      return status.at ? `草稿已保存 ${formatDraftTime(status.at)}` : "草稿已保存";
    case "saved":
      return status.at ? `已保存 ${formatDraftTime(status.at)}` : "已保存";
    case "new":
    default:
      return "未保存";
  }
}

function saveStatusTitle(status: EditorSaveStatus): string {
  if (status.state === "saved" && status.at) return `已保存到本机台账 · ${formatBeijingDateTime(status.at)}`;
  if (status.state === "draft-saved" && status.at) return `仅保存在当前浏览器的本地草稿 · ${formatBeijingDateTime(status.at)}`;
  if (status.state === "saving") return "正在保存到本机台账…";
  if (status.state === "error") return "保存失败，修改仍保留在当前页面与本地草稿";
  if (status.state === "dirty" && status.draftAvailable === false) return "本地草稿不可用，离开前请手动保存";
  if (status.state === "dirty") return "有未保存修改，稍后会自动保存本地草稿";
  return "新笔记尚未保存";
}

function toolTitle(label: string, shortcut?: string): string {
  return shortcut ? `${label}（${shortcut}）` : label;
}

function PreviewPane({
  content,
  hide,
  onStartWriting,
  minTall,
}: {
  content: string;
  hide: boolean;
  onStartWriting?: () => void;
  minTall?: boolean;
}) {
  if (!content.trim()) {
    return (
      <div
        className={cn(
          "flex min-h-[36vh] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-card/20 px-5 py-10 text-center",
          minTall && "lg:min-h-[48vh]",
        )}
      >
        <FileText className="h-5 w-5 text-muted-foreground/60" aria-hidden="true" />
        <p className="text-sm text-muted-foreground">还没有正文</p>
        <p className="max-w-xs text-xs leading-relaxed text-muted-foreground/75">
          在「写作」里写下今天的盘面、判断和明日验证，或用工具栏插入图片与引用。
        </p>
        {onStartWriting && (
          <button type="button" onClick={onStartWriting} className={cn(SIDE_BTN, "mt-1 px-2.5 py-1.5 text-xs")}>
            开始写作
          </button>
        )}
      </div>
    );
  }
  return (
    <div className={cn("rounded-xl border border-border/50 bg-card/30 px-5 py-5 sm:px-6", minTall && "min-h-[36vh]")}>
      <NoteMarkdown content={hide ? maskPrivateText(content) : content} hide={hide} />
    </div>
  );
}

export function ReviewNoteEditorView({
  editing = false,
  note = null,
  missing = false,
  title = "",
  content = "",
  reviewDate = "",
  tags = [],
  tagSuggestions = [],
  refs = [],
  attachments = [],
  pinned = false,
  layout = "full",
  trades = [],
  hide = false,
  onTitleChange,
  onContentChange,
  onReviewDateChange,
  onAddTag,
  onRemoveTag,
  onAddRef,
  onRemoveRef,
  onPickFiles,
  onRemoveAttachment,
  uploading = false,
  uploadError = "",
  onPinnedChange,
  onLayoutChange,
  mode = "write",
  onModeChange,
  focusMode = false,
  onToggleFocus,
  onMarkdownAction,
  onEditorKeyDown,
  textareaRef,
  titleRef,
  autoFocus = null,
  onSave,
  saving = false,
  saveStatus = { state: "new" },
  error = "",
  titleError = "",
  backTo = "/review-notes",
  onBackClick,
  draftBanner = null,
  onRestoreDraft,
  onDiscardDraft,
  refPickerOpen = false,
  onToggleRefPicker,
  lastEditedAt = null,
}: ReviewNoteEditorViewProps) {
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [tagInput, setTagInput] = useState("");
  const [dragging, setDragging] = useState(false);

  if (missing) {
    return (
      <div className="mx-auto w-full max-w-2xl pb-12" data-testid="review-note-editor">
        <h1 className="sr-only">找不到这篇复盘笔记</h1>
        <div className="mb-6 flex items-center">
          <Link to={backTo} className={cn(SIDE_BTN, "px-2.5 py-1.5 text-xs")}>
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> 返回复盘笔记
          </Link>
        </div>
        <EmptyState
          icon={NotebookPen}
          title="找不到这篇复盘笔记"
          detail="它可能已经被删除，或者链接里的编号不对。本地草稿仍保留在当前浏览器；可以返回列表重新打开或新建一篇。"
          action={
            <Link to={backTo} className={BTN_PRIMARY}>
              返回复盘笔记
            </Link>
          }
        />
      </div>
    );
  }

  const stats = noteStats(content);
  const tradeMap = new Map(trades.map((t) => [t.id, t]));
  const suggestions = tagSuggestions.filter((t) => !tags.includes(t)).slice(0, 10);
  const statusText = saveStatusText(saveStatus);
  const statusIsError = saveStatus.state === "error";
  const draftUnavailable =
    (saveStatus.state === "dirty" || saveStatus.state === "error") && saveStatus.draftAvailable === false;
  const previewDisabled = mode === "preview";
  const textareaEl = textareaRef;
  const titleEl = titleRef;

  const statusDotClass =
    saveStatus.state === "saving"
      ? "animate-pulse bg-primary"
      : statusIsError
        ? "bg-destructive"
        : saveStatus.state === "dirty"
          ? "bg-muted-foreground/60"
          : saveStatus.state === "draft-saved"
            ? "bg-primary/70"
            : saveStatus.state === "saved"
              ? "bg-success/80"
              : "bg-muted-foreground/40";

  const submitTagInput = (raw: string) => {
    const value = raw.trim();
    setTagInput("");
    if (value) onAddTag(value);
  };

  const onFilesPicked = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length) onPickFiles(files);
  };

  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    const items = Array.from(e.clipboardData?.items ?? []);
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) files.push(...Array.from(e.clipboardData?.files ?? []));
    const images = files.filter((f) => f.type.startsWith("image/") || assetKindOf(f.name, f.type) === "image");
    if (images.length) {
      e.preventDefault();
      onPickFiles(images);
    }
  };

  const onDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    setDragging(false);
    onPickFiles(Array.from(e.dataTransfer.files));
  };

  const focusDateControl = () => {
    if (typeof document === "undefined") return;
    const box = document.getElementById("editor-review-date");
    if (!box) return;
    box.scrollIntoView?.({ block: "nearest" });
    box.querySelector<HTMLButtonElement>("button")?.focus();
  };

  const editorArea = (
    <textarea
      ref={textareaEl}
      id="review-note-content"
      value={content}
      onChange={(e) => onContentChange(e.target.value)}
      onKeyDown={onEditorKeyDown}
      onPaste={onPaste}
      aria-label="正文 Markdown"
      placeholder="用 Markdown 写下今天的盘面、判断和明日验证…"
      autoFocus={autoFocus === "content"}
      spellCheck
      className="block min-h-[58vh] w-full resize-none overflow-hidden rounded-md border-0 bg-transparent p-0 font-sans text-[15px] leading-[1.9] tracking-[0.01em] text-foreground caret-primary outline-none placeholder:text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/20"
    />
  );

  return (
    <div className="mx-auto w-full max-w-6xl pb-12" data-testid="review-note-editor">
      <h1 className="sr-only">{editing ? "编辑复盘笔记" : "写复盘笔记"}</h1>
      {/* 顶部细状态栏 */}
      <header className="sticky top-0 z-30 -mx-1 flex h-12 items-center justify-between gap-2 border-b border-border/40 bg-background px-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {!focusMode && (
            <>
              <Link
                to={backTo}
                onClick={onBackClick}
                aria-label={editing ? "返回笔记" : "返回列表"}
                title={editing ? "返回笔记" : "返回复盘笔记列表"}
                className={TOP_BTN}
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">{editing ? "返回笔记" : "返回列表"}</span>
              </Link>
              <span className="hidden text-muted-foreground/40 sm:inline" aria-hidden="true">
                /
              </span>
              <nav aria-label="面包屑" className="hidden items-center gap-1 text-xs text-muted-foreground md:flex">
                <Link to="/review-notes" className="transition-colors hover:text-foreground">
                  复盘笔记
                </Link>
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
                <span className="text-foreground/80">{editing ? "编辑笔记" : "写笔记"}</span>
              </nav>
            </>
          )}
          {focusMode && (
            <span className="truncate px-1 text-xs text-muted-foreground">
              {editing ? "编辑笔记" : "写笔记"} · 专注模式
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <span
            role="status"
            aria-live="polite"
            title={saveStatusTitle(saveStatus)}
            className={cn(
              "inline-flex max-w-[42vw] items-center gap-1.5 truncate text-[11px] sm:max-w-none sm:text-xs",
              statusIsError ? "text-destructive" : draftUnavailable ? "text-warning" : "text-muted-foreground",
            )}
          >
            <span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass)} />
            <span className="truncate">{statusText}</span>
          </span>
          {draftUnavailable && (
            <span className="hidden text-[11px] text-warning sm:inline" title="本地草稿不可用，离开前请手动保存">
              草稿不可用
            </span>
          )}
          <button
            type="button"
            onClick={onToggleFocus}
            aria-label={focusMode ? "退出专注模式" : "专注模式"}
            aria-pressed={focusMode}
            title={focusMode ? "退出专注模式（Esc）" : "专注模式（隐藏信息栏）"}
            className={cn(TOP_BTN, "px-2", focusMode && "bg-muted text-foreground")}
          >
            {focusMode ? (
              <Minimize2 className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Maximize2 className="h-4 w-4" aria-hidden="true" />
            )}
            <span className="hidden lg:inline">{focusMode ? "退出专注" : "专注"}</span>
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={saving}
            aria-label="保存笔记"
            title="保存笔记（⌘/Ctrl+S）"
            className={BTN_PRIMARY}
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{saving ? "保存中…" : "保存笔记"}</span>
          </button>
        </div>
      </header>

      {/* 隐藏文件输入放页面根节点：专注模式隐藏侧栏时工具条仍能触发 */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        aria-label="选择图片文件"
        onChange={onFilesPicked}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        aria-label="选择附件文件"
        onChange={onFilesPicked}
      />

      <div className={cn("mt-6 grid gap-8", !focusMode && "lg:grid-cols-[minmax(0,1fr)_300px]")}>
        <div className={cn("min-w-0", focusMode && "mx-auto w-full max-w-[820px]")}>
          <div className="mx-auto w-full min-w-0 max-w-[820px]">
            {draftBanner && (
              <div
                role="status"
                className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/[0.06] px-3 py-2 text-xs text-foreground"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <History className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span className="truncate">
                    发现未保存的草稿{draftBanner.savedAt ? `（${formatDraftTime(draftBanner.savedAt)}）` : ""}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onRestoreDraft}
                    className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                  >
                    恢复草稿
                  </button>
                  <button
                    type="button"
                    onClick={onDiscardDraft}
                    className="rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  >
                    丢弃
                  </button>
                </span>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="mb-4 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <div className="min-w-0 break-words">
                  <p className="font-medium">{statusIsError ? "保存失败" : "还不能保存"}</p>
                  <p className="mt-0.5 text-destructive/90">{error}</p>
                </div>
              </div>
            )}

            {focusMode && uploading && (
              <p role="status" className="mb-4 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> 正在上传附件…
              </p>
            )}
            {focusMode && uploadError && (
              <p
                role="alert"
                className="mb-4 flex items-start gap-1 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{uploadError}</span>
              </p>
            )}

            {/* 标题：无边框，像纸张页眉 */}
            <input
              ref={titleEl}
              id="review-note-title"
              value={title}
              onChange={(e) => onTitleChange(e.target.value)}
              placeholder="给这篇复盘起个标题…"
              aria-label="标题"
              aria-invalid={Boolean(titleError) || undefined}
              autoFocus={autoFocus === "title"}
              className={cn(
                "w-full rounded-md border-0 bg-transparent px-0 py-1 text-2xl font-semibold leading-tight tracking-tight text-foreground caret-primary outline-none placeholder:text-muted-foreground/45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/20 sm:text-3xl",
                titleError && "placeholder:text-destructive/50",
              )}
            />
            {titleError && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                {titleError}
              </p>
            )}

            {/* 轻量元信息行 */}
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
              <button
                type="button"
                onClick={focusDateControl}
                aria-label="修改复盘日"
                title="在右侧笔记信息里修改复盘日"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono tabular-nums transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                <CalendarDays className="h-3.5 w-3.5 text-primary/80" aria-hidden="true" />
                <span>{reviewDate || "未设复盘日"}</span>
              </button>
              <span aria-hidden="true" className="text-border">
                ·
              </span>
              <span
                className="inline-flex items-center gap-1"
                title={`汉字 ${stats.hanzi} 个 · 字符 ${stats.chars} 个 · 预计阅读 ${stats.readingMinutes} 分钟`}
              >
                <Type className="h-3.5 w-3.5" aria-hidden="true" />
                {stats.words} 字（汉字 {stats.hanzi}）· {stats.chars} 字符 · 约 {stats.readingMinutes} 分钟
              </span>
              {lastEditedAt && lastEditedAt > 0 && (
                <>
                  <span aria-hidden="true" className="text-border">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    最近编辑 {formatBeijingDateTime(lastEditedAt)}
                  </span>
                </>
              )}
              {hide && (
                <span className="inline-flex items-center rounded-full border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                  隐私模式 · 预览已遮罩
                </span>
              )}
            </div>

            {/* 极简粘性工具栏 */}
            <div className="sticky top-12 z-20 -mx-1 mt-4 border-b border-border/30 bg-background/95 px-1 py-2">
              <div className="flex items-center gap-2">
                <div
                  role="toolbar"
                  aria-label="Markdown 工具栏"
                  className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {TOOL_GROUPS.map((group, gi) => (
                    <div key={gi} className="flex shrink-0 items-center gap-0.5">
                      {gi > 0 && <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border/60" />}
                      {group.map(({ action, label, shortcut, icon: Icon }) => (
                        <button
                          key={action}
                          type="button"
                          onClick={() => onMarkdownAction(action)}
                          disabled={previewDisabled}
                          aria-label={label}
                          title={toolTitle(label, shortcut)}
                          className={TOOL_BTN}
                        >
                          <Icon className="h-4 w-4" aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  ))}
                  <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border/60" />
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => imageInputRef.current?.click()}
                      disabled={previewDisabled || uploading}
                      aria-label="插入图片"
                      title="插入图片（也可直接粘贴或拖入）"
                      className={TOOL_BTN}
                    >
                      <ImageIcon className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={previewDisabled || uploading}
                      aria-label="插入文件"
                      title="插入文件"
                      className={TOOL_BTN}
                    >
                      <Upload className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleRefPicker?.()}
                      disabled={previewDisabled}
                      aria-label="插入引用"
                      aria-expanded={refPickerOpen}
                      aria-controls="editor-sidebar-refs"
                      title="插入引用（股票 / 交易）"
                      className={cn(TOOL_BTN, refPickerOpen && "bg-primary/10 text-primary")}
                    >
                      <AtSign className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div
                  role="group"
                  aria-label="编辑模式"
                  className="inline-flex shrink-0 items-center rounded-lg border border-border/50 bg-card/40 p-0.5 text-xs"
                >
                  {MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => onModeChange(opt.key)}
                      aria-pressed={mode === opt.key}
                      className={cn(
                        "inline-flex h-8 items-center rounded-md px-2.5 transition-colors",
                        opt.key === "split" && "hidden sm:inline-flex",
                        mode === opt.key
                          ? "bg-primary/15 text-primary"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 写作 / 分屏 / 预览 */}
            <div
              className={cn("relative mt-3 rounded-xl", dragging && "ring-2 ring-primary/50")}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(e) => {
                const next = e.relatedTarget as Node | null;
                if (!next || !e.currentTarget.contains(next)) setDragging(false);
              }}
              onDrop={onDrop}
            >
              {dragging && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-primary/60 bg-primary/[0.06] text-xs font-medium text-primary">
                  松开以上传图片 / 文件
                </div>
              )}
              {mode === "preview" ? (
                <PreviewPane content={content} hide={hide} onStartWriting={() => onModeChange("write")} minTall />
              ) : mode === "split" ? (
                <div className="grid gap-6 lg:grid-cols-2">
                  <div className="min-w-0">{editorArea}</div>
                  <div className="min-w-0 lg:sticky lg:top-28 lg:max-h-[calc(100vh-9rem)] lg:overflow-y-auto">
                    <PreviewPane content={content} hide={hide} onStartWriting={() => onModeChange("write")} />
                  </div>
                </div>
              ) : (
                editorArea
              )}
            </div>

            {/* 底部 utility strip */}
            <footer className="mt-6 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border/40 pt-3 text-[11px] text-muted-foreground">
              <span className="font-mono tabular-nums">{formatNoteStats(stats)}</span>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="hidden sm:inline">⌘/Ctrl+S 保存 · ⌘/Ctrl+B 粗体 · ⌘/Ctrl+I 斜体 · ⌘/Ctrl+K 链接</span>
                <details className="relative">
                  <summary className="cursor-pointer list-none rounded px-1.5 py-0.5 transition-colors hover:text-foreground">
                    Markdown 提示
                  </summary>
                  <div className="absolute bottom-full right-0 z-30 mb-2 w-64 rounded-lg border border-border bg-card p-3 text-[11px] leading-5 text-muted-foreground shadow-lg">
                    <p>
                      <code>## 标题</code> · <code>**粗体**</code> · <code>*斜体*</code>
                    </p>
                    <p>
                      <code>- 列表</code> · <code>- [ ] 待办</code> · <code>&gt; 引用</code>
                    </p>
                    <p>
                      <code>`行内代码`</code> · <code>``` 代码块 ```</code>
                    </p>
                    <p>直接粘贴或拖入图片即可插入；⌘/Ctrl+S 保存。</p>
                  </div>
                </details>
              </div>
            </footer>
          </div>
        </div>

        {!focusMode && (
          <aside
            aria-label="笔记信息"
            className="min-w-0 rounded-xl border border-border/50 bg-card/30 px-4 pb-4 pt-1 lg:sticky lg:top-20 lg:self-start"
          >
            {/* 复盘日 */}
            <section className={SECTION} id="editor-review-date">
              <h2 className={SECTION_TITLE}>复盘日</h2>
              <div className="flex flex-wrap items-center gap-2">
                <CalendarPicker
                  value={reviewDate || null}
                  onChange={(v) => onReviewDateChange(v ?? "")}
                  ariaLabel="复盘日"
                  placeholder="选择复盘日"
                />
                {reviewDate && (
                  <button
                    type="button"
                    onClick={() => onReviewDateChange("")}
                    aria-label="清除复盘日"
                    title="清除复盘日"
                    className="text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    清除
                  </button>
                )}
              </div>
            </section>

            {/* 标签 */}
            <section className={SECTION} id="editor-tags">
              <div className="mb-2.5 flex items-center justify-between">
                <h2 className={cn(SECTION_TITLE, "mb-0")}>标签</h2>
                <span className="text-[10px] tabular-nums text-muted-foreground/70">{tags.length}/20</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/60 bg-background/40 px-2 py-1.5 transition-colors focus-within:border-primary/50">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex max-w-full items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-2 py-0.5 text-[11px] text-primary"
                  >
                    <span className="truncate">#{tag}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveTag(tag)}
                      aria-label={`移除标签 ${tag}`}
                      title="移除标签"
                      className="shrink-0 transition-colors hover:text-destructive"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                <input
                  id="review-note-tags"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter" || e.key === "," || e.key === "，") {
                      e.preventDefault();
                      submitTagInput(tagInput);
                    } else if (e.key === "Backspace" && !tagInput && tags.length) {
                      e.preventDefault();
                      onRemoveTag(tags[tags.length - 1]!);
                    }
                  }}
                  onBlur={() => {
                    if (tagInput.trim()) submitTagInput(tagInput);
                  }}
                  placeholder={tags.length ? "继续添加…" : "输入后按 Enter 或逗号"}
                  aria-label="添加标签"
                  className="min-w-[96px] flex-1 bg-transparent py-0.5 text-xs outline-none placeholder:text-muted-foreground/55"
                />
              </div>
              {suggestions.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] text-muted-foreground/80">已有标签</span>
                  {suggestions.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => onAddTag(tag)}
                      className="rounded-full border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                    >
                      #{tag}
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* 引用 */}
            <section className={SECTION} id="editor-sidebar-refs">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h2 className={cn(SECTION_TITLE, "mb-0")}>引用</h2>
                <button
                  type="button"
                  onClick={() => onToggleRefPicker?.()}
                  aria-expanded={refPickerOpen}
                  aria-controls="editor-ref-picker"
                  aria-label="引用股票 / 交易"
                  title="引用股票 / 交易"
                  className={cn(
                    SIDE_BTN,
                    refPickerOpen && "border-primary/50 bg-primary/[0.06] text-primary",
                  )}
                >
                  <Plus className="h-3 w-3" aria-hidden="true" /> 引用股票 / 交易
                </button>
              </div>
              {refs.length === 0 ? (
                <p className="text-[11px] text-muted-foreground/80">还没有引用股票或交易记录。</p>
              ) : (
                <ul className="flex flex-wrap gap-1.5">
                  {refs.map((ref) => {
                    if (ref.type === "stock") {
                      return (
                        <li
                          key={`stock:${ref.symbol}`}
                          className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2 py-0.5 text-[11px]"
                        >
                          <StockLink
                            symbol={ref.symbol}
                            name={ref.name}
                            className="truncate text-[11px] text-foreground"
                          >
                            {ref.name ? `${ref.name} ${ref.symbol}` : ref.symbol}
                          </StockLink>
                          <button
                            type="button"
                            onClick={() => onRemoveRef(ref)}
                            aria-label={`移除引用 ${ref.symbol}`}
                            title="移除引用"
                            className="shrink-0 text-muted-foreground transition-colors hover:text-destructive"
                          >
                            <X className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </li>
                      );
                    }
                    const trade = tradeMap.get(ref.trade_id);
                    const label = trade ? tradeRefLabel(trade) : "交易记录已删除";
                    return (
                      <li
                        key={`trade:${ref.trade_id}`}
                        className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2 py-0.5 text-[11px]"
                      >
                        <span className={cn("truncate", !trade && "text-muted-foreground")} title={label}>
                          {label}
                        </span>
                        <button
                          type="button"
                          onClick={() => onRemoveRef(ref)}
                          aria-label={`移除引用 ${ref.trade_id}`}
                          title="移除引用"
                          className="shrink-0 text-muted-foreground transition-colors hover:text-destructive"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {refPickerOpen && (
                <div id="editor-ref-picker" className="mt-3 w-full min-w-0">
                  <RefPicker refs={refs} onAdd={onAddRef} onRemove={onRemoveRef} hide={hide} showRefs={false} />
                </div>
              )}
            </section>

            {/* 附件 */}
            <section className={SECTION} id="editor-attachments">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h2 className={cn(SECTION_TITLE, "mb-0")}>附件</h2>
                {attachments.length > 0 && (
                  <span className="text-[10px] tabular-nums text-muted-foreground/70">{attachments.length}/20</span>
                )}
              </div>
              <div
                className={cn(
                  "rounded-lg border border-dashed border-border/70 bg-background/30 px-3 py-3 text-center transition-colors",
                  dragging && "border-primary/60 bg-primary/[0.05]",
                )}
              >
                <Upload className="mx-auto h-4 w-4 text-muted-foreground/70" aria-hidden="true" />
                <p className="mt-1 text-[11px] text-muted-foreground">拖拽、粘贴或点击上传图片 / 文件</p>
                <p className="mt-0.5 text-[10px] text-muted-foreground/70">单个文件不超过 {MAX_ATTACHMENT_MB} MB</p>
                <div className="mt-2 flex flex-wrap items-center justify-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    disabled={uploading}
                    aria-label="上传图片"
                    title="上传图片"
                    className={SIDE_BTN}
                  >
                    <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" /> 上传图片
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                    aria-label="上传文件"
                    title="上传文件"
                    className={SIDE_BTN}
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" /> 上传文件
                  </button>
                </div>
              </div>
              {attachments.length > 0 && (
                <ul className="mt-2 space-y-1.5">
                  {attachments.map((att) => (
                    <li
                      key={att.id}
                      className="flex items-center gap-2 rounded-md border border-border/50 bg-background/30 px-2 py-1.5 text-[11px]"
                    >
                      {att.kind === "image" ? (
                        <ImageIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      ) : (
                        <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="min-w-0 flex-1 truncate" title={att.name}>
                        {att.name}
                      </span>
                      {typeof att.size === "number" && (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {formatBytes(att.size)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemoveAttachment(att)}
                        aria-label={`移除附件 ${att.name}`}
                        title="移除附件（同时移除正文引用）"
                        className="shrink-0 text-muted-foreground transition-colors hover:text-destructive"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {uploading && (
                <p role="status" className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> 正在上传附件…
                </p>
              )}
              {uploadError && (
                <p
                  role="alert"
                  className="mt-2 flex items-start gap-1 rounded-md border border-destructive/30 bg-destructive/[0.06] px-2 py-1.5 text-[11px] text-destructive"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{uploadError}</span>
                </p>
              )}
            </section>

            {/* 展示 */}
            <section className={SECTION} id="editor-display">
              <h2 className={SECTION_TITLE}>展示</h2>
              <div role="group" aria-label="默认展示" className="grid gap-1.5">
                {DISPLAY_OPTIONS.map((opt) => {
                  const active = layout === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => onLayoutChange(opt.key)}
                      aria-pressed={active}
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                        active
                          ? "border-primary/50 bg-primary/[0.08] text-foreground"
                          : "border-border/50 text-muted-foreground hover:border-border hover:text-foreground",
                      )}
                    >
                      <span>{opt.label}</span>
                      {active && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* 置顶 */}
            <section className={SECTION} id="editor-pin">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <span className="inline-flex items-center gap-2 text-xs text-foreground">
                  <Pin className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" /> 置顶
                </span>
                <span className="inline-flex items-center gap-2">
                  <span className="text-[10px] text-muted-foreground/80">在列表顶部显示</span>
                  <input
                    type="checkbox"
                    checked={pinned}
                    onChange={(e) => onPinnedChange(e.target.checked)}
                    aria-label="置顶"
                    style={{ accentColor: "hsl(var(--primary))" }}
                    className="h-4 w-4"
                  />
                </span>
              </label>
            </section>

            {/* 笔记信息 */}
            <section className={SECTION} id="editor-info">
              <h2 className={SECTION_TITLE}>笔记信息</h2>
              <dl className="space-y-1 text-[11px] text-muted-foreground">
                {note?.ts ? (
                  <div className="flex justify-between gap-2">
                    <dt>记录于</dt>
                    <dd className="font-mono tabular-nums">{formatBeijingDateTime(note.ts)}</dd>
                  </div>
                ) : null}
                {note && (note.updatedAt ?? note.ts) ? (
                  <div className="flex justify-between gap-2">
                    <dt>更新于</dt>
                    <dd className="font-mono tabular-nums">{formatBeijingDateTime(note.updatedAt ?? note.ts)}</dd>
                  </div>
                ) : null}
                <p className="pt-0.5 leading-relaxed text-muted-foreground/80">
                  正文保存在本机台账；自动草稿只保存在当前浏览器，离开后需手动恢复。
                </p>
              </dl>
            </section>
          </aside>
        )}
      </div>
    </div>
  );
}
