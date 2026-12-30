/**
 * 分时联动：按交易日看涨停 / 炸板 / 跌停池的 1 分钟收益相关、领先滞后、同步异动与跷跷板 AI 解读。
 * 从个股复盘拆出来的独立页面（侧栏「复盘 > 分时联动」），支持历史交易日和历史版本。
 * 日期由地址 `?date=` 说了算；不给时由后端解析默认复盘日并写回地址；池由 `?pool=` 说了算，默认涨停。
 * 相关只说明同步性，不代表因果，不构成投资建议。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, RefreshCw, RotateCcw, Sparkles } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { cn } from "@/lib/utils";
import { useAiPage } from "../../../core/ai/pageContext";
import { LinkagePanel } from "@/stockReview/LinkagePanel";
import { stockLinkageAiContext } from "@/stockReview/context";
import type { LinkagePool } from "@/stockReview/types";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function localTodayIso(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const BTN = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50";

export const LINKAGE_POOL_TABS: { key: LinkagePool; label: string }[] = [
  { key: "zt", label: "涨停" },
  { key: "zb", label: "炸板" },
  { key: "dt", label: "跌停" },
];

export const LINKAGE_NOTE =
  "口径：用该池当日全部个股的 1 分钟收益，计算分钟收益相关、领先滞后、同步拉升 / 跳水与跷跷板（负相关 + 反向异动）；由程序计算，AI 只解读。相关只说明同步性，不代表因果，不构成投资建议。";

/** 顶部池切换（分时联动只支持涨停 / 炸板 / 跌停三池；左右方向键切换） */
export function LinkagePoolTabs({ value, onChange }: {
  value: LinkagePool;
  onChange?: (pool: LinkagePool) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (delta: number) => {
    const i = LINKAGE_POOL_TABS.findIndex((t) => t.key === value);
    const next = (Math.max(0, i) + delta + LINKAGE_POOL_TABS.length) % LINKAGE_POOL_TABS.length;
    onChange?.(LINKAGE_POOL_TABS[next]!.key);
    refs.current[next]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); move(-1); }
  };
  return (
    <div role="tablist" aria-label="分时联动股票池" onKeyDown={onKeyDown} className="flex flex-wrap gap-1.5">
      {LINKAGE_POOL_TABS.map((t, i) => {
        const active = value === t.key;
        return (
          <button
            key={t.key}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="tab"
            id={`stock-linkage-tab-${t.key}`}
            aria-selected={active}
            aria-controls="stock-linkage-panel"
            tabIndex={active ? 0 : -1}
            onClick={() => onChange?.(t.key)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors",
              active ? "bg-primary/15 font-medium text-primary shadow-glow" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

/** 页面顶部说明 + 池切换（纯展示，便于 SSR 测试） */
export function LinkageIntro({ pool, onPoolChange }: {
  pool: LinkagePool;
  onPoolChange?: (pool: LinkagePool) => void;
}) {
  return (
    <div className="glass mb-3 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="h-4 w-4 text-primary" />
        <h2 className="text-sm font-semibold">分时联动</h2>
        <span className="text-[11px] text-muted-foreground">涨停 / 炸板 / 跌停池 · 分钟收益相关、领先滞后与同步异动 AI 解读</span>
      </div>
      <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">{LINKAGE_NOTE}</p>
      <div className="mt-2.5">
        <LinkagePoolTabs value={pool} onChange={onPoolChange} />
      </div>
    </div>
  );
}

export function StockLinkage() {
  const [params, setParams] = useSearchParams();
  const rawDate = params.get("date");
  const dateParam = rawDate && ISO_DAY.test(rawDate) ? rawDate : null;
  const rawPool = params.get("pool");
  const pool: LinkagePool = rawPool === "zb" || rawPool === "dt" ? rawPool : "zt";

  const [pickedDate, setPickedDate] = useState<string | null>(dateParam);
  const [defaultDay, setDefaultDay] = useState<string | null>(null);
  const [resolvedDate, setResolvedDate] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [epoch, setEpoch] = useState(0);
  const wroteDefault = useRef<string | null>(null);

  // 地址里的日期被外部改掉（浏览器前进后退 / 手改地址）时同步；自己写回默认日时不动（避免重挂载重复请求）
  useEffect(() => {
    if (dateParam === wroteDefault.current) return;
    setPickedDate(dateParam);
    setResolvedDate(null);
    setSummary(null);
  }, [dateParam]);

  const setDate = (d: string | null) => {
    wroteDefault.current = null;
    setPickedDate(d);
    setResolvedDate(null);
    setSummary(null);
    setEpoch((n) => n + 1);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (d) next.set("date", d); else next.delete("date");
      return next;
    }, { replace: true });
  };

  const changePool = (p: LinkagePool) => {
    if (p === pool) return;
    setSummary(null);
    setResolvedDate(null);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("pool", p);
      return next;
    }, { replace: true });
  };

  const onResolvedDate = (d: string) => {
    setResolvedDate(d);
    setDefaultDay(d);
    if (!pickedDate && dateParam !== d && wroteDefault.current !== d) {
      wroteDefault.current = d;
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        if (next.get("date") !== d) next.set("date", d);
        return next;
      }, { replace: true });
    }
  };

  const day = resolvedDate ?? pickedDate ?? dateParam ?? defaultDay;
  const aiContext = useMemo(() => stockLinkageAiContext({ date: day, pool, summary }), [day, pool, summary]);
  useAiPage({
    key: `stock-linkage:${day ?? ""}:${pool}`,
    title: day ? `分时联动 ${day}` : "分时联动",
    context: aiContext,
    suggestions: ["同步相关性和领先滞后说明了什么，有哪些反证", "跷跷板现象可信吗，次数为 0 怎么写", "分时联动有哪些数据缺口和方法局限"],
  });

  const reviewHref = `/stock-review${day ? `?date=${encodeURIComponent(day)}` : ""}`;

  return (
    <div>
      <PageHeader
        title="分时联动"
        subtitle={day ?? undefined}
        actions={
          <>
            <Link to={reviewHref} className={BTN} title="回到个股复盘看同一天的表格与分时图">
              <ArrowLeft className="h-3.5 w-3.5" /> 返回个股复盘
            </Link>
            <CalendarPicker
              ariaLabel="复盘日"
              title="选择交易日看分时联动（可以选历史日期）"
              value={pickedDate ?? dateParam}
              marked={defaultDay ?? resolvedDate}
              max={localTodayIso()}
              onChange={(d) => setDate(d)}
              placeholder={day ?? "选择复盘日"}
            />
            {pickedDate && (
              <button type="button" onClick={() => setDate(null)} className={BTN} title="回到后端默认复盘日">
                <RotateCcw className="h-3.5 w-3.5" /> 回到默认
              </button>
            )}
            <button type="button" onClick={() => setRefreshNonce((n) => n + 1)} className={BTN} title="重新取当前日期和池的分时联动">
              <RefreshCw className="h-3.5 w-3.5" /> 刷新
            </button>
          </>
        }
      />

      <LinkageIntro pool={pool} onPoolChange={changePool} />

      <div id="stock-linkage-panel" role="tabpanel" aria-labelledby={`stock-linkage-tab-${pool}`}>
        <LinkagePanel
          key={`${pickedDate ?? "default"}:${pool}:${epoch}`}
          date={pickedDate}
          pool={pool}
          onSummary={setSummary}
          onResolvedDate={onResolvedDate}
          refreshNonce={refreshNonce}
        />
      </div>

      <Disclaimer />
    </div>
  );
}
