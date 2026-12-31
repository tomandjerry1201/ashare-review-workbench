/**
 * 月历网格（事件日历用）：周一开头 6 行 × 7 列，选日期、翻月份、标出有事件的日子。
 *
 * 复用 CalendarPicker 里已经测过的纯日期工具（monthGrid / shiftMonth / partsOf / isoOf），
 * 不另写一套日历算法，也不引入日期库。
 */
import { useMemo } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatDayLabel, monthGrid, partsOf, shiftMonth } from "./CalendarPicker";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;
const WEEKDAY_LABEL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export interface MonthCalendarProps {
  year: number;
  /** 1–12 */
  month: number;
  selected: string | null;
  today?: string | null;
  /** 每个有事件日期的条数；只用来标小圆点/条数，不参与计算 */
  counts?: Readonly<Record<string, number>>;
  onSelect: (iso: string) => void;
  onMonthChange: (year: number, month: number) => void;
  ariaLabel?: string;
  className?: string;
}

export function MonthCalendar({
  year, month, selected, today, counts, onSelect, onMonthChange, ariaLabel = "事件日历", className,
}: MonthCalendarProps) {
  const grid = useMemo(() => monthGrid(year, month), [year, month]);
  const step = (delta: number) => {
    const next = shiftMonth(year, month, delta);
    onMonthChange(next.year, next.month);
  };
  const goToday = () => {
    if (!today) return;
    const p = partsOf(today);
    if (!p) return;
    onMonthChange(p.year, p.month);
    onSelect(today);
  };
  const validToday = today && partsOf(today) ? today : null;
  return (
    <div className={cn("rounded-xl border border-border/60 bg-card/40 p-3", className)} role="group" aria-label={ariaLabel}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <button type="button" aria-label="上一个月" onClick={() => step(-1)}
          className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground">
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <div className="flex items-baseline gap-3">
          <h2 className="text-sm font-semibold tabular-nums">{year}年{month}月</h2>
          {validToday && (
            <button type="button" onClick={goToday} className="text-[11px] text-primary hover:underline">回到今天</button>
          )}
        </div>
        <button type="button" aria-label="下一个月" onClick={() => step(1)}
          className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground">
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="mb-1 grid grid-cols-7 text-center text-[10px] text-muted-foreground/80">
        {WEEKDAYS.map((w) => <span key={w} className="py-0.5">{w}</span>)}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {grid.map((iso) => {
          const p = partsOf(iso)!;
          const inMonth = p.year === year && p.month === month;
          const isSelected = selected === iso;
          const isToday = validToday === iso;
          const n = counts?.[iso] ?? 0;
          const wd = WEEKDAY_LABEL[new Date(`${iso}T00:00:00Z`).getUTCDay()] ?? "";
          return (
            <button key={iso} type="button" onClick={() => onSelect(iso)} aria-pressed={isSelected}
              aria-label={`${formatDayLabel(iso)}（${wd}）${isToday ? "，今天" : ""}${n > 0 ? `，${n} 个事件` : ""}${isSelected ? "，已选中" : ""}`}
              className={cn(
                "relative flex h-14 flex-col items-center justify-center rounded-lg border text-xs transition-colors sm:h-16",
                inMonth ? "border-border/40 text-foreground" : "border-transparent text-muted-foreground/40",
                !isSelected && "hover:border-primary/40 hover:bg-muted/40",
                isSelected && "border-primary bg-primary/15 font-semibold text-primary",
                isToday && !isSelected && "border-primary/50 ring-1 ring-inset ring-primary/30",
              )}>
              <span className="font-mono text-[13px] tabular-nums">{p.day}</span>
              {n > 0 && (
                <span className="mt-0.5 flex items-center gap-0.5" aria-hidden="true">
                  <span className={cn("h-1.5 w-1.5 rounded-full", isSelected ? "bg-primary" : "bg-primary/70")} />
                  {n > 1 && <span className="text-[10px] leading-none text-muted-foreground">{n}</span>}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
