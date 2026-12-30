/**
 * 平台热榜：聚合东方财富 / 股吧人气榜与同花顺热榜，按名次折算综合热度。
 *
 * 🔴 两个榜都是公开关注度排行，不是资金流向、不是基本面，也不构成推荐或预测；
 *    综合热度只是把各榜名次放在同一把尺子上的相对分数，公式写在返回值里，由页面原样展示。
 * 🔴 只做客观聚合：名次按来源各自给出，哪一榜没取到就如实写进 sources / gaps，不把它当 0 或删掉整榜。
 * 🔴 只汇总已有端点（em_hot_rank / ths_hot_list），不新增爬虫，不绕过登录 / 验证码。
 */
import { fetchEndpoint, ServiceError, type FetchResult, type ServiceContext } from "../service.ts";
import { failedNote } from "./schedule.ts";

export const PLATFORM_HOT_TOP = 30;
const CACHE_MAX_AGE_MS = 5 * 60 * 1000;

export type PlatformHotSourceKey = "eastmoney" | "ths";

export interface PlatformHotSourceEntry {
  code: string;
  name: string;
  rank: number;
  pct: number | null;
  price: number | null;
  rank_chg: number | null;
  heat: number | null;
  concepts: string[];
  tag: string;
}

export interface PlatformHotSourceDef {
  key: PlatformHotSourceKey;
  label: string;
  endpoint: string;
  args: Record<string, unknown>;
}

export const PLATFORM_HOT_SOURCES: readonly PlatformHotSourceDef[] = Object.freeze([
  { key: "eastmoney", label: "东方财富 / 股吧人气榜", endpoint: "em_hot_rank", args: { top: PLATFORM_HOT_TOP } },
  { key: "ths", label: "同花顺热榜", endpoint: "ths_hot_list", args: { period: "hour" } },
]);

export interface PlatformHotSourceStatus {
  key: PlatformHotSourceKey;
  label: string;
  ok: boolean;
  count: number;
  fetched_at: string | null;
  cached: boolean;
  error: string | null;
}

export interface PlatformHotSourceRef {
  key: PlatformHotSourceKey;
  label: string;
  rank: number;
  /** 该榜名次折算分（0–100） */
  score: number;
  rank_chg: number | null;
  heat: number | null;
  pct: number | null;
}

export interface PlatformHotRow {
  rank: number;
  code: string;
  name: string;
  /** 综合热度 0–100：各榜折算分之和 ÷ 有效来源数（未上榜来源按 0 计） */
  score: number;
  pct: number | null;
  price: number | null;
  source_count: number;
  sources: PlatformHotSourceRef[];
  concepts: string[];
  tag: string;
}

export interface PlatformHotView {
  rows: PlatformHotRow[];
  sources: PlatformHotSourceStatus[];
  generated_at: string;
  gaps: string[];
  formula: string;
}

export interface PlatformHotDeps {
  fetch?: typeof fetchEndpoint;
  now?: () => Date;
}

interface RawEvidence {
  field?: unknown;
  value?: unknown;
  record_key?: unknown;
  note?: unknown;
}

const numOf = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

const evidenceOf = (env: unknown): RawEvidence[] => {
  const list = env && typeof env === "object" ? (env as { evidence?: unknown }).evidence : null;
  return Array.isArray(list) ? (list as RawEvidence[]) : [];
};

function parseHotEvidence(env: unknown, key: PlatformHotSourceKey): PlatformHotSourceEntry[] {
  const rankField = key === "eastmoney" ? "hot_rank" : "ths_hot_rank";
  const rows = new Map<string, PlatformHotSourceEntry>();
  for (const e of evidenceOf(env)) {
    const code = typeof e.record_key === "string" ? e.record_key.trim() : "";
    if (!code) continue;
    let row = rows.get(code);
    if (!row) {
      row = { code, name: code, rank: 0, pct: null, price: null, rank_chg: null, heat: null, concepts: [], tag: "" };
      rows.set(code, row);
    }
    const note = typeof e.note === "string" ? e.note : "";
    if (note) {
      const m = /^\S+\s+(.*?)\s+排名变化\s+(-?\d+(?:\.\d+)?)/.exec(note);
      if (m && m[1]?.trim()) row.name = m[1].trim();
      if (key === "ths") {
        const conceptMatch = /概念=([^\s]*)/.exec(note);
        if (conceptMatch?.[1]) row.concepts = conceptMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
        const after = note.includes(" 概念=") ? note.slice(note.indexOf(" 概念=") + 4) : "";
        const firstSpace = after.indexOf(" ");
        const tag = firstSpace >= 0 ? after.slice(firstSpace + 1).trim() : "";
        if (tag) row.tag = tag.slice(0, 40);
      }
    }
    if (e.field === rankField) {
      const rank = numOf(e.value);
      if (rank !== null && rank >= 1) row.rank = Math.trunc(rank);
    } else if (e.field === "change_pct") {
      row.pct = numOf(e.value);
    } else if (e.field === "price") {
      row.price = numOf(e.value);
    } else if (e.field === "hot_rank_chg") {
      row.rank_chg = numOf(e.value);
    } else if (e.field === "ths_hot_heat") {
      row.heat = numOf(e.value);
    }
  }
  return [...rows.values()].filter((r) => r.rank > 0).sort((a, b) => a.rank - b.rank || a.code.localeCompare(b.code));
}

export function parseEmHotEnvelope(env: unknown): PlatformHotSourceEntry[] {
  return parseHotEvidence(env, "eastmoney");
}

export function parseThsHotEnvelope(env: unknown): PlatformHotSourceEntry[] {
  return parseHotEvidence(env, "ths");
}

export interface SourceHotList {
  key: PlatformHotSourceKey;
  label: string;
  entries: PlatformHotSourceEntry[];
}

/**
 * 跨榜聚合：
 * - 每个榜取前 topN 条，第 i 名折算分 = (本榜条数 - 名次 + 1) / 本榜条数 × 100；
 * - 综合热度 = 各有效榜折算分之和 ÷ 有效榜数（某榜没上榜记 0）；
 * - 排序：综合热度降序 → 上榜来源数降序 → 最好名次升序 → 代码升序。
 */
export function mergePlatformHot(lists: SourceHotList[], topN = PLATFORM_HOT_TOP): PlatformHotRow[] {
  const active = lists.filter((l) => l.entries.length > 0);
  if (!active.length) return [];
  interface Acc {
    code: string;
    name: string;
    scoreSum: number;
    bestRank: number;
    pct: number | null;
    price: number | null;
    concepts: string[];
    tag: string;
    sources: PlatformHotSourceRef[];
  }
  const merged = new Map<string, Acc>();
  for (const list of active) {
    const entries = list.entries.slice(0, topN);
    const total = entries.length;
    for (const e of entries) {
      const score = ((total - e.rank + 1) / total) * 100;
      let row = merged.get(e.code);
      if (!row) {
        row = {
          code: e.code, name: e.name || e.code, scoreSum: 0, bestRank: e.rank,
          pct: null, price: null, concepts: [], tag: "", sources: [],
        };
        merged.set(e.code, row);
      }
      if ((!row.name || row.name === e.code) && e.name && e.name !== e.code) row.name = e.name;
      row.scoreSum += score;
      row.bestRank = Math.min(row.bestRank, e.rank);
      if (row.pct === null && e.pct !== null) row.pct = e.pct;
      if (row.price === null && e.price !== null) row.price = e.price;
      if (e.concepts.length) row.concepts = [...new Set([...row.concepts, ...e.concepts])].slice(0, 6);
      if (!row.tag && e.tag) row.tag = e.tag;
      row.sources.push({
        key: list.key, label: list.label, rank: e.rank, score: Math.round(score * 10) / 10,
        rank_chg: e.rank_chg, heat: e.heat, pct: e.pct,
      });
    }
  }
  const sourceOrder = new Map(PLATFORM_HOT_SOURCES.map((s, i) => [s.key, i] as const));
  return [...merged.values()]
    .map((r) => ({
      rank: 0,
      code: r.code,
      name: r.name,
      score: Math.round((r.scoreSum / active.length) * 10) / 10,
      pct: r.pct,
      price: r.price,
      source_count: r.sources.length,
      sources: r.sources.sort((a, b) => (sourceOrder.get(a.key) ?? 99) - (sourceOrder.get(b.key) ?? 99)),
      concepts: r.concepts,
      tag: r.tag,
    }))
    .sort((a, b) =>
      b.score - a.score
      || b.source_count - a.source_count
      || Math.min(...a.sources.map((s) => s.rank)) - Math.min(...b.sources.map((s) => s.rank))
      || a.code.localeCompare(b.code))
    .slice(0, topN)
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

const FORMULA = "综合热度 = 各榜名次折算分之和 ÷ 有效榜单数（未上榜按 0 计）；单榜第 1 名折算 100 分、最后一名折算最低分。只表示跨平台公开关注度，不代表资金流向或基本面，不构成推荐或预测。";

const errorText = (e: unknown): string => {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/https?:\/\/\S+/gi, "上游接口").replace(/\s+/g, " ").trim().slice(0, 160);
};

/** 读平台热榜（只读公开榜单；refresh=1 才强制重新取数） */
export async function platformHotView(
  ctx: ServiceContext,
  query: Record<string, string> = {},
  signal: AbortSignal,
  deps: PlatformHotDeps = {},
): Promise<PlatformHotView> {
  if (query.refresh !== undefined && query.refresh !== "1") throw new ServiceError("bad_query", "refresh 只能是 1");
  const refresh = query.refresh === "1";
  const fetch = deps.fetch ?? fetchEndpoint;
  const now = deps.now ?? (() => new Date());
  const consistency = refresh
    ? { mode: "fresh" as const }
    : { mode: "prefer_cache" as const, max_age_ms: CACHE_MAX_AGE_MS };
  const gaps: string[] = [];
  const settled = await Promise.all(PLATFORM_HOT_SOURCES.map(async (src) => {
    try {
      const r: FetchResult = await fetch(ctx, { endpoint: src.endpoint, args: src.args, consistency, signal });
      const env = r.envelope as { status?: unknown };
      const status = String(env?.status ?? "");
      if (status !== "ok" && status !== "partial") {
        const why = failedNote(env) || `取数信封 ${status || "unknown"}`;
        gaps.push(`${src.label}：${why}`);
        return { def: src, ok: false, entries: [] as PlatformHotSourceEntry[], fetched_at: r.fetched_at, cached: r.cached, error: why };
      }
      const entries = (src.key === "eastmoney" ? parseEmHotEnvelope(env) : parseThsHotEnvelope(env)).slice(0, PLATFORM_HOT_TOP);
      if (!entries.length) {
        const why = "榜单为空";
        gaps.push(`${src.label}：${why}`);
        return { def: src, ok: false, entries, fetched_at: r.fetched_at, cached: r.cached, error: why };
      }
      return { def: src, ok: true, entries, fetched_at: r.fetched_at, cached: r.cached, error: null as string | null };
    } catch (e) {
      if (signal.aborted) throw e;
      const why = errorText(e);
      gaps.push(`${src.label}：${why}`);
      return { def: src, ok: false, entries: [] as PlatformHotSourceEntry[], fetched_at: null, cached: false, error: why };
    }
  }));
  const lists: SourceHotList[] = settled.map((s) => ({ key: s.def.key, label: s.def.label, entries: s.entries }));
  const rows = mergePlatformHot(lists, PLATFORM_HOT_TOP);
  const sources: PlatformHotSourceStatus[] = settled.map((s) => ({
    key: s.def.key, label: s.def.label, ok: s.ok, count: s.entries.length,
    fetched_at: s.fetched_at, cached: s.cached, error: s.error,
  }));
  return {
    rows,
    sources,
    generated_at: now().toISOString(),
    gaps,
    formula: FORMULA,
  };
}
