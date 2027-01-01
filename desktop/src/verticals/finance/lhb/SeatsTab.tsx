/**
 * 龙虎榜 · 席位列表。
 * 纯展示 SeatsView(可 SSR 测试) + 容器 SeatsTab(URL ?q=、排序、分页、关注状态)。
 */
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowDown, ArrowUp } from "lucide-react";
import { EmptyState } from "@/components/ui/Feedback";
import { Pagination } from "@/components/ui/Pagination";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { useAiPage } from "../../../core/ai/pageContext";
import { BUY_TEXT, errorText, formatCount, formatDate, formatMoney, formatSignedMoney, moneyColor, SELL_TEXT } from "./format";
import { ErrorBlock, LoadingBlock, NotesList, SeatKindBadge, Section, WatchButton } from "./Shared";
import { SeatSearchBox } from "./SeatSearch";
import { SEATS_AI_SUGGESTIONS, seatsAiContext } from "./aiContext";
import type { LhbSeatSort, LhbSeatSummary, LhbSeatsResult, LhbWatchRecord } from "./types";

const SORT_OPTIONS: { key: LhbSeatSort; label: string }[] = [
  { key: "activity", label: "活跃度" },
  { key: "net_amount", label: "净买额" },
  { key: "buy_amount", label: "买入额" },
  { key: "sell_amount", label: "卖出额" },
  { key: "last_date", label: "最近上榜" },
];
const SORT_LABEL: Record<string, string> = Object.fromEntries(SORT_OPTIONS.map((o) => [o.key, o.label]));
const SORT_KEYS = new Set<string>(SORT_OPTIONS.map((o) => o.key));
const BTN = "inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50";

export interface SeatsViewProps {
  data: LhbSeatsResult;
  query: string;
  watchedIds: ReadonlySet<string>;
  pendingWatchIds?: ReadonlySet<string>;
  onQueryChange: (q: string) => void;
  onSubmitQuery: () => void;
  onClearQuery?: () => void;
  onSortChange: (sort: LhbSeatSort) => void;
  onOrderToggle: () => void;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  onToggleWatch: (seat: LhbSeatSummary) => void;
  actionError?: string | null;
}

/** 纯展示:搜索、排序、席位表、分页与关注按钮 */
export function SeatsView({
  data, query, watchedIds, pendingWatchIds, onQueryChange, onSubmitQuery, onClearQuery, onSortChange, onOrderToggle,
  onPageChange, onPageSizeChange, onToggleWatch, actionError,
}: SeatsViewProps) {
  const sortKey: LhbSeatSort = SORT_KEYS.has(data.sort) ? (data.sort as LhbSeatSort) : "activity";
  const order: "asc" | "desc" = data.order === "asc" ? "asc" : "desc";
  const hasQuery = query.trim().length > 0;
  return (
    <div className="space-y-3">
      <div className="glass space-y-3 p-3">
        <div className="flex flex-wrap items-start gap-2">
          <SeatSearchBox
            value={query}
            onChange={onQueryChange}
            onSubmit={onSubmitQuery}
            placeholder="按席位简称或全名搜索，如 彩田路、湘江中路"
            ariaLabel="搜索席位"
            className="min-w-[16rem] flex-1"
          />
          {hasQuery && onClearQuery && (
            <button type="button" onClick={onClearQuery} className={BTN}>清空搜索</button>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-muted-foreground">排序</span>
            <SegmentedToggle
              label="席位排序"
              value={sortKey}
              options={SORT_OPTIONS}
              onChange={(v) => onSortChange(v as LhbSeatSort)}
            />
            <button
              type="button"
              onClick={onOrderToggle}
              aria-label={`切换排序方向（当前${order === "desc" ? "降序" : "升序"}）`}
              title="点击切换升序 / 降序"
              className={BTN}
            >
              {order === "desc" ? <ArrowDown className="h-3 w-3" aria-hidden="true" /> : <ArrowUp className="h-3 w-3" aria-hidden="true" />}
              {order === "desc" ? "降序" : "升序"}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span>共 <b className="font-mono text-foreground">{formatCount(data.total)}</b> 个席位</span>
            {data.q && <span>关键词「{data.q}」</span>}
            <span>当前按{SORT_LABEL[sortKey] ?? data.sort}{order === "desc" ? "降序" : "升序"}</span>
            {onPageSizeChange && (
              <SegmentedToggle
                label="每页条数"
                value={String(data.page_size)}
                options={[{ key: "20", label: "20 条/页" }, { key: "50", label: "50 条/页" }]}
                onChange={(v) => onPageSizeChange(Number(v))}
              />
            )}
          </div>
        </div>
        {actionError && <p role="alert" className="text-xs text-warning">关注操作没成功：{actionError}</p>}
      </div>

      <Section
        title="席位列表"
        extra={<span>共 {formatCount(data.total)} 个席位{data.page_count > 1 ? ` · 第 ${data.page} / ${data.page_count} 页` : ""}</span>}
      >
        {data.seats.length === 0 ? (
          <EmptyState
            title="没有匹配的席位"
            detail={hasQuery ? `没有找到包含「${query.trim()}」的席位；换个关键词，或清空搜索查看全部席位。` : "当前还没有席位数据。"}
            action={hasQuery && onClearQuery ? <button type="button" onClick={onClearQuery} className={BTN}>清空搜索</button> : undefined}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table min-w-[920px]">
              <thead>
                <tr>
                  <th scope="col">席位</th>
                  <th scope="col">类型</th>
                  <th scope="col" className="text-right">上榜天数</th>
                  <th scope="col" className="text-right">买入 / 卖出次数</th>
                  <th scope="col" className="text-right">买入额</th>
                  <th scope="col" className="text-right">卖出额</th>
                  <th scope="col" className="text-right">净买额</th>
                  <th scope="col" className="text-right">最近上榜日</th>
                  <th scope="col" className="text-right">关注</th>
                </tr>
              </thead>
              <tbody>
                {data.seats.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link to={`/lhb/seat?seat=${encodeURIComponent(s.id)}`} className="font-medium hover:text-primary">
                        {s.short_name || s.name}
                      </Link>
                      <span className="block text-[11px] text-muted-foreground">{s.name}</span>
                    </td>
                    <td><SeatKindBadge kind={s.kind} /></td>
                    <td className="text-right font-mono">
                      <span className="block">{formatCount(s.trade_days)}</span>
                      <span className="block text-[10px] text-muted-foreground">事件 {formatCount(s.event_count)}</span>
                    </td>
                    <td className="text-right font-mono text-xs">
                      <span className="block">买 {formatCount(s.buy_count)} 次</span>
                      <span className="block">卖 {formatCount(s.sell_count)} 次</span>
                    </td>
                    <td className={cn("text-right font-mono", BUY_TEXT)} data-side="buy">{formatMoney(s.buy_amount)}</td>
                    <td className={cn("text-right font-mono", SELL_TEXT)} data-side="sell">{formatMoney(s.sell_amount)}</td>
                    <td className={cn("text-right font-mono font-medium", moneyColor(s.net_amount))}>{formatSignedMoney(s.net_amount)}</td>
                    <td className="text-right font-mono text-xs">
                      <span className="block">{formatDate(s.last_date)}</span>
                      <span className="block text-[10px] text-muted-foreground">首次 {formatDate(s.first_date)}</span>
                    </td>
                    <td className="text-right">
                      <WatchButton
                        watched={watchedIds.has(s.id)}
                        pending={pendingWatchIds?.has(s.id)}
                        name={s.short_name || s.name}
                        onClick={() => onToggleWatch(s)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          className="mt-3"
          page={data.page}
          pageCount={data.page_count}
          total={data.total}
          pageSize={data.page_size}
          onChange={onPageChange}
          label="席位列表分页"
        />
        <NotesList notes={data.notes} />
      </Section>
    </div>
  );
}

const PAGE_SIZE_DEFAULT = 20;

export function SeatsTab() {
  const [params, setParams] = useSearchParams();
  const q = (params.get("q") ?? "").trim();
  const [input, setInput] = useState(q);
  useEffect(() => { setInput(q); }, [q]);

  const [sort, setSort] = useState<LhbSeatSort>("activity");
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_DEFAULT);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [data, setData] = useState<LhbSeatsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const [watched, setWatched] = useState<LhbWatchRecord[]>([]);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    backend.lhbWatch({}, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setWatched(Array.isArray(res.watched) ? res.watched : []); })
      .catch(() => { if (!ctl.signal.aborted) setWatched([]); });
    return () => ctl.abort();
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    backend.lhbSeats({ ...(q ? { q } : {}), page, pageSize, sort, order }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setData(res);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setData(null);
        setError(errorText(e));
        setLoading(false);
      });
    return () => ctl.abort();
  }, [q, page, pageSize, sort, order, reloadNonce]);

  const applyQuery = (raw: string) => {
    const value = raw.trim();
    setInput(value);
    setPage(1);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value) next.set("q", value); else next.delete("q");
      return next;
    }, { replace: true });
    if (value === q) setReloadNonce((n) => n + 1);
  };

  const toggleWatch = async (seat: LhbSeatSummary) => {
    if (pending.has(seat.id)) return;
    setActionError(null);
    setPending((prev) => new Set(prev).add(seat.id));
    try {
      const rec = watched.find((w) => w.seat_id === seat.id);
      await backend.lhbWatchAct(rec ? { action: "unwatch", id: rec.id } : { action: "watch", seat: seat.id });
      const fresh = await backend.lhbWatch({});
      setWatched(Array.isArray(fresh.watched) ? fresh.watched : []);
    } catch (e: unknown) {
      setActionError(errorText(e));
    } finally {
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(seat.id);
        return next;
      });
    }
  };

  // 登记当前页给右上角「问 Agent」:数据未就绪传 null;key 按搜索词 + 排序 + 分页变化
  useAiPage(data ? {
    key: `lhb:seats:${data.q}:${data.sort}:${data.order}:${data.page}:${data.page_size}`,
    title: "龙虎榜 · 席位列表",
    context: seatsAiContext(data),
    suggestions: SEATS_AI_SUGGESTIONS,
  } : null);

  if (error) return <ErrorBlock title="席位列表没取到" message={error} onRetry={() => setReloadNonce((n) => n + 1)} />;
  if (!data) return <LoadingBlock label="席位列表" />;
  const watchedIds = new Set(watched.map((w) => w.seat_id));
  return (
    <div aria-busy={loading}>
      {loading && <p role="status" className="mb-2 text-xs text-muted-foreground">正在加载席位列表…</p>}
      <SeatsView
        data={data}
        query={input}
        watchedIds={watchedIds}
        pendingWatchIds={pending}
        onQueryChange={setInput}
        onSubmitQuery={() => applyQuery(input)}
        onClearQuery={() => applyQuery("")}
        onSortChange={(next) => { setSort(next); setPage(1); }}
        onOrderToggle={() => { setOrder((o) => (o === "desc" ? "asc" : "desc")); setPage(1); }}
        onPageChange={setPage}
        onPageSizeChange={(size) => { setPageSize(size); setPage(1); }}
        onToggleWatch={(seat) => { void toggleWatch(seat); }}
        actionError={actionError}
      />
    </div>
  );
}
