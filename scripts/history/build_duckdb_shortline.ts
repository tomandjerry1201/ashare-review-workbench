#!/usr/bin/env node
/**
 * 幂等生成 DuckDB 历史库的短线派生表(app_daily_readings / app_settled_pool)。
 *
 * 用法(仅在维护窗口执行,先停服务;脚本会自行获取/释放 <db>.maintenance.lock):
 *   node scripts/history/build_duckdb_shortline.ts --db /mnt/storage/data/astock/astock.db
 *   node scripts/history/build_duckdb_shortline.ts --db <副本.db> --start 2026-12-01 --end 2026-12-28
 *   node scripts/history/build_duckdb_shortline.ts --db <副本.db> --dry-run
 *
 * - 只写 app_daily_readings / app_settled_pool,不动原始表;
 * - 同一日期范围先 DELETE 再 INSERT(同一事务),重复执行结果一致;
 * - 默认全量按交易日历 ∩ 池表覆盖范围生成;--start/--end 只重建区间并保留区间外旧行;
 * - 不生成 app_shortline_daily(当前未使用;如需可另行扩展)。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DuckDBInstance } from "../../orchestrator/node_modules/@duckdb/node-api/lib/index.js";
import { buildShortlinePrecomputed } from "../../orchestrator/src/finance/history_precompute.ts";
import { tableCompletionWatermark } from "../astock/daily_update_util.ts";

function fail(msg: string, code = 2): never {
  console.error(`[build_duckdb_shortline] ${msg}`);
  process.exit(code);
}

function parseArgs(argv: string[]) {
  const out: { db?: string; start?: string; end?: string; dryRun: boolean; ttlMinutes: number; purpose: string } = {
    dryRun: false,
    ttlMinutes: 240,
    purpose: "build_duckdb_shortline precompute",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} 缺少参数`);
      return v;
    };
    if (a === "--db") out.db = next();
    else if (a === "--start") out.start = next();
    else if (a === "--end") out.end = next();
    else if (a === "--ttl-minutes") out.ttlMinutes = Number(next());
    else if (a === "--purpose") out.purpose = next();
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "-h" || a === "--help") {
      console.log("用法: node scripts/history/build_duckdb_shortline.ts --db <path> [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--dry-run] [--ttl-minutes N]");
      process.exit(0);
    } else fail(`未知参数: ${a}`);
  }
  return out;
}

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

function acquireLock(lockPath: string, dbPath: string, purpose: string, ttlMinutes: number): { token: string; release: () => void } {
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
            console.error(`[build_duckdb_shortline] 警告: 维护锁 token 不匹配,未释放 ${lockPath}`);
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
        throw new Error(`维护锁已被占用: ${lockPath} (${String(cur.info?.purpose ?? "维护中")}); 确认无其他维护/写入进程后重试`);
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = args.db?.trim() || process.env.ASTOCK_HISTORY_DB?.trim();
  if (!dbPath) fail("需要 --db <path>(或设置 ASTOCK_HISTORY_DB);不会默认写生产库");
  const absDb = path.resolve(dbPath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absDb);
  } catch {
    fail(`历史数据库不存在: ${absDb}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) fail(`历史数据库不是普通文件(或为符号链接): ${absDb}`);

  let lock: { token: string; release: () => void } | null = null;
  let inst: DuckDBInstance | null = null;
  let conn: Awaited<ReturnType<DuckDBInstance["connect"]>> | null = null;
  try {
    if (!args.dryRun) {
      lock = acquireLock(lockPathFor(absDb), absDb, args.purpose, args.ttlMinutes);
    }
    inst = await DuckDBInstance.create(absDb, args.dryRun ? { access_mode: "READ_ONLY", memory_limit: "512MB", threads: "2" } : { memory_limit: "512MB", threads: "2" });
    conn = await inst.connect();
    const connection = conn;
    const adapter = {
      query: async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => {
        const reader = await connection.runAndReadAll(sql, params as never);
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
      run: async (sql: string): Promise<void> => {
        await connection.run(sql);
      },
    };
    // 与 daily_update 一致：把池表表级完成水位(零行日期合法空集)传给 precompute
    const ztDeclared = await tableCompletionWatermark(adapter as never, "zt_pool");
    const zbDeclared = await tableCompletionWatermark(adapter as never, "zb_pool");
    const result = await buildShortlinePrecomputed(adapter, {
      start: args.start,
      end: args.end,
      dryRun: args.dryRun,
      declaredMax: { zt_pool: ztDeclared, zb_pool: zbDeclared },
      log: (m) => console.log(`[build_duckdb_shortline] ${m}`),
    });
    console.log(
      `[build_duckdb_shortline] 完成${args.dryRun ? "(dry-run)" : ""}: dates=${result.dates} ` +
      `app_daily_readings=${result.daily_rows} app_settled_pool=${result.settled_rows} ` +
      `range=${result.range_start ?? "?"}~${result.range_end ?? "?"}`,
    );
  } finally {
    try {
      conn?.closeSync();
    } catch {
      /* ignore */
    }
    try {
      inst?.closeSync();
    } catch {
      /* ignore */
    }
    lock?.release();
  }
}

main().catch((e) => {
  console.error(`[build_duckdb_shortline] 失败: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
