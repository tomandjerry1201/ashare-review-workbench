/**
 * 分时联动的确定性计算(纯函数,无 IO):
 * 1) 1 分钟收益 r_t = close_t / close_{t-1} - 1(按 09:30..11:30、13:00..15:00 对齐,09:30 为开盘竞价柱、只作首根基准)
 * 2) 两两 Pearson 相关系数(共同有效分钟 >=60,方差为 0 的组合剔除)
 * 3) 领先滞后:5 分钟聚合收益上做 lag=-10..+10 分钟互相关(步长 5 分钟;仅 |corr|>=0.45 且 lag!=0)
 * 4) 全池同步事件(等权平均收益)与行业/题材分组 3 分钟窗口同向异动
 * 5) 负相关对的反向异动次数与示例时间点(同分钟及 ±1 分钟窗口)
 *
 * 🔴 相关是统计同步性,不是因果;这里只产出数字与事件,不产出投资建议或预测。
 */

export const LINKAGE_MIN_RETURNS = 60;
export const LINKAGE_MIN_COMMON = 60;
export const LINKAGE_POS_THRESHOLD = 0.5;
export const LINKAGE_POS_LIMIT = 12;
export const LINKAGE_NEG_THRESHOLD = -0.35;
export const LINKAGE_NEG_LIMIT = 8;
export const LINKAGE_LEAD_LIMIT = 10;
export const LINKAGE_LEAD_MIN_CORR = 0.45;
export const LINKAGE_LEAD_MIN_BLOCKS = 8;
export const LINKAGE_SYNC_ABS_MEAN = 0.005;
export const LINKAGE_SYNC_DIR_SHARE = 0.3;
export const LINKAGE_SYNC_MIN_PARTICIPATION = 0.3;
export const LINKAGE_SYNC_TOP = 5;
export const LINKAGE_GROUP_MIN_MEMBERS = 3;
export const LINKAGE_GROUP_MOVE = 0.01;
export const LINKAGE_GROUP_WINDOW = 3;
export const LINKAGE_GROUP_MIN_COUNT = 2;
export const LINKAGE_GROUP_TOP = 8;
export const LINKAGE_SEESAW_MOVE = 0.01;

export interface MinuteClose { t: string; c: number }
export interface ReturnPoint { hm: string; r: number }

export interface CalcStock {
  code: string;
  name: string;
  industry: string | null;
  theme: string | null;
  pct_chg: number | null;
  boards: number | null;
  consecutive_down: number | null;
  first_seal: string | null;
  last_seal: string | null;
  open_times: number | null;
  returns: Map<number, ReturnPoint>;
  barCount: number;
}

export interface CorrelationPair {
  aCode: string; aName: string; aIndustry: string | null; aTheme: string | null;
  bCode: string; bName: string; bIndustry: string | null; bTheme: string | null;
  r: number;
  n: number;
}

export interface LeadLagResult {
  lag_minutes: number;
  corr: number;
  blocks: number;
  /** 领先方:a = 对比对里的第一只,b = 第二只 */
  leader: "a" | "b";
  lead_minutes: number;
}

export interface SyncEventItem {
  ordinal: number;
  hm: string;
  mean: number;
  n: number;
  up: number;
  down: number;
  top: { code: string; name: string; r: number }[];
}

export interface GroupDef { type: "theme" | "industry"; name: string; codes: string[] }

export interface GroupEventItem {
  group_type: "theme" | "industry";
  group_name: string;
  direction: "up" | "down";
  start_ordinal: number;
  end_ordinal: number;
  start_hm: string;
  end_hm: string;
  count: number;
  members: number;
  extreme: number;
  stocks: { code: string; name: string; r: number }[];
}

export interface SeesawExample {
  hm: string;
  ordinal: number;
  direction: "a_up_b_down" | "a_down_b_up";
  a_r: number;
  b_r: number;
}

export interface SeesawStats {
  common: number;
  aUpBDown: number;
  aDownBUp: number;
  total: number;
  within1m: number;
  examples: SeesawExample[];
}

export const round4 = (x: number): number => Number(x.toFixed(4));

export function parseHm(t: string): string | null {
  const raw = t.includes(" ") ? t.slice(t.indexOf(" ") + 1) : t;
  const m = /^(\d{1,2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const h = Number(m[1]), mm = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mm) || h < 0 || h > 23 || mm < 0 || mm > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

const minutesOf = (hm: string): number => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

/** 交易分钟序号:09:31..11:30 → 1..120;13:01..15:00 → 121..240;09:30 / 13:00 / 午休 / 盘外 → null */
export function minuteOrdinal(hm: string): number | null {
  const m = minutesOf(hm);
  if (m >= 571 && m <= 690) return m - 570;
  if (m >= 781 && m <= 900) return 120 + (m - 780);
  return null;
}

export function hmFromOrdinal(ord: number): string {
  const m = ord <= 120 ? 570 + ord : 780 + (ord - 120);
  const h = Math.floor(m / 60), mm = m % 60;
  return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function isSessionMinute(m: number): boolean {
  return (m >= 570 && m <= 690) || (m >= 780 && m <= 900);
}

/** 两根相邻 1 分钟柱:同一时段内相邻 minute-of-day,或 11:30 → 13:01 跨午休 */
function adjacentMinutes(prev: number, cur: number): boolean {
  if (cur - prev === 1) return true;
  return prev === 690 && cur === 781;
}

/** 从分钟收盘序列算 1 分钟收益(缺失/非正价格剔除;不跨午休以外的时间断层) */
export function buildReturns(bars: MinuteClose[]): { returns: Map<number, ReturnPoint>; barCount: number } {
  const byHm = new Map<string, number>();
  for (const b of bars) {
    const hm = parseHm(b.t);
    if (!hm) continue;
    if (!Number.isFinite(b.c) || b.c <= 0) continue;
    if (!isSessionMinute(minutesOf(hm))) continue;
    byHm.set(hm, b.c);
  }
  const entries = [...byHm.entries()]
    .map(([hm, c]) => ({ hm, c, min: minutesOf(hm) }))
    .sort((a, b) => a.min - b.min);
  const returns = new Map<number, ReturnPoint>();
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!;
    const cur = entries[i]!;
    if (!adjacentMinutes(prev.min, cur.min)) continue;
    const ord = minuteOrdinal(cur.hm);
    if (ord === null) continue;
    const r = cur.c / prev.c - 1;
    if (!Number.isFinite(r)) continue;
    returns.set(ord, { hm: cur.hm, r });
  }
  return { returns, barCount: entries.length };
}

/** Pearson 相关系数;长度不足 / 方差为 0 返回 null */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2 || xs.length !== ys.length) return null;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]!; my += ys[i]!; }
  mx /= n; my /= n;
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx, dy = ys[i]! - my;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  if (sxx <= 1e-18 || syy <= 1e-18) return null;
  const denom = Math.sqrt(sxx * syy);
  if (!(denom > 0)) return null;
  const r = sxy / denom;
  return Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : null;
}

export function alignReturns(a: Map<number, ReturnPoint>, b: Map<number, ReturnPoint>): { ords: number[]; xs: number[]; ys: number[] } {
  const ords = [...a.keys()].filter((k) => b.has(k)).sort((x, y) => x - y);
  const xs: number[] = [], ys: number[] = [];
  for (const k of ords) { xs.push(a.get(k)!.r); ys.push(b.get(k)!.r); }
  return { ords, xs, ys };
}

/** 两两 Pearson 相关:正相关前 12(r>=0.5)与负相关前 8(r<=-0.35),共同有效分钟 >=60,方差为 0 剔除 */
export function correlateStocks(stocks: CalcStock[]): { positive: CorrelationPair[]; negative: CorrelationPair[] } {
  const sorted = [...stocks].sort((a, b) => a.code.localeCompare(b.code));
  const positive: CorrelationPair[] = [];
  const negative: CorrelationPair[] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i]!, b = sorted[j]!;
      const { xs, ys } = alignReturns(a.returns, b.returns);
      if (xs.length < LINKAGE_MIN_COMMON) continue;
      const raw = pearson(xs, ys);
      if (raw === null) continue;
      const r = round4(raw);
      const pair: CorrelationPair = {
        aCode: a.code, aName: a.name, aIndustry: a.industry, aTheme: a.theme,
        bCode: b.code, bName: b.name, bIndustry: b.industry, bTheme: b.theme,
        r, n: xs.length,
      };
      if (r >= LINKAGE_POS_THRESHOLD) positive.push(pair);
      if (r <= LINKAGE_NEG_THRESHOLD) negative.push(pair);
    }
  }
  positive.sort((a, b) => b.r - a.r || a.aCode.localeCompare(b.aCode) || a.bCode.localeCompare(b.bCode));
  negative.sort((a, b) => a.r - b.r || a.aCode.localeCompare(b.aCode) || a.bCode.localeCompare(b.bCode));
  return { positive: positive.slice(0, LINKAGE_POS_LIMIT), negative: negative.slice(0, LINKAGE_NEG_LIMIT) };
}

/** 把 1 分钟收益按 5 个一组复合成 5 分钟收益(块号 0..47;至少 3 个有效收益才算该块) */
export function aggregateFiveMinute(returns: Map<number, ReturnPoint>): Map<number, number> {
  const buckets = new Map<number, number[]>();
  for (const [ord, point] of returns) {
    if (ord < 1 || ord > 240) continue;
    const block = Math.floor((ord - 1) / 5);
    const arr = buckets.get(block);
    if (arr) arr.push(point.r);
    else buckets.set(block, [point.r]);
  }
  const out = new Map<number, number>();
  for (const [block, vals] of buckets) {
    if (vals.length < 3) continue;
    let prod = 1;
    for (const r of vals) prod *= 1 + r;
    const v = prod - 1;
    if (Number.isFinite(v)) out.set(block, v);
  }
  return out;
}

/**
 * 5 分钟聚合收益上的领先滞后:lag_minutes 为正表示 a 领先 b 这么多分钟
 * (即 a 在块 k 的收益与 b 在块 k + lag/5 的收益最相关);负值表示 b 领先 a。
 */
export function leadLag(
  aReturns: Map<number, ReturnPoint>,
  bReturns: Map<number, ReturnPoint>,
  opts: { minBlocks?: number; minCorr?: number } = {},
): LeadLagResult | null {
  const minBlocks = opts.minBlocks ?? LINKAGE_LEAD_MIN_BLOCKS;
  const minCorr = opts.minCorr ?? LINKAGE_LEAD_MIN_CORR;
  const a5 = aggregateFiveMinute(aReturns);
  const b5 = aggregateFiveMinute(bReturns);
  let best: LeadLagResult | null = null;
  for (const lagBlocks of [-2, -1, 1, 2]) {
    const xs: number[] = [], ys: number[] = [];
    const keys = [...a5.keys()].sort((x, y) => x - y);
    for (const k of keys) {
      const bv = b5.get(k + lagBlocks);
      if (bv === undefined) continue;
      xs.push(a5.get(k)!); ys.push(bv);
    }
    if (xs.length < minBlocks) continue;
    const raw = pearson(xs, ys);
    if (raw === null || Math.abs(raw) < minCorr) continue;
    const corr = round4(raw);
    const candidate: LeadLagResult = {
      lag_minutes: lagBlocks * 5,
      corr,
      blocks: xs.length,
      leader: lagBlocks > 0 ? "a" : "b",
      lead_minutes: Math.abs(lagBlocks * 5),
    };
    if (
      !best
      || Math.abs(candidate.corr) > Math.abs(best.corr)
      || (Math.abs(candidate.corr) === Math.abs(best.corr) && Math.abs(candidate.lag_minutes) < Math.abs(best.lag_minutes))
    ) best = candidate;
  }
  return best;
}

/** 全池同步事件:每分钟等权平均收益,要求 |均值|>=0.5%、同向占比>=30%、参与数>=max(2, 30% 股票数) */
export function poolSyncEvents(stocks: CalcStock[]): { up: SyncEventItem[]; down: SyncEventItem[] } {
  if (stocks.length < 2) return { up: [], down: [] };
  const minN = Math.max(2, Math.ceil(LINKAGE_SYNC_MIN_PARTICIPATION * stocks.length));
  const ords = new Set<number>();
  for (const s of stocks) for (const k of s.returns.keys()) ords.add(k);
  const up: SyncEventItem[] = [];
  const down: SyncEventItem[] = [];
  for (const ord of [...ords].sort((a, b) => a - b)) {
    const movers: { code: string; name: string; r: number }[] = [];
    for (const s of stocks) {
      const p = s.returns.get(ord);
      if (p) movers.push({ code: s.code, name: s.name, r: p.r });
    }
    const n = movers.length;
    if (n < minN) continue;
    let sum = 0, upCount = 0, downCount = 0;
    for (const m of movers) {
      sum += m.r;
      if (m.r > 0) upCount++;
      else if (m.r < 0) downCount++;
    }
    const mean = sum / n;
    const hm = hmFromOrdinal(ord);
    if (mean >= LINKAGE_SYNC_ABS_MEAN && upCount / n >= LINKAGE_SYNC_DIR_SHARE) {
      up.push({ ordinal: ord, hm, mean, n, up: upCount, down: downCount, top: [...movers].sort((a, b) => b.r - a.r).slice(0, 3) });
    } else if (mean <= -LINKAGE_SYNC_ABS_MEAN && downCount / n >= LINKAGE_SYNC_DIR_SHARE) {
      down.push({ ordinal: ord, hm, mean, n, up: upCount, down: downCount, top: [...movers].sort((a, b) => a.r - b.r).slice(0, 3) });
    }
  }
  up.sort((a, b) => b.mean - a.mean || a.ordinal - b.ordinal);
  down.sort((a, b) => a.mean - b.mean || a.ordinal - b.ordinal);
  return { up: up.slice(0, LINKAGE_SYNC_TOP), down: down.slice(0, LINKAGE_SYNC_TOP) };
}

type HalfWindow = { start: number; end: number };
function windowOrdinals(): HalfWindow[] {
  const out: HalfWindow[] = [];
  for (let s = 1; s <= 118; s++) out.push({ start: s, end: s + LINKAGE_GROUP_WINDOW - 1 });
  for (let s = 121; s <= 238; s++) out.push({ start: s, end: s + LINKAGE_GROUP_WINDOW - 1 });
  return out;
}

/** 行业 / 题材分组:3 分钟窗口内单股 1 分钟涨幅 >=1% 或跌幅 <=-1%,同组同向 >=2 只且成员 >=3 */
export function groupSyncEvents(stocks: CalcStock[], groups: GroupDef[]): { up: GroupEventItem[]; down: GroupEventItem[] } {
  const byCode = new Map(stocks.map((s) => [s.code, s]));
  const windows = windowOrdinals();
  const upCandidates: GroupEventItem[] = [];
  const downCandidates: GroupEventItem[] = [];
  for (const g of groups) {
    const memberCodes = [...new Set(g.codes)];
    const members = memberCodes.map((c) => byCode.get(c)).filter((s): s is CalcStock => !!s && s.returns.size > 0);
    if (members.length < LINKAGE_GROUP_MIN_MEMBERS) continue;
    const upRaw: GroupEventItem[] = [];
    const downRaw: GroupEventItem[] = [];
    for (const w of windows) {
      const upStocks: { code: string; name: string; r: number }[] = [];
      const downStocks: { code: string; name: string; r: number }[] = [];
      for (const s of members) {
        let maxR: number | null = null;
        let minR: number | null = null;
        for (let o = w.start; o <= w.end; o++) {
          const p = s.returns.get(o);
          if (!p) continue;
          if (maxR === null || p.r > maxR) maxR = p.r;
          if (minR === null || p.r < minR) minR = p.r;
        }
        if (maxR !== null && maxR >= LINKAGE_GROUP_MOVE) upStocks.push({ code: s.code, name: s.name, r: maxR });
        if (minR !== null && minR <= -LINKAGE_GROUP_MOVE) downStocks.push({ code: s.code, name: s.name, r: minR });
      }
      if (upStocks.length >= LINKAGE_GROUP_MIN_COUNT) {
        const sorted = upStocks.sort((a, b) => b.r - a.r || a.code.localeCompare(b.code));
        upRaw.push({
          group_type: g.type, group_name: g.name, direction: "up",
          start_ordinal: w.start, end_ordinal: w.end, start_hm: hmFromOrdinal(w.start), end_hm: hmFromOrdinal(w.end),
          count: sorted.length, members: members.length, extreme: sorted[0]!.r, stocks: sorted.slice(0, 3),
        });
      }
      if (downStocks.length >= LINKAGE_GROUP_MIN_COUNT) {
        const sorted = downStocks.sort((a, b) => a.r - b.r || a.code.localeCompare(b.code));
        downRaw.push({
          group_type: g.type, group_name: g.name, direction: "down",
          start_ordinal: w.start, end_ordinal: w.end, start_hm: hmFromOrdinal(w.start), end_hm: hmFromOrdinal(w.end),
          count: sorted.length, members: members.length, extreme: sorted[0]!.r, stocks: sorted.slice(0, 3),
        });
      }
    }
    // 每组每个方向最多留 3 个不重叠窗口
    const pickNonOverlap = (list: GroupEventItem[]): GroupEventItem[] => {
      const sorted = [...list].sort((a, b) => b.count - a.count || Math.abs(b.extreme) - Math.abs(a.extreme) || a.start_ordinal - b.start_ordinal);
      const chosen: GroupEventItem[] = [];
      for (const ev of sorted) {
        if (chosen.length >= 3) break;
        if (chosen.some((c) => ev.start_ordinal <= c.end_ordinal && ev.end_ordinal >= c.start_ordinal)) continue;
        chosen.push(ev);
      }
      return chosen;
    };
    upCandidates.push(...pickNonOverlap(upRaw));
    downCandidates.push(...pickNonOverlap(downRaw));
  }
  upCandidates.sort((a, b) => b.count - a.count || Math.abs(b.extreme) - Math.abs(a.extreme) || a.start_ordinal - b.start_ordinal || a.group_name.localeCompare(b.group_name));
  downCandidates.sort((a, b) => b.count - a.count || Math.abs(b.extreme) - Math.abs(a.extreme) || a.start_ordinal - b.start_ordinal || a.group_name.localeCompare(b.group_name));
  return { up: upCandidates.slice(0, LINKAGE_GROUP_TOP), down: downCandidates.slice(0, LINKAGE_GROUP_TOP) };
}

function sameHalfNeighbors(ord: number): number[] {
  const out: number[] = [];
  for (const d of [-1, 0, 1]) {
    const j = ord + d;
    if (j < 1 || j > 240) continue;
    if (ord <= 120 && j > 120) continue;
    if (ord >= 121 && j < 121) continue;
    out.push(j);
  }
  return out;
}

/** 负相关对的反向异动:同分钟与 ±1 分钟窗口内 A 涨 >=1% 且 B 跌 <=-1%(及反向)的次数与示例 */
export function seesawStats(
  aReturns: Map<number, ReturnPoint>,
  bReturns: Map<number, ReturnPoint>,
  opts: { move?: number } = {},
): SeesawStats {
  const move = opts.move ?? LINKAGE_SEESAW_MOVE;
  const { ords, xs, ys } = alignReturns(aReturns, bReturns);
  const common = ords.length;
  let aUpBDown = 0, aDownBUp = 0;
  const examples: SeesawExample[] = [];
  for (let i = 0; i < ords.length; i++) {
    const ord = ords[i]!, a = xs[i]!, b = ys[i]!;
    if (a >= move && b <= -move) {
      aUpBDown++;
      if (examples.length < 6) examples.push({ hm: hmFromOrdinal(ord), ordinal: ord, direction: "a_up_b_down", a_r: a, b_r: b });
    } else if (a <= -move && b >= move) {
      aDownBUp++;
      if (examples.length < 6) examples.push({ hm: hmFromOrdinal(ord), ordinal: ord, direction: "a_down_b_up", a_r: a, b_r: b });
    }
  }
  let aUpWindow = 0, aDownWindow = 0;
  for (const [ord, pa] of aReturns) {
    if (pa.r >= move) {
      if (sameHalfNeighbors(ord).some((j) => { const pb = bReturns.get(j); return !!pb && pb.r <= -move; })) aUpWindow++;
    } else if (pa.r <= -move) {
      if (sameHalfNeighbors(ord).some((j) => { const pb = bReturns.get(j); return !!pb && pb.r >= move; })) aDownWindow++;
    }
  }
  return {
    common,
    aUpBDown,
    aDownBUp,
    total: aUpBDown + aDownBUp,
    within1m: aUpWindow + aDownWindow,
    examples,
  };
}

/** 从分钟收盘序列构造 CalcStock(供视图和测试复用) */
export function makeCalcStock(
  meta: Pick<CalcStock, "code" | "name" | "industry" | "theme" | "pct_chg" | "boards" | "consecutive_down" | "first_seal" | "last_seal" | "open_times">,
  bars: MinuteClose[],
): CalcStock {
  const { returns, barCount } = buildReturns(bars);
  return { ...meta, returns, barCount };
}
