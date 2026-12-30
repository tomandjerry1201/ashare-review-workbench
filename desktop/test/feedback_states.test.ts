import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { textOf, withRenderer } from "./helpers/render.ts";

test("加载态:状态文案保留 + aria-busy + shimmer 骨架；空态有图标/标题/说明/行动入口", async () => {
  await withRenderer(async (r) => {
    const { LoadingState, EmptyState, Spinner } = await r.load("/src/verticals/finance/components/ui/Feedback.tsx");
    const loadingHtml = r.html(LoadingState, { label: "情绪复盘", hint: "第一次取要几十秒", rows: 2 });
    assert.match(loadingHtml, /role="status" aria-live="polite" aria-busy="true"/);
    assert.match(loadingHtml, /ws-spinner/);
    assert.equal((loadingHtml.match(/ws-skeleton/g) ?? []).length, 2);
    assert.match(textOf(loadingHtml), /情绪复盘加载中… 第一次取要几十秒/);
    assert.match(r.html(Spinner, { className: "h-4" }), /ws-spinner h-4/);

    const emptyHtml = r.html(EmptyState, { title: "还没有自选股。", detail: "代码、名称、拼音都行。", tone: "warning", action: "去添加" });
    assert.match(emptyHtml, /ws-empty ws-empty-warn/);
    assert.match(emptyHtml, /ws-empty-icon/);
    assert.match(textOf(emptyHtml), /还没有自选股。 代码、名称、拼音都行。 去添加/);
  });
});

test("favicon 走 Vite base 前缀,子路径部署不再请求根路径 /favicon.ico", () => {
  const root = new URL("../", import.meta.url);
  const html = fs.readFileSync(new URL("index.html", root), "utf8");
  assert.match(html, /rel="icon"[^>]*href="%BASE_URL%favicon\.svg"/);
  assert.match(html, /rel="icon"[^>]*href="%BASE_URL%favicon\.ico"/);
  for (const f of ["favicon.svg", "favicon.ico"]) {
    const p = new URL(`public/${f}`, root);
    assert.ok(fs.statSync(p).size > 0, `${f} 要存在`);
  }
});
