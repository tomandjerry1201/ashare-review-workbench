/**
 * 短线视图本地历史辅助(步骤 3 / P0-4):
 * - 视图资格判定:只有 ASTOCK_HISTORY_DB 启用、日期已收盘且落在历史库覆盖范围时才走本地;
 * - 涨停结构 / 盘面事实的本地计算(直接读 DuckDB 派生 helper,不再为历史日期逐日 spawn Python);
 * - 进程内结果缓存随 duckDbGeneration() 失效,提供 reset 供测试使用。
 *
 * 只读、不联网、不写盘;未配置 DuckDB 或日期未覆盖时返回 null,调用方保持原实时/旧路径。
 */
import crypto from "node:crypto";

import { localClock } from "../notify.ts";
import { normalizeHistoryDate, roundTo, textOrNull } from "./history_store.ts";
import {
  duckDbGeneration,
  duckQuery,
  duckTables,
  isDuckDbHistoryEnabled,
  type DuckRow,
  type HistoryDbErrorCode,
} from "./history_duckdb.ts";
import {
  loadHistoryPolicy,
  type HistoryPolicy,
  type HistoryTableName,
} from "./history_policy.ts";
import { coverageReferenceDay, type HistoryReadOptions } from "./history_coverage.ts";
import {
  boardsNorm,
  clearHistoryDerivedCaches,
  limitPctOf,
  loadHistoryPoolForDate,
  loadIndustryMap,
  normalizeSealHms,
  preloadHistoryDays,
  readHistorySettled,
  type DuckPoolData,
} from "./history_derived.ts";
import { SCHEDULE_TZ } from "./schedule.ts";

export const VIEW_HISTORY_TABLES: HistoryTableName[] = ["daily", "zt_pool", "zb_pool", "dt_pool"];

export interface ViewHistoryEligibility {
  duck: boolean;
  today: string;
  hm: string;
  minDate: string | null;
  maxDate: string | null;
  error_code?: HistoryDbErrorCode;
  policy: HistoryPolicy | null;
  /** 日期是否在所需表覆盖范围内(不判断交易日/收盘时点)。 */
  covers: (day: string, tables?: HistoryTableName[]) => boolean;
  /** 是否应走本地 DB 定稿路径(交易日 + 已过定稿时点 + DB 已写入/覆盖);refresh 不再绕过。 */
  useLocal: (day: string, tables?: HistoryTableName[]) => boolean;
  range: (tables: HistoryTableName[]) => { available: boolean; minDate: string | null; maxDate: string | null };
}

/** 视图层的本地历史资格:统一 settled/池表覆盖判定(未启用 DuckDB 时恒 false)。 */
export async function viewHistoryEligibility(
  _dataRoot: string,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<ViewHistoryEligibility> {
  const clock = localClock(now, SCHEDULE_TZ);
  const emptyRange = { available: false, minDate: null, maxDate: null };
  if (!isDuckDbHistoryEnabled()) {
    return {
      duck: false,
      today: clock.day,
      hm: clock.hm,
      minDate: null,
      maxDate: null,
      policy: null,
      covers: () => false,
      useLocal: () => false,
      range: () => emptyRange,
    };
  }
  const opts: HistoryReadOptions = signal ? { signal } : {};
  const policy = await loadHistoryPolicy(VIEW_HISTORY_TABLES, now, opts);
  const allRange = policy.range(VIEW_HISTORY_TABLES);
  return {
    duck: true,
    today: clock.day,
    hm: clock.hm,
    minDate: allRange.minDate,
    maxDate: allRange.maxDate,
    ...(policy.error_code ? { error_code: policy.error_code } : {}),
    policy,
    covers: (day, tables) => policy.covers(day, tables ?? VIEW_HISTORY_TABLES),
    useLocal: (day, tables) => policy.decision(day, tables ?? VIEW_HISTORY_TABLES).settled,
    range: (tables) => policy.range(tables),
  };
}

/**
 * 兼容旧调用:历史日期是否走本地。新语义下 refresh 不再把已定稿日期切回实时;
 * 仅当日期 <= 今天且在覆盖内才视为本地(调用方应优先用 viewHistoryEligibility().useLocal)。
 */
export function useLocalHistoryDay(
  day: string,
  _targetDate: string,
  today: string,
  _refresh: boolean,
  covers: (day: string) => boolean,
): boolean {
  return day <= today && covers(day);
}

export { preloadHistoryDays };

const sealHhmmss = (v: string): string => normalizeSealHms(v).replaceAll(":", "");

export interface LocalStructureEnvelope {
  script: string;
  symbol: "MARKET";
  market: "CN";
  status: "ok";
  fetched_at: string;
  primary_source: string;
  used_sources: string[];
  evidence: { field: string; value: unknown; record_key?: string }[];
  extra: Record<string, unknown>;
  errors: unknown[];
  missing: unknown[];
}

interface StructureCacheEntry {
  envelope: LocalStructureEnvelope;
  settled: boolean;
}

let structureCache: { gen: string; map: Map<string, StructureCacheEntry> } = { gen: "", map: new Map() };
let factsCache: { gen: string; map: Map<string, Record<string, number | null>> } = { gen: "", map: new Map() };
let columnsCache: { gen: string; map: Map<string, string[]> } = { gen: "", map: new Map() };

function cacheGen(): string {
  return duckDbGeneration();
}

function cacheGet<T>(cache: { gen: string; map: Map<string, T> }, key: string): T | undefined {
  const gen = cacheGen();
  if (cache.gen !== gen) {
    cache.gen = gen;
    cache.map = new Map();
  }
  return cache.map.get(key);
}

function cacheSet<T>(cache: { gen: string; map: Map<string, T> }, key: string, value: T): void {
  const gen = cacheGen();
  if (cache.gen !== gen) {
    cache.gen = gen;
    cache.map = new Map();
  }
  cache.map.set(key, value);
}

/** 清空批量/结构/事实辅助缓存(派生层缓存请同时调用 clearHistoryDerivedCaches)。 */
export function clearHistoryBatchCaches(): void {
  structureCache = { gen: "", map: new Map() };
  factsCache = { gen: "", map: new Map() };
  columnsCache = { gen: "", map: new Map() };
}

/** 一次性清空短线历史视图相关的全部进程内缓存(测试/环境切换用)。 */
export function clearShortlineHistoryViewCaches(): void {
  clearHistoryBatchCaches();
  clearHistoryDerivedCaches();
}

async function tableColumns(table: string, opts: HistoryReadOptions): Promise<string[]> {
  const hit = cacheGet(columnsCache, table);
  if (hit) return hit;
  const rows = await duckQuery(
    "SELECT column_name FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = ? ORDER BY column_name",
    [table],
    opts,
  );
  const cols = rows.map((r) => String(r.column_name ?? "")).filter(Boolean);
  cacheSet(columnsCache, table, cols);
  return cols;
}

/** 与 Python mappers_shortline.fields_text 同口径:逗号连接;超过 300 字写摘要。 */
function fieldsText(fields: string[]): string {
  const s = fields.join(",");
  if (s.length <= 300) return s;
  const digest = crypto.createHash("sha1").update(s, "utf8").digest("hex").slice(0, 12);
  return `${fields.length} 个字段,摘要 sha1:${digest}`;
}

function share(n: number, total: number): number | null {
  return total > 0 ? roundTo(n / total, 4) : null;
}

function boardCategory(code: string, name: string, day: string): "20%" | "10%" | "北交所" {
  if (/^(43|83|87|88|92)/.test(code)) return "北交所";
  return limitPctOf(code, name, day) >= 20 ? "20%" : "10%";
}

interface StructureLeader {
  code: string;
  name: string;
  boards: number;
  sector: string;
  first_seal: string;
}

async function computeStructureEnvelope(
  dataRoot: string,
  iso: string,
  opts: HistoryReadOptions,
): Promise<StructureCacheEntry | null> {
  const tables = await duckTables(opts);
  for (const t of ["zt_pool", "zb_pool", "dt_pool"]) {
    if (!tables.has(t)) return null;
  }
  const zt = await loadHistoryPoolForDate("zt_pool", iso, opts);
  if (!zt.exists || !zt.covered) return null;
  const [zb, dt, settled] = await Promise.all([
    loadHistoryPoolForDate("zb_pool", iso, opts),
    loadHistoryPoolForDate("dt_pool", iso, opts),
    readHistorySettled(dataRoot, iso, opts),
  ]);
  if (!zb.exists || !zb.covered || !dt.exists || !dt.covered) return null;

  // 覆盖内空池也是定稿结果:limit_up_count=0 / 空梯队,不返回 null 让调用方回落实时。
  const industry = zt.rows.length ? await loadIndustryMap(zt.rows.map((r) => r.code), iso, opts) : new Map<string, string>();
  const mix = { "20%": 0, "10%": 0, "北交所": 0 };
  let highest = 0;
  for (const r of zt.rows) {
    const boards = boardsNorm(r.boards);
    if (boards > highest) highest = boards;
    mix[boardCategory(r.code, r.name, iso)] += 1;
  }
  const tops = renderLeaders(zt, industry, highest);

  const evidence: LocalStructureEnvelope["evidence"] = [];
  evidence.push({ field: "limit_up_count", value: zt.rows.length });
  evidence.push({ field: "structure_mix_count", value: mix["20%"], record_key: "20%" });
  evidence.push({ field: "structure_mix_count", value: mix["10%"], record_key: "10%" });
  evidence.push({ field: "structure_mix_count", value: mix["北交所"], record_key: "北交所" });
  evidence.push({ field: "structure_share_20cm", value: share(mix["20%"], zt.rows.length) });
  evidence.push({ field: "structure_share_10cm", value: share(mix["10%"], zt.rows.length) });
  evidence.push({ field: "structure_share_bj", value: share(mix["北交所"], zt.rows.length) });
  evidence.push({ field: "ladder_highest", value: highest });
  evidence.push({ field: "structure_leader_total", value: tops.total });
  for (const l of tops.leaders) {
    evidence.push({ field: "leader_name", value: l.name, record_key: l.code });
    evidence.push({ field: "leader_boards", value: l.boards, record_key: l.code });
    evidence.push({ field: "leader_sector", value: l.sector, record_key: l.code });
    evidence.push({ field: "leader_first_seal", value: l.first_seal, record_key: l.code });
  }
  const addFields = async (pool: string, rows: number, fields: string[] | null): Promise<void> => {
    if (!rows || !fields || !fields.length) return;
    evidence.push({ field: "raw_field_count", value: fields.length, record_key: pool });
    evidence.push({ field: "raw_fields", value: fieldsText(fields), record_key: pool });
  };
  await addFields("zt", zt.rows.length, await tableColumns("zt_pool", opts));
  await addFields("zb", zb.rows.length, await tableColumns("zb_pool", opts));
  await addFields("dt", dt.rows.length, await tableColumns("dt_pool", opts));
  if (settled.rows.length) {
    // 与本地上下文 settled 行对象键一致(shortline_history.ts)
    const settledFields = ["close", "code", "limit_price", "name", "prev_boards", "ret", "seal_time", "sector", "turnover", "zt_stat"];
    evidence.push({ field: "raw_field_count", value: settledFields.length, record_key: "yzt" });
    evidence.push({ field: "raw_fields", value: fieldsText(settledFields), record_key: "yzt" });
  }
  const nowIso = new Date().toISOString();
  const envelope: LocalStructureEnvelope = {
    script: "cn_shortline_structure",
    symbol: "MARKET",
    market: "CN",
    status: "ok",
    fetched_at: nowIso,
    primary_source: "local-duckdb",
    used_sources: ["local-duckdb"],
    evidence,
    extra: { date: iso, settled: true, archive_derived: true, raw_binding: "duckdb", history_source: "local_duckdb",
      ...(zt.rows.length ? {} : { degraded: "当日涨停池为空(定稿)" }) },
    errors: [],
    missing: [],
  };
  return { envelope, settled: true };
}

function renderLeaders(
  zt: DuckPoolData,
  industry: Map<string, string>,
  highest: number,
): { leaders: StructureLeader[]; total: number } {
  const tops = zt.rows
    .filter((r) => boardsNorm(r.boards) === highest)
    .sort((a, b) => {
      const fa = sealHhmmss(a.seal) || "999999";
      const fb = sealHhmmss(b.seal) || "999999";
      return fa < fb ? -1 : fa > fb ? 1 : a.code.localeCompare(b.code);
    });
  const leaders: StructureLeader[] = tops.slice(0, 5).map((r) => ({
    code: r.code,
    name: r.name,
    boards: highest,
    sector: industry.get(r.code) ?? "",
    first_seal: sealHhmmss(r.seal),
  }));
  return { leaders, total: tops.length };
}

/**
 * 历史涨停结构(与本地上下文 cn_shortline_structure 同口径),返回可交给 structureOf / leadersOf 的信封。
 * 不适用(未启用 DuckDB / 表缺失 / 未覆盖 / 无涨停池)返回 null,调用方回退原 fetchEndpoint 路径。
 */
export async function readHistoryStructureEnvelope(
  dataRoot: string,
  date: string,
  opts: HistoryReadOptions = {},
): Promise<StructureCacheEntry | null> {
  if (!isDuckDbHistoryEnabled()) return null;
  const iso = normalizeHistoryDate(date);
  if (!iso) return null;
  const cacheKey = `${iso}|${coverageReferenceDay(opts)}`;
  if (!opts.signal?.aborted) {
    const hit = cacheGet(structureCache, cacheKey);
    if (hit) return structuredClone(hit);
  }
  try {
    const entry = await computeStructureEnvelope(dataRoot, iso, opts);
    if (!entry) return null;
    if (!opts.signal?.aborted) cacheSet(structureCache, cacheKey, structuredClone(entry));
    return entry;
  } catch {
    return null;
  }
}

/**
 * 历史日期的题材集中度与全市场跌停家数(明日验证用事实表两项,口径同 cn_shortline_facts 本地上下文):
 * theme_concentration = 第一题材涨停只数 ÷ 涨停总数;market_limit_down = 当日跌停池(默认排除 ST)只数。
 * 不适用/池未覆盖返回 null,调用方回退原 fetchEndpoint 路径。
 */
export async function readHistoryFactsLocal(
  dataRoot: string,
  date: string,
  opts: HistoryReadOptions = {},
): Promise<Record<string, number | null> | null> {
  if (!isDuckDbHistoryEnabled()) return null;
  const iso = normalizeHistoryDate(date);
  if (!iso) return null;
  const cacheKey = `${iso}|${coverageReferenceDay(opts)}`;
  if (!opts.signal?.aborted) {
    const hit = cacheGet(factsCache, cacheKey);
    if (hit) return { ...hit };
  }
  try {
    const tables = await duckTables(opts);
    for (const t of ["zt_pool", "zb_pool", "dt_pool"]) {
      if (!tables.has(t)) return null;
    }
    const zt = await loadHistoryPoolForDate("zt_pool", iso, opts);
    if (!zt.exists || !zt.covered) return null;
    const [zb, dt] = await Promise.all([
      loadHistoryPoolForDate("zb_pool", iso, opts),
      loadHistoryPoolForDate("dt_pool", iso, opts),
    ]);
    if (!zb.exists || !zb.covered || !dt.exists || !dt.covered) return null;
    if (!zt.rows.length) {
      const empty = { theme_concentration: null, market_limit_down: dt.rows.length };
      if (!opts.signal?.aborted) cacheSet(factsCache, cacheKey, empty);
      return empty;
    }
    const industry = await loadIndustryMap(zt.rows.map((r) => r.code), iso, opts);
    const groups = new Map<string, { count: number; highest: number }>();
    for (const r of zt.rows) {
      const sector = (r.industry || industry.get(r.code) || "").trim() || "未分类";
      const g = groups.get(sector) ?? { count: 0, highest: 0 };
      g.count += 1;
      g.highest = Math.max(g.highest, boardsNorm(r.boards));
      groups.set(sector, g);
    }
    const themes = [...groups.entries()].sort(
      (a, b) => b[1].count - a[1].count || b[1].highest - a[1].highest,
    );
    const concentration = themes.length ? roundTo(themes[0]![1].count / zt.rows.length, 3) : null;
    const out = {
      theme_concentration: concentration,
      market_limit_down: dt.rows.length,
    };
    if (!opts.signal?.aborted) cacheSet(factsCache, cacheKey, out);
    return { ...out };
  } catch {
    return null;
  }
}

/** 兼容导出:视图层判断历史库是否启用(避免重复 import)。 */
export { isDuckDbHistoryEnabled, textOrNull, type DuckRow };
