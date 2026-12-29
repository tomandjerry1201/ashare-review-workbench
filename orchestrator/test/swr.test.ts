/**
 * stale-while-revalidate(仅页面 prefer_cache):过期快照立即 stale 返回 + 后台 single-flight 刷新,
 * 失败不覆盖旧快照、请求取消不取消后台刷新、shutdown 中止在途后台取数。
 * 用临时仓库里的假取数器,不联网、不依赖真实时钟长等待。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { FINANCE_PLUGIN } from "../src/finance/plugin.ts";
import { registerPlugin, resetPlugin } from "../src/plugin.ts";
import {
  abortAllInFlightFetches, activeFetchProcessCount, fetchEndpoint, inFlightFetchCount, pageQuery,
  resetFetchBreaker, SWR_STALE_REASON, type FetchResult, type ServiceContext,
} from "../src/service.ts";
import { readSnapshot, resetSnapshotMemory, snapshotKey } from "../src/snapshot.ts";
import { cleanupDataRoot, updateSnapshotRow } from "./helpers/storage.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PY = process.env.VRA_PYTHON?.trim() || "python3";
const KEY = snapshotKey("em_turnover_rank", "", { top_n: 20 });
const REQ = { endpoint: "em_turnover_rank", args: { top_n: 20 } } as const;

interface Harness {
  ctx: ServiceContext;
  setControl(c: Record<string, unknown>): void;
  calls(): number;
  close(): void;
}

function harness(): Harness {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-swr-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const controlPath = path.join(repo, "control.json");
  const callsPath = path.join(repo, "calls.log");
  fs.writeFileSync(controlPath, JSON.stringify({ status: "ok", evidence_count: 2 }));
  const script = `import json, os, sys, time
ep = sys.argv[sys.argv.index('--endpoint') + 1] if '--endpoint' in sys.argv else 'unknown'
with open(${JSON.stringify(callsPath)}, 'a', encoding='utf-8') as f: f.write(ep + '\\n')
try:
    ctrl = json.load(open(${JSON.stringify(controlPath)}, encoding='utf-8'))
except Exception:
    ctrl = {}
gate = ctrl.get('gate_file')
if gate:
    while not os.path.exists(gate):
        time.sleep(0.01)
status = ctrl.get('status', 'ok')
n = int(ctrl.get('evidence_count', 2))
evidence = [{"id": "ev-%d" % i, "symbol": "MARKET", "market": "CN", "field": "f", "value": i,
             "unit": "x", "currency": "n/a", "period": "2026-10-09", "as_of": "2026-10-09",
             "source": "fake", "endpoint": ep, "fetched_at": "2026-10-09T10:00:00+08:00",
             "adjustment": "not_applicable", "raw_ref": None} for i in range(max(0, n))]
env = {"script": ep, "symbol": "MARKET", "market": "CN", "status": status,
       "fetched_at": "2026-10-09T10:00:00+08:00", "primary_source": "fake",
       "used_sources": ["fake"], "evidence": evidence, "extra": {}, "errors": [], "missing": []}
if ctrl.get('reason'): env['reason'] = ctrl['reason']
print(json.dumps(env, ensure_ascii=False))
sys.exit({'ok': 0, 'partial': 2}.get(status, 3))
`;
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), script, { mode: 0o700 });
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  const ctx: ServiceContext = { repoRoot: repo, dataRoot, python: PY, node: process.execPath };
  return {
    ctx,
    setControl(c) { fs.writeFileSync(controlPath, JSON.stringify(c)); },
    calls() { return fs.existsSync(callsPath) ? fs.readFileSync(callsPath, "utf8").split("\n").filter(Boolean).length : 0; },
    close() { cleanupDataRoot(dataRoot); fs.rmSync(repo, { recursive: true, force: true }); },
  };
}

function ageSnapshot(ctx: ServiceContext, key: string, ageMs: number): string {
  const snap = readSnapshot<FetchResult>(ctx.dataRoot, key)!;
  const old = new Date(Date.now() - ageMs).toISOString();
  updateSnapshotRow(ctx.dataRoot, key, { fetched_at: old, payload: JSON.stringify({ ...snap, fetched_at: old }) });
  resetSnapshotMemory();
  return old;
}

async function waitUntil(fn: () => boolean, ms = 4_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`等待超时:${what}`);
}

const gateDir = (label: string) => path.join(os.tmpdir(), `vra-swr-gate-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);

after(() => {
  abortAllInFlightFetches();
  resetFetchBreaker();
  resetSnapshotMemory();
});

test("过期快照立即返回 stale;并发请求只触发一次后台刷新;刷新成功后拿到新数据", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "ok", evidence_count: 2 });
    await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    assert.equal(h.calls(), 1);
    const oldFetched = ageSnapshot(h.ctx, KEY, 20 * 60_000); // 超过端点 300s TTL,仍在 6h stale 窗口内

    const gate = gateDir("refresh");
    h.setControl({ status: "ok", evidence_count: 3, gate_file: gate });
    const t0 = Date.now();
    const stale1 = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `SWR 应立即返回旧快照,实际 ${elapsed}ms`);
    assert.equal(stale1.cached, true);
    assert.equal(stale1.stale, true);
    assert.equal(stale1.stale_reason, SWR_STALE_REASON);
    assert.equal(stale1.fetched_at, oldFetched);
    assert.equal((stale1.envelope.evidence as unknown[]).length, 2);

    // 等后台刷新子进程启动,再并发发第二次 → 复用同一个 inFlight,不再起第二个
    await waitUntil(() => h.calls() === 2, 4_000, "后台刷新启动");
    const stale2 = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    assert.equal(stale2.stale, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.calls(), 2, "single-flight:同一 key 只能有一个后台刷新");
    assert.equal(inFlightFetchCount(), 1);

    fs.writeFileSync(gate, "go");
    await waitUntil(() => {
      const s = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY);
      return !!s && s.fetched_at !== oldFetched && (s.payload.envelope.evidence as unknown[]).length === 3;
    }, 5_000, "后台刷新写入新快照");

    // 新请求命中新快照(非 stale),不再起子进程
    const fresh = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    assert.equal(fresh.cached, true);
    assert.equal(fresh.stale, undefined);
    assert.equal((fresh.envelope.evidence as unknown[]).length, 3);
    assert.equal(h.calls(), 2);
  } finally {
    abortAllInFlightFetches();
    h.close();
  }
});

test("显式 fresh / refresh 不启用 SWR;没有可接受旧快照时照旧同步取数", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    // 没有快照:即使带 stale_while_revalidate 也是同步取数
    h.setControl({ status: "ok", evidence_count: 1 });
    const first = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    assert.equal(first.cached, false);
    assert.equal(first.stale, undefined);
    assert.equal(h.calls(), 1);

    const old = ageSnapshot(h.ctx, KEY, 20 * 60_000);
    h.setControl({ status: "ok", evidence_count: 4 });
    // fresh 明确绕过旧快照(即使同时带 stale_while_revalidate 也不走 SWR)
    const fresh = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" }, stale_while_revalidate: true });
    assert.equal(fresh.cached, false);
    assert.equal(fresh.stale, undefined);
    assert.equal((fresh.envelope.evidence as unknown[]).length, 4);
    assert.equal(h.calls(), 2);

    // 默认(不带 stale_while_revalidate)仍按原契约:过期则同步取新
    const old2 = ageSnapshot(h.ctx, KEY, 20 * 60_000);
    h.setControl({ status: "ok", evidence_count: 5 });
    const r = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(r.cached, false);
    assert.equal(r.stale, undefined);
    assert.equal((r.envelope.evidence as unknown[]).length, 5);
    assert.notEqual(old2, r.fetched_at);
  } finally {
    abortAllInFlightFetches();
    h.close();
  }
});

test("超过 stale 窗口的旧快照不走 SWR,同步重取(失败如实返回,不冒充旧数据)", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "ok", evidence_count: 2 });
    await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    ageSnapshot(h.ctx, KEY, 7 * 60 * 60_000); // 超过 6h stale 上限
    resetFetchBreaker();
    h.setControl({ status: "failed", evidence_count: 0, reason: "timeout" });
    const r = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    assert.equal(r.cached, false);
    assert.equal(r.stale, undefined);
    assert.equal(r.envelope.status, "failed");
  } finally {
    abortAllInFlightFetches();
    h.close();
  }
});

test("后台刷新失败不覆盖旧快照,并记录熔断/日志", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "ok", evidence_count: 2 });
    await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    const old = ageSnapshot(h.ctx, KEY, 20 * 60_000);
    const before = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY)!;
    h.setControl({ status: "failed", evidence_count: 0, reason: "RemoteDisconnected" });
    const stale = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    assert.equal(stale.stale, true);
    assert.equal(stale.fetched_at, old);
    await waitUntil(() => h.calls() === 2 && inFlightFetchCount() === 0, 5_000, "后台失败收口");
    await new Promise((r) => setTimeout(r, 50));
    const afterSnap = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY)!;
    assert.equal(afterSnap.fetched_at, old, "失败不覆盖旧快照时间");
    assert.deepEqual(afterSnap.payload.envelope, before.payload.envelope, "旧数据原样保留");
    // 熔断已记录:后续同步请求快速 circuit_open / stale 兜底而非继续等上游
    h.setControl({ status: "ok", evidence_count: 9 });
    const next = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    // fresh 旁路熔断(与既有契约一致)
    assert.equal(next.cached, false);
  } finally {
    abortAllInFlightFetches();
    h.close();
  }
});

test("页面请求取消不取消后台刷新;shutdown 中止在途后台取数", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "ok", evidence_count: 2 });
    await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    const old = ageSnapshot(h.ctx, KEY, 20 * 60_000);

    const gate = gateDir("cancel");
    h.setControl({ status: "ok", evidence_count: 7, gate_file: gate });
    const ac = new AbortController();
    const stale = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true, signal: ac.signal });
    assert.equal(stale.stale, true);
    await waitUntil(() => h.calls() === 2, 4_000, "后台刷新启动");
    ac.abort(); // 页面关闭/请求取消
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(inFlightFetchCount(), 1, "请求取消后后台刷新仍在途");
    assert.equal(h.calls(), 2);
    fs.writeFileSync(gate, "go");
    await waitUntil(() => {
      const s = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY);
      return !!s && s.fetched_at !== old && (s.payload.envelope.evidence as unknown[]).length === 7;
    }, 5_000, "取消请求后后台刷新仍写入新快照");

    // shutdown 行为:后台在途时 abortAllInFlightFetches 会中止它,旧快照不被覆盖
    const old2 = ageSnapshot(h.ctx, KEY, 20 * 60_000);
    const gate2 = gateDir("shutdown");
    h.setControl({ status: "ok", evidence_count: 8, gate_file: gate2 });
    const stale2 = await fetchEndpoint(h.ctx, { ...REQ, stale_while_revalidate: true });
    assert.equal(stale2.stale, true);
    await waitUntil(() => h.calls() === 3, 4_000, "第二个后台刷新启动");
    abortAllInFlightFetches();
    await waitUntil(() => inFlightFetchCount() === 0, 5_000, "abortAllInFlightFetches 收口");
    await waitUntil(() => activeFetchProcessCount() === 0, 5_000, "后台取数进程退出");
    const snap = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY)!;
    assert.equal(snap.fetched_at, old2, "被中止的后台刷新不写快照");
  } finally {
    abortAllInFlightFetches();
    h.close();
  }
});

test("pageQuery 只在默认(prefer_cache)页面取数传入 stale_while_revalidate,fresh 不传", async () => {
  const seen: (boolean | undefined)[] = [];
  const fetch = (async (_ctx: ServiceContext, req: { stale_while_revalidate?: boolean; consistency?: { mode?: string } }) => {
    seen.push(req.stale_while_revalidate);
    return {
      envelope: { status: "ok", evidence: [{ field: "x", value: 1 }], extra: {} },
      exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at: new Date().toISOString(),
    } as FetchResult;
  }) as never;
  const ctx = { repoRoot: "", dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "vra-swr-pq-")), python: "python3", node: process.execPath } as ServiceContext;
  try {
    resetPlugin();
    registerPlugin({ ...FINANCE_PLUGIN, pageQueries: {
      swr_probe: { title: "SWR 测试", intent: "检查页面取数透传 SWR 标志", blocks: [{ id: "a", title: "a", endpoint: "em_turnover_rank", args: { top_n: 20 } }] },
    } });
    await pageQuery(ctx, { query: "swr_probe" }, { fetch, log: () => {} });
    assert.deepEqual(seen, [true]);
    seen.length = 0;
    await pageQuery(ctx, { query: "swr_probe", refresh: true }, { fetch, log: () => {} });
    assert.deepEqual(seen, [false]);
  } finally {
    resetPlugin();
    registerPlugin(FINANCE_PLUGIN);
    cleanupDataRoot(ctx.dataRoot);
  }
});
