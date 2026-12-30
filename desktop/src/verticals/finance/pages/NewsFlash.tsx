import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Clock, ExternalLink, Loader2, Radio, RefreshCw, Search } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { useAiPage } from "../../../core/ai/pageContext";
import { GlassCard } from "@/components/ui/GlassCard";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { backend } from "@/lib/backend";
import {
  beijingToday, intervalText, newsTimeText, nextPollText, stockTag,
  type NewsFlashItem, type NewsFlashResponse, type NewsFlashView,
} from "@/lib/newsFlash";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 80;

function StateBadge({ label, tone }: { label: string; tone?: "ok" | "warn" | "muted" }) {
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]",
      tone === "warn" ? "bg-warning/15 text-warning" : tone === "ok" ? "bg-success/15 text-success" : "bg-muted/50 text-muted-foreground")}>
      {label}
    </span>
  );
}

function ItemRow({ it, today }: { it: NewsFlashItem; today: string }) {
  const t = newsTimeText(it.published_at, today);
  return (
    <article className="grid gap-1.5 border-b border-border/30 py-3 last:border-0 sm:grid-cols-[5.5rem_1fr] sm:gap-3">
      <div className="flex items-baseline gap-2 font-mono text-xs text-muted-foreground/80 sm:block">
        <span className={t.isToday ? "text-primary" : "text-muted-foreground"}>{t.time}</span>
        {!t.isToday && t.date && <span className="block text-[10px] text-muted-foreground/60">{t.date.slice(5)}</span>}
      </div>
      <div className="min-w-0">
        <a href={it.url} target="_blank" rel="noreferrer"
          className="group inline-flex items-start gap-1.5 text-sm font-medium leading-6 text-foreground hover:text-primary">
          <span>{it.title}</span>
          <ExternalLink className="mt-1.5 h-3 w-3 shrink-0 text-muted-foreground/0 group-hover:text-primary/60" />
        </a>
        {it.summary && it.summary !== it.title && (
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{it.summary}</p>
        )}
        {it.stocks.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {it.stocks.slice(0, 6).map((s) => (
              <span key={s} className="rounded border border-border/60 bg-muted/20 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {stockTag(s)}
              </span>
            ))}
            {it.stocks.length > 6 && <span className="px-1 py-0.5 text-[10px] text-muted-foreground/60">+{it.stocks.length - 6}</span>}
          </div>
        )}
      </div>
    </article>
  );
}

export function NewsFlash() {
  const [data, setData] = useState<NewsFlashView | null>(null);
  const [items, setItems] = useState<NewsFlashItem[]>([]);
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [noteTone, setNoteTone] = useState<"ok" | "warn">("ok");
  const reqSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const today = beijingToday();

  const load = useCallback(async (keyword: string, signal?: AbortSignal) => {
    const my = ++reqSeq.current;
    setLoading(true);
    setErr("");
    try {
      const res = await backend.newsFlash({ q: keyword || undefined, limit: PAGE_SIZE }, signal);
      if (my !== reqSeq.current) return;
      setData(res);
      setItems(res.items);
    } catch (e) {
      if (signal?.aborted) return;
      if (my !== reqSeq.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (my === reqSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    void load(q, ctl.signal);
    return () => ctl.abort();
  }, [q, load]);

  // 后台定时抓取；页面开着时每 30 秒静默刷新一次列表（只读本机库，不触发上游抓取）
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void backend.newsFlash({ q: q || undefined, limit: PAGE_SIZE })
        .then((res) => { setData(res); setItems((prev) => res.items.length >= prev.length ? res.items : prev); })
        .catch(() => { /* 静默轮询失败不打扰；手动刷新会给原因 */ });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [q]);

  const manualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNote("");
    setErr("");
    try {
      const res: NewsFlashResponse = await backend.newsFlashRefresh();
      const r = res.refresh;
      // 保留当前搜索条件：刷新后按同样关键词重读，不让列表突然变成全部
      const view = q ? await backend.newsFlash({ q, limit: PAGE_SIZE }) : res;
      setData(view);
      setItems(view.items);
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

  const loadMore = async () => {
    if (loadingMore || !data?.has_more || !items.length) return;
    const last = items[items.length - 1]!;
    setLoadingMore(true);
    try {
      const res = await backend.newsFlash({ q: q || undefined, before: last.sort_key, limit: PAGE_SIZE });
      const seen = new Set(items.map((x) => x.id));
      setItems([...items, ...res.items.filter((x) => !seen.has(x.id))]);
      setData(res);
    } catch (e) {
      setNoteTone("warn");
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMore(false);
    }
  };

  useAiPage({
    key: "news-flash",
    title: "新闻快讯",
    context: data
      ? `新闻快讯页（东方财富 7x24 公开快讯），当前显示 ${items.length} / ${data.total} 条，抓取档位：${data.schedule.label}。只做公开信息聚合，不预测涨跌。`
      : "新闻快讯页（东方财富 7x24 公开快讯）。",
    suggestions: ["帮我把最近的快讯要点整理一下", "有哪些和自选股相关的快讯", "今天盘前有哪些重要消息"],
  });

  const sch = data?.schedule;
  const state = data?.state;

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
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setQ(qInput.trim()); }}>
          <div className="relative min-w-[14rem] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
            <input value={qInput} onChange={(e) => setQInput(e.target.value)} maxLength={80}
              placeholder="搜索标题或正文关键词，例如：回购、业绩预告、半导体"
              aria-label="搜索新闻快讯"
              className="w-full rounded-lg border border-border bg-background/60 py-2 pl-8 pr-3 text-sm" />
          </div>
          <button type="submit" className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground hover:text-foreground">搜索</button>
          {q && (
            <button type="button" onClick={() => { setQInput(""); setQ(""); }}
              className="rounded-lg px-2.5 py-2 text-sm text-muted-foreground hover:text-destructive">清除</button>
          )}
          {data && <span className="ml-auto text-xs text-muted-foreground">共 {data.total} 条{q ? `（含「${q}」）` : ""}</span>}
        </form>
      </GlassCard>

      {err && (
        <div role="alert" className="mb-3 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      <GlassCard>
        {loading && items.length === 0 ? (
          <p role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> 正在读取本机快讯…
          </p>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-sm text-muted-foreground/70">
            {q ? `本机还没有包含「${q}」的快讯。` : (
              <>
                本机还没有快讯。后台会按档位自动抓取，也可以点右上角<b className="text-foreground">「立即抓取」</b>。
                <span className="mt-1 block text-xs text-muted-foreground/60">首次抓取需要本机后端已启动并允许访问东财公开接口。</span>
              </>
            )}
          </div>
        ) : (
          <>
            <div>
              {items.map((it) => <ItemRow key={it.id} it={it} today={today} />)}
            </div>
            {data?.has_more && (
              <div className="mt-3 flex justify-center">
                <button type="button" onClick={() => void loadMore()} disabled={loadingMore}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border px-4 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
                  {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}加载更多
                </button>
              </div>
            )}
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
