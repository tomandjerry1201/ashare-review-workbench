import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { CalendarDays, Gavel, RefreshCw, RotateCcw, Zap } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { PageTabs, type PageTab } from "@/components/ui/PageTabs";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { cn } from "@/lib/utils";
import { LiveTab } from "@/shortline/LiveTab";
import { IntradayTab } from "@/shortline/IntradayTab";

type Tab = "live" | "intraday";
const TABS: PageTab<Tab>[] = [
  { key: "live", label: "实时动态", icon: Zap },
  { key: "intraday", label: "竞价与盘中路径", icon: Gavel },
];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 盯盘(Ashare Review Workbench 短线,Simon 2026-10-10 定在首页和复盘之间):盘中看昨日涨停股怎么走、持仓自选有没有异动。
 * - 实时动态:页面开着就盯,自动刷新;切走页面就停。
 * - 竞价与盘中路径:后台按时点自动存快照;`?date=` 回看以前存的。
 */
export function Watch() {
  const { pathname } = useLocation();
  const tab: Tab = pathname.replace(/\/+$/, "") === "/watch/intraday" ? "intraday" : "live";
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const picked = params.get("date");
  const date = picked && ISO_DAY.test(picked) ? picked : null;
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  // 两个分页都挂在盯盘路由下(用 hidden 隐藏而不是卸载):切页不丢状态、不重新加载。
  // 竞价页首次切过去才挂载,之后常驻;实时动态一进盯盘就有。
  const [intradayMounted, setIntradayMounted] = useState(tab === "intraday");
  useEffect(() => { if (tab === "intraday") setIntradayMounted(true); }, [tab]);

  const setDate = (d: string | null) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (d) next.set("date", d); else next.delete("date");
    return next;
  });
  const pickTab = (t: Tab) => navigate({ pathname: t === "live" ? "/watch" : `/watch/${t}`, search: t === "intraday" && params.toString() ? `?${params}` : "" });

  return (
    <div>
      <PageHeader
        title="盯盘"
        actions={tab === "intraday" ? (
          <>
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground">
              <CalendarDays className="h-3.5 w-3.5" />
              <span className="sr-only">看哪一天</span>
              <input type="date" aria-label="看哪一天" value={date ?? ""} onChange={(ev) => setDate(ev.target.value || null)}
                className="bg-transparent text-foreground outline-none [color-scheme:dark]" />
            </label>
            {date && (
              <button type="button" onClick={() => setDate(null)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground">
                <RotateCcw className="h-3.5 w-3.5" /> 回到今天
              </button>
            )}
            <button type="button" onClick={() => setRefreshNonce((n) => n + 1)} disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50">
              <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} /> 刷新
            </button>
          </>
        ) : null}
      />
      <PageTabs label="盯盘的分页" value={tab} onChange={pickTab} options={TABS} />
      <div hidden={tab !== "live"}><LiveTab active={tab === "live"} /></div>
      {intradayMounted && (
        <div hidden={tab !== "intraday"}>
          <IntradayTab key={date ?? "today"} date={date} refreshNonce={refreshNonce} onBusy={setBusy} active={tab === "intraday"} />
        </div>
      )}
      <Disclaimer />
    </div>
  );
}
