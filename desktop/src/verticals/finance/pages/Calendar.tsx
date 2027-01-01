import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, CalendarDays, RefreshCw, SearchX } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { StockLink } from "@/components/StockLink";
import { SegmentedToggle } from "@/components/ui/SegmentedToggle";
import { MonthCalendar } from "@/components/ui/MonthCalendar";
import { formatDayLabel, isoOf, monthGrid, partsOf } from "@/components/ui/CalendarPicker";
import { backend, ApiError } from "@/lib/backend";
import {
  GROUP_LABEL, KIND_META, aiVisibleEvents, beijingDay, countsByDate, dayLabel, eventTimeLabel,
  eventsByDateDesc, eventsOnDate, groupByDate, type CalendarEvent, type CalendarResult, type EventGroup,
} from "@/lib/calendar";
import { PERSONAL_TRADES_TO_AI } from "@/lib/brand";
import { storageGet, storageSet } from "@/lib/storage";
import { shortTime } from "@/lib/chatSources";
import type { VerdictResult } from "@/lib/verdicts";
import { VerdictPanel } from "@/components/ui/VerdictPanel";
import { useAiPage } from "../../../core/ai/pageContext";
import { cn } from "@/lib/utils";

const BTN = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50";
const GROUPS: EventGroup[] = ["company", "ledger", "macro"];
type Scope = "day" | "all";
const SCOPES: { key: Scope; label: string }[] = [{ key: "day", label: "选中日期" }, { key: "all", label: "全部事件" }];

/** 显示哪几类:默认三组全开(宏观和事件默认可见),用户关掉的记在本机偏好里 */
function readGroups(): Set<EventGroup> {
  const raw = storageGet("vr-calendar-groups");
  if (raw === null) return new Set(GROUPS);
  return new Set(raw.split(",").filter((g): g is EventGroup => (GROUPS as string[]).includes(g)));
}

function gridRange(year: number, month: number): { from: string; to: string } {
  const g = monthGrid(year, month);
  return { from: g[0]!, to: g[g.length - 1]! };
}

/** 今天(北京时间):有后端生成时间就用它,否则按 UTC+8 算,不拿浏览器本地时区猜 */
function initialToday(initialData?: CalendarResult | null): string {
  const fromServer = initialData?.generated_at ? beijingDay(initialData.generated_at) : "";
  return fromServer || beijingDay() || "1970-01-01";
}

export function EventRow({ e }: { e: CalendarEvent }) {
  const meta = KIND_META[e.kind];
  return <li className="flex flex-wrap items-start gap-x-3 gap-y-1 rounded-xl border border-border/50 p-3 sm:flex-nowrap">
    <span className="w-10 shrink-0 font-mono text-xs leading-5 tabular-nums text-muted-foreground">{eventTimeLabel(e)}</span>
    <span className={cn("w-fit shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] leading-4", meta.tone)}>{KIND_META[e.kind].label}</span>
    <div className="min-w-0 flex-1 basis-48">
      <p className="text-sm">
        {e.symbol && (
          <span className="mr-1.5 font-medium">
            <StockLink symbol={e.symbol} name={e.name || e.symbol}>{e.name || e.symbol}</StockLink>
            {e.name && <StockLink symbol={e.symbol} name={e.symbol} className="ml-1 font-mono text-xs text-muted-foreground">{e.symbol}</StockLink>}
          </span>
        )}
        {/* 宏观 / 事件里的 name 是国家(或地区);标题本身以它开头时不再重复 */}
        {!e.symbol && e.name && !e.title.startsWith(e.name) && <span className="mr-1.5 text-xs text-muted-foreground">{e.name}</span>}
        <span>{e.title}</span>
        {e.estimated && <span className="ml-1.5 rounded border border-warning/40 px-1 text-[10px] text-warning">预估</span>}
      </p>
      {e.detail.length > 0 && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{e.detail.join(" · ")}</p>}
    </div>
    <span className="shrink-0 text-[11px] leading-5 text-muted-foreground/70 sm:text-right">{e.source}{e.fetched_at && <span className="block">{shortTime(e.fetched_at)} 取</span>}</span>
  </li>;
}

const eventKey = (e: CalendarEvent, i: number) => `${e.date}-${e.kind}-${e.symbol ?? e.name}-${e.ref ?? ""}-${i}`;

export function Calendar({ initialData }: { initialData?: CalendarResult | null } = {}) {
  const [today0] = useState(() => initialToday(initialData));
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState(() => {
    const p = partsOf(today0) ?? { year: 1970, month: 1 };
    return { year: p.year, month: p.month };
  });
  const [range, setRange] = useState(() => {
    const p = partsOf(today0) ?? { year: 1970, month: 1 };
    return gridRange(p.year, p.month);
  });
  const [scope, setScope] = useState<Scope>("day");
  const [groups, setGroups] = useState<Set<EventGroup>>(readGroups);
  const [data, setData] = useState<CalendarResult | null>(initialData ?? null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const [verdicts, setVerdicts] = useState<VerdictResult | null>(null);
  const [vErr, setVErr] = useState("");
  const [vLoading, setVLoading] = useState(false);
  const vSeq = useRef(0);

  const today = data?.generated_at ? (beijingDay(data.generated_at) || today0) : today0;
  const selected = picked ?? today;

  // 后端的生成时间(北京时间)跨过月界且用户还没点日期时,跟着把月历翻过去
  useEffect(() => {
    if (picked) return;
    const p = partsOf(today);
    if (!p || (p.year === view.year && p.month === view.month)) return;
    setView({ year: p.year, month: p.month });
    setRange(gridRange(p.year, p.month));
  }, [today, picked, view.year, view.month]);

  const loadVerdicts = useCallback(async (refresh: boolean) => {
    const my = ++vSeq.current;
    setVLoading(true);
    try {
      const r = await backend.verdicts({ refresh });
      if (my === vSeq.current) { setVerdicts(r); setVErr(""); }
    } catch (e) {
      // 刷新失败保留上一次的判据，只把原因说出来
      if (my === vSeq.current) setVErr(e instanceof ApiError || e instanceof Error ? e.message : String(e));
    } finally {
      if (my === vSeq.current) setVLoading(false);
    }
  }, []);
  useEffect(() => { void loadVerdicts(false); }, [loadVerdicts]);

  const load = useCallback(async (refresh: boolean) => {
    const my = ++seq.current;
    setLoading(true);
    try {
      // 月历网格最多 42 天(含前后相邻月份),在后端 92 天上限内
      const r = await backend.calendar({ from: range.from, to: range.to, refresh });
      if (my === seq.current) { setData(r); setError(""); }
    } catch (e) {
      if (my === seq.current) setError(e instanceof ApiError || e instanceof Error ? e.message : String(e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [range.from, range.to]);
  useEffect(() => { void load(false); }, [load]);

  const toggleGroup = (g: EventGroup) => setGroups((prev) => {
    const next = new Set(prev);
    if (next.has(g)) next.delete(g); else next.add(g);
    storageSet("vr-calendar-groups", [...next].join(","));
    return next;
  });

  // 判过 / 改回待判后两边都重取:时间轴里的裁决点和过期卡片也要跟着变(走缓存,很快)
  const afterVerdict = useCallback(() => { void loadVerdicts(false); void load(false); }, [loadVerdicts, load]);
  // 到期没判的判据在下面的「到期的判据」里逐条标记,这里只留论点、待办和过了预约日的定期报告
  const overdueOther = useMemo(() => (data?.overdue ?? []).filter((e) => e.kind !== "criterion"), [data]);

  const shown = useMemo(() => (data?.events ?? []).filter((e) => groups.has(KIND_META[e.kind].group)), [data, groups]);
  const counts = useMemo(() => Object.fromEntries(GROUPS.map((g) => [g, (data?.events ?? []).filter((e) => KIND_META[e.kind].group === g).length])) as Record<EventGroup, number>, [data]);
  const dayCounts = useMemo(() => countsByDate(shown), [shown]);
  const selectedEvents = useMemo(() => eventsOnDate(shown, selected), [shown, selected]);
  const allByDate = useMemo(() => groupByDate(eventsByDateDesc(shown)), [shown]);

  const changeMonth = (year: number, month: number) => {
    setView({ year, month });
    setRange(gridRange(year, month));
    setPicked((cur) => {
      const s = cur ?? today;
      const p = partsOf(s);
      if (p && p.year === year && p.month === month) return cur;
      const tp = partsOf(today);
      if (tp && tp.year === year && tp.month === month) return today;
      return isoOf(year, month, 1);
    });
  };

  useAiPage({
    key: "calendar",
    title: "事件日历",
    context: data
      ? `事件日历 ${data.window.from} 到 ${data.window.to}(北京时间):\n`
        + [...(verdicts?.due ?? []).map((v) => `到期判据(${v.due},${v.type === "falsifier" ? "证伪条件" : "裁决点"}) ${v.name || ""}${v.symbol ? `(${v.symbol})` : ""}:${v.statement}\n  ${v.since} 以来公告:${v.facts.length ? `共 ${v.facts_total} 条,最近的:${v.facts.map((f) => `${f.date} ${f.title}`).join(";")}${v.facts_note ? `(${v.facts_note})` : ""}` : v.facts_note || "无"}`),
          ...aiVisibleEvents(data, overdueOther, PERSONAL_TRADES_TO_AI).map((e) => `已过期未处理 ${e.date} ${eventTimeLabel(e)} [${KIND_META[e.kind].label}] ${e.name || e.symbol || ""} ${e.title} ${e.detail.join(";")} [${e.source}]`),
          ...aiVisibleEvents(data, data.events, PERSONAL_TRADES_TO_AI).slice(0, 60).map((e) => `${e.date} ${eventTimeLabel(e)} [${KIND_META[e.kind].label}] ${e.name || ""}${e.symbol ? `(${e.symbol})` : ""} ${e.title} ${e.detail.join(";")} [${e.source}]`)].join("\n")
        + (data.gaps.length ? `\n没取到:${data.gaps.join(";")}` : "")
      : "事件日历:还没取到。",
    suggestions: ["未来两周我要回来看哪几件事", "对照公告,把到期判据的相关事实列给我"],
  });

  const noSymbols = data && data.symbols.length === 0;
  const dayLab = dayLabel(selected, today);
  return <div>
    <PageHeader title="事件日历"
      subtitle="只列来源给的日期，不打分、不给买卖建议；所有时间按北京时间"
      actions={<button type="button" onClick={() => { void load(true); void loadVerdicts(true); }} disabled={loading || vLoading} className={BTN}><RefreshCw className={cn("h-3.5 w-3.5", (loading || vLoading) && "animate-spin")} />{loading || vLoading ? "取数中…" : "重新取数"}</button>} />

    <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">显示:</span>
      {GROUPS.map((g) => <button key={g} type="button" aria-pressed={groups.has(g)} onClick={() => toggleGroup(g)}
        className={cn("rounded-full border px-3 py-1", groups.has(g) ? "border-primary/50 bg-primary/10 text-primary" : "border-border/60 text-muted-foreground hover:text-foreground")}>
        {GROUP_LABEL[g]}{data ? ` ${counts[g]}` : ""}
      </button>)}
      {data && <span className="ml-auto text-muted-foreground/80">{data.window.from} 至 {data.window.to}（北京时间）· 自选和持仓共 {data.symbols.length} 只</span>}
    </div>

    {error && <p role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive">{error}</p>}
    {!data && !error && <p role="status" className="text-sm text-muted-foreground">正在取数…</p>}

    {data && <div className="space-y-5">
      {noSymbols && <GlassCard><p className="text-sm text-muted-foreground">自选和持仓都是空的，只显示台账里的日子{groups.has("macro") ? "和宏观日历" : ""}。可以先到 <Link to="/watchlist" className="text-primary hover:underline">自选</Link> 添加。</p></GlassCard>}

      <GlassCard>
        <div className="mb-3 flex flex-wrap items-baseline gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><CalendarDays className="h-4 w-4 text-primary" />月度</h2>
          <span className="text-[11px] text-muted-foreground">点日期看当天事件；圆点和数字是当天事件条数（北京时间）</span>
        </div>
        <div className="overflow-x-auto">
          <MonthCalendar className="min-w-[300px]" year={view.year} month={view.month} selected={selected} today={today}
            counts={dayCounts} onSelect={setPicked} onMonthChange={changeMonth} ariaLabel="事件日历月历" />
        </div>
      </GlassCard>

      <GlassCard>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><CalendarDays className="h-4 w-4 text-primary" />时间轴</h2>
          <SegmentedToggle label="看哪段事件" value={scope} options={SCOPES} onChange={setScope} />
          {loading && <span role="status" className="text-[11px] text-muted-foreground">正在取这一月的日历…</span>}
        </div>

        {scope === "day" ? (
          <div>
            <p className="mb-2 flex flex-wrap items-baseline gap-2">
              <span className="text-sm font-medium">{formatDayLabel(selected)}</span>
              <span className={cn("text-xs", dayLab.rel === "今天" || dayLab.rel === "明天" ? "text-primary" : "text-muted-foreground")}>{dayLab.rel}</span>
              <span className="text-[11px] text-muted-foreground">北京时间，时间倒序</span>
            </p>
            {selectedEvents.length === 0
              ? <p className="py-6 text-center text-sm text-muted-foreground">{groups.size === 0 ? "上面一类都没选。" : "这一天没有已知事件"}</p>
              : <ul className="space-y-2">{selectedEvents.map((e, i) => <EventRow key={eventKey(e, i)} e={e} />)}</ul>}
          </div>
        ) : allByDate.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">{groups.size === 0 ? "上面一类都没选。" : "当前加载范围里，选中的几类没有查到事件。"}</p>
        ) : (
          <ol className="space-y-5">{allByDate.map((d) => {
            const lab = dayLabel(d.date, today);
            return <li key={d.date}>
              <p className="mb-2 flex flex-wrap items-baseline gap-2 text-sm">
                <span className="font-medium">{lab.main}</span>
                <span className={cn("text-xs", lab.rel === "今天" || lab.rel === "明天" ? "text-primary" : "text-muted-foreground")}>{lab.rel}</span>
                <span className="font-mono text-[11px] text-muted-foreground/70">{d.date}</span>
              </p>
              <ul className="space-y-2">{d.items.map((e, i) => <EventRow key={eventKey(e, i)} e={e} />)}</ul>
            </li>;
          })}</ol>
        )}
      </GlassCard>

      {overdueOther.length > 0 && <GlassCard className="border-warning/40">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold"><AlertTriangle className="h-4 w-4 text-warning" />已经过了日子、还没处理({overdueOther.length})</h2>
        <ul className="space-y-2">{overdueOther.map((e, i) => <li key={`${e.ref ?? e.symbol}-${i}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
          <span className="font-mono text-xs text-warning">{e.date}</span>
          <span className="w-full sm:w-auto sm:flex-1"><EventInline e={e} /></span>
        </li>)}</ul>
        <p className="mt-3 text-[11px] text-muted-foreground">过了预约日的定期报告以公司公告为准。</p>
      </GlassCard>}

      <VerdictPanel data={verdicts} error={vErr} onChanged={afterVerdict} onRetry={() => void loadVerdicts(true)} busy={vLoading} />

      {data.gaps.length > 0 && <GlassCard>
        <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><SearchX className="h-4 w-4 text-muted-foreground" />没查到的({data.gaps.length})</h2>
        <p className="mb-2 text-[11px] text-muted-foreground">这些来源这次没取到或没有来源，不代表真的没有事件。</p>
        <ul className="space-y-1 text-xs text-muted-foreground">{data.gaps.map((g) => <li key={g}>{g}</li>)}</ul>
      </GlassCard>}
    </div>}
  </div>;
}

function EventInline({ e }: { e: CalendarEvent }) {
  return <>
    <span className="mr-1.5 font-mono text-[11px] text-muted-foreground">{eventTimeLabel(e)}</span>
    <span className={cn("mr-1.5 rounded border px-1 text-[10px]", KIND_META[e.kind].tone)}>{KIND_META[e.kind].label}</span>
    {e.symbol && <StockLink symbol={e.symbol} name={e.name || e.symbol} className="mr-1 font-medium">{e.name || e.symbol}</StockLink>}
    <span>{e.title}</span>
    {e.detail[0] && <span className="ml-1.5 text-xs text-muted-foreground">{e.detail.join(" · ")}</span>}
    {e.fetched_at && <span className="ml-1.5 text-[11px] text-muted-foreground/70">{e.source} · {shortTime(e.fetched_at)} 取</span>}
  </>;
}
