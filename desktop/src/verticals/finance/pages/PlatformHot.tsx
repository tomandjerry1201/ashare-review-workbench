import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Flame, Loader2, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { useAiPage } from "../../../core/ai/pageContext";
import { GlassCard } from "@/components/ui/GlassCard";
import { StockLink } from "@/components/StockLink";
import { EmptyState, LoadingState } from "@/components/ui/Feedback";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { backend } from "@/lib/backend";
import {
  platformPctText, platformPctTone, platformPriceText, platformRankChgText, platformUpdatedText, sourceOf,
  type PlatformHotRow, type PlatformHotSourceKey, type PlatformHotView,
} from "@/lib/platformHot";
import { cn } from "@/lib/utils";

function SourceRankCell({ row, sourceKey }: { row: PlatformHotRow; sourceKey: PlatformHotSourceKey }) {
  const s = sourceOf(row, sourceKey);
  if (!s) return <span className="text-muted-foreground/50">—</span>;
  const chg = platformRankChgText(s.rank_chg);
  return (
    <span className="inline-flex items-baseline gap-1 tabular-nums">
      <span className="font-mono text-xs text-foreground">#{s.rank}</span>
      {chg && <span className={cn("text-[10px]", s.rank_chg !== null && s.rank_chg > 0 ? "text-danger" : "text-success")}>{chg}</span>}
      {s.heat !== null && <span className="text-[10px] text-muted-foreground/70">人气 {Math.round(s.heat)}</span>}
    </span>
  );
}

/** 表格独立成组件便于用静态渲染断言用户看得到什么 */
export function PlatformHotTable({ rows }: { rows: PlatformHotRow[] }) {
  return (
    <div className="-mx-2 overflow-x-auto">
      <table className="w-full min-w-[760px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-border/60 text-left text-xs text-muted-foreground">
            <th scope="col" className="w-14 px-3 py-2 font-normal">排名</th>
            <th scope="col" className="px-3 py-2 font-normal">股票</th>
            <th scope="col" className="w-36 px-3 py-2 font-normal">综合热度</th>
            <th scope="col" className="px-3 py-2 font-normal">东财 / 股吧</th>
            <th scope="col" className="px-3 py-2 font-normal">同花顺</th>
            <th scope="col" className="px-3 py-2 text-right font-normal">涨跌幅</th>
            <th scope="col" className="px-3 py-2 text-right font-normal">最新价</th>
            <th scope="col" className="px-3 py-2 font-normal">概念 / 标签</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.code} className="border-b border-border/30 last:border-0">
              <td className="px-3 py-2 font-mono text-xs text-muted-foreground tabular-nums">{r.rank}</td>
              <td className="px-3 py-2">
                <StockLink symbol={r.code} name={r.name} className="font-medium">{r.name}</StockLink>
                <StockLink symbol={r.code} name={r.code} className="ml-1.5 font-mono text-[11px] text-muted-foreground">{r.code}</StockLink>
              </td>
              <td className="px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="w-11 font-mono text-sm font-semibold text-primary tabular-nums">{r.score.toFixed(1)}</span>
                  <span aria-hidden="true" className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                    <span className="block h-full rounded-full bg-primary" style={{ width: `${Math.max(2, Math.min(100, r.score))}%` }} />
                  </span>
                </div>
              </td>
              <td className="px-3 py-2"><SourceRankCell row={r} sourceKey="eastmoney" /></td>
              <td className="px-3 py-2"><SourceRankCell row={r} sourceKey="ths" /></td>
              <td className={cn("px-3 py-2 text-right font-mono text-xs tabular-nums", platformPctTone(r.pct))}>{platformPctText(r.pct)}</td>
              <td className="px-3 py-2 text-right font-mono text-xs tabular-nums">{platformPriceText(r.price)}</td>
              <td className="max-w-[220px] px-3 py-2">
                <span className="flex flex-wrap gap-1">
                  {r.tag && <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">{r.tag}</span>}
                  {r.concepts.slice(0, 4).map((c) => (
                    <span key={c} className="rounded border border-border/60 bg-muted/20 px-1.5 py-0.5 text-[10px] text-muted-foreground">{c}</span>
                  ))}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PlatformHot() {
  const [data, setData] = useState<PlatformHotView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (force: boolean, signal?: AbortSignal) => {
    if (force) setRefreshing(true); else setLoading(true);
    setErr("");
    try {
      const res = await backend.platformHot({ refresh: force }, signal);
      setData(res);
    } catch (e) {
      if (signal?.aborted) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (force) setRefreshing(false); else setLoading(false);
    }
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    abortRef.current = ctl;
    void load(false, ctl.signal);
    return () => ctl.abort();
  }, [load]);

  useAiPage({
    key: "platform-hot",
    title: "平台热榜",
    context: data
      ? `平台热榜（东方财富 / 股吧人气榜 + 同花顺热榜的公开关注度聚合），共 ${data.rows.length} 只。`
        + `综合热度只是各榜名次折算分的相对高低（${data.formula}），不代表资金流向或基本面。`
        + (data.gaps.length ? `\n本次缺口：${data.gaps.join("；")}` : "")
        + `\n前 ${Math.min(10, data.rows.length)} 只：` + data.rows.slice(0, 10).map((r) => `${r.rank}. ${r.name}(${r.code}) 热度 ${r.score.toFixed(1)}`).join("；")
      : "平台热榜：聚合东财 / 股吧人气榜与同花顺热榜。",
    suggestions: ["这些热榜股票里有哪些属于同一个题材", "东财和同花顺榜单差异最大的股票有哪些", "这份榜单能说明什么、不能说明什么"],
  });

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="平台热榜"
        subtitle="聚合东方财富 / 股吧人气榜与同花顺热榜等公开股票关注度排行，按名次折算综合热度；只做公开信息聚合，不代表资金流向或基本面。"
        actions={(
          <button type="button" onClick={() => void load(true)} disabled={refreshing || loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
            {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {refreshing ? "抓取中…" : "立即刷新"}
          </button>
        )}
      />

      {err && !data && (
        <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
          <button type="button" onClick={() => void load(false)} className="ml-auto rounded-md border border-border px-2.5 py-1 text-xs text-foreground">重试</button>
        </div>
      )}

      {loading && !data ? (
        <LoadingState framed message="正在聚合平台热榜…" minH="min-h-[12rem]" rows={5} />
      ) : data ? (
        <>
          <GlassCard className="mb-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 text-foreground"><Flame className="h-4 w-4 text-primary" />公开关注度聚合</span>
              {data.sources.map((s) => (
                <span key={s.key} className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]",
                  s.ok ? "bg-success/15 text-success" : "bg-warning/15 text-warning")}>
                  {s.label}{s.ok ? ` · 前 ${s.count} 名` : ` · 没取到${s.error ? `（${s.error}）` : ""}`}
                </span>
              ))}
              <span className="ml-auto">更新于 {platformUpdatedText(data.generated_at)}</span>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground/80">{data.formula}</p>
            {data.gaps.length > 0 && (
              <p role="status" className="mt-2 flex items-start gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>本次缺口：{data.gaps.join("；")}。已取到的榜单照常展示。</span>
              </p>
            )}
            {err && <p role="status" className="mt-2 text-xs text-warning">{err}</p>}
          </GlassCard>

          <GlassCard>
            {data.rows.length === 0 ? (
              <EmptyState icon={Flame} title="这次没有取到平台热榜。" detail={data.gaps.join("；") || "稍后点右上角「立即刷新」再试。"} />
            ) : (
              <PlatformHotTable rows={data.rows} />
            )}
          </GlassCard>
        </>
      ) : null}

      <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground/60">
        数据来自公开榜单接口（东方财富 / 股吧人气榜、同花顺热榜），按固定请求头与缓存间隔取数，不绕过登录或验证码。榜单只是公开关注度，可能受事件、讨论与刷量影响，不代表资金流向、基本面或买卖建议。
      </p>
      <Disclaimer />
    </div>
  );
}
