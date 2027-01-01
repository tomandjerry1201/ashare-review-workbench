/**
 * 研究记录（沉淀）—— **存在用户自有台账里，不是浏览器缓存**。
 *
 * 🔴 与上游的关键不同：上游存 localStorage。清一次缓存、换一个浏览器，沉淀就没了 ——
 *    清缓存就会消失的东西不配叫沉淀，而且 agent 也读不到它。
 *    ⇒ 落在台账的 `note` 种类里：跟着数据根走、能被 agent 读到、不进仓库。
 *
 * ⚠️ **读是同步的、写是异步的**：页面在渲染时同步读（`useState(loadNotes)`），
 *    所以缓存必须在 React 挂载**之前**灌好（见 `main.tsx` 的 hydrate）。
 *    写则必须异步——写失败要让调用方看得见，不能默默"保存成功"。
 *
 * 🔴 复盘笔记的关联与附件（refs / attachments）**不放在 `note` 里**：
 *    `note` 不是 hiddenFromAssistant，会原样进模型可读的台账；交易编号与附件原文件名可能敏感。
 *    它们单独存在隐藏台账种类 `review_note_extra`（一条笔记对应一条），这里按 note_id 合并回 Note。
 */
import { backend, type LedgerData, type LedgerRecord } from "./backend.ts";
import { normalizeMarketSymbol } from "./marketSymbol.ts";

export type NoteTag = string;

export type NoteRef =
  | { type: "stock"; symbol: string; name?: string }
  | { type: "trade"; trade_id: string };

export interface NoteAttachment {
  id: string;
  name: string;
  kind: "image" | "file";
  mime?: string;
  size?: number;
}

export type NoteLayout = "full" | "compact";

export interface Note {
  id: string;
  kind: string;    // 复盘 / 今日要点 / 问AI / 多空辩论 / 反思审计
  title: string;
  content: string; // markdown 正文
  ts: number;      // 保存时间戳(ms)
  category?: string;
  symbol?: string;
  reviewDate?: string;
  tags?: NoteTag[];
  refs?: NoteRef[];
  attachments?: NoteAttachment[];
  pinned?: boolean;
  layout?: NoteLayout;
  updatedAt?: number;
}

let cache: Note[] = [];
/** note_id → 隐藏台账 `review_note_extra` 的关联 / 附件元数据（绝不放进 note 记录） */
interface NoteExtraRecord {
  id: string;
  refs: NoteRef[];
  attachments: NoteAttachment[];
}
let extraByNote = new Map<string, NoteExtraRecord>();
/** 枚举键 → 中文名。**由后端随台账下发**（`Plugin.ledger.enumLabels`），前端不写死一份 */
let enumLabels: Record<string, string> = {};

/**
 * 界面上的分类叫法 → 台账枚举键。
 * ⚠️ 台账的 `category` 是**枚举**，不是自由文本。界面用的词（"问AI"）与
 *    垂类包给的显示名（"问 Agent"）不完全一样，所以要有这张别名表。
 * 🔴 映射不上时**抛错，不静默塞一个默认值** —— 悄悄归错类的记录，
 *    事后没人看得出它本来是什么。
 */
const KIND_TO_CATEGORY: Record<string, string> = {
  复盘: "review",
  今日要点: "highlight",
  问AI: "ask",
  "问 AI": "ask",
  "问 Agent": "ask",
  多空辩论: "debate",
  反思审计: "audit",
  回测: "backtest",
  研究对比: "compare",
};

const TITLE_MAX = 160;
const BODY_MAX = 100_000;
const TAGS_MAX = 20;
const TAG_MAX = 24;
const REFS_MAX = 50;
const REF_NAME_MAX = 40;
const ATTACHMENTS_MAX = 20;
const ATTACHMENT_NAME_MAX = 120;
const ATTACHMENT_MIME_MAX = 80;
const TRADE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function toCategory(kind: string): string {
  const direct = KIND_TO_CATEGORY[kind.trim()];
  if (direct) return direct;
  // 后端下发的显示名也认（垂类包改了措辞时不用回来改这里）
  const byLabel = Object.entries(enumLabels).find(([, label]) => label === kind.trim())?.[0];
  if (byLabel) return byLabel;
  throw new Error(`研究记录的分类「${kind}」没有对应的台账枚举 —— 加分类要同时改垂类包的 note.category`);
}

const chars = (s: string) => [...s];

function clipChars(s: string, max: number): string {
  const arr = chars(s);
  return arr.length > max ? arr.slice(0, max).join("") : s;
}

/** 是否是一个真实存在的日历日（YYYY-MM-DD） */
export function isValidReviewDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 清洗标签：trim、去重、最多 20 个、每个最多 24 字 */
export function cleanNoteTags(raw: unknown): NoteTag[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = clipChars(item.trim(), TAG_MAX);
    if (!tag || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= TAGS_MAX) break;
  }
  return out;
}

const stockRef = (symbol: string, name?: string): NoteRef =>
  name ? { type: "stock", symbol, name } : { type: "stock", symbol };

/**
 * 清洗引用：
 * - 股票用 normalizeMarketSymbol 规范形，保留 name；重复代码合并；
 * - 交易只保留 `{ type: "trade", trade_id }`，绝不接受任何额外字段（金额/数量/方向…不抄进来）；
 * - 去重，最多 50 条。
 */
export function cleanNoteRefs(raw: unknown): NoteRef[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteRef[] = [];
  const stockAt = new Map<string, number>();
  const tradeSeen = new Set<string>();
  for (const item of raw) {
    if (out.length >= REFS_MAX) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (o.type === "stock") {
      const symbol = normalizeMarketSymbol(o.symbol);
      if (!symbol) continue;
      const nameRaw = typeof o.name === "string" ? clipChars(o.name.trim(), REF_NAME_MAX) : "";
      const at = stockAt.get(symbol);
      if (at !== undefined) {
        const prev = out[at];
        if (prev && prev.type === "stock" && !prev.name && nameRaw) out[at] = stockRef(symbol, nameRaw);
        continue;
      }
      stockAt.set(symbol, out.length);
      out.push(stockRef(symbol, nameRaw || undefined));
    } else if (o.type === "trade") {
      const id = typeof o.trade_id === "string" ? o.trade_id.trim() : "";
      if (!TRADE_ID_RE.test(id) || tradeSeen.has(id)) continue;
      tradeSeen.add(id);
      out.push({ type: "trade", trade_id: id });
    }
  }
  return out;
}

/** 清洗附件元数据（只保留白名单字段；原文件只在本机附件存储，这里不存内容） */
export function cleanNoteAttachments(raw: unknown): NoteAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteAttachment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= ATTACHMENTS_MAX) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    if (!id || seen.has(id)) continue;
    const name = typeof o.name === "string" ? clipChars(o.name.trim(), ATTACHMENT_NAME_MAX) : "";
    if (!name) continue;
    const kind = o.kind === "image" || o.kind === "file" ? o.kind : null;
    if (!kind) continue;
    const att: NoteAttachment = { id, name, kind };
    if (typeof o.mime === "string" && o.mime.trim()) att.mime = clipChars(o.mime.trim(), ATTACHMENT_MIME_MAX);
    if (typeof o.size === "number" && Number.isFinite(o.size) && o.size >= 0) att.size = Math.floor(o.size);
    seen.add(id);
    out.push(att);
  }
  return out;
}

const cleanLayout = (raw: unknown): NoteLayout => (raw === "compact" ? "compact" : "full");

const cleanReviewDate = (raw: unknown): string => {
  if (typeof raw !== "string") return "";
  const date = raw.trim();
  return isValidReviewDate(date) ? date : "";
};

const toNoteWithExtra = (r: LedgerRecord, extra?: NoteExtraRecord): Note => {
  const cat = String(r.category ?? "");
  const ex = extra ?? extraByNote.get(r.id);
  const refs = ex ? ex.refs : cleanNoteRefs(r.refs);
  const attachments = ex ? ex.attachments : cleanNoteAttachments(r.attachments);
  const updated = Date.parse(r.updated_at);
  const symbolRaw = typeof r.symbol === "string" ? r.symbol.trim() : "";
  const symbol = symbolRaw ? (normalizeMarketSymbol(symbolRaw) ?? symbolRaw) : "";
  const note: Note = {
    id: r.id,
    kind: enumLabels[cat] ?? cat,
    title: String(r.title ?? ""),
    content: String(r.body ?? ""),
    ts: Date.parse(r.created_at) || 0,
    category: cat,
    reviewDate: cleanReviewDate(r.review_date),
    tags: cleanNoteTags(r.tags),
    refs,
    attachments,
    pinned: r.pinned === true,
    layout: cleanLayout(r.layout),
  };
  if (symbol) note.symbol = symbol;
  if (Number.isFinite(updated)) note.updatedAt = updated;
  return note;
};

const toNote = (r: LedgerRecord): Note => toNoteWithExtra(r);

/** 复盘笔记映射（供测试 / 页面直接从台账记录重建） */
export function toReviewNote(r: LedgerRecord): Note {
  return toNoteWithExtra(r);
}

/**
 * 从台账灌一次缓存。**在 React 挂载前调用**；失败要往上抛，别静默当成"没有记录"。
 *
 * 🔴 慢快照不许覆盖新缓存:hydrate 在途时若 `addNote` 写成功了,先发的那次 hydrate
 *    会带回**不含新记录的旧快照**,落地后表现为"刚存的东西不见了"（台账里其实有）。
 *    ⇒ 用序号把过期结果丢掉。写入也 ++seq,这样写完之后在途的旧 hydrate 一律作废。
 */
let seq = 0;
/** 取数前占一个号；写入会 ++seq，使在途的旧 hydrate 结果作废。 */
export function beginNotesHydrate(): number {
  return ++seq;
}

/** 用已经取到的台账快照提交研究记录缓存（ticket 过期则丢弃）。 */
export function applyNotesHydrate(ticket: number, led: LedgerData): void {
  if (ticket !== seq) return;
  enumLabels = led.labels?.enums ?? {};
  const extras = new Map<string, NoteExtraRecord>();
  for (const r of led.records?.review_note_extra ?? []) {
    const noteId = typeof r.note_id === "string" ? r.note_id.trim() : "";
    if (!noteId) continue;
    extras.set(noteId, { id: r.id, refs: cleanNoteRefs(r.refs), attachments: cleanNoteAttachments(r.attachments) });
  }
  extraByNote = extras;
  cache = (led.records?.note ?? []).map((r) => toNoteWithExtra(r, extras.get(r.id))).sort((a, b) => b.ts - a.ts);
}

export async function hydrateNotes(timeoutMs?: number): Promise<void> {
  const ticket = beginNotesHydrate();
  const led = await backend.ledger(timeoutMs === undefined ? undefined : { timeoutMs });
  applyNotesHydrate(ticket, led);
}

/** ⚠️ 返回**副本**:直接交出内部数组的话,调用方一个 `sort()` 就改了缓存而没写台账 */
export function loadNotes(): Note[] {
  return [...cache];
}

/** 新记录置顶。返回更新后的完整列表。 */
export async function addNote(kind: string, title: string, content: string): Promise<Note[]> {
  const saved = await backend.ledgerSave("note", { category: toCategory(kind), title, body: content });
  seq++;                       // 让在途的旧 hydrate 作废,别把这条新记录冲掉
  cache = [toNote(saved), ...cache];
  return [...cache];
}

export interface ReviewNoteInput {
  id?: string;
  title: string;
  content: string;
  reviewDate?: string;
  tags?: string[];
  refs?: NoteRef[];
  attachments?: NoteAttachment[];
  pinned?: boolean;
  layout?: NoteLayout;
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function savedRecord(
  saved: LedgerRecord | undefined,
  fallbackId: string,
  base: Record<string, unknown>,
  prevTs?: number,
): LedgerRecord {
  const now = new Date().toISOString();
  const rec = saved && typeof saved === "object" ? saved : ({} as LedgerRecord);
  const savedId = typeof rec.id === "string" && rec.id ? rec.id : fallbackId;
  const createdAt = typeof rec.created_at === "string" && rec.created_at
    ? rec.created_at
    : prevTs ? new Date(prevTs).toISOString() : now;
  const updatedAt = typeof rec.updated_at === "string" && rec.updated_at ? rec.updated_at : now;
  return { ...base, ...rec, id: savedId, kind: "note", created_at: createdAt, updated_at: updatedAt };
}

/**
 * 保存 / 更新一篇复盘笔记。
 * `note` 台账只存安全字段（标题、正文、复盘日、标签、置顶、版式、首只股票代码）；
 * refs / attachments 单独写 `review_note_extra`（hiddenFromAssistant，不交给模型）。
 */
export async function saveReviewNote(input: ReviewNoteInput): Promise<Note> {
  const title = String(input.title ?? "").trim();
  if (!title) throw new Error("标题不能为空");
  if (chars(title).length > TITLE_MAX) throw new Error(`标题最多 ${TITLE_MAX} 个字`);
  const content = String(input.content ?? "");
  if (chars(content).length > BODY_MAX) throw new Error(`正文最多 ${BODY_MAX / 10000} 万字`);
  const reviewDateRaw = String(input.reviewDate ?? "").trim();
  if (reviewDateRaw && !isValidReviewDate(reviewDateRaw)) throw new Error("复盘日要是一个真实存在的日期（YYYY-MM-DD）");
  const reviewDate = reviewDateRaw ? reviewDateRaw : "";
  const tags = cleanNoteTags(input.tags);
  const refs = cleanNoteRefs(input.refs);
  const attachments = cleanNoteAttachments(input.attachments);
  const pinned = input.pinned === true;
  const layout: NoteLayout = cleanLayout(input.layout);
  const firstStock = refs.find((r): r is Extract<NoteRef, { type: "stock" }> => r.type === "stock");
  const requestedId = typeof input.id === "string" ? input.id.trim() : "";
  const prevNote = requestedId ? cache.find((n) => n.id === requestedId) : undefined;
  const existingExtra = requestedId ? extraByNote.get(requestedId) : undefined;

  // note 记录：只有安全字段。refs / attachments 绝不能出现在这里（note 会进 read_ledger）。
  const noteBase: Record<string, unknown> = {
    category: "review",
    title,
    body: content,
    review_date: reviewDate,
    tags,
    pinned,
    layout,
    symbol: firstStock ? firstStock.symbol : "",
  };
  const notePayload: Record<string, unknown> = requestedId ? { id: requestedId, ...noteBase } : noteBase;

  const savedNote = await backend.ledgerSave("note", notePayload);
  const noteId = typeof savedNote?.id === "string" && savedNote.id ? savedNote.id : requestedId;
  if (!noteId) throw new Error("保存后没有返回笔记编号");
  seq++;                       // note 已落盘：在途旧 hydrate 作废

  const extraPayload: Record<string, unknown> = {
    ...(existingExtra?.id ? { id: existingExtra.id } : {}),
    note_id: noteId,
    refs,
    attachments,
  };

  let savedExtra: LedgerRecord;
  try {
    savedExtra = await backend.ledgerSave("review_note_extra", extraPayload);
  } catch (e) {
    const err = asError(e);
    if (!requestedId) {
      // 新笔记：尽量回滚刚建的 note 与本次上传的附件，别留下半条记录
      try { await backend.ledgerDelete("note", noteId); } catch { /* 回滚失败不改缓存，由调用方重试 / 刷新 */ }
      for (const att of attachments) {
        try { await backend.noteAssetDelete(att.id); } catch { /* best-effort */ }
      }
      seq++;
      throw err;
    }
    // 编辑：note 已更新、extra 未写成 —— 缓存反映后端真实状态（新正文 + 旧关联），并抛错
    const prevExtra = existingExtra ?? { id: "", refs: [], attachments: [] };
    const partial = toNoteWithExtra(savedRecord(savedNote, noteId, noteBase, prevNote?.ts), prevExtra.id ? prevExtra : undefined);
    partial.refs = prevExtra.refs;
    partial.attachments = prevExtra.attachments;
    cache = [partial, ...cache.filter((n) => n.id !== partial.id)].sort((a, b) => b.ts - a.ts);
    throw err;
  }

  const extraId = (typeof savedExtra?.id === "string" && savedExtra.id) || existingExtra?.id || "";
  extraByNote.set(noteId, { id: extraId, refs, attachments });
  const merged = savedRecord(savedNote, noteId, noteBase, prevNote?.ts);
  const note = toNoteWithExtra(merged);
  note.refs = refs;
  note.attachments = attachments;
  cache = [note, ...cache.filter((n) => n.id !== note.id)].sort((a, b) => b.ts - a.ts);
  return note;
}

/** 清理某条笔记的隐藏 extra 记录与附件文件（best-effort；note 已删后调用） */
async function cleanupExtra(noteId: string): Promise<void> {
  const extra = extraByNote.get(noteId);
  if (!extra) return;
  extraByNote.delete(noteId);
  try {
    if (extra.id) await backend.ledgerDelete("review_note_extra", extra.id);
  } catch { /* extra 清理失败不阻塞笔记删除 */ }
  for (const att of extra.attachments) {
    try { await backend.noteAssetDelete(att.id); } catch { /* 附件文件删除失败不影响笔记删除结果 */ }
  }
}

export async function deleteNote(id: string): Promise<Note[]> {
  await backend.ledgerDelete("note", id);
  seq++;
  cache = cache.filter((n) => n.id !== id);
  await cleanupExtra(id);
  return [...cache];
}

export async function clearNotes(): Promise<void> {
  // 逐条删。⚠️ 一条失败就停下并把已删的反映到缓存里 —— 不要假装"全清了"
  seq++;
  for (const n of [...cache]) {
    await backend.ledgerDelete("note", n.id);
    cache = cache.filter((x) => x.id !== n.id);
    await cleanupExtra(n.id);
  }
}

/** 笔记是否引用了某只股票（容错旧记录的 symbol 字段；symbol 规范形比较） */
export function noteRefsSymbol(note: Pick<Note, "refs" | "symbol">, symbol: string): boolean {
  const target = normalizeMarketSymbol(symbol);
  if (!target) return false;
  for (const ref of cleanNoteRefs(note.refs)) {
    if (ref.type === "stock" && ref.symbol === target) return true;
  }
  return normalizeMarketSymbol(note.symbol) === target;
}

/** 笔记是否引用了某笔交易（容错 trade_id / id 两种写法） */
export function noteRefsTrade(note: Pick<Note, "refs">, tradeId: string): boolean {
  const target = String(tradeId ?? "").trim();
  if (!target) return false;
  const raw = Array.isArray(note.refs) ? note.refs : [];
  return raw.some((item) => {
    if (!item || typeof item !== "object") return false;
    const o = item as unknown as Record<string, unknown>;
    if (o.type !== "trade") return false;
    const id = typeof o.trade_id === "string" ? o.trade_id : typeof o.id === "string" ? o.id : "";
    return id.trim() === target;
  });
}
