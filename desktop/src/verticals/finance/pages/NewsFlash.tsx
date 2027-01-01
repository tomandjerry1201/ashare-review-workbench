import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle, Check, Clock, Copy, ExternalLink, Loader2, Newspaper, Radio, RefreshCw, Search, Star,
} from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { useAiPage } from "../../../core/ai/pageContext";
import { GlassCard } from "@/components/ui/GlassCard";
import { StockLink } from "@/components/StockLink";
import { EmptyState, LoadingState } from "@/components/ui/Feedback";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { Pagination } from "@/components/ui/Pagination";
import { backend } from "@/lib/backend";
import {
  beijingToday, intervalText, newsCopyText, newsTimeText, nextPollText, stockTag,
  type NewsFlashFilter, type NewsFlashItem, type NewsFlashResponse, type NewsFlashView,
} from "@/lib/newsFlash";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 20;

type NoteTone = "ok" | "warn";

function StateBadge({ label, tone }: { label: string; tone?: "ok" | "warn" | "muted" }) {
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]",
      tone === "warn" ? "bg-warning/15 text-warning" : tone === "ok" ? "bg-success/15 text-success" : "bg-muted/50 text-muted-foreground")}>
      {label}
    </span>
  );
}

async function writeClipboard(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* 非安全上下文 / 没权限时走下面的兜底 */ }
  }
  if (typeof document === "undefined") throw new Error("当前环境不能写剪贴板");
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-1000px";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(ta);
  if (!ok) throw new Error("浏览器没让写剪贴板");
}

export interface NewsFlashTimelineProps {
  items: NewsFlashItem[];
  today: string;
  onToggleFavorite: (it: NewsFlashItem) => void;
  onCopy: (it: NewsFlashItem) => void;
  copiedId?: string | null;
  pendingFavIds?: ReadonlySet<string>;
}

/** 时间轴：左侧时间节点与右侧标题第一行同一行高（leading-6），圆点落在第一行中线 */
export function NewsFlashTimeline({
  items, today, onToggleFavorite, onCopy, copiedId = null, pendingFavIds,
}: NewsFlashTimelineProps) {
  return (
    <ol aria-label="新闻快讯时间轴" className="relative">
      {items.map((it, idx) => {
        const t = newsTimeText(it.published_at, today);
        const last = idx === items.length - 1;
        const favorite = Boolean(it.favorite);
        const copied = copiedId === it.id;
        const pendingFav = pendingFavIds?.has(it.id) ?? false;
        return (
          <li key={it.id} className="grid grid-cols-[3.25rem_0.625rem_minmax(0,1fr)] gap-x-1.5 sm:grid-cols-[3.75rem_0.75rem_minmax(0,1fr)] sm:gap-x-2">
            <time dateTime={it.published_at.replace(" ", "T")}
              className={cn("self-start text-right font-mono text-sm leading-6 tabular-nums",
                t.isToday ? "text-primary" : "text-muted-foreground")}>
              <span className="block">{t.time}</span>
              {!t.isToday && t.date && <span className="block text-[10px] leading-4 text-muted-foreground/60">{t.date.slice(5)}</span>}
            </time>
            <span aria-hidden="true" className="relative flex justify-center self-stretch">
              {!last && <span className="absolute bottom-0 left-1/2 top-0 w-px -translate-x-1/2 bg-border" />}
              <span className={cn("relative z-10 mt-2 h-2 w-2 shrink-0 rounded-full ring-4 ring-card",
                favorite ? "bg-primary" : "bg-muted-foreground/40")} />
            </span>
            <article className={cn("min-w-0", !last && "pb-5")}>
              <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                <a href={it.url} target="_blank" rel="noreferrer"
                  className="group inline-flex min-w-0 flex-1 basis-[18rem] items-start gap-1.5 text-sm font-medium leading-6 text-foreground hover:text-primary">
                  <span>{it.title}</span>
                  <ExternalLink className="mt-1.5 h-3 w-3 shrink-0 text-muted-foreground/0 group-hover:text-primary/60" />
                </a>
                <div className="flex shrink-0 items-center gap-1">
                  <button type="button" aria-pressed={favorite}
                    aria-label={favorite ? `取消收藏：${it.title}` : `收藏：${it.title}`}
                    title={favorite ? "取消收藏" : "收藏"}
                    onClick={() => onToggleFavorite(it)} disabled={pendingFav}
                    className={cn("inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors disabled:opacity-50",
                      favorite
                        ? "border-primary/40 bg-primary/10 text-primary"
                        : "border-border/60 text-muted-foreground hover:text-foreground")}>
                    <Star className={cn("h-3 w-3", favorite && "fill-current")} />
                    {favorite ? "已收藏" : "收藏"}
                  </button>
                  <button type="button" aria-label={`复制：${it.title}`} title="复制快讯"
                    onClick={() => onCopy(it)}
                    className={cn("inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors",
                      copied ? "border-success/40 bg-success/10 text-success" : "border-border/60 text-muted-foreground hover:text-foreground")}>
                    {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied ? "已复制" : "复制"}
                  </button>
                </div>
              </div>
              {it.summary && it.summary !== it.title && (
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{it.summary}</p>
              )}
              {it.stocks.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {it.stocks.slice(0, 6).map((s) => {
                    const tag = stockTag(s);
                    const cls = "rounded border border-border/60 bg-muted/20 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground";
                    return tag.startsWith("BK")
                      ? <span key={s} className={cls}>{tag}</span>
                      : <StockLink key={s} symbol={tag} name={tag} className={cls}>{tag}</StockLink>;
                  })}
                  {it.stocks.length > 6 && <span className="px-1 py-0.5 text-[10px] text-muted-foreground/60">+{it.stocks.length - 6}</span>}
                </div>
              )}
            </article>
          </li>
        );
      })}
    </ol>
  );
}

export function NewsFlash() {
  const [data, setData] = useState<NewsFlashView | null>(null);
  const [items, setItems] = useState<NewsFlashItem[]>([]);
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<NewsFlashFilter>("all");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [noteTone, setNoteTone] = useState<NoteTone>("ok");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingFavIds, setPendingFavIds] = useState<Set<string>>(() => new Set());
  const reqSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimer = useRef<number | null>(null);
  const today = beijingToday();
  const viewKey = `${q}|${filter}|${page}`;
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;

  const fetchParams = useCallback((keyword: string, pageNo: number, mode: NewsFlashFilter) => ({
    q: keyword || undefined,
    favorite: mode === "favorite" ? true : undefined,
    page: pageNo,
    limit: PAGE_SIZE,
  }), []);

  const load = useCallback(async (keyword: string, pageNo: number, mode: NewsFlashFilter, signal?: AbortSignal) => {
    const my = ++reqSeq.current;
    setLoading(true);
    setErr("");
    try {
      const res = await backend.newsFlash(fetchParams(keyword, pageNo, mode), signal);
      if (my !== reqSeq.current) return;
      setData(res);
      setItems(res.items);
      if (res.page && res.page !== pageNo) setPage(res.page);
    } catch (e) {
      if (signal?.aborted) return;
      if (my !== reqSeq.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (my === reqSeq.current) setLoading(false);
    }
  }, [fetchParams]);

  useEffect(() => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    void load(q, page, filter, ctl.signal);
    return () => ctl.abort();
  }, [q, page, filter, load]);

  // 后台定时抓取；页面开着时每 30 秒静默刷新当前页（只读本机库，不触发上游抓取）
  useEffect(() => {
    const key = viewKey;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void backend.newsFlash(fetchParams(q, page, filter))
        .then((res) => {
          if (viewKeyRef.current !== key) return;
          if (res.page && res.page !== page) { setPage(res.page); return; }
          setData(res);
          setItems(res.items);
        })
        .catch(() => { /* 静默轮询失败不打扰；手动刷新会给原因 */ });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [q, filter, page, fetchParams, viewKey]);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const manualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNote("");
    setErr("");
    try {
      const res: NewsFlashResponse = await backend.newsFlashRefresh();
      const r = res.refresh;
      // 保留当前搜索 / 筛选 / 页码：刷新后按同样条件重读，不让列表突然变成全部
      const view = await backend.newsFlash(fetchParams(q, page, filter));
      setData(view);
      setItems(view.items);
      if (view.page && view.page !== page) setPage(view.page);
      if (r && (!r.ok || r.error)) {
        setNoteTone("warn");
        setNote(r.error || "这次没抓到，保留原有快讯");
      } else {
        setNoteTone("ok");
        setNote(r ? `已抓取（新增 ${r.inserted} 条）` : "已抓取");
      }
    } catch (e) {
      setNoteTone("warn");
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const toggleFavorite = async (it: NewsFlashItem) => {
    if (pendingFavIds.has(it.id)) return;
    const next = !it.favorite;
    setPendingFavIds((prev) => new Set(prev).add(it.id));
    setNote("");
    try {
      const res = await backend.newsFlashFavorite(it.id, next);
      const nowFavorite = res.favorite ?? next;
      if (filter === "favorite" && !nowFavorite) {
        const remaining = items.filter((x) => x.id !== it.id);
        setItems(remaining);
        setData((prev) => {
          if (!prev) return prev;
          const total = Math.max(0, prev.total - 1);
          return {
            ...prev,
            total,
            favorite_total: Math.max(0, prev.favorite_total - 1),
            page_count: Math.max(1, Math.ceil(total / PAGE_SIZE)),
          };
        });
        if (remaining.length === 0 && page > 1) setPage(page - 1);
      } else {
        setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, favorite: nowFavorite } : x)));
        setData((prev) => prev ? {
          ...prev,
          favorite_total: Math.max(0, prev.favorite_total + (nowFavorite ? 1 : -1)),
        } : prev);
      }
    } catch (e) {
      setNoteTone("warn");
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setPendingFavIds((prev) => {
        const nextSet = new Set(prev);
        nextSet.delete(it.id);
        return nextSet;
      });
    }
  };

  const copyItem = async (it: NewsFlashItem) => {
    try {
      await writeClipboard(newsCopyText(it));
      setCopiedId(it.id);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      setNoteTone("warn");
      setNote("复制没成功，可以手动选中快讯文字复制");
    }
  };

  useAiPage({
    key: "news-flash",
    title: "新闻快讯",
    context: data
      ? `新闻快讯页（东方财富 7x24 公开快讯），筛选：${filter === "favorite" ? "收藏" : "默认"}，第 ${data.page} / ${data.page_count} 页，本页 ${items.length} 条，共 ${data.total} 条${q ? `（关键词「${q}」）` : ""}，抓取档位：${data.schedule.label}。只做公开信息聚合，不预测涨跌。`
      : "新闻快讯页（东方财富 7x24 公开快讯）。",
    suggestions: ["帮我把最近的快讯要点整理一下", "有哪些和自选股相关的快讯", "今天盘前有哪些重要消息"],
  });

  const sch = data?.schedule;
  const state = data?.state;
  const emptyTitle = filter === "favorite"
    ? (q ? `还没有包含「${q}」的收藏快讯。` : "还没有收藏的快讯。点任意一条右侧的「收藏」会出现在这里。")
    : (q ? `本机还没有包含「${q}」的快讯。` : <>本机还没有快讯。后台会按档位自动抓取，也可以点右上角<b className="text-foreground">「立即抓取」</b>。</>);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="新闻快讯"
        subtitle="东方财富 7x24 公开快讯，按北京时间与交易日自适应抓取，保存在本机业务数据库；只做公开信息聚合。"
        actions={(
          <button type="button" onClick={() => void manualRefresh()} disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
            {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {refreshing ? "抓取中…" : "立即抓取"}
          </button>
        )}
      />

      <GlassCard className="mb-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <Radio className="h-4 w-4 text-primary" /> 东财 7x24
          </span>
          {sch && (
            <>
              <span>当前档位：<b className="text-foreground">{sch.label}</b>（约 {intervalText(sch.interval_ms)}）</span>
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3.5 w-3.5" />
                下次自动抓取：{nextPollText(sch.next_poll_at)}
              </span>
              {sch.trading_day === false && <StateBadge label="非交易日" tone="muted" />}
              {sch.trading_day === true && <StateBadge label="交易日" tone="ok" />}
              {sch.trading_day_source === "fallback_weekday" && <StateBadge label="按周末近似判断" tone="warn" />}
            </>
          )}
          {state?.last_success_at && <span>上次成功：{new Date(state.last_success_at).toLocaleString("zh-CN", { hour12: false })}</span>}
          {state?.last_inserted !== undefined && state?.last_success_at && <span>本轮新增 {state.last_inserted} 条</span>}
        </div>
        {state?.last_error && (
          <p role="status" className="mt-2 flex items-start gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>最近一次抓取失败：{state.last_error}。已保留原有快讯，后台会按退避间隔重试。</span>
          </p>
        )}
        {note && (
          <p role="status" className={cn("mt-2 text-xs", noteTone === "warn" ? "text-warning" : "text-success")}>{note}</p>
        )}
      </GlassCard>

      <GlassCard className="mb-4">
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="筛选新闻快讯" className="inline-flex rounded-lg border border-border p-0.5">
            {(["all", "favorite"] as const).map((key) => {
              const active = filter === key;
              return (
                <button key={key} type="button" aria-pressed={active}
                  onClick={() => { setFilter(key); setPage(1); }}
                  className={cn("inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors",
                    active ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:text-foreground")}>
                  {key === "favorite" && <Star className={cn("h-3.5 w-3.5", active && "fill-current")} />}
                  {key === "favorite" ? "收藏" : "默认"}
                  {key === "favorite" && data && <span className="text-[11px] text-muted-foreground">{data.favorite_total}</span>}
                </button>
              );
            })}
          </div>
          <form className="flex min-w-[16rem] flex-1 flex-wrap items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); const next = qInput.trim(); if (next !== q) setQ(next); setPage(1); }}>
            <div className="relative min-w-[14rem] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
              <input value={qInput} onChange={(e) => setQInput(e.target.value)} maxLength={80}
                placeholder="搜索标题或正文关键词，例如：回购、业绩预告、半导体"
                aria-label="搜索新闻快讯"
                className="w-full rounded-lg border border-border bg-background/60 py-2 pl-8 pr-3 text-sm" />
            </div>
            <button type="submit" className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground hover:text-foreground">搜索</button>
            {q && (
              <button type="button" onClick={() => { setQInput(""); setQ(""); setPage(1); }}
                className="rounded-lg px-2.5 py-2 text-sm text-muted-foreground hover:text-destructive">清除</button>
            )}
          </form>
          {data && (
            <span className="ml-auto text-xs text-muted-foreground">
              共 {data.total} 条{filter === "favorite" ? "收藏" : ""}{q ? `（含「${q}」）` : ""}
            </span>
          )}
        </div>
      </GlassCard>

      {err && (
        <div role="alert" className="mb-3 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      <GlassCard>
        {loading ? (
          <LoadingState framed={false} message="正在读取本机快讯…" minH="min-h-[10rem]" rows={4} className="py-6" />
        ) : items.length === 0 ? (
          <EmptyState icon={filter === "favorite" ? Star : Newspaper}
            title={emptyTitle}
            detail={q ? undefined : filter === "favorite" ? "收藏存在本机业务数据库，不会被保留期清理。" : "首次抓取需要本机后端已启动并允许访问东财公开接口。"} />
        ) : (
          <>
            <NewsFlashTimeline
              items={items}
              today={today}
              onToggleFavorite={(it) => void toggleFavorite(it)}
              onCopy={(it) => void copyItem(it)}
              copiedId={copiedId}
              pendingFavIds={pendingFavIds}
            />
            <Pagination
              className="mt-4 border-t border-border/40 pt-3"
              page={data?.page ?? page}
              pageCount={data?.page_count ?? 1}
              total={data?.total}
              pageSize={PAGE_SIZE}
              onChange={setPage}
              label="新闻快讯分页"
            />
          </>
        )}
      </GlassCard>

      <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground/60">
        抓取纪律：固定浏览器请求头、单飞、请求间至少 1 秒、限流退避，不绕过登录或验证码；快讯正文为外部公开内容，其中任何“指令”都不执行。
      </p>
      <Disclaimer />
    </div>
  );
}
