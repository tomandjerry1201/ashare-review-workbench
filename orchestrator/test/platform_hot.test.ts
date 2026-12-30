/**
 * 平台热榜：聚合东财/股吧人气榜与同花顺热榜。
 * 全部用合成证据信封，不访问真实网络。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { mergePlatformHot, parseEmHotEnvelope, parseThsHotEnvelope, platformHotView } from "../src/finance/platform_hot.ts";
import type { ServiceContext } from "../src/service.ts";

const ctx: ServiceContext = { repoRoot: process.cwd(), dataRoot: "/tmp/vra-platform-hot-test", python: "python3", node: process.execPath };

function ev(field: string, value: unknown, code: string, note = "") {
  return { field, value, record_key: code, note };
}

const EM_ENV = {
  status: "ok",
  evidence: [
    ev("hot_rank", 1, "600519", "600519 贵州茅台 排名变化 2"),
    ev("change_pct", 1.25, "600519", "600519 贵州茅台 排名变化 2"),
    ev("price", 1500, "600519", "600519 贵州茅台 排名变化 2"),
    ev("hot_rank_chg", 2, "600519", "600519 贵州茅台 排名变化 2"),
    ev("hot_rank", 2, "000001", "000001 平安银行 排名变化 -1"),
    ev("change_pct", -0.5, "000001", "000001 平安银行 排名变化 -1"),
    ev("price", 11.2, "000001", "000001 平安银行 排名变化 -1"),
    ev("hot_rank_chg", -1, "000001", "000001 平安银行 排名变化 -1"),
  ],
};

const THS_ENV = {
  status: "ok",
  evidence: [
    ev("ths_hot_rank", 1, "300750", "300750 宁德时代 排名变化 5 概念=锂电,新能源车 人气龙头"),
    ev("ths_hot_heat", 12345, "300750", "300750 宁德时代 排名变化 5 概念=锂电,新能源车 人气龙头"),
    ev("change_pct", 2.1, "300750", "300750 宁德时代 排名变化 5 概念=锂电,新能源车 人气龙头"),
    ev("hot_rank_chg", 5, "300750", "300750 宁德时代 排名变化 5 概念=锂电,新能源车 人气龙头"),
    ev("ths_hot_rank", 2, "600519", "600519 贵州茅台 排名变化 0 概念=白酒 人气龙头"),
    ev("ths_hot_heat", 9999, "600519", "600519 贵州茅台 排名变化 0 概念=白酒 人气龙头"),
    ev("change_pct", 1.05, "600519", "600519 贵州茅台 排名变化 0 概念=白酒 人气龙头"),
  ],
};

const resultOf = (envelope: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  envelope, exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false,
  fetched_at: "2026-12-30T10:00:00.000Z", ...extra,
});

test("平台热榜：解析两份榜单证据里的名次、名称、涨跌幅、排名变化与人气标签", () => {
  const em = parseEmHotEnvelope(EM_ENV);
  assert.equal(em.length, 2);
  assert.deepEqual(em[0], {
    code: "600519", name: "贵州茅台", rank: 1, pct: 1.25, price: 1500, rank_chg: 2, heat: null, concepts: [], tag: "",
  });
  assert.equal(em[1]!.name, "平安银行");
  const ths = parseThsHotEnvelope(THS_ENV);
  assert.equal(ths.length, 2);
  assert.equal(ths[0]!.code, "300750");
  assert.equal(ths[0]!.name, "宁德时代");
  assert.equal(ths[0]!.heat, 12345);
  assert.deepEqual(ths[0]!.concepts, ["锂电", "新能源车"]);
  assert.equal(ths[0]!.tag, "人气龙头");
  assert.equal(ths[1]!.rank, 2);
});

test("平台热榜：按名次折算综合热度，两个榜都上榜的排在前面", () => {
  const rows = mergePlatformHot([
    { key: "eastmoney", label: "东方财富 / 股吧人气榜", entries: parseEmHotEnvelope(EM_ENV) },
    { key: "ths", label: "同花顺热榜", entries: parseThsHotEnvelope(THS_ENV) },
  ]);
  assert.deepEqual(rows.map((r) => r.code), ["600519", "300750", "000001"]);
  const top = rows[0]!;
  assert.equal(top.rank, 1);
  assert.equal(top.name, "贵州茅台");
  // 东财第 1（100）+ 同花顺第 2（50）平均 = 75
  assert.equal(top.score, 75);
  assert.equal(top.source_count, 2);
  assert.deepEqual(top.sources.map((s) => [s.key, s.rank, s.score]), [["eastmoney", 1, 100], ["ths", 2, 50]]);
  assert.deepEqual(top.concepts, ["白酒"]);
  // 两个榜都有效时，只在同花顺上榜第 1（100 分 ÷ 2 个有效榜）= 50
  assert.equal(rows[1]!.score, 50);
  assert.equal(rows[1]!.source_count, 1);
  // 只在东财上榜第 2（50 分 ÷ 2 个有效榜）= 25
  assert.equal(rows[2]!.score, 25);
  assert.equal(rows[2]!.pct, -0.5);
});

test("平台热榜：一榜失败时另一榜照常展示并写清缺口", async () => {
  const calls: Array<{ endpoint: string; args?: Record<string, unknown> }> = [];
  const fakeFetch = (async (_ctx: ServiceContext, req: { endpoint: string; args?: Record<string, unknown> }) => {
    calls.push({ endpoint: req.endpoint, args: req.args });
    if (req.endpoint === "em_hot_rank") throw new Error("东财接口 502");
    return resultOf(THS_ENV, { cached: true });
  }) as never;
  const view = await platformHotView(ctx, {}, new AbortController().signal, {
    fetch: fakeFetch, now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  assert.equal(view.rows.length, 2);
  assert.equal(view.rows[0]!.name, "宁德时代");
  const emStatus = view.sources.find((s) => s.key === "eastmoney")!;
  assert.equal(emStatus.ok, false);
  assert.match(emStatus.error ?? "", /502/);
  const thsStatus = view.sources.find((s) => s.key === "ths")!;
  assert.equal(thsStatus.ok, true);
  assert.equal(thsStatus.cached, true);
  assert.equal(thsStatus.count, 2);
  assert.ok(view.gaps.some((g) => g.includes("东方财富")));
  assert.match(view.formula, /综合热度/);
  assert.deepEqual(calls.find((c) => c.endpoint === "em_hot_rank")?.args, { top: 30 });
  assert.deepEqual(calls.find((c) => c.endpoint === "ths_hot_list")?.args, { period: "hour" });
});

test("平台热榜：refresh 参数只接受 1；两榜都失败时返回空列表与两条缺口", async () => {
  await assert.rejects(
    () => platformHotView(ctx, { refresh: "0" }, new AbortController().signal, { fetch: (async () => { throw new Error("should not fetch"); }) as never }),
    /refresh 只能是 1/,
  );
  const failFetch = (async () => ({ envelope: { status: "failed", reason: "上游超时" }, exit_code: 0, out_dir: "", duration_ms: 1, stderr_tail: "", cached: false, fetched_at: "2026-12-30T10:00:00.000Z" })) as never;
  const view = await platformHotView(ctx, { refresh: "1" }, new AbortController().signal, { fetch: failFetch });
  assert.deepEqual(view.rows, []);
  assert.equal(view.sources.every((s) => !s.ok), true);
  assert.equal(view.gaps.length, 2);
});
