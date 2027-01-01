/**
 * 复盘笔记分享图：纯 canvas 2D 绘制（不新增依赖、不嵌入附件图片、只画文字）。
 *
 * - 竖版 1080×1440，长文在正文区截断并提示「全文见原笔记」；
 * - 长图 1080 宽，按内容自动增高（1440–6000），超高同样截断提示；
 * - 交易引用只写「含 N 条交易记录引用」，不展示任何交易明细；
 * - 隐私模式下标题 / 正文 / 标签继续走 `maskPrivateText`。
 *
 * 排版先量后画：所有文字先 measureText 再画，放不下就折行 / 截断，不越界、不重叠。
 */
import { PRODUCT_NAME } from "../lib/brand.ts";
import { maskPrivateText } from "../lib/privacy.ts";
import { cleanNoteRefs, type Note, type NoteRef } from "../lib/notes.ts";
import { formatBeijingDateTime } from "./format.ts";
import { stockTagLabel, type StockTag } from "./stockTags.ts";

export type ReviewShareCtx = Pick<
  CanvasRenderingContext2D,
  "font" | "fillStyle" | "strokeStyle" | "lineWidth" | "textAlign" | "textBaseline"
  | "fillText" | "measureText" | "fillRect"
>;

export type ReviewCardLayout = "portrait" | "long";

export const REVIEW_CARD_WIDTH = 1080;
export const REVIEW_CARD_PORTRAIT_HEIGHT = 1440;
export const REVIEW_CARD_MIN_HEIGHT = 1440;
export const REVIEW_CARD_MAX_HEIGHT = 6000;
export const REVIEW_CARD_SIZE = {
  portrait: { w: REVIEW_CARD_WIDTH, h: REVIEW_CARD_PORTRAIT_HEIGHT },
  long: { w: REVIEW_CARD_WIDTH, h: REVIEW_CARD_MIN_HEIGHT },
} as const;
export const REVIEW_CARD_FOOTER_NOTE = "仅供复盘记录，不构成投资建议";

export interface ReviewCardOptions {
  hide?: boolean;
  floor?: string;
  /** 生成时间（测试可传固定值） */
  now?: number | Date;
  /** 自动识别的股票标签（优先于旧 stock refs；不传时回退旧 refs） */
  stockTags?: readonly StockTag[];
}

const PAL = {
  bg: "#FAFAF7",
  ink: "#1A1A1A",
  muted: "#6B6B6B",
  accent: "#2F5BEA",
  line: "#E2E0DA",
  soft: "#EEF1FB",
  codeBg: "#F0EFEA",
};
const FONT = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif';
const P = 88;
const INNER = REVIEW_CARD_WIDTH - P * 2;

interface Style { size: number; weight?: number; color?: string; font?: string }

function setStyle(ctx: ReviewShareCtx, s: Style): void {
  ctx.font = `${s.weight ?? 400} ${s.size}px ${s.font ?? FONT}`;
  ctx.fillStyle = s.color ?? PAL.ink;
}

const width = (ctx: ReviewShareCtx, text: string): number => ctx.measureText(text).width;

export function fitText(ctx: ReviewShareCtx, text: string, maxW: number): string {
  if (width(ctx, text) <= maxW) return text;
  const chars = [...text];
  while (chars.length && width(ctx, `${chars.join("")}…`) > maxW) chars.pop();
  return chars.length ? `${chars.join("")}…` : "";
}

export function wrapText(ctx: ReviewShareCtx, text: string, maxW: number, maxLines: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const ch of [...text]) {
    if (ch === "\n") {
      out.push(line);
      line = "";
      continue;
    }
    if (line && width(ctx, line + ch) > maxW) {
      out.push(line);
      line = ch;
    } else {
      line += ch;
    }
  }
  if (line || out.length === 0) out.push(line);
  if (out.length <= maxLines) return out;
  const keep = out.slice(0, maxLines);
  keep[maxLines - 1] = fitText(ctx, out.slice(maxLines - 1).join(""), maxW);
  return keep;
}

function put(
  ctx: ReviewShareCtx,
  text: string,
  x: number,
  y: number,
  maxW: number,
  s: Style,
  align: "left" | "right" = "left",
): number {
  setStyle(ctx, s);
  const t = fitText(ctx, text, maxW);
  if (!t) return 0;
  ctx.textAlign = align;
  ctx.fillText(t, x, y);
  return width(ctx, t);
}

function hairline(ctx: ReviewShareCtx, x: number, y: number, w: number): void {
  ctx.fillStyle = PAL.line;
  ctx.fillRect(x, y, w, 2);
}

/* ───────────────────── Markdown → 可读文本 / 块 ───────────────────── */

export type ReviewBlockKind = "heading" | "paragraph" | "quote" | "code" | "list";

export interface ReviewBlock {
  kind: ReviewBlockKind;
  text: string;
  level?: number;
}

/** 去掉行内 Markdown 标记，得到用于 canvas / 文字版的可读文本 */
export function stripInlineMarkdown(text: string): string {
  let s = String(text ?? "");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt ? `[图片：${alt}]` : "[图片]"));
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/`([^`]*)`/g, "$1");
  s = s.replace(/(\*\*|__)(.*?)\1/g, "$2");
  s = s.replace(/~~(.*?)~~/g, "$1");
  s = s.replace(/(?<!\*)\*(?!\*)(.*?)(?<!\*)\*(?!\*)/g, "$1");
  s = s.replace(/(^|[^\w])_(?!_)(.+?)_(?![\w_])/g, "$1$2");
  s = s.replace(/<[^>]+>/g, "");
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!>~])/g, "$1");
  return s.trim();
}

/** Markdown → 可读块（标题 / 段落 / 引用 / 代码 / 列表）；至少去掉标记，代码块保留内容 */
export function markdownBlocks(md: string): ReviewBlock[] {
  const lines = String(md ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReviewBlock[] = [];
  let para: string[] = [];
  let quote: string[] = [];
  const flushPara = () => {
    if (!para.length) return;
    const text = stripInlineMarkdown(para.join(" "));
    if (text) blocks.push({ kind: "paragraph", text });
    para = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    const text = quote.map((l) => stripInlineMarkdown(l)).filter(Boolean).join("\n");
    if (text) blocks.push({ kind: "quote", text });
    quote = [];
  };
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const line = raw.trimEnd();
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flushPara();
      flushQuote();
      const marker = fence[1]!;
      const char = marker[0]!;
      const minLen = marker.length;
      const code: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i]!;
        const close = new RegExp(`^\\s{0,3}${char === "`" ? "`" : "~"}{${minLen},}\\s*$`);
        if (close.test(cur)) {
          i++;
          break;
        }
        code.push(cur);
        i++;
      }
      if (code.length) blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushQuote();
      i++;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flushPara();
      flushQuote();
      const text = stripInlineMarkdown(heading[2]!);
      if (text) blocks.push({ kind: "heading", text, level: heading[1]!.length });
      i++;
      continue;
    }
    const quoteLine = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quoteLine) {
      flushPara();
      quote.push(quoteLine[1] ?? "");
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      flushQuote();
      i++;
      continue;
    }
    // 表格行：去掉竖线，跳过分隔行
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      flushQuote();
      if (!/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) {
        const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => stripInlineMarkdown(c.trim())).filter(Boolean);
        if (cells.length) blocks.push({ kind: "paragraph", text: cells.join("  ") });
      }
      i++;
      continue;
    }
    const list = /^\s{0,3}(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (list) {
      flushPara();
      flushQuote();
      const ordered = list[2];
      let item = list[3] ?? "";
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item);
      if (task) {
        item = `${task[1]!.toLowerCase() === "x" ? "☑" : "☐"} ${stripInlineMarkdown(task[2]!)}`;
      } else {
        item = stripInlineMarkdown(item);
      }
      if (item) blocks.push({ kind: "list", text: ordered ? `${ordered}. ${item}` : `• ${item}` });
      i++;
      continue;
    }
    flushQuote();
    para.push(line.trim());
    i++;
  }
  flushPara();
  flushQuote();
  return blocks;
}

/* ───────────────────── 视图数据 ───────────────────── */

function maskText(hide: boolean, text: string): string {
  return hide ? maskPrivateText(text) : text;
}

function nowTs(opts: ReviewCardOptions): number {
  if (typeof opts.now === "number") return opts.now;
  if (opts.now instanceof Date) return opts.now.getTime();
  return Date.now();
}

interface StockLabel { symbol: string; name?: string }

export function shareStockLabels(note: Note, hide = false, stockTags?: readonly StockTag[]): StockLabel[] {
  if (stockTags && stockTags.length) {
    const out: StockLabel[] = [];
    for (const tag of stockTags) {
      const symbol = String(tag.symbol ?? "").trim();
      if (!symbol) continue;
      const name = tag.name ? maskText(hide, tag.name) : undefined;
      out.push(name ? { symbol, name } : { symbol });
    }
    return out;
  }
  const refs: NoteRef[] = cleanNoteRefs(note.refs);
  const out: StockLabel[] = [];
  for (const ref of refs) {
    if (ref.type !== "stock") continue;
    const name = ref.name ? maskText(hide, ref.name) : undefined;
    out.push(name ? { symbol: ref.symbol, name } : { symbol: ref.symbol });
  }
  return out;
}

/** 标签 / chips 行：优先自动股票标签 label（名称或代码），无则回退旧手动 tags */
function shareTagLabels(note: Note, hide: boolean, stockTags?: readonly StockTag[]): string[] {
  if (stockTags && stockTags.length) {
    return stockTags.map((tag) => maskText(hide, stockTagLabel(tag)));
  }
  return (note.tags ?? []).map((tag) => maskText(hide, tag));
}

export function shareTradeCount(note: Note): number {
  return cleanNoteRefs(note.refs).filter((r) => r.type === "trade").length;
}

function metaLine(note: Note, opts: ReviewCardOptions): string {
  const parts: string[] = [];
  if (note.reviewDate) parts.push(`复盘日 ${note.reviewDate}`);
  if (opts.floor) parts.push(`楼层 ${opts.floor}`);
  const stamp = formatBeijingDateTime(note.updatedAt || note.ts);
  if (stamp) parts.push(`${note.updatedAt && note.updatedAt !== note.ts ? "更新于" : "记录于"} ${stamp}`);
  return parts.join(" · ");
}

/** 复制文字版：和分享图同样的内容（Markdown 已转可读文本、隐私模式遮敏感数字） */
export function reviewShareText(note: Note, opts: ReviewCardOptions = {}): string {
  const hide = opts.hide === true;
  const mask = (s: string) => maskText(hide, s);
  const lines: string[] = [];
  lines.push(`【复盘笔记】${mask(note.title || "未命名复盘笔记")}`);
  const meta = metaLine(note, opts);
  if (meta) lines.push(meta);
  const blocks = markdownBlocks(mask(note.content));
  for (const b of blocks) {
    if (b.kind === "quote") lines.push(...b.text.split("\n").map((l) => `> ${l}`));
    else if (b.kind === "code") lines.push(...b.text.split("\n").map((l) => `    ${l}`));
    else lines.push(b.text);
  }
  const tags = shareTagLabels(note, hide, opts.stockTags);
  lines.push(`标签：${tags.length ? tags.join("、") : "无"}`);
  const stocks = shareStockLabels(note, hide, opts.stockTags);
  if (stocks.length) lines.push(`股票引用：${stocks.map((s) => (s.name ? `${s.name} ${s.symbol}` : s.symbol)).join(" · ")}`);
  const trades = shareTradeCount(note);
  if (trades > 0) lines.push(`含 ${trades} 条交易记录引用`);
  const gen = formatBeijingDateTime(nowTs(opts));
  lines.push(`${PRODUCT_NAME} · ${REVIEW_CARD_FOOTER_NOTE}`);
  lines.push(`生成时间 ${gen}（北京时间）`);
  return lines.join("\n");
}

/** 下载文件名：复盘笔记-<标题>-<版式>.png（清洗路径 / 非法字符） */
export function reviewShareFilename(note: Pick<Note, "title">, layout: ReviewCardLayout): string {
  const layoutLabel = layout === "long" ? "长图" : "竖版";
  const clean = String(note.title ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40) || "未命名";
  return `复盘笔记-${clean}-${layoutLabel}.png`;
}

/* ───────────────────── 排版与绘制 ───────────────────── */

interface ChipRow { chips: { text: string; w: number }[]; h: number }

const TAG_SIZE = 24;
const TAG_H = 44;
const TAG_GAP_X = 12;
const TAG_GAP_Y = 10;
const TAG_PAD = 14;

function tagRows(ctx: ReviewShareCtx, tags: string[], maxW: number, maxRows: number): ChipRow[] {
  const rows: ChipRow[] = [];
  let row: { text: string; w: number }[] = [];
  let used = 0;
  let shown = 0;
  const pushRow = () => {
    if (!row.length) return;
    rows.push({ chips: row, h: TAG_H + TAG_GAP_Y });
    row = [];
    used = 0;
  };
  for (let i = 0; i < tags.length; i++) {
    const text = tags[i]!;
    setStyle(ctx, { size: TAG_SIZE, weight: 500 });
    const textW = Math.min(width(ctx, text), maxW - TAG_PAD * 2);
    const w = textW + TAG_PAD * 2;
    if (row.length && used + TAG_GAP_X + w > maxW) {
      pushRow();
    }
    if (rows.length >= maxRows) {
      // 放不下时在最后一行补 +N 提示
      const rest = tags.length - shown;
      if (rest > 0) {
        const more = `+${rest}`;
        setStyle(ctx, { size: TAG_SIZE, weight: 500 });
        const mw = width(ctx, more) + TAG_PAD * 2;
        if (row.length && used + TAG_GAP_X + mw > maxW) pushRow();
        row.push({ text: more, w: mw });
        pushRow();
      }
      return rows;
    }
    row.push({ text, w });
    used += (row.length > 1 ? TAG_GAP_X : 0) + w;
    shown++;
  }
  pushRow();
  return rows;
}

function drawTagRows(ctx: ReviewShareCtx, rows: ChipRow[], x: number, y: number): void {
  let cy = y;
  for (const row of rows) {
    let cx = x;
    for (const chip of row.chips) {
      ctx.fillStyle = PAL.soft;
      ctx.fillRect(cx, cy, chip.w, TAG_H);
      put(ctx, chip.text, cx + TAG_PAD, cy + 9, chip.w - TAG_PAD * 2, { size: TAG_SIZE, weight: 500, color: PAL.accent });
      cx += chip.w + TAG_GAP_X;
    }
    cy += row.h;
  }
}

interface BlockLines {
  kind: ReviewBlockKind;
  lines: string[];
  size: number;
  lineH: number;
  weight: number;
  indent: number;
  /** 该块总高（含上下间距） */
  height: number;
  padTop: number;
}

function blockLines(ctx: ReviewShareCtx, block: ReviewBlock): BlockLines {
  if (block.kind === "heading") {
    const size = (block.level ?? 1) <= 2 ? 44 : 36;
    const lineH = size === 44 ? 62 : 52;
    setStyle(ctx, { size, weight: 700 });
    const lines = wrapText(ctx, block.text, INNER, 4);
    return {
      kind: block.kind, lines, size, lineH, weight: 700, indent: 0,
      height: lines.length * lineH + 18, padTop: 8,
    };
  }
  if (block.kind === "quote") {
    const size = 30;
    const lineH = 44;
    setStyle(ctx, { size });
    const lines = block.text.split("\n").flatMap((l) => wrapText(ctx, l, INNER - 28, 8));
    return {
      kind: block.kind, lines, size, lineH, weight: 400, indent: 28,
      height: lines.length * lineH + 20, padTop: 6,
    };
  }
  if (block.kind === "code") {
    const size = 26;
    const lineH = 40;
    setStyle(ctx, { size });
    const rawLines = block.text.split("\n");
    const lines = rawLines.flatMap((l) => (l ? wrapText(ctx, l, INNER - 32, 20) : [""]));
    return {
      kind: block.kind, lines, size, lineH, weight: 400, indent: 16,
      height: lines.length * lineH + 28, padTop: 14,
    };
  }
  if (block.kind === "list") {
    const size = 32;
    const lineH = 48;
    setStyle(ctx, { size });
    const lines = wrapText(ctx, block.text, INNER - 24, 12);
    return {
      kind: block.kind, lines, size, lineH, weight: 400, indent: 24,
      height: lines.length * lineH + 12, padTop: 4,
    };
  }
  const size = 32;
  const lineH = 48;
  setStyle(ctx, { size });
  const lines = block.text.split("\n").flatMap((l) => wrapText(ctx, l, INNER, 20));
  return {
    kind: "paragraph", lines, size, lineH, weight: 400, indent: 0,
    height: lines.length * lineH + 18, padTop: 4,
  };
}

function drawBlockLines(ctx: ReviewShareCtx, b: BlockLines, y: number, linesLimit?: number): void {
  const lines = linesLimit === undefined ? b.lines : b.lines.slice(0, Math.max(0, linesLimit));
  let cy = y + b.padTop;
  if (b.kind === "quote") {
    ctx.fillStyle = PAL.line;
    ctx.fillRect(P, cy, 6, Math.max(8, lines.length * b.lineH - 10));
  }
  if (b.kind === "code") {
    ctx.fillStyle = PAL.codeBg;
    ctx.fillRect(P, y, INNER, Math.max(0, lines.length * b.lineH + 28));
  }
  for (const line of lines) {
    if (line) {
      put(ctx, line, P + b.indent, cy, INNER - b.indent, {
        size: b.size, weight: b.weight, color: b.kind === "code" ? PAL.muted : PAL.ink,
      });
    }
    cy += b.lineH;
  }
}

export function measureReviewCardHeight(
  ctx: ReviewShareCtx,
  note: Note,
  layout: ReviewCardLayout,
  opts: ReviewCardOptions = {},
): number {
  return layoutCard(ctx, note, layout, opts).height;
}

interface HeaderLayout {
  brandY: number;
  titleLines: string[];
  titleSize: number;
  titleLineH: number;
  metaLines: string[];
  metaSize: number;
  metaLineH: number;
  bottom: number;
}

interface FooterLayout {
  lines: string[];
  size: number;
  lineH: number;
  height: number;
  top: number;
}

interface CardLayout {
  width: number;
  height: number;
  header: HeaderLayout;
  footer: FooterLayout;
  blocks: BlockLines[];
  tags: ChipRow[];
  stockLines: string[];
  tradeLine: string;
  tagsHeight: number;
  refsHeight: number;
  refsSize: number;
  refsLineH: number;
  bodyTop: number;
  bodyLimit: number;
  tagsTop: number;
  refsTop: number;
  footerTop: number;
}

function layoutCard(ctx: ReviewShareCtx, note: Note, layout: ReviewCardLayout, opts: ReviewCardOptions): CardLayout {
  const hide = opts.hide === true;
  const mask = (s: string) => maskText(hide, s);
  const W = REVIEW_CARD_WIDTH;

  // 页眉
  const brandY = 96;
  const titleSize = 68;
  const titleLineH = 88;
  setStyle(ctx, { size: titleSize, weight: 700 });
  const titleLines = wrapText(ctx, mask(note.title || "未命名复盘笔记"), INNER, 2);
  const metaRaw = metaLine(note, opts);
  const metaSize = 28;
  const metaLineH = 40;
  setStyle(ctx, { size: metaSize });
  const metaLines = metaRaw ? wrapText(ctx, metaRaw, INNER, 2) : [];
  let y = brandY + 52;
  y += titleLines.length * titleLineH + 8;
  y += metaLines.length * metaLineH + 12;
  const header: HeaderLayout = { brandY, titleLines, titleSize, titleLineH, metaLines, metaSize, metaLineH, bottom: y };
  const bodyTop = y + 36;

  // 正文块
  const blocks = markdownBlocks(mask(note.content)).map((b) => blockLines(ctx, b));
  const bodyHeight = blocks.reduce((sum, b) => sum + b.height, 0);

  // 标签（优先自动股票标签，无则回退旧手动 tags）
  const tagsText = shareTagLabels(note, hide, opts.stockTags);
  const tags = tagRows(ctx, tagsText, INNER, layout === "portrait" ? 4 : 8);
  const tagsHeight = tags.reduce((sum, r) => sum + r.h, 0);

  // 引用区（交易只写数量，不展示明细）
  const stocks = shareStockLabels(note, hide, opts.stockTags);
  const stockLines = stocks.length
    ? (() => {
        setStyle(ctx, { size: 26 });
        const text = `股票引用：${stocks.map((s) => (s.name ? `${s.name} ${s.symbol}` : s.symbol)).join(" · ")}`;
        return wrapText(ctx, text, INNER, 3);
      })()
    : [];
  const tradeCount = shareTradeCount(note);
  const tradeLine = tradeCount > 0 ? `含 ${tradeCount} 条交易记录引用` : "";
  const refsSize = 26;
  const refsLineH = 36;
  const refsHeight = stockLines.length * refsLineH + (tradeLine ? refsLineH : 0);

  // 页脚
  const footerSize = 24;
  const footerLineH = 36;
  setStyle(ctx, { size: footerSize });
  const gen = formatBeijingDateTime(nowTs(opts));
  const footerLines = [
    ...wrapText(ctx, `${PRODUCT_NAME} · ${REVIEW_CARD_FOOTER_NOTE}`, INNER, 2),
    ...wrapText(ctx, `生成时间 ${gen}（北京时间）`, INNER, 1),
  ];
  const footerHeight = footerLines.length * footerLineH;

  const needed = bodyTop + bodyHeight
    + (tagsHeight ? 20 + tagsHeight : 0)
    + (refsHeight ? 18 + refsHeight : 0)
    + 28 + footerHeight + P + 48;
  const height = layout === "portrait"
    ? REVIEW_CARD_PORTRAIT_HEIGHT
    : Math.max(REVIEW_CARD_MIN_HEIGHT, Math.min(REVIEW_CARD_MAX_HEIGHT, Math.ceil(needed)));

  const footerTop = height - P - footerHeight;
  const footer: FooterLayout = { lines: footerLines, size: footerSize, lineH: footerLineH, height: footerHeight, top: footerTop };
  const footerLimit = footerTop - 48;
  const refsBottom = footerLimit - 20;
  const refsTop = refsBottom - refsHeight;
  const tagsBottom = refsHeight ? refsTop - 18 : refsBottom;
  const tagsTop = tagsBottom - tagsHeight;
  const contentBottom = tagsHeight ? tagsTop : refsHeight ? refsTop : footerLimit;
  const bodyLimit = contentBottom - 24;

  return {
    width: W,
    height,
    header,
    footer,
    blocks,
    tags,
    stockLines,
    tradeLine,
    tagsHeight,
    refsHeight,
    refsSize,
    refsLineH,
    bodyTop,
    bodyLimit,
    tagsTop,
    refsTop,
    footerTop,
  };
}

/**
 * 画整张复盘笔记分享图。返回实际画布尺寸（长图高度按内容计算）。
 */
export function drawReviewCard(
  ctx: ReviewShareCtx,
  note: Note,
  layout: ReviewCardLayout,
  opts: ReviewCardOptions = {},
): { width: number; height: number } {
  const L = layoutCard(ctx, note, layout, opts);
  const { width: W, height: H } = L;
  ctx.textBaseline = "top";
  ctx.fillStyle = PAL.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = PAL.accent;
  ctx.fillRect(0, 0, W, 12);

  // 页眉
  put(ctx, `${PRODUCT_NAME.toUpperCase()} · 复盘笔记`, P, L.header.brandY, INNER, { size: 28, weight: 600, color: PAL.accent });
  let y = L.header.brandY + 52;
  for (const line of L.header.titleLines) {
    put(ctx, line, P, y, INNER, { size: L.header.titleSize, weight: 700 });
    y += L.header.titleLineH;
  }
  y += 8;
  for (const line of L.header.metaLines) {
    put(ctx, line, P, y, INNER, { size: L.header.metaSize, color: PAL.muted });
    y += L.header.metaLineH;
  }
  y = L.bodyTop - 36;
  hairline(ctx, P, y, INNER);

  // 正文：放不下的部分截断并提示全文见原笔记
  let cy = L.bodyTop;
  let truncated = false;
  for (let i = 0; i < L.blocks.length; i++) {
    const b = L.blocks[i]!;
    if (cy + b.height <= L.bodyLimit) {
      drawBlockLines(ctx, b, cy);
      cy += b.height;
      continue;
    }
    const pointerH = 44;
    const remaining = L.bodyLimit - cy - b.padTop - pointerH;
    const fit = Math.max(0, Math.floor(remaining / b.lineH));
    if (fit > 0) {
      drawBlockLines(ctx, b, cy, fit);
      cy += b.padTop + fit * b.lineH;
    }
    truncated = true;
    break;
  }
  if (truncated) {
    put(ctx, "全文见原笔记", P, Math.min(L.bodyLimit - 36, cy + 10), INNER, { size: 28, weight: 600, color: PAL.accent });
  } else {
    // 正文提前结束也提示还有更多：没有更多就不写
  }

  // 标签
  if (L.tags.length) {
    // tagsTop 由底部向上排；如果正文刚好用尽，仍保证标签在 footer 之上
    const tagsY = Math.max(L.bodyTop, Math.min(L.tagsTop, L.bodyLimit + 24));
    drawTagRows(ctx, L.tags, P, tagsY);
  }

  // 引用区
  if (L.stockLines.length || L.tradeLine) {
    let ry = L.refsTop;
    for (const line of L.stockLines) {
      put(ctx, line, P, ry, INNER, { size: L.refsSize, color: PAL.muted });
      ry += L.refsLineH;
    }
    if (L.tradeLine) {
      put(ctx, L.tradeLine, P, ry, INNER, { size: L.refsSize, color: PAL.muted });
    }
  }

  // 页脚
  hairline(ctx, P, L.footer.top - 24, INNER);
  let fy = L.footer.top;
  for (const line of L.footer.lines) {
    put(ctx, line, P, fy, INNER, { size: L.footer.size, color: PAL.muted });
    fy += L.footer.lineH;
  }
  return { width: W, height: H };
}
