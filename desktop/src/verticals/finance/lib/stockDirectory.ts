/**
 * 股票名称目录客户端（`GET /view/stock_directory`）。
 *
 * 目录只用于把复盘笔记里提到的股票名称识别成标签，**不是台账、不进 AI、不写业务库**：
 * - 内存缓存 + localStorage 缓存（7 天 TTL），首屏同步读缓存避免标签闪动；
 * - 缓存超过 24 小时视为「较旧」，挂载时后台再取一次；
 * - 后端失败/目录为空时优雅降级：有旧缓存返回旧目录并带 degraded，没有就返回空列表，绝不抛错打崩页面；
 * - 并发请求单飞合并，成功后才覆盖缓存。
 */
import { useEffect, useRef, useState, useCallback } from "react";
import { backend } from "./backend.ts";
import { classDot, normalizeMarketSymbol } from "./marketSymbol.ts";
import { storageGet, storageSet } from "./storage.ts";
import type { StockDirectoryItem } from "../reviewNotes/stockTags.ts";

export type { StockDirectoryItem };

export interface StockDirectoryResult {
  updated_at: string | null;
  cached: boolean;
  stale: boolean;
  degraded?: string;
  items: StockDirectoryItem[];
}

export const STOCK_DIRECTORY_CACHE_KEY = "vr.stock-directory.v1";
export const STOCK_DIRECTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STOCK_DIRECTORY_FRESH_MS = 24 * 60 * 60 * 1000;

interface DirectoryCache {
  items: StockDirectoryItem[];
  savedAt: number;
  updatedAt: string | null;
}

let memoryCache: DirectoryCache | null = null;
let memoryRaw: string | null = null;
let memoryPersisted = false;
let inflight: Promise<StockDirectoryResult> | null = null;

function canonicalDirectorySymbol(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  return classDot(normalizeMarketSymbol(value)) ?? "";
}

function sanitizeItems(raw: unknown): StockDirectoryItem[] {
  if (!Array.isArray(raw)) return [];
  const out: StockDirectoryItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const symbol = canonicalDirectorySymbol(o.symbol);
    if (!symbol || seen.has(symbol)) continue;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    seen.add(symbol);
    out.push({ symbol, name });
  }
  return out;
}

function readStorageCache(now: number): { cache: DirectoryCache; raw: string } | null {
  try {
    const raw = storageGet(STOCK_DIRECTORY_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (o.v !== 1) return null;
    const savedAt = typeof o.savedAt === "number" && Number.isFinite(o.savedAt) && o.savedAt > 0 ? o.savedAt : NaN;
    if (!Number.isFinite(savedAt)) return null;
    if (now - savedAt > STOCK_DIRECTORY_TTL_MS || savedAt - now > 60_000) return null;
    const items = sanitizeItems(o.items);
    if (!items.length) return null;
    return { cache: { items, savedAt, updatedAt: null }, raw };
  } catch {
    return null;
  }
}

function writeCache(items: StockDirectoryItem[], savedAt: number, updatedAt: string | null): void {
  const cached: DirectoryCache = { items, savedAt, updatedAt };
  const raw = JSON.stringify({ v: 1, savedAt, items });
  memoryCache = cached;
  memoryRaw = raw;
  memoryPersisted = false;
  try {
    storageSet(STOCK_DIRECTORY_CACHE_KEY, raw);
    // localStorage 可用时记下已落盘，后续可感知清除 / 其它标签页覆盖
    memoryPersisted = storageGet(STOCK_DIRECTORY_CACHE_KEY) === raw;
  } catch {
    /* 存储不可用不影响本次会话使用内存目录 */
  }
}

function currentCache(now = Date.now()): DirectoryCache | null {
  if (memoryCache) {
    const age = now - memoryCache.savedAt;
    const valid = age <= STOCK_DIRECTORY_TTL_MS && age > -60_000 && memoryCache.items.length > 0;
    const storageUnchanged = !memoryPersisted || storageGet(STOCK_DIRECTORY_CACHE_KEY) === memoryRaw;
    if (valid && storageUnchanged) return memoryCache;
    memoryCache = null;
    memoryRaw = null;
    memoryPersisted = false;
  }
  const stored = readStorageCache(now);
  if (stored) {
    memoryCache = stored.cache;
    memoryRaw = stored.raw;
    memoryPersisted = true;
    return stored.cache;
  }
  return null;
}

/** 同步读有效缓存（首屏立即渲染；没有或过期返回 []） */
export function cachedStockDirectory(): StockDirectoryItem[] {
  const cache = currentCache();
  return cache ? cache.items.slice() : [];
}

const snapshotResult = (cache: DirectoryCache | null): StockDirectoryResult =>
  cache
    ? { updated_at: cache.updatedAt, cached: true, stale: false, items: cache.items.slice() }
    : { updated_at: null, cached: false, stale: false, items: [] };

export function loadStockDirectory(
  opts: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<StockDirectoryResult> {
  const refresh = opts.refresh === true;
  const signal = opts.signal;
  const now = Date.now();
  const cached = currentCache(now);

  if (signal?.aborted) return Promise.resolve(snapshotResult(cached));
  if (!refresh && cached && now - cached.savedAt <= STOCK_DIRECTORY_FRESH_MS) {
    return Promise.resolve({
      updated_at: cached.updatedAt,
      cached: true,
      stale: false,
      items: cached.items.slice(),
    });
  }
  if (inflight) return inflight;

  const run = (async (): Promise<StockDirectoryResult> => {
    try {
      const res = await backend.stockDirectory({ refresh }, signal);
      // 被取消的请求不写缓存、不覆盖新数据
      if (signal?.aborted) return snapshotResult(currentCache(Date.now()));
      const items = sanitizeItems(res?.items);
      const updatedAt = typeof res?.updated_at === "string" ? res.updated_at : null;
      const degraded = typeof res?.degraded === "string" && res.degraded.trim() ? res.degraded.trim() : undefined;

      if (items.length > 0) writeCache(items, Date.now(), updatedAt);

      if (items.length === 0 && degraded) {
        const old = currentCache(Date.now());
        if (old) {
          return { updated_at: old.updatedAt, cached: true, stale: true, degraded, items: old.items.slice() };
        }
        return {
          updated_at: updatedAt,
          cached: Boolean(res?.cached),
          stale: Boolean(res?.stale),
          degraded,
          items: [],
        };
      }
      return {
        updated_at: updatedAt,
        cached: Boolean(res?.cached),
        stale: Boolean(res?.stale),
        ...(degraded ? { degraded } : {}),
        items,
      };
    } catch (e) {
      if (signal?.aborted) return snapshotResult(currentCache(Date.now()));
      const reason = e instanceof Error ? e.message : String(e);
      const old = currentCache(Date.now());
      if (old) {
        return { updated_at: old.updatedAt, cached: true, stale: true, degraded: reason, items: old.items.slice() };
      }
      return { updated_at: null, cached: false, stale: false, degraded: reason, items: [] };
    }
  })();

  inflight = run;
  void run.finally(() => {
    if (inflight === run) inflight = null;
  });
  return run;
}

/**
 * 应用启动时后台预热股票名称目录（不阻塞、不抛错）：
 * 已有新鲜缓存直接返回；否则触发一次 loadStockDirectory 让复盘笔记首屏就能按名称识别。
 */
export function preloadStockDirectory(): void {
  try {
    const now = Date.now();
    const cache = currentCache(now);
    if (cache && now - cache.savedAt <= STOCK_DIRECTORY_FRESH_MS) return;
    void loadStockDirectory().catch(() => {
      /* 预热失败静默降级：页面里仍可手动重试，代码识别不受影响 */
    });
  } catch {
    /* 预加载失败不影响启动 */
  }
}

export interface StockDirectoryState {
  items: StockDirectoryItem[];
  loading: boolean;
  error: string;
  refresh: () => void;
}

/** React hook：首屏用同步缓存，挂载时无有效缓存或缓存较旧（>24h）后台刷新 */
export function useStockDirectory(): StockDirectoryState {
  const [state, setState] = useState<{ items: StockDirectoryItem[]; loading: boolean; error: string }>(() => {
    const items = cachedStockDirectory();
    return { items, loading: false, error: "" };
  });
  const requestIdRef = useRef(0);

  useEffect(() => {
    const now = Date.now();
    const cache = currentCache(now);
    const fresh = Boolean(cache && now - cache.savedAt <= STOCK_DIRECTORY_FRESH_MS);
    if (fresh && cache) {
      setState((prev) => (
        prev.items.length === cache.items.length && !prev.loading && !prev.error
          ? prev
          : { items: cache.items.slice(), loading: false, error: "" }
      ));
      return;
    }
    const reqId = ++requestIdRef.current;
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    loadStockDirectory({ signal: controller.signal })
      .then((res) => {
        if (reqId !== requestIdRef.current || controller.signal.aborted) return;
        const nextItems = res.items.length > 0 ? res.items : cachedStockDirectory();
        setState({ items: nextItems, loading: false, error: res.degraded ?? "" });
      })
      .catch((e) => {
        if (reqId !== requestIdRef.current || controller.signal.aborted) return;
        const reason = e instanceof Error ? e.message : String(e);
        setState((prev) => ({ ...prev, loading: false, error: reason }));
      });
    return () => {
      controller.abort();
      if (requestIdRef.current === reqId) requestIdRef.current++;
    };
  }, []);

  const refresh = useCallback(() => {
    const reqId = ++requestIdRef.current;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    loadStockDirectory({ refresh: true })
      .then((res) => {
        if (reqId !== requestIdRef.current) return;
        const nextItems = res.items.length > 0 ? res.items : cachedStockDirectory();
        setState({ items: nextItems, loading: false, error: res.degraded ?? "" });
      })
      .catch((e) => {
        if (reqId !== requestIdRef.current) return;
        const reason = e instanceof Error ? e.message : String(e);
        setState((prev) => ({ ...prev, loading: false, error: reason }));
      });
  }, []);

  return { items: state.items, loading: state.loading, error: state.error, refresh };
}
