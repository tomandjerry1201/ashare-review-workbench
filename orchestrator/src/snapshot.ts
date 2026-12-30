/**
 * **取数快照层**(Core):页面打开时读上次的结果,不重新取数。
 *
 * 为什么要有它:每打开一个页面就把它依赖的端点全跑一遍,既慢又费钱,而绝大多数时候
 * 用户只是想再看一眼**上次看到的东西**。⇒ 默认读快照,要新数据由用户显式点刷新。
 *
 * 三层(照搬 Vibe Research 原版已经跑通的那套,不自己发明):
 *   ① 内存 TTL —— 同一次会话里连点几下不重复读盘
 *   ② 磁盘快照 —— **跨重启存活**,"上次打开是什么就是什么"
 *   ③ 显式刷新 —— 只有用户点了才真去取数,取到才覆盖快照
 *
 * 🔴 **拿旧数据必须说是旧的**。每份快照都带 `fetched_at`,调用方要把它显示出来 ——
 *    这个产品的全部信用建立在"每个数字都挂着资料期"上,拿三天前的数据冒充实时是自毁根基。
 * 🔴 **失败与空结果不写快照**。否则一次网络抖动会被记住,用户下次打开看到的是那次失败,
 *    而且再也不会自己好 —— 原版 `_cached` 的 `valid()` 就是干这个的。
 * ⚠️ `SNAPSHOT_SCHEMA` 是结构版本:信封结构变了就 +1,旧快照自动作废重取,
 *    不会拿新代码去读旧形状。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { openDb } from "./db.ts";
import { nowIso } from "./fsutil.ts";

/** 快照结构版本。**改了信封形状就 +1** —— 旧快照会被当成过期,重新取一次 */
export const SNAPSHOT_SCHEMA = 1;

/** 内存层存活时间:同一次会话里连点几下不重复读盘。磁盘层没有过期概念(那是用户点刷新的事) */
const MEM_TTL_MS = 60_000;

/**
 * partial 结果(上游明确说只取到一部分)可以写快照,但**不能当完整数据长期缓存**:
 *  - 作为正常缓存命中时最多存活 2 分钟(再久就必须重新取);
 *  - 上游失败时拿它兜底(显式 stale)最多 10 分钟;
 *  - 尚未定盘的 partial 更不允许被当成"完整全天数据"长期留在库里。
 */
export const PARTIAL_CACHE_TTL_MS = 120_000;
export const PARTIAL_MAX_STALE_MS = 10 * 60_000;
/** 实时/未定稿(provisional)快照同样只能短缓存,不能按端点长 TTL(如 86400s)长期命中。 */
export const PROVISIONAL_CACHE_TTL_MS = 120_000;
export const PROVISIONAL_MAX_STALE_MS = 10 * 60_000;
/** 普通快照在上游失败时允许作为 stale 兜底的最大年龄(默认 6 小时)。 */
export const SNAPSHOT_STALE_MAX_AGE_MS = 6 * 60 * 60_000;
/** 服务端可用环境变量覆盖 stale 兜底上限(0 = 关闭过期快照兜底)。 */
export function snapshotStaleMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.VRA_SNAPSHOT_STALE_MAX_AGE_MS);
  if (!Number.isFinite(raw) || raw < 0) return SNAPSHOT_STALE_MAX_AGE_MS;
  return Math.min(raw, 7 * 24 * 60 * 60_000);
}
/**
 * 端点未声明缓存上限、调用方也没给上限时的默认上限(默认 10 分钟)。
 * 以前这种情况等于「任意年龄都算命中」,几天前的旧快照会被当成正常缓存返回;
 * 现在统一按这个上限判断,可用环境变量覆盖(0 = 不再默认命中)。
 */
export const DEFAULT_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
export function snapshotDefaultMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_SNAPSHOT_MAX_AGE_MS;
  return Math.min(raw, 7 * 24 * 60 * 60_000);
}

/**
 * 取数一致性策略。**不能只有一个 `refresh: boolean`** ——
 * 那等于说"不刷新就接受任意年代的快照",对界面尚可,对 MCP / doctor / agent 都不成立:
 *  · MCP 的 schema 里没暴露刷新 ⇒ **它永远只能拿到旧快照**;
 *  · doctor 的网络探针读快照 ⇒ **把历史上的一次成功报成"当前网络健康"**。
 * (Codex 架构评审 arch-r1 §A)
 */
export type Consistency =
  | { mode: "cache_only"; max_age_ms?: number }         // 只读快照,没有就没有(离线 / 绝不联网)
  | { mode: "prefer_cache"; max_age_ms?: number }       // 有就用,可给时效上限
  | { mode: "fresh" };                                  // 必须真取(刷新 / 体检 / 正式研究运行)

export const DEFAULT_CONSISTENCY: Consistency = { mode: "prefer_cache" };

export interface Snapshot<T = unknown> {
  schema: number;
  key: string;
  endpoint: string;
  symbol: string;
  /** 取到这份数据的时刻。**必须显示给用户** */
  fetched_at: string;
  /** 可选来源命名空间 / 版本:同一查询换了数据来源(如本地库版本、旧来源)时不互相遮蔽 */
  namespace?: string;
  source?: string;
  version?: string | number;
  /** true = 这份快照来自上游的 partial 结果(只取到一部分);读取时按短 TTL / 短 stale 上限处理 */
  partial?: boolean;
  /** true = 来自实时/未定稿回退的 provisional 快照:即使键带历史日期也不当作不可变历史快照长期命中 */
  provisional?: boolean;
  payload: T;
}

/** 快照键 / 元数据可选的来源作用域。不传时行为与旧版一致(向后兼容)。 */
export interface SnapshotScope {
  namespace?: string;
  source?: string;
  version?: string | number;
}

export interface SnapshotMeta extends SnapshotScope {
  endpoint: string;
  symbol: string;
}

/** 判断快照是否为实时/未定稿的 provisional 快照。 */
export function isProvisionalSnapshot(snap: Snapshot | null | undefined): boolean {
  return snap?.provisional === true;
}

/** 判断快照是否为 partial(兼容新旧:新快照有 partial 标记,旧快照退回看信封 status)。 */
export function isPartialSnapshot(snap: Snapshot | null | undefined): boolean {
  if (!snap) return false;
  if (snap.partial === true) return true;
  const env = (snap.payload as { envelope?: { status?: unknown } } | null | undefined)?.envelope;
  return env?.status === "partial";
}

/** 进程内 TTL 缓存。键 = 规范化(realpath)数据根 + \0 + 快照键 —— 等价路径共用、不同数据根隔离。 */
const mem = new Map<string, { at: number; snap: Snapshot }>();

/** 数据根规范化:存在则取 realpath(等价路径共用同一份内存缓存)。 */
function rootKey(dataRoot: string): string {
  const resolved = path.resolve(dataRoot);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function memKeyOf(dataRoot: string, key: string): string {
  return `${rootKey(dataRoot)}\u0000${key}`;
}

function dbPathOf(dataRoot: string): string {
  return path.join(path.resolve(dataRoot), "data.sqlite3");
}

/** 主库或其伴随文件是符号链接 → 不读快照(库本身由 openDb 拒绝,这里保护内存命中路径)。 */
function dbIsSymlink(dataRoot: string): boolean {
  const dbPath = dbPathOf(dataRoot);
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) return true;
    } catch {
      /* 不存在 */
    }
  }
  return false;
}

function warnDb(where: string, error: unknown): void {
  const msg = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.warn(`[snapshot] ${where}快照数据库失败,按无快照处理(原库未改动):${msg}`);
}

/**
 * 递归规范化:对象按键名排序,数组保序(数组的顺序是语义的一部分)。
 * 🔴 只排第一层不够 —— `{a:{x:1,y:2}}` 与 `{a:{y:2,x:1}}` 是**同一个查询**,
 *    却会算出两把键、各存一份、互相看不见(Codex 架构评审 arch-r1 §A-2)。
 */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.keys(o).sort().reduce<Record<string, unknown>>((acc, k) => { acc[k] = canonical(o[k]); return acc; }, {});
  }
  return v;
}

/** 参数里明确表示日期 / 日期范围的字段;只规范这些字段,不碰其它字符串。 */
const DATE_ARG_KEYS = new Set(["date", "trade_date", "date_compact", "report_date", "start", "end"]);
/** 用来在键上留下「这份快照属于哪一天」的字段(优先单日,其次范围终点)。 */
const DATE_MARKER_KEYS = ["date", "trade_date", "date_compact", "report_date", "end"] as const;
const KEY_DATE_SUFFIX_RE = /@(\d{4}-\d{2}-\d{2})$/;

function validYmd(y: string, m: string, d: string): boolean {
  const year = Number(y), month = Number(m), day = Number(d);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/** 把 YYYYMMDD / YYYY-MM-DD 统一成 YYYY-MM-DD;不是合法日期就原样返回。 */
function normalizeDateValue(v: unknown): unknown {
  if (typeof v !== "string") return v;
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m && validYmd(m[1]!, m[2]!, m[3]!)) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m && validYmd(m[1]!, m[2]!, m[3]!)) return v;
  return v;
}

function normalizeSnapshotArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = DATE_ARG_KEYS.has(k) ? normalizeDateValue(v) : v;
  }
  return canonical(out) as Record<string, unknown>;
}

function dateMarkerOf(normalizedArgs: Record<string, unknown>): string | null {
  for (const k of DATE_MARKER_KEYS) {
    const v = normalizedArgs[k];
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && validYmd(v.slice(0, 4), v.slice(5, 7), v.slice(8, 10))) return v;
  }
  return null;
}

function scopeMaterial(scope?: SnapshotScope): string {
  if (!scope) return "";
  const parts: string[] = [];
  if (scope.namespace !== undefined && scope.namespace !== "") parts.push(`namespace=${scope.namespace}`);
  if (scope.source !== undefined && scope.source !== "") parts.push(`source=${scope.source}`);
  if (scope.version !== undefined && `${scope.version}` !== "") parts.push(`version=${scope.version}`);
  return parts.join("\u0001");
}

/** 从带有日期标记的快照键里读出它对应的日期(没有则 null)。 */
export function snapshotKeyDate(key: string): string | null {
  const m = KEY_DATE_SUFFIX_RE.exec(key);
  if (!m) return null;
  const d = m[1]!;
  return validYmd(d.slice(0, 4), d.slice(5, 7), d.slice(8, 10)) ? d : null;
}

/**
 * 快照键:端点 + 主体 + 参数(+ 可选来源作用域)。
 * 🔴 参数要进键 —— 同一个端点取不同参数是**不同的数据**,共用一把键会让用户看到别的查询的结果。
 * 常见日期参数先归一化成 YYYY-MM-DD,同一查询的两种写法共用一把键;
 * 带日期参数的键尾附 @YYYY-MM-DD,供判断「这是过去某天的不可变数据」。
 */
export function snapshotKey(endpoint: string, symbol: string, args?: Record<string, unknown>, scope?: SnapshotScope): string {
  const normalized = normalizeSnapshotArgs(args ?? {});
  const stable = JSON.stringify(normalized);
  const scopePart = scopeMaterial(scope);
  const h = crypto.createHash("sha256")
    .update(`${endpoint}\u0000${symbol}\u0000${stable}${scopePart ? `\u0000${scopePart}` : ""}`)
    .digest("hex")
    .slice(0, 12);
  // 前缀留可读的端点名,便于人工翻 .local/snapshots/ 时认得出来
  const base = `${endpoint.replace(/[^\w.-]/g, "_").slice(0, 40)}-${h}`;
  const date = dateMarkerOf(normalized);
  return date ? `${base}@${date}` : base;
}

/**
 * 校验快照键不会拼出目录穿越(与旧文件布局同一判据:拼成 `<key>.json` 后必须仍落在快照目录下)。
 * key 由 snapshotKey 生成;这里是第二道:别人换个方式造 key 也拼不出穿越。
 */
function assertKey(dataRoot: string, key: string): void {
  const dir = path.resolve(dataRoot, "snapshots");
  const abs = path.resolve(dir, `${key}.json`);
  if (path.dirname(abs) !== dir) throw new Error(`非法快照键:${JSON.stringify(key)}`);
}

type SnapshotRow = Record<string, unknown>;

/** 行 → Snapshot。结构版本不匹配或内容不合法一律当没有(调用方重新取)。 */
function parseSnapshot<T>(row: SnapshotRow): Snapshot<T> | null {
  if (Number(row.schema_version) !== SNAPSHOT_SCHEMA) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(String(row.payload ?? ""));
  } catch {
    return null;
  }
  // ⚠️ 读的是产品自己写的数据,但仍要查形状:用户可能手改过,也可能是上一个版本写的
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (s.schema !== SNAPSHOT_SCHEMA || typeof s.fetched_at !== "string") return null;
  if (s.partial !== undefined && typeof s.partial !== "boolean") return null;
  if (s.provisional !== undefined && typeof s.provisional !== "boolean") return null;
  for (const k of ["namespace", "source", "version"] as const) {
    if (s[k] !== undefined && typeof s[k] !== "string" && typeof s[k] !== "number") return null;
  }
  return s as unknown as Snapshot<T>;
}

function dbOrNull(dataRoot: string, where: string) {
  if (!fs.existsSync(dbPathOf(dataRoot))) return null;
  try {
    return openDb(dataRoot);
  } catch (e) {
    warnDb(where, e);
    return null;
  }
}

/** 实时/未定稿作用域名:带这些作用域的快照即使键带历史日期也不能当不可变历史快照。 */
const LIVE_NAMESPACES = new Set(["live", "realtime"]);

/** 键对应的日期早于今天(UTC 日历日)⇒ 它指向的过去某天数据,可按历史不可变数据处理。 */
function isHistoricalSnapshot(snap: Snapshot, nowMs: number): boolean {
  if (snap.provisional === true) return false;
  if (snap.namespace !== undefined && LIVE_NAMESPACES.has(String(snap.namespace))) return false;
  const d = snapshotKeyDate(snap.key);
  if (!d) return false;
  return d < new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * 这份快照按给定策略还能不能用。
 * @param endpointMaxAgeMs 端点自己声明的上限(注册表 `cache_max_age_sec`)。`0` = 从不缓存。
 * 优先级:端点上限(含 0)/调用方上限 > 默认上限(仅当两者都没给) > partial 短上限取最严;
 * 明确指向过去日期的快照(键尾 @YYYY-MM-DD 且早于今天)视为不可变历史数据,不受端点/默认上限约束,
 * 但调用方显式上限、partial 短上限与端点 0 仍然生效。
 */
export function snapshotUsable(snap: Snapshot | null, c: Consistency, endpointMaxAgeMs?: number | null, nowMs = Date.now()): boolean {
  if (!snap || c.mode === "fresh") return false;
  if (endpointMaxAgeMs === 0) return false;
  const fetched = Date.parse(snap.fetched_at);
  if (!Number.isFinite(fetched)) return false;
  const callerMax = c.mode === "cache_only" ? c.max_age_ms : c.mode === "prefer_cache" ? c.max_age_ms : undefined;
  const limits: number[] = [];
  // partial / provisional(实时未定稿)结果只允许很短的缓存窗口,不能被当成完整数据长期命中
  if (isPartialSnapshot(snap)) limits.push(PARTIAL_CACHE_TTL_MS);
  if (isProvisionalSnapshot(snap)) limits.push(PROVISIONAL_CACHE_TTL_MS);
  if (typeof callerMax === "number") limits.push(callerMax);
  if (!isHistoricalSnapshot(snap, nowMs)) {
    // 端点声明的上限**永远生效**,调用方放宽不了 —— 它是数据本身的性质(如 session_phase 随分钟变)
    if (typeof endpointMaxAgeMs === "number") limits.push(endpointMaxAgeMs);
    // 两端都没声明:用默认上限,不再「永远 true」(否则几天前的快照会被当成正常缓存)
    else if (typeof callerMax !== "number") limits.push(snapshotDefaultMaxAgeMs());
  }
  if (limits.length === 0) return true;
  const age = nowMs - fetched;
  return age <= Math.min(...limits);
}

export interface StaleSnapshotOptions {
  /** 端点自己声明的缓存上限(秒)。0 = 从不缓存 ⇒ 也不允许 stale 兜底 */
  endpointMaxAgeMs?: number | null;
  /** 调用方显式给出的时效上限(如 prefer_cache.max_age_ms);只能收紧,不能放宽 stale 兜底 */
  callerMaxAgeMs?: number;
  /** 普通快照 stale 兜底上限(默认读环境变量 / 6 小时) */
  maxAgeMs?: number;
  /** partial 快照 stale 兜底上限(默认 10 分钟,且不能超过上面的 maxAgeMs 若给了) */
  partialMaxAgeMs?: number;
  nowMs?: number;
}

/**
 * 上游失败 / 超时 / 熔断时,这份**过期**快照还能不能拿来兜底。
 * 与 snapshotUsable 分开:可用性判断(false 就重新取)和失败兜底(显式标 stale)是两件事。
 * 调用方显式 max_age 与 stale 上限取更严者:调用方说"最多接受 2 小时",失败时不能拿 3 小时前的旧数据顶替。
 */
export function snapshotStaleUsable(snap: Snapshot | null, opts: StaleSnapshotOptions = {}): boolean {
  if (!snap) return false;
  if (opts.endpointMaxAgeMs === 0) return false;
  const fetched = Date.parse(snap.fetched_at);
  if (!Number.isFinite(fetched)) return false;
  const age = (opts.nowMs ?? Date.now()) - fetched;
  if (age < 0) return false; // 未来时间戳不可信
  const baseMax = Math.min(
    opts.maxAgeMs ?? snapshotStaleMaxAgeMs(),
    typeof opts.callerMaxAgeMs === "number" ? opts.callerMaxAgeMs : Number.POSITIVE_INFINITY,
  );
  if (isPartialSnapshot(snap) || isProvisionalSnapshot(snap)) {
    const partialCap = opts.partialMaxAgeMs ?? PARTIAL_MAX_STALE_MS;
    const hardCap = isProvisionalSnapshot(snap) ? PROVISIONAL_MAX_STALE_MS : PARTIAL_MAX_STALE_MS;
    return age <= Math.min(baseMax, partialCap, hardCap);
  }
  return age <= baseMax;
}

/** 读快照。没有 / 结构版本对不上 / 内容损坏 → null(调用方去真取) */
export function readSnapshot<T = unknown>(dataRoot: string, key: string): Snapshot<T> | null {
  assertKey(dataRoot, key);
  if (dbIsSymlink(dataRoot)) return null;
  const mk = memKeyOf(dataRoot, key);
  const hit = mem.get(mk);
  if (hit && Date.now() - hit.at < MEM_TTL_MS) return hit.snap as Snapshot<T>;
  const db = dbOrNull(dataRoot, "读取");
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT key, endpoint, symbol, fetched_at, schema_version, payload FROM snapshots WHERE key = ?")
      .get(key) as SnapshotRow | undefined;
    if (!row) return null;
    const snap = parseSnapshot<T>(row);
    if (!snap) return null;
    mem.set(mk, { at: Date.now(), snap: snap as Snapshot });
    return snap;
  } catch (e) {
    warnDb("读取", e);
    return null;
  }
}

/**
 * 写快照。**只在这次真取到东西时调**。
 * @param valid 判断这次结果算不算"取到了"。返回 false 就不写 —— 一次失败不该被记住。
 */
export function writeSnapshot<T>(
  dataRoot: string,
  key: string,
  meta: SnapshotMeta,
  payload: T,
  valid: (p: T) => boolean,
  opts?: { partial?: boolean; provisional?: boolean },
): Snapshot<T> | null {
  if (!valid(payload)) return null;
  assertKey(dataRoot, key);
  // 信封自己标了 provisional(实时回退)时也必须按 provisional 存储,防止调用方忘了传 opts。
  const payloadProvisional =
    (payload as { envelope?: { extra?: { provisional?: unknown } } } | null | undefined)?.envelope?.extra?.provisional === true;
  const provisional = opts?.provisional === true || payloadProvisional;
  const snap: Snapshot<T> = {
    schema: SNAPSHOT_SCHEMA,
    key,
    endpoint: meta.endpoint,
    symbol: meta.symbol,
    fetched_at: nowIso(),
    ...(meta.namespace !== undefined ? { namespace: meta.namespace } : {}),
    ...(meta.source !== undefined ? { source: meta.source } : {}),
    ...(meta.version !== undefined ? { version: meta.version } : {}),
    ...(opts?.partial ? { partial: true } : {}),
    ...(provisional ? { provisional: true } : {}),
    payload,
  };
  const payloadText = JSON.stringify(snap);
  let db: ReturnType<typeof openDb>;
  try {
    db = openDb(dataRoot);
  } catch (e) {
    // 不写:本次结果照常返回,只是不留快照;符号链接/损坏的库不被覆盖
    warnDb("写入", e);
    return null;
  }
  try {
    db.prepare(
      "INSERT INTO snapshots (key, endpoint, symbol, fetched_at, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET endpoint = excluded.endpoint, symbol = excluded.symbol, " +
        "fetched_at = excluded.fetched_at, schema_version = excluded.schema_version, payload = excluded.payload",
    ).run(key, meta.endpoint, meta.symbol, snap.fetched_at, SNAPSHOT_SCHEMA, payloadText);
  } catch (e) {
    warnDb("写入", e);
    return null;
  }
  mem.set(memKeyOf(dataRoot, key), { at: Date.now(), snap: snap as Snapshot });
  return snap;
}

/** 列出现有快照(诊断 / 让界面显示"这一页的数据是什么时候的") */
export function listSnapshots(dataRoot: string): { key: string; endpoint: string; symbol: string; fetched_at: string }[] {
  if (dbIsSymlink(dataRoot)) return [];
  const db = dbOrNull(dataRoot, "列出");
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT key, endpoint, symbol, fetched_at FROM snapshots WHERE schema_version = ? AND json_valid(payload) " +
          "ORDER BY fetched_at DESC, key ASC",
      )
      .all(SNAPSHOT_SCHEMA) as SnapshotRow[];
    return rows.map((row) => ({
      key: String(row.key),
      endpoint: String(row.endpoint),
      symbol: String(row.symbol),
      fetched_at: String(row.fetched_at),
    }));
  } catch (e) {
    warnDb("列出", e);
    return [];
  }
}

/** 测试用:清空内存层(磁盘层/数据库不动) */
export function resetSnapshotMemory(): void {
  mem.clear();
}
