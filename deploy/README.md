# Ashare Review Workbench 生产部署与运维

本目录放生产环境的 systemd / nginx 模板和运维说明：局域网单用户登录、HTTPS `/a/` 子路径反向代理、`--prod-static` 静态托管、历史 DuckDB 维护窗口、健康检查与清理。模板按本机实际路径（`/mnt/storage/projects/ashare-review-workbench`、`/mnt/storage/data/astock/astock.db`）编写，换机器时按实际位置修改。

> 不要把 `.local/`、密钥、访问口令、API token、`auth.json`、`tdx-api-key.json`、`.env` 或任何个人台账提交到仓库、贴进文档或发到外部。`.local/` 已 gitignore；文档里只写路径和变量名，不写真实值。
>
> 本机生产切换已于 2026-12-29 完成并冒烟验证，详见下方「0. 当前部署状态」。

## 0. 当前部署状态（2026-12-29 已完成切换并验证）

- 旧 unit / nginx 已备份到 `/root/ashare-review-workbench-deploy-backup-20261229-041452/`。
- `.local/state` 已创建并归运行用户所有（`admin:admin`，0700）。
- systemd 已切为 `scripts/start --no-open --prod-static` 并重启成功（active）；运行进程为 `static-server.ts` + `api.ts`，无 vite dev；5940 / 8770 监听；`ASTOCK_HISTORY_DB`、`VRA_STATE_DIR`、`VRA_FETCH_*`、`VRA_EM_LOCK_TIMEOUT_SEC`、`VRA_HTTP_CROSS_PROCESS_THROTTLE` 等环境变量生效。
- `/health` 返回 200 `ok:true`；`/health/ready` 返回 200 `ready`（`history_duckdb` 为 `uninitialized`，不是 skip，首次历史查询时初始化）；`/metrics` 返回 200 且已脱敏；历史库 `astock.db` 的 mtime/size 未变。
- nginx 已同步 HSTS / `proxy_hide_header` / XFF / 脱敏日志并 reload；HTTPS `/a/` 302 跳转登录，`/a/login` 返回 200 且带 CSP/HSTS，`/comic/` 正常。
- 剩余人工/风险项：
  - 旧 `/var/log/nginx/koma.access.log` 历史日志仍含旧 token query，建议按现有日志轮转策略尽快清理；不要在文档、工单或聊天中引用日志原文。
  - 历史数据目录 `/mnt/storage/data/astock` 已归运行用户 `admin:admin` 所有（目录 0700、库/备份文件 0600）；服务以 `admin` 只读打开，维护窗口停止服务后也可由 `admin` 或 root 备份/写入，仍须严格按 §5 维护窗口先停服务、备份、加锁再写入，不要在运行中的服务旁直接写库。
  - 离线依赖漏洞审计尚未执行（见 §8），不视为已通过。
  - 后续代码更新需以 `admin` 身份在 `desktop/` 用 `VRA_BASE_PATH=/a/ npm run build` 重建 `desktop/dist`，或重建后 `chown` 给运行用户，避免静态服务因属主/权限读不到产物；随后重启并检查 `/health`、`/health/ready`。

## 1. 前置准备

```bash
cd /mnt/storage/projects/ashare-review-workbench
scripts/setup
scripts/set-password --username admin
```

- `scripts/setup` 创建 `.venv`、安装依赖、初始化 `.local/config.json` 并运行体检。
- `scripts/set-password --username admin` 设置局域网单用户登录密码，只把 scrypt 哈希写入 `.local/auth.json`（0600）。`VRA_LAN=1` 未配置密码会拒绝启动。
- 准备持久状态目录并确保运行用户可写，例如：

```bash
mkdir -p .local/state
chown -R $(id -u):$(id -g) .local/state   # 或 chown 给 systemd 里的 User/Group
```

- 历史行情库 `/mnt/storage/data/astock/astock.db` 及其目录归运行用户 `admin:admin` 所有（目录 0700、库文件 0600）：服务以 `admin` 只读打开，维护窗口以 `admin`（或 root）身份执行写入/建派生表；运行时不会写入。
- 用 `--prod-static` 前必须先构建页面，且资源路径要和对外子路径一致：

```bash
cd desktop
VRA_BASE_PATH=/a/ npm run build
cd ..
```

`--prod-static` 由 `desktop/static-server.ts` 直接托管 `desktop/dist`（不启动 Vite 开发服务器 / `vite preview`）；`desktop/dist/index.html` 缺失时 `scripts/start` 会直接报错。

## 2. systemd 服务

按实际 `User` / `Group` / `WorkingDirectory` / 路径修改 [`ashare-review-workbench.service`](ashare-review-workbench.service) 后安装：

```bash
sudo cp deploy/ashare-review-workbench.service /etc/systemd/system/ashare-review-workbench.service
sudo systemctl daemon-reload
sudo systemctl enable --now ashare-review-workbench.service
systemctl status ashare-review-workbench.service
journalctl -u ashare-review-workbench.service -f
```

模板里的关键配置：

| 变量 | 值/说明 |
|---|---|
| `VRA_LAN` | `1`，启用局域网模式与单用户登录门 |
| `VRA_LAN_HOST` | `127.0.0.1`，页面/API 只监听回环，由 nginx 对外 |
| `VRA_BASE_PATH` | `/a/`，挂在 `/a/` 子路径（构建页面时必须用同一个值） |
| `VRA_PUSH_LINK_BASE` | `https://<对外域名或 IP>/a`，通知里「打开」链接的地址 |
| `ASTOCK_HISTORY_DB` | `/mnt/storage/data/astock/astock.db`；只读历史 DuckDB。未设置时回退旧 `.local/history` 派生库；设置后库不可用或必要表缺失按错误/缺口说明，不静默回退 |
| `VRA_STATE_DIR` | `/mnt/storage/projects/ashare-review-workbench/.local/state`；东财跨进程锁、HTTP 跨进程限流状态的持久目录，手动脚本也要使用同一个值 |
| `VRA_FETCH_CONCURRENCY` | `4`，取数子进程全局并发上限 |
| `VRA_FETCH_QUEUE_TIMEOUT_MS` | `30000`，取数排队超时 |
| `VRA_FETCH_MAX_BUFFER_MB` | `12`，单个取数子进程 stdout+stderr 上限 |
| `VRA_EM_LOCK_TIMEOUT_SEC` | `45`，东财跨进程锁等待上限 |
| `VRA_HTTP_CROSS_PROCESS_THROTTLE` | `1`，开启按 host 的跨进程限流 |
| `ExecStart` | `scripts/start --no-open --prod-static` |

`KillMode=mixed`、`TimeoutStopSec=20`：停止时先给启动器发 SIGTERM，由它关闭 API 与页面；超时后 systemd 再强杀整个 cgroup。手动 `systemctl stop` 不会触发 `Restart=always`。

可选调优变量（均有代码默认值，不需要全部写进 unit）：

| 变量 | 默认 | 用途 |
|---|---|---|
| `ASTOCK_HISTORY_MEMORY_LIMIT` | `256MB` | DuckDB `memory_limit` |
| `ASTOCK_HISTORY_THREADS` | `2` | DuckDB `threads` |
| `ASTOCK_HISTORY_OPEN_TIMEOUT_MS` | `10000` | 打开历史库超时 |
| `ASTOCK_HISTORY_QUERY_TIMEOUT_MS` | `12000` | 单次历史查询超时 |
| `ASTOCK_HISTORY_NEG_TTL_MS` | `6000` | 打开/查询失败负缓存 |
| `ASTOCK_HISTORY_META_CACHE_MS` | `10000` | 覆盖度 / 交易日窗口短缓存 |
| `ASTOCK_HISTORY_LOCK_FILE` | `<db>.maintenance.lock` | 维护锁路径覆盖 |
| `VRA_SNAPSHOT_STALE_MAX_AGE_MS` | `21600000`（6h） | 普通旧快照失败兜底上限；`0` 关闭 |
| `VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS` | `600000`（10min） | 端点未声明缓存上限时的默认上限 |
| `VRA_FETCH_BREAKER_TTL_MS` | `90000` | 失败熔断时长；`VRA_FETCH_BREAKER=0` 关闭 |
| `VRA_PAGE_CONTEXT_TIMEOUT_MS` | `9000` | 页面上下文探针超时 |
| `VRA_PAGE_BLOCK_TIMEOUT_MS` | `20000` | 页面单块超时 |
| `VRA_PAGE_DEADLINE_MS` | `45000` | 整页取数 deadline |
| `VRA_PAGE_FALLBACK_PRIMARY_TIMEOUT_MS` | `12000` | 主源切备用源前的超时 |
| `VRA_FETCH_DEADLINE_SEC` | `300` | 取数脚本全局 deadline |
| `VRA_FETCH_KILL_GRACE_MS` | `2000` | 子进程树 SIGTERM → SIGKILL 宽限 |
| `VRA_READY_MIN_FREE_MB` | `256` | `/health/ready` 磁盘余量告警阈值 |
| `VRA_EVENT_LOOP_WARN_MS` | `250` | `/health/ready` 事件循环延迟告警阈值 |
| `VRA_SHUTDOWN_GRACE_MS` | `5000` | 优雅退出宽限 |
| `VRA_SLOW_REQUEST_MS` / `VRA_SLOW_QUERY_MS` | `2000` / `1000` | 慢请求 / 慢查询日志阈值 |
| `VRA_HTTP_THROTTLE_DIR` | `<VRA_STATE_DIR>/http-throttle` | 跨进程 host 限流目录覆盖 |
| `VRA_EM_LOCK_PATH` / `ASTOCK_EM_LOCK_PATH` | `<VRA_STATE_DIR>/eastmoney.lock` | 东财锁路径覆盖（不要指向 `/tmp`） |
| `VRA_TRUST_PROXY` | 按 `VRA_LAN_HOST` 推断 | 登录限速是否信任本机回环代理的 `X-Forwarded-For` |

## 3. nginx 反向代理

[`nginx.conf`](nginx.conf) 是**模板**，不是现网 `koma` 的直接替代。

- nginx 把 `/a/` 整体反代到 `127.0.0.1:5940` 的生产静态服务，不要把 `desktop/dist` 直接设为 nginx 静态根目录：单用户登录门、Cookie `Path=/a`、跨站拦截和 `/a/api/*` 的 Bearer token 注入都在 Node 页面服务里。
- 现网已有站点（例如 `/etc/nginx/sites-available/koma`）**不要整份覆盖**；按模板注释手工同步：
  1. HTTPS server 里加 HSTS：`add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;`（确认所有子域支持 HTTPS 后再考虑 preload）。
  2. `/a/` location 里加 `proxy_hide_header Strict-Transport-Security;`，避免与应用自己发的 HSTS 重复。
  3. 使用脱敏 `log_format`：只记录方法和归一化路径，不记录查询串（避免 `/login?token=`、`/?access=` 口令进日志）；`access_log` 指向这个格式。
  4. 保留 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 和 `proxy_set_header X-Real-IP $remote_addr;`，以及 `X-Forwarded-Proto $scheme`、`X-Forwarded-Host $http_host`。登录失败限速只在 TCP 对端是回环且配置了受信代理时，取 `X-Forwarded-For` **最右侧**合法 IP。
  5. 安全响应头（CSP / `X-Frame-Options` / `Referrer-Policy` / `X-Content-Type-Options` / `Permissions-Policy`）由应用统一设置，nginx 不要再重复 `add_header`；哈希资源 `Cache-Control: public, max-age=31536000, immutable` 与 `index.html` `no-cache` 原样透传，不要覆盖统一过期时间。
  6. 保留 `client_max_body_size 64m`、`proxy_buffering off`、`proxy_request_buffering off`、`proxy_read_timeout 600s`、`proxy_send_timeout 600s`，以支持资料上传、研究任务和流式返回。
  7. gzip：静态资源外可把 `application/json` 加进 `gzip_types`（保留 `gzip_vary on`、`gzip_proxied any`、`gzip_min_length 1024`），**不要把 `text/event-stream` 或流式接口加进去**。应用层（`orchestrator/src/api.ts` 与 `desktop/static-server.ts` 的 `/a/api` 代理）已对满足条件（`Accept-Encoding` 含 gzip、普通 JSON、≥1KB）的响应压缩并带 `Content-Encoding: gzip`、压缩后的 `Content-Length` 与 `Vary: Accept-Encoding`，nginx 对已带 `Content-Encoding` 的响应不会二次压缩；`proxy_buffering off` 下 SSE/流式接口仍直通不缓冲，普通 JSON 由 nginx gzip 兜底 buffering 不影响流式路径。
- 不要把 5940 端口直接暴露给不可信网络；对外只开 nginx 的 HTTPS 443。
- 修改后先检查再重载：

```bash
sudo nginx -t
sudo systemctl reload nginx
```

对外访问地址为 `https://<host>/a/`（未登录会跳到 `/a/login`）。

## 4. 健康检查与可观测性

本机 API 默认监听 `127.0.0.1:8770`（`VRA_API_PORT` 可改）。运维端点均需 Bearer token：默认从 `.local/api.token` 读取（0600，自动生成），或由环境变量 `VRA_API_TOKEN` 指定。不要把 token 打印到聊天、工单或日志。

```bash
TOKEN="${VRA_API_TOKEN:-$(cat .local/api.token)}"
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/health
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/health/ready
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/metrics | head -n 30
```

- `GET /health`：liveness，返回 `{ok: true, version}`。
- `GET /health/ready`：检查 SQLite、历史 DuckDB、磁盘余量、调度器、取数子进程、事件循环延迟；`status` 为 `ready` / `degraded` / `not_ready`，`not_ready` 返回 HTTP 503。不返回本机路径、密钥或 query。
- `GET /metrics`：Prometheus 文本格式，包含 HTTP 请求、取数子进程、DuckDB 打开/查询/锁定/维护冲突等指标与少量 gauge；标签只用受控枚举，不带路径或 query。
- 所有响应带 `X-Request-Id`（合法请求 ID 沿用，否则生成）；服务写单行 JSON 结构化日志（`http_request`、`slow_request`、`slow_query`、`page_query` 等），query 会脱敏，不记录请求体、Cookie、Authorization 或绝对路径。
- `scripts/doctor` 可在切换或维护后做本机体检（含历史 DuckDB 状态与缺表提示）。

## 5. 历史 DuckDB 维护窗口

运行时以只读连接打开历史库；维护写入前必须先停服务，避免与只读连接或写锁冲突。维护锁默认为库同目录的 `<db>.maintenance.lock`（0600，默认 TTL 240 分钟，可用 `ASTOCK_HISTORY_LOCK_FILE` 覆盖；不要放到 `/tmp`，避免 systemd `PrivateTmp` 与手动 shell 看不到同一把锁）。运行时检查到有效锁会返回分类错误 `maintenance`，期间不读历史库。

1. **停服务并确认退出**：

```bash
sudo systemctl stop ashare-review-workbench.service
systemctl is-active ashare-review-workbench.service   # 应为 inactive
```

2. **备份**（停服务后执行；库路径按实际调整）：

```bash
cp -a /mnt/storage/data/astock/astock.db /mnt/storage/data/astock/astock.db.bak-$(date +%Y%m%d)
```

3. **加锁并写入**。补录脚本自带维护锁，直接运行会获取/释放 `<db>.maintenance.lock`：

```bash
.venv/bin/python scripts/astock/backfill_20261228.py write --db /mnt/storage/data/astock/astock.db
.venv/bin/python scripts/astock/backfill_20261228.py verify --db /mnt/storage/data/astock/astock.db
```

如果是自建维护脚本，先用 `maintenance_lock.py` 手动持锁，写完后用 acquire 输出里的 token 释放（不要把 token 长期保存）：

```bash
.venv/bin/python scripts/astock/maintenance_lock.py status --db /mnt/storage/data/astock/astock.db
.venv/bin/python scripts/astock/maintenance_lock.py acquire --db /mnt/storage/data/astock/astock.db --purpose "manual maintenance"
# ... 在此执行写库/校验命令，不要再运行会重复加锁的脚本 ...
.venv/bin/python scripts/astock/maintenance_lock.py release --db /mnt/storage/data/astock/astock.db --token '<acquire 输出的 token>'
```

`status` 退出码 `0 = active`、`1 = free`；`acquire` 遇到有效锁返回 `2`；过期锁会自动回收。只有确认没有其他维护进程时才用 `--force` 释放。

`maintenance_lock.py release` 也支持用环境变量 `ASTOCK_MAINTENANCE_LOCK_TOKEN` 代替 `--token`（避免 token 出现在进程命令行参数中；runner 自动使用该方式）。

4. **校验与缺口**：`verify` 检查写入结果；真实库仍缺 `fund_daily`、`index_daily`、`market_breadth`、`app_daily_readings`、`app_settled_pool` 等表，相关读取按缺口或 `partial` 返回，不把缺失填成 0。`auction` 竞价字段等已有缺口见 [`docs/fork/统一历史数据源DuckDB方案_2026-12-28.md`](../docs/fork/统一历史数据源DuckDB方案_2026-12-28.md) §11.5 / §13。历史库目录/文件归运行用户 `admin:admin` 所有（0700/0600），维护写入可由 `admin`（或 root）执行；不要在运行中的服务旁直接写库。

5. **重启并检查**：

```bash
sudo systemctl start ashare-review-workbench.service
TOKEN="${VRA_API_TOKEN:-$(cat .local/api.token)}"
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/health
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/health/ready
```

## 6. 升级、回滚与备份

- **升级**：拉取/合并代码后先看依赖是否变化（必要时重跑 `scripts/setup`），再以 `admin` 身份（或重建后 chown 给运行用户）在 `desktop` 里用与挂载路径一致的 `VRA_BASE_PATH=/a/ npm run build` 重新构建，最后 `sudo systemctl restart ashare-review-workbench.service` 并检查 `/health`、`/health/ready`（`history_duckdb` 首次查询会从 `uninitialized` 变为就绪）。
- **回滚**：先 `sudo systemctl stop ashare-review-workbench.service`，切回上一版代码/提交并按 `VRA_BASE_PATH=/a/ npm run build` 重建页面，再启动检查；不要在运行中回滚页面或替换 `astock.db`。若维护窗口已经写入历史库并需要回退，停服务后从维护前的 `.bak-<日期>` 恢复，再校验并启动。
- **应用台账备份**：台账迁移、CSV/表格导入、交割单导入和旧版导入前的备份都写入 `.local/data.sqlite3` 的 `ledger_backups` 表（备份标识形如 `ledger/持仓导入备份-YYYY-MM-DD`），不再创建 `ledger/.../` 目录；界面会显示备份标识，恢复时按标识从数据库导出。整份备份 `.local/data.sqlite3` 即可保留这些备份。
- `.local/` 是个人私有数据：不要删除、不要提交、不要放进公开备份或分享包；其中包含交易、持仓、对话、运行产物、访问口令和 API token。

## 7. 本机缓存清理

`scripts/maintenance/cleanup_local.py` 默认 dry-run，仅按白名单清理 `.local` 里可再生的缓存；不会触碰台账、`data.sqlite3`、密钥/token、历史原包、上传资料。

```bash
# 只统计（默认 dry-run；--json 输出聚合数，不含文件名/内容）
python3 scripts/maintenance/cleanup_local.py --dry-run --json

# 真正删除（确认 dry-run 后再执行）
python3 scripts/maintenance/cleanup_local.py --apply

# 按类别调整保留天数；或设置白名单目录总量上限（MB）
python3 scripts/maintenance/cleanup_local.py --dry-run \
  --raw-days 7 --fetch-days 14 --logs-days 14 --runs-days 30 \
  --snapshots-days 30 --test-dirs-days 7 --max-total-mb 2048
```

- 白名单类别：`.local/mcp/<session>/raw`、`.local/mcp/<session>/fetch`、`.local/logs`、`.local/runs`、旧 `.local/snapshots` 文件、`.local/tdx-mcp-test*`。
- `--data-root` 必须指向已存在、非符号链接、名为 `.local` 的目录；扫描不跟随符号链接，删除前再次核对保护名与白名单根。
- 清理脚本不会清理 `data.sqlite3`、历史库、`tdx-api-key.json`、`auth.json`、`api.token` 等敏感文件。

## 8. 密钥、依赖审计与发布前检查

- 密钥只放本机私有文件或环境变量：`TDX_API_KEY` / `TDX_MCP_API_KEY`（设置页保存的 key 在 `.local/tdx-api-key.json`，0600）、`VRA_API_TOKEN`、`VRA_SEC_CONTACT` 等；`auth.json`、`api.token`、`tdx-api-key.json`、`.env`、私钥都不得进入仓库、日志、文档或测试夹具。
- 生产走 HTTPS 反向代理；应用只在检测到 HTTPS 代理或 `VRA_HSTS=1` 时发送 HSTS，统一安全头由应用设置，nginx 避免重复 `add_header`，访问日志不记录查询串。
- 发布前在干净上下文里做只读密钥扫描（工作树、HEAD、完整历史都要扫）：

```bash
node scripts/secret-scan.mjs --worktree
node scripts/secret-scan.mjs --tree
node scripts/secret-scan.mjs --all
```

- 依赖安全审计：

```bash
sh scripts/security-audit
```

  该脚本对 `orchestrator` / `desktop` 执行 `npm audit --omit=dev --audit-level=high`，并用 `pip-audit` 检查 `.agents/skills/data-access/scripts/requirements.txt`；需要联网查询漏洞库，离线失败**不算通过**。CI 的 `dependency-audit` job 与 `.github/dependabot.yml` 已配置；本机离线环境尚未实际执行真实漏洞扫描，不要在文档或发布说明中声称已通过。

## 9. 每日自动维护（staging 副本 + systemd timer）

> 模板与脚本已就绪，**已于 2026-12-30 完成首次真实维护并安装/启用 timer**（core 19:00，lhb 17:20/18:35，下次触发 2026-12-31）。首次上线验收流程：先 `--mode check` / `--mode dry-run`，再手动跑一次 `--mode core` 观察日志与健康检查，确认无误后再 `enable --now` 定时器（已按此验收并执行）。
>
> 原 §5 的「停服务 → 备份 → 加锁 → 写入 → 重启」维护协议仍然有效。本节的 runner 把同一协议自动化：更新在 **staging 副本** 上完成（服务全程在线），成功后才短暂停服做同目录原子 rename 切换。**不要**在 runner 运行时同时手动写库或运行另一个维护脚本；生产维护锁只在切换阶段短暂持有。

### 9.1 文件与职责

| 文件 | 用途 |
|---|---|
| `scripts/astock/daily_update_runner.sh` | 主入口：只读计划 → staging 更新 → 校验 → 短暂停服/指纹复核/维护锁/备份/rename 切换 → 启动 → 健康检查 → 失败自动回滚；含 runner flock、磁盘/权限/属主检查、备份保留与过期 staging 清理 |
| `scripts/astock/daily_update_runner_json.mjs` | runner 使用的 JSON 解析小工具（不依赖 jq；除内部 `lock-token` 外不输出 token；只输出受控 key 的 readiness 摘要） |
| `deploy/ashare-review-workbench-daily-update.service` / `.timer` | 核心阶段（`calendar,daily,auction,pools,index,fund,derived,minute,ref`；`minute` 抓同花顺全市场 m1 写分钟 Parquet 并回填竞价），Mon..Fri 19:00 Asia/Shanghai |
| `deploy/ashare-review-workbench-daily-lhb.service` / `.timer` | `calendar,lhb` 阶段：Mon..Fri 17:20 首抓、18:35 日终兜底，均 Asia/Shanghai |
| `scripts/astock/tests/test_daily_update_runner.py` | 离线测试：临时 DB + fake `systemctl`/`curl`/`df`/`cp`/CLI，不触碰真实库和服务 |

每次执行流程：

1. **前置检查**：拒绝 root 运行（除测试环境显式 `RUNNER_ALLOW_ROOT=1`）；当前 uid 必须等于生产库及其目录的所属 uid（生产为 `admin:admin`）；数据库存在、非符号链接、文件 0600/目录 0700；API token 文件与将被读取的 TDX key 文件也必须 0600 且非符号链接；可用磁盘充足；生产维护锁不是 active。只读计划用 `daily_update.ts --dry-run`（**不改生产库、不加锁、不取数**）。
2. **只读计划**：对最近 `BACKFILL_WINDOW_DAYS`（默认 7）天窗口做 dry-run 计划。已完成/非交易日/无需变更时直接 `status=noop` 退出 0，**不复制、不停服、不切换**。北京时间 15:05 前核心模式、17:05 前 lhb 模式的窗口结束日自动回退到昨天。
   - `lhb` 模式的 stages 是 `calendar,lhb`：本地日历不覆盖时 staging 会先补日历，再判定是否交易日；节假日判为非交易日 → noop 0，不会提前 exit 3；核心维护失败次日的 lhb 也能自行补上日历。
   - dry-run 计划即使出现 `calendar_uncovered` 也会进入 staging 让 calendar 阶段判定，不在 runner 侧提前失败。
3. **staging 更新**：复制前记录并核对生产库指纹（`dev:inode:size:mtime`），复制为同目录 `astock.db.staging-<runid>`（0600，`umask 077`），再执行 `daily_update.ts --db <staging> --no-backup --work-dir <run>/work --stages ...`。staging 使用自己的 `<staging>.maintenance.lock` 和工作目录，调用时显式 `env -u ASTOCK_HISTORY_LOCK_FILE`；**不会**让在线页面看到生产 `maintenance` 错误，也不会写生产库。备份由 runner 负责，因此 CLI 传 `--no-backup`。
   - 摘要校验：`validation.status` 只接受 `ok` / `warn`（缺失、`failed`、未知状态均按失败）；`changed` 计入 `ok`/`partial`/`rows_written>0`/`marker_refreshed`（含日历补完成水位的 `already_present_marker_refreshed`）/marker-refresh 类 skip reason/migration 新建表与目录行；`derived` 的 dry-run 与实际重算条件（三派生表完成 + `market_breadth` 行数 ≥2 + 上游 dirty）已对齐。
   - 非交易日跳过：窗口结束日为非交易日且变更只来自 calendar 阶段/日历补水位（或 `dates=0` 且存在非交易日），即使 calendar 阶段在 staging 写入了日历行 → `status=noop` 退出 0，不切换；若窗口内历史交易日有实际 lhb/数据写入则正常切换。
4. **更新失败不切换**：CLI 退出非 0 / validation failed / summary 无法解析时，生产库和服务保持原样，退出非零；保留日志与摘要，默认清理 staging 副本（`--keep-staging` 或 `DAILY_UPDATE_KEEP_FAILED_STAGING=1` 可保留，swap 失败路径同样生效）。`lhb` 模式如果只是 `not_ready`（17:20 东财尚无事件、未到 18:30 日终确认），不改生产库并退出 **0**（约定状态），18:35 再次执行。
5. **切换（仅当摘要显示有实际变更）**：不直接写生产库。顺序：
   1. 停止 `ashare-review-workbench.service` 并确认 `is-active` 非 active；停服超时会输出恢复指引并尝试重启/安全收尾；
   2. `maintenance_lock.py acquire` 获取 `<db>.maintenance.lock`（`ASTOCK_HISTORY_LOCK_FILE` 设置时尊重该路径并告警记录；TTL 默认 30 分钟；token 只存内存/锁文件）；
   3. 停止后、rename 前再次比较生产库指纹（`dev:inode:size:mtime`）与 staging 复制时记录值；不一致立即中止、不替换生产库、尽力重启服务并给出指引；
   4. 旧生产库 rename 为 `astock.db.bak-<YYYYMMDD-HHMMSS>`（不覆盖已有备份）→ staging rename 为生产库 → 保持 0600/目录 0700 → fsync 文件与目录；
   5. 释放维护锁（token 通过 `ASTOCK_MAINTENANCE_LOCK_TOKEN` 环境变量传给 `maintenance_lock.py release`，不出现在命令行参数）→ 启动服务。
6. **健康检查**：轮询 `HEALTH_URL`（默认 `http://127.0.0.1:8770/health`）与 `READY_URL`（默认 `http://127.0.0.1:8770/health/ready`）；`/health` 需 HTTP 200 且 `ok:true`，`/health/ready` 需 HTTP 200、`ok:true`、`status` 为 `ready` **或 `degraded`**（`degraded` 表示非关键项 warn，不触发回滚）。日志记录 `ready_status` 与 `ready_fails`/`ready_warns`（仅受控 check 名，不含路径/值）。Bearer token 从 `VRA_API_TOKEN` 或 `HEALTH_TOKEN_FILE`（默认 `.local/api.token`，0600）读取；仅写入本次 run 目录下 0600 的 curl 配置文件（退出即删除），**不打印、不进日志/摘要**。
7. **自动回滚**：停服/加锁/rename/启动/健康检查任一步失败：停服 → 获取维护锁（若只是切换锁被占用且生产库未变：按 `ROLLBACK_LOCK_WAIT_SEC` 等待/重试对方释放锁后再尝试重启服务）→ 把已替换的新生产库移为 `astock.db.rolledback-<runid>`（保留排查，默认 24h 后由下次运行清理）→ 备份 rename 回生产库（0600）→ fsync → 释放维护锁 → 启动服务并再次健康检查 → 退出 1。
   - 只要曾成功停止服务且最终未确认 `active`：不记录 `rollback_complete=1`，状态额外写 `service_left_stopped=1` 并输出恢复指引；若生产维护锁仍被占用导致不能启动，指引明确要求确认锁释放后再启动。健康检查未通过不会宣称完成。
8. **收尾**：成功后仅清理 runner 自己创建的旧备份（默认保留最新 7 份，只匹配 `astock.db.bak-<YYYYMMDD-HHMMSS>` 普通文件；**不碰** legacy/manual 的 `.bak-YYYYMMDD` 或其他文件）；只在只读生产锁检查通过后清理过期 staging/rolledback（含 `.wal`/`.maintenance.lock` 伴生文件，`STAGING_MAX_AGE_HOURS` 默认 24h）与旧 run/日志；写 `status.json`/`last-status.json` 与日志（`skipped_locked` 也走 `finish` 写状态）。

### 9.2 权限、密钥与配置约定

- 运行用户：`admin:admin`（单元已指定），与 `astock.db`、目录、`.local` 属主一致。root 直接运行会在创建任何状态目录/锁文件之前被拒绝（避免误用 sudo 留下 root 所有的 `STATE_DIR`/`logs`/`runner.lock`）；`/mnt/storage/data/astock` 目录保持 **0700**，`astock.db` 与所有备份 **0600**；token/tdx-key 文件必须 **0600**；新 staging/备份/日志/摘要均 `umask 077` 创建并显式 chmod。
- 停/启主服务权限：service 以 `admin` 运行，`systemctl stop/start ashare-review-workbench.service` 需要授权。本机 `admin` 有 `NOPASSWD: ALL` sudo，runner 在非 root 且 `sudo -n systemctl --version` 可用时自动使用 `sudo -n systemctl ...`。因此维护单元**不能设置 `NoNewPrivileges=true`**（否则 sudo 无法提权）；如改用 polkit 或包装脚本，设置 `SYSTEMCTL_BIN=/path/to/wrapper`。
- 密钥：unit 不写任何 key/token。`TDX_API_KEY`/`TDX_MCP_API_KEY` 环境变量优先；都没有时 runner 读 `TDX_KEY_FILE`（默认 `$VRA_DATA_ROOT/tdx-api-key.json`，0600）的 `apiKey`，仅以环境变量传给取数子进程，不打印/不落日志。API token 仅用于健康检查 curl 配置（见上）。`maintenance_lock.py release` 支持环境变量 `ASTOCK_MAINTENANCE_LOCK_TOKEN`，runner 不再把锁 token 放到命令行参数。
- 生产锁路径：默认 `<db>.maintenance.lock`；若环境设置 `ASTOCK_HISTORY_LOCK_FILE`，swap 阶段尊重该路径并记录 `prod_lock_file_override`；staging CLI 始终清除该环境变量。
- fund 代码只由 `daily_update.ts` 从 `ASTOCK_FUND_CODES` / `ASTOCK_FUND_CODES_FILE` 或默认 `~/.config/ashare-review-workbench/fund_codes.txt` 读取；runner 不打印、不复制。未配置时 `fund` 阶段跳过并记缺口（不算失败）。本机目前没有默认基金文件，按需创建（0600）或设置 `ASTOCK_FUND_CODES_FILE`（不要把代码写进仓库/日志）。
- staging CLI 环境：显式清除 `ASTOCK_HISTORY_LOCK_FILE`；沿用与 `ashare-review-workbench.service` 一致的环境变量（unit 已设置 `ASTOCK_HISTORY_DB`、`VRA_STATE_DIR`、`VRA_FETCH_CONCURRENCY=4`、`VRA_FETCH_QUEUE_TIMEOUT_MS=30000`、`VRA_FETCH_MAX_BUFFER_MB=12`、`VRA_EM_LOCK_TIMEOUT_SEC=45`、`VRA_HTTP_CROSS_PROCESS_THROTTLE=1`）。手动以 admin 运行时未设置的变量由 runner 按相同默认值导出（`VRA_STATE_DIR` 默认 `$REPO/.local/state`）。
- 调度时区：timer 的 `OnCalendar` 显式带 `Asia/Shanghai`（本机 systemd 257 已验证；旧版若不支持该后缀，改写为等价 UTC：19:00→11:00、17:20→09:20、18:35→10:35）。`Persistent=true` 与 runner 的窗口/幂等保证机器或服务停机后补最近缺失交易日（最多 `BACKFILL_WINDOW_DAYS` 天，默认 7，范围 1..60），不会无限回补。
- systemd 单元：两个 service 与两个 timer 均加 `RequiresMountsFor=/mnt/storage /mnt/storage/projects/ashare-review-workbench`；service 不写 `[Install] WantedBy`（只 `enable` timer）。

### 9.3 首次部署与 schema 迁移

- `daily_update.ts` 首次在 staging 上运行会自动执行幂等 `migrateSchema`（创建 `index_daily`/`fund_daily`/`market_breadth`/`app_daily_readings`/`app_settled_pool`/`ref_eastmoney_*` 及 `dataset_catalog` 行），**只改 staging**，成功后随原子切换进入生产库；失败则不切换，生产库保持原状。不要在运行中的服务旁直接运行 `schema_migrate.ts --db /mnt/storage/data/astock/astock.db`。
- 如需只读预览将创建哪些表（不写盘、不加锁）：

```bash
node scripts/astock/schema_migrate.ts --db /mnt/storage/data/astock/astock.db --dry-run
```

- 首次验收建议顺序（需维护窗口批准）：
  1. `scripts/astock/daily_update_runner.sh --mode check`（只读环境检查）
  2. `scripts/astock/daily_update_runner.sh --mode dry-run`（只读计划，确认 `would_update`/`noop` 与窗口日期）
  3. `sudo systemctl start ashare-review-workbench-daily-update.service`（等价 `--mode core`；观察 `journalctl -u ...` 与 `.local/state/daily-update/last-status.json`，确认 `status=swapped`、`/health` 与 `/health/ready` 正常、`astock.db` 已更新且备份存在）
  4. 再安装并 `enable --now` 两个 timer（见 9.4）。

### 9.4 安装、启用与超时余量（已于 2026-12-30 安装并启用；下次触发 2026-12-31）

```bash
cd /mnt/storage/projects/ashare-review-workbench
sudo cp deploy/ashare-review-workbench-daily-update.service /etc/systemd/system/
sudo cp deploy/ashare-review-workbench-daily-update.timer /etc/systemd/system/
sudo cp deploy/ashare-review-workbench-daily-lhb.service /etc/systemd/system/
sudo cp deploy/ashare-review-workbench-daily-lhb.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ashare-review-workbench-daily-update.timer ashare-review-workbench-daily-lhb.timer
systemctl list-timers 'ashare-review-workbench-*'
systemd-analyze calendar 'Mon..Fri *-*-* 19:00:00 Asia/Shanghai' 'Mon..Fri *-*-* 17:20:00 Asia/Shanghai' 'Mon..Fri *-*-* 18:35:00 Asia/Shanghai'
```

- 两个 service 是 oneshot，不带 `[Install]`，只 `enable` timer（`WantedBy=timers.target`）。
- 超时余量约定：`TimeoutStartSec > UPDATE_TIMEOUT_SEC + RUNNER_LOCK_WAIT_SEC + 复制/回滚/健康检查/清理余量`；`TimeoutStopSec=5min`。
  | 单元 | `UPDATE_TIMEOUT_SEC` | `RUNNER_LOCK_WAIT_SEC` | `TimeoutStartSec` | `TimeoutStopSec` |
  |---|---|---|---|---|
  | core（19:00） | 10800（3h） | 0 | 5h | 5min |
  | lhb（17:20/18:35） | 3000（50m） | 900（15m） | 2h | 5min |
- 查看状态/日志：`systemctl status ashare-review-workbench-daily-update.timer ashare-review-workbench-daily-lhb.timer`、`journalctl -u ashare-review-workbench-daily-update.service -u ashare-review-workbench-daily-lhb.service -f`。
- 手动触发（等价 timer 到点）：`sudo systemctl start ashare-review-workbench-daily-update.service` / `sudo systemctl start ashare-review-workbench-daily-lhb.service`。不要用 `restart` 制造并发。
- **lhb 与 core 长耗时重叠**：两者共用 runner flock。核心维护 19:00 启动（2026-12-30 实测：baostock 当日全市场日 K 约 17:30 后发布、中证官方北证 50 日线实测 17:33 仍不可用、18:33 已可用（约 18:30 前发布），16:05 过早会因当日无数据失败），正常一个交易日约 30–60 分钟；若某次补数窗口较长仍未结束，下一个交易日 17:20 的 lhb 会等待最多 900 秒，仍拿不到锁则以 `status=skipped_locked`（退出 0，写 status.json/last-status.json）跳过，后续 lhb 窗口会按 7 天窗口补抓历史日（历史日不受 18:30 日终限制），也可手动 `sudo systemctl start ashare-review-workbench-daily-lhb.service` 或 `--mode lhb` 补抓；core 模式本身不包含 lhb，不要依赖 core 补龙虎榜。
- 暂停调度（不删模板）：`sudo systemctl stop ashare-review-workbench-daily-update.timer ashare-review-workbench-daily-lhb.timer`；回滚/清理前先停 timer。

### 9.5 手动命令与只读演练

```bash
cd /mnt/storage/projects/ashare-review-workbench
# 只读环境检查 / 只读计划（不复制、不停服、不发请求）
scripts/astock/daily_update_runner.sh --mode check
scripts/astock/daily_update_runner.sh --mode dry-run

# 手动核心维护 / 龙虎榜（按当前北京时间窗口补缺失交易日；all 含 lhb，建议 17:05 后）
scripts/astock/daily_update_runner.sh --mode core
scripts/astock/daily_update_runner.sh --mode lhb
scripts/astock/daily_update_runner.sh --mode all

# 只更新 staging 不切换（验证/排查，不碰服务）
scripts/astock/daily_update_runner.sh --mode core --no-swap
# 强制重取目标日（手动显式使用；timer 不传）
scripts/astock/daily_update_runner.sh --mode core --force
# 失败时保留 staging 副本排查（默认清理；swap 失败路径同样生效）
scripts/astock/daily_update_runner.sh --mode core --keep-staging
```

- 以 `admin` 身份执行（例如 `sudo -u admin -H bash -c 'cd /mnt/storage/projects/ashare-review-workbench && scripts/astock/daily_update_runner.sh --mode check'`），不要用 root 直接跑生产路径。
- 结构化事件写入 stdout/journal 与 `.local/state/daily-update/logs/<runid>.log`；每次运行摘要写入 `.local/state/daily-update/runs/<runid>/{plan.json,plan.stderr,update.json,update.stderr,status.json}` 与 `last-status.json`（目录 0700、文件 0600；`update.json` 可能含缺口/表名/日期，不含 token/key，只留本机 `.local`）。
- 人工运维可选：`DAILY_UPDATE_STAGES_OVERRIDE="calendar,daily,auction,pools,fund,derived,ref"` 可临时覆盖阶段列表（例如某外部源当日尚未发布时先跳过该阶段、后续再补；默认不设，systemd 单元不要设置）。
- 退出码：`0` 成功/无需变更/`lhb_not_ready`/`no_swap`/`skipped_locked`/`skipped_maintenance_lock`/只读模式；`2` 参数或环境前置条件（root/属主/权限不安全、token/key 0600 校验失败、磁盘不足等）；`3` 更新失败或校验失败；`1` 致命错误/切换或回滚失败。具体看 `status`/`last-status.json` 与日志 `status=`（`swapped`、`noop`、`lhb_not_ready`、`lhb_waiting`、`skipped_maintenance_lock`、`skipped_locked`、`update_failed`、`update_validation_failed`、`update_timeout`、`disk_insufficient`、`rolled_back`、`rollback_failed` 等）以及 `service_left_stopped=1` 字段。

### 9.6 备份保留、回滚与恢复

- 备份文件名：`/mnt/storage/data/astock/astock.db.bak-<YYYYMMDD-HHMMSS>`（0600，`admin:admin`）；同名冲突追加 `-<runid>`，**不覆盖已有文件**。默认保留最新 `BACKUP_KEEP_COUNT=7` 份（按文件名时间戳排序，最新必留；`BACKUP_KEEP_DAYS>0` 时额外按 mtime 清理更旧备份）。手工/legacy 命名的 `.bak-YYYYMMDD` 不会被 runner 自动删除。
- 切换失败自动回滚：runner 把被替换的新库留为 `astock.db.rolledback-<runid>`（下一次运行超过 `STAGING_MAX_AGE_HOURS` 后清理），生产库由备份原子恢复。切换锁被占用但生产库未变时，先等待/重试锁释放再尝试重启服务；停服超时/健康失败/锁仍被占等情况下若服务最终未确认 active，不记 `rollback_complete=1`，状态带 `service_left_stopped=1` 并输出「恢复指引」。手工恢复原则同 §6：
  1. `systemctl stop ashare-review-workbench.service`（必要时 `sudo -n systemctl`）并确认不是 active；
  2. 检查维护锁：`maintenance_lock.py status --db ... --lock-file ...`，确认无其他维护进程后用 token（可用环境变量 `ASTOCK_MAINTENANCE_LOCK_TOKEN`）或 `--force` 释放；锁仍被占用时不要启动服务；
  3. 把损坏/新库移走（0600），把最近的 `astock.db.bak-*` rename 回 `astock.db`（属主 `admin:admin`、目录 0700、文件 0600）；
  4. `systemctl start ashare-review-workbench.service`，按 §4 检查 `/health`、`/health/ready`，确认无遗留 `.wal`。
- 生产库在 staging 更新期间被外部修改/替换（复制前/复制后/切换前指纹不一致）：runner 中止更新或切换，不替换生产库，清理本次 staging，并输出指引。
- 手工回退到之前某次成功切换的版本：先停两个 timer，再按 §5/§6 停服务、加锁、备份当前库、恢复目标 `.bak-*`、启动检查；不要直接覆盖运行中的库。

### 9.7 可调环境变量（默认值即生产安全值）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DAILY_UPDATE_DB_PATH` | `${ASTOCK_HISTORY_DB:-/mnt/storage/data/astock/astock.db}` | 生产 DuckDB 路径（须与主服务 `ASTOCK_HISTORY_DB` 一致） |
| `DAILY_UPDATE_SERVICE` | `ashare-review-workbench.service` | 停/启的服务名 |
| `SYSTEMCTL_BIN` | 自动：root 用 `systemctl`；非 root 且 `sudo -n` 可用时用 `sudo -n systemctl`；否则 `systemctl` | 可指向自定义包装脚本 |
| `NODE_BIN` / `PYTHON_BIN` | `node` / 仓库 `.venv/bin/python`（不存在时 `python3`） | 解释器 |
| `DAILY_UPDATE_CLI` / `DAILY_UPDATE_JSON_HELPER` | `scripts/astock/daily_update.ts` / `scripts/astock/daily_update_runner_json.mjs` | 测试可替换 |
| `VRA_STATE_DIR` | `$REPO/.local/state` | 与主服务一致；下方目录默认在其下 |
| `DAILY_UPDATE_STATE_DIR` / `DAILY_UPDATE_LOG_DIR` | `$VRA_STATE_DIR/daily-update` / `<state>/logs` | run/日志/锁/摘要目录（0700/0600） |
| `VRA_DATA_ROOT` | `$REPO/.local` | `api.token`、`tdx-api-key.json` 默认根 |
| `HEALTH_TOKEN_FILE` / `VRA_API_TOKEN` | `$VRA_DATA_ROOT/api.token` / 未设置 | 健康检查 Bearer token 来源；不打印；文件须 0600 |
| `TDX_KEY_FILE` | `$VRA_DATA_ROOT/tdx-api-key.json` | 环境变量 `TDX_API_KEY`/`TDX_MCP_API_KEY` 未设时读取 `apiKey`；不打印；文件须 0600 |
| `HEALTH_URL` / `READY_URL`（或 `DAILY_UPDATE_HEALTH_URL`/`DAILY_UPDATE_READY_URL`） | `http://127.0.0.1:8770/health` / `/health/ready` | 健康检查端点 |
| `HEALTH_TIMEOUT_SEC` / `HEALTH_INTERVAL_SEC` / `HEALTH_REQUEST_TIMEOUT_SEC` | `90` / `2`（≥1）/ `5`（≥1） | 启动后轮询健康检查；接受 ready/degraded |
| `SERVICE_STOP_TIMEOUT_SEC` / `SERVICE_START_TIMEOUT_SEC` | `45` / `30` | systemd 状态等待 |
| `BACKFILL_WINDOW_DAYS` | `7` | 自然日窗口（1..60），透传 `--max-window-days`；已有完成水位/非交易日幂等跳过 |
| `BACKUP_KEEP_COUNT` / `BACKUP_KEEP_DAYS` | `7` / `0`（关闭） | runner 备份保留份数/额外保留天数（至少保留最新 1 份） |
| `DISK_GROWTH_PERCENT` / `DISK_MARGIN_MB` / `WORK_MIN_FREE_MB` | `20` / `512` / `512` | 复制前磁盘余量检查（DB 目录与 state/work 目录） |
| `UPDATE_TIMEOUT_SEC` / `PLAN_TIMEOUT_SEC` | `10800`（3h） / `120` | 更新/计划子进程超时（0 关闭）；超时不切换 |
| `RUNNER_LOCK_WAIT_SEC` | `0`（lhb 单元为 900） | runner flock 等待秒数；等不到则 `skipped_locked` 退出 0 并写状态 |
| `ROLLBACK_LOCK_WAIT_SEC` / `ROLLBACK_LOCK_POLL_SEC` | `15` / `1`（≥1） | 加锁失败且 DB 未变时等待对方释放锁的秒数/轮询间隔 |
| `STAGING_MAX_AGE_HOURS` | `24` | 清理过期 `.staging-*`/`.rolledback-*`（含伴生 `.wal`/`.maintenance.lock`） |
| `RUN_KEEP_DAYS` / `LOG_KEEP_DAYS` | `14` / `30` | 清理旧 run 目录/日志 |
| `SWAP_LOCK_TTL_MIN` | `30`（≥1） | 切换阶段生产维护锁 TTL |
| `ASTOCK_HISTORY_LOCK_FILE` | 未设置 | 设置时 swap 阶段使用该生产维护锁路径（staging CLI 仍清除）；日志记录 override |
| `CURL_BIN` / `DF_BIN` / `CP_BIN` | `curl` / `df` / `cp` | 依赖注入（测试/自定义环境） |
| `RUNNER_NOW` | 未设置 | 仅测试/复现：ISO 8601 带时区时间，覆盖“北京今天/窗口”与 CLI `--now`（支持 `Z` 等非 +08 写法） |
| `DAILY_UPDATE_KEEP_FAILED_STAGING` / `DAILY_UPDATE_KEEP_WORK` | `0` | 失败保留 staging / 保留 work 目录（排查用） |
| `RUNNER_ALLOW_ROOT` / `RUNNER_ALLOW_OWNER_MISMATCH` / `RUNNER_ALLOW_INSECURE_PERMS` | `0` | 仅测试/特殊运维，**生产不要设置**（root 默认被拒绝） |

### 9.8 测试与本地验证

离线测试不触碰真实 `/mnt/storage/data/astock/astock.db`、真实 `systemctl` 或生产 service：

```bash
.venv/bin/python -m pytest scripts/astock/tests/test_daily_update_runner.py -q
bash -n scripts/astock/daily_update_runner.sh
shellcheck -S warning scripts/astock/daily_update_runner.sh
node --check scripts/astock/daily_update_runner_json.mjs
systemd-analyze verify deploy/ashare-review-workbench-daily-update.service deploy/ashare-review-workbench-daily-update.timer \
  deploy/ashare-review-workbench-daily-lhb.service deploy/ashare-review-workbench-daily-lhb.timer
systemd-analyze calendar 'Mon..Fri *-*-* 19:00:00 Asia/Shanghai' \
  'Mon..Fri *-*-* 17:20:00 Asia/Shanghai' 'Mon..Fri *-*-* 18:35:00 Asia/Shanghai'
```

测试覆盖：成功才停服切换且备份/权限/保留份数正确；CLI 非 0/partial/validation failed/缺失或非法 validation 状态/摘要损坏不切换且不碰服务；健康检查 `ready` 与 `degraded` 成功、`not_ready`/503 与健康超时触发回滚；回滚健康仍失败输出恢复指引；加锁失败（锁持续占用时 `service_left_stopped=1`＋指引；等待期间释放则恢复服务）与停服超时（不误报 `rollback_complete=1`＋指引）；生产库指纹在复制期间/切换前变化中止且不替换；`--no-swap`/`--force`/`--mode all`/`--keep-staging`（含 swap 失败路径）；`lhb` not_ready 退出 0；工作日节假日＋本地日历过期时 lhb noop 0（含 calendar-only 变更在非交易日跳过）；dry-run/check 只读；非交易日/已完成 noop 提前跳过；磁盘不足；runner flock 等待与 `skipped_locked` 状态写入；更新超时；marker refresh（含日历补水位与 dry-run planned）与 migration 计入 changed；derived dry-run 与实际重算条件一致；`BACKUP_KEEP_DAYS`；staging copy 失败/大小不一致/复制期间生产库变化；`RUNNER_NOW` 非 +08 时区与 15:05 边界；stale staging 及伴生文件清理；root 拒绝/token/key 0600/非法超时配置；`maintenance_lock.py` 环境变量 token 释放；失败路径/健康检查/回滚路径密钥不泄漏且 staging CLI 不带 `ASTOCK_HISTORY_LOCK_FILE`；root 拒绝发生在创建状态目录/runner.lock 之前；`--keep-staging` 覆盖 summary 不可解析与 token 失败；停服超时后 rollback 成功不重复输出恢复指引；非交易日窗口内 lhb 有真实历史写入时仍正常切换。

### 9.9 上线前风险/未完成项

- 本机 systemd timer 已于 2026-12-30 安装并启用（core 19:00，lhb 17:20/18:35；`systemctl list-timers 'ashare-review-workbench-*'` 下次触发 2026-12-31）。
- 首次真实运行已于 2026-12-30 晚完成（迁移 7 张新表 + 补齐 12-29/12-30 + index 12-24..12-30，记录见 `docs/DATA_SOURCES.md` §5.6）；后续每日增量由已启用的 core/lhb timer 自动执行。
- `daily` 阶段全市场抓取可能持续数十分钟（约 27 分钟/交易日）；19:00 核心任务与 17:20/18:35 龙虎榜共用 runner flock：正常顺序是 lhb 先完成、core 后启动；若 core 拖到很晚，次日 lhb 会等最多 900s，拿不到锁则跳过并由后续交易日 lhb 窗口补抓或手动触发（core 不补 lhb）。
- 生产 `admin` 依赖 `sudo -n systemctl` 停启主服务（当前主机已核实 `NOPASSWD: ALL`）；以后若收紧 sudo 权限，需配置 polkit 或 `SYSTEMCTL_BIN` 包装，否则 stop 失败会保持生产库/服务原样并记录错误。
- `~/.config/ashare-review-workbench/fund_codes.txt` 当前不存在，`fund` 阶段会跳过并记录缺口；需要基金数据时按 §9.2 配置（不要提交到仓库）。
- 生产库/目录权限或属主、token/key 0600 若被改动，runner 会按 §9.2 拒绝执行；先修正权限再运行。
