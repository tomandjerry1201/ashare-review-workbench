/**
 * 轻量可观测性基础设施:请求 ID、结构化日志、内存指标与慢阈值解析。
 *
 * 约束:
 * - 不引入新依赖;不记录请求体 / Cookie / Authorization / 个人数据 / 绝对路径;
 * - 日志一行一条 JSON,敏感 query 键剔除、值截断;
 * - 指标标签只使用受控的小写枚举(方法 / 状态码 / 已知错误码),不带路径或 query。
 */
import crypto from "node:crypto";

export type LogLevel = "info" | "warn" | "error";

export interface LogRecord {
  ts: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
}

export type LogSink = (line: string, record: LogRecord) => void;

const defaultSink: LogSink = (line) => {
  try {
    process.stderr.write(line + "\n");
  } catch {
    /* 日志失败不影响主流程 */
  }
};

let activeSink: LogSink = defaultSink;

/** 测试用:替换/恢复日志输出;传 null 恢复 stderr。 */
export function setLogSink(sink: LogSink | null): void {
  activeSink = sink ?? defaultSink;
}

/** 写一条结构化 JSON 日志(单行)。字段由调用方保证不包含敏感内容。 */
export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const record: LogRecord = { ts: new Date().toISOString(), level, event, ...fields };
  let line: string;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({ ts: record.ts, level, event, error: "log_serialize_failed" });
  }
  try {
    activeSink(line, record);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- 阈值

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export const DEFAULT_SLOW_REQUEST_MS = 2_000;
export const DEFAULT_SLOW_QUERY_MS = 1_000;

/** 慢请求阈值 VRA_SLOW_REQUEST_MS,默认 2000ms;允许 0 便于测试。 */
export function slowRequestThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  return envInt(env, "VRA_SLOW_REQUEST_MS", DEFAULT_SLOW_REQUEST_MS, 0, 600_000);
}

/** 慢查询阈值 VRA_SLOW_QUERY_MS,默认 1000ms。 */
export function slowQueryThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  return envInt(env, "VRA_SLOW_QUERY_MS", DEFAULT_SLOW_QUERY_MS, 0, 600_000);
}

// ---------------------------------------------------------------- 请求 ID / 脱敏

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_RE.test(value);
}

/** 合法则沿用调用方的 X-Request-Id,否则新生成一个(限制字符集与长度,避免日志/头部注入)。 */
export function resolveRequestId(raw: string | string[] | undefined): string {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (isValidRequestId(candidate)) return candidate;
  return crypto.randomUUID();
}

const SENSITIVE_QUERY_KEY = /(token|access|key|secret|password|passwd|pwd|auth|cookie|session|signature|sig|credential|code)/i;

function cleanText(value: string, max = 64): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, "").slice(0, max);
}

/**
 * 访问日志里的 query 脱敏:去掉 token/access/key/secret 等敏感键,其余值截断并去掉控制字符。
 * 输入可以是 URLSearchParams 或带前导 ? 的查询串。
 */
export function redactQuery(input: URLSearchParams | string): string {
  const params = typeof input === "string" ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input) : input;
  const kept: string[] = [];
  for (const [key, value] of params.entries()) {
    if (!key || SENSITIVE_QUERY_KEY.test(key)) continue;
    const safeKey = cleanText(key, 32).replace(/[^A-Za-z0-9_.-]/g, "_");
    if (!safeKey) continue;
    kept.push(`${safeKey}=${encodeURIComponent(cleanText(value, 64))}`);
  }
  return kept.join("&");
}

/** 访问日志的 path 字段:只取路径部分,限制长度并去掉控制字符。 */
export function safeLogPath(pathname: string): string {
  return cleanText(pathname || "/", 200);
}

// ---------------------------------------------------------------- 指标

const HTTP_DURATION_BUCKETS = [10, 25, 50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000, 30_000];
const DUCK_DURATION_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 12_000, 30_000];
const OPEN_DURATION_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];

interface CounterEntry {
  name: string;
  labels: Record<string, string>;
  value: number;
}

interface HistogramEntry {
  name: string;
  labels: Record<string, string>;
  bounds: readonly number[];
  buckets: number[];
  count: number;
  sum: number;
}

function labelKey(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}=${labels[k]}`).join(",");
}

function normalizeLabels(labels: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) continue;
    out[key] = String(value ?? "").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 40);
  }
  return out;
}

class MetricsStore {
  private counters = new Map<string, CounterEntry>();
  private histograms = new Map<string, HistogramEntry>();

  reset(): void {
    this.counters.clear();
    this.histograms.clear();
  }

  inc(name: string, labels: Record<string, unknown> = {}, value = 1): void {
    if (!Number.isFinite(value) || value === 0) return;
    const normalized = normalizeLabels(labels);
    const key = `${name}\u0000${labelKey(normalized)}`;
    const existing = this.counters.get(key);
    if (existing) existing.value += value;
    else this.counters.set(key, { name, labels: normalized, value });
  }

  observe(name: string, value: number, labels: Record<string, unknown> = {}, bounds: readonly number[] = HTTP_DURATION_BUCKETS): void {
    if (!Number.isFinite(value) || value < 0) return;
    const normalized = normalizeLabels(labels);
    const key = `${name}\u0000${labelKey(normalized)}`;
    let entry = this.histograms.get(key);
    if (!entry) {
      entry = { name, labels: normalized, bounds, buckets: bounds.map(() => 0), count: 0, sum: 0 };
      this.histograms.set(key, entry);
    }
    entry.count += 1;
    entry.sum += value;
    for (let i = 0; i < entry.bounds.length; i += 1) {
      if (value <= entry.bounds[i]!) entry.buckets[i] = (entry.buckets[i] ?? 0) + 1;
    }
  }

  snapshotCounters(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const entry of this.counters.values()) {
      const suffix = labelKey(entry.labels);
      out[suffix ? `${entry.name}{${suffix}}` : entry.name] = entry.value;
    }
    return out;
  }

  clear(): void {
    this.reset();
  }

  render(gauges: Record<string, number> = {}): string {
    const lines: string[] = [];
    const counters = [...this.counters.values()].sort((a, b) =>
      a.name === b.name ? labelKey(a.labels).localeCompare(labelKey(b.labels)) : a.name.localeCompare(b.name));
    const histograms = [...this.histograms.values()].sort((a, b) =>
      a.name === b.name ? labelKey(a.labels).localeCompare(labelKey(b.labels)) : a.name.localeCompare(b.name));

    let lastType = "";
    for (const c of counters) {
      const metric = `vra_${c.name}`;
      if (lastType !== metric) {
        lines.push(`# TYPE ${metric} counter`);
        lastType = metric;
      }
      lines.push(`${metric}${formatLabels(c.labels)} ${c.value}`);
    }
    lastType = "";
    for (const h of histograms) {
      const metric = `vra_${h.name}`;
      if (lastType !== metric) {
        lines.push(`# TYPE ${metric} histogram`);
        lastType = metric;
      }
      for (let i = 0; i < h.bounds.length; i += 1) {
        const labels = { ...h.labels, le: String(h.bounds[i]) };
        lines.push(`${metric}_bucket${formatLabels(labels)} ${h.buckets[i] ?? 0}`);
      }
      lines.push(`${metric}_bucket${formatLabels({ ...h.labels, le: "+Inf" })} ${h.count}`);
      lines.push(`${metric}_sum${formatLabels(h.labels)} ${h.sum}`);
      lines.push(`${metric}_count${formatLabels(h.labels)} ${h.count}`);
    }
    for (const [name, value] of Object.entries(gauges).sort(([a], [b]) => a.localeCompare(b))) {
      if (!/^[a-z_][a-z0-9_]*$/.test(name) || !Number.isFinite(value)) continue;
      lines.push(`# TYPE vra_${name} gauge`);
      lines.push(`vra_${name} ${value}`);
    }
    return lines.join("\n") + "\n";
  }
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLabels(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((k) => `${k}="${escapeLabel(labels[k] ?? "")}"`).join(",")}}`;
}

const metrics = new MetricsStore();

/** 测试用:清空内存指标。 */
export function resetObservabilityForTests(): void {
  metrics.reset();
}

export function metricsSnapshot(): Record<string, number> {
  return metrics.snapshotCounters();
}

function normalizeMethod(method: string): string {
  const upper = String(method ?? "").toUpperCase();
  return /^[A-Z]{1,10}$/.test(upper) ? upper : "OTHER";
}

export function recordHttpRequest(method: string, status: number, durationMs: number): void {
  metrics.inc("http_requests_total", { method: normalizeMethod(method), status: String(Math.trunc(status || 0)) });
  metrics.observe("http_request_duration_ms", durationMs, {}, HTTP_DURATION_BUCKETS);
}

export function recordFetchCacheHit(): void {
  metrics.inc("fetch_cache_hits_total");
}

export function recordFetchCacheStale(): void {
  metrics.inc("fetch_cache_stale_total");
}

export function recordFetchBreakerTrip(): void {
  metrics.inc("fetch_breaker_trips_total");
}

export function recordFetchBreakerReject(): void {
  metrics.inc("fetch_breaker_rejects_total");
}

export function recordFetchProcessAborted(count: number): void {
  if (count > 0) metrics.inc("fetch_process_aborted_total", {}, count);
}

export function recordDuckDbOpen(durationMs: number, ok: boolean, code?: string | null): void {
  metrics.inc("duckdb_opens_total");
  if (!ok) {
    const safeCode = normalizeDuckCode(code);
    metrics.inc("duckdb_open_failures_total", safeCode ? { code: safeCode } : {});
  }
  metrics.observe("duckdb_open_duration_ms", durationMs, {}, OPEN_DURATION_BUCKETS);
}

const DUCK_CODES = new Set(["locked", "maintenance", "unavailable", "timeout", "aborted", "query", "ok"]);

function normalizeDuckCode(code: string | null | undefined): string {
  const c = String(code ?? "").toLowerCase();
  return DUCK_CODES.has(c) ? c : "query";
}

export function recordDuckDbQuery(durationMs: number, outcome: string): void {
  const code = normalizeDuckCode(outcome);
  metrics.inc("duckdb_queries_total");
  if (code !== "ok") {
    metrics.inc("duckdb_query_failures_total", { code });
    if (code === "locked") metrics.inc("duckdb_lock_conflicts_total");
    if (code === "maintenance") metrics.inc("duckdb_maintenance_conflicts_total");
  }
  metrics.observe("duckdb_query_duration_ms", durationMs, {}, DUCK_DURATION_BUCKETS);
}

export function logSlowDuckQuery(fields: { duration_ms: number; threshold_ms: number; outcome: string; rows?: number }): void {
  logEvent("warn", "slow_query", {
    source: "history_duckdb",
    duration_ms: fields.duration_ms,
    threshold_ms: fields.threshold_ms,
    outcome: normalizeDuckCode(fields.outcome),
    ...(typeof fields.rows === "number" ? { rows: fields.rows } : {}),
  });
}

export function recordSqliteError(code: string): void {
  const safe = cleanText(String(code ?? "unknown"), 40).replace(/[^A-Za-z0-9_]/g, "_") || "unknown";
  metrics.inc("sqlite_errors_total", { code: safe });
  if (safe === "db_busy") metrics.inc("sqlite_busy_total");
}

export function recordSchedulerRun(ok: boolean, durationMs: number): void {
  metrics.inc("scheduler_runs_total");
  if (!ok) metrics.inc("scheduler_failures_total");
  metrics.observe("scheduler_run_duration_ms", durationMs, {}, DUCK_DURATION_BUCKETS);
}

/** Prometheus 文本格式(调用方通过 gauges 传入运行时采样值)。 */
export function renderMetrics(gauges: Record<string, number> = {}): string {
  return metrics.render(gauges);
}
