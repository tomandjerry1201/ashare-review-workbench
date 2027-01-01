#!/usr/bin/env python3
"""维护锁协议 for the DuckDB history database (read-only runtime vs. write maintenance).

Why a lock file:
  The runtime keeps a DuckDB READ_ONLY connection open (shared read lock). A maintenance
  process cannot write while that connection is alive, and DuckDB rejects a concurrent
  writer with a lock error. This script coordinates that hand-off using a persistent
  lock file (same directory as the DB by default, never /tmp so systemd PrivateTmp and
  manual shells see the same file).

Protocol (recommended):
  1. systemctl stop <ashare-review-workbench service>   # or stop the foreground launcher (Ctrl+C)
  2. wait until the process/port is gone    # systemctl is-active must be inactive
  3. python scripts/astock/maintenance_lock.py acquire --db <path> --purpose "..."
     python scripts/astock/backfill_20261228.py write --db <path>   # automatically locks too
     python scripts/astock/backfill_20261228.py verify --db <path>
     python scripts/astock/maintenance_lock.py release --db <path> --token <token>
  4. restart the service and check /health
  Backup -> write -> verify -> restart. Never write while the runtime is serving.

The runtime (orchestrator/src/finance/history_duckdb.ts) checks the same lock file
(`<db>.maintenance.lock`, or ASTOCK_HISTORY_LOCK_FILE) before opening/querying and returns
a classified `maintenance` error while the lock is active/not expired.

CLI:
  maintenance_lock.py status  [--db PATH] [--lock-file PATH]
  maintenance_lock.py acquire [--db PATH] [--purpose TEXT] [--ttl-minutes N] [--token TOKEN]
  maintenance_lock.py release [--db PATH] [--token TOKEN] [--force]
    (release 的 token 也可从环境变量 ASTOCK_MAINTENANCE_LOCK_TOKEN 读取，避免出现在进程参数中)
Exit codes: status 0=active 1=free; acquire 0=acquired 2=held; release 0=released 2=error.
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
ENV_DB = "ASTOCK_HISTORY_DB"
ENV_LOCK = "ASTOCK_HISTORY_LOCK_FILE"
ENV_TOKEN = "ASTOCK_MAINTENANCE_LOCK_TOKEN"
# 相对仓库推导：projects 同级的 data 目录（../../data/astock/astock.db），不写死机器路径
DEFAULT_DB = (REPO_ROOT.parents[1] / "data" / "astock" / "astock.db").resolve()
DEFAULT_TTL_MINUTES = 240
STALE_UNPARSEABLE_MS = 2 * 60 * 60 * 1000


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_iso(value: Any) -> Optional[float]:
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def resolve_db_path(db: Optional[str]) -> Path:
    raw = db or os.environ.get(ENV_DB) or str(DEFAULT_DB)
    return Path(raw).expanduser().resolve()


def lock_path_for(db_path: Path, lock_file: Optional[str] = None) -> Path:
    override = lock_file or os.environ.get(ENV_LOCK)
    if override and override.strip():
        return Path(override.strip()).expanduser().resolve()
    return Path(str(db_path) + ".maintenance.lock")


def read_lock(lock_path: Path, now: Optional[float] = None) -> dict[str, Any]:
    """Return {exists, active, path, info?, reason?}. Never modifies the lock file."""
    now = time.time() if now is None else now
    out: dict[str, Any] = {"exists": False, "active": False, "path": str(lock_path)}
    try:
        st = lock_path.lstat()
    except FileNotFoundError:
        return out
    except OSError as e:
        out["reason"] = f"无法检查维护锁: {e}"
        return out
    out["exists"] = True
    if not os.path.isfile(lock_path) or os.path.islink(lock_path):
        out["reason"] = "维护锁不是普通文件(忽略)"
        return out
    try:
        info = json.loads(lock_path.read_text(encoding="utf-8"))
        if not isinstance(info, dict):
            info = None
    except Exception:
        info = None
    if info is None:
        active = (st.st_mtime + STALE_UNPARSEABLE_MS / 1000.0) > now
        out.update(active=active, reason="维护锁内容不可解析" + ("" if active else "且已过期(忽略)"))
        return out
    expires = parse_iso(info.get("expires_at"))
    active = (expires > now) if expires is not None else ((st.st_mtime + STALE_UNPARSEABLE_MS / 1000.0) > now)
    out.update(active=active, info=info)
    if active:
        purpose = str(info.get("purpose") or "").strip()
        out["reason"] = f"维护中:{purpose}" if purpose else "维护中"
    else:
        out["reason"] = "维护锁已过期(不生效)"
    return out


class LockHeldError(RuntimeError):
    def __init__(self, message: str, info: Optional[dict[str, Any]] = None):
        super().__init__(message)
        self.info = info


class LockError(RuntimeError):
    pass


@dataclass
class LockHandle:
    path: Path
    token: str
    purpose: str
    started_at: str
    expires_at: str
    db_path: str


def acquire_lock(
    db_path: Path,
    purpose: str = "maintenance",
    ttl_minutes: int = DEFAULT_TTL_MINUTES,
    token: Optional[str] = None,
    lock_file: Optional[str] = None,
) -> LockHandle:
    """Atomically create the maintenance lock (O_CREAT|O_EXCL, 0600). Raises LockHeldError if active."""
    if ttl_minutes <= 0:
        raise LockError("ttl_minutes 必须为正整数")
    path = lock_path_for(db_path, lock_file)
    path.parent.mkdir(parents=True, exist_ok=True)
    started = now_utc()
    expires = started + timedelta(minutes=ttl_minutes)
    tok = token or os.urandom(12).hex()
    payload = {
        "version": 1,
        "pid": os.getpid(),
        "host": socket.gethostname(),
        "purpose": purpose,
        "started_at": iso_utc(started),
        "expires_at": iso_utc(expires),
        "token": tok,
        "db_path": str(db_path),
    }
    data = (json.dumps(payload, ensure_ascii=False, indent=1) + "\n").encode("utf-8")

    for _ in (0, 1):
        try:
            fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            status = read_lock(path)
            if status.get("active"):
                raise LockHeldError(
                    f"维护锁已被占用: {path} ({status.get('reason', '维护中')})",
                    status.get("info") if isinstance(status.get("info"), dict) else None,
                )
            # expired or unparseable-and-stale: remove and retry once atomically
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            continue
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        return LockHandle(
            path=path,
            token=tok,
            purpose=purpose,
            started_at=iso_utc(started),
            expires_at=iso_utc(expires),
            db_path=str(db_path),
        )
    raise LockHeldError(f"维护锁竞争失败: {path}")


def release_lock(handle: LockHandle, force: bool = False) -> None:
    status = read_lock(handle.path)
    if not status.get("exists"):
        return
    info = status.get("info") if isinstance(status.get("info"), dict) else None
    if not force and (not info or info.get("token") != handle.token):
        raise LockError("维护锁 token 不匹配，拒绝释放(确认无其他维护进程后可用 --force)")
    try:
        handle.path.unlink()
    except FileNotFoundError:
        pass


@contextmanager
def maintenance_lock(
    db_path: Path,
    purpose: str = "maintenance",
    ttl_minutes: int = DEFAULT_TTL_MINUTES,
    token: Optional[str] = None,
    lock_file: Optional[str] = None,
) -> Iterator[LockHandle]:
    handle = acquire_lock(db_path, purpose=purpose, ttl_minutes=ttl_minutes, token=token, lock_file=lock_file)
    try:
        yield handle
    finally:
        try:
            release_lock(handle)
        except Exception as e:  # pragma: no cover - never mask the original error
            print(f"[maintenance_lock] 释放失败({e}); 锁文件: {handle.path}", file=sys.stderr)


def write_conflict_hint(db_path: Path, error: str) -> str:
    return (
        f"写入历史库失败(可能被运行时只读连接或其他写进程占用): {error}\n"
        f"请按维护窗口协议操作: 先停止服务并确认已退出(如 systemctl stop <service> && systemctl is-active <service>),"
        f"再使用 scripts/astock/maintenance_lock.py acquire --db {db_path} 获取维护锁后重试;"
        "校验完成再重启服务并检查 /health。不要与只读运行时并发写入。"
    )


def _cmd_status(args: argparse.Namespace) -> int:
    db = resolve_db_path(args.db)
    path = lock_path_for(db, args.lock_file)
    status = read_lock(path)
    print(json.dumps(status, ensure_ascii=False, indent=1))
    return 0 if status.get("active") else 1


def _cmd_acquire(args: argparse.Namespace) -> int:
    db = resolve_db_path(args.db)
    try:
        handle = acquire_lock(
            db,
            purpose=args.purpose,
            ttl_minutes=args.ttl_minutes,
            token=args.token,
            lock_file=args.lock_file,
        )
    except LockHeldError as e:
        print(json.dumps({"ok": False, "error": str(e), "info": e.info}, ensure_ascii=False, indent=1))
        return 2
    print(json.dumps({
        "ok": True,
        "path": str(handle.path),
        "token": handle.token,
        "purpose": handle.purpose,
        "started_at": handle.started_at,
        "expires_at": handle.expires_at,
    }, ensure_ascii=False, indent=1))
    return 0


def _cmd_release(args: argparse.Namespace) -> int:
    db = resolve_db_path(args.db)
    path = lock_path_for(db, args.lock_file)
    status = read_lock(path)
    if not status.get("exists"):
        print(json.dumps({"ok": True, "released": False, "reason": "锁文件不存在"}, ensure_ascii=False))
        return 0
    info = status.get("info")
    if not isinstance(info, dict):
        info = {}
    token = args.token if args.token is not None else os.environ.get(ENV_TOKEN)
    if not args.force and (not token or info.get("token") != token):
        print(json.dumps({"ok": False, "error": "token 不匹配；请传 --token / 设置 ASTOCK_MAINTENANCE_LOCK_TOKEN 或 --force"}, ensure_ascii=False))
        return 2
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    print(json.dumps({"ok": True, "released": True, "path": str(path)}, ensure_ascii=False))
    return 0


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description="DuckDB history maintenance lock (persistent lock file, not /tmp)")
    p.add_argument("--db", help=f"history DuckDB path (default: ${ENV_DB} or {DEFAULT_DB})")
    p.add_argument("--lock-file", help=f"override lock file path (default: <db>.maintenance.lock, or ${ENV_LOCK})")
    sub = p.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("status")
    sp.add_argument("--db", default=argparse.SUPPRESS)
    sp.add_argument("--lock-file", default=argparse.SUPPRESS)
    sp = sub.add_parser("acquire")
    sp.add_argument("--db", default=argparse.SUPPRESS)
    sp.add_argument("--lock-file", default=argparse.SUPPRESS)
    sp.add_argument("--purpose", default="maintenance")
    sp.add_argument("--ttl-minutes", type=int, default=DEFAULT_TTL_MINUTES)
    sp.add_argument("--token", default=None)
    sp = sub.add_parser("release")
    sp.add_argument("--db", default=argparse.SUPPRESS)
    sp.add_argument("--lock-file", default=argparse.SUPPRESS)
    sp.add_argument("--token", default=None)
    sp.add_argument("--force", action="store_true")
    args = p.parse_args(argv)
    if args.cmd == "status":
        return _cmd_status(args)
    if args.cmd == "acquire":
        return _cmd_acquire(args)
    if args.cmd == "release":
        return _cmd_release(args)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
