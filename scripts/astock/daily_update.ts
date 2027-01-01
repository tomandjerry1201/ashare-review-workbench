#!/usr/bin/env node
/**
 * 每日自动抓取并补齐 astock.db 的数据维护 CLI（不含 systemd 定时器）。
 *
 * 用法:
 *   node scripts/astock/daily_update.ts --db <path> [--date YYYY-MM-DD] [--stages all] [--dry-run] [--force]
 *   node scripts/astock/daily_update.ts --db <path> --start YYYY-MM-DD --end YYYY-MM-DD
 *   node scripts/astock/daily_update.ts --help
 *
 * 约定:
 * - --db 必填且必须是普通文件(拒绝符号链接)；不会默认写生产库。
 * - 默认日期: 未传 --date/--start/--end 时，用本地 trading_calendar 推断：今天在日历且北京 >=15:05 取今天，
 *   否则取今天之前最近一个交易日；日历为空/无已完成交易日时报参数错误(exit 2)。
 * - 阶段顺序: calendar -> daily -> auction -> pools -> index -> fund -> derived -> minute -> ref（默认核心，不含 lhb）；
 *   `--stages all` 额外包含 lhb（17:05 后）。实际执行顺序固定为依赖顺序。
 *   minute: 同花顺 m1 全市场分钟线回补到外置 Parquet + 用 09:30/15:00 柱回填当日竞价字段（不覆盖已有有效竞价）。
 * - 非 dry-run 按 <db>.maintenance.lock 协议获取维护锁(默认 TTL 720 分钟 + TTL/3 心跳续租，SIGINT/SIGTERM 清理锁并终止子进程)；
 *   dry-run 只读预览、不加锁、不写盘、不取数；首次写库前备份到 <db>.bak-YYYYMMDD(已有复用，--no-backup 显式跳过并在摘要标注)。
 * - 幂等: 已完成且带表级完成水位的阶段默认跳过；derived 在上游/daily/pools 未变且三张派生表已完成时跳过；
 *   --force 强制重取/重写目标日(仍不会用空值覆盖 auction 已有有效值)。
 * - 退出码: 0 成功；2 参数/环境错误(含锁被占用)；3 有实际 failed/partial/not_ready 阶段或校验失败；1 致命错误(schema/IO 等)。
 * - 标准输出为 JSON 摘要；诊断日志写 stderr。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  migrateSchema,
  normalizeIsoDate,
  openSchemaDb,
  TABLE_SPECS,
  type SchemaConn,
} from "./astock_schema.ts";
import { Fetcher } from "./daily_update_fetch.ts";
import { acquireMaintenanceLock, DEFAULT_LOCK_TTL_MINUTES, LockHeldError } from "./maintenance_lock.ts";
import { ParamError, runPipeline } from "./daily_update_pipeline.ts";
import { normalizeFundCode } from "./daily_update_stages.ts";
import type { BackupSummary, StageName, UpdateOptions, UpdateSummary, ValidationResult } from "./daily_update_types.ts";
import { ALL_STAGES, DEFAULT_STAGES, STAGE_ORDER } from "./daily_update_types.ts";
import {
  beijingClock,
  compactDate,
  diffDaysIso,
  REQUIRED_COLUMNS,
  tableColumns,
  tableExists,
} from "./daily_update_util.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

function fail(msg: string, code = 2): never {
  console.error(`[daily_update] ${msg}`);
  process.exit(code);
}

class FatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalError";
  }
}

function helpText(): string {
  return [
    "用法: node scripts/astock/daily_update.ts --db <path> [选项]",
    "",
    "每日自动抓取并补齐 astock.db：交易日历、日K、竞价网格、通达信三池、10 指数、ETF/LOF、",
    "派生表(market_breadth/app_daily_readings/app_settled_pool)、全市场分钟线(同花顺 m1)与竞价回填、东财龙虎榜、东财参考层。",
    "写入前必须持有维护锁；请按维护窗口协议停服/备份后运行。",
    "",
    "日期:",
    "  --date <YYYY-MM-DD|YYYYMMDD>   处理指定交易日",
    "  --start <date> --end <date>    批量补缺窗口(含边界；上限 --max-window-days，默认 15 自然日)",
    "  不传日期时按本地交易日历取最近已完成交易日（今天在日历且北京 >=15:05 取今天）",
    "",
    "阶段:",
    "  --stages <comma>    calendar,daily,auction,pools,index,fund,derived,minute,lhb,ref 或 all",
    "                      默认核心阶段: calendar,daily,auction,pools,index,fund,derived,minute,ref",
    "                      all 额外包含 17:05 的 lhb；实际执行顺序固定为依赖顺序",
    "",
    "选项:",
    "  --dry-run          只读预览计划/缺口：不写库、不加锁、不启动取数",
    "  --force            强制重取/重写目标日（auction 仍不覆盖已有有效竞价）",
    "  --backup-dir <dir> 备份目录（默认 db 同目录；文件名 <db>.bak-YYYYMMDD，已有备份复用）",
    "  --no-backup        显式跳过首次写入前备份（摘要会标明 skipped，不声称完整维护）",
    "  幂等语义: 已完成且带表级完成水位的阶段默认跳过；derived 在本日 daily/pools 有写入或",
    "            三张派生表未完成时重算，否则跳过（--force 可强制重算）；",
    "            lhb 当日 17:05 前为 not_ready，17:05-18:30 空结果保持 not_ready，",
    "            日终 18:30 后(或历史日)空结果才确认零行并写表级完成水位。",
    "  --fund-codes <c1,c2>         ETF/LOF 代码清单（逗号分隔；不得提交到仓库）",
    "  --fund-codes-file <path>     本地基金代码文件(每行/逗号分隔，可含 # 注释)",
    "  也可用 ASTOCK_FUND_CODES/ASTOCK_FUND_CODES_FILE 或默认 ~/.config/ashare-review-workbench/fund_codes.txt",
    "  无基金配置时 fund 阶段跳过并记录缺口（不视为失败）",
    "  --work-dir <dir>    取数原始文件/续跑目录（默认 <db>.daily_update，目录 0700、不自动清理）",
    "  --fetch-fixture-dir <dir>    测试/离线夹具目录（不联网、仅用于验证）",
    "  --python <path>     取数 helper 使用的 Python（默认 .venv/bin/python 或 python3）",
    "  --now <ISO>         覆盖当前时间(测试/复现；无时区按 +08:00)",
    "  --lhb-finalize-hm <HH:MM>    当日 LHB 空结果的日终确认时点（默认 18:30）",
    "  --max-window-days <N>        批量窗口最大自然日数（默认 15）",
    "  --ttl-minutes <N>   维护锁 TTL（默认 720 分钟；长任务按 TTL/3 心跳续租）",
    "  --purpose <text>    维护锁用途说明",
    "  --json              输出 JSON 摘要（默认即输出 JSON；保留兼容）",
    "  -h, --help          显示帮助",
    "",
    "退出码: 0 成功 / 2 参数或环境错误(含锁被占用) / 3 部分阶段失败或缺口 / 1 致命错误",
  ].join("\n");
}

interface ParsedArgs {
  db?: string;
  date?: string;
  start?: string;
  end?: string;
  stages?: string;
  dryRun: boolean;
  force: boolean;
  fundCodes?: string;
  fundCodesFile?: string;
  workDir?: string;
  fixtureDir?: string;
  backupDir?: string;
  noBackup: boolean;
  python?: string;
  now?: string;
  lhbFinalizeHm: string;
  maxWindowDays: number;
  ttlMinutes: number;
  purpose: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    dryRun: false,
    force: false,
    noBackup: false,
    lhbFinalizeHm: "18:30",
    maxWindowDays: 15,
    ttlMinutes: DEFAULT_LOCK_TTL_MINUTES,
    purpose: "daily_update astock maintenance",
  };
  const needValue = (flag: string, i: number): string => {
    const v = argv[i + 1];
    if (v === undefined) fail(`${flag} 缺少参数`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--db") { out.db = needValue(a, i); i += 1; }
    else if (a === "--date") { out.date = needValue(a, i); i += 1; }
    else if (a === "--start") { out.start = needValue(a, i); i += 1; }
    else if (a === "--end") { out.end = needValue(a, i); i += 1; }
    else if (a === "--stages") { out.stages = needValue(a, i); i += 1; }
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--force") out.force = true;
    else if (a === "--fund-codes") { out.fundCodes = needValue(a, i); i += 1; }
    else if (a === "--fund-codes-file") { out.fundCodesFile = needValue(a, i); i += 1; }
    else if (a === "--work-dir") { out.workDir = needValue(a, i); i += 1; }
    else if (a === "--fetch-fixture-dir") { out.fixtureDir = needValue(a, i); i += 1; }
    else if (a === "--backup-dir") { out.backupDir = needValue(a, i); i += 1; }
    else if (a === "--no-backup") out.noBackup = true;
    else if (a === "--python") { out.python = needValue(a, i); i += 1; }
    else if (a === "--now") { out.now = needValue(a, i); i += 1; }
    else if (a === "--lhb-finalize-hm") { out.lhbFinalizeHm = needValue(a, i); i += 1; }
    else if (a === "--max-window-days") { out.maxWindowDays = Number(needValue(a, i)); i += 1; }
    else if (a === "--ttl-minutes") { out.ttlMinutes = Number(needValue(a, i)); i += 1; }
    else if (a === "--purpose") { out.purpose = needValue(a, i); i += 1; }
    else if (a === "--json") { /* 默认即 JSON 输出 */ }
    else if (a === "-h" || a === "--help") {
      console.log(helpText());
      process.exit(0);
    } else {
      fail(`未知参数: ${a}(--help 查看用法)`);
    }
  }
  return out;
}

function parseStages(raw?: string): StageName[] {
  if (!raw || !raw.trim()) return [...DEFAULT_STAGES];
  const tokens = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) fail("--stages 为空");
  const out = new Set<StageName>();
  for (const t of tokens) {
    if (t === "all") {
      for (const s of ALL_STAGES) out.add(s);
      continue;
    }
    if (!(STAGE_ORDER as readonly string[]).includes(t)) {
      fail(`未知阶段: ${t}；可选: all,${STAGE_ORDER.join(",")}`);
    }
    out.add(t as StageName);
  }
  return STAGE_ORDER.filter((s) => out.has(s));
}

function parseNow(raw?: string): Date {
  if (!raw || !raw.trim()) return new Date();
  let s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T00:00:00+08:00`;
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s)) {
    s = `${s.replace(" ", "T")}+08:00`;
  }
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) fail(`--now 不是合法时间: ${raw}`);
  return d;
}

function parseFundCodesList(text: string, sourceLabel: string): string[] {
  const out = new Set<string>();
  const cleaned = text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n");
  const tokens = cleaned
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  tokens.forEach((tok, idx) => {
    const code = normalizeFundCode(tok);
    if (!code) fail(`${sourceLabel} 第 ${idx + 1} 个基金代码不合法(需 6 位沪深基金代码)`);
    out.add(code);
  });
  return [...out].sort();
}

function resolveFundCodes(args: ParsedArgs): { codes: string[]; source: string | null } {
  if (args.fundCodes !== undefined) {
    return { codes: parseFundCodesList(args.fundCodes, "--fund-codes"), source: "cli" };
  }
  if (args.fundCodesFile !== undefined) {
    const file = path.resolve(args.fundCodesFile);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) fail(`--fund-codes-file 不存在: ${file}`);
    return { codes: parseFundCodesList(fs.readFileSync(file, "utf8"), "fund-codes-file"), source: file };
  }
  const envCodes = process.env.ASTOCK_FUND_CODES;
  if (envCodes && envCodes.trim()) {
    return { codes: parseFundCodesList(envCodes, "ASTOCK_FUND_CODES"), source: "env:ASTOCK_FUND_CODES" };
  }
  const envFile = process.env.ASTOCK_FUND_CODES_FILE?.trim();
  const defaultFile = path.join(os.homedir(), ".config", "ashare-review-workbench", "fund_codes.txt");
  const filePath = envFile ? path.resolve(envFile) : defaultFile;
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return { codes: parseFundCodesList(fs.readFileSync(filePath, "utf8"), "基金代码配置文件"), source: filePath };
  }
  if (envFile) fail(`ASTOCK_FUND_CODES_FILE 不存在: ${filePath}`);
  return { codes: [], source: null };
}

const STAGE_TABLES: Record<StageName, string[]> = {
  calendar: ["trading_calendar"],
  daily: ["trading_calendar", "daily"],
  auction: ["daily", "auction"],
  pools: ["daily", "zt_pool", "zb_pool", "dt_pool", "change_log"],
  index: ["trading_calendar", "index_daily"],
  fund: ["trading_calendar", "fund_daily"],
  derived: [
    "trading_calendar", "daily", "zt_pool", "zb_pool", "market_breadth",
    "app_daily_readings", "app_settled_pool",
  ],
  minute: ["trading_calendar", "daily", "auction"],
  lhb: ["trading_calendar", "lhb_events", "lhb_seats", "lhb_institution", "lhb_reason_dim"],
  ref: ["trading_calendar", "ref_eastmoney_pool", "ref_eastmoney_daily"],
};

const NEW_TABLE_SPECS = new Map(TABLE_SPECS.map((s) => [s.name, s]));

async function validateSchema(conn: SchemaConn, stages: StageName[], dryRun: boolean): Promise<void> {
  const required = new Set<string>(["trading_calendar", "dataset_catalog", "build_info"]);
  for (const st of stages) for (const t of STAGE_TABLES[st]) required.add(t);
  const missing: string[] = [];
  for (const table of required) {
    const exists = await tableExists(conn, table);
    if (!exists) {
      const isNew = NEW_TABLE_SPECS.has(table);
      if (isNew && dryRun) continue; // dry-run 允许预览缺失的新表(将建表)
      if (isNew) {
        throw new Error(`schema_error: 表 ${table} 不存在(迁移本应创建；请检查数据库权限/迁移)`) ;
      }
      if (table === "dataset_catalog" || table === "build_info") {
        if (dryRun) continue;
      }
      missing.push(table);
      continue;
    }
    const actual = new Set(await tableColumns(conn, table));
    const expected = NEW_TABLE_SPECS.has(table)
      ? NEW_TABLE_SPECS.get(table)!.expected_columns
      : REQUIRED_COLUMNS[table] ?? [];
    const lacking = expected.filter((c) => !actual.has(c));
    if (lacking.length) {
      throw new Error(`schema_error: 表 ${table} 缺少列: ${lacking.join(", ")}`);
    }
  }
  if (missing.length) {
    throw new Error(`schema_error: 缺少必要表: ${[...new Set(missing)].join(", ")}（阶段 ${stages.join(",")} 需要）`);
  }
  // 已存在的新表即使本次没用到也校验列兼容性
  for (const spec of TABLE_SPECS) {
    if (!(await tableExists(conn, spec.name))) continue;
    const actual = new Set(await tableColumns(conn, spec.name));
    const lacking = spec.expected_columns.filter((c) => !actual.has(c));
    if (lacking.length) throw new Error(`schema_error: 表 ${spec.name} 缺少列: ${lacking.join(", ")}`);
  }
}

function needsRegistration(_stages: StageName[]): { id: string; reason: string }[] {
  return [
    {
      id: "baostock_direct_queries",
      reason:
        "helper 直接调用 sources.baostock_src 的 query_trade_dates / query_all_stock / query_history_k_data_plus / query_stock_basic（已登记源层函数但未全部走 registry/fetch_endpoint）；风险：registry 参数/端点漂移不会自动暴露。建议补登记 query_all_stock 与不复权日K端点并统一走 fetch_endpoint。",
    },
    {
      id: "sina_daily_kline_endpoint",
      reason:
        "DATA_SOURCES 记录日K备源为新浪，但 datasources/registry.json 未登记新浪 A 股日K端点；当前仅 baostock 主源",
    },
    {
      id: "eastmoney_lhb_fullmarket_registry_endpoint",
      reason:
        "龙虎榜事件/席位/机构通过现有 backfill 同款东财数据中心 source 函数调用（RPT_DAILYBILLBOARD_DETAILSNEW / RPT_BILLBOARD_DAILYDETAILSBUY / RPT_BILLBOARD_DAILYDETAILSSELL / RPT_ORGANIZATION_TRADE_DETAILS），registry 尚无独立全市场 LHB/席位登记端点，建议补登记",
    },
    {
      id: "eastmoney_daily_kline_ref_endpoint",
      reason:
        "ref_eastmoney_daily 需要已登记的东财个股日K参考端点；当前留缺口不写入，需补登记",
    },
  ];
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function performBackup(
  absDb: string,
  clockDay: string,
  args: ParsedArgs,
): BackupSummary {
  if (args.noBackup) {
    return { path: null, created: false, reused: false, skipped: true, reason: "--no-backup" };
  }
  const backupDir = args.backupDir ? path.resolve(args.backupDir) : path.dirname(absDb);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `${path.basename(absDb)}.bak-${compactDate(clockDay)}`);
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(backupPath);
  } catch {
    existing = null;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new FatalError(`备份路径不是普通文件(或为符号链接): ${backupPath}`);
    }
    return { path: backupPath, created: false, reused: true, skipped: false, size_bytes: existing.size };
  }
  const src = fs.statSync(absDb);
  try {
    const stfs = fs.statfsSync(backupDir);
    const avail = Number(stfs.bavail) * Number(stfs.bsize);
    if (Number.isFinite(avail) && avail < src.size * 1.05) {
      throw new FatalError(`磁盘空闲 ${avail} 不足以为 ${src.size} 字节数据库做备份`);
    }
  } catch (e) {
    if (e instanceof FatalError) throw e;
    /* statfs 不可用时继续尝试复制 */
  }
  const tmp = `${backupPath}.tmp-${process.pid}`;
  try {
    fs.copyFileSync(absDb, tmp);
    fs.chmodSync(tmp, 0o600);
    try {
      const fd = fs.openSync(tmp, "r+");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* ignore fsync errors */
    }
    fs.renameSync(tmp, backupPath);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw new FatalError(`备份失败: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { path: backupPath, created: true, reused: false, skipped: false, size_bytes: src.size };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const dbArg = args.db?.trim();
  if (!dbArg) fail("必须显式传入 --db <path>；不会默认写生产库。用法见 --help");
  const absDb = path.resolve(dbArg);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absDb);
  } catch {
    fail(`历史数据库不存在: ${absDb}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) fail(`历史数据库不是普通文件(或为符号链接): ${absDb}`);

  if ((args.date && (args.start || args.end)) || (args.start && !args.end) || (!args.start && args.end)) {
    fail("--date 与 --start/--end 互斥；--start 与 --end 必须同时提供");
  }
  if (!Number.isFinite(args.maxWindowDays) || args.maxWindowDays <= 0 || !Number.isInteger(args.maxWindowDays)) {
    fail("--max-window-days 必须为正整数");
  }
  if (!Number.isFinite(args.ttlMinutes) || args.ttlMinutes <= 0) fail("--ttl-minutes 必须为正数");
  if (!/^\d{2}:\d{2}$/.test(args.lhbFinalizeHm)) fail("--lhb-finalize-hm 必须为 HH:MM");
  {
    const [hh, mm] = args.lhbFinalizeHm.split(":").map(Number);
    if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) fail("--lhb-finalize-hm 超出范围(00:00-23:59)");
  }
  const now = parseNow(args.now);
  const clock = beijingClock(now);

  const dateIso = args.date ? normalizeIsoDate(args.date) : null;
  if (args.date && !dateIso) fail(`--date 日期不合法: ${args.date}`);
  const startIso = args.start ? normalizeIsoDate(args.start) : null;
  const endIso = args.end ? normalizeIsoDate(args.end) : null;
  if (args.start && !startIso) fail(`--start 日期不合法: ${args.start}`);
  if (args.end && !endIso) fail(`--end 日期不合法: ${args.end}`);
  if (startIso && endIso) {
    if (startIso > endIso) fail("--start 不能晚于 --end");
    const span = diffDaysIso(startIso, endIso) + 1;
    if (span > args.maxWindowDays) {
      fail(`补缺窗口 ${span} 天超过上限 ${args.maxWindowDays}（--max-window-days 可调；避免无限回补）`);
    }
  }
  for (const d of [dateIso, startIso, endIso]) {
    if (d && d > clock.day) fail(`未来日期 ${d} 直接拒绝（北京今天 ${clock.day}）`);
  }
  const stages = parseStages(args.stages);
  const fund = resolveFundCodes(args);
  const workDir = path.resolve(args.workDir ?? `${absDb}.daily_update`);

  const opts: UpdateOptions = {
    dbPath: absDb,
    date: dateIso ?? undefined,
    start: startIso ?? undefined,
    end: endIso ?? undefined,
    stages,
    dryRun: args.dryRun,
    force: args.force,
    fundCodes: fund.codes,
    fundCodesSource: fund.source,
    now,
    workDir,
    fixtureDir: args.fixtureDir ? path.resolve(args.fixtureDir) : undefined,
    python: args.python,
    maxWindowDays: args.maxWindowDays,
    lhbFinalizeHm: args.lhbFinalizeHm,
    ttlMinutes: args.ttlMinutes,
    purpose: args.purpose,
  };

  let lock: ReturnType<typeof acquireMaintenanceLock> | null = null;
  let handle: Awaited<ReturnType<typeof openSchemaDb>> | null = null;
  let fetcher: Fetcher | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let backupSummary: BackupSummary | undefined;
  let sigintHandler: (() => void) | null = null;
  let sigtermHandler: (() => void) | null = null;
  let shuttingDown = false;
  const shutdownAndExit = async (code: number, message?: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (message) console.error(`[daily_update] ${message}`);
    try {
      if (heartbeat) clearInterval(heartbeat);
    } catch {
      /* ignore */
    }
    try {
      if (sigintHandler) process.removeListener("SIGINT", sigintHandler);
      if (sigtermHandler) process.removeListener("SIGTERM", sigtermHandler);
    } catch {
      /* ignore */
    }
    try {
      if (fetcher) await fetcher.shutdown("SIGTERM", 3000);
    } catch {
      /* ignore */
    }
    try {
      handle?.close();
    } catch {
      /* ignore */
    }
    try {
      lock?.release();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };
  const batchId = `${now.toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-daily_update-${Date.now().toString(16)}`;
  try {
    if (!args.dryRun) {
      try {
        lock = acquireMaintenanceLock(absDb, {
          purpose: args.purpose,
          ttlMinutes: args.ttlMinutes,
        });
      } catch (e) {
        if (e instanceof LockHeldError) throw new ParamError(e.message);
        throw e;
      }
      // 信号处理：终止并等待取数子进程、关闭 DuckDB handle、释放维护锁后退出
      sigintHandler = () => {
        void shutdownAndExit(130, "收到 SIGINT，终止取数子进程并释放维护锁");
      };
      sigtermHandler = () => {
        void shutdownAndExit(143, "收到 SIGTERM，终止取数子进程并释放维护锁");
      };
      process.once("SIGINT", sigintHandler);
      process.once("SIGTERM", sigtermHandler);
      // 心跳续租：长任务（daily 全市场取数）期间保持锁有效；续租失败必须中止任务而非仅告警
      const intervalMs = Math.max(10_000, Math.floor((args.ttlMinutes * 60_000) / 3));
      heartbeat = setInterval(() => {
        if (lock && !lock.renew()) {
          void shutdownAndExit(1, "致命: 维护锁续租失败(锁被替换/丢失)，中止任务");
        }
      }, intervalMs);
      heartbeat.unref?.();
      // 首次写库前备份（非 dry-run；--no-backup 显式跳过并记录）
      backupSummary = performBackup(absDb, clock.day, args);
    }
    try {
      handle = await openSchemaDb(absDb, { readOnly: args.dryRun });
    } catch (e) {
      throw new FatalError(`打开数据库失败: ${e instanceof Error ? e.message : String(e)}`);
    }
    const conn = handle.conn;
    let migrationSummary: Record<string, unknown> | undefined;
    if (args.dryRun) {
      migrationSummary = (await migrateSchema(conn, { dryRun: true })) as unknown as Record<string, unknown>;
    } else {
      try {
        const mig = await migrateSchema(conn, {
          log: (m) => console.error(`[daily_update] ${m}`),
        });
        migrationSummary = mig as unknown as Record<string, unknown>;
      } catch (e) {
        throw new FatalError(`schema 迁移失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    try {
      await validateSchema(conn, stages, args.dryRun);
    } catch (e) {
      throw new FatalError(e instanceof Error ? e.message : String(e));
    }

    fetcher = args.dryRun
      ? null
      : new Fetcher({
          repoRoot: REPO_ROOT,
          workDir,
          fixtureDir: args.fixtureDir ? path.resolve(args.fixtureDir) : null,
          python: args.python,
        });
    let pipelineOutcome;
    try {
      pipelineOutcome = await runPipeline(conn, opts, fetcher, batchId, (m) =>
        console.error(`[daily_update] ${m}`),
      );
    } catch (e) {
      if (e instanceof ParamError) throw e;
      throw new FatalError(e instanceof Error ? e.message : String(e));
    }
    const validation: ValidationResult = {
      ...pipelineOutcome.validation,
      anomalies: [...pipelineOutcome.validation.anomalies],
    };
    if (!args.dryRun && backupSummary?.skipped) {
      validation.anomalies.push({
        code: "backup_skipped",
        message: "--no-backup 显式跳过首次写库前备份，不能视为完整维护窗口",
      });
      if (validation.status === "ok") validation.status = "warn";
    }
    const badStatus = new Set(["failed", "partial", "not_ready"]);
    let exitCode = 0;
    if (!args.dryRun) {
      const hasBad =
        pipelineOutcome.results.some((r) => badStatus.has(r.status)) ||
        validation.status === "failed";
      exitCode = hasBad ? 3 : 0;
    }
    const summary: UpdateSummary = {
      ok: exitCode === 0,
      dry_run: args.dryRun,
      db: absDb,
      dates: pipelineOutcome.dates,
      non_trading_dates: pipelineOutcome.nonTradingDates,
      stages_requested: stages,
      results: pipelineOutcome.results,
      validation,
      ...(pipelineOutcome.metadataRefresh ? { metadata_refresh: pipelineOutcome.metadataRefresh } : {}),
      ...(migrationSummary ? { migration: migrationSummary } : {}),
      needs_registration: needsRegistration(stages),
      source_call_mode:
        "生产取数由 scripts/astock/daily_update_fetch.py 直接调用 data-access 已登记源函数/统一请求层(sources.* + capture/PoliteSession)，未新造 HTTP；未登记端点/未走 fetch_endpoint 的风险见 needs_registration；测试/离线使用 --fetch-fixture-dir 夹具。",
      ...(backupSummary ? { backup: backupSummary } : {}),
      exit_code: exitCode,
      duration_ms: Date.now() - startedAt,
    };
    if (args.dryRun) {
      summary.validation = validation;
    }
    console.log(JSON.stringify(summary, null, 1));
    process.exitCode = exitCode;
  } finally {
    try {
      if (heartbeat) clearInterval(heartbeat);
    } catch {
      /* ignore */
    }
    if (sigintHandler) process.removeListener("SIGINT", sigintHandler);
    if (sigtermHandler) process.removeListener("SIGTERM", sigtermHandler);
    try {
      fetcher?.terminateAll("SIGTERM");
    } catch {
      /* ignore */
    }
    try {
      handle?.close();
    } catch {
      /* ignore */
    }
    try {
      lock?.release();
    } catch (e) {
      console.error(`[daily_update] 释放维护锁失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

main().catch((e) => {
  if (e instanceof ParamError) {
    console.error(`[daily_update] ${e.message}`);
    process.exitCode = 2;
    return;
  }
  if (e instanceof LockHeldError) {
    console.error(`[daily_update] ${e.message}`);
    process.exitCode = 2;
    return;
  }
  if (e instanceof FatalError) {
    console.error(`[daily_update] 失败: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  console.error(`[daily_update] 失败: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
