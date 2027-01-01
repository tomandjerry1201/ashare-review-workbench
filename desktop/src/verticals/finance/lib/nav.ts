/**
 * 左侧导航的结构（只有数据，没有组件）：侧栏、顶栏标题、首页目录的分组和测试都读这一份。
 *
 * 最多三级：
 * - 只有一个页面的一级栏目直接是链接；有几个页面的是一组：一级文字进第一个页面，旁边的三角展开二级。
 * - 产业研究是三级栏目：下面先分组（板块研究 / 产业资讯 / 研究工具 / 资料库），组里再列页面；
 *   板块研究的二级以「总览」形式列出全部板块，各板块在它下面（名单和图标在 `data/sectors.json`，
 *   这个文件不读 JSON —— 侧栏用 `withSectors()` 把名单拼进来，README 栏目表把各板块合成一行）。
 * - 新闻热榜是一级组：新闻快讯 + 平台热榜（聚合东财 / 股吧人气榜与同花顺热榜）。
 * 页面里自己的小分类（资讯来源、GPU 租金、持仓里的收益 / 流水 / 体检 / 回放）只在页面里切，不占侧栏。
 *
 * 顺序按炒股的人每天的先后：先看自己的股票怎么样（首页），再复盘，再看新闻热榜、做产业研究；
 * 候选池放研究工具最后。事件日历和提醒各自是一级栏目（不再挂在「我的股票」下面）。
 * Ashare Review Workbench 偏短线：复盘一组里情绪复盘排第一，点「复盘」直接进情绪复盘；
 * 复盘下再分一组「龙虎榜」（每日榜单 / 席位列表 / 席位详情 / 关注提醒），每日复盘后面接「复盘笔记」。
 * 个股详情（/stock/<代码>）和交易记录详情（/trade/<编号>）从页面里的链接进入，不占侧栏，
 * 只在 navTitle 里给顶栏标题，不算 NAV_SECTIONS 里的导航页。
 * 首页和复盘之间加「盯盘」一组（实时动态 / 竞价与盘中），盘中先看这里；
 * 「交易日志」把自选、持仓放在最左边（点组名默认进自选），后面才是交易记录（页内再分记录 / 风险与纪律 / 复查 / 模式卡）。
 */
export const NAV_ICONS = [
  "Home", "Swords", "Activity", "Flame", "Zap", "Gavel", "Radar", "Thermometer", "LayoutGrid", "CandlestickChart",
  "FlaskConical", "ListFilter", "Star", "Wallet", "CalendarDays", "Bell", "Library", "FileText", "NotebookPen", "Settings", "BookOpenCheck", "Newspaper",
  // 各板块（sectors.json 的 icon 字段）
  "Bot", "Cpu", "MemoryStick", "Cable", "CircuitBoard", "Microchip", "BatteryFull", "Plane", "Car", "Pill",
  "UtilityPole", "Shield", "Atom", "Rocket", "Dna", "Pickaxe", "BrainCircuit", "Glasses", "BatteryCharging", "Database",
] as const;
export type NavIcon = (typeof NAV_ICONS)[number];
export const isNavIcon = (x: unknown): x is NavIcon => typeof x === "string" && (NAV_ICONS as readonly string[]).includes(x);

export interface NavPage { to: string; label: string; icon: NavIcon }
export interface NavSection {
  /** 栏目名；同时是展开状态的存储键的一部分 */
  label: string;
  icon: NavIcon;
  pages: NavPage[];
  /** 第三级分组（产业研究下的板块研究 / 产业资讯 / 研究工具 / 资料库） */
  children?: NavSection[];
  /** 点组名进的总览页，不在二级里列（板块研究：点它看全部板块一览，下面直接是各板块） */
  overview?: NavPage;
  /** 二级/三级在 pages 之后接着列各板块（板块研究） */
  listsSectors?: true;
  /** 固定在侧栏底部（设置） */
  pinned?: true;
}

export const NAV_SECTIONS: NavSection[] = [
  { label: "首页", icon: "Home", pages: [{ to: "/", label: "首页", icon: "Home" }] },
  { label: "盯盘", icon: "Zap", pages: [
    { to: "/watch", label: "实时动态", icon: "Zap" },
    { to: "/watch/intraday", label: "竞价与盘中", icon: "Gavel" },
  ] },
  { label: "复盘", icon: "Flame", pages: [
    { to: "/shortline", label: "情绪复盘", icon: "Flame" },
    { to: "/stock-review", label: "个股复盘", icon: "CandlestickChart" },
    { to: "/stock-linkage", label: "分时联动", icon: "Radar" },
    { to: "/daily-review", label: "每日复盘", icon: "Activity" },
    { to: "/review-notes", label: "复盘笔记", icon: "NotebookPen" },
  ], children: [
    { label: "龙虎榜", icon: "Radar", pages: [
      { to: "/lhb/daily", label: "每日榜单", icon: "CalendarDays" },
      { to: "/lhb/seats", label: "席位列表", icon: "ListFilter" },
      { to: "/lhb/seat", label: "席位详情", icon: "CandlestickChart" },
      { to: "/lhb/watch", label: "关注提醒", icon: "Bell" },
    ] },
  ] },
  { label: "交易日志", icon: "BookOpenCheck", pages: [
    { to: "/watchlist", label: "自选", icon: "Star" },
    { to: "/portfolio", label: "持仓", icon: "Wallet" },
    { to: "/journal", label: "交易记录", icon: "BookOpenCheck" },
  ] },
  { label: "新闻热榜", icon: "Newspaper", pages: [
    { to: "/news-flash", label: "新闻快讯", icon: "Newspaper" },
    { to: "/hot-rank", label: "平台热榜", icon: "Flame" },
  ] },
  { label: "产业研究", icon: "LayoutGrid", pages: [], children: [
    { label: "板块研究", icon: "LayoutGrid", overview: { to: "/sectors", label: "板块研究", icon: "LayoutGrid" }, listsSectors: true, pages: [] },
    { label: "产业资讯", icon: "Radar", pages: [
      { to: "/intel", label: "资讯雷达", icon: "Radar" },
      { to: "/signals", label: "产业信号", icon: "Thermometer" },
    ] },
    { label: "研究工具", icon: "FlaskConical", pages: [
      { to: "/research", label: "个股深挖", icon: "CandlestickChart" },
      { to: "/debate", label: "多空辩论", icon: "Swords" },
      { to: "/backtest", label: "回测", icon: "FlaskConical" },
      { to: "/candidates", label: "候选池", icon: "ListFilter" },
    ] },
    { label: "资料库", icon: "Library", pages: [
      { to: "/my-reports", label: "我的研报", icon: "FileText" },
      { to: "/notes", label: "研究记录", icon: "NotebookPen" },
    ] },
  ] },
  { label: "事件日历", icon: "CalendarDays", pages: [{ to: "/calendar", label: "事件日历", icon: "CalendarDays" }] },
  { label: "提醒", icon: "Bell", pages: [{ to: "/inbox", label: "提醒", icon: "Bell" }] },
  { label: "设置", icon: "Settings", pages: [{ to: "/settings", label: "设置", icon: "Settings" }], pinned: true },
];

/** 有下级栏目的一级/分组（展开 / 收起、收起侧栏时弹出下级） */
export const isGroup = (s: NavSection) => s.pages.length > 1 || !!s.children?.length || !!s.listsSectors;

/** 栏目（含下级）点进去的页面：有总览页进总览，否则进第一个页面，再否则进第一个子组 */
export const sectionHome = (s: NavSection): string =>
  (s.overview ?? s.pages[0])?.to ?? s.children?.map(sectionHome).find(Boolean) ?? "/";

/** 栏目（含下级）下所有能认出来的页面（总览页 + 页面 + 子组页面） */
export const sectionPages = (s: NavSection): NavPage[] => [
  ...(s.overview ? [s.overview] : []),
  ...s.pages,
  ...(s.children ?? []).flatMap(sectionPages),
];

/** 侧栏里一个板块：地址里的 key、名字、图标（sectors.json 里写的；不认识的名字用格子图标） */
export interface SectorLink { key: string; label: string; icon?: string }

/** 把各板块按名单顺序接到「板块研究」的页面里；没有 listsSectors 的分支原样返回（不改动原数据） */
export function withSectors(sections: NavSection[], sectors: readonly SectorLink[]): NavSection[] {
  const fill = (s: NavSection): NavSection => {
    if (s.listsSectors) {
      return { ...s, pages: [...s.pages, ...sectors.map((x): NavPage => ({ to: `/sectors/${x.key}`, label: x.label, icon: isNavIcon(x.icon) ? x.icon : "LayoutGrid" }))] };
    }
    if (!s.children?.length) return s;
    const children = s.children.map(fill);
    return children.every((c, i) => c === s.children![i]) ? s : { ...s, children };
  };
  return sections.map(fill);
}

export interface NavPageMatch {
  /** 最外层一级栏目（侧栏按它做当前栏目高亮） */
  section: NavSection;
  page: NavPage;
  /** 从一级栏目走到匹配分组的路径（含当前分组，用于逐级展开与高亮） */
  trail: NavSection[];
}

/**
 * 这个地址属于哪个页面：本身或它下面的子路径（/intel/news 算资讯雷达）。首页只认 "/" 本身。
 * 几个都对得上时取地址最长的那个：接了板块以后 /sectors/humanoid 算「人形机器人」，不算板块研究总览。
 */
export function navPageOf(pathname: string, sections: NavSection[] = NAV_SECTIONS): NavPageMatch | null {
  let best: NavPageMatch | null = null;
  const visit = (top: NavSection, node: NavSection, trail: NavSection[]) => {
    const nextTrail = [...trail, node];
    const pages: NavPage[] = [...(node.overview ? [node.overview] : []), ...node.pages];
    for (const page of pages) {
      const hit = pathname === page.to || (page.to !== "/" && pathname.startsWith(`${page.to}/`));
      if (hit && (!best || page.to.length > best.page.to.length)) best = { section: top, page, trail: nextTrail };
    }
    for (const child of node.children ?? []) visit(top, child, nextTrail);
  };
  for (const section of sections) visit(section, section, []);
  return best;
}

/** 不在左侧导航里的详情页顶栏标题（从页面里的股票 / 交易链接进入；/stock-review 不会被 /stock/ 误匹配） */
const DETAIL_TITLES: readonly [RegExp, string][] = [
  [/^\/stock\/[^/]+\/?$/, "个股详情"],
  [/^\/trade\/[^/]+\/?$/, "交易记录详情"],
];

/** 顶栏显示的当前位置 */
export const navTitle = (pathname: string, sections: NavSection[] = NAV_SECTIONS) =>
  navPageOf(pathname, sections)?.page.label ??
  DETAIL_TITLES.find(([pattern]) => pattern.test(pathname))?.[1] ??
  "工作空间";

/** 搬了家的旧地址跳去哪：原来的查询参数和锚点照带（如 `?symbol=`），再切到新页面里对应的分页（覆盖原来的 tab）。 */
export function movedUrl(to: string, search: string, hash: string, tab?: string): string {
  const q = new URLSearchParams(search);
  if (tab) q.set("tab", tab);
  const s = q.toString();
  return `${to}${s ? `?${s}` : ""}${hash}`;
}
