/**
 * 复盘笔记的纯筛选 / 排序 / 楼层号工具（页面与 SSR 测试共用；不依赖 DOM、Router 或网络）。
 */
import type { Note, NoteRef } from "../lib/notes.ts";
import { cleanNoteRefs } from "../lib/notes.ts";
import { normalizeMarketSymbol } from "../lib/marketSymbol.ts";

export type ReviewSort = "new" | "old";
export type ReviewDensity = "full" | "compact";

/** 只有复盘类记录进「复盘笔记」页；既有 SaveNoteButton 存的复盘记录（kind = "复盘"）也算 */
export function isReviewNote(note: Note): boolean {
  return note.category === "review" || note.kind === "复盘" || note.kind === "review";
}

export function reviewNotesOf(notes: Note[]): Note[] {
  return notes.filter(isReviewNote);
}

const cmpId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 稳定楼层号：按全部复盘笔记的创建时间升序（同时间按 id）编号，筛选不会改变编号。
 * 返回 id → "#001" 映射。
 */
export function floorNumbers(notes: Note[]): Map<string, string> {
  const all = reviewNotesOf(notes).slice().sort((a, b) => a.ts - b.ts || cmpId(a.id, b.id));
  const out = new Map<string, string>();
  all.forEach((note, i) => out.set(note.id, formatFloor(i + 1)));
  return out;
}

export function formatFloor(n: number): string {
  return `#${String(Math.max(1, Math.trunc(n))).padStart(3, "0")}`;
}

/** 页面顶部标签筛选条：全部标签 + 出现次数（按次数降序，同次数按名称） */
export function tagCounts(notes: Note[]): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const note of reviewNotesOf(notes)) {
    for (const tag of note.tags ?? []) {
      if (!tag) continue;
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || cmpId(a.tag, b.tag));
}

const searchHaystack = (note: Note): string => {
  const parts: string[] = [note.title, note.content, note.reviewDate ?? "", note.symbol ?? ""];
  for (const tag of note.tags ?? []) parts.push(tag);
  for (const ref of cleanNoteRefs(note.refs)) {
    if (ref.type === "stock") parts.push(ref.symbol, ref.name ?? "");
  }
  return parts.join("\n").toLowerCase();
};

/**
 * 关键词搜索（标题 / 正文 / 标签 / 股票引用名称或代码 / 复盘日，大小写不敏感）
 * + 标签多选 AND。空白分隔的多个关键词按 AND 匹配。
 */
export function filterReviewNotes(notes: Note[], opts: { q?: string; tags?: string[] } = {}): Note[] {
  const tokens = String(opts.q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const wantedTags = [...new Set((opts.tags ?? []).map((t) => String(t ?? "").trim()).filter(Boolean))];
  return reviewNotesOf(notes).filter((note) => {
    const noteTags = new Set(note.tags ?? []);
    if (wantedTags.length && !wantedTags.every((t) => noteTags.has(t))) return false;
    if (!tokens.length) return true;
    const hay = searchHaystack(note);
    return tokens.every((tok) => hay.includes(tok));
  });
}

/** 排序：置顶永远在前；其余按创建时间（最新 / 最早），同时间按 id 稳定排序 */
export function sortReviewNotes(notes: Note[], sort: ReviewSort = "new"): Note[] {
  return notes.slice().sort((a, b) => {
    const pin = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pin !== 0) return pin;
    const byTime = sort === "old" ? a.ts - b.ts : b.ts - a.ts;
    if (byTime !== 0) return byTime;
    return cmpId(a.id, b.id);
  });
}

export interface ReviewQueryState {
  q: string;
  tags: string[];
  highlightId: string | null;
  openNew: boolean;
  date: string;
  stock: string[];
  trade: string[];
}

const splitParamValues = (values: string[]): string[] =>
  values.flatMap((v) => String(v ?? "").split(/[\s,，;；]+/)).map((s) => s.trim()).filter(Boolean);

/** 从 URL 查询参数读取复盘笔记页的状态（筛选 + 新笔记预填） */
export function readReviewQuery(params: URLSearchParams): ReviewQueryState {
  const q = params.get("q") ?? "";
  const tags = [...new Set(params.getAll("tag").map((t) => t.trim()).filter(Boolean))];
  const highlightId = (params.get("note") ?? "").trim() || null;
  return {
    q,
    tags,
    highlightId,
    openNew: params.get("new") === "1",
    date: (params.get("date") ?? "").trim(),
    stock: [...new Set(splitParamValues(params.getAll("stock")))],
    trade: [...new Set(splitParamValues(params.getAll("trade")))],
  };
}

/** 从 ?stock=...&trade=... 构造预填引用（规范代码 / 交易只存 id） */
export function refsFromQuery(stockValues: string[], tradeValues: string[]): NoteRef[] {
  const raw: NoteRef[] = [];
  for (const token of splitParamValues(stockValues)) {
    const symbol = normalizeMarketSymbol(token);
    if (symbol) raw.push({ type: "stock", symbol });
  }
  for (const token of splitParamValues(tradeValues)) raw.push({ type: "trade", trade_id: token });
  return cleanNoteRefs(raw);
}

/** 展示用引用列表：容错旧记录顶层的 symbol 字段，并清洗引用 */
export function displayRefsOf(note: Pick<Note, "refs" | "symbol">): NoteRef[] {
  const refs = cleanNoteRefs(note.refs);
  if (note.symbol && !refs.some((r) => r.type === "stock")) {
    const legacy = cleanNoteRefs([{ type: "stock", symbol: note.symbol }]);
    if (legacy.length) return [...legacy, ...refs];
  }
  return refs;
}

/** 复盘笔记阅读页 / 编辑页地址（统一在这里编码 id，避免各处漏 encode） */
export function reviewNotePath(id: string): string {
  return `/review-notes/${encodeURIComponent(String(id ?? "").trim())}`;
}

export function reviewNoteEditPath(id: string): string {
  return `${reviewNotePath(id)}/edit`;
}

/**
 * 旧地址兼容：把 `/review-notes?new=1&date=&stock=&trade=` 与 `/review-notes?note=<id>`
 * 映射到新的独立页面地址。返回 null 表示不是旧地址，按列表页正常渲染。
 *
 * - `?new=1...` → `/review-notes/new?date=...&stock=...&trade=...`（只保留预填参数，q/tag 不带）
 * - `?note=<id>` → `/review-notes/<id>`（不带 q/tag）
 */
export function legacyReviewNoteTarget(search: string): string | null {
  const raw = String(search ?? "");
  const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
  if (params.get("new") === "1") {
    const next = new URLSearchParams();
    const date = (params.get("date") ?? "").trim();
    if (date) next.set("date", date);
    for (const key of ["stock", "trade"] as const) {
      for (const value of params.getAll(key)) {
        const v = value.trim();
        if (v) next.append(key, v);
      }
    }
    const qs = next.toString();
    return `/review-notes/new${qs ? `?${qs}` : ""}`;
  }
  const noteId = (params.get("note") ?? "").trim();
  if (noteId) return reviewNotePath(noteId);
  return null;
}

export function refKey(ref: NoteRef): string {
  return ref.type === "stock" ? `stock:${ref.symbol}` : `trade:${ref.trade_id}`;
}

export function sameRef(a: NoteRef, b: NoteRef): boolean {
  if (a.type !== b.type) return false;
  return a.type === "stock"
    ? b.type === "stock" && a.symbol === b.symbol
    : b.type === "trade" && a.trade_id === b.trade_id;
}

/** 追加引用并去重（股票规范形、交易只保留 type + trade_id） */
export function addUniqueRef(list: NoteRef[], ref: NoteRef): NoteRef[] {
  const next = cleanNoteRefs([...list, ref]);
  return next;
}
