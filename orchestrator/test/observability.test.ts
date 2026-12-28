/**
 * 可观测性验收:请求 ID、结构化访问日志脱敏、慢请求日志、/metrics、指标递增、retryable 字段。
 * 全部使用临时目录 / 临时端口与假取数脚本,不访问真实 .local 或个人数据。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { createApiServer, isRetryableServiceErrorCode } from "../src/api.ts";
import { API_COOKIE } from "../src/brand.ts";
import { checkDbHealth } from "../src/db.ts";
import { fetchEndpoint, pageQuery, resetFetchBreaker, type FetchResult, type PageBlockLog, type PageQueryLog, type ServiceContext } from "../src/service.ts";
import { FINANCE_PLUGIN } from "../src/finance/plugin.ts";
import { registerPlugin, resetPlugin, type Plugin, type PageQueryDef } from "../src/plugin.ts";
import { readSnapshot, resetSnapshotMemory, snapshotKey } from "../src/snapshot.ts";
import { cleanupDataRoot, updateSnapshotRow } from "./helpers/storage.ts";
import {
  isValidRequestId,
  metricsSnapshot,
  recordSchedulerRun,
  recordSqliteError,
  redactQuery,
  renderMetrics,
  resetObservabilityForTests,
  resolveRequestId,
  setLogSink,
  slowRequestThresholdMs,
  type LogRecord,
} from "../src/observability.ts";
import {
  HISTORY_DB_ENV,
  closeHistoryDuckDb,
  duckQuery,
  resetHistoryDuckDb,
} from "../src/finance/history_duckdb.ts";
import { DuckDBInstance } from "@duckdb/node-api";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = "t".repeat(32);
const PY = process.env.VRA_PYTHON?.trim() || "python3";

function captureLogs(): { records: LogRecord[]; lines: string[]; restore: () => void } {
  const records: LogRecord[] = [];
  const lines: string[] = [];
  setLogSink((line, record) => { lines.push(line); records.push(record); });
  return { records, lines, restore: () => setLogSink(null) };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`等待${label}超时`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withApi(dataRoot: string, fn: (base: string) => Promise<void>, overrides: Partial<ServiceContext> = {}): Promise<void> {
  const ctx: ServiceContext = { repoRoot: REPO, dataRoot, python: PY, node: process.execPath, ...overrides };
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

function tempDataRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("请求 ID:沿用合法 X-Request-Id、非法则重新生成;响应头回传", async () => {
  const dataRoot = tempDataRoot("vra-obs-reqid-");
  const capture = captureLogs();
  try {
    await withApi(dataRoot, async (base) => {
      const valid = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}`, "X-Request-Id": "req-abc_123.XYZ" } });
      assert.equal(valid.status, 200);
      assert.equal(valid.headers.get("x-request-id"), "req-abc_123.XYZ");
      const bad = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}`, "X-Request-Id": "bad id with spaces!" } });
      assert.equal(bad.status, 200);
      const generated = bad.headers.get("x-request-id") ?? "";
      assert.ok(isValidRequestId(generated), generated);
      assert.notEqual(generated, "bad id with spaces!");
      await waitFor(() => capture.records.filter((r) => r.event === "http_request").length >= 2, "访问日志");
    });
    const generatedA = resolveRequestId(undefined);
    const generatedB = resolveRequestId("invalid id");
    assert.ok(isValidRequestId(generatedA) && isValidRequestId(generatedB));
    assert.notEqual(generatedA, generatedB);
    assert.equal(resolveRequestId("valid-id_1.2"), "valid-id_1.2");
    assert.ok(!isValidRequestId("x".repeat(65)));
    assert.ok(!isValidRequestId("bad id"));
  } finally {
    capture.restore();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("访问日志一行 JSON:query 脱敏、不记 body/Cookie/Authorization、慢请求标记", async () => {
  const dataRoot = tempDataRoot("vra-obs-access-");
  const capture = captureLogs();
  const oldThreshold = process.env.VRA_SLOW_REQUEST_MS;
  process.env.VRA_SLOW_REQUEST_MS = "0";
  try {
    await withApi(dataRoot, async (base) => {
      const res = await fetch(
        `${base}/health?token=SUPERSECRET&access=ACCESSVAL&api_key=APIKEYVAL&password=PWVAl&symbol=300308&refresh=1`,
        { headers: { Authorization: `Bearer ${TOKEN}`, Cookie: "session=COOKIEVAL", "X-Request-Id": "slow-req-1" } },
      );
      assert.equal(res.status, 200);
      await waitFor(() => capture.records.some((r) => r.event === "http_request" && r.request_id === "slow-req-1"), "访问日志");
      await waitFor(() => capture.records.some((r) => r.event === "slow_request" && r.request_id === "slow-req-1"), "慢请求日志");
    });
    const access = capture.records.find((r) => r.event === "http_request" && r.request_id === "slow-req-1")!;
    assert.equal(access.level, "warn");
    assert.equal(access.method, "GET");
    assert.equal(access.path, "/health");
    assert.equal(access.status, 200);
    assert.equal(typeof access.duration_ms, "number");
    assert.equal(access.slow, true);
    assert.equal(access.query, "symbol=300308&refresh=1", "只保留非敏感 query");
    const slow = capture.records.find((r) => r.event === "slow_request" && r.request_id === "slow-req-1")!;
    assert.equal(slow.threshold_ms, 0);
    assert.equal(slow.status, 200);
    const joined = capture.lines.join("\n");
    for (const secret of ["SUPERSECRET", "ACCESSVAL", "APIKEYVAL", "PWVAl", "COOKIEVAL", TOKEN, "Authorization"]) {
      assert.ok(!joined.includes(secret), `日志不应包含 ${secret}`);
    }
    for (const line of capture.lines) {
      assert.ok(!line.includes("\n"), "每条日志必须是单行 JSON");
      assert.doesNotThrow(() => JSON.parse(line));
    }
    assert.equal(redactQuery("?token=abc&q=hello&key=xyz&password=p&access=a"), "q=hello");
    assert.equal(slowRequestThresholdMs({ VRA_SLOW_REQUEST_MS: "250" }), 250);
    assert.equal(slowRequestThresholdMs({}), 2000);
  } finally {
    if (oldThreshold === undefined) delete process.env.VRA_SLOW_REQUEST_MS;
    else process.env.VRA_SLOW_REQUEST_MS = oldThreshold;
    capture.restore();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("pageQuery 块日志与整页汇总日志带 request_id 和整页总耗时", async () => {
  const queries: Record<string, PageQueryDef> = {
    obs_page: {
      title: "日志关联测试", intent: "测试请求 ID 与总耗时", needsContext: false,
      blocks: [{ id: "only", title: "单块", endpoint: "em_yzt_pool" }],
    },
  };
  resetPlugin();
  registerPlugin({ ...FINANCE_PLUGIN, pageQueries: queries } as Plugin);
  const dataRoot = tempDataRoot("vra-obs-page-");
  try {
    const ctx: ServiceContext = { repoRoot: "", dataRoot, python: "python3", node: process.execPath };
    const blocks: PageBlockLog[] = [];
    const totals: PageQueryLog[] = [];
    const fakeFetch = (async (): Promise<FetchResult> => ({
      envelope: { status: "ok", evidence: [{ field: "x", value: 1 }] },
      exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at: "2026-12-29T00:00:00+08:00",
    })) as never;
    const result = await pageQuery(ctx, { query: "obs_page", request_id: "page-req-9" }, {
      fetch: fakeFetch,
      log: (entry) => blocks.push(entry),
      onQueryLog: (entry) => totals.push(entry),
    });
    assert.equal(result.blocks[0]?.status, "ok");
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]?.request_id, "page-req-9");
    assert.ok((blocks[0]?.duration_ms ?? -1) >= 0);
    assert.equal(totals.length, 1);
    assert.equal(totals[0]?.type, "query");
    assert.equal(totals[0]?.query, "obs_page");
    assert.equal(totals[0]?.request_id, "page-req-9");
    assert.equal(totals[0]?.blocks, 1);
    assert.equal(totals[0]?.ok, 1);
    assert.ok((totals[0]?.duration_ms ?? -1) >= 0);
  } finally {
    resetPlugin();
    registerPlugin(FINANCE_PLUGIN);
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("内部错误日志带 request_id,响应仍保持 {error:'internal'} 不泄露堆栈/路径", async () => {
  const dataRoot = tempDataRoot("vra-obs-error-");
  fs.writeFileSync(path.join(dataRoot, "runs"), "not a directory");
  const capture = captureLogs();
  try {
    await withApi(dataRoot, async (base) => {
      const res = await fetch(`${base}/runs`, { headers: { Authorization: `Bearer ${TOKEN}`, "X-Request-Id": "err-req-7" } });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: "internal" });
      assert.equal(res.headers.get("x-request-id"), "err-req-7");
      await waitFor(() => capture.records.some((r) => r.event === "http_error" && r.request_id === "err-req-7"), "错误日志");
      await waitFor(() => capture.records.some((r) => r.event === "http_request" && r.request_id === "err-req-7"), "访问日志");
    });
    const errorLog = capture.records.find((r) => r.event === "http_error" && r.request_id === "err-req-7")!;
    assert.equal(errorLog.level, "error");
    assert.equal(errorLog.path, "/runs");
    const access = capture.records.find((r) => r.event === "http_request" && r.request_id === "err-req-7")!;
    assert.equal(access.status, 500);
    assert.equal(access.error_code, "internal");
  } finally {
    capture.restore();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("/metrics:鉴权、Prometheus 文本、请求计数与耗时直方图递增、无路径/query 标签", async () => {
  const dataRoot = tempDataRoot("vra-obs-metrics-");
  const capture = captureLogs();
  resetObservabilityForTests();
  try {
    await withApi(dataRoot, async (base) => {
      const unauth = await fetch(`${base}/metrics`);
      assert.equal(unauth.status, 401);
      const cookie = await fetch(`${base}/metrics`, { headers: { Cookie: `${API_COOKIE}=${TOKEN}` } });
      assert.equal(cookie.status, 401, "cookie 白名单不含 /metrics");
      await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      await fetch(`${base}/health`, { headers: { Authorization: "Bearer wrong" } });
      await fetch(`${base}/nope`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const first = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(first.status, 200);
      assert.match(first.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
      const text = await first.text();
      assert.match(text, /# TYPE vra_http_requests_total counter/);
      assert.match(text, /vra_http_requests_total\{method="GET",status="200"\} 1/);
      assert.match(text, /vra_http_requests_total\{method="GET",status="401"\} 3/);
      assert.match(text, /vra_http_requests_total\{method="GET",status="404"\} 1/);
      assert.match(text, /vra_http_request_duration_ms_bucket\{le="10"\} \d+/);
      assert.match(text, /vra_http_request_duration_ms_sum \d/);
      assert.match(text, /vra_http_request_duration_ms_count \d+/);
      assert.match(text, /# TYPE vra_fetch_processes_active gauge/);
      assert.match(text, /vra_scheduler_running 0/);
      assert.doesNotMatch(text, /authorization|cookie|token|\/health|\/metrics|vra-obs-metrics/i, "指标不得包含路径、query 或凭据");
      await waitFor(() => capture.records.some((r) => r.event === "http_request" && r.path === "/metrics" && r.status === 200), "metrics 访问日志");
      const second = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const text2 = await second.text();
      assert.match(text2, /vra_http_requests_total\{method="GET",status="200"\} 2/, "抓取本身也计入请求数");
    });
  } finally {
    capture.restore();
    resetObservabilityForTests();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("fetch 指标:缓存命中、stale 兜底与熔断触发/拒绝递增", async () => {
  resetObservabilityForTests();
  resetFetchBreaker();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-obs-fetch-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const controlPath = path.join(repo, "control.json");
  fs.writeFileSync(controlPath, JSON.stringify({ status: "ok" }));
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), `import json, sys
ep = sys.argv[sys.argv.index('--endpoint') + 1] if '--endpoint' in sys.argv else 'unknown'
ctrl = json.load(open(${JSON.stringify(controlPath)}, encoding='utf-8'))
status = ctrl.get('status', 'ok')
ev = [{"id": "ev-1", "symbol": "MARKET", "market": "CN", "field": "f", "value": 1,
       "unit": "x", "currency": "n/a", "period": "2026-10-09", "as_of": "2026-10-09",
       "source": "fake", "endpoint": ep, "fetched_at": "2026-10-09T10:00:00+08:00",
       "adjustment": "not_applicable", "raw_ref": None}] if status == 'ok' else []
env = {"script": ep, "symbol": "MARKET", "market": "CN", "status": status,
       "fetched_at": "2026-10-09T10:00:00+08:00", "primary_source": "fake",
       "used_sources": ["fake"], "evidence": ev, "extra": {}, "errors": [], "missing": []}
print(json.dumps(env))
sys.exit(0 if status == 'ok' else 3)
`);
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  const ctx: ServiceContext = { repoRoot: repo, dataRoot, python: PY, node: process.execPath };
  const req = { endpoint: "em_turnover_rank", args: { top_n: 20 } } as const;
  const key = snapshotKey("em_turnover_rank", "", { top_n: 20 });
  const oldTtl = process.env.VRA_FETCH_BREAKER_TTL_MS;
  process.env.VRA_FETCH_BREAKER_TTL_MS = "60000";
  try {
    await fetchEndpoint(ctx, req);
    await fetchEndpoint(ctx, req);
    let snapshot = metricsSnapshot();
    assert.ok((snapshot["fetch_cache_hits_total"] ?? 0) >= 1, JSON.stringify(snapshot));

    const age = (ms: number) => {
      const snap = readSnapshot<FetchResult>(dataRoot, key)!;
      const old = new Date(Date.now() - ms).toISOString();
      updateSnapshotRow(dataRoot, key, { fetched_at: old, payload: JSON.stringify({ ...snap, fetched_at: old }) });
      resetSnapshotMemory();
    };
    fs.writeFileSync(controlPath, JSON.stringify({ status: "failed" }));
    age(10 * 60_000);
    const stale = await fetchEndpoint(ctx, req);
    assert.equal(stale.stale, true);
    snapshot = metricsSnapshot();
    assert.ok((snapshot["fetch_cache_stale_total"] ?? 0) >= 1, JSON.stringify(snapshot));
    assert.ok((snapshot["fetch_breaker_trips_total"] ?? 0) >= 1, JSON.stringify(snapshot));

    age(8 * 3600_000);
    await assert.rejects(() => fetchEndpoint(ctx, req), (e: unknown) => (e as { code?: string }).code === "circuit_open");
    snapshot = metricsSnapshot();
    assert.ok((snapshot["fetch_breaker_rejects_total"] ?? 0) >= 1, JSON.stringify(snapshot));
    const rendered = renderMetrics();
    assert.match(rendered, /vra_fetch_cache_hits_total \d+/);
    assert.match(rendered, /vra_fetch_cache_stale_total \d+/);
    assert.match(rendered, /vra_fetch_breaker_trips_total \d+/);
    assert.match(rendered, /vra_fetch_breaker_rejects_total \d+/);
  } finally {
    if (oldTtl === undefined) delete process.env.VRA_FETCH_BREAKER_TTL_MS;
    else process.env.VRA_FETCH_BREAKER_TTL_MS = oldTtl;
    resetFetchBreaker();
    cleanupDataRoot(dataRoot);
    fs.rmSync(repo, { recursive: true, force: true });
    resetObservabilityForTests();
  }
});

test("DuckDB 指标与慢查询日志:打开/查询耗时、慢查询阈值、维护锁冲突;不记录 SQL/路径", async () => {
  resetObservabilityForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-obs-duck-"));
  const dbPath = path.join(dir, "history.duckdb");
  const lockPath = `${dbPath}.maintenance.lock`;
  const oldDb = process.env[HISTORY_DB_ENV];
  const oldSlow = process.env.VRA_SLOW_QUERY_MS;
  const capture = captureLogs();
  try {
    await resetHistoryDuckDb();
    const inst = await DuckDBInstance.create(dbPath);
    const conn = await inst.connect();
    try {
      await conn.run("CREATE TABLE t (i INTEGER)");
      await conn.run("INSERT INTO t VALUES (1), (2), (3)");
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
    process.env[HISTORY_DB_ENV] = dbPath;
    process.env.VRA_SLOW_QUERY_MS = "0";
    await resetHistoryDuckDb();
    const rows = await duckQuery("SELECT * FROM t ORDER BY i");
    assert.equal(rows.length, 3);
    await waitFor(() => capture.records.some((r) => r.event === "slow_query"), "慢查询日志");
    const slow = capture.records.find((r) => r.event === "slow_query")!;
    assert.equal(slow.level, "warn");
    assert.equal(slow.source, "history_duckdb");
    assert.equal(slow.outcome, "ok");
    assert.equal(slow.threshold_ms, 0);
    assert.equal(typeof slow.duration_ms, "number");
    const slowLine = capture.lines.find((line) => line.includes("\"slow_query\""))!;
    assert.ok(!slowLine.includes("SELECT"), "慢查询日志不记录 SQL 文本");
    assert.ok(!slowLine.includes(dir), "慢查询日志不记录本机路径");

    let rendered = renderMetrics();
    assert.match(rendered, /vra_duckdb_opens_total 1/);
    assert.match(rendered, /vra_duckdb_queries_total 1/);
    assert.match(rendered, /vra_duckdb_query_duration_ms_count 1/);
    assert.match(rendered, /vra_duckdb_open_duration_ms_count 1/);

    fs.writeFileSync(lockPath, JSON.stringify({ purpose: "test", expires_at: new Date(Date.now() + 60_000).toISOString() }));
    await assert.rejects(() => duckQuery("SELECT * FROM t"), (e: unknown) => (e as { code?: string }).code === "maintenance");
    rendered = renderMetrics();
    assert.match(rendered, /vra_duckdb_maintenance_conflicts_total 1/);
    assert.match(rendered, /vra_duckdb_query_failures_total\{code="maintenance"\} 1/);
  } finally {
    await closeHistoryDuckDb();
    if (oldDb === undefined) delete process.env[HISTORY_DB_ENV];
    else process.env[HISTORY_DB_ENV] = oldDb;
    if (oldSlow === undefined) delete process.env.VRA_SLOW_QUERY_MS;
    else process.env.VRA_SLOW_QUERY_MS = oldSlow;
    capture.restore();
    fs.rmSync(dir, { recursive: true, force: true });
    resetObservabilityForTests();
  }
});

test("SQLite 错误与调度器指标递增", () => {
  resetObservabilityForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-obs-sqlite-"));
  try {
    fs.writeFileSync(path.join(dir, "data.sqlite3"), "this is not a sqlite database");
    const health = checkDbHealth(dir);
    assert.equal(health.ok, false);
    assert.equal(health.code, "db_corrupt");
    assert.equal(health.detail, "corrupt");
    recordSqliteError("db_busy");
    recordSchedulerRun(true, 5);
    recordSchedulerRun(false, 12);
    const rendered = renderMetrics();
    assert.match(rendered, /vra_sqlite_errors_total\{code="db_corrupt"\} 1/);
    assert.match(rendered, /vra_sqlite_busy_total 1/);
    assert.match(rendered, /vra_scheduler_runs_total 2/);
    assert.match(rendered, /vra_scheduler_failures_total 1/);
    assert.match(rendered, /vra_scheduler_run_duration_ms_count 2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetObservabilityForTests();
  }
});

test("ServiceError 响应保留 400 契约并带 retryable;可重试错误映射", async () => {
  assert.equal(isRetryableServiceErrorCode("spawn_failed"), true);
  assert.equal(isRetryableServiceErrorCode("timeout"), true);
  assert.equal(isRetryableServiceErrorCode("circuit_open"), true);
  assert.equal(isRetryableServiceErrorCode("history_locked"), true);
  assert.equal(isRetryableServiceErrorCode("bad_symbol"), false);
  assert.equal(isRetryableServiceErrorCode("unknown_query"), false);

  const dataRoot = tempDataRoot("vra-obs-retry-");
  const capture = captureLogs();
  try {
    await withApi(dataRoot, async (base) => {
      const unknown = await fetch(`${base}/page/no_such_page`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(unknown.status, 400);
      const body = await unknown.json() as { error: string; retryable: boolean; message: string };
      assert.equal(body.error, "unknown_query");
      assert.equal(body.retryable, false);
      assert.equal(typeof body.message, "string");

      const spawnFail = await fetch(`${base}/fetch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: "em_reports", symbol: "300308" }),
      });
      assert.equal(spawnFail.status, 400, "保留既有 400 状态码契约");
      const failBody = await spawnFail.json() as { error: string; retryable: boolean };
      assert.equal(failBody.error, "spawn_failed");
      assert.equal(failBody.retryable, true);
    }, { python: "/nonexistent-vra-python-for-test" });
  } finally {
    capture.restore();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
