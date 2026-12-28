"""跨进程锁/限流与 fetch_endpoint 信号/全局 deadline 的离线测试(不联网)。"""
from __future__ import annotations

import json
import os
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent
sys.path.insert(0, str(SCRIPTS))

import common  # noqa: E402
from sources import _http  # noqa: E402


def _env_with_scripts(extra: dict | None = None, exclude: tuple[str, ...] = ()) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in exclude}
    env["PYTHONPATH"] = str(SCRIPTS) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.pop("VRA_EM_LOCK_PATH", None)
    env.pop("ASTOCK_EM_LOCK_PATH", None)
    env.pop("VRA_STATE_DIR", None)
    env.pop("VRA_FETCH_DEADLINE_SEC", None)
    env.pop("VRA_HTTP_THROTTLE_DIR", None)
    env.pop("VRA_HTTP_CROSS_PROCESS_THROTTLE", None)
    if extra:
        env.update(extra)
    return env


# ---------------- 东财锁路径 / 权限 / 超时 ----------------
def test_em_lock_path_is_persistent_and_configurable(tmp_path, monkeypatch):
    for k in ("VRA_EM_LOCK_PATH", "ASTOCK_EM_LOCK_PATH", "VRA_STATE_DIR", "XDG_CACHE_HOME"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(common, "EM_LOCK_PATH", None)
    default = common.em_lock_path()
    assert os.path.basename(default) == "eastmoney.lock"
    tmp_root = os.path.abspath(tempfile.gettempdir()) + os.sep
    assert not os.path.abspath(default).startswith(tmp_root), f"默认锁路径不能落在 /tmp: {default}"
    assert default == os.path.join(common.state_dir(), "eastmoney.lock")

    monkeypatch.setenv("VRA_EM_LOCK_PATH", str(tmp_path / "custom.lock"))
    assert common.em_lock_path() == os.path.abspath(str(tmp_path / "custom.lock"))
    monkeypatch.delenv("VRA_EM_LOCK_PATH")
    monkeypatch.setenv("ASTOCK_EM_LOCK_PATH", str(tmp_path / "alias.lock"))
    assert common.em_lock_path() == os.path.abspath(str(tmp_path / "alias.lock"))
    monkeypatch.delenv("ASTOCK_EM_LOCK_PATH")
    monkeypatch.setenv("VRA_STATE_DIR", str(tmp_path / "state"))
    assert common.em_lock_path() == os.path.abspath(str(tmp_path / "state" / "eastmoney.lock"))


def test_legacy_tmp_em_lock_path_is_migrated_not_used(monkeypatch):
    for k in ("VRA_EM_LOCK_PATH", "ASTOCK_EM_LOCK_PATH"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(common, "EM_LOCK_PATH", None)
    legacy = os.path.join(tempfile.gettempdir(), common.EM_LOCK_LEGACY_NAME)
    monkeypatch.setenv("VRA_EM_LOCK_PATH", legacy)
    resolved = common.em_lock_path()
    assert os.path.abspath(resolved) != os.path.abspath(legacy)
    assert resolved == common.default_em_lock_path()
    # 显式属性指向旧 /tmp 同样迁移
    monkeypatch.delenv("VRA_EM_LOCK_PATH")
    monkeypatch.setattr(common, "EM_LOCK_PATH", legacy)
    assert common.em_lock_path() == common.default_em_lock_path()


def test_em_lock_timeout_env_parsing(monkeypatch):
    monkeypatch.setenv("VRA_EM_LOCK_TIMEOUT_SEC", "12.5")
    assert common.em_lock_timeout_sec() == 12.5
    monkeypatch.setenv("VRA_EM_LOCK_TIMEOUT_SEC", "bogus")
    assert common.em_lock_timeout_sec() == common.EM_LOCK_TIMEOUT_DEFAULT
    monkeypatch.setenv("VRA_EM_LOCK_TIMEOUT_SEC", "99999")
    assert common.em_lock_timeout_sec() == common.EM_LOCK_TIMEOUT_MAX
    monkeypatch.setenv("VRA_EM_LOCK_TIMEOUT_SEC", "0")
    assert common.em_lock_timeout_sec() == common.EM_LOCK_TIMEOUT_DEFAULT


def test_em_lock_creates_parent_and_private_file(tmp_path, monkeypatch):
    lock_path = tmp_path / "nested" / "dir" / "eastmoney.lock"
    monkeypatch.setattr(common, "EM_LOCK_PATH", str(lock_path))
    monkeypatch.setenv("VRA_EM_LOCK_TIMEOUT_SEC", "2")
    monkeypatch.setattr(common, "EM_MIN_INTERVAL", 0.0)
    assert common._em_serial(lambda: "ok") == "ok"
    assert lock_path.is_file()
    if os.name != "nt":
        assert stat.S_IMODE(lock_path.stat().st_mode) == 0o600


def test_em_lock_wait_timeout_raises_without_running_or_holding_lock(tmp_path):
    lock_path = tmp_path / "eastmoney.lock"
    ready = tmp_path / "ready"
    holder_script = '''
import sys, time, common
common.EM_LOCK_PATH = sys.argv[1]
common.EM_MIN_INTERVAL = 0
with open(common.em_lock_path(), "a+") as lf:
    common._lock_em_file(lf, timeout=5)
    open(sys.argv[2], "w").write("1")
    time.sleep(2.0)
    common._unlock_em_file(lf)
'''
    env = _env_with_scripts()
    holder = subprocess.Popen([sys.executable, "-c", holder_script, str(lock_path), str(ready)], env=env)
    try:
        deadline = time.monotonic() + 5
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert ready.exists(), "持锁子进程未就绪"
        original_path = common.EM_LOCK_PATH
        old_timeout = os.environ.get("VRA_EM_LOCK_TIMEOUT_SEC")
        try:
            common.EM_LOCK_PATH = str(lock_path)
            common.EM_MIN_INTERVAL = 0
            os.environ["VRA_EM_LOCK_TIMEOUT_SEC"] = "0.2"
            called = []
            started = time.monotonic()
            with pytest.raises(common.EMLockTimeout, match="超时"):
                common._em_serial(lambda: called.append(1))
            elapsed = time.monotonic() - started
            assert not called
            assert elapsed < 1.5, f"超时等待不应无限阻塞: {elapsed:.2f}s"
        finally:
            common.EM_LOCK_PATH = original_path
            if old_timeout is None:
                os.environ.pop("VRA_EM_LOCK_TIMEOUT_SEC", None)
            else:
                os.environ["VRA_EM_LOCK_TIMEOUT_SEC"] = old_timeout
    finally:
        holder.terminate()
        holder.wait(timeout=5)
    # 持锁进程退出后,超时过的调用方没有残留持锁,可以正常拿锁
    monkeypatch_path = str(lock_path)
    old_path = common.EM_LOCK_PATH
    old_interval = common.EM_MIN_INTERVAL
    try:
        common.EM_LOCK_PATH = monkeypatch_path
        common.EM_MIN_INTERVAL = 0
        assert common._em_serial(lambda: "after") == "after"
    finally:
        common.EM_LOCK_PATH = old_path
        common.EM_MIN_INTERVAL = old_interval


def test_windows_lock_wait_has_timeout(tmp_path, monkeypatch):
    import errno

    class DenyMsvcrt:
        LK_NBLCK, LK_UNLCK = 1, 0

        @staticmethod
        def locking(fd, mode, nbytes):
            raise OSError(errno.EACCES, "busy")

    monkeypatch.setattr(common.sys, "platform", "win32")
    monkeypatch.setattr(common, "msvcrt", DenyMsvcrt, raising=False)
    with open(tmp_path / "eastmoney.lock", "a+") as lf:
        started = time.monotonic()
        with pytest.raises(common.EMLockTimeout, match="超时"):
            common._lock_em_file(lf, timeout=0.1)
        assert time.monotonic() - started < 1.0


# ---------------- 通用 HTTP 跨进程 host 限流 ----------------
def test_http_cross_process_host_throttle_spaces_requests(tmp_path):
    script = '''
import os, sys, time
from sources import _http
out, ready, go = sys.argv[1:]
open(ready, "w").write("1")
while not os.path.exists(go):
    time.sleep(0.005)
h = _http._HostThrottle(0.25, cross_process=True)
h.cross_process_wait("example.invalid")
open(out, "w").write(str(time.time()))
'''
    go = tmp_path / "go"
    ready = [tmp_path / f"ready-{i}" for i in range(2)]
    outs = [tmp_path / f"out-{i}" for i in range(2)]
    env = _env_with_scripts({
        "VRA_HTTP_THROTTLE_DIR": str(tmp_path / "throttle"),
        "VRA_HTTP_THROTTLE_LOCK_TIMEOUT_SEC": "2",
    })
    procs = [
        subprocess.Popen([sys.executable, "-c", script, str(outs[i]), str(ready[i]), str(go)], env=env)
        for i in range(2)
    ]
    try:
        deadline = time.monotonic() + 5
        while not all(p.exists() for p in ready) and time.monotonic() < deadline:
            time.sleep(0.01)
        assert all(p.exists() for p in ready)
        go.write_text("go", encoding="utf-8")
        for p in procs:
            assert p.wait(timeout=8) == 0
    finally:
        for p in procs:
            if p.poll() is None:
                p.kill()
    stamps = sorted(float(p.read_text()) for p in outs)
    assert stamps[1] - stamps[0] >= 0.20, stamps
    assert list((tmp_path / "throttle").glob("host-*.lock"))


def test_http_cross_process_throttle_can_be_disabled(tmp_path, monkeypatch):
    monkeypatch.setenv("VRA_HTTP_CROSS_PROCESS_THROTTLE", "0")
    monkeypatch.setenv("VRA_HTTP_THROTTLE_DIR", str(tmp_path / "off"))
    h = _http._HostThrottle(0.5, cross_process=True)
    started = time.monotonic()
    h.cross_process_wait("example.invalid")
    assert time.monotonic() - started < 0.2
    assert not (tmp_path / "off").exists()


def test_http_throttle_auto_disables_cross_process_for_injected_test_sleepers():
    assert _http._HostThrottle(0.5, sleep=lambda s: None)._cross_process is False
    assert _http._HostThrottle(0.5, rng=type("R", (), {"uniform": lambda self, a, b: 0.0})())._cross_process is False
    assert _http._HostThrottle(0.5)._cross_process is True


# ---------------- fetch_endpoint 信号 / deadline / 临时文件清理 ----------------
def _slow_registry(tmp_path: Path) -> tuple[Path, Path]:
    pkg = tmp_path / "vra_slowpkg"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "src.py").write_text(
        "import os, time\n"
        "from common import _track_tmp\n"
        "def slow(code):\n"
        "    ready = os.environ.get('TEST_READY_FILE')\n"
        "    if ready:\n"
        "        open(ready, 'w').write('1')\n"
        "    tmp = os.environ.get('TEST_TMP_FILE')\n"
        "    if tmp:\n"
        "        open(tmp, 'w').write('partial')\n"
        "        _track_tmp(tmp)\n"
        "    time.sleep(30)\n"
        "    return {'code': code}\n",
        encoding="utf-8",
    )
    (pkg / "map.py").write_text(
        "from sources.mappers import ev, out\n"
        "def m(result, ctx):\n"
        "    return out([ev(ctx, 'x', 1, '个', '2026-01-01', currency='n/a')])\n",
        encoding="utf-8",
    )
    reg = {
        "version": "t",
        "endpoints": [{
            "id": "fake_slow", "title": "t", "layer": "t", "market": ["CN"], "source": "fake",
            "compliance": "t", "module": "vra_slowpkg.src", "function": "slow", "symbol_kind": "cn6",
            "stages": {}, "enabled": True, "mapper": "m", "mapper_module": "vra_slowpkg.map",
        }],
    }
    reg_path = tmp_path / "registry.json"
    reg_path.write_text(json.dumps(reg), encoding="utf-8")
    return pkg, reg_path


def test_fetch_endpoint_sigterm_exits_with_envelope_and_cleans_tmp(tmp_path):
    pkg, reg_path = _slow_registry(tmp_path)
    out_dir = tmp_path / "run"
    ready = tmp_path / "ready"
    tmp_file = out_dir / "fetch" / ".tmp-test.part"
    tmp_file.parent.mkdir(parents=True)
    env = _env_with_scripts({
        "TEST_READY_FILE": str(ready),
        "TEST_TMP_FILE": str(tmp_file),
        "PYTHONPATH": str(tmp_path) + os.pathsep + str(SCRIPTS),
    })
    proc = subprocess.Popen(
        [sys.executable, str(SCRIPTS / "fetch_endpoint.py"), "--endpoint", "fake_slow",
         "--symbol", "300308", "--registry", str(reg_path), "--out-dir", str(out_dir)],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        deadline = time.monotonic() + 6
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert ready.exists(), "假源未启动"
        assert tmp_file.exists()
        proc.terminate()
        stdout, stderr = proc.communicate(timeout=8)
    finally:
        if proc.poll() is None:
            proc.kill()
    assert proc.returncode == 3, (proc.returncode, stdout, stderr)
    env_json = json.loads(stdout)
    assert env_json["status"] == "failed"
    assert any("信号" in e.get("error", "") or "SIGTERM" in e.get("error", "") for e in env_json["errors"])
    assert not tmp_file.exists(), "SIGTERM 中断后必须清理本次 .tmp-*.part"


@pytest.mark.parametrize("mode", ["deadline-arg", "timeout-arg", "deadline-env"])
def test_fetch_endpoint_global_deadline_interrupts_long_source(tmp_path, mode):
    _pkg, reg_path = _slow_registry(tmp_path)
    out_dir = tmp_path / "run"
    ready = tmp_path / "ready"
    extra_env: dict = {"TEST_READY_FILE": str(ready), "PYTHONPATH": str(tmp_path) + os.pathsep + str(SCRIPTS)}
    argv = [sys.executable, str(SCRIPTS / "fetch_endpoint.py"), "--endpoint", "fake_slow",
            "--symbol", "300308", "--registry", str(reg_path), "--out-dir", str(out_dir)]
    if mode == "deadline-arg":
        argv += ["--deadline", "0.4"]
    elif mode == "timeout-arg":
        argv += ["--timeout", "0.4"]
    else:
        extra_env["VRA_FETCH_DEADLINE_SEC"] = "0.4"
    env = _env_with_scripts(extra_env)
    started = time.monotonic()
    p = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=8)
    elapsed = time.monotonic() - started
    assert elapsed < 5, f"全局 deadline 未生效: {elapsed:.2f}s"
    assert p.returncode == 3, (p.returncode, p.stdout, p.stderr)
    env_json = json.loads(p.stdout)
    assert env_json["status"] == "failed"
    assert any("deadline" in e.get("error", "").lower() or "超时" in e.get("error", "") for e in env_json["errors"])


def test_em_lock_inode_mismatch_detected(tmp_path):
    path = tmp_path / "eastmoney.lock"
    path.write_text("0", encoding="utf-8")
    with open(path, "a+", encoding="utf-8") as lf:
        common._lock_em_file(lf, timeout=1)
        try:
            assert common._lock_inode_matches(lf, str(path))
            path.unlink()
            path.write_text("1", encoding="utf-8")
            assert not common._lock_inode_matches(lf, str(path)), "锁文件被重建后必须识别为不同 inode"
        finally:
            common._unlock_em_file(lf)


def test_em_get_proxy_failure_reacquires_lock_for_direct_retry(tmp_path, monkeypatch):
    import requests

    class Resp:
        status_code = 200

    seen = []

    class FakeSession:
        def __init__(self, trust_env):
            self.trust_env = trust_env

        def get(self, url, params=None, headers=None, timeout=None):
            seen.append(self.trust_env)
            if self.trust_env:
                raise requests.exceptions.ProxyError("proxy failed")
            return Resp()

    monkeypatch.setattr(common, "EM_LOCK_PATH", str(tmp_path / "eastmoney.lock"))
    monkeypatch.setattr(common, "EM_MIN_INTERVAL", 0.0)
    monkeypatch.setenv("VRA_EM_LOCK_TIMEOUT_SEC", "2")
    monkeypatch.setattr(common, "_em_session", lambda trust_env: FakeSession(trust_env))
    r = common.em_get("https://push2.eastmoney.com/api/qt/stock/get")
    assert r.status_code == 200
    assert seen == [True, False], "代理失败后必须重新排队并直连重试"
    # 锁已释放:再次串行调用不会卡住
    assert common._em_serial(lambda: "ok") == "ok"
