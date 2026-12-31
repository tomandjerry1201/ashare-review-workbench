/**
 * 个股复盘：按交易日看涨停 / 炸板 / 跌停池与全市场严格 >5% 或 <-5% 的异动个股，
 * 点一行看该股分时 / 日K / 1分钟K / 5分钟K；表格拿到数据后默认选中当前页第一只（分时联动已独立到 /stock-linkage）。
 * 日期由地址 `?date=` 说了算；不给时用后端默认复盘日并写回地址（历史日期同样适用：表格、图表都带该 date 重取）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { RefreshCw, RotateCcw } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { EmptyState, LoadingState, RetryButton } from "@/components/ui/Feedback";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { nextSort, type SortDir, type SortState } from "@/lib/tableSort";
import { cleanReason } from "@/shortline/api";
import { useAiPage } from "../../../core/ai/pageContext";
import { StockReviewPanel } from "@/stockReview/StockTable";
import { StockChart } from "@/stockReview/StockChart";
import { stockReviewAiContext } from "@/stockReview/context";
import { pickDefaultSelected, type SelectedStock } from "@/stockReview/selection";
import type { PoolFilter, PoolKey, StockReviewResult, StockReviewRow } from "@/stockReview/types";

export { pickDefaultSelected } from "@/stockReview/selection";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAGE_SIZE_DEFAULT = 50;

function localTodayIso(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const BTN = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50";

export interface StockReviewContentProps {
  data: StockReviewResult;
  pool: PoolKey;
  filter: PoolFilter;
  pageSize: number;
  sort: SortState | null;
  selected: SelectedStock | null;
  includeSt?: boolean;
  linkageHref?: string;
  onPoolChange?: (pool: PoolKey) => void;
  onFilterChange?: (filter: PoolFilter) => void;
  onIncludeStChange?: (includeSt: boolean) => void;
  onSort?: (key: string, firstDir?: SortDir) => void;
  onSortReset?: () => void;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (n: number) => void;
  onSelect?: (row: StockReviewRow) => void;
}

/** 纯展示：池页签 + 表格 + 图表提示 + 下方分时 / K 线（分时联动链接在表格工具区） */
export function StockReviewContent({
  data, pool, filter, pageSize, sort, selected, includeSt, linkageHref,
  onPoolChange, onFilterChange, onIncludeStChange, onSort, onSortReset, onPageChange, onPageSizeChange, onSelect,
}: StockReviewContentProps) {
  const showSt = includeSt ?? data.include_st ?? false;
  return (
    <div className="space-y-3">
      <StockReviewPanel
        data={data}
        pool={pool}
        filter={filter}
        pageSize={pageSize}
        sort={sort}
        selectedCode={selected?.code ?? null}
        includeSt={showSt}
        onPoolChange={onPoolChange}
        onFilterChange={onFilterChange}
        onIncludeStChange={onIncludeStChange}
        onSort={onSort}
        onSortReset={onSortReset}
        onPageChange={onPageChange}
        onPageSizeChange={onPageSizeChange}
        onSelect={onSelect}
        toolbarExtra={linkageHref ? (
          <Link
            to={linkageHref}
            title={pool === "all" ? "全市场不提供分时联动，前往涨停池" : "查看该池的分时联动 AI 分析"}
            className="inline-flex items-center gap-1 rounded-md border border-primary/40 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/10"
          >
            分时联动 →
          </Link>
        ) : null}
      />
      <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
        默认展示当前页第一只的分时图；点击表格任意一行切换股票（Tab + 回车也可），再点表头切换排序。
      </p>
      <StockChart date={data.date} selected={selected} />
    </div>
  );
}

export function StockReview() {
  const [params, setParams] = useSearchParams();
  const rawDate = params.get("date");
  const dateParam = rawDate && ISO_DAY.test(rawDate) ? rawDate : null;

  const [pool, setPool] = useState<PoolKey>("zt");
  const [filter, setFilter] = useState<PoolFilter>("all");
  const [includeSt, setIncludeSt] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_DEFAULT);
  const [sort, setSort] = useState<SortState | null>(null);
  const [selected, setSelected] = useState<SelectedStock | null>(null);

  const [data, setData] = useState<StockReviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshErr, setRefreshErr] = useState<string | null>(null);
  const [defaultDay, setDefaultDay] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const seq = useRef(0);
  const dataRef = useRef<StockReviewResult | null>(null);
  dataRef.current = data;
  const lastRefresh = useRef(refreshNonce);
  const skipResolved = useRef<{ date: string; key: string } | null>(null);
  const prevDate = useRef<string | null>(dateParam);
  const userPicked = useRef(false);

  const baseKey = `${pool}|${filter}|${includeSt ? "st" : "nost"}|${page}|${pageSize}|${sort?.key ?? ""}|${sort?.dir ?? ""}|${refreshNonce}`;

  // 地址里的日期被外部改掉（浏览器前进后退 / 手改地址）时重置分页、选中和用户手选标记
  useEffect(() => {
    if (prevDate.current === dateParam) return;
    prevDate.current = dateParam;
    setPage(1);
    setSelected(null);
    userPicked.current = false;
  }, [dateParam]);

  useEffect(() => {
    // 默认日写回地址后这一次 render 不再重复请求同一份数据
    if (dateParam && skipResolved.current && skipResolved.current.date === dateParam && skipResolved.current.key === baseKey) {
      skipResolved.current = null;
      return;
    }
    const ctl = new AbortController();
    const my = ++seq.current;
    const isRefresh = lastRefresh.current !== refreshNonce;
    lastRefresh.current = refreshNonce;
    const keep = isRefresh && dataRef.current !== null;
    setLoading(true);
    if (keep) setRefreshErr(null);
    else { setData(null); setError(null); setRefreshErr(null); }

    backend.stockReview({
      ...(dateParam ? { date: dateParam } : {}),
      pool,
      filter: pool === "all" ? filter : "all",
      include_st: includeSt,
      page,
      page_size: pageSize,
      ...(sort ? { sort: sort.key, order: sort.dir } : {}),
      refresh: isRefresh,
    }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setData(res);
        setLoading(false);
        setError(null);
        setRefreshErr(null);
        // 拿到数据后自动选中当前页第一只（用户手选过的股票不被覆盖）
        setSelected((prev) => {
          const next = pickDefaultSelected(res.rows ?? [], prev, { keepUserPicked: userPicked.current });
          if (prev && next && prev.code === next.code && (prev.name ?? null) === (next.name ?? null)) return prev;
          return next;
        });
        if (!dateParam) {
          setDefaultDay(res.date);
          // 未指定日期时用后端返回的复盘日，并写回 URL（replace 不新增历史）
          skipResolved.current = { date: res.date, key: baseKey };
          setParams((prev) => {
            const next = new URLSearchParams(prev);
            if (next.get("date") !== res.date) next.set("date", res.date);
            return next;
          }, { replace: true });
        }
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        const why = cleanReason(e instanceof Error ? e.message : String(e));
        setLoading(false);
        if (keep && dataRef.current) setRefreshErr(why);
        else { setData(null); setError(why); }
      });
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateParam, baseKey]);

  const setDate = (d: string | null) => {
    setPage(1);
    setSelected(null);
    userPicked.current = false;
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (d) next.set("date", d); else next.delete("date");
      return next;
    }, { replace: true });
  };

  const changePool = (p: PoolKey) => {
    if (p === pool) return;
    setPool(p);
    setFilter("all");
    setPage(1);
    setSort(null);
    setSelected(null);
    userPicked.current = false;
  };
  const changeFilter = (f: PoolFilter) => {
    if (f === filter) return;
    setFilter(f);
    setPage(1);
  };
  const changeIncludeSt = (next: boolean) => {
    if (next === includeSt) return;
    setIncludeSt(next);
    setPage(1);
    setSelected(null);
    userPicked.current = false;
  };
  const changeSort = (key: string, firstDir?: SortDir) => {
    setSort(nextSort(sort, key, firstDir));
    setPage(1);
  };
  const resetSort = () => {
    setSort(null);
    setPage(1);
  };
  const changePageSize = (n: number) => {
    if (n === pageSize) return;
    setPageSize(n);
    setPage(1);
  };
  const changePage = (p: number) => {
    const pages = Math.max(1, data?.total_pages ?? 1);
    const next = Math.min(Math.max(1, p), pages);
    if (next !== page) setPage(next);
  };
  const selectRow = (row: StockReviewRow) => {
    if (!row.code) return;
    userPicked.current = true;
    setSelected({ code: row.code, name: row.name ?? null });
  };
  const refresh = () => setRefreshNonce((n) => n + 1);

  const day = data?.date ?? dateParam ?? defaultDay;
  const subtitle = data?.date
    ? `${data.date}${data.prev_date ? `（前一交易日 ${data.prev_date}）` : ""}`
    : dateParam ?? undefined;

  const aiContext = useMemo(() => stockReviewAiContext({ data, pool, filter, selected }),
    [data, pool, filter, selected]);
  useAiPage({
    key: `stock-review:${data?.date ?? dateParam ?? ""}:${pool}:${filter}:${includeSt ? "st" : "nost"}:${page}:${selected?.code ?? ""}`,
    title: data?.date ? `个股复盘 ${data.date}` : "个股复盘",
    context: aiContext,
    suggestions: ["当前池里连板 / 封单 / 开板的情况怎么看", "全市场严格 >5% 或 <-5% 的异动个股有哪些特点", "选中这只股票的分时图有哪些看点"],
  });

  const linkageHref = data
    ? `/stock-linkage?date=${encodeURIComponent(data.date)}&pool=${pool === "all" ? "zt" : pool}`
    : undefined;

  return (
    <div>
      <PageHeader
        title="个股复盘"
        subtitle={subtitle}
        actions={
          <>
            <CalendarPicker
              ariaLabel="复盘日"
              title="选择交易日复盘（可以选历史日期）"
              value={dateParam}
              marked={defaultDay}
              max={localTodayIso()}
              onChange={(d) => setDate(d)}
              placeholder={day ?? "选择复盘日"}
            />
            {dateParam && (
              <button type="button" onClick={() => setDate(null)} className={BTN} title="回到后端默认复盘日">
                <RotateCcw className="h-3.5 w-3.5" /> 回到默认
              </button>
            )}
            <button type="button" onClick={refresh} disabled={loading} className={BTN} title="重新取当前查询（保留已显示内容直到新结果回来）">
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> 刷新
            </button>
          </>
        }
      />

      {refreshErr && (
        <p role="status" className="mb-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
          这次刷新没成功：{refreshErr}（下面是上一次取到的内容）
        </p>
      )}

      {loading && !data ? (
        <LoadingState label="个股复盘" hint="正在读取涨停 / 炸板 / 跌停池与全市场 >5% / <-5% 的异动个股…" />
      ) : error && !data ? (
        <div className="glass p-6">
          <EmptyState tone="warning" title="个股复盘这次没取到" detail={error}
            action={<RetryButton onClick={refresh} busy={loading} />} />
        </div>
      ) : data ? (
        <div aria-busy={loading}>
          <StockReviewContent
            data={data}
            pool={pool}
            filter={filter}
            pageSize={pageSize}
            sort={sort}
            selected={selected}
            includeSt={includeSt}
            linkageHref={linkageHref}
            onPoolChange={changePool}
            onFilterChange={changeFilter}
            onIncludeStChange={changeIncludeSt}
            onSort={changeSort}
            onSortReset={resetSort}
            onPageChange={changePage}
            onPageSizeChange={changePageSize}
            onSelect={selectRow}
          />
        </div>
      ) : null}

      <Disclaimer />
    </div>
  );
}
