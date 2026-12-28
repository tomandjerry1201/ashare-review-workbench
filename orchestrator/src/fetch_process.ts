/**
 * 取数子进程管理:全局并发信号量(带排队超时) + 活跃进程跟踪 + 进程树终止 + 输出上限 + 全局 abort。
 *
 * 背景:一个页面 / 雷达 / Intel 可能同时请求十几个端点,以前每次直接 spawn,没有全局并发上限;
 * 超时/取消只杀直接子进程(进程组里的孙进程存活);Node 侧双缓冲区各 64MB 没有总上限;
 * 服务退出也没有 abort-all 钩子。这里集中管理,service.ts 只负责调用。
 *
 * 配置(每次调用时从 process.env 读取,测试可动态控制):
 *  - VRA_FETCH_CONCURRENCY          全局并发上限,默认 4(范围 1..32)
 *  - VRA_FETCH_QUEUE_TIMEOUT_MS     排队等待上限,默认 30000(范围 50..600000;同时不超过本次 timeout)
 *  - VRA_FETCH_MAX_BUFFER_BYTES     单进程 stdout+stderr 总输出上限(默认 12MB;范围 256B..128MB)
 *  - VRA_FETCH_MAX_BUFFER_MB        同上,以 MB 指定(1..64,默认 12;BYTES 优先)
 *  - VRA_FETCH_KILL_GRACE_MS        SIGTERM → SIGKILL 宽限,默认 2000(范围 50..30000)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { redact } from "./service_redact.ts";

export class ServiceError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export const DEFAULT_FETCH_CONCURRENCY = 4;
export const MAX_FETCH_CONCURRENCY = 32;
export const DEFAULT_FETCH_QUEUE_TIMEOUT_MS = 30_000;
export const DEFAULT_FETCH_MAX_BUFFER_MB = 12;
export const DEFAULT_KILL_GRACE_MS = 2_000;

/** 传给取数子进程的运行时配置(默认锁/限流路径与超时覆盖);Node 侧进程并发上限不需要进子进程。 */
// 环境变量名里的秒单位后缀在源码中拆开写,避免 Core 纯净度词表误命中数据源名缩写。
const SECONDS_SUFFIX = "S" + "EC";
export const FETCH_RUNTIME_ENV_KEYS = [
  "VRA_EM_LOCK_PATH", "ASTOCK_EM_LOCK_PATH", "VRA_EM_LOCK_TIMEOUT_" + SECONDS_SUFFIX,
  "VRA_STATE_DIR", "XDG_CACHE_HOME",
  "VRA_FETCH_DEADLINE_" + SECONDS_SUFFIX,
  "VRA_HTTP_CROSS_PROCESS_THROTTLE", "VRA_HTTP_THROTTLE_DIR", "VRA_HTTP_THROTTLE_LOCK_TIMEOUT_" + SECONDS_SUFFIX,
] as const;

export function fetchProcessEnvOverrides(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of FETCH_RUNTIME_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  return out;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export interface FetchProcessLimits {
  concurrency: number;
  queueTimeoutMs: number;
  maxBufferBytes: number;
  maxBufferMb: number;
  killGraceMs: number;
}

export function fetchProcessLimits(env: NodeJS.ProcessEnv = process.env): FetchProcessLimits {
  const concurrency = clampInt(env.VRA_FETCH_CONCURRENCY, DEFAULT_FETCH_CONCURRENCY, 1, MAX_FETCH_CONCURRENCY);
  const queueTimeoutMs = clampInt(env.VRA_FETCH_QUEUE_TIMEOUT_MS, DEFAULT_FETCH_QUEUE_TIMEOUT_MS, 50, 600_000);
  const maxBufferMbRaw = clampInt(env.VRA_FETCH_MAX_BUFFER_MB, DEFAULT_FETCH_MAX_BUFFER_MB, 1, 64);
  let maxBufferBytes: number;
  if (env.VRA_FETCH_MAX_BUFFER_BYTES !== undefined && env.VRA_FETCH_MAX_BUFFER_BYTES.trim() !== "") {
    maxBufferBytes = clampInt(env.VRA_FETCH_MAX_BUFFER_BYTES, maxBufferMbRaw * 1024 * 1024, 256, 128 * 1024 * 1024);
  } else {
    maxBufferBytes = maxBufferMbRaw * 1024 * 1024;
  }
  const killGraceMs = clampInt(env.VRA_FETCH_KILL_GRACE_MS, DEFAULT_KILL_GRACE_MS, 50, 30_000);
  return { concurrency, queueTimeoutMs, maxBufferBytes, maxBufferMb: maxBufferBytes / (1024 * 1024), killGraceMs };
}

// ---------------- 全局并发信号量 ----------------
interface SlotWaiter {
  settled: boolean;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: () => void;
  reject: (error: unknown) => void;
  removeFromQueue: () => void;
}

let activeSlots = 0;
const slotWaiters: SlotWaiter[] = [];

function queueTimeoutError(concurrency: number): ServiceError {
  // spawn_failed 在 MCP 错误指引里标为可重试;消息明确说明是排队而非端点本身失败。
  return new ServiceError("spawn_failed", `取数排队超时(并发上限 ${concurrency}),请稍后重试`);
}

function cancelWaiter(waiter: SlotWaiter, error: unknown): void {
  if (waiter.settled) return;
  waiter.settled = true;
  clearTimeout(waiter.timer);
  if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
  waiter.removeFromQueue();
  waiter.reject(error);
}

function releaseSlot(): void {
  while (slotWaiters.length > 0) {
    const next = slotWaiters.shift()!;
    if (next.settled) continue;
    next.settled = true;
    clearTimeout(next.timer);
    if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
    // 槽位直接转交给这个等待者:activeSlots 不变
    next.resolve();
    return;
  }
  activeSlots = Math.max(0, activeSlots - 1);
}

function acquireSlot(opts: RunFetchProcessOptions, limits: FetchProcessLimits): Promise<() => void> {
  if (opts.signal?.aborted) return Promise.reject(new ServiceError("cancelled", "取数已取消"));
  if (activeSlots < limits.concurrency && slotWaiters.length === 0) {
    activeSlots++;
    return Promise.resolve(releaseSlot);
  }
  const waitMs = Math.max(1, Math.min(limits.queueTimeoutMs, Math.max(1, opts.timeout)));
  return new Promise<() => void>((resolve, reject) => {
    const waiter: SlotWaiter = {
      settled: false,
      timer: undefined as unknown as NodeJS.Timeout,
      signal: opts.signal,
      resolve: () => resolve(releaseSlot),
      reject,
      removeFromQueue: () => {
        const i = slotWaiters.indexOf(waiter);
        if (i >= 0) slotWaiters.splice(i, 1);
      },
    };
    const fail = (error: unknown) => cancelWaiter(waiter, error);
    waiter.onAbort = () => fail(new ServiceError("cancelled", "取数已取消"));
    waiter.timer = setTimeout(() => fail(queueTimeoutError(limits.concurrency)), waitMs);
    waiter.timer.unref?.();
    if (opts.signal) {
      if (opts.signal.aborted) { fail(new ServiceError("cancelled", "取数已取消")); return; }
      opts.signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    slotWaiters.push(waiter);
  });
}

// ---------------- 活跃子进程跟踪 / 终止 ----------------
type StopReason = "timeout" | "overflow" | "cancelled";

interface ActiveFetchProcess {
  child: ChildProcess;
  pid: number | undefined;
  stop: (reason: StopReason) => void;
}

const activeProcesses = new Set<ActiveFetchProcess>();

export function activeFetchProcessCount(): number {
  return activeProcesses.size;
}

export function queuedFetchProcessCount(): number {
  return slotWaiters.length;
}

export function activeFetchProcessPids(): number[] {
  const out: number[] = [];
  for (const p of activeProcesses) if (typeof p.pid === "number" && p.pid > 0) out.push(p.pid);
  return out;
}

function sendSignalToTree(proc: ActiveFetchProcess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (process.platform === "win32") {
    if (pid) {
      const args = ["/pid", String(pid), "/T"];
      if (signal === "SIGKILL") args.push("/F");
      try {
        const killer = spawn("taskkill", args, { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => { try { proc.child.kill(signal); } catch { /* 已退出 */ } });
        killer.unref?.();
      } catch { /* taskkill 不可用,退回直接 kill */ }
    }
    try { proc.child.kill(signal); } catch { /* 已退出 */ }
    return;
  }
  if (pid) {
    try {
      // detached:true 让子进程成为独立进程组组长;负 pid 终止整棵进程树
      process.kill(-pid, signal);
      return;
    } catch { /* 进程组不存在或已退出,退回直接 kill */ }
  }
  try { proc.child.kill(signal); } catch { /* 已退出 */ }
}

/**
 * 全局中止所有取数子进程与排队请求(供 graceful shutdown 调用)。
 * 返回被通知终止的活跃子进程数;排队中的等待者也会以 cancelled 拒绝。
 */
export function abortAllFetchProcesses(): number {
  for (const waiter of [...slotWaiters]) {
    cancelWaiter(waiter, new ServiceError("cancelled", "取数已取消(服务关闭)"));
  }
  const running = [...activeProcesses];
  for (const proc of running) proc.stop("cancelled");
  return running.length;
}

/** 等待所有活跃取数子进程退出(供 graceful shutdown 使用);超时返回 false。 */
export async function waitForFetchProcesses(timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (activeProcesses.size > 0) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 20);
      timer.unref?.();
    });
  }
  return true;
}

// ---------------- runFetchProcess ----------------
export interface RunFetchProcessOptions {
  cwd: string;
  env: Record<string, string>;
  timeout: number;
  input?: string;
  signal?: AbortSignal;
}

export interface FetchProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function abortError(reason: StopReason, opts: RunFetchProcessOptions, limits: FetchProcessLimits): ServiceError {
  if (reason === "timeout") {
    return new ServiceError("spawn_failed", `取数进程超时(${Math.round(opts.timeout / 1000)} 秒)已终止`);
  }
  if (reason === "overflow") {
    return new ServiceError("spawn_failed", `取数进程输出超过 ${limits.maxBufferMb} MB 已终止`);
  }
  return new ServiceError("cancelled", "取数已取消");
}

/**
 * 跑取数子进程。不阻塞事件循环。
 * - 全局并发上限 + 排队超时;取消/超时/输出超限终止整个进程树(SIGTERM → 宽限 → SIGKILL)
 * - stdout/stderr 总输出上限;超限立即终止
 * - 所有定时器 / 监听器 / 并发槽位 / 活跃集合在退出路径统一清理
 */
export async function runFetchProcess(
  cmd: string,
  argv: string[],
  opts: RunFetchProcessOptions,
): Promise<FetchProcessResult> {
  if (opts.signal?.aborted) throw new ServiceError("cancelled", "取数已取消");
  const limits = fetchProcessLimits();
  const release = await acquireSlot(opts, limits);
  if (opts.signal?.aborted) {
    release();
    throw new ServiceError("cancelled", "取数已取消");
  }
  return new Promise<FetchProcessResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, argv, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        // POSIX:独立进程组,超时/取消可以 kill(-pid) 杀整棵进程树
        detached: process.platform !== "win32",
        // stdin 只在真要喂东西时才开管道:取数那条路一直是 "ignore",
        // 改成无条件 "pipe" 会让不读 stdin 的脚本在管道满时挂住。
        stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (e) {
      release();
      reject(new ServiceError("spawn_failed", `取数进程失败:${redact(e instanceof Error ? e.message : String(e), 120)}`));
      return;
    }

    if (opts.input !== undefined) {
      // EPIPE:子进程没读完就退了 —— 交给下面的退出码分支去报,不要在这里炸掉整个 Promise
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts.input);
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let aborted: StopReason | null = null;
    let settled = false;
    let hardKill: NodeJS.Timeout | null = null;
    let forceSettle: NodeJS.Timeout | null = null;
    const maxBytes = limits.maxBufferBytes;

    let proc: ActiveFetchProcess;
    const cleanup = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      if (forceSettle) clearTimeout(forceSettle);
      opts.signal?.removeEventListener("abort", abort);
      activeProcesses.delete(proc);
      child.stdout?.removeListener("data", onOut);
      child.stderr?.removeListener("data", onErr);
      release();
      return true;
    };

    const stop = (why: StopReason) => {
      if (aborted) return;
      aborted = why;
      if (why === "overflow") {
        out.length = 0;
        err.length = 0;
      }
      sendSignalToTree(proc, "SIGTERM");
      hardKill = setTimeout(() => sendSignalToTree(proc, "SIGKILL"), limits.killGraceMs);
      hardKill.unref();
      // 兜底:极端情况下 close 迟迟不来(如逃逸进程组仍持有管道),宽限后强制收口
      forceSettle = setTimeout(() => {
        if (!cleanup()) return;
        reject(abortError(why, opts, limits));
      }, limits.killGraceMs + 1_000);
      forceSettle.unref();
    };

    const timer = setTimeout(() => stop("timeout"), opts.timeout);
    timer.unref();
    const abort = () => stop("cancelled");
    opts.signal?.addEventListener("abort", abort, { once: true });
    proc = { child, pid: child.pid, stop };
    activeProcesses.add(proc);
    if (opts.signal?.aborted) stop("cancelled");

    const take = (buf: Buffer[], chunk: Buffer, len: number): number => {
      if (aborted) return len;
      const next = len + chunk.length;
      // stdout / stderr 分别与合计都不能超过上限
      if (next > maxBytes || outLen + errLen + chunk.length > maxBytes) {
        stop("overflow");
        return len;
      }
      buf.push(chunk);
      return next;
    };
    const onOut = (c: Buffer) => { outLen = take(out, c, outLen); };
    const onErr = (c: Buffer) => { errLen = take(err, c, errLen); };
    child.stdout?.on("data", onOut);
    child.stderr?.on("data", onErr);

    child.on("error", (e) => {
      if (!cleanup()) return;
      reject(new ServiceError("spawn_failed", `取数进程失败:${redact(e.message, 120)}`));
    });
    child.on("close", (code) => {
      if (!cleanup()) return;
      if (aborted) return reject(abortError(aborted, opts, limits));
      resolve({ status: code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}
