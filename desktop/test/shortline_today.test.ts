// 情绪复盘 · 今日情绪：用 2026-10-09 收盘后真实取到的数（长列表截短）渲染，断言用户看得到什么。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";

const FX = JSON.parse(readFileSync(new URL("./fixtures/shortline-2026-10-09.json", import.meta.url), "utf8"));
const done = (result: unknown, extra: Record<string, unknown> = {}) => ({
  state: "done", status: "ok", result, why: "", settled: (result as { settled?: boolean } | null)?.settled ?? null, cached: false, fetched_at: null, ...extra,
});
const ALL = { emotion: done(FX.emotion), facts: done(FX.facts), themes: done(FX.themes), firstboard: done(FX.firstboard), cycle: done(FX.cycle), ladder: done(FX.ladder) };
const LOADING = { state: "loading" };

async function renderToday(panels: Record<string, unknown>, day: string | null = "2026-10-09") {
  return withRenderer(async (r) => {
    const { TodayTab } = await r.load("/src/verticals/finance/shortline/TodayTab.tsx");
    const { AiPageProvider } = await r.load("/src/core/ai/pageContext.tsx");
    const Page = () => createElement(AiPageProvider, null, createElement(TodayTab, { day, panels }));
    return textOf(r.html(Page, {}));
  });
}

/** 表头文字:排序列表头是 button 包裹的,不能再用 `>列名</th>` 直接匹配 */
function headerLabels(html: string): string[] {
  const thead = html.match(/<thead[^>]*>([\s\S]*?)<\/thead>/)?.[1] ?? "";
  return [...thead.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => textOf(m[1] ?? ""));
}

test("今日情绪：四项读数、反馈矩阵、梯队断层、题材、首板都画出来，数字和真实数据一致", async () => {
  const t = await renderToday(ALL);
  assert.match(t, /复盘日 2026-10-09 ,对比前一交易日 2026-10-08/);
  assert.match(t, /涨停 \d+ 家\(前一交易日 \d+ 家\)/);
  // 赚钱效应：中位 +1.95%、翻红率 63%（0.628）、样本 43 只
  assert.match(t, /赚钱效应/);
  assert.match(t, /\+1\.95%/);
  assert.match(t, /63%/);
  // 梯队：最高 9 板，3/6/7/8 板缺档要标出来，不是画成 0
  for (const b of [3, 6, 7, 8]) assert.match(t, new RegExp(`${b}板 缺`), `${b} 板缺档没标`);
  assert.doesNotMatch(t, /9板 缺/);
  // 反馈矩阵：首板排第一，晋级率 24%
  assert.match(t, /昨日身份 晋级涨停 收红 小跌 跌超5% 跌停 晋级率 首板 \(33\) 8 12 11 1 1 24% 2板 \(3\)/, "反馈矩阵首板排第一");
  assert.match(t, /展开明细\(10 只,按当天表现从差到好\) 彩蝶实业/, "明细从最差的排起");
  // 封板质量两半互补、炸板率口径
  assert.match(t, /43 \+ 26 = 当天涨停 69 家/);
  // 题材事件树与首板名单
  assert.match(t, /固态电池/);
  assert.match(t, /延续/);
  assert.match(t, /远程股份/);
  assert.match(t, /09:31/);
  assert.match(t, /新华文轩[\s\S]{0,40}反包/);
  // 已收盘的一天不出「还没收盘」提示
  assert.doesNotMatch(t, /还没收盘/);
});

test("今日情绪：还在取的块写「加载中」，没取到的块写原因、并说明不代表没有；其他块照常显示", async () => {
  const loading = await renderToday({ ...ALL, facts: LOADING, themes: LOADING, firstboard: LOADING, cycle: LOADING, ladder: LOADING });
  assert.match(loading, /连板天梯加载中…/);
  assert.match(loading, /赚钱效应/);
  assert.match(loading, /盘面事实加载中…/);
  assert.match(loading, /题材事件树加载中…/);
  assert.match(loading, /涨停池加载中…/);

  const failed = await renderToday({ ...ALL, facts: done(null, { status: "failed", why: "东财接口 502" }) });
  assert.match(failed, /盘面事实这次没取到.*东财接口 502/);
  assert.match(failed, /赚钱效应/, "其他块照常显示");
  assert.match(failed, /远程股份/);

  const none = await renderToday({ emotion: LOADING, facts: LOADING, themes: LOADING, firstboard: LOADING, cycle: LOADING, ladder: LOADING }, null);
  assert.match(none, /情绪四项加载中…/);
  assert.doesNotMatch(none, /复盘日/, "没拿到业务日就不写日期");
});

test("今日情绪：慢块还在加载时，已返回的块照常显示，不被最慢的一块拖住", async () => {
  const slowCycle = await renderToday({ ...ALL, cycle: LOADING });
  assert.match(slowCycle, /情绪周期加载中…/);
  assert.match(slowCycle, /复盘日 2026-10-09/, "表头/情绪已返回就显示");
  assert.match(slowCycle, /赚钱效应/);
  assert.match(slowCycle, /昨日强势股反馈/, "盘面事实已返回的内容照常显示");
  assert.match(slowCycle, /封板质量/);
  assert.match(slowCycle, /连板天梯/);
  assert.match(slowCycle, /涨停池/);
  assert.match(slowCycle, /远程股份/, "涨停池已返回的股票照常显示");
});

test("今日情绪：没收盘的一天要提示数字还会变；单项没算出来写原因", async () => {
  const live = { ...FX.emotion, settled: false, consec_premium: { available: false, reason: "昨日没有 2 板以上的股票" } };
  const t = await renderToday({ ...ALL, emotion: done(live) });
  assert.match(t, /这一天还没收盘/);
  assert.match(t, /昨日没有 2 板以上的股票/);
});

const lvl = (b: number) => FX.ladder.ladder.levels.find((l: { boards: number }) => l.boards === b);

test("连板天梯:排在情绪四项之后;每层写晋级 x/y(和晋级率卡片同一组数),没接上的写去向和涨跌幅,多了折起来", async () => {
  const t = await renderToday(ALL);
  const at = (re: RegExp) => t.search(re);
  assert.ok(at(/赚钱效应/) < at(/连板天梯/) && at(/连板天梯/) < at(/昨日身份/), "情绪四项 → 连板天梯 → 盘面事实");
  assert.match(t, /涨停 69 家 · 连板 12 只 · 最高 9 板 · 晋级对比 2026-10-08/);
  assert.match(t, /9板 1 只 8进9 1\/1 · 100% 新华传媒 09:25 拟收购财联社 · 重大资产重组/);
  // 和情绪四项的晋级率对得上:1进2 8/33、2进3 0/3,3 板以上合计 4/7(1/1 + 2/2 + 1/4)
  assert.match(t, /1进2 8\/33 · 24%/);
  assert.match(t, /3板 0 只 2进3 0\/3 · 0% 这一层今天没有涨停的。/);
  const pr = FX.emotion.promotion.tiers;
  assert.deepEqual([lvl(2).promoted, lvl(2).base], [pr["1进2"].promoted, pr["1进2"].base]);
  assert.deepEqual([lvl(3).promoted, lvl(3).base], [pr["2进3"].promoted, pr["2进3"].base]);
  assert.deepEqual([4, 5, 9].reduce((a, b) => [a[0]! + lvl(b).promoted, a[1]! + lvl(b).base], [0, 0]), [pr["3板以上晋级"].promoted, pr["3板以上晋级"].base]);
  assert.match(t, /没接上 3 只\(炸板 1 · 没涨停 2\): 上海洗霸 没涨停 \+9\.57% 园林股份 炸板 \+2\.16% 传艺科技 没涨停 -1\.45%/);
  // 1进2 没接上的 8 只(测试数据截短)先列 6 只,其余折起来;跌停那只排在最后、被折起来
  assert.match(t, /没接上 8 只\(跌停 1 · 炸板 2 · 没涨停 5\)/);
  assert.match(t, /展开其余 2 只/);
  assert.doesNotMatch(t, /彩蝶实业 跌停/, "折起来的不画");
  // 首板层也逐只列出名单(不再只写一句话)
  assert.match(t, /1板 4 只 远程股份/);
  assert.match(t, /跳到下方：/);
  assert.match(t, /涨停池 ↓/);
  assert.doesNotMatch(t, /名单见下方「首板名单」/);
});

test("涨停池:全部涨停股按连板数从高到低,下方炸板池 / 跌停池字段对齐,流通市值等补齐字段与来源都展示", async () => {
  const row = (over: Record<string, unknown>) => ({
    code: "000001", name: "测试一只", board: "10cm", market: "深", boards: 1, label: "1板", rebound: false,
    zt_stat: "1天1板", plate_type: "换手板(涨停)", first_seal: "093000", last_seal: "094500", open_times: 1,
    close: 10, ret: 10, last_price: 10, close_raw: 10, amount: 500000000, amount_source: "eastmoney_ref",
    limit_amount: 100000000, turnover: 3.5, turnover_source: "eastmoney_ref",
    float_cap: 5000000000, float_cap_source: "eastmoney_ref",
    seal_fund: 200000000, max_seal_fund: 300000000, seal_ratio: 12.3, seal_volume: 20000000,
    reason: "机器人", reason_raw: "机器人.减速器", reason_detail: "测试原因揭秘", theme_name: "",
    sector: "半导体", is_st: false, pending_flag: null, data_source: "通达信",
    fetched_at: "2026-12-30T18:32:33+08:00", updated_at: null, close_check: "ok",
    prev_boards: null,
    field_sources: { float_cap: "eastmoney_ref", turnover: "eastmoney_ref", total_amount: "daily", sector: "stock_industry" },
    ...over,
  });
  const custom = {
    ...FX.firstboard,
    pools: {
      limit_up: {
        available: true, count: 3, stocks: [
          row({ code: "000003", name: "低板股", boards: 1, label: "1板", zt_stat: "1天1板", field_sources: { float_cap: "eastmoney_ref", plate_type: "tdx_derived" } }),
          row({ code: "000001", name: "高板股", boards: 3, label: "3板", zt_stat: "3天3板" }),
          row({ code: "000002", name: "中板股", boards: 2, label: "2板", zt_stat: "2天2板" }),
        ],
      },
      broken: {
        available: true, count: 1, stocks: [
          row({ code: "000010", name: "炸板股", boards: null, label: "炸板", zt_stat: null, plate_type: "", reason: "", reason_raw: "", reason_detail: "炸板原因揭秘", float_cap: 8000000000, float_cap_source: "daily_derived", prev_boards: 2, field_sources: { float_cap: "daily_derived" } }),
        ],
      },
      limit_down: {
        available: true, count: 1, stocks: [
          row({ code: "000020", name: "跌停股", boards: 2, label: "2连跌", zt_stat: null, plate_type: "一字板(跌停)", reason: "短线主题", reason_raw: "短线主题", ret: -10, float_cap: 3000000000, float_cap_source: "daily_derived", field_sources: { float_cap: "daily_derived" } }),
        ],
      },
    },
    pool_source_note: "主字段取本地历史库（通达信）zt_pool / zb_pool / dt_pool；展示层补齐缺失字段：优先取东财参考池 ref_eastmoney_pool",
  };
  const t = await renderToday({ ...ALL, firstboard: done(custom) });
  // 连板天梯的锚点跳转(HTML 属性)单独校验;三池扩展列默认隐藏、勾选后可选项才显示
  await withRenderer(async (r) => {
    const { BoardLadderPanel } = await r.load("/src/verticals/finance/shortline/BoardLadderPanel.tsx");
    const html = r.html(BoardLadderPanel, { r: FX.ladder });
    assert.match(html, /href="#shortline-pool-zt"/);
    assert.match(html, /href="#shortline-pool-zb"/);
    assert.match(html, /href="#shortline-pool-dt"/);
    assert.doesNotMatch(html, /名单见下方「首板名单」/);

    const { FirstBoardPanel } = await r.load("/src/verticals/finance/shortline/FirstBoardPanel.tsx");
    const hiddenHtml = r.html(FirstBoardPanel, { fb: custom });
    const EXPANDED = ["封单量", "是否ST", "更新时间", "待补标记", "抓取时间", "收盘校验", "字段来源"];
    const hiddenHeaders = headerLabels(hiddenHtml);
    assert.match(hiddenHtml, /显示扩展字段/);
    assert.match(hiddenHtml, /type="checkbox"/);
    // 未选择正序/倒序的列不显示排序图标,激活的列才显示箭头
    const { SortTh } = await r.load("/src/verticals/finance/components/ui/SortTh.tsx");
    const idleSort = r.html(SortTh, { label: "几天几板", k: "zt_stat", sort: null, onSort: () => {} });
    assert.doesNotMatch(idleSort, /<svg/, "未排序表头不显示图标");
    const activeSort = r.html(SortTh, { label: "连板", k: "boards", sort: { key: "boards", dir: "desc" }, onSort: () => {} });
    assert.match(activeSort, /<svg/, "已排序表头显示升降序箭头");
    assert.match(hiddenHtml, /aria-sort="descending"/, "涨停池默认按连板降序并在表头标出");
    assert.match(hiddenHtml, /placeholder="搜索名称 \/ 代码 \/ 题材 \/ 行业…"/, "表格带搜索框");
    assert.match(hiddenHtml, /data-scrollbar-near="false"/, "滚动条默认隐藏,指针靠近时才显示");
    assert.match(hiddenHtml, />换手板<\/td>/, "涨停池板型去掉重复的（涨停）后缀");
    assert.doesNotMatch(hiddenHtml, />换手板\(涨停\)<\/td>/);
    assert.match(hiddenHtml, />一字板<\/td>/, "跌停池板型去掉重复的（跌停）后缀");
    assert.doesNotMatch(hiddenHtml, />一字板\(跌停\)<\/td>/);
    for (const h of EXPANDED) assert.ok(!hiddenHeaders.includes(h), `默认可选项列应隐藏:${h}`);
    for (const h of ["连板", "几天几板", "板型", "首封", "末封", "开板", "成交额", "换手率", "流通市值", "涨停成交额", "封单金额", "封成比", "涨停最大封单额", "涨停原因", "原因揭秘"]) {
      assert.ok(hiddenHeaders.includes(h), `缺少基础字段列 ${h}`);
    }
    assert.match(hiddenHtml, /title="按连板排序（再点一下反过来，第三下恢复）"/, "列头可点击排序");
    const expandedHtml = r.html(FirstBoardPanel, { fb: custom, defaultShowExtra: true });
    const expandedHeaders = headerLabels(expandedHtml);
    for (const h of EXPANDED) assert.ok(expandedHeaders.includes(h), `勾选后应显示扩展列:${h}`);
    assert.match(expandedHtml, /东财参考池:流通市值、换手率/);
    assert.match(expandedHtml, /日线:成交额/);
    assert.match(expandedHtml, /通达信时间推导:板型/, "板型推导来源在字段来源中展示");

    const atZb = expandedHtml.indexOf('id="shortline-pool-zb"');
    const atDt = expandedHtml.indexOf('id="shortline-pool-dt"');
    assert.ok(atZb > 0 && atDt > atZb);
    const ztPart = expandedHtml.slice(expandedHtml.indexOf('id="shortline-pool-zt"'), atZb);
    const zbPart = expandedHtml.slice(atZb, atDt);
    const dtPart = expandedHtml.slice(atDt);
    const ztHeaders = headerLabels(ztPart);
    const zbHeaders = headerLabels(zbPart);
    const dtHeaders = headerLabels(dtPart);
    assert.ok(!ztHeaders.includes("昨日板数"), "昨日板数只给炸板池");
    assert.ok(!dtHeaders.includes("昨日板数"), "昨日板数只给炸板池");
    assert.ok(zbHeaders.includes("昨日板数"), "炸板池应显示昨日板数");
    assert.match(zbPart, />2板<\/td>/, "昨日涨停的炸板股显示昨日板数");
    assert.match(zbPart, />—<\/td>/, "昨日未涨停的炸板股显示 —");
    // 涨停池保留涨停专属字段
    for (const h of ["连板", "几天几板", "板型", "涨停成交额", "涨停最大封单额", "涨停原因", "封单金额", "封单量", "封成比"]) {
      assert.ok(ztHeaders.includes(h), `涨停池应显示 ${h}`);
    }
    // 炸板池不显示几天几板 / 板型等涨停专属字段,保留炸板相关字段
    for (const h of ["几天几板", "板型", "连板", "封单金额", "封单量", "封成比", "涨停原因", "收盘校验"]) {
      assert.ok(!zbHeaders.includes(h), `炸板池不应显示 ${h}`);
    }
    for (const h of ["首封", "末封", "开板次数", "涨停成交额", "涨停最大封单额", "原因揭秘", "更新时间", "待补标记"]) {
      assert.ok(zbHeaders.includes(h), `炸板池应显示 ${h}`);
    }
    // 跌停池不显示涨停成交额 / 涨停最大封单额 / 最新价等,改为跌停专属字段
    for (const h of ["涨停成交额", "涨停最大封单额", "最新价", "当日收盘", "涨停原因", "几天几板", "更新时间", "待补标记", "收盘校验"]) {
      assert.ok(!dtHeaders.includes(h), `跌停池不应显示 ${h}`);
    }
    for (const h of ["连续跌停天数", "板型", "首次跌停", "最近跌停", "跌停打开次数", "收盘价", "封单金额", "封单量", "封成比", "短线主题名称", "原因揭秘", "是否ST"]) {
      assert.ok(dtHeaders.includes(h), `跌停池应显示 ${h}`);
    }
  });
  assert.match(t, /涨停池/);
  assert.match(t, /炸板池/);
  assert.match(t, /跌停池/);
  assert.ok(t.indexOf("高板股") < t.indexOf("中板股") && t.indexOf("中板股") < t.indexOf("低板股"), "涨停池按连板次数从高到低");
  assert.match(t, /高板股/);
  assert.match(t, /50 亿/, "流通市值渲染出来");
  assert.match(t, /显示扩展字段/);
  assert.match(t, /炸板股/);
  assert.match(t, /跌停股/);
  assert.match(t, /炸板原因揭秘/);
});

test("涨停池排序与搜索:数字按数值、缺失值始终排最后、相同值保持稳定;搜索覆盖代码/题材/行业", async () => {
  await withRenderer(async (r) => {
    const { sortPoolRows, filterPoolRows } = await r.load("/src/verticals/finance/shortline/FirstBoardPanel.tsx");
    const rows = [
      { code: "000001", name: "乙", boards: 2, float_cap: null, first_seal: "093000", ret: 10, reason_raw: "机器人", sector: "机械设备" },
      { code: "000002", name: "甲", boards: 1, float_cap: 3000000000, first_seal: "092500", ret: 20, reason_raw: "固态电池", sector: "AI" },
      { code: "000003", name: "丙", boards: 2, float_cap: 8000000000, first_seal: "093000", ret: -10, reason_raw: "机器人 减速器", sector: "汽车" },
    ];
    const codes = (list: { code: string }[]) => list.map((x) => x.code);
    assert.deepEqual(codes(sortPoolRows(rows as never, "zt", { key: "float_cap", dir: "desc" })), ["000003", "000002", "000001"], "数字降序且 null 排最后");
    assert.deepEqual(codes(sortPoolRows(rows as never, "zt", { key: "float_cap", dir: "asc" })), ["000002", "000003", "000001"], "数字升序时 null 仍排最后");
    assert.deepEqual(codes(sortPoolRows(rows as never, "zt", { key: "boards", dir: "desc" })), ["000001", "000003", "000002"], "相同板数保持原先后");
    assert.deepEqual(codes(sortPoolRows(rows as never, "zt", { key: "first_seal", dir: "asc" })), ["000002", "000001", "000003"], "时间按升序且同值稳定");
    assert.deepEqual(codes(filterPoolRows(rows as never, "减速器", "zt")), ["000003"], "按题材搜索");
    assert.deepEqual(codes(filterPoolRows(rows as never, "000002", "zt")), ["000002"], "按代码搜索");
    assert.deepEqual(codes(filterPoolRows(rows as never, "ai", "zt")), ["000002"], "搜索大小写不敏感");
    assert.deepEqual(codes(filterPoolRows(rows as never, "不存在", "zt")), [], "无匹配时为空");
  });
});

test("连板天梯:反包标「N天M板」;前一天池子没取到时不写晋级、写明原因;整块没取到写原因", async () => {
  const L = FX.ladder;
  const reb = structuredClone(L);
  const four = reb.ladder.levels.find((l: { boards: number }) => l.boards === 4);
  four.stocks[0] = { ...four.stocks[0], label: "5天4板", rebound: true, broken_times: 2, board: "20cm" };
  const t1 = await renderToday({ ...ALL, ladder: done(reb) });
  assert.match(t1, /5天4板 20cm 09:\d\d 炸2/);

  const noPrev = structuredClone(L);
  noPrev.ladder.prev_available = false;
  noPrev.ladder.prev_note = "前一交易日 2026-10-08 的涨停池没取到：没接上的票和晋级数没法算";
  for (const l of noPrev.ladder.levels) Object.assign(l, { base: null, promoted: null, rate: null, fell: [] });
  const t2 = await renderToday({ ...ALL, ladder: done(noPrev) });
  assert.match(t2, /前一交易日 2026-10-08 的涨停池没取到：没接上的票和晋级数没法算:只列今天各层的名单/);
  assert.match(t2, /昨天的池子没取到,晋级算不了/);
  const ladderPart = t2.slice(t2.indexOf("连板天梯"), t2.indexOf("昨日强势股反馈"));
  assert.doesNotMatch(ladderPart, /\d进\d+ \d/, "天梯里不写 x/y(上面晋级率卡片照常)");
  assert.match(t2, /新华传媒/, "名单照常列");

  const off = await renderToday({ ...ALL, ladder: done({ date: "2026-10-09", prev_date: "2026-10-08", ladder: { available: false, reason: "2026-10-09 涨停池或炸板 / 跌停池没取到(或当天涨停池为空)" } }) });
  assert.match(off, /连板天梯没取到:2026-10-09 涨停池或炸板/);
  assert.match(off, /赚钱效应/, "其他块照常显示");
  await withRenderer(async (r) => {
    const { ladderSummary } = await r.load("/src/verticals/finance/shortline/BoardLadderPanel.tsx");
    const s2 = ladderSummary(noPrev);
    assert.match(s2, /前一交易日涨停池没取到\(前一交易日 2026-10-08/);
    assert.doesNotMatch(s2, /\d进\d+ \d/);
    const noReason = structuredClone(L);
    Object.assign(noReason.ladder, { reason_available: false, reason_note: "同花顺涨停揭秘没回" });
    assert.match(ladderSummary(noReason), /涨停原因没取到\(同花顺涨停揭秘没回\)/);
    // 原因串取到了、个别沪深票没有原因:说出来;北交所同花顺不收录,不写「没取到」
    const someNoReason = structuredClone(L);
    someNoReason.ladder.reason_missing = ["600003"];
    assert.match(ladderSummary(someNoReason), /1 只沪深涨停股没有涨停原因\(600003\),它们没算进题材/);
    assert.doesNotMatch(ladderSummary(L), /沪深涨停股没有涨停原因/);
    const two = someNoReason.ladder.levels.find((l: { boards: number }) => l.boards === 2);
    two.stocks.push({ ...two.stocks[0], code: "920111", name: "北交股", board: "北交所", reason: "", tags: [] });
    const { BoardLadderPanel } = await r.load("/src/verticals/finance/shortline/BoardLadderPanel.tsx");
    const html = r.html(BoardLadderPanel, { r: someNoReason });
    assert.match(textOf(html), /;1 只沪深涨停股没有原因/);
    assert.match(html, /涨停原因:北交所不在题材归因范围/);
    assert.doesNotMatch(html, /涨停原因:没取到/);
  });
});

test("给 AI 的文字：读数照抄、缺口明说（还在取 / 没取到不代表是零），梯队写缺档", async () => {
  await withRenderer(async (r) => {
    const { todaySummary } = await r.load("/src/verticals/finance/shortline/summary.ts");
    const all = todaySummary("2026-10-09", ALL);
    assert.match(all, /^复盘日 2026-10-09\(对比前一交易日 2026-10-08\);已收盘定稿。/);
    assert.match(all, /赚钱效应\(昨日涨停股当天收盘对收盘\):中位 \+1\.95%/);
    assert.match(all, /9板×1 .*3板缺/);
    assert.match(all, /昨日强势股反馈:首板\(33\)/, "首板排第一");
    assert.match(all, /固态电池\[延续\]/);
    assert.match(all, /首板 57 家/);

    // 连板天梯:每层名单 + 晋级(和晋级率同口径)+ 没接上的去向
    assert.match(all, /连板天梯\(连板数分层,历史为本地通达信口径、实时为东财/);
    assert.match(all, /9板 1 只\(8进9 1\/1 · 100%\):新华传媒\(拟收购财联社、重大资产重组\)/);
    assert.match(all, /4板 1 只\(3进4 1\/4 · 25%\):.*没接上 3 只\(炸板 1 · 没涨停 2\):上海洗霸没涨停\+9\.57%/);
    assert.match(all, /3板 0 只\(2进3 0\/3 · 0%\):无/);

    const gaps = todaySummary("2026-10-09", { ...ALL, facts: { state: "loading" }, cycle: done(null, { status: "failed", why: "超时" }), ladder: { state: "loading" } });
    assert.match(gaps, /连板天梯:还在取,先别据此下结论/);
    assert.match(gaps, /盘面事实:还在取,先别据此下结论/);
    assert.match(gaps, /情绪周期:这次没取到\(超时\),不代表是零/);
    assert.doesNotMatch(gaps, /封板质量/);
  });
});

test("刷新按钮只受表头/当前分页阻塞，今日情绪其余块仍在加载时不挡住刷新", async () => {
  await withRenderer(async (r) => {
    const { refreshBlocked } = await r.load("/src/verticals/finance/pages/Shortline.tsx");
    assert.equal(refreshBlocked(true, "today", false), true, "表头请求中禁用");
    assert.equal(refreshBlocked(false, "today", false), false, "今日情绪其它块加载中不禁用");
    assert.equal(refreshBlocked(false, "history", true), true, "其它分页视图请求中禁用");
    assert.equal(refreshBlocked(false, "history", false), false);
  });
});

test("短线前端取数显式请求精简模式 slim:true，单块重试只请求指定的块", async () => {
  await withRenderer(async (r) => {
    const { loadBlocks, loadEmotion, PANEL_QUERY } = await r.load("/src/verticals/finance/shortline/api.ts");
    const bodies: string[] = [];
    const prev = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ query: "x", title: "", intent: "", context: null, blocks: [], oldest_fetched_at: null, mixed_ages: false }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      await loadEmotion({ date: "2026-12-28" });
      await loadBlocks("shortline_facts", ["facts"], "2026-12-28", false);
      await loadBlocks("shortline_themes", ["themes"], "2026-12-28", true);
    } finally {
      globalThis.fetch = prev;
    }
    assert.equal(bodies.length, 3);
    assert.equal(JSON.parse(bodies[0]!).slim, true, "loadEmotion 请求 slim");
    assert.equal(JSON.parse(bodies[1]!).slim, true, "loadBlocks 请求 slim");
    assert.deepEqual(JSON.parse(bodies[1]!).blockIds, ["facts"], "初始取数也明确要哪些块");
    const retry = JSON.parse(bodies[2]!);
    assert.equal(retry.refresh, true);
    assert.deepEqual(retry.blockIds, ["themes"], "单块重试只取 themes，不连带 firstboard");
    assert.deepEqual(retry.blockArgs, { themes: { date: "2026-12-28" } });
    assert.deepEqual(PANEL_QUERY, {
      facts: "shortline_facts", themes: "shortline_themes", firstboard: "shortline_themes",
      cycle: "shortline_cycle", ladder: "shortline_ladder",
    });
  });
});

test("今日情绪：单块重试进行中按钮显示刷新中，避免连点重复请求", async () => {
  await withRenderer(async (r) => {
    const { Slot } = await r.load("/src/verticals/finance/shortline/TodayTab.tsx");
    const failedPanel = { state: "done", status: "failed", result: null, why: "东财接口 502", settled: null, cached: false, fetched_at: null };
    const html = r.html(Slot, { p: failedPanel, title: "盘面事实", onRetry: () => {}, busy: true, children: () => null });
    const t = textOf(html);
    assert.match(t, /盘面事实这次没取到/);
    assert.match(t, /刷新中…/);
    assert.doesNotMatch(t, /重新刷新/);
  });
});

test("页面块 → 面板：结果取 extra.result；failed 的结果作废只留原因；报错去掉异常类名", async () => {
  await withRenderer(async (r) => {
    const { panelOf, cleanReason } = await r.load("/src/verticals/finance/shortline/api.ts");
    const base = { id: "facts", title: "", note: "", fetched_at: "2026-10-09T08:00:00Z", cached: true, error: null, via_fallback: false, fallback_error: null };
    const ok = panelOf({ ...base, status: "ok", envelope: { extra: { result: FX.facts } } });
    assert.equal(ok.result.date, "2026-10-09");
    assert.equal(ok.settled, true);
    assert.equal(ok.cached, true);
    const partial = panelOf({ ...base, status: "partial", envelope: { extra: { result: { ...FX.facts, settled: false } } } });
    assert.equal(partial.settled, false, "partial 也用结果");
    const bad = panelOf({ ...base, status: "failed", error: "DataNotAvailable: 2026-10-04 不是交易日", envelope: { extra: { result: FX.facts } } });
    assert.equal(bad.result, null, "failed 的结果不能拿来画");
    assert.equal(bad.why, "2026-10-04 不是交易日");
    const envReason = panelOf({ ...base, status: "missing", envelope: { missing: [{ reason: "TimeoutError: 东财 30 秒没回" }] } });
    assert.equal(envReason.why, "东财 30 秒没回");
    assert.equal(panelOf(undefined).why, "这一块没有返回");
    assert.equal(cleanReason("RuntimeError: 来源坏了"), "来源坏了");
    assert.equal(cleanReason("2026-10-04 不是交易日"), "2026-10-04 不是交易日", "没有类名的原样保留");
  });
});

test("亏钱效应口径:跌停制度写出两次改制的日期,和取数层算跌停用的是同一组日期(审计 3.12)", async () => {
  const py = readFileSync(new URL("../../.agents/skills/data-access/scripts/sources/shortline.py", import.meta.url), "utf8");
  const st = py.match(/^ST_10PCT_FROM = "(\d{4}-\d{2}-\d{2})"/m)?.[1];
  const gem = py.match(/^CHINEXT_20PCT_FROM = "(\d{4}-\d{2}-\d{2})"/m)?.[1];
  assert.ok(st && gem, "取数层的两个生效日期还在");
  await withRenderer(async (r) => {
    const { LIMIT_RULES_TEXT } = await r.load("/src/verticals/finance/shortline/FactsPanels.tsx");
    assert.ok(LIMIT_RULES_TEXT.includes(`主板 ST ${st} 起 10%、之前 5%`), "主板 ST 改 10% 之后再看,不能还说 5%");
    assert.ok(LIMIT_RULES_TEXT.includes(`创业板 ${gem} 起 20%、之前 10%`), "看改制前的创业板日期,不能一律说 20%");
    assert.doesNotMatch(LIMIT_RULES_TEXT, /创业科创 20%|ST 主板 5%/, "旧的不分日期说法不留");
  });
  const panels = readFileSync(new URL("../src/verticals/finance/shortline/FactsPanels.tsx", import.meta.url), "utf8");
  assert.match(panels, /caliber=\{"样本 = 昨日涨停池全部个股,收盘对收盘。\\n" \+[\s\S]{0,200}LIMIT_RULES_TEXT \+ "\\n" \+/, "亏钱效应的口径说明用的就是这段");
});
