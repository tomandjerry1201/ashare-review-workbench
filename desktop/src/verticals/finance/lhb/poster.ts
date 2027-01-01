/**
 * 每日龙虎榜导出图片:纯数据模型 + Canvas 2D 绘制 + PNG 下载。
 * - 不引入任何新依赖;模块导入时不触碰 document / window(SSR 安全);
 * - buildLhbPosterModel 是纯函数,单测只测模型;canvas 像素不在单测里断言。
 * - 数据取当前筛选后的榜单前 N 名(默认 15,按列表原有净买额降序)。
 */
import {
  dailyNetLeaders, formatCompactSignedMoney, formatMoney, formatPct, formatSignedMoney, stockStatusText,
} from "./format.ts";
import type { LhbDailyResult, LhbDailyStock, LhbSeatPill } from "./types.ts";

export interface LhbPosterSeat {
  name: string;
  amountText: string;
  positive: boolean;
  title?: string;
}

export interface LhbPosterRow {
  rank: number;
  name: string;
  code: string;
  pctText: string;
  pctDir: "up" | "down" | "flat";
  statusText: string;
  buySeats: LhbPosterSeat[];
  sellSeats: LhbPosterSeat[];
}

export interface LhbPosterModel {
  title: string;
  subtitle: string;
  note?: string;
  dateLabel: string;
  weekday: string;
  year: string;
  summary: string[];
  rows: LhbPosterRow[];
  footer: string;
  total: number;
  topN: number;
}

export const LHB_POSTER_FOOTER = "公开数据整理，不构成任何投资建议，股市有风险，入市需谨慎";
export const LHB_POSTER_DEFAULT_TOP_N = 15;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

interface ParsedDate { year: number; month: number; day: number; weekday: string }

function parseDate(raw: string | null | undefined): ParsedDate | null {
  if (!raw) return null;
  const m = ISO_DAY_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return { year, month, day, weekday: WEEKDAY_LABELS[dt.getUTCDay()]! };
}

function pctDirOf(v: number | null | undefined): "up" | "down" | "flat" {
  if (typeof v !== "number" || !Number.isFinite(v)) return "flat";
  return v > 0 ? "up" : v < 0 ? "down" : "flat";
}

function pillTitle(p: LhbSeatPill): string {
  return `${p.seat_name || p.short_name || "—"}｜买入 ${formatMoney(p.buy_amount)}｜卖出 ${formatMoney(p.sell_amount)}｜净额 ${formatSignedMoney(p.net_amount)}`;
}

function posterSeats(stocks: LhbSeatPill[] | undefined, positive: boolean): LhbPosterSeat[] {
  const list = Array.isArray(stocks) ? stocks : [];
  return list.slice(0, 4).map((p) => ({
    name: p.short_name || p.seat_name || "—",
    amountText: formatCompactSignedMoney(p.net_amount),
    positive,
    title: pillTitle(p),
  }));
}

function posterRow(s: LhbDailyStock, index: number): LhbPosterRow {
  const pct = typeof s.pct_chg === "number" && Number.isFinite(s.pct_chg) ? s.pct_chg : null;
  return {
    rank: index + 1,
    name: s.name || s.code || "—",
    code: s.code || "",
    pctText: formatPct(pct),
    pctDir: pctDirOf(pct),
    statusText: stockStatusText(s),
    buySeats: posterSeats(s.top_buy_seats, true),
    sellSeats: posterSeats(s.top_sell_seats, false),
  };
}

/** 把筛选后的榜单整理成海报模型(纯函数) */
export function buildLhbPosterModel(data: LhbDailyResult, opts?: { topN?: number }): LhbPosterModel {
  const stocks = Array.isArray(data.stocks) ? data.stocks : [];
  const total = stocks.length;
  const topN = typeof opts?.topN === "number" && Number.isFinite(opts.topN) && opts.topN > 0
    ? Math.floor(opts.topN)
    : LHB_POSTER_DEFAULT_TOP_N;
  const rows = stocks.slice(0, topN).map(posterRow);
  const parsed = parseDate(data.date);
  const dateLabel = parsed
    ? `${String(parsed.month).padStart(2, "0")}.${String(parsed.day).padStart(2, "0")}`
    : (data.date ?? "—");
  const leaders = dailyNetLeaders(stocks);
  const truncated = total > rows.length;
  const subtitle = truncated ? `共 ${total} 只，展示前 ${rows.length} 名` : `共 ${total} 只`;
  return {
    title: `龙虎榜每日榜单 TOP${rows.length}`,
    subtitle,
    ...(truncated ? { note: subtitle } : {}),
    dateLabel,
    weekday: parsed ? parsed.weekday : "—",
    year: parsed ? String(parsed.year) : "",
    summary: [
      `今日上榜 ${total} 只`,
      leaders.topBuy
        ? `净买第一 ${leaders.topBuy.name} ${formatCompactSignedMoney(leaders.topBuy.amount)}`
        : "净买第一 —",
      leaders.topSell
        ? `净卖第一 ${leaders.topSell.name} ${formatCompactSignedMoney(leaders.topSell.amount)}`
        : "净卖第一 —",
    ],
    rows,
    footer: LHB_POSTER_FOOTER,
    total,
    topN,
  };
}

/* ---------------- Canvas 绘制 ---------------- */

export const LHB_POSTER_WIDTH = 1080;
export const LHB_POSTER_SCALE = 2;
const POSTER_PAD = 48;
const CONTENT_W = LHB_POSTER_WIDTH - POSTER_PAD * 2;
const FONT_FAMILY = "PingFang SC, Hiragino Sans GB, Microsoft YaHei, Noto Sans CJK SC, sans-serif";

const COLORS = {
  bg: "#FAF7F2",
  card: "#FFFFFF",
  cardBorder: "#EBE2D8",
  ink: "#1D1916",
  muted: "#81766E",
  subtle: "#A69A90",
  accent: "#E6522C",
  accentSoft: "#FBE9E2",
  up: "#D33A2C",
  upBg: "#FDEDEA",
  upBorder: "#E9AAA2",
  down: "#178A58",
  downBg: "#E9F6EF",
  downBorder: "#9DCCB4",
  footer: "#9E2B24",
  divider: "#2A2522",
  rankBg: "#F3EDE6",
  rankText: "#6D6158",
  white: "#FFFFFF",
} as const;

const CARDS_START_Y = 242;
const CARD_PAD_X = 18;
const CARD_PAD_Y = 16;
const CARD_RADIUS = 16;
const CARD_GAP = 14;
const RANK_SIZE = 52;
const RANK_GAP = 16;
const LEFT_W = 190;
const LEFT_GAP = 16;
const LEFT_HEIGHT = 84;
const SEAT_H = 32;
const SEAT_RADIUS = 8;
const SEAT_PAD_X = 10;
const SEAT_GAP_X = 8;
const SEAT_GAP_Y = 8;
const SEAT_SECTION_GAP = 10;
const SEAT_FONT = 18;
const SEATS_X = POSTER_PAD + CARD_PAD_X + RANK_SIZE + RANK_GAP + LEFT_W + LEFT_GAP;
const SEATS_W = LHB_POSTER_WIDTH - POSTER_PAD - CARD_PAD_X - SEATS_X;

interface PosterSeatDraw {
  seat: LhbPosterSeat;
  text: string;
  width: number;
}

interface PosterRowLayout {
  y: number;
  height: number;
  buyLines: PosterSeatDraw[][];
  sellLines: PosterSeatDraw[][];
}

interface PosterLayout {
  rows: PosterRowLayout[];
  footerY: number;
  totalHeight: number;
}

function setFont(ctx: CanvasRenderingContext2D, size: number, weight = 400): void {
  ctx.font = `${weight} ${size}px ${FONT_FAMILY}`;
}

function measureWidth(ctx: CanvasRenderingContext2D, text: string, size: number, weight = 400): number {
  setFont(ctx, size, weight);
  return ctx.measureText(text).width;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number, size: number, weight = 400): string {
  setFont(ctx, size, weight);
  if (ctx.measureText(text).width <= maxW) return text;
  const chars = [...text];
  while (chars.length && ctx.measureText(`${chars.join("")}…`).width > maxW) chars.pop();
  return chars.length ? `${chars.join("")}…` : "";
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fillRoundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string): void {
  roundRectPath(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

function strokeRoundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, stroke: string, lineWidth: number): void {
  roundRectPath(ctx, x, y, w, h, r);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

function layoutSeatLines(ctx: CanvasRenderingContext2D, seats: LhbPosterSeat[]): PosterSeatDraw[][] {
  const lines: PosterSeatDraw[][] = [];
  let line: PosterSeatDraw[] = [];
  let lineWidth = 0;
  const maxTextW = Math.max(60, SEATS_W - SEAT_PAD_X * 2);
  for (const seat of seats) {
    const raw = `${seat.name} ${seat.amountText}`;
    const text = measureWidth(ctx, raw, SEAT_FONT, 600) > maxTextW
      ? fitText(ctx, raw, maxTextW, SEAT_FONT, 600)
      : raw;
    const width = Math.min(SEATS_W, Math.ceil(measureWidth(ctx, text, SEAT_FONT, 600)) + SEAT_PAD_X * 2);
    if (line.length > 0 && lineWidth + SEAT_GAP_X + width > SEATS_W + 0.5) {
      lines.push(line);
      line = [];
      lineWidth = 0;
    }
    if (line.length > 0) lineWidth += SEAT_GAP_X;
    line.push({ seat, text, width });
    lineWidth += width;
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

function linesHeight(lines: PosterSeatDraw[][]): number {
  if (!lines.length) return 0;
  return lines.length * SEAT_H + (lines.length - 1) * SEAT_GAP_Y;
}

function computeLayout(ctx: CanvasRenderingContext2D, model: LhbPosterModel): PosterLayout {
  const rows: PosterRowLayout[] = [];
  let y = CARDS_START_Y;
  for (const row of model.rows) {
    const buyLines = layoutSeatLines(ctx, row.buySeats);
    const sellLines = layoutSeatLines(ctx, row.sellSeats);
    const buyH = linesHeight(buyLines);
    const sellH = linesHeight(sellLines);
    const seatsH = buyH + sellH + (buyH > 0 && sellH > 0 ? SEAT_SECTION_GAP : 0);
    const contentH = Math.max(RANK_SIZE, LEFT_HEIGHT, seatsH);
    const height = contentH + CARD_PAD_Y * 2;
    rows.push({ y, height, buyLines, sellLines });
    y += height + CARD_GAP;
  }
  const lastBottom = rows.length ? y - CARD_GAP : CARDS_START_Y;
  const footerY = lastBottom + 26;
  const totalHeight = Math.ceil(footerY + 30 + 36);
  return { rows, footerY, totalHeight };
}

function drawHeader(ctx: CanvasRenderingContext2D, model: LhbPosterModel): void {
  // 左上:大号日期 + 星期胶囊 + 年份
  setFont(ctx, 72, 800);
  ctx.fillStyle = COLORS.accent;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(fitText(ctx, model.dateLabel, 260, 72, 800), POSTER_PAD, 34);
  const dateW = Math.min(260, measureWidth(ctx, model.dateLabel, 72, 800));
  const pillX = POSTER_PAD + dateW + 16;
  if (model.weekday && model.weekday !== "—") {
    const wdW = Math.max(64, measureWidth(ctx, model.weekday, 20, 700) + 24);
    fillRoundRect(ctx, pillX, 42, wdW, 36, 9, COLORS.accent);
    setFont(ctx, 20, 700);
    ctx.fillStyle = COLORS.white;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(model.weekday, pillX + wdW / 2, 60);
  }
  if (model.year) {
    setFont(ctx, 20, 500);
    ctx.fillStyle = COLORS.muted;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(model.year, pillX, 90);
  }

  // 右上摘要
  const rightX = LHB_POSTER_WIDTH - POSTER_PAD;
  const maxSummaryW = 400;
  let sy = 44;
  model.summary.slice(0, 3).forEach((line, i) => {
    if (i === 0) {
      const text = fitText(ctx, line, maxSummaryW, 20, 400);
      setFont(ctx, 20, 400);
      ctx.fillStyle = COLORS.muted;
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillText(text, rightX, sy);
    } else {
      const idx = line.lastIndexOf(" ");
      const head = idx > 0 ? line.slice(0, idx) : line;
      const amount = idx > 0 ? line.slice(idx + 1) : "";
      const isAmount = /^[+-]/.test(amount);
      if (isAmount) {
        const amountFit = fitText(ctx, amount, 170, 22, 700);
        const amountW = measureWidth(ctx, amountFit, 22, 700);
        setFont(ctx, 22, 700);
        ctx.fillStyle = amount.startsWith("+") ? COLORS.up : COLORS.down;
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText(amountFit, rightX, sy);
        const headFit = fitText(ctx, head, Math.max(60, maxSummaryW - amountW - 8), 20, 600);
        setFont(ctx, 20, 600);
        ctx.fillStyle = COLORS.ink;
        ctx.textAlign = "right";
        ctx.fillText(headFit, rightX - amountW - 8, sy + 1);
      } else {
        const text = fitText(ctx, line, maxSummaryW, 20, 600);
        setFont(ctx, 20, 600);
        ctx.fillStyle = COLORS.ink;
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText(text, rightX, sy);
      }
    }
    sy += 31;
  });

  // 标题 + 副标题
  const leftMaxW = CONTENT_W - 400;
  setFont(ctx, 42, 800);
  ctx.fillStyle = COLORS.ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(fitText(ctx, model.title, leftMaxW, 42, 800), POSTER_PAD, 128);
  if (model.subtitle) {
    setFont(ctx, 19, 400);
    ctx.fillStyle = COLORS.muted;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(fitText(ctx, model.subtitle, leftMaxW, 19, 400), POSTER_PAD, 186);
  }

  // 细分隔线
  ctx.fillStyle = COLORS.divider;
  ctx.fillRect(POSTER_PAD, 222, CONTENT_W, 2);
}

function drawSeatLines(ctx: CanvasRenderingContext2D, lines: PosterSeatDraw[][], x: number, y: number): void {
  let top = y;
  for (const line of lines) {
    let left = x;
    for (const pill of line) {
      const positive = pill.seat.positive;
      fillRoundRect(ctx, left, top, pill.width, SEAT_H, SEAT_RADIUS, positive ? COLORS.upBg : COLORS.downBg);
      strokeRoundRect(ctx, left, top, pill.width, SEAT_H, SEAT_RADIUS, positive ? COLORS.upBorder : COLORS.downBorder, 1.5);
      setFont(ctx, SEAT_FONT, 600);
      ctx.fillStyle = positive ? COLORS.up : COLORS.down;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(pill.text, left + SEAT_PAD_X, top + SEAT_H / 2);
      left += pill.width + SEAT_GAP_X;
    }
    top += SEAT_H + SEAT_GAP_Y;
  }
}

function drawRow(ctx: CanvasRenderingContext2D, row: LhbPosterRow, layout: PosterRowLayout): void {
  const cardX = POSTER_PAD;
  const cardY = layout.y;
  const cardW = CONTENT_W;
  const cardH = layout.height;

  fillRoundRect(ctx, cardX, cardY, cardW, cardH, CARD_RADIUS, COLORS.card);
  strokeRoundRect(ctx, cardX, cardY, cardW, cardH, CARD_RADIUS, COLORS.cardBorder, 1.5);

  const top = cardY + CARD_PAD_Y;
  const rankX = cardX + CARD_PAD_X;
  const topThree = row.rank <= 3;
  fillRoundRect(ctx, rankX, top, RANK_SIZE, RANK_SIZE, 12, topThree ? COLORS.accent : COLORS.rankBg);
  setFont(ctx, 22, 800);
  ctx.fillStyle = topThree ? COLORS.white : COLORS.rankText;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(row.rank).padStart(2, "0"), rankX + RANK_SIZE / 2, top + RANK_SIZE / 2 + 1);

  const leftX = rankX + RANK_SIZE + RANK_GAP;

  // 名称
  const nameText = fitText(ctx, row.name, LEFT_W, 24, 700);
  setFont(ctx, 24, 700);
  ctx.fillStyle = COLORS.ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(nameText, leftX, top);

  // 涨跌幅 + 状态
  const pctTop = top + 34;
  const tone = row.pctDir === "up" ? COLORS.up : row.pctDir === "down" ? COLORS.down : COLORS.muted;
  const arrow = row.pctDir === "up" ? "▲ " : row.pctDir === "down" ? "▼ " : "";
  const pctLabel = `${arrow}${row.pctText}`;
  const pctFit = fitText(ctx, pctLabel, LEFT_W, 21, 700);
  setFont(ctx, 21, 700);
  ctx.fillStyle = tone;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(pctFit, leftX, pctTop);
  const pctW = measureWidth(ctx, pctFit, 21, 700);
  if (row.statusText) {
    const statusMaxW = Math.max(0, LEFT_W - pctW - 6);
    if (statusMaxW > 14) {
      const statusFit = fitText(ctx, row.statusText, statusMaxW, 18, 600);
      setFont(ctx, 18, 600);
      ctx.fillStyle = tone;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(statusFit, leftX + pctW + 6, pctTop + 2);
    }
  }

  // 代码
  if (row.code) {
    setFont(ctx, 15, 400);
    ctx.fillStyle = COLORS.subtle;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(fitText(ctx, row.code, LEFT_W, 15, 400), leftX, top + 64);
  }

  // 席位胶囊
  const buyH = linesHeight(layout.buyLines);
  const sellH = linesHeight(layout.sellLines);
  if (buyH === 0 && sellH === 0) {
    setFont(ctx, 17, 400);
    ctx.fillStyle = COLORS.subtle;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText("暂无席位胶囊", SEATS_X, top + 4);
  } else {
    if (buyH > 0) drawSeatLines(ctx, layout.buyLines, SEATS_X, top);
    if (sellH > 0) drawSeatLines(ctx, layout.sellLines, SEATS_X, top + buyH + (buyH > 0 ? SEAT_SECTION_GAP : 0));
  }
}

function drawPoster(ctx: CanvasRenderingContext2D, model: LhbPosterModel, layout: PosterLayout): void {
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, LHB_POSTER_WIDTH, layout.totalHeight);

  drawHeader(ctx, model);
  model.rows.forEach((row, i) => {
    const rowLayout = layout.rows[i];
    if (rowLayout) drawRow(ctx, row, rowLayout);
  });

  setFont(ctx, 24, 700);
  ctx.fillStyle = COLORS.footer;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const footerText = fitText(ctx, model.footer, CONTENT_W - 24, 24, 700);
  ctx.fillText(footerText, LHB_POSTER_WIDTH / 2, layout.footerY);
}

export interface LhbPosterRenderResult {
  /** 实际画布像素宽度(逻辑宽度 1080 × 2 倍) */
  width: number;
  /** 实际画布像素高度 */
  height: number;
  logicalWidth: number;
  logicalHeight: number;
}

/** 把海报模型画进给定 canvas(浏览器与测试均可注入);返回实际像素与逻辑尺寸 */
export function renderLhbPosterCanvas(model: LhbPosterModel, canvas: HTMLCanvasElement): LhbPosterRenderResult {
  canvas.width = LHB_POSTER_WIDTH * LHB_POSTER_SCALE;
  canvas.height = 300;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法获取画布上下文");
  const layout = computeLayout(ctx, model);
  canvas.height = Math.ceil(layout.totalHeight) * LHB_POSTER_SCALE;
  ctx.setTransform(LHB_POSTER_SCALE, 0, 0, LHB_POSTER_SCALE, 0, 0);
  drawPoster(ctx, model, layout);
  return {
    width: canvas.width,
    height: canvas.height,
    logicalWidth: LHB_POSTER_WIDTH,
    logicalHeight: Math.ceil(layout.totalHeight),
  };
}

export interface LhbPosterDownloadResult {
  filename: string;
  width: number;
  height: number;
}

function posterFilename(date: string | null | undefined): string {
  const day = date && ISO_DAY_RE.test(date) ? date : "未知日期";
  return `龙虎榜_${day}.png`;
}

/**
 * 导出当前榜单前 N 名为 PNG 并触发下载。
 * 仅在浏览器调用;模块导入不会触碰 document / window。
 */
export async function downloadLhbPoster(
  data: LhbDailyResult,
  opts?: { topN?: number },
): Promise<LhbPosterDownloadResult> {
  if (typeof document === "undefined") throw new Error("当前环境不支持导出图片");
  const model = buildLhbPosterModel(data, opts);
  const canvas = document.createElement("canvas");
  const rendered = renderLhbPosterCanvas(model, canvas);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error("生成 PNG 失败"));
    }, "image/png");
  });
  const filename = posterFilename(data.date);
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // 给浏览器异步开始下载留时间,再释放临时地址
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }, 1000);
  }
  return { filename, width: rendered.width, height: rendered.height };
}
