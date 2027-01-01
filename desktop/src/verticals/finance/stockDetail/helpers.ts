/**
 * 个股详情页的纯函数:行情匹配、关联笔记/交易筛选、展示格式。
 * 不读路由、不发请求,方便 SSR 测试与页面容器复用。
 */
import type { Quote } from "../lib/api.ts";
import { marketOfSymbol, normalizeMarketSymbol, symbolFromQuoteKey } from "../lib/marketSymbol.ts";
import type { Note, NoteRef } from "../lib/notes.ts";
import type { TradeRecord } from "../lib/ledgerTrade.ts";
import { hideIf } from "../lib/privacy.ts";
import {
  createStockTagDetector,
  type StockDirectoryItem,
  type StockTag,
  type StockTagDetector,
} from "../reviewNotes/stockTags.ts";

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function marketLabelOf(value: unknown): string {
  const market = marketOfSymbol(value);
  return market === "CN" ? "A股" : market === "HK" ? "港股" : market === "US" ? "美股" : "";
}

/** 从 quoteMap 里取对应标的:键可能带前缀/大小写,一律先规范化再比 */
export function findQuote(quotes: Record<string, Quote> | null | undefined, canonical: string): Quote | null {
  if (!quotes) return null;
  if (Object.prototype.hasOwnProperty.call(quotes, canonical) && quotes[canonical]) return quotes[canonical]!;
  for (const [key, quote] of Object.entries(quotes)) {
    if (!quote) continue;
    if (normalizeMarketSymbol(key) === canonical || symbolFromQuoteKey(key) === canonical) return quote;
  }
  return null;
}

const refType = (ref: Record<string, unknown>): string => {
  const raw = ref.type ?? ref.kind;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
};

export interface NoteStockMatchOptions {
  /** 股票名称目录（正文写到股票名称时也能匹配） */
  directory?: readonly StockDirectoryItem[];
  /** 当前页面已知的股票名称别名（如个股页行情返回的名称） */
  name?: string;
}

interface RawNoteParts {
  title: string;
  content: string;
  refs: NoteRef[];
  symbol: string;
}

function rawNoteParts(note: unknown): RawNoteParts | null {
  if (!note || typeof note !== "object" || Array.isArray(note)) return null;
  const n = note as Record<string, unknown>;
  const title = typeof n.title === "string" ? n.title : "";
  const content = typeof n.content === "string"
    ? n.content
    : typeof n.body === "string"
      ? n.body
      : "";
  const refs: NoteRef[] = [];
  const rawRefs = Array.isArray(n.refs) ? n.refs : [];
  for (const raw of rawRefs) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (refType(r) !== "stock") continue;
    const symbol = normalizeMarketSymbol(r.symbol ?? r.code ?? r.value);
    if (!symbol) continue;
    const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : undefined;
    refs.push(name ? { type: "stock", symbol, name } : { type: "stock", symbol });
  }
  const symbol = normalizeMarketSymbol(n.symbol) ?? "";
  return { title, content, refs, symbol };
}

function matchesWithDetector(parts: RawNoteParts, target: string, detector: StockTagDetector): boolean {
  if (parts.symbol === target) return true;
  const legacyRefs: NoteRef[] = parts.symbol
    ? [...parts.refs, { type: "stock", symbol: parts.symbol }]
    : parts.refs;
  const tags = detector.detect(parts.title, parts.content, legacyRefs);
  return tags.some((tag) => tag.symbol === target);
}

function detectorForStock(target: string, opts: NoteStockMatchOptions): StockTagDetector {
  const known: StockTag[] = [];
  const name = typeof opts.name === "string" ? opts.name.trim() : "";
  if (name) known.push({ symbol: target, name });
  return createStockTagDetector(opts.directory ?? [], known);
}

/**
 * 笔记是否提到这只股票:优先自动股票标签（标题/正文的名称或代码、含旧 stock refs 兼容），
 * 仍兼容旧顶层 symbol 字段；传入 name 时把当前股票名称作为已知别名加入。
 */
export function noteMatchesStock(note: unknown, canonical: string, opts: NoteStockMatchOptions = {}): boolean {
  const target = normalizeMarketSymbol(canonical);
  if (!target) return false;
  const parts = rawNoteParts(note);
  if (!parts) return false;
  return matchesWithDetector(parts, target, detectorForStock(target, opts));
}

/** 关联某只股票的笔记；内部只建一次 detector，避免每条笔记重建名称索引 */
export function notesForStock(notes: readonly Note[], canonical: string, opts: NoteStockMatchOptions = {}): Note[] {
  const target = normalizeMarketSymbol(canonical);
  if (!target) return [];
  const detector = detectorForStock(target, opts);
  const out: Note[] = [];
  for (const note of notes) {
    const parts = rawNoteParts(note);
    if (!parts) continue;
    if (matchesWithDetector(parts, target, detector)) out.push(note);
  }
  return out;
}

export function tradesForStock(trades: readonly TradeRecord[], canonical: string): TradeRecord[] {
  const target = normalizeMarketSymbol(canonical);
  if (!target) return [];
  return trades.filter((t) => normalizeMarketSymbol(t?.symbol) === target);
}

/** 笔记日期:优先 review_date / date,否则用保存时间戳/创建时间的日期部分 */
export function noteDateText(note: unknown): string {
  if (!note || typeof note !== "object") return "";
  const n = note as Record<string, unknown>;
  for (const key of ["review_date", "reviewDate", "date", "trade_date"]) {
    const v = n[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const ts = n.ts;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return new Date(ts).toISOString().slice(0, 10);
  if (typeof ts === "string" && ts.trim()) {
    const v = ts.trim();
    return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : v;
  }
  const created = n.created_at;
  if (typeof created === "string" && created.trim()) return created.trim().slice(0, 10);
  return "";
}

export const fmtPrice = (v: number | null | undefined): string => (fin(v) ? v.toFixed(2) : "—");
export const fmtNum = (v: number | null | undefined): string =>
  fin(v) ? v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—";
export const fmtPct = (v: number | null | undefined): string =>
  fin(v) ? `${v > 0 ? "+" : ""}${v.toFixed(2)}%` : "—";
export const fmtPctPlain = (v: number | null | undefined): string => (fin(v) ? `${v.toFixed(2)}%` : "—");
export const fmtMultiple = (v: number | null | undefined): string => (fin(v) ? v.toFixed(2) : "—");
export const fmtMarketCapYi = (v: number | null | undefined): string => (fin(v) ? `${v.toFixed(2)} 亿` : "—");
export function fmtAmountYuan(v: number | null | undefined): string {
  if (!fin(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(2)} 万`;
  return `${v.toFixed(2)} 元`;
}
export const fmtTime = (v: string | null | undefined): string =>
  typeof v === "string" && v ? v.slice(0, 16).replace("T", " ") : "";
export const toneClass = (v: number | null | undefined): string =>
  !fin(v) || v === 0 ? "text-muted-foreground" : v > 0 ? "text-danger" : "text-success";

/** 交易列表一行里的数量/价格/金额摘要(隐私模式下全部遮成 ••••,空值仍显示「—」) */
export function tradeSummaryParts(t: TradeRecord, hide: boolean): string[] {
  const m = (v: number | null | undefined) => hideIf(hide, fmtNum(v));
  switch (t.type) {
    case "buy":
    case "sell":
      return [`数量 ${m(t.shares)} 股`, `成交价 ${m(t.price)}`, `费用 ${m(t.fee)}`];
    case "dividend":
      return [`到账金额 ${m(t.amount)}`];
    case "split":
      return [`每 1 股变 ${fmtNum(t.ratio)} 股`];
    case "opening":
      return [`数量 ${m(t.shares)} 股`, `每股成本 ${m(t.price)}`];
    default: {
      const parts: string[] = [];
      if (t.shares !== null && t.shares !== undefined) parts.push(`数量 ${m(t.shares)} 股`);
      if (t.price !== null && t.price !== undefined) parts.push(`成交价 ${m(t.price)}`);
      if (t.fee !== null && t.fee !== undefined) parts.push(`费用 ${m(t.fee)}`);
      if (t.amount !== null && t.amount !== undefined) parts.push(`金额 ${m(t.amount)}`);
      if (t.ratio !== null && t.ratio !== undefined) parts.push(`比例 ${fmtNum(t.ratio)}`);
      return parts;
    }
  }
}
