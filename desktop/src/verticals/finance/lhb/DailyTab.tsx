/**
 * 龙虎榜 · 每日榜单。
 * 纯展示 DailyView(可 SSR 测试) + 容器 DailyTab(读 URL ?date=、加载、展开个股上榜明细)。
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, RotateCcw } from "lucide-react";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { EmptyState } from "@/components/ui/Feedback";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { useAiDraft, useAiPage } from "../../../core/ai/pageContext";
import {
  errorText, formatCount, formatMoney, formatPct, formatPlainPct, formatPrice, formatSignedMoney, moneyColor, pctColor,
} from "./format";
import { AiDraftButton, ErrorBlock, LoadingBlock, NotesList, SeatKindBadge, Section, StatCard } from "./Shared";
import { DAILY_AI_SUGGESTIONS, dailyAiContext, dailyDraftPrompt } from "./aiContext";
import type { LhbDailyReason, LhbDailyResult, LhbDailyStock, LhbInstitution, LhbStockResult, LhbStockSeatRow } from "./types";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const BTN = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40";

export type StockDetailState =
  | { state: "loading" }
  | { state: "done"; data: LhbStockResult }
  | { state: "failed"; why: string };

export interface DailyViewProps {
  data: LhbDailyResult;
  expanded: Record<string, StockDetailState>;
  onToggle: (code: string) => void;
  onRetryDetail?: (code: string) => void;
  onDateChange?: (date: string) => void;
  onAiDraft?: (() => void) | null;
}

function primaryReasonOf(s: LhbDailyStock): string {
  return s.primary_reason || s.reasons?.[0]?.reason_raw || "—";
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right font-mono text-foreground">{children}</span>
    </div>
  );
}

function ReasonBlock({ reason, index }: { reason: LhbDailyReason; index: number }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card/60 p-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-xs font-medium">上榜原因 {index + 1}</span>
        <span className="text-xs">{reason.reason_raw || "—"}</span>
        {reason.reason_norm && reason.reason_norm !== reason.reason_raw && (
          <span className="text-[11px] text-muted-foreground">归类：{reason.reason_norm}</span>
        )}
      </div>
      <div className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-[11px] sm:grid-cols-2 lg:grid-cols-3">
        <Metric label="买入额">{formatMoney(reason.lhb_buy_amount)}</Metric>
        <Metric label="卖出额">{formatMoney(reason.lhb_sell_amount)}</Metric>
        <Metric label="净额"><span className={moneyColor(reason.lhb_net_amount)}>{formatSignedMoney(reason.lhb_net_amount)}</span></Metric>
        <Metric label="净买占比">{formatPlainPct(reason.net_ratio)}</Metric>
        <Metric label="成交占比">{formatPlainPct(reason.deal_ratio)}</Metric>
        <Metric label="买入席位">{formatCount(reason.buy_seat_count)}</Metric>
        <Metric label="卖出席位">{formatCount(reason.sell_seat_count)}</Metric>
        <Metric label="次日"><span className={pctColor(reason.d1_chg)}>{formatPct(reason.d1_chg)}</span></Metric>
        <Metric label="2日"><span className={pctColor(reason.d2_chg)}>{formatPct(reason.d2_chg)}</span></Metric>
        <Metric label="5日"><span className={pctColor(reason.d5_chg)}>{formatPct(reason.d5_chg)}</span></Metric>
        <Metric label="10日"><span className={pctColor(reason.d10_chg)}>{formatPct(reason.d10_chg)}</span></Metric>
      </div>
      {reason.explain && <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">说明：{reason.explain}</p>}
    </div>
  );
}

function InstitutionPanel({ institution }: { institution: LhbInstitution | null }) {
  return (
    <div className="rounded-lg border border-border/60 p-2.5">
      <p className="mb-1.5 text-xs font-medium">机构统计</p>
      {institution ? (
        <div className="grid grid-cols-1 gap-x-4 gap-y-1 text-[11px] sm:grid-cols-2 lg:grid-cols-3">
          <Metric label="机构买入次数">{formatCount(institution.inst_buy_count)}</Metric>
          <Metric label="机构卖出次数">{formatCount(institution.inst_sell_count)}</Metric>
          <Metric label="机构买入额">{formatMoney(institution.inst_buy_amount)}</Metric>
          <Metric label="机构卖出额">{formatMoney(institution.inst_sell_amount)}</Metric>
          <Metric label="机构净额"><span className={moneyColor(institution.inst_net_amount)}>{formatSignedMoney(institution.inst_net_amount)}</span></Metric>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">没有机构专用席位数据（—）。</p>
      )}
    </div>
  );
}

function SeatList({ title, rows, side }: { title: string; rows: LhbStockSeatRow[]; side: "BUY" | "SELL" }) {
  return (
    <div className="rounded-lg border border-border/60 p-2.5">
      <p className="mb-1.5 text-xs font-medium">{title}</p>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">没有{side === "BUY" ? "买入" : "卖出"}席位明细</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={`${r.seat_id}-${r.rank ?? i}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px]">
              <span className="min-w-0">
                <span className="mr-1 font-mono text-muted-foreground">{r.rank ?? i + 1}.</span>
                <Link to={`/lhb/seat?seat=${encodeURIComponent(r.seat_id)}`} className="font-medium text-foreground hover:text-primary">
                  {r.short_name || r.seat_name || "—"}
                </Link>
                {r.short_name && r.seat_name && r.seat_name !== r.short_name && (
                  <span className="ml-1 text-muted-foreground">{r.seat_name}</span>
                )}
                <SeatKindBadge kind={r.seat_kind} />
              </span>
              <span className="shrink-0 font-mono text-muted-foreground">
                买 {formatMoney(r.buy_amount)} · 卖 {formatMoney(r.sell_amount)} · 净{" "}
                <span className={moneyColor(r.net_amount)}>{formatSignedMoney(r.net_amount)}</span>
                <span className="ml-1 text-[10px]">（占买 {formatPlainPct(r.buy_ratio)} · 占卖 {formatPlainPct(r.sell_ratio)}）</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 展开行:一只股票的全部上榜原因 + 机构统计 + 买入/卖出席位 Top5 */
export function StockDetailPanel({ code, state, onRetry }: {
  code: string;
  state: StockDetailState | undefined;
  onRetry?: () => void;
}) {
  if (!state) return null;
  if (state.state === "loading") {
    return <p role="status" className="text-xs text-muted-foreground">正在加载 {code} 的上榜明细…</p>;
  }
  if (state.state === "failed") {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-xs text-warning">上榜明细没取到：{state.why}</p>
        {onRetry && (
          <button type="button" onClick={onRetry} className="rounded-md border border-border/60 px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground">
            重试
          </button>
        )}
      </div>
    );
  }
  const d = state.data;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-sm font-semibold">{d.name || d.code}</span>
        <span className="font-mono text-muted-foreground">{d.code}</span>
        <span className="text-muted-foreground">{d.date} 上榜明细</span>
        <span className="text-muted-foreground">共 {formatCount(d.events.length)} 条上榜原因</span>
      </div>
      {d.events.length > 0 ? (
        <div className="space-y-2">
          {d.events.map((r, i) => <ReasonBlock key={`${r.reason_raw}-${i}`} reason={r} index={i} />)}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">没有上榜原因明细。</p>
      )}
      <InstitutionPanel institution={d.institution} />
      <div className="grid gap-3 md:grid-cols-2">
        <SeatList title="买入席位 Top5" rows={d.seats.buy.slice(0, 5)} side="BUY" />
        <SeatList title="卖出席位 Top5" rows={d.seats.sell.slice(0, 5)} side="SELL" />
      </div>
      <NotesList notes={d.notes} />
    </div>
  );
}

/** 纯展示:日期筛选 + 摘要 + 每日榜单表 + 展开明细 */
export function DailyView({ data, expanded, onToggle, onRetryDetail, onDateChange, onAiDraft }: DailyViewProps) {
  const hasWarning = !data.covered || data.trading_day === false;
  const toggle = (code: string) => onToggle(code);
  return (
    <div className="space-y-3">
      <div className="glass flex flex-wrap items-center justify-between gap-2 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <CalendarPicker
            ariaLabel="龙虎榜日期"
            title="选择龙虎榜交易日"
            value={data.date}
            onChange={(d) => { if (d) onDateChange?.(d); }}
            min={data.first_date}
            max={data.latest_date}
            marked={data.latest_date}
            placeholder={data.date ?? "选择日期"}
          />
          <button
            type="button"
            onClick={() => { if (data.prev_date) onDateChange?.(data.prev_date); }}
            disabled={!data.prev_date}
            title={data.prev_date ? `上一交易日 ${data.prev_date}` : "没有更早的交易日"}
            className={BTN}
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />上一交易日
          </button>
          <button
            type="button"
            onClick={() => { if (data.next_date) onDateChange?.(data.next_date); }}
            disabled={!data.next_date}
            title={data.next_date ? `下一交易日 ${data.next_date}` : "没有更晚的交易日"}
            className={BTN}
          >
            下一交易日<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          {data.latest_date && data.date !== data.latest_date && (
            <button type="button" onClick={() => { if (data.latest_date) onDateChange?.(data.latest_date); }} className={BTN} title="回到最新有数据的交易日">
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />回到最新
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span>数据日期 <b className="font-mono text-foreground">{data.date ?? "—"}</b></span>
          {data.latest_date && <span>最新有数据日 <b className="font-mono text-foreground">{data.latest_date}</b></span>}
          <span className={cn(
            "rounded border px-1.5 py-0.5",
            data.covered ? "border-border/60 text-muted-foreground" : "border-warning/40 bg-warning/10 text-warning",
          )}>
            {data.covered ? "历史库已覆盖" : "历史库未覆盖"}
          </span>
          <span className="rounded border border-border/60 px-1.5 py-0.5">
            {data.trading_day === true ? "交易日" : data.trading_day === false ? "非交易日" : "交易日未知"}
          </span>
        </div>
      </div>

      <AiDraftButton label="让 AI 复盘今日榜单" onClick={onAiDraft} showHint />

      {(hasWarning || data.notes.length > 0) && (
        <div
          role="status"
          className={cn(
            "rounded-lg border px-3 py-2 text-xs leading-relaxed",
            hasWarning ? "border-warning/40 bg-warning/10 text-warning" : "border-border/60 bg-muted/20 text-muted-foreground",
          )}
        >
          {!data.covered && <p className="font-medium">当前日期不在历史龙虎榜覆盖范围内。</p>}
          {data.trading_day === false && <p className="font-medium">当前日期不是交易日。</p>}
          {data.notes.map((n, i) => <p key={`${i}-${n}`}>{n}</p>)}
        </div>
      )}

      {data.covered && (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <StatCard label="上榜股票数" value={formatCount(data.counts.stocks)} sub="只" />
          <StatCard label="上榜事件数" value={formatCount(data.counts.events)} sub="条（同一股票可按多条原因上榜）" />
          <StatCard label="净买入股票数" value={formatCount(data.counts.net_buy_stocks)} sub="只" />
          <StatCard label="净卖出股票数" value={formatCount(data.counts.net_sell_stocks)} sub="只" />
          <StatCard label="主事件合计买入" value={formatMoney(data.counts.total_buy)} sub="亿元 / 万元自动换算" />
          <StatCard label="主事件合计卖出" value={formatMoney(data.counts.total_sell)} sub="亿元 / 万元自动换算" />
        </div>
      )}

      {!data.covered ? (
        <div className="glass p-4">
          <EmptyState
            icon={CalendarDays}
            title="该日期不在龙虎榜历史覆盖范围内"
            detail={data.notes[0] ?? "换一个已覆盖的交易日查看，或回到最新有数据的日期。"}
            action={data.latest_date && data.date !== data.latest_date ? (
              <button
                type="button"
                onClick={() => { if (data.latest_date) onDateChange?.(data.latest_date); }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs text-primary hover:bg-primary/15"
              >
                回到最新（{data.latest_date}）
              </button>
            ) : undefined}
          />
        </div>
      ) : data.stocks.length === 0 ? (
        <div className="glass p-4">
          <EmptyState
            icon={CalendarDays}
            title="这一天没有龙虎榜上榜股票"
            detail={data.trading_day === false ? "当天不是交易日，没有榜单。" : "该交易日暂无上榜记录；可切换其他交易日查看。"}
          />
        </div>
      ) : (
        <Section title="每日榜单" extra={<span>按龙虎榜净买额降序 · 共 {formatCount(data.stocks.length)} 只 · 点击行首箭头展开上榜明细</span>}>
          <div className="overflow-x-auto">
            <table className="data-table min-w-[1120px]">
              <thead>
                <tr>
                  <th scope="col" className="w-8"><span className="sr-only">展开明细</span></th>
                  <th scope="col">股票</th>
                  <th scope="col" className="text-right">涨跌幅</th>
                  <th scope="col" className="text-right">换手率</th>
                  <th scope="col" className="text-right">成交额</th>
                  <th scope="col" className="text-right">龙虎榜净买额</th>
                  <th scope="col" className="text-right">买入 / 卖出</th>
                  <th scope="col" className="text-right">次日</th>
                  <th scope="col" className="text-right">5日</th>
                  <th scope="col">上榜原因</th>
                  <th scope="col" className="text-right">机构净额</th>
                </tr>
              </thead>
              <tbody>
                {data.stocks.map((s, idx) => {
                  const open = Boolean(expanded[s.code]);
                  const instNet = s.institution?.inst_net_amount ?? null;
                  return (
                    <Fragment key={`${s.code}-${idx}`}>
                      <tr>
                        <td>
                          <button
                            type="button"
                            onClick={() => toggle(s.code)}
                            aria-expanded={open}
                            aria-label={`${open ? "收起" : "展开"} ${s.name || s.code} 上榜明细`}
                            title={open ? "收起上榜明细" : "展开上榜明细"}
                            className="rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <ChevronDown className={cn("h-4 w-4 transition-transform", !open && "-rotate-90")} aria-hidden="true" />
                          </button>
                        </td>
                        <td>
                          <button type="button" onClick={() => toggle(s.code)} className="text-left font-medium hover:text-primary">
                            {s.name || "—"}
                          </button>
                          <span className="block font-mono text-[11px] text-muted-foreground">
                            {s.code} · {s.market || "—"}{s.board_type ? ` · ${s.board_type}` : ""}
                          </span>
                          <span className="block text-[11px] text-muted-foreground">
                            收盘 {formatPrice(s.close)} · 流通市值 {formatMoney(s.float_market_cap)}
                          </span>
                        </td>
                        <td className={cn("text-right font-mono", pctColor(s.pct_chg))}>{formatPct(s.pct_chg)}</td>
                        <td className="text-right font-mono">{formatPlainPct(s.turnover_rate)}</td>
                        <td className="text-right font-mono">{formatMoney(s.amount)}</td>
                        <td className="text-right font-mono">
                          <span className={cn("font-medium", moneyColor(s.lhb_net_amount))}>{formatSignedMoney(s.lhb_net_amount)}</span>
                          <span className="block text-[10px] text-muted-foreground">净买占比 {formatPlainPct(s.net_ratio)}</span>
                        </td>
                        <td className="text-right font-mono text-xs">
                          <span className="block">买 {formatMoney(s.lhb_buy_amount)}</span>
                          <span className="block">卖 {formatMoney(s.lhb_sell_amount)}</span>
                        </td>
                        <td className={cn("text-right font-mono", pctColor(s.d1_chg))}>{formatPct(s.d1_chg)}</td>
                        <td className={cn("text-right font-mono", pctColor(s.d5_chg))}>{formatPct(s.d5_chg)}</td>
                        <td className="max-w-[18rem] text-xs">
                          <span>{primaryReasonOf(s)}</span>
                          {(s.reasons?.length ?? 0) > 1 && (
                            <span className="ml-1 whitespace-nowrap text-[10px] text-muted-foreground">共 {s.reasons.length} 条</span>
                          )}
                        </td>
                        <td className={cn("text-right font-mono", moneyColor(instNet))}>{formatSignedMoney(instNet)}</td>
                      </tr>
                      {open && (
                        <tr className="bg-muted/15">
                          <td colSpan={11} className="p-3">
                            <StockDetailPanel code={s.code} state={expanded[s.code]} onRetry={() => onRetryDetail?.(s.code)} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
      )}
    </div>
  );
}

/** 容器:URL 的 ?date= 是单一真相;默认不传日期由后端给最新有数据日并写回地址 */
export function DailyTab() {
  const [params, setParams] = useSearchParams();
  const rawDate = params.get("date");
  const dateParam = rawDate && ISO_DAY.test(rawDate) ? rawDate : undefined;
  const draft = useAiDraft();

  const [data, setData] = useState<LhbDailyResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, StockDetailState>>({});
  const seq = useRef(0);
  const detailCtl = useRef<Record<string, AbortController>>({});
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const dataRef = useRef<LhbDailyResult | null>(null);
  dataRef.current = data;
  const skipDateRef = useRef<string | null>(null);

  useEffect(() => {
    if (dateParam && skipDateRef.current === dateParam) {
      skipDateRef.current = null;
      return;
    }
    skipDateRef.current = null;
    const ctl = new AbortController();
    const my = ++seq.current;
    for (const c of Object.values(detailCtl.current)) c.abort();
    detailCtl.current = {};
    setExpanded({});
    setLoading(true);
    setError(null);
    setData(null);
    backend.lhbDaily({ ...(dateParam ? { date: dateParam } : {}) }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setData(res);
        setLoading(false);
        if (!dateParam && res.date) {
          skipDateRef.current = res.date;
          setParams((prev) => {
            const next = new URLSearchParams(prev);
            if (next.get("date") !== res.date) next.set("date", res.date!);
            return next;
          }, { replace: true });
        }
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted || my !== seq.current) return;
        setLoading(false);
        setError(errorText(e));
      });
    return () => ctl.abort();
  }, [dateParam, reloadNonce, setParams]);

  useEffect(() => () => {
    for (const c of Object.values(detailCtl.current)) c.abort();
    detailCtl.current = {};
  }, []);

  const loadDetail = (code: string, day: string) => {
    detailCtl.current[code]?.abort();
    const ctl = new AbortController();
    detailCtl.current[code] = ctl;
    setExpanded((prev) => ({ ...prev, [code]: { state: "loading" } }));
    backend.lhbStock({ date: day, code }, ctl.signal)
      .then((res) => {
        if (ctl.signal.aborted) return;
        setExpanded((prev) => (prev[code] ? { ...prev, [code]: { state: "done", data: res } } : prev));
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        setExpanded((prev) => (prev[code] ? { ...prev, [code]: { state: "failed", why: errorText(e) } } : prev));
      });
  };

  const toggle = (code: string) => {
    if (expandedRef.current[code]) {
      detailCtl.current[code]?.abort();
      delete detailCtl.current[code];
      setExpanded((prev) => {
        const next = { ...prev };
        delete next[code];
        return next;
      });
      return;
    }
    const day = dataRef.current?.date ?? dateParam;
    if (!day) {
      setExpanded((prev) => ({ ...prev, [code]: { state: "failed", why: "没有可用的交易日" } }));
      return;
    }
    loadDetail(code, day);
  };

  const changeDate = (next: string) => {
    if (!ISO_DAY.test(next)) return;
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set("date", next);
      return p;
    }, { replace: true });
  };

  // 登记当前页给右上角「问 Agent」:数据未就绪传 null;key 按日期变化
  useAiPage(data ? {
    key: `lhb:daily:${data.date ?? dateParam ?? "unknown"}`,
    title: "龙虎榜 · 每日榜单",
    context: dailyAiContext(data),
    suggestions: DAILY_AI_SUGGESTIONS,
  } : null);

  if (error) return <ErrorBlock title="龙虎榜每日榜单没取到" message={error} onRetry={() => setReloadNonce((n) => n + 1)} />;
  if (loading || !data) return <LoadingBlock label="龙虎榜每日榜单" />;
  return (
    <DailyView
      data={data}
      expanded={expanded}
      onToggle={toggle}
      onRetryDetail={(code) => {
        const day = dataRef.current?.date ?? dateParam;
        if (day) loadDetail(code, day);
      }}
      onDateChange={changeDate}
      onAiDraft={draft ? () => draft(dailyDraftPrompt(data.date)) : null}
    />
  );
}
