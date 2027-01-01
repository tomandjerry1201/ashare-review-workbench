import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 共用的日期选择器(每日复盘 / 情绪复盘等页面)。项目里没有引入 UI 组件库或日期库,
 * 这里用看板已有的 Tailwind token 做一个轻量日历弹层,不引入新依赖。
 *
 * 约定:
 * - 对外值一律是 `YYYY-MM-DD` 字符串(text 比较即日期比较);
 * - `min` / `max` 之外的日子禁用(例如复盘日不能选未来 / 还没定稿的日子);
 * - 日历按周一开头、显示 6 行(含相邻月份的日期,点相邻日期会顺带切过去);
 * - 只在打开时渲染弹层,SSR 首屏只输出触发按钮。
 */

export const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;
const WEEKDAY_LABEL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export interface DayParts { year: number; month: number; day: number }

export function partsOf(iso: string | null | undefined): DayParts | null {
  if (!iso || !ISO_DAY_RE.test(iso)) return null;
  const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function isoOf(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 周一 = 0 … 周日 = 6 */
export function mondayIndex(iso: string): number {
  const p = partsOf(iso)!;
  return (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7;
}

export function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const d = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** 某个月的 6×7 日期网格(周一开头,含前后相邻月份的日期) */
export function monthGrid(year: number, month: number): string[] {
  const first = isoOf(year, month, 1);
  const lead = mondayIndex(first);
  const start = new Date(Date.UTC(year, month - 1, 1 - lead));
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start.getTime() + i * 86_400_000);
    return isoOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  });
}

export function formatDayLabel(iso: string | null | undefined): string {
  const p = partsOf(iso);
  if (!p) return "";
  const wd = WEEKDAY_LABEL[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  return `${p.year}年${p.month}月${p.day}日 ${wd}`;
}

/** 触发按钮上显示的短日期;认不出的值原样退回占位文案 */
export function formatShortDay(iso: string | null | undefined, placeholder = "选择日期"): string {
  return partsOf(iso) ? iso! : placeholder;
}

function localTodayIso(): string {
  const d = new Date();
  return isoOf(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

export interface CalendarPickerProps {
  value: string | null;
  onChange: (value: string | null) => void;
  /** 最早 / 最晚可选日期(YYYY-MM-DD) */
  min?: string | null;
  max?: string | null;
  /** 日历里标一个小圆点的日子(通常是后端给的默认复盘日);不传就不标 */
  marked?: string | null;
  ariaLabel: string;
  placeholder?: string;
  title?: string;
  disabled?: boolean;
  className?: string;
  /** 弹层对齐方向:默认靠右;左侧首项传 left,避免 292px 弹层向左溢出被侧栏或 overflow 裁切 */
  align?: "left" | "right";
  /** 测试 / 故事用:首屏就展开弹层 */
  defaultOpen?: boolean;
}

export function CalendarPicker({
  value, onChange, min, max, marked, ariaLabel, placeholder = "选择日期", title, disabled, className, align = "right", defaultOpen = false,
}: CalendarPickerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(defaultOpen);
  const initialParts = partsOf(value) ?? partsOf(marked) ?? partsOf(localTodayIso());
  const [view, setView] = useState(() => ({ year: initialParts!.year, month: initialParts!.month }));
  const panelId = useId();
  const grid = useMemo(() => monthGrid(view.year, view.month), [view.year, view.month]);
  const today = localTodayIso();
  const minParts = partsOf(min);
  const maxParts = partsOf(max);

  // 外部换了值(例如从地址栏进到另一天)时,日历翻到那个月
  useEffect(() => {
    const p = partsOf(value);
    if (p) setView({ year: p.year, month: p.month });
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const canStep = (delta: number) => {
    const next = shiftMonth(view.year, view.month, delta);
    if (minParts && (next.year < minParts.year || (next.year === minParts.year && next.month < minParts.month))) return false;
    if (maxParts && (next.year > maxParts.year || (next.year === maxParts.year && next.month > maxParts.month))) return false;
    return true;
  };
  const step = (delta: number) => {
    if (!canStep(delta)) return;
    setView((v) => shiftMonth(v.year, v.month, delta));
  };
  const choose = (iso: string) => {
    if (disabled) return;
    if (min && iso < min) return;
    if (max && iso > max) return;
    onChange(iso);
    setOpen(false);
  };
  const openPanel = () => {
    if (disabled) return;
    const p = partsOf(value) ?? partsOf(marked) ?? partsOf(localTodayIso());
    if (p) setView({ year: p.year, month: p.month });
    setOpen((v) => !v);
  };

  return (
    <div ref={rootRef} className={cn("relative inline-flex", className)}>
      <button
        type="button"
        onClick={openPanel}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={title ?? ariaLabel}
        disabled={disabled}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-transparent px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground",
          open && "border-primary/60 text-foreground",
          disabled && "cursor-not-allowed opacity-50",
        )}
      >
        <CalendarDays className="h-3.5 w-3.5 text-primary/80" aria-hidden="true" />
        <span className={cn("font-mono tabular-nums", !partsOf(value) && "font-sans text-muted-foreground")}>{formatShortDay(value, placeholder)}</span>
        <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground/70 transition-transform", open && "rotate-180")} aria-hidden="true" />
      </button>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="选择日期"
          className={cn(
            "absolute top-full z-[80] mt-1.5 w-[292px] rounded-xl border border-border bg-card p-3 shadow-xl",
            align === "left" ? "left-0" : "right-0",
          )}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <button
              type="button"
              aria-label="上一个月"
              onClick={() => step(-1)}
              disabled={!canStep(-1)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <div className="text-[13px] font-semibold tracking-wide tabular-nums">
              {view.year}年{view.month}月
            </div>
            <button
              type="button"
              aria-label="下一个月"
              onClick={() => step(1)}
              disabled={!canStep(1)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          <div className="mb-1 grid grid-cols-7 text-center text-[10px] text-muted-foreground/80">
            {WEEKDAYS.map((w) => <span key={w} className="py-0.5">{w}</span>)}
          </div>

          <div className="grid grid-cols-7 gap-0.5">
            {grid.map((iso) => {
              const p = partsOf(iso)!;
              const inMonth = p.year === view.year && p.month === view.month;
              const selected = value === iso;
              const isToday = today === iso;
              const isMarked = Boolean(marked && marked === iso);
              const outOfRange = Boolean((min && iso < min) || (max && iso > max));
              return (
                <button
                  key={iso}
                  type="button"
                  disabled={outOfRange}
                  aria-label={`${formatDayLabel(iso)}${selected ? "，已选中" : ""}${isMarked ? "，默认复盘日" : ""}`}
                  aria-pressed={selected}
                  onClick={() => choose(iso)}
                  className={cn(
                    "relative flex h-8 items-center justify-center rounded-md font-mono text-[12px] tabular-nums transition-colors",
                    !inMonth && "text-muted-foreground/35",
                    inMonth && !selected && "text-foreground/85",
                    !selected && !outOfRange && "hover:bg-muted",
                    selected && "bg-primary font-semibold text-primary-foreground hover:bg-primary/90",
                    isToday && !selected && "ring-1 ring-inset ring-primary/60",
                    outOfRange && "cursor-not-allowed text-muted-foreground/25 hover:bg-transparent",
                  )}
                >
                  {p.day}
                  {isMarked && !selected && <span aria-hidden="true" className="absolute bottom-1 h-1 w-1 rounded-full bg-primary" />}
                </button>
              );
            })}
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
            <span className="truncate">{value && partsOf(value) ? formatDayLabel(value) : placeholder}</span>
            {marked && partsOf(marked) && (
              <button
                type="button"
                onClick={() => choose(marked)}
                disabled={disabled || Boolean((min && marked < min) || (max && marked > max))}
                className="shrink-0 text-primary hover:underline disabled:opacity-40"
              >
                默认日
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
