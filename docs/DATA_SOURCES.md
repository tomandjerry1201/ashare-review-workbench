# A 股历史数据源与口径权威手册（DATA_SOURCES）

- 文档日期：2026-12-30
- 核对基准：2026-12-30 对本机只读查询 `/mnt/storage/data/astock/astock.db`（DuckDB 2.0.1）与 `/mnt/storage/data/astock/minute/`；行数、日期范围均以实际库为准。**2026-12-30 晚已完成首次真实维护：真实库为 26 张表（19 原有 + 7 新表）、主表最新数据 2026-12-30（12-29/12-30 已入库）**；`index_daily`（50 行）/ `market_breadth`（10 行）/ `app_daily_readings`（5 行）/ `app_settled_pool`（222 行）/ `ref_eastmoney_pool`（485 行）已写入，`fund_daily`（0 行，未配置基金代码）、`ref_eastmoney_daily`（0 行，端点未登记）已建表；每日维护 runner 已对真实库执行并原子切换（记录见 §5.6）；**timer 已按实测发布时间调整为 19:00（core）与 17:20/18:35（lhb），并于 2026-12-30 安装/启用（下次触发 2026-12-31）**。读取路径与口径按当前最终代码（`history_policy.ts` / `history_coverage.ts` / `history_endpoints.ts` / `shortline_history.ts` / `service.ts` / `snapshot.ts`、`scripts/astock/*`）核对。
- 唯一历史行情库：`/mnt/storage/data/astock/astock.db`
- 外置分钟数据：`/mnt/storage/data/astock/minute/`
- 相关仓库：`/mnt/storage/projects/ashare-review-workbench`
- 定位：本文件是数据源、表口径、读取路径、每日维护计划与已知缺口的**第一入口**。旧 `docs/fork/` 方案与验收记录保留为历史决策/实施记录；两者冲突时以本文件（并结合库内 `dataset_catalog` / `field_provenance` / `data_notes` / `build_info` / `change_log`）为准。

---

## 0. 文档目的、适用范围与状态图例

### 0.1 目的

把分散在 `docs/fork/` 旧方案、`/mnt/storage/data/astock/README.md`、脚本和数据库元数据表中的历史数据源信息收口成一张**可检索、可核对、可维护**的权威清单，回答四个问题：

1. 某张表/某个数据集当前实际是什么来源、覆盖到什么日期、多少行？
2. 哪个来源是默认展示/统计主口径，哪个只是并行参考/校验？
3. 当前 Web/API 哪些路径读本地 DuckDB，哪些仍走实时外部源或本机快照？
4. 还缺什么、准备怎么维护、下一步计划是什么？

### 0.2 适用范围

- 覆盖 `astock.db` 当前 26 张表（19 张原有表 + 5 张新业务表 + 2 张 `ref_eastmoney_*` 参考/审计表，2026-12-30 已迁移）与外置分钟 Parquet。
- 覆盖短线复盘、交易日志入场环境、每日复盘、研究取数中使用的历史行情数据源与口径。
- **不覆盖**个人台账、持仓、交易流水、设置、对话、研究 run、报告原件等：它们按既有设计留在 `.local`，不并入 `astock.db`，也不进入本文的数据口径矩阵。
- 不覆盖实时盘中的逐笔行情与未收盘数据：盘中数据只能作为 provisional，不能替代历史定稿。

### 0.3 状态图例

| 状态 | 含义 |
|---|---|
| **当前已实现** | 已存在于真实 `astock.db`（或外置 Parquet），当前代码/脚本可读或已接入运行时；仍需按备注看待缺口。 |
| **脚本已就绪（真实库待迁移/未写入）** | schema、迁移脚本或维护/定时脚本已实现并离线测试通过，但真实 `astock.db` 尚未迁移/尚未写入，或定时器尚未安装/启用；文档按脚本行为描述，但状态不得写成已上线/已启用/已完成。（2026-12-30 晚 7 张新表已迁移，timer 已安装/启用。） |
| **历史决策记录** | 2026-12-24 至 2026-12-29 的方案、任务书与验收记录，用于追溯来源与决策；不代表当前库的全部状态。 |
| **计划待实现** | 方案已确定但尚无对应实现或尚未接入；不得写成已完成。 |
| **已知缺口** | 真实库或代码路径中已核实的缺失、空值、来源未落地或口径限制；必须保留 NULL/partial/说明，不得填 0 或编造。 |

---

## 1. 先记结论（口径速查）

1. **不是全库统一通达信。** “通达信主口径”只适用于**涨停/炸板/跌停三池**及由此计算的盘后短线读数；不同表有各自的主口径（见 §2 矩阵）。
2. **历史定稿日期优先读 `astock.db` 对应主口径。** 已定稿日期（`date < 北京今天`，或 `date == 今天` 且北京时间 ≥ 15:05、是交易日、DB 当天已写入且所需表覆盖/有表级完成水位）优先读 DB；`fresh`/页面刷新只绕过快照缓存，不再把已定稿日期切回实时。三池主口径是通达信；龙虎榜主口径是东财；日 K 历史是分段混合来源；`index_daily` / `market_breadth` / `app_*` 已于 2026-12-30 迁移并写入 12-24..12-30（`fund_daily` 0 行），但运行时读取仍未接入（见 §2、§4）。
3. **盘中与未覆盖日期走实时 provisional。** 今日 15:05 前、今天 DB 未写入、未来日期、未覆盖日期（如三池 2024-01-02 前）走实时源并标 `extra.provisional=true`；实时回退不写 `duckdb-v2` 历史作用域快照，改写 `live` 作用域 provisional 快照（TTL 120 秒、stale 上限 10 分钟，即使端点 `cache_max_age_sec=86400` 也不能长期缓存/长期兜底）。覆盖内合法空集（零跌停日、无龙虎榜日、空涨停/炸板池、全 ST 排除后为空）返回 DB 定稿空结果（0/空分组 + 缺口/说明），不再回退实时。
4. **Web 快照不是历史权威库。** 现有 `orchestrator/src/snapshot.ts` 将页面快照写入 `.local/data.sqlite3` 的 `snapshots` 表（旧版本曾用 `.local/snapshots/` 目录）。快照分 `duckdb-v2` 历史作用域与 `live`/`realtime` 实时作用域；`provisional` 快照带 `provisional=true`，只允许短缓存/短 stale（120 秒 / 10 分钟），两者均不能替代 `astock.db`。
5. **并行参考源只在展示层补齐、不回写主表。** `ref_eastmoney_pool` / `ref_eastmoney_daily` 已于 2026-12-30 迁移建表（`ref_eastmoney_pool` 已写入 12-24..12-30 共 485 行）；`daily_update.ts` 的 `ref` 阶段按独立来源表采集东财三池写入 `ref_eastmoney_pool`（记录 `source_id`、`endpoint`、`fetched_at`、`batch_id`、`raw_ref`、`raw_json`、`missing_reason`），`ref_eastmoney_daily` 因东财个股日K参考端点未登记留缺口。主表统计仍用通达信三池；**Web「涨停池 / 炸板池 / 跌停池」展示**时，通达信表缺失的字段（如 `zt_pool` 没有的流通市值、换手率、总成交额、行业等）才在展示层用 `ref_eastmoney_pool` 补齐，参考池缺失时用 `daily` 量价/换手率推导（流通市值 = 收盘 × 成交量 ÷ 换手率），并逐字段标明来源（`field_sources`）；补齐值不写回 `zt_pool`/`zb_pool`/`dt_pool`，纠错仍必须写 `change_log`，不静默覆盖。
6. **2026-12-30 晚已完成首次真实维护：真实库为 26 张表（19 原有 + 7 新表），`daily`/`auction`/三池/龙虎榜最新 2026-12-30；2026-12-31 凌晨用新外部数据集完成竞价与分钟回补（见 §6.4），2027-01-01 又由 `minute` 阶段回补 2026-12-29..31（竞价与分钟线覆盖至 2026-12-31，残留 ST 股 12-29 78 只 / 12-30 77 只 / 12-31 8 只开盘竞价缺）；`stock_industry` 在 2026-09-25..2026-12-23 仍无有效期覆盖行。** 每日维护管道（`scripts/astock/daily_update.ts` + runner + `deploy/ashare-review-workbench-daily-*.{service,timer}` 模板）已实现并离线测试通过；本次通过 runner 在 staging 上执行并切换（见 §5.6），**timer 已于 2026-12-30 安装/启用（下次 2026-12-31 触发）**；当前 `orchestrator` 调度仍只写本机快照。每日维护通过 `markTableComplete` 为每张池表/LHB 表（含零行日期）写入表级完成水位（`dataset_catalog.date_max` 与 `build_info` 的 `<table>_date_max` / `complete_until_<table>`），否则表尾/当日零跌停日等零行日期不会进入 DB 定稿，只会安全地保持实时 provisional（见 §3.1、§5）。

---

## 2. 逐表权威矩阵（2026-12-30 只读核对；晚间维护后为 26 表、数据最新 2026-12-30）

> 说明：行数与日期范围来自实际只读查询；2026-12-30 晚维护后真实库为 26 张表、主表最新 2026-12-30（12-29/12-30 已入库）。`dataset_catalog` 已由维护刷新 19 张主表与新表行数/范围；个别旧说明文字仍可能滞后（见 §6、§8），核对时以实际 `count(*)` 与 `min/max` 为准。
> 5 张新业务表（`index_daily` / `fund_daily` / `market_breadth` / `app_daily_readings` / `app_settled_pool`）与 2 张参考表（`ref_eastmoney_pool` / `ref_eastmoney_daily`）已于 2026-12-30 随每日维护迁移（26 张表）；其中 `index_daily`/`market_breadth`/`app_*`/`ref_eastmoney_pool` 已写入 12-24..12-30，`fund_daily`/`ref_eastmoney_daily` 仍为 0 行。
> “后续每日增量（主 → 备）”列写已实现行为（`daily_update.ts` 阶段）；“频率 / 建议时间”列中 16:00/17:05/17:20 为方案 §11.3 建议，已实现的 systemd timer 模板为交易日 19:00（core，不含 lhb；按 2026-12-30 实测发布时间：baostock 当日全市场日 K 约 17:30 后可用、中证官方北证 50 日线 17:33 仍不可用/18:33 已可用，故从原 16:05 后移）与 17:20/18:35（lhb），**已于 2026-12-30 安装/启用**（见 §5）。

| 表 / 数据集 | 用途 / 粒度 | 当前实际来源（历史回填） | 后续每日增量（主 → 备） | 默认展示主口径 | 并行参考 / 校验 | 频率 / 建议时间 | 入库状态（行数 / 范围） | ST / 北交所口径 | 缺口与备注 |
|---|---|---|---|---|---|---|---|---|---|
| `daily` | 沪深 A 股全市场日 K 宽表（58 列；OHLC、前收、量额、涨跌停、换手/估值、竞价列、复权因子、溯源）；股票×交易日 | 2020-01-02..2026-09-24：`noblechang_free_data_v0`（7,790,284 行）；2026-09-28..2026-12-24：`tdx_hsjday`（307,784 行）+ `baostock` 尾部补全；2026-12-25/12-28：`baostock`（10,450 行）；`baostock` 合计 10,883 行 / 61 个交易日 | `daily_update.ts` `daily` 阶段：`baostock` 直接源函数（`query_all_stock`/`query_stock_basic`/不复权日 K `query_history_k_data_plus`）为主；**新浪日 K 备源端点未登记**（`needs_registration` 的 `sina_daily_kline_endpoint`），当前无自动备源；ST/停牌/换手/估值/复权因子按 `baostock` + 既有口径；不默认用 `tdx_daily_package` 作日 K 主源；东财日 K 仅参考/校验（`ref_eastmoney_daily` 端点未登记） | 不复权原始价；前/后复权由 `raw × adj_factor / 最新 adj_factor` 派生；派生统计默认按 `daily.is_st` 排除 ST | 东财日 K、通达信盘后包用于交叉校验/纠错；不进默认展示 | 每交易日建议 16:00 | **当前已实现**：8,119,401 行；5,458 个代码；2020-01-02..2026-12-30（1,696 个交易日） | 含 ST、停牌行（停牌 `is_suspended=1`，量额 NULL）；仅沪深主板/创业板/科创板，不含北交所、ETF/LOF、指数 | 估值字段仅 2026-09-28..2026-12-30 有值（`pe_ttm`/`pb` 有值行约 329k）；`total_shares/float_shares/total_mv/float_mv/pe_static` 全 NULL；`name` 为当前名称快照，历史 ST 看 `is_st`/`limit_rule`；19 只股票历史 `adj_factor` 差异见 §6；2026-12-29/12-30 已入库（baostock，各 5,225 行）；竞价列随 `auction` 回补同步更新（§6.4） |
| `auction` | 集合竞价表：开/收盘竞价价、量、额、量比/额比、`flags`；与 `daily` 同一股票×交易日网格 | 2020-01-02..2026-08-06：`hf_neigezhu_1m`（由 1 分钟 09:30/15:00 根拆分）；**2026-12-31 回补（§6.4）**：2024-01-02..2026-12-10 开盘竞价改用 `lixg94/tdx-auction`（09:25 快照）覆盖纠正（`source_id=tdx_auction` / `tdx_auction+hf_neigezhu_1m`；2026-08-07..12-10 收盘由 CryUshio 补齐后为 `tdx_auction+cryushio_ashare_market_base`）；2026-08-07..2026-12-28 收盘竞价来自 `CryUshio/ashare-market-base` 1 分钟 15:00 柱；2026-12-11..2026-12-28 开盘竞价来自其 09:30 柱（腾讯区间，科创板 2026-11-04..12-27 量/额 ÷100 修正，`source_id=cryushio_ashare_market_base`）；2026-12-29..31 由 `minute` 阶段（§6.4.3）用同花顺 m1 回填（12-29 5,138 行 / 12-30 5,140 行 / 12-31 5,219 行有值，含 12-31 的 77 只 ST 用腾讯 m1 近似 `tx_kline_approx` 补） | `daily_update.ts` `auction` 阶段：无可靠实时竞价源，按 `daily` 目标日网格建行（`source_id=daily_grid`），竞价字段 NULL + `flags=source_gap`（停牌 `suspended;source_gap`）+ `missing_reason`，不填 0；永不覆盖已有有效竞价；东财/新浪实时 09:25 竞价仅盘中参考，不默认入历史主表；后续由同顺序的 `minute` 阶段用 m1 的 09:30/15:00 柱回填（只填空，不覆盖有效值）；回补工具 `scripts/astock/backfill_auction_minute.ts`（一次性，可重复运行） | 不复权；竞价缺失保留 NULL，不填 0；开盘=09:25 集合竞价快照/09:30 柱；收盘=15:00 柱 | 东财/新浪实时 09:25 竞价仅盘中参考 | 每交易日（核心 timer 19:00 的 `auction` + `minute` 阶段） | **当前已实现（2027-01-01 已回补 12-29..31）**：8,119,401+ 行；2020-01-02..2026-12-31；开盘竞价覆盖 2024-01-02..2026-12-31（历史停牌/无成交保持 NULL），收盘竞价覆盖至 2026-12-31（2020-2021 15:00 混合柱按原规则留 NULL） | 与 `daily` 同一网格；停牌行 `suspended` 标记；不含北交所；12-31 的 ST 近似行 `source_id=tx_kline_approx` | **剩余缺口：12-29 剩 78 只、12-30 剩 77 只、12-31 剩 8 只 ST 股竞价为空**（同花顺 m1 不覆盖 ST/风险警示股；腾讯 m1 仅约 1.3 天深度，历史日补不到；12-31 的 8 只为该 8 只 ST 腾讯无 09:30 开盘柱，收盘竞价已用腾讯近似补）；历史停牌/无成交/`no_1500_bar` 等个别行保持 NULL 不填 0；2024-01-02..2026-12-10 有 184,380 行旧开盘值与 tdx-auction 不一致（旧 09:30 柱混入连续竞价），已按 tdx-auction 覆盖并在 `data_notes`/报告记录；详见 §6.4 |
| `boards` | 板块快照（新浪 454 + 同花顺 90）；当前快照 | `sina_board`（454，`as_of` 2026-12-24）；`ths_board`（90，2026-12-25）；`snapshot_only=1` | 沿用新浪板块/同花顺行业当前快照刷新；未纳入每日自动维护 | 当前快照；不得用当前快照冒充历史某日快照 | 无 | 当前快照 / 按需；建议后续纳入盘后刷新 | **当前已实现（快照）**：544 行；`as_of` 2026-12-24/25 | A 股板块（以沪深为主）；无历史归属回填 | 无历史快照；同花顺板块详情见 `board_members` 截断；见 §6 |
| `board_members` | 板块成分股；当前快照 | `sina_board`（29,536 行，`as_of` 2026-12-24）；`ths_board`（4,674 行，`as_of` 2026-12-25）；`snapshot_only=1` | 沿用原来源刷新；未纳入每日自动维护 | 当前快照 | 无 | 当前快照 / 按需 | **当前已实现（快照）**：34,210 行；`as_of` 2026-12-24/25 | A 股成分；无历史归属回填 | 同花顺成员 >5 页的 16 个板块截断在 100 只（`truncated=1`）；无历史成员 |
| `stock_industry` | 股票行业归属；证监会月频分段 + 当前快照（含申万一级/二级、新浪/同花顺） | 证监会（月度快照）`noblechang_free_data_v0`：6,570 行，`valid_from` 2020-01-23..2026-09-24；当前快照：申万一级 5,584、申万二级 5,489、新浪行业 2,743（`as_of` 2026-12-24）、同花顺行业 4,674（`as_of` 2026-12-25）；`snapshot_only=1`（快照部分） | 当前快照沿用新浪/同花顺；历史月度沿用证监会月频；未纳入每日自动维护 | 历史按月频；当前按快照；运行时行业映射优先同花顺，其次申万一级，再次证监会月度 | 无 | 月度/当前快照 | **当前已实现（历史只到月频）**：25,060 行 | 行业归属覆盖沪深 A 股；不改变股票本身的 ST/北交所范围 | 历史为月粒度，无逐日历史归属；2010-2019 历史不在本库；当前快照不能冒充任意历史日；**2026-09-25..2026-12-23 无 `valid_from/valid_to` 有效期覆盖行**（证监会月度止于 2026-09-24，当前快照 `valid_from` 为 2026-12-24/25 且 `valid_to` 为 NULL，只覆盖 12-24 起），这些历史日行业映射缺失/未分类 |
| `stock_basic_attr` | 股票基础属性：名称、市场、上市/退市日、省份；当前快照 | `sina_board_region` + `noblechang_free_data_v0`（5,210 行）；`eastmoney_f10_orginfo` + `noblechang_free_data_v0`（349 行，补省份）；`snapshot_only=1`；`as_of` 2026-12-25 | 计划 `baostock`（`bs_stock_basic` 等）为主，ST 名单兼用东财备源；当前快照刷新未纳入每日调度 | 当前快照 | 无 | 当前快照 / 按需 | **当前已实现（快照）**：5,559 行 | 沪深 A 股；不含北交所 | `city` 全 NULL；7 只境外注册/CDR 无境内省份；无历史属性回填 |
| `lhb_events` | 龙虎榜每日明细（上榜原因、收盘/涨跌幅/换手/成交额/流通市值、买卖净额、席位家数、上榜后 1/2/5/10 日涨跌幅）；事件粒度 | `eastmoney_lhb_events` 全量；2020-01-02..2026-12-28；2026-12-25/28 已东财补录；剔除 B 股/可转债 | `daily_update.ts` `lhb` 阶段：东财 4 个报告（经现有 `sources.eastmoney` 函数，registry 未登记独立端点）；今日 17:05 前/17:05–18:30 空结果 `not_ready`，日终 18:30 后或历史日空结果确认零行并写表级水位；独立 timer 17:20/18:35（已启用） | 东财；金额单位为元（项目端点映射为万元时 ÷10000）；`trade_date` 为 `YYYY-MM-DD` 字符串 | `sina_lhb` 仅 15 个抽样日交叉校验，不入库 | 每交易日 17:05（建议 17:20 补抓） | **当前已实现**：125,387 行；2020-01-02..2026-12-30 | 含北交所；不按 ST 过滤；B 股/可转债已剔除 | `d1_chg/d2_chg/d5_chg/d10_chg` 为东财自带复权口径的“上榜后 N 日涨跌幅”，与其他不复权价格字段口径不同；缺值按源 NULL 并带 `missing_reason`；运行时的历史 `em_daily_dragon_tiger` 只读本表；龙虎榜页面视图（`orchestrator/src/finance/lhb/`）读取 `lhb_events` / `lhb_seats` / `lhb_institution`，席位风格另只读 `daily` / `trading_calendar` |
| `lhb_seats` | 龙虎榜买卖席位明细（方向、排名、席位名、类型、金额/净额/占比）；席位粒度 | `eastmoney_lhb_seats` 全量；2020-01-02..2026-12-28；12-25/28 已补录 | `eastmoney_lhb_seats` 为主；同上 `daily_update.ts` `lhb` 阶段 | 东财；金额单位元；`side` 为 `BUY/SELL` | `sina_lhb` 抽样校验，不入库 | 每交易日（lhb timer 17:20/18:35 已启用） | **当前已实现**：1,249,877 行；2020-01-02..2026-12-30 | 含北交所；不按 ST 过滤 | 与旧 v2 包 `lhb_seat` 行数有差异，以本表为准；金额单位换算由 mapper 处理；运行时龙虎榜页面视图（`orchestrator/src/finance/lhb/`）只读本表（席位列表/详情/交易明细/联动/对比/关注席位） |
| `lhb_institution` | 龙虎榜机构专用席统计（机构买/卖家数、金额、净额）；股票×交易日 | `eastmoney_lhb_institution` 全量；2020-01-02..2026-12-28；12-25/28 已补录 | `eastmoney_lhb_institution` 为主；同上 `daily_update.ts` `lhb` 阶段 | 东财；金额单位元 | `sina_lhb` 抽样校验，不入库 | 每交易日（lhb timer 17:20/18:35 已启用） | **当前已实现**：62,247 行；2020-01-02..2026-12-30 | 含北交所；不按 ST 过滤 | 无机构席位时表内无行；`missing_reason` 记录源端空值；运行时龙虎榜页面视图（`orchestrator/src/finance/lhb/`）只读本表（优先匹配主事件 reason_raw，否则取 abs(inst_net_amount) 最大行） |
| `lhb_reason_dim` | 龙虎榜上榜原因维度（原始原因、归一化原因、出现次数、首末日期）；维度表 | 由 `lhb_events` 派生（`eastmoney_lhb_events;derived`） | 随龙虎榜增量重建 | 派生维度 | 无 | 随 `lhb` 阶段重建（lhb timer 17:20/18:35 已启用） | **当前已实现**：501 行；无日期范围 | 不适用 | 由事件表派生，事件表更新后应同步重建 |
| `zt_pool` | 涨停池（通达信口径，沪深主板/创业板/科创板）；股票×交易日；22 列原始字段（中文列名） | `tdx_wenda_mcp`：2024-01-02..2024-12-31 直采，2026-12-25 与 2026-12-28 直采；`tdx_package_20261224`：2025-01-02..2026-12-24（原标注通达信，已与问小达逐字段核对）；`latest price/close/pct_chg` 等价格列按 `daily` 回填（2026-12-25 东财/腾讯兜底，2026-12-28 `baostock` daily） | 通达信 MCP `tdx_wenda_quotes`（`tdx_screener` 适配、自动翻页）；东财三池并行采集作参考/审计（入 `ref_eastmoney_pool`：2026-12-30 已迁移并写入；`ref` 阶段已实现） | **通达信**；盘后与历史统计默认用通达信，不用东财实时池替代 | 东财涨停池：仅参考/校验；**Web 三池展示缺失字段（流通市值/换手率/总成交额/行业）在展示层补齐用，不回写本表**；`change_log` 记录价格纠正 | 每交易日建议 16:00（盘后） | **当前已实现**：49,968 行；726 个交易日；2024-01-02..2026-12-30；`date` 为 `YYYYMMDD` | 表内保留 ST/风险警示股；默认展示/统计按 `daily.is_st` 排除 ST，用户主动筛选时可展示；北交所（920xxx 等）已剔除并逐行记 `change_log` | 无“流通市值/换手率/行业”列（Web 展示层由 `ref_eastmoney_pool` 或 `daily` 量价推导补齐并标来源）；`板型` 2025 年 2,525 行、2026 年 6,986 行为 NULL/空；`data_notes` id 1 仍写截至 2026-12-25，已滞后；2026-12-28 53 行 |
| `zb_pool` | 炸板池（通达信口径，不含北交所）；股票×交易日；17 列原始字段 | `tdx_wenda_mcp`：2024 直采、2026-12-25、2026-12-28；`tdx_package_20261224`：2025-01-02..2026-12-24；价格列按 `daily` 校验/纠正 | 通达信 MCP `tdx_wenda_quotes` 为主；东财炸板池并行参考（入 `ref_eastmoney_pool`：2026-12-30 已迁移并写入） | **通达信** | 东财炸板池参考/校验，不默认展示；`change_log` 记录价格修正 | 每交易日建议 16:00 | **当前已实现**：28,411 行；726 个交易日；2024-01-02..2026-12-30 | 表内保留 ST；默认统计按 `daily.is_st` 排除 ST；北交所已剔除（257 行，记 `change_log`） | 20240613 `600647` 停牌异常行（名称空、涨跌幅 NULL，价格按日线 close 填）；2026-12-28 22 行 |
| `dt_pool` | 跌停池（通达信口径，含 ST，不含北交所）；股票×交易日；23 列原始字段 | `tdx_wenda_mcp`：2024-01-02..2026-12-28 直采；价格列按 `daily` 回填（2026-12-25 部分用 `eastmoney_kline`/`tencent_kline` 兜底）；12-25/28 已补录 | 通达信 MCP `tdx_wenda_quotes` 为主；东财跌停池并行参考（入 `ref_eastmoney_pool`：2026-12-30 已迁移并写入） | **通达信** | 东财跌停池参考/校验，不默认展示 | 每交易日建议 16:00 | **当前已实现（有缺口）**：19,645 行；699 个有行交易日 + 27 个零跌停日无行（2024-01-02..2026-12-30 共 726 个交易日） | 表内含 ST（`是否ST` 字段）；默认统计按 `daily.is_st` 排除 ST；北交所已剔除（16 行，记 `change_log`） | **`流通市值` 约 19,579/19,645 行为 NULL**（2024/2025 全空；2026 年绝大多数为空；仅 2026-12-25 等个别日期有值）；20261225 `002689`/`600807` 为 12-24 停牌股，涨跌幅用 12-24 close 计算；零跌停日无行属正常，不视为缺失；表尾/当日零跌停等零行日期须在每日维护时写入表级完成水位（`dataset_catalog.date_max` / `build_info` 表级键；`markTableComplete` 已实现，真实库尚未执行），否则只会保持实时 provisional、不会进入 DB 定稿（见 §3.1、§5） |
| `change_log` | 三池逐单元格修改记录（旧值→新值、来源、规则、时间）；`column_name='__row__'` 为剔除记录 | 由三池纠正/补录脚本写入；来源 `fullmarket_daily_2020_2026` 262,845、`rule` 274、`baostock_daily` 181、`eastmoney_kline` 79、`tencent_kline` 14 | 每次纠正主表值时追加 | 审计记录（不是行情主表） | 用于追溯东财/日 K 参考价与规则修正 | 随维护任务 | **当前已实现**：263,922 行；2024-01-02..2026-12-30 | 含北交所剔除记录（`DROPPED_BJ`） | `dataset_catalog` 仍写 263,211 行、`date_max=20261225`，已滞后 |
| `data_notes` | 三池来源、口径、修正规则、异常说明与 2026-12-28 补录记录 | 人工/脚本维护（`derived`） | 随维护任务追加说明 | 说明性元数据 | 无 | 随维护任务 | **当前已实现**：37 行 | 不适用 | `dataset_catalog` 已刷新为 28 行；id 1/3 的 2026-12-25 截止描述已滞后；id 24 只点名 12-25/28 竞价缺口，实际 2026-08-10 起已缺 |
| `trading_calendar` | 交易日历；日 | 历史 `noblechang_free_data_v0` / `tdx_hsjday`；2026-12-25/28 由 `baostock` 补录 | `baostock` `query_trade_dates`（`daily_update.ts` `calendar` 阶段）为主；已写入交易日补表级水位 | 本地交易日历 | 线上日历仅兜底/校验 | 每交易日建议 16:00 | **当前已实现**：1,696 行；2020-01-02..2026-12-30 | 不适用 | 历史库覆盖与 `daily` 最新日对齐 |
| `field_provenance` | 字段级溯源：表名、字段、源字段、转换、公式、填充率、备注 | 由源库合并派生（`derived`）；覆盖 `fullmarket-2020-2026` 与 `lhb-2020-2026` | 表结构/来源变化时更新 | 元数据 | 无 | 按变更维护 | **当前已实现**：235 行；`daily` 58、`auction` 18、`lhb_events` 35 等 | 不适用 | 三池无字段级条目，三池口径看 `data_notes`/`change_log`/源 README |
| `dataset_catalog` | 表级目录：说明、来源、行数、日期范围、粒度、复权口径、主键、备注（含外置分钟 Parquet 2 条） | 人工/构建脚本维护（`derived`） | 每次建表/补录后更新 | 元数据 | 无 | 随构建/维护 | **当前已实现**：28 行；已包含 7 张新表目录行；每日维护会刷新 rows/date_min/date_max | 不适用 | `date_max` 是运行时覆盖判定认的表级完成水位之一；当前池/LHB 表与 `index_daily`/`market_breadth`/`app_*` 等已有 2026-12-30 水位；个别旧备注文字仍可能滞后 |
| `build_info` | 构建信息：构建时间、DuckDB 版本、源库路径与 mtime、价格口径、补录批次等（key/value） | 构建/补录脚本写入（`derived`）；`built_at` 2026-12-28T15:04:36+08:00，DuckDB 2.0.1；2026-12-28 补录批次 `20261228T221048-backfill_20261228-d5ffe449` | 每次构建/补录更新 | 元数据 | 无 | 随构建/维护 | **当前已实现**：82 行；含每日维护写入的 `<table>_date_max` / `complete_until_<table>` 表级水位与审计键 | 不适用 | 源库路径为本机外部构建路径，不在文档展开；只有明确带表名的键（如 `<table>_date_max` / `complete_until_<table>`）可作为表级完成水位，无表名全局键与 `backfill_YYYYMMDD_*` 批次键不扩展任何表覆盖；`built_at` 2026-12-28T15:04:36+08:00 早于同日 22:10 补录批次 |
| `index_daily`（2026-12-30 已迁移） | 指数历史日线（10 个指数：上证指数、上证 A 股、深证成指、创业板指、沪深 300、中证 500、中证 1000、科创 50、北证 50、国证 2000）；日频；`trade_date` 为 DATE；主键 `(code, market, trade_date)` | 2026-12-30 晚首次写入 12-24..12-30 共 50 行（10 指数 × 5 交易日），腾讯 `tx_kline`（9 只）+ 北证 50 中证官网 `index_daily` 兜底；历史多年数据尚未导入（旧 `index_cache.db` 历史导入未实现） | `daily_update.ts` `index` 阶段：腾讯 `tx_kline` 主、同花顺 `ths_kline` 备；北证 50（899050）腾讯不支持、同花顺无数据时用中证官网官方日线 `index_daily`（已登记端点，小窗口 start=目标日前 7 天）兜底；`pre_close` 取返回前一行或库内前收，`pct_chg`/`amplitude` 缺失留 NULL + `missing_reason` | 腾讯（`source_id` 记录 `tx_kline`）；北证 50 记录 `index_daily`（中证官网） | 东财/通达信盘后包参考（未接入）；不默认展示 | 每交易日（核心 timer 19:00 已启用） | **当前已实现（2026-12-30 已迁移/写入）**：50 行；2026-12-24..2026-12-30；10 只指数/日齐全时写表级完成水位（`build_info.complete_until_index_daily=2026-12-30`） | 指数不涉及 ST；含北证 50 | 历史多年数据未导入；当前无运行时读取代码；doctor 将其列为可选表，缺失报 `warn` |
| `fund_daily`（2026-12-30 已迁移） | ETF/LOF 日线；按 `adjustment`（`none`/`qfq`，CHECK 约束）区分复权口径，含 source/endpoint/fetched_at/batch_id/raw_ref/missing_reason/status；主键 `(code, adjustment, trade_date)` | 尚未写入（本机未配置基金代码清单，`fund` 阶段跳过并记缺口）；旧 `backfill.sqlite3` 历史导入未实现；个人交割单/持仓代码不进入仓库/文档/日志 | `daily_update.ts` `fund` 阶段：腾讯 `tx_kline` 主、同花顺 `ths_kline` 备；代码清单从 `--fund-codes`/`--fund-codes-file`、`ASTOCK_FUND_CODES`/`ASTOCK_FUND_CODES_FILE` 或默认 `~/.config/ashare-review-workbench/fund_codes.txt` 读取（每行/逗号分隔，可含 `#` 注释），无配置则跳过并记缺口（不视为失败）；按 `none` + `qfq` 双口径抓取；腾讯 ETF/LOF 成交量（手）换算为份 | 腾讯（`source_id` 记录 `tx_kline` / `ths_kline`）；按 `adjustment` 区分 none/qfq | 同花顺参考/备源 | 每交易日（核心 timer 19:00 已启用）；未配置基金代码时跳过 | **当前已实现（2026-12-30 已迁移，0 行）**：0 行；配置基金代码后首次真实运行写入 | 基金不涉及 ST；不含北交所股票口径 | 当前无运行时读取端点，仅 `history_store.readBackfillKline` 会尝试发现本表（当前仅测试调用）；`daily` 不含 ETF/LOF；需配置基金代码清单后运行 `fund` 阶段或补历史数据；基金代码不落文档/日志 |
| `market_breadth`（2026-12-30 已迁移） | 市场广度派生表（上涨/下跌/平盘家数、涨停/跌停家数、上涨占比）；按交易日×`caliber`；`date` 为 DATE；主键 `(date, caliber)` | 2026-12-30 晚由 `daily` 派生写入 12-24..12-30（5 个交易日 × 2 个 caliber = 10 行）；历史广度尚未回填 | `daily_update.ts` `derived` 阶段由 `daily` 重算，同时写 `caliber=hs_a_ex_st`（`include_st=false`，默认）与 `caliber=hs_a_incl_st` 两行；`up_ratio=up/(up+down+flat)`（小数 0..1，分母为 0 留 NULL 不填 0）；`limit_up`/`limit_down` 取 `daily.limit_up_flag`/`limit_down_flag`；停牌单列 `suspended`，`total=up+down+flat` | 派生；默认沪深 A 股、ST 排除口径；含 ST 行供对照；不与旧乐咕 `meta_daily` 混用 | 旧乐咕口径仅历史对照，不进默认 | 每交易日（核心 timer 19:00 已启用） | **当前已实现（2026-12-30 已迁移/写入）**：10 行；2026-12-24..2026-12-30；`derived` 阶段写表级完成水位 | 不涉及交易所归属；`caliber`/`include_st` 显式标口径 | 当前无运行时读取代码；每日复盘 `breadth` 块仍走 `em_market_breadth` 实时源（只给当天）；历史广度仅 12-24..12-30 |
| `app_daily_readings`（2026-12-30 已迁移） | 短线每日情绪读数派生表（涨停数、最高板、炸板率、赚钱效应中位数、跌超 5% 家数、晋级等）；日期粒度；主键 `date` | 2026-12-30 晚由 `buildShortlinePrecomputed` 写入 12-24..12-30 共 5 行（复用 `computeDuckDayCore` 口径） | `daily_update.ts` `derived` 阶段由三池 + `daily` 派生；`zt_pool`/`zb_pool` 表级覆盖不足时不调用 precompute：已有有效行则保留，无有效行才写 `status=partial` 的 NULL 行（不伪造 0），且不标记 app 表完成 | 派生；默认按 `daily.is_st` 排除 ST；缺数 `status=partial` 保持 NULL | 无 | 每交易日（核心 timer 19:00 已启用） | **当前已实现（2026-12-30 已迁移/写入）**：5 行；2026-12-24..2026-12-30；`status=ok` 时写表级完成水位 | 默认排除 ST；无北交所（三池口径） | 运行时优先读本表，表不存在/缺数时自动回退 `computeDuckDay` 现算 |
| `app_settled_pool`（2026-12-30 已迁移） | 昨日涨停股当日表现派生表（`ret`、`prev_boards`、`seal_time`、`sector`、`limit_up` 等）；交易日×股票；主键 `(date, code)` | 2026-12-30 晚由 `buildShortlinePrecomputed` 写入 12-24..12-30 共 222 行 | 随 `daily_update.ts` `derived` 阶段与 `app_daily_readings` 一并生成；池表覆盖不足/预计算为 partial 时保留已有有效行，不标记完成 | 派生；默认排除 ST；复权环比口径 | 无 | 每交易日（核心 timer 19:00 已启用） | **当前已实现（2026-12-30 已迁移/写入）**：222 行；2026-12-24..2026-12-30；写表级完成水位 | 默认排除 ST；无北交所 | 运行时优先读本表，表不存在/缺数时自动回退 settled 现算；`seal_time` 为前日涨停池首次封板时间，与东财昨日涨停池最后封板时间口径不同 |
| `ref_eastmoney_pool`（参考/审计层，2026-12-30 已迁移） | 东财三池原始参考快照（涨停/炸板/跌停池原始字段）；交易日×`pool_type`(zt/zb/dt)×股票；主键 `(trade_date, pool_type, code)`；保留 `raw_json` | 2026-12-30 晚写入 12-24..12-30 共 485 行（剔除北交所/含 ST 前原始快照；同代码重复行按首行去重） | `daily_update.ts` `ref` 阶段：东财 `em_zt_pool` / `em_zb_pool` / `em_dt_pool` 并行采集，按目标日×池类型替换写入；保留剔除北交所/含 ST 前原始快照（`is_st` 按名称含 ST、`market` 按代码前缀推断）；记录 `source_id`/`endpoint`/`fetched_at`/`batch_id`/`raw_ref`/`raw_json`/`missing_reason` | 主表统计不采用；**Web 三池展示仅对缺失字段做展示层补齐（独立表读取、逐字段 `field_sources`，不回写通达信池表）** | 东财为并行参考层；纠错写 `change_log`，不静默覆盖 | 每交易日（核心 timer 19:00 已启用） | **当前已实现（2026-12-30 已迁移/写入）**：485 行；2026-12-24..2026-12-30 | 保留原始快照不作 ST/北交所过滤，使用时显式标注 | 参考层不参与主表统计/完成水位；三池全成功 `ref` 阶段为 `ok`（不影响主表/退出码），部分或全部失败为 `partial`/`failed`（计入 CLI 退出码 3，runner 不切换） |
| `ref_eastmoney_daily`（参考/审计层，2026-12-30 已迁移） | 东财个股日 K 参考/审计层；交易日×代码×复权口径（`adjustment` none/qfq/hfq，CHECK 约束）；主键 `(trade_date, code, adjustment)` | 尚未写入；无历史参考数据 | 计划与主源并行采集东财日 K 参考；**当前东财个股日 K 参考端点未登记**（`needs_registration` 的 `eastmoney_daily_kline_ref_endpoint`），`ref` 阶段固定留空并上报 gap，不写入 | **不默认展示**；只作参考校验 | 东财日 K 参考（未接入）；纠错写 `change_log` | 每交易日（随 `ref` 阶段；核心 timer 19:00 已启用） | **当前已实现（2026-12-30 已迁移，0 行）**：0 行 | 日 K 参考含北交所与否需显式标注（实现时确认） | 端点未登记是已知缺口（`needs_registration` 声明）；`ref` 阶段不因该缺口判失败 |
| 分钟 Parquet `min1` / `min5`（外置） | 全市场 1 分钟 / 5 分钟 K 线；`min1` 股票×交易日约 241 根，`min5` 48 根；不在 `astock.db` 内 | 2020-01-02..2026-08-07 上午：`hf_neigezhu_1m`（`min5` 由 `min1` 聚合）；**2026-12-31 回补（§6.4）**：2026-08-07 10:22..2026-12-28 来自 `CryUshio/ashare-market-base` `bars_1m`（2026 年 8–12 月 5 个 parquet），按本地 schema 追加 `part-cryushio-YYYYMM*.parquet`；`min5` 由该 1 分钟按本地口径聚合追加；过滤为沪深 A 股（排除北交所/额外代码，按本地 `daily` 在册且非停牌）；腾讯区间科创板 2026-11-04..12-27 量/额 ÷100 修正；**2027-01-01 起每日增量**：`daily_update.ts` 的 `minute` 阶段（核心 timer 19:00）用同花顺 `ths_kline` m1 写 `part-ths-YYYYMMDD.parquet`（min1/min5），并回填当日竞价字段（§6.4.3） | 每日全市场自动更新：同花顺 `ths_kline` m1（主，约近 2 个月深度）；ST/风险警示股回退腾讯 `tx_kline` m1（当日有效，量=手×100 近似、amount=close×volume 估算，`source_id=tx_kline_approx`）；缺失日期回退：单股图表按需同花顺 m1/m5 | 不复权；时间戳为该根 K 线结束时刻（09:30 根含开盘竞价，15:00 根含收盘竞价）；`min5` 09:35 桶含 09:30..09:35 共 6 根，15:00 桶含 14:56..15:00 | 尚无稳定并行参考源；重点池可按需补充 | 历史保留；新增全市场主源待压测；建议不与 17:05 龙虎榜抢配额 | **当前已实现（2026-12-31 已回补）**：原 `min1` 732 个文件 1,831,667,917 行 / 约 22.1GB、`min5` 7 个文件 364,816,967 行 / 约 5.3GB（2020-01-02..2026-08-07 上午），另追加 `part-cryushio-*.parquet`（2026-08-07 10:22..2026-12-28）；**2027-01-01 `minute` 阶段回补** `part-ths-20261229/30/31.parquet`：12-29 5,138 只 / 12-30 5,140 只 / 12-31 5,219 只（每只 241 根 min1 / 48 根 min5，无重复）；覆盖 2020-01-02..2026-12-31 | 不含北交所（HF 快照已剔除，回补数据也过滤为沪深）；ST 未单独过滤；12-31 的 77 只 ST 用腾讯近似（`tx_kline_approx`） | **剩余缺口：12-29 剩 78 只、12-30 剩 77 只 ST 无本地分钟；12-31 分钟齐全但 8 只 ST 缺开盘柱**（同花顺 m1 不覆盖 ST，腾讯历史深度不足；图表按需同花顺 m1 对 ST 同样无数据）。回补质量注记：2026-08-07 10:22..11-03 来自 Level-2 逐笔聚合（深市撤单不计）；2026-11-04..12-28 来自腾讯 1 分钟，成交额按 close×volume 估算、部分日期总量与日线差 0.2–0.8%，仅用于图表/分时；2026-08-07 旧 5m 10:25 桶仍为旧 part 的部分桶（新 part 从 10:30 起）；正常全日股票日 1m 241 根 / 5m 48 根，少数因源缺失分钟、停牌或无成交少于该数（例如 000001 在 2026-08-07/09-15 源本身缺 14:58、14:59，分别为 239/240 根；min5 多数日 48 根，个别 47 根）；不并入主库，按需 `read_parquet` |

---

## 3. 口径判定规则

1. **按表判定，不搞“全库统一通达信”。**
   - 三池（`zt_pool` / `zb_pool` / `dt_pool`）及由此计算的盘后短线读数：**通达信主口径**。
   - 龙虎榜（`lhb_events` / `lhb_seats` / `lhb_institution`）：**东财主口径**；新浪仅抽样校验不入库。
   - 日 K（`daily`）：历史分段混合（`noblechang_free_data_v0` → `tdx_hsjday` + `baostock` 补全 → `baostock`）；增量 baostock 主、新浪备；不是单一源。
   - 交易日历：历史 `noblechang`/`tdx_hsjday`，增量 `baostock`。
   - 板块/行业/基础属性：新浪/同花顺/证监会/东财 F10 快照或月频。
   - 元数据：派生/人工维护。
2. **定稿日期优先读 `astock.db` 对应主口径（2026-12-29 定稿规则）。** 已定稿日期（`date < 北京今天`，或 `date == 今天` 且北京时间 ≥ 15:05、是交易日、DB 当天已写入且所需表覆盖/有表级完成水位）优先读 DB 对应主口径；`fresh`/页面刷新只绕过快照缓存重新读取来源，不再把已定稿日期切回实时。不要用盘中实时源覆盖历史定稿。
   - 三池历史/盘后：通达信；今日 15:05 前、今日 DB 未写入、未来、未覆盖：实时源（多为东财）只是 provisional。
   - 龙虎榜历史/盘后：东财（历史 `em_daily_dragon_tiger` 只读 `lhb_events`；龙虎榜页面视图经 `orchestrator/src/finance/lhb/` 读取 `lhb_events` / `lhb_seats` / `lhb_institution`，席位风格另只读 `daily` / `trading_calendar`）；`sina_lhb` 只校验。
   - 日 K 历史：`daily` + `adj_factor`；东财日 K 只作参考。
3. **盘中实时源只能标 provisional，且不能伪装历史定稿。** 今日 15:05 前、今日 DB 未写入、未来日期、未覆盖日期走实时源；返回结果必须按实时/未定盘处理（`extra.provisional=true`），使用 `live` 作用域并标 `provisional` 快照（TTL 120 秒、stale 上限 10 分钟；端点 `cache_max_age_sec=86400` 也不延长），不写 `duckdb-v2` 历史作用域快照；不得冒充历史定稿，也不得把实时值与历史值混算而不注明口径。覆盖内合法空集（零跌停日、无龙虎榜日、空涨停/炸板池、全 ST 排除后为空）返回 DB 定稿空结果（0/空分组 + 缺口/说明），不再回退实时；未定盘结果（如 `extra.settled=false`）不写快照。
4. **Web 快照不是历史权威库。** 页面快照当前写入 `.local/data.sqlite3` 的 `snapshots` 表（`snapshot.ts`；旧 `.local/snapshots/` 目录为历史遗留），不写入 `astock.db`。快照分历史作用域（`namespace=duckdb-v2`、`source=history_duckdb`）和实时作用域（`namespace=live`、`source=realtime`）；`provisional` 快照带 `provisional=true` 只允许短 TTL / 短 stale（`PROVISIONAL_CACHE_TTL_MS=120s`、`PROVISIONAL_MAX_STALE_MS=10min`）。快照可能过期、降级、标记 `stale`/`partial`，仅作页面缓存，不能用于历史对账或研究定稿。
5. **并行参考源只在展示层补齐/统计仍走主口径。** `ref_eastmoney_pool` / `ref_eastmoney_daily` 已于 2026-12-30 迁移建表（`ref_eastmoney_pool` 已写入 12-24..12-30 共 485 行）；`daily_update.ts` `ref` 阶段已实现东财三池入 `ref_eastmoney_pool`（`ref_eastmoney_daily` 因日 K 参考端点未登记留缺口）。并行采集必须落参考/审计层或 raw 归档，记录 `source_id`/`endpoint`/`fetched_at`/`batch_id`/`raw_ref`；主表统计仍走主口径，Web 三池展示仅对缺失字段做展示层补齐（`ref_eastmoney_pool` → `daily` 推导兜底，逐字段 `field_sources`，不回写主表）。若以参考源纠正主源，必须写入 `change_log`（旧值、新值、来源、规则、时间），不静默覆盖。
6. **缺失不当 0，缺口要显式。** 缺失字段保留 NULL，带 `missing_reason` / `flags` / `status=partial` / `data_notes` 说明；停牌、零跌停日（`dt_pool` 无行）、源端空值、未采集都要区分，不能填 0 或编造。
7. **默认排除 ST，筛选才展示。** 默认统计/展示按 `daily.is_st` 排除 ST；没有 `daily` 的日期（如只有三池的日期）用 `dt_pool.是否ST`、名称或 `涨停原因` 中的 `ST板块` 补充判定。用户主动开启筛选时才展示/统计 ST。
8. **北交所边界按表区分。** `daily` / `auction` / 三池不含北交所（三池中北交所行已剔除并记 `change_log`）；`lhb_*` 含北交所（`market=BJ`）；分钟 Parquet 不含北交所。不要把 `daily` 的无北交所当作全库规则。
9. **复权口径。** 所有价格字段都是不复权原始价；`daily.adj_factor` 是后复权因子。需要复权时自行派生：`hfq = raw × adj_factor`，`qfq = raw × adj_factor / 最新 adj_factor`；不要用复权价 × 成交量反算成交额。`lhb_events.d1_chg` 等是东财自带复权口径，和其余不复权字段不可直接混比。
10. **日期/主键格式差异。** `daily` / `auction` / `trading_calendar` 的 `trade_date` 是 `DATE`；`lhb_*` 的 `trade_date` 是 `YYYY-MM-DD` 字符串；三池的 `date` 是 `YYYYMMDD` 字符串且代码列名为 `代码`；分钟 `timestamp` 是 K 线结束时刻。跨表连接必须显式转换。
11. **自然空集不是数据缺失；覆盖内合法空集由 DB 定稿。** `dt_pool` 在零跌停日无行（截至 2026-12-28 共 27 个交易日）、`lhb_institution` 无机构席位时无行、`lhb_events` 无上榜日无行、空涨停/炸板池、全 ST 排除后为空，在表覆盖范围内属于合法空集：端点返回 DB 定稿空结果（0/空分组 + `partial`/`degraded`/说明），不回退实时、不填假数；覆盖范围外或表尾无表级完成水位时仍为未覆盖 → 实时 provisional，绝不假 0。与源缺失/未采集区分。
12. **单位。** 价格=元，成交量=股，成交额=元，比例=`%`；龙虎榜金额库内为元（端点映射万元时才 ÷10000）；三池部分字段单位为万元（见 `data_notes` id 14 与字段名 `_万`）。

### 3.1 定稿日期与覆盖水位判定（`history_policy.ts` / `history_coverage.ts`）

**定稿条件（全部满足才走 DB 定稿）：**

1. 目标日是合法日期（接受 `YYYY-MM-DD` / `YYYYMMDD`，归一化为 ISO），且 `date <= 北京今天`；
2. 若 `date == 北京今天`：当前北京时间 ≥ `15:05`（`HISTORY_SETTLE_HM`）且目标日在交易日历中为交易日；
3. `ASTOCK_HISTORY_DB` 指向可用 DuckDB，`trading_calendar` 可用且包含目标日；
4. 端点所需主口径表都存在且覆盖目标日（见下）。

`fresh` / 页面 `refresh` 不改变上述判定：已定稿日期即使 `fresh` 也读 DB 主口径；只有未定稿/未覆盖才走实时。DB 不可用、维护锁或缺少所需表时：**今天盘中（15:05 前）与未来日期仍走实时**（不阻断，判定先于 DB 错误检查）；其余日期（含今天 15:05 后）按 `history_unavailable` / `history_maintenance` 等分类报错，不静默切回旧 `.local` 来源。未定稿原因 `reason` 区分 `future` / `today_before_settle` / `not_trading_day` / `uncovered` / `missing_table` / `db_disabled` / `db_unavailable`。

**覆盖判定（按表，`effectiveCoverageCovers`）：**

- 每张表先取实际行的 `MIN/MAX(date)`（`observedMax`），并要求表存在且 `minDate` 非空；**表存在但 0 行永远不算覆盖**，即使有表级 `declaredMax`（防止假 0）；
- `daily` / `trading_calendar`：有效上限只取实际行 `MAX`；
- 批量池/LHB 表（`zt_pool` / `zb_pool` / `dt_pool` / `yzt_pool` / `lhb_events` / `lhb_seats` / `lhb_institution`；真实库当前 26 张表中无 `yzt_pool`，`em_yzt_pool` 实际要求 `daily` + `zt_pool`）：有效上限 = `max(observedMax, declaredMax)`；`declaredMax` 只认**表级显式完成水位**：
  - `dataset_catalog` 中 `table_name` 等于该表时的 `date_max`；
  - `build_info` 中明确带表名的键：`<table>_<suffix>` 或 `<suffix>_<table>`（`suffix` 为 `date_max` / `complete_until` / `last_date` / `complete_date` / `max_date`，大小写不敏感），以及 `last_complete_<table>`；值按宽松日期解析（支持 `YYYY-MM-DD` / `YYYYMMDD` 等）；
  - **不认**无表名的全局键（如 `last_complete_date`），也不认 `backfill_YYYYMMDD_*` 批次键；它们不会扩展任何池表/LHB 表覆盖；
- 目标日须满足 `minDate <= date <= effectiveMax`；覆盖起点之前（如三池 `2024-01-02` 前）不算覆盖；
- 表尾/当日无行：只有存在表级完成水位（`declaredMax`）时才可能是“覆盖内合法空集”；没有表级标记时保持未覆盖 → 实时 provisional，绝不假 0。今日某表 0 行只有在**该表自身**有今日已完成证据（今日有行或表级 `declaredMax >= 今天`）时才算覆盖内空集，不能因别的表今天有行而推断本表已写完（防部分写入假 0）。

**端点所需表（`historyRequiredTablesForEndpoint`）：**

- `em_daily_dragon_tiger`：`lhb_events`（历史只读本表；`lhb_seats` / `lhb_institution` 由龙虎榜页面视图 `orchestrator/src/finance/lhb/` 读取，席位风格另读 `daily` / `trading_calendar`，该端点本身不读）。
- `em_zt_pool` / `em_yzt_pool`：`daily` + `zt_pool`；`em_zb_pool`：`daily` + `zb_pool`；`em_dt_pool`：`daily` + `dt_pool`；`em_limit_up_sentiment`：`daily` + `zt_pool` + `zb_pool` + `dt_pool`。
- 10 个 `cn_shortline_*` 本地端点：`emotion`、`settled`、`firstboard`、`theme_rotation` 用 `daily` + `zt_pool`；`cycle`、`daily` 用 `daily` + `zt_pool` + `zb_pool`；`facts`、`themes`、`board_ladder`、`structure` 用 `daily` + `zt_pool` + `zb_pool` + `dt_pool`。
- 所有判定都额外要求 `trading_calendar` 可用且包含目标日。

**每日维护前置约定（已实现；2026-12-30 首次真实维护已写入 2026-12-30 水位）：** 每日维护必须为每张池表/LHB 表（包括当日零行、表尾空集日期）写入表级完成水位。`scripts/astock/astock_schema.ts` 的 `markTableComplete(dbOrConn, table, date, meta)` 已实现：追加写入 `dataset_catalog.date_max`（只增不减，表无目录行时先补行）与 `build_info` 的 `<table>_date_max` / `complete_until_<table>`（同时可写 `<table>_complete_at` / `_complete_batch_id` / `_complete_source` 审计键，不参与覆盖匹配），**零行日期也可标记完成**；绝不写无表名全局键或 `backfill_*` 批次键。`daily_update.ts` 各阶段在成功（含零跌停/无龙虎榜日终确认）后调用它；否则表尾/当日零跌停日、无龙虎榜日、空涨停/炸板池等零行日期不会进入 DB 定稿，只会安全地保持实时 provisional。该每日维护管道已实现并离线测试通过；2026-12-30 晚已迁移并执行首次维护（§5.6），timer 已于 2026-12-30 安装/启用，详见 §5、§6。

---

## 4. 当前 Web/API 读取路径与未统一缺口

### 4.1 本地 DuckDB 历史路径（当前已实现，2026-12-29 定稿规则）

本地历史分流与覆盖判定统一由 `history_policy.ts` / `history_coverage.ts` 完成，`service.ts` 的 `resolveHistoryRequest` 对 10 个 `cn_shortline_*`、5 个 `em_*` 池/情绪端点和 `em_daily_dragon_tiger` 统一判定，不再只按“日期 < 今天且非 `fresh`”：

- `ASTOCK_HISTORY_DB` 指向可用 DuckDB 历史库；
- 目标日是交易日且在 `trading_calendar` 中；
- 目标日已定稿：`date < 北京今天`，或 `date == 今天` 且北京时间 ≥ 15:05、DB 当天已写入且所需表覆盖（含覆盖内合法空集/表级完成水位，详见 §3.1）；
- 目标日在端点所需主口径表覆盖范围内（三池从 2024-01-02 起；覆盖内合法空集算覆盖）；
- `fresh`/页面刷新只绕过快照缓存，已定稿日期仍读 DB；今日 15:05 前、今日 DB 未写入、未来、非交易日、未覆盖日期、未配置 `ASTOCK_HISTORY_DB` 走原实时路径（DuckDB 启用时实时回退用 `live` 作用域并标 `provisional`；旧 `.local` 回退保留旧快照作用域）；
- DuckDB 不可用/维护锁：今日盘中与未来日期仍走实时；历史日期返回 `history_<code>` 分类错误，不静默切回旧 `.local` 来源。

命中时：

- 运行时以 `READ_ONLY` 打开 `astock.db`，只读查询，不写库；DB 定稿结果写入 `.local/data.sqlite3` 的 `snapshots` 表，键带 DuckDB 来源作用域（`namespace=duckdb-v2`、`source=history_duckdb`），与旧来源快照和实时快照隔离；尚未定盘的结果（`extra.settled=false`）不写快照，下次仍现取。
- 实时回退（未定稿/未覆盖）返回信封 `extra.provisional=true`，快照使用 `live` / `realtime` 作用域并带 `provisional=true`；provisional 快照缓存 TTL 120 秒、stale 上限 10 分钟（`PROVISIONAL_CACHE_TTL_MS` / `PROVISIONAL_MAX_STALE_MS`），即使端点 `cache_max_age_sec=86400` 也不能长期缓存/长期兜底；实时回退不写 `duckdb-v2` 历史作用域快照。
- 10 个短线端点通过 `shortline_history.ts` 从 DuckDB 组装本地上下文（`trading_calendar` / `zt_pool` / `zb_pool` / `dt_pool` / `daily` / `stock_industry`），写到 `.local/state/shortline-local/`，再交给原 Python 计算逻辑；窗口裁剪到所需表覆盖起点之后，跨 `2024-01-02` 边界的更早日期明确标未覆盖/缺口而不是静默补 0；本地模式下不访问东财/同花顺/问财/腾讯/深交所日历。
- 三池默认按 `daily.is_st` 排除 ST；没有 `daily` 的日期用 `dt_pool.是否ST`、名称或 `涨停原因` 中 `ST板块` 补充判定；缺行情不补 0；覆盖内空池返回空数组/0 与缺口说明，不回落。
- 可选表读取现状：只有 `app_daily_readings` / `app_settled_pool` 有运行时读取与回退现算（表不存在时自动禁用并回退 `computeDuckDay` / settled 现算）；`index_daily`、`market_breadth` 当前没有运行时读取代码；`fund_daily` 仅 `history_store.readBackfillKline` 会尝试发现本表，且当前仅测试调用；`ref_eastmoney_pool` 自 2026-12-30 起在短线 `cn_shortline_firstboard` / `cn_shortline_board_ladder` 的本地上下文构建中**只作为展示层补齐源**读取（表不存在/该日无参考行时自动跳过，不影响主口径）；`ref_eastmoney_daily` 仍无运行时读取代码。`history_store.ts` 的 doctor 将 5 张可选表缺失都报 `warn`，缺数不填 0。
- **新增表状态与读取路径的关系（2026-12-30 晚更新）：** 5 张业务表与 2 张参考表已于 2026-12-30 迁移进入真实库（共 26 张表）；**迁移不改变当前运行时读取**：`app_daily_readings`/`app_settled_pool` 已写入 12-24..12-30 并优先读取（缺数仍回退现算），`index_daily`/`market_breadth`/`ref_*` 仍无运行时读取；需另行接入运行时读取才会改变页面/端点行为。

**走本地 DuckDB 历史路径的端点/视图：**

| 范围 | 端点和行为 |
|---|---|
| 短线 10 个历史端点 | `cn_shortline_emotion`、`cn_shortline_cycle`、`cn_shortline_daily`、`cn_shortline_settled`、`cn_shortline_facts`、`cn_shortline_themes`、`cn_shortline_firstboard`、`cn_shortline_board_ladder`、`cn_shortline_theme_rotation`、`cn_shortline_structure`；仅在已定稿且目标日在所需表覆盖范围内时走本地；今日 15:05 前、今日 DB 未写入、未来、非交易日、未覆盖走原实时路径（标 `provisional`）；`fresh` 不再绕过 DB；跨三池覆盖起点（2024-01-02）窗口裁剪并标缺口 |
| 三池/情绪类端点 | `em_zt_pool`、`em_zb_pool`、`em_dt_pool`、`em_yzt_pool`、`em_limit_up_sentiment`：已定稿且覆盖（含今日 15:05 后 DB 已写入）读 DuckDB 三池与日线（通达信口径）；覆盖内空池返回 DB 定稿空结果（计数 0 / `partial` + `degraded`），不回落；未定稿/未覆盖走实时 provisional；`fresh` 不再绕过 DB。端点名仍为 `em_*`，但历史展示主口径是通达信 |
| 龙虎榜端点 | `em_daily_dragon_tiger`：已定稿且覆盖时读 DuckDB `lhb_events`（该端点不读 `lhb_seats` / `lhb_institution`，两表由 `orchestrator/src/finance/lhb/` 的龙虎榜页面视图只读）；覆盖内无上榜日返回 DB 空结果（`partial` + `degraded`/说明），`min_net_buy` 过滤为空标“按筛选条件无记录”；未定稿/未覆盖走实时 provisional；`fresh` 不再绕过 DB |
| 短线视图层 | `shortline_history`、`shortline_verify`、`shortline_samples`、`shortline_structure`、`shortline_weekly` 以及 `review_tiers` 按 `history_policy` 的 settled 判定优先读本地 DuckDB（不逐日 spawn 实时取数）；`refresh`/`fresh` 不再把已定稿日期切回实时；`shortline_weekly` 的龙头后续 K 线仍需 `tx_kline`；覆盖内空池给 DB 定稿空结果/缺口说明，不回落 |
| 交易日志入场环境 | `journal/environment.ts`：已定稿且覆盖的入场日读 DB（`daily` / `zt_pool` / `zb_pool`），覆盖内空池按定稿空结果处理，不回落；今日 15:05 前、今日 DB 未写入、未覆盖仍走实时/旧规则；DB 不可用/维护锁不阻断盘中实时 |

补充（`review_tiers` 与来源口径）：

- `review_tiers` 历史池读 DB（通达信口径 `zt_pool`）；`ths_hot_reason` 仍走外部同花顺源，`refresh` 只影响外部 `ths_hot_reason` 缓存，不把已定稿的历史池切回实时；覆盖内空池返回空分组 + 缺口说明，不回落。
- **历史行业来源与实时不同**：历史日行业由 `stock_industry` 按 `valid_from`/`valid_to` 映射（优先级同花顺行业 > 申万一级(新浪) > 证监会月度；缺失为空/未分类），`dt_pool` 自身有 `所属行业` 列时优先；实时日行业来自东财涨停池 `hybk`。历史日不能写成东财行业；`review_tiers` 已按历史/实时动态返回 `source` 与 `provisional`（`TIERS_SOURCE_HISTORY` = 本地历史库（通达信涨停池 + `stock_industry` 行业映射）、`TIERS_SOURCE_LIVE` = 东财涨停池/行业（实时，未定稿）），保留 `TIERS_SOURCE` 作为实时口径兼容别名；前端以服务端 `source` 为准（`tiersSource()`，不再写死东财行业），提示词按历史/实时分别说明行业来源；`stock_industry` 空档、ST 口径、`ths_hot_reason` 外部源均写入 `gaps`/`notes`（见 §6.2、§8）。
- `stock_industry` 在 **2026-09-25..2026-12-23 无有效期覆盖行**；这些历史日的 `review_tiers` / 短线行业映射会缺行业或显示未分类，属已知缺口，不用当前快照回填。

### 4.2 仍走实时/外部源、尚无 DB 表的页面块与端点

以下每日复盘/页面块**没有对应的 `astock.db` 表**，或当前只能走外部实时源；不能把它们说成“DB 定稿”：

| 页面块 / 端点 | 当前来源与限制 | 缺口说明 |
|---|---|---|
| 每日复盘 `breadth`（涨跌分布） | `em_market_breadth`（东财涨跌分布 + 三所家数/成交额，只给当天、不认日期；盘中是此刻快照；东财三所家数失败时成交额改用腾讯行情兜底） | `market_breadth` 已迁移并写入 12-24..12-30 派生行，但当前无运行时读取代码；历史某日仍不可复现 |
| 每日复盘 `board_flow`（板块资金流） | `em_board_fund_flow`（只给当日；失败回退 `sina_board_flow`，口径不同） | 无历史板块资金表；历史每日复盘该块缺数 |
| 每日复盘 `turnover`（成交额榜） | `em_turnover_rank`（只给当日）；主源失败回退 `sina_turnover_rank`（口径不同，新浪不给行业） | 无历史成交额榜表 |
| 每日复盘 `trend`（主要指数中长线） | `em_market_trend`（腾讯指数为主，北证 50/成交额走东财，成交额备源 baostock；页面按业务日注入 `end` 截断之后 K 线） | `index_daily` 已迁移并写入 12-24..12-30（50 行），但当前无运行时读取代码；历史区间仍依赖实时源 |
| 每日复盘 `margin`（两融余额） | `em_market_margin`（外部源；只按 `days` 取最新窗口，无业务日截断） | 无两融表；历史日可能显示最新值（风险） |
| 每日复盘 `valuation`（沪深 300 估值） | `index_valuation`（中证指数官网外部源；无业务日参数） | 无指数估值表；历史日可能显示最新值（风险） |
| 每日复盘 `bond`（国债收益率） | `chinabond_yield_curve`（外部源；默认取最近 30 天窗口，不按业务日截断） | 无国债收益率表；历史日可能显示最新值（风险） |
| 每日复盘 `reason`（强势股原因） | `ths_hot_reason`（同花顺外部源，接受 `date`；历史日可得性取决于同花顺外部历史） | 无 DB 表；历史日可能缺题材标签，不伪装为 DB 定稿；历史题材可用 `zt_pool.涨停原因` 近似但非同一口径 |
| 其余未纳入本地历史的短线端点 | `cn_shortline_live`、`cn_shortline_ladder`、`cn_shortline_turnover_top`、`cn_shortline_bigcaps` 保持实时路径 | 方案 §13.9 明确不在此范围；盘中/实时语义 |

补充：

- 每日复盘中的 `sentiment`、`zt_pool`、`yzt`、`dragon` 四个块在已定稿且覆盖（含今日 15:05 后 DB 已写入）时由 DuckDB 返回；`fresh` 不再绕过 DB；未定稿/未覆盖仍走外部源；覆盖内合法空集返回 DB 定稿空结果（`partial`/0 + 说明），不回落。
- 每日复盘的 `trend`、`valuation`、`margin`、`bond`、`breadth`、`board_flow`、`turnover`、`reason` 缺少运行时读取路径，属于“未统一缺口”，详见 §6；其中 `breadth` 已迁移 `market_breadth`（12-24..12-30 10 行）、`trend` 已迁移 `index_daily`（12-24..12-30 50 行），但两者都尚未接入运行时读取；`margin`/`valuation`/`bond` 无业务日截断，历史日可能显示最新值（风险）；`turnover` 主源失败有 `sina_turnover_rank` 回退，`breadth` 东财失败有腾讯成交额兜底；`reason` 历史依赖同花顺外部可得性，无 DB 表。

### 4.3 调度现状（orchestrator 调度 vs 每日维护脚本）

- 当前 `orchestrator/src/finance/schedule.ts` 的定时任务：`shortline_premarket` 09:05、`shortline_close_fetch` 15:35、`close_digest` 15:40、`watch_changes` 16:15、`verdict_due` 16:30；另有后台预热/快照刷新逻辑。
- **`shortline_close_fetch`（15:35，当前已实现）**：对 `cn_shortline_daily`、`cn_shortline_settled`、`cn_shortline_structure`、`cn_shortline_facts`、`cn_shortline_board_ladder` 以 `fresh` 取当日数据，写入 `.local/data.sqlite3` 的 `snapshots` 表（本机快照缓存）；**不写 `astock.db`**。DuckDB 启用且当日尚未写入 DB 时，这些请求按未定稿走实时回退并写 `live` 作用域 provisional 快照（TTL 120 秒 / stale 上限 10 分钟），不会成为长期历史归档；DB 定稿后读 DB。
- **后台预热（`prewarm.ts`）**：交易时段 09:15–15:05 内约每 120 秒（`VRA_PREWARM_PAGE_INTERVAL_SEC` 默认 120，gate=open）以 `pageQuery refresh:true` 预热 `today` / `review` / `sectors`；`shortline_close_fetch` 成功后 15:35 后台 `prewarmClose` 再取另外 5 个短线端点（`cn_shortline_emotion`、`cn_shortline_cycle`、`cn_shortline_themes`、`cn_shortline_firstboard`、`cn_shortline_theme_rotation`）。`refresh:true` 只绕过快照缓存：已定稿日期仍读 DB，未定稿/未覆盖走实时 provisional。
- **当前 `orchestrator` 调度没有**写 `astock.db` 的任务；每日维护由独立的 `scripts/astock/daily_update.ts`（CLI）+ `scripts/astock/daily_update_runner.sh`（staging 副本更新 + 原子切换/回滚）+ `deploy/ashare-review-workbench-daily-{update,lhb}.{service,timer}` 模板承担：已实现并离线测试通过；2026-12-30 晚已迁移并执行首次维护（§5.6），timer 已于 2026-12-30 安装/启用（见 §5）。默认核心阶段不含 lhb；lhb 在 17:20/18:35 单独运行；每张池表/LHB 表（含零行日期）的表级完成水位由 `markTableComplete` 在阶段成功后写入。
- 旧 `.local/history/pack-20261224-v2`、`derived.sqlite3`、`backfill.sqlite3` 仍是未设置 `ASTOCK_HISTORY_DB` 时的回退路径，保留旧语义（历史日期守卫 `iso < today`、不接入新覆盖水位）；设置后若 DuckDB 不可用/缺必要表，返回分类错误或缺口/`partial`，不静默切回旧来源。旧资产清理/退役尚未完成。

---

## 5. 每日自动维护（脚本/定时器模板已实现；真实库迁移与启用待维护窗口执行）

> **状态（2026-12-30）：脚本与离线测试已就绪，尚未对生产真实库执行/启用。**
> - **已实现并离线测试通过**：schema 迁移与表级水位 `scripts/astock/astock_schema.ts` / `schema_migrate.ts`；维护 CLI `scripts/astock/daily_update.ts` + `daily_update_pipeline.ts` / `daily_update_stages.ts` / `daily_update_util.ts` / `daily_update_fetch.ts` / `daily_update_fetch.py` / `daily_update_types.ts` + `maintenance_lock.ts`；runner `scripts/astock/daily_update_runner.sh` + `daily_update_runner_json.mjs`；systemd 模板 `deploy/ashare-review-workbench-daily-update.{service,timer}`、`deploy/ashare-review-workbench-daily-lhb.{service,timer}`；测试 `scripts/astock/tests/test_daily_update_fetch.py` / `test_daily_update_runner.py`、`orchestrator/test/daily_update.test.ts` / `schema_migrate.test.ts`。
> - **已发生（2026-12-30 晚）**：真实 `/mnt/storage/data/astock/astock.db` 已迁移为 **26 张表**、主表数据最新 **2026-12-30**（12-29/12-30 已入库）；每日维护已通过 runner 在 staging 上执行并原子切换（记录见 §5.6）；**systemd timer 已安装/启用（core 19:00、lhb 17:20/18:35，下次 2026-12-31）**。
> - **仍未发生**：`orchestrator` 调度仍只写本机快照；`fund_daily`（未配置基金代码）与 `ref_eastmoney_daily`（端点未登记）仍为 0 行；`index_daily` 历史多年数据未导入。
> - 2026-12-28 的补录是一次性脚本 `scripts/astock/backfill_20261228.py`，不是每日自动维护。
> - 每日维护完成后通过 `markTableComplete` 为每张池表/LHB 表（含零行日期）写表级完成水位，详见 §3.1 与 §5.1 第 6 条。
> - 首次真实上线（需维护窗口批准）：`daily_update_runner.sh --mode check` → `--mode dry-run` → 手动 `--mode core` 验收（再 `--mode lhb`）→ 确认后才安装并 `enable --now` timer。安装、灰度、回滚与恢复步骤见 `deploy/README.md` §9；本节只列状态、入口与阶段行为。

### 5.1 维护窗口与硬约束

1. **停服务再写库（或走 runner 的 staging + 原子切换）**：Web 运行时以只读方式打开 `astock.db`。手工维护必须先停止 Web 服务并确认退出（`systemctl stop ashare-review-workbench.service`，确认非 active 且 5940/8770 无占用）再写；`daily_update_runner.sh` 先在 staging 副本上更新（服务在线，staging 用自己的锁/工作目录，不继承 `ASTOCK_HISTORY_LOCK_FILE`），成功且摘要校验通过后才短暂停止 `ashare-review-workbench.service`，在持有生产维护锁时把旧生产库 rename 为备份、把 staging rename 为生产库并 fsync。**不要在 runner 运行时同时手动写库或运行其他维护脚本**；生产维护锁只在切换阶段短暂持有。
2. **备份**：CLI 非 dry-run 在首次写库前自动备份到同目录 `<db>.bak-YYYYMMDD`（已存在则复用；`--backup-dir` 可改目录；`--no-backup` 显式跳过并在摘要 `anomalies` 标 `backup_skipped`，不视为完整维护）；自动备份前检查磁盘余量、写临时文件 + fsync + rename。runner 由自己负责备份，调用 CLI 时传 `--no-backup`；切换前把旧生产库 rename 为 `<db>.bak-<YYYYMMDD-HHMMSS>`（不覆盖已有，同名追加 `-<runid>`，0600），默认保留最新 `BACKUP_KEEP_COUNT=7` 份（`BACKUP_KEEP_DAYS>0` 时额外按 mtime 清理；不碰手工/legacy `.bak-YYYYMMDD`）。不要跳过备份，不要覆盖唯一副本。
3. **维护锁**：统一为 `<db>.maintenance.lock`（0600，原子 `O_CREAT|O_EXCL`，JSON 含 version/pid/host/purpose/started_at/expires_at/token/db_path；`ASTOCK_HISTORY_LOCK_FILE` 可覆盖；放库所在持久目录，不放 `/tmp`）。`maintenance_lock.py` 默认 TTL 240 分钟（`--ttl-minutes` 可调）；`daily_update.ts` 默认 TTL 720 分钟并每 TTL/3 心跳续租（续租失败中止任务），信号退出时终止子进程、关 DB、释放锁；runner 切换阶段用 `maintenance_lock.py acquire`（`SWAP_LOCK_TTL_MIN` 默认 30 分钟，token 经 `ASTOCK_MAINTENANCE_LOCK_TOKEN` 环境变量释放，不出现在命令行）。运行时检查同一把锁，有效锁返回 `maintenance` 分类错误、期间不读历史库；过期锁（`expires_at <= now` 或不可解析且超过 2 小时）可回收，有效锁拒绝抢占（`daily_update.ts` 退出码 2）。`--dry-run` 只读预览、不加锁。
4. **写入顺序**：固定按 `STAGE_ORDER`：`calendar → daily → auction → pools → index → fund → derived → ref`（默认核心阶段，**不含 lhb**）；`--stages all` / runner `--mode all` 才包含 `lhb`；lhb 默认由独立 timer 在 17:20/18:35 运行。各阶段在事务内替换目标日；失败回滚保留旧数据。写完后统一校验、刷新元数据、释放锁/切换服务并检查 `/health`、`/health/ready`。
5. **写入权限**：历史库目录/文件归运行用户 `admin:admin`（目录 0700、文件 0600）；非 dry-run 写库由库/目录属主（`admin`）执行。runner 拒绝 root 运行（除测试 `RUNNER_ALLOW_ROOT=1`），并校验库/目录属主、0600/0700 权限、API token 与 TDX key 文件 0600、非符号链接、磁盘余量；手工维护仍按 `deploy/README.md` §5 停服/备份/加锁协议（可由 `admin` 或 root）。
6. **表级完成水位（定稿判定前置）**：每日维护在写完每张池表/LHB 表（`zt_pool` / `zb_pool` / `dt_pool` / `lhb_events` / `lhb_seats` / `lhb_institution`，以及存在时的 `yzt_pool`）后，必须为该表写入表级完成水位。实现为 `astock_schema.ts` 的 `markTableComplete`：写 `dataset_catalog.date_max`（该表无目录行时先补行）与 `build_info` 的 `<table>_date_max` / `complete_until_<table>`，并写 `<table>_complete_at` / `_complete_batch_id` / `_complete_source` 审计键（不参与覆盖匹配）；值只增不减，**零行日期（零跌停日、无龙虎榜日、空涨停/炸板池等）也可标记完成**。**绝不写**无表名全局键（如 `last_complete_date`）或 `backfill_YYYYMMDD_*` 批次键；它们不会扩展任何池表/LHB 表覆盖。`daily_update.ts` 各阶段在成功（含零行日终确认）后调用它；未写表级水位时，表尾/当日零行只会保持未覆盖并走实时 provisional，不会进入 DB 定稿。该约定已实现并离线测试通过；2026-12-30 晚已迁移并执行首次维护，各池/LHB 表水位已写至 2026-12-30（见 §3.1、§5.6）。

### 5.2 已实现的入口、阶段与时间表

| 入口 / 时间（北京时间） | 命令 / 单元 | 模式与阶段 | 行为 | 状态 |
|---|---|---|---|---|
| 手动 CLI（维护窗口，任意时间） | `node scripts/astock/daily_update.ts --db <path> [--date D \| --start D1 --end D2] [--stages ...] [--dry-run] [--force] ...` | 默认 `calendar,daily,auction,pools,index,fund,derived,minute,ref`；`--stages all` 含 `lhb` | 直接对 `--db` 指定库执行（先取维护锁、首次写库前备份；`--dry-run` 只读不加锁不取数）；默认日期按本地 `trading_calendar` 推断：今天在日历且北京 ≥15:05 取今天，否则取今天之前最近已完成交易日（日历为空/无已完成交易日则退出 2）；`--start/--end` 补缺窗口（含边界，上限 `--max-window-days` 默认 15 自然日）；`--force` 强制重取（auction 仍不覆盖已有有效竞价）；`--backup-dir` / `--no-backup`；`--fund-codes` / `--fund-codes-file`；`--work-dir`；`--fetch-fixture-dir`（测试/离线）；`--now` 覆盖时间 | 已实现并离线测试通过；**真实库未执行** |
| 手动 runner | `scripts/astock/daily_update_runner.sh --mode core\|lhb\|all\|dry-run\|check [--no-swap] [--force] [--keep-staging]` | core = 默认核心阶段；lhb = `calendar,lhb`；all = `all`；dry-run/check 只读 | 以 `admin` 运行；只读计划（最近 `BACKFILL_WINDOW_DAYS=7` 天窗口；核心 15:05 前、lhb 17:05 前窗口结束日回退到昨天）→ staging 副本更新（`umask 077`，显式清除 `ASTOCK_HISTORY_LOCK_FILE`）→ 摘要/校验（`validation.status` 只接受 `ok`/`warn`）→ 有实际变更才短暂停服/指纹复核/生产锁/备份 rename/staging rename/权限/fsync/释放锁/启动 → 轮询 `/health`（200 且 `ok:true`）与 `/health/ready`（200、`ok:true`、`status` 为 `ready` 或 `degraded`）→ 任一步失败自动回滚并输出恢复指引；失败不改生产库；`lhb` 模式仅 `not_ready` 时退出 0 等 18:35；`--no-swap` 只验证不切换；`--keep-staging` 保留副本；生产库指纹（`dev:inode:size:mtime`）复核防外部写入被覆盖；runner flock 防并发（lhb 单元 `RUNNER_LOCK_WAIT_SEC=900`）；退出码 0/2/3/1 | 已实现并离线测试通过；**未对真实库执行** |
| systemd timer（核心维护） | `deploy/ashare-review-workbench-daily-update.timer` → `.service`（ExecStart `daily_update_runner.sh --mode core`） | 默认核心阶段 | Mon..Fri 19:00:00 Asia/Shanghai；`Persistent=true`；`RequiresMountsFor=/mnt/storage /mnt/storage/projects/ashare-review-workbench`；`UPDATE_TIMEOUT_SEC=10800`、`TimeoutStartSec=5h`、`TimeoutStopSec=5min`；service 无 `[Install]`，只 `enable` timer | **已安装并启用（2026-12-30，下次 2026-12-31）** |
| systemd timer（龙虎榜） | `deploy/ashare-review-workbench-daily-lhb.timer` → `.service`（ExecStart `daily_update_runner.sh --mode lhb`） | `calendar,lhb` | Mon..Fri 17:20:00 与 18:35:00 Asia/Shanghai；`Persistent=true`；`RUNNER_LOCK_WAIT_SEC=900`、`UPDATE_TIMEOUT_SEC=3000`、`TimeoutStartSec=2h`、`TimeoutStopSec=5min`；只 `enable` timer | **已安装并启用（2026-12-30，下次 2026-12-31）** |
| 现有 orchestrator 调度 | `orchestrator/src/finance/schedule.ts` | `shortline_premarket` 09:05、`shortline_close_fetch` 15:35、`close_digest` 15:40、`watch_changes` 16:15、`verdict_due` 16:30；后台预热 `prewarm.ts` | 只写 `.local/data.sqlite3` 快照，**不写 `astock.db`**；不承担每日历史维护 | 当前已实现（不变） |

**阶段明细（`daily_update.ts`，按 `STAGE_ORDER` 固定顺序执行；以下行为均已实现并离线测试通过，2026-12-30 已首次对真实库执行）：**

| 阶段 | 取数 / 计算（已实现） | 写入与表级水位 | 失败 / 缺口语义 |
|---|---|---|---|
| `calendar` | `daily_update_fetch.py` 直接调用 `sources.baostock_src.query_trade_dates`（`baostock_direct_queries` 未走 registry，已在 `needs_registration` 声明）；写入 `<=` 北京今天的交易日；补齐本地日历用于推断默认日期 | 事务插入缺失交易日（`source_id=baostock`），逐日 `markTableComplete('trading_calendar')`；已有行缺水位时补写水位 | 取数失败且本地日历未覆盖目标日 → `failed`；非交易日 → 其余阶段 `skipped(non_trading_day)`；dry-run 未覆盖日标 `planned` |
| `daily` | `baostock` 全市场：`query_all_stock` + `query_stock_basic` + 不复权日 K（`query_history_k_data_plus`）；ST/停牌/换手/估值/复权因子按 baostock + 既有口径；新浪日 K 备源未登记 | 事务内 `DELETE` 目标日 + 批量 `INSERT`（价格不复权，写 `source_id`/`batch_id`/`fetched_at`/`missing_reason`）；成功后 `markTableComplete('daily')` | 已有目标日行、完成水位且无 basic 缺失行 → 跳过；已有行缺水位 → 补水位跳过；`partial`/空结果/构建不完整 → `failed` 保留旧数据、不写水位；个别 basic 失败不阻塞但记 `daily_basic_missing` gap，写保守涨跌停规则 |
| `auction` | 无可靠竞价源：按 `daily` 目标日网格建行（`source_id=daily_grid`、`derived_from=min1.0930/1500`、`rule_version=auction-v2`），8 个竞价字段 NULL + `flags=source_gap` / `suspended;source_gap`、`missing_reason` | 事务内插入缺失行；**永不覆盖已有有效竞价**（`--force` 也只重写无效/缺行）；成功后 `markTableComplete('auction')`（即使全为 `source_gap`） | `daily` 无目标日网格 → `failed`；已有有效值保留；无缺失行 → `skipped(no_missing_rows)`；竞价缺口仍为已知（§6.2） |
| `pools` | 通达信 MCP：`tdx_screener(message=涨停/炸板/跌停, rang=AG, pageSize=100, 自动翻页)`；需 `TDX_API_KEY`/`TDX_MCP_API_KEY`；北交所行剔除并记 `change_log`；表内保留 ST；价格按 `daily` 校验/回填，纠正写 `change_log`（按目标日去重追加） | 事务内按目标日替换 `zt_pool`/`zb_pool`/`dt_pool`；成功后分别 `markTableComplete` 三表（含零跌停/空池日期） | 缺 TDX key 直接 `failed`（不伪造）；`partial`/构建错误 → `failed` 保留旧数据；`daily` 无目标日 → `failed`；三表均已带水位完成 → `skipped(already_complete)` |
| `index` | 10 个指数（`INDEX_SPECS`）；腾讯 `tx_kline` 主、同花顺 `ths_kline` 备；北证 50（899050）`prefer=ths` 只用同花顺；`pre_close` 取返回前一行或库内前收，`pct_chg`/`amplitude` 缺失留 NULL + `missing_reason` | 事务内按目标日/代码替换 `index_daily`；10 只齐全才 `markTableComplete('index_daily')` | 缺任何一只 → `partial`（全缺 `failed`），不写完成水位；历史回填未实现 |
| `fund` | 基金代码清单来自 `--fund-codes`/`--fund-codes-file`、`ASTOCK_FUND_CODES`/`ASTOCK_FUND_CODES_FILE` 或默认 `~/.config/ashare-review-workbench/fund_codes.txt`；`none` + `qfq` 双口径；腾讯 `tx_kline` 主、同花顺 `ths_kline` 备；腾讯成交量（手）×100 换算为份 | 事务内按目标日×(代码, 复权口径) 替换 `fund_daily`（`status=ok/partial`，缺失字段 `missing_reason`）；全部齐全才 `markTableComplete('fund_daily')` | 未配置基金代码 → `skipped(fund_codes_not_configured)` + gap（不视为失败）；部分缺失 → `partial` 不写水位；错误信息脱敏、不打印基金代码 |
| `derived` | `market_breadth` 由 `daily` 重算两个 caliber（`hs_a_ex_st` / `hs_a_incl_st`，`rule_version=breadth-v1`，`up_ratio` 分母 0 留 NULL）；`app_daily_readings`/`app_settled_pool` 调用 `history_precompute.ts` 的 `buildShortlinePrecomputed`（`declaredMax` 取 `zt_pool`/`zb_pool` 表级水位，`preserveExistingOk=true`） | 事务内替换目标日 `market_breadth` 并 `markTableComplete('market_breadth')`；app 表仅在 `app_daily_readings.status=ok` 且未被 `preserveExistingOk` 保留时写 `app_daily_readings`/`app_settled_pool` 表级水位 | `daily` 或 `pools` 失败 → `failed` 不写（保留旧值）；池表覆盖不足/预计算未产出目标日 → `market_breadth` 照写，app 已有有效行保留、否则写 `status=partial` NULL 行（不伪造 0），阶段 `partial` 且不标 app 水位；`--force`/上游 dirty 时重算，否则已完成则跳过 |
| `lhb` | 东财数据中心 4 个报告（`RPT_DAILYBILLBOARD_DETAILSNEW` / `RPT_BILLBOARD_DAILYDETAILSBUY` / `RPT_BILLBOARD_DAILYDETAILSSELL` / `RPT_ORGANIZATION_TRADE_DETAILS`，经现有 `sources.eastmoney` source 函数，未走独立 registry 端点，已在 `needs_registration` 声明）；仅 A 股（B 股/可转债剔除）；重建 `lhb_reason_dim` | 事务内按目标日替换 `lhb_events`/`lhb_seats`/`lhb_institution`，全表聚合更新 `lhb_reason_dim`；成功后分别 `markTableComplete` 三张 LHB 表 | 今日 17:05 前 → `not_ready`（不写）；今日 17:05–`--lhb-finalize-hm`（默认 18:30）源返回空事件 → `not_ready`；日终 18:30 后或历史日空结果 → 确认零行并写三表水位（不写零行）；源空但库内已有该日行 → `failed` 保留旧数据；默认核心不含 lhb，需 `--stages all`/`--stages lhb` 或 runner `--mode lhb` |
| `ref` | 东财三池 `em_zt_pool`/`em_zb_pool`/`em_dt_pool`（经 `sources.eastmoney`）；`ref_eastmoney_daily` 端点未登记（`eastmoney_daily_kline_ref_endpoint`） | 事务内按目标日×池类型替换 `ref_eastmoney_pool`（保留 `raw_json`/`raw_ref`/`source_id`/`endpoint`/`fetched_at`/`batch_id`/`missing_reason`；`is_st` 按名称含 ST、`market` 按代码前缀推断）；`ref_eastmoney_daily` 不写入并上报 gap | 三池全成功 → `ok`（`ref_eastmoney_daily` 缺口只记 gap，不影响主表/退出码）；池部分/全部失败 → `partial`/`failed`（计入 CLI 退出码 3，runner 不切换）；参考层不参与主表统计/完成水位 |
| 校验与收尾（pipeline） | `validateTargetDates`：重复主键、未来日期行、期望表级完成水位、`daily` 有行、关键表行数相对上一交易日异常（`row_count_outlier`/`zero_rows_after_nonzero`/`row_count_spike`） | 缺口按 `<date> <stage> 更新缺口` upsert 到 `data_notes`（section=`daily_update`；重跑无缺口时删除本次跑过阶段的旧条目）；成功阶段后 `refreshDatasetCatalog` 刷新 `dataset_catalog` 的 rows/date_min/date_max（池/LHB 等受水位保护表取 max(实际, 水位)，零行不回退）；**不自动改 `field_provenance`，也不更新 `build_info.built_at`** | validation `failed` → CLI 退出码 3；有 `failed`/`partial`/`not_ready` 阶段 → 退出码 3；参数/环境/锁被占用 → 2；致命（schema/IO 等）→ 1；事务失败回滚保留旧数据 |

> 结果摘要为 JSON（stdout，诊断日志写 stderr），包含 `dates`、`stages_requested`、`results`（各阶段 `status`/`rows_written`/`gaps`）、`validation`、`needs_registration`、`backup`、`migration`、`exit_code` 等；`--fetch-fixture-dir` 仅用于离线测试，不联网。

### 5.3 幂等、缺口与失败语义（已实现）

- **幂等**：目标日阶段以事务 `DELETE` 目标日 + 插入（或按日替换）实现；重复执行同一天结果一致；已完成且带表级完成水位的阶段默认跳过（`--force` 强制重取；auction 永不覆盖已有有效竞价）；runner 的窗口/幂等保证机器或服务停机后只补最近缺失交易日（`BACKFILL_WINDOW_DAYS` 默认 7，范围 1..60）。
- **不填 0**：缺失保持 NULL + `missing_reason`/`flags`/`status=partial`；auction 无源写 `flags=source_gap`；池表覆盖不足时 app 表不伪造 0（已有有效行保留，否则写 `status=partial` 的 NULL 行）；零跌停日无行属正常；未来日期在参数校验阶段直接拒绝（退出 2）。
- **缺口记录**：阶段失败/缺失/未配置/未登记端点写入结果 `gaps` 并 upsert `data_notes`（section=`daily_update`）；`needs_registration` 在摘要中声明（`baostock_direct_queries`、`sina_daily_kline_endpoint`、`eastmoney_lhb_fullmarket_registry_endpoint`、`eastmoney_daily_kline_ref_endpoint`）；对主表值的纠正写 `change_log`（旧值、新值、来源、规则、时间），不静默覆盖。
- **参考层隔离**：东财三池进入 `ref_eastmoney_pool`（主表统计/完成水位不采用；仅 Web 三池展示时作为缺失字段的展示层补齐源，独立表读取、逐字段标明来源，不回写通达信池表）；`ref_eastmoney_daily` 端点未登记留缺口；主表 `zt_pool`/`zb_pool`/`dt_pool` 不因参考层变化；参考池失败会使 `ref` 阶段 `partial`/`failed` 并计入退出码 3（runner 不切换）。
- **来源元数据**：每次写入保留 `source_id`、`endpoint`、`fetched_at`、`batch_id`、`raw_ref`（参考表另有 `raw_json`）；维护后刷新 `dataset_catalog`（rows/date_min/date_max）并 upsert `data_notes` 缺口；**不会自动更新** `field_provenance` 或 `build_info.built_at`（元数据同步滞后仍按 §6.2 人工核对）。
- **表级完成水位**：每张池表/LHB 表（含零行日期）成功后写 `markTableComplete`；零行但不写水位 → 保持实时 provisional（安全但不定稿），不伪造 0；无表名全局键或 `backfill_*` 批次键不扩展覆盖。
- **备份与切换失败**：CLI 首次写库前备份失败 → 致命退出（不写库）；runner staging 更新失败/校验失败/摘要无法解析 → 不切换，生产库与服务保持原样；切换阶段停服/加锁/指纹不一致/rename/启动/健康检查失败 → 自动回滚到备份并重启校验，回滚失败输出恢复指引；停服后最终未确认服务 active 时不记 `rollback_complete=1` 并标 `service_left_stopped=1`。
- **频控与抓取纪律**：取数 helper 只调用 data-access 已登记的源函数/统一请求层（`sources.*` + `capture`/`PoliteSession`），不新造 HTTP；按 host 限速/退避；携带 API key 的请求直连；不打印/落日志密钥；fund 代码脱敏；子进程超时由 CLI/runner 管理。

### 5.4 相关脚本（入口与用途）

| 脚本 | 用途 | 与每日维护的关系 |
|---|---|---|
| `scripts/astock/astock_schema.ts` / `schema_migrate.ts` | 7 张新表的 DDL、幂等迁移（只 `CREATE TABLE/INDEX IF NOT EXISTS` + 补缺失 `dataset_catalog` 行，不改已有 19 表数据/结构、不写日期水位）、`markTableComplete`；`schema_migrate.ts --db <path> [--dry-run] [--json]` 必须显式 `--db`，非 dry-run 自行获取/释放维护锁（默认 TTL 240 分钟） | 每日维护首次在 staging 上自动迁移；手工迁移须在维护窗口停服/备份后执行，不要对运行中的服务旁真实库直接执行 |
| `scripts/astock/daily_update.ts` | 每日维护 CLI：9 个阶段（默认核心不含 lhb）、默认日期/窗口、幂等、维护锁 TTL 720 分钟 + 心跳、首次写库前备份、dry-run、退出码 0/2/3/1、`needs_registration` 声明 | 每日维护主入口；runner 在 staging 上调用它（传 `--no-backup`，备份由 runner 负责） |
| `scripts/astock/daily_update_pipeline.ts` / `daily_update_stages.ts` / `daily_update_util.ts` / `daily_update_fetch.ts` / `daily_update_fetch.py` / `daily_update_types.ts` | 阶段调度/日期推断/校验/元数据刷新；各阶段实现；取数 helper（Python，调 data-access 已登记源函数）；类型与常量 | CLI 的内部实现；不单独作为日常入口 |
| `scripts/astock/daily_update_runner.sh` / `daily_update_runner_json.mjs` | staging 副本更新 + 短暂停服原子切换 + 健康检查 + 自动回滚 + 备份保留 + 状态/日志；JSON 摘要解析小工具（不依赖 jq，只输出受控 key） | 生产 timer / 手动维护主入口；以 `admin` 运行，拒绝 root |
| `scripts/astock/maintenance_lock.py` / `maintenance_lock.ts` | 维护锁 `status`/`acquire`/`release`（token 校验、`--force`、过期锁回收、环境变量 token 释放；py 默认 TTL 240 分钟，ts 默认 TTL 720 分钟 + 心跳续租） | 维护窗口统一加锁/释放工具；runner 切换阶段用 py 版本 |
| `scripts/astock/backfill_20261228.py` | 2026-12-25/2026-12-28 一次性补录（`fetch`/`write`/`verify`/`all`），写入前备份、写入时自动获取维护锁；`write` 仅针对目标日期 | 历史一次性补录，不是每日自动维护 |
| `scripts/history/build_duckdb_shortline.ts` | 在 DuckDB 副本/维护窗口幂等生成 `app_daily_readings`/`app_settled_pool`（真实库未写入） | 手工/备用生成入口；每日维护 `derived` 阶段已内置 `buildShortlinePrecomputed` |
| `scripts/history/archive_pack.py`、`backfill_etf.py`、`build_derived.py`、`refresh_history.py`、`check_history.py`、`gap_report.py` | 旧 `.local/history` v2 包/derived/backfill 的归档、补全、体检与缺口评估 | 旧回退资产与历史实施记录，不是当前 DuckDB 主库的每日维护入口 |

### 5.5 首次上线与验收顺序（尚未执行）

1. **只读检查**：`scripts/astock/daily_update_runner.sh --mode check`、`--mode dry-run`（不复制、不停服、不发请求、不写盘）；可选只读预览迁移：`node scripts/astock/schema_migrate.ts --db /mnt/storage/data/astock/astock.db --dry-run`。
2. **首次真实执行（维护窗口批准后）**：手动 `scripts/astock/daily_update_runner.sh --mode core`（或 `sudo systemctl start ashare-review-workbench-daily-update.service`）。staging 首次运行会自动迁移 7 张新表；成功且校验通过才切换生产库。确认 `status=swapped`、备份存在、`/health` 与 `/health/ready` 正常。
3. **龙虎榜验收**：17:20 后 `--mode lhb`（或等 18:35 日终）；`not_ready` 退出 0 属约定，18:35 再次执行可确认零行并写水位。
4. **启用 timer**：按 `deploy/README.md` §9.4 安装并 `enable --now` 两个 timer（只 `enable` timer，service 是 oneshot）；先停 timer 才能回滚/清理/恢复；运行变量、恢复指引与人工回滚步骤见 `deploy/README.md` §9.2/§9.6/§9.7。
5. **状态更新条件**：真实库迁移/首次维护验收通过并记录后，才可把本文件相关状态改为“真实库已迁移/生产已启用”。2026-12-30 晚已完成首次迁移与维护（§5.6），迁移与数据写入状态已更新；systemd timer 已于 2026-12-30 安装/启用（下次 2026-12-31 触发）。


### 5.6 2026-12-30 首次真实维护记录

2026-12-30 晚按维护窗口约定通过 `daily_update_runner.sh` 对真实库执行了首次迁移与补齐（全部走 staging 副本 + 原子切换/健康检查，备份保留在 `/mnt/storage/data/astock/`）：

1. **core（跳过 index）17:35–18:33**：因当日中证北证 50 日线尚未发布，使用人工运维参数 `DAILY_UPDATE_STAGES_OVERRIDE="calendar,daily,auction,pools,fund,derived,ref"` 跳过 `index` 阶段；完成 7 张新表迁移、12-29/12-30 的 `daily`（各 5,225 行）/`auction`/`zt_pool`/`zb_pool`/`dt_pool`/`derived`/`ref_eastmoney_pool`；`status=swapped`，备份 `astock.db.bak-20261230-183255`。
2. **lhb 18:33–18:35**：`--mode lhb` 写入 12-29/12-30 的 `lhb_events`/`lhb_seats`/`lhb_institution` 并重建 `lhb_reason_dim`；`status=swapped`，备份 `astock.db.bak-20261230-183534`。
3. **core（index 补齐）18:46–18:48**：中证官网北证 50 12-30 日线可用后正常执行 `--mode core`，仅 `index` 阶段写入 12-24..12-30 共 50 行（10 只指数/日；北证 50 由中证官网 `index_daily` 兜底）；`status=swapped`，备份 `astock.db.bak-20261230-184810`。
4. **迁移后新表行数**：`index_daily` 50、`fund_daily` 0、`market_breadth` 10、`app_daily_readings` 5、`app_settled_pool` 222、`ref_eastmoney_pool` 485、`ref_eastmoney_daily` 0；主表 `daily`/`auction` 各 8,119,401 行，最新 2026-12-30。
5. **发布时间实测**：探测日志在 `.local/state/daily-update/publication-timeline-20261230.log`（17:21 baostock 12-30 仍为空；17:31 baostock 已可用；17:33 中证 899050 12-30 仍不可用；18:33 已可用）。据此 core timer 模板由 **16:05 调整为 19:00**（lhb 仍 17:20/18:35），避免因当日数据尚未发布而必败；**timer 已于 2026-12-30 安装/启用（下次 2026-12-31 触发）**。
6. **代码修复**：`daily_update_fetch.py` 为北证 50 增加中证官网 `index_daily` 兜底（窄窗口取目标日及前收）；`daily_update_stages.ts` 的 `ref_eastmoney_pool` 按代码去重；`daily_update_runner.sh` 增加人工运维用 `DAILY_UPDATE_STAGES_OVERRIDE`；相关 Python/TS 测试通过。

---

## 6. 已知数据缺口（截至 2026-12-30 只读核对）

### 6.1 结构性缺口

1. **5 张新业务表已于 2026-12-30 迁移并部分写入**：`index_daily`（50 行，12-24..12-30）、`market_breadth`（10 行）、`app_daily_readings`（5 行）、`app_settled_pool`（222 行）、`fund_daily`（0 行，未配置基金代码）；7 张新表合计使真实库为 26 张表。运行时只有 `app_daily_readings` / `app_settled_pool` 有读取与回退现算（现已存在数据，缺数仍自动回退 `computeDuckDay` / settled 现算）；`index_daily`、`market_breadth` 当前没有运行时读取代码；`fund_daily` 仅 `history_store.readBackfillKline` 会尝试发现本表，且当前仅测试调用。
2. **`ref_eastmoney_*` 参考/审计层已迁移（2026-12-30）**：`ref_eastmoney_pool` 已写入 12-24..12-30 共 485 行（东财三池原始快照，按代码去重）；`ref_eastmoney_daily` 因东财个股日 K 参考端点未登记仍为 0 行。参考层不参与默认展示/统计与完成水位。
3. **旧 `.local/history` 资产尚未退役**：`pack-20261224-v2`、`derived.sqlite3`、`backfill.sqlite3` 仍是 `ASTOCK_HISTORY_DB` 未设置时的回退；方案 §3.2 的清理尚未完成。
4. **每日维护已对真实库执行一次，timer 已于 2026-12-30 安装/启用**：`daily_update.ts` + `daily_update_runner.sh` + `deploy/ashare-review-workbench-daily-{update,lhb}.{service,timer}` 模板与离线测试已就绪；2026-12-30 晚已通过 runner 完成迁移、12-29/12-30 补齐与原子切换（§5.6），真实库主表最新 2026-12-30。`orchestrator` 调度仍没有写 `astock.db` 的任务（`shortline_close_fetch` 只写本机快照）。systemd timer 已于 2026-12-30 安装/启用（core 19:00、lhb 17:20/18:35，下次 2026-12-31）。
5. **真实库全量压测/离线依赖审计未完成**：方案 §13.5 记录的真实库大查询延迟、并发页面负载、维护窗口切换耗时与离线依赖审计仍待执行；当前 256MB / 2 threads 为保守默认值。
6. **表级完成水位维护约定（已实现；2026-12-30 首次真实维护已写入）**：定稿判定只认表级完成水位（`dataset_catalog.date_max` 对齐该表，或 `build_info` 的 `<table>_date_max` / `complete_until_<table>` 等表级键）；无表名全局键与 `backfill_YYYYMMDD_*` 批次键不扩展任何池表/LHB 表覆盖。`astock_schema.ts::markTableComplete` 已实现（零行日期可标记、只增不减、附带 `<table>_complete_at`/`_complete_batch_id`/`_complete_source` 审计键），`daily_update.ts` 各阶段成功后调用；当前池/LHB 表表级日期已写至 2026-12-30（含 12-29/12-30 两日）。另：`build_info.built_at` 为 2026-12-28T15:04:36+08:00；`daily_update` 不更新 `built_at`，不能据 `built_at` 判断当日最新补录/维护状态。

### 6.2 数据空值与覆盖缺口

| 缺口 | 核实结果 | 影响与处理 |
|---|---|---|
| `auction` 竞价字段缺失（已大部分回补，2026-12-31） | 回补前：2026-08-07 之后无竞价值，2026-08-10..2026-12-28 共 95 个交易日全 NULL；2024-01-02..2026-03 开盘竞价仅约 42%（`open_auction_mixed_with_continuous`）。**2026-12-31 回补后**：2024-01-02..2026-12-10 开盘竞价改用 `lixg94/tdx-auction` 09:25 快照覆盖纠正；2026-08-07..2026-12-28 收盘竞价由 `CryUshio/ashare-market-base` 15:00 柱补齐；2026-12-11..2026-12-28 开盘竞价由其 09:30 柱补齐（腾讯区间，科创板量额已 ÷100）。**2027-01-01 `minute` 阶段回补 12-29..31**：12-29 5,138 行 / 12-30 5,140 行 / 12-31 5,219 行有值（含 12-31 77 只 ST 用腾讯 m1 近似）；剩余 12-29 78 只 / 12-30 77 只 / 12-31 8 只 ST 竞价为空；停牌/无成交/`no_1500_bar` 等历史个别行保持 NULL | 个股复盘（`stock_review`）竞价金额列直接读 `daily`/`auction`，覆盖至 2026-12-31（ST 残留按缺口返回 null 并提示，不填 0）；`stock_review_chart` 竞价金额优先读 `daily` 同源字段（回补校正值），仅在 `daily` 缺失时才用分钟 09:30 / 15:00 柱反推；详见 §6.4 |
| `dt_pool.流通市值` 缺失 | **19,490/19,556 行 NULL**：2024 年 7,790/7,790、2025 年 5,966/5,966、2026 年 5,734/5,800 为空；2026-12-25 有 66 行值；2026-12-28 新增 59 行全 NULL。方案 §11.5 的“59 行 NULL”仅指 12-28 新增行 | 跌停池流通市值相关分析仅个别日期有值；保持 NULL，不填 0 |
| 真实库最新数据与迁移状态（2026-12-30 晚更新） | 真实库 26 张表（19 原有 + 7 新表）；`daily`/`auction`/三池/龙虎榜最新 2026-12-30（12-29/12-30 已入库）；`index_daily` 50 行、`market_breadth` 10 行、`app_daily_readings` 5 行、`app_settled_pool` 222 行、`ref_eastmoney_pool` 485 行；`fund_daily`/`ref_eastmoney_daily` 0 行；systemd timer 已于 2026-12-30 安装/启用（下次 2026-12-31） | 首次迁移与 12-29/12-30 补齐已完成（§5.6）；后续每日增量由 timer 自动执行 |
| 每日维护取数登记/配置缺口（`needs_registration`） | ① 新浪 A 股日K备源端点未在 `datasources/registry.json` 登记（`sina_daily_kline_endpoint`），`daily` 当前只有 baostock 主源、无备源；② 东财全市场龙虎榜事件/席位/机构报告未登记独立 registry 端点（`eastmoney_lhb_fullmarket_registry_endpoint`，现走已有 source 函数，存在参数/端点漂移不自动暴露的风险）；③ baostock 直连查询未全部走 registry/fetch_endpoint（`baostock_direct_queries`）；④ 东财个股日 K 参考端点未登记（`eastmoney_daily_kline_ref_endpoint`）；⑤ 本机未配置基金代码文件（默认 `~/.config/ashare-review-workbench/fund_codes.txt` 不存在），`fund` 阶段会 `skipped(fund_codes_not_configured)` 并记缺口 | 补齐登记/配置后再放宽依赖；未配置时 `fund` 跳过不算失败；LHB 直连风险与端点漂移风险保留在维护摘要 `needs_registration` 中，不静默忽略 |
| 19 只股票 `adj_factor` 差异 | 19 只股票截至 2026-12-24 的 `adj_factor` 全为 1.0，但 `baostock` 全历史 `backAdjustFactor > 1`；增量沿用 1.0 以保持连续，未改历史；代码明细见 `data_notes` id 27 | 这些股票的复权/环比在未重算历史因子前可能有偏差；如需修复须单独重算历史复权因子并记录 |
| 分钟数据缺口（已大部分回补，2026-12-31） | 回补前：`min1`/`min5` 覆盖 2020-01-02..2026-08-07，且 2026-08-07 仅上午 10:21 前约 52 根；2026-08-10..2026-12-28 无数据。**2026-12-31 回补后**：`CryUshio/ashare-market-base` 1 分钟线按本地 schema 写入 `minute/min1|min5/year=2026/part-cryushio-YYYYMM*.parquet`，覆盖 2026-08-07 10:22..2026-12-28（过滤为沪深 A 股；5m 按本地 09:35 含 09:30..09:35、15:00 含 14:56..15:00 规则聚合；科创板 2026-11-04..12-27 量额 ÷100 修正）。**2027-01-01 `minute` 阶段回补 12-29..31**（`part-ths-YYYYMMDD.parquet`）：12-29 5,138 只 / 12-30 5,140 只 / 12-31 5,219 只，每只 241 根 min1 / 48 根 min5；剩余 12-29 78 只、12-30 77 只 ST 无分钟，12-31 的 77 只 ST 为腾讯近似；2026-08-07 旧 5m 10:25 桶仍为旧 part 的部分桶（新 part 从 10:30 起） | 个股复盘图表优先读本地 Parquet（覆盖 2020-01-02..2026-12-31，仅本地缺失（主要为 ST）时按需 `ths_kline` m1/m5 并缓存）；2026-08-07 之后本地已可用，分时联动不再因 08-07 半日数据返回 `no_data`（2026-12-31 写入后已验证）；回补质量注记见 §6.4；12-29/30 全市场分钟回补需另找源，单股可用同花顺 m1 |
| 指数/ETF 历史与当前表（2026-12-30 已迁移） | `index_daily` 已迁移并写入 12-24..12-30 共 50 行（腾讯 `tx_kline` + 北证 50 中证官网 `index_daily` 兜底）；`fund_daily` 已迁移但 0 行（未配置基金代码）；**历史多年导入仍未实现**；`data_notes` id 25 记录本机旧 `.local/history` 无 `index_cache`/`backfill` | 指数仅 12-24..12-30 有数据；ETF/LOF 历史与每日增量仍不可用；每日复盘 `trend` 与持仓 ETF 盈亏仍依赖外部/旧数据；运行时读取尚未接入 |
| 市场广度/派生表（2026-12-30 已迁移/写入） | `market_breadth`（10 行）、`app_daily_readings`（5 行）、`app_settled_pool`（222 行）已写入 12-24..12-30；运行时 `app_daily_readings` / `app_settled_pool` 优先读表、缺数回退现算，`market_breadth` 仍无运行时读取代码；旧 v2 `meta_daily` 广度字段只覆盖 84/480 天且为乐咕口径，不能冒充新库 | 历史每日复盘广度块仍不可由 DB 定稿（运行时未接 `market_breadth`）；派生行仅 12-24..12-30；`market_breadth` 仍需接入运行时读取 |
| `zt_pool` 字段空值 | `板型` 2025 年 2,525 行、2026 年 6,986 行为 NULL/空（原包缺失）；无“所属行业”列 | 板型统计需保留空值/partial；行业可用 `stock_industry` 映射，不编造 |
| 个股/行情属性类缺口 | `daily` 估值字段仅 2026-09-28..2026-12-30 有值（`pe_ttm`/`pb` 有值行约 329k）；`total_shares/float_shares/total_mv/float_mv/pe_static` 全 NULL；`boards`/`board_members`/`stock_industry` 当前快照无历史，同花顺成员 16 个板块截断；`stock_basic_attr.city` 全 NULL，7 只境外注册/CDR 无省份 | 估值/市值/历史行业归属不可全量依赖本库；快照字段标注 `snapshot_only=1`；不填 0 |
| 三池异常行 | `zb_pool` 20240613 `600647` 停牌异常行（名称空、涨跌幅 NULL，价格按日线 close 填）；`dt_pool` 20261225 `002689`/`600807` 为 12-24 停牌股，涨跌幅用 12-24 close 计算；零跌停日无行属正常（27 个交易日） | 按异常说明使用，不做无依据修正；已记 `data_notes`/`change_log` |
| `stock_industry` 有效期空档 | 证监会月度快照 `valid_from` 最晚到 2026-09-24（`valid_to=2026-09-24`）；当前快照 `valid_from` 为 2026-12-24/25 且 `valid_to` 为 NULL（只覆盖 12-24 起）；**2026-09-25..2026-12-23 无任何满足 `valid_from <= 日期` 且（`valid_to IS NULL` 或 `valid_to >= 日期`）的覆盖行**（只读查询覆盖 2026-09-25 与 2026-11-15 的行数均为 0）。2026-12-30 尝试回补：CryUshio/ashare-market-base 的 `stock_industry.parquet` 仅有 2026-11-20 单期快照（csrc/em，非逐日），本地 `sw_industry` 申万变迁史端点本次尝试失败且只有行业代码无名称/系统不同，均无法可靠还原该区间 5 套系统归属 | 这些历史日的行业映射缺失，`review_tiers` / 短线行业结构等会缺行业或未分类；不得用当前快照回填历史，保持缺口并标注 |
| `ths_hot_reason` 历史外部依赖 | 无 DB 表；`review_tiers` 的题材标签仍调用外部同花顺 `ths_hot_reason`（接受 `date`），历史日可得性取决于同花顺外部历史；`refresh` 只影响该外部缓存 | 历史日拿不到题材标签时只按行业分并记缺口，不伪装为 DB 定稿，不编造标签 |
| `review_tiers` 来源/口径文案（已修正，2026-12-30） | 历史日行业来自 `stock_industry`（按 `valid_from`/`valid_to`，同花顺 > 申万一级 > 证监会月度），实时日来自东财涨停池 `hybk`；已按历史/实时动态返回 `source`/`provisional`（`TIERS_SOURCE_HISTORY` / `TIERS_SOURCE_LIVE`，保留 `TIERS_SOURCE` 兼容别名），前端以服务端 `source` 为准（`tiersSource()`），提示词分别说明历史/实时行业来源；`stock_industry` 空档与 ST 口径/`ths_hot_reason` 外部源写入 `gaps`/`notes` | 文案缺口已修正；残留缺口仅为 `stock_industry` 2026-09-25..2026-12-23 空档（历史行业未分类/提示）与 `ths_hot_reason` 外部历史可得性（见本表相关行） |
| 龙虎榜页面视图读取席位/机构表 | `orchestrator/src/finance/lhb/` 新增 8 个只读视图（`lhb_daily` / `lhb_stock` / `lhb_seats` / `lhb_seat` / `lhb_seat_trades` / `lhb_seat_relations` / `lhb_pair` / `lhb_watch`），经 DuckDB 只读 `lhb_events` / `lhb_seats` / `lhb_institution`；席位详情的席位风格另只读 `daily` / `trading_calendar` 推导连板、触板与卖出配对（不写库）；`em_daily_dragon_tiger` 历史端点仍只读 `lhb_events`；`lhb_watch` 的关注席位写 `lhb_seat_watch` 台账 | 席位/机构明细已可在页面与视图接口读取；口径见 `orchestrator/src/finance/lhb/store.ts` 与 `seat_style.ts`（普通营业部按股票-日取 max 去重，汇总通道按源端标签去重求和，主事件优先单日原因、deal_ratio、trade_id；席位风格只使用单日榜（连续三日累计榜为区间金额不计入）、买入事件=进入买入榜且净买入、卖出事件=进入卖出榜且净卖出；买入手法=首板/反包·弱转强/一进二/二进三/高标接力(4 板及以上)/炸板·触板未封/半路追涨/低吸·其他/深水低吸·反核，附加一字/T字/换手板、地天板、20cm、次新、ST、同日双向榜；卖出节奏只统计买入后同股再次进入卖出榜且净卖出，20 个交易日内未观察单列，卖出日状态含大跌/跌停；分段粒度按数据跨度与样本密度自适应（半年/季度）；样本 <10 不归纳、10–19 仅观察、≥20 才判主导/混杂，稀有标签命中需 ≥10 次；`daily` 不含北交所，无日线记录单独计数未计入样本；拉萨/互联网开户集中席位与汇总通道标记混杂不给主导标签，风格变化分确认/待确认两级）；`lhb_seat_relations` / `lhb_pair` 支持 `window` 交易日窗口（默认 20、范围 1..60，按 lhb_events 实际交易日序列计数），`lhb_pair.shared_activity` 为共同股票池内两席位全部买卖活动（含卖出，只供复盘核对） |
| 零行表表级完成水位约定 | 定稿判定只认表级完成水位（`dataset_catalog.date_max` / `build_info` 表级键）；全局键与 `backfill_YYYYMMDD_*` 不扩展覆盖；表存在但 0 行或只有 `declaredMax` 无实际起点时不能判覆盖；`markTableComplete` 与 `daily_update.ts` 已实现并离线测试通过，2026-12-30 首次真实维护已为各池/LHB 表（含 12-29/12-30）写入表级完成水位 | 首次维护已执行；后续每交易日须继续为每张池表/LHB 表（包括零行日期）写水位；详见 §3.1、§5.6 |
| 元数据表自身滞后 | `dataset_catalog`：`build_info` 13 vs 实际 17、`change_log` 263,211/`date_max=20261225` vs 实际 263,393/20261228、`data_notes` 21 vs 实际 27；`data_notes` id 1/3 仍写 2026-12-25 截止；`build_info.built_at` 为 2026-12-28T15:04:36+08:00，早于同日 22:10 的补录批次（`backfill_20261228_at` 22:11:08） | 查询元数据时以实际 `count(*)`/`min/max` 交叉核对；覆盖判定不依赖 `built_at`，只认表级水位；下次维护/人工同步时修正元数据（`daily_update` 会刷新 `dataset_catalog` 的 rows/date_min/date_max 与 `data_notes` 缺口，但不更新 `built_at`/`field_provenance`） |
| 历史文档构建快照滞后 | `/mnt/storage/data/astock/README.md` 为构建时快照（写 2020-01-02..2026-12-25、旧行数、`build_astock_db.py` 重建命令；该脚本不在本仓库） | 只读参考，不作为当前库状态依据；以本文件与库内元数据为准 |

### 6.3 个股复盘页面（`/stock-review`）读取路径、缺口与补齐建议（2026-12-30）

- **表格**（`GET /view/stock_review`，`orchestrator/src/finance/shortline/stock_review.ts`）：只读 `astock.db`，不需要新建表。
  - 涨停 / 炸板 / 跌停池：`zt_pool` / `zb_pool` / `dt_pool`（`date='YYYYMMDD'`）为主，左连接 `daily` 取开高低收、量额、换手、振幅、量比、竞价字段；`ref_eastmoney_pool`（同日期 + 池类型 + 代码）补流通市值 / 总市值 / 行业 / 首尾封时间等缺失字段；`stock_industry` 申万一级（新浪）补行业；`zb_pool` 的昨日连板由前一交易日 `zt_pool.连续涨停天数 + 1` 推得。
  - 全市场：`daily` 中 `COALESCE(is_suspended,0)=0 AND pct_chg IS NOT NULL AND (pct_chg > 5 OR pct_chg < -5)`；严格大于 / 小于，正好 ±5.0 不纳入；`filter=up` 只取 `>5`，`filter=down` 只取 `<-5`。
  - 流通市值：`dt_pool.流通市值` / `ref_eastmoney_pool.float_mv` / `daily.float_mv` 优先；都缺失时按 `close × volume ÷ (turnover_rate / 100)` 推导并标 `float_mv_source=derived_turnover`。`daily.float_mv/total_mv` 绝大多数日期为 NULL，因此历史日多为推导值。
  - 竞价金额：来自 `daily.open_auction_amount` / `close_auction_amount`（与 `auction` 表同源）；2026-12-31 回补后覆盖到 **2026-12-28**，仅 2026-12-29/30 返回 null（`auction.covered=false` + 页面提示，不填 0）；历史停牌/无成交保持 NULL。
  - 三池历史从 2024-01-02 开始；更早日期三池为空集并在 `gaps` 说明（不是当天 0 家涨停）。`stock_industry` 的 2026-09-25..2026-12-23 空档会导致这些历史日行业缺失（现有缺口，不回填当前快照）。
- **图表**（`GET /view/stock_review_chart`，`stock_review_chart.ts` / `stock_review_minute.ts`）：
  - 日K：`daily` 最近 120 个交易日不复权原始价；完整覆盖 2020-01-02..2026-12-30。
  - 分钟线：日期 ≤ 本地分钟库最大日期（2026-12-28，回补后）优先 `read_parquet(minute/min1|min5/year=YYYY/part-*.parquet)`（含 `part-cryushio-*.parquet` 回补部分）；2026-12-29/30 或本地无行时按需调用登记端点 `ths_kline`（`period=m1|m5`，`start=end=date`），解析 `raw/extracted_ths_*.json` 后缓存到 `.local/stock-review/minute/<date>/<code>_<mode>.json`。实测同花顺 `m1` 可取 2026-12-30 的 241 根，但 2026-09-15 已超出深度（返回空/失败，回补后改读本地）；`m5` 同日可取 48 根。
  - 分时：用 1 分钟线绘制价格 + 累计 VWAP + 成交量；若 1 分钟缺失（如本地最后一日部分数据或 2026-08 中旬至 10 月的缺口），尝试用 5 分钟线近似并在 `resolution=m5` / `notes` 明示。
  - 竞价金额：分钟模式下优先取 `daily.open_auction_amount` / `close_auction_amount`（与 `auction` 表同源的回补校正值，`source=daily`）；仅当 `daily` 竞价值缺失且分钟序列同时含 09:30 与 15:00 柱时，才取这两根柱的 `amount` 反推（`source=minute_bars`；注意 09:30 柱在 Level-2/旧混合区间可能混入连续竞价，因此不能优先于 daily）。
  - **缺口**：2026-12-31 回补后本地分钟覆盖 2020-01-02..2026-12-28（2026-08-07 完整日由旧 part + `part-cryushio-20260807_0831.parquet` 拼接）；**仅剩 2026-12-29、2026-12-30 无本地分钟**（单股按需同花顺 m1 可取，回补方式见 §6.4）。
  - **分时联动**（`GET/POST /view/stock_review_linkage`，`stock_review_linkage.ts` / `stock_review_linkage_calc.ts`）：仅对涨停 / 炸板 / 跌停池，取池内全部个股当日 1 分钟线（本地优先，2026-12-28 前已由回补数据覆盖；12-29/30 及本地无行时按需同花顺 m1 并缓存）；程序计算 1 分钟收益的两两 Pearson 相关（正相关 r≥0.5 前 12 对、负相关 r≤-0.35 前 8 对，共同有效分钟 ≥60）、5 分钟聚合收益领先滞后（lag=±5/±10 分钟）、全池同步事件、行业 / 题材分组 3 分钟窗口同向异动、负相关对同分钟 / ±1 分钟反向异动（跷跷板）；有效 1 分钟收益 ≥60 的股票至少 2 只且占池 ≥50%，否则返回 `no_data`。AI 分 `sync` / `seesaw` / `summary` 三段写解读，数字与证据编号由程序核对，台账种类 `stock_review_linkage` 写入 `.local`（不写 `astock.db`），每次一版不覆盖旧版。回补后 2026-08-07 已有完整 241 根分钟线，可正常计算；2026-12-29/30 仍按需同花顺取数。
- **建议方案（2026-12-31 已执行回补；后续建议）**：
  1. 竞价字段：**已回补 2024-01-02..2026-12-28**（`scripts/astock/backfill_auction_minute.ts`，来源见 §6.4）；剩余 2026-12-29/30 及未来每日增量仍需接入稳定竞价源：建议在每日维护增加盘后 09:25/15:00 竞价采集（或复用有授权的数据源），写入 `auction` / `daily` 并保留 `source_id` / `flags`。
  2. 分钟数据：**已回补 2026-08-07..2026-12-28**（1m/5m Parquet）；建议把全市场 5 分钟线纳入每日收盘后维护，并每日增量落盘 1 分钟（或至少保留最近一档滚动窗口 + 每周归档）；2026-12-29/30 全市场分钟需另找源（单股可同花顺 m1）。
  3. 分时联动：2026-12-28 前已优先读本地分钟库，时延低；建议每日维护后预取热门池分钟缓存（覆盖 12-29/30 及未来日期），并在页面保留缺口提示。
  4. 历史行业空档：`stock_industry` 在 2026-09-25..2026-12-23 无有效覆盖；现有公开源（申万变迁史/单期快照）无法可靠还原这段时间的 5 套系统归属，暂保持缺口，等历史行业快照源或人工补录。

### 6.4 2026-12-31 竞价与分钟数据回补（新增外部数据集与口径）

> 回补脚本：`scripts/astock/backfill_auction_minute.ts`（默认 `--dry-run` 只读；`--minutes-only` 只读数据库、仅写缺失分钟 Parquet，可在服务运行时执行；`--write` 停服备份+维护锁后一次重写 `auction`/`daily` 并切换表，`--skip-minutes` 可跳过分钟写入；报告写 `<import-dir>/backfill_auction_minute_report.json`，本次 `/mnt/storage/data/astock/import/backfill_auction_minute_report.json`）。原始下载文件保存在 `/mnt/storage/data/astock/import/`（不进 git）。以下两个数据集均为 HuggingFace 社区公开数据集，属第三方整理/转发，**不是交易所官方源，许可与再分发条款未审核，仅限本机个人研究使用**；来源、口径与质量注记如下。

#### 6.4.1 `lixg94/tdx-auction`（开盘集合竞价 09:25 快照）
- 地址：`https://huggingface.co/datasets/lixg94/tdx-auction`；下载文件 `call_auction_YYYY-MM.csv.gz`（2020-01 至 2026-12，84 个文件约 128.5MB；本次回补 2024–2026 共 36 个文件约 60MB），保存在 `import/tdx_auction/`。
- 字段：`code`（如 `000001.XSHE` / `600000.XSHG`，仅沪深，无北交所）、`time`（`YYYY-MM-DD 09:25:00..09:25:09`，按日期部分取交易日）、`current`（开盘竞价成交价）、`volume`（股）、`money`（元）、`a1_v` / `b1_v`（竞价买一/卖一量，辅助字段，本次未使用）。
- 覆盖与核对：本次解析 2024-01-02..2026-12-10 共 3,609,648 行、5,329 个代码、无重复；全部能对应到本地 `auction` 网格。与本地既有值核对：2026-06-02 000001（10.98 / 523,100 / 5,743,638）与 2026-12-10 000001（12.05 / 1,048,400 / 12,632,220）均与本地/同花顺一致。
- 旧值冲突明细：本地原有开盘值 1,623,447 行中 1,439,067 行与 tdx 在容差内一致，**184,380 行冲突**——全部为旧 volume 与 tdx 不同（>0.5 股）且旧 `flags` 均未标 `open_auction_mixed_with_continuous`；其中 121,942 行成交额差 > max(1 元, 0.1%)（121,940 行旧额偏高、平均约 1.36 倍，3 行偏低），仅 2 行价格差 >0.005 元；按年 2024/2025/2026 分别为 58,789 / 52,468 / 73,123 行。典型：002465 2026-01-14 旧 98,264,776 股 / 2,615,808,256 元 vs tdx 45,842,720 股 / 1,220,333,206.4 元（价格同为 26.62，旧 09:30 柱混入首分钟连续成交）；000901 2024-01-02 旧 12,700 股 / 112,522 元 vs tdx 7,800 股 / 69,108 元。另 1,986,201 行旧开盘价为 NULL 由 tdx 补齐；冲突行已全部按 tdx 09:25 快照覆盖纠正，最终值以 tdx 为准。
- 用途与覆盖规则：2024-01-02..2026-12-10 的全部匹配行用其覆盖 `auction` 与 `daily` 的 `open_auction_price/volume/amount`（**不再只补空**）。其中本地原有开盘值 1,623,447 行里有 184,380 行与 tdx 差异超过 0.1%（多数是本地 1 分钟 09:30 柱在首分钟同价时混入连续竞价、但 flags 为空；例如 000901 2024-01-02 本地 12,700 股/112,522 元 vs tdx 7,800 股/69,108 元）。覆盖后清除 `open_auction_mixed_with_continuous` 等旧 open 标记、重算量比/额比；2024-01-02..2026-08-06 有历史收盘值的行 `source_id='tdx_auction+hf_neigezhu_1m'`、`derived_from='open:tdx_auction 09:25; close:min1.1500'`（无收盘值仅 `tdx_auction` / `open:tdx_auction 09:25`）；2026-08-07..2026-12-10 的收盘竞价由 CryUshio 15:00 柱补齐后 `source_id='tdx_auction+cryushio_ashare_market_base'`、`derived_from='open:tdx_auction 09:25; close:cryushio_1m 15:00'`。
- 局限：不含北交所；停牌/无竞价股票无行（保持 NULL）；没有收盘集合竞价；2026-12-11 及以后无数据；社区数据集无正式 README/许可说明。

#### 6.4.2 `CryUshio/ashare-market-base`（2026 年 1 分钟线，用于收盘竞价与分钟回补）
- 地址：`https://huggingface.co/datasets/CryUshio/ashare-market-base`；使用 `base/bars_1m/year=2026/month=08..12/part-0.parquet`（5 个文件约 2.9GB，`import/cryushio_1m/bars_1m_2026_08..12.parquet`；镜像下载 `hf-mirror.com`）。
- 字段（实际 schema）：`stock_code`(6 位)、`exchange`(SH/SZ/BJ)、`date`(DATE)、`datetime`(TIMESTAMP，K 线时刻，09:30 为当日第一根)、`open/high/low/close/volume/amount`(DOUBLE，不复权，volume 股、amount 元)。2026-08..12 分别 21/21/17/21/20 个交易日，32.1M/32.8M/26.8M/30.5M/25.2M 行（含 BJ）；按 `exchange IN ('SH','SZ')` 并 JOIN 本地 `daily` 当日在册非停牌股票过滤后与本地沪深 A 股（约 5194–5215 只）对齐。
- 数据集 README 声明的分段来源：2024-12-02..2026-08-07 10:21 为 `neigezhu/china-a-share-1min-ohlcv`（与本地原分钟库同源）；**2026-08-07 10:21..2026-11-03 由 Level-2 逐笔成交聚合**（深市撤单不计，价格 = 原始整数 ÷10000）；**2026-11-04..2026-12-28 使用腾讯 1 分钟线**（成交量通常手×100，成交额按 close×volume 估算；北交所无该段）。社区自述未暴露供应商审计链，仅作本机研究使用。
- 口径验证（本机实测）：
  1. `2026-08-06` 09:30 柱与本地 `auction.open_auction_*` 逐股完全一致（5166/5166 行价格/量/额均匹配）；15:00 柱与本地 `close_auction_*` 逐股完全一致（5193/5193 行）；由 1 分钟聚合出的 5 分钟线与本地 `min5` 2026-08-06 全天 249,312 行在收盘价/成交量/成交额上 100% 匹配（09:35 桶=09:30..09:35 共 6 根，15:00 桶=14:56..15:00，每日 48 根）。
  2. **Level-2 区间 09:30 柱不是纯开盘竞价**：2026-08-10..11-03 与 `tdx-auction` 09:25 对比，价格仅 94.2% 匹配、量约 90.0%、额约 91.5%（混入首分钟连续竞价，例如 08-10 000001 602,700 股/6,738,186 元 vs tdx 602,400/6,734,832；10-09 753,200/8,872,720 vs 750,800/8,844,424）。因此该区间的开盘竞价**只用 tdx-auction**，不用 CryUshio 09:30。
  3. **腾讯区间 09:30 柱为纯开盘竞价**：与 tdx 重叠的 2026-11-04..12-10 共 139,641 行，价格 100% 匹配、成交量 99.77%（139,321 行）、成交额 99.98%（139,607 行，平均相对差 8.3e-6）；修正科创板量额前约 88%。验证通过后用于 2026-12-11..12-28 开盘竞价。
  4. **科创板 688/689 成交量/额 100 倍问题**：腾讯区间 2026-11-04..2026-12-27，CryUshio 的科创板（`68` 开头）1 分钟 `volume`/`amount` 是本地日线总量的约 100 倍（如 688004 2026-11-04 09:30 4,331,500 股 vs tdx 43,315 股），`2026-12-28` 当天恢复 1 倍；回补时对科创板 2026-11-04..12-27 的 1 分钟与竞价量/额统一 ÷100，其余板块不变。已在全部回补数据中应用。
  5. 收盘竞价 15:00 柱：2026-08-06 与本地 100% 一致；抽检 2026-11-04 000001 为 11.74 元 / 1,666,871 股 / 19,569,065.54 元（同花顺 m1 收盘竞价 11.74 / 1,666,870 / 19,569,100，量差 1 股、额差 34 元），2026-12-10 为 12.09 / 1,069,500 / 12,930,255（同花顺 12.09 / 1,069,500 / 12,930,200，额差 55 元）。据此用于 2026-08-07..2026-12-28 的 `close_auction_price/volume/amount` 回补（该行已有 tdx 开盘值时 `source_id=tdx_auction+cryushio_ashare_market_base`，无 tdx 开盘值时 `source_id=cryushio_ashare_market_base`）。注：腾讯区间 09:30/15:00 单价格柱的成交额由 close×volume 估算，与交易所逐笔金额可能有分/元级舍入差；08-07..11-03 的 15:00 柱来自 Level-2 聚合，无独立同花顺对照（该段已超 m1 深度），按“14:57–15:00 为收盘集合竞价、无连续成交”的口径采用，并在报告中记录 15:00 柱单价格占比（约 77.7% high=low、88.3% close=high；非单价格主要因 bar 的 open/low 取到前一笔价格，close/volume 为竞价成交）。
  6. 2026-11-04..12-28 腾讯区间 1 分钟总成交量与本地日线相比个别日期少 0.2–0.8%（如 11-04 000001 0.998），成交额按 close×volume 估算；回补的分钟数据仅用于图表/分时与分时联动，不进入日线/财务口径。
- 回补写入结果（2026-12-31 执行）：
  - `auction`/`daily`：2024-01-02..2026-12-10 开盘竞价按 tdx-auction 覆盖纠正（含 184,380 行旧值冲突）；2026-08-07..2026-12-28 收盘竞价由 CryUshio 15:00 补齐；2026-12-11..2026-12-28 开盘竞价由 CryUshio 09:30（腾讯区间，修正后验证通过）补齐；本次共更新 3,675,615 行（tdx 覆盖 3,609,648 行、CryUshio 收盘补 495,167 行、开盘补 62,045 行；回补前备份 `astock.db.bak-20261230-180801`）；`auction_volume_ratio`/`auction_amount_ratio` 重算为 `(open+close)/daily * 100`（百分数）；`auction` 与 `daily` 的竞价字段/量比/额比逐行一致，量比/额比校验不一致 0 行；`source_id` 分布（2024+）：`tdx_auction+hf_neigezhu_1m` 3,172,781 行、`tdx_auction+cryushio_ashare_market_base` 429,200 行、`cryushio_ashare_market_base` 65,967 行、`tdx_auction` 7,667 行；`rule_version='auction-v3'`，2026-12-29/30 保持 `daily_grid`/`source_gap`。
  - 分钟 Parquet：`minute/min1/year=2026/part-cryushio-{20260807_0831,20260901_0930,20261001_1031,20261101_1130,20261201_1228}.parquet` 与 `minute/min5/year=2026/part-cryushio-同后缀.parquet`，10 个文件共约 1.9GB（admin 所有）；`min1` 2026-08-07 只写 >10:21:00 的缺失段（旧 part 保留 09:30..10:21，000001 旧 52 + 新 187 = 239 根，源缺 14:58/14:59），2026-08-10..12-28 全日写入；`min5` 08-07 只写 >10:25:00 的桶（000001 新 37 + 旧 11 = 48 根），其余全日；各月新文件行数：8 月 min1 20,520,568 / min5 4,188,463（17 个交易日）、9 月 25,643,294 / 5,246,598（21 日）、10 月 20,849,005 / 4,252,501（17 日）、11 月 26,288,955 / 5,258,933（21 日）、12 月 24,845,500 / 4,954,523（20 日），合计 min1 118,147,322 行、min5 23,901,018 行；`source_id='cryushio_ashare_market_base'`、`derived_from='cryushio_1m_5m_aggregate'`（min5）；2026-12-28 000001 为 min1 241 根 / min5 48 根；5 个 min1 与 5 个 min5 新文件逐文件校验 `rows = distinct(code, trade_date, timestamp)` 均无重复（hash 去重）；08-07 旧 part 仅含 ≤10:21、新 part 仅含 ≥10:22，拼接边界抽样 000001 union 239 根无重复（min5 旧 11 + 新 37 = 48 根无重复）。
  - 回补报告：`/mnt/storage/data/astock/import/backfill_auction_minute_report.json`（竞价写入报告：tdx 覆盖/冲突统计、08-06 重叠验证、各区间匹配率、月度覆盖率、剩余缺口；分钟 Parquet 写入与抽样校验结果见本节）；`data_notes` 已追加回补记录。
- 仍未完成 / 剩余缺口：
  - **2026-12-29 起由每日 `minute` 阶段补齐**（见 §6.4.3）：`ths_kline` m1 写入 `part-ths-YYYYMMDD.parquet`，并用 09:30/15:00 柱回填 `auction`/`daily` 竞价字段；停牌/无成交/源缺代码保持 NULL 并记 gap。
  - 历史停牌/无成交导致的个别 NULL 保持 NULL（不填 0）；2020–2021 收盘竞价混合柱历史规则不变。
  - `stock_industry` 2026-09-25..2026-12-23 行业空档未回补（现有公开源只有单期快照/变迁史，缺可靠 5 套系统历史归属；尝试后维持缺口）。
  - 分钟线源深度：`ths_kline` m1 约近 2 个月；超出深度的历史全市场分钟需依赖 CryUshio 等外部归档或另找源，日更 minute 阶段只处理当日（及窗口内 2 个月内日期）。

#### 6.4.3 每日分钟线与竞价增量（`daily_update.ts` `minute` 阶段，2027-01-01 接入）
- 定时：已并入核心 systemd timer（`ashare-review-workbench-daily-update.timer`，Mon..Fri 19:00 Asia/Shanghai，`--mode core`）；无需额外 timer。阶段顺序 `calendar → daily → auction → pools → index → fund → derived → minute → ref`，默认核心阶段包含 `minute`（`--stages all` 同含）。
- 取数：`daily_update_fetch.py` `task_minute` 并发（默认 4，`ASTOCK_MINUTE_WORKERS` 1..8）调用已登记源函数 `sources.astock_defaults.ths_kline(code, period="m1", start=day, end=day)` 抓取当日 `daily` 网格内全部非停牌沪深 A 股（约 5,200 只，每只约 241 根，含成交额 `amount`）；全局请求限速默认 0.12s/请求（`ASTOCK_MINUTE_MIN_INTERVAL_SEC`，1..8 并发下约 8 req/s），遇到 429/403/5xx 时全局冷却 + 指数退避重试最多 4 次（不因单只失败中止整批）；结果流式写工作目录 `minute/minute-m1-<date>.jsonl.gz`（不落 5,200 份原始 HTTP 响应），返回 `m1_file`/缺失代码样本。
- ST/风险警示股回退：同花顺 fuyao `single_kline` 对 ST/*ST 不返回任何周期（m1/m5/day 均空），`task_minute` 对这类代码回退腾讯 `tx_kline` m1（`tencent_kline(f"{market}{code}", period="m1", count=320)`，约近 320 根 / 1.3 个交易日，仅覆盖当日完整日；返回代码需与请求 `sz/sh` 前缀一致，避免 `000010` 被误映射为上证指数）；腾讯分钟量单位为手，按 ×100 近似为股、无 amount 按 `close×volume` 估算，行标 `source_id='tx_kline_approx'`；目标日不足 200 根不写半日（按缺失记 gap）。
- 写入 Parquet：`scripts/astock/daily_update_stages.ts::stageMinute` 用 DuckDB 把 JSONL 转 ZSTD Parquet，路径 `<minuteDir>/min1/year=YYYY/part-ths-YYYYMMDD.parquet` 与 `min5/year=YYYY/part-ths-同日期.parquet`（`minuteDir` 默认 `<db目录>/minute`，可用 `ASTOCK_MINUTE_DIR` 覆盖；行级 `source_id` 落 Parquet（`ths_kline` 或 `tx_kline_approx`），`derived_from='minute_1m_5m_aggregate'`（min5，混合源写 `ths_kline+tx_kline_approx`），`snapshot_id='ths_kline-YYYYMMDD'`）；`min5` 按本地口径聚合（09:35 桶含 09:30..09:35 共 6 根，15:00 桶含 14:56..15:00，正常每日 48 根）。代码过滤为当日 `daily` 非停牌股票（与 CryUshio 回补同口径，不含北交所/停牌）。
- 竞价回填：从本地 min1 取 `09:30` 柱（开盘集合竞价）与 `15:00` 柱（收盘集合竞价）写回当日 `auction` 与 `daily` 的 `open_auction_price/volume/amount`、`close_auction_price/volume/amount`，重算 `(open+close)/daily * 100` 两个量比/额比，`source_id` 取该股分钟行源（`ths_kline` / `tx_kline_approx`）、`derived_from='open:<source> m1 09:30; close:<source> m1 15:00'`、`rule_version='auction-v3'`，清除 `source_gap` 标记（两者齐全时 `flags=''`、`missing_reason='{}'`）。**只填空位**（`open_auction_amount IS NULL` / `close_auction_amount IS NULL`），绝不覆盖已有有效竞价（tdx-auction / CryUshio 历史值保持原样）；停牌/无 09:30/15:00 柱保持 NULL 并记 gap（仅缺开盘/收盘之一时仍标 `source_gap` / 只填有值字段）。
- 口径核验（2026-12-31 实测 000001）：`ths_kline` m1 09:30 柱 `12.04 / 458,200 股 / 5,516,728 元` 与本地 `auction` 2026-12-28 开盘竞价完全一致（价格/量/额逐字段相等）；15:00 柱 `12.08 / 753,111 / 9,097,580` vs 本地收盘竞价 `753,100 / 9,097,448`（量差 11 股、额差 132 元，约 0.0015%）；`ths_kline` 返回 241 根/日，随附 amount（腾讯 m1 无 amount，仅作 ST 回退近似）。
- 2027-01-01 回补实测（`--start 2026-12-29 --end 2026-12-31 --stages minute --force`，约 27 分钟后修 Parquet source_id 绑定并补写入）：`minute/min1|min5/year=2026/part-ths-20261229/30/31.parquet` 6 个文件（min1 各约 15MB、min5 各约 4.5MB），每只 241 根 min1 / 48 根 min5、无重复；12-29 5,138 只 / 12-30 5,140 只 / 12-31 5,219 只（其中 12-31 的 77 只 ST 为 `tx_kline_approx`）；竞价回填 12-29 5,138 行、12-30 5,140 行、12-31 5,219 行，`auction` 与 `daily` 竞价字段/量比/额比逐行不一致 0 行；剩余 12-29 78 只 / 12-30 77 只 / 12-31 8 只 ST 竞价为空（`daily_grid` `source_gap`），12-29/30 的 ST 因腾讯 m1 深度只有约 1.3 天无法回补。
- 幂等与容错：同日期 `part-ths-*.parquet` 已存在且非 `--force` 时跳过取数，仅复用本地 Parquet 补竞价空位；正常重复运行返回 `skipped(already_present)`。取数失败/部分缺失/写 Parquet 失败不阻塞核心维护切换——返回 `skipped`/`ok` + `gaps`（`minute_partial` / `auction_minute_partial` 等），不写假 0；`minute` 不参与 `dataset_catalog` 完成水位与校验必需表。
- 剩余限制：同花顺 m1 深度约近 2 个月且不含 ST；腾讯回退仅约 1.3 天深度、量为整数手×100 近似、amount 估算；m1 来源为第三方行情接口，非交易所逐笔，收盘竞价/成交额与交易所可能有股/元级舍入差；历史更早日期仍需一次性外部归档（§6.4.1/6.4.2）。
- 范围确认（2027-01-01）：**北交所与 ST/\*ST 股不纳入必须回补范围**（北交所本就无分钟/竞价口径；ST 同花顺 m1 无数据、腾讯历史深度不足）。残留的 12-29 78 只 / 12-30 77 只 / 12-31 8 只 ST 缺口保留 NULL + `source_gap` 记录，不强求补齐；未来交易日若当日腾讯 m1 可用则自动近似补齐，否则同样记 gap。

---

## 7. 权威记录指针（怎么查）

### 7.1 直接查询库内元数据（只读）

Python（DuckDB 2.x，`read_only=True`）：

```python
import duckdb
con = duckdb.connect("/mnt/storage/data/astock/astock.db", read_only=True)

con.execute("SELECT * FROM dataset_catalog ORDER BY table_name").fetchall()
con.execute("SELECT * FROM field_provenance WHERE table_name = 'daily' ORDER BY field_name").fetchall()
con.execute("SELECT * FROM data_notes ORDER BY id").fetchall()
con.execute("SELECT * FROM build_info").fetchall()
con.execute("SELECT * FROM change_log WHERE table_name = 'zt_pool' AND date = '20261228'").fetchall()
```

> 2026-12-30 环境核对：本机 `.venv/bin/python` 当前未安装 DuckDB Python 包（`import duckdb` 报 `ModuleNotFoundError`）；未装包时可先安装或直接使用下方 Node 示例（仓库已带 `@duckdb/node-api`）。

Node（仓库内 `orchestrator/node_modules/@duckdb/node-api`；在仓库根目录保存为 `.mjs` 或 `node --input-type=module -e` 运行）：

```js
import { DuckDBInstance } from "./orchestrator/node_modules/@duckdb/node-api/lib/index.js";
const inst = await DuckDBInstance.create("/mnt/storage/data/astock/astock.db", { access_mode: "READ_ONLY", threads: "2", memory_limit: "256MB" });
const conn = await inst.connect();
const r = await conn.runAndReadAll("SELECT * FROM dataset_catalog ORDER BY table_name");
console.log(r.getRowObjectsJson());
```

兜底核对：

- 表是否存在：`SELECT table_name FROM information_schema.tables WHERE table_type='BASE TABLE' ORDER BY table_name`。
- 行数与日期：对每张表执行 `SELECT COUNT(*)`、按日期列 `MIN/MAX`；不要只信 `dataset_catalog.rows/date_max`（当前部分行滞后）。
- 字段级：`field_provenance` 覆盖 `fullmarket-2020-2026` 与 `lhb-2020-2026`，**不含三池**；三池字段口径看 `data_notes`、`change_log` 与源包/采集记录。
- 修改审计：`change_log` 按 `table_name + date + 代码 + column_name` 查旧值/新值/来源/规则/时间；`column_name='__row__'` 是北交所剔除记录。

### 7.2 数据与脚本路径

- 主库：`/mnt/storage/data/astock/astock.db`（DuckDB 2.0.1，26 张表，约 2.6 GiB；2026-12-31 回补一次重写 auction/daily 后文件含未回收旧表空间；回补前 1.4 GiB 备份在 `astock.db.bak-20261230-180801`；2026-12-30 晚维护后主表最新数据 2026-12-30，7 张新表已迁移，其中 index_daily/market_breadth/app_*/ref_eastmoney_pool 有 12-24..12-30 数据，fund_daily/ref_eastmoney_daily 为 0 行）。
- 分钟 Parquet：`/mnt/storage/data/astock/minute/min1/`、`/mnt/storage/data/astock/minute/min5/`（外置，不在主库；读取用 DuckDB `read_parquet` 或 pandas/pyarrow；2026 年新增 `part-cryushio-*.parquet` 回补片段）。
- 外部说明快照：`/mnt/storage/data/astock/README.md`（只读，构建时快照，部分内容滞后）。
- 回补下载与报告（不进仓库）：`/mnt/storage/data/astock/import/tdx_auction/`（`lixg94/tdx-auction` 2024–2026 月文件）、`/mnt/storage/data/astock/import/cryushio_1m/`（`CryUshio/ashare-market-base` 2026 年 8–12 月 1m parquet）、`/mnt/storage/data/astock/import/backfill_auction_minute_report.json`（回补验证/覆盖/缺口报告）。
- 当前仓库内维护/补录脚本：
  - `scripts/astock/astock_schema.ts` / `schema_migrate.ts`（7 张新表 DDL、幂等迁移、`markTableComplete`；2026-12-30 已迁移入真实库）
  - `scripts/astock/daily_update.ts` + `daily_update_pipeline.ts` / `daily_update_stages.ts` / `daily_update_util.ts` / `daily_update_fetch.ts` / `daily_update_fetch.py` / `daily_update_types.ts`（每日维护 CLI 与阶段/取数 helper；已实现并离线测试通过，真实库未执行）
  - `scripts/astock/daily_update_runner.sh` / `daily_update_runner_json.mjs`（staging 副本更新 + 原子切换/回滚 + 健康检查）
  - `scripts/astock/maintenance_lock.ts` / `maintenance_lock.py`（维护锁）
  - `scripts/astock/backfill_20261228.py`（2026-12-25/28 一次性补录，含 `fetch`/`write`/`verify`）
  - `scripts/astock/backfill_auction_minute.ts`（2026-12-31 一次性回补：竞价 + 2026-08-07..12-28 分钟；默认 `--dry-run`；`--minutes-only` 只读数据库、可在服务运行时补分钟 Parquet；`--write` 停服备份+维护锁后写入并切换表，详见 §6.4）
  - `scripts/history/build_duckdb_shortline.ts`（DuckDB 派生表预计算，真实库未写入）
  - `scripts/history/*`（旧 `.local/history` 归档/补全/派生/体检脚本，历史回退资产，不是当前主库每日维护入口）
- 运行时读取/健康检查：
  - `orchestrator/src/finance/history_policy.ts`（定稿日期判定：交易日/15:05 结算时点/端点所需表/覆盖判定，只读）
  - `orchestrator/src/finance/history_coverage.ts`（按表实际行范围 + 表级完成水位解析，只读）
  - `orchestrator/src/finance/history_duckdb.ts`（只读连接、超时/中断/负缓存/维护锁）
  - `orchestrator/src/finance/history_store.ts`（覆盖度、健康检查、表清单、可选表 doctor warn）
  - `orchestrator/src/finance/history_derived.ts`、`history_batch.ts`、`history_precompute.ts`（派生读取/计算/预计算）
  - `orchestrator/src/finance/history_endpoints.ts`（历史端点分流：覆盖内空集返回定稿空结果）
  - `orchestrator/src/finance/shortline_history.ts`（短线本地上下文）
  - `orchestrator/src/finance/page_queries.ts`（页面块声明）、`prewarm.ts`（后台预热）、`schedule.ts`（调度）
  - `orchestrator/src/service.ts`（统一 settled 判定、live/provisional 标记与快照作用域）、`orchestrator/src/snapshot.ts`（本机快照，provisional 短 TTL/短 stale）
  - `orchestrator/src/finance/review_tiers.ts`、`orchestrator/src/finance/journal/environment.ts`（按 settled 规则读 DB）
- 口径验证：`orchestrator/test/history_settled.test.ts`（定稿日期 + fresh、覆盖内空集、live/provisional 快照、事务/视图/入场环境路径）；`orchestrator/test/review_tiers_history.test.ts`（历史/实时来源与文案、行业缺口/ST 提示）；`orchestrator/test/schema_migrate.test.ts`、`daily_update.test.ts`（迁移/水位/每日维护阶段/幂等/回滚）；`scripts/astock/tests/test_daily_update_fetch.py`、`test_daily_update_runner.py`（取数 helper 与 runner 离线测试）。
- 取数端点与登记：`.agents/skills/data-access/SKILL.md`、`.agents/skills/data-access/scripts/`、`datasources/CATALOG.md`、`datasources/registry.json`。
- 运维/部署：`deploy/README.md`（停服/备份/维护窗口/健康检查，以及 §9 每日自动维护的 systemd 模板、灰度、回滚与恢复步骤）。
- 历史方案与记录（均应在顶部带“历史决策/实施记录”说明，当前口径以本文件为准）：
  - `docs/fork/统一历史数据源DuckDB方案_2026-12-28.md`（§1–§12 决策，§13 2026-12-29 实施更新）
  - `docs/fork/历史数据包与交割单导入方案_2026-12-24.md`（旧 v2 包与交割单方案）
  - `docs/fork/任务执行与验收记录_2026-12-24.md`（2026-12-25 验收记录）
  - `docs/fork/总任务书_历史数据与交割单与SQLite_2026-12-24.md`（任务书）
  - `docs/fork/JSON转SQLite详细方案_2026-12-24.md`（应用数据层 SQLite 方案）

---

## 8. 文档冲突与已澄清项

> 原则：旧文档保留原文，不改写历史；以下列出旧表述/常见误读与当前事实的差异，统一以本文件及库内元数据为准。

| 来源文件 / 位置 | 旧表述或易混淆点 | 当前正确解释 | 处理 |
|---|---|---|---|
| `docs/fork/统一历史数据源DuckDB方案_2026-12-28.md` §3.3、§11.2 | “统一口径：通达信主口径”容易被理解为全库所有表统一通达信 | 只有三池及由此计算的盘后短线读数是通达信主口径；龙虎榜主口径东财；日 K 历史分段混合；板块/行业/基础属性各有来源；指数/ETF/广度 schema/迁移脚本已就绪但真实库未迁移 | 本文件 §2、§3 逐表明确；旧文档保留原文 |
| 同上 §2、§11.5、§13.5；`data_notes` id 24 | `auction` 竞价字段只写 2026-12-25/12-28（或 12-24）全 NULL、`flags=source_gap` | 2026-12-31 回补前：2026-08-10..2026-12-28 共 95 个交易日全部竞价字段为 NULL、最后有值日 2026-08-07；**2026-12-31 已用 `lixg94/tdx-auction` + `CryUshio/ashare-market-base` 回补至 2026-12-28**（详见 §6.4），仅剩 2026-12-29/30 无值 | 以本文件 §2/§6.4 为准；`data_notes` 已追加回补记录 |
| 同上 §11.5、§13.5；`data_notes` id 26 | `dt_pool.流通市值` 只写 2026-12-28 的 59 行 NULL | 真实库 `dt_pool` 共 19,490/19,556 行 NULL，2024/2025 全空，2026 年 5,734/5,800 为空；12-25 有 66 行值、12-28 59 行 NULL | 以本文件 §6 为准；“59 行”仅指 12-28 新增行 |
| 同上 §13.10、§13.5 | `app_daily_readings` / `app_settled_pool` 容易被理解为已建表 | 2026-12-30 晚已迁移并写入 12-24..12-30（5 / 222 行）；运行时优先读表、缺数回退 `computeDuckDay` / settled 现算 | 状态已更新为 **已迁移/已写入（2026-12-30）**；未接入新读取的仍标注缺口 |
| 同上 §10.4、§11.2、§13.1；`data_notes` id 25 | 东财三池“继续采集作参考/审计”容易被理解为已有参考表或仍未实现 | 2026-12-30 晚已迁移：`ref_eastmoney_pool` 写入 12-24..12-30 共 485 行；`ref_eastmoney_daily` 因东财个股日 K 参考端点未登记仍为 0 行 | 状态已更新为 **已迁移/已写入（2026-12-30）**；`ref_eastmoney_daily` 仍是已知缺口 |
| `docs/fork/历史数据包与交割单导入方案_2026-12-24.md` §2.1.1；`总任务书` §2.2 | “2026-01-05 起 `zt_daily` 主源为东财” | 这是旧 v2 数据包 `zt_daily` 的历史情况，**不等于**当前 `astock.db` 的 `zt_pool`；当前 `zt_pool` 是通达信口径（2025~2026-12-24 来自 `tdx_package_20261224`，与问小达核对一致；2024、2026-12-25/28 为问小达直采） | 历史 v2 文档保留为历史决策；当前以 `zt_pool` 通达信为准 |
| `历史数据包与交割单导入方案_2026-12-24.md` §3.1；`任务执行与验收记录_2026-12-24.md` | 历史数据放 `.local/history/*.sqlite3`（`derived.sqlite3` / `backfill.sqlite3`） | 2026-12-29 起运行时优先使用 DuckDB `/mnt/storage/data/astock/astock.db`（`ASTOCK_HISTORY_DB`）；旧 `.local/history` 仅在未设置环境变量时回退，尚未退役 | 旧记录保留；当前路径以本文件 §1/§4 为准 |
| `历史数据包与交割单导入方案_2026-12-24.md` §1、§2.3；`任务执行与验收记录` §2 H-06 | “原始包无跌停池 / 无 `em_dt_pool`” | 这是旧 v2 包的缺口；当前 `astock.db` 已有 `dt_pool`（通达信问小达口径，2024-01-02..2026-12-28，19,556 行） | 以当前库为准；v2 历史记录不变 |
| `docs/fork/任务执行与验收记录_2026-12-24.md` §2、§3 | 记录的是 2026-12-25 v2 包/derived/backfill 验收、测试数与迁移结果 | 这是历史验收记录，不是当前 DuckDB 运行时/真实库状态；后续 2026-12-28 补录、2026-12-29 DuckDB 接入另见 `统一历史数据源DuckDB方案` §13 与本文 | 作为历史证据保留；当前状态以本文和库内元数据为准 |
| `/mnt/storage/data/astock/README.md` §2、§5、§6 | 写 19 表行数/覆盖到 2026-12-25、旧 `daily/auction` 8,098,501 行、重建命令 `scripts/astock/build_astock_db.py` | 当前库已维护至 2026-12-30（26 张表、`daily/auction` 8,119,401 行等），且本仓库没有 `build_astock_db.py`；该 README 是构建时快照 | 只读参考，不据此判断当前库状态；以本文与库内元数据为准 |
| 库内 `dataset_catalog` | 记录 `build_info` 13、`change_log` 263,211/`date_max=20261225`、`data_notes` 21 行 | 实际为 `build_info` 17、`change_log` 263,393/`date_max=20261228`、`data_notes` 27；`data_notes` id 1/3 也停在 12-25 | 属元数据同步滞后（§6.2）；查询时以实际表统计为准，下次维护窗口修正 |
| 页面快照旧口径（`.local/snapshots` 目录） | 容易把 `.local/snapshots` 当作历史库或现行快照落盘位置 | 现行 `snapshot.ts` 写入 `.local/data.sqlite3` 的 `snapshots` 表（SQLite 迁移后）；`.local/snapshots/` 为历史遗留目录；两者都不写 `astock.db`，都不是历史权威库 | 以本文件 §3/§4 为准；不把快照当定稿 |
| 2026-12-29 口径改造前的读取描述（旧 `DATA_SOURCES.md` / 方案“今日、未覆盖或 `fresh` 请求走实时”） | 容易以为 `fresh` 会把已定稿日期切回实时，或今日收盘后仍只能走实时 | 2026-12-29 定稿规则取代：已定稿日期（含今日 ≥ 15:05、交易日、DB 当天已写入且所需表覆盖）即使 `fresh` 也读 DB；`fresh`/`refresh` 只绕过快照缓存；未定稿/未覆盖走实时并标 `provisional`（live 作用域，120s / 10min），不写 `duckdb-v2` 历史快照；覆盖内合法空集返回 DB 定稿空结果 | 旧记录保留；以本文件 §3.1、§4 为准 |
| 旧 `DATA_SOURCES.md` “`em_daily_dragon_tiger` 读 `lhb_events`/`lhb_seats` 映射” | 容易以为 `em_daily_dragon_tiger` 端点自己读取席位表和机构表 | 历史 `em_daily_dragon_tiger` 端点仍只读 `lhb_events`；龙虎榜页面视图（`orchestrator/src/finance/lhb/`）单独只读 `lhb_events` / `lhb_seats` / `lhb_institution`，与 `em_daily_dragon_tiger` 的读取范围不同 | 以本文件 §2、§4.1 与 `orchestrator/src/finance/lhb/store.ts` 为准 |
| 旧 `DATA_SOURCES.md` “缺可选表按缺口/`partial` 回退现算” | 容易以为 5 张待建表都有运行时读取/回退逻辑 | 只有 `app_daily_readings` / `app_settled_pool` 有运行时读取/回退现算；`index_daily` / `market_breadth` 无运行时读取代码；`fund_daily` 仅 `history_store` 的 `readBackfillKline`（当前仅测试调用）；doctor 对 5 张缺失都报 `warn` | 以本文件 §4.1、§6 为准 |
| 旧文档“零跌停日无行属正常 / 表尾无行”与覆盖水位 | 容易把表尾/当日无行直接当 0，或以为有全局 `backfill_*`/`last_complete_date` 就能扩展覆盖 | 覆盖判定按表：实际行 MIN/MAX + 表级完成水位；只有 `dataset_catalog.date_max` 或 `build_info` 明确带表名的键可扩展批量池/LHB 表覆盖；无表名全局键与 `backfill_YYYYMMDD_*` 不扩展；表 0 行或有 `declaredMax` 无实际起点不算覆盖；无表级水位时表尾/零行保持未覆盖 → 实时 provisional，绝不假 0 | 以本文件 §3.1 为准；`markTableComplete` + `daily_update.ts` 已实现并离线测试通过，2026-12-30 首次真实维护已为各池/LHB 表（含 12-29/12-30）写入表级水位 |
| 旧 `review_tiers` 描述“按东财行业归类” | 历史日的行业并非东财 `hybk`，而是 `stock_industry` 映射；且 `stock_industry` 在 2026-09-25..2026-12-23 无有效期覆盖行 | 实时日行业来自东财 `hybk`；历史日行业来自 `stock_industry`（按 `valid_from`/`valid_to`，同花顺 > 申万一级 > 证监会月度）；`stock_industry` 空档期会缺行业/未分类。**已修正（2026-12-30）**：`TIERS_SOURCE_HISTORY` / `TIERS_SOURCE_LIVE` 按历史/实时动态返回 `source`/`provisional`（`TIERS_SOURCE` 保留为实时口径兼容别名），前端以服务端 `source` 为准（`tiersSource()`），提示词与缺口/ST 提示按历史/实时区分 | 以本文件 §2、§4.1、§6.2 为准；文案缺口已修正，残留仅 `stock_industry` 空档与 `ths_hot_reason` 外部历史依赖 |
| `build_info.built_at` / `backfill_20261228_*` 的“最新”误读 | 容易把 `built_at`（2026-12-28T15:04:36+08:00）当作库内最新状态，或把 `backfill_20261228_*` 批次键当覆盖水位 | `built_at` 早于 12-28 22:10 补录批次；`backfill_20261228_*` 与无表名全局键不作为表级完成水位、不扩展覆盖；`daily_update` 也不更新 `built_at`；以实际表统计与表级 `dataset_catalog.date_max` 为准 | 以本文件 §3.1、§6 为准；表级水位由 `markTableComplete` 写入，`built_at` 需另在维护/人工同步时更新 |
| “5 张新表/2 张参考表 schema 与迁移脚本已就绪”的误读 | 容易把“脚本就绪”与“真实库已建表/已写入”混为一谈 | 2026-12-30 晚已迁移为 26 张表，`index_daily`/`market_breadth`/`app_*`/`ref_eastmoney_pool` 已写入 12-24..12-30；`fund_daily`/`ref_eastmoney_daily` 为 0 行；systemd timer 已于 2026-12-30 安装/启用；脚本就绪不改变当前运行时读取（`index_daily`/`market_breadth`/`ref_*` 仍无运行时读取） | 迁移状态已更新为 **已迁移/已写入（2026-12-30）**；timer 已启用；运行时读取状态另行标注 |
| “每日维护管道/runner/timer 模板已实现”的误读 | 容易把离线测试通过当作生产已启用或真实库已更新 | 2026-12-30 晚已完成首次维护（迁移、12-29/12-30 补齐、切换）并安装/启用两个 timer（core 19:00、lhb 17:20/18:35，下次 2026-12-31） | 以本文件 §5.6 与 `deploy/README.md` §9 为准 |

---

## 9. 维护约定

1. **改数据源或口径必须同步本文档与库内 `dataset_catalog`。** 涉及字段级含义/来源变化时同时更新 `field_provenance`；涉及缺口/异常/补录时更新 `data_notes`；涉及构建/补录批次时更新 `build_info`；纠正主表值时写 `change_log`。不允许只改代码/脚本而不改文档与元数据。
2. **状态和日期可追溯。** 每条新增/修改需写明日期、来源、状态（`当前已实现` / `脚本已就绪（真实库待迁移/未写入）` / `历史决策记录` / `计划待实现` / `已知缺口`）与核实依据；不要把计划写成已完成，不要把“脚本已就绪/离线测试通过”写成“已迁移/已上线/已启用”，不要把估算/参考值写成主口径定稿。
3. **文档冲突处理。** 旧 `docs/fork/` 文档保留原文与历史状态提示；发现与当前事实冲突时，在本文 §8 记录“来源文件 + 正确解释 + 处理”，不直接改写旧记录正文。
4. **缺口不填 0。** 任何缺失、未采集、停牌、零跌停日、源端空值都保持 NULL/`partial`/`flags`/`missing_reason` 并记录；运行时不显示成 0（如 `dt_pool` 零跌停日无行、竞价 `source_gap`）。**覆盖内合法空集**只在表级覆盖与完成水位确认后由 DB 返回 0/空分组 + 缺口说明，不回落实时；无表级水位时保持未覆盖 → 实时 provisional，绝不假 0。
5. **并行参考隔离。** 东财等参考源必须带来源/时间/raw 引用进入参考层或归档，不默认参与展示统计；纠错走 `change_log`，不静默覆盖。
6. **隐私与凭据。** 个人台账/持仓/交易/交割单明细不进入 `astock.db`、文档或测试夹具；API key/凭据只通过环境变量或本机私有配置注入，不写入文档、仓库、日志；本文件不记录本机私有账号、密钥、持仓或外部构建机绝对路径。
7. **维护窗口纪律。** 写真实库必须走维护窗口协议：手工路径先停服务、备份、获取维护锁、按依赖顺序写入、校验后重启并检查 `/health`、`/health/ready`；或走 `daily_update_runner.sh`（staging 副本更新 → 成功且校验通过才短暂停服 → 生产锁/指纹复核/备份 rename/staging rename → 启动 → 健康检查 → 失败自动回滚），以 `admin` 运行（runner 拒绝 root）；两者不可同时进行。运行时始终以只读方式打开 `astock.db`。
8. **核对方式。** 文档中的行数/日期/缺口应能在只读查询中复现；更新本文件时同步刷新文档日期与核对基准，并复核表格中的数字与 `dataset_catalog`/实际表统计是否一致；同时核对“真实库已迁移/未迁移、维护是否已执行、timer 是否已安装/启用”的实际状态。
9. **表级完成水位是定稿前置（已实现；2026-12-30 首次维护已写入）。** 每次写池表/LHB 表（`zt_pool` / `zb_pool` / `dt_pool` / `lhb_events` / `lhb_seats` / `lhb_institution`，以及存在时的 `yzt_pool`）后，必须为该表（包括零行日期）写入表级完成水位：通过 `scripts/astock/astock_schema.ts` 的 `markTableComplete`（写 `dataset_catalog.date_max` 与 `build_info` 的 `<table>_date_max` / `complete_until_<table>`，可带 `_complete_at`/`_complete_batch_id`/`_complete_source` 审计键），或等价的 `dataset_catalog.date_max` / `build_info` 表级键；**入口是 `scripts/astock/daily_update.ts`（定时由 `daily_update_runner.sh` + `deploy/ashare-review-workbench-daily-*.{service,timer}` 触发，timer 已于 2026-12-30 安装/启用）**。**不可用**无表名全局键（如 `last_complete_date`）或 `backfill_YYYYMMDD_*` 批次键扩展覆盖；零行日期同样必须写水位。未写水位时表尾/当日零行日期保持实时 provisional，不进入 DB 定稿（见 §3.1、§5、§6）。
10. **真实库/生产状态只按验收后的事实更新。** 2026-12-30 晚已完成首次迁移与每日维护（§5.6），本文件 §2/§5/§6/§8 的迁移/写入状态已据此更新；systemd timer 已于 2026-12-30 安装/启用（core 19:00、lhb 17:20/18:35，下次 2026-12-31）。
