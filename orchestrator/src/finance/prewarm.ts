/**
 * 后台预热(金融垂类):把页面要用的快照提前取好,页面打开走缓存/SWR 不再等慢源。
 *
 * 触发来源:
 *  1. 调度器 beat(约每分钟):服务启动后第一次 beat 预热交易日历与慢源;
 *     交易时段内每 VRA_PREWARM_PAGE_INTERVAL_SEC(默认 120s)按交易日 gate 刷新 today / review / sectors;
 *     每 VRA_PREWARM_SLOW_INTERVAL_SEC(默认 1200s) refreshed 慢源 gpu_rent_thermometer / dram_spot_thermo / rss_news。
 *  2. 收盘任务 shortline_close_fetch 成功后调用 triggerClosePrewarm:后台预热短线其余页面端点(不阻塞收盘任务)。
 *
 * 纪律:
 *  - 后台任务不阻塞调度 tick;单飞(同一任务同一时间只跑一份),失败记录在状态与日志、不覆盖旧快照。
 *  - 不存个人数据、不向外部发送用户数据;只调用既有取数层端点。
 *  - 所有函数可注入 fetch / pageQuery / 时钟 / env,测试不碰真实网络与定时器。
 */
import type { GateResult, JobContext } from "../notify.ts";
import { logEvent } from "../observability.ts";
import { fetchEndpoint, pageQuery, type FetchResult, type ServiceContext } from "../service.ts";
import { rememberPageCalendarFacts } from "./page_calendar.ts";
import { calendarFromEnvelope } from "./session.ts";

export interface PrewarmDeps {
  fetch?: typeof fetchEndpoint;
  pageQuery?: typeof pageQuery;
  /** 测试注入时钟;默认用 beat 的 now / new Date() */
  now?: () => Date;
  /** 环境变量覆盖(测试用);默认 process.env */
  env?: NodeJS.ProcessEnv;
  /** 慢源/收盘端点单次取数超时(默认 VRA_PREWARM_TIMEOUT_MS 或 60s) */
  timeoutMs?: number;
  /** 页面预热查询列表(默认 today / review / sectors) */
  pageQueries?: readonly string[];
}

export interface PrewarmTaskResult {
  task: string;
  ok: boolean;
  detail: string;
  duration_ms: number;
  failures?: string[];
}

export interface PrewarmStatus {
  running: string[];
  tasks: Record<string, PrewarmTaskResult>;
  calendar_day?: string;
  last_slow_at?: string;
  last_page_at?: string;
  close_day?: string;
}

const TZ_DAY_START = "09:15";
const TZ_DAY_END = "15:05";
const RUNNING_KEYS = new Set(["calendar", "slow", "pages", "close"]);

export const PREWARM_PAGE_QUERIES: readonly string[] = ["today", "review", "sectors"];

/** 慢源预热:与页面块使用同一端点与参数(保证快照键一致,页面能直接命中)。 */
export const PREWARM_SLOW_TARGETS: readonly { endpoint: string; args?: Record<string, unknown>; label: string }[] = [
  { endpoint: "gpu_rent_thermometer", label: "GPU 租金" },
  { endpoint: "dram_spot_thermo", label: "DRAM 现货" },
  { endpoint: "rss_news", args: { industry: "ai", per_source: 10 }, label: "RSS 资讯" },
];

/** 收盘后补预热:短线页面其余历史/页面端点(已收盘取数任务覆盖 daily/settled/structure/facts/board_ladder)。 */
export const CLOSE_PREWARM_ENDPOINTS: readonly { endpoint: string; label: string }[] = [
  { endpoint: "cn_shortline_emotion", label: "情绪四项" },
  { endpoint: "cn_shortline_cycle", label: "情绪周期" },
  { endpoint: "cn_shortline_themes", label: "题材事件树" },
  { endpoint: "cn_shortline_firstboard", label: "首板名单" },
  { endpoint: "cn_shortline_theme_rotation", label: "题材轮动" },
];

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function prewarmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.VRA_PREWARM_ENABLED ?? env.VRA_PREWARM ?? "1";
  return !["0", "false", "no", "off", "disable", "disabled", ""].includes(raw.trim().toLowerCase());
}

/** 交易时段页面块预热间隔(秒;默认 120,范围 30..3600) */
export function prewarmPageIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.VRA_PREWARM_PAGE_INTERVAL_SEC, 120, 30, 3600) * 1000;
}

/** 慢源预热间隔(秒;默认 1200 = 20 分钟,范围 60..86400) */
export function prewarmSlowIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.VRA_PREWARM_SLOW_INTERVAL_SEC, 1200, 60, 86_400) * 1000;
}

/** 后台预热单次取数超时(毫秒;默认 60s,范围 5s..300s) */
export function prewarmTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.VRA_PREWARM_TIMEOUT_MS, 60_000, 5_000, 300_000);
}

function errText(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 160);
}

function envelopeStatus(envelope: unknown): string {
  const st = (envelope as { status?: unknown } | null | undefined)?.status;
  return typeof st === "string" ? st : "";
}

function envelopeReason(envelope: unknown): string {
  const e = (envelope ?? {}) as { reason?: unknown; error?: unknown; missing?: unknown };
  const firstMissing = Array.isArray(e.missing) ? (e.missing[0] as { reason?: unknown } | undefined)?.reason : undefined;
  const why = [e.reason, e.error, firstMissing].find((x): x is string => typeof x === "string" && x.trim() !== "");
  return why ? why.slice(0, 120) : "";
}

interface State {
  running: Set<string>;
  tasks: Record<string, PrewarmTaskResult>;
  calendarDay?: string;
  lastSlowAt?: number;
  lastPageAt?: number;
  closeDay?: string;
}

const states = new Map<string, State>();

function stateOf(ctx: Pick<ServiceContext, "dataRoot">): State {
  const key = String(ctx.dataRoot ?? "");
  let st = states.get(key);
  if (!st) {
    st = { running: new Set(), tasks: {} };
    states.set(key, st);
  }
  return st;
}

/** 测试用:清空预热状态(不等价于取消在途;取消依赖 abortAllInFlightFetches) */
export function resetPrewarmForTests(): void {
  states.clear();
}

export function prewarmStatus(ctx: Pick<ServiceContext, "dataRoot">): PrewarmStatus {
  const st = stateOf(ctx);
  return {
    running: [...st.running],
    tasks: { ...st.tasks },
    ...(st.calendarDay ? { calendar_day: st.calendarDay } : {}),
    ...(st.lastSlowAt ? { last_slow_at: new Date(st.lastSlowAt).toISOString() } : {}),
    ...(st.lastPageAt ? { last_page_at: new Date(st.lastPageAt).toISOString() } : {}),
    ...(st.closeDay ? { close_day: st.closeDay } : {}),
  };
}

function recordTask(ctx: Pick<ServiceContext, "dataRoot">, key: string, result: PrewarmTaskResult, logWarn = true): void {
  const st = stateOf(ctx);
  st.tasks[key] = result;
  if (!result.ok && logWarn) {
    logEvent("warn", "prewarm_task_failed", { task: key, detail: result.detail.slice(0, 160) });
  }
}

// ---------------------------------------------------------------- 可直接等待的核心任务(测试/手动触发)

/** 预热交易日历:刷新 fetch_trade_calendar 并把当天日期事实写入进程内缓存(页面之后跳过在线探针)。 */
export async function prewarmCalendar(ctx: ServiceContext, deps: PrewarmDeps = {}): Promise<PrewarmTaskResult> {
  const t0 = Date.now();
  const fetch = deps.fetch ?? fetchEndpoint;
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  try {
    const r = await fetch(ctx, {
      endpoint: "fetch_trade_calendar",
      symbol: "300308",
      consistency: { mode: "fresh" },
      timeout_ms: deps.timeoutMs ?? Math.min(15_000, prewarmTimeoutMs(env)),
    });
    const facts = calendarFromEnvelope(r.envelope as never);
    if (!facts) {
      return { task: "calendar", ok: false, detail: "交易日历响应无法解析", duration_ms: Date.now() - t0 };
    }
    const stored = rememberPageCalendarFacts(ctx.dataRoot, now().toISOString(), facts, "online");
    return {
      task: "calendar",
      ok: true,
      detail: stored ? "交易日历已预热并写入当天缓存" : "交易日历已预热(未写入当天缓存:日期不自洽或无数据根)",
      duration_ms: Date.now() - t0,
    };
  } catch (e) {
    return { task: "calendar", ok: false, detail: `交易日历预热失败:${errText(e)}`, duration_ms: Date.now() - t0 };
  }
}

/** 预热慢外部源(一次并行 / 逐个隔离):gpu / dram / rss,超时用后台较长的 60s;失败不写快照。 */
export async function prewarmSlow(ctx: ServiceContext, deps: PrewarmDeps = {}): Promise<PrewarmTaskResult> {
  const t0 = Date.now();
  const fetch = deps.fetch ?? fetchEndpoint;
  const env = deps.env ?? process.env;
  const timeout = deps.timeoutMs ?? prewarmTimeoutMs(env);
  const targets = PREWARM_SLOW_TARGETS;
  const results = await Promise.all(targets.map(async (t): Promise<{ label: string; ok: boolean; detail?: string }> => {
    try {
      const r: FetchResult = await fetch(ctx, {
        endpoint: t.endpoint,
        ...(t.args ? { args: t.args } : {}),
        consistency: { mode: "fresh" },
        timeout_ms: timeout,
      });
      const st = envelopeStatus(r.envelope);
      if (st === "ok" || st === "partial") return { label: t.label, ok: true, ...(st === "partial" ? { detail: "部分" } : {}) };
      return { label: t.label, ok: false, detail: envelopeReason(r.envelope) || `状态 ${st || "unknown"}` };
    } catch (e) {
      return { label: t.label, ok: false, detail: errText(e) };
    }
  }));
  const failures = results.filter((r) => !r.ok).map((r) => `${r.label}(${r.detail || "没取到"})`);
  const okLabels = results.filter((r) => r.ok).map((r) => r.label);
  return {
    task: "slow",
    ok: failures.length === 0,
    detail: `已预热:${okLabels.join("、") || "无"}${failures.length ? `;没取到:${failures.join(";")}` : ""}`,
    duration_ms: Date.now() - t0,
    ...(failures.length ? { failures } : {}),
  };
}

/** 预热页面块(today / review / sectors):用 pageQuery(force refresh)逐个刷新快照;失败记录但不覆盖旧数据。 */
export async function prewarmPages(ctx: ServiceContext, deps: PrewarmDeps = {}): Promise<PrewarmTaskResult> {
  const t0 = Date.now();
  const runPage: typeof pageQuery = deps.pageQuery ?? pageQuery;
  const queries = deps.pageQueries ?? PREWARM_PAGE_QUERIES;
  const okPages: string[] = [];
  const failures: string[] = [];
  for (const query of queries) {
    try {
      const page = await runPage(
        ctx,
        { query, refresh: true },
        {
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          log: () => {},
          onQueryLog: () => {},
        },
      );
      const bad = page.blocks.filter((b) => b.status === "missing" || b.status === "failed");
      if (bad.length) {
        failures.push(`${query}:${bad.map((b) => b.id).join(",")}`);
      } else {
        okPages.push(query);
      }
    } catch (e) {
      failures.push(`${query}:${errText(e)}`);
    }
  }
  return {
    task: "pages",
    ok: failures.length === 0,
    detail: `已预热:${okPages.join("、") || "无"}${failures.length ? `;失败:${failures.join(";")}` : ""}`,
    duration_ms: Date.now() - t0,
    ...(failures.length ? { failures } : {}),
  };
}

/** 收盘后补预热短线页面端点(不阻塞收盘任务;失败不影响已取到的收盘数据)。 */
export async function prewarmClose(ctx: ServiceContext, day: string, deps: PrewarmDeps = {}): Promise<PrewarmTaskResult> {
  const t0 = Date.now();
  const fetch = deps.fetch ?? fetchEndpoint;
  const env = deps.env ?? process.env;
  const timeout = deps.timeoutMs ?? prewarmTimeoutMs(env);
  const okLabels: string[] = [];
  const failures: string[] = [];
  for (const t of CLOSE_PREWARM_ENDPOINTS) {
    try {
      const r: FetchResult = await fetch(ctx, {
        endpoint: t.endpoint,
        args: { date: day },
        consistency: { mode: "fresh" },
        timeout_ms: timeout,
      });
      const st = envelopeStatus(r.envelope);
      if (st === "ok" || st === "partial") okLabels.push(st === "partial" ? `${t.label}(部分)` : t.label);
      else failures.push(`${t.label}(${envelopeReason(r.envelope) || `状态 ${st || "unknown"}`})`);
    } catch (e) {
      failures.push(`${t.label}(${errText(e)})`);
    }
  }
  return {
    task: "close",
    ok: failures.length === 0,
    detail: `${day} 已预热:${okLabels.join("、") || "无"}${failures.length ? `;没取到:${failures.join(";")}` : ""}`,
    duration_ms: Date.now() - t0,
    ...(failures.length ? { failures } : {}),
  };
}

// ---------------------------------------------------------------- 后台触发(不阻塞调度 tick)

function launchBackground(
  ctx: ServiceContext,
  st: State,
  key: string,
  run: () => Promise<PrewarmTaskResult>,
): boolean {
  if (st.running.has(key) || !RUNNING_KEYS.has(key)) return false;
  st.running.add(key);
  void (async () => {
    let result: PrewarmTaskResult;
    try {
      result = await run();
    } catch (e) {
      result = { task: key, ok: false, detail: errText(e), duration_ms: 0 };
    }
    recordTask(ctx, key, result);
    st.running.delete(key);
  })();
  return true;
}

/** 收盘任务成功后调用:后台补预热短线其余页面端点(single-flight,同一天只触发一次)。 */
export function triggerClosePrewarm(j: Pick<JobContext, "ctx" | "day">, deps: PrewarmDeps = {}): boolean {
  const env = deps.env ?? process.env;
  if (!prewarmEnabled(env)) return false;
  const st = stateOf(j.ctx);
  if (st.closeDay === j.day || st.running.has("close")) return false;
  st.closeDay = j.day;
  return launchBackground(j.ctx, st, "close", () => prewarmClose(j.ctx, j.day, deps));
}

export interface PrewarmBeatInput {
  ctx: ServiceContext;
  day: string;
  hm: string;
  now: Date;
  signal?: AbortSignal;
  gate: () => Promise<GateResult>;
}

function withinTradingWindow(hm: string): boolean {
  return hm >= TZ_DAY_START && hm <= TZ_DAY_END;
}

/**
 * 调度器每拍调用:只做判断与后台触发,不等待慢任务完成,不影响 tick。
 *  - 启动后第一次 beat 触发当天日历预热 + 慢源预热;
 *  - 交易时段内按间隔(gate=open)后台刷新 today / review / sectors;
 *  - 跨日重新预热日历。
 */
export async function prewarmBeat(b: PrewarmBeatInput, deps: PrewarmDeps = {}): Promise<string | void> {
  const env = deps.env ?? process.env;
  if (!prewarmEnabled(env)) return;
  if (b.signal?.aborted) return;
  const ctx = b.ctx;
  const st = stateOf(ctx);
  const now = deps.now ? deps.now() : b.now;
  const nowMs = now.getTime();
  const launched: string[] = [];

  // 交易日历:启动后 / 跨日预热一次
  if (st.calendarDay !== b.day && launchBackground(ctx, st, "calendar", () => prewarmCalendar(ctx, { ...deps, now: () => now }))) {
    st.calendarDay = b.day;
    launched.push("calendar");
  }

  // 慢源:每 20 分钟(可配置)后台预热一次
  const slowInterval = prewarmSlowIntervalMs(env);
  if ((st.lastSlowAt === undefined || nowMs - st.lastSlowAt >= slowInterval) && launchBackground(ctx, st, "slow", () => prewarmSlow(ctx, deps))) {
    st.lastSlowAt = nowMs;
    launched.push("slow");
  }

  // 页面块:只在交易时段 + 交易日 gate=open 时按间隔后台刷新
  const pageInterval = prewarmPageIntervalMs(env);
  if (withinTradingWindow(b.hm) && (st.lastPageAt === undefined || nowMs - st.lastPageAt >= pageInterval)) {
    let gate: GateResult;
    try {
      gate = await b.gate();
    } catch (e) {
      gate = { status: "unavailable", reason: errText(e) };
    }
    // 无论开/关都记这次检查时刻,避免每拍重复问门;不可用由调度器 15 分钟后重试
    st.lastPageAt = nowMs;
    if (gate.status === "open" && launchBackground(ctx, st, "pages", () => prewarmPages(ctx, deps))) {
      launched.push("pages");
    }
  }

  return launched.length ? `预热已触发:${launched.join(",")}` : undefined;
}
