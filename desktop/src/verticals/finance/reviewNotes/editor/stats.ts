/**
 * 复盘笔记编辑器里的字数 / 阅读时长纯函数（SSR 与浏览器同一口径）。
 *
 * - 字符：Unicode 码点总数（含空白与标点），与 notes.ts 的正文长度上限同一口径；
 * - 汉字：CJK 统一表意文字个数；
 * - 字（words）：汉字数 + 英文 / 数字词数（一个连续字母数字串算 1 个词）；
 * - 阅读时长：按每分钟 400 个阅读单位估算，空正文为 0，非空至少 1 分钟。
 */

export const READING_UNITS_PER_MINUTE = 400;

export interface NoteStats {
  /** 全部字符（码点） */
  chars: number;
  /** 汉字个数 */
  hanzi: number;
  /** 阅读单位：汉字 + 英文 / 数字词 */
  words: number;
  /** 预计阅读分钟数（空正文为 0） */
  readingMinutes: number;
}

const HAN_RE = /\p{Script=Han}/gu;
const WORD_RE = /[A-Za-z0-9]+(?:[.'_-][A-Za-z0-9]+)*/g;

export function countChars(text: string): number {
  return [...String(text ?? "")].length;
}

export function countHanzi(text: string): number {
  const raw = String(text ?? "");
  if (!raw) return 0;
  return raw.match(HAN_RE)?.length ?? 0;
}

export function countWords(text: string): number {
  const raw = String(text ?? "");
  if (!raw) return 0;
  const hanzi = countHanzi(raw);
  // 先把汉字去掉再数英文 / 数字词，避免「茅台600519」被拆成「600519」以外的词
  const withoutHan = raw.replace(HAN_RE, " ");
  const latin = withoutHan.match(WORD_RE)?.length ?? 0;
  return hanzi + latin;
}

export function readingMinutesFor(text: string): number {
  const raw = String(text ?? "");
  if (!raw.trim()) return 0;
  const units = countWords(raw);
  return Math.max(1, Math.ceil(units / READING_UNITS_PER_MINUTE));
}

export function noteStats(content: string): NoteStats {
  const raw = String(content ?? "");
  return {
    chars: countChars(raw),
    hanzi: countHanzi(raw),
    words: countWords(raw),
    readingMinutes: readingMinutesFor(raw),
  };
}

/** 底部状态条 / 元信息共用的一行统计文案 */
export function formatNoteStats(stats: NoteStats): string {
  return `${stats.words} 字 · ${stats.chars} 字符 · 约 ${stats.readingMinutes} 分钟`;
}
