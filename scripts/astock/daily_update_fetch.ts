/**
 * daily_update.ts 的取数客户端。
 *
 * - 生产模式:把任务写成 JSON 交给 `scripts/astock/daily_update_fetch.py` 执行。Python 侧只调用
 *   data-access 已登记的源函数 / 统一请求层(`sources.baostock_src` / `sources.eastmoney` /
 *   `sources.tdx_mcp` / `sources.astock_ported` / `sources.astock_defaults`)，不新造 HTTP 请求。
 * - 夹具模式(`--fetch-fixture-dir`，仅用于测试/离线验证):从目录读 `<fixtureName>.json`，不联网、不写库。
 * - 子进程环境继承当前环境(如 TDX_API_KEY 只由子进程读取，不经 TS 打印/落日志)；stdout/stderr 只保留截断尾。
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface FetchTask {
  task: "calendar" | "daily" | "pools" | "index" | "fund" | "minute" | "lhb" | "ref";
  date?: string;
  /** 夹具文件名(不含 .json)；默认 `${task}_${date}` 或 `${task}` */
  fixtureName?: string;
  args?: Record<string, unknown>;
}

export interface FetchEnvelope {
  ok?: boolean;
  status?: string;
  source?: string;
  endpoint?: string;
  fetched_at?: string;
  raw_ref?: string | null;
  error?: string;
  gaps?: unknown[];
  [key: string]: unknown;
}

export interface FetcherOptions {
  repoRoot: string;
  workDir: string;
  fixtureDir?: string | null;
  python?: string | null;
  /** 单次任务超时；默认 daily/minute 6 小时，其余 10 分钟 */
  timeoutMs?: number;
}

function defaultFixtureName(task: FetchTask): string {
  if (task.fixtureName) return task.fixtureName;
  const slug = task.task.replace(/[^a-zA-Z0-9_-]/g, "_");
  return task.date ? `${slug}_${task.date}` : slug;
}

function resolvePython(repoRoot: string, explicit?: string | null): string {
  if (explicit?.trim()) return explicit.trim();
  const env = process.env.ASTOCK_DAILY_UPDATE_PYTHON?.trim();
  if (env) return env;
  const venv = path.join(repoRoot, ".venv", "bin", "python");
  try {
    fs.accessSync(venv, fs.constants.X_OK);
    return venv;
  } catch {
    return "python3";
  }
}

function truncateTail(text: string, max = 2000): string {
  const s = text.trim();
  return s.length > max ? `...${s.slice(-max)}` : s;
}

function sanitizeErrorText(text: string): string {
  // 子进程错误文本已由 Python 侧 redact_text 处理；这里再截断并避免超长。
  return truncateTail(text.replace(/[\r\n]+/g, " "), 1200);
}

export class Fetcher {
  private opts: FetcherOptions;
  private children = new Set<ChildProcess>();

  constructor(opts: FetcherOptions) {
    this.opts = opts;
  }

  /** 终止当前所有取数子进程（信号清理/超时安全网） */
  terminateAll(signal: NodeJS.Signals = "SIGTERM"): void {
    for (const child of this.children) {
      try {
        child.kill(signal);
      } catch {
        /* ignore */
      }
    }
  }

  /** 终止并等待子进程退出（宽限后 SIGKILL），供 SIGINT/SIGTERM 清理使用 */
  async shutdown(signal: NodeJS.Signals = "SIGTERM", graceMs = 3000): Promise<void> {
    const children = [...this.children];
    if (!children.length) return;
    for (const child of children) {
      try {
        child.kill(signal);
      } catch {
        /* ignore */
      }
    }
    const waitClose = (child: ChildProcess): Promise<void> =>
      new Promise((resolve) => {
        if (!this.children.has(child)) return resolve();
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          resolve();
        };
        child.once("close", done);
        setTimeout(done, graceMs);
      });
    await Promise.all(children.map((c) => waitClose(c)));
    for (const child of [...this.children]) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
    // 再给极短时间让 close 事件清理 set
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }

  get fixtureMode(): boolean {
    return Boolean(this.opts.fixtureDir);
  }

  async run(task: FetchTask): Promise<FetchEnvelope> {
    if (this.opts.fixtureDir) return this.runFixture(task);
    return this.runHelper(task);
  }

  private runFixture(task: FetchTask): FetchEnvelope {
    const name = defaultFixtureName(task);
    const file = path.join(this.opts.fixtureDir as string, `${name}.json`);
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, status: "failed", error: `fixture 格式不是对象: ${name}.json` };
      }
      const env = parsed as FetchEnvelope;
      if (env.status === undefined) env.status = env.ok === false ? "failed" : "ok";
      if (env.ok === undefined) env.ok = env.status === "ok" || env.status === "partial";
      return env;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { ok: false, status: "failed", error: `fixture 不存在: ${name}.json` };
      }
      return {
        ok: false,
        status: "failed",
        error: `fixture 读取失败: ${name}.json (${e instanceof Error ? e.message : String(e)})`,
      };
    }
  }

  private async runHelper(task: FetchTask): Promise<FetchEnvelope> {
    const helper = path.join(this.opts.repoRoot, "scripts", "astock", "daily_update_fetch.py");
    if (!fs.existsSync(helper)) {
      return { ok: false, status: "failed", error: `取数 helper 不存在: ${helper}` };
    }
    const taskDir = path.join(this.opts.workDir, "tasks");
    const resultDir = path.join(this.opts.workDir, "results");
    fs.mkdirSync(this.opts.workDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.opts.workDir, 0o700);
    } catch {
      /* ignore */
    }
    fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(resultDir, { recursive: true, mode: 0o700 });
    const stamp = `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-${crypto
      .randomBytes(4)
      .toString("hex")}`;
    const taskPath = path.join(taskDir, `${task.task}-${stamp}.json`);
    const outPath = path.join(resultDir, `${task.task}-${stamp}.json`);
    const payload = {
      task: task.task,
      date: task.date ?? null,
      args: task.args ?? {},
      out_dir: this.opts.workDir,
      work_dir: this.opts.workDir,
    };
    // 任务文件可能包含本地私有的基金代码清单：只写本机维护目录，权限 0600。
    fs.writeFileSync(taskPath, JSON.stringify(payload, null, 1), { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(taskPath, 0o600);
    } catch {
      /* ignore */
    }

    const python = resolvePython(this.opts.repoRoot, this.opts.python);
    const timeoutMs =
      this.opts.timeoutMs ?? (task.task === "daily" || task.task === "minute" ? 6 * 60 * 60 * 1000 : 10 * 60 * 1000);
    const child = spawn(python, [helper, "--task", taskPath, "--out", outPath], {
      cwd: this.opts.repoRoot,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONDONTWRITEBYTECODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4000) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    const spawnError = await new Promise<Error | null>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        resolve(new Error(`取数 helper 超时(${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      child.once("error", (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(err);
      });
      child.once("close", () => {
        this.children.delete(child);
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(null);
      });
    });
    if (spawnError) {
      return {
        ok: false,
        status: "failed",
        error: `取数 helper 启动/执行失败: ${sanitizeErrorText(spawnError.message)}`,
      };
    }
    let envelope: FetchEnvelope | null = null;
    if (fs.existsSync(outPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(outPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          envelope = parsed as FetchEnvelope;
        }
      } catch (e) {
        return {
          ok: false,
          status: "failed",
          error: `取数 helper 输出无法解析: ${sanitizeErrorText(e instanceof Error ? e.message : String(e))}`,
        };
      }
    }
    if (!envelope) {
      return {
        ok: false,
        status: "failed",
        error: `取数 helper 未产出结果${stderr.trim() ? `: ${sanitizeErrorText(stderr)}` : ""}`,
      };
    }
    if (envelope.status === undefined) envelope.status = envelope.ok === false ? "failed" : "ok";
    if (envelope.ok === undefined) envelope.ok = envelope.status === "ok" || envelope.status === "partial";
    return envelope;
  }
}
