/**
 * 涨停分档:复盘那天的涨停股按行业归类,和前两个交易日比,按只数分四档,让复盘先看集中的、再看零散的。
 *
 * 🔴 只数是事实,档位是按只数的固定规则分的:不判断能不能持续、不预测、不排名个股。
 *    「连续集中」= 今天同一行业 ≥ 3 只、前两个交易日每天也 ≥ 2 只;其余见 TIERS。
 *
 * 来源按实际路径区分:
 *   - 已定稿历史日:涨停池来自本地 DuckDB(通达信口径 zt_pool),行业来自 stock_industry 映射
 *     (valid_from/valid_to 有效期;同花顺行业 > 申万一级 > 证监会月度;缺覆盖为空/未分类);
 *   - 实时/未覆盖日:涨停池与行业来自东财 push2ex(hybk;实时口径未排除 ST,未定稿)。
 * 同花顺强势股题材标签(只取今天涨停的那几只)始终是外部源;前两个交易日的日期来自本地交易日历或上证A股指数日 K。
 * 每个行业里的个股按 连板数 → 首次封板时间 → 代码 排,排第一的就是这个行业今天的「最高板」(固定规则,不是推荐);
 * 界面另按连板数数出梯队(几只首板、几只 2 板…),看这个行业是只有一只孤零零的高标,还是有一层层跟着的。
 * 没做的:板块内「头号股贡献占比」(按市值的龙头集中度)—— 要板块成分和市值全表,东财列表接口 2026-09 起取不到。
 */
import { localClock } from "../notify.ts";
import { fetchEndpoint, ServiceError, type ServiceContext } from "../service.ts";
import { klineBars } from "./abnormal.ts";
import { readRawDoc } from "./candidates.ts";
import { historyCoverage, historyTradingWindow } from "./history_store.ts";
import { loadIndustryCoverage, preloadHistoryDays, readHistoryPoolDoc } from "./history_derived.ts";
import { isDuckDbHistoryEnabled } from "./history_duckdb.ts";
import { loadHistoryPolicy, type HistoryTableName } from "./history_policy.ts";
import { SCHEDULE_TZ, failedNote } from "./schedule.ts";

export type TierId = "mainline" | "today" | "scattered" | "single";

export const TIERS: { id: TierId; label: string; rule: string }[] = [
  { id: "mainline", label: "连续集中", rule: "今天同一行业 ≥ 3 只涨停,前两个交易日每天也 ≥ 2 只" },
  { id: "today", label: "今天集中", rule: "今天同一行业 ≥ 3 只涨停,前两个交易日不是每天都 ≥ 2 只" },
  { id: "scattered", label: "零散", rule: "今天同一行业 2 只涨停" },
  { id: "single", label: "单只", rule: "今天这个行业只有 1 只涨停" },
];

export interface ZtStock {
  symbol: string; name: string; industry: string; boards: number | null;
  /** 首次封板时间 HH:MM:SS(东财 fbt);没有或格式不对是 null。同样连板数时,封得早的排前面 */
  first_seal?: string | null;
  /** 炸板次数(东财 zbc):涨停池里是封住前炸开过几次,炸板池里是当天炸了几次;没有或不合法是 null */
  broken_times?: number | null;
}
export interface TierStock extends ZtStock { tags: string[] }
export interface TierGroup {
  industry: string;
  tier: TierId;
  today: number;
  /** 前一、前二个交易日同一行业的涨停只数;没取到是 null */
  prev: [number | null, number | null];
  stocks: TierStock[];
  /** 这几只的同花顺题材标签里出现最多的(最多 3 个) */
  tags: { tag: string; count: number }[];
  note: string;
}

export interface ReviewTiersResult {
  date: string;
  prev_dates: [string | null, string | null];
  /** 今天涨停池里的只数;没取到是 null */
  total: number | null;
  groups: TierGroup[];
  tiers: { id: TierId; label: string; rule: string; industries: number; stocks: number }[];
  fetched_at: string | null;
  cached: boolean;
  generated_at: string;
  gaps: string[];
  source: string;
  /** 口径提示(实时口径未排除 ST、外部题材标签、历史行业映射缺失等) */
  notes?: string[];
  /** true = 实时/未覆盖 provisional;false = 已定稿本地历史库 */
  provisional?: boolean;
}

export const TIERS_SOURCE_HISTORY = "本地历史库（通达信涨停池 + stock_industry 行业映射）";
export const TIERS_SOURCE_LIVE = "东财涨停池/行业（实时，未定稿）；实时东财口径（未排除 ST，未定稿）";
/** @deprecated 来源已按实际路径动态给出;保留实时口径别名,兼容旧导入 */
export const TIERS_SOURCE = TIERS_SOURCE_LIVE;
export const UNCLASSIFIED = "未分类";
/** 当天的池盘中会变:缓存最多用 5 分钟;过去的日子收盘后就不变了 */
const TODAY_MAX_AGE_MS = 5 * 60 * 1000;
const PAST_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const CLOSE_HM = "15:05";

/** 东财 fbt 是 HMMSS 的整数(92500 = 09:25:00);集合竞价到收盘以外、或分秒不合法的给 null */
export function sealTime(v: unknown): string | null {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 91500 || v > 150000) return null;
  const s = String(v).padStart(6, "0");
  const [h, m, sec] = [Number(s.slice(0, 2)), Number(s.slice(2, 4)), Number(s.slice(4))];
  return m > 59 || sec > 59 || h > 15 ? null : `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4)}`;
}

/** 东财涨停池原始文件 → 每只;池是 null(盘前 / 休市 / 日期不对)返回 null */
export function parsePool(doc: unknown): ZtStock[] | null {
  const pool = (doc as { data?: { pool?: unknown } } | null)?.data?.pool;
  if (!Array.isArray(pool)) return null;
  const out: ZtStock[] = [];
  const seen = new Set<string>();
  for (const r of pool as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const symbol = typeof r.c === "string" && /^\d{6}$/.test(r.c) ? r.c : "";
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    const industry = typeof r.hybk === "string" && r.hybk.trim() ? r.hybk.trim() : UNCLASSIFIED;
    const boards = typeof r.lbc === "number" && Number.isInteger(r.lbc) && r.lbc >= 1 ? r.lbc : null;
    const broken_times = typeof r.zbc === "number" && Number.isInteger(r.zbc) && r.zbc >= 0 ? r.zbc : null;
    out.push({ symbol, name: typeof r.n === "string" ? r.n.replace(/\s/g, "") : "", industry, boards, first_seal: sealTime(r.fbt), broken_times });
  }
  return out;
}

/** 同花顺强势股原始文件 → 代码 → 题材标签(「A+B+C」拆开) */
export function parseReasons(doc: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = (doc as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return out;
  for (const r of rows as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.code !== "string" || typeof r.reason !== "string") continue;
    const tags = [...new Set(r.reason.split("+").map((t) => t.trim()).filter(Boolean))];
    if (tags.length && !out.has(r.code)) out.set(r.code, tags);
  }
  return out;
}

export function tierOf(today: number, prev: [number | null, number | null]): TierId {
  if (today >= 3) return prev.every((p) => p !== null && p >= 2) ? "mainline" : "today";
  return today === 2 ? "scattered" : "single";
}

const countBy = (stocks: ZtStock[] | null) => {
  if (!stocks) return null;
  const m = new Map<string, number>();
  for (const s of stocks) m.set(s.industry, (m.get(s.industry) ?? 0) + 1);
  return m;
};

/** 按只数分档;排序:档位 → 今天只数多的在前 → 行业名 */
export function buildTiers(today: ZtStock[], prev: [ZtStock[] | null, ZtStock[] | null], reasons: Map<string, string[]>): TierGroup[] {
  const p1 = countBy(prev[0]);
  const p2 = countBy(prev[1]);
  const by = new Map<string, ZtStock[]>();
  for (const s of today) by.set(s.industry, [...(by.get(s.industry) ?? []), s]);
  const order = new Map(TIERS.map((t, i) => [t.id, i] as const));
  const groups: TierGroup[] = [...by.entries()].map(([industry, list]) => {
    const prevCounts: [number | null, number | null] = [p1 ? p1.get(industry) ?? 0 : null, p2 ? p2.get(industry) ?? 0 : null];
    const tier = tierOf(list.length, prevCounts);
    const stocks = [...list]
      // 连板多的在前;一样多时首封早的在前(没有首封时间的排后);再按代码,保证可复算
      .sort((a, b) => (b.boards ?? 0) - (a.boards ?? 0) || (a.first_seal ?? "99").localeCompare(b.first_seal ?? "99") || a.symbol.localeCompare(b.symbol))
      .map((s) => ({ ...s, tags: reasons.get(s.symbol) ?? [] }));
    const freq = new Map<string, number>();
    for (const s of stocks) for (const t of s.tags) freq.set(t, (freq.get(t) ?? 0) + 1);
    const tags = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([tag, count]) => ({ tag, count }));
    const note = list.length >= 3 && prevCounts.some((p) => p === null) ? "前两个交易日的涨停池没取全,分不出是不是连续" : "";
    return { industry, tier, today: list.length, prev: prevCounts, stocks, tags, note };
  });
  return groups.sort((a, b) => order.get(a.tier)! - order.get(b.tier)! || b.today - a.today || a.industry.localeCompare(b.industry, "zh-CN"));
}

const compact = (d: string) => d.replace(/-/g, "");

export async function reviewTiers(ctx: ServiceContext, query: Record<string, string>, signal: AbortSignal, now = new Date()): Promise<ReviewTiersResult> {
  const date = query.date ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    throw new ServiceError("bad_query", "date 要写成 YYYY-MM-DD");
  }
  if (query.refresh !== undefined && query.refresh !== "1") throw new ServiceError("bad_query", "refresh 只能是 1");
  const clock = localClock(now, SCHEDULE_TZ);
  const gaps: string[] = [];
  const fetchedAt: string[] = [];
  let cached = false;
  const duckOn = isDuckDbHistoryEnabled();
  const cov = duckOn ? await historyCoverage(ctx.dataRoot) : null;
  const poolTables: HistoryTableName[] = ["daily", "zt_pool"];
  const policy = duckOn ? await loadHistoryPolicy(poolTables, now, { ...(signal ? { signal } : {}), referenceNow: now }) : null;
  const historyCovers = (day: string): boolean =>
    Boolean(cov?.available && cov.min_date && cov.max_date && day >= cov.min_date && day <= cov.max_date);

  /** 取一个端点;缓存是那天收盘前取的(池还没定)就重新取 */
  const get = async (endpoint: string, args: Record<string, unknown>, day: string, symbol?: string) => {
    const fresh = query.refresh === "1" && day === date;
    const live = day >= clock.day;
    const consistency = fresh ? { mode: "fresh" as const } : { mode: "prefer_cache" as const, max_age_ms: live ? TODAY_MAX_AGE_MS : PAST_MAX_AGE_MS };
    let r = await fetchEndpoint(ctx, { endpoint, symbol, args, consistency, signal });
    if (r.cached && !live) {
      const at = localClock(new Date(r.fetched_at), SCHEDULE_TZ);
      if (at.day < day || (at.day === day && at.hm < CLOSE_HM)) r = await fetchEndpoint(ctx, { endpoint, symbol, args, consistency: { mode: "fresh" }, signal });
    }
    return r;
  };
  const docOf = (r: { envelope: unknown; out_dir: string }) => {
    const evs = (r.envelope as { evidence?: { raw_ref?: unknown }[] })?.evidence;
    const ref = (Array.isArray(evs) ? evs : []).map((e) => (typeof e?.raw_ref === "string" ? e.raw_ref : "")).find(Boolean);
    return ref ? readRawDoc(ctx, r.out_dir, ref) : null;
  };
  interface PoolLoad {
    stocks: ZtStock[] | null;
    note: string;
    coveredEmpty?: boolean;
    /** true = 已定稿本地历史库(通达信 zt_pool + stock_industry 行业);false = 实时东财(未定稿) */
    historical: boolean;
    /** 覆盖内空池原因:真实零涨停 / 均为 ST 默认排除 */
    emptyKind?: "zero" | "st";
  }
  const pool = async (day: string): Promise<PoolLoad> => {
    const dec = policy ? policy.decision(day, poolTables) : null;
    if (duckOn && dec?.settled) {
      const doc = await readHistoryPoolDoc(ctx.dataRoot, "em_zt_pool", day, { ...(signal ? { signal } : {}), referenceNow: now });
      if (doc.covered) {
        const stocks = doc.data ? (parsePool(doc) ?? []) : [];
        if (day === date) {
          fetchedAt.push(cov?.built_at ?? now.toISOString());
          cached = true;
        }
        // 覆盖内空池 = 定稿空结果(不回落东财实时);保留 doc.note 供缺口说明使用。
        const emptyKind = stocks.length === 0
          ? (doc.note.includes("均为 ST") || doc.note.includes("均为ST") ? "st" : "zero")
          : undefined;
        return {
          stocks,
          note: doc.note || "",
          coveredEmpty: stocks.length === 0,
          historical: true,
          ...(emptyKind ? { emptyKind } : {}),
        };
      }
      return {
        stocks: null,
        note: doc.error_code ? (doc.note || "本地历史库读取失败") : (doc.note || "本地历史库未覆盖该日"),
        historical: true,
      };
    }
    // 今日盘中/未覆盖/非交易日:保持原实时路径;历史缺口不当作 0 只。
    try {
      const r = await get("em_zt_pool", { date: compact(day) }, day);
      const env = r.envelope as { status?: string };
      if (env?.status === "failed") return { stocks: null, note: failedNote(env), historical: false };
      if (day === date) { fetchedAt.push(r.fetched_at); cached ||= r.cached; }
      return { stocks: parsePool(docOf(r)), note: "", historical: false };
    } catch (e) {
      if (signal.aborted) throw e;
      return { stocks: null, note: e instanceof Error ? e.message.slice(0, 60) : "", historical: false };
    }
  };

  const prevTradingDays = async (): Promise<string[]> => {
    const localTarget = Boolean(policy?.decision(date, poolTables).settled) || (date < clock.day && historyCovers(date));
    if (duckOn && localTarget) {
      const hw = await historyTradingWindow(ctx.dataRoot, date, 3);
      if (hw.available) return hw.window.filter((d) => d < date).slice(-2).reverse();
    }
    // 前两个交易日:从上证A股指数日 K 的日期里找。参数和异动接近度取的一样(100 根),共用一份缓存
    return fetchEndpoint(ctx, { endpoint: "tx_kline", symbol: "sh000002", args: { count: 100 }, consistency: { mode: "prefer_cache", max_age_ms: TODAY_MAX_AGE_MS }, signal })
      .then((r) => klineBars(ctx, r.envelope, r.out_dir).map((b) => b.date).filter((d) => d < date).slice(-2).reverse())
      .catch((e) => { if (signal.aborted) throw e; return [] as string[]; });
  };
  const [todayPool, reasonDoc, prevDates] = await Promise.all([
    pool(date),
    get("ths_hot_reason", { date }, date).then((r) => ((r.envelope as { status?: string })?.status === "failed" ? null : docOf(r))).catch((e) => { if (signal.aborted) throw e; return null; }),
    prevTradingDays(),
  ]);
  const prevDays: [string | null, string | null] = [prevDates[0] ?? null, prevDates[1] ?? null];
  if (!prevDays[0] || !prevDays[1]) gaps.push("前两个交易日没找到(上证A股指数日 K 没取到),「连续集中」分不出来");
  if (duckOn) {
    const preloadDates = prevDays.filter((d): d is string => Boolean(d) && d! < clock.day);
    if (preloadDates.length) {
      await preloadHistoryDays(ctx.dataRoot, preloadDates, { forceBase: true, query: { signal, referenceNow: now } });
    }
  }
  const prevPools = await Promise.all(prevDays.map((d) => (d ? pool(d) : Promise.resolve({ stocks: null, note: "", coveredEmpty: false, historical: false }))));
  const emptyPoolLabel = (kind?: "zero" | "st") => (kind === "st" ? "均为 ST 默认排除" : "真实零涨停");
  prevDays.forEach((d, i) => {
    if (!d) return;
    if (!prevPools[i]!.stocks) gaps.push(`${d} 的涨停池没取到${prevPools[i]!.note ? `(${prevPools[i]!.note})` : ""},「连续集中」分不出来`);
    else if (prevPools[i]!.coveredEmpty) {
      gaps.push(`${d} 的涨停池为空(本地历史库定稿，${emptyPoolLabel(prevPools[i]!.emptyKind)}${prevPools[i]!.note ? `: ${prevPools[i]!.note}` : ""})`);
    }
  });

  // 历史行业映射空档提示:不能让涨停股静默全落到「未分类」还照常分档。
  const industryGaps: string[] = [];
  const checkIndustry = async (day: string, load: PoolLoad): Promise<void> => {
    if (!duckOn || !load.historical || !load.stocks || !load.stocks.length) return;
    const total = load.stocks.length;
    const unclassified = load.stocks.filter((s) => s.industry === UNCLASSIFIED).length;
    if (unclassified === 0) return;
    const coverage = await loadIndustryCoverage(day, { ...(signal ? { signal } : {}), referenceNow: now });
    if (!coverage.available) {
      industryGaps.push(`历史行业归属缺失(stock_industry 表不可用)：${day} 的 ${unclassified}/${total} 只涨停股按未分类处理，行业分档不可靠`);
      return;
    }
    if (!coverage.covered) {
      industryGaps.push(`历史行业归属缺失(stock_industry 未覆盖 ${day})：${unclassified}/${total} 只涨停股按未分类处理，行业分档不可靠`);
      return;
    }
    if (unclassified === total || unclassified * 2 >= total) {
      industryGaps.push(`${day} 历史行业映射缺失：${unclassified}/${total} 只涨停股未映射到行业(按未分类处理)，行业分档不可靠`);
    }
  };
  await Promise.all([
    checkIndustry(date, todayPool),
    ...prevDays.map((d, i) => (d ? checkIndustry(d, prevPools[i]!) : Promise.resolve())),
  ]);
  gaps.push(...industryGaps);

  const reasons = parseReasons(reasonDoc);
  const historical = todayPool.historical;
  if (!reasonDoc) gaps.push(historical ? "同花顺题材标签没取到,只按本地行业映射(stock_industry)分" : "同花顺题材标签没取到,只按东财行业分");

  let groups: TierGroup[] = [];
  if (!todayPool.stocks) gaps.unshift(todayPool.note ? `${date} 的涨停池没取到(${todayPool.note}),没法分档` : `${date} 的涨停池是空的(盘前、休市日或日期不对时如此),没法分档`);
  else if (todayPool.stocks.length === 0) {
    gaps.unshift(todayPool.historical
      ? `${date} 的涨停池为空(本地历史库定稿，${emptyPoolLabel(todayPool.emptyKind)}${todayPool.note ? `: ${todayPool.note}` : ""}),没法分档`
      : `${date} 的涨停池是空的(盘前、休市日或日期不对时如此),没法分档`);
  } else groups = buildTiers(todayPool.stocks, [prevPools[0]!.stocks, prevPools[1]!.stocks], reasons);

  const notes: string[] = [];
  if (!historical) {
    notes.push("实时东财口径（未排除 ST，未定稿）：涨停池与行业来自东财 hybk，未按 daily.is_st 过滤 ST");
  } else if (todayPool.stocks?.length) {
    const stNote = todayPool.note.split("; ").find((s) => s.includes("排除 ST"));
    if (stNote) notes.push(`历史定稿日 ST 口径：${stNote}`);
  }
  const livePrevDays = prevDays.filter((d, i) => d && prevPools[i]!.stocks && !prevPools[i]!.historical);
  if (historical && livePrevDays.length) {
    notes.push(`前几个交易日 ${livePrevDays.join("、")} 的涨停池来自实时东财(未定稿),对比可能不完整`);
  }
  if (reasonDoc) notes.push("题材标签来自同花顺强势股题材标签(ths_hot_reason，外部源，非本地历史库字段)");

  fetchedAt.sort();
  return {
    date,
    prev_dates: prevDays,
    total: todayPool.stocks ? todayPool.stocks.length : null,
    groups,
    tiers: TIERS.map((t) => {
      const g = groups.filter((x) => x.tier === t.id);
      return { ...t, industries: g.length, stocks: g.reduce((n, x) => n + x.today, 0) };
    }),
    fetched_at: fetchedAt[0] ?? null,
    cached,
    generated_at: now.toISOString(),
    gaps,
    source: historical ? TIERS_SOURCE_HISTORY : TIERS_SOURCE_LIVE,
    notes,
    provisional: !historical,
  };
}
