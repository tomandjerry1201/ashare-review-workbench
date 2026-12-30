/**
 * 历史库新表 schema 迁移测试(全部使用 os.tmpdir() 临时 DuckDB,不接触真实 astock.db 或 .local):
 * - 空库 / 仅 19 表库迁移成功,已有表数据与结构不变,已有 dataset_catalog 行不被覆盖;
 * - 迁移工具 CLI(--db 必填/--dry-run/--help/维护锁)幂等,重复执行不重复建表/插目录;
 * - 新表列/类型/主键/CHECK 约束/索引与 dataset_catalog 元数据正确;
 * - markTableComplete 写入的 dataset_catalog.date_max / build_info 表级键被 history_coverage 识别,
 *   零行日期可标记完成,全局/backfill 键不会误扩展覆盖,空表即使有 declaredMax 也不判覆盖。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DuckDBInstance } from "@duckdb/node-api";

import {
  closeHistoryDuckDb,
  resetHistoryDuckDb,
  HISTORY_DB_ENV,
} from "../src/finance/history_duckdb.ts";
import {
  clearHistoryCoverageCaches,
  effectiveCoverageCovers,
  loadEffectiveTableCoverage,
} from "../src/finance/history_coverage.ts";
import {
  markTableComplete,
  NEW_TABLE_NAMES,
  TABLE_SPECS,
} from "../../scripts/astock/astock_schema.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(REPO, "scripts", "astock", "schema_migrate.ts");
const ORIGINAL_ENV = process.env[HISTORY_DB_ENV];

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

afterEach(async () => {
  await closeHistoryDuckDb();
  if (ORIGINAL_ENV === undefined) delete process.env[HISTORY_DB_ENV];
  else process.env[HISTORY_DB_ENV] = ORIGINAL_ENV;
  clearHistoryCoverageCaches();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createDuckDb(file: string, statements: string[] = []): Promise<void> {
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

async function execSql(file: string, statements: string[]): Promise<void> {
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    for (const sql of statements) await conn.run(sql);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

async function querySql(file: string, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const inst = await DuckDBInstance.create(file, { access_mode: "READ_ONLY", memory_limit: "256MB", threads: "2" });
  const conn = await inst.connect();
  try {
    const reader = await conn.runAndReadAll(sql, params as never);
    try {
      return reader.getRowObjectsJson() as Record<string, unknown>[];
    } finally {
      reader.closeSync();
    }
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });
}

const EXISTING_TABLES_19 = [
  "auction", "board_members", "boards", "build_info", "change_log", "daily", "data_notes",
  "dataset_catalog", "dt_pool", "field_provenance", "lhb_events", "lhb_institution",
  "lhb_reason_dim", "lhb_seats", "stock_basic_attr", "stock_industry", "trading_calendar",
  "zb_pool", "zt_pool",
] as const;

function existing19Statements(): string[] {
  const stmts: string[] = [
    "CREATE TABLE daily(code VARCHAR, trade_date DATE, close DOUBLE)",
    "INSERT INTO daily VALUES ('000001', DATE '2026-12-24', 10.0), ('000002', DATE '2026-12-24', 9.5)",
    "CREATE TABLE auction(code VARCHAR, trade_date DATE, open_auction_price DOUBLE)",
    "INSERT INTO auction VALUES ('000001', DATE '2026-12-24', 10.1)",
    "CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER)",
    "INSERT INTO trading_calendar VALUES (DATE '2026-12-24', 1), (DATE '2026-12-25', 2)",
    "CREATE TABLE zt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)",
    "INSERT INTO zt_pool VALUES ('20261224', '000001', '甲股份')",
    "CREATE TABLE zb_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)",
    "INSERT INTO zb_pool VALUES ('20261224', '000002', '乙股份')",
    "CREATE TABLE dt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)",
    "CREATE TABLE lhb_events(trade_date VARCHAR, code VARCHAR, name VARCHAR)",
    "INSERT INTO lhb_events VALUES ('2026-12-24', '000001', '甲股份')",
    "CREATE TABLE lhb_seats(trade_date VARCHAR, code VARCHAR, seat_name VARCHAR)",
    "CREATE TABLE lhb_institution(trade_date VARCHAR, code VARCHAR, buy_amount DOUBLE)",
    "CREATE TABLE lhb_reason_dim(reason_raw VARCHAR, reason_norm VARCHAR)",
    "CREATE TABLE change_log(id BIGINT, table_name VARCHAR, date VARCHAR)",
    "CREATE TABLE data_notes(id BIGINT, section VARCHAR, item VARCHAR, note VARCHAR)",
    "CREATE TABLE field_provenance(dataset VARCHAR, table_name VARCHAR, field_name VARCHAR)",
    "CREATE TABLE boards(board_id VARCHAR, name VARCHAR)",
    "CREATE TABLE board_members(board_id VARCHAR, code VARCHAR)",
    "CREATE TABLE stock_industry(code VARCHAR, system VARCHAR, industry_full VARCHAR)",
    "CREATE TABLE stock_basic_attr(code VARCHAR, name VARCHAR)",
    "CREATE TABLE build_info(key VARCHAR, value VARCHAR)",
    "INSERT INTO build_info VALUES ('built_at', '2026-12-28T15:04:36+08:00')",
    `CREATE TABLE dataset_catalog(
      dataset VARCHAR, table_name VARCHAR, description VARCHAR, source_ids VARCHAR, rows BIGINT,
      date_min VARCHAR, date_max VARCHAR, granularity VARCHAR, price_adjustment VARCHAR,
      key_columns VARCHAR, notes VARCHAR
    )`,
    `INSERT INTO dataset_catalog VALUES
      ('fullmarket-2020-2026', 'daily', '旧说明(不得被迁移覆盖)', 'noblechang_free_data_v0', 2,
       '2026-12-24', '2026-12-24', '日频', '不复权', 'code, market, trade_date', '已有目录行')`,
  ];
  return stmts;
}

async function snapshotTables(file: string, tables: readonly string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    const cols = await querySql(file, `DESCRIBE "${t}"`);
    const rows = await querySql(file, `SELECT * FROM "${t}" ORDER BY ALL`);
    out[t] = { cols, rows };
  }
  return out;
}

test("CLI:空库迁移建表/写目录；重复执行幂等；--dry-run 只读且不加锁；无 --db/--help 正确", async () => {
  const dir = tempDir("vra-schema-empty-");
  const file = path.join(dir, "astock.db");
  await createDuckDb(file);

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法: node scripts\/astock\/schema_migrate\.ts --db <path>/);

  const noDb = runCli([]);
  assert.equal(noDb.status, 2);
  assert.match(noDb.stderr, /--db/);
  assert.match(noDb.stderr, /不会默认写生产库/);

  const missing = runCli(["--db", path.join(dir, "missing.db")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /历史数据库不存在/);

  const link = path.join(dir, "link.db");
  fs.symlinkSync(file, link);
  const linked = runCli(["--db", link]);
  assert.equal(linked.status, 2);
  assert.match(linked.stderr, /符号链接/);
  fs.unlinkSync(link);

  // dry-run: 只读预览,不写盘、不加锁
  const hashBefore = sha256(file);
  const dry = runCli(["--db", file, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr || dry.stdout);
  assert.match(dry.stdout, /dry-run/);
  assert.match(dry.stdout, /created_tables=\[index_daily,fund_daily,market_breadth,app_daily_readings,app_settled_pool,ref_eastmoney_pool,ref_eastmoney_daily\]/);
  assert.equal(sha256(file), hashBefore, "dry-run 不修改库文件");
  assert.equal(fs.existsSync(`${file}.maintenance.lock`), false, "dry-run 不加锁");
  assert.deepEqual((await querySql(file, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main'")).length, 0);

  const first = runCli(["--db", file, "--json"]);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const r1 = JSON.parse(first.stdout) as Record<string, unknown>;
  assert.equal(r1.dry_run, false);
  assert.deepEqual(r1.created_metadata_tables, ["dataset_catalog", "build_info"]);
  assert.deepEqual(r1.created_tables, [...NEW_TABLE_NAMES]);
  assert.deepEqual(r1.inserted_catalog, [...NEW_TABLE_NAMES]);
  assert.equal(fs.existsSync(`${file}.maintenance.lock`), false, "结束释放维护锁");

  const second = runCli(["--db", file, "--json"]);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  const r2 = JSON.parse(second.stdout) as Record<string, unknown>;
  assert.deepEqual(r2.created_metadata_tables, []);
  assert.deepEqual(r2.created_tables, []);
  assert.deepEqual(r2.existing_tables, [...NEW_TABLE_NAMES]);
  assert.deepEqual(r2.inserted_catalog, []);
  assert.deepEqual(r2.existing_catalog, [...NEW_TABLE_NAMES]);

  const tables = (await querySql(file, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main' ORDER BY table_name"))
    .map((r) => String(r.table_name));
  assert.deepEqual(tables, ["build_info", "dataset_catalog", ...NEW_TABLE_NAMES].sort());
  const cat = await querySql(file, "SELECT table_name, rows, date_min, date_max, description, source_ids, key_columns, notes FROM dataset_catalog ORDER BY table_name");
  assert.equal(cat.length, 7);
  for (const row of cat) {
    assert.equal(Number(row.rows), 0);
    assert.equal(row.date_min, null);
    assert.equal(row.date_max, null, "迁移不写入日期完成水位");
    assert.ok(String(row.description ?? "").length > 0);
    assert.ok(String(row.source_ids ?? "").length > 0);
    assert.ok(String(row.key_columns ?? "").length > 0);
    assert.ok(String(row.notes ?? "").includes("迁移仅建表/目录行"));
  }
  const buildInfo = await querySql(file, "SELECT * FROM build_info");
  assert.equal(buildInfo.length, 0, "迁移不写 build_info");
});

test("19 表库迁移:已有 18 表数据/结构不变、已有目录行不被覆盖、新表列/主键/CHECK/索引正确", async () => {
  const dir = tempDir("vra-schema-19-");
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, existing19Statements());

  const untouchedTables = EXISTING_TABLES_19.filter((t) => t !== "dataset_catalog");
  const before = await snapshotTables(file, untouchedTables);
  const beforeCatalogDaily = await querySql(file, "SELECT * FROM dataset_catalog WHERE table_name = 'daily'");
  assert.equal(beforeCatalogDaily.length, 1);

  const first = runCli(["--db", file]);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.match(first.stdout, /完成/);
  assert.equal(fs.existsSync(`${file}.maintenance.lock`), false);

  const second = runCli(["--db", file, "--json"]);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  const again = JSON.parse(second.stdout) as Record<string, unknown>;
  assert.deepEqual(again.created_tables, []);
  assert.deepEqual(again.inserted_catalog, []);

  const after = await snapshotTables(file, untouchedTables);
  assert.deepEqual(after, before, "已有 18 表(含 build_info)结构与数据不变");
  assert.deepEqual(
    await querySql(file, "SELECT * FROM dataset_catalog WHERE table_name = 'daily'"),
    beforeCatalogDaily,
    "已有 dataset_catalog 行不被覆盖",
  );

  const tables = new Set(
    (await querySql(file, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main'")).map((r) => String(r.table_name)),
  );
  for (const t of EXISTING_TABLES_19) assert.ok(tables.has(t), `保留既有表 ${t}`);
  for (const t of NEW_TABLE_NAMES) assert.ok(tables.has(t), `新增表 ${t}`);
  assert.equal(tables.size, 19 + NEW_TABLE_NAMES.length);

  const cat = await querySql(file, "SELECT table_name, rows, date_min, date_max FROM dataset_catalog ORDER BY table_name");
  assert.equal(cat.length, 1 + NEW_TABLE_NAMES.length);
  const catBy = new Map(cat.map((r) => [String(r.table_name), r]));
  assert.equal(catBy.get("daily")!.date_max, "2026-12-24");
  for (const t of NEW_TABLE_NAMES) {
    const row = catBy.get(t)!;
    assert.ok(row, `目录行 ${t}`);
    assert.equal(Number(row.rows), 0);
    assert.equal(row.date_min, null);
    assert.equal(row.date_max, null, `迁移不写 ${t} 完成水位`);
  }

  // app_* 列名/类型与 history_precompute.ts 完全一致
  const describe = async (t: string) =>
    (await querySql(file, `DESCRIBE "${t}"`)).map((r) => `${String(r.column_name)}:${String(r.column_type)}`);
  assert.deepEqual(await describe("app_daily_readings"), [
    "date:DATE", "prev_date:DATE", "limit_up:BIGINT", "highest_board:BIGINT", "broken_rate:DOUBLE",
    "money_effect_median:DOUBLE", "loss_deep5_count:BIGINT", "money_effect_sample:BIGINT",
    "promotion_base:BIGINT", "promotion_promoted:BIGINT", "promotion_1to2:DOUBLE",
    "zt_source:VARCHAR", "zb_source:VARCHAR", "source_date:DATE", "computed_at:VARCHAR",
    "status:VARCHAR", "note:VARCHAR",
  ]);
  assert.deepEqual(await describe("app_settled_pool"), [
    "date:DATE", "prev_date:DATE", "code:VARCHAR", "name:VARCHAR", "ret:DOUBLE",
    "prev_boards:BIGINT", "seal_time:VARCHAR", "sector:VARCHAR", "limit_up:BOOLEAN",
  ]);
  for (const spec of TABLE_SPECS) {
    const cols = await describe(spec.name);
    for (const expected of spec.expected_columns) {
      assert.ok(cols.some((c) => c.startsWith(`${expected}:`)), `${spec.name} 缺列 ${expected}`);
    }
  }
  const indexCols = new Map((await querySql(file, "DESCRIBE index_daily")).map((r) => [String(r.column_name), String(r.column_type)]));
  assert.equal(indexCols.get("code"), "VARCHAR");
  assert.equal(indexCols.get("market"), "VARCHAR");
  assert.equal(indexCols.get("trade_date"), "DATE");
  assert.equal(indexCols.get("open"), "DOUBLE");
  assert.equal(indexCols.get("volume"), "DOUBLE");
  assert.equal(indexCols.get("source_id"), "VARCHAR");
  assert.equal(indexCols.get("missing_reason"), "VARCHAR");
  const fundCols = new Map((await querySql(file, "DESCRIBE fund_daily")).map((r) => [String(r.column_name), String(r.column_type)]));
  assert.equal(fundCols.get("adjustment"), "VARCHAR");
  assert.equal(fundCols.get("trade_date"), "DATE");
  const breadthCols = new Map((await querySql(file, "DESCRIBE market_breadth")).map((r) => [String(r.column_name), String(r.column_type)]));
  assert.equal(breadthCols.get("date"), "DATE");
  assert.equal(breadthCols.get("up_ratio"), "DOUBLE");
  const refPoolCols = new Map((await querySql(file, "DESCRIBE ref_eastmoney_pool")).map((r) => [String(r.column_name), String(r.column_type)]));
  assert.equal(refPoolCols.get("trade_date"), "DATE");
  assert.equal(refPoolCols.has("raw_json"), true);
  assert.equal(refPoolCols.has("endpoint"), true);
  const refDailyCols = new Map((await querySql(file, "DESCRIBE ref_eastmoney_daily")).map((r) => [String(r.column_name), String(r.column_type)]));
  assert.equal(refDailyCols.get("trade_date"), "DATE");
  assert.equal(refDailyCols.get("adjustment"), "VARCHAR");

  // 主键 / CHECK 约束
  const constraints = await querySql(
    file,
    "SELECT table_name, constraint_type, constraint_column_names FROM duckdb_constraints() WHERE schema_name='main'",
  );
  const pkOf = (t: string) => {
    const row = constraints.find((r) => r.table_name === t && r.constraint_type === "PRIMARY KEY");
    assert.ok(row, `${t} 缺主键`);
    return row.constraint_column_names;
  };
  assert.deepEqual(pkOf("index_daily"), ["code", "market", "trade_date"]);
  assert.deepEqual(pkOf("fund_daily"), ["code", "adjustment", "trade_date"]);
  assert.deepEqual(pkOf("market_breadth"), ["date", "caliber"]);
  assert.deepEqual(pkOf("app_daily_readings"), ["date"]);
  assert.deepEqual(pkOf("app_settled_pool"), ["date", "code"]);
  assert.deepEqual(pkOf("ref_eastmoney_pool"), ["trade_date", "pool_type", "code"]);
  assert.deepEqual(pkOf("ref_eastmoney_daily"), ["trade_date", "code", "adjustment"]);
  const hasCheck = (t: string) => constraints.some((r) => r.table_name === t && r.constraint_type === "CHECK");
  assert.equal(hasCheck("fund_daily"), true);
  assert.equal(hasCheck("ref_eastmoney_pool"), true);
  assert.equal(hasCheck("ref_eastmoney_daily"), true);

  // 约束实际生效:合法行可入、重复主键/非法口径被拒
  await execSql(file, [
    "INSERT INTO index_daily(code, name, market, trade_date, close) VALUES ('000001', '上证指数', 'SH', DATE '2026-12-25', 3400.0)",
    "INSERT INTO fund_daily(code, name, trade_date, close, adjustment) VALUES ('510300', '沪深300ETF', DATE '2026-12-25', 4.1, 'none')",
    "INSERT INTO fund_daily(code, name, trade_date, close, adjustment) VALUES ('510300', '沪深300ETF', DATE '2026-12-25', 4.0, 'qfq')",
    "INSERT INTO market_breadth(date, caliber, up, down, flat, up_ratio) VALUES (DATE '2026-12-25', 'hs_a_ex_st', 2500, 2300, 500, 0.4717)",
    "INSERT INTO market_breadth(date, caliber, up, down, flat, up_ratio) VALUES (DATE '2026-12-25', 'hs_a_incl_st', 2550, 2350, 500, 0.4722)",
    "INSERT INTO app_daily_readings(date, limit_up, status) VALUES (DATE '2026-12-25', 45, 'ok')",
    "INSERT INTO app_settled_pool(date, code, ret, limit_up) VALUES (DATE '2026-12-25', '000001', 10.0, TRUE)",
    "INSERT INTO app_settled_pool(date, code, ret, limit_up) VALUES (DATE '2026-12-25', '000002', -2.0, FALSE)",
    "INSERT INTO ref_eastmoney_pool(trade_date, pool_type, code, raw_json) VALUES (DATE '2026-12-25', 'zt', '000001', '{\"raw\":1}')",
    "INSERT INTO ref_eastmoney_pool(trade_date, pool_type, code) VALUES (DATE '2026-12-25', 'zb', '000001')",
    "INSERT INTO ref_eastmoney_daily(trade_date, code, adjustment, close) VALUES (DATE '2026-12-25', '000001', 'none', 11.0)",
    "INSERT INTO ref_eastmoney_daily(trade_date, code, adjustment, close) VALUES (DATE '2026-12-25', '000001', 'qfq', 10.8)",
  ]);
  const mustFail = async (sql: string, pattern: RegExp) => {
    await assert.rejects(execSql(file, [sql]), pattern, `应拒绝: ${sql}`);
  };
  await mustFail(
    "INSERT INTO index_daily(code, market, trade_date) VALUES ('000001', 'SH', DATE '2026-12-25')",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO fund_daily(code, trade_date, adjustment) VALUES ('510300', DATE '2026-12-25', 'qfq')",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO fund_daily(code, trade_date, adjustment) VALUES ('510300', DATE '2026-12-26', 'hfq')",
    /Constraint|Check/i,
  );
  await mustFail(
    "INSERT INTO market_breadth(date, caliber) VALUES (DATE '2026-12-25', 'hs_a_ex_st')",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO app_daily_readings(date, limit_up) VALUES (DATE '2026-12-25', 50)",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO app_settled_pool(date, code) VALUES (DATE '2026-12-25', '000001')",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO ref_eastmoney_pool(trade_date, pool_type, code) VALUES (DATE '2026-12-25', 'zt', '000001')",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO ref_eastmoney_pool(trade_date, pool_type, code) VALUES (DATE '2026-12-25', 'yzt', '000001')",
    /Constraint|Check/i,
  );
  await mustFail(
    "INSERT INTO ref_eastmoney_daily(trade_date, code, adjustment) VALUES (DATE '2026-12-25', '000001', 'none')",
    /Constraint|Duplicate|PRIMARY/i,
  );
  await mustFail(
    "INSERT INTO ref_eastmoney_daily(trade_date, code, adjustment) VALUES (DATE '2026-12-26', '000001', 'bad')",
    /Constraint|Check/i,
  );
});

test("迁移失败回滚不留半成品；活动维护锁拒绝写入", async () => {
  const dir = tempDir("vra-schema-rollback-");
  const badFile = path.join(dir, "bad.db");
  await createDuckDb(badFile, ["CREATE TABLE app_daily_readings(bogus INTEGER)"]);
  const failed = runCli(["--db", badFile]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /app_daily_readings 已存在但缺少期望列/);
  const badTables = (await querySql(badFile, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main' ORDER BY table_name"))
    .map((r) => String(r.table_name));
  assert.deepEqual(badTables, ["app_daily_readings"], "失败回滚:不遗留已建新表/元数据表");
  assert.equal(fs.existsSync(`${badFile}.maintenance.lock`), false);

  const lockFile = path.join(dir, "locked.db");
  await createDuckDb(lockFile);
  const lockPath = `${lockFile}.maintenance.lock`;
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  fs.writeFileSync(lockPath, JSON.stringify({
    version: 1, pid: 1, host: "test", purpose: "other maintenance",
    started_at: new Date().toISOString(), expires_at: future, token: "other", db_path: lockFile,
  }), { mode: 0o600 });
  const locked = runCli(["--db", lockFile]);
  assert.equal(locked.status, 1);
  assert.match(locked.stderr, /维护锁已被占用/);
  assert.equal(fs.existsSync(lockPath), true, "被占用时不动别人的锁");
  const lockedTables = await querySql(lockFile, "SELECT table_name FROM duckdb_tables() WHERE schema_name='main'");
  assert.equal(lockedTables.length, 0, "加锁失败不写库");
});

test("已存在的 app_* 表(由旧预计算脚本建立,无主键)迁移后补齐唯一索引且不丢数据", async () => {
  const dir = tempDir("vra-schema-preexist-");
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, [
    `CREATE TABLE app_daily_readings(
      date DATE, prev_date DATE, limit_up BIGINT, highest_board BIGINT, broken_rate DOUBLE,
      money_effect_median DOUBLE, loss_deep5_count BIGINT, money_effect_sample BIGINT,
      promotion_base BIGINT, promotion_promoted BIGINT, promotion_1to2 DOUBLE, zt_source VARCHAR,
      zb_source VARCHAR, source_date DATE, computed_at VARCHAR, status VARCHAR, note VARCHAR
    )`,
    "INSERT INTO app_daily_readings(date, limit_up, status) VALUES (DATE '2026-12-24', 40, 'ok')",
    `CREATE TABLE app_settled_pool(
      date DATE, prev_date DATE, code VARCHAR, name VARCHAR, ret DOUBLE, prev_boards BIGINT,
      seal_time VARCHAR, sector VARCHAR, limit_up BOOLEAN
    )`,
    "INSERT INTO app_settled_pool(date, code) VALUES (DATE '2026-12-24', '000001')",
  ]);
  const res = runCli(["--db", file, "--json"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout) as { created_tables: string[]; existing_tables: string[]; inserted_catalog: string[] };
  assert.ok(parsed.existing_tables.includes("app_daily_readings"));
  assert.ok(parsed.existing_tables.includes("app_settled_pool"));
  assert.ok(!parsed.created_tables.includes("app_daily_readings"));
  assert.ok(parsed.inserted_catalog.includes("app_daily_readings"));
  const rows = await querySql(file, "SELECT date, limit_up FROM app_daily_readings");
  assert.equal(rows.length, 1);
  await assert.rejects(
    execSql(file, ["INSERT INTO app_daily_readings(date, limit_up) VALUES (DATE '2026-12-24', 41)"]),
    /Constraint|Duplicate|PRIMARY|UNIQUE/i,
  );
  await assert.rejects(
    execSql(file, ["INSERT INTO app_settled_pool(date, code) VALUES (DATE '2026-12-24', '000001')"]),
    /Constraint|Duplicate|PRIMARY|UNIQUE/i,
  );
  const cat = await querySql(file, "SELECT table_name, rows, date_min, date_max FROM dataset_catalog WHERE table_name='app_daily_readings'");
  assert.equal(Number(cat[0]!.rows), 1);
  assert.equal(cat[0]!.date_max, null, "迁移不把已有数据的日期写成完成水位");
});

test("markTableComplete:零行日期/表级水位被 history_coverage 识别；全局/backfill 键不扩展覆盖；空表不判覆盖", async () => {
  const dir = tempDir("vra-schema-mark-");
  const file = path.join(dir, "astock.db");
  await createDuckDb(file, [
    "CREATE TABLE zt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)",
    "INSERT INTO zt_pool VALUES ('20261224', '000001', '甲股份')",
    "CREATE TABLE zb_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)",
    "INSERT INTO zb_pool VALUES ('20261224', '000002', '乙股份')",
    "CREATE TABLE dt_pool(date VARCHAR, 代码 VARCHAR, 名称 VARCHAR)",
    `CREATE TABLE dataset_catalog(
      dataset VARCHAR, table_name VARCHAR, description VARCHAR, source_ids VARCHAR, rows BIGINT,
      date_min VARCHAR, date_max VARCHAR, granularity VARCHAR, price_adjustment VARCHAR,
      key_columns VARCHAR, notes VARCHAR
    )`,
    "INSERT INTO dataset_catalog(dataset, table_name, date_max, rows) VALUES ('limitpools', 'zt_pool', '20261224', 1)",
  ]);
  // 已有目录行(紧凑日期)被推进为 ISO;不新增重复行
  const r1 = await markTableComplete(file, "zt_pool", "20261225", {
    batchId: "batch-20261225",
    source: "txt-test",
    updatedAt: "2026-12-25T16:00:00+08:00",
  });
  assert.equal(r1.date, "2026-12-25");
  assert.equal(r1.previous_date_max, "20261224");
  assert.equal(r1.dataset_catalog_updated, true);
  // 回退日期不会降低水位
  const r2 = await markTableComplete(file, "zt_pool", "2026-12-24", { updatedAt: "2026-12-24T16:00:00+08:00" });
  assert.equal(r2.dataset_catalog_updated, false);
  assert.deepEqual(r2.build_info_keys_unchanged, ["zt_pool_date_max", "complete_until_zt_pool"]);
  // 零行表日期(dt_pool 无任何行)也可标记完成;目录行不存在时自动补
  const r3 = await markTableComplete(file, "dt_pool", "2026-12-25", { batchId: "batch-dt" });
  assert.equal(r3.date, "2026-12-25");
  assert.equal(r3.previous_date_max, null);
  assert.equal(r3.dataset_catalog_updated, true);

  await assert.rejects(markTableComplete(file, "not_a_table", "2026-12-25"), /不存在/);
  await assert.rejects(markTableComplete(file, "zt_pool", "2026-13-40"), /日期不合法/);
  await assert.rejects(markTableComplete(file, "zt pool", "2026-12-25"), /非法表名/);

  const cat = await querySql(file, "SELECT table_name, date_max, date_min FROM dataset_catalog ORDER BY table_name");
  assert.deepEqual(cat.map((r) => [r.table_name, r.date_max]), [
    ["dt_pool", "2026-12-25"],
    ["zt_pool", "2026-12-25"],
  ]);
  assert.equal(cat.find((r) => r.table_name === "dt_pool")!.date_min, null);

  const bi = await querySql(file, "SELECT key, value FROM build_info ORDER BY key");
  const biMap = new Map(bi.map((r) => [String(r.key), String(r.value)]));
  assert.equal(biMap.get("zt_pool_date_max"), "2026-12-25");
  assert.equal(biMap.get("complete_until_zt_pool"), "2026-12-25");
  assert.equal(biMap.get("zt_pool_complete_batch_id"), "batch-20261225");
  assert.equal(biMap.get("zt_pool_complete_source"), "txt-test");
  assert.equal(biMap.get("zt_pool_complete_at"), "2026-12-25T16:00:00+08:00");
  assert.equal(biMap.get("dt_pool_date_max"), "2026-12-25");
  assert.equal(biMap.get("complete_until_dt_pool"), "2026-12-25");
  assert.equal(biMap.get("dt_pool_complete_batch_id"), "batch-dt");

  // 清理 dt_pool 目录行的 date_max,单独验证 build_info 表级键被 history_coverage 识别
  await execSql(file, ["UPDATE dataset_catalog SET date_max = NULL WHERE table_name = 'dt_pool'"]);
  // 无表名全局键 / backfill_* 批次键不得扩展 zb_pool 覆盖
  await execSql(file, [
    "INSERT INTO build_info(key, value) VALUES ('last_complete_date', '2026-12-26')",
    "INSERT INTO build_info(key, value) VALUES ('backfill_20261226_note', '2026-12-26')",
    "INSERT INTO build_info(key, value) VALUES ('max_date', '2026-12-26')",
  ]);

  await resetHistoryDuckDb();
  process.env[HISTORY_DB_ENV] = file;
  clearHistoryCoverageCaches();

  const ztCov = await loadEffectiveTableCoverage("zt_pool");
  assert.equal(ztCov.observedMax, "2026-12-24");
  assert.equal(ztCov.declaredMax, "2026-12-25");
  assert.equal(ztCov.effectiveMax, "2026-12-25", "零行日期可由表级水位覆盖");
  assert.equal(effectiveCoverageCovers(ztCov, "2026-12-25"), true);
  assert.equal(effectiveCoverageCovers(ztCov, "2026-12-26"), false);
  assert.equal(effectiveCoverageCovers(ztCov, "2026-12-23"), false, "覆盖起点前不算覆盖");
  assert.equal(effectiveCoverageCovers(ztCov, "2026-12-24"), true);

  const zbCov = await loadEffectiveTableCoverage("zb_pool");
  assert.equal(zbCov.declaredMax, null, "全局/backfill 键不被识别为表级水位");
  assert.equal(zbCov.effectiveMax, "2026-12-24");
  assert.equal(effectiveCoverageCovers(zbCov, "2026-12-25"), false, "无表级水位时表尾零行保持未覆盖");

  const dtCov = await loadEffectiveTableCoverage("dt_pool");
  assert.equal(dtCov.exists, true);
  assert.equal(dtCov.minDate, null);
  assert.equal(dtCov.declaredMax, "2026-12-25", "build_info 的 <table>_date_max/complete_until_<table> 被识别");
  assert.equal(effectiveCoverageCovers(dtCov, "2026-12-25"), false, "空表即使有 declaredMax 也不判覆盖(防假 0)");
});
