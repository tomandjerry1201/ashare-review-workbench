/**
 * review_tiers 历史 DuckDB 口径测试:
 * - 已定稿历史日:涨停池来自本地历史库(通达信 zt_pool),行业来自 stock_industry 映射;来源动态标明;
 * - stock_industry 空档(2026-09-25..2026-12-23 无有效期覆盖行):涨停股按未分类时在 gaps 明确提示,不静默归为一组;
 * - 覆盖内空池:真实零涨停 vs 均为 ST 默认排除,保留 doc.note;
 * - 实时/未覆盖路径:东财口径未排除 ST、未定稿提示;
 * - refresh=1 只影响外部 ths_hot_reason 缓存,不把历史池切回实时。
 * 全部使用 os.tmpdir() 合成 DuckDB 与假取数脚本,不读/写真实库与 .local。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register.ts";
import { detectPython } from "../src/init.ts";
import { resetFetchBreaker, type ServiceContext } from "../src/service.ts";
import { resetSnapshotMemory } from "../src/snapshot.ts";
import { reviewTiers, TIERS_SOURCE_HISTORY, TIERS_SOURCE_LIVE } from "../src/finance/review_tiers.ts";
import { HISTORY_DB_ENV, closeHistoryDuckDb, resetHistoryDuckDb } from "../src/finance/history_duckdb.ts";
import { clearHistoryPolicyCaches } from "../src/finance/history_policy.ts";
import { clearHistoryDerivedCaches } from "../src/finance/history_derived.ts";
import { cleanupDataRoot } from "./helpers/storage.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? detectPython(path.join(REPO, "..")) ?? "python3";
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const NOW = new Date("2026-12-29T02:00:00Z"); // 北京时间 2026-12-29 10:00
const DATES = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28"];
const CODES = ["600001", "600002", "600003"];

const sq = (v: string | null): string => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);
const d = (v: string | null): string => (v === null ? "NULL" : `DATE ${sq(v)}`);
const dd = (iso: string) => iso.replaceAll("-", "");

async function createDuckDb(file: string, statements: string[]): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    for (const sql of statements) await conn.run(sql);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

function ztRow(date: string, code: string, name: string, boards: number, reason = "芯片"): string {
  return `INSERT INTO zt_pool VALUES (${sq(dd(date))},${sq(code)},${sq(name)},${boards},'09:30:00','09:30:00',0,${sq(reason)},10.0,10.0,1000000,1000.0,${sq(`${boards}板`)})`;
}

function fixtureStatements(): string[] {
  const stmts: string[] = [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES ${DATES.map((day, i) => `(${d(day)},${i + 1},'test')`).join(",")}`,
    `CREATE TABLE build_info(key VARCHAR, value VARCHAR)`,
    `INSERT INTO build_info VALUES ('built_at','2026-12-28T15:04:36+08:00')`,
    `CREATE TABLE dataset_catalog(table_name VARCHAR, date_max VARCHAR)`,
    `INSERT INTO dataset_catalog VALUES ('daily','2026-12-28'),('zt_pool','2026-12-28')`,
    `CREATE TABLE daily(code VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT, close DOUBLE, adj_factor DOUBLE)`,
    `CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE)`,
    // 历史月度覆盖到 2026-09-24;当前快照从 2026-12-24 起 → 2026-12-23 及之前无有效期覆盖行(与真实库空档一致)
    `INSERT INTO stock_industry VALUES
      ('600001','同花顺行业','旧行业',${d("2020-01-01")},${d("2026-09-24")}),
      ('600002','同花顺行业','旧行业',${d("2020-01-01")},${d("2026-09-24")}),
      ('600003','同花顺行业','旧行业',${d("2020-01-01")},${d("2026-09-24")}),
      ('600001','同花顺行业','半导体',${d("2026-12-24")},NULL),
      ('600002','同花顺行业','银行',${d("2026-12-24")},NULL),
      ('600003','同花顺行业','机器人',${d("2026-12-24")},NULL)`,
    `CREATE TABLE zt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 连续涨停天数 BIGINT, 首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR,
      涨停打开次数 BIGINT, 涨停原因 VARCHAR, 最新价 DOUBLE, 当日涨跌幅 DOUBLE, 封单金额 DOUBLE,
      涨停成交额_万 DOUBLE, 几天几板 VARCHAR
    )`,
  ];
  for (const day of DATES) {
    for (const code of CODES) {
      const isSt = day === "2026-12-25" && code === "600001" ? 1 : 0;
      const name = isSt ? "ST合成" : `股${code}`;
      stmts.push(`INSERT INTO daily VALUES (${sq(code)},${d(day)},${sq(name)},${isSt},10.0,1.0)`);
    }
  }
  stmts.push(
    ztRow("2026-12-21", "600001", "股600001", 1),
    ztRow("2026-12-21", "600002", "股600002", 1),
    ztRow("2026-12-22", "600001", "股600001", 2),
    ztRow("2026-12-22", "600002", "股600002", 1),
    ztRow("2026-12-23", "600001", "股600001", 3),
    ztRow("2026-12-23", "600002", "股600002", 2),
    ztRow("2026-12-23", "600003", "股600003", 1),
    // 2026-12-24 无涨停行(覆盖内空集 = 真实零涨停)
    // 2026-12-25 仅一只 ST 涨停(默认口径全部排除)
    ztRow("2026-12-25", "600001", "ST合成", 1, "ST板块"),
    // 2026-12-28:行业映射已有当前快照覆盖(valid_from 2026-12-24)
    ztRow("2026-12-28", "600001", "股600001", 1),
    ztRow("2026-12-28", "600002", "股600002", 1),
    ztRow("2026-12-28", "600003", "股600003", 1),
  );
  return stmts;
}

interface Fixture {
  dir: string;
  ctx: ServiceContext;
  calls: () => { ep: string; args: Record<string, unknown> }[];
  cleanup: () => Promise<void>;
}

function fakeFetch(repo: string): { ctx: ServiceContext; calls: () => { ep: string; args: Record<string, unknown> }[]; cleanup: () => void } {
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const log = path.join(repo, "calls.log");
  const cfgPath = path.join(repo, "cfg.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ reasons: [{ code: "600001", reason: "芯片+存储" }] }));
  const fake = `import json, os, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1] if '--endpoint' in a else ''
out = a[a.index('--out-dir') + 1]
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
cfg = json.load(open(${JSON.stringify(cfgPath)}, encoding='utf-8'))
with open(${JSON.stringify(log)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': ep, 'args': args}, ensure_ascii=False) + '\\n')
os.makedirs(os.path.join(out, 'raw'), exist_ok=True)
def done(env):
    print(json.dumps(env, ensure_ascii=False)); sys.exit(0)
if ep == 'ths_hot_reason':
    ref = 'raw/ths_hot_reason_%d.json' % os.getpid()
    json.dump({'data': cfg.get('reasons', [])}, open(os.path.join(out, ref), 'w', encoding='utf-8'), ensure_ascii=False)
    done({'status': 'ok', 'evidence': [{'field': 'hot_count', 'value': len(cfg.get('reasons', [])), 'raw_ref': ref}]})
if ep == 'tx_kline':
    done({'status': 'failed', 'reason': 'unexpected live kline', 'evidence': []})
done({'status': 'failed', 'reason': 'unexpected live call', 'evidence': []})
`;
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), fake, { mode: 0o700 });
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  return {
    ctx: { repoRoot: repo, dataRoot, python: PY, node: process.execPath },
    calls: () => {
      try {
        return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
          .map((l) => JSON.parse(l) as { ep: string; args: Record<string, unknown> });
      } catch {
        return [];
      }
    },
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

async function makeFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-tiers-hist-"));
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, fixtureStatements());
  await resetHistoryDuckDb();
  clearHistoryPolicyCaches();
  clearHistoryDerivedCaches();
  process.env[HISTORY_DB_ENV] = file;
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const fake = fakeFetch(repo);
  return {
    dir,
    ctx: fake.ctx,
    calls: fake.calls,
    cleanup: async () => {
      await closeHistoryDuckDb();
      if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
      else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
      await resetHistoryDuckDb();
      clearHistoryPolicyCaches();
      clearHistoryDerivedCaches();
      fake.cleanup();
      cleanupDataRoot(fake.ctx.dataRoot);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let active: Fixture | null = null;

afterEach(async () => {
  if (active) {
    await active.cleanup();
    active = null;
  }
  resetSnapshotMemory();
  resetFetchBreaker();
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

test("历史定稿日:来源为本地历史库(通达信+stock_industry);行业空档在 gaps 明示;refresh 只重取外部题材标签", async () => {
  active = await makeFixture();
  const { ctx } = active;
  const date = "2026-12-23";
  const r = await reviewTiers(ctx, { date }, new AbortController().signal, NOW);
  assert.equal(r.source, TIERS_SOURCE_HISTORY);
  assert.equal(r.provisional, false);
  assert.ok(r.source.includes("本地历史库") && r.source.includes("stock_industry"));
  assert.equal(r.total, 3);
  assert.deepEqual(r.groups.map((g) => [g.industry, g.tier, g.today, g.prev]), [["未分类", "mainline", 3, [2, 2]]]);
  assert.ok(
    r.gaps.some((g) => g.includes("stock_industry 未覆盖 2026-12-23") && g.includes("按未分类处理") && g.includes("行业分档不可靠")),
    JSON.stringify(r.gaps),
  );
  assert.ok(r.notes?.some((n) => n.includes("ths_hot_reason") && n.includes("非本地历史库")));
  assert.equal(active.calls().filter((c) => c.ep === "em_zt_pool").length, 0, "历史定稿日不调用东财涨停池");
  const thsBefore = active.calls().filter((c) => c.ep === "ths_hot_reason").length;
  assert.equal(thsBefore, 1);

  // refresh=1 只影响外部 ths_hot_reason 缓存;历史池仍从 DB 读取
  const r2 = await reviewTiers(ctx, { date, refresh: "1" }, new AbortController().signal, NOW);
  assert.equal(r2.source, TIERS_SOURCE_HISTORY);
  assert.deepEqual(r2.groups, r.groups);
  assert.equal(active.calls().filter((c) => c.ep === "em_zt_pool").length, 0, "refresh 不把历史池切回实时");
  assert.equal(active.calls().filter((c) => c.ep === "ths_hot_reason").length, thsBefore + 1, "refresh 重取外部题材标签");
});

test("覆盖内空池:真实零涨停与均为 ST 默认排除区分,并保留 doc.note 说明", async () => {
  active = await makeFixture();
  const { ctx } = active;

  const zero = await reviewTiers(ctx, { date: "2026-12-24" }, new AbortController().signal, NOW);
  assert.equal(zero.source, TIERS_SOURCE_HISTORY);
  assert.equal(zero.total, 0);
  assert.deepEqual(zero.groups, []);
  const zeroGap = zero.gaps.find((g) => g.startsWith("2026-12-24 的涨停池为空"));
  assert.ok(zeroGap && zeroGap.includes("真实零涨停") && zeroGap.includes("覆盖内空集"), JSON.stringify(zero.gaps));

  const st = await reviewTiers(ctx, { date: "2026-12-25" }, new AbortController().signal, NOW);
  assert.equal(st.source, TIERS_SOURCE_HISTORY);
  assert.equal(st.total, 0);
  assert.deepEqual(st.groups, []);
  const stGap = st.gaps.find((g) => g.startsWith("2026-12-25 的涨停池为空"));
  assert.ok(stGap && stGap.includes("均为 ST 默认排除") && stGap.includes("均为 ST 默认已排除"), JSON.stringify(st.gaps));
  assert.ok(st.gaps.some((g) => g.startsWith("2026-12-24 的涨停池为空") && g.includes("真实零涨停")), JSON.stringify(st.gaps));
  assert.equal(active.calls().filter((c) => c.ep === "em_zt_pool").length, 0, "覆盖内空池不回落实时");
});

test("历史定稿日行业映射覆盖正常时按 stock_industry 分档,不误报行业空档", async () => {
  active = await makeFixture();
  const { ctx } = active;
  const r = await reviewTiers(ctx, { date: "2026-12-28" }, new AbortController().signal, NOW);
  assert.equal(r.source, TIERS_SOURCE_HISTORY);
  assert.equal(r.total, 3);
  assert.deepEqual(r.groups.map((g) => g.industry).sort(), ["半导体", "机器人", "银行"]);
  assert.ok(!r.gaps.some((g) => g.startsWith("2026-12-28") && g.includes("stock_industry")), JSON.stringify(r.gaps));
  assert.ok(!r.gaps.some((g) => g.includes("未分类")), JSON.stringify(r.gaps));
});

test("实时路径来源标明东财口径未排除 ST/未定稿,并在 notes 明示", async () => {
  // 不配置 DuckDB(历史库未启用) → 走实时东财路径
  await resetHistoryDuckDb();
  delete process.env[HISTORY_DB_ENV];
  clearHistoryPolicyCaches();
  clearHistoryDerivedCaches();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-tiers-live-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const fake = fakeFetch(repo);
  // 给 em_zt_pool 一个假池文档:直接复用 fake 脚本会返回 failed,因此另写一个最小模拟
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  const liveFake = `import json, os, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1] if '--endpoint' in a else ''
out = a[a.index('--out-dir') + 1]
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
open(${JSON.stringify(path.join(repo, "calls.log"))}, 'a', encoding='utf-8').write(json.dumps({'ep': ep, 'args': args}, ensure_ascii=False) + '\\n')
os.makedirs(os.path.join(out, 'raw'), exist_ok=True)
def done(env):
    print(json.dumps(env, ensure_ascii=False)); sys.exit(0)
if ep == 'em_zt_pool':
    d = args.get('date', '')
    pool = [{'c': '600001', 'n': '*ST某', 'hybk': '半导体', 'lbc': 1}, {'c': '600002', 'n': '乙', 'hybk': '半导体', 'lbc': 2}] if d == '20260108' else []
    ref = 'raw/em_zt_pool_%s_%d.json' % (d, os.getpid())
    json.dump({'data': {'pool': pool}}, open(os.path.join(out, ref), 'w', encoding='utf-8'), ensure_ascii=False)
    done({'status': 'ok', 'evidence': [{'field': 'zt_count', 'value': len(pool), 'raw_ref': ref}]})
if ep == 'ths_hot_reason':
    ref = 'raw/ths_hot_reason_%d.json' % os.getpid()
    json.dump({'data': []}, open(os.path.join(out, ref), 'w', encoding='utf-8'), ensure_ascii=False)
    done({'status': 'ok', 'evidence': [{'field': 'hot_count', 'value': 0, 'raw_ref': ref}]})
if ep == 'tx_kline':
    ref = 'raw/tx_%d.json' % os.getpid()
    json.dump({'rows': [{'date': '2026-01-05'}, {'date': '2026-01-06'}, {'date': '2026-01-07'}, {'date': '2026-01-08'}]}, open(os.path.join(out, ref), 'w', encoding='utf-8'))
    done({'status': 'ok', 'evidence': [{'field': 'kline_points', 'value': 4, 'raw_ref': ref}]})
done({'status': 'failed', 'reason': 'unknown', 'evidence': []})
`;
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), liveFake, { mode: 0o700 });
  try {
    const r = await reviewTiers(fake.ctx, { date: "2026-01-08" }, new AbortController().signal, new Date("2026-01-08T08:00:00Z"));
    assert.equal(r.source, TIERS_SOURCE_LIVE);
    assert.equal(r.provisional, true);
    assert.ok(r.source.includes("东财") && r.source.includes("实时") && r.source.includes("未定稿") && r.source.includes("未排除 ST"));
    assert.ok(r.notes?.some((n) => n.includes("实时东财口径") && n.includes("未排除 ST") && n.includes("未定稿")), JSON.stringify(r.notes));
    assert.equal(r.total, 2);
  } finally {
    fake.cleanup();
    cleanupDataRoot(fake.ctx.dataRoot);
    fs.rmSync(dir, { recursive: true, force: true });
    resetSnapshotMemory();
    resetFetchBreaker();
  }
});
