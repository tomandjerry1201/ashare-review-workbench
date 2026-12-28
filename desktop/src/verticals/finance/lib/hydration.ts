/**
 * 启动 hydration：研究记录与自选**共用一次 `/ledger`**。
 *
 * 两处各自 `backend.ledger()` 会并发打两次全量台账；这里先取一次，再分别提交到两个缓存。
 * 超时/失败往上抛，由 `main.tsx` 显示可重试的错误界面 —— 不能永远空白，也不能退化成空列表。
 */
import { backend } from "./backend.ts";
import { applyNotesHydrate, beginNotesHydrate } from "./notes.ts";
import { applyWatchHydrate, beginWatchHydrate } from "./watchlist.ts";
import { REQUEST_TIMEOUT_MS } from "./request.ts";

export interface HydrateOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function hydrateCaches(opts: HydrateOptions = {}): Promise<void> {
  const notesTicket = beginNotesHydrate();
  const watchTicket = beginWatchHydrate();
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS.hydration;
  const led = await backend.ledger({
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs,
  });
  applyNotesHydrate(notesTicket, led);
  applyWatchHydrate(watchTicket, led);
}
