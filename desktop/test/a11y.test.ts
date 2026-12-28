import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";

import {
  dialogKeyAction, focusableIn, trapTabTarget,
} from "../src/core/a11y/focusTrap.ts";
import {
  CONSOLE_DEFAULT_H, CONSOLE_MIN_H, clampConsoleHeight, maxConsoleHeight, stepConsoleHeight,
} from "../src/core/ai/consoleHeight.ts";
import { chartAriaLabel, chartTitle, summarizeChartOption } from "../src/verticals/finance/components/ui/chartA11y.ts";
import { withRenderer } from "./helpers/render.ts";

test("对话框键盘：Tab / Shift+Tab 在首尾循环，Escape 关闭，空对话框不回绕", () => {
  assert.equal(trapTabTarget(3, 0, false), 1);
  assert.equal(trapTabTarget(3, 2, false), 0, "最后一个 Tab 回到第一个");
  assert.equal(trapTabTarget(3, 0, true), 2, "第一个 Shift+Tab 回到最后一个");
  assert.equal(trapTabTarget(3, 2, true), 1);
  assert.equal(trapTabTarget(3, -1, false), 0, "焦点在对话框外时 Tab 拉回第一个");
  assert.equal(trapTabTarget(3, -1, true), 2, "焦点在对话框外时 Shift+Tab 拉回最后一个");
  assert.equal(trapTabTarget(0, 0, false), -1);

  assert.deepEqual(dialogKeyAction("Escape", false, 1, 3), { action: "close", index: -1 });
  assert.deepEqual(dialogKeyAction("Tab", false, 2, 3), { action: "focus", index: 0 });
  assert.deepEqual(dialogKeyAction("Tab", true, 0, 3), { action: "focus", index: 2 });
  assert.deepEqual(dialogKeyAction("ArrowDown", false, 1, 3), { action: "none", index: -1 });
  assert.deepEqual(dialogKeyAction("Tab", false, -1, 0), { action: "none", index: -1 });
});

test("可聚焦元素查询：没有容器时返回空数组", () => {
  assert.deepEqual(focusableIn(null), []);
});

test("底部控制台高度：拖动与键盘共用同一套边界，方向键/翻页/Home/End 可调", () => {
  assert.equal(maxConsoleHeight(1000), 800);
  assert.equal(maxConsoleHeight(0), 720, "视口未知时按 900 算");
  assert.equal(clampConsoleHeight(100, 1000), CONSOLE_MIN_H);
  assert.equal(clampConsoleHeight(9999, 1000), 800);
  assert.equal(clampConsoleHeight(Number.NaN, 1000), CONSOLE_DEFAULT_H);

  assert.equal(stepConsoleHeight(340, "ArrowUp", 1000), 364);
  assert.equal(stepConsoleHeight(340, "ArrowDown", 1000), 316);
  assert.equal(stepConsoleHeight(340, "PageUp", 1000), 436);
  assert.equal(stepConsoleHeight(340, "PageDown", 1000), 244);
  assert.equal(stepConsoleHeight(340, "Home", 1000), CONSOLE_MIN_H);
  assert.equal(stepConsoleHeight(340, "End", 1000), 800);
  assert.equal(stepConsoleHeight(340, "Enter", 1000), null);
  assert.equal(stepConsoleHeight(CONSOLE_MIN_H, "ArrowDown", 1000), CONSOLE_MIN_H);
  assert.equal(stepConsoleHeight(800, "ArrowUp", 1000), 800);
});

test("图表文字摘要：从 option 标题和系列名提取中文说明，不输出 JSON 或坐标", () => {
  const option = {
    title: { text: "回测累计收益" },
    xAxis: { data: ["2026-01-01", "2026-01-02"] },
    series: [
      { type: "line", name: "策略", data: [1, 1.2] },
      { type: "line", name: "沪深300", data: [1, 1.05] },
    ],
  };
  assert.equal(chartTitle(option), "回测累计收益");
  assert.equal(chartAriaLabel(option), "回测累计收益");
  assert.equal(chartAriaLabel(option, "自定义中文标签"), "自定义中文标签");
  assert.equal(chartAriaLabel({ series: [{ name: "策略", type: "bar" }] }), "策略图表");
  assert.equal(chartAriaLabel(null), "数据图表");

  const summary = summarizeChartOption(option);
  assert.match(summary, /回测累计收益/);
  assert.match(summary, /类型：折线图/);
  assert.match(summary, /系列：策略、沪深300/);
  assert.match(summary, /共 2 个数据点/);
  assert.doesNotMatch(summary, /[{}[\]]|"data"|2026-01-01/, "摘要不含 JSON 或原始坐标");
  assert.equal(summarizeChartOption(null), "数据图表。");
});

test("ModalDialog 渲染 dialog 语义、标题/说明关联和遮罩，关闭时不渲染", async () => {
  await withRenderer(async (r) => {
    const { ModalDialog } = await r.load("/src/core/a11y/ModalDialog.tsx");
    const open = () => createElement(ModalDialog, {
      open: true, onClose: () => {}, labelledBy: "dlg-title", describedBy: "dlg-desc",
      panelClassName: "panel", overlayClassName: "overlay",
    }, createElement("h2", { id: "dlg-title" }, "标题"), createElement("p", { id: "dlg-desc" }, "说明"));
    const html = r.html(open, {});
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-modal="true"/);
    assert.match(html, /aria-labelledby="dlg-title"/);
    assert.match(html, /aria-describedby="dlg-desc"/);
    assert.match(html, /tabindex="-1"/);
    assert.match(html, /aria-hidden="true"/, "遮罩对读屏隐藏");
    assert.match(html, /class="panel"/);
    assert.match(html, /<h2 id="dlg-title">标题<\/h2>/);

    const closed = r.html(ModalDialog, {
      open: false, onClose: () => {}, labelledBy: "dlg-title", children: createElement("p", null, "不应出现"),
    });
    assert.equal(closed, "");
  });
});

test("AiDock 打开层使用 ModalDialog，并保留触发按钮与焦点返回引用", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/core/ai/AiDock.tsx", import.meta.url), "utf8");
  assert.match(src, /<ModalDialog[\s\S]*?onClose=\{close\}[\s\S]*?labelledBy=\{titleId\}[\s\S]*?describedBy=\{descId\}[\s\S]*?restoreFocusRef=\{triggerRef\}/);
  assert.match(src, /id=\{titleId\}/);
  assert.match(src, /id=\{descId\}/);
  assert.match(src, /aria-haspopup="dialog"/);
  assert.match(src, /role="dialog"|ModalDialog/, "对话框语义由 ModalDialog 提供");
});
