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
