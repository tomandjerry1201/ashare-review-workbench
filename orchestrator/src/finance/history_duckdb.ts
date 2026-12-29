/**
 * 历史行情 DuckDB 只读连接层(纯异步、非阻塞):
 * - 路径由环境变量 ASTOCK_HISTORY_DB 指定(绝对/相对路径均按当前工作目录解析);
 * - 使用 @duckdb/node-api 的原生异步 API(instance.create / connect / runAndReadAll / interrupt),
 *   不再使用 worker + 共享内存同步等待桥,主线程事件循环在查询期间保持可响应;
 * - 只读打开(READ_ONLY),默认 memory_limit=256MB、threads=2(环境变量可配);
 * - 单连接串行队列;打开 single-flight;查询支持 AbortSignal 与超时(默认 12s,可配);
 *   超时/取消时调用 connection.interrupt() 并丢弃该连接,下次调用自动重开;
 * - 跨进程锁冲突 / 维护窗口分别归类为 locked / maintenance;打开/查询失败做短时负缓存(默认 6s);
 * - 路径逐级检查符号链接;错误信息不暴露本机绝对路径(替换为 <history-db>/<history-dir>)。
 */
import fs from "node:fs";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue } from "@duckdb/node-api";
import { logSlowDuckQuery, recordDuckDbOpen, recordDuckDbQuery, slowQueryThresholdMs } from "../observability.ts";
import { registerShutdownHook } from "../shutdown.ts";

export const HISTORY_DB_ENV = "ASTOCK_HISTORY_DB";
export const HISTORY_LOCK_ENV = "ASTOCK_HISTORY_LOCK_FILE";
export const MAINTENANCE_LOCK_SUFFIX = ".maintenance.lock";
const OPEN_TIMEOUT_DEFAULT_MS = 10_000;
const QUERY_TIMEOUT_DEFAULT_MS = 12_000;
const NEGATIVE_TTL_DEFAULT_MS = 6_000;
const DEFAULT_MEMORY_LIMIT = "256MB";
const DEFAULT_THREADS = 2;
const MAINTENANCE_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

export type DuckParam = DuckDBValue;
export type DuckRow = Record<string, unknown>;

export type HistoryDbErrorCode = "locked" | "maintenance" | "unavailable" | "timeout" | "aborted" | "query";

export class HistoryDbError extends Error {
  readonly code: HistoryDbErrorCode;
  constructor(code: HistoryDbErrorCode, message: string) {
    super(message);
    this.name = "HistoryDbError";
    this.code = code;
  }
}

export interface DuckQueryOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface OpenConn {
  path: string;
  realPath: string;
  mtimeMs: number;
  size: number;
  generation: number;
  instance: DuckDBInstance;
  connection: DuckDBConnection;
  closed: boolean;
  dirty: boolean;
  queryActive: boolean;
}

interface NegativeEntry {
  path: string;
  at: number;
  error: HistoryDbError;
  stamp: string;
}

interface MetaCache {
  key: string;
  tables?: Set<string>;
  columns: Map<string, Set<string>>;
}

let connState: OpenConn | null = null;
let opening: { path: string; epoch: number; promise: Promise<OpenConn> } | null = null;
let openGeneration = 0;
let stateEpoch = 0;
let negative: NegativeEntry | null = null;
let metaCache: MetaCache = { key: "", columns: new Map() };
let chain: Promise<unknown> = Promise.resolve();
let lastFailure: { code: HistoryDbErrorCode; message: string; at: number } | null = null;
let lastSuccessAt: number | null = null;

/** 配置的历史 DuckDB 路径;未设置/空白返回 null(走旧 .local/history SQLite 回退)。 */
export function historyDuckDbPath(): string | null {
  const raw = process.env[HISTORY_DB_ENV];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return path.resolve(trimmed);
}

export function isDuckDbHistoryEnabled(): boolean {
  return historyDuckDbPath() !== null;
}

function envMs(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.max(Math.trunc(raw), min), max);
}

export function historyOpenTimeoutMs(): number {
  return envMs("ASTOCK_HISTORY_OPEN_TIMEOUT_MS", OPEN_TIMEOUT_DEFAULT_MS, 50, 120_000);
}

export function historyQueryTimeoutMs(): number {
  return envMs("ASTOCK_HISTORY_QUERY_TIMEOUT_MS", QUERY_TIMEOUT_DEFAULT_MS, 50, 120_000);
}

export function historyNegativeTtlMs(): number {
  return envMs("ASTOCK_HISTORY_NEG_TTL_MS", NEGATIVE_TTL_DEFAULT_MS, 10, 60_000);
}

function exportMemoryLimit(): string {
  const raw = process.env.ASTOCK_HISTORY_MEMORY_LIMIT?.trim();
  if (raw && /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB)?$/i.test(raw)) return raw;
  return DEFAULT_MEMORY_LIMIT;
}

function exportThreads(): string {
  const raw = Number(process.env.ASTOCK_HISTORY_THREADS);
  if (Number.isFinite(raw) && raw >= 1) return String(Math.min(8, Math.trunc(raw)));
  return String(DEFAULT_THREADS);
}

export function historyDuckDbOptions(): Record<string, string> {
  return {
    access_mode: "READ_ONLY",
    memory_limit: exportMemoryLimit(),
    threads: exportThreads(),
  };
}

/** 当前 DuckDB 连接代次(路径 + 文件 mtime/size + 打开次数);用于进程内元数据/结果缓存失效。 */
export function duckDbGeneration(): string {
  const p = historyDuckDbPath();
  if (!p) return "legacy";
  let statPart = "nostat";
  try {
    const st = fs.lstatSync(p);
    statPart = `${st.mtimeMs}:${st.size}`;
  } catch {
    statPart = "missing";
  }
  let real = p;
  try {
    real = fs.realpathSync(p);
  } catch {
    real = p;
  }
  return `${openGeneration}:${statPart}:${real}`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 去掉错误文本里的本机绝对路径;锁冲突改成统一的只读提示。 */
export function sanitizeHistoryError(e: unknown, dbPath: string | null = historyDuckDbPath()): string {
  let msg = errorMessage(e);
  if (dbPath) {
    msg = msg.split(dbPath).join("<history-db>");
    const dir = path.dirname(dbPath);
    if (dir && dir.length > 1) msg = msg.split(dir).join("<history-dir>");
  }
  msg = msg.replace(/\s+/g, " ").trim();
  if (/could not set lock|conflicting lock|database is locked|lock on file|write-write conflict|file is already open/i.test(msg)) {
    return "历史数据库被其他进程占用/锁定(只读连接不可用)";
  }
  return msg.slice(0, 160);
}

function isLockMessage(msg: string): boolean {
  return /could not set lock|conflicting lock|database is locked|lock on file|write-write conflict/i.test(msg);
}

function isFatalConnectionError(msg: string): boolean {
  return /connection disconnected|instance closed|database has been closed|could not set lock|conflicting lock|database is locked|lock on file|database has been closed|file is already open/i.test(
    msg,
  );
}

function mapDbError(e: unknown, dbPath: string | null): HistoryDbError {
  if (e instanceof HistoryDbError) return e;
  const raw = errorMessage(e);
  const msg = sanitizeHistoryError(e, dbPath);
  if (isLockMessage(raw)) return new HistoryDbError("locked", msg);
  if (/out of memory|out-of-memory|could not allocate|corrupt|invalid duckdb database|not a valid duckdb|io error|connection disconnected|instance closed|database has been closed|file is already open/i.test(raw)) {
    return new HistoryDbError("unavailable", msg);
  }
  return new HistoryDbError("query", msg);
}

export type DuckFileInspect =
  | { ok: true; path: string; mtimeMs: number; size: number }
  | { ok: false; reason: string; code: "missing" | "symlink" | "not_file" | "error" };

/** 逐级检查绝对路径的每一段是否存在符号链接;不存在的后缀不算错误(由调用方按 ENOENT 处理)。 */
function symlinkIssueInPath(absPath: string): string | null {
  const parsed = path.parse(absPath);
  const parts = absPath.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      return `无法检查历史数据路径: ${sanitizeHistoryError(e, absPath)}`;
    }
    if (st.isSymbolicLink()) return `历史数据路径包含符号链接: ${path.basename(cur)}`;
  }
  return null;
}

/** 检查配置的 DuckDB 文件:存在、普通文件、路径/文件非符号链接。 */
export function inspectHistoryDuckDbFile(dbPath: string | null = historyDuckDbPath()): DuckFileInspect {
  if (!dbPath) return { ok: false, reason: `未设置 ${HISTORY_DB_ENV}`, code: "missing" };
  const abs = path.resolve(dbPath);
  const linkIssue = symlinkIssueInPath(abs);
  if (linkIssue) return { ok: false, reason: linkIssue, code: "symlink" };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "历史数据库不存在", code: "missing" };
    return { ok: false, reason: `无法访问历史数据库: ${sanitizeHistoryError(e, dbPath)}`, code: "error" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "历史数据路径包含符号链接,拒绝访问", code: "symlink" };
  if (!st.isFile()) return { ok: false, reason: "不是普通文件", code: "not_file" };
  return { ok: true, path: abs, mtimeMs: st.mtimeMs, size: st.size };
}

/** 维护锁文件路径:默认与历史库同目录的 `<db>.maintenance.lock`(持久目录,非 /tmp);可用 ASTOCK_HISTORY_LOCK_FILE 覆盖。 */
export function historyMaintenanceLockPath(dbPath: string | null = historyDuckDbPath()): string | null {
  if (!dbPath) return null;
  const envPath = process.env[HISTORY_LOCK_ENV]?.trim();
  if (envPath) return path.resolve(envPath);
  return `${path.resolve(dbPath)}${MAINTENANCE_LOCK_SUFFIX}`;
}

export interface MaintenanceLockInfo {
  active: boolean;
  path: string | null;
  purpose?: string;
  pid?: number;
  started_at?: string;
  expires_at?: string;
  reason?: string;
}

/** 读取并判活维护锁文件(不修改文件)。 */
export function readHistoryMaintenanceLock(
  dbPath: string | null = historyDuckDbPath(),
  now = Date.now(),
): MaintenanceLockInfo {
  const lockPath = historyMaintenanceLockPath(dbPath);
  if (!lockPath) return { active: false, path: null };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { active: false, path: lockPath };
    return { active: false, path: lockPath, reason: `无法检查维护锁: ${sanitizeHistoryError(e, dbPath)}` };
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    return { active: false, path: lockPath, reason: "维护锁不是普通文件(忽略)" };
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object") {
    // 锁文件损坏但仍在默认有效期内:按维护中处理,避免把进行中的维护误判为可读
    const active = st.mtimeMs + MAINTENANCE_DEFAULT_TTL_MS > now;
    return {
      active,
      path: lockPath,
      ...(active ? { reason: "维护锁内容不可解析" } : { reason: "维护锁内容不可解析且已过期(忽略)" }),
    };
  }
  const expiresRaw = typeof parsed.expires_at === "string" ? Date.parse(parsed.expires_at) : NaN;
  const active = Number.isFinite(expiresRaw) ? expiresRaw > now : st.mtimeMs + MAINTENANCE_DEFAULT_TTL_MS > now;
  const out: MaintenanceLockInfo = { active, path: lockPath };
  if (typeof parsed.purpose === "string" && parsed.purpose.trim()) out.purpose = parsed.purpose.trim().slice(0, 120);
  if (typeof parsed.pid === "number" && Number.isFinite(parsed.pid)) out.pid = parsed.pid;
  if (typeof parsed.started_at === "string") out.started_at = parsed.started_at;
  if (typeof parsed.expires_at === "string") out.expires_at = parsed.expires_at;
  if (active) out.reason = out.purpose ? `维护中:${out.purpose}` : "维护中";
  return out;
}

function maintenanceError(info: MaintenanceLockInfo): HistoryDbError {
  const what = info.purpose ? `(${info.purpose})` : "";
  return new HistoryDbError("maintenance", `历史数据库维护窗口进行中${what},暂不可读`);
}

function currentFileStamp(dbPath: string): string {
  try {
    const st = fs.lstatSync(dbPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function recordFailure(dbPath: string, err: HistoryDbError): void {
  lastFailure = { code: err.code, message: err.message, at: Date.now() };
  if (err.code === "locked" || err.code === "maintenance" || err.code === "unavailable" || err.code === "timeout") {
    negative = { path: dbPath, at: Date.now(), error: err, stamp: currentFileStamp(dbPath) };
  }
}

function lookupNegative(dbPath: string): HistoryDbError | null {
  const n = negative;
  if (!n || n.path !== dbPath) return null;
  if (Date.now() - n.at > historyNegativeTtlMs()) {
    negative = null;
    return null;
  }
  if (n.error.code === "maintenance") {
    if (!readHistoryMaintenanceLock(dbPath).active) {
      negative = null;
      return null;
    }
  } else if (n.stamp !== currentFileStamp(dbPath)) {
    // 库文件已变化(维护完成/替换):不再沿用旧失败
    negative = null;
    return null;
  }
  return new HistoryDbError(n.error.code, n.error.message);
}

function clearNegative(): void {
  negative = null;
}

/** 查询/管理用状态(可供 /health 后续读取):最近一次成功/失败与维护窗口状态。 */
export interface HistoryDuckDbStatus {
  enabled: boolean;
  path: string | null;
  state: "disabled" | "uninitialized" | "ready" | "degraded";
  code: HistoryDbErrorCode | null;
  message: string | null;
  since: number | null;
  last_success_at: number | null;
  generation: string;
  maintenance: MaintenanceLockInfo | null;
}

export function historyDuckDbStatus(): HistoryDuckDbStatus {
  const p = historyDuckDbPath();
  if (!p) {
    return {
      enabled: false,
      path: null,
      state: "disabled",
      code: null,
      message: null,
      since: null,
      last_success_at: lastSuccessAt,
      generation: "legacy",
      maintenance: null,
    };
  }
  const maint = readHistoryMaintenanceLock(p);
  if (maint.active) {
    return {
      enabled: true,
      path: p,
      state: "degraded",
      code: "maintenance",
      message: maintenanceError(maint).message,
      since: lastFailure?.at ?? Date.now(),
      last_success_at: lastSuccessAt,
      generation: duckDbGeneration(),
      maintenance: maint,
    };
  }
  if (lastFailure && (negative === null || Date.now() - negative.at <= historyNegativeTtlMs())) {
    return {
      enabled: true,
      path: p,
      state: "degraded",
      code: lastFailure.code,
      message: lastFailure.message,
      since: lastFailure.at,
      last_success_at: lastSuccessAt,
      generation: duckDbGeneration(),
      maintenance: maint,
    };
  }
  return {
    enabled: true,
    path: p,
    state: connState && connState.path === p ? "ready" : "uninitialized",
    code: null,
    message: null,
    since: null,
    last_success_at: lastSuccessAt,
    generation: duckDbGeneration(),
    maintenance: maint,
  };
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function closeConnState(st: OpenConn): void {
  if (st.closed) return;
  st.closed = true;
  try {
    st.connection.disconnectSync();
  } catch {
    /* ignore */
  }
  try {
    st.instance.closeSync();
  } catch {
    /* ignore */
  }
}

function discardState(st: OpenConn | null): void {
  if (!st) return;
  if (connState === st) connState = null;
  st.dirty = true;
  if (!st.queryActive) closeConnState(st);
}

function guardOpen<T>(
  p: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timeoutMessage: string,
  abortMessage: string,
  dbPath: string | null,
  onLate: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const ok = (v: T) => {
      if (settled) {
        onLate(v);
        return;
      }
      settled = true;
      cleanup();
      resolve(v);
    };
    timer = setTimeout(() => fail(new HistoryDbError("timeout", timeoutMessage)), timeoutMs);
    timer.unref?.();
    p.then(ok, (e) => fail(mapDbError(e, dbPath)));
    if (signal) {
      onAbort = () => fail(new HistoryDbError("aborted", abortMessage));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function openState(dbPath: string, inspected: Extract<DuckFileInspect, { ok: true }>, opts: DuckQueryOptions): Promise<OpenConn> {
  const startedAt = Date.now();
  const mapOpenError = (e: unknown): Error => {
    const err = mapDbError(e, dbPath);
    recordDuckDbOpen(Date.now() - startedAt, false, err.code);
    return err;
  };
  const resetOpenError = (): Error => {
    const err = new HistoryDbError("unavailable", "历史数据库连接已重置");
    recordDuckDbOpen(Date.now() - startedAt, false, err.code);
    return err;
  };
  const epoch = stateEpoch;
  const timeoutMs = opts.timeoutMs ?? historyOpenTimeoutMs();
  const options = historyDuckDbOptions();
  const createP = DuckDBInstance.create(dbPath, options);
  let instance: DuckDBInstance;
  try {
    instance = await guardOpen(
      createP,
      timeoutMs,
      opts.signal,
      "历史数据库只读打开超时",
      "历史数据库打开已取消",
      dbPath,
      (late) => {
        try {
          late.closeSync();
        } catch {
          /* ignore */
        }
      },
    );
  } catch (e) {
    // 打开失败(含锁冲突/损坏/超时):按错误类型归类,绝不暴露绝对路径
    throw mapOpenError(e);
  }
  if (epoch !== stateEpoch) {
    try {
      instance.closeSync();
    } catch {
      /* ignore */
    }
    throw resetOpenError();
  }
  let connection: DuckDBConnection;
  try {
    const connectP = instance.connect();
    connection = await guardOpen(
      connectP,
      timeoutMs,
      opts.signal,
      "历史数据库只读连接超时",
      "历史数据库打开已取消",
      dbPath,
      (late) => {
        try {
          late.disconnectSync();
        } catch {
          /* ignore */
        }
      },
    );
  } catch (e) {
    try {
      instance.closeSync();
    } catch {
      /* ignore */
    }
    throw mapOpenError(e);
  }
  if (epoch !== stateEpoch) {
    try {
      connection.disconnectSync();
    } catch {
      /* ignore */
    }
    try {
      instance.closeSync();
    } catch {
      /* ignore */
    }
    throw resetOpenError();
  }
  openGeneration += 1;
  let realPath = dbPath;
  try {
    realPath = fs.realpathSync(dbPath);
  } catch {
    realPath = dbPath;
  }
  const st: OpenConn = {
    path: dbPath,
    realPath,
    mtimeMs: inspected.mtimeMs,
    size: inspected.size,
    generation: openGeneration,
    connection,
    instance,
    closed: false,
    dirty: false,
    queryActive: false,
  };
  lastSuccessAt = Date.now();
  lastFailure = null;
  recordDuckDbOpen(Date.now() - startedAt, true);
  return st;
}

async function ensureState(dbPath: string, opts: DuckQueryOptions): Promise<OpenConn> {
  const inspected = inspectHistoryDuckDbFile(dbPath);
  if (!inspected.ok) {
    throw new HistoryDbError("unavailable", inspected.reason);
  }
  if (connState && connState.path === dbPath && !connState.closed) {
    if (!connState.dirty && connState.mtimeMs === inspected.mtimeMs && connState.size === inspected.size) {
      return connState;
    }
    discardState(connState);
  } else if (connState) {
    discardState(connState);
  }
  if (opening && opening.path === dbPath) {
    return await opening.promise;
  }
  const epoch = stateEpoch;
  const promise = openState(dbPath, inspected, opts);
  opening = { path: dbPath, epoch, promise };
  try {
    const st = await promise;
    if (epoch === stateEpoch && !st.dirty && !st.closed) {
      connState = st;
    } else {
      discardState(st);
      throw new HistoryDbError("unavailable", "历史数据库连接已重置");
    }
    return st;
  } finally {
    if (opening?.promise === promise) opening = null;
  }
}

async function executeQuery(
  st: OpenConn,
  sql: string,
  params: DuckParam[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DuckRow[]> {
  if (signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
  st.queryActive = true;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  };
  const queryP = (async (): Promise<DuckRow[]> => {
    const reader = await st.connection.runAndReadAll(sql, params);
    try {
      return reader.getRowObjectsJson() as DuckRow[];
    } finally {
      try {
        reader.closeSync();
      } catch {
        /* ignore */
      }
    }
  })();
  // 超时/取消后 queryP 仍可能稍后 resolve/reject:始终接住它并在 settle 后收尾坏连接
  void queryP
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      st.queryActive = false;
      if (st.dirty) closeConnState(st);
    });
  try {
    const rows = await new Promise<DuckRow[]>((resolve, reject) => {
      const fail = (err: HistoryDbError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      timer = setTimeout(() => {
        st.dirty = true;
        if (connState === st) connState = null;
        try {
          st.connection.interrupt();
        } catch {
          /* ignore */
        }
        fail(new HistoryDbError("timeout", "历史数据库查询超时(可能被维护写入进程锁定)"));
      }, timeoutMs);
      timer.unref?.();
      if (signal) {
        onAbort = () => {
          if (settled) return;
          st.dirty = true;
          if (connState === st) connState = null;
          try {
            st.connection.interrupt();
          } catch {
            /* ignore */
          }
          fail(new HistoryDbError("aborted", "历史数据库查询已取消"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queryP.then(
        (rows) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(rows);
        },
        (e) => {
          fail(mapDbError(e, st.path));
        },
      );
    });
    lastSuccessAt = Date.now();
    lastFailure = null;
    return rows;
  } catch (e) {
    const err = mapDbError(e, st.path);
    if (err.code === "locked" || err.code === "timeout" || err.code === "aborted" || isFatalConnectionError(errorMessage(e))) {
      discardState(st);
    }
    throw err;
  }
}

/** 异步执行一条只读 SQL(支持 AbortSignal 与单次超时),返回全部行(JSON 安全值)。 */
export async function duckQuery(
  sql: string,
  params: DuckParam[] = [],
  opts: DuckQueryOptions = {},
): Promise<DuckRow[]> {
  if (opts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
  const dbPath = historyDuckDbPath();
  if (!dbPath) {
    recordDuckDbQuery(0, "unavailable");
    throw new HistoryDbError("unavailable", `未设置 ${HISTORY_DB_ENV}`);
  }
  const maint = readHistoryMaintenanceLock(dbPath);
  if (maint.active) {
    const err = maintenanceError(maint);
    recordFailure(dbPath, err);
    recordDuckDbQuery(0, err.code);
    throw err;
  }
  const cachedFail = lookupNegative(dbPath);
  if (cachedFail) {
    recordDuckDbQuery(0, cachedFail.code);
    throw cachedFail;
  }
  return enqueue(async () => {
    const startedAt = Date.now();
    const recordQueryOutcome = (outcome: string, rows?: number): void => {
      const durationMs = Math.max(0, Date.now() - startedAt);
      recordDuckDbQuery(durationMs, outcome);
      const threshold = slowQueryThresholdMs();
      if (durationMs >= threshold) {
        logSlowDuckQuery({
          duration_ms: durationMs,
          threshold_ms: threshold,
          outcome,
          ...(rows !== undefined ? { rows } : {}),
        });
      }
    };
    if (opts.signal?.aborted) throw new HistoryDbError("aborted", "历史数据库查询已取消");
    const currentPath = historyDuckDbPath();
    if (!currentPath) throw new HistoryDbError("unavailable", `未设置 ${HISTORY_DB_ENV}`);
    const maintNow = readHistoryMaintenanceLock(currentPath);
    if (maintNow.active) {
      const err = maintenanceError(maintNow);
      recordFailure(currentPath, err);
      recordQueryOutcome(err.code);
      throw err;
    }
    const negNow = lookupNegative(currentPath);
    if (negNow) {
      recordQueryOutcome(negNow.code);
      throw negNow;
    }
    let st: OpenConn;
    try {
      st = await ensureState(currentPath, opts);
    } catch (e) {
      const err = mapDbError(e, currentPath);
      recordFailure(currentPath, err);
      recordQueryOutcome(err.code);
      throw err;
    }
    try {
      const rows = await executeQuery(
        st,
        sql,
        params,
        opts.timeoutMs ?? historyQueryTimeoutMs(),
        opts.signal,
      );
      clearNegative();
      recordQueryOutcome("ok", rows.length);
      return rows;
    } catch (e) {
      const err = mapDbError(e, currentPath);
      if (err.code !== "aborted") recordFailure(currentPath, err);
      recordQueryOutcome(err.code);
      throw err;
    }
  });
}

/** 兼容导出:默认超时、无 signal。 */
export async function duckAll(sql: string, ...params: DuckParam[]): Promise<DuckRow[]> {
  return duckQuery(sql, params);
}

export async function duckOne(sql: string, ...params: DuckParam[]): Promise<DuckRow | undefined> {
  return (await duckQuery(sql, params))[0];
}

export async function duckQueryOne(
  sql: string,
  params: DuckParam[] = [],
  opts: DuckQueryOptions = {},
): Promise<DuckRow | undefined> {
  return (await duckQuery(sql, params, opts))[0];
}

const TABLE_LIST_SQL =
  "SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' ORDER BY table_name";

function metaOf(): MetaCache {
  const key = duckDbGeneration();
  if (metaCache.key !== key) metaCache = { key, columns: new Map() };
  return metaCache;
}

export async function duckTables(opts: DuckQueryOptions = {}): Promise<Set<string>> {
  const m = metaOf();
  if (m.tables) return m.tables;
  const tables = new Set(
    (await duckQuery(TABLE_LIST_SQL, [], opts)).map((r) => String(r.table_name ?? "")),
  );
  // 首次查询会打开连接并推进 openGeneration:按查询后的代次写入缓存,避免首轮缓存立即失效
  metaOf().tables = tables;
  return tables;
}

export async function duckHasTable(table: string, opts: DuckQueryOptions = {}): Promise<boolean> {
  return (await duckTables(opts)).has(table);
}

export async function duckHasColumn(
  table: string,
  column: string,
  opts: DuckQueryOptions = {},
): Promise<boolean> {
  const m = metaOf();
  let cols = m.columns.get(table);
  if (!cols) {
    cols = new Set(
      (
        await duckQuery(
          "SELECT column_name FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = ?",
          [table],
          opts,
        )
      ).map((r) => String(r.column_name ?? "")),
    );
    metaOf().columns.set(table, cols);
  }
  return cols.has(column);
}

/** 清空元数据与结果缓存(测试/切换环境用);不关闭连接。 */
export function clearHistoryDuckDbCaches(): void {
  metaCache = { key: "", columns: new Map() };
  clearNegative();
  lastFailure = null;
}

async function drainAndClose(): Promise<void> {
  stateEpoch += 1;
  await chain.catch(() => undefined);
  const st = connState;
  connState = null;
  if (st) {
    st.dirty = true;
    if (!st.queryActive) closeConnState(st);
  }
  opening = null;
  clearNegative();
  lastFailure = null;
  openGeneration += 1;
  metaCache = { key: "", columns: new Map() };
}

/** 异步重置当前只读连接与缓存(测试/切换环境用);下次调用自动重开。 */
export async function resetHistoryDuckDb(): Promise<void> {
  await drainAndClose();
}

/** 异步关闭当前连接并等待队列排空。 */
export async function closeHistoryDuckDb(): Promise<void> {
  await drainAndClose();
}

// 模块被加载后才需要关闭钩子;API 退出流程无需为了关闭而加载本模块(避免加载原生绑定拖慢退出)。
registerShutdownHook("history_duckdb_close", () => closeHistoryDuckDb());
