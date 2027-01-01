import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("保留全部路由，但非首屏业务按需加载并保留加载/错误反馈", () => {
  const source = readFileSync(new URL("../src/verticals/finance/router.tsx", import.meta.url), "utf8");
  const paths = [...source.matchAll(/path: "([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(paths, ["/", "/watch", "/watch/intraday", "/shortline", "/shortline/:tab", "/stock-review", "/stock-linkage", "/stock/:symbol", "/watchlist", "/portfolio", "/journal", "/journal/:tab", "/trade/:id", "/daily-review", "/review-notes", "/review-notes/new", "/review-notes/:id/edit", "/review-notes/:id", "/lhb", "/lhb/:tab", "/intel", "/intel/:tab", "/signals", "/signals/:tab", "/news-flash", "/hot-rank", "/sectors", "/sectors/:key", "/candidates", "/my-stocks", "/calendar", "/backtest", "/research", "/debate", "/my-reports", "/notes", "/inbox", "/settings",
    "/stock-data"]);
  assert.equal((source.match(/lazy: async/g) ?? []).length, 35);
  assert.match(source, /path: "\/lhb", element: <Moved to="\/lhb\/daily" \/>/, "/lhb 重定向到每日榜单并保留查询参数");
  assert.match(source, /path: "\/lhb\/:tab", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/Lhb"\)\)\.Lhb \}\)/);
  assert.match(source, /path: "\/stock-review", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/StockReview"\)\)\.StockReview \}\)/);
  assert.match(source, /path: "\/stock-linkage", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/StockLinkage"\)\)\.StockLinkage \}\)/);
  assert.match(source, /path: "\/stock\/:symbol", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/StockDetail"\)\)\.StockDetail \}\)/);
  assert.match(source, /path: "\/review-notes", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/ReviewNotes"\)\)\.ReviewNotes \}\)/);
  assert.match(source, /path: "\/review-notes\/new", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/ReviewNoteEditor"\)\)\.ReviewNoteEditor \}\)/);
  assert.match(source, /path: "\/review-notes\/:id\/edit", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/ReviewNoteEditor"\)\)\.ReviewNoteEditor \}\)/);
  assert.match(source, /path: "\/review-notes\/:id", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/ReviewNoteDetail"\)\)\.ReviewNoteDetail \}\)/);
  // 静态段 /new 必须排在 /:id 之前
  assert.ok(source.indexOf('path: "/review-notes/new"') < source.indexOf('path: "/review-notes/:id"'), "/review-notes/new 应在 /review-notes/:id 之前");
  assert.match(source, /path: "\/trade\/:id", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/TradeDetail"\)\)\.TradeDetail \}\)/);
  // 旧地址都还能打开：跳到新页面对应的分页，原来的查询参数照带
  assert.match(source, /path: "\/stock-data", element: <Moved to="\/research" \/>/);
  assert.match(source, /path: "\/my-stocks", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/MyStocks"\)\)\.MyStocks \}\)/);
  assert.match(source, /path: "\/watchlist", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/Watchlist"\)\)\.Watchlist \}\)/);
  assert.match(source, /path: "\/portfolio", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/Portfolio"\)\)\.Portfolio \}\)/);
  // 多空辩论 10-09 又回到单独一页（研究工具下）；个股页旧的 ?tab=debate 由个股页自己跳过去
  assert.match(source, /path: "\/debate", lazy: async \(\) => \(\{ Component: \(await import\("@\/pages\/Debate"\)\)\.DebatePage \}\)/);
  assert.doesNotMatch(source, /<Moved to="\/research" tab="debate"/);
  assert.doesNotMatch(source, /^import .* from "@\/pages\/(?!Home|Settings)/m);
  assert.match(source, /hydrateFallbackElement:/);
  assert.match(source, /errorElement: <RouteErrorPage/);
});
