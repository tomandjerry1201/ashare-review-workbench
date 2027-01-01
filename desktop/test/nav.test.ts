import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { NAV_SECTIONS, isGroup, isNavIcon, movedUrl, navPageOf, navTitle, sectionHome, sectionPages, withSectors } from "../src/verticals/finance/lib/nav.ts";

const SECTOR_LIST: { key: string; label: string; icon?: string }[] =
  JSON.parse(readFileSync(new URL("../src/verticals/finance/data/sectors.json", import.meta.url), "utf8")).sectors;
const FULL = withSectors(NAV_SECTIONS, SECTOR_LIST);

test("当前页归属：本身和子路径都算它，首页只认 /，认不出的是 null", () => {
  assert.equal(navPageOf("/")?.page.label, "首页");
  assert.equal(navPageOf("/intel/news")?.page.label, "资讯雷达");
  assert.equal(navPageOf("/intel/news")?.section.label, "产业研究");
  assert.deepEqual(navPageOf("/intel/news")?.trail.map((x) => x.label), ["产业研究", "产业资讯"]);
  assert.equal(navPageOf("/watch")?.page.label, "实时动态");
  assert.equal(navPageOf("/watch/intraday")?.page.label, "竞价与盘中", "盯盘的第二页不算成实时动态的子路径");
  assert.equal(navPageOf("/watch/intraday")?.section.label, "盯盘");
  // 没接板块名单时，板块页算板块研究总览；接上后算它自己
  assert.equal(navPageOf("/sectors/humanoid")?.page.label, "板块研究");
  assert.equal(navPageOf("/sectors/humanoid", FULL)?.page.label, "人形机器人");
  assert.equal(navPageOf("/sectors/humanoid", FULL)?.section.label, "产业研究");
  assert.deepEqual(navPageOf("/sectors/humanoid", FULL)?.trail.map((x) => x.label), ["产业研究", "板块研究"]);
  assert.equal(navPageOf("/sectors", FULL)?.page.to, "/sectors");
  assert.equal(navPageOf("/sectors/no-such", FULL)?.page.to, "/sectors", "名单里没有的板块地址退回总览");
  assert.equal(navPageOf("/sectors/humanoidx", FULL)?.page.to, "/sectors", "前缀相同的别的地址不算这个板块");
  assert.equal(navPageOf("/watchlist")?.section.label, "交易日志");
  assert.equal(navPageOf("/watchlist")?.page.label, "自选");
  assert.equal(navPageOf("/portfolio")?.section.label, "交易日志");
  assert.equal(navPageOf("/portfolio")?.page.label, "持仓");
  assert.equal(navPageOf("/journal")?.section.label, "交易日志");
  assert.equal(navPageOf("/journal")?.page.label, "交易记录");
  assert.equal(navPageOf("/calendar")?.section.label, "事件日历");
  assert.equal(navPageOf("/inbox")?.section.label, "提醒");
  assert.equal(navPageOf("/my-stocks"), null, "旧的自选与持仓地址已改成跳转，不再是导航页");
  assert.equal(navPageOf("/research")?.section.label, "产业研究");
  assert.deepEqual(navPageOf("/research")?.trail.map((x) => x.label), ["产业研究", "研究工具"]);
  assert.equal(navPageOf("/debate")?.section.label, "产业研究");
  assert.equal(navPageOf("/news-flash")?.section.label, "新闻热榜");
  assert.equal(navPageOf("/news-flash")?.page.label, "新闻快讯");
  assert.equal(navPageOf("/hot-rank")?.section.label, "新闻热榜");
  assert.equal(navPageOf("/hot-rank")?.page.label, "平台热榜");
  assert.equal(navPageOf("/stock-review")?.section.label, "复盘");
  assert.equal(navPageOf("/stock-review")?.page.label, "个股复盘");
  assert.equal(navPageOf("/stock-review")?.page.to, "/stock-review");
  assert.equal(navTitle("/stock-review"), "个股复盘");
  assert.equal(navPageOf("/stock-linkage")?.section.label, "复盘");
  assert.equal(navPageOf("/stock-linkage")?.page.label, "分时联动");
  assert.equal(navPageOf("/stock-linkage")?.page.to, "/stock-linkage");
  assert.equal(navTitle("/stock-linkage"), "分时联动");
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "复盘")!.pages.map((p) => p.to), ["/shortline", "/stock-review", "/stock-linkage", "/daily-review", "/review-notes"]);
  assert.equal(sectionHome(NAV_SECTIONS.find((s) => s.label === "复盘")!), "/shortline", "点复盘仍默认进情绪复盘");
  assert.equal(navPageOf("/review-notes")?.section.label, "复盘");
  assert.equal(navPageOf("/review-notes")?.page.label, "复盘笔记");
  assert.equal(navPageOf("/review-notes")?.page.to, "/review-notes");
  assert.equal(navPageOf("/review-notes")?.page.icon, "NotebookPen");
  assert.ok(isNavIcon(navPageOf("/review-notes")!.page.icon));
  assert.equal(navTitle("/review-notes"), "复盘笔记");
  // 个股详情 / 交易记录详情只给顶栏标题，不算导航页；/stock-review 不能被 /stock/ 误匹配
  assert.equal(navPageOf("/stock/600519"), null);
  assert.equal(navPageOf("/trade/trade-xxx"), null);
  assert.equal(navPageOf("/stock"), null);
  assert.equal(navPageOf("/trade"), null);
  assert.equal(navTitle("/stock/600519"), "个股详情");
  assert.equal(navTitle("/trade/trade-xxx"), "交易记录详情");
  assert.equal(navTitle("/stock-review"), "个股复盘");
  const allNavTos = NAV_SECTIONS.flatMap(sectionPages).map((p) => p.to);
  assert.ok(!allNavTos.some((to) => to === "/stock" || to.startsWith("/stock/") || to === "/trade" || to.startsWith("/trade/")), "个股详情与交易记录详情不进左侧导航");
  // 复盘下的二级分组「龙虎榜」：4 个三级页面，图标都已登记
  const review = NAV_SECTIONS.find((s) => s.label === "复盘")!;
  assert.deepEqual(review.children?.map((c) => c.label), ["龙虎榜"]);
  const lhb = review.children![0]!;
  assert.equal(lhb.icon, "Radar");
  assert.ok(isGroup(lhb), "龙虎榜下有 4 个页面，是分组");
  assert.deepEqual(lhb.pages.map((p) => p.to), ["/lhb/daily", "/lhb/seats", "/lhb/seat", "/lhb/watch"]);
  assert.deepEqual(lhb.pages.map((p) => p.label), ["每日榜单", "席位列表", "席位详情", "关注提醒"]);
  assert.deepEqual(lhb.pages.map((p) => p.icon), ["CalendarDays", "ListFilter", "CandlestickChart", "Bell"]);
  assert.ok(isNavIcon(lhb.icon));
  for (const p of lhb.pages) assert.ok(isNavIcon(p.icon), `${p.label} 的图标「${p.icon}」没登记`);
  assert.equal(sectionHome(lhb), "/lhb/daily");
  assert.equal(navPageOf("/lhb/daily")?.section.label, "复盘");
  assert.equal(navPageOf("/lhb/daily")?.page.label, "每日榜单");
  assert.equal(navPageOf("/lhb/seats")?.page.to, "/lhb/seats");
  assert.deepEqual(navPageOf("/lhb/seats")?.trail.map((x) => x.label), ["复盘", "龙虎榜"]);
  assert.equal(navPageOf("/lhb/seat")?.page.label, "席位详情");
  assert.equal(navPageOf("/lhb/seat")?.page.to, "/lhb/seat");
  assert.equal(navPageOf("/lhb/watch")?.page.label, "关注提醒");
  assert.equal(navTitle("/lhb/daily"), "每日榜单");
  assert.equal(navTitle("/lhb/watch"), "关注提醒");
  assert.equal(navPageOf("/lhbad"), null, "前缀相同的别的地址不算龙虎榜");
  assert.equal(navPageOf("/lhb"), null, "未指定分页的 /lhb 由路由重定向到每日榜单");
  // 前缀相同但不是子路径的不能算进去（/notes 不是 /no 的子页）
  assert.equal(navPageOf("/intelx"), null);
  assert.equal(navPageOf("/stock-data"), null);
  assert.equal(navPageOf("/nope"), null);
});

test("顶栏标题跟着当前页；认不出的显示「工作空间」", () => {
  assert.equal(navTitle("/watchlist"), "自选");
  assert.equal(navTitle("/portfolio"), "持仓");
  assert.equal(navTitle("/journal"), "交易记录");
  assert.equal(navTitle("/calendar"), "事件日历");
  assert.equal(navTitle("/inbox"), "提醒");
  assert.equal(navTitle("/signals/gpu-rent"), "产业信号");
  assert.equal(navTitle("/research"), "个股深挖");
  assert.equal(navTitle("/debate"), "多空辩论");
  assert.equal(navTitle("/review-notes"), "复盘笔记");
  assert.equal(navTitle("/stock/600519"), "个股详情");
  assert.equal(navTitle("/trade/trade-xxx"), "交易记录详情");
  assert.equal(navTitle("/stock-review"), "个股复盘");
  assert.equal(navTitle("/stock/600519/detail"), "工作空间");
  assert.equal(navTitle("/whatever"), "工作空间");
  assert.equal(navTitle("/sectors/pcb", FULL), "PCB");
  assert.equal(navTitle("/sectors", FULL), "板块研究");
});

test("每个页面只出现一次；只有一页的一级直接是链接，几页的才是组", () => {
  const tos = NAV_SECTIONS.flatMap((s) => s.pages.map((p) => p.to));
  assert.equal(new Set(tos).size, tos.length);
  assert.deepEqual(NAV_SECTIONS.filter(isGroup).map((s) => s.label), ["盯盘", "复盘", "交易日志", "新闻热榜", "产业研究"]);
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "交易日志")!.pages.map((p) => p.to), ["/watchlist", "/portfolio", "/journal"], "自选、持仓放在最左边，默认进自选");
  assert.equal(sectionHome(NAV_SECTIONS.find((s) => s.label === "交易日志")!), "/watchlist");
  assert.equal(sectionHome(NAV_SECTIONS.find((s) => s.label === "提醒")!), "/inbox");
  assert.equal(sectionHome(NAV_SECTIONS.find((s) => s.label === "事件日历")!), "/calendar");
  assert.ok(!NAV_SECTIONS.some((s) => s.label === "我的股票"), "我的股票不再是一级栏目");
  for (const s of NAV_SECTIONS.filter((x) => !isGroup(x))) assert.equal(s.pages[0]!.label, s.label, "单页一级的名字和页面一致");
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "产业研究")!.children!.map((s) => s.label), ["板块研究", "产业资讯", "研究工具", "资料库"]);
});

test("产业研究 > 板块研究直接列各板块（按名单顺序、各带图标），点它进总览；别的栏目不变", () => {
  assert.ok(SECTOR_LIST.length >= 20, `板块名单只有 ${SECTOR_LIST.length} 个`);
  const research = FULL.find((s) => s.label === "产业研究")!;
  const board = research.children!.find((s) => s.label === "板块研究")!;
  assert.deepEqual(board.pages.map((p) => p.to), SECTOR_LIST.map((s) => `/sectors/${s.key}`), "板块研究里不再多一项总览");
  assert.deepEqual(board.pages.map((p) => p.label), SECTOR_LIST.map((s) => s.label));
  assert.equal(board.overview?.to, "/sectors");
  assert.equal(sectionHome(research), "/sectors", "产业研究本身没有页面时进第一个子组的总览");
  assert.equal(sectionHome(board), "/sectors");
  assert.equal(sectionHome(research.children!.find((s) => s.label === "研究工具")!), "/research", "没有总览的组进第一个页面");
  // 每个板块在数据里写了登记过的图标，而且各不相同（新增板块忘了配图标这里会红）
  for (const s of SECTOR_LIST) assert.ok(isNavIcon(s.icon), `${s.label} 的图标「${s.icon}」没登记`);
  assert.equal(new Set(SECTOR_LIST.map((s) => s.icon)).size, SECTOR_LIST.length, "板块图标有重复");
  assert.deepEqual(board.pages.map((p) => p.icon), SECTOR_LIST.map((s) => s.icon));
  // 不认识的图标名不会让侧栏崩：退回格子图标
  const odd = withSectors(NAV_SECTIONS, [{ key: "x", label: "X", icon: "NoSuchIcon" }, { key: "y", label: "Y" }]);
  const oddBoard = odd.find((s) => s.label === "产业研究")!.children!.find((s) => s.label === "板块研究")!;
  assert.deepEqual(oddBoard.pages.map((p) => p.icon), ["LayoutGrid", "LayoutGrid"]);
  const tos = FULL.flatMap((s) => s.pages.map((p) => p.to));
  assert.equal(new Set(tos).size, tos.length, "接上板块后地址仍不重复（各组页面合并检查）");
  const allTos = FULL.flatMap((s) => [...s.pages, ...(s.children ?? []).flatMap((c) => c.pages)].map((p) => p.to));
  assert.equal(new Set(allTos).size, allTos.length, "全部页面地址不重复");
  for (const s of FULL.filter((x) => x.label !== "产业研究")) assert.equal(s, NAV_SECTIONS.find((x) => x.label === s.label), `${s.label} 原样返回`);
  assert.equal(NAV_SECTIONS.find((s) => s.label === "产业研究")!.children!.find((c) => c.label === "板块研究")!.pages.length, 0, "原数据不被改动");
});

test("旧地址跳转：带上原来的查询参数和锚点，再切到对应分页", () => {
  assert.equal(movedUrl("/my-stocks", "", "", "watch"), "/my-stocks?tab=watch");
  assert.equal(movedUrl("/research", "?symbol=600519", "", "debate"), "/research?symbol=600519&tab=debate");
  assert.equal(movedUrl("/research", "?symbol=00700.HK", "#x", undefined), "/research?symbol=00700.HK#x");
  // 原地址里自带的 tab 被新分页覆盖，不会出现两个 tab
  assert.equal(movedUrl("/my-stocks", "?tab=old&x=1", "", "hold"), "/my-stocks?tab=hold&x=1");
  assert.equal(movedUrl("/research", "", ""), "/research");
});
