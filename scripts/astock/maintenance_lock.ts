/**
 * 历史库维护锁(与 scripts/astock/maintenance_lock.py / schema_migrate.ts / build_duckdb_shortline.ts 同一协议)。
 *
 * - 锁文件默认 `<db>.maintenance.lock`，可用 ASTOCK_HISTORY_LOCK_FILE 覆盖；放在库所在持久目录，不放 /tmp。
 * - 原子创建 O_CREAT|O_EXCL + 0600，内容 {version,pid,host,purpose,started_at,expires_at,token,db_path}。
 * - 过期锁(expires_at <= now，或不可解析且超过 2 小时)可回收；活动锁拒绝抢占。
 * - 释放前校验 token，不删除别人的锁。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LOCK_TTL_MINUTES = 720;
const STALE_UNPARSEABLE_MS = 2 * 60 * 60 * 1000;

export interface LockInfo {
  version?: number;
  pid?: number;
  host?: string;
  purpose?: string;
  started_at?: string;
  expires_at?: string;
  token?: string;
  db_path?: string;
}

export interface LockStatus {
  exists: boolean;
  active: boolean;
  path: string;
  info: LockInfo | null;
  reason?: string;
}

export interface LockHandle {
  path: string;
  token: string;
  purpose: string;
  startedAt: string;
  expiresAt: string;
  dbPath: string;
  /** 心跳续租：校验 token 后原子更新 expires_at（失败返回 false，不覆盖别人的锁） */
  renew: () => boolean;
  release: () => void;
}

export class LockHeldError extends Error {
  info: LockInfo | null;

  constructor(message: string, info: LockInfo | null = null) {
    super(message);
    this.name = "LockHeldError";
    this.info = info;
  }
}

export function lockPathFor(dbPath: string, lockFile?: string): string {
  const override = lockFile?.trim() || process.env.ASTOCK_HISTORY_LOCK_FILE?.trim();
  return override ? path.resolve(override) : `${path.resolve(dbPath)}.maintenance.lock`;
}

function parseExpiry(info: LockInfo | null, mtimeMs: number): number {
  if (info && typeof info.expires_at === "string") {
    const t = Date.parse(info.expires_at);
    if (Number.isFinite(t)) return t;
  }
  return mtimeMs + STALE_UNPARSEABLE_MS;
}

export function readLock(lockPath: string, now = Date.now()): LockStatus {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch {
    return { exists: false, active: false, path: lockPath, info: null };
  }
  const base: LockStatus = { exists: true, active: false, path: lockPath, info: null };
  if (!st.isFile() || st.isSymbolicLink()) {
    return { ...base, reason: "维护锁不是普通文件(忽略)" };
  }
  let info: LockInfo | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) info = parsed as LockInfo;
  } catch {
    info = null;
  }
  const active = info
    ? parseExpiry(info, st.mtimeMs) > now
    : st.mtimeMs + STALE_UNPARSEABLE_MS > now;
  if (!info) {
    return { ...base, active, reason: active ? "维护锁内容不可解析" : "维护锁不可解析且已过期(忽略)" };
  }
  const purpose = String(info.purpose ?? "").trim();
  return {
    ...base,
    active,
    info,
    reason: active ? (purpose ? `维护中:${purpose}` : "维护中") : "维护锁已过期(不生效)",
  };
}

function isoUtc(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function acquireMaintenanceLock(
  dbPath: string,
  opts: { purpose?: string; ttlMinutes?: number; lockFile?: string } = {},
): LockHandle {
  const ttlMinutes = Math.max(1, Math.floor(opts.ttlMinutes ?? DEFAULT_LOCK_TTL_MINUTES));
  const lockPath = lockPathFor(dbPath, opts.lockFile);
  const purpose = opts.purpose?.trim() || "maintenance";
  const now = new Date();
  const startedAt = isoUtc(now);
  const expiresAt = isoUtc(new Date(now.getTime() + ttlMinutes * 60_000));
  const token = crypto.randomBytes(12).toString("hex");
  const payload = {
    version: 1,
    pid: process.pid,
    host: os.hostname(),
    purpose,
    started_at: startedAt,
    expires_at: expiresAt,
    token,
    db_path: path.resolve(dbPath),
  };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const sleepMs = (ms: number): void => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      /* ignore */
    }
  };
  const tryReclaimStale = (): boolean => {
    const guardPath = `${lockPath}.reclaim`;
    let guardFd: number;
    try {
      guardFd = fs.openSync(guardPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const st = fs.lstatSync(guardPath);
        if (Date.now() - st.mtimeMs > 60_000) fs.unlinkSync(guardPath);
      } catch {
        /* ignore */
      }
      return false;
    }
    try {
      const cur = readLock(lockPath);
      if (!cur.exists) return true;
      if (cur.active) return false;
      // 二次校验：拿到 reclaim 互斥后才删除过期锁，避免两个回收者互相删掉对方的新锁
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
      return true;
    } finally {
      try {
        fs.closeSync(guardFd);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(guardPath);
      } catch {
        /* ignore */
      }
    }
  };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      try {
        fs.writeSync(fd, `${JSON.stringify(payload, null, 1)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const handle: LockHandle = {
        path: lockPath,
        token,
        purpose,
        startedAt,
        expiresAt,
        dbPath: path.resolve(dbPath),
        renew: () => {
          // 在同一文件描述符上校验 token 后原地更新，避免 rename 覆盖别人新锁；
          // 写后再次按路径校验 token，若锁已被替换则返回 false 由调用方中止任务。
          let fd: number | null = null;
          try {
            fd = fs.openSync(lockPath, "r+");
            const raw = fs.readFileSync(fd, "utf8");
            const parsed = JSON.parse(raw) as LockInfo;
            if (!parsed || parsed.token !== token) return false;
            const now = new Date();
            const nextExpires = isoUtc(new Date(now.getTime() + ttlMinutes * 60_000));
            const nextPayload = { ...parsed, expires_at: nextExpires, renewed_at: isoUtc(now) };
            const data = Buffer.from(`${JSON.stringify(nextPayload, null, 1)}\n`, "utf8");
            fs.ftruncateSync(fd, 0);
            fs.writeSync(fd, data, 0, data.length, 0);
            fs.fsyncSync(fd);
            const after = readLock(lockPath);
            if (!after.exists || !after.info || after.info.token !== token) return false;
            handle.expiresAt = nextExpires;
            return true;
          } catch {
            return false;
          } finally {
            try {
              if (fd !== null) fs.closeSync(fd);
            } catch {
              /* ignore */
            }
          }
        },
        release: () => {
          const cur = readLock(lockPath);
          if (!cur.exists) return;
          if (!cur.info || cur.info.token !== token) {
            console.error(`[daily_update] 警告: 维护锁 token 不匹配,未释放 ${lockPath}`);
            return;
          }
          // 先原子 rename 到临时名再校验 token；若 rename 前锁被替换，校验失败则尽量还原
          const trash = `${lockPath}.release-${token}-${process.pid}-${Date.now()}`;
          try {
            fs.renameSync(lockPath, trash);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
            console.error(`[daily_update] 警告: 释放维护锁失败: ${e instanceof Error ? e.message : String(e)}`);
            return;
          }
          let moved: LockInfo | null = null;
          try {
            const parsed = JSON.parse(fs.readFileSync(trash, "utf8")) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) moved = parsed as LockInfo;
          } catch {
            moved = null;
          }
          if (moved && moved.token === token) {
            try {
              fs.unlinkSync(trash);
            } catch {
              /* ignore */
            }
            return;
          }
          // 这不是我们的锁(极小竞态)：锁路径为空则还原；否则保留 trash 并告警，避免误删新锁
          try {
            if (!fs.existsSync(lockPath)) fs.renameSync(trash, lockPath);
            else console.error(`[daily_update] 警告: 释放时发现锁已变化，未删除新锁(原文件留在 ${trash})`);
          } catch {
            /* ignore */
          }
        },
      };
      return handle;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw e;
      const cur = readLock(lockPath);
      if (cur.active) {
        throw new LockHeldError(
          `维护锁已被占用: ${lockPath} (${cur.reason ?? "维护中"}); 确认无其他维护/写入进程后重试`,
          cur.info,
        );
      }
      if (tryReclaimStale()) continue;
      const cur2 = readLock(lockPath);
      if (cur2.active) {
        throw new LockHeldError(
          `维护锁已被占用: ${lockPath} (${cur2.reason ?? "维护中"}); 确认无其他维护/写入进程后重试`,
          cur2.info,
        );
      }
      sleepMs(50);
    }
  }
  throw new LockHeldError(`维护锁竞争失败: ${lockPath}`);
}
