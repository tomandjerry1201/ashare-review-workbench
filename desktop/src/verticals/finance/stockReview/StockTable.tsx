/**
 * 个股复盘 · 纯展示部分：池页签、全市场二级筛选、竞价缺口提示、表格、分页与每页条数。
 * 表格样式与情绪复盘最下方的涨停 / 炸板 / 跌停池（FirstBoardPanel）一致：
 * pool-scroll / pool-table / 吸顶表头 / 吸附名称列 / SortTh / Pagination / 顶部工具条。
 * 页面容器负责取数与 URL / 状态；这里只接收已经拿到的数据与回调，方便直接渲染测试。
 * 🔴 全市场只展示涨跌幅严格大于 5% 或严格小于 -5% 的个股（正好 ±5% 不纳入）。
 * 🔴 所有 null 显示「—」并带 title 说明缺失，不填 0；红涨绿跌。
 * 🔴 分页与排序都在服务端做，这里只把 page / sort 原样交给页面回调。
 */
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { BadgeAlert, RotateCcw } from "lucide-react";
import { Caliber } from "@/shortline/Caliber";
import { StockLink } from "@/components/StockLink";
import { Pagination } from "@/components/ui/Pagination";
import { SortTh } from "@/components/ui/SortTh";
import { cn } from "@/lib/utils";
import type { SortDir, SortState } from "@/lib/tableSort";
import { finite } from "@/shortline/format";
import {
  DASH, fmtAmount, fmtBoards, fmtInt, fmtPct, fmtPercent, fmtPrice, fmtText, fmtTime, fmtVolumeHands,
  missingTitle, pctColor,
} from "./format";
import type { AuctionCoverage, PoolFilter, PoolKey, StockReviewCounts, StockReviewRow, StockReviewResult } from "./types";

export const POOL_TABS: { key: PoolKey; label: string }[] = [
  { key: "zt", label: "涨停" },
  { key: "zb", label: "炸板" },
  { key: "dt", label: "跌停" },
  { key: "all", label: "全市场" },
];

export const POOL_LABEL: Record<PoolKey, string> = { zt: "涨停", zb: "炸板", dt: "跌停", all: "全市场" };

export const MARKET_FILTERS: { key: PoolFilter; label: string; countKey: keyof StockReviewCounts }[] = [
  { key: "all", label: "全部(>5% 或 <-5%)", countKey: "all" },
  { key: "up", label: "涨幅 >5%", countKey: "up" },
  { key: "down", label: "跌幅 < -5%", countKey: "down" },
];

export const MARKET_FILTER_NOTE =
  "全市场只展示涨跌幅绝对值大于 5% 的个股（涨幅 >5% 或跌幅 < -5%）；正好 +5% / -5% 以及中间的涨跌不在此页列出。";

export const STOCK_REVIEW_PAGE_SIZES = [20, 50, 100] as const;

/** 表格口径（Caliber 弹层）：和 FirstBoardPanel 一样，点「口径」看说明 */
export const STOCK_REVIEW_CALIBER = [
  "数据来自本地历史库 DuckDB（zt_pool / zb_pool / dt_pool + daily 日线 + ref_eastmoney_pool 补齐 + stock_industry 行业），只读、不联网；排序与分页在服务端做，非法排序回退默认排序，null 永远排最后。",
  "三池主字段按本地历史库原列展示；缺失字段优先取东财参考池，再按日线量价推导（流通市值 = 收盘 × 成交量 ÷ 换手率）；推导 / 参考池补齐值不回写原表。",
  "全市场只展示涨跌幅严格大于 5% 或严格小于 -5% 的个股；正好 +5% / -5% 以及中间的涨跌不在此页列出。",
  "取不到的字段返回 null，界面显示「—」并说明缺失原因，不填 0；红涨绿跌。",
  "ST 股默认剔除（优先按当日 daily.is_st；缺失时用东财参考池 is_st、dt_pool.是否ST、名称含 ST 或原因含 ST板块 兜底）；点「显示 ST」才包含 ST，页签计数、筛选数量与分页同步变化。",
  "金额按万 / 亿显示，成交量按万手（1 手 = 100 股），换手率 / 振幅 / 封成比 / 竞价占比按百分数 2 位小数，时间 HH:MM:SS。",
  "竞价金额来自本地集合竞价表，覆盖不到该日时暂缺；打开分时图时会从 09:30 / 15:00 分钟柱补出该股竞价金额。",
].join("\n");

/** 某个池 / 筛选下没有股票时的说明 */
export function emptyText(pool: PoolKey, filter: PoolFilter): string {
  if (pool === "zt") return "该日没有涨停股";
  if (pool === "zb") return "该日没有炸板股";
  if (pool === "dt") return "该日没有跌停股";
  if (filter === "up") return "该日没有涨幅 >5% 的个股";
  if (filter === "down") return "该日没有跌幅 < -5% 的个股";
  return "该日没有涨跌幅绝对值大于 5% 的个股";
}

/** 四个池页签（aria tablist；左右方向键切换） */
export function PoolTabs({ value, counts, onChange }: {
  value: PoolKey;
  counts: StockReviewCounts;
  onChange?: (key: PoolKey) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (delta: number) => {
    const i = POOL_TABS.findIndex((t) => t.key === value);
    const next = (Math.max(0, i) + delta + POOL_TABS.length) % POOL_TABS.length;
    onChange?.(POOL_TABS[next]!.key);
    refs.current[next]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); move(-1); }
  };
  return (
    <div role="tablist" aria-label="股票池" onKeyDown={onKeyDown} className="flex flex-wrap gap-1.5">
      {POOL_TABS.map((t, i) => {
        const active = value === t.key;
        return (
          <button
            key={t.key} ref={(el) => { refs.current[i] = el; }}
            type="button" role="tab" id={`stock-review-tab-${t.key}`}
            aria-selected={active} aria-controls="stock-review-panel" tabIndex={active ? 0 : -1}
            onClick={() => onChange?.(t.key)}
            className={cn("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors",
              active ? "bg-primary/15 font-medium text-primary shadow-glow" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground")}
          >
            {t.label}
            <span className="rounded bg-muted px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground" aria-label={`${counts[t.key] ?? 0} 只`}>
              {counts[t.key] ?? 0}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** 全市场二级筛选（严格 >5% / < -5%） */
export function MarketFilter({ value, counts, onChange }: {
  value: PoolFilter;
  counts: StockReviewCounts;
  onChange?: (key: PoolFilter) => void;
}) {
  return (
    <div className="mt-3 border-t border-border/60 pt-3">
      <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">{MARKET_FILTER_NOTE}</p>
      <div role="group" aria-label="全市场涨跌幅筛选" className="inline-flex flex-wrap gap-1 rounded-lg border border-border/70 p-0.5 text-xs">
        {MARKET_FILTERS.map((f) => {
          const active = value === f.key;
          return (
            <button key={f.key} type="button" aria-pressed={active} onClick={() => onChange?.(f.key)}
              className={cn("inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors",
                active ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:text-foreground")}>
              {f.label}
              <span className="tabular-nums text-[11px] text-muted-foreground">{counts[f.countKey] ?? 0}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 竞价表没覆盖到该日时的非阻断提示 */
export function AuctionNotice({ auction }: { auction: AuctionCoverage }) {
  if (auction.covered) return null;
  return (
    <p role="status" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">
      本地集合竞价表覆盖至 {auction.last_date ?? "—"}，之后日期的早盘 / 尾盘竞价金额暂缺；打开分时图时会从 09:30 / 15:00 分钟柱补出该股竞价金额；建议后续补分钟数据 / 竞价源。
      {auction.note ? ` ${auction.note}` : ""}
    </p>
  );
}

interface CellCtx { selected: boolean; auction: AuctionCoverage }

interface Column {
  id: string;
  label: string;
  sortKey?: string;
  firstDir?: SortDir;
  align?: "left" | "right";
  headerTitle?: string;
  /** 吸附列：代码 + 名称两列横向滚动时固定 */
  sticky?: "code" | "name";
  cell: (row: StockReviewRow, ctx: CellCtx) => ReactNode;
  cellTitle?: (row: StockReviewRow, ctx: CellCtx) => string | undefined;
}

const CODE_W = 78;
const NAME_W = 136;

const stickyStyle = (col: Column, selected = false): CSSProperties | undefined => {
  if (!col.sticky) return undefined;
  const width = col.sticky === "code" ? CODE_W : NAME_W;
  const left = col.sticky === "code" ? 0 : CODE_W;
  return {
    left,
    width,
    minWidth: width,
    maxWidth: width,
    ...(selected ? { background: "hsl(var(--primary) / 0.12)" } : {}),
  };
};

interface NumberOpts {
  sortKey?: string;
  firstDir?: SortDir;
  tone?: "pct";
  headerTitle?: string;
  missingExtra?: (ctx: CellCtx) => string | null;
  rawTitle?: (n: number) => string;
  title?: (row: StockReviewRow) => string | undefined;
}

const isMissingNum = (v: unknown): boolean => finite(v) === null;

function numberCol(id: string, label: string, read: (row: StockReviewRow) => number | null | undefined, format: (n: number) => string, opts: NumberOpts = {}): Column {
  return {
    id, label, sortKey: opts.sortKey, firstDir: opts.firstDir, align: "right", headerTitle: opts.headerTitle,
    cell: (row) => {
      const n = finite(read(row));
      if (n === null) return <span className="text-muted-foreground">{DASH}</span>;
      return <span className={opts.tone === "pct" ? pctColor(n) : undefined} title={opts.rawTitle?.(n)}>{format(n)}</span>;
    },
    cellTitle: (row, ctx) => {
      if (isMissingNum(read(row))) return missingTitle(label, opts.missingExtra?.(ctx) ?? null);
      return opts.title?.(row);
    },
  };
}

interface TextOpts {
  headerTitle?: string;
  sortKey?: string;
  firstDir?: SortDir;
  title?: (value: string, row: StockReviewRow) => string | undefined;
  missingExtra?: string;
}

function textCol(id: string, label: string, read: (row: StockReviewRow) => string | null | undefined, opts: TextOpts = {}): Column {
  return {
    id, label, sortKey: opts.sortKey, firstDir: opts.firstDir, align: "left", headerTitle: opts.headerTitle,
    cell: (row) => {
      const v = read(row);
      return v && v.trim() ? <span title={opts.title?.(v, row)}>{v}</span> : <span className="text-muted-foreground">{DASH}</span>;
    },
    cellTitle: (row) => {
      const v = read(row);
      return v && v.trim() ? undefined : missingTitle(label, opts.missingExtra ?? null);
    },
  };
}

const auctionMissingExtra = (ctx: CellCtx): string | null =>
  ctx.auction.covered ? null : `集合竞价表未覆盖该日（覆盖至 ${ctx.auction.last_date ?? "—"}）`;

function reasonCol(pool: PoolKey): Column {
  const label = pool === "zt" ? "涨停原因" : pool === "zb" ? "炸板原因" : "跌停原因";
  return {
    id: "reason", label, align: "left", headerTitle: "长文本截断显示，悬停看完整原因",
    cell: (row) => {
      const full = row.reason_detail || row.reason || "";
      if (!full.trim()) return <span className="text-muted-foreground">{DASH}</span>;
      return <span className="block max-w-[240px] truncate" title={full}>{full}</span>;
    },
    cellTitle: (row) => {
      const full = row.reason_detail || row.reason || "";
      return full.trim() ? full : missingTitle(label, null);
    },
  };
}

function boardsCol(): Column {
  return {
    id: "boards", label: "连板", sortKey: "boards", firstDir: "desc", align: "right",
    cell: (row) => {
      const has = row.board_label || finite(row.boards) !== null;
      if (!has) return <span className="text-muted-foreground">{DASH}</span>;
      return <span title={row.zt_stat ?? undefined}>{fmtBoards(row.boards, row.board_label)}</span>;
    },
    cellTitle: (row) => (row.board_label || finite(row.boards) !== null) ? undefined : missingTitle("连板", null),
  };
}

function prevBoardsCol(): Column {
  return {
    id: "prev_boards", label: "昨日板数", headerTitle: "昨日连板数（若今日封板则板数）", align: "right",
    cell: (row) => {
      const n = finite(row.prev_boards);
      return n === null ? <span className="text-muted-foreground">{DASH}</span> : <span>{Math.trunc(n)}</span>;
    },
    cellTitle: (row) => finite(row.prev_boards) === null ? missingTitle("昨日板数", null) : "昨日连板数（若今日封板则板数）",
  };
}

function absPctCol(): Column {
  return {
    id: "abs_pct", label: "|涨幅|%", sortKey: "abs_pct", firstDir: "desc", align: "right",
    headerTitle: "涨跌幅绝对值（按此列排序）",
    cell: (row) => {
      const n = finite(row.pct_chg);
      return n === null ? <span className="text-muted-foreground">{DASH}</span> : <span className={pctColor(n)}>{Math.abs(n).toFixed(2)}%</span>;
    },
    cellTitle: (row) => finite(row.pct_chg) === null ? missingTitle("|涨幅|%", null) : undefined,
  };
}

function columnsFor(pool: PoolKey): Column[] {
  const codeCol: Column = {
    id: "code", label: "代码", align: "left", sticky: "code",
    cell: (row) => row.code?.trim()
      ? <StockLink symbol={row.code} name={row.code} className="font-mono text-foreground">{row.code}</StockLink>
      : <span className="text-muted-foreground">{DASH}</span>,
    cellTitle: (row) => row.code?.trim() ? undefined : missingTitle("代码", null),
  };
  const nameCol: Column = {
    id: "name", label: "名称", align: "left", sticky: "name",
    cell: (row) => row.name?.trim()
      ? (
        <span className="inline-flex items-center gap-1">
          <StockLink symbol={row.code} name={row.name} title={row.name} className="max-w-[96px] truncate font-medium">{row.name}</StockLink>
          {row.is_st && <span className="rounded bg-warning/15 px-1 text-[10px] font-bold leading-4 text-warning" title="ST 股票">ST</span>}
        </span>
      )
      : <span className="text-muted-foreground">{DASH}</span>,
    cellTitle: (row) => row.name?.trim() ? undefined : missingTitle("名称", null),
  };

  const base: Column[] = [
    codeCol,
    nameCol,
    numberCol("pct_chg", "涨幅%", (r) => r.pct_chg, (n) => fmtPct(n), { sortKey: "pct_chg", tone: "pct" }),
    numberCol("close", "收盘", (r) => r.close, fmtPrice, { rawTitle: (n) => `收盘 ${n} 元` }),
    numberCol("open", "开盘", (r) => r.open, fmtPrice),
    numberCol("high", "最高", (r) => r.high, fmtPrice),
    numberCol("low", "最低", (r) => r.low, fmtPrice),
    numberCol("pre_close", "昨收", (r) => r.pre_close, fmtPrice),
    numberCol("avg_price", "均价", (r) => r.avg_price, fmtPrice),
    numberCol("amplitude", "振幅%", (r) => r.amplitude, fmtPercent),
    numberCol("turnover_rate", "换手率%", (r) => r.turnover_rate, fmtPercent, { sortKey: "turnover_rate" }),
    numberCol("volume", "成交量(万手)", (r) => r.volume, fmtVolumeHands, {
      sortKey: "volume",
      headerTitle: "成交量按万手显示（1 手 = 100 股）",
      rawTitle: (n) => `${n} 股（${(n / 100).toFixed(0)} 手）`,
    }),
    numberCol("amount", "成交额", (r) => r.amount, fmtAmount, { sortKey: "amount", rawTitle: (n) => `${n} 元` }),
    numberCol("volume_ratio", "量比", (r) => r.volume_ratio, (n) => n.toFixed(2)),
    numberCol("open_auction_amount", "竞价金额", (r) => r.open_auction_amount, fmtAmount, {
      sortKey: "open_auction_amount", headerTitle: "早盘集合竞价成交额", missingExtra: auctionMissingExtra, rawTitle: (n) => `${n} 元`,
    }),
    numberCol("close_auction_amount", "尾盘竞价金额", (r) => r.close_auction_amount, fmtAmount, {
      sortKey: "close_auction_amount", missingExtra: auctionMissingExtra, rawTitle: (n) => `${n} 元`,
    }),
    numberCol("auction_amount_ratio", "竞价占比%", (r) => r.auction_amount_ratio, fmtPercent, { missingExtra: auctionMissingExtra }),
    numberCol("float_mv", "流通市值", (r) => r.float_mv, fmtAmount, {
      sortKey: "float_mv", title: (row) => row.float_mv_source ? `流通市值来源：${row.float_mv_source}` : undefined,
    }),
    numberCol("total_mv", "总市值", (r) => r.total_mv, fmtAmount),
    textCol("industry", "行业", (r) => r.industry),
  ];

  if (pool === "all") {
    base.push(
      textCol("limit_rule", "涨跌停规则", (r) => r.limit_rule),
      absPctCol(),
    );
  } else if (pool === "zt") {
    base.push(
      boardsCol(),
      textCol("zt_stat", "几天几板", (r) => r.zt_stat),
      textCol("plate_type", "板型", (r) => r.plate_type),
      textCol("first_seal", "首封", (r) => finiteTimeText(r.first_seal), { sortKey: "first_seal", firstDir: "asc" }),
      textCol("last_seal", "末封", (r) => finiteTimeText(r.last_seal), { sortKey: "last_seal", firstDir: "asc" }),
      numberCol("open_times", "开板", (r) => r.open_times, fmtInt, { sortKey: "open_times" }),
      numberCol("seal_fund", "封单金额", (r) => r.seal_fund, fmtAmount, { sortKey: "seal_fund", rawTitle: (n) => `${n} 元` }),
      numberCol("seal_ratio", "封成比", (r) => r.seal_ratio, fmtPercent),
      numberCol("limit_up_amount", "涨停成交额", (r) => r.limit_up_amount, fmtAmount, { rawTitle: (n) => `${n} 元` }),
      reasonCol(pool),
    );
  } else if (pool === "zb") {
    base.push(
      prevBoardsCol(),
      textCol("first_seal", "首封", (r) => finiteTimeText(r.first_seal), { sortKey: "first_seal", firstDir: "asc" }),
      textCol("last_seal", "末封", (r) => finiteTimeText(r.last_seal), { sortKey: "last_seal", firstDir: "asc" }),
      numberCol("open_times", "开板次数", (r) => r.open_times, fmtInt, { sortKey: "open_times" }),
      numberCol("max_seal_fund", "封单额", (r) => r.max_seal_fund, fmtAmount, { rawTitle: (n) => `${n} 元` }),
      numberCol("seal_ratio", "封成比", (r) => r.seal_ratio, fmtPercent),
      numberCol("limit_up_amount", "涨停成交额", (r) => r.limit_up_amount, fmtAmount, { rawTitle: (n) => `${n} 元` }),
      reasonCol(pool),
    );
  } else if (pool === "dt") {
    base.push(
      numberCol("consecutive_down", "连续跌停", (r) => r.consecutive_down, fmtInt, { sortKey: "consecutive_down" }),
      textCol("first_seal", "首封", (r) => finiteTimeText(r.first_seal), { sortKey: "first_seal", firstDir: "asc", headerTitle: "首次跌停时间" }),
      textCol("last_seal", "末封", (r) => finiteTimeText(r.last_seal), { sortKey: "last_seal", firstDir: "asc", headerTitle: "最近跌停时间" }),
      numberCol("open_times", "开板次数", (r) => r.open_times, fmtInt, { sortKey: "open_times" }),
      numberCol("seal_fund", "封单金额", (r) => r.seal_fund, fmtAmount, { sortKey: "seal_fund", rawTitle: (n) => `${n} 元` }),
      numberCol("seal_ratio", "封成比", (r) => r.seal_ratio, fmtPercent),
      textCol("theme", "短线主题", (r) => r.theme),
      textCol("plate_type", "板型", (r) => r.plate_type),
      reasonCol(pool),
    );
  }

  return base;
}

/** 时间列统一交给 fmtTime；返回 null 让文本列显示「—」 */
function finiteTimeText(t: string | null | undefined): string | null {
  return t && t.trim() ? fmtTime(t) : null;
}

export function StockTable({ data, pool, filter, sort, onSort, onSelect, selectedCode }: {
  data: Pick<StockReviewResult, "rows" | "auction">;
  pool: PoolKey;
  filter: PoolFilter;
  sort: SortState | null;
  onSort?: (key: string, firstDir?: SortDir) => void;
  onSelect?: (row: StockReviewRow) => void;
  selectedCode?: string | null;
}) {
  const cols = columnsFor(pool);
  const auction: AuctionCoverage = data.auction ?? { covered: true, last_date: null, note: "" };
  const rows = data.rows ?? [];
  const sortHandler = onSort ?? (() => {});
  const empty = emptyText(pool, filter);
  const [scrollbarNear, setScrollbarNear] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch") return;
    const el = scrollRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nearRight = el.scrollHeight > el.clientHeight + 1 &&
      e.clientX >= rect.left && e.clientX <= rect.right && rect.right - e.clientX <= 28;
    const nearBottom = el.scrollWidth > el.clientWidth + 1 &&
      e.clientY >= rect.top && e.clientY <= rect.bottom && rect.bottom - e.clientY <= 28;
    setScrollbarNear(nearRight || nearBottom);
  };

  return (
    <div
      ref={scrollRef}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setScrollbarNear(false)}
      role="region"
      aria-label="个股复盘数据表（可横向滚动）"
      tabIndex={0}
      data-scrollbar-near={scrollbarNear ? "true" : "false"}
      className="pool-scroll max-h-[32rem] overflow-auto rounded-md border border-border/50"
    >
      <table className="pool-table w-full min-w-max text-[12px]" aria-label="个股复盘数据表">
        <thead className="sticky top-0 z-10 bg-card">
          <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
            {cols.map((col) => {
              const sticky = col.sticky ? "pool-sticky" : undefined;
              const thStyle = stickyStyle(col);
              if (col.sortKey) {
                return (
                  <SortTh
                    key={col.id} label={col.label} k={col.sortKey} firstDir={col.firstDir ?? "desc"}
                    sort={sort} onSort={sortHandler} right={col.align === "right"} title={col.headerTitle}
                    style={thStyle}
                    className={cn("whitespace-nowrap px-2 py-1.5 font-medium", sticky)}
                  />
                );
              }
              return (
                <th key={col.id} scope="col" style={thStyle} title={col.headerTitle}
                  className={cn("whitespace-nowrap px-2 py-1.5 font-medium", sticky, col.align === "right" && "text-right")}>
                  {col.label}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={cols.length} className="px-3 py-8 text-center text-xs text-muted-foreground">
                <span role="status">{empty}</span>
              </td>
            </tr>
          ) : rows.map((row, i) => {
            const code = row.code?.trim() ?? "";
            const selected = Boolean(selectedCode && code && selectedCode === code);
            const ctx: CellCtx = { selected, auction };
            const pick = () => { if (code) onSelect?.(row); };
            return (
              <tr
                key={`${code || "row"}-${i}`}
                tabIndex={code ? 0 : undefined}
                aria-current={selected ? "true" : undefined}
                data-selected={selected ? "true" : undefined}
                onClick={(e) => {
                  if ((e.target as Element | null)?.closest?.("a,button")) return;
                  pick();
                }}
                onKeyDown={(e) => {
                  if (!code || e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); }
                }}
                className={cn(
                  "cursor-pointer border-b border-border/30 align-top focus-visible:outline-2 focus-visible:outline-primary focus-visible:-outline-offset-2",
                  selected && "bg-primary/10",
                )}
              >
                {cols.map((col) => (
                  <td
                    key={col.id}
                    style={stickyStyle(col, selected)}
                    title={col.cellTitle?.(row, ctx)}
                    className={cn(
                      "whitespace-nowrap px-2 py-1.5",
                      col.sticky && "pool-sticky",
                      col.align === "right" && "text-right font-mono tabular-nums",
                    )}
                  >
                    {col.cell(row, ctx)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export interface StockReviewPanelProps {
  data: StockReviewResult;
  pool: PoolKey;
  filter: PoolFilter;
  pageSize: number;
  sort: SortState | null;
  selectedCode?: string | null;
  includeSt?: boolean;
  onPoolChange?: (pool: PoolKey) => void;
  onFilterChange?: (filter: PoolFilter) => void;
  onIncludeStChange?: (includeSt: boolean) => void;
  onSort?: (key: string, firstDir?: SortDir) => void;
  onSortReset?: () => void;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (n: number) => void;
  onSelect?: (row: StockReviewRow) => void;
  /** 顶部工具条右侧附加内容（如跳转到分时联动的链接） */
  toolbarExtra?: ReactNode;
}

/** 页面主体展示块：池页签 + 全市场筛选 + 竞价缺口 + 工具条 + 表格 + 分页 + gaps/source */
export function StockReviewPanel({
  data, pool, filter, pageSize, sort, selectedCode, includeSt = false,
  onPoolChange, onFilterChange, onIncludeStChange, onSort, onSortReset, onPageChange, onPageSizeChange, onSelect, toolbarExtra,
}: StockReviewPanelProps) {
  const counts = data.counts ?? { zt: 0, zb: 0, dt: 0, all: 0, up: 0, down: 0 };
  const gaps = Array.isArray(data.gaps) ? data.gaps : [];
  const cols = columnsFor(pool);
  const total = data.total ?? 0;
  const totalPages = Math.max(1, data.total_pages ?? 1);
  const currentPage = Math.min(Math.max(1, data.page ?? 1), totalPages);
  const activeLabel = sort ? (cols.find((c) => c.sortKey === sort.key)?.label ?? sort.key) : "";
  return (
    <div className="space-y-3" id="stock-review-panel" role="tabpanel"
      aria-labelledby={`stock-review-tab-${pool}`}>
      <div className="glass p-3">
        <div className="flex flex-wrap items-center gap-2">
          <PoolTabs value={pool} counts={counts} onChange={onPoolChange} />
          <button
            type="button"
            aria-pressed={includeSt}
            onClick={() => onIncludeStChange?.(!includeSt)}
            title="默认剔除 ST 股；选中后显示 ST 股（页签计数、筛选与分页同步包含 ST）"
            className={cn(
              "ml-auto inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
              includeSt
                ? "border-warning/50 bg-warning/15 font-medium text-warning"
                : "border-border/60 text-muted-foreground hover:border-warning/40 hover:text-foreground",
            )}
          >
            <BadgeAlert className="h-3.5 w-3.5" aria-hidden="true" />
            显示 ST
          </button>
        </div>
        {pool === "all" && <MarketFilter value={filter} counts={counts} onChange={onFilterChange} />}
      </div>

      {data.auction && !data.auction.covered && <AuctionNotice auction={data.auction} />}

      <div className="glass overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
          <span className="text-sm font-semibold">{POOL_LABEL[pool]}池</span>
          <Caliber text={STOCK_REVIEW_CALIBER} />
          <span role="status" className="text-[11px] tabular-nums text-muted-foreground">
            共 {total} 只{totalPages > 1 ? ` · 第 ${currentPage}/${totalPages} 页` : ""}
          </span>
          {sort ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              排序：<span className="text-foreground">{activeLabel}</span>{sort.dir === "desc" ? "降序" : "升序"}
            </span>
          ) : (
            <span className="text-[11px] text-muted-foreground">排序：默认</span>
          )}
          {sort && onSortReset && (
            <button type="button" onClick={onSortReset} title="恢复默认排序"
              className="inline-flex items-center gap-1 rounded-md border border-border/60 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground">
              <RotateCcw className="h-3 w-3" />恢复默认排序
            </button>
          )}
          {toolbarExtra}
          <label className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            每页
            <select
              value={pageSize}
              onChange={(e) => onPageSizeChange?.(Number(e.target.value))}
              aria-label="每页条数"
              className="h-7 rounded-md border border-border bg-background px-1.5 text-[11px] text-foreground focus:border-primary/60 focus:outline-none"
            >
              {STOCK_REVIEW_PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            条
          </label>
        </div>
        <div className="p-3">
          <StockTable data={data} pool={pool} filter={filter} sort={sort} onSort={onSort}
            onSelect={onSelect} selectedCode={selectedCode} />
        </div>
        {totalPages > 1 && (
          <div className="border-t border-border/60 px-3 py-2">
            <Pagination
              page={currentPage}
              pageCount={totalPages}
              total={total}
              pageSize={pageSize}
              onChange={(p) => onPageChange?.(p)}
              label="个股复盘分页"
            />
          </div>
        )}
        <div className="border-t border-border/60 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
          <p>
            <span className="text-muted-foreground/80">成交量单位：万手（1 手 = 100 股）；金额单位：元（按万 / 亿显示）；时间：HH:MM:SS。</span>
          </p>
          {gaps.length > 0 && <p role="status" className="mt-0.5 text-warning">⚠️ {gaps.join("；")}</p>}
          <p className="mt-0.5 text-muted-foreground/70">
            来源：{fmtText(data.source)}{data.generated_at ? ` · 生成于 ${data.generated_at}` : ""}
          </p>
        </div>
      </div>
    </div>
  );
}
