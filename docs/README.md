# docs

本目录分为两部分，用来区分上游源文档和本 fork 分支新增文档：

- `upstream/`：随 [Vibe Research](https://github.com/simonlin1212/Vibe-Research) 底座继承的上游源文档（历史里程碑、模型接入、开发验证、发布清单等）。
- `fork/`：本 fork（Ashare Review Workbench）分支新增的任务方案与设计文档。
- 本文件（`docs/README.md`）保留在根目录作为索引。

## 数据源与口径（权威入口，先查这里）

- [DATA_SOURCES.md](DATA_SOURCES.md) — **A 股历史数据源/口径权威手册**：真实库 19 张表 + 5 张新业务表/2 张 `ref_eastmoney_*` 参考表（schema/迁移脚本已就绪、真实库待迁移）与分钟 Parquet 逐表矩阵、默认展示主口径与并行参考源、口径判定与定稿日期/覆盖水位（含表级完成水位）规则、当前 Web/API 读取路径与 live/provisional 快照、每日自动维护（脚本/runner/systemd 模板已实现并离线测试通过，真实库迁移与启用待维护窗口执行）、已知缺口、元数据查询方式与旧文档冲突澄清。
- [WEB_DATA_MAPPING.md](WEB_DATA_MAPPING.md) — **Web 页面卡片 → 接口 → 数据表映射**：今日总览 / 每日复盘 / 情绪复盘各分页 / 盯盘与盘中 / 其他页面的每块卡片对应哪个页面查询与端点、历史定稿日读 `astock.db` 哪张表、实时/未定稿走什么外部源，以及表的反向读取方与未迁移表关系。

> 数据源/口径、历史日期读取路径、每日维护（含真实库迁移/启用的待执行步骤）与缺口，统一以 `DATA_SOURCES.md` 为准；`fork/` 下的方案、任务书与验收记录保留为历史决策/实施记录。

## upstream（上游源文档）

- Ashare Review Workbench 从 v2.0.0 起和 Vibe Research 共用一套底座，`upstream/` 随底座来自 Vibe Research：
  带日期的里程碑文档、v1.x 版本号（如 v1.1.0、v1.2.0）和其中的 Codex 相关内容都是 **Vibe Research 的历史**，不是 Ashare Review Workbench 独有的。
  Ashare Review Workbench 旧版（v1.x，Python 程序）的文档在仓库 `v1.1.3` 标签下。
- 底座从 Vibe Research v2.1.0 起不再内置 Codex Harness：AI 来源改为本机已登录的订阅 CLI(Claude Code / Codex / WorkBuddy)与模型 API。
  带日期的里程碑文档里涉及 Codex 引擎、产品专用 Codex 登录、hooks 与 Responses 通道的内容都是 v1 历史。
- [source-delivery.md](upstream/source-delivery.md) — v1.2.0 源码交付：基于公开 v1.1.0 暂撤 Mac 客户端，保留源码与浏览器工作台。
- [issue-pr-triage-v1.2.0.md](upstream/issue-pr-triage-v1.2.0.md) — 2 个 Issue、6 个 PR 的处理范围、采纳与暂缓理由。
- 带日期的里程碑文档是历史记录，尤其 M32–M40 的客户端和安装验收不再代表当前交付范围；旧工具见公开 v1.1.0 标签。
- [AI接入与执行模式_v1_2026-09-04.md](upstream/AI接入与执行模式_v1_2026-09-04.md) — 历史方案；2026-10-09 起取消 Agent 开关，页面一律允许 AI 联网和调用工具，以 README 为准。
- [双引擎任务架构_v3_2026-09-04.md](upstream/双引擎任务架构_v3_2026-09-04.md) — 内部任务分层与历史实施记录：deterministic / quick / deep；不再代表用户要手动选择三种模式。
- [release-checklist.md](upstream/release-checklist.md) — 发布前清单:只能由维护者拍板 / 提供的事项(License、仓库地址、国产模型矩阵真测、模板易变字段核实)与发布时序(审计在 push 之前)。
- [model-access.md](upstream/model-access.md) — 模型接入指南：三家本机订阅 / 模型 API、执行方式、已实测与未实测、10 项兼容矩阵、远程访问和 provider 扩展。
- [development-validation.md](upstream/development-validation.md) — 开发验证：零模型回归与用本机订阅 / 模型 API 的真实联调。

## fork（本 fork 分支文档）

> 以下文档是**历史决策/实施记录**（对应 2026-12-24 至 2026-12-29 的方案与验收），保留原文用于追溯；**当前数据源、表口径、读取路径、维护计划与缺口以 [DATA_SOURCES.md](DATA_SOURCES.md) 为准**。各文档顶部已加状态提示，冲突澄清见 `DATA_SOURCES.md` §8。

- [总任务书_历史数据与交割单与SQLite_2026-12-24.md](fork/总任务书_历史数据与交割单与SQLite_2026-12-24.md) — 主 Agent 总控任务书：角色边界、任务包、依赖波次、验收 Gate 与子 Agent 派发模板（历史决策记录）。
- [JSON转SQLite详细方案_2026-12-24.md](fork/JSON转SQLite详细方案_2026-12-24.md) — 本地数据层 JSON → SQLite 的接口兼容、表结构、迁移与测试方案（应用数据层历史方案，非行情库口径）。
- [历史数据包与交割单导入方案_2026-12-24.md](fork/历史数据包与交割单导入方案_2026-12-24.md) — v2 历史行情数据包评估、待补数据优先级与世纪证券交割单导入方案（旧 v2 数据包口径，不等于当前 `astock.db` 口径）。
- [任务执行与验收记录_2026-12-24.md](fork/任务执行与验收记录_2026-12-24.md) — 2026-12-25 历史数据/交割单/SQLite 迁移验收记录（历史实施记录）。
- [统一历史数据源DuckDB方案_2026-12-28.md](fork/统一历史数据源DuckDB方案_2026-12-28.md) — 以 `/mnt/storage/data/astock/astock.db` 为唯一历史行情库、通达信主口径、默认排除 ST、东财参考校验与旧历史数据收口方案；§13 记录 2026-12-29 运行时 DuckDB 接入、维护锁、快照/可靠性改造与未决缺口（方案与实施记录，当前口径以 DATA_SOURCES.md 为准）。

## 项目文档入口

- 生产部署与运维（systemd / nginx / 健康检查 / 维护窗口 / 清理 / 密钥安全）:[../deploy/README.md](../deploy/README.md)
- 编排器细节(状态机 / validator / 收工检查 / 大脑与受控工具 / 配置 / MCP / HTTP API / 批量 / 提醒 / 矩阵):[../orchestrator/README.md](../orchestrator/README.md)
- 数据源端点目录(自动生成):[../datasources/CATALOG.md](../datasources/CATALOG.md)
- 计算库契约:[../calc/SPEC.md](../calc/SPEC.md)
- provider 模板字段与约束:[../providers/README.md](../providers/README.md)
