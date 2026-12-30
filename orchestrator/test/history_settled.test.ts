/**
 * Web/API 读取路径统一口径(T1–T4 + T6a)测试:
 * - 已定稿日期 + fresh 仍读 DuckDB 主口径,不触发实时取数;
 * - 今天收盘前走实时 provisional;今天收盘后且 DB 已写入目标日 → 读 DB;DB 未写入 → 实时 provisional;
 * - 覆盖内合法空集(零跌停日 / 无龙虎榜日 / 空池)返回 DB 定稿空结果,不回落实时;
 * - 2023 年 / 窗口跨 2024-01-02 边界:不误走本地、不静默空,明确缺口;
 * - 实时回退结果不写 duckdb-v2 历史快照,使用 live/provisional 语义;
 * - review_tiers 覆盖内空池返回空分组 + gap,不调用实时。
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
import { fetchEndpoint, ledgerInsertMany, resetFetchBreaker, type ServiceContext } from "../src/service.ts";
import {
  readSnapshot,
  resetSnapshotMemory,
  snapshotKey,
  snapshotStaleUsable,
  snapshotUsable,
} from "../src/snapshot.ts";
import { shortlineHistory, valuesOf } from "../src/finance/shortline/history.ts";
import { shortlineStructure } from "../src/finance/shortline/structure.ts";
import { shortlineWeekly } from "../src/finance/shortline/weekly.ts";
import { shortlineVerify } from "../src/finance/shortline/verification.ts";
import {
  HISTORY_DB_ENV,
  closeHistoryDuckDb,
  duckDbGeneration,
  resetHistoryDuckDb,
} from "../src/finance/history_duckdb.ts";
import { historyEndpointResult } from "../src/finance/history_endpoints.ts";
import { buildShortlineLocalContext } from "../src/finance/shortline_history.ts";
import { reviewTiers } from "../src/finance/review_tiers.ts";
import {
  readHistoryDaily,
  readHistoryPoolDoc,
  readHistoryPools,
  readHistorySettled,
} from "../src/finance/history_derived.ts";
import { journalEnvironment } from "../src/finance/journal/environment.ts";
import {
  clearShortlineHistoryViewCaches,
  readHistoryFactsLocal,
  readHistoryStructureEnvelope,
} from "../src/finance/history_batch.ts";
import { clearHistoryPolicyCaches } from "../src/finance/history_policy.ts";
import { clearHistoryDerivedCaches } from "../src/finance/history_derived.ts";
import { seedLedger } from "./helpers/storage.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? detectPython(path.join(REPO, "..")) ?? "python3";
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];
const NOW_BEFORE = new Date("2026-12-29T02:00:00Z"); // 北京时间 2026-12-29 10:00(盘中)
const NOW_AFTER = new Date("2026-12-29T08:00:00Z"); // 北京时间 2026-12-29 16:00(收盘后)
const NOW_HIST = new Date("2026-12-29T02:00:00Z");

const sq = (v: string | null): string => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);
const d = (v: string | null): string => (v === null ? "NULL" : `DATE ${sq(v)}`);
const dd = (iso: string) => iso.replaceAll("-", "");

const CODES = ["600001", "600002", "600003", "600010", "600011", "600099"];
const ST_CODES = new Set(["600099"]);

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
  clearHistoryPolicyCaches();
  clearHistoryDerivedCaches();
  clearShortlineHistoryViewCaches();
  if (dbPath === null) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = dbPath;
}

function ztRow(date: string, code: string, name: string, boards: number, reason = "芯片", seal = "09:30:00"): string {
  return `INSERT INTO zt_pool VALUES (${sq(dd(date))},${sq(code)},${sq(name)},${boards},${sq(seal)},${sq(seal)},0,${sq(reason)},10.0,10.0,1000000,1000.0,${sq(`${boards}板`)})`;
}
function zbRow(date: string, code: string, name: string, broken = 1): string {
  return `INSERT INTO zb_pool VALUES (${sq(dd(date))},${sq(code)},${sq(name)},'10:00:00','10:00:00',${broken},'炸板',10.0,3.0,1000.0)`;
}
function dtRow(date: string, code: string, name: string, consec = 1): string {
  return `INSERT INTO dt_pool VALUES (${sq(dd(date))},${sq(code)},${sq(name)},0,'银行',${consec},'09:30:00','09:30:00',0,5.0,-10.0,1000000,1000000,1.0,NULL)`;
}
function lhbRow(date: string, code: string, name: string, netYuan = 1000000): string {
  return `INSERT INTO lhb_events VALUES (${sq(date)},${sq(code)},${sq(name)},'日涨幅偏离值达到7%的前5只证券','日涨幅偏离',10.0,10.0,10.0,2000000,${netYuan},${2000000 - netYuan})`;
}

function baseTables(): string[] {
  return [
    `CREATE TABLE build_info(key VARCHAR, value VARCHAR)`,
    `INSERT INTO build_info VALUES ('built_at','2026-12-28T15:04:36+08:00'),('source_date','2026-12-28')`,
    `CREATE TABLE dataset_catalog(table_name VARCHAR, date_max VARCHAR)`,
    `CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)`,
    `CREATE TABLE daily(code VARCHAR, trade_date DATE, name VARCHAR, is_st SMALLINT, close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, amplitude DOUBLE, adj_factor DOUBLE)`,
    `CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR, valid_from DATE, valid_to DATE)`,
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
    `CREATE TABLE lhb_events(
      trade_date VARCHAR, code VARCHAR, name VARCHAR, reason_raw VARCHAR, reason_norm VARCHAR,
      close DOUBLE, pct_chg DOUBLE, turnover_rate DOUBLE, lhb_buy_amount DOUBLE,
      lhb_sell_amount DOUBLE, lhb_net_amount DOUBLE
    )`,
    `INSERT INTO stock_industry VALUES
      ('600001','同花顺行业','半导体',DATE '2020-01-01',NULL),
      ('600002','同花顺行业','半导体',DATE '2020-01-01',NULL),
      ('600003','同花顺行业','机器人',DATE '2020-01-01',NULL),
      ('600010','同花顺行业','半导体',DATE '2020-01-01',NULL),
      ('600011','同花顺行业','银行',DATE '2020-01-01',NULL),
      ('600099','同花顺行业','银行',DATE '2020-01-01',NULL)`,
  ];
}

function dailyInserts(dates: string[], includeToday: boolean): string[] {
  const out: string[] = [];
  const all = includeToday ? dates : dates.filter((x) => x !== "2026-12-29");
  for (const day of all) {
    for (const [i, code] of CODES.entries()) {
      const isSt = ST_CODES.has(code) ? 1 : 0;
      out.push(
        `INSERT INTO daily VALUES (${sq(code)},${d(day)},${sq(isSt ? "ST合成" : `股${code}`)},${isSt},${10 + i * 1.5},${i === 0 ? 10 : 1},2.0,3.0,1.0)`,
      );
    }
  }
  return out;
}

const MAIN_DATES = ["2023-12-28", "2023-12-29", "2024-01-02", "2024-01-03", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28", "2026-12-29"];

/** 主夹具:日历包含今天但今天未入库;三池从 2024-01-02 起。 */
function mainStatements(): string[] {
  const stmts = baseTables();
  stmts.push(`INSERT INTO trading_calendar VALUES ${MAIN_DATES.map((x, i) => `(${d(x)},${i + 1},'test')`).join(",")}`);
  stmts.push(...dailyInserts(MAIN_DATES, false));
  // 涨停池/炸板池/跌停池覆盖 2024-01-02..2026-12-28(2023 不在覆盖范围)
  stmts.push(
    ztRow("2024-01-02", "600001", "股600001", 2),
    ztRow("2024-01-02", "600002", "股600002", 1),
    ztRow("2024-01-03", "600001", "股600001", 3),
    ztRow("2026-12-23", "600001", "股600001", 1),
    ztRow("2026-12-23", "600002", "股600002", 1),
    ztRow("2026-12-24", "600001", "股600001", 2),
    ztRow("2026-12-24", "600002", "股600002", 1),
    // 2026-12-25 无涨停(覆盖内空池测试)
    ztRow("2026-12-28", "600001", "股600001", 3),
    ztRow("2026-12-28", "600002", "股600002", 2),
    zbRow("2024-01-02", "600010", "股600010"),
    zbRow("2024-01-03", "600010", "股600010"),
    zbRow("2026-12-23", "600010", "股600010"),
    zbRow("2026-12-24", "600010", "股600010"),
    zbRow("2026-12-28", "600010", "股600010"),
    // 2026-12-24 无跌停(零跌停日);跌停表覆盖范围由 2024-01-02 与 2026-12-28 撑起
    dtRow("2024-01-02", "600011", "股600011", 1),
    dtRow("2024-01-03", "600011", "股600011", 2),
    dtRow("2026-12-28", "600011", "股600011", 1),
    // 2026-12-24 无龙虎榜(覆盖内空集);lhb 覆盖 2024-01-02..2026-12-28
    lhbRow("2024-01-02", "600001", "股600001"),
    lhbRow("2026-12-25", "600001", "股600001"),
    lhbRow("2026-12-28", "600001", "股600001"),
    `INSERT INTO dataset_catalog VALUES
      ('zt_pool','2026-12-28'),('zb_pool','2026-12-28'),('dt_pool','2026-12-28'),('lhb_events','2026-12-28')`,
  );
  return stmts;
}

const TODAY_DATES = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28", "2026-12-29"];

/** 今日夹具:2026-12-29 已写入 daily/zt/zb/lhb;dt_pool 今天无行(零跌停日)但其他池今天有行。 */
function todayStatements(): string[] {
  const stmts = baseTables();
  stmts.push(`INSERT INTO trading_calendar VALUES ${TODAY_DATES.map((x, i) => `(${d(x)},${i + 1},'test')`).join(",")}`);
  stmts.push(...dailyInserts(TODAY_DATES, true));
  stmts.push(
    ztRow("2026-12-23", "600001", "股600001", 1),
    ztRow("2026-12-24", "600001", "股600001", 2),
    ztRow("2026-12-25", "600001", "股600001", 3),
    ztRow("2026-12-28", "600001", "股600001", 1),
    ztRow("2026-12-29", "600001", "股600001", 2),
    zbRow("2026-12-23", "600010", "股600010"),
    zbRow("2026-12-24", "600010", "股600010"),
    zbRow("2026-12-25", "600010", "股600010"),
    zbRow("2026-12-28", "600010", "股600010"),
    zbRow("2026-12-29", "600010", "股600010"),
    dtRow("2026-12-23", "600011", "股600011", 1),
    dtRow("2026-12-28", "600011", "股600011", 1),
    // 2026-12-29 无跌停行(零跌停日)
    lhbRow("2026-12-25", "600001", "股600001"),
    lhbRow("2026-12-29", "600001", "股600001"),
    `INSERT INTO dataset_catalog VALUES
      ('daily','2026-12-29'),('zt_pool','2026-12-29'),('zb_pool','2026-12-29'),
      ('dt_pool','2026-12-29'),('lhb_events','2026-12-29')`,
  );
  return stmts;
}

/** 今日池表部分写入:zt 今天有行、但 dt_pool 元数据只到昨天(未写完) → 不能当 0 行空集。 */
function partialTodayStatements(): string[] {
  const stmts = todayStatements().filter((x) => !x.startsWith("INSERT INTO dataset_catalog"));
  stmts.push(`INSERT INTO dataset_catalog VALUES
    ('daily','2026-12-29'),('zt_pool','2026-12-29'),('zb_pool','2026-12-29'),
    ('dt_pool','2026-12-28'),('lhb_events','2026-12-29')`);
  return stmts;
}

/** 今日 zt_pool 0 行、zb/dt 有行(zt_pool 元数据已宣布今天完成) → 视图层应给 DB 定稿空结果。 */
function todayEmptyZtStatements(): string[] {
  const stmts = baseTables();
  stmts.push(`INSERT INTO trading_calendar VALUES ${TODAY_DATES.map((x, i) => `(${d(x)},${i + 1},'test')`).join(",")}`);
  stmts.push(...dailyInserts(TODAY_DATES, true));
  stmts.push(
    ztRow("2026-12-23", "600001", "股600001", 1),
    ztRow("2026-12-24", "600001", "股600001", 2),
    ztRow("2026-12-25", "600001", "股600001", 3),
    ztRow("2026-12-28", "600001", "股600001", 1),
    // 2026-12-29 无涨停行(zt 空),但 zb/dt 与元数据已宣布今天完成
    zbRow("2026-12-23", "600010", "股600010"),
    zbRow("2026-12-24", "600010", "股600010"),
    zbRow("2026-12-25", "600010", "股600010"),
    zbRow("2026-12-28", "600010", "股600010"),
    zbRow("2026-12-29", "600010", "股600010"),
    dtRow("2026-12-23", "600011", "股600011", 1),
    dtRow("2026-12-28", "600011", "股600011", 1),
    dtRow("2026-12-29", "600011", "股600011", 2),
    lhbRow("2026-12-25", "600001", "股600001"),
    `INSERT INTO dataset_catalog VALUES
      ('daily','2026-12-29'),('zt_pool','2026-12-29'),('zb_pool','2026-12-29'),
      ('dt_pool','2026-12-29'),('lhb_events','2026-12-29')`,
  );
  return stmts;
}

const TAIL_DATES = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28"];

/** 历史表尾空集:日历/日线到 12-28,池/LHB 行只到 12-25(无元数据) → 12-28 应为合法空集。 */
function tailStatements(staleMeta = false): string[] {
  const stmts = baseTables();
  stmts.push(`INSERT INTO trading_calendar VALUES ${TAIL_DATES.map((x, i) => `(${d(x)},${i + 1},'test')`).join(",")}`);
  stmts.push(...dailyInserts(TAIL_DATES, true));
  stmts.push(
    ztRow("2026-12-23", "600001", "股600001", 1),
    ztRow("2026-12-24", "600001", "股600001", 2),
    ztRow("2026-12-25", "600001", "股600001", 3),
    zbRow("2026-12-23", "600010", "股600010"),
    zbRow("2026-12-24", "600010", "股600010"),
    zbRow("2026-12-25", "600010", "股600010"),
    dtRow("2026-12-23", "600011", "股600011", 1),
    dtRow("2026-12-24", "600011", "股600011", 2),
    dtRow("2026-12-25", "600011", "股600011", 3),
    lhbRow("2026-12-23", "600001", "股600001"),
    lhbRow("2026-12-24", "600001", "股600001"),
    lhbRow("2026-12-25", "600001", "股600001"),
  );
  if (staleMeta) {
    // 表级元数据显示表只完成到 12-25(批次未完成/中断):不能把 12-28 误判成空集。
    stmts.push(`INSERT INTO dataset_catalog VALUES ('dt_pool','2026-12-25'),('lhb_events','2026-12-25')`);
  } else {
    // 表级完成标记:允许 12-28 无行被认作覆盖内合法空集。
    stmts.push(`INSERT INTO dataset_catalog VALUES
      ('zt_pool','2026-12-28'),('zb_pool','2026-12-28'),('dt_pool','2026-12-28'),('lhb_events','2026-12-28')`);
  }
  return stmts;
}

/** 表尾无行且无任何表级完成标记(只有真实形状的全局 build_info/backfill 键) → 不得判空集。 */
function tailNoMetaStatements(globalBackfill: boolean): string[] {
  const stmts = tailStatements(false).filter((x) => !x.startsWith("INSERT INTO dataset_catalog"));
  if (globalBackfill) {
    // 真实库 build_info 形状 + 故意加一个无表名 global 水位:都不得扩展 batch 表覆盖
    stmts.push(
      `INSERT INTO build_info VALUES
        ('backfill_20261228_at','2026-12-28T22:11:08+08:00'),
        ('backfill_20261228_batch_id','20261228T221048-backfill_20261228-d5ffe449'),
        ('last_complete_date','2026-12-28')`,
      `INSERT INTO dataset_catalog VALUES ('dt_pool','2026-12-25')`,
    );
  }
  return stmts;
}

/** 表存在但 0 行 + 表级 declaredMax(无任何观察行/起点) → 不能判覆盖/假 0。 */
function emptyTableMetaStatements(): string[] {
  const stmts = baseTables();
  stmts.push(`INSERT INTO trading_calendar VALUES ${TODAY_DATES.map((x, i) => `(${d(x)},${i + 1},'test')`).join(",")}`);
  stmts.push(...dailyInserts(TODAY_DATES, true));
  stmts.push(
    ztRow("2026-12-23", "600001", "股600001", 1),
    ztRow("2026-12-28", "600001", "股600001", 1),
    ztRow("2026-12-29", "600001", "股600001", 2),
    zbRow("2026-12-23", "600010", "股600010"),
    zbRow("2026-12-28", "600010", "股600010"),
    zbRow("2026-12-29", "600010", "股600010"),
    // 故意不插入任何 dt_pool 行(表存在但 0 行)
    lhbRow("2026-12-28", "600001", "股600001"),
    lhbRow("2026-12-29", "600001", "股600001"),
    `INSERT INTO dataset_catalog VALUES
      ('daily','2026-12-29'),('zt_pool','2026-12-29'),('zb_pool','2026-12-29'),
      ('dt_pool','2026-12-29'),('lhb_events','2026-12-29')`,
  );
  return stmts;
}

interface Fixture { dir: string; file: string; dataRoot: string; cleanup: () => Promise<void> }

type FixtureKind =
  | "main"
  | "today"
  | "partialToday"
  | "todayEmptyZt"
  | "tail"
  | "tailStale"
  | "tailNoMeta"
  | "tailGlobalBackfill"
  | "emptyTableMeta";
async function makeFixture(kind: FixtureKind): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `va-settled-${kind}-`));
  const file = path.join(dir, "astock.db");
  const stmts =
    kind === "main" ? mainStatements()
      : kind === "today" ? todayStatements()
        : kind === "partialToday" ? partialTodayStatements()
          : kind === "todayEmptyZt" ? todayEmptyZtStatements()
            : kind === "tail" ? tailStatements(false)
              : kind === "tailStale" ? tailStatements(true)
                : kind === "tailNoMeta" ? tailNoMetaStatements(false)
                  : kind === "tailGlobalBackfill" ? tailNoMetaStatements(true)
                    : emptyTableMetaStatements();
  await createDuckDb(file, stmts);
  await setDuckEnv(file);
  const dataRoot = path.join(dir, "data");
  fs.mkdirSync(dataRoot, { recursive: true });
  return {
    dir,
    file,
    dataRoot,
    cleanup: async () => {
      await closeHistoryDuckDb();
      if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
      else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
      await resetHistoryDuckDb();
      clearHistoryPolicyCaches();
      clearHistoryDerivedCaches();
      clearShortlineHistoryViewCaches();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface FakeRepo {
  ctx: ServiceContext;
  calls: () => { ep: string; args: Record<string, unknown>; ctx: boolean }[];
  cleanup: () => void;
}

function fakeFetchRepo(): FakeRepo {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "va-settled-fetch-"));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const log = path.join(repo, "calls.log");
  const fake = `import json, os, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1]
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
has_ctx = bool(os.environ.get('ASTOCK_SHORTLINE_LOCAL_CONTEXT', ''))
with open(${JSON.stringify(log)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': ep, 'args': args, 'ctx': has_ctx}, ensure_ascii=False) + '\\n')
def ev(field, value, period):
    return {'id': 'ev-' + field, 'symbol': 'MARKET', 'market': 'CN', 'field': field, 'value': value,
            'unit': 'x', 'currency': 'n/a', 'period': period, 'as_of': period, 'source': 'fake',
            'endpoint': ep, 'fetched_at': '2026-12-29T16:00:00+08:00',
            'adjustment': 'not_applicable', 'raw_ref': None}
if has_ctx and ep.startswith('cn_shortline_'):
    env = {'script': ep, 'symbol': 'MARKET', 'market': 'CN', 'status': 'ok',
           'fetched_at': '2026-12-29T16:00:00+08:00', 'primary_source': 'local', 'used_sources': ['local'],
           'evidence': [ev('local_marker', 1, args.get('date', ''))],
           'extra': {'local_context': True, 'raw_binding': 'duckdb'}, 'errors': [], 'missing': []}
else:
    d = args.get('date') or args.get('trade_date') or ''
    env = {'script': ep, 'symbol': 'MARKET', 'market': 'CN', 'status': 'ok',
           'fetched_at': '2026-12-29T16:00:00+08:00', 'primary_source': 'fake', 'used_sources': ['fake'],
           'evidence': [ev('live_marker', 1, str(d))],
           'extra': {'live_fake': True}, 'errors': [], 'missing': []}
print(json.dumps(env, ensure_ascii=False))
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
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

const duckScope = () => ({ namespace: "duckdb-v2", source: "history_duckdb", version: duckDbGeneration() });
const liveScope = () => ({ namespace: "live", source: "realtime" });
const extraOf = (r: { envelope: unknown }): Record<string, unknown> =>
  ((r.envelope as { extra?: Record<string, unknown> } | null)?.extra) ?? {};

let activeFx: Fixture | null = null;
let activeRepo: FakeRepo | null = null;
afterEach(async () => {
  if (activeRepo) { activeRepo.cleanup(); activeRepo = null; }
  if (activeFx) { await activeFx.cleanup(); activeFx = null; }
  resetSnapshotMemory();
  resetFetchBreaker();
});
after(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
});

test("历史定稿日期 + fresh 仍读 DB 主口径,不触发实时取数", async () => {
  activeFx = await makeFixture("main");
  activeRepo = fakeFetchRepo();
  const { ctx } = activeRepo;
  const ztFresh = await fetchEndpoint(ctx, {
    endpoint: "em_zt_pool", args: { date: "20261228" }, consistency: { mode: "fresh" }, now: NOW_HIST,
  });
  assert.equal(extraOf(ztFresh).raw_binding, "duckdb");
  assert.equal(extraOf(ztFresh).archive_derived, true);
  assert.equal(extraOf(ztFresh).live_fake, undefined);
  const lhbFresh = await fetchEndpoint(ctx, {
    endpoint: "em_daily_dragon_tiger", args: { trade_date: "2026-12-25" }, consistency: { mode: "fresh" }, now: NOW_HIST,
  });
  assert.equal(extraOf(lhbFresh).raw_binding, "duckdb-lhb");
  assert.equal(extraOf(lhbFresh).archive_derived, true);
  assert.equal(activeRepo.calls().length, 0, "定稿日期 fresh 不得启动实时取数子进程");
});

test("今天收盘前走实时 provisional;收盘后且 DB 已写入今天 → 读 DB;未写入 → 实时 provisional", async () => {
  activeFx = await makeFixture("today");
  activeRepo = fakeFetchRepo();
  const { ctx } = activeRepo;

  // 盘中(10:00):当前是交易日且 DB 有今天数据,但未到 15:05 → 实时 provisional
  const before = await fetchEndpoint(ctx, { endpoint: "em_zt_pool", args: { date: "20261229" }, now: NOW_BEFORE });
  assert.equal(extraOf(before).live_fake, true, "盘中走实时");
  assert.equal(extraOf(before).provisional, true);
  assert.equal(activeRepo.calls().length, 1);
  // 实时结果不写 duckdb-v2 历史快照;写 live 作用域 + provisional 快照
  const todayDuckKey = snapshotKey("em_zt_pool", "", { date: "2026-12-29" }, duckScope());
  assert.equal(readSnapshot(ctx.dataRoot, todayDuckKey), null, "实时回退不得写 duckdb-v2 历史快照");
  const todayLiveKey = snapshotKey("em_zt_pool", "", { date: "2026-12-29" }, liveScope());
  const liveSnap = readSnapshot(ctx.dataRoot, todayLiveKey);
  assert.ok(liveSnap, "实时回退写 live 作用域快照");
  assert.equal(liveSnap!.namespace, "live");
  assert.equal(liveSnap!.provisional, true);
  assert.equal(snapshotUsable(liveSnap, { mode: "prefer_cache" }, undefined, Date.now() + 24 * 3600_000), false, "provisional 不得当不可变历史快照长期命中");

  // 收盘后(16:00):DB 已写入今天 → 读 DB(不被之前的 live 快照遮蔽,也不再触发实时)
  resetSnapshotMemory();
  const after = await fetchEndpoint(ctx, { endpoint: "em_zt_pool", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(after).raw_binding, "duckdb");
  assert.equal(extraOf(after).archive_derived, true);
  assert.equal(extraOf(after).live_fake, undefined);
  assert.equal(activeRepo.calls().length, 1, "收盘后读 DB 不触发实时取数");
  const afterEvs = (after.envelope as { evidence: { field: string; value: number }[] }).evidence;
  assert.equal(afterEvs.find((e) => e.field === "limit_up_pool_count")?.value, 1);

  // 今天收盘后但 DB 未写入今天(主夹具):保持实时 provisional
  await activeFx.cleanup();
  activeFx = await makeFixture("main");
  resetSnapshotMemory();
  resetFetchBreaker();
  activeRepo.cleanup();
  activeRepo = fakeFetchRepo();
  const ctx2 = activeRepo.ctx;
  const unwritten = await fetchEndpoint(ctx2, { endpoint: "em_zt_pool", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(unwritten).live_fake, true, "DB 未写入今天走实时");
  assert.equal(extraOf(unwritten).provisional, true);
  assert.equal(activeRepo.calls().length, 1);
});

test("今天收盘后零跌停日(池今天无行)与今日短线本地上下文", async () => {
  activeFx = await makeFixture("today");
  activeRepo = fakeFetchRepo();
  const { ctx } = activeRepo;

  // dt_pool 今天无行,但 daily 今天已写入且 zt/zb 今天有行 → 今天视为覆盖内空集,返回 0 而不是走实时
  const dt = await fetchEndpoint(ctx, { endpoint: "em_dt_pool", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(dt).raw_binding, "duckdb");
  assert.equal(extraOf(dt).live_fake, undefined);
  const dtEv = (dt.envelope as { evidence: { field: string; value: number }[] }).evidence.find((e) => e.field === "limit_down_pool_count");
  assert.equal(dtEv?.value, 0);
  const sent = await fetchEndpoint(ctx, { endpoint: "em_limit_up_sentiment", args: { date: "20261229" }, now: NOW_AFTER });
  const sEvs = (sent.envelope as { evidence: { field: string; value: number }[] }).evidence;
  assert.deepEqual(
    sEvs.map((e) => [e.field, e.value]),
    [["limit_up_count", 1], ["break_board_count", 1], ["limit_down_count", 0]],
  );
  assert.equal(extraOf(sent).raw_binding, "duckdb");
  // 今日 lhb_events 有行 → 读 DB
  const lhb = await fetchEndpoint(ctx, { endpoint: "em_daily_dragon_tiger", args: { trade_date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(lhb).raw_binding, "duckdb-lhb");
  assert.equal(activeRepo.calls().length, 0, "今日 DB 已写入的这些端点不触发实时");

  // 短线本地上下文:盘中为 null;收盘后且 DB 已写入今天可构建
  const beforeCtx = await buildShortlineLocalContext(ctx.dataRoot, "cn_shortline_daily", { date: "2026-12-29" }, NOW_BEFORE);
  assert.equal(beforeCtx, null, "盘中不构建本地定稿上下文");
  const afterCtx = await buildShortlineLocalContext(ctx.dataRoot, "cn_shortline_daily", { date: "2026-12-29" }, NOW_AFTER);
  assert.ok(afterCtx, "收盘后且 DB 已写入今天应构建本地上下文");
  const payload = JSON.parse(fs.readFileSync(afterCtx!, "utf8")) as { date: string; pool_days: Record<string, { zt?: unknown[] }> };
  assert.equal(payload.date, "2026-12-29");
  assert.equal(payload.pool_days["2026-12-29"]!.zt!.length, 1);

  // fetchEndpoint 短线端点:盘中走实时(无本地上下文),收盘后走本地上下文
  resetSnapshotMemory();
  const liveShort = await fetchEndpoint(ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-29" }, now: NOW_BEFORE });
  assert.equal(extraOf(liveShort).live_fake, true);
  const liveCall = activeRepo.calls().at(-1)!;
  assert.equal(liveCall.ctx, false);
  resetSnapshotMemory();
  const dbShort = await fetchEndpoint(ctx, { endpoint: "cn_shortline_daily", args: { date: "2026-12-29" }, now: NOW_AFTER });
  assert.equal(extraOf(dbShort).raw_binding, "duckdb");
  const dbCall = activeRepo.calls().at(-1)!;
  assert.equal(dbCall.ctx, true);
});

test("覆盖内合法空集:零跌停日 / 空龙虎榜日 / 空池返回 DB 空结果,不调用实时", async () => {
  activeFx = await makeFixture("main");
  activeRepo = fakeFetchRepo();
  const { ctx } = activeRepo;

  // 零跌停日 2026-12-24
  const dt = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_dt_pool", { date: "20261224" }, NOW_HIST);
  assert.ok(dt, "零跌停日应返回 DB 结果");
  const dtEnv = dt!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(dtEnv.extra.raw_binding, "duckdb");
  assert.equal(dtEnv.status, "partial");
  assert.equal(dtEnv.evidence.find((e) => e.field === "limit_down_pool_count")?.value, 0);
  assert.match(String(dtEnv.extra.degraded), /池为空/);
  const sent = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_limit_up_sentiment", { date: "20261224" }, NOW_HIST);
  assert.ok(sent);
  const sEnv = sent!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(sEnv.status, "ok");
  assert.deepEqual(
    sEnv.evidence.map((e) => [e.field, e.value]),
    [["limit_up_count", 2], ["break_board_count", 1], ["limit_down_count", 0]],
  );

  // 空龙虎榜日 2026-12-24
  const lhb = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_daily_dragon_tiger", { trade_date: "2026-12-24" }, NOW_HIST);
  assert.ok(lhb, "覆盖内无龙虎榜应返回 DB 空结果");
  const lhbEnv = lhb!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(lhbEnv.status, "partial");
  assert.equal(lhbEnv.extra.raw_binding, "duckdb-lhb");
  assert.equal(lhbEnv.evidence.find((e) => e.field === "dragon_tiger_market_count")?.value, 0);
  assert.match(String(lhbEnv.extra.degraded), /无历史龙虎榜记录/);

  // 空涨停池 2026-12-25
  const zt = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_zt_pool", { date: "20261225" }, NOW_HIST);
  assert.ok(zt, "覆盖内空涨停池应返回 DB 结果");
  const ztEnv = zt!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(ztEnv.extra.raw_binding, "duckdb");
  assert.equal(ztEnv.status, "partial");
  assert.equal(ztEnv.evidence.find((e) => e.field === "limit_up_pool_count")?.value, 0);
  const zb = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_zb_pool", { date: "20261225" }, NOW_HIST);
  assert.ok(zb, "覆盖内空炸板池应返回 DB 结果");
  const zbEnv = zb!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(zbEnv.status, "partial");
  assert.equal(zbEnv.evidence.find((e) => e.field === "break_board_pool_count")?.value, 0);

  // 池文档 / 结构 / 事实表对覆盖内空池同样给 DB 结果(不回落)
  const doc = await readHistoryPoolDoc(ctx.dataRoot, "em_zt_pool", "2026-12-25");
  assert.equal(doc.covered, true);
  assert.deepEqual(doc.data?.pool, []);
  const struct = await readHistoryStructureEnvelope(ctx.dataRoot, "2026-12-25");
  assert.ok(struct, "覆盖内空涨停池的结构信封不得返回 null");
  const stEvs = struct!.envelope.evidence as { field: string; value: unknown }[];
  assert.equal(stEvs.find((e) => e.field === "limit_up_count")?.value, 0);
  const facts = await readHistoryFactsLocal(ctx.dataRoot, "2026-12-25");
  assert.deepEqual(facts, { theme_concentration: null, market_limit_down: 0 });

  // review_tiers:覆盖内空池 → 空分组 + gap,不调用 em_zt_pool 实时
  const tiers = await reviewTiers(ctx, { date: "2026-12-25" }, new AbortController().signal, NOW_HIST);
  assert.equal(tiers.total, 0);
  assert.deepEqual(tiers.groups, []);
  assert.ok(tiers.gaps.some((g) => g.includes("涨停池为空")), JSON.stringify(tiers.gaps));
  assert.ok(!activeRepo.calls().some((c) => c.ep === "em_zt_pool"), "覆盖内空池不调用 em_zt_pool 实时");
});

test("2023 年 / 窗口跨 2024-01-02 边界:不误走本地、不静默空,明确缺口", async () => {
  activeFx = await makeFixture("main");
  activeRepo = fakeFetchRepo();
  const { ctx } = activeRepo;

  // 2023 年不在三池覆盖范围(即便 trading_calendar/daily 覆盖):兜底实时,标 provisional
  const old = await fetchEndpoint(ctx, { endpoint: "em_zt_pool", args: { date: "20231229" }, now: NOW_HIST });
  assert.equal(extraOf(old).live_fake, true);
  assert.equal(extraOf(old).provisional, true);
  assert.equal(extraOf(old).raw_binding, undefined);
  // 不写 duckdb-v2 历史快照
  const oldDuckKey = snapshotKey("em_zt_pool", "", { date: "2023-12-29" }, duckScope());
  assert.equal(readSnapshot(ctx.dataRoot, oldDuckKey), null);

  // 短线窗口跨 2024-01-02:2024 日读本地,2023 日明确缺失/未覆盖(不静默 0)
  resetSnapshotMemory();
  const beforeCalls = activeRepo.calls().length;
  const h = await shortlineHistory(ctx, { date: "2024-01-03", days: "5" }, new AbortController().signal, NOW_HIST);
  assert.deepEqual(h.series.map((s) => s.date), ["2023-12-28", "2023-12-29", "2024-01-02", "2024-01-03"]);
  const oldOnes = h.series.slice(0, 2);
  assert.ok(oldOnes.every((s) => s.status === "missing"), JSON.stringify(oldOnes));
  assert.ok(oldOnes.every((s) => s.note.includes("本地历史库未覆盖该日")), JSON.stringify(oldOnes));
  assert.ok(oldOnes.every((s) => Object.values(s.values).every((v) => v === null)), "未覆盖不补 0");
  const localOnes = h.series.slice(2);
  assert.ok(localOnes.every((s) => s.status !== "missing" && s.settled === true && s.note.includes("archive-derived")), JSON.stringify(localOnes));
  assert.match(h.gaps.join("|"), /本地历史库未覆盖/);
  assert.equal(activeRepo.calls().length, beforeCalls, "覆盖外历史日期走 cache_only,不启动实时取数");

  // 2024-01-02 本身是池覆盖首日且为交易日:可读本地(首日缺前一日 → partial/缺口说明,而非整天空)
  const first = h.series.find((s) => s.date === "2024-01-02")!;
  assert.equal(first.status, "partial");
  const daily = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_limit_up_sentiment", { date: "20240102" }, NOW_HIST);
  assert.ok(daily, "覆盖首日 2024-01-02 应可读 DB");

  // 短线本地上下文:三池覆盖起点之前的日期不构建;跨边界窗口裁剪到覆盖首日(2024-01-02)
  assert.equal(await buildShortlineLocalContext(ctx.dataRoot, "cn_shortline_daily", { date: "2023-12-29" }, NOW_HIST), null);
  const ctxPath = await buildShortlineLocalContext(ctx.dataRoot, "cn_shortline_cycle", { date: "2024-01-03", lookback: 10 }, NOW_HIST);
  assert.ok(ctxPath);
  const ctxJson = JSON.parse(fs.readFileSync(ctxPath!, "utf8")) as { trade_dates: string[] };
  assert.deepEqual(ctxJson.trade_dates, ["2024-01-02", "2024-01-03"], "窗口裁剪到三池覆盖起点之后");
});

test("journalEnvironment DuckDB:已定稿入场日读 DB 定稿且不走实时;覆盖内空池不回落", async () => {
  activeFx = await makeFixture("main");
  activeRepo = fakeFetchRepo();
  const { ctx } = activeRepo;
  fs.mkdirSync(path.join(ctx.dataRoot, "ledger"), { recursive: true });
  ledgerInsertMany(ctx, { kind: "trade", records: [
    { symbol: "600001", type: "buy", date: "2026-12-24", shares: 100, price: 10, fee: 0 },
    { symbol: "600001", type: "sell", date: "2026-12-25", shares: 100, price: 11, fee: 0 },
    { symbol: "600002", type: "buy", date: "2026-12-28", shares: 100, price: 10, fee: 0 },
    { symbol: "600002", type: "sell", date: "2026-12-29", shares: 100, price: 11, fee: 0 },
  ] });
  const r = await journalEnvironment(ctx, {}, new AbortController().signal, NOW_HIST);
  assert.ok(r.available);
  if (!r.available) return;
  const d24 = r.rows.find((x) => x.date === "2026-12-24")!;
  assert.equal(d24.board, "2板", "入场日板位取 DB 定稿涨停池");
  assert.equal(d24.boards, 2);
  assert.equal(d24.industry, "半导体");
  assert.ok(d24.score !== null, "情绪读数取 DB 定稿");
  const d28 = r.rows.find((x) => x.date === "2026-12-28")!;
  assert.equal(d28.board, "2板");
  assert.equal(r.unsettled_trades, 0, "已定稿入场日均已分组");
  assert.equal(activeRepo.calls().length, 0, "已定稿入场日全部读 DB,不触发实时取数");
  assert.ok(r.source.includes("archive-derived"));
});


test("P1-1 DB 不可用/维护锁不阻断今日盘中与未来日期的实时路径;历史日期仍分类报错", async () => {
  activeRepo = fakeFetchRepo();
  const missingDb = path.join(os.tmpdir(), `va-missing-db-${process.pid}-${Date.now()}.db`);
  await setDuckEnv(missingDb);
  const ctx = activeRepo.ctx;

  // 今日盘中(10:00)与未来日期:即使 DB 文件不存在也走实时 provisional,不抛 history_*
  const today = await fetchEndpoint(ctx, { endpoint: "em_zt_pool", args: { date: "20261229" }, now: NOW_BEFORE });
  assert.equal(extraOf(today).live_fake, true);
  assert.equal(extraOf(today).provisional, true);
  const future = await fetchEndpoint(ctx, { endpoint: "em_zt_pool", args: { date: "20261230" }, now: NOW_AFTER });
  assert.equal(extraOf(future).live_fake, true);
  assert.equal(extraOf(future).provisional, true);
  // 历史日期仍走 DB 错误分类
  await assert.rejects(
    () => fetchEndpoint(ctx, { endpoint: "em_zt_pool", args: { date: "20261228" }, now: NOW_HIST }),
    (e: unknown) => e instanceof Error && (e as { code?: string }).code === "history_unavailable",
  );

  // 维护锁:今日盘中/未来仍实时;历史日期 history_maintenance
  activeFx = await makeFixture("main");
  const lockPath = `${activeFx.file}.maintenance.lock`;
  fs.writeFileSync(lockPath, JSON.stringify({
    version: 1, pid: process.pid, purpose: "test",
    started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(), token: "fixture",
  }));
  resetSnapshotMemory();
  resetFetchBreaker();
  const lockRepo = fakeFetchRepo();
  const lockCtx = lockRepo.ctx;
  const lockToday = await fetchEndpoint(lockCtx, { endpoint: "em_zt_pool", args: { date: "20261229" }, now: NOW_BEFORE });
  assert.equal(extraOf(lockToday).live_fake, true, "维护锁不阻断今日盘中实时");
  const lockFuture = await fetchEndpoint(lockCtx, { endpoint: "em_zt_pool", args: { date: "20261230" }, now: NOW_AFTER });
  assert.equal(extraOf(lockFuture).live_fake, true, "维护锁不阻断未来日期实时");
  await assert.rejects(
    () => fetchEndpoint(lockCtx, { endpoint: "em_zt_pool", args: { date: "20261228" }, now: NOW_HIST }),
    (e: unknown) => e instanceof Error && (e as { code?: string }).code === "history_maintenance",
  );
  lockRepo.cleanup();
});

test("P1-2/P2-2/P2-4 今日池 0 行:元数据就绪时视图层给 DB 定稿结果;部分写入不伪造 0", async () => {
  activeFx = await makeFixture("todayEmptyZt");
  activeRepo = fakeFetchRepo();
  const ctx = activeRepo.ctx;

  // 直接读取器:zt 今日 0 行但元数据宣布完成,zb/dt 今日有行
  const daily = await readHistoryDaily(ctx.dataRoot, "2026-12-29", { referenceNow: NOW_AFTER });
  assert.equal(daily.available, true);
  assert.equal(daily.status, "partial");
  assert.equal(valuesOf(daily.envelope).limit_up, 0, "零涨停日为 0 而非 null/缺口");
  const struct = await readHistoryStructureEnvelope(ctx.dataRoot, "2026-12-29", { referenceNow: NOW_AFTER });
  assert.ok(struct, "覆盖内零涨停日结构信封不得为 null");
  assert.equal((struct!.envelope.evidence as { field: string; value: unknown }[]).find((e) => e.field === "limit_up_count")?.value, 0);
  const facts = await readHistoryFactsLocal(ctx.dataRoot, "2026-12-29", { referenceNow: NOW_AFTER });
  assert.deepEqual(facts, { theme_concentration: null, market_limit_down: 1 });
  const pools = await readHistoryPools(ctx.dataRoot, "2026-12-29", { referenceNow: NOW_AFTER });
  assert.equal(pools.covered, true);
  assert.equal(pools.zt, null);
  assert.equal(pools.zb?.length, 1, "P2-2: zt 为空时不得丢弃 zb 行");
  assert.equal(pools.zb?.[0]?.symbol, "600010");
  const docZt = await readHistoryPoolDoc(ctx.dataRoot, "em_zt_pool", "2026-12-29", { referenceNow: NOW_AFTER });
  assert.equal(docZt.covered, true);
  assert.deepEqual(docZt.data?.pool, []);
  const docZb = await readHistoryPoolDoc(ctx.dataRoot, "em_zb_pool", "2026-12-29", { referenceNow: NOW_AFTER });
  assert.equal(docZb.covered, true);
  assert.equal(docZb.data?.pool.length, 1, "P2-2: 空涨停日仍返回炸板池明细");

  // 视图层:structure / weekly / journal 都读 DB 定稿,不回落实时
  const sig = new AbortController().signal;
  const st = await shortlineStructure(ctx, { date: "2026-12-29" }, sig, NOW_AFTER);
  assert.deepEqual(st.missing_days, []);
  assert.deepEqual(st.unsettled_days, []);
  assert.equal(st.recent_window.to, "2026-12-29");
  const wk = await shortlineWeekly(ctx, { date: "2026-12-29" }, sig, NOW_AFTER);
  const last = wk.days.at(-1)!;
  assert.equal(last.date, "2026-12-29");
  assert.equal(last.limit_up, 0);
  assert.equal(last.settled, true);
  assert.ok(wk.gaps.some((g) => g.includes("涨停池为空")), JSON.stringify(wk.gaps));
  assert.equal(activeRepo.calls().some((c) => c.ep === "cn_shortline_daily" || c.ep === "cn_shortline_structure"), false);

  fs.mkdirSync(path.join(ctx.dataRoot, "ledger"), { recursive: true });
  ledgerInsertMany(ctx, { kind: "trade", records: [
    { symbol: "600010", type: "buy", date: "2026-12-29", shares: 100, price: 10, fee: 0 },
  ] });
  const beforeJournal = activeRepo.calls().length;
  const je = await journalEnvironment(ctx, {}, sig, NOW_AFTER);
  assert.ok(je.available);
  if (je.available) {
    const row = je.rows.find((x) => x.date === "2026-12-29")!;
    assert.equal(row.board, "炸板", "今日空涨停池 + zb 有该票 → 定稿炸板,不是没取到");
    assert.equal(activeRepo.calls().length, beforeJournal, "今日池就绪时全部读 DB,不触发实时取数");
  }

  // 明日验证:事实表两项今日走 DB 定稿(limit_down_count=1),不回落实时
  seedLedger(ctx.dataRoot, "verification", [{
    id: "v-today", date: "2026-12-28", metric: "market_limit_down", direction: "flat", reason: "定稿测试",
    created_at: "2026-12-28T20:00:00.000+08:00", updated_at: "2026-12-28T20:00:00.000+08:00",
  }], { clear: true });
  const beforeVerify = activeRepo.calls().length;
  const v = await shortlineVerify(ctx, { date: "2026-12-29" }, sig, NOW_AFTER);
  assert.equal(v.check.available, true);
  assert.equal(v.check.provisional, false);
  assert.equal(v.check.results[0]?.cur_value, 1, "今日全市场跌停家数取 DB 定稿(1)");
  assert.equal(v.gaps.some((g) => g.includes("没取到") || g.includes("事实表")), false, JSON.stringify(v.gaps));
  assert.equal(activeRepo.calls().length, beforeVerify, "明日验证走本地 DB 不触发实时取数");

  // P2-4: 部分写入(dt_pool 元数据只到昨天) → dt 今天不得当 0 行定稿,走实时 provisional
  await activeFx.cleanup();
  activeFx = await makeFixture("partialToday");
  activeRepo.cleanup();
  activeRepo = fakeFetchRepo();
  resetSnapshotMemory();
  resetFetchBreaker();
  const pctx = activeRepo.ctx;
  const pzt = await fetchEndpoint(pctx, { endpoint: "em_zt_pool", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(pzt).raw_binding, "duckdb", "已写完的 zt 池读 DB");
  const pdt = await fetchEndpoint(pctx, { endpoint: "em_dt_pool", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(pdt).live_fake, true, "未写完的 dt 池走实时 provisional,不伪造 0");
  assert.equal(extraOf(pdt).provisional, true);
  const psent = await fetchEndpoint(pctx, { endpoint: "em_limit_up_sentiment", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(psent).live_fake, true, "sentiment 依赖未写完的 dt 池 → 实时 provisional");
});

test("P1-3 覆盖尾部合法空集(历史表尾无行)可比空集;元数据落后视为未写完", async () => {
  activeFx = await makeFixture("tail");
  activeRepo = fakeFetchRepo();
  const ctx = activeRepo.ctx;
  // dt_pool/lhb_events 实际行只到 12-25;日历/日线到 12-28 → 12-28 落在高水位内,应是 DB 空集
  const dt = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_dt_pool", { date: "20261228" }, NOW_HIST);
  assert.ok(dt, "表尾 dt 无行应返回 DB 空结果");
  const dtEnv = dt!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(dtEnv.status, "partial");
  assert.equal(dtEnv.extra.raw_binding, "duckdb");
  assert.equal(dtEnv.evidence.find((e) => e.field === "limit_down_pool_count")?.value, 0);
  const lhb = await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_daily_dragon_tiger", { trade_date: "2026-12-28" }, NOW_HIST);
  assert.ok(lhb, "表尾 lhb 无行应返回 DB 空结果");
  const lhbEnv = lhb!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(lhbEnv.status, "partial");
  assert.equal(lhbEnv.extra.raw_binding, "duckdb-lhb");
  assert.equal(lhbEnv.evidence.find((e) => e.field === "dragon_tiger_market_count")?.value, 0);
  const fetchedDt = await fetchEndpoint(ctx, { endpoint: "em_dt_pool", args: { date: "20261228" }, now: NOW_HIST });
  assert.equal(extraOf(fetchedDt).raw_binding, "duckdb");
  assert.equal(activeRepo.calls().length, 0, "高水位空集不触发实时取数");

  // 元数据明确落后(表只完成到 12-25):说明批次未完成,不能把 12-28 误判为空集
  await activeFx.cleanup();
  activeFx = await makeFixture("tailStale");
  activeRepo.cleanup();
  activeRepo = fakeFetchRepo();
  resetSnapshotMemory();
  resetFetchBreaker();
  const sctx = activeRepo.ctx;
  const stale = await fetchEndpoint(sctx, { endpoint: "em_dt_pool", args: { date: "20261228" }, now: NOW_HIST });
  assert.equal(extraOf(stale).live_fake, true, "元数据落后 → 未覆盖,走实时 provisional");
  assert.equal(extraOf(stale).provisional, true);
});

test("P2-1 min_net_buy 过滤为空标'按筛选条件无记录',不冒充覆盖内空集", async () => {
  activeFx = await makeFixture("main");
  activeRepo = fakeFetchRepo();
  const ctx = activeRepo.ctx;
  const res = await historyEndpointResult(
    { dataRoot: ctx.dataRoot },
    "em_daily_dragon_tiger",
    { trade_date: "2026-12-25", min_net_buy: 99999 },
    NOW_HIST,
  );
  assert.ok(res);
  const env = res!.envelope as { status: string; evidence: { field: string; value: number }[]; extra: Record<string, unknown> };
  assert.equal(env.status, "partial");
  assert.equal(env.evidence.find((e) => e.field === "dragon_tiger_market_count")?.value, 0);
  assert.match(String(env.extra.degraded), /按筛选条件无记录/);
  assert.equal(String(env.extra.degraded).includes("覆盖内空集"), false);
  assert.equal(String(env.extra.note).includes("覆盖内空集"), false);
});

test("P2-5 provisional 快照强制短 TTL(端点 86400s 也不能长期缓存/长期兜底)", async () => {
  activeFx = await makeFixture("today");
  activeRepo = fakeFetchRepo();
  const ctx = activeRepo.ctx;
  const r = await fetchEndpoint(ctx, {
    endpoint: "cn_shortline_daily",
    args: { date: "20261229" },
    now: NOW_BEFORE,
  });
  assert.equal(extraOf(r).live_fake, true);
  const key = snapshotKey("cn_shortline_daily", "", { date: "2026-12-29" }, liveScope());
  const snap = readSnapshot(ctx.dataRoot, key);
  assert.ok(snap, "实时 provisional 结果写 live 作用域快照");
  assert.equal(snap!.provisional, true);
  const t0 = Date.parse(snap!.fetched_at);
  // 端点自己声明 86400s,但 provisional 必须 2 分钟内过期
  assert.equal(snapshotUsable(snap, { mode: "prefer_cache" }, 86_400_000, t0 + 60_000), true);
  assert.equal(snapshotUsable(snap, { mode: "prefer_cache" }, 86_400_000, t0 + 3 * 60_000), false);
  assert.equal(snapshotStaleUsable(snap, { endpointMaxAgeMs: 86_400_000, nowMs: t0 + 5 * 60_000 }), true);
  assert.equal(snapshotStaleUsable(snap, { endpointMaxAgeMs: 86_400_000, nowMs: t0 + 11 * 60_000 }), false);
});


test("P2-2/P2-4 无表级完成标记时不得用全局/backfill 高水位或日历高水位判空集", async () => {
  // 1) 无表级元数据:日历/日线到 12-28,dt/lhb 行只到 12-25 → 12-28 未覆盖,走实时 provisional,不伪造 0
  activeFx = await makeFixture("tailNoMeta");
  activeRepo = fakeFetchRepo();
  let ctx = activeRepo.ctx;
  assert.equal(
    await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_dt_pool", { date: "20261228" }, NOW_HIST),
    null,
    "无表级标记时表尾无行不得返回 DB 空集",
  );
  const liveDt = await fetchEndpoint(ctx, { endpoint: "em_dt_pool", args: { date: "20261228" }, now: NOW_HIST });
  assert.equal(extraOf(liveDt).live_fake, true);
  assert.equal(extraOf(liveDt).provisional, true);
  assert.equal(extraOf(liveDt).raw_binding, undefined);
  const liveLhb = await fetchEndpoint(ctx, { endpoint: "em_daily_dragon_tiger", args: { trade_date: "2026-12-28" }, now: NOW_HIST });
  assert.equal(extraOf(liveLhb).live_fake, true);
  assert.equal(extraOf(liveLhb).provisional, true);
  assert.equal(extraOf(liveLhb).raw_binding, undefined);

  // 2) 真实 build_info 形状(backfill_20261228_at / batch_id + global last_complete_date) + dt 元数据滞后 12-25
  await activeFx.cleanup();
  activeFx = await makeFixture("tailGlobalBackfill");
  activeRepo.cleanup();
  activeRepo = fakeFetchRepo();
  resetSnapshotMemory();
  resetFetchBreaker();
  ctx = activeRepo.ctx;
  assert.equal(
    await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_dt_pool", { date: "20261228" }, NOW_HIST),
    null,
    "dataset_catalog 滞后 + 全局 backfill 键不得把 dt_pool 抬到 12-28",
  );
  const globalDt = await fetchEndpoint(ctx, { endpoint: "em_dt_pool", args: { date: "20261228" }, now: NOW_HIST });
  assert.equal(extraOf(globalDt).live_fake, true);
  assert.equal(extraOf(globalDt).provisional, true);
  const globalLhb = await fetchEndpoint(ctx, { endpoint: "em_daily_dragon_tiger", args: { trade_date: "2026-12-28" }, now: NOW_HIST });
  assert.equal(extraOf(globalLhb).live_fake, true, "全局 backfill 不得扩展 lhb_events 覆盖");
  assert.equal(extraOf(globalLhb).provisional, true);
});

test("P2-3 表存在但 0 行 + declaredMax:不能仅凭 declaredMax 判覆盖,不回落实时、不假 0", async () => {
  activeFx = await makeFixture("emptyTableMeta");
  activeRepo = fakeFetchRepo();
  const ctx = activeRepo.ctx;
  assert.equal(
    await historyEndpointResult({ dataRoot: ctx.dataRoot }, "em_dt_pool", { date: "20261229" }, NOW_AFTER),
    null,
    "0 行表没有实际起点,不能判 settled",
  );
  const dt = await fetchEndpoint(ctx, { endpoint: "em_dt_pool", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(dt).live_fake, true);
  assert.equal(extraOf(dt).provisional, true);
  assert.equal(extraOf(dt).raw_binding, undefined);
  const sent = await fetchEndpoint(ctx, { endpoint: "em_limit_up_sentiment", args: { date: "20261229" }, now: NOW_AFTER });
  assert.equal(extraOf(sent).live_fake, true, "依赖 0 行 dt_pool 的情绪端点同样不得用假 0");
  assert.equal(extraOf(sent).provisional, true);
});

