# Web 页面卡片 → 接口 → 数据表映射

- 文档日期：2026-12-30
- 定位：本文件记录 **Web 页面上每块卡片调用哪个页面查询 / 端点、端点又对应 `astock.db` 哪张表**，供核对界面数据来源与口径用。
- 口径与表结构权威入口仍是 [`DATA_SOURCES.md`](DATA_SOURCES.md)；本文件只做“界面 → 接口 → 表”的映射，不重复维护逐表来源/缺口规则。两者冲突时以 `DATA_SOURCES.md` 与当前代码为准。
- 核对依据：`desktop/src/verticals/finance/` 页面与分页组件、`orchestrator/src/finance/page_queries.ts`、`orchestrator/src/finance/shortline/pages.ts`、`orchestrator/src/finance/history_policy.ts` / `history_endpoints.ts` / `shortline_history.ts` / `service.ts`，以及 2026-12-30 对真实库 `/mnt/storage/data/astock/astock.db` 的只读核对。

---

## 0. 调用链与判定规则

```
前端页面卡片
  → backend.page("<页面查询名>", …)            // desktop/src/verticals/finance/lib/backend.ts / shortline/api.ts
  → 页面查询声明 blocks[].endpoint            // orchestrator/src/finance/page_queries.ts / shortline/pages.ts
  → fetchEndpoint(端点 id)                    // orchestrator/src/service.ts
  → 先查快照缓存（内存 60s → .local/data.sqlite3 的 snapshots，按端点 cache_max_age_sec）
  → 命中即返回；未命中 / 显式刷新：
     已定稿且覆盖：读 astock.db 对应表（READ_ONLY）
     未定稿 / 未覆盖 / 当天盘中：走实时外部源，标 provisional，不写历史表
```

- **历史定稿判定**（`history_policy.ts`）：目标日 < 北京今天，或目标日 == 今天且北京时间 ≥ 15:05、是交易日、DB 当天已写入且端点所需表覆盖（含表级完成水位），才读 `astock.db`。
- **未定稿 / 未覆盖**：今日 15:05 前、今日 DB 未写入、未来日期、非交易日、三池 2024-01-02 前等，走实时源并标 `extra.provisional=true`，快照走 `live` 作用域（TTL 120 秒 / stale 上限 10 分钟），不冒充历史定稿。
- **覆盖内合法空集**（零跌停日、无龙虎榜日、空涨停/炸板池、全 ST 排除后为空）：返回 DB 定稿空结果，不回落实时、不填假 0。
- **`fresh` / 页面刷新**：只绕过快照缓存，不把已定稿日期切回实时。
- 端点名仍带 `em_*` 前缀的历史端点，历史展示主口径实际按 `DATA_SOURCES.md`：三池 = 通达信，龙虎榜 = 东财，日 K = 分段混合。

### 0.1 “无 DB 表”不等于每次请求都重新取数（快照缓存层）

下表中标“**无 DB 表**”的卡片，数据来自外部源，但**不是每次打开页面都发请求**。它们走 Core 的快照缓存层（`orchestrator/src/snapshot.ts`），与 `astock.db` 的“历史定稿权威库”是两套东西：

1. **内存 TTL**：同一会话内连续点击/切块不重复读盘（`MEM_TTL_MS = 60s`）。
2. **磁盘快照**：写入 `.local/data.sqlite3` 的 `snapshots` 表（跨进程重启存活），键为 `endpoint + symbol + args`，带 `fetched_at` 与来源作用域（历史作用域 / `live` 作用域）。
3. **显式刷新**：页面打开默认 `consistency = prefer_cache` —— 快照年龄在端点的 `cache_max_age_sec` 内直接命中、不联网；只有超过 TTL、用户点“刷新”（`refresh: true` / `mode: fresh`）或换日期参数时才真去取数。
4. **失败兜底**：重新取数失败/超时，若有可接受的旧快照则显式标 `stale=true` / `stale_reason` 返回（普通快照默认最长期限 6 小时，`SNAPSHOT_STALE_MAX_AGE_MS` 可覆盖）；**失败与空结果不写快照**。
5. **短缓存例外**：`partial` 快照与 `provisional`（未定稿实时回退）快照只允许 120 秒缓存、10 分钟 stale 兜底，即使端点 `cache_max_age_sec` 很大也不延长。
6. **历史日期快照**：快照键带明确过去日期（键尾 `@YYYY-MM-DD` 且早于今天）视为不可变历史数据，不受端点 TTL 限制；调用方显式 `max_age` 与端点 `0` 仍生效。
7. **前端存档**：每日复盘页另把最近一次成功的一屏写入浏览器 `localStorage`（`vr-daily-review-archive-v1`，`DailyReview.tsx`），切走栏目再回来先渲染上次成功结果，不留白；刷新或换日期才重新请求。
8. **实时页**：今日总览、盯盘等实时页面按各自节奏轮询（如盯盘 3s / 15s / 60s 调 `/view/shortline_watch`），这是实时语义，不走历史快照。

> 2026-12-30 实查 `.local/data.sqlite3` 的 `snapshots` 确有这些端点的缓存（如 `em_market_breadth`、`em_market_trend`、`em_market_margin`、`index_valuation`、`chinabond_yield_curve`、`ths_hot_reason`、`em_daily_dragon_tiger`、`em_zt_pool`、`em_yzt_pool`、`em_limit_up_sentiment`、`em_board_fund_flow`、`em_turnover_rank`、`sina_board_flow` 等），说明平时展示依赖的是本地快照，而非每次请求上游。

---

## 1. 今日总览（`today` 页，盘中）

| 页面卡片 | 查询块 | 端点 | 数据来源 / 表 |
|---|---|---|---|
| 大盘（A 股四大指数 + 美股 + 港股） | `indices` | `tx_quotes_batch` | 腾讯实时行情，**无 DB 表** |
| 今日情绪（涨停 / 炸板 / 跌停计数） | `sentiment` | `em_limit_up_sentiment` | 已定稿覆盖时：`daily` + `zt_pool` + `zb_pool` + `dt_pool`；盘中/未定稿：东财三池实时 |
| 成交额榜 | `turnover` | `em_turnover_rank`（失败回退 `sina_turnover_rank`） | 东财 / 新浪实时，**无 DB 表** |
| 人气榜 | `hot` | `em_hot_rank` | 东财实时，**无 DB 表** |
| 资金去了哪（行业资金流） | `board_flow` | `em_board_fund_flow`（失败回退 `sina_board_flow`） | 东财 / 新浪实时，**无 DB 表** |

---

## 2. 每日复盘（`review` 页）

> 本页 12 个块中，前 5 个有随历史定稿日读 `astock.db` 的路径；其余 7 个没有 `astock.db` 表，走**外部源 + 本地快照缓存**（见 §0.1），并非每次打开都发请求。下表“缓存 TTL”来自 `datasources/registry.json` 的 `cache_max_age_sec`；括号内为无历史表/尚未接运行时读取的说明。

| 页面卡片 | 查询块 | 端点 | 历史定稿读表 | 实时 / 未定稿 | 快照缓存 TTL |
|---|---|---|---|---|---:|
| 情绪（涨停 / 炸板 / 跌停计数） | `sentiment` | `em_limit_up_sentiment` | `daily` + `zt_pool` + `zb_pool` + `dt_pool` | 东财三池实时 | 900s |
| 涨停梯队 | `zt_pool` | `em_zt_pool` | `daily` + `zt_pool` | 东财涨停池实时 | 300s |
| 昨日涨停今日表现 | `yzt` | `em_yzt_pool` | `daily` + `zt_pool`（昨日涨停池 + 当日 `daily`） | 东财昨日涨停池实时 | 300s |
| 强势股原因 | `reason` | `ths_hot_reason` | **无 DB 表**（外部源 + 快照缓存） | 同花顺实时 / 历史 | 600s |
| 龙虎榜 | `dragon` | `em_daily_dragon_tiger` | `lhb_events`（只读此表；不读 `lhb_seats` / `lhb_institution`；金额库内为元，端点映射为万元） | 东财实时 | 900s |
| 涨跌分布 | `breadth` | `em_market_breadth` | **无 DB 表**（外部源 + 快照缓存；`market_breadth` 已建表并写入 12-24..12-30 派生行，但运行时仍不读取它） | 东财实时，只给当天 | 120s |
| 板块资金流（行业） | `board_flow` | `em_board_fund_flow` | **无 DB 表**（外部源 + 快照缓存） | 东财 / 新浪实时，只给当天 | 900s |
| 成交额榜 | `turnover` | `em_turnover_rank` | **无 DB 表**（外部源 + 快照缓存） | 东财 / 新浪实时，只给当天 | 300s |
| 主要指数中长线 | `trend` | `em_market_trend` | **无 DB 表**（外部源 + 快照缓存；`index_daily` 已建表并由每日维护写入，但运行时仍不读取它） | 腾讯指数 + 东财成交额实时；页面按业务日注入 `end` 截断 | 300s |
| 两融余额 | `margin` | `em_market_margin` | **无 DB 表**（外部源 + 快照缓存） | 外部实时，只按 `days` 取最新窗口 | 3600s |
| 沪深 300 估值 | `valuation` | `index_valuation` | **无 DB 表**（外部源 + 快照缓存） | 中证指数官网实时；无业务日截断 | 86400s |
| 国债收益率 | `bond` | `chinabond_yield_curve` | **无 DB 表**（外部源 + 快照缓存） | 中债外部实时；不按业务日截断 | 3600s |

> 说明：`breadth` / `board_flow` / `turnover` 三个源只给当天快照；盘中看上一交易日时，页面按 `realtime_matches_review_day` 标出与业务日不同天。`trend` / `margin` / `valuation` / `bond` 的历史区间/业务日截断能力有限，详见 `DATA_SOURCES.md` §4.2。
>
> 缓存命中/刷新行为：打开页面默认走快照（TTL 内不联网）；用户点刷新或单块重试才 `fresh` 取数；上游失败/超时允许用旧快照兜底并标 `stale`；失败与空结果不写快照。2026-12-30 实查 `.local/data.sqlite3` 的 `snapshots` 表已存有上述端点的缓存记录（如 `em_market_breadth`、`em_market_trend`、`em_market_margin`、`index_valuation`、`chinabond_yield_curve`、`ths_hot_reason`、`em_daily_dragon_tiger`、`em_zt_pool`、`em_yzt_pool`、`em_limit_up_sentiment`、`em_board_fund_flow`、`em_turnover_rank`、`sina_board_flow`）。

---

## 3. 情绪复盘（`shortline` 页，8 个分页）

页面路由：`/shortline`（`today`）及 `/shortline/<tab>`；分页 key：`today` / `review` / `weekreview` / `weekly` / `history` / `verify` / `samples` / `structure`。

### 3.1 今日情绪 `TodayTab`

| 页面卡片 | 查询块 / 端点 | 历史定稿读表 | 实时 / 未定稿 |
|---|---|---|---|
| 情绪四项（赚钱效应 / 晋级率 / 连板溢价 / 梯队断层） | `shortline` → `emotion` → `cn_shortline_emotion` | `daily` + `zt_pool`（昨日 + 当日）+ `stock_industry` + `trading_calendar` | 东财池 + 行情现算 |
| 连板天梯 | `shortline_ladder` → `ladder` → `cn_shortline_board_ladder` | `daily` + `zt_pool` + `zb_pool` + `dt_pool` + `stock_industry`（行业映射）+ `trading_calendar` | 东财三池实时 |
| 盘面事实（封板质量 / 亏钱效应 / 昨日强势股反馈 / 行业结构 / 关键事件 / 分制度生态） | `shortline_facts` → `facts` → `cn_shortline_facts` | `daily` + `zt_pool` + `zb_pool` + `dt_pool` + `stock_industry` + `trading_calendar` | 东财三池实时 |
| 题材事件树 | `shortline_themes` → `themes` → `cn_shortline_themes` | `daily` + `zt_pool` + `zb_pool` + `dt_pool` + `stock_industry`（涨停原因取 `zt_pool.涨停原因`）+ `trading_calendar` | 同花顺涨停揭秘 / 问财实时 |
| 情绪周期 | `shortline_cycle` → `cycle` → `cn_shortline_cycle` | 近 10 个交易日 `daily` + `zt_pool` + `zb_pool` + `trading_calendar` | 东财三池实时 |
| 涨停池（下方炸板池 / 跌停池；原首板名单） | `shortline_themes` → `firstboard` → `cn_shortline_firstboard` | `daily` + `zt_pool` + `zb_pool` + `dt_pool` + `stock_industry` + `trading_calendar`；缺失字段（流通市值/换手率/成交额等）展示层由 `ref_eastmoney_pool`（东财参考池，独立表）或 `daily` 量价推导补齐，不回写主表，逐字段 `field_sources` 标明来源 | 东财涨停 / 炸板 / 跌停池实时 |

加载顺序：页面先取 `shortline`（确定业务日 + 情绪四项），再并发取 `shortline_facts` / `shortline_themes` / `shortline_cycle` / `shortline_ladder`。

可选派生表：`app_daily_readings` / `app_settled_pool` 存在时优先读取，表不存在自动禁用并回退 `computeDuckDay` / settled 现算（2026-12-30 已迁移并写入 12-24..12-30；表内缺数时自动回退现算）。

### 3.2 其他分页（后端视图）

| 分页 | 前端使用的视图 | 后端内部取数 / 端点 | 数据来源 / 表 |
|---|---|---|---|
| AI 复盘 `review` | `shortline_review` | 当日短线数据包 + AI 生成；台账 `shortline_review`（每次一版） | 数据来自短线端点（历史日读 `daily` + 三池），报告原件与台账在 `.local`，不进 `astock.db` |
| AI 周报 `weekreview` | `shortline_weekly_review` | 周度数据包 + AI 生成；台账 `shortline_weekly_review` | 同上；周内日数据按历史定稿规则读 `daily` + 三池 |
| 近 5 天 `weekly` | `shortline_weekly` + 查询 `shortline_rotation` | 内部 `cn_shortline_daily`、`cn_shortline_structure`、`cn_shortline_theme_rotation`、`tx_kline` | 历史：`daily` + `zt_pool`（+ `zb_pool`）/ `stock_industry`；龙头后续 K 线走 `tx_kline` 实时 |
| 情绪历史 `history` | `shortline_history` | 内部 `cn_shortline_daily`、`tx_kline`（指数/大盘参照） | 历史：`daily` + `zt_pool` + `zb_pool`；实时：东财三池 |
| 明日验证 `verify` | `shortline_verify` | 内部 `cn_shortline_facts`、`fetch_trade_calendar`、`tx_kline` + 台账 | 已定稿日按 `daily` + 三池；人工登记与验证结果在台账，不进 `astock.db` |
| 涨停样本 `samples` | `shortline_samples` | 内部 `cn_shortline_settled` | 历史：`daily` + `zt_pool`（昨日涨停股当日表现）；实时：东财池 |
| 结构变化 `structure` | `shortline_structure` | 内部 `cn_shortline_structure` + 台账制度事件 | 历史：`daily` + `zt_pool` + `zb_pool` + `dt_pool`；实时：东财三池；制度事件来自台账 |

### 3.3 盯盘 / 竞价与盘中

| 页面 / 卡片 | 接口 | 数据来源 |
|---|---|---|
| 盯盘 · 实时动态（急拉 / 急跌 / 封板 / 开板、昨日梯队、500 亿大票、昨日成交额前十、持仓自选） | `/view/shortline_watch`（POST `action: poll`） | 腾讯实时行情；名单来自 `cn_shortline_ladder`、`cn_shortline_turnover_top`、`cn_shortline_bigcaps`；持仓自选来自本地台账。异动追加写入 `.local/data.sqlite3` 的 `watch_alerts`，**不写 `astock.db`** |
| 竞价与盘中路径（09:25 / 09:35 / 10:00 / 11:30 / 14:00 / 15:00 快照） | `/view/shortline_intraday`（GET 查询 / POST `action: capture`） | 腾讯实时行情 + `cn_shortline_live`（东财三池盘中情绪）+ `cn_shortline_ladder`（昨日梯队）；快照存 `.local/data.sqlite3` 的 `intraday_snapshots` / `intraday_status`，**历史日绝不重抓** |

### 3.4 个股复盘 / 分时联动（`/stock-review`、`/stock-linkage`）

页面路由：`/stock-review`（`?date=YYYY-MM-DD` 可选，支持任意历史交易日；默认由后端解析最近已收盘交易日）。复盘栏目下依次为 情绪复盘 / 个股复盘 / 分时联动 / 每日复盘；个股复盘四个池页签：涨停 / 炸板 / 跌停 / 全市场；全市场只列当日 `pct_chg > 5` 或 `pct_chg < -5`（严格，正好 ±5% 不纳入），并可分别筛选涨幅 >5% / 跌幅 < -5%；默认每页 50 只、服务端排序分页。**ST 默认剔除**（`GET /view/stock_review` 默认 `include_st=0`；传 `include_st=1` 才包含 ST 股，计数、筛选、分页与行同一口径；ST 判定优先 `daily.is_st`，缺失时依次用 `ref_eastmoney_pool.is_st`、`dt_pool.是否ST`、名称含 ST 或原因含「ST板块」兜底）。图表在分时 / 日K / 1分钟K / 5分钟K 四种模式下均支持滚轮缩放、拖拽平移、底部滑条与双击复位，指标设置可在前端本地计算并叠加均线 MA（5/10/20/60）、布林线 BOLL（默认 20,2）、成交量与副图 MACD / KDJ / RSI（参数可调，默认口径同 `calc/indicators.py`；指标计算不改变后端只读契约）。

| 页面卡片 / 功能 | 接口 | 数据来源 / 表 |
|---|---|---|
| 四池逐只明细表（涨停 / 炸板 / 跌停 / 全市场） | `GET /view/stock_review`（`stock_review.ts`） | 只读 `astock.db`：三池主表 `zt_pool` / `zb_pool` / `dt_pool`（日期 `YYYYMMDD`）+ `daily` 左连接（OHLC / 量额 / 换手 / 振幅 / 量比 / 竞价 / 名称 / ST / 涨跌停规则）+ `ref_eastmoney_pool` 同日期同代码同池补缺（流通市值 / 总市值 / 行业 / 换手 / 成交额 / 首尾封时间等，仅 2026-12-24..12-30 有数据）+ `stock_industry` 申万一级（新浪）补行业；`zb_pool` 昨日连板取前一交易日 `zt_pool.连续涨停天数 + 1`；流通市值缺失时按 `close × volume ÷ (turnover_rate/100)` 推导并标 `float_mv_source=derived_turnover`；竞价覆盖判断读 `auction` 最后一个 `open_auction_amount IS NOT NULL` 的日期（2026-12-31 回补后为 2026-12-28，仅 12-29/30 覆盖外） |
| 个股图表：分时 / 日K / 1分钟K / 5分钟K | `GET /view/stock_review_chart`（`stock_review_chart.ts`） | 日K：`daily` 截至 date 最近 120 个交易日（不复权）；分钟：日期 ≤ 本地分钟库最大日期（2026-12-28，含 `part-cryushio-*.parquet` 回补片段）优先读外置 Parquet `minute/min1` / `min5`（`read_parquet`），2026-12-29/30 或本地无行时按需调取数端点 `ths_kline`（`period=m1/m5`，session `stock-review`，m1 约近 2 个月、m5 约近 10 个月），解析 `raw/extracted_ths_*.json` 并缓存到 `.local/stock-review/minute/<date>/<code>_<mode>.json`；分时 1m 缺失时用 5m 近似并记 `resolution=m5`；竞价金额优先读 `daily` 同源字段（`auction.source=daily`），`daily` 缺失且分钟含 09:30 / 15:00 柱时才反推（`auction.source=minute_bars`） |
| 分时联动 · AI 分析（独立页 `/stock-linkage`，仅涨停 / 炸板 / 跌停池） | `GET/POST /view/stock_review_linkage`（`stock_review_linkage.ts`） | 池内全部个股 1 分钟线（2026-12-28 前优先本地 `minute/min1`，12-29/30 或本地无行按需 `ths_kline` m1 + 本地缓存）；程序先算两两 Pearson 相关、5 分钟聚合领先滞后、全池 / 行业题材分组同步异动、负相关对反向异动（跷跷板），再交 AI 分 `sync` / `seesaw` / `summary` 三段解读；数字与证据编号由程序核对；结果存台账 `stock_review_linkage`（`.local`，不进 `astock.db`），每次一版不覆盖 |

> 回补后缺口：`auction` / `daily` 竞价金额与本地分钟 Parquet 均已覆盖到 2026-12-28；仅 2026-12-29/30 缺失（单股图表可按需同花顺 m1），停牌/无成交行保持 null。2026-12-31 回补来源与口径（`lixg94/tdx-auction`、`CryUshio/ashare-market-base`、科创板量额 ÷100 修正、Level-2/腾讯区间差异）详见 [`DATA_SOURCES.md`](DATA_SOURCES.md) §6.4。

---

## 4. 其他页面（不读 `astock.db`，同样走快照缓存）

> 本节页面都不读 `astock.db`，但同样走 §0.1 的本地快照缓存（`.local/data.sqlite3` 的 `snapshots` 表），不是每次打开都发外部请求。新闻快讯 `/view/news_flash` 落本地独立库（独立于 `astock.db`）；盯盘/盘中快照落 `.local/data.sqlite3` 的 `watch_alerts` / `intraday_snapshots`。

| 页面 | 卡片 | 端点 / 接口 | 来源 |
|---|---|---|---|
| 产业信号 `signals` | GPU 租金 / 台系月营收 / DRAM 现货 / 大宗原材料 / 招聘信号 | `gpu_rent_thermometer`、`tw_monthly_revenue`、`dram_spot_thermo`、`cn_commodity_futures`、`hiring_anchor_signal` | 外部源 / 本地缓存，**无 `astock.db` 表** |
| 资讯雷达 `radar` | 海外头条 / 策展信源 / 全市场快讯 | `techmeme_headlines`、`rss_news`、`cls_telegraph` | 外部源，**无 `astock.db` 表** |
| 新闻快讯 | 7x24 快讯列表 | `/view/news_flash`（`finance/news_flash.ts`） | 东财 7x24 快讯落本地库（独立于 `astock.db`） |
| 产业研究 `sectors` | 行业涨跌排名 / 行业资金流 | `em_industry_comparison`、`em_board_fund_flow`（回退 `sina_board_flow`） | 东财 / 新浪实时，**无 `astock.db` 表** |
| 交易日志入场环境 | 入场日环境指标 | 内部 `journal/environment.ts` | 已定稿且覆盖的入场日读 `daily` + `zt_pool` + `zb_pool`；否则实时 |
| 复盘分层 `review_tiers` | 梯队 / 题材 | 内部 `review_tiers.ts` | 历史：`zt_pool` + `stock_industry`（按 `valid_from` / `valid_to`：同花顺 > 申万一级 > 证监会月度）；题材 `ths_hot_reason` 仍走外部同花顺；实时日行业来自东财涨停池 `hybk` |

---

## 5. 反向映射：`astock.db` 每张表被谁读

| 表 | 运行时读取方 |
|---|---|
| `daily` | 所有 `cn_shortline_*`、`em_zt_pool` / `em_zb_pool` / `em_dt_pool` / `em_yzt_pool` / `em_limit_up_sentiment`、`em_daily_dragon_tiger` 辅助、`journal/environment`、`review_tiers`、`stock_review` / `stock_review_chart` / `stock_review_linkage` |
| `zt_pool` / `zb_pool` / `dt_pool` | 三池端点、情绪端点、`cn_shortline_*`（情绪 / 事实 / 题材 / 首板 / 天梯 / 周期 / 轮动 / 结构）、`review_tiers`、`stock_review` / `stock_review_linkage` |
| `lhb_events` | `em_daily_dragon_tiger`（历史定稿日） |
| `trading_calendar` | 所有历史定稿判定（`history_policy.ts` 的交易日与覆盖判定） |
| `stock_industry` | 历史行业映射（`loadIndustryMap`；短线端点、`review_tiers`、`app_settled_pool` 预计算）；`stock_review` 申万一级（新浪）补行业 |
| `lhb_seats` / `lhb_institution` | 当前**无**运行时读取端点（仅库内 / 测试 / 元数据） |
| `auction` | `stock_review` 读取 `open_auction_amount IS NOT NULL` 的最大日期用于竞价覆盖判断（表格竞价金额本身取 `daily` 同源字段）；2026-12-31 回补后覆盖至 2026-12-28（12-29/30 为 NULL） |
| `ref_eastmoney_pool` | `stock_review` 按日期 + 池类型 + 代码补齐三池缺失字段（流通市值 / 总市值 / 行业 / 换手 / 成交额 / 首次最后封板时间 / 开板次数 / 连板数 / 原因）；参考层仍不参与主口径统计、不回写主表 |
| `boards` / `board_members` / `stock_basic_attr` | 当前**无**历史端点读取（当前快照，审计 / 元数据用途） |
| `change_log` / `data_notes` / `dataset_catalog` / `build_info` / `field_provenance` | 审计与元数据；其中 `dataset_catalog.date_max` 与 `build_info` 表级水位键参与历史覆盖判定 |
| 外置分钟 Parquet `min1` / `min5` | `stock_review_chart`（分时 / 1 分钟K / 5 分钟K）与 `stock_review_linkage`（分时联动批量读 1 分钟线）按需 `read_parquet` 读取；2026-12-31 回补后覆盖 2020-01-02..2026-12-28（含 `part-cryushio-*.parquet`，仅剩 2026-12-29/30） |

---

## 6. 新迁移的 7 张表与页面关系

`scripts/astock/astock_schema.ts` / `schema_migrate.ts` 定义的 7 张表已于 2026-12-30 随每日维护迁移进入真实库（26 张表），但运行时读取代码未变：

| 表 | 运行时读取 / 页面关系 |
|---|---|
| `app_daily_readings` / `app_settled_pool` | 已有运行时读取逻辑与回退现算（`computeDuckDay` / settled 现算）；真实库已写入 12-24..12-30，表内缺数时自动回退现算 |
| `market_breadth` | 真实库已写入 12-24..12-30 派生行；仍无运行时读取代码，每日复盘 `breadth` 继续走 `em_market_breadth` 实时源 |
| `index_daily` | 真实库已由每日维护写入 12-24..12-30（10 只指数/日）；仍无运行时读取代码，每日复盘 `trend` 继续走 `em_market_trend` 实时源 |
| `fund_daily` | 未配置基金代码清单，阶段跳过，当前 0 行；仅 `history_store.readBackfillKline` 会尝试发现本表，当前仅测试调用 |
| `ref_eastmoney_pool` / `ref_eastmoney_daily` | 参考 / 审计层，不参与主口径统计与回写；`ref_eastmoney_pool` 已写入 12-24..12-30，`ref_eastmoney_daily` 因端点未登记仍为 0 行；`stock_review` 仅在展示层按日期 + 池 + 代码读取 `ref_eastmoney_pool` 补齐三池缺失字段（不参与完成水位） |

---

## 7. 维护约定

- 新增页面查询块或改端点时，同步更新本文件对应的“页面卡片 → 查询块 / 端点 → 表”行；端点口径/来源变化同时更新 [`DATA_SOURCES.md`](DATA_SOURCES.md)。
- 页面查询声明在前端只认查询名（`backend.page("<query>")`），端点 id 只在 `orchestrator/src/finance/page_queries.ts` / `shortline/pages.ts` 维护；核对映射以这两处声明与 `history_endpoints.ts` / `shortline_history.ts` 的取表逻辑为准。
