/**
 * 复盘笔记编辑器的本地草稿纯函数：序列化、解析、比较、过期与恢复判断。
 *
 * 草稿只存在浏览器 localStorage；它和「已保存到台账的笔记」是两回事，
 * 界面文案必须区分「草稿已保存」与「已保存」。所有函数不碰 DOM / 全局 storage，
 * 方便单测（storage 由调用方传入）。
 */
import {
  cleanNoteAttachments,
  cleanNoteRefs,
  cleanNoteTags,
  isValidReviewDate,
  type Note,
  type NoteAttachment,
  type NoteLayout,
  type NoteRef,
} from "../../lib/notes.ts";

export const DRAFT_VERSION = 1 as const;
export const DRAFT_KEY_PREFIX = "vr.review-note-draft.v1:";
/** 本地草稿保留 30 天；过期后不再恢复并清理 */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface EditorSnapshot {
  title: string;
  content: string;
  reviewDate: string;
  tags: string[];
  refs: NoteRef[];
  attachments: NoteAttachment[];
  pinned: boolean;
  layout: NoteLayout;
}

export interface EditorDraft extends EditorSnapshot {
  v: typeof DRAFT_VERSION;
  key: string;
  noteId: string | null;
  savedAt: number;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type DraftWriteResult =
  | { ok: true; draft: EditorDraft }
  | { ok: false; reason: string };

/** 草稿 key：编辑按笔记 id，新建统一用 new（离开后再次新建仍可恢复） */
export function draftStorageKey(noteId?: string | null): string {
  const id = typeof noteId === "string" ? noteId.trim() : "";
  return `${DRAFT_KEY_PREFIX}${id || "new"}`;
}

export function snapshotFromNote(note: Note): EditorSnapshot {
  return {
    title: String(note.title ?? ""),
    content: String(note.content ?? ""),
    reviewDate: isValidReviewDate(note.reviewDate) ? note.reviewDate : "",
    tags: cleanNoteTags(note.tags ?? []),
    refs: cleanNoteRefs(note.refs ?? []),
    attachments: cleanNoteAttachments(note.attachments ?? []),
    pinned: note.pinned === true,
    layout: note.layout === "compact" ? "compact" : "full",
  };
}

export function prefillSnapshot(opts: { reviewDate?: string; refs?: NoteRef[] } = {}): EditorSnapshot {
  return {
    title: "",
    content: "",
    reviewDate: isValidReviewDate(opts.reviewDate) ? opts.reviewDate : "",
    tags: [],
    refs: cleanNoteRefs(opts.refs ?? []),
    attachments: [],
    pinned: false,
    layout: "full",
  };
}

export function cleanSnapshot(raw: Partial<EditorSnapshot> | null | undefined): EditorSnapshot {
  const src = raw ?? {};
  return {
    title: String(src.title ?? ""),
    content: String(src.content ?? ""),
    reviewDate: isValidReviewDate(src.reviewDate) ? src.reviewDate : "",
    tags: cleanNoteTags(src.tags ?? []),
    refs: cleanNoteRefs(src.refs ?? []),
    attachments: cleanNoteAttachments(src.attachments ?? []),
    pinned: src.pinned === true,
    layout: src.layout === "compact" ? "compact" : "full",
  };
}

export function createDraft(
  snapshot: EditorSnapshot,
  noteId?: string | null,
  now: number = Date.now(),
): EditorDraft {
  const id = typeof noteId === "string" && noteId.trim() ? noteId.trim() : null;
  return {
    ...cleanSnapshot(snapshot),
    v: DRAFT_VERSION,
    key: draftStorageKey(id),
    noteId: id,
    savedAt: Number.isFinite(now) ? now : Date.now(),
  };
}

export function serializeDraft(draft: EditorDraft): string {
  return JSON.stringify(draft);
}

/** 解析草稿 JSON；版本不对 / 字段坏掉 / 为空都返回 null（不抛错） */
export function parseDraft(raw: string | null | undefined, expectedKey?: string): EditorDraft | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (o.v !== DRAFT_VERSION) return null;
  if (!o.type && typeof o.savedAt !== "number") return null;
  const savedAt = typeof o.savedAt === "number" && Number.isFinite(o.savedAt) ? o.savedAt : NaN;
  if (!Number.isFinite(savedAt)) return null;
  const keyRaw = typeof o.key === "string" && o.key.trim() ? o.key.trim() : "";
  if (expectedKey && keyRaw && keyRaw !== expectedKey) return null;
  const noteRaw = typeof o.noteId === "string" && o.noteId.trim() ? o.noteId.trim() : null;
  const key = keyRaw || expectedKey || draftStorageKey(noteRaw);
  return {
    ...cleanSnapshot({
      title: typeof o.title === "string" ? o.title : "",
      content: typeof o.content === "string" ? o.content : "",
      reviewDate: typeof o.reviewDate === "string" ? o.reviewDate : "",
      tags: o.tags as string[],
      refs: o.refs as NoteRef[],
      attachments: o.attachments as NoteAttachment[],
      pinned: o.pinned === true,
      layout: o.layout === "compact" ? "compact" : "full",
    }),
    v: DRAFT_VERSION,
    key,
    noteId: noteRaw,
    savedAt,
  };
}

export function isDraftExpired(draft: Pick<EditorDraft, "savedAt"> | null | undefined, now: number = Date.now(), ttlMs: number = DRAFT_TTL_MS): boolean {
  if (!draft || !Number.isFinite(draft.savedAt) || draft.savedAt <= 0) return true;
  if (!Number.isFinite(ttlMs) || ttlMs < 0) return true;
  return now - draft.savedAt > ttlMs;
}

/** 规范化用于比较的数组：引用按 key、附件按 id 排序，避免仅顺序不同造成假差异 */
function canonicalRefs(refs: NoteRef[]): string[] {
  return cleanNoteRefs(refs)
    .map((r) => (r.type === "stock" ? `stock:${r.symbol}:${r.name ?? ""}` : `trade:${r.trade_id}`))
    .sort();
}

function canonicalAttachments(attachments: NoteAttachment[]): string[] {
  return cleanNoteAttachments(attachments)
    .map((a) => `${a.id}:${a.kind}:${a.name}:${a.mime ?? ""}:${a.size ?? ""}`)
    .sort();
}

/** 两个快照在用户可感知的字段上是否完全一致 */
export function sameSnapshot(a: EditorSnapshot, b: EditorSnapshot): boolean {
  const ca = cleanSnapshot(a);
  const cb = cleanSnapshot(b);
  if (ca.title !== cb.title) return false;
  if (ca.content !== cb.content) return false;
  if (ca.reviewDate !== cb.reviewDate) return false;
  if (ca.pinned !== cb.pinned) return false;
  if (ca.layout !== cb.layout) return false;
  if (JSON.stringify(ca.tags) !== JSON.stringify(cb.tags)) return false;
  if (JSON.stringify(canonicalRefs(ca.refs)) !== JSON.stringify(canonicalRefs(cb.refs))) return false;
  if (JSON.stringify(canonicalAttachments(ca.attachments)) !== JSON.stringify(canonicalAttachments(cb.attachments))) return false;
  return true;
}

export function draftDiffersFromSnapshot(draft: EditorSnapshot, baseline: EditorSnapshot): boolean {
  return !sameSnapshot(draft, baseline);
}

export interface ShouldRestoreOptions {
  now?: number;
  ttlMs?: number;
}

/**
 * 是否应该向用户提示「发现未保存的草稿」：
 * 草稿有效、未过期，且内容与当前基线（编辑=已保存笔记 / 新建=预填初始值）不同。
 */
export function shouldOfferDraftRestore(
  draft: EditorDraft | null | undefined,
  baseline: EditorSnapshot,
  opts: ShouldRestoreOptions = {},
): boolean {
  if (!draft) return false;
  if (isDraftExpired(draft, opts.now ?? Date.now(), opts.ttlMs ?? DRAFT_TTL_MS)) return false;
  return draftDiffersFromSnapshot(draft, baseline);
}

function storageErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg || "本地存储不可用";
}

export function readDraft(storage: DraftStorage | null | undefined, key: string): EditorDraft | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return parseDraft(raw, key);
  } catch {
    return null;
  }
}

export function writeDraft(storage: DraftStorage | null | undefined, key: string, draft: EditorDraft): DraftWriteResult {
  if (!storage) return { ok: false, reason: "本地存储不可用" };
  try {
    storage.setItem(key, serializeDraft({ ...draft, key }));
    return { ok: true, draft: { ...draft, key } };
  } catch (e) {
    return { ok: false, reason: storageErrorMessage(e) };
  }
}

export function removeDraft(storage: DraftStorage | null | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    /* 清理失败不影响页面 */
  }
}

/** 北京时间 HH:mm（草稿与保存状态文案用） */
export function formatDraftTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(new Date(ts))
        .map((p) => [p.type, p.value]),
    );
    return `${parts.hour ?? ""}:${parts.minute ?? ""}`;
  } catch {
    return "";
  }
}
