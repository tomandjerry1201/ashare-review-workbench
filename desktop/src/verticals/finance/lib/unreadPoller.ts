/**
 * 侧栏未读数的轮询控制：同一时刻最多一个请求在飞、卸载/页面隐藏时取消、
 * 旧请求晚回来不覆盖新结果。抽出来便于在不依赖 DOM 的情况下单测。
 */
export interface UnreadPollerDeps {
  notify: (signal: AbortSignal) => Promise<{ inbox: { unread: number } }>;
  onUnread: (unread: number) => void;
  isHidden: () => boolean;
}

export interface UnreadPoller {
  /** 轮询/可见性事件调用：在飞或页面隐藏时跳过（隐藏时取消在飞请求） */
  refresh: () => void;
  /** 收件箱变化等需要立刻刷新的事件：取消旧请求并马上发新的 */
  forceRefresh: () => void;
  dispose: () => void;
}

export function createUnreadPoller(deps: UnreadPollerDeps): UnreadPoller {
  let alive = true;
  let seq = 0;
  let inFlight: AbortController | null = null;

  const abortInFlight = () => {
    const current = inFlight;
    inFlight = null;
    current?.abort();
  };

  const fire = (force: boolean) => {
    if (!alive) return;
    if (deps.isHidden()) {
      abortInFlight();
      return;
    }
    if (inFlight) {
      if (!force) return; // 慢请求还没回来时，定时/可见性事件不叠加
      abortInFlight();
    }
    const mine = ++seq;
    const ctl = new AbortController();
    inFlight = ctl;
    void deps.notify(ctl.signal).then(
      (o) => {
        // 只认最后一次请求的结果，且被取消/卸载后的迟到结果一律丢弃
        if (alive && mine === seq && !ctl.signal.aborted) deps.onUnread(o.inbox.unread);
      },
      () => {
        /* 后端没起来时保持上一次的数，不报错 */
      },
    ).finally(() => {
      if (inFlight === ctl) inFlight = null;
    });
  };

  return {
    refresh: () => fire(false),
    forceRefresh: () => fire(true),
    dispose: () => {
      alive = false;
      seq++;
      abortInFlight();
    },
  };
}
