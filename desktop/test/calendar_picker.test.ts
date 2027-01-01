import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";
import { textOf, withRenderer } from "./helpers/render.ts";

test("日历工具:日期解析严格、周一开头 6×7 网格跨月正确、跨年翻月", async () => {
  await withRenderer(async (r) => {
    const c = await r.load("/src/verticals/finance/components/ui/CalendarPicker.tsx");
    assert.deepEqual(c.partsOf("2026-12-30"), { year: 2026, month: 12, day: 30 });
    for (const bad of [null, undefined, "", "2026-2-3", "2026-02-30", "20261230", "x"]) assert.equal(c.partsOf(bad), null, String(bad));
    assert.equal(c.daysInMonth(2024, 2), 29);
    assert.equal(c.daysInMonth(2026, 2), 28);
    // 2026-12-01 是周二 → 网格第一格是 11-30(周一)
    const grid = c.monthGrid(2026, 12);
    assert.equal(grid.length, 42);
    assert.equal(grid[0], "2026-11-30");
    assert.equal(grid[1], "2026-12-01");
    assert.equal(grid[31], "2026-12-31");
    assert.equal(grid[32], "2027-01-01");
    assert.deepEqual(c.shiftMonth(2026, 12, 1), { year: 2027, month: 1 });
    assert.deepEqual(c.shiftMonth(2026, 1, -1), { year: 2025, month: 12 });
    assert.equal(c.formatDayLabel("2026-10-08"), "2026年10月8日 周四");
    assert.equal(c.formatShortDay(null, "选择复盘日"), "选择复盘日");
  });
});

test("CalendarPicker:收起时只有触发按钮;展开时 42 格、选中/默认日标记、超出 max 的日子禁用、下个月按钮禁用", async () => {
  await withRenderer(async (r) => {
    const { CalendarPicker } = await r.load("/src/verticals/finance/components/ui/CalendarPicker.tsx");
    const closedHtml = r.html(CalendarPicker, { value: null, onChange: () => {}, ariaLabel: "复盘日", placeholder: "选择复盘日" });
    assert.match(closedHtml, /aria-label="复盘日"/);
    assert.match(closedHtml, /aria-haspopup="dialog"/);
    assert.match(closedHtml, /aria-expanded="false"/);
    assert.match(textOf(closedHtml), /选择复盘日/);
    assert.doesNotMatch(closedHtml, /role="dialog"/);

    const openHtml = r.html(CalendarPicker, {
      value: "2026-10-08", onChange: () => {}, ariaLabel: "复盘日",
      max: "2026-10-09", marked: "2026-10-09", defaultOpen: true,
    });
    assert.match(openHtml, /role="dialog"/);
    assert.match(textOf(openHtml), /2026年10月/);
    assert.match(openHtml, /aria-label="2026年10月8日 周四，已选中"/);
    assert.match(openHtml, /aria-label="2026年10月9日 周五，默认复盘日"/);
    assert.match(openHtml, /aria-pressed="true"/);
    // 10-10 周六超过 max → 禁用
    const future = openHtml.split("<button").find((x) => x.includes('aria-label="2026年10月10日 周六"'))!;
    assert.ok(future, "要渲染未来的日子");
    assert.match(future, /disabled=""/);
    // 10 月已经是 max 所在月 → 「下一个月」禁用;「上一个月」可用
    const next = openHtml.split("<button").find((x) => x.includes('aria-label="下一个月"'))!;
    assert.match(next, /disabled=""/);
    const prev = openHtml.split("<button").find((x) => x.includes('aria-label="上一个月"'))!;
    assert.doesNotMatch(prev, /disabled=""/);
    assert.match(textOf(openHtml), /2026年10月8日 周四/);
  });
});

test("CalendarPicker:弹层层级高于侧栏(z-[80]);align=left 靠左、默认靠右", async () => {
  await withRenderer(async (r) => {
    const { CalendarPicker } = await r.load("/src/verticals/finance/components/ui/CalendarPicker.tsx");
    const base = { value: "2026-10-08", onChange: () => {}, ariaLabel: "复盘日", defaultOpen: true };

    const leftHtml = r.html(CalendarPicker, { ...base, align: "left" });
    const leftPanel = leftHtml.slice(leftHtml.indexOf('role="dialog"'));
    assert.match(leftPanel, /class="[^"]*\bz-\[80\][^"]*"/, "角色为 dialog 的弹层要高于左侧栏 z-50");
    assert.match(leftPanel, /class="[^"]*\bleft-0\b[^"]*"/, "align=left 时贴左对齐");
    assert.doesNotMatch(leftPanel, /class="[^"]*\bright-0\b[^"]*"/, "align=left 时不再靠右");

    const defaultHtml = r.html(CalendarPicker, base);
    const defaultPanel = defaultHtml.slice(defaultHtml.indexOf('role="dialog"'));
    assert.match(defaultPanel, /class="[^"]*\bz-\[80\][^"]*"/);
    assert.match(defaultPanel, /class="[^"]*\bright-0\b[^"]*"/, "默认 align=right 时贴右对齐");
    assert.doesNotMatch(defaultPanel, /class="[^"]*\bleft-0\b[^"]*"/);

    const rightHtml = r.html(CalendarPicker, { ...base, align: "right" });
    assert.match(rightHtml.slice(rightHtml.indexOf('role="dialog"')), /class="[^"]*\bright-0\b[^"]*"/);
  });
});
