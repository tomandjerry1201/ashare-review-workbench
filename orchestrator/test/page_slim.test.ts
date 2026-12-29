/**
 * 步骤 5(P1-4):页面查询精简模式(opt-in)测试。
 * - 只裁掉约定重字段,保留前端渲染需要的字段;
 * - 未请求 slim 时完全不变;
 * - 未声明 slim 的查询(如 sectors)忽略 slim 请求,返回完整信封;
 * - Review 查询未声明 slim,保持完整证据。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { currentPlugin } from "../src/plugin.ts";
import { pageQuery, slimPageBlock, slimPageEnvelope, type ServiceContext } from "../src/service.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ctx = (): ServiceContext =>
  ({ repoRoot: REPO, dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "vra-slim-")), python: process.env.VRA_PYTHON ?? "python3", node: process.execPath }) as ServiceContext;

const FULL_ENVELOPE = {
  script: "cn_shortline_facts",
  symbol: "MARKET",
  market: "CN",
  status: "ok",
  fetched_at: "2026-12-29T02:00:00.000Z",
  primary_source: "local-duckdb",
  used_sources: ["local-duckdb"],
  evidence: [
    { id: "ev-1", field: "limit_up_count", value: 69, unit: "只" },
    { id: "ev-2", field: "broken_rate", value: 0.169, unit: "小数" },
  ],
  extra: {
    date: "2026-12-28",
    prev_date: "2026-12-25",
    settled: true,
    text: "很长的文本摘要".repeat(200),
    raw_files: ["raw/a.json", "raw/b.json"],
    computation: { fn: "shortline_facts.build_facts", args: { date: "2026-12-28" } },
    degraded: "部分口径降级",
    result: { date: "2026-12-28", settled: true, feedback: { rows: [] }, themes: [] },
  },
  errors: [],
  missing: [{ field: "x", reason: "y" }],
  reason: "顶层原因",
  degraded: "顶层降级说明",
  raw_files: ["raw/top.json"],
};

function fakeFetch(envelope: Record<string, unknown>): typeof import("../src/service.ts").fetchEndpoint {
  return (async () => ({
    envelope,
    duration_ms: 1,
    cached: false,
    fetched_at: "2026-12-29T02:00:00.000Z",
  })) as unknown as typeof import("../src/service.ts").fetchEndpoint;
}

test("slimPageEnvelope / slimPageBlock:只裁约定重字段,保留渲染所需字段", () => {
  const slim = slimPageEnvelope(FULL_ENVELOPE) as Record<string, unknown>;
  assert.equal(slim.status, "ok");
  assert.equal(slim.fetched_at, "2026-12-29T02:00:00.000Z");
  assert.equal(slim.reason, "顶层原因");
  assert.equal(slim.degraded, "顶层降级说明");
  assert.deepEqual(slim.missing, FULL_ENVELOPE.missing);
  assert.deepEqual(slim.errors, []);
  assert.equal(Object.hasOwn(slim, "evidence"), false, "evidence 被裁掉");
  assert.equal(Object.hasOwn(slim, "used_sources"), false);
  assert.equal(Object.hasOwn(slim, "primary_source"), false);
  assert.equal(Object.hasOwn(slim, "raw_files"), false);
  const extra = slim.extra as Record<string, unknown>;
  assert.deepEqual(extra.result, FULL_ENVELOPE.extra.result, "前端消费的 extra.result 保留");
  assert.equal(extra.settled, true);
  assert.equal(extra.degraded, "部分口径降级");
  assert.equal(Object.hasOwn(extra, "text"), false, "text 被裁掉");
  assert.equal(Object.hasOwn(extra, "raw_files"), false);
  assert.equal(Object.hasOwn(extra, "computation"), false);
  assert.equal(Object.hasOwn(extra, "date"), false, "非保留的轻字段也一起收敛");

  const block = slimPageBlock({
    id: "facts", title: "盘面事实", status: "ok", fetched_at: "2026-12-29T02:00:00.000Z", cached: true,
    stale: true, stale_reason: "旧快照", via_fallback: { note: "备源口径", primary_status: "failed" },
    envelope: FULL_ENVELOPE,
  });
  assert.equal(block.stale, true);
  assert.equal(block.stale_reason, "旧快照");
  assert.equal(block.cached, true);
  assert.equal(block.via_fallback?.note, "备源口径");
  assert.equal((block.envelope as Record<string, unknown>).evidence, undefined);
});

test("pageQuery:声明 slim 的短线查询请求精简才裁剪;未请求 slim 完全不变", async () => {
  const qctx = ctx();
  const deps = { fetch: fakeFetch(FULL_ENVELOPE), log: () => {}, onQueryLog: () => {} };
  const full = await pageQuery(qctx, { query: "shortline_facts", blockArgs: { facts: { date: "2026-12-28" } } }, deps);
  const fullEnv = full.blocks[0]!.envelope as Record<string, unknown>;
  assert.equal(Array.isArray(fullEnv.evidence), true, "非 slim 保留完整证据");
  assert.equal((fullEnv.extra as Record<string, unknown>).text, FULL_ENVELOPE.extra.text);
  assert.deepEqual(fullEnv, FULL_ENVELOPE, "非 slim 完全不变");

  const slim = await pageQuery(qctx, { query: "shortline_facts", slim: true, blockArgs: { facts: { date: "2026-12-28" } } }, deps);
  const slimEnv = slim.blocks[0]!.envelope as Record<string, unknown>;
  assert.equal(slim.blocks[0]!.status, "ok");
  assert.equal(slimEnv.evidence, undefined, "slim 裁掉 evidence");
  assert.deepEqual((slimEnv.extra as Record<string, unknown>).result, FULL_ENVELOPE.extra.result);
  assert.equal((slimEnv.extra as Record<string, unknown>).settled, true);
  assert.equal(Object.hasOwn(slimEnv.extra as object, "text"), false);
  // 其它页面字段不缩水
  assert.equal(slim.query, "shortline_facts");
  assert.equal(slim.title, "情绪复盘 · 盘面事实");
  assert.equal(slim.blocks[0]!.id, "facts");
  assert.equal(slim.blocks[0]!.fetched_at, "2026-12-29T02:00:00.000Z");
});

test("pageQuery:未声明 slim 的查询忽略 slim 请求(Review 保留完整证据,sectors 等不受影响)", async () => {
  assert.equal(currentPlugin().pageQueries?.review?.slim, undefined, "Review 查询不声明 slim");
  assert.equal(currentPlugin().pageQueries?.shortline_facts?.slim, true);
  const qctx = ctx();
  const deps = { fetch: fakeFetch(FULL_ENVELOPE), log: () => {}, onQueryLog: () => {} };
  const res = await pageQuery(qctx, { query: "sectors", slim: true }, deps);
  assert.deepEqual(res.blocks[0]!.envelope, FULL_ENVELOPE, "未声明 slim 的查询原样返回完整信封");
});

test("pageQuery:slim 不影响块状态与错误原因", async () => {
  const failedEnv = { status: "failed", fetched_at: "2026-12-29T02:00:00.000Z", reason: "上游超时", evidence: [{ id: "x" }], extra: { text: "t" }, errors: [{ error: "timeout" }], missing: [] };
  const r = await pageQuery(ctx(), { query: "shortline_facts", slim: true }, { fetch: fakeFetch(failedEnv), log: () => {}, onQueryLog: () => {} });
  const b = r.blocks[0]!;
  assert.equal(b.status, "failed");
  const env = b.envelope as Record<string, unknown>;
  assert.equal(env.reason, "上游超时");
  assert.equal(env.evidence, undefined);
  assert.deepEqual(env.errors, [{ error: "timeout" }]);
});
