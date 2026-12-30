import { ChevronLeft, ChevronRight } from "lucide-react";
import { pageWindow } from "@/lib/pagination";
import { cn } from "@/lib/utils";

const NAV_BTN = "inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

/** 通用分页条：上一页 / 页码 / 下一页；只有一页时不渲染 */
export function Pagination({ page, pageCount, total, pageSize, onChange, label = "分页", className }: {
  page: number;
  pageCount: number;
  total?: number;
  pageSize?: number;
  onChange: (page: number) => void;
  label?: string;
  className?: string;
}) {
  const totalPages = Math.max(1, Math.trunc(pageCount));
  const current = Math.min(Math.max(1, Math.trunc(page)), totalPages);
  if (totalPages <= 1) return null;
  const items = pageWindow(current, totalPages);
  return (
    <nav aria-label={label} className={cn("flex flex-wrap items-center justify-between gap-2", className)}>
      <span className="text-xs text-muted-foreground">
        第 {current} / {totalPages} 页
        {total !== undefined && ` · 共 ${total} 条`}
        {total !== undefined && pageSize !== undefined && ` · 每页 ${pageSize} 条`}
      </span>
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" onClick={() => onChange(current - 1)} disabled={current <= 1} aria-label="上一页" className={NAV_BTN}>
          <ChevronLeft className="h-3.5 w-3.5" />上一页
        </button>
        {items.map((it, idx) => typeof it === "number" ? (
          <button key={it} type="button" aria-current={it === current ? "page" : undefined} aria-label={`第 ${it} 页`}
            onClick={() => onChange(it)}
            className={cn("h-7 min-w-7 rounded-md border px-2 text-xs tabular-nums transition-colors",
              it === current
                ? "border-primary/50 bg-primary/15 font-medium text-primary"
                : "border-border text-muted-foreground hover:text-foreground")}>
            {it}
          </button>
        ) : (
          <span key={`ellipsis-${idx}`} aria-hidden="true" className="px-1 text-xs text-muted-foreground/60">…</span>
        ))}
        <button type="button" onClick={() => onChange(current + 1)} disabled={current >= totalPages} aria-label="下一页" className={NAV_BTN}>
          下一页<ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </nav>
  );
}
