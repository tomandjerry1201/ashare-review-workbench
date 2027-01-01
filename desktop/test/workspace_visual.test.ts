import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NAV_SECTIONS } from "../src/verticals/finance/lib/nav.ts";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
test("侧栏两级：一级栏目固定顺序、二级收进组里、设置固定在底部，保留真实 AI 入口", () => {
  const layout = read("verticals/finance/components/layout/Layout.tsx");
  // 2026-10 Simon：左侧栏目太多要合并成两级（方案与 Codex gpt-6-astra 讨论定稿）；
  // 10-09 Simon 重排：先看自己的股票（首页）→ 复盘 → 产业资讯 → 产业研究 → 研究工具（候选池放最后）
  // 10-10 Ashare Review Workbench 偏短线：复盘一组，情绪复盘排第一；首页和复盘之间加盯盘一组
  // 10-10 复盘后面接交易日志（一个页面，页内分页），复完盘对照自己的单子
  assert.deepEqual(NAV_SECTIONS.map((s) => s.label), ["首页", "盯盘", "复盘", "交易日志", "新闻热榜", "产业研究", "事件日历", "提醒", "设置"]);
  assert.deepEqual(NAV_SECTIONS.map((s) => s.pages.map((p) => p.label)), [
    ["首页"], ["实时动态", "竞价与盘中"], ["情绪复盘", "个股复盘", "分时联动", "每日复盘", "复盘笔记"], ["自选", "持仓", "交易记录"], ["新闻快讯", "平台热榜"], [],
    ["事件日历"], ["提醒"], ["设置"],
  ]);
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "产业研究")!.children!.map((s) => s.label), ["板块研究", "产业资讯", "研究工具", "资料库"]);
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "复盘")!.children!.map((s) => s.label), ["龙虎榜"]);
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "复盘")!.children![0]!.pages.map((p) => p.to), ["/lhb/daily", "/lhb/seats", "/lhb/seat", "/lhb/watch"]);
  assert.deepEqual(NAV_SECTIONS.find((s) => s.label === "产业研究")!.children!.map((s) => s.pages.map((p) => p.label)), [
    [], ["资讯雷达", "产业信号"], ["个股深挖", "多空辩论", "回测", "候选池"], ["我的研报", "研究记录"],
  ]);
  assert.deepEqual(NAV_SECTIONS.filter((s) => s.pinned).map((s) => s.label), ["设置"]);
  assert.match(layout, /\{MAIN_SECTIONS\.map\(\(s\) => renderSection\(s\)\)\}[\s\S]*?\{PINNED_SECTIONS\.map\(\(s\) => renderSection\(s\)\)\}/, "设置在导航下面单独一块，不随导航滚动");
  // 页面里的小分类（资讯来源、GPU 租金）只在页面里切，不占侧栏 —— 但页面里必须真的能切到
  assert.doesNotMatch(layout, /\/intel\/|\/signals\/|\/sectors\//);
  // 例外：产业研究的各板块列在侧栏二级里（Simon 10-09），名单读产业研究页同一份数据
  assert.match(layout, /const SECTIONS = withSectors\(NAV_SECTIONS, sectorsData\.sectors\);/);
  assert.match(layout, /navPageOf\(pathname, SECTIONS\)/, "当前页按接上板块后的栏目认，板块页高亮它自己");
  assert.match(layout, /navTitle\(pathname, SECTIONS\)/, "顶栏显示板块名");
  assert.match(layout, /max-h-\[calc\(100dvh-16px\)\][^"]*overflow-y-auto/, "收起侧栏时弹出的下级栏目（产业研究 20+ 项）超高自己滚动");
  assert.match(layout, /s\.overview && OverviewIcon && \(/, "分组展开后把总览入口列在子项里");
  assert.match(layout, /to=\{s\.overview\.to\}/, "板块研究总览仍在侧栏里能点到");
  assert.match(layout, /flyoutSection\.overview\s*\?\s*<Link to=\{flyoutSection\.overview\.to\}/, "收起侧栏时，弹出层的标题能点回总览");
  for (const icon of ["Bot", "Cpu", "MemoryStick", "CircuitBoard", "Rocket", "Database"]) assert.match(layout, new RegExp(`\\b${icon}\\b`), `板块图标 ${icon} 要接进图标表`);
  // 分组整行是按钮：点栏目名直接展开 / 收起；指示图标是轻量下箭头，展开时旋转
  assert.match(layout, /aria-expanded=\{open\} aria-describedby=\{describedBy\}/);
  assert.match(layout, /onClick=\{\(\) => openGroup\(s, path, inSection\)\}/);
  assert.match(layout, /<ChevronDown[^>]*open && "rotate-180"/);
  assert.doesNotMatch(layout, /ChevronRight|-rotate-90/);
  assert.doesNotMatch(layout, /的下级栏目`\}\s+aria-expanded/);
  assert.match(read("verticals/finance/pages/Intel.tsx"), /navigate\(`\/intel\/\$\{key\}`\)/);
  assert.match(read("verticals/finance/pages/Signals.tsx"), /navigate\(`\/signals\/\$\{key\}`\)/);
  assert.match(read("verticals/finance/pages/Sectors.tsx"), /to=\{`\/sectors\/\$\{s\.key\}`\}/);
  // 一级文字进第一个页面，箭头只展开 / 收起；展开状态按栏目记住，没点过就跟着当前页走
  assert.match(layout, /const isOpen = \(s: NavSection, path: string\) => openGroups\[path\] \?\? isCurrent\(s\);/);
  // 点分组整行：不在这一组就先展开并进入这组首页（否则高亮还停在别的栏目）；已在组内只切换展开 / 收起
  assert.match(layout, /const openGroup = \(s: NavSection, path: string, inSection: boolean\) => \{[\s\S]*?if \(!inSection\)[\s\S]*?navigate\(sectionHome\(s\)\);/);
  assert.match(layout, /const groupKey = \(path: string\) => `vr-nav4-\$\{path\}`;/);
  const toggle = layout.slice(layout.indexOf("const toggleGroup ="), layout.indexOf("};", layout.indexOf("const toggleGroup =")));
  assert.doesNotMatch(toggle, /setMobileOpen/, "手机抽屉里展开 / 收起组不关抽屉");
  // 侧栏收成图标时，点一级图标弹出二级；Escape 关掉并把焦点还给图标
  assert.match(layout, /e\.key === "Escape"\) \{ e\.preventDefault\(\); setFlyout\(null\); flyoutOpener\.current\?\.focus\(\); \}/);
  assert.match(layout, /aria-haspopup="true" aria-expanded=\{flyout\?\.label === s\.label\}/);
  assert.match(layout, /const currentTitle = navTitle\(pathname, SECTIONS\);/);
  assert.doesNotMatch(layout, /FinanceAiConsole|consoleOpen|vr-ai-console|openAgent|打开普通对话/);
  assert.match(layout, /href="https:\/\/phoenixtree\.ai\/"/);
  for (const label of ["联系作者", "GitHub", "收起侧栏"]) assert.ok(layout.includes(label));
  assert.match(layout, /const \[collapsed, setCollapsed\] = useState\(\(\) => storageGet\("vr-sidebar"\) === "collapsed"\);/, "没点过收起就是展开的文字栏目");
  assert.match(layout, /compact \? "w-14" : "w-\[216px\]"/);
  assert.match(layout, /workspace-topbar flex h-11/, "顶栏 44px");
  // 给右上角「问 Agent」让位：按按钮实际宽度让（系统字体放大、文案变长都不压住主题按钮），按钮不在（首页）就不让
  assert.match(layout, /style=\{\{ marginRight: "var\(--ai-trigger-space, 0px\)" \}\}/);
  assert.doesNotMatch(layout, /"mr-2[48]"/, "不再写死让位宽度");
  const dock = read("core/ai/AiDock.tsx");
  assert.match(dock, /ref=\{triggerRef\}/);
  assert.match(dock, /setProperty\("--ai-trigger-space", `\$\{Math\.ceil\(el\.getBoundingClientRect\(\)\.width\) \+ TRIGGER_GAP\}px`\)/);
  assert.match(dock, /new ResizeObserver\(apply\);\s*ro\?\.observe\(el\);/, "字号变了按钮变宽，让位跟着变");
  assert.match(dock, /root\.style\.removeProperty\("--ai-trigger-space"\)/, "按钮卸载（回首页）就撤掉让位");
  assert.match(layout, /<FinanceAiDock/);
  assert.match(layout, /workspace-sidebar/);
  assert.match(layout, /onClick=\{\(\) => openGroup\(s, path, inSection\)\}/);
  assert.match(layout, /aria-label=\{label\}/);
  assert.match(layout, /const closeMobileNav = \(\) => \{\s*setMobileOpen\(false\);[\s\S]*?requestAnimationFrame\(\(\) => menuRef\.current\?\.focus\(\)\)/);
  assert.equal((layout.match(/onClick=\{closeMobileNav\}/g) ?? []).length, 2);
  assert.match(layout, /event\.key === "Escape"[^\n]*closeMobileNav\(\)/);
});
test("静默数据台（2026-10 方向 B）：石墨底、橙色主色、方框面板，不用玻璃和光晕，保留可访问性", () => {
  const css = read("index.css");
  // 中性石墨底（饱和度低、不带蓝），亮 / 暗两套橙色主色
  assert.match(css, /--background: 220 10% 6%/);
  assert.match(css, /--card: 228 11% 9%/);
  assert.match(css, /--primary: 16 100% 56%/);
  assert.match(css, /--primary: 17 88% 36%/);
  assert.match(css, /--radius: 8px/);
  // 红涨绿跌：danger 是红、success 是绿
  assert.match(css, /--danger: 359 87% 62%/);
  assert.match(css, /--success: 151 71% 42%/);
  // 每块数据一个方框：面板底色 + 1px 线框，不投影、不模糊、不加光晕
  assert.match(css, /\.glass \{\s*background-color: hsl\(var\(--card\)\);\s*border: 1px solid hsl\(var\(--border\)\);\s*border-radius: var\(--radius\);\s*\}/);
  assert.doesNotMatch(css, /radial-gradient|blur\(|glass-fill|text-shadow: 0 0/);
  // 面板标题条与紧凑表格
  assert.match(css, /\.workspace-panel-head \{[^}]*min-height: 34px;/);
  assert.match(css, /\.data-table :where\(th\) \{/, "表格默认样式用 :where()，单元格上的 text-right / px-* 才能覆盖");
  assert.doesNotMatch(css, /--workspace-grid|217 92% 72%|263 78% 78%|Songti|STSong|Georgia/);
  assert.match(css, /focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /@media \(forced-colors: active\)/);
});
test("左上角使用官网凤凰原始矢量图，不增加外部请求或品牌跳转", () => {
  const layout = read("verticals/finance/components/layout/Layout.tsx");
  const logo = read("verticals/finance/components/ui/PhoenixTreeLogo.tsx");
  assert.match(layout, /<PhoenixTreeLogo/);
  assert.doesNotMatch(layout, /LineChart/);
  assert.match(layout, /to="\/" aria-label=\{`\$\{PRODUCT_NAME\} 首页`\}/);
  assert.match(logo, /viewBox="0 0 674\.547814 1040\.507203"/);
  assert.match(logo, /aria-hidden="true" focusable="false"/);
  assert.match(logo, /fill="currentColor"/);
  assert.doesNotMatch(logo, /<image|<script|<foreignObject|href=|fetch\(/);
});
test("首页以 Agent 为首屏，不自动取数或启动任务", () => {
  const home = read("verticals/finance/pages/Home.tsx");
  assert.doesNotMatch(home, /backend\.fetch|backend\.research/);
  assert.match(home, /<FinanceHomeAgent/);
});
