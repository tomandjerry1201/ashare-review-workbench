/**
 * 个股复盘 · 分时联动 AI 面板。
 * 用该池当日全部个股的 1 分钟收益计算同步相关性、领先滞后、同步拉升/跳水、跷跷板，
 * 再交给 AI 解读（相关只说明同步性，不代表因果，不构成投资建议）。
 * 纯展示 LinkageView 便于测试；容器 LinkagePanel 负责取数、3 秒轮询、启动 / 停止与清理。
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, Loader2, Sparkles, Square } from "lucide-react";
import { GlassCard } from "@/components/ui/GlassCard";
import { EmptyState, LoadingState, RetryButton } from "@/components/ui/Feedback";
import { backend } from "@/lib/backend";
import { hasLlm } from "@/lib/llm";
import { cleanReason } from "@/shortline/api";
import { clock, POLL_MS, StageCard, unsavedNote } from "@/shortline/ReviewTab";
import type { ViewState } from "@/shortline/useView";
import type { ReviewRun, ReviewStage } from "@/shortline/viewTypes";
import { cn } from "@/lib/utils";
import { fmtText } from "./format";
import { POOL_LABEL } from "./StockTable";
import type { LinkagePool, LinkageRun, LinkageStage, PoolKey, SavedLinkage, StockLinkageResult } from "./types";

/**
 * 分时联动的段落 / 运行和情绪复盘 ReviewStage / ReviewRun 同形，
 * 转一下 id 类型就能直接复用 ReviewTab 的 StageCard（引用角标、数字核对、查看依据都自带）。
 */
export function asReviewStage(s: LinkageStage): ReviewStage {
  return {
    id: s.id as ReviewStage["id"],
    label: s.label || s.id,
    desc: s.desc || "",
    status: s.status,
    text: s.text ?? "",
    ...(s.error ? { error: s.error } : {}),
    evidence_count: s.evidence_count ?? 0,
    ...(s.audit ? { audit: s.audit } : {}),
    ...(s.cited ? { cited: s.cited } : {}),
    ...(s.unknown_cites ? { unknown_cites: s.unknown_cites } : {}),
  };
}

export function asReviewRun(r: LinkageRun): ReviewRun {
  return {
    id: r.id,
    date: r.date,
    settled: r.settled ?? null,
    ai: r.ai,
    started_at: r.started_at,
    finished_at: r.finished_at,
    stages: (r.stages ?? []).map(asReviewStage),
    gaps: r.gaps ?? [],
    conditions: [],
    conditions_note: r.conditions_note ?? "",
    done: r.done,
    outcome: r.outcome,
    saved_id: r.saved_id,
    save_error: r.save_error,
  };
}

const versionTime = (v: SavedLinkage): number => {
  const t = Date.parse(v.finished_at || v.created_at || v.started_at || "");
  return Number.isFinite(t) ? t : 0;
};

/** 新的在前 */
export function sortedVersions(data: StockLinkageResult): SavedLinkage[] {
  return [...(data.versions ?? [])].sort((a, b) => versionTime(b) - versionTime(a));
}

/** 给页面 AI 上下文的一行摘要（不塞全文） */
export function linkageSummary(data: StockLinkageResult | null, pick: string | null = null): string | null {
  if (!data) return null;
  const runs = data.runs ?? [];
  const running = runs.find((r) => !r.done) ?? null;
  if (running) {
    const stages = running.stages ?? [];
    const done = stages.filter((s) => s.status !== "pending" && s.status !== "running").length;
    return `${data.date} ${POOL_LABEL[data.pool]}池分时联动正在写（${done}/${stages.length} 段，${clock(running.started_at)} 开始）。`;
  }
  const versions = sortedVersions(data);
  if (!versions.length) return `${data.date} ${POOL_LABEL[data.pool]}池还没有做过分时联动分析。`;
  const shown = versions.find((v) => v.id === pick) ?? versions[0]!;
  const sections = shown.sections ?? [];
  const summary = sections.find((s) => s.id === "summary") ?? sections.find((s) => s.status === "done");
  const text = summary?.text ? summary.text.replace(/\s+/g, " ").slice(0, 300) : "";
  const which = versions.length > 1 ? `（共 ${versions.length} 版，${shown.id === versions[0]!.id ? "最新" : "用户选的较早版本"}）` : "";
  return `${data.date} ${POOL_LABEL[data.pool]}池分时联动（${clock(shown.finished_at || shown.created_at)} 写完${which}）${text ? `：${text}` : ""}`;
}

export interface LinkageViewProps {
  date: string;
  pool: LinkagePool;
  data: StockLinkageResult;
  onStart?: () => void;
  onStop?: (id: string) => void;
  onRetry?: () => void;
  pick?: string | null;
  onPick?: (id: string | null) => void;
  needConfig?: boolean;
  busy?: boolean;
  error?: string | null;
}

/** 纯展示：标题、说明、按钮、正在写的阶段、已保存版本、缺口与方法说明 */
export function LinkageView({
  date, pool, data, onStart, onStop, onRetry, pick, onPick, needConfig, busy, error,
}: LinkageViewProps) {
  const [ownPick, setOwnPick] = useState<string | null>(null);
  const chosen = pick !== undefined ? pick : ownPick;
  const setChosen = onPick ?? setOwnPick;

  const runs = data.runs ?? [];
  const running = runs.find((r) => !r.done) ?? null;
  const versions = sortedVersions(data);
  const shown = versions.length ? (versions.find((v) => v.id === chosen) ?? versions[0]!) : null;
  const lastUnsaved = runs.filter((r) => r.done).map((r) => unsavedNote(asReviewRun(r))).find((x) => x !== null) ?? null;
  const defs: Map<string, { label: string; desc: string }> = new Map((data.sections ?? []).map((s) => [s.id, s]));
  const stageWithDef = (s: LinkageStage): ReviewStage => {
    const base = asReviewStage(s);
    const def = defs.get(s.id);
    return { ...base, label: base.label || def?.label || s.id, desc: base.desc || def?.desc || "" };
  };
  const stagesOfRun = (r: LinkageRun): LinkageStage[] => r.stages ?? [];
  const doneStages = running ? stagesOfRun(running).filter((s) => s.status !== "pending" && s.status !== "running").length : 0;
  const runningStages = running ? stagesOfRun(running) : [];

  return (
    <div className="space-y-3">
      <GlassCard>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <h3 className="font-semibold">分时联动 · AI 分析</h3>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{POOL_LABEL[pool]}池</span>
          <span className="text-xs text-muted-foreground">{date}</span>
        </div>
        <p className="text-[12px] leading-relaxed text-muted-foreground">
          用该池当日全部个股的 1 分钟收益计算同步相关性、领先滞后、同步拉升 / 跳水、跷跷板（负相关 + 反向异动），再交给 AI 解读；相关只说明同步性，不代表因果，不构成投资建议。
        </p>
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground/70">
          该池共 {data.meta?.pool_total ?? 0} 只 · 本地分钟数据覆盖至 {fmtText(data.meta?.local_minute_max_date)}
          {data.meta?.minute_source_note ? ` · ${data.meta.minute_source_note}` : ""}
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {running ? (
            <>
              <span role="status" className="inline-flex items-center gap-1.5 text-[13px] text-primary">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在写 {doneStages}/{runningStages.length} 段
              </span>
              <button type="button" onClick={() => onStop?.(running.id)} disabled={busy}
                className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-[12px] hover:bg-muted disabled:opacity-40">
                <Square className="h-3 w-3" /> 停止
              </button>
            </>
          ) : (
            <button type="button" onClick={() => onStart?.()} disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[13px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-40">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {busy ? "正在启动…" : versions.length ? "再分析一版" : "让 AI 分析分时联动"}
            </button>
          )}
          {busy && !running && <span role="status" className="text-[12px] text-muted-foreground">正在准备分钟数据并启动分析（可能需要几十秒）…</span>}
        </div>

        {needConfig && (
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm text-muted-foreground">
            <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
            还没有接入 AI。<Link to="/settings" className="text-primary">先到设置</Link>,之后一键分析分时联动。
          </div>
        )}
        {error && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <p role="alert" className="text-[12px] text-destructive">{error}</p>
            {onRetry && <RetryButton onClick={onRetry} />}
          </div>
        )}
        {!running && lastUnsaved && <p role="status" className="mt-2 text-[12px] text-warning">{lastUnsaved}</p>}
      </GlassCard>

      {running ? (
        <>
          <p className="text-[11px] text-muted-foreground">{running.ai} 写 · {clock(running.started_at)} 开始</p>
          <div className="grid gap-3 md:grid-cols-2">
            {runningStages.map((s) => <StageCard key={s.id} s={stageWithDef(s)} />)}
          </div>
          {running.gaps && running.gaps.length > 0 && (
            <div className="space-y-1 text-[11px] leading-relaxed">
              {running.gaps.map((g) => <p key={g} role="status" className="text-warning">⚠️ {g}</p>)}
            </div>
          )}
        </>
      ) : shown ? (
        <>
          {versions.length > 1 && (
            <div role="group" aria-label="分时联动版本" className="flex flex-wrap items-center gap-1 text-xs">
              <span className="text-muted-foreground">这一天写过 {versions.length} 版:</span>
              {versions.map((v, i) => (
                <button key={v.id} type="button" aria-pressed={v.id === shown.id} onClick={() => setChosen(v.id)}
                  className={cn("rounded-md border border-border/60 px-2 py-0.5 tabular-nums",
                    v.id === shown.id ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:text-foreground")}>
                  {clock(v.finished_at || v.created_at)}{i === 0 ? "(最新)" : ""}
                </button>
              ))}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            {[shown.ai && `${shown.ai} 写`, clock(shown.finished_at || shown.created_at) && `${clock(shown.finished_at || shown.created_at)} 写完`].filter(Boolean).join(" · ")}
          </p>
          {shown.settled === false && (
            <p role="status" className="text-[12px] text-warning">写的时候 {shown.date} 还没收盘，里面的数字后来可能变了。</p>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            {(shown.sections ?? []).map((s) => <StageCard key={s.id} s={stageWithDef(s)} wide={s.id === "summary"} />)}
          </div>
          {(shown.gaps ?? []).length > 0 && (
            <div className="space-y-1 text-[11px] leading-relaxed">
              {(shown.gaps ?? []).map((g) => <p key={g} role="status" className="text-warning">⚠️ {g}</p>)}
            </div>
          )}
        </>
      ) : (
        <p className="glass p-6 text-sm text-muted-foreground">这一天还没有做过分时联动分析</p>
      )}

      {data.method_note && (
        <p className="text-[11px] leading-relaxed text-muted-foreground/70">方法说明：{data.method_note}</p>
      )}
      {data.generated_at && (
        <p className="text-[11px] text-muted-foreground/60">生成于 {clock(data.generated_at)}</p>
      )}
    </div>
  );
}

function LinkagePanelInner({ date, pool, onSummary, onResolvedDate, refreshNonce = 0 }: {
  /** null = 交给后端解析默认复盘日，解析结果通过 onResolvedDate 回传 */
  date: string | null;
  pool: LinkagePool;
  onSummary?: (summary: string | null) => void;
  onResolvedDate?: (date: string) => void;
  refreshNonce?: number;
}) {
  const [st, setSt] = useState<ViewState<StockLinkageResult>>({ state: "loading" });
  const [reloads, setReloads] = useState(0);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [needConfig, setNeedConfig] = useState(false);
  const dataRef = useRef<StockLinkageResult | null>(null);
  const lastKeyRef = useRef("");
  const startCtl = useRef<AbortController | null>(null);
  const resolvedCb = useRef(onResolvedDate);
  resolvedCb.current = onResolvedDate;

  useEffect(() => {
    const key = `${date ?? "default"}:${pool}`;
    const same = lastKeyRef.current === key;
    lastKeyRef.current = key;
    if (!same) {
      dataRef.current = null;
      setSt({ state: "loading" });
      setPick(null);
      setErr(null);
      setNeedConfig(false);
    }
    const ctl = new AbortController();
    // 默认日由后端解析过一次后，后面的轮询 / 刷新都用已解析到的日期，避免跨 15:05 时默认日变掉
    const reqDate = date ?? dataRef.current?.date ?? null;
    backend.stockReviewLinkage(reqDate ? { date: reqDate, pool } : { pool }, ctl.signal)
      .then((data) => {
        if (ctl.signal.aborted) return;
        dataRef.current = data;
        setSt({ state: "done", data });
        if (!date) resolvedCb.current?.(data.date);
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        const why = cleanReason(e instanceof Error ? e.message : String(e));
        if (dataRef.current) setSt({ state: "done", data: dataRef.current, stale: why });
        else setSt({ state: "failed", why });
      });
    return () => ctl.abort();
  }, [date, pool, reloads, refreshNonce]);

  const data = st.state === "done" ? st.data : null;
  const running = data ? (data.runs ?? []).find((r) => !r.done) ?? null : null;

  // 正在写:每 3 秒查一次进度（切走 / 换日期 / 换池 / 写完自动停止）
  useEffect(() => {
    if (!running) return;
    const t = setTimeout(() => setReloads((n) => n + 1), POLL_MS);
    return () => clearTimeout(t);
    // 每次 st 变化（轮询结果回来）重新排下一次；running 从有到无就不再排
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, st]);

  useEffect(() => () => { startCtl.current?.abort(); }, []);

  useEffect(() => {
    onSummary?.(linkageSummary(data, pick));
    return () => onSummary?.(null);
  }, [data, pick, onSummary]);

  const start = async () => {
    if (!hasLlm()) { setNeedConfig(true); return; }
    setNeedConfig(false);
    setBusy(true);
    setErr(null);
    startCtl.current?.abort();
    const ctl = new AbortController();
    startCtl.current = ctl;
    const runDate = dataRef.current?.date ?? date;
    if (!runDate) {
      startCtl.current = null;
      setBusy(false);
      return;
    }
    try {
      await backend.stockReviewLinkageStart(runDate, pool, ctl.signal);
      if (ctl.signal.aborted) return;
      setPick(null);
      setReloads((n) => n + 1);
    } catch (e) {
      if (ctl.signal.aborted) return;
      setErr(cleanReason(e instanceof Error ? e.message : String(e)));
    } finally {
      if (startCtl.current === ctl) {
        startCtl.current = null;
        setBusy(false);
      }
    }
  };

  const stop = async (id: string) => {
    setBusy(true);
    setErr(null);
    try {
      await backend.stockReviewLinkageCancel(id);
      setReloads((n) => n + 1);
    } catch (e) {
      setErr(cleanReason(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  if (st.state === "loading") {
    return <LoadingState label="分时联动分析" hint="正在读取已有版本和运行状态…" minH="min-h-[8rem]" />;
  }
  if (st.state === "failed") {
    return (
      <div className="glass p-4">
        <EmptyState compact tone="warning" title="分时联动这次没取到" detail={st.why || "原因不明"}
          action={<RetryButton onClick={() => setReloads((n) => n + 1)} />} />
      </div>
    );
  }
  return (
    <>
      {st.stale !== undefined && (
        <p role="status" className="mb-2 text-xs text-warning">分时联动最近一次刷新没取到:{st.stale || "原因不明"}。下面是上一次取到的内容。</p>
      )}
      <LinkageView date={st.data.date} pool={pool} data={st.data} onStart={() => void start()} onStop={(id) => void stop(id)}
        pick={pick} onPick={setPick} needConfig={needConfig} busy={busy} error={err}
        onRetry={() => setReloads((n) => n + 1)} />
    </>
  );
}

/** 只在涨停 / 炸板 / 跌停池显示；全市场不提供 */
export function LinkagePanel({ date, pool, onSummary, onResolvedDate, refreshNonce = 0 }: {
  date: string | null;
  pool: PoolKey;
  onSummary?: (summary: string | null) => void;
  onResolvedDate?: (date: string) => void;
  refreshNonce?: number;
}) {
  if (pool === "all") return null;
  return <LinkagePanelInner date={date} pool={pool} onSummary={onSummary} onResolvedDate={onResolvedDate} refreshNonce={refreshNonce} />;
}
