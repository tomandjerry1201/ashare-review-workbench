/**
 * 复盘笔记列表页（/review-notes）：URL 保存筛选状态，卡片列表 / 分享图分开。
 * 编辑与阅读是独立页面（/review-notes/new、/review-notes/:id/edit、/review-notes/:id）。
 * 旧的 `?new=1...`、`?note=<id>` 地址在这里兼容跳转到新路径。
 * 页面上下文只把数量、标题、自动股票标签、复盘日给 AI；正文与交易引用明细不发给模型。
 */
import { useEffect, useMemo, useState } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import { useAiPage } from "../../../core/ai/pageContext";
import {
  deleteNote,
  hydrateNotes,
  loadNotes,
  saveReviewNote,
  type Note,
} from "@/lib/notes";
import { cachedTrades, loadTrades, type TradeRecord } from "@/lib/ledgerTrade";
import { useStockDirectory } from "@/lib/stockDirectory";
import { ReviewNotesView } from "../reviewNotes/ReviewNotesView";
import { ShareImageDialog } from "../reviewNotes/ShareImageDialog";
import {
  floorNumbers,
  legacyReviewNoteTarget,
  readReviewQuery,
  reviewNoteEditPath,
  reviewNotePath,
  reviewNotesOf,
  type ReviewDensity,
  type ReviewSort,
} from "../reviewNotes/filter";
import { noteStockTags, stockTagDetectorFor, stockTagLabel } from "../reviewNotes/stockTags";

export { ReviewNotesView } from "../reviewNotes/ReviewNotesView";
export { NoteRow } from "../reviewNotes/NoteRow";
export { NoteCard } from "../reviewNotes/NoteCard";
export { NoteMarkdown } from "../reviewNotes/NoteMarkdown";
export { NoteDetailView } from "../reviewNotes/NoteDetailView";
export { NoteEditor } from "../reviewNotes/NoteEditor";
export { ShareImageDialog } from "../reviewNotes/ShareImageDialog";
export { RefPicker, RefPickerView } from "../reviewNotes/RefPicker";
export { markdownBlocks, reviewShareText, drawReviewCard } from "../reviewNotes/shareCard";

/** 旧地址兼容：/review-notes?new=1... 与 ?note=<id> 在渲染列表前先跳到新页面 */
export function ReviewNotes() {
  const { search } = useLocation();
  const legacyTarget = legacyReviewNoteTarget(search);
  if (legacyTarget) return <Navigate replace to={legacyTarget} />;
  return <ReviewNotesPage />;
}

function ReviewNotesPage() {
  const { on: hide } = usePrivacyMode();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const query = readReviewQuery(params);
  const { items: stockDirectory } = useStockDirectory();
  const initialNotice = (location.state as { notice?: unknown } | null)?.notice;
  const initialNoticeText = typeof initialNotice === "string" ? initialNotice : "";

  const [notes, setNotes] = useState<Note[]>(() => loadNotes());
  const [trades, setTrades] = useState<TradeRecord[]>(() => cachedTrades());
  const [sort, setSort] = useState<ReviewSort>("new");
  const [density, setDensity] = useState<ReviewDensity>("list");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState(initialNoticeText);
  const [shareNote, setShareNote] = useState<Note | null>(null);

  const updateParams = (mutate: (next: URLSearchParams) => void) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      mutate(next);
      return next;
    }, { replace: true });
  };

  // 交易引用只用于卡片摘要（找不到交易时显示缺失提示）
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

  const reviewNotes = reviewNotesOf(notes);
  const floors = floorNumbers(notes);
  const detector = useMemo(() => stockTagDetectorFor(stockDirectory), [stockDirectory]);

  const aiContext = reviewNotes.length
    ? `复盘笔记（本地，共 ${reviewNotes.length} 条）：\n` +
      reviewNotes
        .slice(0, 40)
        .map((n) => {
          const stockLabels = noteStockTags(n, detector).map(stockTagLabel);
          const meta = [
            n.reviewDate ? `复盘日 ${n.reviewDate}` : "",
            stockLabels.length ? `股票标签 ${stockLabels.join("、")}` : "",
          ].filter(Boolean).join(" · ");
          return `- ${n.title}${meta ? `（${meta}）` : ""}`;
        })
        .join("\n")
    : "复盘笔记：还没有复盘记录。";

  useAiPage({
    key: "review-notes",
    title: "复盘笔记",
    context: aiContext,
    suggestions: ["帮我按股票标签梳理这些复盘笔记的主题", "这些复盘里有哪些反复出现的关键词", "哪些复盘笔记还没写复盘日或股票标签"],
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
        stockDirectory={stockDirectory}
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
        onCreate={() => navigate("/review-notes/new")}
        onRefresh={() => void onRefresh()}
        onOpen={(note) => navigate(reviewNotePath(note.id))}
        onEdit={(note) => navigate(reviewNoteEditPath(note.id))}
        onPin={(n) => void onPin(n)}
        onDelete={(n) => void onDelete(n)}
        onShare={(n) => setShareNote(n)}
        onCopy={(n) => void onCopy(n)}
      />

      {shareNote && (
        <ShareImageDialog
          key={shareNote.id}
          note={shareNote}
          floor={floors.get(shareNote.id)}
          hide={hide}
          stockTags={noteStockTags(shareNote, detector)}
          onClose={() => setShareNote(null)}
        />
      )}
    </>
  );
}
