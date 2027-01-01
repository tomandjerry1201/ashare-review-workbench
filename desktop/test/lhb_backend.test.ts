// 龙虎榜 backend 方法契约:路径、查询参数名(尤其 page_size)与关注写请求的 body。
import assert from "node:assert/strict";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";

function parseUrl(u: string): { path: string; params: URLSearchParams } {
  const url = new URL(u, "http://127.0.0.1");
  return { path: url.pathname, params: url.searchParams };
}

test("龙虎榜 backend:GET 路径与参数名按契约拼(page_size),关注写走 POST JSON", async () => {
  const prev = globalThis.fetch;
  const calls: { url: string; method: string; body?: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: (init?.method ?? "GET").toUpperCase(), body: typeof init?.body === "string" ? init.body : undefined });
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await backend.lhbDaily({});
    await backend.lhbDaily({ date: "2026-12-30" });
    await backend.lhbStock({ date: "2026-12-30", code: "002369" });
    await backend.lhbSeats({ q: "彩田路", page: 2, pageSize: 50, sort: "net_amount", order: "asc" });
    await backend.lhbSeats({});
    await backend.lhbSeat({ seat: "s1" });
    await backend.lhbSeatTrades({ seat: "s1", from: "2026-12-01", to: "2026-12-30", side: "buy", page: 3, pageSize: 20 });
    await backend.lhbSeatRelations({ seat: "s1", limit: 10, window: 60 });
    await backend.lhbPair({ a: "s1", b: "s2", window: 10 });
    await backend.lhbPair({ a: "s1", b: "s2" });
    await backend.lhbWatch({ date: "2026-12-30" });
    await backend.lhbWatchAct({ action: "watch", seat: "s1", note: "观察" });
    await backend.lhbWatchAct({ action: "unwatch", id: "w1" });
  } finally {
    globalThis.fetch = prev;
  }
  assert.equal(calls.length, 13);

  const daily0 = parseUrl(calls[0]!.url);
  assert.equal(daily0.path, "/api/view/lhb_daily");
  assert.equal(daily0.params.toString(), "");
  const daily1 = parseUrl(calls[1]!.url);
  assert.equal(daily1.path, "/api/view/lhb_daily");
  assert.equal(daily1.params.get("date"), "2026-12-30");

  const stock = parseUrl(calls[2]!.url);
  assert.equal(stock.path, "/api/view/lhb_stock");
  assert.equal(stock.params.get("date"), "2026-12-30");
  assert.equal(stock.params.get("code"), "002369");

  const seats = parseUrl(calls[3]!.url);
  assert.equal(seats.path, "/api/view/lhb_seats");
  assert.equal(seats.params.get("q"), "彩田路");
  assert.equal(seats.params.get("page"), "2");
  assert.equal(seats.params.get("page_size"), "50");
  assert.equal(seats.params.has("pageSize"), false, "前端接口 pageSize 要拼成后端的 page_size");
  assert.equal(seats.params.get("sort"), "net_amount");
  assert.equal(seats.params.get("order"), "asc");
  const seatsEmpty = parseUrl(calls[4]!.url);
  assert.equal(seatsEmpty.path, "/api/view/lhb_seats");
  assert.equal(seatsEmpty.params.toString(), "");

  const seat = parseUrl(calls[5]!.url);
  assert.equal(seat.path, "/api/view/lhb_seat");
  assert.equal(seat.params.get("seat"), "s1");

  const trades = parseUrl(calls[6]!.url);
  assert.equal(trades.path, "/api/view/lhb_seat_trades");
  assert.equal(trades.params.get("seat"), "s1");
  assert.equal(trades.params.get("from"), "2026-12-01");
  assert.equal(trades.params.get("to"), "2026-12-30");
  assert.equal(trades.params.get("side"), "buy");
  assert.equal(trades.params.get("page"), "3");
  assert.equal(trades.params.get("page_size"), "20");
  assert.equal(trades.params.has("pageSize"), false);

  const rel = parseUrl(calls[7]!.url);
  assert.equal(rel.path, "/api/view/lhb_seat_relations");
  assert.equal(rel.params.get("seat"), "s1");
  assert.equal(rel.params.get("limit"), "10");
  assert.equal(rel.params.get("window"), "60");

  const pair = parseUrl(calls[8]!.url);
  assert.equal(pair.path, "/api/view/lhb_pair");
  assert.equal(pair.params.get("a"), "s1");
  assert.equal(pair.params.get("b"), "s2");
  assert.equal(pair.params.get("window"), "10");
  const pairDefault = parseUrl(calls[9]!.url);
  assert.equal(pairDefault.path, "/api/view/lhb_pair");
  assert.equal(pairDefault.params.has("window"), false, "未传 window 时交给后端默认 20");

  const watch = parseUrl(calls[10]!.url);
  assert.equal(watch.path, "/api/view/lhb_watch");
  assert.equal(watch.params.get("date"), "2026-12-30");

  const watchOn = calls[11]!;
  assert.equal(watchOn.method, "POST");
  assert.equal(parseUrl(watchOn.url).path, "/api/view/lhb_watch");
  assert.deepEqual(JSON.parse(watchOn.body ?? "{}"), { action: "watch", seat: "s1", note: "观察" });
  const watchOff = calls[12]!;
  assert.equal(watchOff.method, "POST");
  assert.equal(parseUrl(watchOff.url).path, "/api/view/lhb_watch");
  assert.deepEqual(JSON.parse(watchOff.body ?? "{}"), { action: "unwatch", id: "w1" });
});
