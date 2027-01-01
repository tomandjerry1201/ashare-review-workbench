#!/usr/bin/env python3
"""daily_update_runner.sh 离线测试：临时 DB + fake systemctl/curl/df/daily_update CLI。

覆盖:
- core 成功才停服务并切换（备份/权限/保留策略/锁/清理）；
- CLI 失败/partial/validation failed/summary 损坏不切换，服务不被停，生产库不变；
- 健康检查失败自动回滚并重启校验；回滚后健康仍失败输出恢复指引；
- --no-swap 不碰服务与健康检查；
- dry-run / check / plan noop / lhb not_ready / lhb waiting / calendar_uncovered；
- 磁盘不足、runner 并发锁、stop 失败、timeout、stale staging 清理；
- 不打印 token / TDX key，staging CLI 环境不带 ASTOCK_HISTORY_LOCK_FILE。
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
RUNNER = REPO_ROOT / "scripts" / "astock" / "daily_update_runner.sh"
NODE_BIN = shutil.which("node") or "/usr/bin/node"
BACKUP_RE = re.compile(r"^astock\.db\.bak-\d{8}-\d{6}(-.+)?$")

FAKE_SYSTEMCTL = r'''#!/usr/bin/env python3
import json, os, sys, pathlib
d = pathlib.Path(os.environ["FAKE_SYSTEMCTL_DIR"])
state_file = d / "service_state"
count_file = d / "start_count"
calls = d / "calls.log"
cmd = sys.argv[1] if len(sys.argv) > 1 else ""
unit = sys.argv[2] if len(sys.argv) > 2 else ""
if cmd in ("stop", "start"):
    with calls.open("a") as f:
        f.write(f"{cmd} {unit}\n")
if cmd == "stop":
    if os.environ.get("FAKE_SYSTEMCTL_FAIL_STOP") == "1":
        print("stop failed", file=sys.stderr)
        sys.exit(1)
    state_file.write_text(os.environ.get("FAKE_SYSTEMCTL_STOP_LEAVES", "inactive"))
    lock_on_stop = os.environ.get("FAKE_SYSTEMCTL_LOCK_ON_STOP")
    if lock_on_stop:
        pathlib.Path(lock_on_stop).write_text(json.dumps({
            "version": 1, "pid": 999999, "host": "test", "purpose": "external maintenance",
            "started_at": "2026-12-29T00:00:00Z", "expires_at": "2099-01-01T00:00:00Z",
            "token": "fake-external-lock-token", "db_path": "",
        }) + "\n")
    modify_on_stop = os.environ.get("FAKE_SYSTEMCTL_MODIFY_ON_STOP")
    if modify_on_stop:
        with open(modify_on_stop, "ab") as f:
            f.write(b"|external|")
    sys.exit(0)
if cmd == "start":
    if os.environ.get("FAKE_SYSTEMCTL_START_ALWAYS_FAIL") == "1":
        print("start failed", file=sys.stderr)
        sys.exit(1)
    once = d / "failed_once"
    if os.environ.get("FAKE_SYSTEMCTL_FAIL_START_ONCE") == "1" and not once.exists():
        once.write_text("1")
        print("start failed once", file=sys.stderr)
        sys.exit(1)
    n = int(count_file.read_text().strip() or "0") if count_file.exists() else 0
    n += 1
    count_file.write_text(str(n))
    state_file.write_text("active")
    clear_count = os.environ.get("FAKE_SYSTEMCTL_CLEAR_ON_START_COUNT")
    clear_file = os.environ.get("FAKE_SYSTEMCTL_CLEAR_FILE")
    if clear_count and clear_file and n >= int(clear_count):
        try:
            pathlib.Path(clear_file).unlink()
        except FileNotFoundError:
            pass
    sys.exit(0)
if cmd == "is-active":
    st = state_file.read_text().strip() if state_file.exists() else "inactive"
    print(st)
    sys.exit(0 if st == "active" else 3)
if cmd == "--version":
    print("fake systemctl")
    sys.exit(0)
print(f"fake systemctl unsupported: {cmd}", file=sys.stderr)
sys.exit(1)
'''

FAKE_CURL = r'''#!/usr/bin/env python3
import os, sys, pathlib
args = sys.argv[1:]
url = args[-1] if args else ""
out = None
for i, a in enumerate(args):
    if a == "--output" and i + 1 < len(args):
        out = args[i + 1]
log = os.environ.get("FAKE_CURL_LOG")
if log:
    with open(log, "a") as f:
        f.write(url + "\n")
if url.endswith("/health/ready"):
    mode = os.environ.get("FAKE_READY_MODE", "")
    fail_file = os.environ.get("FAKE_READY_FAIL_FILE")
    fail = mode == "not_ready" or os.environ.get("FAKE_READY_FAIL_ALWAYS") == "1" or (fail_file and pathlib.Path(fail_file).exists())
    if fail:
        code = "503"
        body = '{"ok":false,"status":"not_ready","checks":{"sqlite":{"status":"fail","detail":"busy"},"history_duckdb":{"status":"warn","detail":"degraded_locked"}}}'
    elif mode == "degraded":
        code = "200"
        body = '{"ok":true,"status":"degraded","checks":{"sqlite":{"status":"ok"},"history_duckdb":{"status":"warn","detail":"degraded_locked"}}}'
    else:
        code = "200"
        body = '{"ok":true,"status":"ready","checks":{"sqlite":{"status":"ok"},"history_duckdb":{"status":"ok","state":"uninitialized"}}}'
elif url.endswith("/health"):
    if os.environ.get("FAKE_HEALTH_FAIL_ALWAYS") == "1":
        code = "500"
        body = '{"ok":false}'
    else:
        code = "200"
        body = '{"ok":true,"version":"test"}'
else:
    code = "404"
    body = "{}"
if out:
    pathlib.Path(out).write_text(body)
sys.stdout.write(code)
'''

FAKE_DF = r'''#!/usr/bin/env python3
import os
avail = os.environ.get("FAKE_DF_AVAIL_KB", "999999999")
print("Filesystem 1024-blocks Used Available Capacity Mounted on")
print(f"fakefs 1000000 0 {avail} 1% /")
'''

FAKE_CP = r'''#!/usr/bin/env python3
import os, pathlib, shutil, sys
args = [a for a in sys.argv[1:] if a != "--"]
if len(args) < 2:
    sys.exit(2)
src, dst = pathlib.Path(args[-2]), pathlib.Path(args[-1])
mode = os.environ.get("FAKE_CP_MODE", "normal")
if mode == "fail":
    print("fake cp failed", file=sys.stderr)
    sys.exit(1)
if mode == "truncate":
    data = src.read_bytes()
    dst.write_bytes(data[: max(0, len(data) // 2)])
    sys.exit(0)
if mode == "modify_source":
    data = src.read_bytes() + b"|duringcopy|"
    src.write_bytes(data)
    dst.write_bytes(data)
    sys.exit(0)
shutil.copyfile(src, dst)
sys.exit(0)
'''

FAKE_CLI = r'''#!/usr/bin/env node
import fs from "node:fs";

const argv = process.argv.slice(2);
let db = "";
let dryRun = false;
let stages = "";
let start = "";
let end = "";
let workDir = "";
let now = "";
let force = false;
let noBackup = false;
let maxWindow = "";
let python = "";
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  switch (a) {
    case "--db": db = argv[++i] ?? ""; break;
    case "--dry-run": dryRun = true; break;
    case "--stages": stages = argv[++i] ?? ""; break;
    case "--start": start = argv[++i] ?? ""; break;
    case "--end": end = argv[++i] ?? ""; break;
    case "--work-dir": workDir = argv[++i] ?? ""; break;
    case "--now": now = argv[++i] ?? ""; break;
    case "--force": force = true; break;
    case "--no-backup": noBackup = true; break;
    case "--max-window-days": maxWindow = argv[++i] ?? ""; break;
    case "--python": python = argv[++i] ?? ""; break;
    default: break;
  }
}

const observe = process.env.FAKE_CLI_OBSERVE;
if (observe) {
  fs.appendFileSync(
    observe,
    JSON.stringify({
      db,
      dry_run: dryRun,
      stages,
      start,
      end,
      work_dir: workDir,
      now,
      force,
      no_backup: noBackup,
      max_window_days: maxWindow,
      python,
      lock_env: process.env.ASTOCK_HISTORY_LOCK_FILE ?? null,
      tdx_key: process.env.TDX_API_KEY ?? null,
      fetch_concurrency: process.env.VRA_FETCH_CONCURRENCY ?? null,
      throttle: process.env.VRA_HTTP_CROSS_PROCESS_THROTTLE ?? null,
      args: argv,
    }) + "\n",
  );
}

const validationOk = { status: "ok", checks: [], errors: [], anomalies: [] };
const validationWarn = {
  status: "warn",
  checks: [],
  errors: [],
  anomalies: [{ code: "backup_skipped", message: "--no-backup 显式跳过首次写库前备份" }],
};

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

if (dryRun) {
  const planExit = process.env.FAKE_PLAN_EXIT;
  if (planExit) {
    process.stderr.write("fake plan failure\n");
    process.exit(Number(planExit));
  }
  const mode = process.env.FAKE_PLAN_MODE || "work";
  let summary;
  if (mode === "noop") {
    summary = {
      ok: true, dry_run: true, db, dates: ["2026-12-29"], non_trading_dates: [],
      results: [
        { date: "2026-12-29", stage: "daily", status: "skipped", skip_reason: "already_present", rows_written: 0, written: {}, gaps: [] },
        { date: "2026-12-29", stage: "ref", status: "planned", rows_written: 0, written: {}, gaps: [], details: { action: "skip_existing" } },
      ],
      validation: { status: "skipped", checks: [], errors: [], anomalies: [] },
      exit_code: 0,
    };
  } else if (mode === "calendar_uncovered") {
    summary = {
      ok: true, dry_run: true, db, dates: [], non_trading_dates: [],
      results: [
        { date: "2026-12-29", stage: "lhb", status: "skipped", skip_reason: "calendar_uncovered", rows_written: 0, written: {}, gaps: [{ code: "calendar_uncovered", message: "交易日历未覆盖" }] },
      ],
      validation: { status: "skipped", checks: [], errors: [], anomalies: [] },
      exit_code: 0,
    };
  } else if (mode === "lhb_waiting") {
    summary = {
      ok: true, dry_run: true, db, dates: ["2026-12-29"], non_trading_dates: [],
      results: [
        { date: "2026-12-29", stage: "lhb", status: "planned", rows_written: 0, written: {}, gaps: [{ code: "lhb_before_publish_time", message: "当前 < 17:05" }], details: { action: "would_wait_until_17:05" } },
      ],
      validation: { status: "skipped", checks: [], errors: [], anomalies: [] },
      exit_code: 0,
    };
  } else {
    summary = {
      ok: true, dry_run: true, db, dates: ["2026-12-29"], non_trading_dates: [],
      results: [
        { date: "2026-12-29", stage: "daily", status: "planned", rows_written: 0, written: {}, gaps: [] },
      ],
      validation: { status: "skipped", checks: [], errors: [], anomalies: [] },
      exit_code: 0,
    };
  }
  emit(summary);
  process.exit(0);
}

const mode = process.env.FAKE_UPDATE_MODE || "ok";
const sleepMs = Number(process.env.FAKE_UPDATE_SLEEP_MS || "0");
if (Number.isFinite(sleepMs) && sleepMs > 0) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
}
if (process.env.FAKE_UPDATE_STDERR) process.stderr.write(`${process.env.FAKE_UPDATE_STDERR}\n`);

function mutate() {
  if (process.env.FAKE_MUTATE === "0") return;
  fs.appendFileSync(db, "|updated|");
}

const base = { dry_run: false, db, dates: ["2026-12-29"], non_trading_dates: [], stages_requested: [] };

if (mode === "lhb_not_ready") {
  emit({
    ok: false, ...base,
    results: [{ date: "2026-12-29", stage: "lhb", status: "not_ready", rows_written: 0, written: {}, gaps: [{ code: "lhb_not_published_yet", message: "未到日终确认时点" }] }],
    validation: validationOk,
    exit_code: 3,
  });
  process.exit(3);
} else if (mode === "failed") {
  emit({
    ok: false, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "failed", rows_written: 0, written: {}, gaps: [{ code: "daily_fetch_failed", message: "fake failure" }] }],
    validation: validationOk,
    exit_code: 3,
  });
  process.exit(3);
} else if (mode === "partial") {
  emit({
    ok: false, ...base,
    results: [{ date: "2026-12-29", stage: "pools", status: "partial", rows_written: 1, written: { zt_pool: 1 }, gaps: [] }],
    validation: validationOk,
    exit_code: 3,
  });
  process.exit(3);
} else if (mode === "validation_failed") {
  mutate();
  emit({
    ok: false, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "ok", rows_written: 7, written: { daily: 7 }, gaps: [] }],
    validation: { status: "failed", checks: [], errors: [{ code: "x", message: "bad" }], anomalies: [] },
    exit_code: 3,
  });
  process.exit(3);
} else if (mode === "validation_failed_zeroexit") {
  mutate();
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "ok", rows_written: 7, written: { daily: 7 }, gaps: [] }],
    validation: { status: "failed", checks: [], errors: [{ code: "x", message: "bad" }], anomalies: [] },
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "exit1") {
  process.stderr.write("fake fatal\n");
  process.exit(1);
} else if (mode === "exit2") {
  process.stderr.write("fake param error\n");
  process.exit(2);
} else if (mode === "summary_garbage") {
  process.stdout.write("not-json");
  process.exit(0);
} else if (mode === "ok_nochange") {
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "skipped", skip_reason: "already_present", rows_written: 0, written: {}, gaps: [] }],
    validation: validationOk,
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "marker_refresh") {
  mutate();
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "skipped", skip_reason: "already_present_marker_refreshed", rows_written: 0, written: {}, gaps: [] }],
    validation: validationOk,
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "migration_only") {
  mutate();
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "skipped", skip_reason: "already_present", rows_written: 0, written: {}, gaps: [] }],
    migration: { dry_run: false, created_metadata_tables: [], created_tables: ["new_table"], existing_tables: [], inserted_catalog: [], existing_catalog: [] },
    validation: validationOk,
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "calendar_marker_refresh") {
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "calendar", status: "skipped", skip_reason: "already_present_marker_refreshed", rows_written: 0, written: {}, gaps: [], details: { marker_refreshed: true, is_trading_day: true } }],
    validation: validationOk,
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "validation_missing_zeroexit") {
  mutate();
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "ok", rows_written: 7, written: { daily: 7 }, gaps: [] }],
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "holiday_noop") {
  const day = end || "2026-12-29";
  emit({
    ok: true, ...base, dates: [], non_trading_dates: [day],
    results: [
      { date: day, stage: "calendar", status: "skipped", skip_reason: "non_trading_day", rows_written: 0, written: {}, gaps: [], details: { is_trading_day: false } },
      { date: day, stage: "lhb", status: "skipped", skip_reason: "non_trading_day", rows_written: 0, written: {}, gaps: [] },
    ],
    validation: validationOk,
    exit_code: 0,
  });
  process.exit(0);
} else if (mode === "holiday_calendar_write") {
  mutate();
  const day = end || "2026-12-29";
  emit({
    ok: true, ...base, dates: ["2026-09-30"], non_trading_dates: [day],
    results: [
      { date: "2026-09-30", stage: "lhb", status: "skipped", skip_reason: "already_complete", rows_written: 0, written: {}, gaps: [] },
      { date: day, stage: "calendar", status: "ok", rows_written: 1, written: { trading_calendar: 1 }, gaps: [], details: { inserted: true } },
      { date: day, stage: "lhb", status: "skipped", skip_reason: "non_trading_day", rows_written: 0, written: {}, gaps: [] },
    ],
    validation: validationOk,
    exit_code: 0,
  });
  process.exit(0);
} else {
  mutate();
  emit({
    ok: true, ...base,
    results: [{ date: "2026-12-29", stage: "daily", status: "ok", rows_written: 7, written: { daily: 7 }, gaps: [] }],
    validation: validationWarn,
    backup: { path: null, created: false, reused: false, skipped: true, reason: "--no-backup" },
    exit_code: 0,
  });
  process.exit(0);
}
'''


def _write_exec(path: Path, content: str) -> Path:
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


class RunnerHarness:
    def __init__(self, tmp_path: Path):
        self.tmp = tmp_path
        self.db_dir = tmp_path / "db"
        self.db_dir.mkdir(mode=0o700, parents=True)
        self.db = self.db_dir / "astock.db"
        self.original = b"ORIGINAL_DB_BYTES\n" * 100
        self.db.write_bytes(self.original)
        self.db.chmod(0o600)
        self.state_base = tmp_path / "vra-state"
        self.state_base.mkdir(mode=0o700, parents=True)
        self.state_dir = self.state_base / "daily-update"
        self.data_root = tmp_path / "data-root"
        self.data_root.mkdir(mode=0o700, parents=True)
        self.token = "test-fixture-token-0123456789abcdef"
        self.token_file = self.data_root / "api.token"
        self.token_file.write_text(self.token + "\n", encoding="utf-8")
        self.token_file.chmod(0o600)
        self.tdx_key = "TDX:fake-fixture-0001"
        self.tdx_key_file = self.data_root / "tdx-api-key.json"
        self.tdx_key_file.write_text(json.dumps({"apiKey": self.tdx_key}) + "\n", encoding="utf-8")
        self.tdx_key_file.chmod(0o600)
        self.fake_bin = tmp_path / "fake-bin"
        self.fake_bin.mkdir(parents=True)
        self.fake_systemctl = _write_exec(self.fake_bin / "systemctl", FAKE_SYSTEMCTL)
        self.fake_curl = _write_exec(self.fake_bin / "curl", FAKE_CURL)
        self.fake_df = _write_exec(self.fake_bin / "df", FAKE_DF)
        self.fake_cp = _write_exec(self.fake_bin / "cp", FAKE_CP)
        self.fake_cli = _write_exec(tmp_path / "fake-daily-update.mjs", FAKE_CLI)
        self.sysctl_dir = tmp_path / "fake-systemctl"
        self.sysctl_dir.mkdir(parents=True)
        (self.sysctl_dir / "service_state").write_text("active")
        (self.sysctl_dir / "start_count").write_text("0")
        self.curl_log = tmp_path / "curl.log"
        self.observe = tmp_path / "cli-observe.jsonl"
        self.extra_env: dict[str, str] = {}

    def run(self, mode: str = "core", *extra_args: str, timeout: float = 30) -> dict:
        env = dict(os.environ)
        prefixes = (
            "DAILY_UPDATE_", "FAKE_", "ASTOCK_", "VRA_", "HEALTH_", "TDX_",
            "BACKFILL_", "BACKUP_", "DISK_", "WORK_", "SERVICE_", "UPDATE_",
            "PLAN_", "RUNNER_", "STAGING_", "RUN_KEEP_", "LOG_KEEP_", "SWAP_",
            "SYSTEMCTL_BIN", "CURL_BIN", "DF_BIN", "CP_BIN", "NODE_BIN", "PYTHON_BIN", "TZ",
        )
        for k in list(env):
            if k.startswith(prefixes):
                env.pop(k, None)
        env.update({
            "TZ": "Asia/Shanghai",
            "DAILY_UPDATE_DB_PATH": str(self.db),
            "DAILY_UPDATE_SERVICE": "ashare-review-workbench.service",
            "SYSTEMCTL_BIN": str(self.fake_systemctl),
            "CURL_BIN": str(self.fake_curl),
            "DF_BIN": str(self.fake_df),
            "CP_BIN": str(self.fake_cp),
            "NODE_BIN": NODE_BIN,
            "PYTHON_BIN": sys.executable,
            "DAILY_UPDATE_CLI": str(self.fake_cli),
            "VRA_STATE_DIR": str(self.state_base),
            "DAILY_UPDATE_STATE_DIR": str(self.state_dir),
            "VRA_DATA_ROOT": str(self.data_root),
            "HEALTH_TOKEN_FILE": str(self.token_file),
            "TDX_KEY_FILE": str(self.tdx_key_file),
            "HEALTH_URL": "http://127.0.0.1:8770/health",
            "READY_URL": "http://127.0.0.1:8770/health/ready",
            "HEALTH_TIMEOUT_SEC": "0",
            "HEALTH_INTERVAL_SEC": "1",
            "HEALTH_REQUEST_TIMEOUT_SEC": "1",
            "SERVICE_STOP_TIMEOUT_SEC": "0",
            "SERVICE_START_TIMEOUT_SEC": "0",
            "DISK_GROWTH_PERCENT": "0",
            "DISK_MARGIN_MB": "0",
            "WORK_MIN_FREE_MB": "0",
            "BACKFILL_WINDOW_DAYS": "3",
            "BACKUP_KEEP_COUNT": "7",
            "BACKUP_KEEP_DAYS": "0",
            "RUNNER_NOW": "2026-12-29T16:05:00+08:00",
            "FAKE_SYSTEMCTL_DIR": str(self.sysctl_dir),
            "FAKE_CURL_LOG": str(self.curl_log),
            "FAKE_CLI_OBSERVE": str(self.observe),
            "FAKE_DF_AVAIL_KB": "999999999",
            "RUNNER_LOCK_WAIT_SEC": "0",
            "ROLLBACK_LOCK_WAIT_SEC": "0",
            "ROLLBACK_LOCK_POLL_SEC": "1",
            "RUNNER_ALLOW_ROOT": "1",
            "STAGING_MAX_AGE_HOURS": "24",
            "RUN_KEEP_DAYS": "0",
            "LOG_KEEP_DAYS": "0",
            "PLAN_TIMEOUT_SEC": "30",
            "UPDATE_TIMEOUT_SEC": "30",
        })
        env.update(self.extra_env)
        cmd = [str(RUNNER), "--mode", mode, *extra_args]
        proc = subprocess.run(cmd, env=env, cwd=str(self.tmp), capture_output=True, text=True, timeout=timeout)
        logs = []
        if (self.state_dir / "logs").exists():
            for p in sorted((self.state_dir / "logs").glob("*.log")):
                logs.append(p.read_text(encoding="utf-8", errors="replace"))
        log_text = "\n".join(logs)
        status_path = self.state_dir / "last-status.json"
        status = json.loads(status_path.read_text(encoding="utf-8")) if status_path.exists() else {}
        observe = []
        if self.observe.exists():
            for line in self.observe.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    observe.append(json.loads(line))
        calls = []
        calls_file = self.sysctl_dir / "calls.log"
        if calls_file.exists():
            calls = [ln for ln in calls_file.read_text(encoding="utf-8").splitlines() if ln.strip()]
        curl_calls = []
        if self.curl_log.exists():
            curl_calls = [ln for ln in self.curl_log.read_text(encoding="utf-8").splitlines() if ln.strip()]
        return {
            "proc": proc,
            "status": status,
            "log_text": log_text,
            "observe": observe,
            "systemctl_calls": calls,
            "curl_calls": curl_calls,
            "all_output": proc.stdout + proc.stderr + log_text,
        }

    def backups(self) -> list[Path]:
        return sorted(p for p in self.db_dir.iterdir() if BACKUP_RE.match(p.name))

    def staging_files(self) -> list[Path]:
        return sorted(p for p in self.db_dir.iterdir() if ".staging-" in p.name)

    def rolledback_files(self) -> list[Path]:
        return sorted(p for p in self.db_dir.iterdir() if ".rolledback-" in p.name)

    def lock_path(self) -> Path:
        return Path(str(self.db) + ".maintenance.lock")

    def assert_secrets_not_in_runner_outputs(self, result: dict) -> None:
        blobs = [result["proc"].stdout, result["proc"].stderr, result["log_text"]]
        for name in ("status.json", "plan.json", "update.json", "update.stderr", "plan.stderr"):
            for run_dir in (self.state_dir / "runs").glob("*"):
                p = run_dir / name
                if p.exists():
                    blobs.append(p.read_text(encoding="utf-8", errors="replace"))
        joined = "\n".join(blobs)
        assert self.token not in joined
        assert self.tdx_key not in joined
        # 清理后不应残留含 token 的临时 curl 配置
        for p in self.tmp.rglob("curl-auth.conf"):
            raise AssertionError(f"curl auth config leaked: {p}")


def test_core_success_swaps_backup_retention_and_permissions(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    # 预置旧备份（6 个 runner 命名 + 1 个 legacy 命名）与陈旧 staging/rolledback
    for i in range(6):
        p = h.db_dir / f"astock.db.bak-2026120{i+1}-01010{i}"
        p.write_bytes(f"old-backup-{i}".encode())
        p.chmod(0o600)
    legacy = h.db_dir / "astock.db.bak-20261220"
    legacy.write_bytes(b"legacy")
    legacy.chmod(0o600)
    stale = h.db_dir / "astock.db.staging-old"
    stale.write_bytes(b"stale")
    stale_wal = h.db_dir / "astock.db.staging-old.wal"
    stale_wal.write_bytes(b"stale-wal")
    stale_lock = h.db_dir / "astock.db.staging-old.maintenance.lock"
    stale_lock.write_bytes(b"stale-lock")
    old = time.time() - 2 * 86400
    os.utime(stale, (old, old))
    os.utime(stale_wal, (old, old))
    os.utime(stale_lock, (old, old))
    fresh_other = h.db_dir / "astock.db.staging-fresh-other"
    fresh_other.write_bytes(b"fresh")

    override_lock = tmp_path / "prod-override.lock"
    h.extra_env.update({
        "BACKUP_KEEP_COUNT": "3",
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "ASTOCK_HISTORY_LOCK_FILE": str(override_lock),
    })
    res = h.run("core")
    proc = res["proc"]
    assert proc.returncode == 0, (proc.stdout, proc.stderr, res["log_text"])
    assert res["status"]["status"] == "swapped"
    assert int(res["status"]["exit_code"]) == 0
    assert res["status"]["backup"].startswith("astock.db.bak-")

    # 生产库内容 = staging 更新后的内容；权限保持 0600；旧内容进入备份
    assert h.db.read_bytes() == h.original + b"|updated|"
    assert (h.db.stat().st_mode & 0o777) == 0o600
    backups = h.backups()
    assert len(backups) == 3, [p.name for p in backups]
    assert legacy.exists()
    assert any(p.read_bytes() == h.original for p in backups)
    assert all((p.stat().st_mode & 0o777) == 0o600 for p in backups)
    # 当前 staging 已 rename；陈旧 staging 被清理；未过期但非当前 staging 保留
    assert not h.staging_files() or [p.name for p in h.staging_files()] == ["astock.db.staging-fresh-other"]
    assert not stale.exists()
    assert not stale_wal.exists()
    assert not stale_lock.exists()
    assert fresh_other.exists()
    assert not h.lock_path().exists()
    assert not override_lock.exists()
    assert "prod_lock_file_override=" in res["log_text"]
    assert (h.sysctl_dir / "service_state").read_text().strip() == "active"
    assert res["systemctl_calls"] == ["stop ashare-review-workbench.service", "start ashare-review-workbench.service"]
    assert any(u.endswith("/health") for u in res["curl_calls"])
    assert any(u.endswith("/health/ready") for u in res["curl_calls"])
    assert (h.state_dir / "runner.lock").stat().st_mode & 0o777 == 0o600
    assert (h.state_dir / "logs").stat().st_mode & 0o777 == 0o700

    # CLI 调用顺序与参数、环境隔离/密钥注入
    assert len(res["observe"]) == 2
    plan_call, update_call = res["observe"]
    assert plan_call["dry_run"] is True and plan_call["db"] == str(h.db)
    assert plan_call["lock_env"] is None
    assert update_call["dry_run"] is False
    assert update_call["db"] != str(h.db) and ".staging-" in update_call["db"]
    assert update_call["stages"] == "calendar,daily,auction,pools,index,fund,derived,minute,ref"
    assert update_call["no_backup"] is True
    assert update_call["max_window_days"] == "3"
    assert update_call["python"] == sys.executable
    assert update_call["start"] == "2026-12-27" and update_call["end"] == "2026-12-29"
    assert update_call["now"] == "2026-12-29T16:05:00+08:00"
    assert update_call["lock_env"] is None
    assert update_call["tdx_key"] == h.tdx_key
    assert update_call["fetch_concurrency"] == "4"
    assert update_call["throttle"] == "1"

    h.assert_secrets_not_in_runner_outputs(res)
    assert "pruned_stale_staging=astock.db.staging-old" in res["log_text"]


@pytest.mark.parametrize(
    ("update_mode", "expected_rc", "expected_status"),
    [
        ("failed", 3, "update_failed"),
        ("partial", 3, "update_failed"),
        ("validation_failed", 3, "update_failed"),
        ("validation_failed_zeroexit", 3, "update_validation_failed"),
        ("validation_missing_zeroexit", 3, "update_validation_failed"),
        ("exit1", 1, "update_failed"),
        ("exit2", 2, "update_failed"),
        ("summary_garbage", 1, "update_summary_unparseable"),
        ("ok_nochange", 0, "noop"),
    ],
)
def test_update_failure_or_nochange_never_swaps_or_touches_service(
    tmp_path: Path, update_mode: str, expected_rc: int, expected_status: str
) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": update_mode})
    res = h.run("core")
    proc = res["proc"]
    assert proc.returncode == expected_rc, (proc.stdout, proc.stderr, res["log_text"])
    assert res["status"]["status"] == expected_status
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert (h.sysctl_dir / "service_state").read_text().strip() == "active"
    assert res["curl_calls"] == []
    assert not h.lock_path().exists()


def test_health_failure_rolls_back_and_restarts(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    marker = tmp_path / "ready-fail.marker"
    marker.write_text("fail")
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_READY_FAIL_FILE": str(marker),
        "FAKE_SYSTEMCTL_CLEAR_ON_START_COUNT": "2",
        "FAKE_SYSTEMCTL_CLEAR_FILE": str(marker),
    })
    res = h.run("core")
    proc = res["proc"]
    assert proc.returncode == 1
    assert res["status"]["status"] == "rolled_back"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []  # 备份已 rename 回生产库
    rolled = h.rolledback_files()
    assert len(rolled) == 1 and rolled[0].read_bytes() == h.original + b"|updated|"
    assert res["systemctl_calls"] == [
        "stop ashare-review-workbench.service",
        "start ashare-review-workbench.service",
        "stop ashare-review-workbench.service",
        "start ashare-review-workbench.service",
    ]
    assert (h.sysctl_dir / "start_count").read_text().strip() == "2"
    assert (h.sysctl_dir / "service_state").read_text().strip() == "active"
    assert not h.lock_path().exists()
    assert h.staging_files() == []
    assert "rollback_complete=1" in res["log_text"]
    assert "rollback_health_ok=1" in res["log_text"]


def test_rollback_health_still_failing_emits_recovery_guidance(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_READY_FAIL_ALWAYS": "1",
    })
    res = h.run("core")
    proc = res["proc"]
    assert proc.returncode == 1
    assert res["status"]["status"] == "rollback_failed"
    assert h.db.read_bytes() == h.original  # 备份仍先恢复
    assert len(h.rolledback_files()) == 1
    assert "恢复指引" in res["all_output"]
    assert "maintenance_lock.py" in res["all_output"]
    assert "systemctl" in res["all_output"]
    assert not h.lock_path().exists()


def test_no_swap_updates_staging_only(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "ok"})
    res = h.run("core", "--no-swap")
    proc = res["proc"]
    assert proc.returncode == 0
    assert res["status"]["status"] == "no_swap"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []
    assert len(res["observe"]) == 2


def test_keep_staging_on_failure(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "failed"})
    res = h.run("core", "--keep-staging")
    assert res["proc"].returncode == 3
    staging = h.staging_files()
    assert len(staging) == 1
    assert (staging[0].stat().st_mode & 0o777) == 0o600
    assert h.db.read_bytes() == h.original
    assert res["systemctl_calls"] == []


def test_service_stop_failure_aborts_without_db_changes(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_FAIL_STOP": "1",
    })
    res = h.run("core")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "swap_failed"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == ["stop ashare-review-workbench.service"]
    assert res["curl_calls"] == []


def test_lhb_not_ready_exits_zero_without_swap_or_service_stop(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "RUNNER_NOW": "2026-12-29T17:20:00+08:00",
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "lhb_not_ready",
    })
    res = h.run("lhb")
    proc = res["proc"]
    assert proc.returncode == 0, (proc.stdout, proc.stderr, res["log_text"])
    assert res["status"]["status"] == "lhb_not_ready"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []
    assert len(res["observe"]) == 2
    assert res["observe"][1]["stages"] == "calendar,lhb"
    assert res["observe"][1]["end"] == "2026-12-29"
    assert res["observe"][1]["start"] == "2026-12-27"


def test_lhb_success_swaps(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "RUNNER_NOW": "2026-12-29T18:35:00+08:00",
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
    })
    res = h.run("lhb")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "swapped"
    assert h.db.read_bytes() == h.original + b"|updated|"
    assert len(h.backups()) == 1
    assert res["observe"][1]["stages"] == "calendar,lhb"


def test_dry_run_and_check_are_read_only(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "work"})
    res = h.run("dry-run")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "would_update"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []
    assert len(res["observe"]) == 1
    assert res["observe"][0]["dry_run"] is True
    assert res["observe"][0]["db"] == str(h.db)

    h2 = RunnerHarness(tmp_path / "check")
    res2 = h2.run("check")
    assert res2["proc"].returncode == 0
    assert res2["status"]["status"] == "check_ok"
    assert res2["observe"] == []
    assert res2["curl_calls"] == []
    assert h2.db.read_bytes() == h2.original
    assert res2["systemctl_calls"] == []


def test_plan_noop_skips_staging_and_service(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "noop", "FAKE_UPDATE_MODE": "ok"})
    res = h.run("core")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "noop"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []
    assert len(res["observe"]) == 1 and res["observe"][0]["dry_run"] is True


def test_lhb_plan_waiting_and_calendar_uncovered_no_early_fail(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "RUNNER_NOW": "2026-12-29T16:05:00+08:00",
        "FAKE_PLAN_MODE": "lhb_waiting",
    })
    res = h.run("lhb")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "lhb_waiting"
    assert len(res["observe"]) == 1
    # 16:05 < 17:05 时 lhb 窗口结束日回退到昨天；lhb 模式带 calendar 阶段
    assert res["observe"][0]["end"] == "2026-12-28"
    assert res["observe"][0]["stages"] == "calendar,lhb"
    assert h.staging_files() == []

    # dry-run 计划出现 calendar_uncovered 时不再提前 exit 3，而是进入 staging 让 calendar 阶段判定
    h2 = RunnerHarness(tmp_path / "cal")
    h2.extra_env.update({
        "RUNNER_NOW": "2026-12-29T17:20:00+08:00",
        "FAKE_PLAN_MODE": "calendar_uncovered",
        "FAKE_UPDATE_MODE": "holiday_noop",
    })
    res2 = h2.run("lhb")
    assert res2["proc"].returncode == 0, (res2["proc"].stdout, res2["proc"].stderr, res2["log_text"])
    assert res2["status"]["status"] == "noop"
    assert len(res2["observe"]) == 2  # 计划 + staging 更新
    assert res2["observe"][1]["stages"] == "calendar,lhb"
    assert h2.staging_files() == []
    assert res2["systemctl_calls"] == []


def test_disk_insufficient_fails_before_copy_or_service(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_DF_AVAIL_KB": "1",
    })
    res = h.run("core")
    assert res["proc"].returncode == 2
    assert res["status"]["status"] == "disk_insufficient"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []
    assert len(res["observe"]) == 1  # 只执行了只读计划


def test_runner_flock_skips_when_another_runner_active(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.state_dir.mkdir(parents=True, mode=0o700)
    lock_file = h.state_dir / "runner.lock"
    fd = os.open(lock_file, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        h.extra_env.update({"FAKE_PLAN_MODE": "work"})
        res = h.run("core")
        assert res["proc"].returncode == 0
        assert "skipped_locked" in res["all_output"]
        assert res["status"]["status"] == "skipped_locked"
        assert res["status"]["exit_code"] == "0"
        assert res["observe"] == []
        assert res["systemctl_calls"] == []
        assert h.db.read_bytes() == h.original
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def test_update_timeout_no_swap(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_UPDATE_SLEEP_MS": "8000",
        "UPDATE_TIMEOUT_SEC": "1",
    })
    res = h.run("core")
    assert res["proc"].returncode == 3
    assert res["status"]["status"] == "update_timeout"
    assert h.db.read_bytes() == h.original
    assert h.backups() == []
    assert h.staging_files() == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []


def test_marker_refresh_and_migration_count_as_changes(tmp_path: Path) -> None:
    for mode in ("marker_refresh", "migration_only"):
        h = RunnerHarness(tmp_path / mode)
        h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": mode})
        res = h.run("core", "--no-swap")
        assert res["proc"].returncode == 0, (mode, res["log_text"])
        assert res["status"]["status"] == "no_swap"
        assert int(res["status"]["changed_count"]) >= 1


def test_max_window_days_env_and_custom_envs_passed_cleanly(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "noop",
        "BACKFILL_WINDOW_DAYS": "7",
        "RUNNER_NOW": "2026-12-29T16:05:00+08:00",
    })
    res = h.run("core")
    assert res["proc"].returncode == 0
    assert res["observe"][0]["start"] == "2026-12-23"
    assert res["observe"][0]["end"] == "2026-12-29"
    assert res["observe"][0]["max_window_days"] == "7"


@pytest.mark.skipif(os.geteuid() != 0, reason="requires root to chown temp fixtures")
def test_preflight_rejects_owner_mismatch(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path / "owner")
    os.chown(h.db, 1000, 1000)
    os.chown(h.db_dir, 1000, 1000)
    res = h.run("core")
    assert res["proc"].returncode == 2
    assert res["status"]["status"] == "preflight_failed"
    assert "owner_mismatch" in res["all_output"]
    assert res["observe"] == []
    assert res["systemctl_calls"] == []


def test_preflight_rejects_insecure_permissions(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path / "perm")
    h.db.chmod(0o644)
    res = h.run("dry-run")
    assert res["proc"].returncode == 2
    assert res["status"]["status"] == "preflight_failed"
    assert "insecure_permissions" in res["all_output"]
    assert res["observe"] == []
    assert res["systemctl_calls"] == []


def test_active_production_maintenance_lock_skips_without_touching_it(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    lock_file = h.lock_path()
    lock_file.write_text(json.dumps({
        "version": 1,
        "pid": 999999,
        "host": "test",
        "purpose": "manual maintenance fake",
        "started_at": "2026-12-29T00:00:00Z",
        "expires_at": "2099-01-01T00:00:00Z",
        "token": "fake-lock-token-fixture",
        "db_path": str(h.db),
    }) + "\n", encoding="utf-8")
    lock_file.chmod(0o600)
    h.extra_env.update({"FAKE_PLAN_MODE": "work"})
    res = h.run("core")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "skipped_maintenance_lock"
    assert lock_file.exists()
    assert res["observe"] == []
    assert res["systemctl_calls"] == []
    assert res["curl_calls"] == []
    assert h.db.read_bytes() == h.original
    assert "fake-lock-token-fixture" not in res["all_output"]



def test_lhb_holiday_stale_calendar_noop_and_calendar_write_skip(tmp_path: Path) -> None:
    # 工作日节假日 + 本地日历 max < today：staging 内取日历后判为非交易日 → noop 0，不碰服务
    h = RunnerHarness(tmp_path / "holiday_noop")
    h.extra_env.update({
        "RUNNER_NOW": "2026-10-01T17:20:00+08:00",
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "holiday_noop",
        "BACKFILL_WINDOW_DAYS": "3",
    })
    res = h.run("lhb")
    assert res["proc"].returncode == 0, (res["proc"].stdout, res["proc"].stderr, res["log_text"])
    assert res["status"]["status"] == "noop"
    assert h.db.read_bytes() == h.original
    assert h.backups() == [] and h.staging_files() == []
    assert res["systemctl_calls"] == [] and res["curl_calls"] == []
    assert len(res["observe"]) == 2
    assert res["observe"][0]["dry_run"] is True
    assert res["observe"][0]["stages"] == "calendar,lhb"
    assert res["observe"][1]["dry_run"] is False
    assert res["observe"][1]["stages"] == "calendar,lhb"
    assert res["observe"][1]["end"] == "2026-10-01" and res["observe"][1]["start"] == "2026-09-29"

    # 非交易日即使 calendar 阶段补写了日历行（changed=1），只要没有处理任何交易日也跳过切换
    h2 = RunnerHarness(tmp_path / "holiday_cal_write")
    h2.extra_env.update({
        "RUNNER_NOW": "2026-10-01T17:20:00+08:00",
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "holiday_calendar_write",
    })
    res2 = h2.run("lhb")
    assert res2["proc"].returncode == 0, (res2["proc"].stdout, res2["proc"].stderr, res2["log_text"])
    assert res2["status"]["status"] == "noop"
    assert h2.db.read_bytes() == h2.original
    assert h2.backups() == [] and h2.staging_files() == []
    assert res2["systemctl_calls"] == [] and res2["curl_calls"] == []
    assert "reason=non_trading_day" in res2["log_text"]


def test_health_degraded_accepted_and_not_ready_rolls_back(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path / "degraded")
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_READY_MODE": "degraded",
    })
    res = h.run("core")
    assert res["proc"].returncode == 0, (res["proc"].stdout, res["proc"].stderr, res["log_text"])
    assert res["status"]["status"] == "swapped"
    assert h.db.read_bytes() == h.original + b"|updated|"
    assert "ready_status=degraded" in res["log_text"]
    assert "ready_warns=history_duckdb" in res["log_text"]
    assert (h.sysctl_dir / "start_count").read_text().strip() == "1"
    h.assert_secrets_not_in_runner_outputs(res)

    h2 = RunnerHarness(tmp_path / "not_ready")
    marker = tmp_path / "not-ready.marker"
    marker.write_text("fail")
    h2.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_READY_FAIL_FILE": str(marker),
        "FAKE_SYSTEMCTL_CLEAR_ON_START_COUNT": "2",
        "FAKE_SYSTEMCTL_CLEAR_FILE": str(marker),
    })
    res2 = h2.run("core")
    assert res2["proc"].returncode == 1
    assert res2["status"]["status"] == "rolled_back"
    assert h2.db.read_bytes() == h2.original
    assert len(h2.rolledback_files()) == 1
    assert "health_ok=0" in res2["log_text"]
    assert "ready_status=not_ready" in res2["log_text"]
    assert "ready_fails=sqlite" in res2["log_text"]
    assert "rollback_complete=1" in res2["log_text"]
    h2.assert_secrets_not_in_runner_outputs(res2)


def test_health_check_timeout_triggers_rollback(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    marker = tmp_path / "health-timeout.marker"
    marker.write_text("fail")
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_READY_FAIL_FILE": str(marker),
        "FAKE_SYSTEMCTL_CLEAR_ON_START_COUNT": "2",
        "FAKE_SYSTEMCTL_CLEAR_FILE": str(marker),
        "HEALTH_TIMEOUT_SEC": "1",
        "HEALTH_INTERVAL_SEC": "1",
    })
    res = h.run("core")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "rolled_back"
    assert h.db.read_bytes() == h.original
    assert re.search(r"health_ok=0 attempts=[0-9]+", res["log_text"])
    assert "ready_code=503" in res["log_text"]
    assert "rollback_complete=1" in res["log_text"]


def test_lock_acquire_failure_after_stop_leaves_service_stopped_with_guidance(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    lock = h.lock_path()
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_LOCK_ON_STOP": str(lock),
        "ROLLBACK_LOCK_WAIT_SEC": "0",
    })
    res = h.run("core")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "rollback_failed"
    assert res["status"].get("service_left_stopped") == "1"
    assert lock.exists()
    assert h.db.read_bytes() == h.original
    assert h.backups() == [] and h.staging_files() == []
    assert (h.sysctl_dir / "service_state").read_text().strip() == "inactive"
    assert res["systemctl_calls"] == ["stop ashare-review-workbench.service"]
    assert "rollback_complete=1" not in res["log_text"]
    assert "service_left_stopped=1" in res["log_text"]
    assert "恢复指引" in res["all_output"]
    assert "生产维护锁仍被占用" in res["all_output"]


def test_lock_acquire_failure_recovers_when_lock_released_during_wait(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    lock = h.lock_path()
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_LOCK_ON_STOP": str(lock),
        "ROLLBACK_LOCK_WAIT_SEC": "5",
        "ROLLBACK_LOCK_POLL_SEC": "1",
    })

    def releaser() -> None:
        deadline = time.time() + 5
        while time.time() < deadline:
            if lock.exists():
                time.sleep(0.4)
                try:
                    lock.unlink()
                except FileNotFoundError:
                    pass
                return
            time.sleep(0.02)

    t = threading.Thread(target=releaser, daemon=True)
    t.start()
    res = h.run("core", timeout=20)
    t.join(timeout=2)
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "rolled_back"
    assert "service_left_stopped" not in res["status"]
    assert h.db.read_bytes() == h.original
    assert h.backups() == [] and h.staging_files() == []
    assert (h.sysctl_dir / "service_state").read_text().strip() == "active"
    assert res["systemctl_calls"] == ["stop ashare-review-workbench.service", "start ashare-review-workbench.service"]
    assert "rollback_lock_wait=released" in res["log_text"]
    assert "rollback_complete=1" in res["log_text"]


def test_stop_timeout_emits_guidance_and_no_false_rollback_complete(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_STOP_LEAVES": "deactivating",
        "FAKE_SYSTEMCTL_START_ALWAYS_FAIL": "1",
        "SERVICE_STOP_TIMEOUT_SEC": "0",
    })
    res = h.run("core")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "rollback_failed"
    assert res["status"].get("service_left_stopped") == "1"
    assert "rollback_complete=1" not in res["log_text"]
    assert "service_stop_timeout" in res["log_text"]
    assert "service_left_stopped=1" in res["log_text"]
    assert "恢复指引" in res["all_output"]
    assert h.db.read_bytes() == h.original
    assert h.backups() == [] and h.staging_files() == []
    assert res["systemctl_calls"] == ["stop ashare-review-workbench.service", "start ashare-review-workbench.service"]
    assert (h.sysctl_dir / "service_state").read_text().strip() == "deactivating"


def test_production_changed_during_staging_aborts_without_replace(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_MODIFY_ON_STOP": str(h.db),
    })
    res = h.run("core")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "rolled_back"
    assert h.db.read_bytes() == h.original + b"|external|"
    assert h.backups() == [] and h.staging_files() == []
    assert not h.lock_path().exists()
    assert (h.sysctl_dir / "service_state").read_text().strip() == "active"
    assert res["systemctl_calls"] == ["stop ashare-review-workbench.service", "start ashare-review-workbench.service"]
    assert "production_changed_during_staging" in res["log_text"]
    assert "检测到生产库在 staging 更新期间发生变化" in res["all_output"]


def test_backup_keep_days_prunes_old_and_preserves_legacy(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    now = time.time()
    old1 = h.db_dir / "astock.db.bak-20250101-010101"
    old2 = h.db_dir / "astock.db.bak-20250201-010102"
    recent = h.db_dir / "astock.db.bak-20251220-010103"
    legacy = h.db_dir / "astock.db.bak-20251225"
    for p, age_days in ((old1, 60), (old2, 40), (recent, 5), (legacy, 100)):
        p.write_bytes(b"backup")
        p.chmod(0o600)
        os.utime(p, (now - age_days * 86400, now - age_days * 86400))
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "BACKUP_KEEP_COUNT": "10",
        "BACKUP_KEEP_DAYS": "30",
    })
    res = h.run("core")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "swapped"
    assert not old1.exists() and not old2.exists()
    assert recent.exists() and legacy.exists()
    assert len(h.backups()) == 2  # current + recent
    assert "pruned_backup=astock.db.bak-20250201-010102" in res["log_text"]
    assert "pruned_backup=astock.db.bak-20250101-010101" in res["log_text"]


@pytest.mark.parametrize(
    ("cp_mode", "expected_status"),
    [("fail", "staging_copy_failed"), ("truncate", "staging_copy_size_mismatch")],
)
def test_staging_copy_failure_and_size_mismatch(tmp_path: Path, cp_mode: str, expected_status: str) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_CP_MODE": cp_mode,
    })
    res = h.run("core")
    assert res["proc"].returncode == 2
    assert res["status"]["status"] == expected_status
    assert h.db.read_bytes() == h.original
    assert h.backups() == [] and h.staging_files() == []
    assert res["systemctl_calls"] == [] and res["curl_calls"] == []
    assert len(res["observe"]) == 1


def test_production_changed_during_staging_copy(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_CP_MODE": "modify_source",
    })
    res = h.run("core")
    assert res["proc"].returncode == 2
    assert res["status"]["status"] == "production_changed_during_copy"
    assert h.db.read_bytes() == h.original + b"|duringcopy|"
    assert h.backups() == [] and h.staging_files() == []
    assert res["systemctl_calls"] == [] and res["curl_calls"] == []
    assert len(res["observe"]) == 1


def test_runner_now_timezones_and_core_window_boundary(tmp_path: Path) -> None:
    cases = [
        ("2026-12-29T08:05:00Z", "2026-12-23", "2026-12-29"),
        ("2026-12-29T15:04:00+08:00", "2026-12-22", "2026-12-28"),
        ("2026-12-29T15:05:00+08:00", "2026-12-23", "2026-12-29"),
    ]
    for i, (now_value, expected_start, expected_end) in enumerate(cases):
        h = RunnerHarness(tmp_path / f"case{i}")
        h.extra_env.update({
            "RUNNER_NOW": now_value,
            "FAKE_PLAN_MODE": "noop",
            "BACKFILL_WINDOW_DAYS": "7",
        })
        res = h.run("core")
        assert res["proc"].returncode == 0, (now_value, res["log_text"])
        assert res["status"]["status"] == "noop"
        assert len(res["observe"]) == 1
        call = res["observe"][0]
        assert call["dry_run"] is True
        assert call["start"] == expected_start and call["end"] == expected_end
        assert call["now"] == now_value


def test_force_all_mode_and_keep_staging_on_no_swap(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path / "force")
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "ok"})
    res = h.run("core", "--no-swap", "--force", "--keep-staging")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "no_swap"
    assert len(res["observe"]) == 2
    assert res["observe"][0]["force"] is True and res["observe"][1]["force"] is True
    staging = h.staging_files()
    assert len(staging) == 1 and (staging[0].stat().st_mode & 0o777) == 0o600
    assert h.db.read_bytes() == h.original

    h2 = RunnerHarness(tmp_path / "all")
    h2.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "ok"})
    res2 = h2.run("all", "--no-swap")
    assert res2["proc"].returncode == 0
    assert res2["status"]["status"] == "no_swap"
    assert res2["observe"][0]["stages"] == "all"
    assert res2["observe"][1]["stages"] == "all"
    assert h2.staging_files() == []


def test_calendar_marker_refresh_counts_as_change(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "calendar_marker_refresh"})
    res = h.run("core", "--no-swap")
    assert res["proc"].returncode == 0
    assert res["status"]["status"] == "no_swap"
    assert int(res["status"]["changed_count"]) >= 1
    # 生产库校验：calendar marker refresh 不需要 staging 数据变更，仅验证 changed 计入
    assert h.db.read_bytes() == h.original


def test_failure_path_does_not_leak_secrets(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "failed"})
    res = h.run("core")
    assert res["proc"].returncode == 3
    assert res["status"]["status"] == "update_failed"
    h.assert_secrets_not_in_runner_outputs(res)


def test_root_refused_and_token_key_permissions_checked(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path / "root")
    h.extra_env["RUNNER_ALLOW_ROOT"] = "0"
    res = h.run("core")
    assert res["proc"].returncode == 2
    assert "refuse_root" in res["proc"].stderr
    assert res["status"] == {}
    assert not h.state_dir.exists()
    assert not (h.state_dir / "logs").exists()
    assert not (h.state_dir / "runner.lock").exists()
    assert res["observe"] == [] and res["systemctl_calls"] == []

    h2 = RunnerHarness(tmp_path / "token_perm")
    h2.token_file.chmod(0o644)
    h2.extra_env.update({"FAKE_PLAN_MODE": "noop"})
    res2 = h2.run("core")
    assert res2["proc"].returncode == 2
    assert res2["status"]["status"] == "preflight_failed"
    assert "insecure_permissions" in res2["all_output"]
    assert "token_file" in res2["all_output"]
    assert res2["observe"] == []

    h3 = RunnerHarness(tmp_path / "tdx_perm")
    h3.tdx_key_file.chmod(0o644)
    h3.extra_env.update({"FAKE_PLAN_MODE": "noop"})
    res3 = h3.run("core")
    assert res3["proc"].returncode == 2
    assert res3["status"]["status"] == "preflight_failed"
    assert "insecure_permissions" in res3["all_output"]
    assert "tdx_key_file" in res3["all_output"]
    assert res3["observe"] == []


@pytest.mark.parametrize(
    "env_key",
    ["SWAP_LOCK_TTL_MIN", "HEALTH_REQUEST_TIMEOUT_SEC", "HEALTH_INTERVAL_SEC", "ROLLBACK_LOCK_POLL_SEC"],
)
def test_invalid_zero_config_rejected(tmp_path: Path, env_key: str) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env[env_key] = "0"
    res = h.run("core")
    assert res["proc"].returncode == 2
    assert env_key in (res["proc"].stderr + res["proc"].stdout)
    assert res["observe"] == [] and res["systemctl_calls"] == []


def test_derived_dry_run_matches_actual_breadth_condition(tmp_path: Path) -> None:
    script = tmp_path / "check-derived.mjs"
    script.write_text(r"""
import { stageDerived } from "__STAGES_TS__";
const present = new Set(["dataset_catalog", "market_breadth", "app_daily_readings", "app_settled_pool", "daily"]);
const conn = {
  async query(sql, params = []) {
    if (sql.includes("duckdb_tables()")) return present.has(String(params[0])) ? [{ table_name: params[0] }] : [];
    if (sql.includes("SELECT date_max FROM dataset_catalog")) return [{ date_max: "2026-12-29" }];
    if (sql.includes("SELECT key, value FROM build_info")) return [];
    if (sql.includes("COUNT(*) AS n FROM \"daily\"")) return [{ n: 100 }];
    if (sql.includes("COUNT(*) AS n FROM market_breadth")) return [{ n: globalThis.breadth }];
    throw new Error("unexpected sql " + sql);
  },
  async run() { throw new Error("unexpected write"); },
};
const ctx = {
  conn, date: "2026-12-29", dryRun: true, force: false,
  dirty: { daily: false, pools: false },
  opts: { now: new Date("2026-12-29T16:05:00+08:00") },
  nowIso: "2026-12-29T16:05:00+08:00", batchId: "test", fetcher: null, dependencyFailures: {},
};
globalThis.breadth = 1;
const r1 = await stageDerived(ctx);
globalThis.breadth = 2;
const r2 = await stageDerived(ctx);
console.log(JSON.stringify({ breadth1: [r1.status, r1.skip_reason], breadth2: [r2.status, r2.skip_reason] }));
""".replace("__STAGES_TS__", str(REPO_ROOT / "scripts" / "astock" / "daily_update_stages.ts")), encoding="utf-8")
    proc = subprocess.run([NODE_BIN, str(script)], capture_output=True, text=True, cwd=str(REPO_ROOT), timeout=30)
    assert proc.returncode == 0, proc.stderr
    out = json.loads(proc.stdout.strip())
    assert out["breadth1"] == ["planned", None]
    assert out["breadth2"] == ["skipped", "already_complete"]



def test_runner_lock_wait_acquires_after_other_runner_finishes(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.state_dir.mkdir(parents=True, mode=0o700)
    lock_file = h.state_dir / "runner.lock"
    fd = os.open(lock_file, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        h.extra_env.update({"RUNNER_LOCK_WAIT_SEC": "2", "FAKE_PLAN_MODE": "noop"})

        def unlock_later() -> None:
            time.sleep(0.4)
            fcntl.flock(fd, fcntl.LOCK_UN)

        t = threading.Thread(target=unlock_later, daemon=True)
        t.start()
        res = h.run("core", timeout=15)
        t.join(timeout=2)
        assert res["proc"].returncode == 0
        assert res["status"]["status"] == "noop"
        assert len(res["observe"]) == 1
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)


def test_calendar_marker_refresh_planned_in_dryrun_and_refreshes_in_real_run(tmp_path: Path) -> None:
    script = tmp_path / "check-calendar-marker.mjs"
    script.write_text(r"""
import { DuckDBInstance } from "__DUCKDB_API__";
import { openSchemaDb } from "__SCHEMA_TS__";
import { runPipeline } from "__PIPELINE_TS__";

async function makeDb(path) {
  const inst = await DuckDBInstance.create(path);
  const c = await inst.connect();
  await c.run("CREATE TABLE trading_calendar(trade_date DATE, seq INTEGER, source_id VARCHAR)");
  await c.run("CREATE TABLE dataset_catalog(table_name VARCHAR, date_max VARCHAR, date_min VARCHAR, rows BIGINT)");
  await c.run("CREATE TABLE build_info(key VARCHAR, value VARCHAR)");
  await c.run("INSERT INTO trading_calendar VALUES (DATE '2026-12-29', 1, 'test')");
  await c.run("INSERT INTO dataset_catalog VALUES ('trading_calendar', NULL, NULL, 1)");
  c.closeSync();
  inst.closeSync();
}

function opts(path, dryRun) {
  return {
    dbPath: path, start: "2026-12-29", end: "2026-12-29", stages: ["calendar"],
    dryRun, force: false, fundCodes: [], fundCodesSource: null,
    now: new Date("2026-12-29T16:05:00+08:00"), workDir: path + ".work",
    maxWindowDays: 15, lhbFinalizeHm: "18:30", ttlMinutes: 720, purpose: "test",
  };
}

const dryPath = process.argv[2] + ".dry.db";
const realPath = process.argv[2] + ".real.db";
await makeDb(dryPath);
await makeDb(realPath);
const h1 = await openSchemaDb(dryPath, { readOnly: true });
const dry = await runPipeline(h1.conn, opts(dryPath, true), null, "batch-dry");
h1.close();
const h2 = await openSchemaDb(realPath);
const real = await runPipeline(h2.conn, opts(realPath, false), null, "batch-real");
const afterDry = await h2.conn.query("SELECT date_max FROM dataset_catalog WHERE table_name = 'trading_calendar'");
const afterReal = await h2.conn.query("SELECT date_max FROM dataset_catalog WHERE table_name = 'trading_calendar'");
h2.close();
console.log(JSON.stringify({
  dry_result: dry.results[0],
  real_result: real.results[0],
  real_validation: real.validation.status,
  date_max: afterReal[0]?.date_max ?? null,
}));
""".replace("__DUCKDB_API__", str(REPO_ROOT / "orchestrator" / "node_modules" / "@duckdb" / "node-api" / "lib" / "index.js"))
   .replace("__SCHEMA_TS__", str(REPO_ROOT / "scripts" / "astock" / "astock_schema.ts"))
   .replace("__PIPELINE_TS__", str(REPO_ROOT / "scripts" / "astock" / "daily_update_pipeline.ts")),
        encoding="utf-8")
    proc = subprocess.run(
        [NODE_BIN, str(script), str(tmp_path / "calendar")],
        capture_output=True, text=True, cwd=str(REPO_ROOT), timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    out = json.loads(proc.stdout.strip())
    assert out["dry_result"]["stage"] == "calendar"
    assert out["dry_result"]["status"] == "planned"
    assert out["dry_result"]["details"]["action"] == "mark_complete_only"
    assert out["real_result"]["stage"] == "calendar"
    assert out["real_result"]["status"] == "skipped"
    assert out["real_result"]["skip_reason"] == "already_present_marker_refreshed"
    assert out["real_result"]["details"]["marker_refreshed"] is True
    assert out["real_validation"] == "ok"
    assert out["date_max"] == "2026-12-29"



def test_keep_staging_effective_on_swap_failure_before_move(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_FAIL_STOP": "1",
    })
    res = h.run("core", "--keep-staging")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "swap_failed"
    assert len(h.staging_files()) == 1
    assert (h.staging_files()[0].stat().st_mode & 0o777) == 0o600
    assert h.db.read_bytes() == h.original
    assert h.backups() == []



def test_maintenance_lock_release_token_via_env(tmp_path: Path) -> None:
    db = tmp_path / "astock.db"
    db.write_bytes(b"db")
    lock = Path(str(db) + ".maintenance.lock")
    script = REPO_ROOT / "scripts" / "astock" / "maintenance_lock.py"
    acq = subprocess.run(
        [sys.executable, str(script), "acquire", "--db", str(db), "--purpose", "env token test", "--ttl-minutes", "5"],
        capture_output=True, text=True, timeout=10,
    )
    assert acq.returncode == 0, acq.stderr
    token = json.loads(acq.stdout)["token"]
    assert lock.exists()
    bad = subprocess.run(
        [sys.executable, str(script), "release", "--db", str(db)],
        capture_output=True, text=True, timeout=10,
    )
    assert bad.returncode == 2 and lock.exists()
    env = dict(os.environ)
    env["ASTOCK_MAINTENANCE_LOCK_TOKEN"] = token
    rel = subprocess.run(
        [sys.executable, str(script), "release", "--db", str(db)],
        capture_output=True, text=True, timeout=10, env=env,
    )
    assert rel.returncode == 0, rel.stderr
    assert not lock.exists()



def test_keep_staging_on_summary_unparseable_and_health_token_error(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path / "garbage")
    h.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "summary_garbage"})
    res = h.run("core", "--keep-staging")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "update_summary_unparseable"
    assert len(h.staging_files()) == 1
    assert h.db.read_bytes() == h.original
    assert res["systemctl_calls"] == []

    h2 = RunnerHarness(tmp_path / "bad_token")
    h2.token_file.write_text("short\n", encoding="utf-8")
    h2.token_file.chmod(0o600)
    h2.extra_env.update({"FAKE_PLAN_MODE": "work", "FAKE_UPDATE_MODE": "ok"})
    res2 = h2.run("core", "--keep-staging")
    assert res2["proc"].returncode == 2
    assert res2["status"]["status"] == "health_token_error"
    assert len(h2.staging_files()) == 1
    assert h2.db.read_bytes() == h2.original
    assert res2["systemctl_calls"] == [] and res2["curl_calls"] == []


def test_stop_timeout_then_rollback_success_no_duplicate_guidance(tmp_path: Path) -> None:
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_SYSTEMCTL_STOP_LEAVES": "deactivating",
        "SERVICE_STOP_TIMEOUT_SEC": "0",
    })
    res = h.run("core")
    assert res["proc"].returncode == 1
    assert res["status"]["status"] == "rolled_back"
    assert "rollback_complete=1" in res["log_text"]
    assert "恢复指引" not in res["all_output"]
    assert h.db.read_bytes() == h.original
    assert h.backups() == [] and h.staging_files() == []
    assert (h.sysctl_dir / "service_state").read_text().strip() == "active"


def test_nontrading_calendar_only_noop_does_not_skip_real_work(tmp_path: Path) -> None:
    # 非交易日窗口但 lhb 有实际历史写入（非 calendar）时仍应正常切换
    h = RunnerHarness(tmp_path)
    h.extra_env.update({
        "RUNNER_NOW": "2026-10-01T17:20:00+08:00",
        "FAKE_PLAN_MODE": "work",
        "FAKE_UPDATE_MODE": "ok",
        "FAKE_PLAN_MODE": "work",
    })
    # 伪造 update 摘要：end 非交易日 + calendar ok + lhb ok（实际历史写入）
    fake = tmp_path / "fake-cli-realwork.mjs"
    fake.write_text("""#!/usr/bin/env node
const argv = process.argv.slice(2);
let db = "", dry = false, end = "";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--db") db = argv[++i];
  if (argv[i] === "--dry-run") dry = true;
  if (argv[i] === "--end") end = argv[++i];
}
if (dry) {
  console.log(JSON.stringify({ ok: true, dry_run: true, db, dates: [end], non_trading_dates: [],
    results: [{ date: end, stage: "lhb", status: "planned", rows_written: 0, written: {}, gaps: [] }],
    validation: { status: "skipped", checks: [], errors: [], anomalies: [] }, exit_code: 0 }));
  process.exit(0);
}
const fs = await import("node:fs");
fs.appendFileSync(db, "|updated|");
console.log(JSON.stringify({ ok: true, dry_run: false, db, dates: ["2026-09-30"], non_trading_dates: [end],
  results: [
    { date: end, stage: "calendar", status: "ok", rows_written: 1, written: { trading_calendar: 1 }, gaps: [] },
    { date: "2026-09-30", stage: "lhb", status: "ok", rows_written: 2, written: { lhb_events: 2 }, gaps: [] }
  ],
  validation: { status: "ok", checks: [], errors: [], anomalies: [] }, exit_code: 0 }));
""", encoding="utf-8")
    fake.chmod(0o755)
    h.extra_env["DAILY_UPDATE_CLI"] = str(fake)
    res = h.run("lhb")
    assert res["proc"].returncode == 0, (res["proc"].stdout, res["proc"].stderr, res["log_text"])
    assert res["status"]["status"] == "swapped"
    assert h.db.read_bytes() == h.original + b"|updated|"
