/**
 * 取数子进程管理:全局并发上限/排队超时、进程树终止(abort/超时)、输出上限、全局 abort 与清理。
 * 全部用本机 python3 假脚本,不联网。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { fetchEndpoint, resetFetchBreaker, type ServiceContext } from "../src/service.ts";
import { cleanupDataRoot } from "./helpers/storage.ts";

import {
  ServiceError,
  abortAllFetchProcesses,
  activeFetchProcessCount,
  fetchProcessLimits,
  queuedFetchProcessCount,
  runFetchProcess,
  waitForFetchProcesses,
} from "../src/fetch_process.ts";

const PY = process.env.VRA_PYTHON?.trim() || "python3";

async function waitUntil(check: () => boolean, timeoutMs = 10_000, label = "条件"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`等待${label}超时`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setEnv(vars: Record<string, string | undefined>): () => void {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const baseOpts = (timeout = 5_000) => ({ cwd: process.cwd(), env: { ...process.env } as Record<string, string>, timeout });

test("取数并发上限:排队超时返回可重试错误,取消活跃任务后计数归零", async () => {
  const restore = setEnv({
    VRA_FETCH_CONCURRENCY: "1",
    VRA_FETCH_QUEUE_TIMEOUT_MS: "150",
    VRA_FETCH_KILL_GRACE_MS: "150",
  });
  const ac = new AbortController();
  try {
    assert.equal(fetchProcessLimits().concurrency, 1);
    const first = runFetchProcess(PY, ["-c", "import time; time.sleep(5)"], { ...baseOpts(), signal: ac.signal });
    await waitUntil(() => activeFetchProcessCount() === 1, 5_000, "首个取数进程启动");
    const started = Date.now();
    await assert.rejects(
      () => runFetchProcess(PY, ["-c", "print('should not run')"], { ...baseOpts() }),
      (e: unknown) => e instanceof ServiceError && e.code === "spawn_failed" && /排队超时/.test(e.message),
    );
    assert.ok(Date.now() - started < 1_000, "排队超时必须很快返回,不能等到进程 timeout");
    assert.equal(queuedFetchProcessCount(), 0);
    ac.abort();
    await assert.rejects(() => first, (e: unknown) => e instanceof ServiceError && e.code === "cancelled");
    assert.equal(activeFetchProcessCount(), 0);
    assert.equal(await waitForFetchProcesses(1_000), true);
  } finally {
    restore();
  }
});

test("并发信号量:同时活跃的取数进程不超过配置上限", async () => {
  const restore = setEnv({ VRA_FETCH_CONCURRENCY: "2", VRA_FETCH_QUEUE_TIMEOUT_MS: "5000" });
  try {
    let maxActive = 0;
    const timer = setInterval(() => { maxActive = Math.max(maxActive, activeFetchProcessCount()); }, 5);
    try {
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          runFetchProcess(PY, ["-c", "import time; time.sleep(0.25)"], baseOpts())),
      );
      assert.equal(results.length, 5);
      assert.ok(results.every((r) => r.status === 0));
      assert.ok(maxActive <= 2, `同时活跃进程数应 <= 2,实际 ${maxActive}`);
    } finally {
      clearInterval(timer);
    }
    assert.equal(activeFetchProcessCount(), 0);
  } finally {
    restore();
  }
});

test("abort 终止整棵子进程树(含忽略 SIGTERM 的孙进程,SIGKILL 升级)", async () => {
  const restore = setEnv({ VRA_FETCH_CONCURRENCY: "4", VRA_FETCH_KILL_GRACE_MS: "150" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-fetch-tree-"));
  const pidFile = path.join(dir, "pids");
  const script = `
import os, signal, subprocess, sys, time
if sys.argv[2] == "1":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
child_code = "import signal,time\\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\\ntime.sleep(60)" if sys.argv[2] == "1" else "import time\\ntime.sleep(60)"
child = subprocess.Popen([sys.executable, "-c", child_code])
with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.write(f"{os.getpid()} {child.pid}")
time.sleep(60)
`;
  try {
    const ac = new AbortController();
    const p = runFetchProcess(PY, ["-c", script, pidFile, "1"], { ...baseOpts(30_000), signal: ac.signal });
    await waitUntil(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).length === 2, 5_000, "子进程发布 PID");
    const [parentPid, childPid] = fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
    assert.ok(parentPid > 0 && childPid > 0);
    ac.abort();
    await assert.rejects(() => p, (e: unknown) => e instanceof ServiceError && e.code === "cancelled");
    await waitUntil(() => {
      try { process.kill(parentPid, 0); return false; } catch { return true; }
    }, 5_000, "父进程退出");
    await waitUntil(() => {
      try { process.kill(childPid, 0); return false; } catch { return true; }
    }, 5_000, "孙进程退出");
    assert.equal(activeFetchProcessCount(), 0);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("超时同样终止进程树并清理定时器/活跃计数", async () => {
  const restore = setEnv({ VRA_FETCH_CONCURRENCY: "4", VRA_FETCH_KILL_GRACE_MS: "100" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-fetch-timeout-"));
  const pidFile = path.join(dir, "pids");
  const script = `
import os, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.write(f"{os.getpid()} {child.pid}")
time.sleep(60)
`;
  try {
    const started = Date.now();
    await assert.rejects(
      () => runFetchProcess(PY, ["-c", script, pidFile], baseOpts(300)),
      (e: unknown) => e instanceof ServiceError && e.code === "spawn_failed" && /超时/.test(e.message),
    );
    assert.ok(Date.now() - started < 3_000);
    const pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number) : [];
    for (const pid of pids) {
      await waitUntil(() => {
        try { process.kill(pid, 0); return false; } catch { return true; }
      }, 5_000, `进程 ${pid} 退出`);
    }
    assert.equal(activeFetchProcessCount(), 0);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("输出超过上限立即终止子进程(不再允许 64MB 双缓冲吃满内存)", async () => {
  const restore = setEnv({ VRA_FETCH_MAX_BUFFER_BYTES: "2048", VRA_FETCH_KILL_GRACE_MS: "100" });
  try {
    const started = Date.now();
    await assert.rejects(
      () => runFetchProcess(PY, ["-c", "import sys,time; sys.stdout.write('x'*300000); sys.stdout.flush(); time.sleep(5)"], baseOpts(10_000)),
      (e: unknown) => e instanceof ServiceError && e.code === "spawn_failed" && /输出超过/.test(e.message),
    );
    assert.ok(Date.now() - started < 4_000, "输出超限应立即终止而不是等 5 秒");
    assert.equal(activeFetchProcessCount(), 0);
  } finally {
    restore();
  }
});

test("abortAllFetchProcesses 取消活跃与排队任务,供 graceful shutdown 使用", async () => {
  const restore = setEnv({ VRA_FETCH_CONCURRENCY: "1", VRA_FETCH_QUEUE_TIMEOUT_MS: "10000", VRA_FETCH_KILL_GRACE_MS: "100" });
  try {
    const capture = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);
    const first = runFetchProcess(PY, ["-c", "import time; time.sleep(10)"], baseOpts(20_000));
    const firstResult = capture(first);
    await waitUntil(() => activeFetchProcessCount() === 1, 5_000, "活跃进程启动");
    const queued = runFetchProcess(PY, ["-c", "print('queued')"], baseOpts(20_000));
    const queuedResult = capture(queued);
    await waitUntil(() => queuedFetchProcessCount() === 1, 5_000, "请求进入队列");
    const cancelled = abortAllFetchProcesses();
    assert.equal(cancelled, 1);
    for (const result of [await firstResult, await queuedResult]) {
      assert.ok(result instanceof ServiceError && result.code === "cancelled", String(result));
    }
    assert.equal(await waitForFetchProcesses(2_000), true);
    assert.equal(activeFetchProcessCount(), 0);
    assert.equal(queuedFetchProcessCount(), 0);
  } finally {
    restore();
  }
});

test("env 配置解析:默认并发 4、输出上限 12MB、排队 30s,非法值回退默认", () => {
  const restore = setEnv({
    VRA_FETCH_CONCURRENCY: undefined,
    VRA_FETCH_QUEUE_TIMEOUT_MS: undefined,
    VRA_FETCH_MAX_BUFFER_BYTES: undefined,
    VRA_FETCH_MAX_BUFFER_MB: undefined,
    VRA_FETCH_KILL_GRACE_MS: undefined,
  });
  try {
    const limits = fetchProcessLimits();
    assert.equal(limits.concurrency, 4);
    assert.equal(limits.queueTimeoutMs, 30_000);
    assert.equal(limits.maxBufferBytes, 12 * 1024 * 1024);
    assert.equal(limits.killGraceMs, 2_000);
    process.env.VRA_FETCH_CONCURRENCY = "999";
    process.env.VRA_FETCH_QUEUE_TIMEOUT_MS = "nope";
    process.env.VRA_FETCH_MAX_BUFFER_MB = "8";
    assert.equal(fetchProcessLimits().concurrency, 32);
    assert.equal(fetchProcessLimits().queueTimeoutMs, 30_000);
    assert.equal(fetchProcessLimits().maxBufferBytes, 8 * 1024 * 1024);
  } finally {
    restore();
  }
});


test("fetchEndpoint 正常/取消后服务级活跃取数进程计数都归零", async () => {
  resetFetchBreaker();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-fetch-service-proc-"));
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });
  const realRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  fs.copyFileSync(path.join(realRepo, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const controlPath = path.join(repo, "control.json");
  fs.writeFileSync(controlPath, JSON.stringify({ sleep: 0.05 }));
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), `import json, sys, time
ep = sys.argv[sys.argv.index('--endpoint') + 1] if '--endpoint' in sys.argv else 'unknown'
try:
    sleep = float(json.load(open(${JSON.stringify(controlPath)}, encoding='utf-8')).get('sleep', 0))
except Exception:
    sleep = 0
if sleep > 0:
    time.sleep(sleep)
evidence = [{"id": "ev-0", "symbol": "MARKET", "market": "CN", "field": "f", "value": 1,
             "unit": "x", "currency": "n/a", "period": "2026-10-09", "as_of": "2026-10-09",
             "source": "fake", "endpoint": ep, "fetched_at": "2026-10-09T10:00:00+08:00",
             "adjustment": "not_applicable", "raw_ref": None}]
print(json.dumps({"script": ep, "symbol": "MARKET", "market": "CN", "status": "ok",
                  "fetched_at": "2026-10-09T10:00:00+08:00", "primary_source": "fake",
                  "used_sources": ["fake"], "evidence": evidence, "extra": {}, "errors": [], "missing": []}, ensure_ascii=False))
`, { mode: 0o700 });
  const ctx: ServiceContext = { repoRoot: repo, dataRoot, python: PY, node: process.execPath };
  try {
    const ok = await fetchEndpoint(ctx, { endpoint: "em_turnover_rank", args: { top_n: 20 }, consistency: { mode: "fresh" } });
    assert.equal(ok.envelope.status, "ok");
    assert.equal(activeFetchProcessCount(), 0, "正常完成后活跃进程计数必须归零");

    fs.writeFileSync(controlPath, JSON.stringify({ sleep: 5 }));
    const ac = new AbortController();
    const p = fetchEndpoint(ctx, { endpoint: "em_turnover_rank", args: { top_n: 21 }, consistency: { mode: "fresh" }, signal: ac.signal });
    const captured = p.then(() => null, (e: unknown) => e);
    await waitUntil(() => activeFetchProcessCount() === 1, 5_000, "fetchEndpoint 子进程启动");
    ac.abort();
    const err = await captured;
    assert.ok(err instanceof ServiceError && err.code === "cancelled", String(err));
    await waitUntil(() => activeFetchProcessCount() === 0, 5_000, "取消后服务级活跃计数归零");
    assert.equal(queuedFetchProcessCount(), 0);
  } finally {
    cleanupDataRoot(dataRoot);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
