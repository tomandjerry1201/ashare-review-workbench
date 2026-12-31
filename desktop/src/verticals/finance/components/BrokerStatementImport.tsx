/**
 * 持仓页「世纪证券交割单导入」:本机解析 → 后端预览(不写) → 勾选 → 分片导入(每片先备份、整批写入)。
 *
 * 🔴 文件只在本机浏览器里读和解析,解析结果只在本页内存里,不写浏览器存储、不写日志、不发给 AI,
 *    也不发往任何外部地址;网络请求只有本机后端的 holdingsImportPreview / holdingsImport。
 * 🔴 后端请求体上限 256KB(界面按 240KB 预留):1,167 行合并文件有 938 条记录,整批会超限,
 *    所以预览和导入都按 `chunkBrokerRecords` 的确定性分片顺序调用。
 * 🔴 隐私模式:行里的股数、价格、金额、费用和原因里的数字一律遮住;文件内容本身不展示给 AI。
 * 🔴 预览按当前勾选算「写进去后这笔会不会不参与计算」;勾选刚变、预览还没对齐时一笔都不导。
 */
import { useEffect, useRef, useState } from "react";
import { FileUp, Loader2, Table2 } from "lucide-react";

import { GlassCard } from "@/components/ui/GlassCard";
import { portfolioFromHoldingsView, type AccountSummary, type PortfolioData } from "@/lib/api";
import { backend } from "@/lib/backend";
import {
  TRADE_TYPE_LABELS, tradeDetail,
  type CostMethod, type HoldingsView, type ImportPreviewRow, type Trade, type TradeIssue, type TradeType,
} from "@/lib/holdings";
import { hideIf, maskPrivateText, MASK } from "@/lib/privacy";
import {
  parseBrokerStatementFiles,
  type BrokerSkipKind, type BrokerStatementResult, type BrokerStatementRow, type BrokerTradeRecord,
} from "@/lib/brokerStatement";
import { deriveAccountFromBrokerStatement, derivePayload, type BrokerAccountDerivation } from "@/lib/accountDerive";
import { hasFeeRates, rateToPercentText, rateToWanText } from "@/lib/accountSummary";
import { cn } from "@/lib/utils";

/** 后端请求体上限 256KB,留点余量;与 CSV 导入同一档 */
export const MAX_BODY_BYTES = 240 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 后端 holdings_view.IMPORT_MAX:单次导入最多 1000 行(分片远小于它,这里兜底) */
export const IMPORT_MAX = 1000;

export interface BrokerImportDone { imported: number; backup: string }

export interface BrokerRecordChunk {
  /** 本片第一条在输入 records 里的下标(含) */
  start: number;
  /** 结束下标(不含) */
  end: number;
  rows: BrokerTradeRecord[];
  /** 该片作为 import_preview / import 请求体时最坏情况的 JSON 字节数(含 action/selected/method 外壳) */
  bytes: number;
}

export interface BrokerChunkPreview {
  preview: ImportPreviewRow[];
  existing_issues: TradeIssue[];
  /** 这份预览是按哪一种分片勾选算的(逗号连起来的 true/false) */
  forSel: string;
}

export interface BrokerStatementPlan {
  result: BrokerStatementResult;
  /** 有 record 的行(顺序与 records 一致) */
  recordRows: BrokerStatementRow[];
  records: BrokerTradeRecord[];
  /** result.rows 每一行对应的 record 下标;null = 本地跳过/待处理/问题/重复等没有 record 的行 */
  recordOfRow: (number | null)[];
  /** record 下标所属分片 */
  chunkOfRecord: number[];
  chunks: BrokerRecordChunk[];
}

export interface BrokerImportSelection {
  /** 按分片顺序、仅含勾选且当前预览无 problem 的记录 */
  byChunk: BrokerTradeRecord[][];
  rows: BrokerTradeRecord[];
  /** 勾选且当前预览无 problem、但写进去后不参与计算的笔数 */
  skipReasonCount: number;
}

export interface BrokerChunkImportDeps {
  importChunk: (rows: Record<string, unknown>[], method: CostMethod) => Promise<{
    imported: { backup: string; imported: number; ids: string[]; skipped_duplicates?: number };
    view: HoldingsView;
  }>;
  assemble: (view: HoldingsView) => Promise<PortfolioData>;
}

export interface BrokerChunkImportOutcome {
  imported: number;
  /** 服务端按 source_ref 判重跳过的记录数 */
  skipped: number;
  backups: string[];
  /** 全部分片都写入且持仓数据组装成功 */
  complete: boolean;
  /** 所有选中的分片都已写入(即使之后组装失败) */
  allWritten: boolean;
  data: PortfolioData | null;
  /** 失败原因原文(未遮罩);没有失败为 null */
  error: string | null;
  /** 尚未写入(或结果未知)的勾选记录数 */
  remaining: number;
}

export type BrokerImportOutcomeData =
  | { kind: "done"; imported: number; backups: string[]; skipped?: number; account?: string; derived?: boolean }
  | { kind: "partial"; imported: number; backups: string[]; error: string; remaining: number }
  | { kind: "failed"; imported: number; backups: string[]; error: string; remaining: number }
  | { kind: "refresh_failed"; imported: number; backups: string[]; error: string };

const encoder = new TextEncoder();
const byteLen = (s: string) => encoder.encode(s).length;
/** 空数组时的请求体外壳字节数;按记录累加即可精确得到最坏情况的 JSON 请求体大小 */
const PREVIEW_BASE = byteLen(JSON.stringify({ action: "import_preview", rows: [], selected: [] }));
const IMPORT_BASE = byteLen(JSON.stringify({ action: "import", rows: [], method: "average" }));

/** `k` 条记录、记录 JSON 字节数之和为 `recordBytes` 时,预览/导入请求体的最坏情况字节数 */
function chunkBytes(recordBytes: number, k: number): number {
  const rowsAdd = recordBytes + (k > 1 ? k - 1 : 0);
  const selAdd = 5 * k + (k > 1 ? k - 1 : 0); // 每项按最长的 false(5 字节)算
  return Math.max(PREVIEW_BASE + rowsAdd + selAdd, IMPORT_BASE + rowsAdd);
}

/**
 * 按 JSON 请求体字节数贪心分片(确定性:同一输入/上限 ⇒ 同一分片)。
 * 单条记录自己就超过 `maxBytes` 时抛错(不截断、不丢字段);另受后端 IMPORT_MAX 行数上限约束。
 */
export function chunkBrokerRecords(
  records: readonly BrokerTradeRecord[],
  maxBytes = MAX_BODY_BYTES,
  maxRows = IMPORT_MAX,
): BrokerRecordChunk[] {
  if (!(maxBytes > 0) || !(maxRows >= 1)) throw new Error("分片上限必须大于 0");
  const chunks: BrokerRecordChunk[] = [];
  let start = 0;
  let cur: BrokerTradeRecord[] = [];
  let curBytes = 0;
  let curRecordBytes = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const recBytes = byteLen(JSON.stringify(rec));
    const single = chunkBytes(recBytes, 1);
    if (single > maxBytes) {
      throw new Error(`第 ${i + 1} 条记录序列化后需要 ${single} 字节，超过每片请求上限 ${maxBytes} 字节，无法分片导入`);
    }
    const trialBytes = chunkBytes(curRecordBytes + recBytes, cur.length + 1);
    if (cur.length > 0 && (cur.length >= maxRows || trialBytes > maxBytes)) {
      chunks.push({ start, end: i, rows: cur, bytes: curBytes });
      start = i;
      cur = [rec];
      curBytes = single;
      curRecordBytes = recBytes;
    } else {
      cur.push(rec);
      curBytes = trialBytes;
      curRecordBytes += recBytes;
    }
  }
  if (cur.length) chunks.push({ start, end: records.length, rows: cur, bytes: curBytes });
  return chunks;
}

/**
 * 分片计划给跨分片前缀预览留余量:实际每片请求体还带「已选前片摘要」,
 * 240KB 的整片再叠上前缀会顶到后端 256KB 之上。
 */
const PLAN_MAX_BYTES = Math.floor(MAX_BODY_BYTES * 0.7);

/** 解析结果 → 分片计划(只读内存结构;分片超限时抛错) */
export function buildBrokerPlan(result: BrokerStatementResult): BrokerStatementPlan {
  if (!result.ok) throw new Error(result.error ?? "交割单解析失败");
  const recordRows: BrokerStatementRow[] = [];
  const recordOfRow: (number | null)[] = [];
  for (const row of result.rows) {
    if (row.status === "importable" && row.record) {
      recordOfRow.push(recordRows.length);
      recordRows.push(row);
    } else recordOfRow.push(null);
  }
  if (recordRows.length !== result.records.length) throw new Error("交割单解析结果不一致：可导入行数与记录数对不上");
  const records = recordRows.map((r) => r.record!);
  const chunks = chunkBrokerRecords(records, PLAN_MAX_BYTES);
  const chunkOfRecord = new Array<number>(records.length).fill(-1);
  chunks.forEach((ch, ci) => { for (let i = ch.start; i < ch.end; i++) chunkOfRecord[i] = ci; });
  return { result, recordRows, records, recordOfRow, chunkOfRecord, chunks };
}

/** 把已勾选的前片记录压成紧凑前缀(只保留影响股数重放的买卖):`代码|日期|b/s|股数` */
export function brokerPriorPayload(
  records: readonly BrokerTradeRecord[],
  selected: readonly boolean[],
  beforeIndex: number,
  symbols?: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const upto = Math.min(beforeIndex, records.length);
  for (let i = 0; i < upto; i++) {
    if (!selected[i]) continue;
    const rec = records[i];
    if (!rec) continue;
    if (rec.type !== "buy" && rec.type !== "sell") continue;
    if (symbols && !symbols.has(rec.symbol.toUpperCase())) continue;
    const qty = rec.shares;
    if (qty === undefined || qty === null || !Number.isFinite(qty) || qty <= 0) continue;
    out.push(`${rec.symbol}|${rec.date}|${rec.type === "buy" ? "b" : "s"}|${qty}`);
  }
  return out;
}

/** 预览请求里的 selected 槽:单分片且默认成本法保持旧请求体;需要传成本法/前缀时走兼容对象 */
export function brokerPreviewPayload(
  selected: boolean[] | undefined,
  method: CostMethod,
  prior: readonly string[],
): boolean[] | undefined {
  if (prior.length === 0 && method === "average") return selected;
  return { selected, method, prior } as unknown as boolean[];
}

const symbolsIn = (rows: readonly BrokerTradeRecord[]): Set<string> =>
  new Set(rows.map((r) => r.symbol.toUpperCase()));

function brokerPreviewBodyBytes(
  rows: readonly PotentiallyUnknownRecord[],
  selected: boolean[] | undefined,
  method: CostMethod,
  prior: readonly string[],
): number {
  return byteLen(JSON.stringify({
    action: "import_preview", rows,
    selected: brokerPreviewPayload(selected, method, prior),
  }));
}

type PotentiallyUnknownRecord = Record<string, unknown>;

/** 前缀超过 240KB 预算时退回只按本片校验,不让整批预览被请求体上限拒掉 */
function fitPrior(
  rows: readonly PotentiallyUnknownRecord[],
  selected: boolean[] | undefined,
  method: CostMethod,
  prior: readonly string[],
): string[] {
  if (prior.length === 0) return [];
  return brokerPreviewBodyBytes(rows, selected, method, prior) <= MAX_BODY_BYTES ? [...prior] : [];
}

async function requestBrokerPreview(
  rows: PotentiallyUnknownRecord[],
  selected: boolean[] | undefined,
  method: CostMethod,
  prior: readonly string[],
  signal?: AbortSignal,
  account?: string,
): Promise<{ preview: ImportPreviewRow[]; existing_issues?: TradeIssue[] }> {
  const fitted = fitPrior(rows, selected, method, prior);
  return backend.holdingsImportPreview(rows, brokerPreviewPayload(selected, method, fitted), signal, account);
}

/** 默认勾选:后端预览没数据问题、且不和已记的一笔重复(同批重复默认勾上:同日同价分笔是常事) */
export function defaultBrokerSelection(preview: readonly ImportPreviewRow[]): boolean[] {
  return preview.map((x) => x.problem === null && x.duplicate !== "existing");
}

export function brokerChunkSignature(selected: readonly boolean[], start: number, end: number): string {
  return selected.slice(start, end).map(Boolean).join(",");
}

/**
 * 只认和**当前勾选**对得上的预览:任何一片缺预览、返回行数不对、或 forSel 对不上,都返回 null(一笔都不导)。
 * 勾选刚变、按新勾选重算的预览还没回来时,调用方据此禁用导入,避免按旧预览写入「卖出超过持有」。
 */
export function selectedBrokerRecords(
  records: readonly BrokerTradeRecord[],
  chunks: readonly BrokerRecordChunk[],
  previews: readonly (BrokerChunkPreview | null)[],
  selected: readonly boolean[],
): BrokerImportSelection | null {
  if (selected.length !== records.length) return null;
  if (chunks.length !== previews.length) return null;
  if (chunks.length === 0) return records.length === 0 ? { byChunk: [], rows: [], skipReasonCount: 0 } : null;
  const byChunk: BrokerTradeRecord[][] = [];
  const rows: BrokerTradeRecord[] = [];
  let skipReasonCount = 0;
  let cursor = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    const ch = chunks[ci]!;
    const pv = previews[ci];
    if (ch.start !== cursor || ch.end !== ch.start + ch.rows.length || ch.end > records.length) return null;
    if (ch.rows.length !== ch.end - ch.start) return null;
    if (!pv || pv.preview.length !== ch.rows.length) return null;
    if (pv.forSel !== brokerChunkSignature(selected, ch.start, ch.end)) return null;
    const chosen: BrokerTradeRecord[] = [];
    for (let j = 0; j < ch.rows.length; j++) {
      const ri = ch.start + j;
      const p = pv.preview[j];
      if (selected[ri] && p?.problem === null) {
        const rec = records[ri];
        if (!rec) return null;
        chosen.push(rec);
        rows.push(rec);
        if (p.skip_reason) skipReasonCount++;
      }
    }
    byChunk.push(chosen);
    cursor = ch.end;
  }
  if (cursor !== records.length) return null;
  return { byChunk, rows, skipReasonCount };
}

/** 合并各片预览返回的「已记流水写进去后会不会算不了」,按流水 id 去重并合并原因 */
export function mergeBrokerExistingIssues(previews: readonly (BrokerChunkPreview | null)[]): TradeIssue[] {
  const byId = new Map<string, TradeIssue>();
  for (const st of previews) {
    for (const x of st?.existing_issues ?? []) {
      const prev = byId.get(x.id);
      if (!prev) byId.set(x.id, x);
      else if (!prev.why.includes(x.why)) byId.set(x.id, { ...prev, why: `${prev.why}；${x.why}` });
    }
  }
  return [...byId.values()];
}

/**
 * 按分片顺序调用后端 import(每个分片整批写入/先备份);某片失败立即停下,不再写后面的分片。
 * 不把还没写的分片算成已导入;全部分片写入后再组装一次持仓数据(不重读台账)。
 */
export async function runBrokerChunkImport(
  chunks: readonly BrokerRecordChunk[],
  byChunk: readonly BrokerTradeRecord[][],
  method: CostMethod,
  deps: BrokerChunkImportDeps,
): Promise<BrokerChunkImportOutcome> {
  const backups: string[] = [];
  let imported = 0;
  let skipped = 0;
  let lastView: HoldingsView | null = null;
  let failedAt = -1;
  let error: string | null = null;
  for (let ci = 0; ci < chunks.length; ci++) {
    const rows = byChunk[ci] ?? [];
    if (!rows.length) continue;
    try {
      const r = await deps.importChunk(rows.map((x) => ({ ...x } as unknown as Record<string, unknown>)), method);
      if (r.imported.backup) backups.push(r.imported.backup);
      imported += r.imported.imported;
      skipped += r.imported.skipped_duplicates ?? 0;
      lastView = r.view;
    } catch (e) {
      failedAt = ci;
      error = e instanceof Error && e.message ? e.message : String(e);
      break;
    }
  }
  const remaining = failedAt >= 0
    ? byChunk.reduce((n, rows, i) => n + (i >= failedAt ? rows.length : 0), 0)
    : 0;
  if (failedAt >= 0) {
    return { imported, skipped, backups, complete: false, allWritten: false, data: null, error: error ?? "导入失败，请重试", remaining };
  }
  if (!lastView) {
    return { imported: 0, skipped: 0, backups: [], complete: false, allWritten: false, data: null, error: "没有要导入的流水", remaining: 0 };
  }
  try {
    const data = await deps.assemble(lastView);
    return { imported, skipped, backups, complete: true, allWritten: true, data, error: null, remaining: 0 };
  } catch (e) {
    return {
      imported, skipped, backups, complete: false, allWritten: true, data: null,
      error: e instanceof Error && e.message ? e.message : String(e), remaining: 0,
    };
  }
}

/** 分片导入 + 结果归类 + 成功时回调 onDone(onDone 只在所有分片写入且持仓数据组装成功时调用一次) */
export async function performBrokerImport(
  chunks: readonly BrokerRecordChunk[],
  byChunk: readonly BrokerTradeRecord[][],
  method: CostMethod,
  deps: BrokerChunkImportDeps,
  onDone?: (data: PortfolioData, r: BrokerImportDone) => void,
): Promise<BrokerImportOutcomeData> {
  let res: BrokerChunkImportOutcome;
  try {
    res = await runBrokerChunkImport(chunks, byChunk, method, deps);
  } catch (e) {
    res = {
      imported: 0, skipped: 0, backups: [], complete: false, allWritten: false, data: null,
      error: e instanceof Error && e.message ? e.message : String(e), remaining: byChunk.reduce((n, rows) => n + rows.length, 0),
    };
  }
  if (res.complete && res.data) {
    try {
      onDone?.(res.data, { imported: res.imported, backup: res.backups.join("；") });
    } catch (e) {
      return { kind: "refresh_failed", imported: res.imported, backups: res.backups, error: e instanceof Error && e.message ? e.message : String(e) };
    }
    return { kind: "done", imported: res.imported, backups: res.backups, ...(res.skipped > 0 ? { skipped: res.skipped } : {}) };
  }
  if (res.allWritten) return { kind: "refresh_failed", imported: res.imported, backups: res.backups, error: res.error ?? "刷新持仓数据失败" };
  if (res.imported > 0) return { kind: "partial", imported: res.imported, backups: res.backups, error: res.error ?? "导入失败，请重试", remaining: res.remaining };
  return { kind: "failed", imported: 0, backups: res.backups, error: res.error ?? "导入失败，请重试", remaining: res.remaining };
}

/* ------------------------------------------------------------------ */
/* 展示                                                                */
/* ------------------------------------------------------------------ */

const SKIP_LABELS: Record<BrokerSkipKind, string> = {
  repo: "回购", transfer: "银证转账", interest: "利息", designated: "指定交易",
};
const SKIP_ORDER: readonly BrokerSkipKind[] = ["repo", "transfer", "interest", "designated"];

function skipBreakdown(rows: readonly BrokerStatementRow[]): [BrokerSkipKind, number][] {
  const counts = new Map<BrokerSkipKind, number>();
  for (const r of rows) {
    if (r.status === "skipped" && r.skip_kind) counts.set(r.skip_kind, (counts.get(r.skip_kind) ?? 0) + 1);
  }
  return SKIP_ORDER.flatMap((k) => {
    const n = counts.get(k) ?? 0;
    return n > 0 ? [[k, n] as [BrokerSkipKind, number]] : [];
  });
}

const detailOf = (r: BrokerTradeRecord): string => tradeDetail({
  type: r.type, shares: r.shares ?? null, price: r.price ?? null, fee: r.fee ?? null, amount: r.amount ?? null, ratio: null,
} as Trade);

type Tone = "bad" | "warn" | "ok" | "muted";
const TONE_CLASS: Record<Tone, string> = {
  bad: "text-destructive", warn: "text-warning", ok: "text-muted-foreground", muted: "text-muted-foreground",
};

const showText = (hide: boolean, text: string) => (hide ? maskPrivateText(text) : text);
/** 数据问题原因里常夹着成交金额/费用/价格/数量;隐私模式下整段数字都遮掉(包括差值、日期原文等) */
const showProblemText = (hide: boolean, text: string) =>
  (hide ? maskPrivateText(text).replace(/-?\d[\d,]*(?:\.\d+)?/g, MASK) : text);

function localRowStatus(row: BrokerStatementRow, hide: boolean): { text: string; tone: Tone } {
  const reason = row.reason ?? "";
  const skip = row.skip_reason ?? row.reason ?? "";
  switch (row.status) {
    case "skipped": return { text: `跳过：${showText(hide, skip)}`, tone: "warn" };
    case "pending": return { text: `待处理：${showText(hide, reason)}`, tone: "warn" };
    case "unknown": return { text: `未知业务：${showText(hide, reason)}`, tone: "bad" };
    case "problem": return { text: `数据问题：${showProblemText(hide, reason)}`, tone: "bad" };
    case "duplicate": return {
      text: `重复：${showText(hide, reason)}${row.skip_reason ? `；业务规则跳过：${showText(hide, row.skip_reason)}` : ""}`,
      tone: "warn",
    };
    case "merged": return { text: `已并入红利入账：${showText(hide, reason)}`, tone: "ok" };
    default: return { text: "", tone: "muted" };
  }
}

export interface BrokerStatementPreviewViewProps {
  plan: BrokerStatementPlan;
  previews: readonly (BrokerChunkPreview | null)[];
  selected: readonly boolean[];
  hide?: boolean;
  busy?: boolean;
  previewing?: boolean;
  onToggle?: (recordIndex: number) => void;
}

/** 交割单解析摘要 + 全部业务行(含本地跳过/待处理/问题 + 后端预览状态) + 已记流水影响提示 */
export function BrokerStatementPreviewView({
  plan, previews, selected, hide = false, busy = false, previewing = false, onToggle,
}: BrokerStatementPreviewViewProps) {
  const s = plan.result.summary;
  const skips = skipBreakdown(plan.result.rows);
  const existingIssues = mergeBrokerExistingIssues(previews);

  const statusOf = (row: BrokerStatementRow, ri: number | null): { text: string; tone: Tone } => {
    if (ri === null) return localRowStatus(row, hide);
    const ci = plan.chunkOfRecord[ri] ?? -1;
    const ch = ci >= 0 ? plan.chunks[ci] : undefined;
    const pv = ch && ci >= 0 ? previews[ci]?.preview[ri - ch.start] : undefined;
    if (!pv) return { text: previewing ? "正在预览…" : "还没有预览结果", tone: "muted" };
    if (pv.problem) return { text: `数据问题：${showProblemText(hide, pv.problem)}`, tone: "bad" };
    if (pv.duplicate === "existing") return { text: "和已记的一笔完全一样，默认不导入（确实是另一笔就勾上）", tone: "warn" };
    if (selected[ri] && pv.skip_reason) return { text: `写进去后这笔不参与计算：${showText(hide, pv.skip_reason)}`, tone: "warn" };
    if (pv.duplicate === "table") {
      const globalDup = (ch?.start ?? 0) + (pv.duplicate_of ?? 0);
      const line = plan.recordRows[globalDup]?.line ?? "?";
      return { text: `和第 ${line} 行一样（是两笔就都勾上）`, tone: "warn" };
    }
    return { text: selected[ri] ? "可以导入" : "不导入", tone: selected[ri] ? "ok" : "muted" };
  };

  const typeOf = (row: BrokerStatementRow, rec: BrokerTradeRecord | undefined): string => {
    if (!rec) return row.business || "—";
    const label = TRADE_TYPE_LABELS[rec.type as TradeType] ?? rec.type;
    const standard = row.business === "证券买入" || row.business === "证券卖出" || row.business === "红利入账";
    return standard || !row.business ? label : `${label}（${row.business}）`;
  };

  return (
    <div className="mt-3 space-y-3">
      <p className="text-xs leading-5 text-muted-foreground">
        共 <b className="text-foreground">{s.total}</b> 行业务行（{plan.result.files.length} 份文件）：
        可导入 <b className="text-foreground">{s.importable}</b> 行，
        重复 {s.duplicate} 行（跨文件同指纹），
        跳过 {s.skipped} 行{skips.length > 0 ? `（${skips.map(([k, n]) => `${SKIP_LABELS[k]} ${n}`).join("、")}）` : ""}，
        待处理 {s.pending} 行，未知业务 {s.unknown} 行，
        数据问题 {s.problem} 行（费用与清算金额不符 {s.fee_mismatch} 行），
        合并红利扣税 {s.merged} 行（涉及红利入账 {s.dividend_merged} 笔）。
      </p>
      {s.invalid > 0 && (
        <p className="text-xs text-warning">有 {s.invalid} 行未知业务或数据问题，未进入交易流水也不参与持仓重放；原因见下表。</p>
      )}
      <div className="max-h-96 overflow-auto rounded-lg border border-border/50">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-background/95 text-muted-foreground">
            <tr className="text-left">
              <th className="w-8 px-2 py-1.5"><span className="sr-only">导入</span></th>
              <th className="px-2 py-1.5 font-normal">行</th>
              <th className="px-2 py-1.5 font-normal">日期</th>
              <th className="px-2 py-1.5 font-normal">业务 / 类型</th>
              <th className="px-2 py-1.5 font-normal">代码 / 名称</th>
              <th className="px-2 py-1.5 font-normal">数字</th>
              <th className="px-2 py-1.5 font-normal">检查结果</th>
            </tr>
          </thead>
          <tbody>
            {plan.result.rows.map((row, pos) => {
              const ri = plan.recordOfRow[pos] ?? null;
              const rec = ri !== null ? plan.records[ri] : undefined;
              const ci = ri !== null ? plan.chunkOfRecord[ri] ?? -1 : -1;
              const ch = ci >= 0 ? plan.chunks[ci] : undefined;
              const pv = ri !== null && ch ? previews[ci]?.preview[ri - ch.start] : undefined;
              const canToggle = ri !== null && pv !== undefined && pv.problem === null;
              const st = statusOf(row, ri);
              return (
                <tr key={row.index} className="border-t border-border/30 align-top">
                  <td className="px-2 py-1.5">
                    {canToggle && ri !== null && (
                      <input type="checkbox" checked={!!selected[ri]} disabled={busy}
                        onChange={() => onToggle?.(ri)} aria-label={`导入第 ${row.line} 行`} />
                    )}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-muted-foreground">{row.line}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono">{rec?.date ?? (row.date || "—")}</td>
                  <td className="whitespace-nowrap px-2 py-1.5">{typeOf(row, rec)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5">
                    {row.symbol && <span className="font-mono">{row.symbol}</span>}
                    {row.name && <span className={cn("text-muted-foreground", row.symbol && "ml-1")}>{row.name}</span>}
                    {!row.symbol && !row.name && "—"}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono">{rec ? hideIf(hide, detailOf(rec)) : "—"}</td>
                  <td className={cn("px-2 py-1.5", TONE_CLASS[st.tone])}>{st.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {existingIssues.length > 0 && (
        <div role="alert" className="rounded-lg border border-warning/30 bg-warning/5 p-2.5 text-xs text-warning">
          <p>按现在的勾选写进去以后，已记的 {existingIssues.length} 笔会不参与计算（现在是能算的）：</p>
          <ul className="mt-1 list-disc pl-5">
            {existingIssues.slice(0, 10).map((x) => (
              <li key={x.id}><span className="font-mono">{x.date}</span> {TRADE_TYPE_LABELS[x.type as TradeType] ?? x.type} <span className="font-mono">{x.symbol}</span>：{showText(hide, x.why)}</li>
            ))}
          </ul>
          {existingIssues.length > 10 && <p>另有 {existingIssues.length - 10} 笔。</p>}
          <p className="mt-1">多半是交割单里有和已记的重复、或日期对不上的流水，核对后再导入。</p>
        </div>
      )}
    </div>
  );
}

export function BrokerErrorAlert({ error, hide = false, onRetry }: { error: string; hide?: boolean; onRetry?: () => void }) {
  return (
    <div role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
      <p>{showText(hide, error)}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}
          className="mt-1.5 rounded-lg border border-border px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground">
          重新预览
        </button>
      )}
    </div>
  );
}

export function BrokerImportOutcomeView({ outcome, hide = false }: { outcome: BrokerImportOutcomeData; hide?: boolean }) {
  const show = (t: string) => showText(hide, t);
  const backupText = outcome.backups.join("；");
  if (outcome.kind === "done") {
    if (outcome.imported === 0 && outcome.skipped) {
      return (
        <div role="status" className="mt-3 rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs text-muted-foreground">
          <p>没有新增流水：{outcome.skipped} 笔已按来源指纹跳过（和台账里已有的重复），台账没有改动。</p>
        </div>
      );
    }
    return (
      <div role="status" className="mt-3 rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs text-muted-foreground">
        <p>已从世纪证券交割单导入 {outcome.imported} 笔流水，持仓、收益率和交易日志会按新流水重算。{outcome.skipped ? `（另跳过 ${outcome.skipped} 笔已存在的重复记录）` : ""}</p>
        {(outcome.account || outcome.derived) && (
          <p className="mt-1">
            {outcome.account ? `导入到账号「${outcome.account}」。` : ""}
            {outcome.derived ? "交割单推导的现金基准 / 费率已补进账号（只补未设置的项，不覆盖已有设置）。" : ""}
          </p>
        )}
        {outcome.backups.length > 0 && (
          <p className="mt-1">导入前的数据已在本机数据库留备份（备份标识：<span className="font-mono">{backupText}</span>），需要回退时可按该备份标识从数据库导出恢复。</p>
        )}
      </div>
    );
  }
  if (outcome.kind === "refresh_failed") {
    return (
      <div role="alert" className="mt-3 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs text-warning">
        <p>已导入 {outcome.imported} 笔（备份标识：<span className="font-mono">{backupText}</span>），但刷新持仓数据失败：{show(outcome.error)}。请点页面上方「刷新」查看，不要再重新导入一次。</p>
      </div>
    );
  }
  if (outcome.kind === "partial") {
    return (
      <div role="alert" className="mt-3 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs text-warning">
        <p>已确认导入 {outcome.imported} 笔{backupText ? `（备份标识：${backupText}）` : ""}；后续分片没有继续写入：{show(outcome.error)}。正在重新预览：已写入的行会标为重复并取消勾选，核对后再继续。</p>
      </div>
    );
  }
  return (
    <div role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
      <p>这次没有写入任何流水：{show(outcome.error)}。</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

export const DEFAULT_IMPORT_ACCOUNT = "世纪证券";

export interface BrokerDerivationSummaryProps {
  derivation: BrokerAccountDerivation;
  hide?: boolean;
  /** 目标账号的现有设置(用于说明不会覆盖);没有传则只显示推导值 */
  existing?: AccountSummary | null;
  useDerive?: boolean;
  onToggle?: (next: boolean) => void;
}

/** 交割单推导摘要(现金基准 + 费率 + 可导入笔数 + 是否补进账号);隐私模式下金额遮住、百分比照常显示 */
export function BrokerDerivationSummary({ derivation, hide = false, existing, useDerive = true, onToggle }: BrokerDerivationSummaryProps) {
  const d = derivation;
  const rates = d.fee_rates;
  const hasAny = !!d.cash_anchor || hasFeeRates(rates);
  const existingAnchor = !!existing?.cash_anchor;
  const existingRates = hasFeeRates(existing?.fee_rates);
  const amount = (v: number) => hideIf(hide, v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }));
  const rateText = (label: string, rate: number | null, wan = false) => {
    if (rate === null) return `${label}：未推导`;
    return `${label}：${rateToPercentText(rate)}%${wan && rate > 0 ? `（${rateToWanText(rate)}）` : ""}`;
  };
  return (
    <div className="mt-3 rounded-lg border border-border/60 bg-black/10 p-3 text-xs">
      <p className="font-medium">交割单推导的账号设置</p>
      <p className="mt-1 text-muted-foreground">
        {d.cash_anchor
          ? <>现金基准：余额 <b className="font-mono">¥{amount(d.cash_anchor.amount)}</b>（截至 {d.cash_anchor.date}）</>
          : "现金基准：交割单里没有可用的剩余金额，未推导"}
      </p>
      <p className="mt-1 text-muted-foreground">
        费率：{rateText("佣金", rates.commission_rate, true)} · {rates.commission_min === null ? "最低佣金：未推导" : `最低佣金：¥${amount(rates.commission_min)}`} · {rateText("印花税", rates.stamp_tax_rate)} · {rateText("过户费", rates.transfer_fee_rate)} · {rateText("规费", rates.regulatory_rate)}
      </p>
      <p className="mt-1 text-muted-foreground">可导入交易 {d.trade_count} 笔{d.last_trade_date ? `（最后一笔 ${d.last_trade_date}）` : ""}。</p>
      {(existingAnchor || existingRates) && (
        <p className="mt-1 text-warning">
          目标账号已有{existingAnchor ? "现金基准" : ""}{existingAnchor && existingRates ? "和" : ""}{existingRates ? "费率" : ""}设置：导入时只补未设置的项，不覆盖已有设置。
        </p>
      )}
      {hasAny ? (
        <label className="mt-2 flex items-start gap-2 text-muted-foreground">
          <input type="checkbox" checked={useDerive} onChange={(e) => onToggle?.(e.target.checked)} aria-label="导入后把推导值补进账号" className="mt-0.5" />
          <span>导入后把推导值补进账号（仅补未设置的初始资金 / 费率 / 现金基准，不覆盖已有设置）</span>
        </label>
      ) : (
        <p className="mt-2 text-muted-foreground">这份交割单没有推导出现金基准或费率，不会补这些设置。</p>
      )}
    </div>
  );
}

const msg = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const baseName = (name: string) => name.split(/[\\/]/).pop()?.trim() || "交割单";
const asPayload = (rows: readonly BrokerTradeRecord[]): Record<string, unknown>[] =>
  rows.map((r) => ({ ...r } as unknown as Record<string, unknown>));

/** 本机解析所选文件(按选择顺序合并)并生成分片计划;解析/分片失败返回可读原因,不返回半截计划 */
export function brokerPlanFromFiles(
  inputs: readonly { name: string; data: Uint8Array }[],
): { plan: BrokerStatementPlan } | { error: string } {
  const r = parseBrokerStatementFiles(inputs);
  if (!r.ok) return { error: r.error ?? "交割单解析失败" };
  try {
    return { plan: buildBrokerPlan(r) };
  } catch (e) {
    return { error: msg(e, "交割单记录分片失败") };
  }
}

export interface BrokerStatementImportProps {
  method: CostMethod;
  hide: boolean;
  onDone: (data: PortfolioData, r: BrokerImportDone) => void;
  /** 固定导入到某个账号(如页面选中了单账号);不传则由组件内选择,默认「世纪证券」 */
  account?: string;
  /** 已有账号名(全部账户视图下给选择框用) */
  accounts?: readonly string[];
  /** 已有账号数据(用于说明已有现金基准 / 费率不会被覆盖) */
  accountDetails?: readonly AccountSummary[];
  onAccountChange?: (name: string) => void;
}

export function BrokerStatementImport({ method, hide, onDone, account, accounts, accountDetails, onAccountChange }: BrokerStatementImportProps) {
  const [plan, setPlan] = useState<BrokerStatementPlan | null>(null);
  const [selected, setSelected] = useState<boolean[]>([]);
  const [previews, setPreviews] = useState<(BrokerChunkPreview | null)[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<BrokerImportOutcomeData | null>(null);
  const [derivation, setDerivation] = useState<BrokerAccountDerivation | null>(null);
  const [useDerive, setUseDerive] = useState(true);
  const [pickedAccount, setPickedAccount] = useState(DEFAULT_IMPORT_ACCOUNT);
  const fixedAccount = account !== undefined && account.trim() !== "";
  const target = fixedAccount ? account!.trim() : (pickedAccount.trim() || DEFAULT_IMPORT_ACCOUNT);
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetDetail = (accountDetails ?? []).find((a) => a.name === target) ?? null;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);
  const busyRef = useRef(false);
  const planRef = useRef<BrokerStatementPlan | null>(null);
  const selectedRef = useRef<boolean[]>([]);
  const previewsRef = useRef<(BrokerChunkPreview | null)[]>([]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      ctl.current?.abort();
      ctl.current = null;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, []);

  const setPlanBoth = (p: BrokerStatementPlan | null) => { planRef.current = p; setPlan(p); };
  const setSelectedBoth = (s: boolean[]) => { selectedRef.current = s; setSelected(s); };
  const setPreviewsBoth = (p: (BrokerChunkPreview | null)[]) => { previewsRef.current = p; setPreviews(p); };
  const putChunkPreview = (ci: number, st: BrokerChunkPreview) => {
    const next = previewsRef.current.slice();
    next[ci] = st;
    previewsRef.current = next;
    setPreviews(next);
  };
  const abortWork = () => {
    ctl.current?.abort();
    ctl.current = null;
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    seq.current += 1;
  };
  const resetPlan = () => {
    abortWork();
    setPlanBoth(null);
    setSelectedBoth([]);
    setPreviewsBoth([]);
    setPreviewing(false);
    setError("");
    setDerivation(null);
  };

  /** 解析后首次预览:每片不传 selected,由后端按默认勾选(problem 为空且非 existing)算 skip_reason;后续片带上前面片已选前缀 */
  const runInitialPreview = async (p: BrokerStatementPlan) => {
    abortWork();
    const mine = seq.current;
    const c = new AbortController();
    ctl.current = c;
    setPreviewsBoth(Array(p.chunks.length).fill(null));
    setSelectedBoth(p.records.map(() => false));
    setPreviewing(p.chunks.length > 0);
    setError("");
    if (!p.chunks.length) return;
    const defaults: boolean[] = [];
    try {
      for (let ci = 0; ci < p.chunks.length; ci++) {
        const ch = p.chunks[ci]!;
        const prior = brokerPriorPayload(p.records, defaults, ch.start, symbolsIn(ch.rows));
        const r = await requestBrokerPreview(asPayload(ch.rows), undefined, method, prior, c.signal, targetRef.current);
        if (!alive.current || c.signal.aborted || mine !== seq.current) return;
        if (r.preview.length !== ch.rows.length) throw new Error(`第 ${ci + 1} 片预览返回 ${r.preview.length} 行，与记录数 ${ch.rows.length} 对不上`);
        const def = defaultBrokerSelection(r.preview);
        defaults.push(...def);
        putChunkPreview(ci, { preview: r.preview, existing_issues: r.existing_issues ?? [], forSel: def.join(",") });
      }
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      if (defaults.length !== p.records.length) throw new Error("预览行数与交割单记录数对不上");
      setSelectedBoth(defaults);
      setPreviewing(false);
    } catch (e) {
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      setPreviewing(false);
      setError(msg(e, "预览失败，请重试"));
    }
  };

  /** 勾选变了以后,从最早受影响的分片起顺序重算(后面分片要带上新的已选前缀),前面没变的分片沿用预览 */
  const runChunkPreview = async (p: BrokerStatementPlan, sel: boolean[], fromChunk: number) => {
    abortWork();
    const mine = seq.current;
    const c = new AbortController();
    ctl.current = c;
    // 受影响分片及后面的分片先清空预览,避免界面拿旧前缀下的 skip_reason 误报
    const cleared = previewsRef.current.slice(0, fromChunk);
    while (cleared.length < p.chunks.length) cleared.push(null);
    previewsRef.current = cleared;
    setPreviews(cleared);
    setPreviewing(true);
    setError("");
    try {
      for (let ci = fromChunk; ci < p.chunks.length; ci++) {
        const ch = p.chunks[ci]!;
        const chunkSel = sel.slice(ch.start, ch.end);
        const prior = brokerPriorPayload(p.records, sel, ch.start, symbolsIn(ch.rows));
        const r = await requestBrokerPreview(asPayload(ch.rows), chunkSel, method, prior, c.signal, targetRef.current);
        if (!alive.current || c.signal.aborted || mine !== seq.current) return;
        if (r.preview.length !== ch.rows.length) throw new Error(`第 ${ci + 1} 片预览返回 ${r.preview.length} 行，与记录数 ${ch.rows.length} 对不上`);
        putChunkPreview(ci, { preview: r.preview, existing_issues: r.existing_issues ?? [], forSel: chunkSel.map(Boolean).join(",") });
      }
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      setPreviewing(false);
    } catch (e) {
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      setPreviewing(false);
      setError(msg(e, "预览失败，请重试"));
    }
  };

  const lastTarget = useRef(target);
  useEffect(() => {
    if (lastTarget.current === target) return;
    lastTarget.current = target;
    targetRef.current = target;
    if (planRef.current && !busyRef.current) void runInitialPreview(planRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);
  // 告诉页面当前选中的导入目标(导入成功后页面可切到该账号)
  useEffect(() => {
    onAccountChange?.(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const changeTarget = (next: string) => {
    setPickedAccount(next);
    targetRef.current = next;
    onAccountChange?.(next);
  };

  const scheduleSelectionPreview = (next: boolean[]) => {
    const p = planRef.current;
    if (!p) return;
    abortWork();
    setPreviewing(true);
    setError("");
    timer.current = setTimeout(() => {
      timer.current = null;
      if (!alive.current) return;
      let staleFrom = -1;
      for (let ci = 0; ci < p.chunks.length; ci++) {
        const ch = p.chunks[ci]!;
        const sig = brokerChunkSignature(next, ch.start, ch.end);
        if (!previewsRef.current[ci] || previewsRef.current[ci]!.forSel !== sig) { staleFrom = ci; break; }
      }
      if (staleFrom < 0) { setPreviewing(false); return; }
      void runChunkPreview(p, next, staleFrom);
    }, 250);
  };

  const toggle = (ri: number) => {
    if (busyRef.current) return;
    const next = selectedRef.current.slice();
    if (ri < 0 || ri >= next.length) return;
    next[ri] = !next[ri];
    setSelectedBoth(next);
    scheduleSelectionPreview(next);
  };

  const pickFiles = async (files: File[]) => {
    if (!files.length || busyRef.current) return;
    resetPlan();
    setOutcome(null);
    const tooBig = files.find((f) => f.size > MAX_FILE_BYTES);
    if (tooBig) {
      setError(`文件「${baseName(tooBig.name)}」超过 2MB：请分成几份导入`);
      return;
    }
    try {
      const inputs = await Promise.all(files.map(async (f) => ({
        name: baseName(f.name),
        data: new Uint8Array(await f.arrayBuffer()),
      })));
      if (!alive.current) return;
      const parsedPlan = brokerPlanFromFiles(inputs);
      if ("error" in parsedPlan) {
        setError(parsedPlan.error);
        return;
      }
      setPlanBoth(parsedPlan.plan);
      setDerivation(deriveAccountFromBrokerStatement(parsedPlan.plan.result));
      setUseDerive(true);
      void runInitialPreview(parsedPlan.plan);
    } catch (e) {
      if (!alive.current) return;
      setError(msg(e, "读取交割单文件失败，请重试"));
    }
  };

  const selection = plan ? selectedBrokerRecords(plan.records, plan.chunks, previews, selected) : null;
  const chosenCount = selection?.rows.length ?? 0;
  const chosenSkipped = selection?.skipReasonCount ?? 0;
  const canImport = !!plan && !busy && !previewing && !!selection && chosenCount > 0;
  const needsPreviewRetry = !!plan && plan.chunks.length > 0 && !previewing && !busy && selection === null;

  const startImport = async () => {
    const p = planRef.current;
    if (!p || busyRef.current || previewing) return;
    const sel = selectedBrokerRecords(p.records, p.chunks, previewsRef.current, selectedRef.current);
    if (!sel || !sel.rows.length) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setOutcome(null);
    abortWork();
    try {
      const targetAccount = targetRef.current;
      const derive = useDerive && derivation ? derivePayload(derivation) : undefined;
      const derivedSettings = useDerive && !!derivation && (!!derivation.cash_anchor || hasFeeRates(derivation.fee_rates));
      const opts = { account: targetAccount, ...(derive ? { derive } : {}) };
      const result = await performBrokerImport(
        p.chunks, sel.byChunk, method,
        { importChunk: (rows, m) => backend.holdingsImport(rows, m, opts), assemble: portfolioFromHoldingsView },
        onDone,
      );
      if (!alive.current) return;
      const enriched: BrokerImportOutcomeData = result.kind === "done"
        ? { ...result, account: targetAccount, ...(derivedSettings ? { derived: true } : {}) }
        : result;
      setOutcome(enriched);
      if (result.kind === "done" || result.kind === "refresh_failed") {
        resetPlan();
      } else if (result.imported > 0) {
        // 已写入部分分片:重新预览一次,让已写进去的行标成「和已记的一样」并默认取消勾选,避免重复写
        await runInitialPreview(p);
      }
    } catch (e) {
      if (alive.current) setOutcome({ kind: "failed", imported: 0, backups: [], error: msg(e, "导入失败，请重试"), remaining: sel.rows.length });
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <GlassCard className="mb-4">
      <div className="flex flex-wrap items-center gap-2">
        <Table2 className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-semibold">世纪证券交割单导入</h3>
        <span className="text-xs text-muted-foreground">在本机解析，不发给 AI；写进去之前先在本机数据库留备份</span>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        支持世纪证券 .xls（GB18030 制表符）/ .txt / .tsv，可多选，单份不超过 2MB；费用与清算金额不符的行会拦下；银证转账、回购、利息、指定交易不进入交易流水。
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">导入到账号</span>
        {fixedAccount ? (
          <span className="font-medium" aria-label="导入到账号">{account}</span>
        ) : (
          <select aria-label="导入到账号" value={target} onChange={(e) => changeTarget(e.target.value)} disabled={busy}
            className="rounded-lg border border-border bg-black/20 px-2 py-1 text-xs outline-none focus:border-primary/50">
            {[...new Set([...(accounts ?? []), DEFAULT_IMPORT_ACCOUNT, target])].map((n) => (
              <option key={n} value={n}>
                {n === DEFAULT_IMPORT_ACCOUNT && !(accounts ?? []).includes(DEFAULT_IMPORT_ACCOUNT) ? `新建账号：${n}` : n}
              </option>
            ))}
          </select>
        )}
        {!fixedAccount && <span className="text-muted-foreground">交割单行内账号会统一归到这个账号</span>}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50">
          <FileUp className="h-3.5 w-3.5" />选择交割单文件（可多选）
        </button>
        <input ref={fileRef} type="file" accept=".xls,.txt,.tsv,text/plain,application/vnd.ms-excel" multiple
          className="hidden" aria-label="选择世纪证券交割单文件"
          onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void pickFiles(files); }} />
      </div>
      {error && (
        <BrokerErrorAlert error={error} hide={hide}
          onRetry={needsPreviewRetry ? () => { if (planRef.current) void runInitialPreview(planRef.current); } : undefined} />
      )}
      {outcome && <BrokerImportOutcomeView outcome={outcome} hide={hide} />}
      {plan && derivation && (
        <BrokerDerivationSummary derivation={derivation} hide={hide} existing={targetDetail} useDerive={useDerive} onToggle={setUseDerive} />
      )}
      {plan && (
        <BrokerStatementPreviewView
          plan={plan} previews={previews} selected={selected} hide={hide}
          busy={busy} previewing={previewing} onToggle={toggle} />
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void startImport()} disabled={!canImport}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-4 py-2 text-sm font-medium text-primary shadow-glow hover:bg-primary/25 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}导入勾选的 {chosenCount} 笔
        </button>
        <span className="text-[11px] text-muted-foreground">
          {!plan
            ? "先选择交割单文件。"
            : previewing
              ? "正在按新的勾选重新核对，核对完才能导入。"
              : "导入前自动备份，每片全部成功或全部不写。"}
          {plan && !previewing && chosenSkipped > 0 && `有 ${chosenSkipped} 笔写进去后不参与计算（原因见上），确认无误再导入。`}
          {plan && plan.chunks.length > 1 && ` 共 ${plan.records.length} 笔可导入记录，分 ${plan.chunks.length} 片预览/导入；跨分片按前面已勾选记录累计校验。`}
        </span>
      </div>
    </GlassCard>
  );
}
