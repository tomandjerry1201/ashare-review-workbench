/**
 * 个股复盘图表的技术指标（纯函数，前端本地计算，不联网、不落盘）。
 * 口径对齐 calc/indicators.py：MA 简单均线；EMA 以首值为种子、k=2/(n+1)；
 * MACD dif=EMA(fast)-EMA(slow)、dea=EMA(dif, signal)、hist=(dif-dea)*2；
 * BOLL 中轨为简单均线、上下轨 ± mult × 总体标准差；KDJ 初值 50、RSV 按 n 根高低；
 * RSI 用简单平均（非 Wilder），与 calc/indicators.py 一致。
 * 数据不足或窗口内有缺失一律给 null，不填 0。
 */
export type MaybeNum = number | null;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** 简单移动平均（收盘价）；不足周期或窗口内有缺失给 null */
export function sma(values: MaybeNum[], period: number): MaybeNum[] {
  const out: MaybeNum[] = new Array(values.length).fill(null);
  if (!Number.isInteger(period) || period <= 0) return out;
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      const v = values[j];
      if (!isNum(v)) { ok = false; break; }
      sum += v;
    }
    if (ok) out[i] = sum / period;
  }
  return out;
}

/** 指数移动平均：首值为种子，k = 2 / (period + 1)；缺失位置不更新状态并输出 null */
export function ema(values: MaybeNum[], period: number): MaybeNum[] {
  const out: MaybeNum[] = new Array(values.length).fill(null);
  if (!Number.isInteger(period) || period <= 0) return out;
  const k = 2 / (period + 1);
  let prev: number | null = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!isNum(v)) continue;
    prev = prev === null ? v : v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export interface MacdResult {
  dif: MaybeNum[];
  dea: MaybeNum[];
  hist: MaybeNum[];
}

export function macd(closes: MaybeNum[], fast = 12, slow = 26, signal = 9): MacdResult {
  const fastE = ema(closes, fast);
  const slowE = ema(closes, slow);
  const dif: MaybeNum[] = closes.map((_, i) => {
    const f = fastE[i], s = slowE[i];
    return isNum(f) && isNum(s) ? f - s : null;
  });
  const dea = ema(dif, signal);
  const hist: MaybeNum[] = dif.map((d, i) => {
    const e = dea[i];
    return isNum(d) && isNum(e) ? (d - e) * 2 : null;
  });
  return { dif, dea, hist };
}

export interface BollResult {
  middle: MaybeNum[];
  upper: MaybeNum[];
  lower: MaybeNum[];
  std: MaybeNum[];
}

/** 布林线：中轨 SMA(period)，上下轨 ± mult × 总体标准差 */
export function boll(closes: MaybeNum[], period = 20, mult = 2): BollResult {
  const middle: MaybeNum[] = new Array(closes.length).fill(null);
  const upper: MaybeNum[] = new Array(closes.length).fill(null);
  const lower: MaybeNum[] = new Array(closes.length).fill(null);
  const std: MaybeNum[] = new Array(closes.length).fill(null);
  if (!Number.isInteger(period) || period <= 0 || !Number.isFinite(mult) || mult < 0) {
    return { middle, upper, lower, std };
  }
  for (let i = period - 1; i < closes.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      const v = closes[j];
      if (!isNum(v)) { ok = false; break; }
      sum += v;
    }
    if (!ok) continue;
    const mid = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = (closes[j] as number) - mid;
      sq += diff * diff;
    }
    const sd = Math.sqrt(sq / period);
    middle[i] = mid;
    std[i] = sd;
    upper[i] = mid + mult * sd;
    lower[i] = mid - mult * sd;
  }
  return { middle, upper, lower, std };
}

export interface KdjResult {
  k: MaybeNum[];
  d: MaybeNum[];
  j: MaybeNum[];
}

/** KDJ：K/D 初值 50，K = (n-1)/n·K + RSV/n，D = (m-1)/m·D + K/m，J = 3K − 2D */
export function kdj(highs: MaybeNum[], lows: MaybeNum[], closes: MaybeNum[], n = 9, kSmooth = 3, dSmooth = 3): KdjResult {
  const len = closes.length;
  const kOut: MaybeNum[] = new Array(len).fill(null);
  const dOut: MaybeNum[] = new Array(len).fill(null);
  const jOut: MaybeNum[] = new Array(len).fill(null);
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(kSmooth) || kSmooth <= 0 || !Number.isInteger(dSmooth) || dSmooth <= 0) {
    return { k: kOut, d: dOut, j: jOut };
  }
  let kv = 50;
  let dv = 50;
  for (let i = n - 1; i < len; i++) {
    let hhv = -Infinity;
    let llv = Infinity;
    let ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const h = highs[j], l = lows[j], c = closes[j];
      if (!isNum(h) || !isNum(l) || !isNum(c)) { ok = false; break; }
      if (h > hhv) hhv = h;
      if (l < llv) llv = l;
    }
    if (!ok) continue;
    const c = closes[i] as number;
    const rsv = hhv === llv ? 50 : ((c - llv) / (hhv - llv)) * 100;
    kv = rsv / kSmooth + kv * (1 - 1 / kSmooth);
    dv = kv / dSmooth + dv * (1 - 1 / dSmooth);
    kOut[i] = kv;
    dOut[i] = dv;
    jOut[i] = 3 * kv - 2 * dv;
  }
  return { k: kOut, d: dOut, j: jOut };
}

/** RSI：简单平均（非 Wilder），窗口内上涨 / 下跌均值；无下跌给 100，数据不足或缺失给 null */
export function rsi(closes: MaybeNum[], period = 6): MaybeNum[] {
  const out: MaybeNum[] = new Array(closes.length).fill(null);
  if (!Number.isInteger(period) || period <= 0) return out;
  const gains: MaybeNum[] = new Array(closes.length).fill(null);
  const losses: MaybeNum[] = new Array(closes.length).fill(null);
  for (let i = 1; i < closes.length; i++) {
    const a = closes[i - 1], b = closes[i];
    if (!isNum(a) || !isNum(b)) continue;
    const ch = b - a;
    gains[i] = Math.max(ch, 0);
    losses[i] = Math.max(-ch, 0);
  }
  for (let i = period; i < closes.length; i++) {
    let ag = 0;
    let al = 0;
    let ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      const g = gains[j], l = losses[j];
      if (!isNum(g) || !isNum(l)) { ok = false; break; }
      ag += g;
      al += l;
    }
    if (!ok) continue;
    ag /= period;
    al /= period;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}
