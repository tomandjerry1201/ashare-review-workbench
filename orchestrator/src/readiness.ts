/**
 * 就绪检查:供 GET /health/ready 使用。
 *
 * 只做有界、无副作用的探测:
 * - SQLite: 已有连接或只读打开后执行一条小查询(不扫描大表,不迁移/创建文件);
 * - 历史库状态由调用方注入(核心层不直接依赖垂类模块);
 * - 磁盘剩余空间用 statfs;事件循环延迟用一次 setImmediate 采样;
 * - 返回值不包含任何本机路径、密钥或 query。
 */
import fs from "node:fs";

import { checkDbHealth, type DbHealth } from "./db.ts";
import { activeFetchProcessCount, queuedFetchProcessCount } from "./fetch_process.ts";
import { schedulerStatus } from "./notify.ts";

export interface HistoryReadiness {
  enabled: boolean;
  state: "disabled" | "uninitialized" | "ready" | "degraded";
  code?: string | null;
  file_ok?: boolean;
}

export interface SchedulerReadiness {
  running: boolean;
  last_tick_at?: string | null;
  last_tick_ok?: boolean | null;
}

export type CheckStatus = "ok" | "warn" | "skip" | "fail";

export interface ReadinessCheck {
  status: CheckStatus;
  detail?: string;
  code?: string;
  [key: string]: unknown;
}

export interface ReadinessResult {
  ok: boolean;
  status: "ready" | "degraded" | "not_ready";
  checks: Record<string, ReadinessCheck>;
  version: string;
}

export interface ReadinessInput {
  version: string;
  dataRoot: string;
  history?: HistoryReadiness;
  historyDir?: string | null;
  scheduler?: SchedulerReadiness;
  fetch?: { active: number; queued: number };
  eventLoopLagMs?: number;
  env?: NodeJS.ProcessEnv;
  dbHealth?: (dataRoot: string) => DbHealth;
  diskFreeBytes?: (dir: string) => number | null;
  now?: () => number;
}

export const DEFAULT_MIN_FREE_MB = 256;
export const DEFAULT_EVENT_LOOP_WARN_MS = 250;

function envNumber(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function readinessMinFreeBytes(env: NodeJS.ProcessEnv = process.env): number {
  return Math.trunc(envNumber(env, "VRA_READY_MIN_FREE_MB", DEFAULT_MIN_FREE_MB, 0, 1_000_000) * 1024 * 1024);
}

export function readinessEventLoopWarnMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.trunc(envNumber(env, "VRA_EVENT_LOOP_WARN_MS", DEFAULT_EVENT_LOOP_WARN_MS, 0, 60_000));
}

const HISTORY_CODES = new Set(["locked", "maintenance", "unavailable", "timeout", "aborted", "query"]);

function safeHistoryCode(code: string | null | undefined): string {
  const normalized = String(code ?? "").toLowerCase();
  return HISTORY_CODES.has(normalized) ? normalized : "unknown";
}

function defaultDiskFreeBytes(dir: string): number | null {
  try {
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

function pathIsDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** 一次 setImmediate 往返延迟,用于粗测事件循环是否被长时间阻塞。 */
export async function measureEventLoopLagMs(): Promise<number> {
  const start = performance.now();
  await new Promise<void>((resolve) => setImmediate(resolve));
  return Math.max(0, performance.now() - start);
}

/** 纯评估(可注入密度高的单元测试使用);collectReadiness 会先补齐实时输入。 */
export function evaluateReadiness(input: ReadinessInput): ReadinessResult {
  const env = input.env ?? process.env;
  const checks: Record<string, ReadinessCheck> = {};

  const dbHealth = (input.dbHealth ?? checkDbHealth)(input.dataRoot);
  if (dbHealth.ok) {
    checks.sqlite = { status: "ok", detail: dbHealth.detail };
  } else {
    checks.sqlite = {
      status: "fail",
      detail: dbHealth.detail === "busy" ? "busy" : dbHealth.detail === "corrupt" ? "corrupt" : "unavailable",
      ...(dbHealth.code ? { code: dbHealth.code } : {}),
    };
  }

  const history = input.history ?? { enabled: false, state: "disabled" };
  if (!history.enabled || history.state === "disabled") {
    checks.history_duckdb = { status: "skip", detail: "disabled" };
  } else if (history.state === "degraded") {
    const code = safeHistoryCode(history.code);
    checks.history_duckdb = { status: "warn", detail: `degraded_${code}`, state: "degraded", code };
  } else if (history.state === "ready") {
    checks.history_duckdb = { status: "ok", detail: "ready", state: "ready" };
  } else {
    const fileOk = history.file_ok !== false;
    checks.history_duckdb = fileOk
      ? { status: "ok", detail: "uninitialized", state: "uninitialized" }
      : { status: "warn", detail: "file_missing", state: "uninitialized" };
  }

  const thresholdBytes = readinessMinFreeBytes(env);
  const thresholdMb = Math.round(thresholdBytes / (1024 * 1024));
  if (!input.dataRoot || !pathIsDir(input.dataRoot)) {
    checks.disk = { status: "fail", detail: "data_root_unavailable", threshold_mb: thresholdMb };
  } else {
    const statFree = input.diskFreeBytes ?? defaultDiskFreeBytes;
    const dirs = [input.dataRoot];
    if (input.historyDir && input.historyDir !== input.dataRoot && pathIsDir(input.historyDir)) dirs.push(input.historyDir);
    let minFree: number | null = null;
    let seen = 0;
    for (const dir of dirs) {
      const free = statFree(dir);
      if (free === null || !Number.isFinite(free)) continue;
      seen += 1;
      minFree = minFree === null ? free : Math.min(minFree, free);
    }
    if (seen === 0 || minFree === null) {
      checks.disk = { status: "skip", detail: "unavailable", threshold_mb: thresholdMb };
    } else {
      const freeMb = Math.floor(minFree / (1024 * 1024));
      checks.disk = minFree < thresholdBytes
        ? { status: "warn", detail: "low_free_space", free_mb: freeMb, threshold_mb: thresholdMb }
        : { status: "ok", free_mb: freeMb, threshold_mb: thresholdMb };
    }
  }

  const scheduler = input.scheduler ?? { running: false };
  if (!scheduler.running) {
    checks.scheduler = { status: "skip", detail: "not_running", running: false };
  } else if (scheduler.last_tick_ok === false) {
    checks.scheduler = {
      status: "warn", detail: "last_tick_failed", running: true,
      last_tick_at: scheduler.last_tick_at ?? null,
    };
  } else {
    checks.scheduler = {
      status: "ok", running: true,
      last_tick_at: scheduler.last_tick_at ?? null,
      last_tick_ok: scheduler.last_tick_ok ?? null,
    };
  }

  const fetch = input.fetch ?? { active: 0, queued: 0 };
  checks.fetch_processes = { status: "ok", active: Math.max(0, fetch.active), queued: Math.max(0, fetch.queued) };

  const lagMs = Math.max(0, input.eventLoopLagMs ?? 0);
  const lagWarnMs = readinessEventLoopWarnMs(env);
  const roundedLag = Math.round(lagMs * 10) / 10;
  checks.event_loop = lagMs > lagWarnMs
    ? { status: "warn", detail: "high_lag", lag_ms: roundedLag, threshold_ms: lagWarnMs }
    : { status: "ok", lag_ms: roundedLag, threshold_ms: lagWarnMs };

  const statuses = Object.values(checks).map((c) => c.status);
  const status: ReadinessResult["status"] = statuses.includes("fail")
    ? "not_ready"
    : statuses.includes("warn") ? "degraded" : "ready";
  return { ok: status !== "not_ready", status, checks, version: input.version };
}

/** 采集实时输入并评估就绪状态。 */
export async function collectReadiness(input: Omit<ReadinessInput, "fetch" | "scheduler"> & {
  fetch?: { active: number; queued: number };
  scheduler?: SchedulerReadiness;
}): Promise<ReadinessResult> {
  const lag = input.eventLoopLagMs ?? await measureEventLoopLagMs();
  const sched = input.scheduler ?? schedulerStatus();
  return evaluateReadiness({
    ...input,
    fetch: input.fetch ?? { active: activeFetchProcessCount(), queued: queuedFetchProcessCount() },
    scheduler: sched,
    eventLoopLagMs: lag,
  });
}
