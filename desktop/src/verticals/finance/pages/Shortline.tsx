import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { CalendarRange, ClipboardCheck, Flame, History, NotebookPen, RefreshCw, RotateCcw, Shuffle, Sigma, Sparkles } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { CalendarPicker } from "@/components/ui/CalendarPicker";
import { PageTabs, type PageTab } from "@/components/ui/PageTabs";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { cn } from "@/lib/utils";
import { LOADING, PANEL_QUERY, badDayReason, loadBlocks, loadEmotion, type BlockQuery, type DayHead, type Panel, type TodayPanelId } from "@/shortline/api";
import { TodayTab, type TodayPanels } from "@/shortline/TodayTab";
import { WeeklyTab } from "@/shortline/WeeklyTab";
import { HistoryTab } from "@/shortline/HistoryTab";
import { ReviewTab } from "@/shortline/ReviewTab";
import { WeeklyReviewTab } from "@/shortline/WeeklyReviewTab";
import { VerifyTab } from "@/shortline/VerifyTab";
import { SamplesTab } from "@/shortline/SamplesTab";
import { StructureTab } from "@/shortline/StructureTab";
import type { EmotionResult } from "@/shortline/types";

type Tab = "today" | "review" | "weekreview" | "weekly" | "history" | "verify" | "samples" | "structure";
const TABS: PageTab<Tab>[] = [
  { key: "today", label: "今日情绪", icon: Flame },
  { key: "review", label: "AI 复盘", icon: Sparkles },
  { key: "weekreview", label: "AI 周报", icon: NotebookPen },
  { key: "weekly", label: "近 5 天", icon: CalendarRange },
  { key: "history", label: "情绪历史", icon: History },
  { key: "verify", label: "明日验证", icon: ClipboardCheck },
  { key: "samples", label: "涨停样本", icon: Sigma },
  { key: "structure", label: "结构变化", icon: Shuffle },
];
const isTab = (v: string | undefined): v is Tab => TABS.some((t) => t.key === v);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** 选的日子不能复盘:整页一句话说清,不在每一块里各报一遍 */
function BadDay({ why, onReset }: { why: string; onReset: (() => void) | null }) {
  return (
    <div className="glass p-6 text-sm">
      <p role="status" className="font-medium">{why},这一天没有可复盘的盘面。</p>
      <p className="mt-1 text-muted-foreground">换一个交易日再看{onReset && <>,或 <button type="button" onClick={onReset} className="text-primary underline-offset-2 hover:underline">回到默认的复盘日</button></>}。</p>
    </div>
  );
}

const ALL_LOADING: TodayPanels = { emotion: LOADING, facts: LOADING, themes: LOADING, firstboard: LOADING, cycle: LOADING, ladder: LOADING };

/** 刷新按钮是否禁用:只受表头请求或当前分页自己的请求阻塞;今日情绪各块仍在加载不算 */
export function refreshBlocked(headBusy: boolean, tab: string, tabBusy: boolean): boolean {
  return headBusy || (tab === "today" ? false : tabBusy);
}

/**
 * 情绪复盘:短线情绪的温度、钱亏在哪、钱在哪些题材。
 * 看哪一天由地址里的 `?date=` 说了算;不给就用后端算的业务日(盘中看上一个交易日,收盘后看当天)。
 * 🔴 屏上的日期一律用后端回来的那天,不用浏览器本地"今天"。
 */
export function Shortline() {
  const { tab: rawTab } = useParams();
  const tab: Tab = isTab(rawTab) ? rawTab : "today";
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const picked = params.get("date");
  const date = picked && ISO_DAY.test(picked) ? picked : undefined;

  const [head, setHead] = useState<DayHead | null>(null);
  const [defaultDay, setDefaultDay] = useState<string | null>(null);
  const [panels, setPanels] = useState<TodayPanels>(ALL_LOADING);
  const [headBusy, setHeadBusy] = useState(false);
  const [headRefreshErr, setHeadRefreshErr] = useState<string | null>(null);
  // 今日情绪的四组块各自完成各自更新;刷新按钮只受表头 / 当前分页请求阻塞,不再被最慢的一块拖住
  const [pendingBlocks, setPendingBlocks] = useState(0);
  const [tabBusy, setTabBusy] = useState(false);
  // 今日情绪单块重试:只重取失败的那块,已加载的卡片保持原样;换日期 / 整页刷新时作废
  const [retrying, setRetrying] = useState<Partial<Record<TodayPanelId, boolean>>>({});
  const retryCtl = useRef<Partial<Record<TodayPanelId, AbortController>>>({});
  const retrySeq = useRef<Partial<Record<TodayPanelId, number>>>({});
  const loadGen = useRef(0);
  // 其余分页的「刷新」:只让当前分页带 refresh=1 重取
  const [refreshNonce, setRefreshNonce] = useState(0);
  // 换日期 / 刷新时旧请求可能晚回来:只认最后一次
  const headSeq = useRef(0);
  const blockSeq = useRef(0);
  // 今日情绪的其余几块只在打开「今日情绪」时取,且同一次表头只取一次
  const blocksFor = useRef<DayHead | null>(null);
  const refreshBlocks = useRef(false);
  const headRef = useRef<DayHead | null>(null);
  headRef.current = head;

  const loadHead = useCallback(async (refresh: boolean) => {
    const my = ++headSeq.current;
    ++blockSeq.current;
    ++loadGen.current;
    for (const c of Object.values(retryCtl.current)) c?.abort();
    retryCtl.current = {};
    retrySeq.current = {};
    setRetrying({});
    // 手动刷新且这一屏已经加载过:保留每张卡片，等各自的新结果回来再替换；只有首次 / 换日期才清空
    const preserve = refresh && headRef.current !== null;
    blocksFor.current = null;
    setHeadBusy(true);
    setPendingBlocks(0);
    setHeadRefreshErr(null);
    if (!preserve) setPanels(ALL_LOADING);
    const r = await loadEmotion({ date, refresh });
    if (my !== headSeq.current) return;
    if (r.defaultDay) setDefaultDay(r.defaultDay);
    // 已有旧表头时刷新失败:保留旧业务日和旧卡片，只把这次失败说出来；不把整页清空成「没取到」
    if (preserve && r.head.contextError) {
      setHeadRefreshErr(r.head.contextError);
      blocksFor.current = headRef.current;
      refreshBlocks.current = false;
      setHeadBusy(false);
      return;
    }
    const nextEmotion = r.emotion as Panel<EmotionResult>;
    setPanels((p) => {
      const oldEmotion = p.emotion;
      if (preserve && oldEmotion.state === "done" && oldEmotion.result && nextEmotion.state === "done" && !nextEmotion.result) {
        return { ...p, emotion: { ...oldEmotion, stale: true, stale_reason: `这次刷新没取到(${nextEmotion.why || "原因不明"}),显示上次数据` } };
      }
      return { ...p, emotion: nextEmotion };
    });
    setHead(r.head);
    setHeadBusy(false);
  }, [date]);

  useEffect(() => { void loadHead(false); }, [loadHead]);
  useEffect(() => () => {
    ++loadGen.current;
    for (const c of Object.values(retryCtl.current)) c?.abort();
    retryCtl.current = {};
  }, []);

  const day = head?.day ?? null;
  // 这天不能复盘(不是交易日 / 还没到)或没拿到复盘日:整页一句话,其余分页也不去取
  const bad = headBusy ? null : badDayReason(panels.emotion);
  const noDay = head && !headBusy && !bad && !day ? head.contextError ?? "没拿到复盘日" : null;
  const blocked = bad ?? noDay;

  useEffect(() => {
    if (tab !== "today" || !head || headBusy || blocksFor.current === head) return;
    blocksFor.current = head;
    const refresh = refreshBlocks.current;
    refreshBlocks.current = false;
    if (blocked || !day) {
      const none = { state: "done", status: "missing", result: null, why: blocked ?? "没拿到复盘日", settled: null, cached: false, fetched_at: null } as const;
      setPanels((p) => ({ ...p, facts: none, themes: none, firstboard: none, cycle: none, ladder: none }));
      setPendingBlocks(0);
      return;
    }
    const my = ++blockSeq.current;
    let remaining = 4;
    setPendingBlocks(remaining);
    const put = (got: Record<string, Panel<unknown>>) => {
      if (my !== blockSeq.current) return;
      setPanels((p) => {
        const next = { ...p, ...got } as TodayPanels;
        // 手动刷新时某块失败:保留上一次成功的同一张卡片并标成旧数据，别让一次刷新抖掉已经看到的内容
        if (refresh) {
          const nextRecord = next as unknown as Record<string, Panel<unknown>>;
          for (const id of Object.keys(got) as (keyof TodayPanels)[]) {
            const old = p[id];
            const fresh = got[id] as Panel<unknown>;
            if (old.state === "done" && old.result && fresh.state === "done" && !fresh.result) {
              nextRecord[id] = {
                ...old,
                stale: true,
                stale_reason: `这次刷新没取到(${fresh.why || "原因不明"}),显示上次数据`,
              };
            }
          }
        }
        return next;
      });
    };
    const settle = () => {
      remaining = Math.max(0, remaining - 1);
      if (my === blockSeq.current) setPendingBlocks(remaining);
    };
    const run = (q: BlockQuery, ids: string[]) =>
      loadBlocks(q, ids, day, refresh).then(put).finally(settle);
    void Promise.all([
      run("shortline_facts", ["facts"]),
      run("shortline_themes", ["themes", "firstboard"]),
      run("shortline_cycle", ["cycle"]),
      run("shortline_ladder", ["ladder"]),
    ]);
  }, [tab, head, headBusy, blocked, day]);

  // 刷新按钮只被表头请求(或当前分页自己的请求)阻塞;今日情绪各块完成由各自面板更新
  const retryPanel = useCallback(async (id: TodayPanelId) => {
    if (!day || headBusy || retryCtl.current[id]) return;
    const gen = loadGen.current;
    const my = (retrySeq.current[id] = (retrySeq.current[id] ?? 0) + 1);
    const ctl = new AbortController();
    retryCtl.current[id] = ctl;
    setRetrying((r) => ({ ...r, [id]: true }));
    try {
      if (id === "emotion") {
        const r = await loadEmotion({ date: day, refresh: true, signal: ctl.signal });
        if (gen !== loadGen.current || my !== retrySeq.current[id] || ctl.signal.aborted) return;
        setPanels((p) => ({ ...p, emotion: r.emotion as Panel<EmotionResult> }));
      } else {
        const got = await loadBlocks(PANEL_QUERY[id], [id], day, true, ctl.signal);
        if (gen !== loadGen.current || my !== retrySeq.current[id] || ctl.signal.aborted) return;
        setPanels((p) => ({ ...p, ...got } as TodayPanels));
      }
    } finally {
      if (gen === loadGen.current && my === retrySeq.current[id]) {
        if (retryCtl.current[id] === ctl) delete retryCtl.current[id];
        setRetrying((r) => ({ ...r, [id]: false }));
      }
    }
  }, [day, headBusy]);

  // 刷新按钮只被表头请求(或当前分页自己的请求)阻塞;今日情绪各块完成由各自面板更新
  const busy = refreshBlocked(headBusy, tab, tabBusy);
  const contentBusy = headBusy || (tab === "today" ? pendingBlocks > 0 : tabBusy);
  const refresh = () => {
    if (tab === "today") { refreshBlocks.current = true; void loadHead(true); }
    else setRefreshNonce((n) => n + 1);
  };

  const setDate = (d: string | null) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (d) next.set("date", d); else next.delete("date");
    return next;
  });
  const pickTab = (t: Tab) => navigate({ pathname: t === "today" ? "/shortline" : `/shortline/${t}`, search: params.toString() ? `?${params}` : "" });

  const ctx = head?.context;
  const viewProps = day && !headBusy ? { day, refreshNonce, onBusy: setTabBusy } : null;

  return (
    <div>
      <PageHeader
        title="情绪复盘"
        subtitle={day ?? undefined}
        actions={
          <>
            <CalendarPicker
              ariaLabel="复盘日"
              title="选择复盘日(回到默认会按盘中/盘后自动看最近完整交易日)"
              value={date ?? null}
              marked={defaultDay}
              max={defaultDay}
              onChange={(d) => setDate(d)}
              placeholder={day ?? "选择复盘日"}
            />
            {date && (
              <button type="button" onClick={() => setDate(null)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                title="回到默认的复盘日(盘中看上一个交易日,收盘后看当天)">
                <RotateCcw className="h-3.5 w-3.5" /> 回到默认
              </button>
            )}
            <button type="button" onClick={refresh} disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
              title="不用缓存,重新取当前分页">
              <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} /> 刷新
            </button>
          </>
        }
      />

      {headRefreshErr && (
        <p role="status" className="mb-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
          这次刷新没成功：{headRefreshErr}（下面是上一次取到的内容）
        </p>
      )}
      {head?.contextError && (
        <p className="mb-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          没拿到交易日历:{head.contextError}。{date ? "按你选的日期去取。" : "选一个日期再看。"}
        </p>
      )}
      {!date && ctx?.review_reason && (
        <p className="mb-3 text-[12px] text-muted-foreground">默认复盘日 <b className="text-foreground">{ctx.review_date}</b>（{ctx.review_reason}）</p>
      )}

      <PageTabs label="情绪复盘的分页" value={tab} onChange={pickTab} options={TABS} />

      <div aria-busy={contentBusy}>
        {bad ? <BadDay why={bad} onReset={date ? () => setDate(null) : null} />
          : noDay ? <p role="status" className="glass p-6 text-sm text-muted-foreground">没拿到复盘日({noDay}),先不取数。选一个日期再看,或点右上角刷新重试。</p>
          : tab === "today" ? <TodayTab day={day} panels={panels} onRetry={(id) => void retryPanel(id)} retrying={retrying} />
          : !viewProps ? <p role="status" className="glass p-6 text-sm text-muted-foreground">正在确定复盘日…</p>
          : tab === "review" ? <ReviewTab key={day} {...viewProps} />
          : tab === "weekreview" ? <WeeklyReviewTab key={day} {...viewProps} />
          : tab === "weekly" ? <WeeklyTab key={day} {...viewProps} />
          : tab === "history" ? <HistoryTab key={day} {...viewProps} />
          : tab === "verify" ? <VerifyTab key={day} {...viewProps} />
          : tab === "samples" ? <SamplesTab key={day} {...viewProps} />
          : <StructureTab key={day} {...viewProps} />}
      </div>

      <Disclaimer />
    </div>
  );
}
