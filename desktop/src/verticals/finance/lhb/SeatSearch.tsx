/** 席位搜索：可复用输入框、结果列表和数据加载 hook（席位列表 / 席位详情切换 / 关注提醒添加）。 */
import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { backend } from "@/lib/backend";
import { errorText } from "./format";
import type { LhbSeatRef, LhbSeatSummary } from "./types";

export interface SeatSearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  ariaLabel?: string;
  buttonLabel?: string;
  disabled?: boolean;
  className?: string;
}

export function SeatSearchBox({
  value, onChange, onSubmit, placeholder = "输入席位简称或全名，如 彩田路、湘江中路", ariaLabel = "搜索席位", buttonLabel = "搜索", disabled, className,
}: SeatSearchBoxProps) {
  return (
    <form
      role="search"
      onSubmit={(e) => { e.preventDefault(); onSubmit?.(); }}
      className={cn("flex flex-wrap items-center gap-2", className)}
    >
      <div className="relative min-w-0 flex-1 basis-56">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
        <input
          type="search"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label={ariaLabel}
          disabled={disabled}
          className="h-8 w-full rounded-lg border border-border/70 bg-transparent pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 disabled:opacity-50"
        />
      </div>
      {onSubmit && (
        <button
          type="submit"
          disabled={disabled}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/60 px-3 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50"
        >
          {buttonLabel}
        </button>
      )}
    </form>
  );
}

export interface SeatSearchResultsProps {
  results: LhbSeatRef[];
  loading?: boolean;
  error?: string | null;
  onPick: (seat: LhbSeatRef) => void;
  pickedId?: string | null;
  pendingId?: string | null;
  heading?: string;
  emptyText?: string;
}

export function SeatSearchResults({
  results, loading, error, onPick, pickedId, pendingId, heading, emptyText = "没有匹配的席位",
}: SeatSearchResultsProps) {
  if (loading) return <p role="status" className="text-xs text-muted-foreground">正在搜索席位…</p>;
  if (error) return <p role="alert" className="text-xs text-warning">搜索席位没取到：{error}</p>;
  if (!results.length) return <p role="status" className="text-xs text-muted-foreground">{emptyText}</p>;
  return (
    <div>
      <p className="mb-1 text-[11px] text-muted-foreground">{heading ?? `共 ${results.length} 个席位`}</p>
      <ul className="max-h-64 space-y-1 overflow-y-auto">
        {results.map((seat) => (
          <li key={seat.id}>
            <button
              type="button"
              onClick={() => onPick(seat)}
              disabled={pendingId === seat.id}
              aria-label={`选择席位 ${seat.short_name || seat.name}（${seat.name}）`}
              className={cn(
                "flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-lg border border-border/60 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-primary/50 hover:bg-primary/5 disabled:opacity-50",
                pickedId === seat.id && "border-primary/50 bg-primary/10",
              )}
            >
              <span className="min-w-0">
                <span className="font-medium">{seat.short_name || seat.name}</span>
                <span className="ml-2 text-[11px] text-muted-foreground">{seat.name}</span>
              </span>
              <span className="shrink-0 rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {seat.kind || "—"}{pendingId === seat.id ? " · 处理中…" : ""}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface UseSeatSearchOptions {
  enabled?: boolean;
  pageSize?: number;
  debounceMs?: number;
  sort?: string;
  order?: "asc" | "desc";
}

export interface UseSeatSearchResult {
  results: LhbSeatSummary[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** 按关键词防抖搜索席位;query 为空时按后端默认(活跃度)返回前 pageSize 个 */
export function useSeatSearch(query: string, opts: UseSeatSearchOptions = {}): UseSeatSearchResult {
  const { enabled = true, pageSize = 20, debounceMs = 250, sort = "activity", order = "desc" } = opts;
  const [results, setResults] = useState<LhbSeatSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const q = query.trim();

  useEffect(() => {
    if (!enabled) {
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    const timer = setTimeout(() => {
      backend.lhbSeats({ ...(q ? { q } : {}), page: 1, pageSize, sort, order }, ctl.signal)
        .then((res) => {
          if (ctl.signal.aborted) return;
          setResults(Array.isArray(res.seats) ? res.seats : []);
          setLoading(false);
        })
        .catch((e: unknown) => {
          if (ctl.signal.aborted) return;
          setResults([]);
          setError(errorText(e));
          setLoading(false);
        });
    }, q ? debounceMs : 0);
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [q, enabled, pageSize, debounceMs, sort, order, nonce]);

  return { results, loading, error, reload: () => setNonce((n) => n + 1) };
}
