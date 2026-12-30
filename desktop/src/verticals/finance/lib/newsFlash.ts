/**
 * 新闻快讯：页面类型与展示小工具（后端见 orchestrator/src/finance/news_flash.ts）。
 *
 * 只展示客观快讯列表，不做摘要、不做推荐、不预测涨跌。
 */
export type NewsFlashPeriod = "trading" | "pre_market" | "post_market" | "lunch" | "off_hours" | "non_trading_day";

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
  /** 是否已收藏（本机业务库） */
  favorite: boolean;
}

export type NewsFlashFilter = "all" | "favorite";

export interface NewsFlashState {
  last_fetch_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  last_inserted: number;
  retry_after_until: string | null;
}

export interface NewsFlashSchedule {
  period: NewsFlashPeriod;
  label: string;
  interval_ms: number;
  trading_day: boolean | null;
  trading_day_source: string;
  next_poll_at: string | null;
  now_hm: string;
}

export interface NewsFlashView {
  items: NewsFlashItem[];
  total: number;
  has_more: boolean;
  favorite_total: number;
  page: number;
  page_size: number;
  page_count: number;
  source: string;
  generated_at: string;
  state: NewsFlashState;
  schedule: NewsFlashSchedule;
}

export interface NewsFlashFavoriteResult {
  ok: boolean;
  id: string;
  favorite: boolean;
}

export interface NewsFlashRefreshResult {
  ok: boolean;
  inserted: number;
  pages: number;
  fetched_at: string;
  error: string | null;
}

export interface NewsFlashResponse extends NewsFlashView {
  refresh?: NewsFlashRefreshResult;
}

/** 复制一条快讯的文字：时间 + 标题 + 正文（与标题不同时）+ 原文链接 */
export function newsCopyText(it: NewsFlashItem): string {
  const lines = [`【${it.published_at}】${it.title}`];
  if (it.summary && it.summary !== it.title) lines.push(it.summary);
  if (it.url) lines.push(it.url);
  return lines.join("\n");
}

/** 「2026-12-30 11:44:00」→「11:44」；不是今天的带日期。纯前端展示用。 */
export function newsTimeText(publishedAt: string, today: string): { time: string; date: string; isToday: boolean } {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?/.exec(publishedAt);
  if (!m) return { time: publishedAt, date: "", isToday: false };
  const isToday = m[1] === today;
  return { time: m[2]!, date: m[1]!, isToday };
}

/** 北京时间 YYYY-MM-DD（动态用 Intl 取 Asia/Shanghai） */
export function beijingToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

export function beijingHm(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(now);
}

export function intervalText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} 分钟`;
  return `${(m / 60).toFixed(m % 60 ? 1 : 0)} 小时`;
}

/** 下次轮询的友好说明；不把后端时间当绝对保证 */
export function nextPollText(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "等待调度";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "等待调度";
  const diff = Math.round((t - now.getTime()) / 1000);
  if (diff <= 0) return "即将抓取";
  if (diff < 60) return `${diff} 秒后`;
  return `${Math.round(diff / 60)} 分钟后`;
}

/** 源列表里的股票代码：东财返回 `1.600717` / `0.000001` / `90.BK0450`，换成更易读的写法 */
export function stockTag(code: string): string {
  const m = /^(\d+)\.(.+)$/.exec(code);
  if (!m) return code;
  const market = m[1];
  const sym = m[2]!;
  if (market === "1") return sym.startsWith("BK") ? sym : `${sym}.SH`;
  if (market === "0") return sym.startsWith("BK") ? sym : `${sym}.SZ`;
  if (market === "90") return sym;
  if (market === "116") return `${sym}.HK`;
  return code;
}
