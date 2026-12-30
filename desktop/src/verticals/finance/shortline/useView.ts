/**
 * 情绪复盘的其余分页(近 5 天 / 情绪历史 / 明日验证 / 涨停样本 / 结构变化)各取一个后端视图。
 * 换日期、换窗口时作废旧请求;页面右上角「刷新」让当前分页带 refresh=1 重取一次。
 * 同一标签页短期内存缓存(默认 90 秒,按 id|day|days):切回刚看过的分页/日期不再重新请求;
 * 手动刷新(refreshNonce 变化)与保存后的 reload() 一律绕过并刷新缓存,错误结果不写入缓存。
 */
import { useEffect, useRef, useState } from "react";
import { backend, type ShortlineViewId } from "@/lib/backend";
import { cleanReason } from "./api";

/** `stale`:静默重读没取到或后端明确返回旧快照,`data` 是取到的内容 */
export type ViewState<T> =
  | { state: "loading" }
  | { state: "done"; data: T; stale?: string; stale_reason?: string; cached?: boolean; fetched_at?: string | null }
  | { state: "failed"; why: string };

/** 视图短期内存缓存 TTL:覆盖标签页来回切换,又不至于长时间展示过时读数 */
export const VIEW_CACHE_TTL_MS = 90_000;
const VIEW_CACHE_MAX = 24;

interface ViewCacheEntry {
  at: number;
  data: unknown;
}

const viewCache = new Map<string, ViewCacheEntry>();

export function viewCacheKey(id: ShortlineViewId, day: string, days?: number): string {
  return `shortline:view:${id}|${day}|${days ?? ""}`;
}

/** 命中且未过期时返回缓存数据并刷新 LRU 次序;过期条目顺手清掉 */
export function readViewCache<T>(key: string, now = Date.now()): T | undefined {
  const entry = viewCache.get(key);
  if (!entry) return undefined;
  if (now - entry.at > VIEW_CACHE_TTL_MS) {
    viewCache.delete(key);
    return undefined;
  }
  viewCache.delete(key);
  viewCache.set(key, entry);
  return entry.data as T;
}

function pruneViewCache(now: number): void {
  const cutoff = now - VIEW_CACHE_TTL_MS;
  for (const [k, v] of viewCache) {
    if (v.at <= cutoff) viewCache.delete(k);
  }
  while (viewCache.size > VIEW_CACHE_MAX) {
    const oldest = viewCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    viewCache.delete(oldest);
  }
}

export function writeViewCache(key: string, data: unknown, now = Date.now()): void {
  viewCache.delete(key);
  viewCache.set(key, { at: now, data });
  pruneViewCache(now);
}

export function deleteViewCache(key: string): void {
  viewCache.delete(key);
}

/** 清空全部视图缓存(测试/环境切换用) */
export function clearViewCache(): void {
  viewCache.clear();
}

/** 视图返回里带的缓存/旧快照元数据原样带回，不丢在状态之外 */
function viewMeta(data: unknown): { stale?: string; stale_reason?: string; cached?: boolean; fetched_at?: string | null } {
  if (!data || typeof data !== "object") return {};
  const o = data as Record<string, unknown>;
  const meta: { stale?: string; stale_reason?: string; cached?: boolean; fetched_at?: string | null } = {};
  if (typeof o.stale === "string" && o.stale) meta.stale = o.stale;
  if (typeof o.stale_reason === "string" && o.stale_reason) meta.stale_reason = o.stale_reason;
  if (o.stale === true) meta.stale = meta.stale_reason ?? "上游返回的是旧快照";
  if (typeof o.cached === "boolean") meta.cached = o.cached;
  if (typeof o.fetched_at === "string" || o.fetched_at === null) meta.fetched_at = o.fetched_at as string | null;
  return meta;
}

/**
 * 重读失败怎么落。静默重读(保存后重读、AI 复盘写作中每 3 秒一次)已有内容就留着,只另记一句这次没取到:
 * 换成「失败」会让写作中的进度消失、轮询也跟着停(轮询看的是上一次取到的 run 写完没有)。
 */
export function failedView<T>(prev: ViewState<T>, why: string, quiet: boolean): ViewState<T> {
  return quiet && prev.state === "done" ? { state: "done", data: prev.data, stale: why } : { state: "failed", why };
}

export function useShortlineView<T>(id: ShortlineViewId, day: string | null, days: number | undefined, refreshNonce: number, onBusy?: (busy: boolean) => void) {
  const [st, setSt] = useState<ViewState<T>>({ state: "loading" });
  const [reloads, setReloads] = useState(0);
  const seenNonce = useRef(refreshNonce);
  const seenReloads = useRef(reloads);
  /** 上一次请求的键:同一天同一视图的手动刷新保留旧内容，换日期/换窗口才清空 */
  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (!day) return;
    const refresh = seenNonce.current !== refreshNonce;
    seenNonce.current = refreshNonce;
    const key = viewCacheKey(id, day, days);
    const sameKey = lastKey.current === key;
    lastKey.current = key;
    // 保存后重读:先留着旧内容(编辑框和「已保存」提示不闪掉),新的回来再换;
    // 同一屏的手动刷新也一样:旧内容不闪成转圈，新结果回来再换，失败时留着旧的并说明原因
    const quiet = seenReloads.current !== reloads || (refresh && sameKey);
    seenReloads.current = reloads;
    // 手动刷新 / 保存后重读必须绕过并刷新缓存;普通切换 tab / 日期才用短期缓存
    if (!refresh && !quiet) {
      const hit = readViewCache<T>(key);
      if (hit !== undefined) {
        setSt({ state: "done", data: hit, ...viewMeta(hit) });
        onBusy?.(false);
        return () => { onBusy?.(false); };
      }
    } else {
      deleteViewCache(key);
    }
    const ctl = new AbortController();
    if (!quiet) setSt({ state: "loading" });
    else setSt((prev) => (prev.state === "done" ? prev : { state: "loading" }));
    onBusy?.(true);
    backend.shortlineView<T>(id, { date: day, days, refresh }, ctl.signal)
      .then((data) => {
        if (ctl.signal.aborted) return;
        writeViewCache(key, data);
        setSt({ state: "done", data, ...viewMeta(data) });
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        const why = cleanReason(e instanceof Error ? e.message : String(e));
        // 错误不写缓存;已有内容时静默重读保留旧内容
        setSt((prev) => failedView(prev, why, quiet));
      })
      .finally(() => { if (!ctl.signal.aborted) onBusy?.(false); });
    return () => { ctl.abort(); onBusy?.(false); };
    // onBusy 是父组件的 setState,不会变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, day, days, refreshNonce, reloads]);
  /** 写完(保存条件、登记事件)后重读一遍,不带 refresh */
  const reload = () => setReloads((n) => n + 1);
  return [st, reload] as const;
}
