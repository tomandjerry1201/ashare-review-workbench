import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import {
  GROUP_LABEL, KIND_META, beijingDay, compareEventsDesc, countsByDate, dayLabel, eventTimeLabel,
  eventsByDateDesc, eventsOnDate, groupByDate, type CalendarEvent, type CalendarResult,
} from "../src/verticals/finance/lib/calendar.ts";

const read = (p: string) => readFileSync(new URL(`../src/verticals/finance/${p}`, import.meta.url), "utf8");
const ev = (date: string, kind: CalendarEvent["kind"], title = "t", extra: Partial<CalendarEvent> = {}): CalendarEvent =>
  ({ date, kind, symbol: null, name: "", title, detail: [], source: "s", fetched_at: null, ...extra });

test("日期标签按窗口起点算相对天数,不拿浏览器时区猜", () => {
  assert.deepEqual(dayLabel("2026-10-08", "2026-10-08"), { main: "10月8日 周四", rel: "今天" });
  assert.deepEqual(dayLabel("2026-10-09", "2026-10-08"), { main: "10月9日 周五", rel: "明天" });
  assert.deepEqual(dayLabel("2026-11-02", "2026-10-08"), { main: "11月2日 周一", rel: "25 天后" });
  assert.equal(dayLabel("2026-09-30", "2026-10-08").rel, "8 天前");
  assert.deepEqual(dayLabel("bad", "2026-10-08"), { main: "bad", rel: "" });
  // 北京时间:UTC 16:30 已是次日
  assert.equal(beijingDay("2026-12-30T16:30:00Z"), "2026-12-31");
  assert.equal(beijingDay("2026-12-30T15:59:00Z"), "2026-12-30");
});

test("按日期分组保持传入顺序", () => {
  const g = groupByDate([ev("2026-10-12", "criterion", "a"), ev("2026-10-12", "dividend", "b"), ev("2026-10-24", "disclosure", "c")]);
  assert.deepEqual(g.map((d) => [d.date, d.items.map((e) => e.title)]), [["2026-10-12", ["a", "b"]], ["2026-10-24", ["c"]]]);
  assert.deepEqual(groupByDate([]), []);
});

test("事件时间与倒序:同日 21:30 在 09:30 前,没时间的当 00:00 排最后;日期从新到旧", () => {
  const late = ev("2026-12-30", "macro", "晚间", { time: "21:30" });
  const early = ev("2026-12-30", "macro", "早间", { time: "09:30" });
  const allDay = ev("2026-12-30", "event", "全天");
  const other = ev("2026-12-29", "macro", "昨天", { time: "18:00" });
  assert.equal(eventTimeLabel(late), "21:30");
  assert.equal(eventTimeLabel(allDay), "全天");
  assert.deepEqual(eventsOnDate([allDay, early, late, other], "2026-12-30").map((e) => e.title), ["晚间", "早间", "全天"]);
  assert.deepEqual(eventsOnDate([allDay, early, late, other], "2026-12-29").map((e) => e.title), ["昨天"]);
  assert.deepEqual(eventsByDateDesc([allDay, early, late, other]).map((e) => e.title), ["晚间", "早间", "全天", "昨天"]);
  // 同时间按 kind / symbol 稳定排序
  const a = ev("2026-12-30", "disclosure", "甲", { time: "09:30", symbol: "600000" });
  const b = ev("2026-12-30", "dividend", "乙", { time: "09:30", symbol: "600000" });
  const c = ev("2026-12-30", "disclosure", "丙", { time: "09:30", symbol: "000001" });
  assert.deepEqual([b, a, c].sort(compareEventsDesc).map((e) => e.title), ["丙", "甲", "乙"]);
  assert.deepEqual(countsByDate([late, early, allDay, other]), { "2026-12-30": 3, "2026-12-29": 1 });
  assert.deepEqual(countsByDate([]), {});
});

test("每类事件都有归组;新 event 归「宏观与事件」;不用红绿(红涨绿跌,事件不带涨跌含义)", () => {
  const kinds = ["disclosure", "lockup", "dividend", "earnings", "macro", "event", "criterion", "review", "action"] as const;
  for (const k of kinds) assert.ok(KIND_META[k], k);
  assert.deepEqual(kinds.filter((k) => KIND_META[k].group === "ledger"), ["criterion", "review", "action"]);
  assert.deepEqual(kinds.filter((k) => KIND_META[k].group === "macro"), ["macro", "event"]);
  assert.equal(KIND_META.event.label, "事件");
  assert.equal(GROUP_LABEL.macro, "宏观与事件");
  for (const k of kinds) assert.doesNotMatch(KIND_META[k].tone, /red-|green-|emerald-|rose-/, k);
});

test("前端调用:GET /view/calendar,参数带天数 / from-to / 是否重新取", async () => {
  const prev = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    assert.equal(init?.method ?? "GET", "GET");
    urls.push(String(input));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await backend.calendar();
    await backend.calendar({ days: 90, refresh: true });
    await backend.calendar({ from: "2026-11-30", to: "2027-01-10" });
  } finally { globalThis.fetch = prev; }
  assert.deepEqual(urls, [
    "/api/view/calendar",
    "/api/view/calendar?days=90&refresh=1",
    "/api/view/calendar?from=2026-11-30&to=2027-01-10",
  ]);
});

const DATA: CalendarResult = {
  window: { from: "2026-11-30", to: "2027-01-10", days: 41 },
  generated_at: "2026-12-31T02:00:00Z",
  symbols: [{ symbol: "600519", name: "贵州茅台", origin: ["自选"] }],
  events: [
    ev("2026-12-31", "disclosure", "全天披露事件", { symbol: "600519", name: "贵州茅台", detail: ["预约"], source: "东方财富 · 定期报告预约披露表", fetched_at: "2026-12-31T01:00:00Z" }),
    ev("2026-12-31", "macro", "早间数据", { time: "09:30", name: "中国", detail: ["北京时间 09:30"], source: "华尔街见闻 · 全球宏观日历" }),
    ev("2026-12-31", "macro", "晚间利率决议", { time: "21:30", name: "美国", detail: ["北京时间 21:30"], source: "美联储 · FOMC 日历" }),
    ev("2026-12-30", "event", "昨日峰会", { time: "10:00", name: "中国", source: "财联社 · 财经日历" }),
  ],
  overdue: [ev("2026-12-20", "review", "论点复核日", { symbol: "600519", name: "贵州茅台", detail: ["服务收入"], source: "我的台账" })],
  gaps: ["美股财报日:没取到"],
};

test("页面:月历 + 选中日期时间轴(时间倒序) + 没查到的;不给建议", async () => {
  await withRenderer(async (r) => {
    const { Calendar, EventRow } = await r.load("/src/verticals/finance/pages/Calendar.tsx");
    const { MonthCalendar } = await r.load("/src/verticals/finance/components/ui/MonthCalendar.tsx");
    const { MemoryRouter } = await r.load("react-router-dom");
    const { AiPageProvider } = await r.load("/src/core/ai/pageContext.tsx");

    const html = r.html(() => createElement(AiPageProvider, null, createElement(MemoryRouter, null, createElement(Calendar, { initialData: DATA }))), {});
    const text = textOf(html);
    // 月度标题 + 月历标题
    assert.match(text, /月度/);
    assert.match(text, /2026年12月/);
    // 选中的日期默认 = 今天(北京时间,来自后端生成时间)
    assert.match(text, /2026年12月31日 周四/);
    assert.match(text, /今天/);
    // 三组默认全开:宏观 / 事件都算进来
    assert.match(text, /公司事件 1/);
    assert.match(text, /我的台账 0/);
    assert.match(text, /宏观与事件 3/);
    // 时间倒序:21:30 → 09:30 → 全天
    const iLate = text.indexOf("晚间利率决议");
    const iEarly = text.indexOf("早间数据");
    const iAllDay = text.indexOf("全天披露事件");
    assert.ok(iLate >= 0 && iEarly > iLate && iAllDay > iEarly, `顺序不对: ${iLate} ${iEarly} ${iAllDay}`);
    assert.match(text, /全天/);
    assert.match(text, /华尔街见闻 · 全球宏观日历/);
    assert.match(text, /北京时间/);
    assert.ok(!text.includes("昨日峰会"), "默认显示选中日期,不把其它日期混进来");
    // 保留:过期未处理 / 没查到的
    assert.match(text, /已经过了日子、还没处理\(1\)/);
    assert.match(text, /论点复核日/);
    assert.match(text, /没查到的\(1\)/);
    assert.match(text, /不代表真的没有/);
    assert.match(text, /美股财报日:没取到/);

    // 月历组件:标题、选中状态、事件条数
    const calHtml = r.html(MonthCalendar, {
      year: 2026, month: 12, selected: "2026-12-31", today: "2026-12-31", counts: { "2026-12-31": 3 },
      onSelect: () => {}, onMonthChange: () => {},
    });
    const calText = textOf(calHtml);
    assert.match(calText, /2026年12月/);
    assert.match(calHtml, /aria-label="2026年12月31日 周四[^"]*今天[^"]*3 个事件[^"]*已选中"/);

    // 导出的事件行:时间标签 + 类型徽标 + 来源
    const rowHtml = r.html(EventRow, { e: DATA.events[2]! });
    const rowText = textOf(rowHtml);
    assert.match(rowText, /21:30/);
    assert.match(rowText, /宏观/);
    assert.match(rowText, /美国/);
    assert.match(rowText, /美联储 · FOMC 日历/);

    // 选中日没有事件 + 空自选:空态与 /watchlist 入口
    const emptyData: CalendarResult = { ...DATA, generated_at: "2027-01-05T02:00:00Z", symbols: [], gaps: [] };
    const emptyHtml = r.html(() => createElement(AiPageProvider, null, createElement(MemoryRouter, null, createElement(Calendar, { initialData: emptyData }))), {});
    const emptyText = textOf(emptyHtml);
    assert.match(emptyText, /这一天没有已知事件/);
    assert.match(emptyHtml, /href="\/watchlist"/);
    assert.match(emptyText, /自选/);
  });
});

test("页面:不给建议、不直接碰 localStorage", () => {
  const src = read("pages/Calendar.tsx");
  assert.doesNotMatch(src, /localStorage/);
  assert.doesNotMatch(src, /目标价|评级|买入|卖出/);
  assert.match(read("lib/nav.ts"), /\{ to: "\/calendar", label: "事件日历", icon: "CalendarDays" \}/);
});
