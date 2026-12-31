import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Outlet, useLocation, useNavigate, useNavigation } from "react-router-dom";
import {
  Activity, Bell, BookOpenCheck, ChevronDown, Flame, Gavel, Zap, CalendarDays, CandlestickChart, ChevronsLeft, ChevronsRight, Eye, EyeOff, FileText, FlaskConical, Github, Globe, Home, LayoutGrid, Library, ListFilter, Menu, X, Moon, NotebookPen, Newspaper, Radar, Settings, Star, Sun, Swords, Thermometer, UserRound, Wallet,
  Atom, BatteryCharging, BatteryFull, Bot, BrainCircuit, Cable, Car, CircuitBoard, Cpu, Database, Dna, Glasses, MemoryStick, Microchip, Pickaxe, Pill, Plane, Rocket, Shield, UtilityPole,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { PhoenixTreeLogo } from "@/components/ui/PhoenixTreeLogo";
import { AiPageProvider } from "../../../../core/ai/pageContext";
import { FinanceAiDock } from "@/components/ui/FinanceAiDock";
import { UpdateBanner } from "./UpdateBanner";
import { FontScaleMenu } from "@/components/ui/FontScaleMenu";
import { useDarkMode } from "@/hooks/useDarkMode";
import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import { storageGet, storageSet } from "@/lib/storage";
import { useAiRuntime } from "@/hooks/useAiRuntime";
import { aiConnectionLabel } from "@/lib/aiConnection";
import { useNotifyUnread } from "@/hooks/useNotifyUnread";
import { NAV_SECTIONS, isGroup, navPageOf, navTitle, sectionHome, sectionPages, withSectors, type NavIcon, type NavSection } from "@/lib/nav";
import sectorsData from "@/data/sectors.json";
import { BRAND_MARK, PRODUCT_NAME, REPO_URL } from "@/lib/brand";
import { WatchPollProvider } from "@/shortline/WatchPollContext";

// 作者联系方式
const X_URL = "https://x.com/linsizhen";

const ICONS: Record<NavIcon, LucideIcon> = {
  Home, Swords, Activity, Flame, Zap, Gavel, Radar, Thermometer, LayoutGrid, CandlestickChart, FlaskConical, ListFilter, Star, Wallet, CalendarDays, Bell, Library, FileText, NotebookPen, Settings, BookOpenCheck, Newspaper,
  Bot, Cpu, MemoryStick, Cable, CircuitBoard, Microchip, BatteryFull, Plane, Car, Pill,
  UtilityPole, Shield, Atom, Rocket, Dna, Pickaxe, BrainCircuit, Glasses, BatteryCharging, Database,
};

// 栏目的展开状态，按路径（一级/二级）各存一个键。
// 🔴 键名带版本号（v4 = 2026-12 三级导航：产业研究下再分板块研究 / 产业资讯 / 研究工具 / 资料库）。
//    没存过 = 跟着当前页走：当前页在这组里就展开，否则收起 —— 一打开先看到一层干净的总览。
const groupKey = (path: string) => `vr-nav4-${path}`;
const hasInbox = (s: NavSection) => s.pages.some((p) => p.to === "/inbox");
// 板块研究的二级接上各板块（名单和图标就是板块研究页读的那份）
const SECTIONS = withSectors(NAV_SECTIONS, sectorsData.sectors);
const MAIN_SECTIONS = SECTIONS.filter((s) => !s.pinned);
const PINNED_SECTIONS = SECTIONS.filter((s) => s.pinned);
/** 所有可展开的分组，key 是从一级栏目到当前组的路径 */
function collectGroups(sections: NavSection[], parent = ""): { node: NavSection; key: string }[] {
  const out: { node: NavSection; key: string }[] = [];
  for (const s of sections) {
    const key = parent ? `${parent}/${s.label}` : s.label;
    if (isGroup(s)) out.push({ node: s, key });
    if (s.children?.length) out.push(...collectGroups(s.children, key));
  }
  return out;
}
const ALL_GROUPS = collectGroups(SECTIONS);

export function Layout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const aiRuntime = useAiRuntime();
  const { dark, toggle } = useDarkMode();
  const privacy = usePrivacyMode();
  const navRef = useRef<HTMLElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const [mobile, setMobile] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches);
  const [mobileOpen, setMobileOpen] = useState(false);
  const closeMobileNav = () => {
    setMobileOpen(false);
    // The opener is inert until React commits the closed state.
    requestAnimationFrame(() => menuRef.current?.focus());
  };
  const [collapsed, setCollapsed] = useState(() => storageGet("vr-sidebar") === "collapsed");
  /** 用户点过的展开 / 收起（没点过的组跟着当前页走） */
  const [openGroups, setOpenGroups] = useState<Record<string, boolean | undefined>>(() =>
    Object.fromEntries(ALL_GROUPS.map(({ key }) => {
      const v = storageGet(groupKey(key));
      return [key, v === "open" ? true : v === "closed" ? false : undefined];
    })));
  const here = navPageOf(pathname, SECTIONS);
  const isCurrent = (s: NavSection) => here?.trail.includes(s) ?? false;
  const isOpen = (s: NavSection, path: string) => openGroups[path] ?? isCurrent(s);
  const toggleGroup = (s: NavSection, path: string) => {
    const next = !isOpen(s, path);
    setOpenGroups((prev) => ({ ...prev, [path]: next }));
    storageSet(groupKey(path), next ? "open" : "closed");
  };
  /** 点分组整行：已在这组里就只展开 / 收起；不在就展开并进入这组的首页，别让高亮停在别的栏目上 */
  const openGroup = (s: NavSection, path: string, inSection: boolean) => {
    if (!inSection) {
      setOpenGroups((prev) => ({ ...prev, [path]: true }));
      storageSet(groupKey(path), "open");
      navigate(sectionHome(s));
      return;
    }
    toggleGroup(s, path);
  };
  /** 侧栏收成图标时，点一级图标在旁边弹出它的二级栏目 */
  const [flyout, setFlyout] = useState<{ label: string; top: number } | null>(null);
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const flyoutOpener = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    storageSet("vr-sidebar", collapsed ? "collapsed" : "expanded");
  }, [collapsed]);

  // 品牌区、「设置」和底部链接固定，导航本身会滚动。窗口偏矮、二级栏目又展开时，
  // 当前页可能刚好落在可视区外 —— 路由变化后把当前项拉回视野。
  useEffect(() => {
    const nav = navRef.current;
    const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !active) return;
    const n = nav.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    const breathingRoom = 8;
    if (a.top < n.top + breathingRoom) nav.scrollTop -= n.top + breathingRoom - a.top;
    if (a.bottom > n.bottom - breathingRoom) nav.scrollTop += a.bottom - (n.bottom - breathingRoom);
  }, [pathname, collapsed]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 767px)");
    const update = () => {
      setMobile(query.matches);
      setMobileOpen(false);
      if (query.matches && sidebarRef.current?.contains(document.activeElement)) {
        requestAnimationFrame(() => menuRef.current?.focus());
      }
    };
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => { setMobileOpen(false); setFlyout(null); }, [pathname]);
  // 弹出的二级栏目：打开时焦点进第一项；Escape 关掉并把焦点还给图标；点别处关掉
  useEffect(() => {
    if (!flyout) return;
    flyoutRef.current?.querySelector<HTMLElement>("a")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); setFlyout(null); flyoutOpener.current?.focus(); }
    };
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!flyoutRef.current?.contains(t) && !flyoutOpener.current?.contains(t)) setFlyout(null);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("mousedown", down);
    return () => { document.removeEventListener("keydown", key); document.removeEventListener("mousedown", down); };
  }, [flyout]);
  useEffect(() => {
    if (!mobileOpen || !mobile) return;
    sidebarRef.current?.querySelector<HTMLElement>("a,button")?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeMobileNav(); }
      if (event.key !== "Tab") return;
      const items = [...(sidebarRef.current?.querySelectorAll<HTMLElement>("a,button:not(:disabled)") ?? [])];
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, [mobile, mobileOpen]);
  const compact = collapsed && !mobile;
  useEffect(() => { if (!compact) setFlyout(null); }, [compact]);
  const unread = useNotifyUnread();
  const currentTitle = navTitle(pathname, SECTIONS);

  /** 选中一个目的页：关掉弹出的二级；手机上关抽屉并把焦点交给正文。展开 / 收起组不走这里，抽屉不关。 */
  const picked = () => {
    setFlyout(null);
    if (mobile) { setMobileOpen(false); requestAnimationFrame(() => mainRef.current?.focus()); }
  };
  // 未读角标：「提醒」是一级栏目，侧栏和收起成图标时都显示同一个数
  const unreadPill = (id: string) => unread > 0 && (
    <span id={id} className={compact ? "sr-only" : "ml-auto rounded-full bg-primary/15 px-1.5 text-[10px] font-medium leading-4 text-primary tabular-nums"}>
      {compact ? `${unread} 条未读` : <>{unread > 99 ? "99+" : unread}<span className="sr-only"> 条未读</span></>}
    </span>
  );
  const unreadDot = unread > 0 && compact && <span aria-hidden="true" className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-primary" />;
  const linkBase = "workspace-nav-link flex min-w-0 items-center text-[13px] transition-colors";
  const idle = "text-muted-foreground hover:bg-muted/50 hover:text-foreground";

  const pageLinks = (s: NavSection, inFlyout: boolean) => s.pages.map(({ to, icon, label }) => {
    const PIcon = ICONS[icon];
    const inbox = to === "/inbox";
    return <Link key={to} to={to} aria-label={label} aria-current={here?.page.to === to ? "page" : undefined}
      aria-describedby={inbox && unread > 0 ? (inFlyout ? "nav-inbox-unread-flyout" : "nav-inbox-unread") : undefined}
      onClick={picked}
      className={cn("workspace-nav-link flex items-center gap-2 px-2 py-1 text-xs", here?.page.to === to ? "font-medium" : "text-muted-foreground hover:bg-muted/40 hover:text-foreground")}>
      <PIcon className="h-3.5 w-3.5 shrink-0" /><span>{label}</span>
      {inbox && unread > 0 && <span id={inFlyout ? "nav-inbox-unread-flyout" : "nav-inbox-unread"}
        className="ml-auto rounded-full bg-primary/15 px-1.5 text-[10px] font-medium leading-4 text-primary tabular-nums">
        {unread > 99 ? "99+" : unread}<span className="sr-only"> 条未读</span>
      </span>}
    </Link>;
  });

  const renderSection = (s: NavSection, path = s.label, depth = 0): ReactNode => {
    const Icon = ICONS[s.icon];
    const inSection = isCurrent(s);
    if (!isGroup(s)) {
      const { to } = s.pages[0]!;
      const inboxPage = to === "/inbox";
      const describedBy = inboxPage && unread > 0 ? "nav-inbox-unread" : undefined;
      return <Link key={path} to={to} aria-label={s.label} aria-current={inSection ? "page" : undefined} title={compact ? s.label : undefined}
        aria-describedby={describedBy}
        onClick={picked}
        className={cn(linkBase, compact ? "justify-center p-2" : depth === 0 ? "gap-2.5 px-2.5 py-1.5" : "gap-1.5 py-1 text-xs", inSection ? "font-medium" : idle)}>
        <span className="relative shrink-0"><Icon className={depth === 0 ? "h-4 w-4" : "h-3.5 w-3.5"} />{inboxPage && unreadDot}</span>{!compact && <span className="min-w-0 flex-1 truncate">{s.label}</span>}
        {inboxPage && unreadPill("nav-inbox-unread")}
      </Link>;
    }
    const inbox = hasInbox(s);
    const describedBy = inbox && unread > 0 ? "nav-section-unread" : undefined;
    if (compact) {
      return <button key={path} type="button" aria-label={`${s.label}（打开下级栏目）`} title={s.label}
        aria-haspopup="true" aria-expanded={flyout?.label === s.label} aria-describedby={describedBy}
        data-section-active={inSection ? "closed" : undefined}
        onClick={(e) => {
          if (flyout?.label === s.label) { setFlyout(null); return; }
          flyoutOpener.current = e.currentTarget;
          setFlyout({ label: s.label, top: e.currentTarget.getBoundingClientRect().top });
        }}
        className={cn(linkBase, "w-full justify-center p-2", inSection ? "font-medium" : idle)}>
        <span className="relative shrink-0"><Icon className="h-4 w-4" />{inbox && unreadDot}</span>
        {inbox && unreadPill("nav-section-unread")}
      </button>;
    }
    const open = isOpen(s, path);
    const OverviewIcon = s.overview ? ICONS[s.overview.icon] : null;
    const overviewLabel = s.overview ? (s.overview.label === s.label ? `${s.label}总览` : s.overview.label) : "";
    return <div key={path}>
      {/* 整行都是展开 / 收起按钮：点栏目名就能切换，不再另设一个小按钮 */}
      <button type="button" aria-expanded={open} aria-describedby={describedBy}
        data-section-active={inSection ? (open ? "open" : "closed") : undefined}
        onClick={() => openGroup(s, path, inSection)}
        className={cn(linkBase, "w-full text-left", depth === 0 ? "gap-2.5 px-2.5 py-1.5" : "gap-1.5 px-2 py-1 text-xs", inSection ? "font-medium" : idle)}>
        <span className="relative shrink-0"><Icon className={depth === 0 ? "h-4 w-4" : "h-3.5 w-3.5"} /></span>
        <span className="min-w-0 flex-1 truncate">{s.label}</span>
        {inbox && unreadPill("nav-section-unread")}
        <ChevronDown aria-hidden="true" className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-150", open && "rotate-180")} />
      </button>
      {open && <div className={cn("mb-1 mt-0.5 space-y-0.5 border-l border-border/70", depth === 0 ? "ml-[18px] pl-2" : "ml-2 pl-1.5")}>
        {s.overview && OverviewIcon && (
          <Link to={s.overview.to} aria-label={overviewLabel} aria-current={here?.page.to === s.overview.to ? "page" : undefined}
            onClick={picked}
            className={cn("workspace-nav-link flex items-center gap-2 px-2 py-1 text-xs", here?.page.to === s.overview.to ? "font-medium" : "text-muted-foreground hover:bg-muted/40 hover:text-foreground")}>
            <OverviewIcon className="h-3.5 w-3.5 shrink-0" /><span>{overviewLabel}</span>
          </Link>
        )}
        {s.pages.length > 0 && pageLinks(s, false)}
        {(s.children ?? []).map((c) => renderSection(c, `${path}/${c.label}`, depth + 1))}
      </div>}
    </div>;
  };
  const flyoutSection = flyout ? SECTIONS.find((s) => s.label === flyout.label) ?? null : null;
  const flyoutPageCount = flyoutSection ? Math.max(1, sectionPages(flyoutSection).length) : 1;
  const flyoutLinks = (node: NavSection) => node.children?.map((c) => (
    <div key={c.label} className="pt-1">
      {c.overview
        ? <Link to={c.overview.to} onClick={picked} aria-current={here?.page.to === c.overview.to ? "page" : undefined}
            className="block rounded px-2 pb-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground">{c.label}</Link>
        : <p className="px-2 pb-0.5 text-[11px] font-medium text-muted-foreground">{c.label}</p>}
      {pageLinks(c, true)}
      {flyoutLinks(c)}
    </div>
  ));

  return (
    <WatchPollProvider>
    <AiPageProvider>
      <a className="workspace-skip" href="#workspace-main" onClick={e => {
        e.preventDefault(); setMobileOpen(false);
        requestAnimationFrame(() => mainRef.current?.focus());
      }}>跳到内容</a>
      <div className="flex h-dvh overflow-hidden">
        {mobile && mobileOpen && <button className="fixed inset-0 z-40 bg-black/60" tabIndex={-1}
          aria-label="关闭导航遮罩" onClick={closeMobileNav} />}
        <aside ref={sidebarRef} aria-label="产品侧栏" className={cn(
          "workspace-sidebar z-50 flex shrink-0 flex-col",
          mobile ? (mobileOpen ? "fixed inset-y-0 left-0 w-[216px]" : "hidden") : compact ? "w-14" : "w-[216px]",
        )}>
          <div className={cn("border-b border-border", compact ? "p-3" : "px-4 py-3")}>
            <div className="flex items-center justify-between">
              <Link to="/" aria-label={`${PRODUCT_NAME} 首页`} className="flex items-center gap-2.5">
                <PhoenixTreeLogo className="h-7 w-5 shrink-0 text-primary" />
                {!compact && <span className="workspace-brand text-base font-semibold tracking-tight">{BRAND_MARK[0]}<span className="text-primary">{BRAND_MARK[1]}</span></span>}
              </Link>
              {mobile && <button aria-label="关闭导航" title="关闭导航" className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted" onClick={closeMobileNav}><X className="h-4 w-4" /></button>}
            </div>
            {!compact && <div data-ai-identity className="mt-1.5 space-y-0.5">
              <Link to="/settings" data-testid="ai-runtime-badge" title="查看或更改 AI 接入设置" className="flex min-h-6 min-w-0 items-start gap-1 py-0.5 text-[10px] leading-5 text-muted-foreground hover:text-primary">
                <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-primary" /><span>{aiConnectionLabel(aiRuntime)}</span>
              </Link>
            </div>}
          </div>
          <nav ref={navRef} aria-label="原产品板块导航" className={cn("min-h-0 flex-1 space-y-0.5 overflow-auto py-2", compact ? "px-1.5" : "px-2")}>
            {MAIN_SECTIONS.map((s) => renderSection(s))}
          </nav>
          {/* 设置固定在导航下面，不随导航滚动 */}
          <div className={cn("border-t border-border py-1.5", compact ? "px-1.5" : "px-2")}>{PINNED_SECTIONS.map((s) => renderSection(s))}</div>
          {flyoutSection && compact && (
            <div ref={flyoutRef} role="group" aria-label={`${flyoutSection.label}的下级栏目`}
              style={{ top: Math.max(8, Math.min(flyout!.top, window.innerHeight - 48 * flyoutPageCount - 56)) }}
              className="glass fixed left-[60px] z-50 max-h-[calc(100dvh-16px)] w-48 space-y-0.5 overflow-y-auto border border-border bg-card p-1.5 shadow-lg">
              {flyoutSection.overview
                ? <Link to={flyoutSection.overview.to} onClick={picked} aria-current={here?.page.to === flyoutSection.overview.to ? "page" : undefined}
                    className="block rounded px-2 pb-1 text-[11px] font-medium text-muted-foreground hover:text-foreground">{flyoutSection.label}</Link>
                : <p className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">{flyoutSection.label}</p>}
              {pageLinks(flyoutSection, true)}
              {flyoutLinks(flyoutSection)}
            </div>
          )}
          <div className={cn("border-t border-border", compact ? "p-1.5" : "px-3 py-2")}>
            <div className={cn("flex items-center text-muted-foreground", compact ? "flex-col gap-3" : "justify-between gap-2")}>
              <a href="https://phoenixtree.ai/" target="_blank" rel="noopener noreferrer"
                aria-label="Phoenix Tree AI 官网（新标签页打开）" title="Phoenix Tree AI 官网（新标签页打开）"
                className="inline-flex min-h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-1.5 text-xs text-primary hover:bg-muted/50">
                <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {!compact && <span>phoenixtree.ai</span>}
              </a>
              <div className={cn("flex gap-2", compact && "flex-col")}>
                <a href={X_URL} target="_blank" rel="noreferrer" aria-label="联系作者" title="联系作者 · X @linsizhen"
                  className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted/50"><UserRound className="h-3.5 w-3.5" aria-hidden="true" /></a>
                <a href={REPO_URL} target="_blank" rel="noreferrer" aria-label="GitHub" title="GitHub"
                  className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted/50"><Github className="h-3.5 w-3.5" aria-hidden="true" /></a>
                {!mobile && <button onClick={() => setCollapsed(!collapsed)} aria-label={compact ? "展开侧栏" : "收起侧栏"} title={compact ? "展开侧栏" : "收起侧栏"}
                  className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted/50">
                  {compact ? <ChevronsRight className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronsLeft className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>}
              </div>
            </div>
          </div>
        </aside>
        <div inert={mobile && mobileOpen} className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <header className="workspace-topbar flex h-11 shrink-0 items-center justify-between gap-3 px-4 md:px-5">
            <div className="flex min-w-0 items-center gap-2 text-[13px]">
              <button ref={menuRef} aria-label="打开导航" title="打开导航" onClick={() => setMobileOpen(true)} className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted md:hidden"><Menu className="h-4 w-4" /></button>
              <span className="hidden text-muted-foreground sm:inline">工作空间 /</span><strong className="truncate font-semibold">{currentTitle}</strong>
            </div>
            <div className="flex items-center gap-1.5" style={{ marginRight: "var(--ai-trigger-space, 0px)" }}>
              <FontScaleMenu />
              <button onClick={privacy.toggle} aria-pressed={privacy.on}
                aria-label={privacy.on ? "关闭隐私模式" : "打开隐私模式"}
                title={privacy.on
                  ? "隐私模式已打开：金额、股数显示成 ••••。点一下恢复显示"
                  : "隐私模式：录屏、截图前打开，金额和股数显示成 ••••，百分比照常。只遮屏幕显示，不影响计算和发给 AI 的内容；对话按措辞识别，个别说法可能遮不到"}
                className={cn("rounded p-1.5 hover:bg-muted", privacy.on ? "text-primary" : "text-muted-foreground hover:text-foreground")}>
                {privacy.on ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
              <button onClick={toggle} className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label={dark ? "切换为浅色" : "切换为深色"}>
                {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>
            </div>
          </header>
          <UpdateBanner />
          <main ref={mainRef} id="workspace-main" tabIndex={-1} className="min-h-0 flex-1 overflow-auto">
            <div className="workspace-content" aria-busy={navigation.state !== "idle"}>
              {navigation.state !== "idle" && <p role="status" className="mb-3 text-sm text-muted-foreground">正在打开页面…</p>}
              <Outlet />
            </div>
          </main>
        </div>
        <div inert={mobile && mobileOpen}>{pathname !== "/" && <FinanceAiDock />}</div>
      </div>
    </AiPageProvider>
    </WatchPollProvider>
  );
}
