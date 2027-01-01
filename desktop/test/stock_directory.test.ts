// 股票目录客户端：localStorage 缓存、24h 刷新、单飞合并、失败降级不抛错。
import assert from "node:assert/strict";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import {
  STOCK_DIRECTORY_CACHE_KEY,
  STOCK_DIRECTORY_FRESH_MS,
  STOCK_DIRECTORY_TTL_MS,
  cachedStockDirectory,
  loadStockDirectory,
  preloadStockDirectory,
} from "../src/verticals/finance/lib/stockDirectory.ts";

function installStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return {
    map,
    restore: () => {
      if (prev) Object.defineProperty(globalThis, "localStorage", prev);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    },
  };
}

test("股票目录缓存：首屏同步读缓存、24h 内不请求、刷新写缓存、并发单飞、失败保留旧目录", async () => {
  const storage = installStorage();
  const origStockDirectory = backend.stockDirectory;
  const origNow = Date.now;
  try {
    // 1) 无缓存且后端失败：返回空 + degraded，不抛错
    backend.stockDirectory = async () => { throw new Error("目录不可用"); };
    const failed = await loadStockDirectory();
    assert.deepEqual(failed.items, []);
    assert.equal(failed.degraded, "目录不可用");
    assert.deepEqual(cachedStockDirectory(), []);

    // 2) 读取 localStorage 缓存（旧格式 / 过期 / 空视为无效）
    const freshItems = [{ symbol: "sh600519", name: " 贵州茅台 " }, { symbol: "601899", name: "紫金矿业" }];
    storage.map.set(STOCK_DIRECTORY_CACHE_KEY, JSON.stringify({ v: 1, savedAt: Date.now(), items: freshItems }));
    assert.deepEqual(cachedStockDirectory(), [
      { symbol: "600519", name: "贵州茅台" },
      { symbol: "601899", name: "紫金矿业" },
    ], "读取缓存并规范代码 / trim 名称");

    // 3) 缓存新鲜时 load 不请求后端
    let calls = 0;
    backend.stockDirectory = async () => {
      calls += 1;
      return { updated_at: "2026-01-01T00:00:00Z", cached: false, stale: false, items: [{ symbol: "601899", name: "新名称" }] };
    };
    const fresh = await loadStockDirectory();
    assert.equal(calls, 0);
    assert.equal(fresh.cached, true);
    assert.deepEqual(fresh.items.map((i) => i.symbol), ["600519", "601899"]);

    // 4) refresh 强制请求后端，成功写内存 + localStorage
    const refreshed = await loadStockDirectory({ refresh: true });
    assert.equal(calls, 1);
    assert.deepEqual(refreshed.items, [{ symbol: "601899", name: "新名称" }]);
    assert.equal(refreshed.updated_at, "2026-01-01T00:00:00Z");
    assert.equal(refreshed.degraded, undefined);
    const stored = JSON.parse(storage.map.get(STOCK_DIRECTORY_CACHE_KEY) ?? "null");
    assert.equal(stored.v, 1);
    assert.equal(stored.items.length, 1);
    assert.equal(stored.items[0].name, "新名称");
    assert.deepEqual(cachedStockDirectory(), [{ symbol: "601899", name: "新名称" }]);

    // 5) 并发请求单飞合并
    calls = 0;
    let release: (() => void) | null = null;
    backend.stockDirectory = () => {
      calls += 1;
      return new Promise((resolve) => {
        release = () => resolve({
          updated_at: "2026-01-02T00:00:00Z",
          cached: false,
          stale: false,
          items: [{ symbol: "300750", name: "宁德时代" }],
        });
      });
    };
    const p1 = loadStockDirectory({ refresh: true });
    const p2 = loadStockDirectory({ refresh: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls, 1, "并发请求合并成一个");
    release!();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.items[0]!.symbol, "300750");
    assert.equal(r2.items[0]!.symbol, "300750");

    // 6) 缓存过期（>24h）自动重取；后端失败时保留旧目录并标记 degraded / stale
    const future = Date.now() + STOCK_DIRECTORY_FRESH_MS + 1000;
    Date.now = () => future;
    backend.stockDirectory = async () => { throw new Error("上游超时"); };
    const stale = await loadStockDirectory();
    assert.equal(stale.stale, true);
    assert.equal(stale.degraded, "上游超时");
    assert.deepEqual(stale.items, [{ symbol: "300750", name: "宁德时代" }]);

    // 7) 超过 7 天 TTL 的 localStorage 缓存不再同步读取
    Date.now = origNow;
    storage.map.set(STOCK_DIRECTORY_CACHE_KEY, JSON.stringify({
      v: 1,
      savedAt: Date.now() - STOCK_DIRECTORY_TTL_MS - 1000,
      items: [{ symbol: "600519", name: "贵州茅台" }],
    }));
    // 清掉内存缓存影响：再推进时间让当前内存缓存也过期
    Date.now = () => origNow() + STOCK_DIRECTORY_TTL_MS + 2000;
    assert.deepEqual(cachedStockDirectory(), []);
  } finally {
    Date.now = origNow;
    backend.stockDirectory = origStockDirectory;
    storage.restore();
  }
});

test("preloadStockDirectory：无新鲜缓存在后台预热、有新鲜缓存不重复请求；AbortSignal 透传且 abort 不写缓存", async () => {
  const storage = installStorage();
  const origStockDirectory = backend.stockDirectory;
  const origNow = Date.now;
  try {
    // 清掉可能残留的内存缓存
    storage.map.set(STOCK_DIRECTORY_CACHE_KEY, JSON.stringify({
      v: 1,
      savedAt: origNow() - STOCK_DIRECTORY_TTL_MS - 1000,
      items: [{ symbol: "000001", name: "旧名称" }],
    }));
    Date.now = () => origNow() + STOCK_DIRECTORY_TTL_MS + 5000;
    assert.deepEqual(cachedStockDirectory(), []);
    Date.now = origNow;
    storage.map.clear();

    let calls = 0;
    backend.stockDirectory = async () => {
      calls += 1;
      return {
        updated_at: "2026-01-03T00:00:00Z",
        cached: false,
        stale: false,
        items: [{ symbol: "600519", name: "贵州茅台" }],
      };
    };

    preloadStockDirectory();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls, 1, "无新鲜缓存时后台请求一次");
    assert.deepEqual(cachedStockDirectory(), [{ symbol: "600519", name: "贵州茅台" }]);

    preloadStockDirectory();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls, 1, "已有新鲜缓存直接返回，不再请求");

    // AbortSignal 透传给 backend；abort 后不写缓存、不覆盖现有目录
    let receivedSignal: AbortSignal | undefined;
    let release: (() => void) | null = null;
    backend.stockDirectory = (_opts, signal) => {
      receivedSignal = signal;
      return new Promise((resolve) => {
        release = () => resolve({
          updated_at: "2026-01-04T00:00:00Z",
          cached: false,
          stale: false,
          items: [{ symbol: "300750", name: "宁德时代" }],
        });
      });
    };
    const ctl = new AbortController();
    const pending = loadStockDirectory({ refresh: true, signal: ctl.signal });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(receivedSignal, ctl.signal, "AbortSignal 传给 backend.stockDirectory");
    ctl.abort();
    release!();
    const res = await pending;
    assert.deepEqual(res.items.map((i) => i.symbol), ["600519"], "abort 后返回现有缓存快照");
    assert.deepEqual(cachedStockDirectory(), [{ symbol: "600519", name: "贵州茅台" }], "abort 后不写缓存");
  } finally {
    Date.now = origNow;
    backend.stockDirectory = origStockDirectory;
    storage.restore();
  }
});
