/**
 * 复盘笔记独立编辑页：/review-notes/new 与 /review-notes/:id/edit。
 *
 * 页面容器负责路由参数、本地草稿、保存 / 跳转、附件上传清理与离开保护；
 * 纯展示与 SSR 可测部分在 reviewNotes/editor/ReviewNoteEditorView.tsx。
 *
 * 保存成功统一跳到阅读页 `/review-notes/:id`（带 `state.saved = true`）；
 * 删除不在本页处理。本地草稿与台账保存严格区分，状态文案不把草稿说成已保存。
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import {
  cleanNoteAttachments,
  cleanNoteRefs,
  cleanNoteTags,
  isValidReviewDate,
  loadNotes,
  saveReviewNote,
  type NoteAttachment,
  type NoteLayout,
  type NoteRef,
} from "@/lib/notes";
import { removeNoteAsset, uploadNoteAsset } from "@/lib/noteAssets";
import { cachedTrades, loadTrades, mergeTradeRecords, type TradeRecord } from "@/lib/ledgerTrade";
import { storageObject } from "@/lib/storage";
import { useStockDirectory } from "@/lib/stockDirectory";
import {
  ReviewNoteEditorView,
  type EditorMode,
  type EditorSaveStatus,
} from "../reviewNotes/editor/ReviewNoteEditorView";
import {
  createDraft,
  draftStorageKey,
  prefillSnapshot,
  readDraft,
  removeDraft,
  shouldOfferDraftRestore,
  snapshotFromNote,
  writeDraft,
  type EditorDraft,
  type EditorSnapshot,
} from "../reviewNotes/editor/draft";
import { DEFAULT_DRAFT_DELAY_MS, useEditorDraft } from "../reviewNotes/editor/useEditorDraft";
import {
  attachmentFromAsset,
  assetsToDeleteAfterSave,
  validateAttachmentFile,
} from "../reviewNotes/editor/attachments";
import {
  applyMarkdownAction,
  assetMarkdown,
  insertMarkdownAtCursor,
  removeNoteAssetRefs,
  validateMarkdown,
  type MarkdownAction,
} from "../reviewNotes/markdownEdit";
import { localTodayIso } from "../reviewNotes/format";
import {
  readReviewQuery,
  refsFromQuery,
  sameRef,
  stockPrefillMarkdown,
  stockTagFromQuery,
} from "../reviewNotes/filter";
import { noteStockTags, stockTagDetectorFor } from "../reviewNotes/stockTags";

export function ReviewNoteEditor() {
  const { id } = useParams<{ id?: string }>();
  const noteId = id && id.trim() ? id.trim() : null;
  return <ReviewNoteEditorScreen key={noteId ? `edit:${noteId}` : "new"} noteId={noteId} />;
}

function ReviewNoteEditorScreen({ noteId }: { noteId: string | null }) {
  const editing = Boolean(noteId);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryString = searchParams.toString();
  const { on: hide } = usePrivacyMode();
  const {
    items: stockDirectory,
    loading: stockDirectoryLoading,
    error: stockDirectoryError,
    refresh: refreshStockDirectory,
  } = useStockDirectory();

  const allNotes = useMemo(() => loadNotes(), []);
  const existing = useMemo(
    () => (noteId ? allNotes.find((n) => n.id === noteId) ?? null : null),
    [allNotes, noteId],
  );
  const missing = editing && !existing;

  const baseline = useMemo<EditorSnapshot>(() => {
    if (editing) return existing ? snapshotFromNote(existing) : prefillSnapshot({});
    const q = readReviewQuery(new URLSearchParams(queryString));
    const date = isValidReviewDate(q.date) ? q.date : localTodayIso();
    const refs = refsFromQuery(q.stock, q.trade);
    const prefill = prefillSnapshot({ reviewDate: date, refs });
    const stockTag = stockTagFromQuery(q.stock, q.stockName);
    return stockTag ? { ...prefill, content: stockPrefillMarkdown(stockTag) } : prefill;
  }, [editing, existing, queryString]);

  const [title, setTitle] = useState(baseline.title);
  const [content, setContent] = useState(baseline.content);
  const [reviewDate, setReviewDate] = useState(baseline.reviewDate);
  const [tags, setTags] = useState<string[]>(baseline.tags);
  const [refs, setRefs] = useState<NoteRef[]>(baseline.refs);
  const [attachments, setAttachments] = useState<NoteAttachment[]>(baseline.attachments);
  const [pinned, setPinned] = useState(baseline.pinned);
  const [layout, setLayout] = useState<NoteLayout>(baseline.layout);

  const [mode, setMode] = useState<EditorMode>("write");
  const [focusMode, setFocusMode] = useState(false);
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [titleError, setTitleError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [pendingDraft, setPendingDraft] = useState<EditorDraft | null>(null);
  const [trades, setTrades] = useState<TradeRecord[]>(() => cachedTrades());

  const makeInitialStatus = (): EditorSaveStatus => {
    if (editing && existing) {
      const at = existing.updatedAt || existing.ts || undefined;
      return at ? { state: "saved", at, draftAvailable: true } : { state: "saved", draftAvailable: true };
    }
    return { state: "new", draftAvailable: true };
  };
  const [saveStatus, setSaveStatus] = useState<EditorSaveStatus>(makeInitialStatus);

  const contentRef = useRef(content);
  contentRef.current = content;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const pendingSelectionRef = useRef<[number, number] | null>(null);
  const originalAttachmentIdsRef = useRef<string[]>(baseline.attachments.map((a) => a.id));
  /** 本次编辑新上传（或从草稿恢复时发现不在原笔记中）的附件 id：取消 / 丢弃时才允许清理 */
  const uploadedIdsRef = useRef<string[]>([]);
  const draftPersistedRef = useRef(false);
  const draftAvailableRef = useRef(true);

  const draftKey = draftStorageKey(noteId);
  const detector = useMemo(() => stockTagDetectorFor(stockDirectory), [stockDirectory]);
  const recognizedStockTags = useMemo(
    () => noteStockTags({ title, content, refs, symbol: existing?.symbol }, detector),
    [title, content, refs, existing?.symbol, detector],
  );

  const snapshot = useMemo<EditorSnapshot>(
    () => ({ title, content, reviewDate, tags, refs, attachments, pinned, layout }),
    [title, content, reviewDate, tags, refs, attachments, pinned, layout],
  );
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const deleteNewAssets = (ids: string[]) => {
    const originals = new Set(originalAttachmentIdsRef.current);
    const unique = [...new Set(ids)].filter((id) => Boolean(id) && !originals.has(id));
    for (const id of unique) {
      void removeNoteAsset(id).catch(() => {
        /* best-effort：附件文件删除失败不影响页面 */
      });
    }
  };

  const applyContent = (next: string, selection?: [number, number]) => {
    contentRef.current = next;
    setContent(next);
    if (selection) pendingSelectionRef.current = selection;
  };

  const markChanged = () => {
    setDirty(true);
    setError("");
    setTitleError("");
    setPendingDraft(null);
    setSaveStatus({ state: "dirty", draftAvailable: draftAvailableRef.current });
  };

  // 进入页面：读取本地草稿；过期或与已保存内容一致时静默清理
  useEffect(() => {
    if (missing) return;
    const storage = storageObject();
    const draft = readDraft(storage, draftKey);
    if (!draft) return;
    if (!shouldOfferDraftRestore(draft, baseline)) {
      removeDraft(storage, draftKey);
      return;
    }
    setPendingDraft(draft);
  }, [baseline, draftKey, missing]);

  // 交易记录用于引用 chip 标签（读取失败不影响编辑，缺失显示「交易记录已删除」）
  useEffect(() => {
    let alive = true;
    const ctl = new AbortController();
    loadTrades({ signal: ctl.signal })
      .then((list) => {
        if (alive) setTrades(list);
      })
      .catch(() => {
        /* 读取失败保留已有缓存 */
      });
    return () => {
      alive = false;
      ctl.abort();
    };
  }, []);

  // 自动增高正文 textarea（避免双滚动条）
  useEffect(() => {
    if (mode === "preview" || missing) return;
    const el = textareaRef.current;
    if (!el) return;
    const resize = () => {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [content, mode, missing]);

  // 工具栏 / 上传插入后恢复选区
  useEffect(() => {
    const sel = pendingSelectionRef.current;
    const el = textareaRef.current;
    if (!sel || !el) return;
    pendingSelectionRef.current = null;
    el.focus();
    try {
      el.setSelectionRange(sel[0], sel[1]);
    } catch {
      /* 某些环境不支持 setSelectionRange，忽略 */
    }
  }, [content]);

  // 首次进入焦点：新建聚焦标题；编辑已有正文聚焦正文末尾
  useEffect(() => {
    if (missing) return;
    if (!editing && !baseline.title) {
      titleRef.current?.focus();
      return;
    }
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    try {
      const end = el.value.length;
      el.setSelectionRange(end, end);
    } catch {
      /* ignore */
    }
    // 只在挂载时执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 本地草稿自动保存：防抖 700ms；失败时诚实降级
  const autosaveEnabled = dirty && !pendingDraft && !saving && !missing;
  useEditorDraft({
    draftKey,
    noteId,
    snapshot,
    enabled: autosaveEnabled,
    delayMs: DEFAULT_DRAFT_DELAY_MS,
    storage: storageObject(),
    onSaved: (draft) => {
      draftPersistedRef.current = true;
      draftAvailableRef.current = true;
      setSaveStatus((prev) => {
        if (prev.state === "saving" || prev.state === "saved" || prev.state === "error") return prev;
        return { state: "draft-saved", at: draft.savedAt, draftAvailable: true };
      });
    },
    onError: () => {
      draftPersistedRef.current = false;
      draftAvailableRef.current = false;
      setSaveStatus((prev) => {
        if (prev.state === "saving" || prev.state === "saved" || prev.state === "error") return prev;
        return { state: "dirty", draftAvailable: false };
      });
    },
  });

  // 离开保护：dirty 时浏览器刷新 / 关闭提示
  useEffect(() => {
    if (!dirty || typeof window === "undefined") return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // 专注模式 Esc 退出；输入法 / 日历等弹层打开时让弹层优先
  useEffect(() => {
    if (!focusMode || typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[role="dialog"], [role="listbox"]')) return;
      setFocusMode(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [focusMode]);

  // 组件卸载（切页 / 返回）：未保存时只清理本次新上传且不在已保存草稿里的附件；原笔记附件绝不动
  useEffect(() => {
    return () => {
      const uploaded = uploadedIdsRef.current;
      if (!uploaded.length) return;
      const originals = new Set(originalAttachmentIdsRef.current);
      const keep = draftPersistedRef.current
        ? new Set(attachmentsRef.current.map((a) => a.id))
        : new Set<string>();
      const toDelete = [...new Set(uploaded)].filter((id) => !originals.has(id) && !keep.has(id));
      uploadedIdsRef.current = [];
      for (const id of toDelete) {
        void removeNoteAsset(id).catch(() => {
          /* best-effort */
        });
      }
    };
  }, []);

  const handleTitleChange = (value: string) => {
    setTitle(value);
    markChanged();
  };

  const handleContentChange = (value: string) => {
    contentRef.current = value;
    setContent(value);
    markChanged();
  };

  const handleReviewDateChange = (value: string) => {
    setReviewDate(value);
    markChanged();
  };

  const handleAddRef = (ref: NoteRef) => {
    if (!ref || ref.type !== "trade") return;
    const next = cleanNoteRefs([...refs, ref]);
    if (next.length === refs.length) return;
    setRefs(next);
    markChanged();
  };

  const handleRemoveRef = (ref: NoteRef) => {
    const next = refs.filter((r) => !sameRef(r, ref));
    if (next.length === refs.length) return;
    setRefs(next);
    markChanged();
  };

  const handlePinnedChange = (value: boolean) => {
    setPinned(value);
    markChanged();
  };

  const handleMarkdownAction = (action: MarkdownAction) => {
    const el = textareaRef.current;
    const value = contentRef.current;
    const start = el ? el.selectionStart : value.length;
    const end = el ? el.selectionEnd : value.length;
    const next = applyMarkdownAction({ value, selectionStart: start, selectionEnd: end }, action);
    applyContent(next.value, [next.selectionStart, next.selectionEnd]);
    markChanged();
  };

  const handleEditorKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    const key = e.key.toLowerCase();
    if (key === "b") {
      e.preventDefault();
      handleMarkdownAction("bold");
    } else if (key === "i") {
      e.preventDefault();
      handleMarkdownAction("italic");
    } else if (key === "k") {
      e.preventDefault();
      handleMarkdownAction("link");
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
        const invalid = validateAttachmentFile(file);
        if (invalid) throw new Error(invalid);
        const asset = await uploadNoteAsset(file);
        const att = attachmentFromAsset(asset, file.name);
        const nextAtts = cleanNoteAttachments([...attachmentsRef.current, att]);
        attachmentsRef.current = nextAtts;
        setAttachments(nextAtts);
        if (!uploadedIdsRef.current.includes(att.id)) uploadedIdsRef.current.push(att.id);

        const base = contentRef.current;
        const el = textareaRef.current;
        const sel = pendingSelectionRef.current ?? (el ? [el.selectionStart, el.selectionEnd] : [base.length, base.length]);
        const md = assetMarkdown(att.name, att.id, att.kind);
        const next = insertMarkdownAtCursor({ value: base, selectionStart: sel[0], selectionEnd: sel[1] }, md);
        applyContent(next.value, [next.selectionStart, next.selectionEnd]);
        changed = true;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    if (errors.length) setUploadError(errors.join("；"));
    if (changed) markChanged();
    setUploading(false);
  };

  const handlePickFiles = (files: File[]) => {
    void uploadFiles(files);
  };

  const handleRemoveAttachment = (att: NoteAttachment) => {
    const nextAtts = attachmentsRef.current.filter((a) => a.id !== att.id);
    attachmentsRef.current = nextAtts;
    setAttachments(nextAtts);
    // 只改草稿并移除正文引用；文件删除推迟到保存成功（或放弃草稿）时
    applyContent(removeNoteAssetRefs(contentRef.current, att.id));
    markChanged();
  };

  const restoreDraft = () => {
    const draft = pendingDraft;
    if (!draft) return;
    const restoredAtts = cleanNoteAttachments(draft.attachments);
    setTitle(draft.title);
    applyContent(draft.content);
    setReviewDate(draft.reviewDate);
    setTags(cleanNoteTags(draft.tags));
    setRefs(cleanNoteRefs(draft.refs));
    attachmentsRef.current = restoredAtts;
    setAttachments(restoredAtts);
    setPinned(draft.pinned);
    setLayout(draft.layout);
    const originals = new Set(originalAttachmentIdsRef.current);
    for (const att of restoredAtts) {
      if (!originals.has(att.id) && !uploadedIdsRef.current.includes(att.id)) {
        uploadedIdsRef.current.push(att.id);
      }
    }
    draftPersistedRef.current = true;
    draftAvailableRef.current = true;
    setPendingDraft(null);
    setDirty(true);
    setError("");
    setTitleError("");
    setSaveStatus({ state: "draft-saved", at: draft.savedAt, draftAvailable: true });
  };

  const discardDraft = () => {
    const draft = pendingDraft;
    const storage = storageObject();
    removeDraft(storage, draftKey);
    draftPersistedRef.current = false;
    if (draft) deleteNewAssets(draft.attachments.map((a) => a.id));
    deleteNewAssets(uploadedIdsRef.current);
    uploadedIdsRef.current = [];
    setTitle(baseline.title);
    applyContent(baseline.content);
    setReviewDate(baseline.reviewDate);
    setTags(baseline.tags);
    setRefs(baseline.refs);
    attachmentsRef.current = baseline.attachments;
    setAttachments(baseline.attachments);
    setPinned(baseline.pinned);
    setLayout(baseline.layout);
    setPendingDraft(null);
    setDirty(false);
    setError("");
    setTitleError("");
    setUploadError("");
    setSaveStatus(makeInitialStatus());
  };

  const save = async () => {
    if (saving) return;
    setError("");
    setTitleError("");
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      const msg = "标题不能为空";
      setTitleError(msg);
      setError(msg);
      titleRef.current?.focus();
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
    setSaveStatus({ state: "saving", draftAvailable: draftAvailableRef.current });
    try {
      const saved = await saveReviewNote({
        ...(editing && noteId ? { id: noteId } : {}),
        title: cleanTitle,
        content,
        reviewDate,
        tags: cleanNoteTags(tags),
        refs: cleanNoteRefs(refs.filter((r) => r.type === "trade")),
        attachments: cleanNoteAttachments(attachments),
        pinned,
        layout,
      });
      const keptIds = (saved.attachments ?? attachmentsRef.current).map((a) => a.id);
      const toDelete = assetsToDeleteAfterSave(
        originalAttachmentIdsRef.current,
        uploadedIdsRef.current,
        keptIds,
      );
      uploadedIdsRef.current = [];
      for (const id of toDelete) {
        void removeNoteAsset(id).catch(() => {
          /* best-effort */
        });
      }
      removeDraft(storageObject(), draftKey);
      draftPersistedRef.current = false;
      setDirty(false);
      const savedAt = saved.updatedAt || saved.ts || Date.now();
      setSaveStatus({ state: "saved", at: savedAt, draftAvailable: true });
      navigate(`/review-notes/${saved.id}`, { replace: true, state: { saved: true } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      // 保存失败：立刻把当前快照写进本地草稿（可重试；写入失败则诚实标记不可用）
      const draft = createDraft(snapshotRef.current, noteId, Date.now());
      const stored = writeDraft(storageObject(), draftKey, draft);
      draftPersistedRef.current = stored.ok;
      draftAvailableRef.current = stored.ok;
      setSaveStatus({ state: "error", at: Date.now(), draftAvailable: stored.ok });
    } finally {
      setSaving(false);
    }
  };

  // Cmd/Ctrl+S 保存（焦点在标题 / 侧栏输入框时也生效）
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const handleBackClick = (e: ReactMouseEvent<HTMLAnchorElement>) => {
    if (saving) {
      e.preventDefault();
      return;
    }
    if (!dirty) return;
    if (draftPersistedRef.current) {
      // 本地草稿已保存：直接离开，下次进入仍可恢复
      return;
    }
    // 草稿还没落盘：先尝试同步写一次；写成功也可以安全离开
    const draft = createDraft(snapshotRef.current, noteId, Date.now());
    const stored = writeDraft(storageObject(), draftKey, draft);
    if (stored.ok) {
      draftPersistedRef.current = true;
      draftAvailableRef.current = true;
      return;
    }
    const ok = typeof window !== "undefined" && typeof window.confirm === "function"
      ? window.confirm("还有未保存的内容，且本地草稿没有保存成功，确定离开吗？")
      : true;
    if (!ok) e.preventDefault();
  };

  const toggleRefPicker = () => {
    const next = !refPickerOpen;
    setRefPickerOpen(next);
    if (next && focusMode) setFocusMode(false);
    if (next && typeof document !== "undefined") {
      setTimeout(() => {
        document.getElementById("editor-sidebar-refs")?.scrollIntoView?.({ block: "nearest" });
      }, 0);
    }
  };

  const lastEditedAt = existing ? existing.updatedAt || existing.ts || null : null;
  const autoFocus = !editing && !title.trim() ? "title" : editing ? "content" : null;
  const backTo = missing || !editing || !noteId ? "/review-notes" : `/review-notes/${encodeURIComponent(noteId)}`;

  return (
    <ReviewNoteEditorView
      editing={editing}
      note={existing}
      missing={missing}
      title={title}
      content={content}
      reviewDate={reviewDate}
      refs={refs}
      recognizedStockTags={recognizedStockTags}
      attachments={attachments}
      pinned={pinned}
      trades={trades}
      hide={hide}
      onTitleChange={handleTitleChange}
      onContentChange={handleContentChange}
      onReviewDateChange={handleReviewDateChange}
      onAddRef={handleAddRef}
      onRemoveRef={handleRemoveRef}
      onPickFiles={handlePickFiles}
      onRemoveAttachment={handleRemoveAttachment}
      uploading={uploading}
      uploadError={uploadError}
      onPinnedChange={handlePinnedChange}
      mode={mode}
      onModeChange={setMode}
      focusMode={focusMode}
      onToggleFocus={() => setFocusMode((v) => !v)}
      onMarkdownAction={handleMarkdownAction}
      onEditorKeyDown={handleEditorKeyDown}
      textareaRef={textareaRef}
      titleRef={titleRef}
      autoFocus={autoFocus}
      onSave={() => void save()}
      saving={saving}
      saveStatus={saveStatus}
      error={error}
      titleError={titleError}
      backTo={backTo}
      onBackClick={handleBackClick}
      draftBanner={pendingDraft ? { savedAt: pendingDraft.savedAt } : null}
      onRestoreDraft={restoreDraft}
      onDiscardDraft={discardDraft}
      refPickerOpen={refPickerOpen}
      onToggleRefPicker={toggleRefPicker}
      lastEditedAt={lastEditedAt}
      onTradeCreated={(trade) => setTrades((prev) => mergeTradeRecords(prev, trade))}
      stockDirectoryLoading={stockDirectoryLoading}
      stockDirectoryError={stockDirectoryError}
      stockDirectoryEmpty={stockDirectory.length === 0}
      onRefreshStockDirectory={refreshStockDirectory}
    />
  );
}

