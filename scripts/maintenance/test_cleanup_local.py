"""cleanup_local.py 的安全与行为测试:临时目录,不触碰真实 .local。"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "cleanup_local.py"
sys.path.insert(0, str(HERE))
import cleanup_local  # noqa: E402


def _write(path: Path, data: bytes, *, age_days: float, now: float) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    ts = now - age_days * 86400.0
    os.utime(path, (ts, ts))
    return path


def _fixture(tmp_path: Path, now: float) -> tuple[Path, dict[str, Path]]:
    root = tmp_path / ".local"
    root.mkdir()
    p = {
        "raw_old": _write(root / "mcp" / "s1" / "raw" / "old.json", b"raw-old", age_days=10, now=now),
        "raw_new": _write(root / "mcp" / "s1" / "raw" / "new.json", b"raw-new", age_days=1, now=now),
        "raw_protected": _write(root / "mcp" / "s1" / "raw" / "exa-key.json", b"secret", age_days=99, now=now),
        "fetch_old": _write(root / "mcp" / "s1" / "fetch" / "old.json", b"fetch-old", age_days=20, now=now),
        "other_old": _write(root / "mcp" / "s1" / "notes" / "keep.txt", b"keep", age_days=99, now=now),
        "logs_old": _write(root / "logs" / "old.log", b"log-old", age_days=20, now=now),
        "logs_new": _write(root / "logs" / "new.log", b"log-new", age_days=1, now=now),
        "logs_protected": _write(root / "logs" / "api.token", b"token", age_days=99, now=now),
        "runs_old": _write(root / "runs" / "r1" / "old.json", b"run-old", age_days=40, now=now),
        "runs_new": _write(root / "runs" / "r1" / "new.json", b"run-new", age_days=1, now=now),
        "snap_old": _write(root / "snapshots" / "old.json", b"snap-old", age_days=40, now=now),
        "snap_new": _write(root / "snapshots" / "new.json", b"snap-new", age_days=1, now=now),
        "tdx_old": _write(root / "tdx-mcp-test2" / "raw" / "old.json", b"tdx-old", age_days=10, now=now),
        "tdx_new": _write(root / "tdx-mcp-test2" / "raw" / "new.json", b"tdx-new", age_days=1, now=now),
        # 白名单外 + 明确受保护的位置:永远不能删
        "db": _write(root / "data.sqlite3", b"sqlite", age_days=999, now=now),
        "ledger": _write(root / "ledger" / "trade.json", b"personal", age_days=999, now=now),
        "history": _write(root / "history" / "pack-20261224-v2" / "lhb.db", b"pack", age_days=999, now=now),
        "backfill": _write(root / "backfill.sqlite3", b"backfill", age_days=999, now=now),
        "api_token": _write(root / "api.token", b"token", age_days=999, now=now),
        "exa": _write(root / "exa-key.json", b"key", age_days=999, now=now),
        "tdx_key": _write(root / "tdx-api-key.json", b"key", age_days=999, now=now),
        "settings": _write(root / "settings" / "ui.json", b"settings", age_days=999, now=now),
        "reports": _write(root / "reports" / "report.md", b"personal report", age_days=999, now=now),
        "unknown": _write(root / "logs-other" / "old.log", b"other", age_days=999, now=now),
    }
    outside = tmp_path / "outside.txt"
    outside.write_text("outside", encoding="utf-8")
    os.utime(outside, (now - 999 * 86400, now - 999 * 86400))
    p["outside"] = outside
    # 符号链接:不跟随、不删除链接本身
    os.symlink(outside, root / "logs" / "link-out.log")
    os.symlink(root / "ledger", root / "logs" / "link-ledger")
    return root, p


def _retention() -> dict[str, float]:
    return {"mcp_raw": 7, "mcp_fetch": 14, "logs": 14, "runs": 30, "snapshots": 30, "test_dirs": 7}


def test_dry_run_plans_but_deletes_nothing(tmp_path: Path) -> None:
    now = 1_800_000_000.0
    root, p = _fixture(tmp_path, now)
    res = cleanup_local.run_cleanup(root, apply=False, retention_days=_retention(), now=now)
    assert res["mode"] == "dry-run"
    assert res["planned_files"] == 6  # raw/fetch/logs/runs/snap/tdx old
    assert res["deleted_files"] == 0 and res["deleted_bytes"] == 0
    for path in p.values():
        assert path.exists(), f"dry-run 不能删除 {path}"
    assert res["by_category"]["mcp_raw"]["planned_files"] == 1
    assert res["by_category"]["mcp_raw"]["scanned_files"] == 2  # 受保护密钥没计入 scanned
    assert res["by_category"]["mcp_fetch"]["planned_files"] == 1
    assert res["by_category"]["logs"]["planned_files"] == 1
    assert res["by_category"]["runs"]["planned_files"] == 1
    assert res["by_category"]["snapshots"]["planned_files"] == 1
    assert res["by_category"]["test_dirs"]["planned_files"] == 1
    assert res["skipped_symlinks"] >= 2
    assert res["skipped_protected"] >= 1


def test_apply_only_deletes_expired_whitelisted_regular_files(tmp_path: Path) -> None:
    now = 1_800_000_000.0
    root, p = _fixture(tmp_path, now)
    res = cleanup_local.run_cleanup(root, apply=True, retention_days=_retention(), now=now)
    assert res["deleted_files"] == 6
    assert res["errors"] == 0
    for key in ("raw_old", "fetch_old", "logs_old", "runs_old", "snap_old", "tdx_old"):
        assert not p[key].exists(), f"应删除过期白名单文件 {key}"
    for key in ("raw_new", "logs_new", "runs_new", "snap_new", "tdx_new", "other_old", "unknown",
                "db", "ledger", "history", "backfill", "api_token", "exa", "tdx_key", "settings",
                "reports", "raw_protected", "logs_protected", "outside"):
        assert p[key].exists(), f"必须保留 {key}"
    assert (root / "logs" / "link-out.log").is_symlink()
    assert (root / "logs" / "link-ledger").is_symlink()


def test_apply_ignores_symlinked_data_root_and_rejects_wrong_name(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        cleanup_local.run_cleanup(tmp_path / "not-local", apply=False, now=time.time())
    real = tmp_path / ".local"
    real.mkdir()
    link = tmp_path / "link-local"
    link.symlink_to(real, target_is_directory=True)
    with pytest.raises(ValueError):
        cleanup_local.run_cleanup(link, apply=False, now=time.time())


def test_max_total_mb_trims_oldest_even_within_retention(tmp_path: Path) -> None:
    now = 1_800_000_000.0
    root = tmp_path / ".local"
    root.mkdir()
    # 3 个 600 字节文件,均在保留期内;总 1800 字节,预算 1049 字节 -> 删最旧 2 个,留最新 1 个
    a = _write(root / "logs" / "a.log", b"a" * 600, age_days=30, now=now)
    b = _write(root / "logs" / "b.log", b"b" * 600, age_days=20, now=now)
    c = _write(root / "logs" / "c.log", b"c" * 600, age_days=10, now=now)
    days = {k: 3650 for k in _retention()}
    dry = cleanup_local.run_cleanup(root, apply=False, retention_days=days, max_total_mb=0.001, now=now)
    assert [x.name for x in (a, b, c) if x.exists()] == ["a.log", "b.log", "c.log"]
    assert dry["planned_files"] == 2
    res = cleanup_local.run_cleanup(root, apply=True, retention_days=days, max_total_mb=0.001, now=now)
    assert res["deleted_files"] == 2
    assert not a.exists() and not b.exists() and c.exists()


def test_cli_defaults_to_dry_run_json_aggregate_and_apply(tmp_path: Path) -> None:
    now = time.time()
    root, p = _fixture(tmp_path, now)
    cmd = [sys.executable, str(SCRIPT), "--data-root", str(root), "--json"]
    dry = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(dry.stdout)
    assert data["mode"] == "dry-run" and data["deleted_files"] == 0
    assert data["planned_files"] == 6
    assert p["raw_old"].exists() and p["ledger"].exists()
    # 不泄漏文件名/内容
    assert "old.json" not in dry.stdout and "personal" not in dry.stdout
    applied = subprocess.run(cmd + ["--apply"], capture_output=True, text=True, check=True)
    data2 = json.loads(applied.stdout)
    assert data2["mode"] == "apply" and data2["deleted_files"] == 6
    assert not p["raw_old"].exists() and p["ledger"].exists() and p["db"].exists()
