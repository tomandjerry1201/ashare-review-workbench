/**
 * 盯盘 · 实时动态的轮询提升到全站:只要网站开着(页面可见)就一直取行情、判断异动,
 * 不管当前停在哪个栏目。挂在 Layout 上,切栏目 / 切盯盘分页都不会中断或重新加载。
 * 浏览器标签页切到后台时由 useWatchPoll 自己暂停。
 */
import { createContext, useContext, type ReactNode } from "react";
import { useWatchPoll, type WatchPoll } from "./useWatchPoll";

const Ctx = createContext<WatchPoll | null>(null);

export function WatchPollProvider({ children }: { children: ReactNode }) {
  const poll = useWatchPoll();
  return <Ctx.Provider value={poll}>{children}</Ctx.Provider>;
}

export function useWatchPollData(): WatchPoll {
  const v = useContext(Ctx);
  if (!v) throw new Error("WatchPollProvider 没有挂上——盯盘实时动态读不到全局轮询");
  return v;
}
