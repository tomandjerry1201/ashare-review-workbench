import { useEffect, useState } from "react";

import { backend } from "@/lib/backend";
import { NOTIFY_CHANGED } from "@/lib/notify";
import { createUnreadPoller } from "@/lib/unreadPoller";

const POLL_MS = 120_000;

/**
 * 侧栏「提醒」的未读数:页面在前台时每 2 分钟查一次,收件箱有变化时立刻刷新。
 * 后端没起来时保持上一次的数,不报错。
 * 同一时刻只允许一个请求在飞；卸载、隐藏、旧结果迟到都处理掉（见 lib/unreadPoller.ts）。
 */
export function useNotifyUnread(): number {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    const poller = createUnreadPoller({
      notify: (signal) => backend.notify({ signal }),
      onUnread: setUnread,
      isHidden: () => document.visibilityState === "hidden",
    });
    poller.refresh();
    const timer = setInterval(poller.refresh, POLL_MS);
    const onVisible = () => poller.refresh();
    const onChanged = () => poller.forceRefresh();
    document.addEventListener("visibilitychange", onVisible);
    globalThis.addEventListener(NOTIFY_CHANGED, onChanged);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      globalThis.removeEventListener(NOTIFY_CHANGED, onChanged);
      poller.dispose();
    };
  }, []);
  return unread;
}
