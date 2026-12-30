#!/usr/bin/env node
/**
 * 回补 2024-01-01 以来的集合竞价与 2026-08-07 之后的分钟数据（一次性工具，可重复运行）。
 *
 * 数据源（均放在 <astock.db 目录>/import/ 下，由外部下载脚本准备）：
 *  1) tdx_auction/call_auction_YYYY-MM.csv.gz —— 开盘集合竞价 09:25 快照（价格/成交量/成交额），
 *     覆盖 2024-01-02..2026-12-10。用于补齐并**纠正** auction/daily 的 open_auction_* 字段
 *     （旧的 1 分钟 09:30 柱在首分钟同价时会混入连续竞价，本地 flags 可能为空但并非真实竞价量）。
 *  2) cryushio_1m/bars_1m_2026-MM.parquet —— 全市场 1 分钟线（2026-08..2026-12-28），
 *     09:30 柱=开盘集合竞价（腾讯区间已验证；Level-2 区间混入首分钟连续竞价，故不用于开盘竞价），
 *     15:00 柱=收盘集合竞价（已验证与本地/同花顺收盘竞价一致）。
 *     用于回补 2026-08-07..2026-12-28 的收盘竞价、2026-12-11..2026-12-28 的开盘竞价，
 *     以及缺失的 1 分钟 / 5 分钟 Parquet（按本地既有 schema 与 5m 聚合口径，过滤为沪深 A 股）。
 *
 * 用法：
 *   node scripts/astock/backfill_auction_minute.ts --db <astock.db> [--dry-run] [--write]
 *        [--import-dir <dir>] [--minute-dir <dir>] [--report <json>] [--skip-minutes] [--no-backup]
 * 默认 dry-run（只读数据库、只写报告 JSON）。只有显式 --write 才写库/写 Parquet。
 * 写模式：先备份数据库到 <db>.bak-YYYYMMDD-HHMMSS（--no-backup 可关），获取 <db>.maintenance.lock，
 * 物化 patch 表后在 main schema 一次重写 auction_new/daily_new 并在事务内切换表（避免反复 UPDATE 全表导致 OOM/超时），
 * 原子写入新的分钟 Parquet part 文件；调用 --write 前请先停止服务。--minutes-only 只读数据库、可在服务运行时执行。
 */
import fs from "node:fs";
import path from "node:path";

import { openSchemaDb, type SchemaConn } from "./astock_schema.ts";
import { acquireMaintenanceLock, LockHeldError } from "./maintenance_lock.ts";

interface Args {
  db: string;
  importDir: string;
  minuteDir: string;
  report: string;
  write: boolean;
  skipMinutes: boolean;
  minutesOnly: boolean;
  noBackup: boolean;
}

function usage(): string {
  return [
    "用法: node scripts/astock/backfill_auction_minute.ts --db <astock.db> [选项]",
    "  --dry-run         只读验证（默认）",
    "  --write           写入数据库与分钟 Parquet（需先停服务；会自动备份并获取维护锁）",
    "  --import-dir DIR  下载数据目录（默认 <db目录>/import）",
    "  --minute-dir DIR  分钟 Parquet 目录（默认 <db目录>/minute）",
    "  --report FILE     报告 JSON（默认 <import-dir>/backfill_auction_minute_report.json）",
    "  --skip-minutes    只回补竞价，不写分钟 Parquet",
    "  --minutes-only    只生成缺失的分钟 Parquet（只读数据库、不写库、不取维护锁，可在服务运行时执行）",
    "  --no-backup       写模式不自动备份（不建议）",
  ].join("\n");
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const db = get("--db");
  if (!db || db.startsWith("--")) throw new Error(`缺少 --db\n${usage()}`);
  if (argv.includes("--help") || argv.includes("-h")) throw new Error(usage());
  const absDb = path.resolve(db);
  const importDir = path.resolve(get("--import-dir") ?? path.join(path.dirname(absDb), "import"));
  const minuteDir = path.resolve(get("--minute-dir") ?? path.join(path.dirname(absDb), "minute"));
  const report = path.resolve(get("--report") ?? path.join(importDir, "backfill_auction_minute_report.json"));
  const minutesOnly = argv.includes("--minutes-only");
  const write = argv.includes("--write") || minutesOnly;
  if (write && argv.includes("--dry-run")) throw new Error("--write/--minutes-only 与 --dry-run 不能同时给");
  return {
    db: absDb,
    importDir,
    minuteDir,
    report,
    write,
    skipMinutes: argv.includes("--skip-minutes"),
    minutesOnly,
    noBackup: argv.includes("--no-backup"),
  };
}

const sqlLit = (v: string): string => `'${v.replaceAll("'", "''")}'`;
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const pct = (a: number, b: number): number | null => (b > 0 ? Number(((a / b) * 100).toFixed(2)) : null);

const OPEN_FLAG_TOKENS = ["open_auction_mixed_with_continuous", "open_price_mismatch", "no_open_auction_trade"];
const CLOSE_FLAG_TOKENS = ["source_gap", "no_1500_bar", "no_close_auction_trade"];
const CLOSE_PARTIAL_FLAG_TOKENS = ["no_1500_bar", "no_close_auction_trade"];
const BOTH_FLAG_TOKENS = [...new Set([...OPEN_FLAG_TOKENS, ...CLOSE_FLAG_TOKENS])];

const MISSING_OPEN = '{"open_auction_price":null,"open_auction_volume":null,"open_auction_amount":null}';
const MISSING_CLOSE = '{"close_auction_price":null,"close_auction_volume":null,"close_auction_amount":null}';
const MISSING_RATIO = '{"auction_volume_ratio":null,"auction_amount_ratio":null}';
const MISSING_OPEN_RATIO = '{"open_auction_price":null,"open_auction_volume":null,"open_auction_amount":null,"auction_volume_ratio":null,"auction_amount_ratio":null}';
const MISSING_CLOSE_RATIO = '{"close_auction_price":null,"close_auction_volume":null,"close_auction_amount":null,"auction_volume_ratio":null,"auction_amount_ratio":null}';
const MISSING_ALL = '{"open_auction_price":null,"open_auction_volume":null,"open_auction_amount":null,"close_auction_price":null,"close_auction_volume":null,"close_auction_amount":null,"auction_volume_ratio":null,"auction_amount_ratio":null}';

function flagFilter(flagsExpr: string, tokens: string[]): string {
  const list = tokens.map(sqlLit).join(", ");
  return `array_to_string(list_filter(string_split(COALESCE(${flagsExpr}, ''), ';'), lambda x: length(trim(x)) > 0 AND trim(x) NOT IN (${list})), ';')`;
}

function cleanedFlags(flagsExpr: string, openChanged: string, closeChanged: string, openVolumeExpr: string): string {
  return `CASE
    WHEN (${openChanged}) AND (${closeChanged}) THEN ${flagFilter(flagsExpr, BOTH_FLAG_TOKENS)}
    WHEN (${openChanged}) THEN ${flagFilter(flagsExpr, OPEN_FLAG_TOKENS)}
    WHEN (${closeChanged}) AND ${openVolumeExpr} IS NOT NULL THEN ${flagFilter(flagsExpr, CLOSE_FLAG_TOKENS)}
    WHEN (${closeChanged}) THEN ${flagFilter(flagsExpr, CLOSE_PARTIAL_FLAG_TOKENS)}
    ELSE ${flagsExpr}
  END`;
}

function cleanedMissing(baseExpr: string, openChanged: string, closeChanged: string, hasCloseExpr: string): string {
  return `CASE
    WHEN NOT ((${openChanged}) OR (${closeChanged})) THEN ${baseExpr}
    WHEN ${baseExpr} IS NULL OR trim(${baseExpr}) IN ('', '{}') OR try_cast(${baseExpr} AS JSON) IS NULL THEN ${baseExpr}
    ELSE CAST(json_merge_patch(try_cast(${baseExpr} AS JSON),
      CASE
        WHEN (${openChanged}) AND (${closeChanged}) THEN ${sqlLit(MISSING_ALL)}::JSON
        WHEN (${openChanged}) THEN CASE WHEN ${hasCloseExpr} THEN ${sqlLit(MISSING_OPEN_RATIO)}::JSON ELSE ${sqlLit(MISSING_OPEN)}::JSON END
        WHEN (${closeChanged}) THEN ${sqlLit(MISSING_CLOSE_RATIO)}::JSON
        ELSE '{}'::JSON
      END) AS VARCHAR)
  END`;
}

function derivedExpr(baseExpr: string): string {
  return `CASE
    WHEN has_t AND close_changed THEN 'open:tdx_auction 09:25; close:cryushio_1m 15:00'
    WHEN has_t THEN CASE WHEN new_close_volume IS NOT NULL THEN 'open:tdx_auction 09:25; close:min1.1500' ELSE 'open:tdx_auction 09:25' END
    WHEN has_o AND has_c THEN 'open:cryushio_1m 09:30; close:cryushio_1m 15:00'
    WHEN has_o THEN 'open:cryushio_1m 09:30'
    WHEN has_c THEN 'close:cryushio_1m 15:00'
    ELSE ${baseExpr}
  END`;
}

interface Report {
  generated_at: string;
  mode: "dry-run" | "write";
  db: string;
  import_dir: string;
  minute_dir: string;
  backup: string | null;
  batch_id: string;
  tdx_auction: Record<string, unknown>;
  cryushio_validation: Record<string, unknown>;
  auction_updates: Record<string, unknown>;
  minutes: Record<string, unknown>;
  verification: Record<string, unknown>;
  remaining_gaps: string[];
  metadata?: Record<string, unknown>;
  errors: string[];
}

async function run(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const now = new Date();
  const nowIso = now.toISOString();
  const stamp = nowIso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-").slice(0, 15);
  const batchId = `backfill-auction-minute-${stamp}`;
  const dbWrite = args.write && !args.minutesOnly;
  const report: Report = {
    generated_at: nowIso, mode: args.minutesOnly ? "minutes-only" : args.write ? "write" : "dry-run", db: args.db,
    import_dir: args.importDir, minute_dir: args.minuteDir, backup: null, batch_id: batchId,
    tdx_auction: {}, cryushio_validation: {}, auction_updates: {}, minutes: {}, verification: {},
    remaining_gaps: [], errors: [],
  };
  let lock: ReturnType<typeof acquireMaintenanceLock> | null = null;
  let db: Awaited<ReturnType<typeof openSchemaDb>> | null = null;
  let heartbeat: NodeJS.Timeout | null = null;

  const saveReport = (): void => {
    try {
      fs.mkdirSync(path.dirname(args.report), { recursive: true });
      fs.writeFileSync(args.report, JSON.stringify(report, null, 2));
    } catch (e) {
      console.error(`写报告失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  try {
    const tmpDir = path.join(path.dirname(args.db), "tmp_backfill");
    fs.mkdirSync(tmpDir, { recursive: true });

    if (dbWrite) {
      if (!args.noBackup) {
        const base = `${args.db}.bak-${stamp.replace(/Z$/, "")}`;
        let backup = base;
        for (let i = 1; fs.existsSync(backup); i++) backup = `${base}-${i}`;
        fs.copyFileSync(args.db, backup);
        try { fs.chmodSync(backup, 0o600); } catch { /* ignore */ }
        report.backup = backup;
      }
      lock = acquireMaintenanceLock(args.db, { purpose: "backfill auction+minute (2024-01-01..2026-12-28)", ttlMinutes: 180 });
      heartbeat = setInterval(() => { try { lock?.renew(); } catch { /* ignore */ } }, 20 * 60 * 1000);
      heartbeat.unref?.();
    }

    db = await openSchemaDb(args.db, { readOnly: !dbWrite });
    const c = db.conn;
    const q = async (sql: string): Promise<Record<string, unknown>[]> => c.query(sql);
    const one = async (sql: string): Promise<Record<string, unknown>> => (await q(sql))[0] ?? {};
    const runSql = async (sql: string): Promise<void> => {
      if (!args.write) throw new Error("dry-run 禁止写 SQL");
      await c.run(sql);
    };
    try { await c.run(`SET temp_directory = '${tmpDir.replaceAll("'", "''")}'`); } catch { /* ignore */ }
    await c.run("SET preserve_insertion_order = false").catch(() => { /* ignore */ });
    await c.run("SET memory_limit = '1200MB'").catch(() => { /* ignore */ });
    await c.run("SET threads = 2").catch(() => { /* ignore */ });

    // ------------------------------------------------------------------ 1. tdx-auction
    const tdxDir = path.join(args.importDir, "tdx_auction");
    const tdxFiles = fs.existsSync(tdxDir)
      ? fs.readdirSync(tdxDir).filter((f) => /^call_auction_\d{4}-\d{2}\.csv\.gz$/.test(f)).sort().map((f) => path.join(tdxDir, f))
      : [];
    report.tdx_auction.files = tdxFiles.length;
    if (!tdxFiles.length) throw new Error(`没有找到 tdx_auction 月文件: ${tdxDir}`);
    const tdxList = tdxFiles.map(sqlLit).join(",");
    await c.run(`
      CREATE OR REPLACE TEMP VIEW tdx_raw AS
      SELECT
        lpad(split_part(code, '.', 1), 6, '0') AS code,
        upper(split_part(code, '.', 2)) AS suffix,
        CAST(time AS TIMESTAMP) AS ts,
        CAST(time AS DATE) AS trade_date,
        CAST(current AS DOUBLE) AS open_price,
        CAST(volume AS DOUBLE) AS open_volume,
        CAST(money AS DOUBLE) AS open_amount
      FROM read_csv([${tdxList}], header=true,
        columns={'code':'VARCHAR','time':'VARCHAR','current':'DOUBLE','volume':'DOUBLE','money':'DOUBLE','a1_v':'DOUBLE','b1_v':'DOUBLE'})
    `);
    await c.run(`
      CREATE OR REPLACE TEMP VIEW tdx AS
      SELECT * FROM tdx_raw
      WHERE suffix IN ('XSHG', 'XSHE')
        AND trade_date BETWEEN DATE '2024-01-02' AND DATE '2026-12-10'
        AND open_price IS NOT NULL AND open_volume IS NOT NULL AND open_amount IS NOT NULL
    `);
    // 物化一次 tdx 视图（36 个 gzip CSV），后续验证/写入复用，避免每次 JOIN 重读 CSV
    await c.run("CREATE OR REPLACE TEMP TABLE tdx_clean AS SELECT code, trade_date, open_price, open_volume, open_amount FROM tdx");
    await c.run("CREATE OR REPLACE TEMP VIEW tdx AS SELECT code, trade_date, open_price, open_volume, open_amount FROM tdx_clean");
    const tdxStats = await one(`
      SELECT count(*) AS rows, count(DISTINCT code) AS codes,
             strftime(min(trade_date), '%Y-%m-%d') AS min_date, strftime(max(trade_date), '%Y-%m-%d') AS max_date,
             count(*) - count(DISTINCT code || '|' || trade_date) AS dups,
             count(*) FILTER (WHERE open_price <= 0 OR open_volume < 0 OR open_amount < 0) AS bad_values
      FROM tdx
    `);
    const tdxJoin = await one(`
      SELECT count(*) AS matched,
             count(*) FILTER (WHERE a.open_auction_amount IS NULL) AS missing_open,
             count(*) FILTER (WHERE a.open_auction_amount IS NOT NULL) AS existing_open,
             count(*) FILTER (WHERE a.open_auction_amount IS NOT NULL
               AND (abs(a.open_auction_amount - t.open_amount) > greatest(1, abs(t.open_amount) * 0.001)
                 OR abs(a.open_auction_volume - t.open_volume) > 0.5
                 OR abs(a.open_auction_price - t.open_price) > 0.005)) AS conflict_existing,
             count(*) FILTER (WHERE a.open_auction_amount IS NOT NULL
               AND NOT (abs(a.open_auction_amount - t.open_amount) > greatest(1, abs(t.open_amount) * 0.001)
                 OR abs(a.open_auction_volume - t.open_volume) > 0.5
                 OR abs(a.open_auction_price - t.open_price) > 0.005)) AS same_existing
      FROM tdx t JOIN auction a ON a.code = t.code AND a.trade_date = t.trade_date
    `);
    const tdxUnmatched = await one(`
      SELECT count(*) AS unmatched_rows FROM tdx t
      LEFT JOIN auction a ON a.code = t.code AND a.trade_date = t.trade_date WHERE a.code IS NULL
    `);
    report.tdx_auction = {
      ...report.tdx_auction,
      rows: num(tdxStats.rows), codes: num(tdxStats.codes),
      min_date: tdxStats.min_date ?? null, max_date: tdxStats.max_date ?? null,
      duplicates: num(tdxStats.dups), bad_values: num(tdxStats.bad_values),
      matched: num(tdxJoin.matched), missing_open: num(tdxJoin.missing_open),
      existing_open: num(tdxJoin.existing_open), conflict_existing: num(tdxJoin.conflict_existing),
      same_existing: num(tdxJoin.same_existing), unmatched_rows: num(tdxUnmatched.unmatched_rows),
      rule: "tdx-auction 覆盖 2024-01-02..2026-12-10 全部匹配行的 open_auction_price/volume/amount（含纠正旧混合值）",
    };

    // ------------------------------------------------------------------ 2. CryUshio 2026 1m
    const cryDir = path.join(args.importDir, "cryushio_1m");
    const cryFiles = [8, 9, 10, 11, 12].map((m) => path.join(cryDir, `bars_1m_2026_${String(m).padStart(2, "0")}.parquet`));
    const missingCry = cryFiles.filter((f) => !fs.existsSync(f));
    if (missingCry.length) throw new Error(`缺少 CryUshio 1m 文件: ${missingCry.join(", ")}`);
    const cryList = cryFiles.map(sqlLit).join(",");
    await c.run(`
      CREATE OR REPLACE TEMP TABLE cry_auction_bars AS
      SELECT stock_code AS code, exchange, CAST(datetime AS DATE) AS trade_date, datetime AS ts,
             strftime(datetime, '%H:%M') AS hm,
             CAST(open AS DOUBLE) AS open, CAST(high AS DOUBLE) AS high, CAST(low AS DOUBLE) AS low,
             CAST(close AS DOUBLE) AS close,
             -- 腾讯 1 分钟区间 2026-11-04..2026-12-27 科创板（68 开头）成交量/额在 CryUshio 中被误乘 100（2026-12-28 已修正）
             CASE WHEN exchange = 'SH' AND substr(stock_code, 1, 2) = '68'
                       AND CAST(datetime AS DATE) BETWEEN DATE '2026-11-04' AND DATE '2026-12-27'
                  THEN CAST(volume AS DOUBLE) / 100.0 ELSE CAST(volume AS DOUBLE) END AS volume,
             CASE WHEN exchange = 'SH' AND substr(stock_code, 1, 2) = '68'
                       AND CAST(datetime AS DATE) BETWEEN DATE '2026-11-04' AND DATE '2026-12-27'
                  THEN CAST(amount AS DOUBLE) / 100.0 ELSE CAST(amount AS DOUBLE) END AS amount
      FROM read_parquet([${cryList}], union_by_name=true)
      WHERE exchange IN ('SH', 'SZ')
        AND (strftime(datetime, '%H:%M') = '09:30' OR strftime(datetime, '%H:%M') = '15:00')
    `);

    // 2.1 08-06 重叠验证（对比本地 auction）
    const verify0806 = await q(`
      SELECT c.hm,
        count(*) AS n,
        count(*) FILTER (WHERE abs(c.close - a.open_auction_price) <= 0.005) AS open_price_ok
      FROM cry_auction_bars c JOIN auction a ON a.code = c.code AND a.trade_date = c.trade_date
      WHERE c.trade_date = DATE '2026-08-06' AND c.hm = '09:30' AND a.open_auction_amount IS NOT NULL
      GROUP BY c.hm
    `);
    const verify0806close = await one(`
      SELECT count(*) AS n,
        count(*) FILTER (WHERE abs(c.close - a.close_auction_price) <= 0.005) AS price_ok,
        count(*) FILTER (WHERE abs(c.volume - a.close_auction_volume) <= 1) AS vol_ok,
        count(*) FILTER (WHERE abs(c.amount - a.close_auction_amount) <= greatest(1, abs(a.close_auction_amount) * 0.001)) AS amt_ok
      FROM cry_auction_bars c JOIN auction a ON a.code = c.code AND a.trade_date = c.trade_date
      WHERE c.trade_date = DATE '2026-08-06' AND c.hm = '15:00' AND a.close_auction_amount IS NOT NULL
    `);
    const verify0806open = await one(`
      SELECT count(*) AS n,
        count(*) FILTER (WHERE abs(c.close - a.open_auction_price) <= 0.005) AS price_ok,
        count(*) FILTER (WHERE abs(c.volume - a.open_auction_volume) <= 1) AS vol_ok,
        count(*) FILTER (WHERE abs(c.amount - a.open_auction_amount) <= greatest(1, abs(a.open_auction_amount) * 0.001)) AS amt_ok
      FROM cry_auction_bars c JOIN auction a ON a.code = c.code AND a.trade_date = c.trade_date
      WHERE c.trade_date = DATE '2026-08-06' AND c.hm = '09:30' AND a.open_auction_amount IS NOT NULL
    `);
    const verifyOpenPeriods = await q(`
      SELECT CASE WHEN c.trade_date <= DATE '2026-11-03' THEN 'level2_20260810_20261103' ELSE 'tencent_20261104_20261210' END AS period,
        count(*) AS n,
        count(*) FILTER (WHERE abs(c.close - t.open_price) <= 0.005) AS price_ok,
        count(*) FILTER (WHERE abs(c.volume - t.open_volume) <= 1) AS vol_ok,
        count(*) FILTER (WHERE abs(c.amount - t.open_amount) <= greatest(1, abs(t.open_amount) * 0.001)) AS amt_ok,
        avg(abs(c.amount - t.open_amount) / NULLIF(t.open_amount, 0)) AS avg_rel_amt
      FROM cry_auction_bars c JOIN tdx t ON t.code = c.code AND t.trade_date = c.trade_date
      WHERE c.hm = '09:30' AND c.trade_date BETWEEN DATE '2026-08-10' AND DATE '2026-12-10'
      GROUP BY 1 ORDER BY 1
    `);
    const verifyCloseShape = await one(`
      SELECT count(*) AS n,
        count(*) FILTER (WHERE abs(high - low) <= 0.005) AS single_price,
        count(*) FILTER (WHERE abs(close - high) <= 0.005) AS close_eq_high
      FROM cry_auction_bars WHERE hm = '15:00' AND trade_date BETWEEN DATE '2026-08-07' AND DATE '2026-12-28'
    `);
    const periodRows = Object.fromEntries(verifyOpenPeriods.map((r) => [String(r.period), r]));
    const tencent = periodRows.tencent_20261104_20261210 ?? {};
    const tencentN = num(tencent.n);
    const openCryOk = tencentN > 0
      && num(tencent.price_ok) / tencentN >= 0.99
      && num(tencent.vol_ok) / tencentN >= 0.99
      && num(tencent.amt_ok) / tencentN >= 0.99;
    report.cryushio_validation = {
      overlap_20260806_open: verify0806open, overlap_20260806_close: verify0806close,
      open_vs_tdx_by_period: verifyOpenPeriods, close_1500_shape: verifyCloseShape,
      open_20261211_use_cryushio: openCryOk,
      open_20261211_rule: "仅当腾讯区间 2026-11-04..12-10 的 09:30 柱与 tdx 开盘竞价价格/量/额均 >=99% 匹配时，才用于 2026-12-11..12-28；Level-2 区间 09:30 柱混入连续竞价，不用于开盘竞价",
    };

    // 2.2 写入：一次重写 auction / daily，避免反复 UPDATE 全表导致 OOM/超时
    if (dbWrite) {
      const writeStart = Date.now();
      console.error("[write] 准备 patch 表 ...");
      await runSql(`
        CREATE OR REPLACE TEMP TABLE cry_close AS
        SELECT code, trade_date, close AS c_price, volume AS c_volume, amount AS c_amount
        FROM cry_auction_bars
        WHERE hm = '15:00' AND trade_date BETWEEN DATE '2026-08-07' AND DATE '2026-12-28'
        QUALIFY row_number() OVER (PARTITION BY code, trade_date ORDER BY ts) = 1
      `);
      if (openCryOk) {
        await runSql(`
          CREATE OR REPLACE TEMP TABLE cry_open AS
          SELECT code, trade_date, close AS o_price, volume AS o_volume, amount AS o_amount
          FROM cry_auction_bars
          WHERE hm = '09:30' AND trade_date BETWEEN DATE '2026-12-11' AND DATE '2026-12-28'
          QUALIFY row_number() OVER (PARTITION BY code, trade_date ORDER BY ts) = 1
        `);
      } else {
        await runSql("CREATE OR REPLACE TEMP TABLE cry_open (code VARCHAR, trade_date DATE, o_price DOUBLE, o_volume DOUBLE, o_amount DOUBLE)");
      }
      await runSql(`
        CREATE OR REPLACE TEMP TABLE daily_va AS
        SELECT code, trade_date, volume, amount FROM daily WHERE trade_date >= DATE '2024-01-01'
      `);

      const patchCounts = await one(`
        SELECT
          count(*) FILTER (WHERE t.code IS NOT NULL) AS tdx_update,
          count(*) FILTER (WHERE o.code IS NOT NULL AND a.open_auction_amount IS NULL) AS cry_open_update,
          count(*) FILTER (WHERE c.code IS NOT NULL AND a.close_auction_amount IS NULL) AS cry_close_update,
          count(*) FILTER (WHERE t.code IS NOT NULL
            OR (o.code IS NOT NULL AND a.open_auction_amount IS NULL)
            OR (c.code IS NOT NULL AND a.close_auction_amount IS NULL)) AS total_update
        FROM auction a
        LEFT JOIN tdx_clean t ON t.code = a.code AND t.trade_date = a.trade_date
        LEFT JOIN cry_open o ON o.code = a.code AND o.trade_date = a.trade_date
        LEFT JOIN cry_close c ON c.code = a.code AND c.trade_date = a.trade_date
      `);
      const tdxN = num(patchCounts.tdx_update);
      const openN = num(patchCounts.cry_open_update);
      const closeN = num(patchCounts.cry_close_update);
      const totalN = num(patchCounts.total_update);
      console.error(`[write] patch counts tdx=${tdxN} cry_open=${openN} cry_close=${closeN} total=${totalN}，重写 auction ...`);

      await runSql(`
        CREATE OR REPLACE TABLE main.auction_new AS
        WITH joined AS (
          SELECT
            a.code, a.market, a.trade_date,
            t.code IS NOT NULL AS has_t,
            (o.code IS NOT NULL AND a.open_auction_amount IS NULL) AS has_o,
            (c.code IS NOT NULL AND a.close_auction_amount IS NULL) AS has_c,
            COALESCE(t.open_price, CASE WHEN o.code IS NOT NULL AND a.open_auction_amount IS NULL THEN o.o_price END, a.open_auction_price) AS new_open_price,
            COALESCE(t.open_volume, CASE WHEN o.code IS NOT NULL AND a.open_auction_amount IS NULL THEN o.o_volume END, a.open_auction_volume) AS new_open_volume,
            COALESCE(t.open_amount, CASE WHEN o.code IS NOT NULL AND a.open_auction_amount IS NULL THEN o.o_amount END, a.open_auction_amount) AS new_open_amount,
            CASE WHEN c.code IS NOT NULL AND a.close_auction_amount IS NULL THEN c.c_price ELSE a.close_auction_price END AS new_close_price,
            CASE WHEN c.code IS NOT NULL AND a.close_auction_amount IS NULL THEN c.c_volume ELSE a.close_auction_volume END AS new_close_volume,
            CASE WHEN c.code IS NOT NULL AND a.close_auction_amount IS NULL THEN c.c_amount ELSE a.close_auction_amount END AS new_close_amount,
            a.auction_volume_ratio AS old_volume_ratio,
            a.auction_amount_ratio AS old_amount_ratio,
            a.source_id AS old_source_id,
            a.derived_from AS old_derived_from,
            a.rule_version AS old_rule_version,
            a.flags AS old_flags,
            a.batch_id AS old_batch_id,
            a.fetched_at AS old_fetched_at,
            a.missing_reason AS old_missing_reason,
            da.volume AS daily_volume,
            da.amount AS daily_amount
          FROM auction a
          LEFT JOIN tdx_clean t ON t.code = a.code AND t.trade_date = a.trade_date
          LEFT JOIN cry_open o ON o.code = a.code AND o.trade_date = a.trade_date
          LEFT JOIN cry_close c ON c.code = a.code AND c.trade_date = a.trade_date
          LEFT JOIN daily_va da ON da.code = a.code AND da.trade_date = a.trade_date
        ), calc AS (
          SELECT *,
            (has_t OR has_o) AS open_changed,
            has_c AS close_changed,
            (has_t OR has_o OR has_c) AS any_changed,
            CASE WHEN (has_t OR has_o OR has_c) THEN
              CASE WHEN new_open_volume IS NOT NULL AND new_close_volume IS NOT NULL AND daily_volume > 0
                THEN (new_open_volume + new_close_volume) / daily_volume * 100.0 ELSE NULL END
              ELSE old_volume_ratio END AS new_volume_ratio,
            CASE WHEN (has_t OR has_o OR has_c) THEN
              CASE WHEN new_open_amount IS NOT NULL AND new_close_amount IS NOT NULL AND daily_amount > 0
                THEN (new_open_amount + new_close_amount) / daily_amount * 100.0 ELSE NULL END
              ELSE old_amount_ratio END AS new_amount_ratio
          FROM joined
        )
        SELECT
          code, market, trade_date,
          new_open_price AS open_auction_price,
          new_open_volume AS open_auction_volume,
          new_open_amount AS open_auction_amount,
          new_close_price AS close_auction_price,
          new_close_volume AS close_auction_volume,
          new_close_amount AS close_auction_amount,
          new_volume_ratio AS auction_volume_ratio,
          new_amount_ratio AS auction_amount_ratio,
          CASE
            WHEN has_t AND close_changed THEN 'tdx_auction+cryushio_ashare_market_base'
            WHEN has_t THEN CASE WHEN new_close_volume IS NOT NULL THEN 'tdx_auction+hf_neigezhu_1m' ELSE 'tdx_auction' END
            WHEN has_o OR has_c THEN 'cryushio_ashare_market_base'
            ELSE old_source_id
          END AS source_id,
          ${derivedExpr("old_derived_from")} AS derived_from,
          CASE WHEN any_changed THEN 'auction-v3' ELSE old_rule_version END AS rule_version,
          ${cleanedFlags("old_flags", "open_changed", "close_changed", "new_open_volume")} AS flags,
          CASE WHEN any_changed THEN ${sqlLit(batchId)} ELSE old_batch_id END AS batch_id,
          CASE WHEN any_changed THEN ${sqlLit(nowIso)} ELSE old_fetched_at END AS fetched_at,
          ${cleanedMissing("old_missing_reason", "open_changed", "close_changed", "(new_close_volume IS NOT NULL AND new_close_amount IS NOT NULL)")} AS missing_reason
        FROM calc
      `);
      console.error(`[write] auction_new 完成 ${((Date.now() - writeStart) / 1000).toFixed(1)}s，重写 daily ...`);

      const dailyCols = (await q("SELECT column_name FROM duckdb_columns() WHERE table_name = 'daily' ORDER BY column_index")).map((r) => String(r.column_name));
      const dailyFinalCols = dailyCols.map((col) => {
        switch (col) {
          case "open_auction_price": return "new_open_price AS open_auction_price";
          case "open_auction_volume": return "new_open_volume AS open_auction_volume";
          case "open_auction_amount": return "new_open_amount AS open_auction_amount";
          case "close_auction_price": return "new_close_price AS close_auction_price";
          case "close_auction_volume": return "new_close_volume AS close_auction_volume";
          case "close_auction_amount": return "new_close_amount AS close_auction_amount";
          case "auction_volume_ratio": return "new_volume_ratio AS auction_volume_ratio";
          case "auction_amount_ratio": return "new_amount_ratio AS auction_amount_ratio";
          case "auction_derived_from": return "new_derived AS auction_derived_from";
          case "auction_flags": return `${cleanedFlags("old_auction_flags", "open_changed", "close_changed", "new_open_volume")} AS auction_flags`;
          case "missing_reason": return `${cleanedMissing("old_missing_reason", "open_changed", "close_changed", "(new_close_volume IS NOT NULL AND new_close_amount IS NOT NULL)")} AS missing_reason`;
          default: return `"${col.replaceAll('"', '""')}"`;
        }
      }).join(",\n          ");

      await runSql(`
        CREATE OR REPLACE TABLE main.daily_new AS
        WITH joined AS (
          SELECT
            d.*,
            t.code IS NOT NULL AS has_t,
            (o.code IS NOT NULL AND d.open_auction_amount IS NULL) AS has_o,
            (c.code IS NOT NULL AND d.close_auction_amount IS NULL) AS has_c,
            COALESCE(t.open_price, CASE WHEN o.code IS NOT NULL AND d.open_auction_amount IS NULL THEN o.o_price END, d.open_auction_price) AS new_open_price,
            COALESCE(t.open_volume, CASE WHEN o.code IS NOT NULL AND d.open_auction_amount IS NULL THEN o.o_volume END, d.open_auction_volume) AS new_open_volume,
            COALESCE(t.open_amount, CASE WHEN o.code IS NOT NULL AND d.open_auction_amount IS NULL THEN o.o_amount END, d.open_auction_amount) AS new_open_amount,
            CASE WHEN c.code IS NOT NULL AND d.close_auction_amount IS NULL THEN c.c_price ELSE d.close_auction_price END AS new_close_price,
            CASE WHEN c.code IS NOT NULL AND d.close_auction_amount IS NULL THEN c.c_volume ELSE d.close_auction_volume END AS new_close_volume,
            CASE WHEN c.code IS NOT NULL AND d.close_auction_amount IS NULL THEN c.c_amount ELSE d.close_auction_amount END AS new_close_amount,
            d.auction_volume_ratio AS old_volume_ratio,
            d.auction_amount_ratio AS old_amount_ratio,
            d.auction_derived_from AS old_auction_derived_from,
            d.auction_flags AS old_auction_flags,
            d.missing_reason AS old_missing_reason
          FROM daily d
          LEFT JOIN tdx_clean t ON t.code = d.code AND t.trade_date = d.trade_date
          LEFT JOIN cry_open o ON o.code = d.code AND o.trade_date = d.trade_date
          LEFT JOIN cry_close c ON c.code = d.code AND c.trade_date = d.trade_date
        ), calc AS (
          SELECT *,
            (has_t OR has_o) AS open_changed,
            has_c AS close_changed,
            (has_t OR has_o OR has_c) AS any_changed,
            CASE WHEN (has_t OR has_o OR has_c) THEN
              CASE WHEN new_open_volume IS NOT NULL AND new_close_volume IS NOT NULL AND volume > 0
                THEN (new_open_volume + new_close_volume) / volume * 100.0 ELSE NULL END
              ELSE old_volume_ratio END AS new_volume_ratio,
            CASE WHEN (has_t OR has_o OR has_c) THEN
              CASE WHEN new_open_amount IS NOT NULL AND new_close_amount IS NOT NULL AND amount > 0
                THEN (new_open_amount + new_close_amount) / amount * 100.0 ELSE NULL END
              ELSE old_amount_ratio END AS new_amount_ratio,
            ${derivedExpr("old_auction_derived_from")} AS new_derived
          FROM joined
        )
        SELECT
          ${dailyFinalCols}
        FROM calc
      `);
      console.error(`[write] daily_new 完成 ${((Date.now() - writeStart) / 1000).toFixed(1)}s，切换表 ...`);

      await runSql("BEGIN TRANSACTION");
      try {
        await runSql("DROP TABLE main.auction");
        await runSql("ALTER TABLE main.auction_new RENAME TO auction");
        await runSql("DROP TABLE main.daily");
        await runSql("ALTER TABLE main.daily_new RENAME TO daily");
        await runSql("COMMIT");
      } catch (e) {
        await runSql("ROLLBACK").catch(() => { /* ignore */ });
        throw e;
      }
      await runSql("DROP VIEW IF EXISTS tdx").catch(() => { /* ignore */ });
      for (const tbl of ["tdx_clean", "cry_close", "cry_open", "daily_va", "cry_auction_bars"]) {
        await runSql(`DROP TABLE IF EXISTS ${tbl}`).catch(() => { /* ignore */ });
      }
      report.auction_updates = {
        mode: "rewrite-tables",
        tdx: { updated: tdxN, range: "2024-01-02..2026-12-10" },
        cryushio_close: { updated: closeN, range: "2026-08-07..2026-12-28" },
        cryushio_open_1211: openCryOk
          ? { updated: openN, range: "2026-12-11..2026-12-28" }
          : { updated: 0, skipped: "Tencent 09:30 与 tdx 重叠验证未达到 99%，保留 NULL" },
        total_updated: totalN,
        seconds: Number(((Date.now() - writeStart) / 1000).toFixed(1)),
      };
    }

    // ------------------------------------------------------------------ 3. 分钟数据验证与回补
    // 3.1 5m 聚合口径验证（2026-08-06 对比本地 min5）
    const min5Verify = await one(`
      WITH src AS (
        SELECT * FROM read_parquet(${sqlLit(path.join(cryDir, "bars_1m_2026_08.parquet"))})
        WHERE exchange IN ('SH','SZ') AND CAST(datetime AS DATE) = DATE '2026-08-06'
      ), x AS (
        SELECT *, CASE WHEN CAST(strftime(datetime, '%H') AS INT) < 12 THEN 1 ELSE 0 END AS am,
          CASE WHEN CAST(strftime(datetime, '%H') AS INT) < 12
            THEN CAST(floor((epoch(datetime) - epoch(CAST(CAST(datetime AS DATE) AS TIMESTAMP) + INTERVAL 9 HOUR + INTERVAL 30 MINUTE)) / 60) AS BIGINT)
            ELSE CAST(floor((epoch(datetime) - epoch(CAST(CAST(datetime AS DATE) AS TIMESTAMP) + INTERVAL 13 HOUR)) / 60) AS BIGINT)
          END AS off
        FROM src
      ), y AS (
        SELECT *, CAST(CASE WHEN off <= 5 THEN 5 ELSE ceil(off / 5.0) * 5 END AS BIGINT) AS boff FROM x
      ), z AS (
        SELECT stock_code AS code, exchange AS market, CAST(datetime AS DATE) AS trade_date,
          CASE WHEN am = 1 THEN CAST(CAST(datetime AS DATE) AS TIMESTAMP) + INTERVAL 9 HOUR + INTERVAL 30 MINUTE + CAST(boff AS INTEGER) * INTERVAL 1 MINUTE
               ELSE CAST(CAST(datetime AS DATE) AS TIMESTAMP) + INTERVAL 13 HOUR + CAST(boff AS INTEGER) * INTERVAL 1 MINUTE END AS bucket_ts,
          datetime AS ts, open, high, low, close, volume, amount
        FROM y
      ), derived AS (
        SELECT code, market, trade_date, bucket_ts AS timestamp,
          arg_min(open, ts) AS open, max(high) AS high, min(low) AS low, arg_max(close, ts) AS close,
          CAST(sum(volume) AS BIGINT) AS volume, sum(amount) AS amount
        FROM z GROUP BY code, market, trade_date, bucket_ts
      )
      SELECT count(*) AS n,
        count(*) FILTER (WHERE abs(d.close - l.close) <= 0.005) AS close_ok,
        count(*) FILTER (WHERE d.volume = l.volume) AS vol_ok,
        count(*) FILTER (WHERE abs(d.amount - l.amount) <= greatest(1, abs(l.amount) * 0.001)) AS amt_ok
      FROM derived d
      JOIN read_parquet(${sqlLit(path.join(args.minuteDir, "min5", "year=2026", "part-*.parquet"))}) l
        ON l.code = d.code AND l.timestamp = d.timestamp
      WHERE l.trade_date = DATE '2026-08-06'
    `).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
    report.cryushio_validation.min5_aggregate_20260806 = min5Verify;

    const minuteReport: Record<string, unknown> = { skip: args.skipMinutes };
    if (!args.skipMinutes) {
      const monthRanges: Record<number, [string, string, string]> = {
        8: ["2026-08-07", "2026-08-31", "20260807_0831"],
        9: ["2026-09-01", "2026-09-30", "20260901_0930"],
        10: ["2026-10-01", "2026-10-31", "20261001_1031"],
        11: ["2026-11-01", "2026-11-30", "20261101_1130"],
        12: ["2026-12-01", "2026-12-28", "20261201_1228"],
      };
      const min1Dir2026 = path.join(args.minuteDir, "min1", "year=2026");
      const min5Dir2026 = path.join(args.minuteDir, "min5", "year=2026");
      const maxOld1 = (await one(`
        SELECT strftime(max(timestamp), '%Y-%m-%d %H:%M:%S') AS mx FROM read_parquet(${sqlLit(path.join(min1Dir2026, "part-*.parquet"))})
        WHERE trade_date = DATE '2026-08-07'
      `)).mx;
      const maxOld5 = (await one(`
        SELECT strftime(max(timestamp), '%Y-%m-%d %H:%M:%S') AS mx FROM read_parquet(${sqlLit(path.join(min5Dir2026, "part-*.parquet"))})
        WHERE trade_date = DATE '2026-08-07'
      `)).mx;
      minuteReport.existing_20260807_max = { min1: maxOld1 ?? null, min5: maxOld5 ?? null };

      if (args.write) {
        await runSql(`
          CREATE OR REPLACE TEMP TABLE universe AS
          SELECT code, trade_date FROM daily
          WHERE trade_date BETWEEN DATE '2026-08-07' AND DATE '2026-12-28' AND COALESCE(is_suspended, 0) = 0
        `);
        const monthResults: Record<string, unknown> = {};
        for (const m of [8, 9, 10, 11, 12]) {
          const [d0, d1, tag] = monthRanges[m]!;
          const srcFile = path.join(cryDir, `bars_1m_2026_${String(m).padStart(2, "0")}.parquet`);
          const min1Out = path.join(min1Dir2026, `part-cryushio-${tag}.parquet`);
          const min5Out = path.join(min5Dir2026, `part-cryushio-${tag}.parquet`);
          const res: Record<string, unknown> = {};
          if (fs.existsSync(min1Out) && fs.existsSync(min5Out)) {
            monthResults[`m${m}`] = { skipped: "目标 part 已存在（幂等跳过）", min1: min1Out, min5: min5Out };
            continue;
          }
          // 视图：过滤本地 universe、沪深、月份范围、2026-08-07 重叠边界
          await runSql(`
            CREATE OR REPLACE TEMP VIEW m1src AS
            SELECT c.stock_code AS code, c.exchange AS market, CAST(c.datetime AS DATE) AS trade_date, c.datetime AS ts,
              CAST(c.open AS DOUBLE) AS open, CAST(c.high AS DOUBLE) AS high, CAST(c.low AS DOUBLE) AS low,
              CAST(c.close AS DOUBLE) AS close,
              CASE WHEN c.exchange = 'SH' AND substr(c.stock_code, 1, 2) = '68'
                        AND CAST(c.datetime AS DATE) BETWEEN DATE '2026-11-04' AND DATE '2026-12-27'
                   THEN CAST(round(c.volume / 100.0) AS BIGINT) ELSE CAST(c.volume AS BIGINT) END AS volume,
              CASE WHEN c.exchange = 'SH' AND substr(c.stock_code, 1, 2) = '68'
                        AND CAST(c.datetime AS DATE) BETWEEN DATE '2026-11-04' AND DATE '2026-12-27'
                   THEN CAST(c.amount AS DOUBLE) / 100.0 ELSE CAST(c.amount AS DOUBLE) END AS amount
            FROM read_parquet(${sqlLit(srcFile)}) c
            JOIN universe u ON u.code = c.stock_code AND u.trade_date = CAST(c.datetime AS DATE)
            WHERE c.exchange IN ('SH', 'SZ')
              AND CAST(c.datetime AS DATE) BETWEEN DATE ${sqlLit(d0)} AND DATE ${sqlLit(d1)}
              AND NOT (CAST(c.datetime AS DATE) = DATE '2026-08-07' AND c.datetime <= TIMESTAMP ${sqlLit(maxOld1 ?? "2026-08-07 10:21:00")})
          `);
          // min1
          if (!fs.existsSync(min1Out)) {
            const tmp = `${min1Out}.tmp`;
            await runSql(`
              COPY (
                SELECT code, market, trade_date, ts AS timestamp, open, high, low, close, volume, amount,
                  'cryushio_ashare_market_base' AS source_id, 'cryushio-20261228' AS snapshot_id,
                  ${sqlLit(batchId)} AS batch_id, ${sqlLit(nowIso)} AS fetched_at, '' AS missing_reason, CAST(2026 AS BIGINT) AS year
                FROM m1src
              ) TO ${sqlLit(tmp)} (FORMAT PARQUET, COMPRESSION ZSTD)
            `);
            fs.renameSync(tmp, min1Out);
          }
          // min5（按本地口径：09:35 桶含 09:30..09:35 共 6 根；15:00 桶含 14:56..15:00；每日 48 根）
          if (!fs.existsSync(min5Out)) {
            const tmp = `${min5Out}.tmp`;
            await runSql(`
              COPY (
                WITH x AS (
                  SELECT *, CASE WHEN CAST(strftime(ts, '%H') AS INT) < 12 THEN 1 ELSE 0 END AS am,
                    CASE WHEN CAST(strftime(ts, '%H') AS INT) < 12
                      THEN CAST(floor((epoch(ts) - epoch(CAST(trade_date AS TIMESTAMP) + INTERVAL 9 HOUR + INTERVAL 30 MINUTE)) / 60) AS BIGINT)
                      ELSE CAST(floor((epoch(ts) - epoch(CAST(trade_date AS TIMESTAMP) + INTERVAL 13 HOUR)) / 60) AS BIGINT)
                    END AS off
                  FROM m1src
                ), y AS (
                  SELECT *, CAST(CASE WHEN off <= 5 THEN 5 ELSE ceil(off / 5.0) * 5 END AS BIGINT) AS boff FROM x
                ), z AS (
                  SELECT code, market, trade_date,
                    CASE WHEN am = 1 THEN CAST(trade_date AS TIMESTAMP) + INTERVAL 9 HOUR + INTERVAL 30 MINUTE + CAST(boff AS INTEGER) * INTERVAL 1 MINUTE
                         ELSE CAST(trade_date AS TIMESTAMP) + INTERVAL 13 HOUR + CAST(boff AS INTEGER) * INTERVAL 1 MINUTE END AS bucket_ts,
                    ts, open, high, low, close, volume, amount
                  FROM y
                )
                SELECT code, market, trade_date, bucket_ts AS timestamp,
                  arg_min(open, ts) AS open, max(high) AS high, min(low) AS low, arg_max(close, ts) AS close,
                  CAST(sum(volume) AS BIGINT) AS volume, CAST(sum(amount) AS DOUBLE) AS amount,
                  'cryushio_ashare_market_base' AS source_id, 'cryushio_1m_5m_aggregate' AS derived_from,
                  'cryushio-20261228' AS snapshot_id, ${sqlLit(batchId)} AS batch_id,
                  ${sqlLit(nowIso)} AS fetched_at, '' AS missing_reason, CAST(2026 AS BIGINT) AS year
                FROM z
                WHERE NOT (trade_date = DATE '2026-08-07' AND bucket_ts <= TIMESTAMP ${sqlLit(maxOld5 ?? "2026-08-07 10:25:00")})
                GROUP BY code, market, trade_date, bucket_ts
              ) TO ${sqlLit(tmp)} (FORMAT PARQUET, COMPRESSION ZSTD)
            `);
            fs.renameSync(tmp, min5Out);
          }
          const c1 = await one(`SELECT count(*) AS rows, count(DISTINCT code) AS codes, count(DISTINCT trade_date) AS dates FROM read_parquet(${sqlLit(min1Out)})`);
          const c5 = await one(`SELECT count(*) AS rows, count(DISTINCT code) AS codes, count(DISTINCT trade_date) AS dates FROM read_parquet(${sqlLit(min5Out)})`);
          res.min1 = { file: min1Out, ...c1 };
          res.min5 = { file: min5Out, ...c5 };
          monthResults[`m${m}`] = res;
        }
        minuteReport.months = monthResults;
      }
    }
    report.minutes = minuteReport;

    // ------------------------------------------------------------------ 4. 汇总校验 / 缺口
    const coverage = await q(`
      SELECT strftime(trade_date, '%Y-%m') AS ym,
        count(*) AS rows, count(open_auction_amount) AS open_amt, count(close_auction_amount) AS close_amt
      FROM auction
      WHERE trade_date >= DATE '2024-01-01'
      GROUP BY 1 ORDER BY 1
    `);
    const covMap: Record<string, { rows: number; open: number | null; close: number | null }> = {};
    for (const r of coverage) {
      covMap[String(r.ym)] = { rows: num(r.rows), open: pct(num(r.open_amt), num(r.rows)), close: pct(num(r.close_amt), num(r.rows)) };
    }
    const recent = await q(`
      SELECT strftime(trade_date, '%Y-%m-%d') AS d, count(*) AS n,
        count(open_auction_amount) AS open_amt, count(close_auction_amount) AS close_amt
      FROM auction WHERE trade_date BETWEEN DATE '2026-12-24' AND DATE '2026-12-30'
      GROUP BY 1 ORDER BY 1
    `);
    const ratioMismatch = await one(`
      SELECT count(*) AS n FROM auction a JOIN daily d ON d.code = a.code AND d.trade_date = a.trade_date
      WHERE a.trade_date BETWEEN DATE '2024-01-02' AND DATE '2026-12-28'
        AND a.open_auction_volume IS NOT NULL AND a.close_auction_volume IS NOT NULL AND d.volume > 0
        AND (a.auction_volume_ratio IS NULL OR abs(a.auction_volume_ratio - (a.open_auction_volume + a.close_auction_volume) / d.volume * 100.0) > 0.0001)
    `);
    const min1YearDir = path.join(args.minuteDir, "min1", "year=2026");
    const cryParts = fs.existsSync(min1YearDir)
      ? fs.readdirSync(min1YearDir).filter((f) => f.startsWith("part-cryushio-") && f.endsWith(".parquet"))
      : [];
    // 分钟校验只在本次写了分钟（--minutes-only 或未跳过分钟）时执行；--write --skip-minutes 不重复扫描大 Parquet
    const verifyMinutes = args.minutesOnly || (args.write && !args.skipMinutes);
    const recentMinute = !verifyMinutes || !cryParts.length ? null : await q(`
      SELECT strftime(trade_date, '%Y-%m-%d') AS d, count(*) AS rows, count(DISTINCT code) AS codes,
        min(strftime(timestamp, '%H:%M')) AS first_hm, max(strftime(timestamp, '%H:%M')) AS last_hm
      FROM read_parquet(${sqlLit(path.join(min1YearDir, "part-cryushio-*.parquet"))})
      GROUP BY 1 ORDER BY 1 DESC LIMIT 8
    `);
    // 去重校验只扫 2026-08-07 拼接边界（旧 part + 新 part），避免对 2400 万行全量 DISTINCT 产生数 GB 溢写
    const dupCheck = !verifyMinutes || !cryParts.length ? null : await one(`
      SELECT count(*) - count(DISTINCT code || '|' || trade_date || '|' || timestamp) AS dups,
             count(*) AS rows
      FROM read_parquet(${sqlLit(path.join(min1YearDir, "part-*.parquet"))})
      WHERE trade_date = DATE '2026-08-07'
    `);
    report.verification = {
      auction_coverage_by_month: covMap, recent_auction_days: recent,
      ratio_mismatch_rows: num(ratioMismatch.n),
      recent_minute_days: recentMinute, minute_duplicate_check: dupCheck,
    };
    if (dbWrite) {
      const nextId = num((await one("SELECT coalesce(max(id), 0) + 1 AS id FROM data_notes")).id);
      const openOk = openCryOk ? "开盘竞价覆盖 2024-01-02..2026-12-28（tdx-auction + 腾讯区间 CryUshio 09:30 验证通过）" : "开盘竞价覆盖 2024-01-02..2026-12-10（tdx-auction）；12-11..12-28 未回补（CryUshio 09:30 腾讯区间验证未达阈值）";
      const note = `竞价/分钟历史回补（${batchId}）：开盘集合竞价用 lixg94/tdx-auction（09:25 快照）覆盖纠正 2024-01-02..2026-12-10；收盘竞价与 2026-08-07..12-28 分钟 Parquet 用 CryUshio/ashare-market-base 1m（15:00 收盘竞价、腾讯区间 09:30 开盘竞价、科创板 2026-11-04..12-27 量额 ÷100 修正、5m 按本地口径聚合）；${openOk}；剩余缺口 2026-12-29/30 无竞价与本地分钟；原始下载在 import/，报告 import/backfill_auction_minute_report.json。`;
      await c.run(`INSERT INTO data_notes (id, section, item, note, updated_at) VALUES (${nextId}, 'backfill', ${sqlLit("2026-12-31 竞价与分钟回补")}, ${sqlLit(note)}, ${sqlLit(nowIso)})`);
      report.metadata = { data_notes_id: nextId };
    }
    report.remaining_gaps = [
      "2026-12-29、2026-12-30：CryUshio 数据止于 2026-12-28，分钟 Parquet 与竞价字段仍缺（图表可按需从同花顺 m1 取单股；全市场回补需另找源）",
      "2024-01-02..2026-08-06 仍有个别 stock-day 无竞价（停牌/无成交/no_1500_bar 等），保持 NULL 不填 0",
      openCryOk
        ? "2026-12-11..2026-12-28 开盘竞价：已验证腾讯 09:30 柱与 tdx 重叠期匹配，回补自 CryUshio 09:30（科创板 11-04..12-27 成交量/额已按 /100 修正）"
        : "2026-12-11..2026-12-28 开盘竞价：Tencent 09:30 柱与 tdx 重叠验证未达 99%，保留 NULL（见 cryushio_validation）",
    ];
    report.errors = [];
  } catch (e) {
    report.errors.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    console.error(`失败: ${report.errors[report.errors.length - 1]}`);
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    if (heartbeat) clearInterval(heartbeat);
    try { lock?.release(); } catch { /* ignore */ }
    report.generated_at = new Date().toISOString();
    saveReport();
  }
}

run().then(() => {
  if (process.exitCode && process.exitCode !== 0) process.exit(process.exitCode);
}).catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
