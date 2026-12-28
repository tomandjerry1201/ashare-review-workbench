/**
 * 优雅退出协调器(纯逻辑、依赖可注入,便于单测):
 *
 * 顺序:
 *  1. 停止接受新连接(server.close + 关闭空闲 keep-alive 连接)
 *  2. 停止定时调度器(等待正在跑的一拍收口)
 *  3. 中止在途 HTTP 请求与取数子进程、清理本机 Agent 资源
 *  4. 等待 server 关闭 / 子进程退出(受整体宽限约束)
 *  5. 关闭历史库连接(异步)
 *  6. 关闭 SQLite(WAL checkpoint)
 *  7. 退出码 0;超过 VRA_SHUTDOWN_GRACE_MS 仍未收口则强退(非零)并记录日志
 *
 * 幂等:重复信号返回同一 Promise,不会重复执行清理。任何步骤抛错都只记录并继续后续清理。
 */
import { logEvent, type LogLevel } from "./observability.ts";

export interface ShutdownServer {
  close(callback?: (error?: Error) => void): unknown;
  closeAllConnections?: () => void;
  closeIdleConnections?: () => void;
}

export type ShutdownLogger = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export interface ShutdownDeps {
  server?: ShutdownServer;
  abortRequests?: () => number;
  abortInFlight?: () => number;
  abortFetches?: () => number;
  waitFetches?: (timeoutMs: number) => Promise<boolean>;
  stopScheduler?: () => void | Promise<void>;
  cleanupLocalAgents?: () => number;
  closeHistoryDuckDb?: () => Promise<void>;
  closeAllDbs?: () => void;
  log?: ShutdownLogger;
  exit?: (code: number) => void;
  setExitCode?: (code: number) => void;
  graceMs?: number;
  now?: () => number;
}

export interface ShutdownResult {
  ok: boolean;
  forced: boolean;
  exitCode: number;
  duration_ms: number;
  aborted_requests?: number;
  aborted_fetches?: number;
  stopped?: string[];
  errors?: string[];
}

export interface ShutdownReason {
  kind: "signal" | "manual" | "test";
  signal?: string;
}

export interface ShutdownController {
  trigger(reason?: ShutdownReason): Promise<ShutdownResult>;
  isShuttingDown(): boolean;
  current(): Promise<ShutdownResult> | null;
}

export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

type ShutdownHook = () => void | Promise<void>;
const shutdownHooks = new Map<string, ShutdownHook>();

/**
 * 资源模块在自身被加载后注册关闭钩子(例如历史库连接层)。
 * API 进程退出时无需为了关闭资源而动态 import 重型模块(未加载就没有打开的连接)。
 */
export function registerShutdownHook(name: string, hook: ShutdownHook): () => void {
  shutdownHooks.set(name, hook);
  return () => {
    if (shutdownHooks.get(name) === hook) shutdownHooks.delete(name);
  };
}

export function getShutdownHook(name: string): ShutdownHook | undefined {
  return shutdownHooks.get(name);
}

export function shutdownGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.VRA_SHUTDOWN_GRACE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_SHUTDOWN_GRACE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SHUTDOWN_GRACE_MS;
  return Math.min(120_000, Math.max(100, Math.trunc(n)));
}

export function createGracefulShutdown(deps: ShutdownDeps): ShutdownController {
  const log = deps.log ?? logEvent;
  const now = deps.now ?? Date.now;
  const graceMs = deps.graceMs ?? shutdownGraceMs();

  let promise: Promise<ShutdownResult> | null = null;
  let forced = false;

  const safeLog = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    try {
      log(level, event, fields);
    } catch {
      /* 日志失败不影响退出 */
    }
  };

  const safeCall = (fn: (() => unknown) | undefined): unknown => {
    if (!fn) return undefined;
    try {
      return fn();
    } catch (error) {
      return { __error: error };
    }
  };

  const errorText = (error: unknown): string => {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
  };

  const start = (reason: ShutdownReason): Promise<ShutdownResult> => {
    const startedAt = now();
    safeLog("info", "shutdown_start", {
      reason: reason.kind,
      ...(reason.signal ? { signal: reason.signal } : {}),
      grace_ms: graceMs,
    });

    let timer: NodeJS.Timeout | undefined;
    let resolveForced: ((result: ShutdownResult) => void) | undefined;
    const forcedPromise = new Promise<ShutdownResult>((resolve) => { resolveForced = resolve; });

    timer = setTimeout(() => {
      if (forced) return;
      forced = true;
      safeLog("error", "shutdown_timeout", {
        reason: reason.kind,
        ...(reason.signal ? { signal: reason.signal } : {}),
        grace_ms: graceMs,
        elapsed_ms: Math.max(0, now() - startedAt),
      });
      // 超时兜底:先尽量终止连接 / 子进程 / Agent,再以非零退出码强退
      safeCall(() => deps.abortRequests?.());
      safeCall(() => deps.abortInFlight?.());
      safeCall(() => deps.abortFetches?.());
      safeCall(() => deps.server?.closeAllConnections?.());
      safeCall(() => deps.cleanupLocalAgents?.());
      safeCall(() => deps.setExitCode?.(1));
      safeCall(() => deps.exit?.(1));
      resolveForced?.({
        ok: false,
        forced: true,
        exitCode: 1,
        duration_ms: Math.max(0, now() - startedAt),
      });
    }, graceMs);

    const errorsFallback: string[] = [];
    const work = (async (): Promise<ShutdownResult> => {
      const errors: string[] = [];
      const stopped: string[] = [];

      const step = async <T>(name: string, fn: () => T | Promise<T>): Promise<T | undefined> => {
        if (forced) return undefined;
        try {
          const value = await fn();
          stopped.push(name);
          return value as T;
        } catch (error) {
          errors.push(name);
          safeLog("error", "shutdown_step_failed", { step: name, error: errorText(error) });
          return undefined;
        }
      };

      // 1. 停止接受新连接;空闲 keep-alive 立即关闭
      let serverClosed: Promise<void> = Promise.resolve();
      if (deps.server) {
        const server = deps.server;
        serverClosed = new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            resolve();
          };
          try {
            server.close(() => finish());
          } catch {
            finish();
          }
          try {
            server.closeIdleConnections?.();
          } catch {
            /* ignore */
          }
        });
        stopped.push("stop_accepting");
      }

      // 2. 停止定时调度器(同步调用 disposer 停止新拍,再等待正在跑的一拍收口)
      let schedulerStop: Promise<unknown> = Promise.resolve();
      if (deps.stopScheduler) {
        try {
          const pending = deps.stopScheduler();
          schedulerStop = Promise.resolve(pending)
            .then(() => { stopped.push("scheduler"); })
            .catch((error) => {
              errors.push("scheduler");
              safeLog("error", "shutdown_step_failed", { step: "scheduler", error: errorText(error) });
            });
        } catch (error) {
          errors.push("scheduler");
          safeLog("error", "shutdown_step_failed", { step: "scheduler", error: errorText(error) });
        }
      }

      // 3. 中止在途请求 / 取数子进程 / 本机 Agent
      if (forced) return { ok: false, forced: true, exitCode: 1, duration_ms: Math.max(0, now() - startedAt) };
      const abortedRequests = await step("abort_requests", () => deps.abortRequests?.() ?? 0) ?? 0;
      await step("abort_in_flight", () => deps.abortInFlight?.() ?? 0);
      const abortedFetches = await step("abort_fetches", () => deps.abortFetches?.() ?? 0) ?? 0;
      await step("cleanup_local_agents", () => deps.cleanupLocalAgents?.() ?? 0);

      // 4. 等待连接关闭 / 子进程退出 / 调度器收口(整体宽限由外层 timer 约束)
      const remainingMs = Math.max(1, graceMs - Math.max(0, now() - startedAt));
      const waits: Array<Promise<unknown>> = [serverClosed, schedulerStop];
      if (deps.waitFetches) waits.push(deps.waitFetches(remainingMs));
      await Promise.allSettled(waits);

      if (forced) {
        return { ok: false, forced: true, exitCode: 1, duration_ms: Math.max(0, now() - startedAt) };
      }

      // 5. 关闭历史库连接(异步排空队列)
      await step("close_history_db", () => deps.closeHistoryDuckDb?.());

      // 6. 关闭 SQLite(WAL checkpoint)
      await step("close_sqlite", () => deps.closeAllDbs?.());

      if (forced) {
        return { ok: false, forced: true, exitCode: 1, duration_ms: Math.max(0, now() - startedAt) };
      }

      return {
        ok: true,
        forced: false,
        exitCode: 0,
        duration_ms: Math.max(0, now() - startedAt),
        aborted_requests: abortedRequests,
        aborted_fetches: abortedFetches,
        stopped,
        ...(errors.length ? { errors } : {}),
      };
    })().catch((error): ShutdownResult => {
      errorsFallback.push(errorText(error));
      return { ok: false, forced: false, exitCode: 1, duration_ms: Math.max(0, now() - startedAt), errors: errorsFallback.slice() };
    });

    return Promise.race([work, forcedPromise]).then((result) => {
      if (result.forced) {
        safeLog("error", "shutdown_finished", {
          forced: true,
          exit_code: result.exitCode,
          duration_ms: result.duration_ms,
        });
        return result;
      }
      if (timer) clearTimeout(timer);
      forced = true; // 阻止宽限定时器后续触发
      safeLog(result.ok && !(result.errors && result.errors.length > 0) ? "info" : "error", "shutdown_finished", {
        forced: false,
        exit_code: result.exitCode,
        duration_ms: result.duration_ms,
        ...(result.stopped ? { steps: result.stopped } : {}),
        ...(result.errors ? { errors: result.errors } : {}),
      });
      safeCall(() => deps.setExitCode?.(result.exitCode));
      safeCall(() => deps.exit?.(result.exitCode));
      return result;
    });
  };

  return {
    trigger(reason: ShutdownReason = { kind: "manual" }): Promise<ShutdownResult> {
      if (promise) {
        safeLog("warn", "shutdown_duplicate", {
          reason: reason.kind,
          ...(reason.signal ? { signal: reason.signal } : {}),
        });
        return promise;
      }
      promise = start(reason);
      return promise;
    },
    isShuttingDown(): boolean {
      return promise !== null;
    },
    current(): Promise<ShutdownResult> | null {
      return promise;
    },
  };
}
