/**
 * 交易详情页的纯函数:引用这笔交易的笔记筛选、费用明细解析、数字格式。
 */
import type { Note } from "../lib/notes.ts";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** 笔记是否引用了某笔交易:refs 里 `{type:"trade", trade_id}` 或 `{type:"trade", id}`(两种键都认) */
export function noteMatchesTrade(note: unknown, tradeId: string): boolean {
  const target = str(tradeId);
  if (!target || !note || typeof note !== "object") return false;
  const n = note as Record<string, unknown>;
  if (str(n.trade_id) === target || str(n.tradeId) === target) return true;
  const refs = Array.isArray(n.refs) ? n.refs : [];
  for (const ref of refs) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) continue;
    const r = ref as Record<string, unknown>;
    const rawType = r.type ?? r.kind;
    const type = typeof rawType === "string" ? rawType.trim().toLowerCase() : "";
    if (type !== "trade") continue;
    const refId = str(r.trade_id) || str(r.id) || str(r.tradeId);
    if (refId === target) return true;
  }
  return false;
}

export function notesForTrade(notes: readonly Note[], tradeId: string): Note[] {
  return notes.filter((note) => noteMatchesTrade(note, tradeId));
}

/** 笔记日期:review_date/date/trade_date 优先,其次保存时间 */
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

export const fmtMoney = (v: number | null | undefined): string =>
  fin(v) ? v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—";
export const fmtPrice = (v: number | null | undefined): string =>
  fin(v) ? v.toLocaleString("zh-CN", { maximumFractionDigits: 3 }) : "—";
export const fmtShares = (v: number | null | undefined): string =>
  fin(v) ? v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—";
export const fmtRatio = (v: number | null | undefined): string =>
  fin(v) ? v.toLocaleString("zh-CN", { maximumFractionDigits: 4 }) : "—";

const FEE_LABELS: Record<string, string> = {
  commission: "佣金",
  regulatory: "交易规费",
  stamp: "印花税",
  transfer: "过户费",
  settlement: "结算费",
  surcharge: "附加费",
};

export interface FeeDetailRow {
  key: string;
  label: string;
  value: string;
}

export interface ParsedFeeDetail {
  /** true = JSON 对象解析成功;false = 按原文显示 */
  parsed: boolean;
  rows: FeeDetailRow[];
  raw: string;
}

/** 解析 trade.fee_detail(JSON 对象文本 / 已是对象):已知六项映射中文名,其余键原样;解析失败不抛错,留原文 */
export function parseFeeDetail(raw: unknown): ParsedFeeDetail {
  let text = "";
  let obj: unknown;
  if (typeof raw === "string") {
    text = raw.trim();
    if (!text) return { parsed: false, rows: [], raw: "" };
    try {
      obj = JSON.parse(text);
    } catch {
      return { parsed: false, rows: [], raw: text };
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw;
    try { text = JSON.stringify(raw); } catch { text = ""; }
  } else {
    return { parsed: false, rows: [], raw: "" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { parsed: false, rows: [], raw: text };
  const entries = Object.entries(obj as Record<string, unknown>);
  if (!entries.length) return { parsed: false, rows: [], raw: text };
  const rows: FeeDetailRow[] = entries.map(([key, val]) => {
    let value: string;
    if (fin(val)) value = fmtMoney(val);
    else if (typeof val === "string") value = val;
    else if (val === null || val === undefined) value = "—";
    else value = JSON.stringify(val);
    return { key, label: FEE_LABELS[key] ?? key, value };
  });
  return { parsed: true, rows, raw: text };
}
