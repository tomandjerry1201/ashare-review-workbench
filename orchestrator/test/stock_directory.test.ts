/**
 * 股票名称目录(`GET /view/stock_directory`)离线测试。
 * 全部用临时 dataRoot + 注入的假取数函数,不访问真实网络。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import "../src/finance/register_tasks.ts";
import { ServiceError, safePath, type ServiceContext } from "../src/service.ts";
import { listViews } from "../src/views.ts";
import {
  STOCK_DIRECTORY_CACHE_FILE, STOCK_DIRECTORY_CACHE_VERSION, STOCK_DIRECTORY_MAX_ITEMS, STOCK_DIRECTORY_NAME_MAX,
  STOCK_DIRECTORY_TTL_MS, findExtractedRawRef, loadStockDirectory, normalizeStockItems, normalizeStockName,
  normalizeStockSymbol, parseStockEvidence, parseStockRows, readExtractedRawJson, readStockDirectoryCache,
  type StockDirectoryDeps,
} from "../src/finance/stock_directory.ts";

const roots: string[] = [];
function tempCtx(): ServiceContext {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-stock-dir-"));
  roots.push(dataRoot);
  return { repoRoot: process.cwd(), dataRoot, python: "false", node: process.execPath };
}
after(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

type FetchFn = NonNullable<StockDirectoryDeps["fetch"]>;
interface FakeCall {
  endpoint: string;
  args?: Record<string, unknown>;
  session?: string;
  timeout_ms?: number;
  consistency?: { mode?: string };
  signal?: AbortSignal;
}
function makeFetch(handler: (ctx: ServiceContext, req: FakeCall) => Promise<unknown> | unknown): { fetch: FetchFn; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const fetch = (async (ctx: ServiceContext, req: FakeCall) => {
    calls.push(req);
    return await handler(ctx, req);
  }) as unknown as FetchFn;
  return { fetch, calls };
}

const resultOf = (envelope: Record<string, unknown>, out_dir = "mcp/default") => ({
  envelope, exit_code: 0, out_dir, duration_ms: 1, stderr_tail: "", cached: false,
  fetched_at: "2026-12-31T08:00:00.000Z",
});

const RAW_NAME = "extracted_tencent_tx_market_snapshot_test.json";
function writeRawFile(ctx: ServiceContext, doc: unknown, name = RAW_NAME): string {
  const dir = safePath(ctx, "mcp", "default", "raw");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), typeof doc === "string" ? doc : JSON.stringify(doc));
  return `raw/${name}`;
}

const okEnv = (rawRef: string) => ({ status: "ok", evidence: [{ field: "market_snapshot_count", value: 1, raw_ref: rawRef }] });

test("视图已注册:listViews 包含 stock_directory(股票名称目录)", () => {
  assert.ok(listViews().some((v) => v.id === "stock_directory" && v.label === "股票名称目录"));
});

test("代码规范化:sh/sz/bj 前缀、后缀与裸 6 位;非法代码拒绝", () => {
  assert.equal(normalizeStockSymbol("sh601899"), "601899");
  assert.equal(normalizeStockSymbol("sz000001"), "000001");
  assert.equal(normalizeStockSymbol("bj920000"), "920000");
  assert.equal(normalizeStockSymbol("601899"), "601899");
  assert.equal(normalizeStockSymbol("SH601899"), "601899");
  assert.equal(normalizeStockSymbol(" 601899.SH "), "601899");
  assert.equal(normalizeStockSymbol(600519), "600519");
  for (const bad of ["", "  ", "60189", "1234567", "sh60189", "hk00700", "601899abc", "sh/601899", "../601899", "600519.SZ?", null, undefined, {}, []]) {
    assert.equal(normalizeStockSymbol(bad), null, JSON.stringify(bad));
  }
});

test("名称与条目清洗:trim、空名跳过、重复代码去重、名称截断 40、按代码字典序、最多 20000 条", () => {
  assert.equal(normalizeStockName(" 紫金矿业 "), "紫金矿业");
  assert.equal(normalizeStockName("   "), "");
  assert.equal(normalizeStockName(123), "");
  const long = "长".repeat(60);
  assert.equal(normalizeStockName(long), long.slice(0, STOCK_DIRECTORY_NAME_MAX));
  assert.equal(normalizeStockName(long).length, 40);

  const rows = [
    { code: "sh601899", name: " 紫金矿业 " },
    { code: "sz000001", name: "平安银行" },
    { code: "bj920000", name: "北交所某股" },
    { code: "600000", name: "浦发银行" },
    { code: "sh601899", name: "重复名称" },
    { code: "600001", name: "   " },
    { code: "60001", name: "太短" },
    { code: "hk00700", name: "腾讯控股" },
    { code: "sz000002", name: long },
    null, "x", { code: "sz000003" },
  ];
  assert.deepEqual(parseStockRows({ rows }), [
    { symbol: "000001", name: "平安银行" },
    { symbol: "000002", name: long.slice(0, 40) },
    { symbol: "600000", name: "浦发银行" },
    { symbol: "601899", name: "紫金矿业" },
    { symbol: "920000", name: "北交所某股" },
  ]);
  assert.deepEqual(parseStockRows(null), []);
  assert.deepEqual(parseStockRows({ rows: "x" }), []);
  // 去重先见先得
  assert.deepEqual(normalizeStockItems([{ symbol: "sh601899", name: "甲" }, { symbol: "601899", name: "乙" }]), [{ symbol: "601899", name: "甲" }]);
  // 上限 20000 条
  const many = Array.from({ length: STOCK_DIRECTORY_MAX_ITEMS + 5 }, (_, i) => ({ code: String(i).padStart(6, "0"), name: `股${i}` }));
  const capped = parseStockRows({ rows: many });
  assert.equal(capped.length, STOCK_DIRECTORY_MAX_ITEMS);
  assert.equal(capped[0]!.symbol, "000000");
  assert.equal(capped.at(-1)!.symbol, String(STOCK_DIRECTORY_MAX_ITEMS - 1).padStart(6, "0"));
});

test("信封证据退化解析:record_key + note,去重排序,跳过空名/非法代码", () => {
  const items = parseStockEvidence({ evidence: [
    { field: "price", value: 1, record_key: "sh601899", note: "紫金矿业;停牌" },
    { field: "change_pct", value: 1, record_key: "sh601899", note: "紫金矿业;停牌" },
    { field: "price", value: 1, record_key: "sz000001", note: "平安银行" },
    { field: "price", value: 1, record_key: "bj920000", note: "   " },
    { field: "price", value: 1, record_key: "bad", note: "非法" },
    { field: "price", value: 1, record_key: "600519", note: "贵州茅台" },
    null, { record_key: "600000" },
  ] });
  assert.deepEqual(items, [
    { symbol: "000001", name: "平安银行" },
    { symbol: "600519", name: "贵州茅台" },
    { symbol: "601899", name: "紫金矿业" },
  ]);
});

test("raw_ref 只接受 raw/extracted_*.json 单层文件名,路径穿越/绝对路径/其它文件拒绝", () => {
  assert.equal(findExtractedRawRef({ evidence: [{ raw_ref: "raw/extracted_tencent_x.json" }] }), "raw/extracted_tencent_x.json");
  for (const ref of ["raw/../extracted_x.json", "/raw/extracted_x.json", "raw/sub/extracted_x.json", "raw\\extracted_x.json", "raw/extracted_x.txt", "raw/other.json", "raw/extracted_x.json/..", 123]) {
    assert.equal(findExtractedRawRef({ evidence: [{ raw_ref: ref }] }), "", String(ref));
  }
  assert.equal(findExtractedRawRef(null), "");
});

test("无缓存 + 取数成功:返回目录并写缓存;再次请求命中缓存不再取数;refresh=1 强制刷新", async () => {
  const ctx = tempCtx();
  const rows = [
    { code: "sh601899", name: "紫金矿业" },
    { code: "sz000001", name: "平安银行" },
    { code: "bj920000", name: "北交所某股" },
  ];
  let version = 0;
  const { fetch, calls } = makeFetch(async (c) => {
    version += 1;
    const rawRef = writeRawFile(c, {
      endpoint: "tx_market_snapshot",
      rows: version === 1 ? rows : [...rows, { code: "600519", name: "贵州茅台" }],
    });
    return resultOf(okEnv(rawRef));
  });
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");

  const r1 = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 });
  assert.equal(r1.cached, false);
  assert.equal(r1.stale, false);
  assert.equal(r1.updated_at, new Date(t0).toISOString());
  assert.equal(r1.degraded, undefined);
  assert.deepEqual(r1.items.map((x) => x.symbol), ["000001", "601899", "920000"]);
  assert.equal(r1.items[0]!.name, "平安银行");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.endpoint, "tx_market_snapshot");
  assert.deepEqual(calls[0]!.args, { board: "all" });
  assert.equal(calls[0]!.session, "default");
  assert.equal(calls[0]!.timeout_ms, 12000);
  assert.equal(calls[0]!.consistency?.mode, "fresh");

  const cachePath = path.join(ctx.dataRoot, STOCK_DIRECTORY_CACHE_FILE);
  assert.ok(fs.existsSync(cachePath));
  const cacheDoc = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<string, unknown>;
  assert.equal(cacheDoc.version, STOCK_DIRECTORY_CACHE_VERSION);
  assert.equal(cacheDoc.updated_at, new Date(t0).toISOString());
  assert.deepEqual(cacheDoc.items, r1.items);

  // 缓存未过期:不再取数
  const r2 = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 + 60_000 });
  assert.equal(r2.cached, true);
  assert.equal(r2.stale, false);
  assert.equal(r2.updated_at, new Date(t0).toISOString());
  assert.deepEqual(r2.items, r1.items);
  assert.equal(calls.length, 1);

  // refresh=1:真刷新并更新缓存
  const t1 = t0 + 120_000;
  const r3 = await loadStockDirectory(ctx, { refresh: "1" }, { fetch, now: () => t1 });
  assert.equal(calls.length, 2);
  assert.equal(r3.cached, false);
  assert.equal(r3.stale, false);
  assert.equal(r3.updated_at, new Date(t1).toISOString());
  assert.deepEqual(r3.items.map((x) => x.symbol), ["000001", "600519", "601899", "920000"]);
  const cacheDoc2 = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<string, unknown>;
  assert.equal(cacheDoc2.updated_at, new Date(t1).toISOString());
  assert.equal((cacheDoc2.items as unknown[]).length, 4);

  // 非法 refresh
  await assert.rejects(
    () => loadStockDirectory(ctx, { refresh: "true" }, { fetch, now: () => t1 }),
    (e: unknown) => e instanceof ServiceError && e.code === "bad_query",
  );
  assert.equal(calls.length, 2);
});

test("缓存有效期 7 天:到期后重新取数并更新缓存", async () => {
  const ctx = tempCtx();
  const { fetch, calls } = makeFetch(async (c) => {
    const rawRef = writeRawFile(c, { rows: [{ code: "600519", name: "贵州茅台" }] });
    return resultOf(okEnv(rawRef));
  });
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  const r1 = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 });
  assert.equal(r1.cached, false);
  const inside = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 + STOCK_DIRECTORY_TTL_MS - 1 });
  assert.equal(inside.cached, true);
  assert.equal(calls.length, 1);
  const expired = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 + STOCK_DIRECTORY_TTL_MS + 1 });
  assert.equal(expired.cached, false);
  assert.equal(calls.length, 2);
});

test("缓存过期 + 取数失败:返回旧缓存 stale:true + degraded,不抛;refresh 失败同样回退旧缓存", async () => {
  const ctx = tempCtx();
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  const ok = makeFetch(async (c) => {
    const rawRef = writeRawFile(c, { rows: [{ code: "sh601899", name: "紫金矿业" }, { code: "sz000001", name: "平安银行" }] });
    return resultOf(okEnv(rawRef));
  });
  const first = await loadStockDirectory(ctx, {}, { fetch: ok.fetch, now: () => t0 });
  assert.equal(first.cached, false);

  const bad = makeFetch(async () => { throw new Error("connect ECONNREFUSED api_key=secret123"); });
  const res = await loadStockDirectory(ctx, {}, { fetch: bad.fetch, now: () => t0 + STOCK_DIRECTORY_TTL_MS + 1 });
  assert.equal(res.cached, true);
  assert.equal(res.stale, true);
  assert.equal(res.updated_at, new Date(t0).toISOString());
  assert.deepEqual(res.items, first.items);
  assert.match(res.degraded ?? "", /已返回本地旧缓存/);
  assert.ok((res.degraded ?? "").length <= 160);
  assert.doesNotMatch(res.degraded ?? "", /secret123/);
  assert.equal(bad.calls.length, 1);

  // failed 信封:同样回退旧缓存
  const failed = makeFetch(async () => resultOf({ status: "failed", reason: "上游 502", evidence: [] }));
  const res2 = await loadStockDirectory(ctx, {}, { fetch: failed.fetch, now: () => t0 + STOCK_DIRECTORY_TTL_MS + 2 });
  assert.equal(res2.cached, true);
  assert.equal(res2.stale, true);
  assert.deepEqual(res2.items, first.items);
  assert.match(res2.degraded ?? "", /上游 502/);

  // refresh=1 失败:旧缓存还在,仍回退旧缓存而不是清空
  const res3 = await loadStockDirectory(ctx, { refresh: "1" }, { fetch: bad.fetch, now: () => t0 + 1000 });
  assert.equal(res3.cached, true);
  assert.equal(res3.stale, true);
  assert.deepEqual(res3.items, first.items);
});

test("无缓存 + 取数失败(异常 / failed 信封):返回空目录 + degraded,不抛,不写缓存", async () => {
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");
  const ctx1 = tempCtx();
  const throwFetch = makeFetch(async () => { throw new Error("上游超时"); });
  const r1 = await loadStockDirectory(ctx1, {}, { fetch: throwFetch.fetch, now: () => t0 });
  assert.deepEqual(r1.items, []);
  assert.equal(r1.updated_at, null);
  assert.equal(r1.cached, false);
  assert.equal(r1.stale, false);
  assert.match(r1.degraded ?? "", /上游超时/);
  assert.ok((r1.degraded ?? "").length <= 160);
  assert.equal(fs.existsSync(path.join(ctx1.dataRoot, STOCK_DIRECTORY_CACHE_FILE)), false);

  const ctx2 = tempCtx();
  const failedEnvFetch = makeFetch(async () => resultOf({ status: "failed", reason: "全市场快照为空", evidence: [] }));
  const r2 = await loadStockDirectory(ctx2, {}, { fetch: failedEnvFetch.fetch, now: () => t0 });
  assert.deepEqual(r2.items, []);
  assert.equal(r2.updated_at, null);
  assert.equal(r2.stale, false);
  assert.match(r2.degraded ?? "", /全市场快照为空/);
  assert.equal(fs.existsSync(path.join(ctx2.dataRoot, STOCK_DIRECTORY_CACHE_FILE)), false);
});

test("损坏缓存当没有;符号链接缓存拒绝访问且不读取/不覆盖目标", async () => {
  const ctx = tempCtx();
  const cachePath = path.join(ctx.dataRoot, STOCK_DIRECTORY_CACHE_FILE);
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");

  // 坏 JSON:忽略并重新取数覆盖
  fs.writeFileSync(cachePath, "{not json");
  assert.equal(readStockDirectoryCache(ctx), null);
  const { fetch, calls } = makeFetch(async (c) => {
    const rawRef = writeRawFile(c, { rows: [{ code: "600519", name: "贵州茅台" }] });
    return resultOf(okEnv(rawRef));
  });
  const r1 = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 });
  assert.equal(r1.cached, false);
  assert.deepEqual(r1.items, [{ symbol: "600519", name: "贵州茅台" }]);
  assert.equal(calls.length, 1);
  assert.equal(readStockDirectoryCache(ctx)?.items.length, 1);

  // 版本 / 时间 / 形状不对也当没有
  fs.writeFileSync(cachePath, JSON.stringify({ version: 2, updated_at: new Date(t0).toISOString(), items: [{ symbol: "600519", name: "贵州茅台" }] }));
  assert.equal(readStockDirectoryCache(ctx), null);
  fs.writeFileSync(cachePath, JSON.stringify({ version: 1, updated_at: "not-a-date", items: [{ symbol: "600519", name: "贵州茅台" }] }));
  assert.equal(readStockDirectoryCache(ctx), null);
  fs.writeFileSync(cachePath, JSON.stringify({ version: 1, updated_at: new Date(t0).toISOString(), items: [{ symbol: "bad", name: "坏" }] }));
  assert.equal(readStockDirectoryCache(ctx), null);

  // 损坏缓存 + 取数失败:不当作旧缓存,返回空目录 + degraded
  fs.writeFileSync(cachePath, "{still broken");
  const failFetch = makeFetch(async () => { throw new Error("上游不可用"); });
  const rBroken = await loadStockDirectory(ctx, {}, { fetch: failFetch.fetch, now: () => t0 });
  assert.equal(rBroken.cached, false);
  assert.equal(rBroken.stale, false);
  assert.deepEqual(rBroken.items, []);
  assert.match(rBroken.degraded ?? "", /上游不可用/);

  // 符号链接缓存:不读目标、不覆盖目标;写缓存失败只进 degraded
  const ctx2 = tempCtx();
  const targetCtx = tempCtx();
  const target = path.join(targetCtx.dataRoot, "outside.json");
  fs.writeFileSync(target, JSON.stringify({
    version: 1, updated_at: new Date(t0).toISOString(), items: [{ symbol: "000001", name: "目标侧数据" }],
  }));
  const linkPath = path.join(ctx2.dataRoot, STOCK_DIRECTORY_CACHE_FILE);
  fs.symlinkSync(target, linkPath);
  assert.equal(readStockDirectoryCache(ctx2), null);
  const ok2 = makeFetch(async (c) => {
    const rawRef = writeRawFile(c, { rows: [{ code: "600519", name: "贵州茅台" }] });
    return resultOf(okEnv(rawRef));
  });
  const r2 = await loadStockDirectory(ctx2, {}, { fetch: ok2.fetch, now: () => t0 });
  assert.equal(r2.cached, false);
  assert.equal(r2.stale, false);
  assert.deepEqual(r2.items, [{ symbol: "600519", name: "贵州茅台" }]);
  assert.match(r2.degraded ?? "", /缓存写入失败/);
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal((JSON.parse(fs.readFileSync(target, "utf8")) as { items: { name: string }[] }).items[0]!.name, "目标侧数据");
});

test("raw 文件缺失或损坏时退化到证据摘录(record_key + note),且不落缓存", async () => {
  const ctx = tempCtx();
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");
  const evidence = [
    { field: "price", value: 1, record_key: "sh601899", note: "紫金矿业;停牌" },
    { field: "change_pct", value: 2, record_key: "sh601899", note: "紫金矿业;停牌" },
    { field: "price", value: 1, record_key: "sz000001", note: "平安银行" },
    { field: "price", value: 1, record_key: "bj920000", note: "   " },
  ];
  const { fetch, calls } = makeFetch(async () => resultOf({
    status: "ok",
    evidence: [{ field: "market_snapshot_count", value: 2, raw_ref: "raw/extracted_missing.json" }, ...evidence],
  }));
  const r1 = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 });
  assert.equal(r1.cached, false);
  assert.equal(r1.stale, false);
  assert.equal(r1.updated_at, new Date(t0).toISOString());
  assert.deepEqual(r1.items, [
    { symbol: "000001", name: "平安银行" },
    { symbol: "601899", name: "紫金矿业" },
  ]);
  assert.match(r1.degraded ?? "", /原始提取文件缺失或损坏/);
  assert.match(r1.degraded ?? "", /仅从证据摘录到 2 只/);
  assert.equal(fs.existsSync(path.join(ctx.dataRoot, STOCK_DIRECTORY_CACHE_FILE)), false);
  // 退化结果不缓存:再请求仍会重新取数
  const r2 = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 + 1000 });
  assert.equal(calls.length, 2);
  assert.deepEqual(r2.items, r1.items);

  // 损坏的 raw JSON 同样退化
  const ctx2 = tempCtx();
  const brokenRef = writeRawFile(ctx2, "{broken json", "extracted_broken.json");
  const fetch2 = makeFetch(async () => resultOf({
    status: "ok",
    evidence: [{ field: "market_snapshot_count", value: 2, raw_ref: brokenRef }, ...evidence],
  }));
  const r3 = await loadStockDirectory(ctx2, {}, { fetch: fetch2.fetch, now: () => t0 });
  assert.equal(r3.items.length, 2);
  assert.match(r3.degraded ?? "", /原始提取文件缺失或损坏/);
});

test("提取文件是符号链接时拒绝读取,退化到证据而不是读目标文件", async () => {
  const ctx = tempCtx();
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");
  const targetCtx = tempCtx();
  const target = path.join(targetCtx.dataRoot, "secret.json");
  fs.writeFileSync(target, JSON.stringify({ rows: [{ code: "600519", name: "目标侧股票" }] }));
  const rawDir = safePath(ctx, "mcp", "default", "raw");
  fs.mkdirSync(rawDir, { recursive: true });
  const link = path.join(rawDir, "extracted_link.json");
  fs.symlinkSync(target, link);
  assert.equal(readExtractedRawJson(ctx, "raw/extracted_link.json"), null);
  const { fetch } = makeFetch(async () => resultOf({
    status: "ok",
    evidence: [
      { field: "market_snapshot_count", value: 1, raw_ref: "raw/extracted_link.json" },
      { field: "price", value: 1, record_key: "sh601899", note: "紫金矿业" },
    ],
  }));
  const res = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 });
  assert.deepEqual(res.items, [{ symbol: "601899", name: "紫金矿业" }]);
  assert.match(res.degraded ?? "", /原始提取文件缺失或损坏/);
  assert.doesNotMatch(JSON.stringify(res.items), /目标侧股票/);
});

test("缓存读取会清洗:非法代码 / 空名称 / 重复 / 超长名称", () => {
  const ctx = tempCtx();
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");
  fs.writeFileSync(path.join(ctx.dataRoot, STOCK_DIRECTORY_CACHE_FILE), JSON.stringify({
    version: 1,
    updated_at: new Date(t0).toISOString(),
    items: [
      { symbol: "sh601899", name: " 紫金矿业 " },
      { symbol: "601899", name: "重复" },
      { symbol: "600000", name: "   " },
      { symbol: "bad", name: "坏代码" },
      { symbol: "000001", name: "平".repeat(80) },
      null,
    ],
  }));
  const cache = readStockDirectoryCache(ctx);
  assert.ok(cache);
  assert.equal(cache.updated_at, new Date(t0).toISOString());
  assert.deepEqual(cache.items, [
    { symbol: "000001", name: "平".repeat(STOCK_DIRECTORY_NAME_MAX) },
    { symbol: "601899", name: "紫金矿业" },
  ]);
});

test("缓存写入失败不让请求失败:仍返回目录,degraded 注明缓存失败", async () => {
  const ctx = tempCtx();
  const t0 = Date.parse("2026-12-31T08:00:00.000Z");
  // 用目录占住缓存路径,让原子 rename 失败
  fs.mkdirSync(path.join(ctx.dataRoot, STOCK_DIRECTORY_CACHE_FILE));
  const { fetch } = makeFetch(async (c) => {
    const rawRef = writeRawFile(c, { rows: [{ code: "600519", name: "贵州茅台" }] });
    return resultOf(okEnv(rawRef));
  });
  const res = await loadStockDirectory(ctx, {}, { fetch, now: () => t0 });
  assert.equal(res.cached, false);
  assert.equal(res.stale, false);
  assert.equal(res.updated_at, new Date(t0).toISOString());
  assert.deepEqual(res.items, [{ symbol: "600519", name: "贵州茅台" }]);
  assert.match(res.degraded ?? "", /缓存写入失败/);
  // 失败后不留下临时文件
  assert.deepEqual(fs.readdirSync(ctx.dataRoot).filter((n) => n.endsWith(".part")), []);
});
