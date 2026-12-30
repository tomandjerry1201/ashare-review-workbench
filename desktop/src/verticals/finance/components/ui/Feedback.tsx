/**
 * 统一的加载态与空态（静默数据台主题：石墨底 + 橙色强调，只用方框与细线，不用光晕/模糊）。
 *
 * 设计参考：
 * - Microsoft Fluent 2 Wait UX：给有信息量的文案，内容区用骨架屏（shimmer）而不是空白或静止转圈；
 * - Chrome Modern Web Guidance skeleton：aria-busy + 独立状态元素，shimmer 是 110° 线性渐变，遵守 prefers-reduced-motion；
 * - Material 3 / NNG：短等待用 indeterminate 指示器；空态要说清系统状态，并给出下一步入口。
 *
 * 文案原样保留（各页测试与用户习惯依赖它），这里只把排版、层次与动效做优雅。
 */
import type { ReactNode } from "react";
import { AlertTriangle, Inbox, RefreshCw, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/** 品牌橙细环，用于按钮内联与状态下的小范围等待 */
export function Spinner({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn("ws-spinner", className)} />;
}

/** 区块级加载：细环 + 标题 + 同节奏 shimmer 骨架条 + 可选慢等待说明 */
export function LoadingState({ label, message, hint, rows = 3, minH = "min-h-[9rem]", framed = true, className }: {
  label?: string;
  /** 覆盖默认的「{label}加载中…」，用于需要保留原文案的场景 */
  message?: string;
  hint?: string;
  rows?: number;
  minH?: string;
  framed?: boolean;
  className?: string;
}) {
  const widths = ["66%", "44%", "56%", "36%", "50%"];
  return (
    <div role="status" aria-live="polite" aria-busy="true"
      className={cn(framed && "glass", "flex flex-col items-center justify-center gap-3 px-6 py-8 text-center", minH, className)}>
      <div className="flex items-center gap-2 text-sm text-foreground/85">
        <Spinner />
        <span>{message ?? `${label ?? ""}加载中…`}</span>
      </div>
      <div aria-hidden="true" className="flex w-full max-w-sm flex-col items-center gap-2">
        {Array.from({ length: rows }, (_, i) => (
          <span key={i} className="ws-skeleton block h-2.5" style={{ width: widths[i % widths.length] }} />
        ))}
      </div>
      {hint && <p className="max-w-md text-[11px] leading-relaxed text-muted-foreground/75">{hint}</p>}
    </div>
  );
}

/** 空态 / 缺口态：图标 + 标题 + 可选说明与行动入口，虚线框留出呼吸感 */
export function EmptyState({ title, detail, icon, tone = "neutral", action, compact = false, className }: {
  title: ReactNode;
  detail?: ReactNode;
  icon?: LucideIcon;
  tone?: "neutral" | "warning" | "error";
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  const Icon = icon ?? (tone === "neutral" ? Inbox : AlertTriangle);
  return (
    <div role="status" className={cn("ws-empty", compact && "ws-empty-compact", tone !== "neutral" && "ws-empty-warn", className)}>
      <span className={cn("ws-empty-icon", tone === "neutral" ? "text-primary" : "text-warning")} aria-hidden="true">
        <Icon className="h-4 w-4" strokeWidth={1.75} />
      </span>
      <p className="ws-empty-title">{title}</p>
      {detail && <p className="ws-empty-detail">{detail}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

/** 空态/缺口态下方的重试按钮:单块刷新用,点击只重取当前块 */
export function RetryButton({ onClick, busy, label = "重新刷新" }: { onClick: () => void; busy?: boolean; label?: string }) {
  return (
    <button type="button" onClick={onClick} disabled={busy}
      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50">
      {busy ? <Spinner /> : <RefreshCw className="h-3.5 w-3.5" />}{busy ? "刷新中…" : label}
    </button>
  );
}
