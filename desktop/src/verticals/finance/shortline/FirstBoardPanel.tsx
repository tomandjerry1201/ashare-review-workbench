/**
 * 涨停池 / 炸板池 / 跌停池(三池字段对齐展示;原「首板名单」升级为全部涨停股,按连板数从高到低排)。
 * 主字段以本地历史库(通达信)三池为主;缺失的流通市值 / 换手率 / 成交额 / 行业等由东财参考池或日线推导
 * 在展示层补齐(每个字段来源逐行列出,不写回通达信池表)。实时日走东财三池。
 * 保留旧的「问 AI」入口(把这只票的问题放进右侧 AI 输入框,用户看过再发)。
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { AlertCircle, Flame, RotateCcw, Search, Sparkles, TrendingDown, X } from "lucide-react";
import { useAiDraft } from "../../../core/ai/pageContext";
import { cn } from "@/lib/utils";
import { StockLink } from "@/components/StockLink";
import { Caliber } from "./Caliber";
import { EmptyState } from "@/components/ui/Feedback";
import { Pagination } from "@/components/ui/Pagination";
import { SortTh } from "@/components/ui/SortTh";
import { paginate } from "@/lib/pagination";
import { nextSort, sortRows, type SortDir, type SortState, type SortValue } from "@/lib/tableSort";
import { finite, hhmm, pctColor, safeArray, signed, yi } from "./format";
import type { FirstBoardResult, FirstBoardStock, PoolBlock, PoolStock } from "./types";

const CALIBER =
  "三池字段以本地历史库(通达信)zt_pool / zb_pool / dt_pool 为主,按通达信原始列展示;缺失字段(流通市值、换手率、成交额、行业等)仅在展示层补齐:优先取东财参考池 ref_eastmoney_pool(独立源表,带 source_id / fetched_at / raw_ref 溯源),缺失时用 daily 量价 / 换手率推导(流通市值 = 收盘 × 成交量 ÷ 换手率);补齐值不回写通达信池表,每行「字段来源」写明来源。\n" +
  "通达信涨停池原始「板型」为空时,展示层优先按当日日线 OHLC 形态推导:开盘=最高=最低=收盘→一字板;开盘=最高=收盘且最低<收盘→T字板;其余→换手板;缺 OHLC 时退回首次封板时间推导(集合竞价内首封→一字/T字,09:30 后首封→换手板)。来源记为「日线推导」或「通达信时间推导」,不回写原表。\n" +
  "涨停池显示全部涨停股,按连板次数从高到低排(同板按首封时间)。三池共用一套字段模型,但按池只展示适用列:炸板池不展示几天几板 / 板型 / 封单金额 / 涨停原因等涨停专属字段;跌停池不展示涨停成交额 / 涨停最大封单额 / 最新价等涨停字段,改展示连续跌停天数、首次 / 最近跌停时间、跌停打开次数、短线主题名称、封单金额 / 封单量 / 封成比等跌停字段。\n" +
  "「开板」为数据源记录的当日开板次数;0 表示未记录开板,不证明买盘强弱或持续性。\n" +
  "没收盘时名单是取数时点仍涨停 / 炸板 / 跌停的股票,还会变;收盘后才是最终名单。\n" +
  "「反包」= 连板数是 1,但近几天涨停过(断板后又涨停);连板数历史日读本地历史库通达信口径,实时读东财。\n" +
  "「行业」可能只有四个字 —— 是上游截断,不是这里显示不全。";

const SOURCE_SHORT: Record<string, string> = {
  tdx: "通达信",
  eastmoney_ref: "东财参考池",
  daily_derived: "日线推导",
  daily: "日线",
  stock_industry: "行业映射",
  eastmoney: "东财实时",
  tdx_derived: "通达信时间推导",
};
const FIELD_SHORT: Record<string, string> = {
  float_cap: "流通市值",
  turnover: "换手率",
  total_amount: "成交额",
  amount: "成交额",
  sector: "行业",
  first_seal: "首封",
  last_seal: "末封",
  open_times: "开板",
  boards: "连板",
  zt_stat: "几天几板",
  plate_type: "板型",
  is_st: "是否ST",
};

function pct(v?: number | null, digits = 2): string {
  const n = finite(v);
  return n == null ? "—" : `${n.toFixed(digits)}%`;
}

function shares(v?: number | null): string {
  const n = finite(v);
  if (n == null) return "—";
  if (Math.abs(n) >= 1e8) return `${(n / 1e8).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 亿股`;
  if (Math.abs(n) >= 1e4) return `${(n / 1e4).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 万股`;
  return `${n.toLocaleString("zh-CN")} 股`;
}

function legacyToPool(s: FirstBoardStock): PoolStock {
  return {
    code: s.code, name: s.name, board: s.board, market: "",
    boards: 1, label: s.label || "1板", rebound: s.rebound, zt_stat: null,
    plate_type: "", first_seal: s.first_seal || null, last_seal: null, open_times: s.broken_times,
    close: s.close, ret: s.ret, last_price: s.close, close_raw: s.close,
    amount: s.amount, amount_source: "", limit_amount: s.amount,
    turnover: null, turnover_source: "", float_cap: s.float_cap, float_cap_source: "",
    seal_fund: null, max_seal_fund: null, seal_ratio: null, seal_volume: null,
    reason: s.reason, reason_raw: s.reason, reason_detail: "", theme_name: "",
    sector: s.sector, is_st: false, pending_flag: null,
    data_source: "", fetched_at: null, updated_at: null, close_check: null,
    prev_boards: null,
    field_sources: {},
  };
}

function sourceSummary(row: PoolStock, labels: Record<string, string>): string {
  const entries = Object.entries(row.field_sources ?? {}).filter(([, v]) => v && v !== "tdx");
  if (!entries.length) return row.data_source || "—";
  const grouped = new Map<string, string[]>();
  for (const [field, src] of entries) {
    const key = labels[src] ?? SOURCE_SHORT[src] ?? src;
    const fields = grouped.get(key) ?? [];
    fields.push(FIELD_SHORT[field] ?? field);
    grouped.set(key, fields);
  }
  return [...grouped.entries()].map(([src, fields]) => `${src}:${[...new Set(fields)].join("、")}`).join("; ");
}

function srcTitle(row: PoolStock, labels: Record<string, string>): string {
  const parts = Object.entries(row.field_sources ?? {}).map(([field, src]) => `${FIELD_SHORT[field] ?? field}=${labels[src] ?? SOURCE_SHORT[src] ?? src}`);
  return [`主字段来源:${row.data_source || "—"}`, ...parts].join("\n");
}

/** 问 AI 这只票为什么涨停:只给已发生的客观数据,约束照 VA 原样(不预测个股、不给参与倾向) */
export function firstBoardPrompt(date: string, s: PoolStock | FirstBoardStock): string {
  const p: PoolStock = "open_times" in s ? s : legacyToPool(s);
  const reason = p.reason_raw || p.reason || "(暂缺,需要自查)";
  return `交易日(${date})A 股涨停股「${p.name}(${p.code})」的客观数据:\n` +
    `收盘价 ${finite(p.close) ?? "未知"} 元,当日涨幅 ${signed(p.ret)},首次封板时间 ${hhmm(p.first_seal)},` +
    `开板 ${p.open_times} 次,成交额 ${yi(p.amount)},流通市值 ${yi(p.float_cap)},` +
    `所属行业 ${p.sector || "未知"},涨停原因题材:${reason}。\n\n` +
    "请深入分析这只股票在该交易日涨停的原因:\n" +
    "1. 查询该交易日及之前的新闻研报,结合题材串说明可能驱动;源站归因不是公司确认事实,不得用之后的新闻倒推当天原因;没有查到就直接说「新闻研报尚未核实」。\n" +
    "2. 材料只有单股数据,不能据此判定整个题材板块强度、阶段、扩散或持续性。缺少同日板块广度、梯队和历史对照时写「板块证据不足」,不要猜测情绪性一日游或产业趋势。\n" +
    "3. 按「已知事实」「尚未核实」「后续核验条件」三段,每段最多三条,全文约 300 字。首次封板 09:25 属于开盘集合竞价,不能称连续竞价中的早盘承接;炸板 0 次仅说明数据源未记录开板,不证明买盘强弱或持续性。流通市值只报原值,缺少横截面比较不能自定大中小盘。\n" +
    "后续核验条件只写需要补查的公开资料和可观察变化,不写交易动作、个股参与倾向、点位、仓位或价格预测。" +
    "个股层面只陈述已经发生的客观数据与事实;方向与强弱判断做到题材板块层面为止,且必须有这个题材板块整体的证据。不预测个股涨跌,不推荐任何标的,不构成投资建议。这是约束,不必在答案中复述。";
}

type PoolKind = "zt" | "zb" | "dt";
interface PoolColumn { key: string; label: string; optional?: boolean; sortable?: boolean }

const POOL_TITLE: Record<PoolKind, string> = { zt: "涨停池", zb: "炸板池", dt: "跌停池" };
const PAGE_SIZES = [20, 50, 100] as const;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_ZT_SORT: SortState = { key: "boards", dir: "desc" };
/** 文字 / 时间列第一次点按升序更自然;数字列走 SortTh 默认降序 */
const ASC_FIRST_KEYS = new Set([
  "name", "market", "zt_stat", "plate_type", "first_seal", "last_seal",
  "reason", "reason_detail", "sector", "data_source", "pending_flag", "close_check", "field_sources",
]);
const columnFirstDir = (key: string): SortDir => ASC_FIRST_KEYS.has(key) ? "asc" : "desc";

/** 默认隐藏的扩展列(各池只取自己适用的部分,见 COLUMNS_BY_KIND)。 */
const OPTIONAL_COLUMNS = ["封单量", "是否ST", "更新时间", "待补标记", "抓取时间", "收盘校验", "字段来源"] as const;

const NAME_MARKET: PoolColumn[] = [{ key: "name", label: "名称" }, { key: "market", label: "市场" }];

/** 三池列按各自业务语义配置:不把涨停专属列硬塞给炸板 / 跌停池。 */
const COLUMNS_BY_KIND: Record<PoolKind, PoolColumn[]> = {
  zt: [
    ...NAME_MARKET,
    { key: "boards", label: "连板" },
    { key: "zt_stat", label: "几天几板" },
    { key: "plate_type", label: "板型" },
    { key: "first_seal", label: "首封" },
    { key: "last_seal", label: "末封" },
    { key: "open_times", label: "开板" },
    { key: "last_price", label: "最新价" },
    { key: "close", label: "当日收盘" },
    { key: "ret", label: "当日涨跌幅" },
    { key: "amount", label: "成交额" },
    { key: "turnover", label: "换手率" },
    { key: "float_cap", label: "流通市值" },
    { key: "limit_amount", label: "涨停成交额" },
    { key: "seal_fund", label: "封单金额" },
    { key: "seal_volume", label: "封单量", optional: true },
    { key: "seal_ratio", label: "封成比" },
    { key: "max_seal_fund", label: "涨停最大封单额" },
    { key: "reason", label: "涨停原因" },
    { key: "reason_detail", label: "原因揭秘" },
    { key: "sector", label: "行业" },
    { key: "is_st", label: "是否ST", optional: true },
    { key: "data_source", label: "数据源" },
    { key: "updated_at", label: "更新时间", optional: true },
    { key: "pending_flag", label: "待补标记", optional: true },
    { key: "fetched_at", label: "抓取时间", optional: true },
    { key: "close_check", label: "收盘校验", optional: true },
    { key: "field_sources", label: "字段来源", optional: true },
    { key: "action", label: "", sortable: false },
  ],
  zb: [
    ...NAME_MARKET,
    { key: "prev_boards", label: "昨日板数" },
    { key: "first_seal", label: "首封" },
    { key: "last_seal", label: "末封" },
    { key: "open_times", label: "开板次数" },
    { key: "last_price", label: "最新价" },
    { key: "close", label: "当日收盘" },
    { key: "ret", label: "当日涨跌幅" },
    { key: "amount", label: "成交额" },
    { key: "turnover", label: "换手率" },
    { key: "float_cap", label: "流通市值" },
    { key: "limit_amount", label: "涨停成交额" },
    { key: "max_seal_fund", label: "涨停最大封单额" },
    { key: "reason_detail", label: "原因揭秘" },
    { key: "sector", label: "行业" },
    { key: "data_source", label: "数据源" },
    { key: "updated_at", label: "更新时间", optional: true },
    { key: "pending_flag", label: "待补标记", optional: true },
    { key: "fetched_at", label: "抓取时间", optional: true },
    { key: "field_sources", label: "字段来源", optional: true },
  ],
  dt: [
    ...NAME_MARKET,
    { key: "boards", label: "连续跌停天数" },
    { key: "plate_type", label: "板型" },
    { key: "first_seal", label: "首次跌停" },
    { key: "last_seal", label: "最近跌停" },
    { key: "open_times", label: "跌停打开次数" },
    { key: "close", label: "收盘价" },
    { key: "ret", label: "涨跌幅" },
    { key: "amount", label: "成交额" },
    { key: "turnover", label: "换手率" },
    { key: "float_cap", label: "流通市值" },
    { key: "seal_fund", label: "封单金额" },
    { key: "seal_volume", label: "封单量", optional: true },
    { key: "seal_ratio", label: "封成比" },
    { key: "reason", label: "短线主题名称" },
    { key: "reason_detail", label: "原因揭秘" },
    { key: "sector", label: "行业" },
    { key: "is_st", label: "是否ST", optional: true },
    { key: "data_source", label: "数据源" },
    { key: "fetched_at", label: "抓取时间", optional: true },
    { key: "field_sources", label: "字段来源", optional: true },
  ],
};

function srcLabel(key: string, labels: Record<string, string>): string | undefined {
  if (!key) return undefined;
  return labels[key] ?? SOURCE_SHORT[key] ?? key;
}

function poolCellClass(key: string, s: PoolStock): string {
  switch (key) {
    case "name": return "whitespace-nowrap px-2 py-1.5";
    case "boards": case "prev_boards": return "whitespace-nowrap px-2 py-1.5 font-mono";
    case "last_price": case "close": return "px-2 py-1.5 font-mono";
    case "ret": return cn("px-2 py-1.5 font-mono", pctColor(s.ret));
    case "seal_fund": case "seal_ratio": return "whitespace-nowrap px-2 py-1.5 font-mono";
    case "open_times": return "whitespace-nowrap px-2 py-1.5 font-mono";
    case "reason": return "max-w-48 px-2 py-1.5 text-[11px]";
    case "reason_detail": return "max-w-64 px-2 py-1.5 text-[11px] text-muted-foreground";
    case "field_sources": return "max-w-56 px-2 py-1.5 text-[10px] text-muted-foreground";
    case "action": return "whitespace-nowrap px-2 py-1.5 text-right";
    case "market": case "zt_stat": case "plate_type": case "first_seal": case "last_seal":
    case "amount": case "turnover": case "float_cap": case "limit_amount": case "max_seal_fund":
    case "seal_volume": case "sector": case "data_source": case "updated_at": case "pending_flag":
    case "fetched_at": case "close_check":
      return "whitespace-nowrap px-2 py-1.5 font-mono text-muted-foreground";
    default:
      return "whitespace-nowrap px-2 py-1.5 text-[11px] text-muted-foreground";
  }
}

/** 展示层去掉与池名重复的板型后缀:涨停池去掉「(涨停)」,跌停池去掉「(跌停)」;不改原始值 */
function displayPlateType(value: string, kind: PoolKind): string {
  const raw = value.trim();
  if (!raw) return "";
  const suffix = kind === "zt" ? "涨停" : kind === "dt" ? "跌停" : "";
  if (!suffix) return raw;
  return raw.replace(new RegExp(`\\s*[（(]${suffix}[）)]\\s*$`), "").trim() || raw;
}

function poolCellTitle(key: string, s: PoolStock, labels: Record<string, string>, kind: PoolKind): string | undefined {
  switch (key) {
    case "amount": return s.amount_source ? `来源:${srcLabel(s.amount_source, labels)}` : undefined;
    case "turnover": return s.turnover_source ? `来源:${srcLabel(s.turnover_source, labels)}` : undefined;
    case "float_cap": return s.float_cap_source ? `来源:${srcLabel(s.float_cap_source, labels)}` : undefined;
    case "plate_type": {
      const src = s.field_sources?.plate_type;
      return src ? `来源:${srcLabel(src, labels)}（${displayPlateType(s.plate_type, kind)}）` : undefined;
    }
    case "reason": return s.reason_raw || s.reason || s.theme_name || undefined;
    case "reason_detail": return s.reason_detail || undefined;
    case "field_sources": return srcTitle(s, labels);
    default: return undefined;
  }
}

function poolCellContent(key: string, s: PoolStock, kind: PoolKind, date: string, draft: ((text: string) => void) | null, labels: Record<string, string>): ReactNode {
  switch (key) {
    case "name":
      return (
        <>
          {s.name && <StockLink symbol={s.code} name={s.name} className="font-medium">{s.name}</StockLink>}{" "}
          <StockLink symbol={s.code} name={s.code} className="text-[10px] text-muted-foreground">{s.code}</StockLink>
          {s.rebound && <span className="ml-1 rounded bg-warning/15 px-1 text-[10px] font-bold text-warning">反包</span>}
          {s.board && s.board !== "10cm" && <span className="ml-1 text-[10px] text-muted-foreground">{s.board}</span>}
        </>
      );
    case "market": return s.market || "—";
    case "boards": return s.boards != null ? (s.label || `${s.boards}${kind === "dt" ? "连跌" : "板"}`) : (s.label || "—");
    case "prev_boards": return s.prev_boards != null ? `${s.prev_boards}板` : "—";
    case "zt_stat": return s.zt_stat ?? "—";
    case "plate_type": return displayPlateType(s.plate_type, kind) || "—";
    case "first_seal": return hhmm(s.first_seal);
    case "last_seal": return hhmm(s.last_seal);
    case "open_times": return s.open_times > 0 ? <span className="text-warning">{s.open_times} 次</span> : <span className="text-muted-foreground">0</span>;
    case "last_price": return finite(s.last_price) ?? "—";
    case "close": return finite(s.close_raw ?? s.close) ?? "—";
    case "ret": return signed(s.ret);
    case "amount": return yi(s.amount);
    case "turnover": return pct(s.turnover);
    case "float_cap": return yi(s.float_cap);
    case "limit_amount": return yi(s.limit_amount);
    case "seal_fund": return yi(s.seal_fund);
    case "seal_volume": return shares(s.seal_volume);
    case "seal_ratio": return pct(s.seal_ratio);
    case "max_seal_fund": return yi(s.max_seal_fund);
    case "reason": {
      const text = kind === "dt" ? (s.theme_name || s.reason_raw || s.reason) : (s.reason_raw || s.reason);
      return text || <span className="text-muted-foreground">—</span>;
    }
    case "reason_detail": return s.reason_detail ? <span className="line-clamp-2">{s.reason_detail}</span> : "—";
    case "sector": return s.sector || "—";
    case "is_st": return s.is_st ? "是" : "否";
    case "data_source": return s.data_source || "—";
    case "updated_at": return s.updated_at || "—";
    case "pending_flag": return s.pending_flag || "—";
    case "fetched_at": return s.fetched_at || "—";
    case "close_check": return s.close_check || "—";
    case "field_sources": return sourceSummary(s, labels);
    case "action":
      return kind === "zt" && draft ? (
        <button type="button" onClick={() => draft(firstBoardPrompt(date, s))} aria-label={`问 AI:${s.name}为什么涨停`} title="把这只票的问题放进右侧 AI 输入框,看过再发"
          className="inline-flex items-center gap-1 rounded-md border border-primary/40 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/10">
          <Sparkles className="h-3 w-3" /> 问 AI
        </button>
      ) : null;
    default: return "—";
  }
}

/** 排序取值:和单元格显示同一口径;缺失值由 sortRows 统一排最后,不参与大小比较 */
function poolSortValue(s: PoolStock, key: string, kind: PoolKind, labels: Record<string, string>): SortValue {
  switch (key) {
    case "name": return s.name || s.code;
    case "market": return s.market;
    case "boards": return s.boards;
    case "prev_boards": return s.prev_boards;
    case "zt_stat": return s.zt_stat;
    case "plate_type": return s.plate_type;
    case "first_seal": return s.first_seal;
    case "last_seal": return s.last_seal;
    case "open_times": return s.open_times;
    case "last_price": return s.last_price;
    case "close": return s.close_raw ?? s.close;
    case "ret": return s.ret;
    case "amount": return s.amount;
    case "turnover": return s.turnover;
    case "float_cap": return s.float_cap;
    case "limit_amount": return s.limit_amount;
    case "seal_fund": return s.seal_fund;
    case "seal_volume": return s.seal_volume;
    case "seal_ratio": return s.seal_ratio;
    case "max_seal_fund": return s.max_seal_fund;
    case "reason": return kind === "dt" ? (s.theme_name || s.reason_raw || s.reason) : (s.reason_raw || s.reason);
    case "reason_detail": return s.reason_detail;
    case "sector": return s.sector;
    case "is_st": return s.is_st ? 1 : 0;
    case "data_source": return s.data_source;
    case "updated_at": return s.updated_at;
    case "pending_flag": return s.pending_flag;
    case "fetched_at": return s.fetched_at;
    case "close_check": return s.close_check;
    case "field_sources": return sourceSummary(s, labels);
    default: return null;
  }
}

export function sortPoolRows(
  rows: readonly PoolStock[], kind: PoolKind, sort: SortState | null, labels: Record<string, string> = {},
): PoolStock[] {
  return sortRows(rows, sort, (row, key) => poolSortValue(row, key, kind, labels));
}

/** 全表搜索:名称 / 代码 / 市场 / 板型 / 题材 / 行业 / 来源等;大小写不敏感 */
function poolSearchText(s: PoolStock, kind: PoolKind, labels: Record<string, string>): string {
  const reason = kind === "dt" ? (s.theme_name || s.reason_raw || s.reason) : (s.reason_raw || s.reason);
  return [
    s.name, s.code, s.market, s.board, s.label, s.zt_stat, s.plate_type,
    reason, s.theme_name, s.reason_detail, s.sector, s.data_source, s.pending_flag, s.close_check,
    s.boards != null ? `${s.boards}板` : null,
    s.prev_boards != null ? `${s.prev_boards}板` : null,
    s.first_seal ? `${s.first_seal} ${hhmm(s.first_seal)}` : null,
    s.last_seal ? `${s.last_seal} ${hhmm(s.last_seal)}` : null,
    s.is_st ? "ST" : null, sourceSummary(s, labels),
  ].filter(Boolean).join(" ").toLowerCase();
}

export function filterPoolRows(
  rows: readonly PoolStock[], query: string, kind: PoolKind = "zt", labels: Record<string, string> = {},
): PoolStock[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((row) => poolSearchText(row, kind, labels).includes(q));
}

function PoolTable({ rows, kind, date, draft, labels, showExtra }: {
  rows: PoolStock[]; kind: PoolKind; date: string;
  draft: ((text: string) => void) | null; labels: Record<string, string>; showExtra: boolean;
}) {
  const columns = COLUMNS_BY_KIND[kind].filter((c) => !c.optional || showExtra);
  const title = POOL_TITLE[kind];
  const [sort, setSort] = useState<SortState | null>(null);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [scrollbarNear, setScrollbarNear] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // 换日期 / 换池时恢复首屏状态(排序、搜索、分页都从头再来)
  useEffect(() => {
    setSort(null);
    setQuery("");
    setPage(1);
    setPageSize(DEFAULT_PAGE_SIZE);
    setScrollbarNear(false);
  }, [kind, date]);

  // 涨停池默认按连板降序;其他池默认保持接口原顺序。排序中的列被收起来时也退回默认。
  const activeSort = sort && columns.some((c) => c.key === sort.key && c.sortable !== false)
    ? sort
    : kind === "zt" ? DEFAULT_ZT_SORT : null;
  const filtered = useMemo(() => filterPoolRows(rows, query, kind, labels), [rows, query, kind, labels]);
  const sorted = useMemo(() => sortPoolRows(filtered, kind, activeSort, labels), [filtered, kind, activeSort, labels]);
  const pageData = paginate(sorted, page, pageSize);
  const activeLabel = activeSort ? (COLUMNS_BY_KIND[kind].find((c) => c.key === activeSort.key)?.label ?? activeSort.key) : "";
  const isDefaultSort = kind === "zt"
    ? activeSort?.key === "boards" && activeSort.dir === "desc"
    : activeSort == null;

  const changeSort = (key: string, firstDir: SortDir = "desc") => {
    setSort(nextSort(activeSort, key, firstDir));
    setPage(1);
  };
  const resetSort = () => { setSort(null); setPage(1); };
  const changeQuery = (value: string) => { setQuery(value); setPage(1); };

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
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative block w-full sm:w-64">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70" />
          <input
            type="text"
            inputMode="search"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            placeholder="搜索名称 / 代码 / 题材 / 行业…"
            aria-label={`在${title}中搜索`}
            className="h-7 w-full rounded-md border border-border bg-background/60 pl-8 pr-7 text-[11px] text-foreground placeholder:text-muted-foreground/70 focus:border-primary/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          />
          {query && (
            <button
              type="button"
              onClick={() => changeQuery("")}
              aria-label={`清空${title}搜索`}
              title="清空搜索"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </label>
        <span role="status" className="text-[11px] tabular-nums text-muted-foreground">
          {query.trim() ? `匹配 ${filtered.length} / ${rows.length} 只` : `共 ${rows.length} 只`}
          {pageData.pageCount > 1 ? ` · 第 ${pageData.page}/${pageData.pageCount} 页` : ""}
        </span>
        {activeSort && (
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            排序:<span className="text-foreground">{activeLabel}</span>{activeSort.dir === "desc" ? "降序" : "升序"}
          </span>
        )}
        {!isDefaultSort && (
          <button
            type="button"
            onClick={resetSort}
            title={kind === "zt" ? "恢复默认排序（连板从高到低）" : "恢复原始顺序"}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <RotateCcw className="h-3 w-3" />恢复默认排序
          </button>
        )}
        <label className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          每页
          <select
            value={pageSize}
            onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
            aria-label={`${title}每页条数`}
            className="h-7 rounded-md border border-border bg-background px-1.5 text-[11px] text-foreground focus:border-primary/60 focus:outline-none"
          >
            {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          条
        </label>
      </div>
      <div
        ref={scrollRef}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setScrollbarNear(false)}
        data-scrollbar-near={scrollbarNear ? "true" : "false"}
        className="pool-scroll max-h-[32rem] overflow-auto rounded-md border border-border/50"
      >
        <table className="pool-table w-full min-w-max text-[12px]" aria-label={`${title}表格`}>
          <thead className="sticky top-0 z-10 bg-card">
            <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
              {columns.map((c) => {
                const sticky = c.key === "name" ? "pool-sticky" : undefined;
                if (c.sortable === false) {
                  return <th key={c.key} scope="col" className={cn("whitespace-nowrap px-2 py-1.5 font-medium", sticky)}>{c.label}</th>;
                }
                return (
                  <SortTh
                    key={c.key}
                    label={c.label}
                    k={c.key}
                    sort={activeSort}
                    onSort={changeSort}
                    firstDir={columnFirstDir(c.key)}
                    className={cn("whitespace-nowrap px-2 py-1.5 font-medium", sticky)}
                  />
                );
              })}
            </tr>
          </thead>
          <tbody>
            {pageData.rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-3 py-8 text-center text-xs text-muted-foreground">
                  没有匹配「{query.trim()}」的股票
                  <button type="button" onClick={() => changeQuery("")} className="ml-2 text-primary underline-offset-2 hover:underline">
                    清空搜索
                  </button>
                </td>
              </tr>
            ) : pageData.rows.map((s) => (
              <tr key={`${kind}-${s.code}`} className="border-b border-border/30 align-top">
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={cn(poolCellClass(c.key, s), c.key === "name" && "pool-sticky")}
                    title={poolCellTitle(c.key, s, labels, kind)}
                  >
                    {poolCellContent(c.key, s, kind, date, draft, labels)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination
        page={pageData.page}
        pageCount={pageData.pageCount}
        total={sorted.length}
        pageSize={pageSize}
        onChange={setPage}
        label={`${title}分页`}
      />
    </div>
  );
}

function PoolSection({ id, title, block, kind, date, draft, labels, emptyText, icon, countText, showExtra }: {
  id: string; title: string; block: PoolBlock | undefined; kind: "zt" | "zb" | "dt";
  date: string; draft: ((text: string) => void) | null; labels: Record<string, string>;
  emptyText: string; icon: ReactNode; countText?: string; showExtra: boolean;
}) {
  const rows = safeArray<PoolStock>(block?.stocks);
  const sorted = kind === "zt"
    ? [...rows].sort((a, b) => (b.boards ?? 0) - (a.boards ?? 0) || String(a.first_seal ?? "999999").localeCompare(String(b.first_seal ?? "999999")) || a.code.localeCompare(b.code))
    : rows;
  const available = block?.available === true;
  return (
    <div id={id} className="glass p-4 scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        {icon}
        <h3 className="text-sm font-semibold">{title}</h3>
        <Caliber text={CALIBER} />
        {block && (
          <span className="text-xs text-muted-foreground">
            {countText ?? `共 ${block.count ?? rows.length} 只`}
          </span>
        )}
      </div>
      {!available ? (
        <EmptyState compact icon={Flame} title={`${title}没取到:${block ? (block.reason || "原因不明") : "结果里没有返回这一块(刷新后重取)"}`} />
      ) : rows.length === 0 ? (
        <EmptyState compact icon={Flame} title={emptyText} />
      ) : (
        <PoolTable rows={sorted} kind={kind} date={date} draft={draft} labels={labels} showExtra={showExtra} />
      )}
    </div>
  );
}

export function FirstBoardPanel({ fb, defaultShowExtra = false }: { fb: FirstBoardResult; defaultShowExtra?: boolean }) {
  const draft = useAiDraft();
  const [showExtra, setShowExtra] = useState(defaultShowExtra);
  const labels = { ...(fb.source_labels ?? {}), ...SOURCE_SHORT };
  const ztBlock: PoolBlock = fb.pools?.limit_up ?? {
    available: fb.available,
    count: fb.stocks?.length ?? fb.total_limit_up ?? 0,
    reason: fb.reason,
    stocks: safeArray<FirstBoardStock>(fb.stocks).map(legacyToPool),
  };
  const ztRows = safeArray<PoolStock>(ztBlock.stocks);
  const ztCountText = `涨停 ${fb.total_limit_up ?? ztBlock.count ?? ztRows.length} 家 · 首板 ${fb.first_count ?? "—"} 家` +
    ((fb.rebound_count ?? 0) > 0 ? `(其中反包 ${fb.rebound_count})` : "");
  return (
    <div className="space-y-4">
      <div id="shortline-pool-zt" className="glass p-4 scroll-mt-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Flame className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold">涨停池</h3>
          <Caliber text={CALIBER} />
          <span className="text-xs text-muted-foreground">{ztCountText}</span>
          <label
            className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
            title={`默认隐藏这些扩展列，勾选后显示：${OPTIONAL_COLUMNS.join("、")}`}
          >
            <input
              type="checkbox"
              className="h-3 w-3 accent-primary"
              checked={showExtra}
              onChange={(e) => setShowExtra(e.target.checked)}
            />
            <span>显示扩展字段（{OPTIONAL_COLUMNS.join(" / ")}）</span>
          </label>
        </div>
        {fb.reason_note && (
          <p className="mb-2 flex items-start gap-1.5 text-[11px] text-muted-foreground">
            <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" /> 涨停原因:{fb.reason_note}
          </p>
        )}
        {fb.pool_source_note && (
          <p className="mb-2 flex items-start gap-1.5 text-[11px] text-muted-foreground">
            <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" /> 数据来源:{fb.pool_source_note}
          </p>
        )}
        {ztBlock.available === false ? (
          <EmptyState compact icon={Flame} title={`涨停池没取到:${ztBlock.reason || "原因不明"}`} />
        ) : ztRows.length === 0 ? (
          <EmptyState compact icon={Flame} title="这一天没有涨停股" />
        ) : (
          <PoolTable
            rows={[...ztRows].sort((a, b) => (b.boards ?? 0) - (a.boards ?? 0) || String(a.first_seal ?? "999999").localeCompare(String(b.first_seal ?? "999999")) || a.code.localeCompare(b.code))}
            kind="zt" date={fb.date} draft={draft} labels={labels} showExtra={showExtra}
          />
        )}
      </div>
      <PoolSection id="shortline-pool-zb" title="炸板池" block={fb.pools?.broken} kind="zb"
        date={fb.date} draft={draft} labels={labels} emptyText="这一天没有炸板股" showExtra={showExtra}
        icon={<AlertCircle className="h-4 w-4 text-warning" />} />
      <PoolSection id="shortline-pool-dt" title="跌停池" block={fb.pools?.limit_down} kind="dt"
        date={fb.date} draft={draft} labels={labels} emptyText="这一天没有跌停股" showExtra={showExtra}
        icon={<TrendingDown className="h-4 w-4 text-success" />} />
    </div>
  );
}
