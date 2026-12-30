/**
 * H-05 历史端点适配:历史日期(已过去且在本地历史库覆盖范围内)的
 * `em_daily_dragon_tiger` 直接读取归档包 `zt_data/lhb.db`,构造与现有端点一致的
 * 信封 / 证据(字段名、单位、period、record_key/note、limit 选取规则对齐
 * `.agents/skills/data-access/scripts/sources/mappers.py::em_daily_dragon_tiger`)。
 *
 * 约定:
 * - 只读、不写盘、不写快照、不启动子进程、不联网;来源一律标 `archive-derived`。
 * - 未定稿(今日盘中/今日 DB 未写入) / 未来 / 覆盖范围外 / 非交易日 → 返回 null,由现有实时取数路径继续;
 *   覆盖内合法空集(零跌停日/无龙虎榜日/空池)返回 DB 定稿空结果(partial/计数 0),不回落实时。
 * - 金额由 `readLhbDaily` 从元换算为万元(÷10000,保留 1 位小数),缺值不补 0。
 * - ⛔ 仅用于本地复盘与展示;不写入模型提示词之外的未授权出口。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { localClock } from "../notify.ts";
import { SCHEDULE_TZ } from "./schedule.ts";
import {
  HISTORY_ARCHIVE_SOURCE,
  finiteNumber,
  historyCoverage,
  historyLhbDbPath,
  normalizeHistoryDate,
  readLhbDaily,
  type LhbDailyStock,
} from "./history_store.ts";
import {
  loadDailySnapshot,
  loadDuckPool,
  loadIndustryMap,
  type DuckPoolRow,
} from "./history_derived.ts";
import { isShortlineLocalEndpoint, runShortlineLocalEndpoint } from "./shortline_history.ts";
import {
  historyRequiredTablesForEndpoint,
  isPoolHistoryEndpoint,
  loadHistoryPolicy,
} from "./history_policy.ts";
import type { HistoryReadOptions } from "./history_coverage.ts";
import {
  HistoryDbError,
  duckHasTable,
  duckQuery,
  duckQueryOne,
  historyDuckDbPath,
  isDuckDbHistoryEnabled,
  sanitizeHistoryError,
  type DuckQueryOptions,
} from "./history_duckdb.ts";

function qopts(signal?: AbortSignal, now?: Date): HistoryReadOptions {
  return {
    ...(signal ? { signal } : {}),
    ...(now ? { referenceNow: now } : {}),
  };
}

function unavailableError(e: unknown, what: string): HistoryDbError {
  if (e instanceof HistoryDbError) return e;
  return new HistoryDbError("unavailable", `${what}: ${sanitizeHistoryError(e, historyDuckDbPath())}`);
}
import type { FetchResult, ServiceContext } from "../service.ts";

const ENDPOINT = "em_daily_dragon_tiger";
const EVIDENCE_ENDPOINT = "archive pack zt_data/lhb.db → em_daily_dragon_tiger";
const DUCK_EVIDENCE_ENDPOINT = "DuckDB lhb_events → em_daily_dragon_tiger";
const POOL_ENDPOINTS = new Set(["em_zt_pool", "em_zb_pool", "em_dt_pool", "em_yzt_pool", "em_limit_up_sentiment"]);

/** 该端点是否由历史适配层分流(供服务层判断快照来源作用域;是否真正走 DuckDB 还看环境开关)。 */
export function isHistoryEndpoint(endpoint: string): boolean {
  return endpoint === ENDPOINT || isPoolHistoryEndpoint(endpoint) || isShortlineLocalEndpoint(endpoint);
}
const DEFAULT_ENDPOINT_META = {
  layer: "3 信号",
  source: "eastmoney",
  compliance: "cn-public",
  title: "全市场龙虎榜",
} as const;

type DataRootArg = string | (Pick<ServiceContext, "dataRoot"> & Partial<Pick<ServiceContext, "repoRoot" | "python">>);

export interface ArchiveDragonTigerOptions {
  /** 对应端点参数 limit,默认 100(与 mapper 一致) */
  limit?: unknown;
  /** 对应端点参数 min_net_buy(按净买额下限过滤,与东财源函数一致) */
  minNetBuy?: unknown;
  /** 判断"今天"的时钟,默认当前时间(Asia/Shanghai 日历日) */
  now?: Date;
  /** 可选:用于读取注册表里的端点元信息(取不到时用内置常量) */
  repoRoot?: string;
  /** 可选:取消/超时信号(透传给历史库查询) */
  signal?: AbortSignal;
}

export interface ArchiveDragonTigerEvidence {
  id: string;
  symbol: "MARKET";
  market: "CN";
  field: string;
  value: number;
  unit: string;
  currency: "CNY" | "n/a";
  period: string;
  as_of: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  endpoint: string;
  fetched_at: string;
  adjustment: "not_applicable";
  raw_ref: null;
  note?: string;
  record_key?: string;
}

function resolveRoot(arg: DataRootArg): { dataRoot: string; repoRoot?: string } {
  if (typeof arg === "string") return { dataRoot: arg };
  return { dataRoot: arg.dataRoot, repoRoot: arg.repoRoot };
}

/** Python 切片按 Unicode 码点计;用它对齐 mapper 里 `reason[:30]` / `reason[:60]`。 */
function codePointSlice(s: string, n: number): string {
  if (s.length <= n) return s;
  const chars = Array.from(s);
  return chars.length <= n ? s : chars.slice(0, n).join("");
}

/** `max(1, int(value))`,默认 100;非法值回落默认值(mapper 对非法值会抛错,这里不阻塞历史读取)。 */
function limitOf(v: unknown): number {
  if (v === undefined || v === null) return 100;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return 100;
  return Math.max(1, Math.trunc(n));
}

function minNetBuyOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function endpointMetaOf(repoRoot?: string): Record<string, unknown> {
  if (repoRoot) {
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(repoRoot, "datasources", "registry.json"), "utf8")) as {
        endpoints?: { id?: unknown; layer?: unknown; source?: unknown; compliance?: unknown; title?: unknown }[];
      };
      const ep = Array.isArray(reg.endpoints) ? reg.endpoints.find((e) => e?.id === ENDPOINT) : undefined;
      if (ep) return { layer: ep.layer ?? null, source: ep.source ?? null, compliance: ep.compliance ?? null, title: ep.title ?? null };
    } catch {
      /* 注册表缺失/不可读时用内置元信息,不影响历史数据读取 */
    }
  }
  return { ...DEFAULT_ENDPOINT_META };
}

function fetchedAtOf(builtAt: string | null, now: Date): string {
  if (builtAt && Number.isFinite(Date.parse(builtAt))) return builtAt;
  return now.toISOString();
}

function evidenceId(
  field: string,
  period: string,
  recordKey?: string,
  opts: { endpointText?: string; script?: string } = {},
): string {
  const key = [
    opts.script ?? ENDPOINT,
    HISTORY_ARCHIVE_SOURCE,
    opts.endpointText ?? EVIDENCE_ENDPOINT,
    "MARKET",
    field,
    period,
    recordKey ?? "",
  ].join("|");
  return `ev-${crypto.createHash("sha1").update(key, "utf8").digest("hex").slice(0, 12)}`;
}

/** 与 mapper 同口径:只有超过 limit 时才排序/截选;净买额缺失的记录不进逐条,但计入条数/只数。 */
function pickForLimit(stocks: LhbDailyStock[], limit: number): { picked: LhbDailyStock[]; note?: string } {
  if (stocks.length <= limit) return { picked: stocks };
  // Python 的 sorted 是稳定排序;JS Array.prototype.sort 自 ES2019 起也稳定,保持相同口径
  const known = stocks.filter((s) => s.net_buy_wan !== null).sort((a, b) => (b.net_buy_wan as number) - (a.net_buy_wan as number));
  const head = Math.floor(limit / 2);
  if (known.length > limit) {
    const picked = [...known.slice(0, head), ...known.slice(head).slice(-(limit - head))];
    return { picked, note: `共 ${stocks.length} 条；逐条只列净买额最大的 ${head} 条和最小的 ${limit - head} 条` };
  }
  return { picked: known, note: `共 ${stocks.length} 条；净买额没给的 ${stocks.length - known.length} 条不进逐条` };
}

/**
 * 读取归档包某日龙虎榜并构造与 `em_daily_dragon_tiger` 端点兼容的 FetchResult。
 *
 * 返回 null 的情形(均不构造空成功结果,由调用方走原路径):
 *   - 日期非法 / 不是过去日期(>= 今天北京时间)
 *   - 历史派生库不可用或日期不在其覆盖区间 [min_date, max_date]
 *   - 该日 lhb.db 无记录(非交易日/未收录)或按 min_net_buy 过滤后为空
 *
 * @param dataRoot 数据根(其下 history/pack-20261224-v2/zt_data/lhb.db 与 history/derived.sqlite3)
 * @param date YYYY-MM-DD 或 YYYYMMDD
 */
export async function archiveDailyDragonTiger(
  dataRoot: string,
  date: string,
  opts: ArchiveDragonTigerOptions = {},
): Promise<FetchResult | null> {
  const t0 = Date.now();
  const iso = normalizeHistoryDate(date);
  if (!iso) return null;
  const now = opts.now ?? new Date();
  const useDuck = isDuckDbHistoryEnabled();
  const o = qopts(opts.signal, now);

  if (useDuck) {
    // 定稿日期优先读 DuckDB lhb_events(含今天收盘后 DB 已写入);fresh 只绕过快照,不改走实时。
    const policy = await loadHistoryPolicy(["lhb_events"], now, o);
    const decision = policy.decision(iso, ["lhb_events"]);
    if (decision.error_code) {
      throw new HistoryDbError(decision.error_code, decision.error_message ?? "历史数据库不可用");
    }
    if (!decision.settled) return null;
  } else {
    // 旧 .local/history 归档回退保持原有日期守卫(未设置 ASTOCK_HISTORY_DB 时)。
    const today = localClock(now, SCHEDULE_TZ).day;
    if (iso >= today) return null;
  }

  const evidenceEndpoint = useDuck ? DUCK_EVIDENCE_ENDPOINT : EVIDENCE_ENDPOINT;
  const cov = await historyCoverage(dataRoot, o);
  if (!cov.available) {
    if (cov.error_code) throw new HistoryDbError(cov.error_code, cov.reason ?? "历史数据库不可用");
    return null;
  }
  if (!cov.min_date || !cov.max_date) return null;
  if (iso < cov.min_date || iso > cov.max_date) return null;

  const lhb = await readLhbDaily(dataRoot, iso, o);
  if (lhb.error_code) throw new HistoryDbError(lhb.error_code, lhb.reason ?? "历史龙虎榜库不可用");
  // DuckDB 覆盖内无行 = 定稿空集,应返回空结果而不是回落实时;旧归档保持 return null 回退。
  const coveredEmpty = useDuck && Boolean(lhb.covered) && lhb.stocks.length === 0;
  if (!lhb.available && !coveredEmpty) return null;

  const hadLhbRecords = lhb.stocks.length > 0;
  const minNetBuy = minNetBuyOf(opts.minNetBuy);
  const stocks = minNetBuy === null
    ? lhb.stocks
    : lhb.stocks.filter((s) => s.net_buy_wan !== null && s.net_buy_wan >= minNetBuy);
  if (stocks.length === 0 && !useDuck) return null;

  const limit = limitOf(opts.limit);
  const picked = pickForLimit(stocks, limit);
  const fetchedAt = fetchedAtOf(cov.built_at, now);
  const evidence: ArchiveDragonTigerEvidence[] = [];

  const push = (
    field: string,
    value: number,
    unit: string,
    currency: ArchiveDragonTigerEvidence["currency"],
    recordKey?: string,
    note?: string,
  ) => {
    const ev: ArchiveDragonTigerEvidence = {
      id: evidenceId(field, iso, recordKey, { endpointText: evidenceEndpoint }),
      symbol: "MARKET",
      market: "CN",
      field,
      value,
      unit,
      currency,
      period: iso,
      as_of: iso,
      source: HISTORY_ARCHIVE_SOURCE,
      endpoint: evidenceEndpoint,
      fetched_at: fetchedAt,
      adjustment: "not_applicable",
      raw_ref: null,
    };
    if (recordKey !== undefined) ev.record_key = recordKey;
    if (note !== undefined && note !== "") ev.note = note;
    evidence.push(ev);
  };

  // 逐条证据:字段顺序/单位/record_key/note 与 mappers.py rows_fields 对齐
  for (const s of picked.picked) {
    const reason = s.reason ?? "";
    const recordKey = `${s.code}|${codePointSlice(reason, 30)}`;
    const rowNote = `${s.code} ${s.name}:${codePointSlice(reason, 60)}`;
    if (s.net_buy_wan !== null && Number.isFinite(s.net_buy_wan)) {
      push("dragon_tiger_market_net_buy", s.net_buy_wan, "万元", "CNY", recordKey, rowNote);
    }
    if (s.change_pct !== null && Number.isFinite(s.change_pct)) {
      push("dragon_tiger_market_change_pct", s.change_pct, "%", "n/a", recordKey, rowNote);
    }
  }
  // 汇总证据:条数用全量 stocks,只数按代码去重(同一只可能多条上榜理由各一行)
  push("dragon_tiger_market_count", stocks.length, "条", "n/a", undefined, picked.note);
  const uniqueCodes = new Set(stocks.map((s) => s.code).filter((c) => c !== ""));
  push(
    "dragon_tiger_market_stocks",
    uniqueCodes.size,
    "只",
    "n/a",
    undefined,
    "按代码去重（同一只可能因几条理由各上榜一次）",
  );

  const rawRel = useDuck
    ? "astock.db#lhb_events"
    : path
        .relative(path.resolve(dataRoot), path.resolve(historyLhbDbPath(dataRoot)))
        .split(path.sep)
        .join("/");
  const emptyNote = stocks.length === 0
    ? (hadLhbRecords ? "按筛选条件无记录" : lhb.covered ? "该日无历史龙虎榜记录(覆盖内空集)" : "按筛选条件无记录")
    : "";
  const extraNote = [lhb.note, picked.note, emptyNote]
    .filter((x): x is string => typeof x === "string" && x.length > 0)
    .join("；");
  const envelope: Record<string, unknown> = {
    script: ENDPOINT,
    symbol: "MARKET",
    market: "CN",
    status: stocks.length > 0 ? "ok" : "partial",
    fetched_at: fetchedAt,
    primary_source: HISTORY_ARCHIVE_SOURCE,
    used_sources: [HISTORY_ARCHIVE_SOURCE],
    evidence,
    extra: {
      endpoint: endpointMetaOf(opts.repoRoot),
      archive_derived: true,
      source_date: cov.source_date ?? iso,
      date: iso,
      total_records: stocks.length,
      note: extraNote,
      ...(stocks.length === 0 ? { degraded: emptyNote } : {}),
      raw_binding: useDuck ? "duckdb-lhb" : "archive-pack",
      raw_ref: rawRel,
    },
    errors: [],
    missing: [],
  };
  return {
    envelope,
    exit_code: 0,
    out_dir: rawRel,
    duration_ms: Date.now() - t0,
    stderr_tail: "",
    cached: true,
    fetched_at: fetchedAt,
  };
}

// ---------------------------------------------------------------- DuckDB 历史三池 / 情绪端点
type PoolEndpointId = "em_zt_pool" | "em_zb_pool" | "em_dt_pool" | "em_yzt_pool";

interface PoolFieldSpec {
  key: string;
  field: string;
  unit: string;
}

const POOL_SPECS: Record<PoolEndpointId, { table: string; prefix: string; countField: string; specs: PoolFieldSpec[] }> = {
  em_zt_pool: {
    table: "zt_pool",
    prefix: "limit_up_pool",
    countField: "limit_up_pool_count",
    specs: [
      { key: "pct", field: "pool_change_pct", unit: "%" },
      { key: "limit_days", field: "pool_limit_days", unit: "板" },
      { key: "seal_fund", field: "pool_seal_fund", unit: "元" },
      { key: "break_times", field: "pool_break_times", unit: "次" },
      { key: "turnover", field: "pool_turnover", unit: "%" },
      { key: "price", field: "pool_price", unit: "元" },
      { key: "amount", field: "pool_amount", unit: "元" },
      { key: "float_cap", field: "pool_float_cap", unit: "元" },
    ],
  },
  em_zb_pool: {
    table: "zb_pool",
    prefix: "break_board_pool",
    countField: "break_board_pool_count",
    specs: [
      { key: "pct", field: "pool_change_pct", unit: "%" },
      { key: "break_times", field: "pool_break_times", unit: "次" },
      { key: "turnover", field: "pool_turnover", unit: "%" },
      { key: "amplitude", field: "pool_amplitude", unit: "%" },
    ],
  },
  em_dt_pool: {
    table: "dt_pool",
    prefix: "limit_down_pool",
    countField: "limit_down_pool_count",
    specs: [
      { key: "pct", field: "pool_change_pct", unit: "%" },
      { key: "dt_days", field: "pool_limit_down_days", unit: "天" },
      { key: "seal_fund", field: "pool_seal_fund", unit: "元" },
      { key: "open_times", field: "pool_open_times", unit: "次" },
    ],
  },
  em_yzt_pool: {
    table: "zt_pool",
    prefix: "yesterday_limit_up_pool",
    countField: "yesterday_limit_up_pool_count",
    specs: [
      { key: "pct", field: "pool_change_pct", unit: "%" },
      { key: "y_limit_days", field: "pool_y_limit_days", unit: "板" },
      { key: "turnover", field: "pool_turnover", unit: "%" },
    ],
  },
};

interface PoolEndpointRow {
  code: string;
  name: string;
  industry: string;
  zt_stat: string;
  first_seal: string;
  values: Record<string, number | null>;
}

function formatSealHms(raw: string): string {
  const s = raw.trim();
  if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  const digits = s.replaceAll(":", "");
  if (/^\d{5,6}$/.test(digits)) {
    const p = digits.padStart(6, "0");
    return `${p.slice(0, 2)}:${p.slice(2, 4)}:${p.slice(4)}`;
  }
  return s;
}

function poolRowsFromDuck(
  endpoint: PoolEndpointId,
  rows: DuckPoolRow[],
  industryMap: Map<string, string>,
  iso: string,
): PoolEndpointRow[] {
  return rows.map((r) => {
    const ind = r.industry || industryMap.get(r.code) || "未分类";
    const seal = formatSealHms(r.seal);
    const stat = r.ztStat || (r.boards !== null ? `${r.boards}板` : "");
    let values: Record<string, number | null>;
    if (endpoint === "em_zt_pool") {
      values = {
        pct: r.pct,
        limit_days: r.boards,
        seal_fund: r.sealFund,
        break_times: r.broken,
        turnover: r.turnover,
        price: r.price,
        amount: r.amountWan !== null ? round2(r.amountWan * 10000) : null,
        float_cap: r.floatCap,
      };
    } else if (endpoint === "em_zb_pool") {
      values = { pct: r.pct, break_times: r.broken, turnover: r.turnover, amplitude: null };
    } else if (endpoint === "em_dt_pool") {
      values = { pct: r.pct, dt_days: r.boards, seal_fund: r.sealFund, open_times: r.broken };
    } else {
      values = { pct: r.pct, y_limit_days: r.boards, turnover: r.turnover };
    }
    return { code: r.code, name: r.name, industry: ind, zt_stat: stat, first_seal: seal, values };
  });
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function poolFetchedAt(covBuiltAt: string | null, now: Date): string {
  return fetchedAtOf(covBuiltAt, now);
}

function buildPoolEnvelope(
  endpoint: PoolEndpointId | "em_limit_up_sentiment",
  iso: string,
  rows: PoolEndpointRow[],
  args: Record<string, unknown>,
  fetchedAt: string,
  opts: { counts?: { zt: number; zb: number; dt: number }; table?: string; degraded?: string } = {},
): FetchResult {
  const t0 = Date.now();
  const evidence: ArchiveDragonTigerEvidence[] = [];
  const missing: unknown[] = [];
  const rawRel = `astock.db#${opts.table ?? "pools"}`;
  const endpointText = `DuckDB ${opts.table ?? "pools"} → ${endpoint}`;
  const push = (
    field: string,
    value: number,
    unit: string,
    currency: ArchiveDragonTigerEvidence["currency"],
    recordKey?: string,
    note?: string,
  ) => {
    const ev: ArchiveDragonTigerEvidence = {
      id: evidenceId(field, iso, recordKey, { endpointText, script: endpoint }),
      symbol: "MARKET",
      market: "CN",
      field,
      value,
      unit,
      currency,
      period: iso,
      as_of: iso,
      source: HISTORY_ARCHIVE_SOURCE,
      endpoint: endpointText,
      fetched_at: fetchedAt,
      adjustment: "not_applicable",
      raw_ref: null,
    };
    if (recordKey !== undefined) ev.record_key = recordKey;
    if (note !== undefined && note !== "") ev.note = note;
    evidence.push(ev);
  };

  if (endpoint === "em_limit_up_sentiment") {
    const c = opts.counts ?? { zt: rows.length, zb: 0, dt: 0 };
    push("limit_up_count", c.zt, "只", "n/a");
    push("break_board_count", c.zb, "只", "n/a");
    push("limit_down_count", c.dt, "只", "n/a");
    const degraded = opts.degraded ?? (c.zt === 0 ? "当日涨停池为空(定稿)" : undefined);
    const envelope: Record<string, unknown> = {
      script: endpoint,
      symbol: "MARKET",
      market: "CN",
      status: c.zt === 0 ? "partial" : "ok",
      fetched_at: fetchedAt,
      primary_source: HISTORY_ARCHIVE_SOURCE,
      used_sources: [HISTORY_ARCHIVE_SOURCE],
      evidence,
      extra: { date: iso, archive_derived: true, raw_binding: "duckdb", ...(degraded ? { degraded } : {}) },
      errors: [],
      missing: [],
    };
    return {
      envelope,
      exit_code: 0,
      out_dir: rawRel,
      duration_ms: Date.now() - t0,
      stderr_tail: "",
      cached: true,
      fetched_at: fetchedAt,
    };
  }

  const spec = POOL_SPECS[endpoint];
  const limitRaw = Number(args.limit ?? 1000);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.trunc(limitRaw)) : 1000;
  push(spec.countField, rows.length, "只", "n/a");
  const shown = rows.slice(0, limit);
  for (const r of shown) {
    const note = `${r.code} ${r.name} ${r.industry} ${r.zt_stat} 首封 ${r.first_seal}`;
    for (const s of spec.specs) {
      const v = r.values[s.key];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      const isMoney = s.unit.endsWith("元");
      push(s.field, v, s.unit, isMoney ? "CNY" : "n/a", r.code, note);
    }
  }
  let status: "ok" | "partial" = "ok";
  const extra: Record<string, unknown> = {
    pool: spec.prefix,
    date: iso,
    archive_derived: true,
    raw_binding: "duckdb",
  };
  if (rows.length > limit) {
    status = "partial";
    extra.rows_total = rows.length;
    extra.rows_returned = limit;
    missing.push({
      field: spec.specs[0]!.field,
      period: iso,
      reason: `池里 ${rows.length} 只,只放了前 ${limit} 只的明细`,
    });
  }
  if (rows.length === 0) {
    status = "partial";
    extra.degraded = opts.degraded ?? "池为空(当日无记录或均为 ST 默认已排除)";
  } else if (opts.degraded) {
    extra.degraded = opts.degraded;
  }
  const envelope: Record<string, unknown> = {
    script: endpoint,
    symbol: "MARKET",
    market: "CN",
    status,
    fetched_at: fetchedAt,
    primary_source: HISTORY_ARCHIVE_SOURCE,
    used_sources: [HISTORY_ARCHIVE_SOURCE],
    evidence,
    extra,
    errors: [],
    missing,
  };
  return {
    envelope,
    exit_code: 0,
    out_dir: rawRel,
    duration_ms: Date.now() - t0,
    stderr_tail: "",
    cached: true,
    fetched_at: fetchedAt,
  };
}

async function archivePoolEndpoint(
  dataRoot: string,
  endpoint: string,
  iso: string,
  args: Record<string, unknown>,
  now: Date,
  signal?: AbortSignal,
): Promise<FetchResult | null> {
  if (!isDuckDbHistoryEnabled()) return null;
  const o = qopts(signal, now);
  const required = historyRequiredTablesForEndpoint(endpoint) ?? [];
  const policy = await loadHistoryPolicy(required, now, o);
  const decision = policy.decision(iso, required);
  if (decision.error_code) {
    throw new HistoryDbError(decision.error_code, decision.error_message ?? "历史数据库不可用");
  }
  if (!decision.settled) return null;
  const cov = await historyCoverage(dataRoot, o);
  if (!cov.available) {
    if (cov.error_code) throw new HistoryDbError(cov.error_code, cov.reason ?? "历史数据库不可用");
    return null;
  }
  const fetchedAt = poolFetchedAt(cov.built_at, now);
  try {
    if (endpoint === "em_limit_up_sentiment") {
      const snap = await loadDailySnapshot(iso, o);
      const [zt, zb, dt] = await Promise.all([
        loadDuckPool("zt_pool", iso, snap, o),
        loadDuckPool("zb_pool", iso, snap, o),
        loadDuckPool("dt_pool", iso, snap, o),
      ]);
      for (const [name, data] of [["zt_pool", zt], ["zb_pool", zb], ["dt_pool", dt]] as const) {
        if (!data.exists) throw new HistoryDbError("unavailable", `历史数据库缺少表 ${name}`);
        if (!data.covered) return null;
      }
      return buildPoolEnvelope(endpoint, iso, [], args, fetchedAt, {
        counts: { zt: zt.rows.length, zb: zb.rows.length, dt: dt.rows.length },
        table: "zt_pool/zb_pool/dt_pool",
      });
    }
    if (!POOL_ENDPOINTS.has(endpoint)) return null;
    const poolEndpoint = endpoint as PoolEndpointId;
    if (poolEndpoint === "em_yzt_pool") {
      if (!(await duckHasTable("daily", o))) {
        throw new HistoryDbError("unavailable", "历史数据库缺少表 daily");
      }
      const prevRow = await duckQueryOne(
        `SELECT strftime(trade_date, '%Y-%m-%d') AS d
           FROM trading_calendar
          WHERE trade_date < CAST(? AS DATE)
          ORDER BY trade_date DESC LIMIT 1`,
        [iso],
        o,
      );
      const prevIso = normalizeHistoryDate(prevRow?.d === undefined ? null : String(prevRow.d));
      if (!prevIso) {
        return buildPoolEnvelope(poolEndpoint, iso, [], args, fetchedAt, {
          table: "zt_pool",
          degraded: "历史交易日历缺少上一交易日,昨日涨停池无法计算",
        });
      }
      const prevSnap = await loadDailySnapshot(prevIso, o);
      const prevZt = await loadDuckPool("zt_pool", prevIso, prevSnap, o);
      if (!prevZt.exists) throw new HistoryDbError("unavailable", "历史数据库缺少表 zt_pool");
      if (!prevZt.covered) {
        return buildPoolEnvelope(poolEndpoint, iso, [], args, fetchedAt, {
          table: "zt_pool",
          degraded: `前一交易日 ${prevIso} 不在历史库 zt_pool 覆盖范围内`,
        });
      }
      const dailyRows = await duckQuery(
        "SELECT code, close, pct_chg, turnover_rate, amplitude FROM daily WHERE trade_date = CAST(? AS DATE)",
        [iso],
        o,
      );
      const byCode = new Map<string, { close: number | null; pct: number | null; turnover: number | null; amplitude: number | null }>();
      for (const r of dailyRows) {
        byCode.set(String(r.code ?? "").trim(), {
          close: finiteNumber(r.close),
          pct: finiteNumber(r.pct_chg),
          turnover: finiteNumber(r.turnover_rate),
          amplitude: finiteNumber(r.amplitude),
        });
      }
      const industry = prevZt.rows.length
        ? await loadIndustryMap(prevZt.rows.map((r) => r.code), prevIso, o)
        : new Map<string, string>();
      const rows: PoolEndpointRow[] = prevZt.rows.map((r) => {
        const cur = byCode.get(r.code);
        return {
          code: r.code,
          name: r.name,
          industry: r.industry || industry.get(r.code) || "未分类",
          zt_stat: r.ztStat,
          first_seal: formatSealHms(r.seal),
          values: { pct: cur?.pct ?? null, y_limit_days: r.boards, turnover: cur?.turnover ?? null },
        };
      });
      const degraded = rows.length === 0
        ? "前一交易日涨停池为空(定稿)"
        : dailyRows.length === 0
          ? `目标日 ${iso} 的 daily 无行情,涨跌幅/换手率为空`
          : undefined;
      return buildPoolEnvelope(poolEndpoint, iso, rows, args, fetchedAt, {
        table: "zt_pool",
        ...(degraded ? { degraded } : {}),
      });
    }
    const table = POOL_SPECS[poolEndpoint].table as "zt_pool" | "zb_pool" | "dt_pool";
    const snap = await loadDailySnapshot(iso, o);
    const data = await loadDuckPool(table, iso, snap, o);
    if (!data.exists) throw new HistoryDbError("unavailable", `历史数据库缺少表 ${table}`);
    if (!data.covered) return null;
    const industry = data.rows.length
      ? await loadIndustryMap(data.rows.map((r) => r.code), iso, o)
      : new Map<string, string>();
    const rows = poolRowsFromDuck(poolEndpoint, data.rows, industry, iso);
    return buildPoolEnvelope(poolEndpoint, iso, rows, args, fetchedAt, { table });
  } catch (e) {
    throw unavailableError(e, "读取历史池/情绪失败");
  }
}

/**
 * 历史端点分流入口:
 * - `em_daily_dragon_tiger`: trade_date 的历史日期读本地历史龙虎榜;
 * - DuckDB 模式下额外支持 `em_zt_pool` / `em_zb_pool` / `em_dt_pool` / `em_yzt_pool` /
 *   `em_limit_up_sentiment` 的 `date` / `trade_date` / `date_compact`(YYYYMMDD/YYYY-MM-DD)
 *   历史/今日已定稿且覆盖的日期;未定稿(今日盘中/DB 未写入)/未覆盖返回 null。fresh 不再绕过本地 DB。
 * 命中时返回与 `fetchEndpoint` 的 `FetchResult` 兼容的对象(null = 不适用,继续原路径)。
 */
export async function historyEndpointResult(
  ctxOrDataRoot: DataRootArg,
  endpoint: string,
  args?: Record<string, unknown> | null,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<FetchResult | null> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  if (isShortlineLocalEndpoint(endpoint)) {
    return (await runShortlineLocalEndpoint(ctxOrDataRoot as Parameters<typeof runShortlineLocalEndpoint>[0], endpoint, args, now, signal)) as FetchResult | null;
  }
  const { dataRoot, repoRoot } = resolveRoot(ctxOrDataRoot);
  if (endpoint === ENDPOINT) {
    const rawDate = args.trade_date;
    if (typeof rawDate !== "string" || rawDate.trim() === "") return null;
    return archiveDailyDragonTiger(dataRoot, rawDate, {
      limit: args.limit,
      minNetBuy: args.min_net_buy,
      now,
      repoRoot,
      signal,
    });
  }
  if (isDuckDbHistoryEnabled() && POOL_ENDPOINTS.has(endpoint)) {
    const rawDate = typeof args.date === "string"
      ? args.date
      : typeof args.trade_date === "string"
        ? args.trade_date
        : typeof args.date_compact === "string"
          ? args.date_compact
          : "";
    if (rawDate.trim() === "") return null;
    const iso = normalizeHistoryDate(rawDate);
    if (!iso) return null;
    return archivePoolEndpoint(dataRoot, endpoint, iso, args, now, signal);
  }
  return null;
}
