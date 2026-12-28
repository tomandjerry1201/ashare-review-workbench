/**
 * 优雅退出验收:幂等、资源调用顺序、超时强退、异常不挂起、WAL checkpoint、
 * 启动器 stopChild 等待 + SIGKILL 升级,以及真实 API 子进程信号退出集成测试。
 * 全部使用临时目录 / 临时端口,不触碰生产服务或真实 .local。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createGracefulShutdown, shutdownGraceMs, type ShutdownResult } from "../src/shutdown.ts";
import { childStopGraceMs, stopChild } from "../src/startup.ts";
import { closeAllDbs, getMeta, isDbOpen, openDb, setMeta } from "../src/db.ts";
import { logEvent, setLogSink, type LogRecord } from "../src/observability.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ORCH = path.join(REPO, "orchestrator");
const TOKEN = "s".repeat(32);

function captureLogs(): { records: LogRecord[]; restore: () => void } {
  const records: LogRecord[] = [];
  setLogSink((_line, record) => records.push(record));
  return { records, restore: () => setLogSink(null) };
}

function fakeServer(events: string[], opts: { hang?: boolean } = {}) {
  return {
    close(cb?: (error?: Error) => void) { events.push("server.close"); if (!opts.hang) cb?.(); },
    closeIdleConnections() { events.push("server.closeIdleConnections"); },
    closeAllConnections() { events.push("server.closeAllConnections"); },
  };
}

test("shutdown:单次执行、幂等返回同一 Promise、资源调用顺序正确、退出码 0", async () => {
  const events: string[] = [];
  const exits: number[] = [];
  const exitCodes: number[] = [];
  const capture = captureLogs();
  const ctrl = createGracefulShutdown({
    server: fakeServer(events),
    stopScheduler: async () => { events.push("scheduler.stop"); },
    abortRequests: () => { events.push("abort.requests"); return 2; },
    abortInFlight: () => { events.push("abort.inflight"); return 1; },
    abortFetches: () => { events.push("abort.fetches"); return 3; },
    waitFetches: async () => { events.push("wait.fetches"); return true; },
    cleanupLocalAgents: () => { events.push("local.cleanup"); return 1; },
    closeHistoryDuckDb: async () => { events.push("duck.close"); },
    closeAllDbs: () => { events.push("sqlite.close"); },
    exit: (code) => { exits.push(code); },
    setExitCode: (code) => { exitCodes.push(code); },
    graceMs: 1_000,
  });
  try {
    const first = ctrl.trigger({ kind: "signal", signal: "SIGTERM" });
    const second = ctrl.trigger({ kind: "signal", signal: "SIGTERM" });
    assert.equal(first, second, "重复信号必须返回同一个退出流程 Promise");
    assert.equal(ctrl.isShuttingDown(), true);
    const result = await first;
    assert.equal(result.ok, true);
    assert.equal(result.forced, false);
    assert.equal(result.exitCode, 0);
    assert.equal(result.aborted_requests, 2);
    assert.equal(result.aborted_fetches, 3);
    assert.equal(result.errors, undefined);
    assert.deepEqual(exits, [0]);
    assert.deepEqual(exitCodes, [0]);

    const idx = (name: string) => events.indexOf(name);
    assert.ok(idx("server.close") >= 0);
    assert.ok(idx("server.close") < idx("scheduler.stop"), "先停止接受新连接,再停调度器");
    assert.ok(idx("scheduler.stop") < idx("abort.requests"));
    assert.ok(idx("abort.requests") < idx("abort.fetches"));
    assert.ok(idx("abort.fetches") < idx("local.cleanup"));
    assert.ok(idx("local.cleanup") < idx("wait.fetches"));
    assert.ok(idx("wait.fetches") < idx("duck.close"), "等待取数/请求收口后再关历史库");
    assert.ok(idx("duck.close") < idx("sqlite.close"), "最后关 SQLite 做 WAL checkpoint");
    for (const name of ["server.close", "scheduler.stop", "abort.requests", "abort.inflight", "abort.fetches", "local.cleanup", "wait.fetches", "duck.close", "sqlite.close"]) {
      assert.equal(events.filter((e) => e === name).length, 1, `${name} 只能调用一次`);
    }

    // 完成后再触发仍是同一个结果,不重复清理
    const third = ctrl.trigger({ kind: "signal", signal: "SIGINT" });
    assert.equal(third, first);
    await third;
    assert.deepEqual(exits, [0]);
    assert.equal(events.filter((e) => e === "sqlite.close").length, 1);
    assert.ok(capture.records.some((r) => r.event === "shutdown_start"));
    assert.ok(capture.records.some((r) => r.event === "shutdown_duplicate"));
    assert.ok(capture.records.some((r) => r.event === "shutdown_finished" && r.forced === false));
  } finally {
    capture.restore();
  }
});

test("shutdown 超时:按宽限强制关闭连接并以非零退出码退出,不挂起", async () => {
  const events: string[] = [];
  const exits: number[] = [];
  const capture = captureLogs();
  let abortedFetches = 0;
  const ctrl = createGracefulShutdown({
    server: fakeServer(events, { hang: true }),
    stopScheduler: async () => { events.push("scheduler.stop"); },
    abortFetches: () => { abortedFetches += 1; return 1; },
    waitFetches: () => new Promise<boolean>(() => { /* 永不返回 */ }),
    closeAllDbs: () => { events.push("sqlite.close"); },
    exit: (code) => { exits.push(code); },
    graceMs: 40,
  });
  try {
    const started = Date.now();
    const result: ShutdownResult = await ctrl.trigger({ kind: "signal", signal: "SIGTERM" });
    assert.ok(Date.now() - started < 1_000, "超时强退必须很快结束");
    assert.equal(result.ok, false);
    assert.equal(result.forced, true);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(exits, [1]);
    assert.ok(events.includes("server.closeAllConnections"), "超时要强制断开剩余连接");
    assert.ok(abortedFetches >= 1);
    const timeoutLog = capture.records.find((r) => r.event === "shutdown_timeout");
    assert.equal(timeoutLog?.level, "error");
    assert.equal(timeoutLog?.grace_ms, 40);
    assert.ok(capture.records.some((r) => r.event === "shutdown_finished" && r.forced === true));
  } finally {
    capture.restore();
  }
});

test("shutdown 清理步骤抛错只记录并继续后续清理,不挂起", async () => {
  const events: string[] = [];
  const exits: number[] = [];
  const capture = captureLogs();
  const ctrl = createGracefulShutdown({
    server: fakeServer(events),
    stopScheduler: () => { throw new Error("scheduler boom"); },
    abortRequests: () => { events.push("abort.requests"); return 0; },
    abortFetches: () => { events.push("abort.fetches"); return 0; },
    waitFetches: async () => true,
    closeHistoryDuckDb: async () => { events.push("duck.attempt"); throw new Error("duck busy"); },
    closeAllDbs: () => { events.push("sqlite.attempt"); throw new Error("sqlite busy"); },
    exit: (code) => { exits.push(code); },
    graceMs: 500,
  });
  try {
    const result = await ctrl.trigger({ kind: "manual" });
    assert.equal(result.forced, false);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(exits, [0]);
    assert.deepEqual([...(result.errors ?? [])].sort(), ["close_history_db", "close_sqlite", "scheduler"]);
    assert.ok(events.includes("duck.attempt") && events.includes("sqlite.attempt"), "前一步失败仍继续关闭数据库");
    const failed = capture.records.filter((r) => r.event === "shutdown_step_failed");
    assert.equal(failed.length, 3);
    assert.ok(failed.every((r) => r.level === "error"));
  } finally {
    capture.restore();
  }
});

test("shutdown 调用 closeAllDbs 完成 WAL checkpoint 并保持数据可读", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-shutdown-wal-"));
  const capture = captureLogs();
  const exits: number[] = [];
  try {
    const db = openDb(dataRoot);
    setMeta(db, "shutdown_test_key", "persisted-value");
    assert.equal(isDbOpen(dataRoot), true);
    const walPath = path.join(dataRoot, "data.sqlite3-wal");
    const ctrl = createGracefulShutdown({
      server: fakeServer([]),
      closeAllDbs: () => closeAllDbs(),
      exit: (code) => { exits.push(code); },
      graceMs: 500,
    });
    const result = await ctrl.trigger({ kind: "manual" });
    assert.equal(result.ok, true);
    assert.deepEqual(exits, [0]);
    assert.equal(isDbOpen(dataRoot), false, "shutdown 必须关闭并移除缓存连接");
    assert.ok(!fs.existsSync(walPath) || fs.statSync(walPath).size === 0, "WAL 已 checkpoint(截断或删除)");
    const reopened = openDb(dataRoot);
    assert.equal(getMeta(reopened, "shutdown_test_key"), "persisted-value");
    closeAllDbs();
  } finally {
    closeAllDbs();
    capture.restore();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("stopChild:宽限内等待退出,超时升级 SIGKILL;环境变量与默认值", async () => {
  assert.equal(childStopGraceMs({}), 8_000);
  assert.equal(childStopGraceMs({ VRA_CHILD_STOP_GRACE_MS: "123" }), 123);
  assert.equal(childStopGraceMs({ VRA_CHILD_STOP_GRACE_MS: "bogus" }), 8_000);
  assert.equal(shutdownGraceMs({}), 5_000);
  assert.equal(shutdownGraceMs({ VRA_SHUTDOWN_GRACE_MS: "250" }), 250);
  assert.equal(shutdownGraceMs({ VRA_SHUTDOWN_GRACE_MS: "10" }), 100);

  class FakeChild extends EventEmitter {
    pid = 424242;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    kill(): boolean { return true; }
  }
  const child = new FakeChild();
  const signals: NodeJS.Signals[] = [];
  const started = Date.now();
  const stopping = stopChild(child as unknown as ChildProcess, {
    graceMs: 25,
    signalChild: (_child, signal) => { signals.push(signal); },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  child.signalCode = "SIGKILL";
  child.emit("exit", null, "SIGKILL");
  await stopping;
  assert.ok(Date.now() - started >= 25, "必须等宽限期后才升级 SIGKILL");
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.listenerCount("exit"), 0, "退出后移除监听器");
});

async function spawnReady(script: string): Promise<{ child: ChildProcess; exited: Promise<[number | null, NodeJS.Signals | null]> }> {
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("子进程未就绪")), 5_000);
    let buf = "";
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk);
      if (buf.includes("ready")) { clearTimeout(timer); resolve(); }
    });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(`子进程提前退出: ${buf}`)); });
  });
  return { child, exited };
}

test("stopChild 真实子进程:忽略 SIGTERM 的会被 SIGKILL 结束,正常收尾的退出码 0", { skip: process.platform === "win32" }, async () => {
  // 先等子进程装好信号处理器并输出 ready,避免信号早于处理器注册而按默认语义退出
  const stubborn = await spawnReady("process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);");
  try {
    const started = Date.now();
    await stopChild(stubborn.child, { graceMs: 100 });
    const [code, signal] = await stubborn.exited;
    assert.ok(Date.now() - started < 2_000);
    assert.equal(signal, "SIGKILL");
    assert.equal(code, null);
    assert.throws(() => process.kill(stubborn.child.pid!, 0), /ESRCH/);
  } finally {
    try { stubborn.child.kill("SIGKILL"); } catch { /* 已退出 */ }
  }

  const graceful = await spawnReady("process.on('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000);");
  try {
    await stopChild(graceful.child, { graceMs: 1_000 });
    const [code, signal] = await graceful.exited;
    assert.equal(code, 0);
    assert.equal(signal, null);
  } finally {
    try { graceful.child.kill("SIGKILL"); } catch { /* 已退出 */ }
  }
});

test("本机 Agent 信号协调:设置 delegate 后由退出协调器清理,不再自行重发信号被杀", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-shutdown-agent-"));
  const agentPidFile = path.join(dir, "agent.pid");
  const signalFile = path.join(dir, "signal.txt");
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('2.1.226 (Claude Code)'); process.exit(0); }
if (a[0] === '--help') { console.log('--safe-mode --tools --strict-mcp-config --no-session-persistence --output-format --system-prompt --json-schema'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'status') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })); process.exit(0); }
fs.writeFileSync(${JSON.stringify(agentPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const parentScript = path.join(dir, "parent.mjs");
  fs.writeFileSync(parentScript, `
import fs from "node:fs";
import { runLocalAgent, setParentShutdownDelegate, cleanupLocalAgentsOnShutdown } from ${JSON.stringify(new URL("../src/local_agent_runtime.ts", import.meta.url).href)};
const [bin, pidFile, signalFile] = process.argv.slice(2);
setParentShutdownDelegate((signal) => {
  fs.writeFileSync(signalFile, signal);
  cleanupLocalAgentsOnShutdown();
  process.exit(0);
});
runLocalAgent("claude", { systemPrompt: "规则", userPrompt: "等待", timeoutMs: 60_000, env: { CLAUDE_BIN: bin, PATH: process.env.PATH, HOME: process.env.HOME } }).catch(() => {});
setInterval(() => {}, 1000);
setTimeout(() => process.exit(3), 20_000);
`);
  const parent = spawn(process.execPath, [parentScript, bin, agentPidFile, signalFile], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  parent.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const parentExit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => parent.once("exit", (code, signal) => resolve([code, signal])));
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(agentPidFile)) {
      if (Date.now() >= deadline) throw new Error(`假 Agent 未启动: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const agentPid = Number(fs.readFileSync(agentPidFile, "utf8"));
    assert.ok(agentPid > 0);
    assert.equal(parent.kill("SIGTERM"), true);
    const [code, signal] = await Promise.race([
      parentExit,
      new Promise<[number | null, NodeJS.Signals | null]>((_, reject) => {
        setTimeout(() => reject(new Error(`父进程未退出: ${stderr}`)), 10_000).unref();
      }),
    ]);
    assert.equal(code, 0, `delegate 应接管退出而不是重发信号(默认语义): ${stderr}`);
    assert.equal(signal, null);
    assert.equal(fs.readFileSync(signalFile, "utf8"), "SIGTERM");
    const killDeadline = Date.now() + 5_000;
    while (true) {
      try { process.kill(agentPid, 0); } catch { break; }
      if (Date.now() >= killDeadline) throw new Error("Agent 进程未被清理");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) { try { parent.kill("SIGKILL"); } catch { /* 已退出 */ } }
    const pidRaw = fs.existsSync(agentPidFile) ? Number(fs.readFileSync(agentPidFile, "utf8")) : 0;
    if (pidRaw > 0) { try { process.kill(pidRaw, "SIGKILL"); } catch { /* 已退出 */ } }
    try { await parentExit; } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("真实 API 子进程:临时端口+临时数据根,收到 SIGTERM(含重复信号)优雅退出码 0", { skip: process.platform === "win32" }, async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-api-shutdown-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    VRA_DATA_ROOT: dataRoot,
    VRA_API_TOKEN: TOKEN,
    VRA_SCHEDULER: "off",
    VRA_SHUTDOWN_GRACE_MS: "500",
    VRA_UPDATE_CHECK: "0",
  };
  delete env.ASTOCK_HISTORY_DB;
  const child = spawn(process.execPath, [path.join(ORCH, "src", "api.ts"), "--port", "0", "--host", "127.0.0.1"], {
    cwd: ORCH, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const exitPromise = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.once("exit", (code, signal) => resolve([code, signal]));
  });
  try {
    const port = await Promise.race([
      new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`API 启动超时: ${stderr}`)), 15_000);
        child.stderr?.on("data", () => {
          const m = /\[api\] listening http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
        child.once("exit", (code, signal) => { clearTimeout(timer); reject(new Error(`API 提前退出 ${code} ${signal}: ${stderr}`)); });
      }),
      exitPromise.then(([code, signal]) => { throw new Error(`API 提前退出 ${code} ${signal}: ${stderr}`); }),
    ]);
    const health = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(health.status, 200);
    assert.equal((await health.json() as { ok: boolean }).ok, true);

    assert.equal(child.kill("SIGTERM"), true);
    setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* 已退出 */ } }, 20).unref();
    const [code, signal] = await Promise.race([
      exitPromise,
      new Promise<[number | null, NodeJS.Signals | null]>((_, reject) => {
        setTimeout(() => reject(new Error(`API 优雅退出超时: ${stderr}`)), 10_000).unref();
      }),
    ]);
    assert.equal(code, 0, `stderr: ${stderr}`);
    assert.equal(signal, null, `stderr: ${stderr}`);
    assert.match(stderr, /"event":"shutdown_start"/);
    assert.match(stderr, /"event":"shutdown_finished"/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    }
    try { await exitPromise; } catch { /* ignore */ }
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
