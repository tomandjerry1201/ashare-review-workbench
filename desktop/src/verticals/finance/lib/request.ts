/**
 * 前端请求卫生的公共件：超时/取消联动、只读请求在途去重、有限并发。
 *
 * 🔴 所有超时/取消都必须**有明确出口**：取消保留 AbortError 给调用方识别，超时给出可读的
 *    Timeout 错误，而不是让请求永远挂着、页面永远停在「加载中」。
 */

export const REQUEST_TIMEOUT_MS = {
  /** 普通本地 API */
  default: 45_000,
  /** 取数端点(可能等上游) */
  fetch: 60_000,
  /** 一屏多块取数 */
  page: 90_000,
  /** 启动时灌台账缓存：挂太久就明确报失败，让用户点「重新连接」 */
  hydration: 20_000,
  /** AI / 本地 Agent 一轮对话或工具 */
  ai: 300_000,
  /** 研究任务等长任务 */
  longTask: 600_000,
  /** 用户主动触发的上传/导入 */
  upload: 180_000,
  /** 报告下载 */
  download: 120_000,
  /** 盘中轮询这类短周期请求 */
  poll: 30_000,
} as const;

export function timeoutText(timeoutMs: number): string {
  if (timeoutMs >= 1000) return `${Math.max(1, Math.round(timeoutMs / 1000))} 秒`;
  return `${Math.max(1, Math.round(timeoutMs))} 毫秒`;
}

export class RequestTimeoutError extends Error {
  readonly code = "timeout";
  readonly timeoutMs: number;
  constructor(timeoutMs: number, message?: string) {
    super(message ?? `请求超时（${timeoutText(timeoutMs)}），请重试`);
    this.name = "RequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
  );
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof RequestTimeoutError || (error instanceof Error && error.name === "TimeoutError");
}

export interface LinkedSignal {
  signal: AbortSignal | undefined;
  didTimeout(): boolean;
  cleanup(): void;
}

/**
 * 把外部 signal 与超时 signal 合到一起（不依赖 AbortSignal.any，旧浏览器/运行时有降级）。
 * 调用方必须在 finally 里 cleanup()，否则超时定时器和外部监听会一直挂着。
 */
export function linkAbortSignal(
  external: AbortSignal | undefined,
  timeoutMs: number | undefined,
  onTimeout?: () => void,
): LinkedSignal {
  const hasTimeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!external && !hasTimeout) {
    return { signal: undefined, didTimeout: () => false, cleanup: () => {} };
  }
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleaned = false;

  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort(external?.reason);
  };

  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (hasTimeout && !controller.signal.aborted) {
    timer = setTimeout(() => {
      if (cleaned || controller.signal.aborted) return;
      timedOut = true;
      onTimeout?.();
      controller.abort(new RequestTimeoutError(timeoutMs!));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/** 只读幂等请求的在途去重：相同 key 并发共享一个 Promise，落地后立刻移除。 */
export class InFlightRequests {
  private readonly pending = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    let promise: Promise<T>;
    try {
      promise = task();
    } catch (error) {
      return Promise.reject(error);
    }
    const tracked = promise.finally(() => {
      if (this.pending.get(key) === tracked) this.pending.delete(key);
    });
    this.pending.set(key, tracked);
    return tracked;
  }

  size(): number {
    return this.pending.size;
  }

  clear(): void {
    this.pending.clear();
  }
}

export const inFlightRequests = new InFlightRequests();

export type SettledEntry<T> =
  | { ok: true; value: T }
  | { ok: false; error: unknown };

/**
 * 有限并发地跑一组任务，结果按原顺序返回；单个失败不影响其他任务。
 * 传了 signal 且被取消时不再启动新任务，尚未开始的条目按取消原因记为失败。
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<SettledEntry<R>[]> {
  const results = new Array<SettledEntry<R> | undefined>(items.length);
  const max = Math.max(1, Math.floor(limit || 1));
  let next = 0;

  const runOne = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await worker(items[index]!, index) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(max, items.length) }, runOne));

  const abortReason: unknown = signal?.reason ?? new Error("请求已取消");
  for (let i = 0; i < results.length; i++) {
    if (!results[i]) results[i] = { ok: false, error: abortReason };
  }
  return results as SettledEntry<R>[];
}
