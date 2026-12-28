import { useRef, type ReactNode, type RefObject } from "react";

import { useFocusTrap } from "./focusTrap";

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  /** 标题元素 id，对应 aria-labelledby */
  labelledBy: string;
  /** 说明元素 id，对应 aria-describedby */
  describedBy?: string;
  overlayClassName?: string;
  panelClassName?: string;
  /** 关闭后恢复焦点的元素（通常是触发按钮） */
  restoreFocusRef?: RefObject<HTMLElement | null>;
  /** 打开时先聚焦的元素；不给就聚焦对话框容器 */
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/** 自定义全屏浮层的通用对话框外壳：role=dialog / aria-modal / 焦点陷阱 / Escape 关闭 */
export function ModalDialog({
  open, onClose, labelledBy, describedBy, overlayClassName, panelClassName, restoreFocusRef, initialFocusRef, children,
}: ModalDialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useFocusTrap({ open, containerRef: panelRef, onEscape: onClose, restoreFocusRef, initialFocusRef });
  if (!open) return null;
  return (
    <div className={overlayClassName ?? "fixed inset-0 z-50 flex justify-end"}>
      <div className="absolute inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={panelClassName}
      >
        {children}
      </div>
    </div>
  );
}
