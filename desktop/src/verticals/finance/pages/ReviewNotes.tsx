/**
 * 复盘笔记页面（/review-notes）：URL 保存筛选与预填状态，卡片 / 编辑弹窗 / 分享图分开。
 * 页面上下文只把数量、标题、标签、复盘日给 AI；正文与交易引用明细不发给模型。
 */
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import { useAiPage } from "../../../core/ai/pageContext";
import {
  deleteNote,
  hydrateNotes,
  isValidReviewDate,
  loadNotes,
  saveReviewNote,
  type Note,
  type NoteRef,
} from "@/lib/notes";
import { cachedTrades, loadTrades, type TradeRecord } from "@/lib/ledgerTrade";
import { ReviewNotesView } from "../reviewNotes/ReviewNotesView";
import { NoteEditor } from "../reviewNotes/NoteEditor";
import { ShareImageDialog } from "../reviewNotes/ShareImageDialog";
import {
  floorNumbers,
  readReviewQuery,
  refsFromQuery,
  reviewNotesOf,
  tagCounts,
  type ReviewDensity,
  type ReviewSort,
} from "../reviewNotes/filter";
import { localTodayIso } from "../reviewNotes/format";

export { ReviewNotesView } from "../reviewNotes/ReviewNotesView";
export { NoteCard } from "../reviewNotes/NoteCard";
export { NoteMarkdown } from "../reviewNotes/NoteMarkdown";
export { NoteEditor } from "../reviewNotes/NoteEditor";
export { ShareImageDialog } from "../reviewNotes/ShareImageDialog";
export { RefPicker, RefPickerView } from "../reviewNotes/RefPicker";
export { markdownBlocks, reviewShareText, drawReviewCard } from "../reviewNotes/shareCard";

interface EditorState {
  key: string;
  note: Note | null;
  initialDate?: string;
  initialRefs?: NoteRef[];
}

export function ReviewNotes() {
  const { on: hide } = usePrivacyMode();
  const [params, setParams] = useSearchParams();
  const query = readReviewQuery(params);

  const [notes, setNotes] = useState<Note[]>(() => loadNotes());
  const [trades, setTrades] = useState<TradeRecord[]>(() => cachedTrades());
  const [sort, setSort] = useState<ReviewSort>("new");
  const [density, setDensity] = useState<ReviewDensity>("full");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [shareNote, setShareNote] = useState<Note | null>(null);
  const openedNewRef = useRef(false);

  const updateParams = (mutate: (next: URLSearchParams) => void) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      mutate(next);
      return next;
    }, { replace: true });
  };

  const clearNewPrefillParams = () => {
    updateParams((next) => {
      next.delete("new");
      next.delete("date");
      next.delete("stock");
      next.delete("trade");
    });
  };

  // 交易引用只用于卡片显示标签（找不到交易时显示「交易记录已删除」）
  useEffect(() => {
    let alive = true;
    const ctl = new AbortController();
    const cached = cachedTrades();
    if (cached.length) setTrades(cached);
    loadTrades({ signal: ctl.signal })
      .then((list) => {
        if (alive) setTrades(list);
      })
      .catch(() => { /* 读取失败不影响复盘笔记展示 */ });
    return () => {
      alive = false;
      ctl.abort();
    };
  }, []);

  const openNewEditor = () => {
    const refs = refsFromQuery(query.stock, query.trade);
    const date = isValidReviewDate(query.date) ? query.date : localTodayIso();
    setEditor({
      key: `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      note: null,
      initialDate: date,
      initialRefs: refs,
    });
    clearNewPrefillParams();
  };

  // ?new=1 打开新笔记弹窗（清理 new 等参数但保留 q / tag 筛选）
  useEffect(() => {
    if (!query.openNew) {
      openedNewRef.current = false;
      return;
    }
    if (openedNewRef.current) return;
    openedNewRef.current = true;
    const refs = refsFromQuery(query.stock, query.trade);
    const date = isValidReviewDate(query.date) ? query.date : localTodayIso();
    setEditor({
      key: `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      note: null,
      initialDate: date,
      initialRefs: refs,
    });
    updateParams((next) => {
      next.delete("new");
      next.delete("date");
      next.delete("stock");
      next.delete("trade");
    });
    // query 的字段由 URL 驱动，只需在 new=1 出现时触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.openNew]);

  // ?note=<id> 高亮并滚到对应卡片
  useEffect(() => {
    if (!query.highlightId || typeof document === "undefined") return;
    const el = document.getElementById(`review-note-${query.highlightId}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [query.highlightId, notes]);

  const reviewNotes = reviewNotesOf(notes);
  const floors = floorNumbers(notes);
  const suggestions = tagCounts(notes).map((c) => c.tag);

  const aiContext = reviewNotes.length
    ? `复盘笔记（本地，共 ${reviewNotes.length} 条）：\n` +
      reviewNotes
        .slice(0, 40)
        .map((n) => {
          const meta = [
            n.reviewDate ? `复盘日 ${n.reviewDate}` : "",
            (n.tags ?? []).length ? `标签 ${(n.tags ?? []).join("、")}` : "",
          ].filter(Boolean).join(" · ");
          return `- ${n.title}${meta ? `（${meta}）` : ""}`;
        })
        .join("\n")
    : "复盘笔记：还没有复盘记录。";

  useAiPage({
    key: "review-notes",
    title: "复盘笔记",
    context: aiContext,
    suggestions: ["帮我按标签梳理这些复盘笔记的主题", "这些复盘里有哪些反复出现的关键词", "哪些复盘笔记还没写复盘日或标签"],
  });

  const onQueryChange = (value: string) => {
    updateParams((next) => {
      if (value) next.set("q", value);
      else next.delete("q");
    });
  };

  const onToggleTag = (tag: string) => {
    const nextTags = query.tags.includes(tag) ? query.tags.filter((t) => t !== tag) : [...query.tags, tag];
    updateParams((next) => {
      next.delete("tag");
      for (const t of nextTags) next.append("tag", t);
    });
  };

  const onClearTags = () => {
    updateParams((next) => next.delete("tag"));
  };

  const onClearFilters = () => {
    updateParams((next) => {
      next.delete("q");
      next.delete("tag");
    });
  };

  const onEdit = (note: Note) => {
    setEditor({ key: `edit-${note.id}-${Date.now()}`, note });
  };

  const onSaved = (saved: Note) => {
    setEditor(null);
    setNotes(loadNotes());
    setNotice(`已保存「${saved.title}」`);
  };

  const onRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError("");
    setNotice("");
    try {
      await hydrateNotes();
      setNotes(loadNotes());
    } catch (e) {
      setRefreshError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const onDelete = async (note: Note) => {
    const ok = typeof window !== "undefined" && typeof window.confirm === "function"
      ? window.confirm(`删除复盘笔记「${note.title}」？此操作不可撤销。`)
      : true;
    if (!ok) return;
    setActionError("");
    setNotice("");
    try {
      await deleteNote(note.id);
      setNotes(loadNotes());
      if (query.highlightId === note.id) updateParams((next) => next.delete("note"));
      setNotice(`已删除「${note.title}」`);
    } catch (e) {
      setActionError(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onPin = async (note: Note) => {
    setActionError("");
    setNotice("");
    try {
      await saveReviewNote({
        id: note.id,
        title: note.title,
        content: note.content,
        reviewDate: note.reviewDate ?? "",
        tags: note.tags ?? [],
        refs: note.refs ?? [],
        attachments: note.attachments ?? [],
        pinned: !note.pinned,
        layout: note.layout === "compact" ? "compact" : "full",
      });
      setNotes(loadNotes());
      setNotice(note.pinned ? `已取消置顶「${note.title}」` : `已置顶「${note.title}」`);
    } catch (e) {
      setActionError(`置顶失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onCopy = async (note: Note) => {
    setNotice("");
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("剪贴板不可用");
      await navigator.clipboard.writeText(note.content);
      setNotice("已复制 Markdown");
    } catch {
      setNotice("浏览器没让写剪贴板，请打开编辑里手动复制");
    }
  };

  return (
    <>
      <ReviewNotesView
        notes={notes}
        trades={trades}
        q={query.q}
        selectedTags={query.tags}
        sort={sort}
        density={density}
        highlightId={query.highlightId}
        hide={hide}
        refreshing={refreshing}
        refreshError={refreshError}
        actionError={actionError}
        notice={notice}
        onQueryChange={onQueryChange}
        onToggleTag={onToggleTag}
        onClearTags={onClearTags}
        onClearFilters={onClearFilters}
        onSortChange={setSort}
        onDensityChange={setDensity}
        onCreate={openNewEditor}
        onRefresh={() => void onRefresh()}
        onEdit={onEdit}
        onPin={(n) => void onPin(n)}
        onDelete={(n) => void onDelete(n)}
        onShare={(n) => setShareNote(n)}
        onCopy={(n) => void onCopy(n)}
      />

      {editor && (
        <NoteEditor
          key={editor.key}
          note={editor.note}
          initialDate={editor.initialDate}
          initialRefs={editor.initialRefs}
          tagSuggestions={suggestions}
          hide={hide}
          onClose={() => setEditor(null)}
          onSaved={onSaved}
        />
      )}

      {shareNote && (
        <ShareImageDialog
          key={shareNote.id}
          note={shareNote}
          floor={floors.get(shareNote.id)}
          hide={hide}
          onClose={() => setShareNote(null)}
        />
      )}
    </>
  );
}
