/**
 * 历史行情库(astock.db)新表 schema 定义、幂等迁移与表级完成水位 helper。
 *
 * 范围:
 * - 业务表: index_daily / fund_daily / market_breadth / app_daily_readings / app_settled_pool
 * - 参考/审计层: ref_eastmoney_pool / ref_eastmoney_daily
 * - 目录元数据: dataset_catalog(缺失行只插入不覆盖) / build_info(仅 markTableComplete 写表级水位)
 *
 * 约束:
 * - 迁移只 CREATE TABLE/INDEX IF NOT EXISTS + 插入缺失的 dataset_catalog 行,不改动已有表和数据;
 * - 不写入任何真实日期完成水位(新行 date_min/date_max 留 NULL,由每日维护调用 markTableComplete);
 * - markTableComplete 写 dataset_catalog.date_max 与 build_info 表级键(<table>_date_max /
 *   complete_until_<table>,与 orchestrator/src/finance/history_coverage.ts::metadataTablesMatching 匹配),
 *   零行日期也能标记完成;
 * - 本模块不获取维护锁;CLI 或维护脚本必须在停服务/备份并持有 <db>.maintenance.lock 后调用。
 */
import fs from "node:fs";
import path from "node:path";

import { DuckDBInstance } from "../../orchestrator/node_modules/@duckdb/node-api/lib/index.js";

export interface SchemaConn {
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
}

/** SQL 字面量转义(与 history_precompute.ts 同风格;值均来自校验后的日期/表名/元数据) */
function sqlLit(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return `'${String(v).replaceAll("'", "''")}'`;
}

export interface DuckDbHandle {
  conn: SchemaConn;
  close: () => void;
}

const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACT_DATE_RE = /^\d{8}$/;

/** 宽松日期归一化为 YYYY-MM-DD(支持 YYYYMMDD / YYYY-MM-DD / ISO 时间戳前缀),非法返回 null。 */
export function normalizeIsoDate(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  let s = String(input).trim();
  if (!s) return null;
  if (COMPACT_DATE_RE.test(s)) s = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  else if (/^\d{4}-\d{2}-\d{2}/.test(s)) s = s.slice(0, 10);
  if (!ISO_DATE_RE.test(s)) return null;
  const dt = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== s) return null;
  return s;
}

function maxIsoDate(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

export const DDL_DATASET_CATALOG = `CREATE TABLE IF NOT EXISTS dataset_catalog(
  dataset VARCHAR,
  table_name VARCHAR,
  description VARCHAR,
  source_ids VARCHAR,
  rows BIGINT,
  date_min VARCHAR,
  date_max VARCHAR,
  granularity VARCHAR,
  price_adjustment VARCHAR,
  key_columns VARCHAR,
  notes VARCHAR
)`;

export const DDL_BUILD_INFO = `CREATE TABLE IF NOT EXISTS build_info(
  key VARCHAR,
  value VARCHAR
)`;

/** 5 张业务表 + 2 张东财参考表。列名/类型与既有脚本/运行时约定一致(DATE 类型明确)。 */
export const DDL_INDEX_DAILY = `CREATE TABLE IF NOT EXISTS index_daily(
  code VARCHAR NOT NULL,
  name VARCHAR,
  market VARCHAR NOT NULL,
  trade_date DATE NOT NULL,
  open DOUBLE,
  high DOUBLE,
  low DOUBLE,
  close DOUBLE,
  pre_close DOUBLE,
  volume DOUBLE,
  amount DOUBLE,
  pct_chg DOUBLE,
  amplitude DOUBLE,
  source_id VARCHAR,
  endpoint VARCHAR,
  fetched_at VARCHAR,
  batch_id VARCHAR,
  raw_ref VARCHAR,
  missing_reason VARCHAR,
  PRIMARY KEY (code, market, trade_date)
)`;

export const DDL_FUND_DAILY = `CREATE TABLE IF NOT EXISTS fund_daily(
  code VARCHAR NOT NULL,
  name VARCHAR,
  market VARCHAR,
  trade_date DATE NOT NULL,
  open DOUBLE,
  high DOUBLE,
  low DOUBLE,
  close DOUBLE,
  pre_close DOUBLE,
  volume DOUBLE,
  amount DOUBLE,
  pct_chg DOUBLE,
  adjustment VARCHAR NOT NULL DEFAULT 'none',
  source_id VARCHAR,
  endpoint VARCHAR,
  fetched_at VARCHAR,
  batch_id VARCHAR,
  raw_ref VARCHAR,
  missing_reason VARCHAR,
  status VARCHAR,
  CONSTRAINT fund_daily_adjustment_chk CHECK (adjustment IN ('none', 'qfq')),
  PRIMARY KEY (code, adjustment, trade_date)
)`;

export const DDL_MARKET_BREADTH = `CREATE TABLE IF NOT EXISTS market_breadth(
  date DATE NOT NULL,
  caliber VARCHAR NOT NULL,
  universe VARCHAR,
  include_st BOOLEAN,
  total BIGINT,
  up BIGINT,
  down BIGINT,
  flat BIGINT,
  suspended BIGINT,
  limit_up BIGINT,
  limit_down BIGINT,
  up_ratio DOUBLE,
  rule_version VARCHAR,
  source_id VARCHAR,
  computed_at VARCHAR,
  missing_reason VARCHAR,
  PRIMARY KEY (date, caliber)
)`;

/** 列名/类型必须与 orchestrator/src/finance/history_precompute.ts 的 DDL 完全一致。 */
export const DDL_APP_DAILY_READINGS = `CREATE TABLE IF NOT EXISTS app_daily_readings(
  date DATE,
  prev_date DATE,
  limit_up BIGINT,
  highest_board BIGINT,
  broken_rate DOUBLE,
  money_effect_median DOUBLE,
  loss_deep5_count BIGINT,
  money_effect_sample BIGINT,
  promotion_base BIGINT,
  promotion_promoted BIGINT,
  promotion_1to2 DOUBLE,
  zt_source VARCHAR,
  zb_source VARCHAR,
  source_date DATE,
  computed_at VARCHAR,
  status VARCHAR,
  note VARCHAR,
  PRIMARY KEY (date)
)`;

export const DDL_APP_SETTLED_POOL = `CREATE TABLE IF NOT EXISTS app_settled_pool(
  date DATE,
  prev_date DATE,
  code VARCHAR,
  name VARCHAR,
  ret DOUBLE,
  prev_boards BIGINT,
  seal_time VARCHAR,
  sector VARCHAR,
  limit_up BOOLEAN,
  PRIMARY KEY (date, code)
)`;

export const DDL_REF_EASTMONEY_POOL = `CREATE TABLE IF NOT EXISTS ref_eastmoney_pool(
  trade_date DATE NOT NULL,
  pool_type VARCHAR NOT NULL,
  code VARCHAR NOT NULL,
  name VARCHAR,
  market VARCHAR,
  close DOUBLE,
  pct_chg DOUBLE,
  turnover_rate DOUBLE,
  amount DOUBLE,
  total_mv DOUBLE,
  float_mv DOUBLE,
  industry VARCHAR,
  first_limit_time VARCHAR,
  last_limit_time VARCHAR,
  open_times BIGINT,
  board_count BIGINT,
  reason VARCHAR,
  is_st BOOLEAN,
  source_id VARCHAR,
  endpoint VARCHAR,
  fetched_at VARCHAR,
  batch_id VARCHAR,
  raw_ref VARCHAR,
  raw_json VARCHAR,
  missing_reason VARCHAR,
  CONSTRAINT ref_eastmoney_pool_type_chk CHECK (pool_type IN ('zt', 'zb', 'dt')),
  PRIMARY KEY (trade_date, pool_type, code)
)`;

export const DDL_REF_EASTMONEY_DAILY = `CREATE TABLE IF NOT EXISTS ref_eastmoney_daily(
  trade_date DATE NOT NULL,
  code VARCHAR NOT NULL,
  adjustment VARCHAR NOT NULL DEFAULT 'none',
  name VARCHAR,
  market VARCHAR,
  open DOUBLE,
  high DOUBLE,
  low DOUBLE,
  close DOUBLE,
  pre_close DOUBLE,
  volume DOUBLE,
  amount DOUBLE,
  pct_chg DOUBLE,
  amplitude DOUBLE,
  turnover_rate DOUBLE,
  source_id VARCHAR,
  endpoint VARCHAR,
  fetched_at VARCHAR,
  batch_id VARCHAR,
  raw_ref VARCHAR,
  raw_json VARCHAR,
  missing_reason VARCHAR,
  CONSTRAINT ref_eastmoney_daily_adjustment_chk CHECK (adjustment IN ('none', 'qfq', 'hfq')),
  PRIMARY KEY (trade_date, code, adjustment)
)`;

export type TableKind = "business" | "derived" | "reference";

export interface CatalogSpec {
  dataset: string;
  description: string;
  source_ids: string;
  granularity: string;
  price_adjustment: string;
  key_columns: string;
  notes: string;
}

export interface TableSpec {
  name: string;
  kind: TableKind;
  /** 业务日期列(用于维护脚本更新 rows/date_min/date_max;本迁移不写日期水位) */
  date_column: string | null;
  ddl: string;
  /** 期望列(校验已有表兼容性;新表按 ddl 建立) */
  expected_columns: string[];
  /** CREATE [UNIQUE] INDEX IF NOT EXISTS 语句(对 pre-existing 表补齐唯一约束/查询索引) */
  indexes: string[];
  catalog: CatalogSpec;
}

const COMMON_CATALOG_SUFFIX = "；迁移仅建表/目录行，date_min/date_max 留 NULL（表级完成水位由每日维护任务调用 markTableComplete 写入），不写真实日期";

export const TABLE_SPECS: readonly TableSpec[] = [
  {
    name: "index_daily",
    kind: "business",
    date_column: "trade_date",
    ddl: DDL_INDEX_DAILY,
    expected_columns: [
      "code", "name", "market", "trade_date", "open", "high", "low", "close", "pre_close",
      "volume", "amount", "pct_chg", "amplitude", "source_id", "endpoint", "fetched_at",
      "batch_id", "raw_ref", "missing_reason",
    ],
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_index_daily_trade_date ON index_daily(trade_date)",
    ],
    catalog: {
      dataset: "index-daily",
      description: "指数历史日线（计划 10 个指数：上证、上证A股、深证成指、创业板指、沪深300、中证500、中证1000、科创50、北证50、国证2000）",
      source_ids: "tx_kline;ths_kline;tdx_daily_package;eastmoney_kline",
      granularity: "日频，指数×交易日",
      price_adjustment: "指数点位（不复权）",
      key_columns: "code, market, trade_date",
      notes: "腾讯主、同花顺/东财/通达信盘后包备；北证50 腾讯不支持,用同花顺或通达信盘后包；trade_date 为 DATE；缺失保留 NULL + missing_reason，不填 0" + COMMON_CATALOG_SUFFIX,
    },
  },
  {
    name: "fund_daily",
    kind: "business",
    date_column: "trade_date",
    ddl: DDL_FUND_DAILY,
    expected_columns: [
      "code", "name", "market", "trade_date", "open", "high", "low", "close", "pre_close",
      "volume", "amount", "pct_chg", "adjustment", "source_id", "endpoint", "fetched_at",
      "batch_id", "raw_ref", "missing_reason", "status",
    ],
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_fund_daily_trade_date ON fund_daily(trade_date)",
    ],
    catalog: {
      dataset: "fund-daily",
      description: "ETF/LOF 日线（保留 none/qfq 复权口径与来源溯源）",
      source_ids: "tx_kline;ths_kline",
      granularity: "日频，基金代码×交易日×复权口径",
      price_adjustment: "按 adjustment 列区分：none=不复权，qfq=前复权（CHECK 约束）",
      key_columns: "code, adjustment, trade_date",
      notes: "腾讯主、同花顺备；代码清单由调用方/本地配置传入，schema 与目录不写死个人代码；仅行情数据，不含个人成交/持仓/成本；trade_date 为 DATE；status 记录 ok/partial 等" + COMMON_CATALOG_SUFFIX,
    },
  },
  {
    name: "market_breadth",
    kind: "derived",
    date_column: "date",
    ddl: DDL_MARKET_BREADTH,
    expected_columns: [
      "date", "caliber", "universe", "include_st", "total", "up", "down", "flat", "suspended",
      "limit_up", "limit_down", "up_ratio", "rule_version", "source_id", "computed_at", "missing_reason",
    ],
    indexes: [],
    catalog: {
      dataset: "derived",
      description: "市场广度派生表（上涨/下跌/平盘家数、涨停/跌停家数、上涨占比）",
      source_ids: "derived;daily",
      granularity: "日频，交易日×口径（caliber）",
      price_adjustment: "无价格（计数/占比）",
      key_columns: "date, caliber",
      notes: "由 daily 派生；caliber 默认 hs_a_ex_st（沪深A股排除ST），可并列 hs_a_incl_st；up_ratio=up/(up+down+flat) 小数0..1，分母为0时 NULL 不填0；limit_up/limit_down 来自 daily.limit_up_flag/limit_down_flag；total=up+down+flat（不含停牌），suspended 单列；不与旧乐咕 meta_daily 口径混用；date 为 DATE" + COMMON_CATALOG_SUFFIX,
    },
  },
  {
    name: "app_daily_readings",
    kind: "derived",
    date_column: "date",
    ddl: DDL_APP_DAILY_READINGS,
    expected_columns: [
      "date", "prev_date", "limit_up", "highest_board", "broken_rate", "money_effect_median",
      "loss_deep5_count", "money_effect_sample", "promotion_base", "promotion_promoted",
      "promotion_1to2", "zt_source", "zb_source", "source_date", "computed_at", "status", "note",
    ],
    indexes: [
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_app_daily_readings_date ON app_daily_readings(date)",
    ],
    catalog: {
      dataset: "derived",
      description: "短线每日情绪读数派生表（涨停数、最高板、炸板率、赚钱效应中位数、跌超5%家数、晋级率）",
      source_ids: "derived;zt_pool;zb_pool;daily",
      granularity: "日频，交易日",
      price_adjustment: "无价格（broken_rate/promotion_1to2 为小数；money_effect_median 单位 %）",
      key_columns: "date",
      notes: "列名/类型与 history_precompute.ts 完全一致；由 buildShortlinePrecomputed/computeDuckDayCore 幂等生成（默认排除 ST）；status=ok/partial，缺数保持 NULL；date 为 DATE" + COMMON_CATALOG_SUFFIX,
    },
  },
  {
    name: "app_settled_pool",
    kind: "derived",
    date_column: "date",
    ddl: DDL_APP_SETTLED_POOL,
    expected_columns: [
      "date", "prev_date", "code", "name", "ret", "prev_boards", "seal_time", "sector", "limit_up",
    ],
    indexes: [
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_app_settled_pool_date_code ON app_settled_pool(date, code)",
    ],
    catalog: {
      dataset: "derived",
      description: "昨日涨停股当日表现派生表（复权环比 ret、连板数、首次封板时间、行业、是否涨停）",
      source_ids: "derived;zt_pool;daily;stock_industry",
      granularity: "日频，交易日×股票",
      price_adjustment: "ret 为复权口径 close 环比（%）；seal_time 为前日涨停池首次封板时间 HHMMSS",
      key_columns: "date, code",
      notes: "列名/类型与 history_precompute.ts 完全一致；默认排除 ST；limit_up 按涨停阈值判定；date 为 DATE" + COMMON_CATALOG_SUFFIX,
    },
  },
  {
    name: "ref_eastmoney_pool",
    kind: "reference",
    date_column: "trade_date",
    ddl: DDL_REF_EASTMONEY_POOL,
    expected_columns: [
      "trade_date", "pool_type", "code", "name", "market", "close", "pct_chg", "turnover_rate",
      "amount", "total_mv", "float_mv", "industry", "first_limit_time", "last_limit_time",
      "open_times", "board_count", "reason", "is_st", "source_id", "endpoint", "fetched_at",
      "batch_id", "raw_ref", "raw_json", "missing_reason",
    ],
    indexes: [],
    catalog: {
      dataset: "reference-eastmoney",
      description: "东财三池并行参考/审计层（涨停/炸板/跌停池原始快照，按交易日×池类型×代码）",
      source_ids: "eastmoney",
      granularity: "日频，交易日×pool_type(zt/zb/dt)×股票",
      price_adjustment: "东财参考口径（不复权；以源端字段为准，raw_json 保留原始字段）",
      key_columns: "trade_date, pool_type, code",
      notes: "默认不参与展示/统计，仅参考校验；记录 source_id/endpoint/fetched_at/batch_id/raw_ref/raw_json/missing_reason；保留剔除北交所/含ST前的原始参考快照；与主表口径隔离，纠错写 change_log 不静默覆盖；trade_date 为 DATE" + COMMON_CATALOG_SUFFIX,
    },
  },
  {
    name: "ref_eastmoney_daily",
    kind: "reference",
    date_column: "trade_date",
    ddl: DDL_REF_EASTMONEY_DAILY,
    expected_columns: [
      "trade_date", "code", "adjustment", "name", "market", "open", "high", "low", "close",
      "pre_close", "volume", "amount", "pct_chg", "amplitude", "turnover_rate", "source_id",
      "endpoint", "fetched_at", "batch_id", "raw_ref", "raw_json", "missing_reason",
    ],
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_ref_eastmoney_daily_code_date ON ref_eastmoney_daily(code, trade_date)",
    ],
    catalog: {
      dataset: "reference-eastmoney",
      description: "东财日 K 并行参考/审计层（按交易日×代码×复权口径）",
      source_ids: "eastmoney",
      granularity: "日频，股票×交易日×复权口径",
      price_adjustment: "adjustment 列区分 none/qfq/hfq（东财 fqt 映射；CHECK 约束）",
      key_columns: "trade_date, code, adjustment",
      notes: "默认不参与默认展示/统计，用于交叉校验/纠错；记录 source_id/endpoint/fetched_at/batch_id/raw_ref/raw_json/missing_reason；与主表口径隔离，纠错写 change_log；trade_date 为 DATE" + COMMON_CATALOG_SUFFIX,
    },
  },
];

export const NEW_TABLE_NAMES: readonly string[] = TABLE_SPECS.map((s) => s.name);
export const NEW_BUSINESS_TABLE_NAMES: readonly string[] = TABLE_SPECS.filter((s) => s.kind !== "reference").map((s) => s.name);
export const NEW_REFERENCE_TABLE_NAMES: readonly string[] = TABLE_SPECS.filter((s) => s.kind === "reference").map((s) => s.name);

// ------------------------------------------------------------------ 连接/路径

/** 打开 DuckDB 文件并返回简化适配器;拒绝符号链接/非普通文件。调用方负责 close。 */
export async function openSchemaDb(dbPath: string, opts: { readOnly?: boolean } = {}): Promise<DuckDbHandle> {
  const abs = path.resolve(dbPath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    throw new Error(`历史数据库不存在: ${abs}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`历史数据库不是普通文件(或为符号链接): ${abs}`);
  }
  const options: Record<string, string> = opts.readOnly
    ? { access_mode: "READ_ONLY", memory_limit: "512MB", threads: "2" }
    : { memory_limit: "512MB", threads: "2" };
  const inst = await DuckDBInstance.create(abs, options);
  let conn: Awaited<ReturnType<DuckDBInstance["connect"]>> | null = null;
  try {
    conn = await inst.connect();
    const c = conn;
    const adapter: SchemaConn = {
      query: async (sql, params = []) => {
        const reader = await c.runAndReadAll(sql, params as never);
        try {
          return reader.getRowObjectsJson() as Record<string, unknown>[];
        } finally {
          try {
            reader.closeSync();
          } catch {
            /* ignore */
          }
        }
      },
      run: async (sql, params) => {
        if (params === undefined) await c.run(sql);
        else await c.run(sql, params as never);
      },
    };
    let closed = false;
    return {
      conn: adapter,
      close: () => {
        if (closed) return;
        closed = true;
        try {
          c.closeSync();
        } catch {
          /* ignore */
        }
        try {
          inst.closeSync();
        } catch {
          /* ignore */
        }
      },
    };
  } catch (e) {
    try {
      conn?.closeSync();
    } catch {
      /* ignore */
    }
    try {
      inst.closeSync();
    } catch {
      /* ignore */
    }
    throw e;
  }
}

async function listMainTables(conn: SchemaConn): Promise<Set<string>> {
  const rows = await conn.query(
    "SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' ORDER BY table_name",
  );
  return new Set(rows.map((r) => String(r.table_name ?? "")).filter(Boolean));
}

async function tableColumns(conn: SchemaConn, table: string): Promise<string[]> {
  const rows = await conn.query(
    `SELECT column_name FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = ${sqlLit(table)} ORDER BY column_index`,
  );
  return rows.map((r) => String(r.column_name ?? ""));
}

async function listCatalogTableNames(conn: SchemaConn): Promise<Set<string> | null> {
  const tables = await listMainTables(conn);
  if (!tables.has("dataset_catalog")) return null;
  const cols = new Set(await tableColumns(conn, "dataset_catalog"));
  if (!cols.has("table_name")) return new Set();
  const rows = await conn.query("SELECT table_name FROM dataset_catalog");
  return new Set(rows.map((r) => String(r.table_name ?? "")).filter(Boolean));
}

function catalogInsertParams(spec: TableSpec, rowCount: number, dateMax: string | null): unknown[] {
  return [
    spec.catalog.dataset,
    spec.name,
    spec.catalog.description,
    spec.catalog.source_ids,
    rowCount,
    null,
    dateMax,
    spec.catalog.granularity,
    spec.catalog.price_adjustment,
    spec.catalog.key_columns,
    spec.catalog.notes,
  ];
}

function catalogInsertSql(values: unknown[]): string {
  return (
    "INSERT INTO dataset_catalog(dataset, table_name, description, source_ids, rows, date_min, date_max, " +
    `granularity, price_adjustment, key_columns, notes) VALUES (${values.map(sqlLit).join(", ")})`
  );
}

async function countRows(conn: SchemaConn, table: string): Promise<number> {
  const rows = await conn.query(`SELECT COUNT(*) AS n FROM "${table}"`);
  const n = Number(rows[0]?.n ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function verifyExistingColumns(conn: SchemaConn, spec: TableSpec): Promise<void> {
  const actual = new Set(await tableColumns(conn, spec.name));
  const missing = spec.expected_columns.filter((c) => !actual.has(c));
  if (missing.length) {
    throw new Error(
      `表 ${spec.name} 已存在但缺少期望列: ${missing.join(", ")}; 拒绝自动修改旧表结构`,
    );
  }
}

// ------------------------------------------------------------------ 迁移

export interface MigrationOptions {
  /** 只读预览,不创建/不插入 */
  dryRun?: boolean;
  log?: (message: string) => void;
}

export interface MigrationResult {
  dry_run: boolean;
  created_metadata_tables: string[];
  created_tables: string[];
  existing_tables: string[];
  inserted_catalog: string[];
  existing_catalog: string[];
}

async function runInTransaction<T>(conn: SchemaConn, fn: () => Promise<T>): Promise<T> {
  await conn.run("BEGIN TRANSACTION");
  try {
    const out = await fn();
    await conn.run("COMMIT");
    return out;
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

/**
 * 幂等迁移:建立 7 张新表/索引(IF NOT EXISTS),为缺失的新表插入 dataset_catalog 行。
 * 不改动任何已有表的数据/结构/已有目录行;不写任何日期完成水位。
 */
export async function migrateSchema(conn: SchemaConn, opts: MigrationOptions = {}): Promise<MigrationResult> {
  const log = opts.log ?? (() => undefined);
  const before = await listMainTables(conn);
  const result: MigrationResult = {
    dry_run: Boolean(opts.dryRun),
    created_metadata_tables: [],
    created_tables: [],
    existing_tables: [],
    inserted_catalog: [],
    existing_catalog: [],
  };
  if (opts.dryRun) {
    if (!before.has("dataset_catalog")) result.created_metadata_tables.push("dataset_catalog");
    if (!before.has("build_info")) result.created_metadata_tables.push("build_info");
    const existingCatalog = await listCatalogTableNames(conn);
    for (const spec of TABLE_SPECS) {
      if (before.has(spec.name)) result.existing_tables.push(spec.name);
      else result.created_tables.push(spec.name);
      if (existingCatalog && existingCatalog.has(spec.name)) result.existing_catalog.push(spec.name);
      else result.inserted_catalog.push(spec.name);
    }
    return result;
  }

  return runInTransaction(conn, async () => {
    if (!before.has("dataset_catalog")) {
      await conn.run(DDL_DATASET_CATALOG);
      result.created_metadata_tables.push("dataset_catalog");
    }
    if (!before.has("build_info")) {
      await conn.run(DDL_BUILD_INFO);
      result.created_metadata_tables.push("build_info");
    }
    for (const spec of TABLE_SPECS) {
      if (before.has(spec.name)) {
        await verifyExistingColumns(conn, spec);
        result.existing_tables.push(spec.name);
      } else {
        await conn.run(spec.ddl);
        result.created_tables.push(spec.name);
        log(`创建表 ${spec.name}`);
      }
      for (const idx of spec.indexes) await conn.run(idx);
    }
    const existingCatalog = (await listCatalogTableNames(conn)) ?? new Set<string>();
    for (const spec of TABLE_SPECS) {
      if (existingCatalog.has(spec.name)) {
        result.existing_catalog.push(spec.name);
        continue;
      }
      // 迁移不写完成水位:date_min/date_max 留 NULL;rows 仅记录当前实际行数(新表通常为 0)。
      const rows = await countRows(conn, spec.name);
      await conn.run(catalogInsertSql(catalogInsertParams(spec, rows, null)));
      result.inserted_catalog.push(spec.name);
      log(`插入 dataset_catalog: ${spec.name}`);
    }
    return result;
  });
}

// ------------------------------------------------------------------ 表级完成水位 helper

export interface MarkCompleteMeta {
  batchId?: string | null;
  source?: string | null;
  note?: string | null;
  /** ISO 时间戳;默认当前时间 */
  updatedAt?: string | null;
  /** 默认 true(start/commit 事务);调用方已在外部事务内时传 false */
  manageTransaction?: boolean;
}

export interface MarkCompleteResult {
  table: string;
  date: string;
  previous_date_max: string | null;
  dataset_catalog_updated: boolean;
  build_info_keys_updated: string[];
  build_info_keys_unchanged: string[];
}

async function ensureMetadataTablesInTx(conn: SchemaConn, tables: Set<string>, created: string[]): Promise<void> {
  if (!tables.has("dataset_catalog")) {
    await conn.run(DDL_DATASET_CATALOG);
    created.push("dataset_catalog");
  }
  if (!tables.has("build_info")) {
    await conn.run(DDL_BUILD_INFO);
    created.push("build_info");
  }
}

async function readCatalogDateMax(conn: SchemaConn, table: string): Promise<{ exists: boolean; value: string | null }> {
  const rows = await conn.query(
    `SELECT date_max FROM dataset_catalog WHERE table_name = ${sqlLit(table)} LIMIT 1`,
  );
  if (!rows.length) return { exists: false, value: null };
  const v = rows[0]?.date_max;
  return { exists: true, value: v === null || v === undefined ? null : String(v) };
}

async function readBuildInfoValue(conn: SchemaConn, key: string): Promise<string | null> {
  const rows = await conn.query(`SELECT value FROM build_info WHERE key = ${sqlLit(key)} LIMIT 1`);
  if (!rows.length) return null;
  const v = rows[0]?.value;
  return v === null || v === undefined ? null : String(v);
}

async function upsertBuildInfo(conn: SchemaConn, key: string, value: string): Promise<void> {
  const rows = await conn.query(`SELECT key FROM build_info WHERE key = ${sqlLit(key)} LIMIT 1`);
  if (rows.length) {
    await conn.run(`UPDATE build_info SET value = ${sqlLit(value)} WHERE key = ${sqlLit(key)}`);
  } else {
    await conn.run(`INSERT INTO build_info (key, value) VALUES (${sqlLit(key)}, ${sqlLit(value)})`);
  }
}

async function advanceBuildInfoDate(
  conn: SchemaConn,
  key: string,
  dateIso: string,
): Promise<{ updated: boolean; previous: string | null }> {
  const prevRaw = await readBuildInfoValue(conn, key);
  const prevIso = normalizeIsoDate(prevRaw);
  if (prevIso && prevIso >= dateIso) return { updated: false, previous: prevRaw };
  await upsertBuildInfo(conn, key, dateIso);
  return { updated: true, previous: prevRaw };
}

/**
 * 标记某张表在 date 日已完成(含零行日期:零跌停日/无龙虎榜日/空池日)。
 *
 * 写入:
 * - dataset_catalog.date_max(该表行不存在时补一行目录;值只增不减,ISO 日期)
 * - build_info:
 *     <table>_date_max = date                    (被 history_coverage.ts::metadataTablesMatching 识别)
 *     complete_until_<table> = date              (同上)
 *     <table>_complete_at = meta.updatedAt|now   (审计,不参与覆盖匹配)
 *     <table>_complete_batch_id / _source        (若提供;不参与覆盖匹配)
 *
 * 绝不写无表名全局键或 backfill_* 批次键。调用方须已停服务/持有维护锁/完成备份。
 * `dbOrConn` 可为 DB 文件路径(自行开关写连接)或已打开的 SchemaConn(兼容外部事务;
 * 外层事务请传 meta.manageTransaction=false)。
 */
export async function markTableComplete(
  dbOrConn: string | SchemaConn,
  table: string,
  date: string,
  meta: MarkCompleteMeta = {},
): Promise<MarkCompleteResult> {
  if (!TABLE_NAME_RE.test(table)) throw new Error(`非法表名: ${table}`);
  const dateIso = normalizeIsoDate(date);
  if (!dateIso) throw new Error(`日期不合法(需 YYYY-MM-DD 或 YYYYMMDD): ${date}`);
  const manageTransaction = meta.manageTransaction !== false;

  const run = async (conn: SchemaConn): Promise<MarkCompleteResult> => {
    const tables = await listMainTables(conn);
    if (!tables.has(table)) {
      throw new Error(`表 ${table} 不存在,拒绝写入完成水位`);
    }
    const exec = async (): Promise<MarkCompleteResult> => {
      const created: string[] = [];
      await ensureMetadataTablesInTx(conn, tables, created);
      const prev = await readCatalogDateMax(conn, table);
      const prevIso = normalizeIsoDate(prev.value);
      const keyNames = [`${table}_date_max`, `complete_until_${table}`];
      let prevWatermark = prevIso;
      for (const key of keyNames) {
        const v = await readBuildInfoValue(conn, key);
        prevWatermark = maxIsoDate(prevWatermark, normalizeIsoDate(v));
      }
      const nextIso = maxIsoDate(prevWatermark, dateIso) ?? dateIso;
      let catalogUpdated = false;
      if (!prev.exists) {
        const spec = TABLE_SPECS.find((s) => s.name === table);
        const rowsCount = await countRows(conn, table);
        if (spec) {
          await conn.run(catalogInsertSql(catalogInsertParams(spec, rowsCount, nextIso)));
        } else {
          await conn.run(catalogInsertSql([
            "maintenance",
            table,
            "由 markTableComplete 自动登记的表",
            meta.source ?? null,
            rowsCount,
            null,
            nextIso,
            null,
            null,
            null,
            `由 markTableComplete 写入表级完成水位;${meta.note ?? ""}`.replace(/;$/g, ""),
          ]));
        }
        catalogUpdated = true;
      } else if (!prevIso || nextIso > prevIso) {
        // 目录 date_max 与该表 build_info 水位对齐,只增不减
        await conn.run(`UPDATE dataset_catalog SET date_max = ${sqlLit(nextIso)} WHERE table_name = ${sqlLit(table)}`);
        catalogUpdated = true;
      }

      const updatedKeys: string[] = [];
      const unchangedKeys: string[] = [];
      for (const key of keyNames) {
        const r = await advanceBuildInfoDate(conn, key, dateIso);
        if (r.updated) updatedKeys.push(key);
        else unchangedKeys.push(key);
      }
      // 回填更早日期不覆盖已有完成审计(batch/at);同日重跑或推进水位时才写审计键。
      if (dateIso >= (prevWatermark ?? "")) {
        const updatedAt = meta.updatedAt?.trim() || new Date().toISOString();
        await upsertBuildInfo(conn, `${table}_complete_at`, updatedAt);
        updatedKeys.push(`${table}_complete_at`);
        if (meta.batchId) {
          await upsertBuildInfo(conn, `${table}_complete_batch_id`, meta.batchId);
          updatedKeys.push(`${table}_complete_batch_id`);
        }
        if (meta.source) {
          await upsertBuildInfo(conn, `${table}_complete_source`, meta.source);
          updatedKeys.push(`${table}_complete_source`);
        }
      }
      return {
        table,
        date: dateIso,
        previous_date_max: prev.exists ? prev.value : null,
        dataset_catalog_updated: catalogUpdated,
        build_info_keys_updated: updatedKeys,
        build_info_keys_unchanged: unchangedKeys,
      };
    };

    if (manageTransaction) return runInTransaction(conn, exec);
    return exec();
  };

  if (typeof dbOrConn === "string") {
    const handle = await openSchemaDb(dbOrConn);
    try {
      return await run(handle.conn);
    } finally {
      handle.close();
    }
  }
  return run(dbOrConn);
}
