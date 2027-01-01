/**
 * 龙虎榜 · 关注提醒。
 * 纯展示 WatchView(可 SSR 测试) + 容器 WatchTab(加载当日命中、关注/取消关注、搜索添加、切换历史日期)。
 */
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Bell } from "lucide-react";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { EmptyState } from "@/components/ui/Feedback";
import { StockLink } from "@/components/StockLink";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { useAiDraft, useAiPage } from "../../../core/ai/pageContext";
import {
  BUY_TEXT, errorText, formatCount, formatDate, formatMoney, formatPct, formatSignedMoney, moneyColor, pctColor, SELL_TEXT,
} from "./format";
import { AiDraftButton, ErrorBlock, LoadingBlock, NotesList, Section, SideBadge } from "./Shared";
import { SeatSearchBox, SeatSearchResults, useSeatSearch } from "./SeatSearch";
import { WATCH_AI_SUGGESTIONS, watchAiContext, watchDraftPrompt } from "./aiContext";
import type { LhbSeatRef, LhbWatchRecord, LhbWatchResult, Loadable } from "./types";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const BTN = "inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50";
const LINK_BTN = "inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs text-primary hover:bg-primary/15";

export interface WatchSearchState {
  query: string;
  onQueryChange: (v: string) => void;
  onSubmit: () => void;
  results: LhbSeatRef[];
  loading: boolean;
  error: string | null;
  onPick: (seat: LhbSeatRef) => void;
  pendingId?: string | null;
}

export interface WatchViewProps {
  data: LhbWatchResult;
  pendingUnwatchIds?: ReadonlySet<string>;
  actionError?: string | null;
  search: WatchSearchState;
  onPickDate: (date: string) => void;
  onResetDate?: () => void;
  onUnwatch: (record: LhbWatchRecord) => void;
  onAiDraft?: (() => void) | null;
}

/** 纯展示:说明与日期状态、已关注列表、搜索添加、当日命中记录 */
export function WatchView({
  data, pendingUnwatchIds, actionError, search, onPickDate, onResetDate, onUnwatch, onAiDraft,
}: WatchViewProps) {
  const tradeCount = data.matches.reduce((n, m) => n + m.trades.length, 0);
  return (
    <div className="space-y-3">
      <Section title="关注提醒" icon={Bell} extra={<AiDraftButton label="让 AI 梳理关注席位" onClick={onAiDraft} />}>
        <p className="text-xs leading-relaxed text-muted-foreground">
          每天 19:10 自动检查关注席位当日龙虎榜记录，写入「提醒」收件箱并按设置推送到已配置渠道；程序没运行时会补跑。
          <Link to="/inbox" className="ml-1 inline-flex items-center gap-1 text-primary hover:underline">查看提醒收件箱</Link>
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span>今天 <b className="font-mono text-foreground">{data.today || "—"}</b></span>
          <span>当前查看日期 <b className="font-mono text-foreground">{data.date ?? "—"}</b></span>
          <span className={cn(
            "rounded border px-1.5 py-0.5",
            data.is_today ? "border-primary/40 bg-primary/10 text-primary" : "border-border/60 text-muted-foreground",
          )}>
            {data.is_today ? "今天" : "历史日期"}
          </span>
          {data.latest_date && <span>最新有数据日 <b className="font-mono text-foreground">{data.latest_date}</b></span>}
          <CalendarPicker
            ariaLabel="关注提醒日期"
            title="选择要查看的交易日"
            value={data.date}
            onChange={(d) => { if (d) onPickDate(d); }}
            min={data.first_date}
            max={data.latest_date}
            marked={data.latest_date}
            placeholder={data.date ?? "选择日期"}
            align="left"
          />
          {onResetDate && data.latest_date && data.date !== data.latest_date && (
            <button type="button" onClick={onResetDate} className={BTN}>回到最新</button>
          )}
        </div>
        {data.fallback_to_latest && (
          <p role="status" className="mt-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">
            今天（{data.today}）本地库还没有龙虎榜数据，下面显示最近有数据的交易日 {data.date ?? data.latest_date ?? "—"}。
          </p>
        )}
        {!data.date && (
          <p role="status" className="mt-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            还没有可查看的龙虎榜数据。
          </p>
        )}
        {data.notes.length > 0 && <div className="mt-2"><NotesList notes={data.notes} /></div>}
      </Section>

      {actionError && (
        <p role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
          关注操作没成功：{actionError}
        </p>
      )}

      <Section title="已关注席位" extra={<span>共 {formatCount(data.watched.length)} 个</span>}>
        {data.watched.length === 0 ? (
          <EmptyState
            title="还没有关注任何席位"
            detail="到席位列表按简称或全名挑选，或在下面直接搜索添加。"
            action={<Link to="/lhb/seats" className={LINK_BTN}>去席位列表挑选</Link>}
          />
        ) : (
          <ul className="space-y-2">
            {data.watched.map((w) => {
              const pending = pendingUnwatchIds?.has(w.id) ?? false;
              return (
                <li key={w.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border/60 p-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <Link to={`/lhb/seat?seat=${encodeURIComponent(w.seat_id)}`} className="text-sm font-semibold hover:text-primary">
                        {w.short_name || w.seat_name}
                      </Link>
                      <span className="text-[11px] text-muted-foreground">{w.seat_name}</span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      最近上榜 <span className="font-mono text-foreground">{formatDate(w.last_seen)}</span>
                      {" · "}上榜天数 <span className="font-mono text-foreground">{formatCount(w.trade_days)}</span>
                    </p>
                    {w.note && <p className="mt-0.5 text-[11px] text-muted-foreground">备注：{w.note}</p>}
                  </div>
                  <button
                    type="button"
                    onClick={() => onUnwatch(w)}
                    disabled={pending}
                    aria-label={`取消关注：${w.short_name || w.seat_name}`}
                    className={BTN}
                  >
                    {pending ? "取消中…" : "取消关注"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title="添加关注席位">
        <p className="mb-2 text-[11px] text-muted-foreground">
          搜索席位简称或全名，点选即加入关注；也可以到 <Link to="/lhb/seats" className="text-primary hover:underline">席位列表</Link> 浏览全部。
        </p>
        <div className="space-y-2">
          <SeatSearchBox
            value={search.query}
            onChange={search.onQueryChange}
            onSubmit={search.onSubmit}
            ariaLabel="搜索要关注的席位"
            placeholder="输入席位简称或全名，如 彩田路、湘江中路"
          />
          {search.query.trim().length > 0 && (
            <SeatSearchResults
              results={search.results}
              loading={search.loading}
              error={search.error}
              onPick={search.onPick}
              pendingId={search.pendingId ?? null}
              heading="选择要关注的席位"
            />
          )}
        </div>
      </Section>

      <Section
        title="当日命中记录"
        extra={(
          <span>
            关注席位 {formatCount(data.watched.length)} 个 · 命中席位 {formatCount(data.matches.length)} 个 · 命中交易 {formatCount(tradeCount)} 条
          </span>
        )}
      >
        {data.matches.length === 0 ? (
          data.watched.length === 0 ? (
            <EmptyState
              title="还没有关注任何席位，所以没有命中记录"
              detail="先在席位列表或上方搜索框关注席位；每天 19:10 会自动检查它们的龙虎榜记录。"
            />
          ) : (
            <EmptyState
              title="该日关注的席位没有上榜记录"
              detail={`${data.date ?? "当前日期"} 没有关注席位的龙虎榜记录；可切换其他交易日查看，或确认当天榜单是否已公布。`}
            />
          )
        ) : (
          <div className="space-y-3">
            {data.matches.map((m, i) => (
              <div key={`${m.seat_id}-${i}`} className="rounded-lg border border-border/60 p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <h3 className="text-sm font-semibold">{m.short_name || m.seat_name}</h3>
                    <span className="text-[11px] text-muted-foreground">{m.seat_name}</span>
                    <span className="text-[11px] text-muted-foreground">共 {formatCount(m.trades.length)} 条交易</span>
                  </div>
                  <Link to={`/lhb/seat?seat=${encodeURIComponent(m.seat_id)}`} className="text-[11px] text-primary hover:underline">
                    查看席位详情
                  </Link>
                </div>
                {m.trades.length === 0 ? (
                  <p className="mt-1 text-[11px] text-muted-foreground">这个席位当天没有交易明细。</p>
                ) : (
                  <div className="mt-2 overflow-x-auto">
                    <table className="data-table min-w-[820px]">
                      <thead>
                        <tr>
                          <th scope="col">股票</th>
                          <th scope="col">方向</th>
                          <th scope="col" className="text-right">买入额</th>
                          <th scope="col" className="text-right">卖出额</th>
                          <th scope="col" className="text-right">净额</th>
                          <th scope="col">上榜原因</th>
                          <th scope="col" className="text-right">当日涨跌</th>
                          <th scope="col" className="text-right">次日</th>
                          <th scope="col" className="text-right">5日</th>
                        </tr>
                      </thead>
                      <tbody>
                        {m.trades.map((t, j) => (
                          <tr key={`${t.date}-${t.code}-${j}`}>
                            <td>
                              {t.name ? <StockLink symbol={t.code} name={t.name} className="font-medium">{t.name}</StockLink> : <span className="text-muted-foreground">—</span>}
                              <span className="block font-mono text-[11px] text-muted-foreground">
                                <StockLink symbol={t.code} name={t.code}>{t.code}</StockLink>{t.board_type ? ` · ${t.board_type}` : ""}
                              </span>
                            </td>
                            <td><SideBadge side={t.side} /></td>
                            <td className={cn("text-right font-mono", BUY_TEXT)} data-side="buy">{formatMoney(t.buy_amount)}</td>
                            <td className={cn("text-right font-mono", SELL_TEXT)} data-side="sell">{formatMoney(t.sell_amount)}</td>
                            <td className={cn("text-right font-mono font-medium", moneyColor(t.net_amount))}>{formatSignedMoney(t.net_amount)}</td>
                            <td className="max-w-[16rem] text-xs">
                              <span>{t.primary_reason || t.reasons?.[0] || "—"}</span>
                              {(t.reasons?.length ?? 0) > 1 && (
                                <span className="ml-1 text-[10px] text-muted-foreground">共 {t.reasons.length} 条</span>
                              )}
                            </td>
                            <td className={cn("text-right font-mono", pctColor(t.pct_chg))}>{formatPct(t.pct_chg)}</td>
                            <td className={cn("text-right font-mono", pctColor(t.d1_chg))}>{formatPct(t.d1_chg)}</td>
                            <td className={cn("text-right font-mono", pctColor(t.d5_chg))}>{formatPct(t.d5_chg)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

export function WatchTab() {
  const [params, setParams] = useSearchParams();
  const rawDate = params.get("date");
  const dateParam = rawDate && ISO_DAY.test(rawDate) ? rawDate : undefined;
  const draft = useAiDraft();

  const [state, setState] = useState<Loadable<LhbWatchResult>>({ state: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const ctl = new AbortController();
    setState({ state: "loading" });
    backend.lhbWatch({ ...(dateParam ? { date: dateParam } : {}) }, ctl.signal)
      .then((res) => { if (!ctl.signal.aborted) setState({ state: "done", data: res }); })
      .catch((e: unknown) => { if (!ctl.signal.aborted) setState({ state: "failed", why: errorText(e) }); });
    return () => ctl.abort();
  }, [dateParam, reloadNonce]);

  const [query, setQuery] = useState("");
  const search = useSeatSearch(query, { enabled: query.trim().length > 0, pageSize: 20, debounceMs: 300 });
  const [addPendingId, setAddPendingId] = useState<string | null>(null);
  const [pendingUnwatch, setPendingUnwatch] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);

  const reload = async () => {
    const res = await backend.lhbWatch({ ...(dateParam ? { date: dateParam } : {}) });
    setState({ state: "done", data: res });
  };

  const addWatch = async (seat: LhbSeatRef) => {
    if (addPendingId) return;
    setAddPendingId(seat.id);
    setActionError(null);
    try {
      await backend.lhbWatchAct({ action: "watch", seat: seat.id });
      setQuery("");
      await reload();
    } catch (e: unknown) {
      setActionError(errorText(e));
    } finally {
      setAddPendingId(null);
    }
  };

  const unwatch = async (record: LhbWatchRecord) => {
    if (pendingUnwatch.has(record.id)) return;
    setPendingUnwatch((prev) => new Set(prev).add(record.id));
    setActionError(null);
    try {
      await backend.lhbWatchAct({ action: "unwatch", id: record.id });
      await reload();
    } catch (e: unknown) {
      setActionError(errorText(e));
    } finally {
      setPendingUnwatch((prev) => {
        const next = new Set(prev);
        next.delete(record.id);
        return next;
      });
    }
  };

  const pickDate = (next: string) => {
    if (!ISO_DAY.test(next)) return;
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set("date", next);
      return p;
    }, { replace: true });
  };
  const resetDate = () => {
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      p.delete("date");
      return p;
    }, { replace: true });
  };

  // 登记当前页给右上角「问 Agent」:数据未就绪传 null;key 按查看日期变化
  useAiPage(state.state === "done" ? {
    key: `lhb:watch:${state.data.date ?? state.data.today ?? "unknown"}`,
    title: "龙虎榜 · 关注提醒",
    context: watchAiContext(state.data),
    suggestions: WATCH_AI_SUGGESTIONS,
  } : null);

  if (state.state === "failed") {
    return <ErrorBlock title="关注提醒没取到" message={state.why} onRetry={() => setReloadNonce((n) => n + 1)} />;
  }
  if (state.state !== "done") return <LoadingBlock label="关注提醒" />;
  return (
    <WatchView
      data={state.data}
      pendingUnwatchIds={pendingUnwatch}
      actionError={actionError}
      search={{
        query,
        onQueryChange: setQuery,
        onSubmit: search.reload,
        results: search.results,
        loading: search.loading,
        error: search.error,
        onPick: (seat) => { void addWatch(seat); },
        pendingId: addPendingId,
      }}
      onPickDate={pickDate}
      onResetDate={resetDate}
      onUnwatch={(record) => { void unwatch(record); }}
      onAiDraft={draft ? () => draft(watchDraftPrompt(state.data.date ?? state.data.today)) : null}
    />
  );
}
