/**
 * 短线历史端点接入本地 DuckDB(P0-1)测试:
 * - 上下文构建:交易日历 / 池子(ST 排除、首封排序) / 原因(. → +) / 昨日涨停股复权表现 / 结构字段;
 * - fetchEndpoint 历史日期注入本地上下文(不联网、不 spawn 真实取数),snapshot scope / 缓存 / fresh / 今日 / 非交易日 / 未覆盖;
 * - historyEndpointResult 直接调用同样返回本地结果(冒烟/测试入口);
 * - DuckDB 不可用 / 维护锁错误分类保持。
 * 全部使用 os.tmpdir() 合成 DuckDB 与假 Python 脚本,不读真实库/.local。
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
import { ServiceError, fetchEndpoint, resetFetchBreaker, type FetchResult, type ServiceContext } from "../src/service.ts";
import { readSnapshot, resetSnapshotMemory, snapshotKey } from "../src/snapshot.ts";
import { closeHistoryDuckDb, duckDbGeneration, isDuckDbHistoryEnabled, resetHistoryDuckDb, HISTORY_DB_ENV } from "../src/finance/history_duckdb.ts";
import { historyEndpointResult, isHistoryEndpoint } from "../src/finance/history_endpoints.ts";
import { buildShortlineLocalContext } from "../src/finance/shortline_history.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? detectPython(path.join(REPO, "..")) ?? "python3";
const NOW = new Date("2026-12-29T02:00:00Z"); // 北京时间 2026-12-29 10:00
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const DATES = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28"];

const SHORTLINE_EPS = [
  "cn_shortline_emotion", "cn_shortline_cycle", "cn_shortline_daily", "cn_shortline_settled",
  "cn_shortline_facts", "cn_shortline_themes", "cn_shortline_firstboard", "cn_shortline_board_ladder",
  "cn_shortline_theme_rotation", "cn_shortline_structure",
] as const;

const ARGS: Record<(typeof SHORTLINE_EPS)[number], Record<string, unknown>> = {
  cn_shortline_emotion: { date: "2026-12-28" },
  cn_shortline_cycle: { date: "2026-12-28", lookback: 4 },
  cn_shortline_daily: { date: "2026-12-28" },
  cn_shortline_settled: { date: "2026-12-28" },
  cn_shortline_facts: { date: "2026-12-28" },
  cn_shortline_themes: { date: "2026-12-28" },
  cn_shortline_firstboard: { date: "2026-12-28" },
  cn_shortline_board_ladder: { date: "2026-12-28" },
  cn_shortline_theme_rotation: { date: "2026-12-28", days: 3 },
  cn_shortline_structure: { date: "2026-12-28" },
};

function sq(v: string | null): string { return v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`; }
function num(v: number | null): string { return v === null ? "NULL" : String(v); }
function d(v: string | null): string { return v === null ? "NULL" : `DATE ${sq(v)}`; }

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

async function setDuckEnv(dbPath: string | null): Promise<void> {
  await resetHistoryDuckDb();
  if (dbPath === null) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = dbPath;
}

afterEach(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

function zt(date: string, code: string, name: string, boards: number, first: string, last: string,
  reason: string, broken = 0, stat = "", pct = 10.0): string {
  return `INSERT INTO zt_pool VALUES (${sq(date)},${sq(code)},${sq(name)},${boards},${sq(first)},${sq(last)},${broken},${sq(reason)},10.0,${pct},1000000,1000.0,${sq(stat)})`;
}
function zb(date: string, code: string, name: string, first: string, broken: number, pct: number): string {
  return `INSERT INTO zb_pool VALUES (${sq(date)},${sq(code)},${sq(name)},${sq(first)},${sq(first)},${broken},10.0,${pct},1000.0)`;
}
function dt(date: string, code: string, name: string, industry: string, consec: number, pct: number): string {
  return `INSERT INTO dt_pool VALUES (${sq(date)},${sq(code)},${sq(name)},0,${sq(industry)},${consec},'09:30:00','09:30:00',0,5.0,${pct},1000000,1000000,1.0,NULL)`;
}

function fixtureStatements(): string[] {
  const stmts: string[] = [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES ${DATES.map((day, i) => `(${d(day)},${i + 1},'test')`).join(",")}`,
    `CREATE TABLE build_info(key VARCHAR, value VARCHAR)`,
    `INSERT INTO build_info VALUES ('built_at','2026-12-28T15:04:36+08:00')`,
    `CREATE TABLE daily(code VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT, close DOUBLE, adj_factor DOUBLE)`,
    `CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE)`,
    `INSERT INTO stock_industry VALUES
      ('600001','同花顺行业','半导体',${d("2020-01-01")},NULL),
      ('600002','同花顺行业','半导体',${d("2020-01-01")},NULL),
      ('600003','同花顺行业','机器人',${d("2020-01-01")},NULL),
      ('600010','同花顺行业','半导体',${d("2020-01-01")},NULL),
      ('600011','同花顺行业','银行',${d("2020-01-01")},NULL)`,
    `CREATE TABLE zt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 连续涨停天数 BIGINT, 首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR,
      涨停打开次数 BIGINT, 涨停原因 VARCHAR, 最新价 DOUBLE, 当日涨跌幅 DOUBLE, 封单金额 DOUBLE,
      涨停成交额_万 DOUBLE, 几天几板 VARCHAR
    )`,
    `CREATE TABLE zb_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR,
      涨停打开次数 BIGINT, 最新价 DOUBLE, 涨跌幅 DOUBLE, 涨停成交额_万 DOUBLE
    )`,
    `CREATE TABLE dt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 是否ST BIGINT, 所属行业 VARCHAR, 连续跌停天数 BIGINT,
      首次跌停时间 VARCHAR, 最近跌停时间 VARCHAR, 跌停打开次数 BIGINT, 收盘价 DOUBLE, 涨跌幅 DOUBLE,
      封单金额 DOUBLE, 成交额 DOUBLE, 换手率 DOUBLE, 流通市值 DOUBLE
    )`,
  ];
  // 日线:给所有池子代码各日给行情;600099 是 ST(验证默认排除)
  const closes: Record<string, Record<string, number>> = {
    "2026-12-23": { "600001": 10, "600002": 5, "600003": 10, "600010": 10, "600011": 10, "600099": 5 },
    "2026-12-24": { "600001": 11, "600002": 5, "600003": 10, "600010": 10, "600011": 10, "600099": 5 },
    "2026-12-25": { "600001": 10, "600002": 5, "600003": 10, "600010": 10, "600011": 10, "600099": 5 },
    "2026-12-28": { "600001": 11, "600002": 5.25, "600003": 11, "600010": 10.4, "600011": 9, "600099": 5.5 },
  };
  for (const day of DATES) {
    for (const [code, close] of Object.entries(closes[day]!)) {
      const isSt = code === "600099" ? 1 : 0;
      stmts.push(`INSERT INTO daily VALUES (${sq(code)},${d(day)},${sq(isSt ? "ST合成" : `股${code}`)},${isSt},${num(close)},1.0)`);
    }
  }
  // 池子
  stmts.push(
    zt("20261223", "600001", "股600001", 1, "09:30:00", "09:30:00", "芯片"),
    zt("20261223", "600002", "股600002", 1, "09:35:00", "09:35:00", "算力"),
    zt("20261224", "600001", "股600001", 2, "09:25:00", "09:25:00", "芯片"),
    zt("20261224", "600002", "股600002", 1, "09:30:00", "09:30:00", "算力"),
    zt("20261225", "600001", "股600001", 2, "09:25:00", "09:30:00", "芯片.算力"),
    zt("20261225", "600002", "股600002", 1, "09:30:00", "09:30:00", "芯片.国企改革"),
    zt("20261225", "600099", "ST合成", 1, "09:31:00", "09:31:00", "ST板块.芯片"),
    zt("20261228", "600001", "股600001", 3, "09:25:00", "09:25:00", "芯片.算力.国企改革"),
    zt("20261228", "600002", "股600002", 2, "09:30:00", "09:30:00", "芯片"),
    zt("20261228", "600003", "股600003", 1, "10:00:00", "10:00:00", "机器人.减速器"),
    zb("20261223", "600010", "股600010", "10:00:00", 1, 3.0),
    zb("20261224", "600010", "股600010", "10:00:00", 1, 3.0),
    zb("20261225", "600010", "股600010", "10:00:00", 1, 3.0),
    zb("20261228", "600010", "股600010", "10:30:00", 2, 4.0),
    dt("20261225", "600011", "股600011", "银行", 1, -10.0),
    dt("20261228", "600011", "股600011", "银行", 2, -10.0),
  );
  return stmts;
}

interface Fixture { dir: string; file: string; cleanup: () => Promise<void>; }

async function makeDuckFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-duck-"));
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, fixtureStatements());
  await setDuckEnv(file);
  return {
    dir,
    file,
    cleanup: async () => {
      await closeHistoryDuckDb();
      if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
      else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
      await resetHistoryDuckDb();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 假 Python 取数器:看到上下文环境变量就读上下文文件并返回本地结果;没有就返回 live_fake。记录调用与 env 是否注入。 */
function fakeFetchRepo(): {
  ctx: ServiceContext;
  calls: () => { ep: string; args: Record<string, unknown>; ctx: boolean; ctx_size: number }[];
  cleanup: () => void;
} {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-fetch-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const callsPath = path.join(repo, "calls.log");
  const fake = `import json, os, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1]
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
ctx_path = os.environ.get('ASTOCK_SHORTLINE_LOCAL_CONTEXT', '')
ctx_data = None
if ctx_path:
    with open(ctx_path, encoding='utf-8') as f:
        ctx_data = json.load(f)
with open(${JSON.stringify(callsPath)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': ep, 'args': args, 'ctx': bool(ctx_path), 'ctx_size': os.path.getsize(ctx_path) if ctx_path else 0}, ensure_ascii=False) + '\\n')
def ev(field, value, period):
    return {'id': 'ev-' + field, 'symbol': 'MARKET', 'market': 'CN', 'field': field, 'value': value,
            'unit': 'x', 'currency': 'n/a', 'period': period, 'as_of': period, 'source': 'fake',
            'endpoint': ep, 'fetched_at': '2026-12-29T10:00:00+08:00',
            'adjustment': 'not_applicable', 'raw_ref': None}
if ctx_data is not None and ep.startswith('cn_shortline_'):
    day = ctx_data.get('date', '')
    zt = (ctx_data.get('pool_days', {}).get(day) or {}).get('zt')
    reasons = (ctx_data.get('reasons', {}).get(day) or {})
    settled = (ctx_data.get('settled', {}).get(day) or {}).get('rows') or []
    env = {'script': ep, 'symbol': 'MARKET', 'market': 'CN', 'status': 'ok',
           'fetched_at': '2026-12-29T10:00:00+08:00', 'primary_source': 'eastmoney+calc', 'used_sources': ['eastmoney+calc'],
           'evidence': [ev('local_marker', 1, day), ev('limit_up_count', len(zt) if isinstance(zt, list) else -1, day), ev('settled_count', len(settled), day)],
           'extra': {'history_source': 'local_duckdb', 'context_date': day, 'context_ep': ctx_data.get('endpoint'),
                     'zt_count': len(zt) if isinstance(zt, list) else None, 'reason_count': len(reasons),
                     'settled_ret_first': settled[0]['ret'] if settled else None,
                     'raw_binding': 'duckdb'},
           'errors': [], 'missing': []}
    print(json.dumps(env, ensure_ascii=False))
else:
    env = {'script': ep, 'symbol': 'MARKET', 'market': 'CN', 'status': 'ok',
           'fetched_at': '2026-12-29T10:00:00+08:00', 'primary_source': 'fake', 'used_sources': ['fake'],
           'evidence': [ev('fake_marker', 1, '2026-12-29')], 'extra': {'live_fake': True}, 'errors': [], 'missing': []}
    print(json.dumps(env, ensure_ascii=False))
`;
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), fake, { mode: 0o700 });
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  return {
    ctx: { repoRoot: repo, dataRoot, python: PY, node: process.execPath },
    calls: () => {
      try {
        return fs.readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean)
          .map((l) => JSON.parse(l) as { ep: string; args: Record<string, unknown>; ctx: boolean; ctx_size: number });
      } catch {
        return [];
      }
    },
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

test("isHistoryEndpoint 包含 10 个短线历史端点,不含实时/盯盘端点", () => {
  for (const ep of SHORTLINE_EPS) assert.equal(isHistoryEndpoint(ep), true, ep);
  for (const ep of ["cn_shortline_live", "cn_shortline_ladder", "cn_shortline_turnover_top", "cn_shortline_bigcaps", "em_zt_pool"]) {
    assert.equal(isHistoryEndpoint(ep), ep === "em_zt_pool", ep);
  }
});

test("本地上下文构建:池子(排除 ST / 首封排序) / 原因(.→+) / 昨日涨停股复权表现 / 结构字段 / 窗口", async () => {
  const fx = await makeDuckFixture();
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-data-"));
  try {
    const dailyPath = await buildShortlineLocalContext(dataRoot, "cn_shortline_daily", ARGS.cn_shortline_daily, NOW);
    assert.ok(dailyPath && dailyPath.startsWith(path.join(fs.realpathSync(dataRoot), "state", "shortline-local")));
    const daily = JSON.parse(fs.readFileSync(dailyPath!, "utf8")) as {
      date: string; prev_date: string; trade_dates: string[];
      pool_days: Record<string, { zt: { code: string; boards: number; first_seal: string; sector: string }[]; zb: { code: string }[] }>;
      reasons: Record<string, Record<string, string>>;
      settled: Record<string, { rows: { code: string; ret: number; prev_boards: number; seal_time: string; sector: string }[]; fields: string[] }>;
    };
    assert.equal(daily.date, "2026-12-28");
    assert.equal(daily.prev_date, "2026-12-25");
    assert.deepEqual(daily.trade_dates, DATES);
    assert.deepEqual(daily.pool_days["2026-12-28"]!.zt.map((r) => [r.code, r.boards, r.first_seal]), [["600001", 3, "092500"], ["600002", 2, "093000"], ["600003", 1, "100000"]]);
    assert.deepEqual(daily.pool_days["2026-12-25"]!.zt.map((r) => r.code), ["600001", "600002"], "ST 600099 默认排除");
    assert.equal(daily.pool_days["2026-12-28"]!.zt[0]!.sector, "半导体");
    assert.equal(daily.pool_days["2026-12-28"]!.zb.length, 1);

    const reasonsPath = await buildShortlineLocalContext(dataRoot, "cn_shortline_themes", ARGS.cn_shortline_themes, NOW);
    const themes = JSON.parse(fs.readFileSync(reasonsPath!, "utf8")) as { reasons: Record<string, Record<string, string>> };
    assert.equal(themes.reasons["2026-12-28"]!["600001"], "芯片+算力+国企改革", "点号分隔转加号");
    assert.equal(themes.reasons["2026-12-28"]!["600099"], undefined, "ST 排除后不编造原因");

    const settled = daily.settled["2026-12-28"]!;
    assert.deepEqual(settled.rows.map((r) => [r.code, r.ret, r.prev_boards, r.seal_time, r.sector]), [
      ["600001", 10, 2, "092500", "半导体"],
      ["600002", 5, 1, "093000", "半导体"],
    ]);
    assert.ok(settled.fields.includes("ret"));

    const cyclePath = await buildShortlineLocalContext(dataRoot, "cn_shortline_cycle", ARGS.cn_shortline_cycle, NOW);
    const cycle = JSON.parse(fs.readFileSync(cyclePath!, "utf8")) as { pool_days: Record<string, unknown> };
    assert.deepEqual(Object.keys(cycle.pool_days).sort(), DATES.slice().sort());

    const rotPath = await buildShortlineLocalContext(dataRoot, "cn_shortline_theme_rotation", ARGS.cn_shortline_theme_rotation, NOW);
    const rot = JSON.parse(fs.readFileSync(rotPath!, "utf8")) as { pool_days: Record<string, unknown>; reasons: Record<string, unknown> };
    assert.deepEqual(Object.keys(rot.pool_days).sort(), ["2026-12-24", "2026-12-25", "2026-12-28"]);
    assert.deepEqual(Object.keys(rot.reasons).sort(), ["2026-12-24", "2026-12-25", "2026-12-28"]);

    const structPath = await buildShortlineLocalContext(dataRoot, "cn_shortline_structure", ARGS.cn_shortline_structure, NOW);
    const struct = JSON.parse(fs.readFileSync(structPath!, "utf8")) as { pool_fields: Record<string, string[]> };
    assert.ok(struct.pool_fields.zt!.includes("代码") && struct.pool_fields.zt!.includes("涨停原因"));
    assert.deepEqual(struct.pool_fields.zt!, [...struct.pool_fields.zt!].sort());

    // 不适用场景返回 null
    assert.equal(await buildShortlineLocalContext(dataRoot, "cn_shortline_daily", { date: "2026-12-29" }, NOW), null, "今日");
    assert.equal(await buildShortlineLocalContext(dataRoot, "cn_shortline_daily", { date: "2026-12-26" }, NOW), null, "非交易日");
    assert.equal(await buildShortlineLocalContext(dataRoot, "cn_shortline_daily", { date: "2026-12-22" }, NOW), null, "未覆盖");
    assert.equal(await buildShortlineLocalContext(dataRoot, "cn_shortline_daily", {}, NOW), null, "缺日期");
    assert.equal(await buildShortlineLocalContext(dataRoot, "cn_shortline_live", { date: "2026-12-28" }, NOW), null, "不支持的端点");
    // 上下文内容不含本机绝对路径
    assert.ok(!fs.readFileSync(dailyPath!, "utf8").includes(dataRoot));
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
    await fx.cleanup();
  }
});

test("historyEndpointResult 直接调用:返回本地结果;今日 / 非交易日 / 未覆盖返回 null;不暴露上下文路径", async () => {
  const fx = await makeDuckFixture();
  const live = fakeFetchRepo();
  try {
    const r = await historyEndpointResult({ dataRoot: live.ctx.dataRoot, repoRoot: live.ctx.repoRoot, python: PY }, "cn_shortline_daily", ARGS.cn_shortline_daily, NOW);
    assert.ok(r);
    const env = r!.envelope as { status?: string; evidence?: unknown[]; extra?: Record<string, unknown> };
    assert.equal(env.status, "ok");
    assert.equal(env.evidence!.length, 3);
    assert.equal(env.extra?.history_source, "local_duckdb");
    assert.equal(env.extra?.raw_binding, "duckdb");
    assert.equal(env.extra?.archive_derived, true);
    assert.equal(env.extra?.zt_count, 3);
    assert.equal(env.extra?.settled_ret_first, 10);
    assert.equal(r!.cached, true);
    assert.ok(!JSON.stringify(r).includes(live.ctx.dataRoot), "响应里不得出现本机上下文绝对路径");
    const calls = live.calls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.ep, "cn_shortline_daily");
    assert.equal(calls[0]!.ctx, true);
    assert.ok(calls[0]!.ctx_size > 0);

    for (const args of [{ date: "2026-12-29" }, { date: "2026-12-26" }, { date: "2026-12-22" }]) {
      assert.equal(await historyEndpointResult({ dataRoot: live.ctx.dataRoot, repoRoot: live.ctx.repoRoot, python: PY }, "cn_shortline_daily", args, NOW), null);
    }
    assert.equal(live.calls().length, 1, "不适用场景不 spawn 计算器");
  } finally {
    live.cleanup();
    await fx.cleanup();
  }
});

test("fetchEndpoint 历史日期注入本地上下文:10 个端点走本地、不联网;快照按 DuckDB scope 缓存;fresh 仍读 DB;今日/非交易日/未覆盖走实时", async () => {
  const fx = await makeDuckFixture();
  const live = fakeFetchRepo();
  try {
    for (const ep of SHORTLINE_EPS) {
      const r = await fetchEndpoint(live.ctx, { endpoint: ep, args: { ...ARGS[ep] } });
      const env = r.envelope as { status?: string; evidence?: unknown[]; extra?: Record<string, unknown> };
      assert.equal(env.status, "ok", ep);
      assert.ok(Array.isArray(env.evidence) && env.evidence.length > 0, ep);
      assert.equal(env.extra?.history_source, "local_duckdb", ep);
      assert.equal(env.extra?.raw_binding, "duckdb", ep);
      assert.equal(env.extra?.context_ep, ep, ep);
      assert.equal(env.extra?.context_date, "2026-12-28", ep);
      assert.ok(!JSON.stringify(r).includes(live.ctx.dataRoot), `${ep} 响应里不得出现上下文路径`);
    }
    const calls = live.calls();
    assert.equal(calls.length, SHORTLINE_EPS.length, "每个端点只 spawn 一次假取数器");
    assert.ok(calls.every((c) => c.ctx === true && c.ctx_size > 0), "每个子进程都拿到本地上下文环境变量");
    assert.ok(calls.every((c) => !c.args || Object.keys(c.args).length > 0));

    // 快照:按 DuckDB scope 写入;第二次命中快照,不再 spawn
    const scope = { namespace: "duckdb-v2", source: "history_duckdb", version: duckDbGeneration() };
    const key = snapshotKey("cn_shortline_daily", "", { date: "2026-12-28" }, scope);
    const snap = readSnapshot<FetchResult>(live.ctx.dataRoot, key);
    assert.ok(snap, "应写入带 DuckDB 作用域的快照");
    assert.equal(snap!.namespace, "duckdb-v2");
    assert.equal(snap!.source, "history_duckdb");
    assert.equal(snap!.version, scope.version);
    const before = live.calls().length;
    resetSnapshotMemory();
    const again = await fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-28" } });
    assert.equal(again.cached, true);
    assert.equal((again.envelope as { extra?: Record<string, unknown> }).extra?.history_source, "local_duckdb");
    assert.equal(live.calls().length, before, "命中快照不 spawn");

    // fresh 只绕过快照缓存重新读取来源:已定稿日期仍读 DB 主口径(不注入实时取数)
    const fresh = await fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-28" }, consistency: { mode: "fresh" } });
    assert.equal((fresh.envelope as { extra?: Record<string, unknown> }).extra?.history_source, "local_duckdb");
    assert.equal((fresh.envelope as { extra?: Record<string, unknown> }).extra?.live_fake, undefined);
    const freshCall = live.calls()[live.calls().length - 1]!;
    assert.equal(freshCall.ep, "cn_shortline_daily");
    assert.equal(freshCall.ctx, true);

    // 非交易日 / 未覆盖 / 今日 走实时
    for (const date of ["2026-12-26", "2026-12-22"]) {
      const r = await fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date } });
      assert.equal((r.envelope as { extra?: Record<string, unknown> }).extra?.live_fake, true, date);
      assert.equal(live.calls()[live.calls().length - 1]!.ctx, false, date);
    }
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    if (today !== "2026-12-28") {
      const r = await fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date: today } });
      assert.equal((r.envelope as { extra?: Record<string, unknown> }).extra?.live_fake, true, "今日");
      assert.equal(live.calls()[live.calls().length - 1]!.ctx, false);
    }
  } finally {
    live.cleanup();
    await fx.cleanup();
  }
});

test("DuckDB 未配置保持旧实时行为;缺失/维护锁错误分类保持", async () => {
  const live = fakeFetchRepo();
  try {
    // 未配置 ASTOCK_HISTORY_DB:不注入上下文,走实时
    await setDuckEnv(null);
    resetSnapshotMemory();
    resetFetchBreaker();
    const off = await fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-28" } });
    assert.equal((off.envelope as { extra?: Record<string, unknown> }).extra?.live_fake, true);
    const c0 = live.calls()[live.calls().length - 1]!;
    assert.equal(c0.ctx, false);

    // 配置路径不存在:DuckDB unavailable 分类
    await setDuckEnv(path.join(os.tmpdir(), `vra-sl-missing-${process.pid}-${Date.now()}.db`));
    assert.equal(isDuckDbHistoryEnabled(), true);
    await assert.rejects(
      () => fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-28" }, signal: undefined }),
      (e: unknown) => e instanceof ServiceError && e.code === "history_unavailable",
    );
    assert.equal(live.calls().length, 1, "DuckDB 不可用不回落实时网络");

    // 维护锁:maintenance 分类,不写快照、不回落
    const fx = await makeDuckFixture();
    try {
      const lockFile = `${fx.file}.maintenance.lock`;
      fs.writeFileSync(lockFile, JSON.stringify({ purpose: "test", expires_at: new Date(Date.now() + 600_000).toISOString(), pid: process.pid }));
      resetSnapshotMemory();
      resetFetchBreaker();
      await assert.rejects(
        () => fetchEndpoint(live.ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-28" } }),
        (e: unknown) => e instanceof ServiceError && e.code === "history_maintenance",
      );
      assert.equal(live.calls().length, 1, "维护中不回落实时网络");
    } finally {
      await fx.cleanup();
    }
  } finally {
    live.cleanup();
  }
});

test("三池展示补齐:通达信为主,缺字段用东财参考池或 daily 推导并记来源,三池分别读取", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-supp-"));
  const file = path.join(dir, "astock.db");
  const stmts: string[] = [
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `INSERT INTO trading_calendar VALUES (DATE '2026-12-24',1,'t'),(DATE '2026-12-25',2,'t'),(DATE '2026-12-28',3,'t')`,
    `CREATE TABLE build_info(key VARCHAR, value VARCHAR)`,
    `INSERT INTO build_info VALUES ('built_at','2026-12-28T15:04:36+08:00')`,
    `CREATE TABLE daily(code VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT,
       open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, adj_factor DOUBLE,
       volume DOUBLE, amount DOUBLE, turnover_rate DOUBLE)`,
    `INSERT INTO daily VALUES
      ('600001',DATE '2026-12-28','甲',0,11,11,11,11,1,1000000,11000000,2.5),
      ('600002',DATE '2026-12-28','乙',0,9.8,10,9.7,10,1,500000,5000000,1.0),
      ('600003',DATE '2026-12-28','丙',0,4.8,5,4.8,5,1,200000,1000000,4.0),
      ('600004',DATE '2026-12-28','丁',0,10,10,9.5,10,1,100000,1000000,2.0),
      ('600005',DATE '2026-12-28','戊',0,10,10,10,10,1,100000,1000000,2.0),
      ('600006',DATE '2026-12-28','己',0,NULL,NULL,NULL,10,1,100000,1000000,2.0)`,
    `CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE)`,
    `INSERT INTO stock_industry VALUES ('600001','同花顺行业','半导体',DATE '2020-01-01',NULL),('600002','同花顺行业','软件',DATE '2020-01-01',NULL),('600003','同花顺行业','银行',DATE '2020-01-01',NULL)`,
    `CREATE TABLE zt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE, 封单金额 DOUBLE,
       首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停原因 VARCHAR, 连续涨停天数 BIGINT,
       几天几板 VARCHAR, 板型 VARCHAR, 涨停成交额_万 DOUBLE, 涨停最大封单额_万 DOUBLE, 封成比 DOUBLE, 封单量 DOUBLE,
       原因揭秘 VARCHAR, 抓取时间 VARCHAR, 当日收盘 DOUBLE, 当日涨跌幅 DOUBLE, 收盘校验 VARCHAR)`,
    `INSERT INTO zt_pool VALUES ('20261228','600001','甲','1',11,1000000,'09:25:00','09:25:00',0,'芯片.算力',2,'2天2板',
       '一字板(涨停)',1000,2000,10.5,100000,'原因详解','2026-12-28T18:00:00+08:00',11,10,'ok')`,
    `INSERT INTO zt_pool VALUES ('20261228','600002','乙','1',10,5000000,'09:30:00','09:31:00',1,'软件',1,'1天1板',
       '',900,1200,8.5,80000,'原因二','2026-12-28T18:00:00+08:00',10,10,'ok')`,
    `INSERT INTO zt_pool VALUES ('20261228','600004','丁','1',10,1000000,'09:25:00','09:31:00',1,'芯片',1,'1天1板',
       '',700,900,7.5,60000,'原因四','2026-12-28T18:00:00+08:00',10,10,'ok')`,
    `INSERT INTO zt_pool VALUES ('20261228','600005','戊','1',10,1000000,'09:30:00','09:30:00',0,'芯片',1,'1天1板',
       '',700,900,7.5,60000,'原因五','2026-12-28T18:00:00+08:00',10,10,'ok')`,
    `INSERT INTO zt_pool VALUES ('20261228','600006','己','1',10,1000000,'09:25:00','09:25:00',0,'芯片',1,'1天1板',
       '',700,900,7.5,60000,'原因六','2026-12-28T18:00:00+08:00',10,10,'ok')`,
    `CREATE TABLE zb_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 最新价 DOUBLE, 首次涨停时间 VARCHAR,
       最近涨停时间 VARCHAR, 涨停打开次数 BIGINT, 涨停成交额_万 DOUBLE, 涨停最大封单额_万 DOUBLE, 原因揭秘 VARCHAR,
       抓取时间 VARCHAR, 数据源 VARCHAR, 更新时间 VARCHAR, 收盘价 DOUBLE, 涨跌幅 DOUBLE, 待补标记 VARCHAR)`,
    `INSERT INTO zb_pool VALUES ('20261228','600002','乙','1',10,'10:00:00','10:30:00',2,500,800,'炸板详解',
       '2026-12-28T18:00:00+08:00','通达信问小达','2026-12-28T18:00:00+08:00',10,3,NULL)`,
    `CREATE TABLE dt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 市场 VARCHAR, 所属行业 VARCHAR, 封单金额 DOUBLE,
       首次跌停时间 VARCHAR, 最近跌停时间 VARCHAR, 跌停打开次数 BIGINT, 短线主题名称 VARCHAR, 连续跌停天数 BIGINT,
       板型 VARCHAR, 封单量 DOUBLE, 封成比 DOUBLE, 原因揭秘 VARCHAR, 是否ST BIGINT, 收盘价 DOUBLE, 涨跌幅 DOUBLE,
       成交额 DOUBLE, 换手率 DOUBLE, 流通市值 DOUBLE, 数据源 VARCHAR, 抓取时间 VARCHAR)`,
    `INSERT INTO dt_pool VALUES ('20261228','600003','丙','1','银行',9000000,'09:30:00','09:30:00',0,'短线主题',2,
       '一字板(跌停)',1000000,15,'跌停详解',0,5,-10,50000000,4.0,NULL,'通达信问小达','2026-12-28T18:00:05+08:00')`,
    `CREATE TABLE ref_eastmoney_pool(trade_date DATE, pool_type VARCHAR, code VARCHAR, name VARCHAR, market VARCHAR,
       close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, amount DOUBLE, total_mv DOUBLE, float_mv DOUBLE, industry VARCHAR,
       first_limit_time VARCHAR, last_limit_time VARCHAR, open_times BIGINT, board_count BIGINT, reason VARCHAR, is_st BOOLEAN,
       source_id VARCHAR, endpoint VARCHAR, fetched_at VARCHAR, batch_id VARCHAR, raw_ref VARCHAR, raw_json VARCHAR, missing_reason VARCHAR)`,
    `INSERT INTO ref_eastmoney_pool VALUES (DATE '2026-12-28','zt','600001','甲','SH',11,10,2.5,987654321,NULL,123456789.12,
       '半导体','09:25:00','09:25:00',0,2,'2天2板',false,'eastmoney','em_zt_pool','2026-12-28T18:10:00+08:00','b1','raw/em.json','{}',NULL)`,
  ];
  await createDuckDb(file, stmts);
  await setDuckEnv(file);
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-supp-data-"));
  try {
    const p = await buildShortlineLocalContext(dataRoot, "cn_shortline_firstboard", { date: "2026-12-28" }, NOW);
    assert.ok(p);
    const ctx = JSON.parse(fs.readFileSync(p!, "utf8")) as {
      pool_days: Record<string, { zt: Record<string, unknown>[]; zb: Record<string, unknown>[]; dt: Record<string, unknown>[] }>;
      pool_source_meta?: Record<string, unknown>;
    };
    const day = ctx.pool_days["2026-12-28"]!;
    const zt = day.zt[0]!;
    assert.equal(zt.float_cap, 123456789.12, "东财参考池优先补齐 zt 流通市值");
    assert.equal(zt.total_amount, 987654321, "总成交额取东财参考池,原涨停成交额仍保留");
    assert.equal(zt.limit_amount, 10000000, "通达信涨停成交额_万→元原样保留");
    assert.deepEqual((zt.field_sources as Record<string, string>).float_cap, "eastmoney_ref");
    assert.equal(zt.plate_type, "一字板(涨停)");
    assert.equal((zt.field_sources as Record<string, string>).plate_type, undefined, "原始板型有值时不算补齐");
    assert.equal(zt.reason_detail, "原因详解");
    assert.equal(zt.reason_raw, "芯片.算力");
    const ztLate = day.zt.find((r) => r.code === "600002")!;
    assert.equal(ztLate.plate_type, "换手板(涨停)", "通达信板型为空、OHLC 为换手形态 → 换手板");
    assert.equal((ztLate.field_sources as Record<string, string>).plate_type, "daily_derived");
    const ztT = day.zt.find((r) => r.code === "600004")!;
    assert.equal(ztT.plate_type, "Ｔ字板(涨停)", "开=高=收且最低<收盘 → T 字板");
    assert.equal((ztT.field_sources as Record<string, string>).plate_type, "daily_derived");
    const ztOne = day.zt.find((r) => r.code === "600005")!;
    assert.equal(ztOne.plate_type, "一字板(涨停)", "OHLC 全等时优先按价格判一字,即使首封时间显示 09:30");
    assert.equal((ztOne.field_sources as Record<string, string>).plate_type, "daily_derived");
    const ztFallback = day.zt.find((r) => r.code === "600006")!;
    assert.equal(ztFallback.plate_type, "一字板(涨停)", "缺 OHLC 时按首封时间兜底推导");
    assert.equal((ztFallback.field_sources as Record<string, string>).plate_type, "tdx_derived");
    const zb = day.zb[0]!;
    assert.equal(zb.float_cap, 500000000, "无东财参考时用 daily 量价/换手率推导流通市值");
    assert.equal((zb.field_sources as Record<string, string>).float_cap, "daily_derived");
    assert.equal(zb.total_amount, 5000000);
    assert.equal(zb.last_seal, "103000");
    assert.equal(zb.reason_detail, "炸板详解");
    const dt = day.dt[0]!;
    assert.equal(dt.float_cap, 25000000);
    assert.equal((dt.field_sources as Record<string, string>).float_cap, "daily_derived");
    assert.equal(dt.total_amount, 50000000, "跌停池成交额取通达信原值");
    assert.equal((dt.field_sources as Record<string, string>).total_amount, "tdx");
    assert.equal(dt.reason_detail, "跌停详解");
    assert.equal(dt.theme_name, "短线主题");
    assert.ok(ctx.pool_source_meta, "上下文带来源元数据/溯源说明");
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
    await closeHistoryDuckDb();
    if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
    else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
    await resetHistoryDuckDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
