/**
 * 复盘笔记编辑弹窗：标题、复盘日、标签、引用、附件、置顶、默认展示、Markdown 正文。
 *
 * - 编辑 / 分屏 / 预览三模式；工具栏纯函数变换 textarea 选区；
 * - 图片 / 文件上传（选择、剪贴板粘贴图片、拖拽），先校验非空与 25MB，再上传并插入 note-asset 引用；
 * - 未保存关闭会 confirm；遮罩不误关；Esc 关闭；Cmd/Ctrl+S 保存；
 * - 保存失败保留草稿并显示原因；saving 期间禁用防重复。
 */
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Bold,
  Code,
  CodeXml,
  FileText,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Loader2,
  Plus,
  Quote,
  Save,
  Strikethrough,
  Upload,
  X,
} from "lucide-react";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import {
  cleanNoteAttachments,
  cleanNoteRefs,
  cleanNoteTags,
  isValidReviewDate,
  saveReviewNote,
  type Note,
  type NoteAttachment,
  type NoteLayout,
  type NoteRef,
} from "@/lib/notes";
import {
  assetKindOf,
  MAX_NOTE_ASSET_BYTES,
  removeNoteAsset,
  uploadNoteAsset,
} from "@/lib/noteAssets";
import { cachedTrades, tradeRefLabel } from "@/lib/ledgerTrade";
import { maskPrivateText } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { RefPicker } from "./RefPicker";
import { NoteMarkdown } from "./NoteMarkdown";
import {
  applyMarkdownAction,
  assetMarkdown,
  insertMarkdownAtCursor,
  removeNoteAssetRefs,
  validateMarkdown,
  type MarkdownAction,
} from "./markdownEdit";
import { formatBytes, localTodayIso } from "./format";
import { sameRef } from "./filter";
import { assetsToDeleteAfterSave, assetsToDeleteOnCancel } from "./attachments";

const BTN_GHOST =
  "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50";
const BTN_PRIMARY =
  "inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";
const TOOL_BTN =
  "inline-flex h-7 min-w-7 items-center justify-center rounded-md border border-border/50 px-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-40";
const INPUT =
  "w-full rounded-lg border border-border bg-background/60 px-2.5 py-1.5 text-sm outline-none focus:border-primary/60";

const TOOLBAR: { action: MarkdownAction; label: string; text?: string; icon: typeof Bold }[] = [
  { action: "h2", label: "二级标题", text: "H2", icon: Heading2 },
  { action: "h3", label: "三级标题", text: "H3", icon: Heading3 },
  { action: "bold", label: "粗体", icon: Bold },
  { action: "italic", label: "斜体", icon: Italic },
  { action: "strike", label: "删除线", icon: Strikethrough },
  { action: "quote", label: "引用", icon: Quote },
  { action: "ul", label: "无序列表", icon: List },
  { action: "ol", label: "有序列表", icon: ListOrdered },
  { action: "todo", label: "待办列表", icon: ListTodo },
  { action: "code", label: "行内代码", icon: Code },
  { action: "codeBlock", label: "代码块", icon: CodeXml },
  { action: "link", label: "链接", icon: Link2 },
];

export type EditorMode = "edit" | "split" | "preview";

export interface NoteEditorProps {
  open?: boolean;
  note?: Note | null;
  initialDate?: string;
  initialRefs?: NoteRef[];
  tagSuggestions?: string[];
  hide?: boolean;
  onClose?: () => void;
  onSaved?: (note: Note) => void;
}

export function NoteEditor({
  open = true,
  note = null,
  initialDate,
  initialRefs = [],
  tagSuggestions = [],
  hide = false,
  onClose,
  onSaved,
}: NoteEditorProps) {
  const editing = Boolean(note?.id);
  const defaultDate = isValidReviewDate(initialDate) ? initialDate : localTodayIso();

  const [title, setTitle] = useState(note?.title ?? "");
  const [reviewDate, setReviewDate] = useState(() => (note ? note.reviewDate ?? "" : defaultDate));
  const [tags, setTags] = useState<string[]>(() => cleanNoteTags(note?.tags ?? []));
  const [tagInput, setTagInput] = useState("");
  const [refs, setRefs] = useState<NoteRef[]>(() =>
    cleanNoteRefs(note ? note.refs ?? [] : initialRefs),
  );
  const [attachments, setAttachments] = useState<NoteAttachment[]>(() =>
    cleanNoteAttachments(note?.attachments ?? []),
  );
  const [pinned, setPinned] = useState(Boolean(note?.pinned));
  const [layout, setLayout] = useState<NoteLayout>(note?.layout === "compact" ? "compact" : "full");
  const [content, setContent] = useState(note?.content ?? "");
  const [mode, setMode] = useState<EditorMode>("edit");
  const [showRefPicker, setShowRefPicker] = useState(false);
  const [titleError, setTitleError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [dragging, setDragging] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const contentRef = useRef(content);
  contentRef.current = content;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const pendingSelection = useRef<[number, number] | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 打开编辑器时笔记原有的附件 id（编辑已有笔记时取消绝不能删这些文件） */
  const initialAttachmentIdsRef = useRef<string[]>(cleanNoteAttachments(note?.attachments ?? []).map((a) => a.id));
  /** 本次编辑器里上传成功的附件 id（保存成功前只存在草稿里） */
  const uploadedIdsRef = useRef<string[]>([]);

  const touch = () => setDirty(true);

  const setContentTracked = (next: string, selection?: [number, number]) => {
    contentRef.current = next;
    setContent(next);
    if (selection) pendingSelection.current = selection;
  };

  useEffect(() => {
    const sel = pendingSelection.current;
    const el = textareaRef.current;
    if (!sel || !el) return;
    pendingSelection.current = null;
    el.focus();
    try {
      el.setSelectionRange(sel[0], sel[1]);
    } catch {
      /* 某些环境不支持 setSelectionRange，忽略 */
    }
  }, [content]);

  const cleanupAfterSave = (keptAttachments: NoteAttachment[]) => {
    const keptIds = keptAttachments.map((a) => a.id);
    const toDelete = assetsToDeleteAfterSave(initialAttachmentIdsRef.current, uploadedIdsRef.current, keptIds);
    uploadedIdsRef.current = [];
    for (const id of toDelete) {
      void removeNoteAsset(id).catch(() => { /* best-effort */ });
    }
  };

  const cleanupOnClose = () => {
    const toDelete = assetsToDeleteOnCancel(uploadedIdsRef.current);
    uploadedIdsRef.current = [];
    for (const id of toDelete) {
      void removeNoteAsset(id).catch(() => { /* best-effort */ });
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (dirty) {
      const ok = typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm("还有未保存的内容，确定关闭吗？")
        : true;
      if (!ok) return;
    }
    cleanupOnClose();
    onClose?.();
  };

  const save = async () => {
    if (saving) return;
    setError("");
    setTitleError("");
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setTitleError("标题不能为空");
      setError("标题不能为空");
      return;
    }
    if ([...cleanTitle].length > 160) {
      const msg = "标题最多 160 个字";
      setTitleError(msg);
      setError(msg);
      return;
    }
    if (reviewDate && !isValidReviewDate(reviewDate)) {
      setError("复盘日要是一个真实存在的日期（YYYY-MM-DD）");
      return;
    }
    const mdError = validateMarkdown(content);
    if (mdError) {
      setError(mdError);
      return;
    }
    setSaving(true);
    try {
      const saved = await saveReviewNote({
        ...(editing && note?.id ? { id: note.id } : {}),
        title: cleanTitle,
        content,
        reviewDate: reviewDate || "",
        tags,
        refs,
        attachments,
        pinned,
        layout,
      });
      cleanupAfterSave(saved.attachments ?? attachments);
      setDirty(false);
      onSaved?.(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  // Esc 关闭；Cmd/Ctrl+S 保存（含焦点在标题 / 标签输入框时）
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // 组件直接卸载（切页等未走 requestClose）时清理本次新上传的附件；已有附件不动
  useEffect(() => {
    return () => {
      const toDelete = assetsToDeleteOnCancel(uploadedIdsRef.current);
      uploadedIdsRef.current = [];
      for (const id of toDelete) {
        void removeNoteAsset(id).catch(() => { /* best-effort */ });
      }
    };
  }, []);

  if (!open) return null;

  const tradeMap = new Map(cachedTrades().map((t) => [t.id, t]));

  const addTag = (raw: string) => {
    const value = String(raw ?? "").trim();
    if (!value) {
      setTagInput("");
      return;
    }
    const next = cleanNoteTags([...tags, value]);
    setTagInput("");
    if (next.length !== tags.length) {
      setTags(next);
      touch();
    }
  };

  const removeTag = (tag: string) => {
    setTags((prev) => prev.filter((t) => t !== tag));
    touch();
  };

  const addRef = (ref: NoteRef) => {
    const next = cleanNoteRefs([...refs, ref]);
    if (next.length === refs.length) return;
    setRefs(next);
    touch();
  };

  const removeRef = (ref: NoteRef) => {
    setRefs((prev) => prev.filter((r) => !sameRef(r, ref)));
    touch();
  };

  const applyAction = (action: MarkdownAction) => {
    const el = textareaRef.current;
    const value = contentRef.current;
    const start = el ? el.selectionStart : value.length;
    const end = el ? el.selectionEnd : value.length;
    const next = applyMarkdownAction({ value, selectionStart: start, selectionEnd: end }, action);
    setContentTracked(next.value, [next.selectionStart, next.selectionEnd]);
    touch();
  };

  const onTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    const key = e.key.toLowerCase();
    if (key === "b") {
      e.preventDefault();
      applyAction("bold");
    } else if (key === "i") {
      e.preventDefault();
      applyAction("italic");
    } else if (key === "k") {
      e.preventDefault();
      applyAction("link");
    }
  };

  const uploadFiles = async (picked: File[]) => {
    const files = picked.filter(Boolean);
    if (!files.length) return;
    setUploading(true);
    setUploadError("");
    const errors: string[] = [];
    let changed = false;
    for (const file of files) {
      try {
        const name = typeof file.name === "string" && file.name.trim() ? file.name.trim() : "未命名文件";
        if (!(file.size > 0)) throw new Error(`「${name}」是空的，换一个再试`);
        if (file.size > MAX_NOTE_ASSET_BYTES) {
          throw new Error(`「${name}」超过 ${Math.round(MAX_NOTE_ASSET_BYTES / 1024 / 1024)} MB 上限，换一个小一点的`);
        }
        const asset = await uploadNoteAsset(file);
        const att: NoteAttachment = {
          id: asset.id,
          name: asset.name,
          kind: asset.kind === "image" || asset.kind === "file" ? asset.kind : assetKindOf(asset.name, asset.mime),
        };
        if (asset.mime) att.mime = asset.mime;
        if (typeof asset.size === "number" && Number.isFinite(asset.size)) att.size = asset.size;
        const nextAtts = cleanNoteAttachments([...attachmentsRef.current, att]);
        attachmentsRef.current = nextAtts;
        setAttachments(nextAtts);
        uploadedIdsRef.current.push(att.id);

        const base = contentRef.current;
        const el = textareaRef.current;
        const sel = pendingSelection.current ?? (el ? [el.selectionStart, el.selectionEnd] : [base.length, base.length]);
        const md = assetMarkdown(att.name, att.id, att.kind);
        const next = insertMarkdownAtCursor({ value: base, selectionStart: sel[0], selectionEnd: sel[1] }, md);
        setContentTracked(next.value, [next.selectionStart, next.selectionEnd]);
        changed = true;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    if (errors.length) setUploadError(errors.join("；"));
    if (changed) touch();
    setUploading(false);
  };

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    void uploadFiles(files);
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
      void uploadFiles(images);
    }
  };

  const onDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    setDragging(false);
    void uploadFiles(Array.from(e.dataTransfer.files));
  };

  const removeAttachment = (att: NoteAttachment) => {
    // 只从草稿移除；文件删除推迟到保存成功（或取消新建）时，避免取消编辑却把原笔记附件删了
    const nextAtts = attachmentsRef.current.filter((a) => a.id !== att.id);
    attachmentsRef.current = nextAtts;
    setAttachments(nextAtts);
    setContentTracked(removeNoteAssetRefs(contentRef.current, att.id));
    touch();
  };

  const suggestions = tagSuggestions.filter((t) => !tags.includes(t)).slice(0, 10);
  const shownTitle = hide ? maskPrivateText(title) : title;

  const body = (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4" data-testid="note-editor-overlay">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editing ? "编辑复盘笔记" : "写复盘笔记"}
        className="my-4 w-full max-w-4xl rounded-xl border border-border bg-card p-4 shadow-xl"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold">{editing ? "编辑复盘笔记" : "写复盘笔记"}</h2>
          <button type="button" onClick={requestClose} aria-label="关闭" title="关闭" className={BTN_GHOST}>
            <X className="h-4 w-4" aria-hidden="true" /> 关闭
          </button>
        </div>

        {error && (
          <p role="alert" className="mb-3 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}

        <div className="space-y-3">
          {/* 标题 */}
          <div>
            <label htmlFor="review-note-title" className="mb-1 block text-xs text-muted-foreground">
              标题 <span className="text-destructive">*</span>
            </label>
            <input
              id="review-note-title"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleError("");
                touch();
              }}
              maxLength={160}
              placeholder="例如：2026-01-01 复盘 · 高位分歧与明日验证"
              aria-invalid={Boolean(titleError)}
              className={cn(INPUT, titleError && "border-destructive/60")}
            />
            {titleError && <p className="mt-1 text-[11px] text-destructive">{titleError}</p>}
          </div>

          <div className="flex flex-wrap items-end gap-4">
            <div>
              <span className="mb-1 block text-xs text-muted-foreground">复盘日</span>
              <CalendarPicker
                value={reviewDate || null}
                onChange={(v) => {
                  setReviewDate(v ?? "");
                  touch();
                }}
                ariaLabel="复盘日"
                placeholder="选择复盘日"
              />
            </div>
            <label className="inline-flex items-center gap-1.5 pb-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => {
                  setPinned(e.target.checked);
                  touch();
                }}
              />
              置顶
            </label>
            <div className="flex flex-wrap items-center gap-2 pb-0.5">
              <span className="text-xs text-muted-foreground">默认展示</span>
              <SegmentedToggle
                label="默认展示"
                value={layout}
                options={[
                  { key: "full", label: "标题+正文+标签" },
                  { key: "compact", label: "仅标题+标签" },
                ]}
                onChange={(v) => {
                  setLayout(v);
                  touch();
                }}
              />
            </div>
          </div>

          {/* 标签 */}
          <div>
            <label htmlFor="review-note-tags" className="mb-1 block text-xs text-muted-foreground">
              标签
            </label>
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-background/60 px-2 py-1.5">
              {tags.map((tag) => (
                <span key={tag} className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
                  #{tag}
                  <button type="button" onClick={() => removeTag(tag)} aria-label={`移除标签 ${tag}`} title="移除标签" className="hover:text-destructive">
                    <X className="h-3 w-3" />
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
                    addTag(tagInput);
                  } else if (e.key === "Backspace" && !tagInput && tags.length) {
                    e.preventDefault();
                    setTags((prev) => prev.slice(0, -1));
                    touch();
                  }
                }}
                onBlur={() => {
                  if (tagInput.trim()) addTag(tagInput);
                }}
                placeholder="输入标签后按 Enter 或逗号；最多 20 个"
                aria-label="添加标签"
                className="min-w-[140px] flex-1 bg-transparent py-0.5 text-sm outline-none"
              />
            </div>
            {suggestions.length > 0 && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">已有标签</span>
                {suggestions.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => addTag(tag)}
                    className="rounded-full border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary/40 hover:text-foreground"
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 引用 */}
          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">引用</span>
              <button
                type="button"
                onClick={() => setShowRefPicker((v) => !v)}
                aria-expanded={showRefPicker}
                aria-label="引用股票 / 交易"
                title="引用股票 / 交易"
                className={BTN_GHOST}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" /> 引用股票 / 交易
              </button>
            </div>
            {refs.length > 0 && !showRefPicker && (
              <div className="flex flex-wrap gap-1.5">
                {refs.map((ref) => {
                  if (ref.type === "stock") {
                    const label = ref.name ? `${ref.name} ${ref.symbol}` : ref.symbol;
                    return (
                      <span key={`stock:${ref.symbol}`} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2 py-0.5 text-[11px]">
                        <span className="truncate">{label}</span>
                        <button type="button" onClick={() => removeRef(ref)} aria-label={`移除引用 ${ref.symbol}`} title="移除引用" className="shrink-0 hover:text-destructive">
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    );
                  }
                  const trade = tradeMap.get(ref.trade_id);
                  return (
                    <span key={`trade:${ref.trade_id}`} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/20 px-2 py-0.5 text-[11px]">
                      <span className="truncate">{trade ? tradeRefLabel(trade) : "交易记录"}</span>
                      <button type="button" onClick={() => removeRef(ref)} aria-label={`移除引用 ${ref.trade_id}`} title="移除引用" className="shrink-0 hover:text-destructive">
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            {showRefPicker && (
              <RefPicker refs={refs} onAdd={addRef} onRemove={removeRef} hide={hide} />
            )}
          </div>

          {/* 附件 */}
          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">附件</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={uploading}
                  className={BTN_GHOST}
                  aria-label="上传图片"
                  title="上传图片"
                >
                  <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" /> 上传图片
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className={BTN_GHOST}
                  aria-label="上传文件"
                  title="上传文件"
                >
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" /> 上传文件
                </button>
              </div>
            </div>
            <p className="mb-1.5 text-[11px] text-muted-foreground">
              支持选择、拖拽到编辑区或粘贴图片；单个文件不超过 {Math.round(MAX_NOTE_ASSET_BYTES / 1024 / 1024)} MB。
            </p>
            {attachments.length > 0 && (
              <ul className="space-y-1.5">
                {attachments.map((att) => (
                  <li key={att.id} className="flex items-center gap-2 rounded-md border border-border/60 bg-background/40 px-2.5 py-1.5 text-xs">
                    {att.kind === "image" ? (
                      <ImageIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1 truncate" title={att.name}>{att.name}</span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{att.kind === "image" ? "图片" : "文件"}</span>
                    {typeof att.size === "number" && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{formatBytes(att.size)}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => removeAttachment(att)}
                      aria-label={`移除附件 ${att.name}`}
                      title="移除附件（同时移除正文引用）"
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {uploading && (
              <p role="status" className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> 正在上传附件…
              </p>
            )}
            {uploadError && (
              <p role="alert" className="mt-1.5 flex items-start gap-1 rounded-md border border-destructive/30 bg-destructive/[0.06] px-2 py-1.5 text-xs text-destructive">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {uploadError}
              </p>
            )}
            <input ref={imageInputRef} type="file" accept="image/*" multiple className="hidden" aria-label="选择图片文件" onChange={onPickFiles} />
            <input ref={fileInputRef} type="file" multiple className="hidden" aria-label="选择附件文件" onChange={onPickFiles} />
          </div>

          {/* 正文 */}
          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">正文</span>
              <SegmentedToggle
                label="编辑模式"
                value={mode}
                options={[
                  { key: "edit", label: "编辑" },
                  { key: "split", label: "分屏" },
                  { key: "preview", label: "预览" },
                ]}
                onChange={setMode}
              />
            </div>

            {mode !== "preview" && (
              <div className="mb-1.5 flex flex-wrap items-center gap-1" role="toolbar" aria-label="Markdown 工具栏">
                {TOOLBAR.map(({ action, label, text, icon: Icon }) => (
                  <button
                    key={action}
                    type="button"
                    onClick={() => applyAction(action)}
                    aria-label={label}
                    title={label}
                    className={TOOL_BTN}
                  >
                    {text ? <span className="font-mono text-[11px]">{text}</span> : <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
                  </button>
                ))}
                <button type="button" onClick={() => imageInputRef.current?.click()} aria-label="插入图片" title="插入图片" disabled={uploading} className={TOOL_BTN}>
                  <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button type="button" onClick={() => fileInputRef.current?.click()} aria-label="上传文件" title="上传文件" disabled={uploading} className={TOOL_BTN}>
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button type="button" onClick={() => setShowRefPicker((v) => !v)} aria-label="插入引用" title="插入引用" className={TOOL_BTN}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            <div
              className={cn("relative rounded-lg", dragging && "ring-2 ring-primary/60")}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              {dragging && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-primary/60 bg-primary/5 text-xs font-medium text-primary">
                  松开以上传图片 / 文件
                </div>
              )}
              {mode === "preview" ? (
                <div className="min-h-[320px] rounded-lg border border-border bg-background/40 p-3">
                  {content.trim() ? (
                    <NoteMarkdown content={hide ? maskPrivateText(content) : content} hide={hide} />
                  ) : (
                    <p className="text-xs text-muted-foreground">还没有正文，切回「编辑」写点什么。</p>
                  )}
                </div>
              ) : mode === "split" ? (
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <textarea
                    ref={textareaRef}
                    value={content}
                    onChange={(e) => {
                      setContentTracked(e.target.value);
                      touch();
                    }}
                    onKeyDown={onTextareaKeyDown}
                    onPaste={onPaste}
                    aria-label="正文 Markdown"
                    placeholder="用 Markdown 写下今天的复盘…"
                    className="min-h-[320px] w-full resize-y rounded-lg border border-border bg-background/60 p-2.5 font-mono text-xs leading-5 outline-none focus:border-primary/60"
                  />
                  <div className="max-h-[420px] min-h-[320px] overflow-auto rounded-lg border border-border bg-background/40 p-3">
                    {content.trim() ? (
                      <NoteMarkdown content={hide ? maskPrivateText(content) : content} hide={hide} />
                    ) : (
                      <p className="text-xs text-muted-foreground">预览区</p>
                    )}
                  </div>
                </div>
              ) : (
                <textarea
                  ref={textareaRef}
                  value={content}
                  onChange={(e) => {
                    setContentTracked(e.target.value);
                    touch();
                  }}
                  onKeyDown={onTextareaKeyDown}
                  onPaste={onPaste}
                  aria-label="正文 Markdown"
                  placeholder="用 Markdown 写下今天的复盘…"
                  className="min-h-[360px] w-full resize-y rounded-lg border border-border bg-background/60 p-2.5 font-mono text-xs leading-5 outline-none focus:border-primary/60"
                />
              )}
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              快捷键：⌘/Ctrl+B 粗体、⌘/Ctrl+I 斜体、⌘/Ctrl+K 链接、⌘/Ctrl+S 保存。{hide ? ` 隐私模式预览中，标题显示为「${shownTitle}」。` : ""}
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-border/50 pt-3">
          <button type="button" onClick={requestClose} disabled={saving} className={BTN_GHOST}>
            取消
          </button>
          <button type="button" onClick={() => void save()} disabled={saving} className={BTN_PRIMARY}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
            {saving ? "保存中…" : "保存复盘笔记"}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") return createPortal(body, document.body);
  return body;
}
