// 席位买卖净额纯函数测试:日 / 周 / 月取数与缺失回退(按 daily 聚合兜底)、缩放窗口计算。
import assert from "node:assert/strict";
import test from "node:test";
import { SEAT_GRANULARITIES, seatFlowPoints, zoomWindow } from "../src/verticals/finance/lhb/seatFlow.ts";

/* ---------------- seatFlowPoints:粒度与标签 ---------------- */

test("seatFlowPoints:日/周/月粒度顺序与标签为 日/周/月", () => {
  assert.deepEqual(
    SEAT_GRANULARITIES.map((g) => ({ key: g.key, label: g.label })),
    [{ key: "day", label: "日" }, { key: "week", label: "周" }, { key: "month", label: "月" }],
  );
});

test("seatFlowPoints 日度:优先 detail.daily、升序、label MM-DD / fullLabel YYYY-MM-DD、trade_days=1", () => {
  const points = seatFlowPoints({
    daily: [
      { date: "2026-01-05", buy_amount: 300_000_000, sell_amount: 100_000_000, net_amount: 200_000_000, events: 2 },
      { date: "2025-12-29", buy_amount: 100_000_000, sell_amount: 20_000_000, net_amount: 80_000_000, events: 1 },
    ],
    monthly: [{ month: "2026-01", buy_amount: 1, sell_amount: 1, net_amount: 0, trade_days: 1, events: 1 }],
  }, "day");

  assert.deepEqual(points.map((p) => p.key), ["2025-12-29", "2026-01-05"]);
  assert.deepEqual(points.map((p) => p.label), ["12-29", "01-05"]);
  assert.deepEqual(points.map((p) => p.fullLabel), ["2025-12-29", "2026-01-05"]);
  assert.deepEqual(points[0], {
    key: "2025-12-29", label: "12-29", fullLabel: "2025-12-29",
    buy_amount: 100_000_000, sell_amount: 20_000_000, net_amount: 80_000_000,
    trade_days: 1, events: 1,
  });
  assert.equal(points[1].trade_days, 1);
});

test("seatFlowPoints:缺失 / NaN 容错为 0,net_amount 缺失或 NaN 时按 buy - sell", () => {
  const points = seatFlowPoints({
    daily: [
      { date: "2026-01-06", buy_amount: 100, sell_amount: 40, net_amount: Number.NaN, events: Number.NaN },
      { date: "2026-01-07", buy_amount: Number.NaN, sell_amount: 40, net_amount: 10, events: 3 },
      { date: "", buy_amount: 999, sell_amount: 999, net_amount: 0, events: 9 },
      { date: "2026-01-08", buy_amount: 50, sell_amount: Number.NaN, net_amount: undefined, events: 1 },
    ],
  }, "day");

  assert.deepEqual(points.map((p) => p.key), ["2026-01-06", "2026-01-07", "2026-01-08"]);
  assert.equal(points[0]!.buy_amount, 100);
  assert.equal(points[0]!.sell_amount, 40);
  assert.equal(points[0]!.net_amount, 60);
  assert.equal(points[0]!.events, 0);
  assert.equal(points[1]!.buy_amount, 0);
  assert.equal(points[1]!.sell_amount, 40);
  assert.equal(points[1]!.net_amount, 10);
  assert.equal(points[1]!.events, 3);
  assert.equal(points[2]!.sell_amount, 0);
  assert.equal(points[2]!.net_amount, 50);
  assert.equal(points[2]!.trade_days, 1);
});

test("seatFlowPoints 周度:优先 detail.weekly、升序、label MM-DD 周 / fullLabel YYYY-MM-DD 周", () => {
  const points = seatFlowPoints({
    weekly: [
      { week: "2026-01-05", buy_amount: 500, sell_amount: 300, net_amount: 200, trade_days: 4, events: 6 },
      { week: "2025-12-29", buy_amount: 800, sell_amount: 200, net_amount: 600, trade_days: 5, events: 9 },
    ],
    daily: [{ date: "2030-01-01", buy_amount: 1, sell_amount: 1, net_amount: 0, events: 9 }],
  }, "week");

  assert.deepEqual(points.map((p) => p.key), ["2025-12-29", "2026-01-05"]);
  assert.deepEqual(points.map((p) => p.label), ["12-29 周", "01-05 周"]);
  assert.deepEqual(points.map((p) => p.fullLabel), ["2025-12-29 周", "2026-01-05 周"]);
  assert.equal(points[0]!.trade_days, 5);
  assert.equal(points[0]!.events, 9);
  assert.equal(points[1]!.buy_amount, 500);

  const messy = seatFlowPoints({
    weekly: [
      { week: "2026-01-05", buy_amount: 500, sell_amount: Number.NaN, net_amount: Number.NaN, trade_days: Number.NaN, events: Number.NaN },
    ],
  }, "week");
  assert.deepEqual(messy, [{
    key: "2026-01-05", label: "01-05 周", fullLabel: "2026-01-05 周",
    buy_amount: 500, sell_amount: 0, net_amount: 500, trade_days: 0, events: 0,
  }]);
});

test("seatFlowPoints 周度:缺失 weekly 时按 daily 以周一(UTC)聚合兜底(含跨月 / 跨年)", () => {
  const points = seatFlowPoints({
    daily: [
      { date: "2026-01-05", buy_amount: 200, sell_amount: 100, net_amount: 100, events: 3 },
      { date: "2025-12-28", buy_amount: 10, sell_amount: 5, net_amount: 5, events: 1 },
      { date: "2026-01-01", buy_amount: 30, sell_amount: 30, net_amount: 0, events: 1 },
      { date: "2025-12-31", buy_amount: 50, sell_amount: 10, events: 1 },
      { date: "2025-12-29", buy_amount: 100, sell_amount: 20, net_amount: 80, events: 2 },
    ],
  }, "week");

  assert.deepEqual(points.map((p) => p.key), ["2025-12-22", "2025-12-29", "2026-01-05"]);
  assert.deepEqual(points.map((p) => p.label), ["12-22 周", "12-29 周", "01-05 周"]);
  assert.deepEqual(points.map((p) => p.fullLabel), ["2025-12-22 周", "2025-12-29 周", "2026-01-05 周"]);
  // 跨年:2026-01-01(周四)归属 2025-12-29 这一周;2025-12-28(周日)归属 2025-12-22
  assert.deepEqual(points[0], {
    key: "2025-12-22", label: "12-22 周", fullLabel: "2025-12-22 周",
    buy_amount: 10, sell_amount: 5, net_amount: 5, trade_days: 1, events: 1,
  });
  assert.deepEqual(points[1], {
    key: "2025-12-29", label: "12-29 周", fullLabel: "2025-12-29 周",
    buy_amount: 180, sell_amount: 60, net_amount: 120, trade_days: 3, events: 4,
  });
  assert.deepEqual(points[2], {
    key: "2026-01-05", label: "01-05 周", fullLabel: "2026-01-05 周",
    buy_amount: 200, sell_amount: 100, net_amount: 100, trade_days: 1, events: 3,
  });
});

test("seatFlowPoints 月度:优先 detail.monthly、升序;缺失时按 daily 的 YYYY-MM 聚合兜底", () => {
  const direct = seatFlowPoints({
    monthly: [
      { month: "2026-01", buy_amount: 30, sell_amount: 5, net_amount: 25, trade_days: 1, events: 1 },
      { month: "2025-12", buy_amount: 150, sell_amount: 30, net_amount: 120, trade_days: 2, events: 3 },
    ],
    daily: [{ date: "2030-01-01", buy_amount: 999, sell_amount: 999, net_amount: 0, events: 99 }],
  }, "month");
  assert.deepEqual(direct.map((p) => p.key), ["2025-12", "2026-01"]);
  assert.deepEqual(direct.map((p) => p.label), ["2025-12", "2026-01"]);
  assert.deepEqual(direct.map((p) => p.fullLabel), ["2025-12", "2026-01"]);
  assert.equal(direct[0]!.trade_days, 2);
  assert.equal(direct[0]!.events, 3);

  const fallback = seatFlowPoints({
    daily: [
      { date: "2026-01-05", buy_amount: 30, sell_amount: 5, net_amount: 25, events: 1 },
      { date: "2025-12-29", buy_amount: 100, sell_amount: 20, net_amount: 80, events: 2 },
      { date: "2025-12-31", buy_amount: 50, sell_amount: 10, events: 1 },
    ],
  }, "month");
  assert.deepEqual(fallback, [
    {
      key: "2025-12", label: "2025-12", fullLabel: "2025-12",
      buy_amount: 150, sell_amount: 30, net_amount: 120, trade_days: 2, events: 3,
    },
    {
      key: "2026-01", label: "2026-01", fullLabel: "2026-01",
      buy_amount: 30, sell_amount: 5, net_amount: 25, trade_days: 1, events: 1,
    },
  ]);

  // 空的 monthly / weekly 视为缺失,仍由 daily 兜底
  const emptyDirect = seatFlowPoints({
    monthly: [],
    weekly: [],
    daily: [{ date: "2026-02-02", buy_amount: 10, sell_amount: 4, net_amount: 6, events: 1 }],
  }, "month");
  assert.equal(emptyDirect.length, 1);
  assert.equal(emptyDirect[0]!.key, "2026-02");
});

test("seatFlowPoints 空数据:全部缺失 / null / 只有其他粒度时返回空数组", () => {
  assert.deepEqual(seatFlowPoints(null, "day"), []);
  assert.deepEqual(seatFlowPoints(undefined, "week"), []);
  assert.deepEqual(seatFlowPoints({}, "month"), []);
  assert.deepEqual(seatFlowPoints({ daily: [], weekly: [], monthly: [] }, "day"), []);
  const onlyMonthly = { monthly: [{ month: "2026-01", buy_amount: 1, sell_amount: 0, net_amount: 1, trade_days: 1, events: 1 }] };
  assert.deepEqual(seatFlowPoints(onlyMonthly, "day"), []);
  assert.deepEqual(seatFlowPoints(onlyMonthly, "week"), []);
  assert.equal(seatFlowPoints(onlyMonthly, "month").length, 1);
  const onlyWeekly = { weekly: [{ week: "2026-01-05", buy_amount: 1, sell_amount: 0, net_amount: 1, trade_days: 1, events: 1 }] };
  assert.deepEqual(seatFlowPoints(onlyWeekly, "day"), []);
  assert.deepEqual(seatFlowPoints(onlyWeekly, "month"), []);
  assert.equal(seatFlowPoints(onlyWeekly, "week").length, 1);
});

/* ---------------- zoomWindow ---------------- */

test("zoomWindow:reset 回到 0~100;in 以中心缩到 0.7 倍;out 以中心扩到 1/0.7 倍", () => {
  assert.deepEqual(zoomWindow({ start: 12.34, end: 56.78 }, "reset"), { start: 0, end: 100 });
  assert.deepEqual(zoomWindow({ start: 0, end: 100 }, "in"), { start: 15, end: 85 });
  assert.deepEqual(zoomWindow({ start: 15, end: 85 }, "in"), { start: 25.5, end: 74.5 });
  assert.deepEqual(zoomWindow({ start: 40, end: 60 }, "out"), { start: 35.71, end: 64.29 });
  assert.deepEqual(zoomWindow({ start: 15, end: 85 }, "out"), { start: 0, end: 100 });
});

test("zoomWindow:边界与夹取(0~100)、minSpan、2 位小数", () => {
  // span <= minSpan(默认 8)时 in 不变
  assert.deepEqual(zoomWindow({ start: 46, end: 54 }, "in"), { start: 46, end: 54 });
  assert.deepEqual(zoomWindow({ start: 41, end: 49 }, "in"), { start: 41, end: 49 });
  // span=10: 0.7 倍为 7,但不小于 minSpan 8
  assert.deepEqual(zoomWindow({ start: 40, end: 50 }, "in"), { start: 41, end: 49 });
  // 靠边时平移回 [0,100] 内,跨度保持
  assert.deepEqual(zoomWindow({ start: 0, end: 20 }, "in"), { start: 3, end: 17 });
  assert.deepEqual(zoomWindow({ start: 0, end: 20 }, "out"), { start: 0, end: 28.57 });
  assert.deepEqual(zoomWindow({ start: 80, end: 100 }, "out"), { start: 71.43, end: 100 });
  // out 最大 100
  assert.deepEqual(zoomWindow({ start: 0, end: 100 }, "out"), { start: 0, end: 100 });
  assert.deepEqual(zoomWindow({ start: 1, end: 99 }, "out"), { start: 0, end: 100 });
  // 自定义 minSpan
  assert.deepEqual(zoomWindow({ start: 40, end: 60 }, "in", 10), { start: 43, end: 57 });
  assert.deepEqual(zoomWindow({ start: 45, end: 55 }, "in", 10), { start: 45, end: 55 });
  assert.deepEqual(zoomWindow({ start: 0, end: 100 }, "in", 10), { start: 15, end: 85 });

  const cases: Array<{ start: number; end: number }> = [
    { start: 0, end: 100 }, { start: 0, end: 1 }, { start: 99, end: 100 }, { start: 40, end: 60 },
    { start: 12.345, end: 67.891 }, { start: 0, end: 20 }, { start: 80, end: 100 }, { start: 49.99, end: 50.01 },
  ];
  for (const c of cases) {
    for (const action of ["in", "out", "reset"] as const) {
      const next = zoomWindow(c, action);
      assert.ok(next.start >= 0 && next.end <= 100, `${action} ${JSON.stringify(c)} → ${JSON.stringify(next)} 越界`);
      assert.ok(next.start < next.end, `${action} ${JSON.stringify(c)} → ${JSON.stringify(next)} start 应小于 end`);
      assert.equal(Math.round(next.start * 100) / 100, next.start, "start 最多 2 位小数");
      assert.equal(Math.round(next.end * 100) / 100, next.end, "end 最多 2 位小数");
    }
  }
});
