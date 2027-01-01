/**
 * 台账「交易流水」(trade)的只读缓存与纯展示小工具。
 *
 * 🔴 个人交易数据不进 AI、不进页面上下文:这一层只给个股详情 / 交易详情页面用。
 * 🔴 读失败不缓存成空数组:抛给调用方,由页面显示明确错误并可重试。
 * 🔴 原始台账记录可能缺字段或被写坏:逐字段清洗,无法解析的条目直接跳过,不抛整页错误。
 */
import { backend } from "./backend.ts";
import { readCostMethod, tradeRecord, type TradeForm } from "./holdings.ts";
import { normalizeMarketSymbol } from "./marketSymbol.ts";

export interface TradeRecord {
  id: string;
  symbol: string;
  name?: string;
  account?: string;
  broker?: string;
  source_ref?: string;
  fee_detail?: string;
  type: string;
  date: string;
  shares?: number | null;
  price?: number | null;
  fee?: number | null;
  amount?: number | null;
  ratio?: number | null;
  note?: string;
  migrated_from?: string;
  created_at?: string;
  updated_at?: string;
}

export type TradeSourceKind = "broker" | "manual";

type SourceFields = Pick<TradeRecord, "broker" | "source_ref">;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const numOrNull = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/** 有券商名或来源指纹 ⇒ 交割单导入;否则是用户自行上传 / 手工记录 */
export function tradeSourceKind(t: SourceFields): TradeSourceKind {
  return str(t?.broker) || str(t?.source_ref) ? "broker" : "manual";
}

/** 长标签:券商名优先(`世纪证券 交割单`),其次 `交割单导入`,否则 `自行上传/记录` */
export function tradeSourceLabel(t: SourceFields): string {
  const broker = str(t?.broker);
  if (broker) return `${broker} 交割单`;
  if (str(t?.source_ref)) return "交割单导入";
  return "自行上传/记录";
}

/** 短徽标:交割单 / 自行上传 */
export function tradeSourceShort(t: SourceFields): string {
  return tradeSourceKind(t) === "broker" ? "交割单" : "自行上传";
}

const TYPE_LABELS: Record<string, string> = {
  buy: "买入",
  sell: "卖出",
  dividend: "现金分红",
  split: "送转/拆股",
  opening: "期初持仓",
};

/** 类型中文名;不认识的类型原样返回,不猜成买入 */
export function tradeTypeLabel(type: string): string {
  const raw = typeof type === "string" ? type : String(type ?? "");
  return TYPE_LABELS[raw.trim()] ?? raw;
}

/** 笔记引用/列表用的简短标识:日期 类型 名称(不含任何金额) */
export function tradeRefLabel(t: TradeRecord): string {
  const date = str(t?.date);
  const label = tradeTypeLabel(t?.type ?? "");
  const name = str(t?.name) || str(t?.symbol);
  return `${date} ${label} ${name}`.trim();
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (s: string): boolean => {
  if (!DAY.test(s)) return false;
  const ts = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === s;
};

const toRecord = (item: unknown): TradeRecord | null => {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const r = item as Record<string, unknown>;
  const id = str(r.id);
  if (!id) return null;
  const symbol = normalizeMarketSymbol(r.symbol);
  if (!symbol) return null;
  const type = str(r.type);
  if (!type) return null;
  const date = str(r.date);
  if (!isRealDay(date)) return null;

  const rec: TradeRecord = {
    id, symbol, type, date,
    shares: numOrNull(r.shares),
    price: numOrNull(r.price),
    fee: numOrNull(r.fee),
    amount: numOrNull(r.amount),
    ratio: numOrNull(r.ratio),
  };
  const name = str(r.name);
  if (name) rec.name = name;
  const account = str(r.account);
  if (account) rec.account = account;
  const broker = str(r.broker);
  if (broker) rec.broker = broker;
  const sourceRef = str(r.source_ref);
  if (sourceRef) rec.source_ref = sourceRef;
  const feeDetail = str(r.fee_detail);
  if (feeDetail) rec.fee_detail = feeDetail;
  const note = str(r.note);
  if (note) rec.note = note;
  const migratedFrom = str(r.migrated_from);
  if (migratedFrom) rec.migrated_from = migratedFrom;
  const createdAt = str(r.created_at);
  if (createdAt) rec.created_at = createdAt;
  const updatedAt = str(r.updated_at);
  if (updatedAt) rec.updated_at = updatedAt;
  return rec;
};

const compareTrades = (a: TradeRecord, b: TradeRecord): number => {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const ac = a.created_at ?? "";
  const bc = b.created_at ?? "";
  if (ac !== bc) return ac < bc ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
};

function normalizeTrades(raw: unknown): TradeRecord[] {
  const items = Array.isArray(raw) ? raw : [];
  const out: TradeRecord[] = [];
  for (const item of items) {
    const rec = toRecord(item);
    if (rec) out.push(rec);
  }
  return out.sort(compareTrades);
}

/** 把一笔 / 多笔交易并入已有列表（按 id 去重，保持日期倒序） */
export function mergeTradeRecords(
  base: readonly TradeRecord[],
  add: TradeRecord | readonly TradeRecord[],
): TradeRecord[] {
  const map = new Map<string, TradeRecord>();
  for (const item of base) map.set(item.id, item);
  const additions = Array.isArray(add) ? add : [add as TradeRecord];
  for (const item of additions) map.set(item.id, item);
  return [...map.values()].sort(compareTrades);
}

/** 从 `holdingsAct({ action: "trade_add" })` 的 result 里解析新交易（形状 `{ trade: LedgerRecord }`） */
export function parseCreatedTrade(result: unknown): TradeRecord | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  return toRecord((result as { trade?: unknown }).trade);
}

let cache: TradeRecord[] = [];
/** 每次请求占一个号;只有最后一个落地的请求能写缓存,慢的旧快照不许覆盖新结果 */
let seq = 0;
let pending: Promise<TradeRecord[]> | null = null;

export function cachedTrades(): TradeRecord[] {
  return [...cache];
}

export function findCachedTrade(id: string): TradeRecord | null {
  const key = str(id);
  if (!key) return null;
  return cache.find((t) => t.id === key) ?? null;
}

/**
 * 读 trade 台账并归一化缓存。
 * - 不带 `refresh` 且无取消信号的并发调用共享同一个在途请求;`refresh` 强制重取。
 * - 过期保护:较晚发起的请求先落地时,早先的在途结果不覆盖缓存。
 * - 失败(含 AbortError)原样抛出,缓存不变、绝不缓存成空数组。
 */
export function loadTrades(opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<TradeRecord[]> {
  const refresh = opts.refresh === true;
  const signal = opts.signal;
  if (!refresh && !signal && pending) return pending;

  const ticket = ++seq;
  const promise = (async () => {
    const raw = await backend.ledgerKind("trade", signal);
    const list = normalizeTrades(raw);
    if (ticket === seq) cache = list;
    return ticket === seq ? [...list] : cachedTrades();
  })();

  if (!signal) {
    pending = promise;
    const clear = () => { if (pending === promise) pending = null; };
    promise.then(clear, clear);
  }
  return promise;
}

/**
 * 在复盘笔记编辑页内联新增一笔交易流水（写入本机 trade 台账，hiddenFromAssistant）。
 * - 校验与持仓页「记一笔」同口径（holdings.tradeRecord），失败抛错给界面显示；
 * - 调既有 `POST /view/holdings { action: "trade_add" }`，不新增后端路由；
 * - 成功后立刻并入缓存并尽力刷新；刷新失败也保留这条新记录，后续 cachedTrades()/loadTrades() 看得到。
 * - 只返回记录本身；调用方只把 trade_id 写进笔记引用，不把金额 / 股数写进 note 台账。
 */
export async function createTradeRecord(form: TradeForm): Promise<TradeRecord> {
  const built = tradeRecord(form);
  if ("error" in built) throw new Error(built.error);

  const res = await backend.holdingsAct({
    action: "trade_add",
    method: readCostMethod(),
    record: built.record,
  });
  const saved = parseCreatedTrade(res?.result);
  if (!saved) {
    throw new Error("交易记录保存后没有返回有效编号，未自动引用；请刷新交易记录列表确认后再试");
  }

  // 先把新记录并入本地缓存，保证刷新失败 / 返回旧快照时也不会丢
  cache = mergeTradeRecords(cache, saved);
  try {
    const fresh = await loadTrades({ refresh: true });
    cache = mergeTradeRecords(fresh, saved);
  } catch {
    /* best-effort：刷新失败保留本地已并入的新记录 */
  }
  return saved;
}
