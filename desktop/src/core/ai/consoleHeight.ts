export const CONSOLE_MIN_H = 220;
export const CONSOLE_MAX_RATIO = 0.8;
export const CONSOLE_DEFAULT_H = 340;
export const CONSOLE_STEP = 24;

/** 当前视口允许的最大面板高度（至少保证最小高度可用） */
export function maxConsoleHeight(viewportHeight: number): number {
  const viewport = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;
  return Math.max(CONSOLE_MIN_H, Math.round(viewport * CONSOLE_MAX_RATIO));
}

/** 把高度夹在 [最小高度, 视口 * 0.8] 之间，非法值回默认高度 */
export function clampConsoleHeight(height: number, viewportHeight: number): number {
  if (!Number.isFinite(height)) return CONSOLE_DEFAULT_H;
  return Math.min(Math.max(Math.round(height), CONSOLE_MIN_H), maxConsoleHeight(viewportHeight));
}

/** 键盘调整高度：上下方向键/翻页键步进，Home/End 到两端；不认识的键返回 null */
export function stepConsoleHeight(current: number, key: string, viewportHeight: number, step = CONSOLE_STEP): number | null {
  let next: number;
  switch (key) {
    case "ArrowUp": next = current + step; break;
    case "ArrowDown": next = current - step; break;
    case "PageUp": next = current + step * 4; break;
    case "PageDown": next = current - step * 4; break;
    case "Home": next = CONSOLE_MIN_H; break;
    case "End": next = maxConsoleHeight(viewportHeight); break;
    default: return null;
  }
  return clampConsoleHeight(next, viewportHeight);
}
