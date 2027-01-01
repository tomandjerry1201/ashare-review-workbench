/**
 * 复盘笔记的纯筛选 / 排序 / 楼层号工具（页面与 SSR 测试共用；不依赖 DOM、Router 或网络）。
 */
import type { Note, NoteRef } from "../lib/notes.ts";
import { cleanNoteRefs } from "../lib/notes.ts";
import { classDot, normalizeMarketSymbol } from "../lib/marketSymbol.ts";
import {
  noteStockTags,
  stockTagDetectorFor,
  stockTagLabel,
  type StockDirectoryItem,
  type StockTag,
} from "./stockTags.ts";

export type ReviewSort = "new" | "old";
export type ReviewDensity = "list" | "card";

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

export interface ReviewTagCount {
  /** 筛选 key（股票规范代码，如 600519 / 00700.HK），用于 URL `?tag=` */
  tag: string;
  /** 展示文案（名称优先，缺失时回退代码） */
  label: string;
  symbol: string;
  count: number;
}

/** 页面顶部股票标签条：自动股票标签计数（按次数降序，同次数按 label / symbol 稳定排序） */
export function tagCounts(notes: Note[], stockDirectory?: readonly StockDirectoryItem[]): ReviewTagCount[] {
  const detector = stockTagDetectorFor(stockDirectory);
  const counts = new Map<string, { label: string; count: number }>();
  for (const note of reviewNotesOf(notes)) {
    const seen = new Set<string>();
    for (const tag of noteStockTags(note, detector)) {
      if (!tag.symbol || seen.has(tag.symbol)) continue;
      seen.add(tag.symbol);
      const label = stockTagLabel(tag);
      const prev = counts.get(tag.symbol);
      if (prev) {
        prev.count += 1;
        if ((!prev.label || prev.label === tag.symbol) && label) prev.label = label;
      } else {
        counts.set(tag.symbol, { label, count: 1 });
      }
    }
  }
  return [...counts]
    .map(([symbol, value]) => ({ tag: symbol, label: value.label, symbol, count: value.count }))
    .sort((a, b) => b.count - a.count || cmpId(a.label, b.label) || cmpId(a.symbol, b.symbol));
}

function matchesWantedTag(autoTags: readonly StockTag[], legacyTags: ReadonlySet<string>, wanted: string): boolean {
  if (legacyTags.has(wanted)) return true;
  const normalized = classDot(normalizeMarketSymbol(wanted));
  return autoTags.some((tag) => (
    tag.symbol === wanted
    || tag.name === wanted
    || stockTagLabel(tag) === wanted
    || (normalized !== null && tag.symbol === normalized)
  ));
}

/**
 * 关键词搜索（标题 / 正文 / 复盘日 / 自动股票标签名称或代码 / 兼容旧标签与旧 stock refs，大小写不敏感）
 * + 股票标签多选 AND；空白分隔的多个关键词按 AND 匹配。
 */
export function filterReviewNotes(
  notes: Note[],
  opts: { q?: string; tags?: string[]; stockDirectory?: readonly StockDirectoryItem[] } = {},
): Note[] {
  const tokens = String(opts.q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const wantedTags = [...new Set((opts.tags ?? []).map((t) => String(t ?? "").trim()).filter(Boolean))];
  const all = reviewNotesOf(notes);
  if (!tokens.length && !wantedTags.length) return all;

  const detector = stockTagDetectorFor(opts.stockDirectory);
  return all.filter((note) => {
    const autoTags = noteStockTags(note, detector);
    if (wantedTags.length) {
      const legacyTags = new Set(note.tags ?? []);
      if (!wantedTags.every((wanted) => matchesWantedTag(autoTags, legacyTags, wanted))) return false;
    }
    if (!tokens.length) return true;

    const parts: string[] = [note.title, note.content, note.reviewDate ?? "", note.symbol ?? ""];
    for (const tag of autoTags) parts.push(tag.symbol, tag.name);
    for (const tag of note.tags ?? []) parts.push(tag);
    for (const ref of cleanNoteRefs(note.refs)) {
      if (ref.type === "stock") parts.push(ref.symbol, ref.name ?? "");
    }
    const hay = parts.join("\n").toLowerCase();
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
  /** `?stock=...&name=...` 带来的股票名称（用于新笔记正文预填） */
  stockName: string;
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
    stockName: (params.get("name") ?? "").trim(),
    trade: [...new Set(splitParamValues(params.getAll("trade")))],
  };
}

/**
 * 从 `?stock=...&trade=...` 构造预填引用。
 * 股票不再生成「股票引用」（改为新笔记正文预填、由自动识别生成标签），这里只返回交易引用；
 * 保留 stockValues 参数以兼容既有调用方与旧地址。
 */
export function refsFromQuery(_stockValues: string[], tradeValues: string[]): NoteRef[] {
  const raw: NoteRef[] = [];
  for (const token of splitParamValues(tradeValues)) raw.push({ type: "trade", trade_id: token });
  return cleanNoteRefs(raw);
}

/** 从 `?stock=...&name=...` 取第一个合法规范股票代码（无合法代码返回 null） */
export function stockTagFromQuery(stockValues: string[], name?: string): StockTag | null {
  for (const token of splitParamValues(stockValues)) {
    const symbol = classDot(normalizeMarketSymbol(token));
    if (!symbol) continue;
    return { symbol, name: String(name ?? "").trim() };
  }
  return null;
}

/** 新笔记正文预填：写进正文后由自动识别生成股票标签 */
export function stockPrefillMarkdown(tag: StockTag): string {
  const name = String(tag.name ?? "").trim();
  return name ? `关联标的：${name}（${tag.symbol}）\n\n` : `关联标的：${tag.symbol}\n\n`;
}

/** 展示用引用列表：容错旧记录顶层的 symbol 字段，并清洗引用（保留给旧数据 / 测试；UI 只展示交易引用） */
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
 * 旧地址兼容：把 `/review-notes?new=1&date=&stock=&name=&trade=` 与 `/review-notes?note=<id>`
 * 映射到新的独立页面地址。返回 null 表示不是旧地址，按列表页正常渲染。
 *
 * - `?new=1...` → `/review-notes/new?date=...&stock=...&name=...&trade=...`（只保留预填参数，q/tag 不带）
 * - `?note=<id>` → `/review-notes/<id>`（不带 q/tag）
 */
export function legacyReviewNoteTarget(search: string): string | null {
  const raw = String(search ?? "");
  const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
  if (params.get("new") === "1") {
    const next = new URLSearchParams();
    const date = (params.get("date") ?? "").trim();
    if (date) next.set("date", date);
    for (const key of ["stock", "name", "trade"] as const) {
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
