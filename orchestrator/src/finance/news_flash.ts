/**
 * 新闻快讯：东方财富 7x24 快讯抓取、落库与自适应轮询。
 *
 * 存储：业务主库 `<dataRoot>/data.sqlite3` 的 `news_flash` 表（迁移 v2）与 `news_flash_favorites` 收藏表（迁移 v3）。
 * 和行情历史库（DuckDB，只读）分开：快讯是应用自己的消息流，需要事务写入、去重、翻页和清理。
 *
 * 抓取纪律：
 * - 固定一套浏览器请求头（UA / Accept / Accept-Language / Referer / Origin），不轮换 UA、不伪造会话；
 * - 同一时间最多一个在途请求（single-flight），请求间至少 1 秒（翻页间隔 1 秒）；
 * - 403 不重试，429 按 Retry-After 退避（封顶 10 分钟）；5xx / 网络错误最多重试一次；
 * - 频率按北京时间与是否交易日自适应：
 *     交易日 07:30–09:30 盘前 5 分钟；09:30–11:30 / 13:00–15:00 盘中 1 分钟；
 *     11:30–13:00 午间 5 分钟；15:00–21:00 盘后 5 分钟；其余时段 30 分钟；
 *     非交易日 30 分钟。实际间隔加 ±10% 抖动，失败时指数退避（最多 8 倍）。
 * - 只取公开快讯列表，不绕过登录 / 验证码 / 封禁；限流或不可用时如实记录 last_error，保留旧数据。
 */
import { kvGet, kvSet, openDb, tx } from "../db.ts";
import { logEvent } from "../observability.ts";
import { ServiceError, fetchEndpoint, type ServiceContext } from "../service.ts";
import { beijingClock, rememberPageCalendarFacts, resolveLocalPageCalendar } from "./page_calendar.ts";
import { calendarFromEnvelope, type CalendarFacts } from "./session.ts";

export const NEWS_FLASH_SOURCE = "eastmoney";
export const NEWS_FLASH_ENDPOINT = "https://np-listapi.eastmoney.com/comm/web/getFastNewsList";
export const NEWS_FLASH_PAGE_SIZE = 50;
export const NEWS_FLASH_MAX_PAGES = 3;
export const NEWS_FLASH_RETENTION_DAYS = 30;
export const NEWS_FLASH_STATE_KEY = "news_flash_state";
export const NEWS_FLASH_MIN_REQUEST_INTERVAL_MS = 1_000;
export const NEWS_FLASH_PAGE_DELAY_MS = 1_000;
export const NEWS_FLASH_RETRY_AFTER_MAX_MS = 10 * 60 * 1000;
export const NEWS_FLASH_TIMEOUT_MS = 10_000;

/** 固定指纹：同一来源始终用同一套请求头，不随请求轮换。 */
export const NEWS_FLASH_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Referer: "https://kuaixun.eastmoney.com/",
  Origin: "https://kuaixun.eastmoney.com",
});

export type NewsFlashPeriod = "trading" | "pre_market" | "post_market" | "lunch" | "off_hours" | "non_trading_day";

export interface NewsFlashSchedule {
  period: NewsFlashPeriod;
  label: string;
  /** 基础轮询间隔（毫秒，未加抖动） */
  interval_ms: number;
}

export interface NewsFlashItem {
  id: string;
  published_at: string;
  sort_key: number;
  title: string;
  summary: string;
  url: string;
  source: string;
  stocks: string[];
  fetched_at: string;
  /** 是否已收藏（本机业务库，收藏的快讯不会被保留期清理） */
  favorite: boolean;
}

export interface NewsFlashState {
  last_fetch_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  last_inserted: number;
  retry_after_until: string | null;
}

export interface NewsFlashRefreshResult {
  ok: boolean;
  inserted: number;
  pages: number;
  fetched_at: string;
  error: string | null;
}

export interface NewsFlashView {
  items: NewsFlashItem[];
  total: number;
  has_more: boolean;
  /** 当前筛选（含关键词）下的收藏总数 */
  favorite_total: number;
  /** 当前页码（从 1 开始） */
  page: number;
  page_size: number;
  page_count: number;
  source: string;
  generated_at: string;
  state: NewsFlashState;
  schedule: NewsFlashSchedule & {
    trading_day: boolean | null;
    trading_day_source: string;
    next_poll_at: string | null;
    now_hm: string;
  };
}

export interface NewsFlashFavoriteResult {
  ok: true;
  id: string;
  favorite: boolean;
}

export interface NewsFlashDeps {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  rng?: () => number;
  /** 测试可关掉交易日历的在线探测 */
  allowOnlineCalendar?: boolean;
}

const EMPTY_STATE: NewsFlashState = {
  last_fetch_at: null,
  last_success_at: null,
  last_error: null,
  consecutive_failures: 0,
  last_inserted: 0,
  retry_after_until: null,
};

interface Runtime {
  inFlight: Promise<NewsFlashRefreshResult> | null;
  lastAttemptAt: number;
  nextPollAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  tradingDay?: { date: string; trading: boolean; source: string };
}

const runtimes = new Map<string, Runtime>();
const tradingDayCache = new Map<string, { date: string; trading: boolean; source: string }>();

function runtimeOf(dataRoot: string): Runtime {
  const key = String(dataRoot ?? "");
  let rt = runtimes.get(key);
  if (!rt) {
    rt = { inFlight: null, lastAttemptAt: 0, nextPollAt: null, timer: null, stopped: true };
    runtimes.set(key, rt);
  }
  return rt;
}

/** 测试用：清空进程内调度 / 交易日缓存，不删除数据库里的数据。 */
export function resetNewsFlashRuntimeForTests(): void {
  for (const rt of runtimes.values()) {
    if (rt.timer) clearTimeout(rt.timer);
  }
  runtimes.clear();
  tradingDayCache.clear();
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function beijingDateTime(now: Date): string {
  const clock = beijingClock(now.toISOString());
  if (!clock) return now.toISOString();
  const sec = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(now);
  return `${clock.date} ${sec}`;
}

function weekdayOf(day: string): number {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? 1 : d.getUTCDay();
}

function isWeekendDay(day: string): boolean {
  const wd = weekdayOf(day);
  return wd === 0 || wd === 6;
}

/** 按北京时间与是否交易日给出轮询档位。纯函数，边界按分钟闭区间左闭右开。 */
export function scheduleOf(now: Date, tradingDay: boolean | null): NewsFlashSchedule {
  const clock = beijingClock(now.toISOString());
  const hm = clock ? clock.minutes : 0;
  if (tradingDay === false) return { period: "non_trading_day", label: "非交易日（缓慢）", interval_ms: 30 * 60_000 };
  if (hm >= 9 * 60 + 30 && hm < 11 * 60 + 30) return { period: "trading", label: "盘中（快速）", interval_ms: 60_000 };
  if (hm >= 13 * 60 && hm < 15 * 60) return { period: "trading", label: "盘中（快速）", interval_ms: 60_000 };
  if (hm >= 7 * 60 + 30 && hm < 9 * 60 + 30) return { period: "pre_market", label: "盘前（适中）", interval_ms: 5 * 60_000 };
  if (hm >= 11 * 60 + 30 && hm < 13 * 60) return { period: "lunch", label: "午间休市（适中）", interval_ms: 5 * 60_000 };
  if (hm >= 15 * 60 && hm < 21 * 60) return { period: "post_market", label: "盘后（适中）", interval_ms: 5 * 60_000 };
  if (tradingDay === null) return { period: "off_hours", label: "时段未确认（适中）", interval_ms: 5 * 60_000 };
  return { period: "off_hours", label: "夜间（缓慢）", interval_ms: 30 * 60_000 };
}

function readState(dataRoot: string): NewsFlashState {
  try {
    const raw = kvGet<Record<string, unknown> | null>(openDb(dataRoot), NEWS_FLASH_STATE_KEY);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...EMPTY_STATE };
    const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
    return {
      last_fetch_at: str(raw.last_fetch_at),
      last_success_at: str(raw.last_success_at),
      last_error: str(raw.last_error),
      consecutive_failures: typeof raw.consecutive_failures === "number" && Number.isFinite(raw.consecutive_failures)
        ? Math.max(0, Math.trunc(raw.consecutive_failures)) : 0,
      last_inserted: typeof raw.last_inserted === "number" && Number.isFinite(raw.last_inserted)
        ? Math.max(0, Math.trunc(raw.last_inserted)) : 0,
      retry_after_until: str(raw.retry_after_until),
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

function writeState(dataRoot: string, next: NewsFlashState): void {
  const db = openDb(dataRoot);
  tx(db, () => { kvSet(db, NEWS_FLASH_STATE_KEY, next); });
}

function scrubbedError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/https?:\/\/\S+/gi, "上游接口").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
}

export interface RawNewsFlash {
  code?: unknown;
  title?: unknown;
  summary?: unknown;
  showTime?: unknown;
  realSort?: unknown;
  url_unique?: unknown;
  stockList?: unknown;
  uniqueUrl?: unknown;
}

function normalizeItem(raw: RawNewsFlash, fetchedAt: string): NewsFlashItem | null {
  const id = typeof raw.code === "string" ? raw.code.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id || !/^[A-Za-z0-9_-]{6,64}$/.test(id) || !title) return null;
  const showTime = typeof raw.showTime === "string" ? raw.showTime.trim() : "";
  const publishedAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(showTime) ? showTime : "";
  if (!publishedAt) return null;
  const rawSort = raw.realSort;
  const sortKey = typeof rawSort === "number" && Number.isFinite(rawSort)
    ? Math.trunc(rawSort)
    : typeof rawSort === "string" && /^\d{1,18}$/.test(rawSort.trim())
      ? Number(rawSort.trim())
      : Number(id.replace(/\D/g, "").slice(0, 15)) || 0;
  const summaryRaw = typeof raw.summary === "string" ? raw.summary.trim() : "";
  // 源端 summary 常以「【标题】正文」开头；只去掉与标题重复的前缀，保留正文
  const summary = summaryRaw.startsWith(`【${title}】`) ? summaryRaw.slice(title.length + 2).trim() : summaryRaw;
  const urlRaw = typeof raw.uniqueUrl === "string" ? raw.uniqueUrl.trim()
    : typeof raw.url_unique === "string" ? raw.url_unique.trim() : "";
  const url = /^https:\/\/(?:finance|wap)\.eastmoney\.com\/a\/[A-Za-z0-9_-]+\.html$/.test(urlRaw)
    ? urlRaw : `https://finance.eastmoney.com/a/${id}.html`;
  const stocks = Array.isArray(raw.stockList)
    ? raw.stockList.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 32).slice(0, 50)
    : [];
  return {
    id, published_at: publishedAt, sort_key: sortKey, title, summary, url,
    source: NEWS_FLASH_SOURCE, stocks, fetched_at: fetchedAt, favorite: false,
  };
}

/** 解析东财快讯响应；兼容新接口 data.fastNewsList 与旧的 LivesList 包裹。 */
export function parseNewsFlashResponse(payload: unknown, fetchedAt = new Date().toISOString()): NewsFlashItem[] {
  const root = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (!root) throw new Error("快讯响应不是 JSON 对象");
  const code = root.code;
  if (code !== undefined && code !== 1 && code !== "1") {
    const msg = typeof root.message === "string" ? root.message.slice(0, 80) : "上游返回错误";
    throw new Error(`快讯接口返回失败：${msg}`);
  }
  const data = root.data && typeof root.data === "object" ? root.data as Record<string, unknown> : null;
  const list = Array.isArray(data?.fastNewsList)
    ? data!.fastNewsList
    : Array.isArray(root.LivesList) ? root.LivesList : null;
  if (!list) throw new Error("快讯响应缺少列表");
  const out: NewsFlashItem[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as RawNewsFlash;
    // 旧接口字段名
    const normalized: RawNewsFlash = {
      ...r,
      code: r.code ?? raw.id,
      showTime: r.showTime ?? raw.showtime,
      realSort: r.realSort ?? raw.sort,
      summary: r.summary ?? raw.digest,
      stockList: r.stockList,
    };
    const item = normalizeItem(normalized, fetchedAt);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function buildUrl(pageIndex: number, pageSize: number, rng: () => number, sortEnd = ""): string {
  const params = new URLSearchParams({
    client: "web",
    biz: "web_news_col",
    fastColumn: "102",
    sortEnd,
    needInteractData: "0",
    page_index: String(pageIndex),
    pageSize: String(pageSize),
    fields: "code,showTime,title,mediaName,summary,image,url,uniqueUrl,Np_dst",
    types: "1,20",
    req_trace: String(Date.now()) + String(Math.floor(rng() * 900 + 100)),
  });
  return `${NEWS_FLASH_ENDPOINT}?${params.toString()}`;
}

interface FetchedPage {
  items: NewsFlashItem[];
  /** 下游游标：源端 data.sortEnd，下一页必须带上它才能翻到更早的快讯 */
  sortEnd: string | null;
}

function retryAfterMs(res: Response, nowMs: number): number {
  const raw = res.headers.get("retry-after");
  if (!raw) return 0;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.min(Math.trunc(sec * 1000), NEWS_FLASH_RETRY_AFTER_MAX_MS);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - nowMs), NEWS_FLASH_RETRY_AFTER_MAX_MS);
  return 0;
}

async function fetchPage(pageIndex: number, sortEnd: string | null, deps: NewsFlashDeps, signal?: AbortSignal): Promise<FetchedPage> {
  const f = deps.fetchImpl ?? fetch;
  const rng = deps.rng ?? Math.random;
  const timeoutMs = Math.max(1_000, deps.timeoutMs ?? NEWS_FLASH_TIMEOUT_MS);
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const url = buildUrl(pageIndex, NEWS_FLASH_PAGE_SIZE, rng, sortEnd ?? "");
  const res = await f(url, {
    method: "GET",
    headers: NEWS_FLASH_HEADERS,
    redirect: "follow",
    signal: combined,
  });
  if (res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error("快讯接口返回 403（访问受限），已停止本轮抓取");
  }
  if (res.status === 429) {
    const wait = retryAfterMs(res, Date.now()) || 60_000;
    await res.body?.cancel().catch(() => undefined);
    const err = new Error(`快讯接口限流（429），${Math.ceil(wait / 1000)} 秒后再试`) as Error & { retryAfterMs?: number };
    err.retryAfterMs = wait;
    throw err;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`快讯接口返回 HTTP ${res.status}`);
  }
  const text = await res.text();
  if (text.length > 4_000_000) throw new Error("快讯响应过大，未采用");
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("快讯接口返回的不是有效 JSON");
  }
  const data = payload && typeof payload === "object" ? (payload as { data?: { sortEnd?: unknown } }).data : undefined;
  const rawCursor = data?.sortEnd;
  const nextCursor = typeof rawCursor === "string" && /^\d{1,20}$/.test(rawCursor) ? rawCursor
    : typeof rawCursor === "number" && Number.isFinite(rawCursor) ? String(Math.trunc(rawCursor))
      : null;
  return { items: parseNewsFlashResponse(payload, new Date().toISOString()), sortEnd: nextCursor };
}

function pruneOld(db: ReturnType<typeof openDb>, now: Date): void {
  try {
    const cutoff = beijingDateTime(new Date(now.getTime() - NEWS_FLASH_RETENTION_DAYS * 86_400_000));
    db.prepare(
      "DELETE FROM news_flash WHERE published_at < ? " +
      "AND NOT EXISTS (SELECT 1 FROM news_flash_favorites f WHERE f.news_id = news_flash.id)",
    ).run(cutoff);
  } catch {
    /* 清理失败不影响本轮抓取 */
  }
}

/**
 * 抓一次快讯（最多翻 3 页，遇到已存在的旧快讯即停），写入业务库并记录状态。
 * 同一 dataRoot 单飞；失败不覆盖旧数据，返回 ok=false 与原因。
 */
export async function refreshNewsFlash(
  ctx: ServiceContext,
  opts: NewsFlashDeps & { manual?: boolean; signal?: AbortSignal } = {},
): Promise<NewsFlashRefreshResult> {
  const rt = runtimeOf(ctx.dataRoot);
  if (rt.inFlight) return rt.inFlight;
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? defaultSleep;
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  if (opts.manual && nowMs - rt.lastAttemptAt < NEWS_FLASH_MIN_REQUEST_INTERVAL_MS) {
    return { ok: true, inserted: 0, pages: 0, fetched_at: nowIso, error: "刚抓过，请稍后再试" };
  }
  const prevState = readState(ctx.dataRoot);
  const retryUntil = prevState.retry_after_until ? Date.parse(prevState.retry_after_until) : NaN;
  if (Number.isFinite(retryUntil) && retryUntil > nowMs) {
    return { ok: false, inserted: 0, pages: 0, fetched_at: nowIso, error: `限流退避中，${Math.ceil((retryUntil - nowMs) / 1000)} 秒后再试` };
  }

  const run = async (): Promise<NewsFlashRefreshResult> => {
    const t0 = Date.now();
    rt.lastAttemptAt = t0;
    let pages = 0;
    let inserted = 0;
    let lastError: string | null = null;
    let retryAt: string | null = null;
    try {
      const db = openDb(ctx.dataRoot);
      const insert = db.prepare(
        "INSERT OR IGNORE INTO news_flash (id, published_at, sort_key, title, summary, url, source, stocks, fetched_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const knownRow = db.prepare("SELECT MAX(sort_key) AS newest FROM news_flash").get() as { newest?: unknown } | undefined;
      const newestKnown = typeof knownRow?.newest === "number" && Number.isFinite(knownRow.newest) ? knownRow.newest : null;
      let cursor: string | null = null;
      for (let page = 1; page <= NEWS_FLASH_MAX_PAGES; page++) {
        if (page > 1) await sleep(NEWS_FLASH_PAGE_DELAY_MS);
        if (opts.signal?.aborted) throw new ServiceError("cancelled", "快讯抓取已取消");
        let fetched: FetchedPage;
        try {
          fetched = await fetchPage(page, cursor, opts, opts.signal);
        } catch (e) {
          // 5xx / 网络错误只在第一页尝试重试一次；4xx / 429 / 解析错误 / 已取消不重试
          if (opts.signal?.aborted) throw e;
          const msg = scrubbedError(e);
          const maybeRetry = page === 1 && !/403|429|HTTP 4\d\d|不是有效 JSON|响应过大|返回失败|缺少列表/.test(msg);
          if (maybeRetry) {
            await sleep(1_500 + Math.floor((opts.rng ?? Math.random)() * 1_000));
            fetched = await fetchPage(page, cursor, opts, opts.signal);
          } else throw e;
        }
        const items = fetched.items;
        cursor = fetched.sortEnd;
        pages = page;
        const fetchedAt = now().toISOString();
        let pageInserted = 0;
        let reachedKnown = false;
        tx(db, () => {
          for (const item of items) {
            // 列表按时间倒序：遇到已经入库的旧快讯，后面更老的不必再翻页
            if (newestKnown !== null && item.sort_key <= newestKnown) { reachedKnown = true; continue; }
            const res = insert.run(
              item.id, item.published_at, item.sort_key, item.title, item.summary, item.url,
              item.source, item.stocks.length ? JSON.stringify(item.stocks) : null, fetchedAt,
            );
            pageInserted += Number(res.changes);
            if (Number(res.changes) === 0) reachedKnown = true;
          }
        });
        inserted += pageInserted;
        if (reachedKnown || pageInserted === 0 || items.length < NEWS_FLASH_PAGE_SIZE || !cursor) break;
      }
      pruneOld(db, now());
      const doneIso = now().toISOString();
      writeState(ctx.dataRoot, {
        last_fetch_at: doneIso,
        last_success_at: doneIso,
        last_error: null,
        consecutive_failures: 0,
        last_inserted: inserted,
        retry_after_until: null,
      });
      logEvent("info", "news_flash_refreshed", { inserted, pages, duration_ms: Date.now() - t0 });
      return { ok: true, inserted, pages, fetched_at: doneIso, error: null };
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      lastError = scrubbedError(e);
      const retryMs = (e as { retryAfterMs?: unknown }).retryAfterMs;
      if (typeof retryMs === "number" && Number.isFinite(retryMs) && retryMs > 0) {
        retryAt = new Date(nowMs + retryMs).toISOString();
      }
      const nextState: NewsFlashState = {
        last_fetch_at: now().toISOString(),
        last_success_at: prevState.last_success_at,
        last_error: lastError,
        consecutive_failures: prevState.consecutive_failures + 1,
        last_inserted: 0,
        retry_after_until: retryAt,
      };
      try { writeState(ctx.dataRoot, nextState); } catch { /* 状态写失败不掩盖抓取错误 */ }
      logEvent("warn", "news_flash_failed", { error: lastError, consecutive_failures: nextState.consecutive_failures });
      return { ok: false, inserted: 0, pages, fetched_at: nextState.last_fetch_at!, error: lastError };
    }
  };

  rt.inFlight = run().finally(() => { rt.inFlight = null; });
  return rt.inFlight;
}

function parseStocks(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 读新闻快讯列表（支持关键词、默认 / 收藏筛选、页码与旧游标翻页）。不抓上游，只读本机库。 */
export async function newsFlashView(
  ctx: ServiceContext,
  query: Record<string, string> = {},
  signal?: AbortSignal,
  now: Date = new Date(),
): Promise<NewsFlashView> {
  if (signal?.aborted) throw new ServiceError("cancelled", "请求已取消");
  const limitRaw = Number(query.limit ?? 100);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw))) : 100;
  const q = String(query.q ?? "").trim().slice(0, 80);
  const beforeRaw = query.before;
  const before = beforeRaw !== undefined && /^\d{1,18}$/.test(String(beforeRaw).trim()) ? Number(beforeRaw) : null;
  const onlyFavorite = ["1", "true", "yes"].includes(String(query.favorite ?? "").trim().toLowerCase());
  const pageRaw = Number(query.page ?? 1);
  const requestedPage = Number.isFinite(pageRaw) ? Math.max(1, Math.min(100_000, Math.trunc(pageRaw))) : 1;
  const db = openDb(ctx.dataRoot);
  const favoriteExists = "EXISTS (SELECT 1 FROM news_flash_favorites f WHERE f.news_id = nf.id)";
  const baseWhere: string[] = [];
  const baseParams: Array<string | number> = [];
  if (q) {
    baseWhere.push("instr(lower(nf.title || ' ' || nf.summary), lower(?)) > 0");
    baseParams.push(q);
  }
  const scopeWhere = [...baseWhere];
  if (onlyFavorite) scopeWhere.push(favoriteExists);
  const scopeSql = scopeWhere.length ? `WHERE ${scopeWhere.join(" AND ")}` : "";
  const countRow = db.prepare(`SELECT COUNT(*) AS n FROM news_flash nf ${scopeSql}`).get(...baseParams) as { n?: number } | undefined;
  const total = Number(countRow?.n ?? 0);
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const page = before !== null ? 1 : Math.min(requestedPage, pageCount);
  const favoriteWhereSql = baseWhere.length ? `WHERE ${baseWhere.join(" AND ")} AND ${favoriteExists}` : `WHERE ${favoriteExists}`;
  const favoriteRow = db.prepare(`SELECT COUNT(*) AS n FROM news_flash nf ${favoriteWhereSql}`).get(...baseParams) as { n?: number } | undefined;
  const favoriteTotal = Number(favoriteRow?.n ?? 0);
  const where = [...scopeWhere];
  const params = [...baseParams];
  if (before !== null) {
    where.push("nf.sort_key < ?");
    params.push(before);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const offset = before !== null ? 0 : (page - 1) * limit;
  const rows = db.prepare(
    "SELECT nf.id, nf.published_at, nf.sort_key, nf.title, nf.summary, nf.url, nf.source, nf.stocks, nf.fetched_at, " +
    `CASE WHEN ${favoriteExists} THEN 1 ELSE 0 END AS favorite ` +
    `FROM news_flash nf ${whereSql} ORDER BY nf.sort_key DESC, nf.published_at DESC, nf.id DESC LIMIT ?` +
    (offset > 0 ? " OFFSET ?" : ""),
  ).all(...params, limit + 1, ...(offset > 0 ? [offset] : [])) as Array<Record<string, unknown>>;
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map((r): NewsFlashItem => ({
    id: String(r.id),
    published_at: String(r.published_at),
    sort_key: Number(r.sort_key) || 0,
    title: String(r.title),
    summary: String(r.summary ?? ""),
    url: String(r.url),
    source: String(r.source ?? NEWS_FLASH_SOURCE),
    stocks: parseStocks(r.stocks),
    fetched_at: String(r.fetched_at),
    favorite: Number(r.favorite) === 1,
  }));
  const state = readState(ctx.dataRoot);
  const t = await tradingDayFor(ctx, now, { allowOnline: false });
  const sch = scheduleOf(now, t.trading);
  const rt = runtimeOf(ctx.dataRoot);
  const clock = beijingClock(now.toISOString());
  const hm = clock ? `${String(Math.floor(clock.minutes / 60)).padStart(2, "0")}:${String(clock.minutes % 60).padStart(2, "0")}` : "";
  return {
    items, total, has_more: hasMore, favorite_total: favoriteTotal, page, page_size: limit, page_count: pageCount,
    source: NEWS_FLASH_SOURCE, generated_at: now.toISOString(), state,
    schedule: {
      ...sch,
      trading_day: t.trading,
      trading_day_source: t.source,
      next_poll_at: rt.nextPollAt ? new Date(rt.nextPollAt).toISOString() : null,
      now_hm: hm,
    },
  };
}

export type NewsFlashRefreshActResult = NewsFlashView & { refresh: NewsFlashRefreshResult };
export type NewsFlashActResult = NewsFlashRefreshActResult | NewsFlashFavoriteResult;

/** 视图写动作：`{ action: "refresh" }` 立即抓一次；`{ action: "favorite", id, favorite }` 收藏 / 取消收藏。 */
export function newsFlashAct(
  ctx: ServiceContext,
  body: Record<string, unknown> & { action: "refresh" },
  signal: AbortSignal,
  deps?: NewsFlashDeps,
): Promise<NewsFlashRefreshActResult>;
export function newsFlashAct(
  ctx: ServiceContext,
  body: Record<string, unknown>,
  signal: AbortSignal,
  deps?: NewsFlashDeps,
): Promise<NewsFlashActResult>;
export async function newsFlashAct(
  ctx: ServiceContext,
  body: Record<string, unknown>,
  signal: AbortSignal,
  deps: NewsFlashDeps = {},
): Promise<NewsFlashActResult> {
  if (body?.action === "refresh") {
    const result = await refreshNewsFlash(ctx, { ...deps, manual: true, signal });
    const view = await newsFlashView(ctx, {}, signal, deps.now?.() ?? new Date());
    return { ...view, refresh: result };
  }
  if (body?.action === "favorite") {
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) throw new ServiceError("bad_request", "快讯 id 不合法");
    if (typeof body.favorite !== "boolean") throw new ServiceError("bad_request", "favorite 必须是 true 或 false");
    const wantFavorite = body.favorite;
    const db = openDb(ctx.dataRoot);
    const exists = db.prepare("SELECT id FROM news_flash WHERE id = ?").get(id);
    if (!exists) throw new ServiceError("not_found", "这条快讯不存在或已过期");
    const at = (deps.now?.() ?? new Date()).toISOString();
    tx(db, () => {
      if (wantFavorite) {
        db.prepare("INSERT OR IGNORE INTO news_flash_favorites (news_id, created_at) VALUES (?, ?)").run(id, at);
      } else {
        db.prepare("DELETE FROM news_flash_favorites WHERE news_id = ?").run(id);
      }
    });
    return { ok: true, id, favorite: wantFavorite };
  }
  throw new ServiceError("bad_request", "action 只能是 refresh 或 favorite");
}

// ---------------------------------------------------------------- 交易日与调度

async function onlineCalendarFacts(ctx: ServiceContext, signal?: AbortSignal, timeoutMs = 8_000): Promise<CalendarFacts | null> {
  try {
    const r = await fetchEndpoint(ctx, {
      endpoint: "fetch_trade_calendar",
      symbol: "300308",
      consistency: { mode: "fresh" },
      timeout_ms: timeoutMs,
      signal,
    });
    const facts = calendarFromEnvelope(r.envelope as never);
    if (!facts) return null;
    rememberPageCalendarFacts(ctx.dataRoot, new Date().toISOString(), facts, "online");
    return facts;
  } catch {
    return null;
  }
}

async function tradingDayFor(
  ctx: ServiceContext,
  now: Date,
  opts: { allowOnline: boolean; signal?: AbortSignal },
): Promise<{ trading: boolean | null; source: string }> {
  const clock = beijingClock(now.toISOString());
  if (!clock) return { trading: null, source: "unavailable" };
  const key = `${ctx.dataRoot}|${clock.date}`;
  const hit = tradingDayCache.get(key);
  if (hit) return { trading: hit.trading, source: hit.source };
  const local = await resolveLocalPageCalendar({ dataRoot: ctx.dataRoot, nowIso: now.toISOString() });
  if (local) {
    const value = { date: clock.date, trading: local.facts.is_today_trading_day, source: local.source };
    tradingDayCache.set(key, value);
    return { trading: value.trading, source: value.source };
  }
  if (opts.allowOnline) {
    const facts = await onlineCalendarFacts(ctx, opts.signal);
    if (facts && (facts.last_trading_day === clock.date || facts.last_trading_day <= clock.date)) {
      const value = { date: clock.date, trading: facts.is_today_trading_day, source: "online" };
      tradingDayCache.set(key, value);
      return { trading: value.trading, source: value.source };
    }
  }
  // 日历拿不到时只能按周末做保守近似；在返回里明确标来源，不冒充已确认的交易日
  const trading = !isWeekendDay(clock.date);
  const value = { date: clock.date, trading, source: "fallback_weekday" };
  if (opts.allowOnline) tradingDayCache.set(key, value);
  return { trading: value.trading, source: value.source };
}

function jittered(ms: number, rng: () => number): number {
  const factor = 0.9 + rng() * 0.2;   // ±10%，避免固定节拍
  return Math.max(10_000, Math.round(ms * factor));
}

function backoffMs(state: NewsFlashState, baseMs: number): number {
  const retryUntil = state.retry_after_until ? Date.parse(state.retry_after_until) : NaN;
  if (Number.isFinite(retryUntil)) return Math.max(0, retryUntil - Date.now());
  if (state.consecutive_failures <= 0) return 0;
  return Math.min(baseMs * 2 ** Math.min(state.consecutive_failures, 3), baseMs * 8);
}

export function newsFlashEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.VRA_NEWS_FLASH ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no", "disable", "disabled"].includes(raw);
}

/**
 * 启动新闻快讯后台轮询（进程级）。返回停止函数；只由真正的 API 后台进程调用。
 * 轮询间隔随北京时间与交易日自适应，单飞；失败按状态里的 retry_after / 连续失败数退避。
 */
export function startNewsFlashScheduler(
  ctx: ServiceContext,
  opts: NewsFlashDeps & { env?: NodeJS.ProcessEnv } = {},
): () => void {
  const env = opts.env ?? process.env;
  if (!newsFlashEnabled(env)) return () => undefined;
  const rt = runtimeOf(ctx.dataRoot);
  rt.stopped = false;
  if (rt.timer) clearTimeout(rt.timer);
  const rng = opts.rng ?? Math.random;
  const nowFn = opts.now ?? (() => new Date());

  const scheduleNext = (delayMs: number) => {
    if (rt.stopped) return;
    rt.nextPollAt = Date.now() + delayMs;
    rt.timer = setTimeout(() => { void tick(); }, delayMs);
    rt.timer.unref?.();
  };

  const tick = async () => {
    if (rt.stopped) return;
    try {
      const now = nowFn();
      const t = await tradingDayFor(ctx, now, { allowOnline: true });
      rt.tradingDay = { date: beijingClock(now.toISOString())?.date ?? "", trading: t.trading === true, source: t.source };
      await refreshNewsFlash(ctx, { ...opts, allowOnlineCalendar: true });
      const after = nowFn();
      const base = scheduleOf(after, t.trading).interval_ms;
      const st = readState(ctx.dataRoot);
      const waitBackoff = backoffMs(st, base);
      const next = jittered(Math.max(base, waitBackoff), rng);
      scheduleNext(next);
    } catch (e) {
      logEvent("warn", "news_flash_scheduler_error", { error: scrubbedError(e) });
      const base = scheduleOf(nowFn(), rt.tradingDay?.trading ?? null).interval_ms;
      scheduleNext(jittered(base * 2, rng));
    }
  };

  scheduleNext(2_000 + Math.floor(rng() * 2_000));
  return () => {
    rt.stopped = true;
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = null;
    rt.nextPollAt = null;
  };
}
