#!/usr/bin/env node
/**
 * 幂等建立历史行情库(astock.db)的 5 张业务表 + ref_eastmoney_* 参考层 + dataset_catalog 元数据行。
 *
 * 用法(维护窗口;先停服务并备份;非 dry-run 会自行获取/释放 <db>.maintenance.lock):
 *   node scripts/astock/schema_migrate.ts --db /path/to/astock.db
 *   node scripts/astock/schema_migrate.ts --db /path/to/astock.db --dry-run
 *   node scripts/astock/schema_migrate.ts --help
 *
 * - 必须显式 --db;不会默认写生产库;
 * - 只 CREATE TABLE/INDEX IF NOT EXISTS + 为缺失的新表插入 dataset_catalog 行,不改已有 19 表数据/结构;
 * - 不写任何日期完成水位(新行 date_min/date_max 留 NULL);
 * - 重复执行幂等;失败回滚;dry-run 只读预览、不加锁。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { migrateSchema, openSchemaDb, type MigrationResult } from "./astock_schema.ts";

function fail(msg: string, code = 2): never {
  console.error(`[schema_migrate] ${msg}`);
  process.exit(code);
}

function helpText(): string {
  return [
    "用法: node scripts/astock/schema_migrate.ts --db <path> [--dry-run] [--json] [--ttl-minutes N] [--purpose TEXT]",
    "",
    "幂等创建 7 张新表(index_daily / fund_daily / market_breadth / app_daily_readings /",
    "app_settled_pool / ref_eastmoney_pool / ref_eastmoney_daily)并补 dataset_catalog 目录行。",
    "不修改已有表数据,不写日期完成水位;重复执行不重复建表/插目录。",
    "",
    "选项:",
    "  --db <path>       历史 DuckDB 文件(必填;不会默认写生产库)",
    "  --dry-run         只读预览将创建的表/将插入的目录行(不加锁、不写盘)",
    "  --json            输出机器可读 JSON",
    "  --ttl-minutes N   维护锁 TTL(默认 240)",
    "  --purpose TEXT    维护锁用途说明",
    "  -h, --help        显示帮助",
  ].join("\n");
}

function parseArgs(argv: string[]) {
  const out: {
    db?: string;
    dryRun: boolean;
    json: boolean;
    ttlMinutes: number;
    purpose: string;
  } = { dryRun: false, json: false, ttlMinutes: 240, purpose: "schema_migrate astock new tables" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} 缺少参数`);
      return v;
    };
    if (a === "--db") out.db = next();
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--json") out.json = true;
    else if (a === "--ttl-minutes") out.ttlMinutes = Number(next());
    else if (a === "--purpose") out.purpose = next();
    else if (a === "-h" || a === "--help") {
      console.log(helpText());
      process.exit(0);
    } else fail(`未知参数: ${a}(--help 查看用法)`);
  }
  return out;
}

// ---------------------------------------------------------------- 维护锁(与 scripts/history/build_duckdb_shortline.ts 同一协议)

function lockPathFor(dbPath: string): string {
  const override = process.env.ASTOCK_HISTORY_LOCK_FILE?.trim();
  return override ? path.resolve(override) : `${path.resolve(dbPath)}.maintenance.lock`;
}

function parseExpiry(info: Record<string, unknown> | null, mtimeMs: number): number {
  if (info && typeof info.expires_at === "string") {
    const t = Date.parse(info.expires_at);
    if (Number.isFinite(t)) return t;
  }
  return mtimeMs + 2 * 60 * 60 * 1000;
}

function lockActive(lockPath: string, now = Date.now()): { active: boolean; info: Record<string, unknown> | null } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch {
    return { active: false, info: null };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { active: false, info: null };
  let info: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as unknown;
    info = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    info = null;
  }
  return { active: parseExpiry(info, st.mtimeMs) > now, info };
}

function acquireLock(
  lockPath: string,
  dbPath: string,
  purpose: string,
  ttlMinutes: number,
): { token: string; release: () => void } {
  const now = new Date();
  const startsAt = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const expiresAt = new Date(now.getTime() + Math.max(1, ttlMinutes) * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const token = crypto.randomBytes(12).toString("hex");
  const payload = {
    version: 1,
    pid: process.pid,
    host: os.hostname(),
    purpose,
    started_at: startsAt,
    expires_at: expiresAt,
    token,
    db_path: path.resolve(dbPath),
  };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(payload, null, 1) + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        token,
        release: () => {
          const cur = lockActive(lockPath);
          if (!cur.info || cur.info.token !== token) {
            console.error(`[schema_migrate] 警告: 维护锁 token 不匹配,未释放 ${lockPath}`);
            return;
          }
          try {
            fs.unlinkSync(lockPath);
          } catch {
            /* ignore */
          }
        },
      };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw e;
      const cur = lockActive(lockPath);
      if (cur.active) {
        throw new Error(
          `维护锁已被占用: ${lockPath} (${String(cur.info?.purpose ?? "维护中")}); 确认无其他维护/写入进程后重试`,
        );
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* ignore expired lock cleanup race */
      }
    }
  }
  throw new Error(`维护锁竞争失败: ${lockPath}`);
}

function summarize(r: MigrationResult): string[] {
  return [
    `mode=${r.dry_run ? "dry-run" : "apply"}`,
    `created_metadata_tables=[${r.created_metadata_tables.join(",")}]`,
    `created_tables=[${r.created_tables.join(",")}]`,
    `existing_tables=[${r.existing_tables.join(",")}]`,
    `inserted_catalog=[${r.inserted_catalog.join(",")}]`,
    `existing_catalog=[${r.existing_catalog.join(",")}]`,
  ];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dbArg = args.db?.trim();
  if (!dbArg) {
    fail("必须显式传入 --db <path>;不会默认写生产库。用法见 --help");
  }
  const absDb = path.resolve(dbArg);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absDb);
  } catch {
    fail(`历史数据库不存在: ${absDb}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) fail(`历史数据库不是普通文件(或为符号链接): ${absDb}`);

  let lock: { token: string; release: () => void } | null = null;
  let handle: Awaited<ReturnType<typeof openSchemaDb>> | null = null;
  try {
    if (!args.dryRun) {
      lock = acquireLock(lockPathFor(absDb), absDb, args.purpose, args.ttlMinutes);
    }
    handle = await openSchemaDb(absDb, { readOnly: args.dryRun });
    const result = await migrateSchema(handle.conn, {
      dryRun: args.dryRun,
      log: args.json ? undefined : (m) => console.log(`[schema_migrate] ${m}`),
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[schema_migrate] 完成${args.dryRun ? "(dry-run，未写盘)" : ""}: ${summarize(result).join(" ")}`);
    }
  } finally {
    try {
      handle?.close();
    } catch {
      /* ignore */
    }
    lock?.release();
  }
}

main().catch((e) => {
  console.error(`[schema_migrate] 失败: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
