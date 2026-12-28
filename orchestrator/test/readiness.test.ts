/**
 * 健康/就绪检查验收:liveness 兼容、/health/ready 鉴权与各状态(SQLite 坏库/健康、
 * 历史库未配置/维护锁/文件缺失/locked、磁盘低、事件循环高延迟、调度器状态)。
 * 全部使用临时目录,不读取真实 .local 或个人数据。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { createApiServer } from "../src/api.ts";
import { API_COOKIE } from "../src/brand.ts";
import { checkDbHealth, closeAllDbs, openDb } from "../src/db.ts";
import { collectReadiness, evaluateReadiness, type ReadinessResult } from "../src/readiness.ts";
import { setLogSink } from "../src/observability.ts";
import {
  HISTORY_DB_ENV,
  closeHistoryDuckDb,
  clearHistoryDuckDbCaches,
  resetHistoryDuckDb,
} from "../src/finance/history_duckdb.ts";
import type { ServiceContext } from "../src/service.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = "r".repeat(32);
const PY = process.env.VRA_PYTHON?.trim() || "python3";

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withApi(dataRoot: string, fn: (base: string) => Promise<void>): Promise<void> {
  const ctx: ServiceContext = { repoRoot: REPO, dataRoot, python: PY, node: process.execPath };
  const srv = createApiServer(ctx, { token: TOKEN });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

async function getBullet(base: string, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }): Promise<{ status: number; headers: Headers; body: ReadinessResult; text: string }> {
  const res = await fetch(`${base}/health/ready`, { headers });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: JSON.parse(text) as ReadinessResult, text };
}

test("liveness 保持兼容;/health/ready 同鉴权,无历史库时 ready 200 且不泄露路径", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-ready-ok-"));
  setLogSink(() => undefined);
  try {
    await withEnv({ [HISTORY_DB_ENV]: undefined, VRA_READY_MIN_FREE_MB: "0" }, async () => {
      await closeHistoryDuckDb();
      await withApi(dataRoot, async (base) => {
        const live = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        assert.equal(live.status, 200);
        const liveBody = await live.json() as { ok: boolean; version: string };
        assert.equal(liveBody.ok, true);
        assert.equal(typeof liveBody.version, "string");
        assert.ok(!JSON.stringify(liveBody).includes(dataRoot));

        assert.equal((await fetch(`${base}/health/ready`)).status, 401);
        assert.equal((await fetch(`${base}/health/ready`, { headers: { Cookie: `${API_COOKIE}=${TOKEN}` } })).status, 401);

        const ready = await getBullet(base);
        assert.equal(ready.status, 200);
        assert.equal(ready.body.ok, true);
        assert.equal(ready.body.status, "ready");
        assert.equal(typeof ready.body.version, "string");
        assert.equal(ready.body.checks.sqlite?.status, "ok");
        assert.equal(ready.body.checks.sqlite?.detail, "not_created");
        assert.equal(ready.body.checks.history_duckdb?.status, "skip");
        assert.equal(ready.body.checks.history_duckdb?.detail, "disabled");
        assert.equal(ready.body.checks.disk?.status, "ok");
        assert.equal(ready.body.checks.scheduler?.status, "skip");
        assert.equal(ready.body.checks.fetch_processes?.active, 0);
        assert.equal(ready.body.checks.fetch_processes?.queued, 0);
        assert.equal(ready.body.checks.event_loop?.status, "ok");
        for (const leaked of [dataRoot, "data.sqlite3", ".local", "file://"]) {
          assert.ok(!ready.text.includes(leaked), `就绪响应不应泄露 ${leaked}`);
        }
      });
    });
  } finally {
    setLogSink(null);
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("SQLite 坏库:readiness 返回 503 not_ready,liveness 仍 200;健康库可读", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-ready-bad-"));
  setLogSink(() => undefined);
  try {
    fs.writeFileSync(path.join(dataRoot, "data.sqlite3"), "not a sqlite database");
    await withEnv({ [HISTORY_DB_ENV]: undefined, VRA_READY_MIN_FREE_MB: "0" }, async () => {
      await withApi(dataRoot, async (base) => {
        const ready = await getBullet(base);
        assert.equal(ready.status, 503);
        assert.equal(ready.body.ok, false);
        assert.equal(ready.body.status, "not_ready");
        assert.equal(ready.body.checks.sqlite?.status, "fail");
        assert.equal(ready.body.checks.sqlite?.code, "db_corrupt");
        assert.equal(ready.body.checks.sqlite?.detail, "corrupt");
        assert.ok(!ready.text.includes(dataRoot));
        const live = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        assert.equal(live.status, 200);
      });
    });

    const healthyDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-ready-healthy-"));
    try {
      openDb(healthyDir);
      assert.deepEqual(checkDbHealth(healthyDir), { ok: true, code: null, detail: "open" });
      closeAllDbs();
      assert.deepEqual(checkDbHealth(healthyDir), { ok: true, code: null, detail: "read_only" });
    } finally {
      closeAllDbs();
      fs.rmSync(healthyDir, { recursive: true, force: true });
    }
  } finally {
    setLogSink(null);
    closeAllDbs();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("历史库维护锁:degraded 200(不 503);文件缺失也如实 degraded", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-ready-history-"));
  const dataRoot = path.join(dir, "data");
  fs.mkdirSync(dataRoot);
  const dbPath = path.join(dir, "history.duckdb");
  setLogSink(() => undefined);
  try {
    await withEnv({ [HISTORY_DB_ENV]: dbPath, VRA_READY_MIN_FREE_MB: "0" }, async () => {
      await resetHistoryDuckDb();
      fs.writeFileSync(`${dbPath}.maintenance.lock`, JSON.stringify({
        purpose: "integration-test", expires_at: new Date(Date.now() + 60_000).toISOString(),
      }));
      await withApi(dataRoot, async (base) => {
        const ready = await getBullet(base);
        assert.equal(ready.status, 200);
        assert.equal(ready.body.ok, true);
        assert.equal(ready.body.status, "degraded");
        assert.equal(ready.body.checks.history_duckdb?.status, "warn");
        assert.equal(ready.body.checks.history_duckdb?.detail, "degraded_maintenance");
        assert.equal(ready.body.checks.history_duckdb?.code, "maintenance");
        assert.ok(!ready.text.includes(dbPath) && !ready.text.includes(dir));
      });
      fs.rmSync(`${dbPath}.maintenance.lock`, { force: true });
      clearHistoryDuckDbCaches();
      await withApi(dataRoot, async (base) => {
        const ready = await getBullet(base);
        assert.equal(ready.status, 200);
        assert.equal(ready.body.status, "degraded");
        assert.equal(ready.body.checks.history_duckdb?.status, "warn");
        assert.equal(ready.body.checks.history_duckdb?.detail, "file_missing");
        assert.ok(!ready.text.includes(dbPath) && !ready.text.includes(dir));
      });
    });
  } finally {
    await closeHistoryDuckDb();
    setLogSink(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("就绪评估:locked/低磁盘/事件循环高延迟/调度失败均为 degraded;SQLite 失败/SQLite 路径缺失为 not_ready", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-ready-eval-"));
  try {
    const base = {
      version: "1.2.3",
      dataRoot,
      env: { VRA_READY_MIN_FREE_MB: "256", VRA_EVENT_LOOP_WARN_MS: "50" },
      eventLoopLagMs: 1,
      scheduler: { running: true, last_tick_at: "2026-12-29T00:00:00.000Z", last_tick_ok: true },
      fetch: { active: 2, queued: 1 },
      diskFreeBytes: () => 2 * 1024 * 1024 * 1024,
    } as const;

    const ready = evaluateReadiness({ ...base, history: { enabled: false, state: "disabled" } });
    assert.equal(ready.status, "ready");
    assert.equal(ready.ok, true);
    assert.equal(ready.checks.scheduler?.status, "ok");
    assert.equal(ready.checks.fetch_processes?.active, 2);
    assert.equal(ready.checks.fetch_processes?.queued, 1);

    const locked = evaluateReadiness({ ...base, history: { enabled: true, state: "degraded", code: "locked" } });
    assert.equal(locked.status, "degraded");
    assert.equal(locked.ok, true);
    assert.equal(locked.checks.history_duckdb?.status, "warn");
    assert.equal(locked.checks.history_duckdb?.detail, "degraded_locked");
    assert.equal(locked.checks.history_duckdb?.code, "locked");

    const lowDisk = evaluateReadiness({ ...base, history: { enabled: false, state: "disabled" }, diskFreeBytes: () => 100 * 1024 * 1024 });
    assert.equal(lowDisk.status, "degraded");
    assert.equal(lowDisk.checks.disk?.status, "warn");
    assert.equal(lowDisk.checks.disk?.detail, "low_free_space");
    assert.equal(lowDisk.checks.disk?.free_mb, 100);
    assert.equal(lowDisk.checks.disk?.threshold_mb, 256);

    const highLag = evaluateReadiness({ ...base, history: { enabled: false, state: "disabled" }, eventLoopLagMs: 120 });
    assert.equal(highLag.status, "degraded");
    assert.equal(highLag.checks.event_loop?.status, "warn");
    assert.equal(highLag.checks.event_loop?.detail, "high_lag");

    const schedFail = evaluateReadiness({
      ...base,
      history: { enabled: false, state: "disabled" },
      scheduler: { running: true, last_tick_at: "2026-12-29T00:00:00.000Z", last_tick_ok: false },
    });
    assert.equal(schedFail.status, "degraded");
    assert.equal(schedFail.checks.scheduler?.status, "warn");
    assert.equal(schedFail.checks.scheduler?.detail, "last_tick_failed");

    const sqliteFail = evaluateReadiness({
      ...base,
      history: { enabled: false, state: "disabled" },
      dbHealth: () => ({ ok: false, code: "db_busy", detail: "busy" }),
    });
    assert.equal(sqliteFail.status, "not_ready");
    assert.equal(sqliteFail.ok, false);
    assert.equal(sqliteFail.checks.sqlite?.status, "fail");
    assert.equal(sqliteFail.checks.sqlite?.detail, "busy");

    const missingRoot = evaluateReadiness({
      ...base,
      dataRoot: path.join(dataRoot, "absent"),
      history: { enabled: false, state: "disabled" },
      dbHealth: () => ({ ok: true, code: null, detail: "not_created" }),
    });
    assert.equal(missingRoot.status, "not_ready");
    assert.equal(missingRoot.checks.disk?.status, "fail");
    assert.equal(missingRoot.checks.disk?.detail, "data_root_unavailable");

    const collected = await collectReadiness({
      version: "1.2.3",
      dataRoot,
      history: { enabled: false, state: "disabled" },
      env: { VRA_READY_MIN_FREE_MB: "0" },
      diskFreeBytes: () => 2 * 1024 * 1024 * 1024,
      eventLoopLagMs: 0,
      scheduler: { running: false },
      fetch: { active: 0, queued: 0 },
    });
    assert.equal(collected.status, "ready");
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
