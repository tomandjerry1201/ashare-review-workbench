#!/usr/bin/env python3
"""本机 `.local` 可再生缓存清理工具(默认 dry-run,只有显式 --apply 才删除)。

只处理明确列为可再生的目录,永不触碰个人台账 / 交易 / 持仓 / 交割单 / 密钥 / 原始 data / 历史原包:
  - `.local/mcp/<session>/raw`      取数原始响应(每次请求新文件)
  - `.local/mcp/<session>/fetch`    取数结果缓存
  - `.local/logs`                   运行日志
  - `.local/runs`                   运行产物
  - `.local/snapshots`              旧版 JSON 快照文件(当前主库 data.sqlite3 不在白名单)
  - `.local/tdx-mcp-test*`          临时测试目录

安全规则:
  - 必须指定名为 `.local` 的数据目录,且不能是符号链接;
  - 递归扫描不跟随符号链接,只收集普通文件;删除前再核对 lstat / realpath 仍在白名单根内;
  - 受保护名称(数据主库、台账、历史原包、密钥/token、settings 等)即使出现在白名单目录内也跳过;
  - 先按各类保留天数判断,再用 `--max-total-mb` 的总量预算从最旧文件开始补删;
  - 输出只给聚合统计(文件数 / 字节数 / 分类),不打印文件名或内容。
"""
from __future__ import annotations

import argparse
import json
import os
import stat
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATA_ROOT = REPO_ROOT / ".local"

CATEGORIES = ("mcp_raw", "mcp_fetch", "logs", "runs", "snapshots", "test_dirs")
DEFAULT_RETENTION_DAYS: dict[str, float] = {
    "mcp_raw": 7,
    "mcp_fetch": 14,
    "logs": 14,
    "runs": 30,
    "snapshots": 30,
    "test_dirs": 7,
}
RETENTION_ARGS: dict[str, str] = {
    "mcp_raw": "--raw-days",
    "mcp_fetch": "--fetch-days",
    "logs": "--logs-days",
    "runs": "--runs-days",
    "snapshots": "--snapshots-days",
    "test_dirs": "--test-dirs-days",
}

# 顶层永不触碰的条目(白名单扫描不会进入,这里再作为第二道保护)
PROTECTED_TOP = {
    "data.sqlite3",
    "data.sqlite3-wal",
    "data.sqlite3-shm",
    "data.sqlite3-journal",
    "backfill.sqlite3",
    "ledger",
    "history",
    "settings",
    "reports",
    "knowledge",
    "uploads",
    "portal.log",
}
PROTECTED_NAMES = {
    "api.token",
    "access.token",
    "exa-key.json",
    "tdx-api-key.json",
    "tdx-mcp-api-key.txt",
    ".env",
}
PROTECTED_SUFFIXES = (".token", ".key", ".pem")
MB = 1024 * 1024


@dataclass(frozen=True)
class Candidate:
    path: Path
    category: str
    root: Path
    size: int
    mtime: float


@dataclass
class ScanResult:
    files: list[Candidate]
    skipped_symlinks: int = 0
    skipped_protected: int = 0
    skipped_non_regular: int = 0


def _is_protected(path: Path, data_root: Path) -> bool:
    try:
        rel = path.relative_to(data_root)
    except ValueError:
        return True
    parts = rel.parts
    if not parts:
        return True
    if parts[0] in PROTECTED_TOP:
        return True
    name = path.name
    if name in PROTECTED_NAMES:
        return True
    if name.endswith(PROTECTED_SUFFIXES):
        return True
    if name == "data.sqlite3" or name.startswith("data.sqlite3-") or name == "backfill.sqlite3":
        return True
    return False


def _scan_tree(root: Path, category: str, data_root: Path, out: ScanResult) -> None:
    """递归收集 root 下的普通文件。不跟随任何符号链接。"""
    try:
        root_st = os.lstat(root)
    except OSError:
        return
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        if stat.S_ISLNK(root_st.st_mode):
            out.skipped_symlinks += 1
        return
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            p = Path(entry.path)
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode):
                out.skipped_symlinks += 1
                continue
            if stat.S_ISDIR(st.st_mode):
                stack.append(p)
                continue
            if not stat.S_ISREG(st.st_mode):
                out.skipped_non_regular += 1
                continue
            if _is_protected(p, data_root):
                out.skipped_protected += 1
                continue
            out.files.append(Candidate(path=p, category=category, root=root, size=st.st_size, mtime=st.st_mtime))


def _direct_children(directory: Path, data_root: Path, out: ScanResult) -> list[Path]:
    try:
        st = os.lstat(directory)
    except OSError:
        return []
    if stat.S_ISLNK(st.st_mode):
        out.skipped_symlinks += 1
        return []
    if not stat.S_ISDIR(st.st_mode):
        return []
    children: list[Path] = []
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return []
    for entry in entries:
        try:
            estr = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        if stat.S_ISLNK(estr.st_mode):
            out.skipped_symlinks += 1
            continue
        children.append(Path(entry.path))
    return children


def scan_data_root(data_root: Path) -> ScanResult:
    """只按白名单结构收集可清理的普通文件。"""
    out = ScanResult(files=[])
    # .local/mcp/<session>/raw 与 fetch
    mcp = data_root / "mcp"
    if _is_safe_directory(mcp, data_root):
        for session in _direct_children(mcp, data_root, out):
            if not session.is_dir() or session.is_symlink():
                continue
            _scan_tree(session / "raw", "mcp_raw", data_root, out)
            _scan_tree(session / "fetch", "mcp_fetch", data_root, out)
    elif os.path.lexists(mcp):
        st = os.lstat(mcp)
        if stat.S_ISLNK(st.st_mode):
            out.skipped_symlinks += 1
    # 其它固定目录
    for name, category in (("logs", "logs"), ("runs", "runs"), ("snapshots", "snapshots")):
        _scan_tree(data_root / name, category, data_root, out)
    # .local/tdx-mcp-test*
    if _is_safe_directory(data_root, data_root):
        try:
            entries = list(os.scandir(data_root))
        except OSError:
            entries = []
        for entry in entries:
            if not entry.name.startswith("tdx-mcp-test"):
                continue
            p = Path(entry.path)
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode):
                out.skipped_symlinks += 1
                continue
            if stat.S_ISDIR(st.st_mode):
                _scan_tree(p, "test_dirs", data_root, out)
            elif stat.S_ISREG(st.st_mode):
                if _is_protected(p, data_root):
                    out.skipped_protected += 1
                else:
                    out.files.append(Candidate(path=p, category="test_dirs", root=data_root, size=st.st_size, mtime=st.st_mtime))
    return out


def _is_safe_directory(path: Path, data_root: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return False
    try:
        real_root = data_root.resolve()
        real_path = path.resolve()
        return os.path.commonpath([str(real_root), str(real_path)]) == str(real_root)
    except (OSError, ValueError):
        return False


def plan_deletions(
    candidates: Iterable[Candidate],
    *,
    now: float,
    retention_days: Mapping[str, float],
    max_total_mb: float = 0.0,
) -> list[Candidate]:
    """按保留天数 + 总量预算选出要删的文件(返回按路径排序)。"""
    files = list(candidates)
    for category, days in retention_days.items():
        if days < 0:
            raise ValueError(f"保留天数不能为负:{category}={days}")
    planned: set[Path] = set()
    for c in files:
        days = float(retention_days.get(c.category, 0))
        if c.mtime < now - days * 86400.0:
            planned.add(c.path)
    budget_bytes = max_total_mb * MB if max_total_mb and max_total_mb > 0 else None
    if budget_bytes is not None:
        remaining = sum(c.size for c in files if c.path not in planned)
        if remaining > budget_bytes:
            for c in sorted((x for x in files if x.path not in planned), key=lambda x: (x.mtime, str(x.path))):
                if remaining <= budget_bytes:
                    break
                planned.add(c.path)
                remaining -= c.size
    return sorted((c for c in files if c.path in planned), key=lambda x: str(x.path))


def _safe_unlink(c: Candidate, data_root: Path) -> str:
    """删除前再核对一次;返回 deleted / gone / skipped_symlink / skipped_protected / skipped_escape / skipped_non_regular。"""
    path = c.path
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "gone"
    except OSError:
        return "error"
    if stat.S_ISLNK(st.st_mode):
        return "skipped_symlink"
    if not stat.S_ISREG(st.st_mode):
        return "skipped_non_regular"
    if _is_protected(path, data_root):
        return "skipped_protected"
    try:
        real_root = Path(c.root).resolve()
        real_path = path.resolve()
        if os.path.commonpath([str(real_root), str(real_path)]) != str(real_root):
            return "skipped_escape"
        if os.path.commonpath([str(data_root.resolve()), str(real_path)]) != str(data_root.resolve()):
            return "skipped_escape"
    except (OSError, ValueError):
        return "skipped_escape"
    try:
        os.unlink(path)
        return "deleted"
    except FileNotFoundError:
        return "gone"
    except OSError:
        return "error"


def _empty_category() -> dict[str, int]:
    return {
        "scanned_files": 0,
        "scanned_bytes": 0,
        "planned_files": 0,
        "planned_bytes": 0,
        "deleted_files": 0,
        "deleted_bytes": 0,
    }


def run_cleanup(
    data_root: Path,
    *,
    apply: bool = False,
    retention_days: Mapping[str, float] | None = None,
    max_total_mb: float = 0.0,
    now: float | None = None,
) -> dict[str, Any]:
    """执行一次扫描/计划/可选删除,返回聚合统计。不打印任何文件名或文件内容。"""
    root = Path(data_root)
    if not root.exists() or not root.is_dir() or root.is_symlink():
        raise ValueError("数据目录不存在、不是目录或是符号链接")
    if root.name != ".local":
        raise ValueError("--data-root 必须指向名为 .local 的数据目录")
    now_ts = time.time() if now is None else float(now)
    days = {**DEFAULT_RETENTION_DAYS, **(dict(retention_days) if retention_days else {})}
    scan = scan_data_root(root)
    planned = plan_deletions(scan.files, now=now_ts, retention_days=days, max_total_mb=max_total_mb)

    by_cat: dict[str, dict[str, int]] = {c: _empty_category() for c in CATEGORIES}
    for c in scan.files:
        by_cat[c.category]["scanned_files"] += 1
        by_cat[c.category]["scanned_bytes"] += c.size
    for c in planned:
        by_cat[c.category]["planned_files"] += 1
        by_cat[c.category]["planned_bytes"] += c.size

    result: dict[str, Any] = {
        "mode": "apply" if apply else "dry-run",
        "data_root": str(root),
        "retention_days": days,
        "max_total_mb": max_total_mb,
        "scanned_files": len(scan.files),
        "scanned_bytes": sum(c.size for c in scan.files),
        "planned_files": len(planned),
        "planned_bytes": sum(c.size for c in planned),
        "deleted_files": 0,
        "deleted_bytes": 0,
        "skipped_symlinks": scan.skipped_symlinks,
        "skipped_protected": scan.skipped_protected,
        "skipped_non_regular": scan.skipped_non_regular,
        "delete_skipped": 0,
        "errors": 0,
        "by_category": by_cat,
    }
    if apply:
        for c in planned:
            outcome = _safe_unlink(c, root)
            if outcome == "deleted":
                result["deleted_files"] += 1
                result["deleted_bytes"] += c.size
                by_cat[c.category]["deleted_files"] += 1
                by_cat[c.category]["deleted_bytes"] += c.size
            elif outcome == "gone":
                continue
            elif outcome == "error":
                result["errors"] += 1
            else:
                result["delete_skipped"] += 1
    return result


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="清理本机 .local 中可再生的缓存文件(默认 dry-run;显式 --apply 才删除)。永不触碰台账/交易/持仓/交割单/密钥/数据主库/历史原包。",
    )
    p.add_argument("--data-root", default=str(DEFAULT_DATA_ROOT), help="数据目录(默认项目 .local;必须是名为 .local 的目录)")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="只统计不删除(默认)")
    mode.add_argument("--apply", action="store_true", help="真正删除选中的文件")
    p.add_argument("--raw-days", type=float, default=DEFAULT_RETENTION_DAYS["mcp_raw"], help="mcp/<session>/raw 保留天数(默认 7)")
    p.add_argument("--fetch-days", type=float, default=DEFAULT_RETENTION_DAYS["mcp_fetch"], help="mcp/<session>/fetch 保留天数(默认 14)")
    p.add_argument("--logs-days", type=float, default=DEFAULT_RETENTION_DAYS["logs"], help="logs 保留天数(默认 14)")
    p.add_argument("--runs-days", type=float, default=DEFAULT_RETENTION_DAYS["runs"], help="runs 保留天数(默认 30)")
    p.add_argument("--snapshots-days", type=float, default=DEFAULT_RETENTION_DAYS["snapshots"], help="旧 snapshots 文件保留天数(默认 30)")
    p.add_argument("--test-dirs-days", type=float, default=DEFAULT_RETENTION_DAYS["test_dirs"], help="tdx-mcp-test* 临时目录文件保留天数(默认 7)")
    p.add_argument("--max-total-mb", type=float, default=0.0, help="白名单目录总量上限(MB;<=0 关闭;超出时从最旧文件开始删)")
    p.add_argument("--json", action="store_true", help="输出 JSON 统计(仍只有聚合数,不含文件名/内容)")
    return p


def main(argv: list[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    data_root = Path(args.data_root)
    if not data_root.exists() or not data_root.is_dir() or data_root.is_symlink() or data_root.name != ".local":
        parser.error("--data-root 必须指向已存在、非符号链接且名为 .local 的目录")
    for flag, value in (("--raw-days", args.raw_days), ("--fetch-days", args.fetch_days), ("--logs-days", args.logs_days),
                        ("--runs-days", args.runs_days), ("--snapshots-days", args.snapshots_days),
                        ("--test-dirs-days", args.test_dirs_days)):
        if value < 0:
            parser.error(f"{flag} 不能为负")
    retention = {
        "mcp_raw": args.raw_days,
        "mcp_fetch": args.fetch_days,
        "logs": args.logs_days,
        "runs": args.runs_days,
        "snapshots": args.snapshots_days,
        "test_dirs": args.test_dirs_days,
    }
    result = run_cleanup(
        data_root,
        apply=bool(args.apply),
        retention_days=retention,
        max_total_mb=float(args.max_total_mb),
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    else:
        print(f"mode: {result['mode']}" + (" (use --apply to delete)" if not args.apply else ""))
        print(f"scanned: {result['scanned_files']} files / {result['scanned_bytes']} bytes")
        print(f"planned: {result['planned_files']} files / {result['planned_bytes']} bytes")
        print(f"deleted: {result['deleted_files']} files / {result['deleted_bytes']} bytes")
        cats = ", ".join(
            f"{cat}={d['planned_files']}/{d['scanned_files']}"
            for cat, d in result["by_category"].items()
        )
        print(f"by_category (planned/scanned): {cats}")
        print(f"skipped: symlinks={result['skipped_symlinks']} protected={result['skipped_protected']} non_regular={result['skipped_non_regular']}")
        print(f"errors: {result['errors']} delete_skipped: {result['delete_skipped']}")
    return 1 if result["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
