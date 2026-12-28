import assert from "node:assert/strict";
import test from "node:test";

import { parseBacktestView } from "../src/verticals/finance/lib/backtestView.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

test("EChart 提供 role=img / aria-label / 文字摘要，支持显式说明和可展开数据表", async () => {
  await withRenderer(async (r) => {
    const { EChart } = await r.load("/src/verticals/finance/components/ui/EChart.tsx");

    const auto = r.html(EChart, {
      option: {
        title: { text: "测试走势" },
        series: [{ type: "line", name: "策略", data: [1, 2, 3] }],
      },
      height: 200,
    });
    assert.match(auto, /role="img"/);
    assert.match(auto, /aria-label="测试走势"/);
    const describedBy = /aria-describedby="([^"]+)"/.exec(auto)?.[1];
    assert.ok(describedBy, "图表要指向隐藏摘要");
    assert.ok(auto.includes(`id="${describedBy}"`));
    const text = textOf(auto);
    assert.match(text, /类型：折线图/);
    assert.match(text, /系列：策略/);
    assert.match(text, /共 3 个数据点/);
    assert.doesNotMatch(text, /\{"title"|"data":\[/, "不把原始 option JSON 念出来");

    const explicit = r.html(EChart, {
      option: { series: [] },
      ariaLabel: "贵州茅台日 K 线图",
      description: "最近 120 根日线的收盘走势。",
      dataTable: {
        caption: "每日收盘",
        headers: ["日期", "收盘"],
        rows: [["2026-01-02", 1688.5], ["2026-01-05", null]],
      },
    });
    assert.match(explicit, /aria-label="贵州茅台日 K 线图"/);
    assert.match(explicit, /最近 120 根日线的收盘走势/);
    assert.match(explicit, /<details/);
    assert.match(explicit, /<summary[^>]*>查看数据表：每日收盘<\/summary>/);
    assert.match(explicit, /<caption[^>]*>每日收盘<\/caption>/);
    assert.match(explicit, /<th[^>]*scope="col"[^>]*>日期<\/th>/);
    assert.match(explicit, /1688\.5/);
    assert.match(explicit, />—<\/td>/, "空值显示为 —");
  });
});

test("回测页每张图都有中文图名和 role=img", async () => {
  const raw = {
    ok: true,
    result: {
      benchmark_is_self: false,
      benchmark: { ticker: "INDEX:sh000300", label: "沪深300指数" },
      metrics: { total_return: 0.1 },
      tables: {
        monthly: { years: [2021], ret: [[0.02, ...Array(11).fill(null)]], bench: null },
        yearly: [{ year: 2021, ret: 0.02, bench: 0.01, excess: 0.01, bars: 5, partial: false }],
        drawdowns: [],
      },
      robustness: undefined,
      sensitivity: {
        x: { param: "fast", values: [10, 20] }, y: { param: "slow", values: [20, 60] }, fixed: {}, base: { fast: 20, slow: 60 },
        total_return: [[0.1, null], [0.2, -0.3]], sharpe: [[1, null], [1, -1]],
        max_drawdown: [[-0.1, null], [-0.2, -0.4]], trade_count: [[3, null], [4, 5]],
        skipped: [[0, 1, "invalid"], [0, 2, "invalid"]], complete: true, runs: 4, invalid_cells: 2,
        summary: { positive_share: 0.75, return_min: -0.3, return_max: 0.2 },
      },
      ui_only: { charts: { initial: 1000, dates: ["2021-12-30", "2021-12-31"], equity: [1000, 1100], drawdown: [0, -0.1818], benchmark: [1000, 1010] } },
    },
  };
  const view = parseBacktestView(raw);
  assert.ok(view, "测试夹具应能解析");
  await withRenderer(async (r) => {
    const { BacktestCharts } = await r.load("/src/verticals/finance/components/BacktestCharts.tsx");
    const html = r.html(BacktestCharts, { view });
    assert.ok((html.match(/role="img"/g) ?? []).length >= 5);
    for (const label of [
      "回测累计收益：策略对沪深300指数",
      "回测水下回撤",
      "回测月度收益：策略",
      "回测年度收益",
      "回测参数敏感度：总收益",
    ]) assert.ok(html.includes(`aria-label="${label}"`), label);
  });
});
