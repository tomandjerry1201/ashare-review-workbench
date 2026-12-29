/**
 * 步骤 3(P0-4)测试:短线视图优先本地历史 + 日期级缓存/批量预热 + 预计算表。
 *
 * 全部使用 os.tmpdir() 合成 DuckDB 与假取数器,不读/写真实历史库与 .local。
 * 覆盖:
 * - 已收盘且 DuckDB 覆盖的历史日期(含 28 天内)走本地、不 spawn 实时取数;
 * - 今日 / refresh 目标日 / 未覆盖日期仍走实时;未配置 ASTOCK_HISTORY_DB 时旧行为不变;
 * - readHistoryDaily / Settled / Pools / PoolDoc 结果 memo、深拷贝隔离、reset 与 generation 失效;
 * - 预计算表生成幂等、读取与现算一致、基础表不被改动;
 * - 预计算脚本在临时副本上可执行并自动释放维护锁。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import "../src/finance/register.ts";
import { detectPython } from "../src/init.ts";
import type { ServiceContext } from "../src/service.ts";
import { valuesOf } from "../src/finance/shortline/history.ts";
import { shortlineHistory } from "../src/finance/shortline/history.ts";
import { shortlineVerify } from "../src/finance/shortline/verification.ts";
import { shortlineSamples } from "../src/finance/shortline/samples.ts";
import { shortlineStructure } from "../src/finance/shortline/structure.ts";
import { shortlineWeekly } from "../src/finance/shortline/weekly.ts";
import {
  readHistoryDaily,
  readHistoryPoolDoc,
  readHistoryPools,
  readHistorySettled,
  clearHistoryDerivedCaches,
  preloadHistoryDays,
} from "../src/finance/history_derived.ts";
import {
  clearShortlineHistoryViewCaches,
  readHistoryFactsLocal,
  readHistoryStructureEnvelope,
} from "../src/finance/history_batch.ts";
import { buildShortlinePrecomputed } from "../src/finance/history_precompute.ts";
import {
  HISTORY_DB_ENV,
  closeHistoryDuckDb,
  resetHistoryDuckDb,
} from "../src/finance/history_duckdb.ts";
import { cleanupDataRoot } from "./helpers/storage.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? detectPython(path.join(REPO, "..")) ?? "python3";
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const NOW = new Date("2026-12-29T02:00:00Z"); // 北京时间 2026-12-29 10:00

function weekdaysEnding(end: string, count: number): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${end}T00:00:00Z`); out.length < count; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.unshift(d.toISOString().slice(0, 10));
  }
  return out;
}
const DATES = weekdaysEnding("2026-12-28", 35);
const END = DATES[DATES.length - 1]!;

const sq = (v: string | null): string => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);
const d = (v: string | null): string => (v === null ? "NULL" : `DATE ${sq(v)}`);
const compact = (iso: string) => iso.replaceAll("-", "");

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
      ('600004','同花顺行业','光伏设备',${d("2020-01-01")},NULL),
      ('600010','同花顺行业','半导体',${d("2020-01-01")},NULL),
      ('600020','同花顺行业','银行',${d("2020-01-01")},NULL),
      ('600098','同花顺行业','银行',${d("2020-01-01")},NULL),
      ('600099','同花顺行业','银行',${d("2020-01-01")},NULL)`,
    `CREATE TABLE zt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 连续涨停天数 BIGINT, 首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR,
      涨停打开次数 BIGINT, 涨停原因 VARCHAR, 最新价 DOUBLE, 当日涨跌幅 DOUBLE, 封单金额 DOUBLE,
      涨停成交额_万 DOUBLE, 几天几板 VARCHAR
    )`,
    `CREATE TABLE zb_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 首次涨停时间 VARCHAR, 最近涨停时间 VARCHAR,
      涨停打开次数 BIGINT, 原因揭秘 VARCHAR, 最新价 DOUBLE, 涨跌幅 DOUBLE, 涨停成交额_万 DOUBLE
    )`,
    `CREATE TABLE dt_pool(
      date VARCHAR, 代码 VARCHAR, 名称 VARCHAR, 是否ST BIGINT, 所属行业 VARCHAR, 连续跌停天数 BIGINT,
      首次跌停时间 VARCHAR, 最近跌停时间 VARCHAR, 跌停打开次数 BIGINT, 收盘价 DOUBLE, 涨跌幅 DOUBLE,
      封单金额 DOUBLE, 成交额 DOUBLE, 换手率 DOUBLE, 流通市值 DOUBLE
    )`,
  ];
  const codes = ["600001", "600002", "600003", "600004", "600010", "600020", "600098", "600099"];
  DATES.forEach((day, i) => {
    const recent = i >= DATES.length - 12;
    const ztRows: string[] = [
      `(${sq(compact(day))},${sq("600001")},${sq("甲股份")},2,'09:25:00','09:25:00',0,${sq("芯片")},10,10,100000,1000,'')`,
      `(${sq(compact(day))},${sq("600002")},${sq("乙股份")},1,'09:30:00','09:30:00',0,${sq("算力")},10,10,100000,1000,'')`,
    ];
    if (recent) {
      ztRows.push(`(${sq(compact(day))},${sq("600003")},${sq("丙股份")},1,'09:40:00','09:40:00',0,${sq("机器人")},10,10,100000,1000,'')`);
      ztRows.push(`(${sq(compact(day))},${sq("600004")},${sq("丁股份")},1,'09:45:00','09:45:00',0,${sq("光伏")},10,10,100000,1000,'')`);
    }
    if (day === END) {
      ztRows.push(`(${sq(compact(day))},${sq("600099")},${sq("ST合成")},1,'09:50:00','09:50:00',0,${sq("ST板块")},10,5,100000,1000,'')`);
    }
    stmts.push(`INSERT INTO zt_pool VALUES ${ztRows.join(",")}`);
    const zbRows = [
      `(${sq(compact(day))},${sq("600010")},${sq("炸板股")},'10:00:00','10:00:00',1,${sq("")},10,3.0,1000)`,
    ];
    if (day === END) zbRows.push(`(${sq(compact(day))},${sq("600098")},${sq("ST炸板")},'10:10:00','10:10:00',1,${sq("")},10,3.0,1000)`);
    stmts.push(`INSERT INTO zb_pool VALUES ${zbRows.join(",")}`);
    stmts.push(
      `INSERT INTO dt_pool VALUES (${sq(compact(day))},${sq("600020")},${sq("跌停股")},0,${sq("银行")},1,'09:30:00','09:30:00',0,5,-10,100000,100000,1.0,NULL)`,
    );
    for (const [j, code] of codes.entries()) {
      const isSt = code === "600099" || code === "600098" ? 1 : 0;
      const name = isSt ? (code === "600099" ? "ST合成" : "ST炸板") : `股${code}`;
      const close = Number((10 + i * 0.1 + j * 0.01).toFixed(2));
      stmts.push(`INSERT INTO daily VALUES (${sq(code)},${d(day)},${sq(name)},${isSt},${close},1.0)`);
    }
  });
  // 600099 / 600098 只在池子出现日需要;daily 全日期有行不会影响池口径
  return stmts;
}

interface Fixture {
  dir: string;
  file: string;
  cleanup: () => Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-local-"));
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
      clearShortlineHistoryViewCaches();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface FakeCalls {
  ctx: ServiceContext;
  calls: () => { ep: string; args: Record<string, unknown>; ctx: boolean }[];
  setCfg: (cfg: Record<string, unknown>) => void;
  cleanup: () => void;
}

function fakeFetchRepo(): FakeCalls {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-view-fetch-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const log = path.join(repo, "calls.log");
  const cfgPath = path.join(repo, "cfg.json");
  const fake = `import json, os, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1] if '--endpoint' in a else 'fetch_trade_calendar'
out = a[a.index('--out-dir') + 1]
sym = a[a.index('--symbol') + 1] if '--symbol' in a else ''
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
cfg = json.load(open(${JSON.stringify(cfgPath)}, encoding='utf-8')) if os.path.exists(${JSON.stringify(cfgPath)}) else {}
ctx = bool(os.environ.get('ASTOCK_SHORTLINE_LOCAL_CONTEXT', ''))
with open(${JSON.stringify(log)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': ep, 'args': args, 'ctx': ctx}, ensure_ascii=False) + '\\n')
os.makedirs(os.path.join(out, 'raw'), exist_ok=True)
def done(env, code=0):
    print(json.dumps(env, ensure_ascii=False)); sys.exit(code)
def ev(field, value, period, **kw):
    return {'id': 'ev-' + field, 'symbol': 'MARKET', 'market': 'CN', 'field': field, 'value': value,
            'unit': 'x', 'currency': 'n/a', 'period': period, 'as_of': period, 'source': 'fake',
            'endpoint': ep, 'fetched_at': '2026-12-29T10:00:00+08:00',
            'adjustment': 'not_applicable', **kw}
d = args.get('date', '')
if ep == 'tx_kline':
    if sym == 'sh000002':
        rows = cfg.get('klines', [])
    else:
        rows = cfg.get('stocks', {}).get(sym)
        if rows is None:
            start, end = args.get('start', ''), args.get('end', '')
            rows = [[x, 10.0] for x in cfg.get('all_klines', []) if start <= x <= end]
    if not rows:
        done({'status': 'failed', 'reason': '腾讯 K 线返回 0 根', 'evidence': []})
    ref = 'raw/extracted_kline_%s.json' % sym
    json.dump({'rows': [{'date': x[0], 'open': 1, 'high': 1, 'low': 1, 'close': x[1], 'volume': 1} for x in rows]},
              open(os.path.join(out, ref), 'w', encoding='utf-8'), ensure_ascii=False)
    done({'status': 'ok', 'evidence': [{'field': 'kline_points', 'value': len(rows), 'raw_ref': ref}]})
if ep == 'cn_shortline_daily':
    v = cfg.get('daily', {}).get(d, {'limit_up_count': 999, 'ladder_highest': 9, 'broken_rate': 0.5,
        'money_effect_median_ret': 9.9, 'loss_deep5_count': 99, 'promotion_rate': 0.9})
    done({'status': 'ok', 'extra': {'settled': True, 'degraded': 'LIVE'}, 'evidence': [ev(k, x, d, **({'record_key': '1进2'} if k == 'promotion_rate' else {})) for k, x in v.items()]})
if ep == 'cn_shortline_facts':
    v = cfg.get('facts', {}).get(d, {'theme_concentration': 0.99, 'limit_down_count': 88})
    done({'status': 'ok', 'extra': {'settled': True}, 'evidence': [ev(k, x, d) for k, x in v.items()]})
if ep == 'cn_shortline_settled':
    done({'status': 'failed', 'reason': 'live settled marker', 'evidence': []}, 3)
done({'status': 'failed', 'reason': 'unknown', 'evidence': []}, 3)
`;
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), fake, { mode: 0o700 });
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  return {
    ctx: { repoRoot: repo, dataRoot, python: PY, node: process.execPath },
    calls: () => {
      try {
        return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
          .map((l) => JSON.parse(l) as { ep: string; args: Record<string, unknown>; ctx: boolean });
      } catch {
        return [];
      }
    },
    setCfg: (cfg) => fs.writeFileSync(cfgPath, JSON.stringify(cfg)),
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

const sig = () => new AbortController().signal;
const liveShortlineCalls = (calls: { ep: string; ctx: boolean }[]) =>
  calls.filter((c) => c.ep.startsWith("cn_shortline_") && !c.ctx);

let activeFixture: Fixture | null = null;
let activeFake: FakeCalls | null = null;

afterEach(async () => {
  if (activeFake) {
    activeFake.cleanup();
    activeFake = null;
  }
  if (activeFixture) {
    await activeFixture.cleanup();
    activeFixture = null;
  } else {
    await closeHistoryDuckDb();
    if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
    else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
    await resetHistoryDuckDb();
    clearShortlineHistoryViewCaches();
  }
});

after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

async function setup(): Promise<{ fx: Fixture; fake: FakeCalls }> {
  activeFixture = await makeFixture();
  activeFake = fakeFetchRepo();
  clearShortlineHistoryViewCaches();
  return { fx: activeFixture, fake: activeFake };
}

test("历史视图优先本地(含 28 天内):history/verify/samples/structure/weekly 不触发短线实时取数", async () => {
  const { fake } = await setup();
  const ctx = fake.ctx;
  fake.setCfg({ all_klines: DATES });

  // 情绪历史:5 天全本地(都在今天往前 28 天内),不 spawn 取数器
  const h = await shortlineHistory(ctx, { date: END, days: "5" }, sig(), NOW);
  assert.equal(h.series.length, 5);
  assert.ok(h.series.every((s) => s.status === "ok" && s.settled === true));
  assert.equal(h.series.at(-1)!.values.limit_up, 4, "最后一天 4 只涨停(600099 ST 被 daily.is_st 排除)");
  assert.match(h.source, /5 天历史日期来自本地历史库/);
  assert.deepEqual(h.gaps, []);
  assert.equal(fake.calls().length, 0, "窗口交易日历 + 每日读数都走本地,不调用取数器");
  const h2 = await shortlineHistory(ctx, { date: END, days: "5" }, sig(), NOW);
  assert.deepEqual(h2.series, h.series);
  assert.equal(fake.calls().length, 0);

  // 明日验证:60 天窗口(此库只有 35 个交易日)全本地;台账为空不取事实表
  const v = await shortlineVerify(ctx, { date: END }, sig(), NOW);
  assert.equal(v.check.available, true);
  assert.equal(v.check.date, END);
  assert.equal(v.check.provisional, false);
  assert.equal(v.track.from, DATES[0]);
  assert.equal(v.gaps.length, 0);
  assert.equal(liveShortlineCalls(fake.calls()).length, 0);

  // 涨停样本:10 个交易日全本地
  const s = await shortlineSamples(ctx, { date: END, days: "10" }, sig(), NOW);
  assert.equal(s.available, true);
  assert.equal(s.days_used, 10);
  assert.equal(s.date_from, DATES[DATES.length - 10]);
  assert.equal(s.date_to, END);
  assert.deepEqual(s.missing_days, []);
  assert.deepEqual(s.unsettled_days, []);
  const firstBoard = s.strategies.find((x) => x.name === "首板打板")!;
  assert.ok(firstBoard.overall.sample > 0, "本地 settled 明细进入统计");
  assert.equal(liveShortlineCalls(fake.calls()).length, 0);

  // 结构变化:最近 10 天 4 只涨停 vs 之前 20 天 2 只涨停 → 本地口径可算出移位
  const st = await shortlineStructure(ctx, { date: END }, sig(), NOW);
  assert.equal(st.available, true);
  assert.deepEqual([st.recent_window.days, st.recent_window.used, st.prior_window.days, st.prior_window.used], [10, 10, 20, 20]);
  assert.deepEqual([st.missing_days, st.unsettled_days], [[], []]);
  assert.ok(st.structure.available);
  const lu = st.structure.metrics.find((m) => m.metric === "limit_up")!;
  assert.deepEqual([lu.prior, lu.recent, lu.shifted], [2, 4, true]);
  assert.ok(st.field_drift.find((x) => x.pool === "zt")!.days === 30);
  assert.equal(liveShortlineCalls(fake.calls()).length, 0);

  // 近 5 天与龙头谱系:每日读数与最高标走本地,只有个股 tx_kline 走取数器
  const w = await shortlineWeekly(ctx, { date: END }, sig(), NOW);
  assert.deepEqual(w.days.map((x) => x.date), DATES.slice(-5));
  assert.ok(w.days.every((x) => x.settled === true));
  assert.deepEqual(w.days.at(-1)!.leaders.map((l) => l.code), ["600001"]);
  assert.equal(w.lineage[0]!.code, "600001");
  assert.equal(liveShortlineCalls(fake.calls()).length, 0, "结构/读数走本地;tx_kline 不在此断言内");
  assert.ok(fake.calls().every((c) => c.ep === "tx_kline"));
});

test("今日 / refresh 目标日 / 未覆盖日期仍走实时;其他窗口日保持本地", async () => {
  const { fake } = await setup();
  const ctx = fake.ctx;
  const K = DATES.slice(-5);
  fake.setCfg({ klines: K.map((day) => [day, 10]), all_klines: DATES });

  // refresh=1:目标日强制 fresh;其他窗口日本地(用不同目标日避免刷新写入的快照影响今日用例)
  const refreshDay = DATES[DATES.length - 2]!;
  const fresh = await shortlineHistory(ctx, { date: refreshDay, days: "5", refresh: "1" }, sig(), NOW);
  assert.equal(fresh.series.at(-1)!.values.limit_up, 999, "refresh 目标日使用实时结果");
  assert.deepEqual(fresh.series.slice(0, -1).map((x) => x.status), ["ok", "ok", "ok", "ok"]);
  assert.ok(fresh.series.slice(0, -1).every((x) => x.values.limit_up !== 999));
  const freshCalls = fake.calls().filter((c) => c.ep === "cn_shortline_daily");
  assert.deepEqual(freshCalls.map((c) => [c.args.date, c.ctx]), [[refreshDay, false]]);
  assert.match(fresh.source, /4 天历史日期来自本地历史库/);

  // 今日(date === 北京时间今天):目标日走实时,之前交易日本地
  const todayNow = new Date(`${END}T02:00:00Z`);
  const today = await shortlineHistory(ctx, { date: END, days: "5" }, sig(), todayNow);
  assert.equal(today.series.at(-1)!.values.limit_up, 999);
  const todayCalls = fake.calls().filter((c) => c.ep === "cn_shortline_daily");
  assert.equal(todayCalls.filter((c) => c.args.date === END && !c.ctx).length, 1, "今日目标日走一次实时");
  assert.equal(todayCalls.filter((c) => c.args.date === refreshDay && !c.ctx).length, 1, "refresh 目标日走一次实时");

  // 历史库覆盖区间内的非交易日:本地无数据 → 走实时并说明本地历史库未覆盖
  const weekend = "2026-12-27";
  const w = await shortlineHistory(ctx, { date: weekend, days: "5" }, sig(), NOW);
  assert.equal(w.series.at(-1)!.date, weekend);
  assert.equal(w.series.at(-1)!.values.limit_up, 999, "未覆盖/非交易日走实时");
  assert.match(w.series.at(-1)!.note, /本地历史库未覆盖该日/);
  assert.equal(w.series.slice(0, -1).every((x) => x.values.limit_up !== 999), true, "其余交易日仍走本地");
  assert.ok(fake.calls().some((c) => c.ep === "cn_shortline_daily" && c.args.date === weekend && !c.ctx));
});

test("未配置 ASTOCK_HISTORY_DB 时保持旧实时行为", async () => {
  activeFake = fakeFetchRepo();
  const fake = activeFake;
  await setDuckEnv(null);
  clearShortlineHistoryViewCaches();
  const K = DATES.slice(-5);
  const daily = Object.fromEntries(K.map((day, i) => [day, {
    limit_up_count: 40 + i,
    ladder_highest: 3,
    broken_rate: 0.2,
    money_effect_median_ret: 1,
    loss_deep5_count: 2,
    promotion_rate: 0.25,
  }]));
  fake.setCfg({ klines: K.map((day) => [day, 10]), daily });
  const r = await shortlineHistory(fake.ctx, { date: K.at(-1)!, days: "5" }, sig(), NOW);
  assert.deepEqual(r.series.map((x) => x.values.limit_up), [40, 41, 42, 43, 44]);
  const calls = fake.calls().filter((c) => c.ep === "cn_shortline_daily").map((c) => c.args.date).sort();
  assert.deepEqual(calls, K, "全部走实时取数器");
  assert.equal(r.source.includes("来自本地历史库"), false);
});

test("结果 memo:同日重复读取一致且深拷贝隔离;reset 与 DuckDB generation 变化失效", async () => {
  const { fx } = await setup();
  const day = END;
  const [d1, d2] = await Promise.all([readHistoryDaily("/unused", day), readHistoryDaily("/unused", day)]);
  assert.equal(d1.available, true);
  assert.deepEqual(d1, d2);
  assert.notEqual(d1.envelope, d2.envelope, "memo 命中返回副本,调用方修改不污染缓存");
  (d1.envelope!.extra as { date: string }).date = "MUTATED";
  const d3 = await readHistoryDaily("/unused", day);
  assert.equal((d3.envelope!.extra as { date: string }).date, day);

  const s1 = await readHistorySettled("/unused", day);
  const s2 = await readHistorySettled("/unused", day);
  assert.equal(s1.available, true);
  assert.deepEqual(s1, s2);
  assert.notEqual(s1.rows, s2.rows);
  const p1 = await readHistoryPools("/unused", day);
  const p2 = await readHistoryPools("/unused", day);
  assert.deepEqual(p1, p2);
  assert.notEqual(p1.zt, p2.zt);
  const doc1 = await readHistoryPoolDoc("/unused", "em_zt_pool", day);
  const doc2 = await readHistoryPoolDoc("/unused", "em_zt_pool", day);
  assert.deepEqual(doc1, doc2);
  assert.notEqual(doc1.data, doc2.data);

  // 显式 reset 后仍可重新读取
  clearShortlineHistoryViewCaches();
  const d4 = await readHistoryDaily("/unused", day);
  assert.deepEqual(valuesOf(d4.envelope), valuesOf(d3.envelope));

  // 结构/事实本地缓存也随 reset 失效并可重新计算
  const st1 = await readHistoryStructureEnvelope("/unused", day);
  const facts1 = await readHistoryFactsLocal("/unused", day);
  assert.ok(st1 && facts1);
  clearShortlineHistoryViewCaches();
  const st2 = await readHistoryStructureEnvelope("/unused", day);
  assert.deepEqual(st1!.envelope.evidence, st2!.envelope.evidence);
  assert.deepEqual(await readHistoryFactsLocal("/unused", day), facts1);

  // generation 变化(重开连接 + 基础表数据变化)后读到新值
  clearShortlineHistoryViewCaches();
  await closeHistoryDuckDb();
  const before = valuesOf((await readHistoryDaily("/unused", day)).envelope).limit_up;
  // 直接改 file:关闭读连接后用新 RW 连接插入一条非 ST 涨停
  await closeHistoryDuckDb();
  const inst = await DuckDBInstance.create(fx.file);
  const conn = await inst.connect();
  try {
    await conn.run(
      `INSERT INTO zt_pool VALUES (${sq(compact(day))},${sq("600005")},${sq("戊股份")},1,'09:55:00','09:55:00',0,${sq("芯片")},10,10,100000,1000,'')`,
    );
    await conn.run(`INSERT INTO daily VALUES (${sq("600005")},${d(day)},${sq("戊股份")},0,10.0,1.0)`);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
  await setDuckEnv(fx.file);
  const after = valuesOf((await readHistoryDaily("/unused", day)).envelope).limit_up;
  assert.equal(before, 4);
  assert.equal(after, 5, "连接/文件代次变化后缓存失效,读到新增涨停");
});

test("批量预热与预计算表:生成幂等、只写派生表、读取与现算一致、脚本可执行", async () => {
  const { fx } = await setup();
  const ctx = { dataRoot: fx.dir, repoRoot: REPO, python: PY, node: process.execPath };
  const sampleDates = [DATES[DATES.length - 3]!, DATES[DATES.length - 2]!, END];
  // 现算基线(无预计算表)
  clearShortlineHistoryViewCaches();
  const baseDaily = new Map<string, ReturnType<typeof valuesOf>>();
  for (const day of sampleDates) baseDaily.set(day, valuesOf((await readHistoryDaily(ctx.dataRoot, day)).envelope));
  const baseSettled = new Map<string, Awaited<ReturnType<typeof readHistorySettled>>>();
  for (const day of sampleDates) baseSettled.set(day, await readHistorySettled(ctx.dataRoot, day));

  // 批量预热可重复调用且不产生副作用
  await preloadHistoryDays(ctx.dataRoot, sampleDates, { needStructure: true, query: { signal: sig() } });
  await preloadHistoryDays(ctx.dataRoot, sampleDates, { needStructure: true, query: { signal: sig() } });

  // 关闭读连接,在临时副本上执行预计算
  await closeHistoryDuckDb();
  const inst = await DuckDBInstance.create(fx.file);
  const conn = await inst.connect();
  const adapter = {
    query: async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => {
      const reader = await conn.runAndReadAll(sql, params as never);
      try {
        return reader.getRowObjectsJson() as Record<string, unknown>[];
      } finally {
        reader.closeSync();
      }
    },
    run: async (sql: string): Promise<void> => {
      await conn.run(sql);
    },
  };
  let res1: Awaited<ReturnType<typeof buildShortlinePrecomputed>>;
  let res2: Awaited<ReturnType<typeof buildShortlinePrecomputed>>;
  let rows1: Record<string, unknown>[];
  let rows2: Record<string, unknown>[];
  let settledRows1: Record<string, unknown>[];
  let settledRows2: Record<string, unknown>[];
  let ztCountAfter: unknown;
  try {
    const ztBefore = (await adapter.query("SELECT COUNT(*) AS n FROM zt_pool"))[0]?.n;
    res1 = await buildShortlinePrecomputed(adapter);
    rows1 = await adapter.query("SELECT * FROM app_daily_readings ORDER BY date");
    settledRows1 = await adapter.query("SELECT * FROM app_settled_pool ORDER BY date, code");
    res2 = await buildShortlinePrecomputed(adapter);
    rows2 = await adapter.query("SELECT * FROM app_daily_readings ORDER BY date");
    settledRows2 = await adapter.query("SELECT * FROM app_settled_pool ORDER BY date, code");
    ztCountAfter = (await adapter.query("SELECT COUNT(*) AS n FROM zt_pool"))[0]?.n;
    assert.equal(ztCountAfter, ztBefore, "预计算不得改动原始 zt_pool");
    assert.equal(res1.dates, DATES.length);
    assert.equal(res1.daily_rows, DATES.length);
    assert.ok(res1.settled_rows > 0);
    assert.deepEqual({ ...res1 }, { ...res2 }, "重复执行幂等");
    assert.deepEqual(rows1, rows2);
    assert.deepEqual(settledRows1, settledRows2);
    // dry-run 不写表
    const dry = await buildShortlinePrecomputed(adapter, { dryRun: true });
    assert.equal(dry.daily_rows, res1.daily_rows);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }

  // 预计算表存在时读取与现算一致
  await setDuckEnv(fx.file);
  clearShortlineHistoryViewCaches();
  for (const day of sampleDates) {
    const d = await readHistoryDaily(ctx.dataRoot, day);
    assert.equal(d.available, true);
    assert.deepEqual(valuesOf(d.envelope), baseDaily.get(day), `daily ${day} 与现算一致`);
    assert.equal(d.status, "ok");
    const s = await readHistorySettled(ctx.dataRoot, day);
    const b = baseSettled.get(day)!;
    assert.deepEqual(
      { available: s.available, sample: s.sample, expected: s.expected_sample, partial: s.partial, rows: s.rows },
      { available: b.available, sample: b.sample, expected: b.expected_sample, partial: b.partial, rows: b.rows },
      `settled ${day} 与现算一致`,
    );
  }
  const structure = await readHistoryStructureEnvelope(ctx.dataRoot, END);
  assert.ok(structure && structure.envelope.evidence.length > 0);

  // 脚本在临时副本上可执行(自动维护锁,结束后释放)
  await closeHistoryDuckDb();
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-sl-script-"));
  const copyDb = path.join(copyDir, "astock.db");
  fs.copyFileSync(fx.file, copyDb);
  try {
    const script = path.join(REPO, "scripts", "history", "build_duckdb_shortline.ts");
    const out = spawnSync(process.execPath, [script, "--db", copyDb], { encoding: "utf8", timeout: 60_000 });
    assert.equal(out.status, 0, `脚本退出码 ${out.status}: ${out.stderr || out.stdout}`);
    assert.match(out.stdout, /完成/);
    assert.equal(fs.existsSync(`${copyDb}.maintenance.lock`), false, "脚本结束自动释放维护锁");
    const verify = await DuckDBInstance.create(copyDb, { access_mode: "READ_ONLY" });
    const c = await verify.connect();
    try {
      const reader = await c.runAndReadAll("SELECT COUNT(*) AS n FROM app_daily_readings");
      const rows = reader.getRowObjectsJson();
      reader.closeSync();
      assert.equal(Number(rows[0]!.n), DATES.length);
    } finally {
      c.closeSync();
      verify.closeSync();
    }
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

test("预计算表存在但结构不兼容时回退现算", async () => {
  const { fx } = await setup();
  await closeHistoryDuckDb();
  const inst = await DuckDBInstance.create(fx.file);
  const conn = await inst.connect();
  try {
    await conn.run("CREATE TABLE app_daily_readings(bogus INTEGER)");
    await conn.run("CREATE TABLE app_settled_pool(bogus INTEGER)");
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
  await setDuckEnv(fx.file);
  clearShortlineHistoryViewCaches();
  const d = await readHistoryDaily("/unused", END);
  assert.equal(d.available, true);
  assert.equal(valuesOf(d.envelope).limit_up, 4, "坏表不阻断现算回退");
  const s = await readHistorySettled("/unused", END);
  assert.equal(s.available, true);
  assert.ok(s.rows.length > 0);
});
