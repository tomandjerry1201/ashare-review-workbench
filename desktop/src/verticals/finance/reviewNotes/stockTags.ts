/**
 * 复盘笔记的自动股票标签识别（纯函数，SSR 可测；不碰 DOM、不联网）。
 *
 * 用户写笔记时不需要手动添加「股票引用」：标题 / 正文里写到股票名称或代码，
 * 这里按固定规则识别成 `{ symbol, name }` 标签，供列表、阅读页、编辑页侧栏和分享图使用。
 *
 * 识别顺序：
 * 1. 标题 + 正文做 NFKC（全角转半角）归一化后扫描；
 * 2. 股票名称：来自 `directory`（全市场快照）+ `known`（调用方已知别名/旧引用名称），
 *    按最长名称优先匹配，避免短名称嵌套；
 * 3. 股票代码：A 股带前缀/后缀、A 股裸 6 位（只认真实股票前缀，排除指数写法）、
 *    港股显式写法、美股显式写法；
 * 4. 目录缺失时的兜底名称：`名称(代码)` / `名称（代码）` 与 `名称 代码`（不把代码后的盘面措辞当名称）；
 * 5. 旧数据的 stock refs / 顶层 symbol 合并进结果（同代码去重，旧名称只做兜底）。
 *
 * 输出顺序按标题 → 正文首次出现位置；同一代码只输出一次。
 * 目录里缺失的代码仍会按代码识别出来，`name` 为空时展示用 `stockTagLabel`（回退到代码）。
 */
import { classDot, normalizeMarketSymbol } from "../lib/marketSymbol.ts";
import type { Note, NoteRef } from "../lib/notes.ts";

export interface StockTag {
  symbol: string;
  name: string;
}

export interface StockDirectoryItem {
  symbol: string;
  name: string;
}

export interface StockTagDetector {
  detect(title: string, content: string, legacyRefs?: readonly NoteRef[]): StockTag[];
}

export function stockTagLabel(tag: StockTag): string {
  return tag.name || tag.symbol;
}

function nfkc(value: unknown): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  try {
    return text.normalize("NFKC");
  } catch {
    return text;
  }
}

function normalizeName(value: string): string {
  return nfkc(value).replace(/\s+/g, "").toUpperCase();
}

function canonicalSymbol(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  return classDot(normalizeMarketSymbol(value)) ?? "";
}

const A_SHARE_PREFIX = /^(?:(?:000|001|002|003|300|301|600|601|603|605|688|689|920)\d{3}|(?:43|83|87)\d{4})$/;
const isPlausibleAShare = (code: string): boolean => A_SHARE_PREFIX.test(code) && code !== "000000";

/** 指数写法：`sh000xxx` / `000xxx.SH` / `sz399xxx` / `399xxx.SZ` 不是股票 */
function isExcludedIndex(market: string, code: string): boolean {
  const m = market.toLowerCase();
  return (m === "sh" && code.startsWith("000")) || (m === "sz" && code.startsWith("399"));
}

/** 解析一个显式写法的代码 token（名称配对、代码+名称兜底共用） */
function parseExplicitCode(raw: string, opts: { allowBareA?: boolean; allowBareHk?: boolean; allowUS?: boolean } = {}): string {
  const value = nfkc(raw).trim();
  if (!value) return "";

  let m = /^(sh|sz|bj)(\d{6})$/i.exec(value);
  if (m) {
    const market = m[1]!;
    const code = m[2]!;
    if (isExcludedIndex(market, code) || !isPlausibleAShare(code)) return "";
    return code;
  }
  m = /^(\d{6})\.(sh|sz|bj)$/i.exec(value);
  if (m) {
    const code = m[1]!;
    const market = m[2]!;
    if (isExcludedIndex(market, code) || !isPlausibleAShare(code)) return "";
    return code;
  }
  if (opts.allowBareA !== false && /^\d{6}$/.test(value)) {
    return isPlausibleAShare(value) ? value : "";
  }

  m = /^hk(\d{1,5})$/i.exec(value);
  if (!m) m = /^(\d{1,5})\.hk$/i.exec(value);
  if (m) {
    const digits = m[1]!;
    if (/^0+$/.test(digits)) return "";
    return `${digits.padStart(5, "0")}.HK`;
  }
  if (opts.allowBareHk && /^0\d{4}$/.test(value)) {
    if (/^0+$/.test(value)) return "";
    return `${value}.HK`;
  }

  if (opts.allowUS !== false) {
    if (/^us:/i.test(value)) {
      const symbol = classDot(normalizeMarketSymbol(value));
      if (symbol) return symbol;
    }
    if (/^us[A-Z]/.test(value)) {
      const symbol = classDot(normalizeMarketSymbol(value));
      if (symbol) return symbol;
    }
  }
  return "";
}

const NAME_CHAR = "A-Za-z0-9\\u4e00-\\u9fa5·";

/** 常见盘面 / 动作措辞：显式配对兜底时不能把它们当成股票名称 */
const LEADING_NOISE = [
  "今日", "昨日", "明天", "明日", "今天", "昨天", "继续", "重点", "关注", "观察", "复盘", "跟踪", "留意",
  "看好", "标的", "个股", "买入", "卖出", "持有", "提及", "提到", "点评", "分析", "记录", "关于", "说下", "聊聊",
  "预计", "预期", "判断", "认为", "觉得", "打算", "准备", "考虑", "选择", "看", "盯", "聊", "谈", "说",
];
const TRAILING_NOISE = [
  "涨停", "跌停", "大涨", "大跌", "上涨", "下跌", "走强", "走弱", "放量", "缩量", "拉升", "跳水", "冲高", "回落",
  "突破", "跌破", "反弹", "回调", "开盘", "收盘", "震荡", "分歧", "一致", "新高", "新低", "企稳", "止盈", "止损",
  "加仓", "减仓", "清仓", "翻红", "翻绿", "走低", "走高", "连板", "首板", "炸板", "封板", "开板", "晋级", "退潮",
  "补涨", "轮动", "异动", "封死", "打开",
];
const STOP_TERMS = [
  ...LEADING_NOISE, ...TRAILING_NOISE,
  "涨停板", "跌停板", "板块", "概念", "题材", "资金", "成交", "换手", "行情", "走势", "风险", "机会", "逻辑",
  "仓位", "成本", "收益", "亏损", "盈利", "趋势", "主线", "情绪", "验证", "预期", "强势", "弱势", "龙头",
  "市场", "大盘", "个股", "标的", "操作", "计划", "策略", "测试", "示例", "备注", "标题", "正文",
  "内容", "结果", "情况", "股票", "代码", "名称", "记录", "问题", "结论",
];
/** 单独出现时只是行业/泛称，不当作股票名称（完整名称如「平安银行」不受影响） */
const GENERIC_NAME_WORDS = new Set([
  "银行", "证券", "保险", "科技", "电子", "医药", "医疗", "能源", "汽车", "地产", "材料", "化工", "电力",
  "钢铁", "煤炭", "有色", "军工", "传媒", "通信", "食品", "饮料", "农业", "养殖", "机械", "设备", "电气",
  "环保", "建筑", "建材", "物流", "零售", "旅游", "酒店", "教育", "白酒", "半导体", "新能源", "光伏",
  "锂电", "芯片", "软件", "互联网", "人工智能", "大盘", "指数", "基金", "股票",
]);

/** 清洗显式配对里的名称：去掉常见前缀/后缀措辞，校验长度与是否像名称 */
function cleanFallbackName(raw: string, min: number, max: number): string {
  let name = nfkc(raw).trim().replace(/\s+/g, "");
  if (!name) return "";
  let changed = true;
  while (changed) {
    changed = false;
    for (const word of LEADING_NOISE) {
      if (name.startsWith(word)) {
        name = name.slice(word.length);
        changed = true;
        break;
      }
    }
  }
  changed = true;
  while (changed) {
    changed = false;
    for (const word of TRAILING_NOISE) {
      if (name.endsWith(word)) {
        name = name.slice(0, -word.length);
        changed = true;
        break;
      }
    }
  }
  const chars = [...name];
  if (chars.length < min || chars.length > max) return "";
  if (/^\d+$/.test(name)) return "";
  if (GENERIC_NAME_WORDS.has(name)) return "";
  if (STOP_TERMS.some((term) => name.includes(term))) return "";
  return name;
}

function isAsciiAlnum(ch: string): boolean {
  return ch.length === 1 && /^[A-Za-z0-9]$/.test(ch);
}

function nameBoundaryOk(text: string, start: number, name: string): boolean {
  const first = name[0] ?? "";
  const last = name[name.length - 1] ?? "";
  if (isAsciiAlnum(first)) {
    const before = start > 0 ? text[start - 1] ?? "" : "";
    if (isAsciiAlnum(before)) return false;
  }
  if (isAsciiAlnum(last)) {
    const after = text[start + name.length] ?? "";
    if (isAsciiAlnum(after)) return false;
  }
  return true;
}

interface NameEntry {
  /** 归一化后的名称（去空格、大写） */
  name: string;
  symbol: string;
  /** 原始展示名称（保留大小写） */
  displayName: string;
}

interface RawHit {
  symbol: string;
  index: number;
  fallbackName: string;
  order: number;
}

export function createStockTagDetector(
  directory: readonly StockDirectoryItem[] = [],
  known: readonly StockTag[] = [],
): StockTagDetector {
  const displayNames = new Map<string, string>();
  const namesByFirst = new Map<string, NameEntry[]>();
  const takenNames = new Set<string>();

  const addName = (rawName: unknown, rawSymbol: unknown): void => {
    const symbol = canonicalSymbol(rawSymbol);
    const name = nfkc(rawName).trim();
    if (!symbol || !name) return;
    if (!displayNames.has(symbol)) displayNames.set(symbol, name);
    const normalized = normalizeName(name);
    if ([...normalized].length < 2) return;
    // 同名不同代码时保留先出现的那个（目录优先）
    if (takenNames.has(normalized)) return;
    takenNames.add(normalized);
    const first = normalized[0] ?? "";
    if (!first) return;
    let list = namesByFirst.get(first);
    if (!list) {
      list = [];
      namesByFirst.set(first, list);
    }
    list.push({ name: normalized, symbol, displayName: name });
  };

  for (const item of directory ?? []) {
    if (!item || typeof item !== "object") continue;
    addName(item.name, item.symbol);
  }
  for (const tag of known ?? []) {
    if (!tag || typeof tag !== "object") continue;
    addName(tag.name, tag.symbol);
  }
  for (const list of namesByFirst.values()) {
    list.sort((a, b) => b.name.length - a.name.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  const detect = (title: string, content: string, legacyRefs?: readonly NoteRef[]): StockTag[] => {
    const titleText = nfkc(title);
    const contentText = nfkc(content);
    const text = `${titleText}\n${contentText}`;
    const textUpper = text.toUpperCase();

    const hits = new Map<string, RawHit>();
    let order = 0;
    const record = (symbol: string, index: number, fallbackName = ""): void => {
      const sym = canonicalSymbol(symbol);
      if (!sym) return;
      const fallback = nfkc(fallbackName).trim();
      const existing = hits.get(sym);
      if (existing) {
        if (index < existing.index) existing.index = index;
        if (!existing.fallbackName && fallback) existing.fallbackName = fallback;
        return;
      }
      hits.set(sym, { symbol: sym, index, fallbackName: fallback, order: order++ });
    };

    // 1) 名称（目录 + 已知别名），最长优先
    for (let i = 0; i < textUpper.length; i++) {
      const ch = textUpper[i] ?? "";
      const candidates = namesByFirst.get(ch);
      if (!candidates) continue;
      for (const entry of candidates) {
        if (!textUpper.startsWith(entry.name, i)) continue;
        if (!nameBoundaryOk(textUpper, i, entry.name)) continue;
        record(entry.symbol, i, entry.displayName);
        i += entry.name.length - 1;
        break;
      }
    }

    // 2) 代码：A 股带前缀 / 后缀
    const rePrefixed = /(?<![A-Za-z0-9.])(?:(sh|sz|bj)(\d{6})|(\d{6})\.(sh|sz|bj))(?![A-Za-z0-9])/gi;
    for (const m of text.matchAll(rePrefixed)) {
      const prefixed = Boolean(m[1]);
      const market = m[1] ?? m[4] ?? "";
      const code = m[2] ?? m[3] ?? "";
      const symbol = parseExplicitCode(prefixed ? `${market}${code}` : `${code}.${market}`, { allowUS: false });
      if (symbol) record(symbol, m.index ?? 0);
    }

    // 3) 代码：港股显式写法
    const reHk = /(?<![A-Za-z0-9.])(?:hk(\d{1,5})|(\d{1,5})\.hk)(?![A-Za-z0-9])/gi;
    for (const m of text.matchAll(reHk)) {
      const digits = m[1] ?? m[2] ?? "";
      if (!digits || /^0+$/.test(digits)) continue;
      record(`${digits.padStart(5, "0")}.HK`, m.index ?? 0);
    }

    // 4) 代码：美股显式写法（US:AAPL / usAAPL）
    const reUsColon = /(?<![A-Za-z0-9])us:([A-Za-z][A-Za-z0-9]{0,9}(?:[.-][A-Za-z0-9]{1,4})?)(?![A-Za-z0-9])/gi;
    for (const m of text.matchAll(reUsColon)) {
      const symbol = classDot(normalizeMarketSymbol(`us:${m[1] ?? ""}`));
      if (symbol) record(symbol, m.index ?? 0);
    }
    const reUsTight = /(?<![A-Za-z0-9])us([A-Z][A-Za-z0-9]{0,9}(?:[.-][A-Za-z0-9]{1,4})?)(?![A-Za-z0-9])/g;
    for (const m of text.matchAll(reUsTight)) {
      const symbol = classDot(normalizeMarketSymbol(`us${m[1] ?? ""}`));
      if (symbol) record(symbol, m.index ?? 0);
    }

    // 5) 代码：A 股裸 6 位（真实股票前缀；与前后字符做边界，避免拆 10 位数字 / 金额 / 日期）
    const reBare = /(?<![\dA-Za-z.])(\d{6})(?![\dA-Za-z])(?!\.[A-Za-z0-9])/g;
    for (const m of text.matchAll(reBare)) {
      const code = m[1] ?? "";
      if (!isPlausibleAShare(code)) continue;
      record(code, m.index ?? 0);
    }

    // 6) 兜底名称：名称(代码) / 名称（代码）
    const reNameCode = new RegExp(
      `(?<![${NAME_CHAR}*])(\\*?ST[${NAME_CHAR}]{1,6}|[${NAME_CHAR}]{2,8})\\s*\\(\\s*([^()\\s]{1,12})\\s*\\)`,
      "gi",
    );
    for (const m of text.matchAll(reNameCode)) {
      const rawName = cleanFallbackName(m[1] ?? "", 2, 8);
      const rawCode = m[2] ?? "";
      if (!rawName) continue;
      const symbol = parseExplicitCode(rawCode, { allowBareA: true, allowBareHk: true, allowUS: true });
      if (!symbol) continue;
      record(symbol, m.index ?? 0, rawName);
    }

    // 7) 兜底名称：名称 代码（名称在代码前面，以空白分隔；如「腾讯控股 00700.HK」）。
    //    不认「代码 名称」：代码后面的中文多是「小幅反弹 / 缩量整理」这类盘面措辞，容易误当股票名。
    const codeToken = String.raw`(?:(?:sh|sz|bj)\d{6}|\d{6}\.(?:sh|sz|bj)|hk\d{1,5}|\d{1,5}\.hk|\d{6})`;
    const reNameBeforeCode = new RegExp(
      `(?<![A-Za-z0-9.])([${NAME_CHAR}]{2,10})[ \\t]+(${codeToken})(?![A-Za-z0-9.])`,
      "gi",
    );
    for (const m of text.matchAll(reNameBeforeCode)) {
      const rawName = cleanFallbackName(m[1] ?? "", 2, 8);
      const rawCode = m[2] ?? "";
      if (!rawName) continue;
      const symbol = parseExplicitCode(rawCode, { allowBareA: true, allowBareHk: true, allowUS: false });
      if (!symbol) continue;
      record(symbol, m.index ?? 0, rawName);
    }

    // 8) 旧数据的 stock refs（含顶层 symbol 字段转换来的引用）合并；旧名称只做兜底
    let legacyOrder = 1_000_000_000;
    const legacy = Array.isArray(legacyRefs) ? legacyRefs : [];
    for (const ref of legacy) {
      if (!ref || typeof ref !== "object") continue;
      const r = ref as unknown as Record<string, unknown>;
      const type = typeof r.type === "string" ? r.type.trim().toLowerCase() : "";
      if (type && type !== "stock") continue;
      const rawSymbol = typeof r.symbol === "string"
        ? r.symbol
        : typeof r.code === "string"
          ? r.code
          : typeof r.value === "string"
            ? r.value
            : "";
      const symbol = canonicalSymbol(rawSymbol);
      if (!symbol) continue;
      const name = typeof r.name === "string" ? nfkc(r.name).trim() : "";
      const existing = hits.get(symbol);
      if (existing) {
        if (!existing.fallbackName && name) existing.fallbackName = name;
        continue;
      }
      hits.set(symbol, { symbol, index: legacyOrder++, fallbackName: name, order: order++ });
    }

    return [...hits.values()]
      .sort((a, b) => a.index - b.index || a.order - b.order)
      .map((hit) => ({
        symbol: hit.symbol,
        name: displayNames.get(hit.symbol) || hit.fallbackName || "",
      }));
  };

  return { detect };
}

const DEFAULT_DETECTOR = createStockTagDetector();
const DIRECTORY_DETECTORS = new WeakMap<readonly StockDirectoryItem[], StockTagDetector>();

/** 按目录数组引用复用 detector（列表页 / 过滤 / 个股关联共用一个目录对象时只建一次索引） */
export function stockTagDetectorFor(directory?: readonly StockDirectoryItem[]): StockTagDetector {
  if (!Array.isArray(directory) || directory.length === 0) return DEFAULT_DETECTOR;
  let detector = DIRECTORY_DETECTORS.get(directory);
  if (!detector) {
    detector = createStockTagDetector(directory);
    DIRECTORY_DETECTORS.set(directory, detector);
  }
  return detector;
}

export function detectStockTags(
  title: string,
  content: string,
  opts: { directory?: readonly StockDirectoryItem[]; known?: readonly StockTag[]; legacyRefs?: readonly NoteRef[] } = {},
): StockTag[] {
  const detector = opts.known && opts.known.length
    ? createStockTagDetector(opts.directory ?? [], opts.known)
    : stockTagDetectorFor(opts.directory);
  return detector.detect(title, content, opts.legacyRefs);
}

function isStockTagDetector(value: unknown): value is StockTagDetector {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof (value as { detect?: unknown }).detect === "function",
  );
}

export function noteStockTags(
  note: Pick<Note, "title" | "content" | "refs" | "symbol">,
  directoryOrDetector?: readonly StockDirectoryItem[] | ReturnType<typeof createStockTagDetector>,
): StockTag[] {
  const detector = isStockTagDetector(directoryOrDetector)
    ? directoryOrDetector
    : stockTagDetectorFor(directoryOrDetector);
  const legacyRefs: NoteRef[] = [];
  if (Array.isArray(note.refs)) {
    for (const ref of note.refs) {
      if (ref && typeof ref === "object" && ref.type === "stock") legacyRefs.push(ref);
    }
  }
  if (typeof note.symbol === "string" && note.symbol.trim()) {
    legacyRefs.push({ type: "stock", symbol: note.symbol });
  }
  return detector.detect(String(note.title ?? ""), String(note.content ?? ""), legacyRefs);
}
