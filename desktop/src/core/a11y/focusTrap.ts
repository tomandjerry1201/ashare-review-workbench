import { useEffect, useRef, type RefObject } from "react";

/** 可聚焦元素选择器（不含 disabled / tabindex=-1 / 隐藏类型输入框） */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export type DialogKeyAction = "close" | "focus" | "none";

export interface DialogKeyResult {
  action: DialogKeyAction;
  index: number;
}

/** 在 count 个可聚焦元素里按 Tab/Shift+Tab 计算下一个下标，首尾循环 */
export function trapTabTarget(count: number, currentIndex: number, shiftKey: boolean): number {
  if (count <= 0) return -1;
  if (currentIndex < 0) return shiftKey ? count - 1 : 0;
  return shiftKey ? (currentIndex - 1 + count) % count : (currentIndex + 1) % count;
}

/** 对话框键盘动作：Escape 关闭，Tab/Shift+Tab 循环焦点；其余按键不处理 */
export function dialogKeyAction(key: string, shiftKey: boolean, activeIndex: number, count: number): DialogKeyResult {
  if (key === "Escape") return { action: "close", index: -1 };
  if (key !== "Tab" || count <= 0) return { action: "none", index: -1 };
  return { action: "focus", index: trapTabTarget(count, activeIndex, shiftKey) };
}

/** 当前容器内可聚焦且可见的元素（每次按键时现查，动态内容也能跟上） */
export function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.closest("[inert]")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.hidden) return false;
    const style = typeof window !== "undefined" ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    return true;
  });
}

export interface FocusTrapOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onEscape: () => void;
  /** 关闭后把焦点还给它；不给就还回打开前的 activeElement */
  restoreFocusRef?: RefObject<HTMLElement | null>;
  /** 打开时先聚焦它；不给就聚焦对话框容器本身 */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * 对话框焦点管理：打开时记录触发元素并移入焦点，Tab 在内部循环，
 * Escape 关闭，卸载 / 关闭时把焦点还给触发元素并移除监听。
 */
export function useFocusTrap({ open, containerRef, onEscape, restoreFocusRef, initialFocusRef }: FocusTrapOptions) {
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  const restoreTarget = useRef(restoreFocusRef);
  restoreTarget.current = restoreFocusRef;
  const initialTarget = useRef(initialFocusRef);
  initialTarget.current = initialFocusRef;
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    previousFocus.current = active instanceof HTMLElement ? active : null;
    const container = containerRef.current;
    const target = initialTarget.current?.current ?? container;
    target?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      const root = containerRef.current;
      if (!root) return;
      const items = focusableIn(root);
      const activeNode = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const index = activeNode ? items.indexOf(activeNode) : -1;
      const result = dialogKeyAction(event.key, event.shiftKey, index, items.length);
      if (result.action === "close") {
        event.preventDefault();
        event.stopPropagation();
        escapeRef.current();
        return;
      }
      if (result.action === "focus") {
        event.preventDefault();
        items[result.index]?.focus();
        return;
      }
      if (event.key === "Tab") {
        // 没有任何可聚焦元素时把焦点留在对话框容器上
        event.preventDefault();
        root.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      const restore = restoreTarget.current?.current ?? previousFocus.current;
      previousFocus.current = null;
      if (restore instanceof HTMLElement && restore.isConnected) restore.focus();
    };
  }, [open, containerRef]);
}
