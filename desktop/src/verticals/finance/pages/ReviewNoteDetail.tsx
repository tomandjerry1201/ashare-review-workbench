/**
 * 复盘笔记独立阅读页（/review-notes/:id）。
 *
 * 数据：优先同步读本地缓存 loadNotes()，找不到再 hydrateNotes() 重查一次；
 * 切换 / 卸载时丢弃过期结果，缺数据、加载中、失败都有明确状态。
 * 所有写操作（置顶、删除、复制）都在本页完成，分享图复用 ShareImageDialog。
 */
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import { deleteNote, hydrateNotes, loadNotes, saveReviewNote, type Note } from "@/lib/notes";
import { cachedTrades, loadTrades, type TradeRecord } from "@/lib/ledgerTrade";
import { useStockDirectory } from "@/lib/stockDirectory";
import { NoteDetailView } from "../reviewNotes/NoteDetailView";
import { ShareImageDialog } from "../reviewNotes/ShareImageDialog";
import { floorNumbers, isReviewNote } from "../reviewNotes/filter";
import { noteStockTags } from "../reviewNotes/stockTags";

function safeDecode(raw: string | undefined): string {
  const s = typeof raw === "string" ? raw : "";
  if (!s) return "";
  try { return decodeURIComponent(s); } catch { return s; }
}

function findNoteIn(list: Note[], noteId: string): Note | null {
  return list.find((n) => n.id === noteId && isReviewNote(n)) ?? null;
}

export function ReviewNoteDetail() {
  const params = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const id = safeDecode(params.id).trim();
  const { on: hide } = usePrivacyMode();
  const { items: stockDirectory } = useStockDirectory();

  const [note, setNote] = useState<Note | null>(() => (id ? findNoteIn(loadNotes(), id) : null));
  const [allNotes, setAllNotes] = useState<Note[]>(() => loadNotes());
  const [resolvedId, setResolvedId] = useState<string | null>(() => (id && findNoteIn(loadNotes(), id) ? id : null));
  const [loadingState, setLoadingState] = useState(() => Boolean(id) && !findNoteIn(loadNotes(), id));
  const [notFoundState, setNotFoundState] = useState(() => !id);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const [trades, setTrades] = useState<TradeRecord[]>(() => cachedTrades());
  const [shareNote, setShareNote] = useState<Note | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    let alive = true;
    const currentId = id;
    setError(null);
    setNotice("");
    setActionError("");
    setAllNotes(loadNotes());

    if (!currentId) {
      setNote(null);
      setResolvedId("");
      setLoadingState(false);
      setNotFoundState(true);
      return () => { alive = false; };
    }

    const cached = findNoteIn(loadNotes(), currentId);
    if (cached) {
      setNote(cached);
      setResolvedId(currentId);
      setLoadingState(false);
      setNotFoundState(false);
      return () => { alive = false; };
    }

    // 本地缓存里没有：向台账再取一次，加载中给明确状态
    setNote(null);
    setResolvedId(null);
    setLoadingState(true);
    setNotFoundState(false);
    hydrateNotes()
      .then(() => {
        if (!alive) return;
        const list = loadNotes();
        const found = findNoteIn(list, currentId);
        setAllNotes(list);
        setNote(found);
        setResolvedId(currentId);
        setNotFoundState(!found);
        setLoadingState(false);
      })
      .catch((e) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
        setResolvedId(currentId);
        setLoadingState(false);
      });
    return () => { alive = false; };
  }, [id, tick]);

  // 交易引用只用于显示引用标签（找不到交易时显示「交易记录已删除」）
  useEffect(() => {
    let alive = true;
    const ctl = new AbortController();
    const cached = cachedTrades();
    if (cached.length) setTrades(cached);
    loadTrades({ signal: ctl.signal })
      .then((list) => {
        if (alive) setTrades(list);
      })
      .catch(() => { /* 读取失败不影响笔记阅读 */ });
    return () => {
      alive = false;
      ctl.abort();
    };
  }, []);

  const settled = Boolean(id) && resolvedId === id;
  const displayNote = settled && note && note.id === id ? note : null;
  const loading = Boolean(id) && (loadingState || !settled) && !error;
  const notFound = !id || (settled && notFoundState && !displayNote);
  const floor = displayNote ? floorNumbers(allNotes).get(displayNote.id) : undefined;
  const savedNotice = Boolean((location.state as { saved?: unknown } | null)?.saved);

  const onCopy = async (n: Note) => {
    setNotice("");
    setActionError("");
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("剪贴板不可用");
      await navigator.clipboard.writeText(n.content);
      setNotice("已复制 Markdown");
    } catch {
      setNotice("浏览器没让写剪贴板，请打开编辑里手动复制");
    }
  };

  const onTogglePin = async (n: Note) => {
    setActionError("");
    setNotice("");
    try {
      const saved = await saveReviewNote({
        id: n.id,
        title: n.title,
        content: n.content,
        reviewDate: n.reviewDate ?? "",
        tags: n.tags ?? [],
        refs: n.refs ?? [],
        attachments: n.attachments ?? [],
        pinned: !n.pinned,
        layout: n.layout === "compact" ? "compact" : "full",
      });
      const list = loadNotes();
      setAllNotes(list);
      setNote(saved ?? findNoteIn(list, n.id));
      setNotice(n.pinned ? `已取消置顶「${n.title}」` : `已置顶「${n.title}」`);
    } catch (e) {
      setActionError(`置顶失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onDelete = async (n: Note) => {
    const ok = typeof window !== "undefined" && typeof window.confirm === "function"
      ? window.confirm(`删除复盘笔记「${n.title}」？此操作不可撤销。`)
      : true;
    if (!ok) return;
    setActionError("");
    setNotice("");
    try {
      await deleteNote(n.id);
      navigate("/review-notes", { replace: true, state: { notice: `已删除「${n.title}」` } });
    } catch (e) {
      setActionError(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <>
      <NoteDetailView
        note={displayNote}
        floor={floor}
        trades={trades}
        stockDirectory={stockDirectory}
        hide={hide}
        loading={loading}
        notFound={notFound}
        error={error}
        savedNotice={savedNotice}
        notice={notice}
        actionError={actionError}
        onEdit={(n) => navigate(`/review-notes/${encodeURIComponent(n.id)}/edit`)}
        onShare={(n) => setShareNote(n)}
        onTogglePin={(n) => void onTogglePin(n)}
        onDelete={(n) => void onDelete(n)}
        onCopy={(n) => void onCopy(n)}
        onRetry={() => setTick((n) => n + 1)}
      />

      {shareNote && (
        <ShareImageDialog
          key={shareNote.id}
          note={shareNote}
          floor={floorNumbers(allNotes).get(shareNote.id)}
          hide={hide}
          stockTags={noteStockTags(shareNote, stockDirectory)}
          onClose={() => setShareNote(null)}
        />
      )}
    </>
  );
}
