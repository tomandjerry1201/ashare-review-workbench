/**
 * fetchEndpoint 韧性:partial 快照可写但短 TTL/短 stale、失败不污染旧快照、
 * 失败/超时返回可接受旧快照并显式标 stale、失败熔断(负缓存)与 fresh 旁路。
 * 用临时仓库里的假 fetch_endpoint.py,不联网。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { fetchEndpoint, resetFetchBreaker, ServiceError, type FetchResult, type ServiceContext } from "../src/service.ts";
import { PARTIAL_CACHE_TTL_MS, PARTIAL_MAX_STALE_MS, readSnapshot, resetSnapshotMemory, snapshotKey } from "../src/snapshot.ts";
import { cleanupDataRoot, updateSnapshotRow } from "./helpers/storage.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PY = process.env.VRA_PYTHON?.trim() || "python3";
const KEY = snapshotKey("em_turnover_rank", "", { top_n: 20 });

interface Harness {
  ctx: ServiceContext;
  setControl(c: Record<string, unknown>): void;
  calls(): number;
  close(): void;
}

function harness(): Harness {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-fetch-resilience-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const controlPath = path.join(repo, "control.json");
  const callsPath = path.join(repo, "calls.log");
  fs.writeFileSync(controlPath, JSON.stringify({ status: "ok", evidence_count: 2 }));
  const script = `import json, os, sys
ep = sys.argv[sys.argv.index('--endpoint') + 1] if '--endpoint' in sys.argv else 'unknown'
with open(${JSON.stringify(callsPath)}, 'a', encoding='utf-8') as f: f.write(ep + '\\n')
try:
    ctrl = json.load(open(${JSON.stringify(controlPath)}, encoding='utf-8'))
except Exception:
    ctrl = {}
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

function ageSnapshot(ctx: ServiceContext, key: string, ageMs: number): void {
  const snap = readSnapshot<FetchResult>(ctx.dataRoot, key)!;
  const old = new Date(Date.now() - ageMs).toISOString();
  updateSnapshotRow(ctx.dataRoot, key, { fetched_at: old, payload: JSON.stringify({ ...snap, fetched_at: old }) });
  resetSnapshotMemory();
}

const REQ = { endpoint: "em_turnover_rank", args: { top_n: 20 } } as const;

test("partial 有证据才写快照,带 partial 标记,按短 TTL 命中,过期后重新取", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "partial", evidence_count: 2 });
    const r = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(r.cached, false);
    assert.equal(r.envelope.status, "partial");
    const snap = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY);
    assert.equal(snap?.partial, true, "partial 结果要带 partial 标记写入");
    const callsAfterFirst = h.calls();

    // 2 分钟内按缓存命中,不再起子进程
    const r2 = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(r2.cached, true);
    assert.equal(r2.envelope.status, "partial");
    assert.equal(h.calls(), callsAfterFirst);

    // 超过 partial 短 TTL(即使还没到端点 300s)就不再当缓存直接用
    ageSnapshot(h.ctx, KEY, PARTIAL_CACHE_TTL_MS + 5_000);
    h.setControl({ status: "ok", evidence_count: 2 });
    const r3 = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(r3.cached, false, "partial 缓存只活很短窗口");
    assert.equal(r3.envelope.status, "ok");
    assert.equal(h.calls(), callsAfterFirst + 1);
  } finally { h.close(); }
});

test("failed / 空证据不写快照,也不会覆盖之前的可用快照", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "failed", evidence_count: 3, reason: "RemoteDisconnected" });
    const failed = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    assert.equal(failed.envelope.status, "failed");
    assert.equal(readSnapshot(h.ctx.dataRoot, KEY), null, "失败不写快照");
    resetSnapshotMemory();

    h.setControl({ status: "ok", evidence_count: 0 });
    const empty = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    assert.equal(empty.envelope.status, "ok");
    assert.equal(readSnapshot(h.ctx.dataRoot, KEY), null, "空证据不写快照");
    resetSnapshotMemory();

    h.setControl({ status: "partial", evidence_count: 0 });
    const emptyPartial = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    assert.equal(emptyPartial.envelope.status, "partial");
    assert.equal(readSnapshot(h.ctx.dataRoot, KEY), null, "空证据的 partial 也不写快照");
    resetSnapshotMemory();

    h.setControl({ status: "ok", evidence_count: 2 });
    const good = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    assert.equal(good.cached, false);
    const before = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY)!;
    assert.ok(before && before.payload.envelope.status === "ok");

    // 之后失败不覆盖旧快照;旧快照仍可作 stale 兜底
    ageSnapshot(h.ctx, KEY, 20 * 60_000);
    const aged = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY)!;
    h.setControl({ status: "failed", evidence_count: 0, reason: "RemoteDisconnected: 上游断开" });
    const degraded = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" }, allow_stale_on_error: true });
    assert.equal(degraded.cached, true, "返回旧快照");
    assert.equal(degraded.stale, true, "必须显式标 stale,不能冒充新鲜数据");
    assert.equal(degraded.fetched_at, aged.fetched_at);
    assert.match(String(degraded.stale_reason), /RemoteDisconnected/);
    assert.equal(degraded.envelope.status, "ok");
    const after = readSnapshot<FetchResult>(h.ctx.dataRoot, KEY)!;
    assert.equal(after.fetched_at, aged.fetched_at, "失败不能覆盖旧快照时间");
    assert.equal(after.payload.envelope.status, "ok");
  } finally { h.close(); }
});

test("上游失败且旧快照超过 stale 上限(或 partial 超过 10 分钟)时绝不拿旧数据冒充,失败如实返回", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "ok", evidence_count: 2 });
    await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    ageSnapshot(h.ctx, KEY, 7 * 60 * 60_000); // 超过 6 小时 stale 上限
    resetFetchBreaker();
    h.setControl({ status: "failed", evidence_count: 0, reason: "timeout" });
    const r = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(r.cached, false);
    assert.equal(r.stale, undefined);
    assert.equal(r.envelope.status, "failed");
  } finally { h.close(); }

  resetFetchBreaker();
  const h2 = harness();
  try {
    h2.setControl({ status: "partial", evidence_count: 2 });
    await fetchEndpoint(h2.ctx, { ...REQ });
    ageSnapshot(h2.ctx, KEY, PARTIAL_MAX_STALE_MS + 60_000); // partial stale 上限 10 分钟
    resetFetchBreaker();
    h2.setControl({ status: "failed", evidence_count: 0, reason: "timeout" });
    const r = await fetchEndpoint(h2.ctx, { ...REQ });
    assert.equal(r.cached, false, "过期 partial 不能 stale 兜底");
    assert.equal(r.stale, undefined);
    assert.equal(r.envelope.status, "failed");
  } finally { h2.close(); }
});

test("失败熔断:窗口内不再重复打主源(无快照时快速 circuit_open),fresh 旁路可强制重试,TTL 可配置", async () => {
  resetFetchBreaker();
  const h = harness();
  const oldTtl = process.env.VRA_FETCH_BREAKER_TTL_MS;
  try {
    h.setControl({ status: "failed", evidence_count: 0, reason: "RemoteDisconnected" });
    const r1 = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(r1.envelope.status, "failed");
    assert.equal(h.calls(), 1);

    h.setControl({ status: "ok", evidence_count: 2 });
    await assert.rejects(
      () => fetchEndpoint(h.ctx, { ...REQ }),
      (e: unknown) => e instanceof ServiceError && e.code === "circuit_open",
    );
    assert.equal(h.calls(), 1, "熔断期内不重复打主源");

    // 显式 fresh(不带 allow_stale_on_error,如 doctor / 正式研究)不受页面熔断影响
    const forced = await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    assert.equal(forced.envelope.status, "ok");
    assert.equal(h.calls(), 2);

    // TTL 可配置:短 TTL 过后自动放行重试(换一组参数,避免撞上上面成功留下的快照)
    process.env.VRA_FETCH_BREAKER_TTL_MS = "30";
    const req2 = { endpoint: "em_turnover_rank", args: { top_n: 21 } } as const;
    h.setControl({ status: "failed", evidence_count: 0, reason: "timeout" });
    const r3 = await fetchEndpoint(h.ctx, { ...req2, consistency: { mode: "fresh" } });
    assert.equal(r3.envelope.status, "failed");
    h.setControl({ status: "ok", evidence_count: 2 });
    await new Promise((r) => setTimeout(r, 60));
    const r4 = await fetchEndpoint(h.ctx, { ...req2 });
    assert.equal(r4.cached, false, "TTL 过后应重新取数");
    assert.equal(r4.envelope.status, "ok");
  } finally {
    if (oldTtl === undefined) delete process.env.VRA_FETCH_BREAKER_TTL_MS;
    else process.env.VRA_FETCH_BREAKER_TTL_MS = oldTtl;
    h.close();
  }
});

test("调用方显式 max_age_ms 过期时失败也不返回更旧的快照;未传 max_age 仍可 6 小时内 stale 兜底", async () => {
  resetFetchBreaker();
  const h = harness();
  try {
    h.setControl({ status: "ok", evidence_count: 2 });
    await fetchEndpoint(h.ctx, { ...REQ, consistency: { mode: "fresh" } });
    ageSnapshot(h.ctx, KEY, 45 * 60_000); // 45 分钟:在 6 小时内,但超过调用方 30 分钟上限
    resetFetchBreaker();
    h.setControl({ status: "failed", evidence_count: 0, reason: "timeout" });

    const strict = await fetchEndpoint(h.ctx, {
      ...REQ, consistency: { mode: "prefer_cache", max_age_ms: 30 * 60_000 },
    });
    assert.equal(strict.cached, false, "调用方显式 max_age 过期后不能拿旧快照兜底");
    assert.equal(strict.stale, undefined);
    assert.equal(strict.envelope.status, "failed");

    resetFetchBreaker();
    const relaxed = await fetchEndpoint(h.ctx, { ...REQ });
    assert.equal(relaxed.cached, true, "未传 max_age 时仍按默认 6 小时 stale 上限兜底");
    assert.equal(relaxed.stale, true);
    assert.equal(relaxed.envelope.status, "ok");
  } finally { h.close(); }
});
