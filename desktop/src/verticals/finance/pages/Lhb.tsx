/**
 * 龙虎榜页面(/lhb/:tab):每日榜单 / 席位列表 / 席位详情 / 关注提醒。
 * 分页切换把查询参数带到新地址(每日榜单保留 date、席位列表保留 q、席位详情保留 seat),
 * URL 是各分页状态的单一真相;各分页自己加载、自己处理 loading / error / empty。
 */
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Bell, CalendarDays, CandlestickChart, ListFilter } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { PageTabs, type PageTab } from "@/components/ui/PageTabs";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { DailyTab } from "@/lhb/DailyTab";
import { SeatsTab } from "@/lhb/SeatsTab";
import { SeatDetailTab } from "@/lhb/SeatDetailTab";
import { WatchTab } from "@/lhb/WatchTab";

type LhbTab = "daily" | "seats" | "seat" | "watch";

const TABS: PageTab<LhbTab>[] = [
  { key: "daily", label: "每日榜单", icon: CalendarDays },
  { key: "seats", label: "席位列表", icon: ListFilter },
  { key: "seat", label: "席位详情", icon: CandlestickChart },
  { key: "watch", label: "关注提醒", icon: Bell },
];
const isTab = (v: string | undefined): v is LhbTab => TABS.some((t) => t.key === v);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function Lhb() {
  const { tab: rawTab } = useParams();
  const tab: LhbTab = isTab(rawTab) ? rawTab : "daily";
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const rawDate = params.get("date");
  const dateParam = rawDate && ISO_DAY.test(rawDate) ? rawDate : null;

  const pickTab = (next: LhbTab) => {
    const search = params.toString();
    navigate({ pathname: `/lhb/${next}`, search: search ? `?${search}` : "" });
  };

  const subtitle = dateParam && (tab === "daily" || tab === "watch")
    ? `数据日期 ${dateParam} · 交易所公开披露的龙虎榜数据`
    : "交易所公开披露的龙虎榜数据 · 仅用于复盘研究";

  return (
    <div>
      <PageHeader title="龙虎榜" subtitle={subtitle} />
      <PageTabs label="龙虎榜的分页" value={tab} onChange={pickTab} options={TABS} />
      {tab === "daily" ? <DailyTab />
        : tab === "seats" ? <SeatsTab />
          : tab === "seat" ? <SeatDetailTab />
            : <WatchTab />}
      <Disclaimer />
    </div>
  );
}
