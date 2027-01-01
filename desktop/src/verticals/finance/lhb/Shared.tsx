/** 龙虎榜各 tab 共用的小件(纯展示)。 */
import type { ReactNode } from "react";
import { Loader2, Sparkles, Star, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { GlassCard } from "@/components/ui/GlassCard";
import { EmptyState, LoadingState, RetryButton } from "@/components/ui/Feedback";
import { sideText } from "./format";
import type { Loadable } from "./types";

export function Section({ title, icon: Icon, extra, children, className, id }: {
  title: string;
  icon?: LucideIcon;
  extra?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn("glass p-4", className)}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          {Icon && <Icon className="h-4 w-4 text-primary" aria-hidden="true" />}
          {title}
        </h2>
        {extra && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{extra}</div>}
      </div>
      {children}
    </section>
  );
}

export function StatCard({ label, value, sub, title, className }: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <GlassCard className={cn("p-3", className)}>
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-1 font-mono text-lg font-semibold tabular-nums" title={title}>{value}</div>
      {sub && <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{sub}</div>}
    </GlassCard>
  );
}

export function NotesList({ notes, heading = "口径说明" }: { notes: string[]; heading?: string }) {
  if (!notes.length) return null;
  return (
    <div className="space-y-1 text-[11px] leading-relaxed text-muted-foreground">
      <p className="font-medium">{heading}</p>
      <ul className="list-disc space-y-0.5 pl-4">
        {notes.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}
      </ul>
    </div>
  );
}

export function ErrorBlock({ title, message, onRetry, retryLabel }: {
  title: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  return (
    <div className="glass p-6">
      <EmptyState
        compact
        tone="warning"
        title={title}
        detail={message || "原因不明"}
        action={onRetry ? <RetryButton onClick={onRetry} label={retryLabel} /> : undefined}
      />
    </div>
  );
}

export function LoadingBlock({ label, hint }: { label: string; hint?: string }) {
  return <LoadingState label={label} hint={hint} minH="min-h-[8rem]" />;
}

/** 异步子块:idle / loading 都显示加载中,失败给原因和重试,成功交给 children */
export function LoadableSlot<T>({ state, label, onRetry, children }: {
  state: Loadable<T>;
  label: string;
  onRetry?: () => void;
  children: (data: T) => ReactNode;
}) {
  if (state.state === "failed") {
    return <ErrorBlock title={`${label}没取到`} message={state.why} onRetry={onRetry} />;
  }
  if (state.state !== "done") return <LoadingBlock label={label} />;
  return <>{children(state.data)}</>;
}

export function SideBadge({ side }: { side: "buy" | "sell" | "both" }) {
  return (
    <span className={cn(
      "inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium",
      side === "buy" ? "border-danger/30 bg-danger/10 text-danger"
        : side === "sell" ? "border-success/30 bg-success/10 text-success"
          : "border-primary/30 bg-primary/10 text-primary",
    )}>
      {sideText(side)}
    </span>
  );
}

export function WatchButton({ watched, pending, name, onClick, className }: {
  watched: boolean;
  pending?: boolean;
  name: string;
  onClick?: () => void;
  className?: string;
}) {
  const label = watched ? "已关注" : "关注";
  return (
    <button
      type="button"
      aria-pressed={watched}
      aria-label={`${label}：${name}`}
      title={watched ? "点击取消关注" : "关注这个席位，每天 19:10 检查它的龙虎榜记录"}
      disabled={pending}
      onClick={onClick}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50",
        watched ? "border-primary/40 bg-primary/10 text-primary" : "border-border/60 text-muted-foreground hover:border-primary/50 hover:text-foreground",
        className,
      )}
    >
      {pending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Star className={cn("h-3 w-3", watched && "fill-current")} aria-hidden="true" />}
      {label}
    </button>
  );
}

export function SeatKindBadge({ kind }: { kind: string | null | undefined }) {
  if (!kind) return <span className="text-muted-foreground">—</span>;
  return <span className="inline-flex rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 text-[10px] text-muted-foreground">{kind}</span>;
}

const AI_DRAFT_HINT = "填入右上角「问 Agent」输入框，你可改后自行发送";

/** 「让 AI 分析」预填按钮：没有 useAiDraft（未挂 Provider）时整个按钮不渲染，避免点了没反应 */
export function AiDraftButton({ label, onClick, showHint = false, className }: {
  label: string;
  onClick?: (() => void) | null;
  showHint?: boolean;
  className?: string;
}) {
  if (!onClick) return null;
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-1.5", className)}>
      <button
        type="button"
        onClick={onClick}
        title={AI_DRAFT_HINT}
        aria-label={`${label}（${AI_DRAFT_HINT}）`}
        className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs text-primary transition-colors hover:bg-primary/15"
      >
        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />{label}
      </button>
      {showHint && <span className="text-[11px] text-muted-foreground">{AI_DRAFT_HINT}</span>}
    </span>
  );
}
