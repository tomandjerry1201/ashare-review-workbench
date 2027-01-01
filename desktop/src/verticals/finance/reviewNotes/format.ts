/** 复盘笔记展示用的纯格式化工具（北京时间口径，SSR 与浏览器一致）。 */

const pad = (n: number) => String(n).padStart(2, "0");

function beijingParts(ts: number): { y: string; m: string; d: string; hh: string; mm: string } | null {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatToParts(new Date(ts)).map((p) => [p.type, p.value]),
    );
    return { y: parts.year ?? "", m: parts.month ?? "", d: parts.day ?? "", hh: parts.hour ?? "", mm: parts.minute ?? "" };
  } catch {
    return null;
  }
}

/** 时间戳 → `YYYY-MM-DD HH:mm`（北京时间） */
export function formatBeijingDateTime(ts: number): string {
  const p = beijingParts(ts);
  if (!p) return "";
  return `${p.y}-${p.m}-${p.d} ${p.hh}:${p.mm}`;
}

/** 时间戳 → `YYYY-MM-DD`（北京时间） */
export function formatBeijingDate(ts: number): string {
  const p = beijingParts(ts);
  return p ? `${p.y}-${p.m}-${p.d}` : "";
}

/** 本地今天（YYYY-MM-DD，用于复盘日默认值） */
export function localTodayIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 附件大小：B / KB / MB */
export function formatBytes(size?: number): string {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${Math.floor(size)} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 长文阈值（超过后详情页显示「展开全文 / 收起」） */
export const LONG_CONTENT_CHARS = 520;
export function isLongContent(content: string): boolean {
  return [...String(content ?? "")].length > LONG_CONTENT_CHARS || String(content ?? "").split("\n").length > 12;
}

/** 估算正文字数（去掉 Markdown 标记与空白后的字符数，用于阅读页元信息与阅读时长） */
export function noteCharCount(content: string): number {
  const text = String(content ?? "")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|```$/gm, ""))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|\-]+/g, " ")
    .replace(/\s+/g, "");
  return [...text].length;
}

/** 阅读时长（分钟，按每分钟约 350 字估算；空正文返回 0） */
export function noteReadingMinutes(content: string): number {
  const n = noteCharCount(content);
  return n > 0 ? Math.max(1, Math.round(n / 350)) : 0;
}
