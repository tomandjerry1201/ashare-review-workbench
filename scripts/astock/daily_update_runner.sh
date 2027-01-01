#!/usr/bin/env bash
# shellcheck disable=SC2317  # cleanup/on_signal 等 trap 处理函数由 shell 间接调用
#
# astock.db 每日自动维护 runner（staging 副本更新 + 快速切换 + 自动回滚）。
#
# 设计:
# - 更新在 staging 副本上执行，期间生产服务保持在线；
# - staging 更新与校验成功后，才短暂停止 ashare-review-workbench.service，获取生产库维护锁，
#   把旧生产库 rename 为备份 .bak-<YYYYMMDD-HHMMSS>，把 staging rename 为生产库，
#   fsync 目录，释放维护锁，启动服务并检查 /health 与 /health/ready；
# - 任何一步失败或健康检查失败：自动回滚到备份并重启校验，退出非零；回滚失败输出恢复指引；
# - 更新失败（CLI 退出非 0 / validation failed）不切换，生产库与服务保持原样；
# - 同一时间只允许一个 runner（flock），生产维护锁仅在切换阶段短暂持有；
# - staging CLI 不继承 ASTOCK_HISTORY_LOCK_FILE，使用 staging 自己的锁/工作目录；
# - 默认不打印任何密钥（TDX key、API token、fund 代码）。
#
# 用法:
#   scripts/astock/daily_update_runner.sh --mode core|lhb|all|dry-run|check
#        [--no-swap] [--force] [--keep-staging] [--help]
#
# 退出码:
#   0 成功（swapped / noop / lhb_not_ready / no_swap / dry-run / check）
#   1 致命/切换失败/回滚失败
#   2 参数或环境前置条件错误（磁盘不足、锁被占用、权限等）
#   3 更新失败/校验失败/未就绪（非 lhb 专用约定时）/日历未覆盖
set -uo pipefail
umask 077
LC_ALL=C

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"

usage() {
  cat <<'EOF'
用法: scripts/astock/daily_update_runner.sh --mode core|lhb|all|dry-run|check [选项]

模式:
  core      核心阶段 daily_update（calendar,daily,auction,pools,index,fund,derived,minute,ref）
  lhb       龙虎榜阶段（先 calendar 判定交易日，再 --stages lhb；日历缺失时 staging 自行补取；17:05 前 not_ready 按约定退出 0）
  all       全部阶段（--stages all；含 lhb，建议 17:05 后手动执行）
  dry-run   只读演练：preflight + CLI --dry-run 计划，不写库、不复制、不停服务、不发请求
  check     只读环境检查（不调用更新 CLI）

选项:
  --no-swap      更新 staging 并校验，但不切换生产库（不停止/启动服务）
  --force        透传 --force 给 daily_update（手动重取目标日；定时器不要使用）
  --keep-staging 结束/失败时保留 staging DB 便于排查
  -h, --help     显示帮助

环境变量（默认值即生产安全值，详见 deploy/README.md 运维章节）:
  DAILY_UPDATE_DB_PATH, DAILY_UPDATE_SERVICE, SYSTEMCTL_BIN, NODE_BIN, PYTHON_BIN,
  DAILY_UPDATE_CLI, DAILY_UPDATE_JSON_HELPER, VRA_STATE_DIR, DAILY_UPDATE_STATE_DIR,
  DAILY_UPDATE_LOG_DIR, VRA_DATA_ROOT, HEALTH_TOKEN_FILE, TDX_KEY_FILE,
  HEALTH_URL, READY_URL, HEALTH_TIMEOUT_SEC, HEALTH_INTERVAL_SEC, HEALTH_REQUEST_TIMEOUT_SEC,
  BACKFILL_WINDOW_DAYS, BACKUP_KEEP_COUNT, BACKUP_KEEP_DAYS,
  DAILY_UPDATE_STAGES_OVERRIDE（人工运维临时覆盖阶段列表，默认不设）,
  DISK_GROWTH_PERCENT, DISK_MARGIN_MB, WORK_MIN_FREE_MB,
  SERVICE_STOP_TIMEOUT_SEC, SERVICE_START_TIMEOUT_SEC, UPDATE_TIMEOUT_SEC,
  RUNNER_LOCK_WAIT_SEC, ROLLBACK_LOCK_WAIT_SEC, ROLLBACK_LOCK_POLL_SEC,
  CURL_BIN, DF_BIN, CP_BIN, RUNNER_NOW(测试/复现), RUNNER_ALLOW_ROOT(仅测试)
EOF
}

MODE="core"
NO_SWAP=0
FORCE=0
KEEP_STAGING_FLAG=0

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      [ $# -ge 2 ] || { printf '[daily_update_runner] --mode 缺少参数\n' >&2; exit 2; }
      MODE="$2"; shift 2 ;;
    --mode=*)
      MODE="${1#*=}"; shift ;;
    core|lhb|all|dry-run|check)
      MODE="$1"; shift ;;
    --no-swap)
      NO_SWAP=1; shift ;;
    --force)
      FORCE=1; shift ;;
    --keep-staging)
      KEEP_STAGING_FLAG=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      printf '[daily_update_runner] 未知参数: %s（--help 查看用法）\n' "$1" >&2
      exit 2 ;;
  esac
done

case "$MODE" in
  core|dry-run|check) STAGES="calendar,daily,auction,pools,index,fund,derived,minute,ref" ;;
  lhb) STAGES="calendar,lhb" ;;
  all) STAGES="all" ;;
  *) printf '[daily_update_runner] 未知模式: %s\n' "$MODE" >&2; exit 2 ;;
esac
# 人工运维可选：临时覆盖阶段列表（例如某个外部源今日未发布时先跳过该阶段，后续再补）
if [ -n "${DAILY_UPDATE_STAGES_OVERRIDE:-}" ]; then STAGES="$DAILY_UPDATE_STAGES_OVERRIDE"; fi

is_uint() { case "${1:-}" in ''|*[!0-9]*) return 1 ;; esac; return 0; }

# ---------------------------------------------------------------- 配置（默认生产安全值）
# 默认库路径相对仓库推导：projects 同级的 data 目录（../../data/astock/astock.db），不写死机器路径
PARENT_DIR="$(cd -- "$REPO_ROOT/../.." && pwd)"
DEFAULT_DB="$PARENT_DIR/data/astock/astock.db"
DB="${DAILY_UPDATE_DB_PATH:-${ASTOCK_HISTORY_DB:-$DEFAULT_DB}}"
SERVICE="${DAILY_UPDATE_SERVICE:-ashare-review-workbench.service}"
STATE_BASE="${VRA_STATE_DIR:-$REPO_ROOT/.local/state}"
STATE_DIR="${DAILY_UPDATE_STATE_DIR:-$STATE_BASE/daily-update}"
LOG_DIR="${DAILY_UPDATE_LOG_DIR:-$STATE_DIR/logs}"
DATA_ROOT="${VRA_DATA_ROOT:-$REPO_ROOT/.local}"
TOKEN_FILE="${HEALTH_TOKEN_FILE:-$DATA_ROOT/api.token}"
TDX_KEY_FILE="${TDX_KEY_FILE:-$DATA_ROOT/tdx-api-key.json}"
NODE_BIN="${NODE_BIN:-node}"
CLI_TS="${DAILY_UPDATE_CLI:-$REPO_ROOT/scripts/astock/daily_update.ts}"
JSON_HELPER="${DAILY_UPDATE_JSON_HELPER:-$REPO_ROOT/scripts/astock/daily_update_runner_json.mjs}"
if [ -z "${PYTHON_BIN:-}" ]; then
  if [ -x "$REPO_ROOT/.venv/bin/python" ]; then
    PYTHON_BIN="$REPO_ROOT/.venv/bin/python"
  else
    PYTHON_BIN="python3"
  fi
fi
HEALTH_URL="${DAILY_UPDATE_HEALTH_URL:-${HEALTH_URL:-http://127.0.0.1:8770/health}}"
READY_URL="${DAILY_UPDATE_READY_URL:-${READY_URL:-http://127.0.0.1:8770/health/ready}}"
CURL_BIN="${CURL_BIN:-curl}"
DF_BIN="${DF_BIN:-df}"
CP_BIN="${CP_BIN:-cp}"

BACKFILL_WINDOW_DAYS="${BACKFILL_WINDOW_DAYS:-7}"
BACKUP_KEEP_COUNT="${BACKUP_KEEP_COUNT:-7}"
BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-0}"
DISK_GROWTH_PERCENT="${DISK_GROWTH_PERCENT:-20}"
DISK_MARGIN_MB="${DISK_MARGIN_MB:-512}"
WORK_MIN_FREE_MB="${WORK_MIN_FREE_MB:-512}"
SERVICE_STOP_TIMEOUT_SEC="${SERVICE_STOP_TIMEOUT_SEC:-45}"
SERVICE_START_TIMEOUT_SEC="${SERVICE_START_TIMEOUT_SEC:-30}"
HEALTH_TIMEOUT_SEC="${HEALTH_TIMEOUT_SEC:-90}"
HEALTH_INTERVAL_SEC="${HEALTH_INTERVAL_SEC:-2}"
HEALTH_REQUEST_TIMEOUT_SEC="${HEALTH_REQUEST_TIMEOUT_SEC:-5}"
UPDATE_TIMEOUT_SEC="${UPDATE_TIMEOUT_SEC:-10800}"
PLAN_TIMEOUT_SEC="${PLAN_TIMEOUT_SEC:-120}"
RUNNER_LOCK_WAIT_SEC="${RUNNER_LOCK_WAIT_SEC:-0}"
STAGING_MAX_AGE_HOURS="${STAGING_MAX_AGE_HOURS:-24}"
ROLLBACK_LOCK_WAIT_SEC="${ROLLBACK_LOCK_WAIT_SEC:-15}"
ROLLBACK_LOCK_POLL_SEC="${ROLLBACK_LOCK_POLL_SEC:-1}"
RUN_KEEP_DAYS="${RUN_KEEP_DAYS:-14}"
LOG_KEEP_DAYS="${LOG_KEEP_DAYS:-30}"
SWAP_LOCK_TTL_MIN="${SWAP_LOCK_TTL_MIN:-30}"
RUNNER_NOW="${RUNNER_NOW:-}"
ALLOW_OWNER_MISMATCH="${RUNNER_ALLOW_OWNER_MISMATCH:-0}"
ALLOW_INSECURE_PERMS="${RUNNER_ALLOW_INSECURE_PERMS:-0}"
ALLOW_ROOT="${RUNNER_ALLOW_ROOT:-0}"
KEEP_WORK="${DAILY_UPDATE_KEEP_WORK:-0}"
KEEP_FAILED_STAGING="${DAILY_UPDATE_KEEP_FAILED_STAGING:-0}"

for _v in BACKFILL_WINDOW_DAYS BACKUP_KEEP_COUNT BACKUP_KEEP_DAYS DISK_GROWTH_PERCENT \
  DISK_MARGIN_MB WORK_MIN_FREE_MB SERVICE_STOP_TIMEOUT_SEC SERVICE_START_TIMEOUT_SEC \
  HEALTH_TIMEOUT_SEC HEALTH_INTERVAL_SEC HEALTH_REQUEST_TIMEOUT_SEC UPDATE_TIMEOUT_SEC \
  PLAN_TIMEOUT_SEC RUNNER_LOCK_WAIT_SEC STAGING_MAX_AGE_HOURS RUN_KEEP_DAYS LOG_KEEP_DAYS \
  SWAP_LOCK_TTL_MIN ROLLBACK_LOCK_WAIT_SEC ROLLBACK_LOCK_POLL_SEC; do
  _val="${!_v}"
  if ! is_uint "$_val"; then
    printf '[daily_update_runner] 配置 %s 必须为非负整数: %s\n' "$_v" "$_val" >&2
    exit 2
  fi
done
unset _v _val
if [ "$BACKFILL_WINDOW_DAYS" -lt 1 ] || [ "$BACKFILL_WINDOW_DAYS" -gt 60 ]; then
  printf '[daily_update_runner] BACKFILL_WINDOW_DAYS 需在 1..60 之间\n' >&2; exit 2
fi
if [ "$BACKUP_KEEP_COUNT" -lt 1 ]; then
  printf '[daily_update_runner] BACKUP_KEEP_COUNT 至少为 1（不要删除全部备份）\n' >&2; exit 2
fi
if [ "$HEALTH_INTERVAL_SEC" -lt 1 ]; then printf '[daily_update_runner] HEALTH_INTERVAL_SEC 至少为 1\n' >&2; exit 2; fi
if [ "$HEALTH_REQUEST_TIMEOUT_SEC" -lt 1 ]; then printf '[daily_update_runner] HEALTH_REQUEST_TIMEOUT_SEC 至少为 1\n' >&2; exit 2; fi
if [ "$SWAP_LOCK_TTL_MIN" -lt 1 ]; then printf '[daily_update_runner] SWAP_LOCK_TTL_MIN 至少为 1\n' >&2; exit 2; fi
if [ "$ROLLBACK_LOCK_POLL_SEC" -lt 1 ]; then printf '[daily_update_runner] ROLLBACK_LOCK_POLL_SEC 至少为 1\n' >&2; exit 2; fi
if [ -z "$DB" ]; then printf '[daily_update_runner] 数据库路径为空\n' >&2; exit 2; fi
case "$DB" in /*) ;; *) DB="$PWD/$DB" ;; esac
DB_DIR="$(dirname -- "$DB")"
DB_NAME="$(basename -- "$DB")"
if [ -n "${ASTOCK_HISTORY_LOCK_FILE:-}" ]; then
  case "$ASTOCK_HISTORY_LOCK_FILE" in
    /*) PROD_LOCK_FILE="$ASTOCK_HISTORY_LOCK_FILE" ;;
    *) PROD_LOCK_FILE="$PWD/$ASTOCK_HISTORY_LOCK_FILE" ;;
  esac
else
  PROD_LOCK_FILE="${DB}.maintenance.lock"
fi

# 北京时间日期/时刻；RUNNER_NOW 用于测试/复现（ISO 8601，带时区）
if [ -n "$RUNNER_NOW" ]; then
  RUN_DATE="$(TZ=Asia/Shanghai date -d "$RUNNER_NOW" +%F 2>/dev/null)" || {
    printf '[daily_update_runner] RUNNER_NOW 无法解析: %s\n' "$RUNNER_NOW" >&2; exit 2; }
  RUN_HM="$(TZ=Asia/Shanghai date -d "$RUNNER_NOW" +%H:%M 2>/dev/null)" || exit 2
else
  RUN_DATE="$(TZ=Asia/Shanghai date +%F)"
  RUN_HM="$(TZ=Asia/Shanghai date +%H:%M)"
fi
RUN_HM_INT=$((10#${RUN_HM//:/}))
RUN_ID="$(TZ=Asia/Shanghai date +%Y%m%d-%H%M%S)-$$"
STAGING_DB="$DB_DIR/${DB_NAME}.staging-$RUN_ID"

# 窗口结束日: 核心模式在北京时间 15:05 前不回补“今天”；lhb 在 17:05 前不回补“今天”
END_DATE="$RUN_DATE"
case "$MODE" in
  core|dry-run|check)
    if [ "$RUN_HM_INT" -lt 1505 ]; then
      END_DATE="$(date -d "$RUN_DATE -1 day" +%F 2>/dev/null)" || { printf '[daily_update_runner] 日期计算失败\n' >&2; exit 2; }
    fi ;;
  lhb)
    if [ "$RUN_HM_INT" -lt 1705 ]; then
      END_DATE="$(date -d "$RUN_DATE -1 day" +%F 2>/dev/null)" || { printf '[daily_update_runner] 日期计算失败\n' >&2; exit 2; }
    fi ;;
  all) : ;;
esac
START_DATE="$(date -d "$END_DATE -$((BACKFILL_WINDOW_DAYS - 1)) days" +%F 2>/dev/null)" || {
  printf '[daily_update_runner] 窗口起始日计算失败\n' >&2; exit 2; }

# 拒绝 root 必须在创建任何目录/锁文件之前（避免误用 sudo 留下 root 所有的状态目录）
if [ "$(id -u)" = "0" ] && [ "$ALLOW_ROOT" != "1" ]; then
  printf '[daily_update_runner] error=refuse_root reason=run_as_db_owner_not_root\n' >&2
  exit 2
fi

# ---------------------------------------------------------------- 目录与日志
mkdir -p -- "$STATE_DIR" "$LOG_DIR" 2>/dev/null || {
  printf '[daily_update_runner] 无法创建状态目录: %s / %s\n' "$STATE_DIR" "$LOG_DIR" >&2; exit 2; }
chmod 700 -- "$STATE_DIR" "$LOG_DIR" 2>/dev/null || true
RUN_DIR="$STATE_DIR/runs/$RUN_ID"
mkdir -p -- "$RUN_DIR" 2>/dev/null || {
  printf '[daily_update_runner] 无法创建运行目录: %s\n' "$RUN_DIR" >&2; exit 2; }
chmod 700 -- "$RUN_DIR" 2>/dev/null || true
LOG_FILE="$LOG_DIR/$RUN_ID.log"
: > "$LOG_FILE" 2>/dev/null || true
chmod 600 -- "$LOG_FILE" 2>/dev/null || true
STARTED_AT="$(TZ=Asia/Shanghai date '+%Y-%m-%dT%H:%M:%S%z')"

log() {
  local line
  line="[daily_update_runner] $(TZ=Asia/Shanghai date '+%F %T') $RUN_ID $*"
  if [ -n "${LOG_FILE:-}" ]; then
    printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null || true
  fi
  printf '%s\n' "$line"
}

guidance_line() {
  local line="[恢复指引] $*"
  if [ -n "${LOG_FILE:-}" ]; then
    printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null || true
  fi
  printf '%s\n' "$line"
}

# ---------------------------------------------------------------- 清理与状态
CLEAN_STAGING_ON_EXIT=0
CURL_CFG=""
SERVICE_STOPPED=0
PROD_LOCK_HELD=0
PROD_LOCK_TOKEN=""
BACKUP_PATH=""
BACKUP_MOVED=0
STAGING_IN_PLACE=0
SWAP_OUTCOME=""
FAILED_DB_PATH=""
SIGNAL_PENDING=0
IN_SWAP=0
ROLLBACK_NO_START=0
STOP_ISSUED=0
STOP_TIMED_OUT=0
SWAP_LOCK_FAILED=0
ROLLBACK_LOCK_STILL_HELD=0
SERVICE_ACTIVE_CONFIRMED=0
SERVICE_LEFT_STOPPED=0
PROD_FP_BEFORE=""
PROD_FP_AT_STAGING=""
PROD_LOCK_FILE="${PROD_LOCK_FILE:-${DB}.maintenance.lock}"

cleanup() {
  if [ -n "$CURL_CFG" ]; then
    rm -f -- "$CURL_CFG" 2>/dev/null || true
  fi
  if [ "${KEEP_WORK:-0}" != "1" ] && [ -n "${RUN_DIR:-}" ] && [ -d "$RUN_DIR" ]; then
    rm -rf -- "$RUN_DIR/work" "$RUN_DIR/plan-work" 2>/dev/null || true
    rm -f -- "$RUN_DIR/.health.json" "$RUN_DIR/.ready.json" 2>/dev/null || true
  fi
  if [ "${CLEAN_STAGING_ON_EXIT:-0}" = "1" ] && [ -n "$STAGING_DB" ]; then
    rm -f -- "$STAGING_DB" "${STAGING_DB}.wal" "${STAGING_DB}.maintenance.lock" 2>/dev/null || true
  fi
}
trap cleanup EXIT

on_signal() {
  local sig="$1"
  if [ "$IN_SWAP" = "1" ]; then
    SIGNAL_PENDING=1
    log "signal_received=$sig during_swap=1 (deferred until swap completes)"
    return 0
  fi
  log "signal_received=$sig"
  case "$sig" in
    INT) exit 130 ;;
    TERM) exit 143 ;;
    *) exit 130 ;;
  esac
}
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM

finish() {
  local status="$1" code="$2"; shift 2
  local -a extra=("$@")
  local logline="status=$status exit_code=$code"
  local kv
  for kv in "${extra[@]}"; do logline+=" $kv"; done
  log "$logline"
  if [ -f "$JSON_HELPER" ] && [ -d "$RUN_DIR" ]; then
    local -a pairs=(
      "run_id=$RUN_ID"
      "mode=$MODE"
      "status=$status"
      "exit_code=$code"
      "db_path=$DB"
      "service=$SERVICE"
      "start_date=$START_DATE"
      "end_date=$END_DATE"
      "started_at=$STARTED_AT"
      "finished_at=$(TZ=Asia/Shanghai date '+%Y-%m-%dT%H:%M:%S%z')"
      "log_file=$LOG_FILE"
    )
    if "$NODE_BIN" "$JSON_HELPER" write-status "$RUN_DIR/status.json" "${pairs[@]}" "${extra[@]}" >/dev/null 2>&1; then
      cp -f -- "$RUN_DIR/status.json" "$STATE_DIR/last-status.json" 2>/dev/null || true
      chmod 600 -- "$RUN_DIR/status.json" "$STATE_DIR/last-status.json" 2>/dev/null || true
    fi
  fi
  exit "$code"
}

maybe_keep_staging() {
  if { [ "$KEEP_STAGING_FLAG" = "1" ] || [ "$KEEP_FAILED_STAGING" = "1" ]; } && [ -n "$STAGING_DB" ] && [ -e "$STAGING_DB" ]; then
    CLEAN_STAGING_ON_EXIT=0
    log "staging_kept=1 path=$STAGING_DB"
  fi
}

# ---------------------------------------------------------------- runner 并发锁
RUNNER_LOCK="$STATE_DIR/runner.lock"
exec 9>>"$RUNNER_LOCK" || { printf '[daily_update_runner] 无法打开 runner 锁: %s\n' "$RUNNER_LOCK" >&2; exit 2; }
chmod 600 -- "$RUNNER_LOCK" 2>/dev/null || true
if [ "$RUNNER_LOCK_WAIT_SEC" -gt 0 ]; then
  if ! flock -w "$RUNNER_LOCK_WAIT_SEC" 9; then
    finish skipped_locked 0 "reason=runner_lock_busy" "wait_sec=$RUNNER_LOCK_WAIT_SEC"
  fi
else
  if ! flock -n 9; then
    finish skipped_locked 0 "reason=runner_lock_busy" "wait_sec=0"
  fi
fi
printf '%s\n' "$RUN_ID" >&9 2>/dev/null || true

# ---------------------------------------------------------------- 前置检查
SYSTEMCTL_ARR=()
resolve_systemctl() {
  if [ -n "${SYSTEMCTL_BIN:-}" ]; then
    SYSTEMCTL_ARR=("$SYSTEMCTL_BIN")
  elif [ "$(id -u)" = "0" ]; then
    SYSTEMCTL_ARR=("systemctl")
  elif command -v sudo >/dev/null 2>&1 && sudo -n systemctl --version >/dev/null 2>&1; then
    # 生产服务以 admin 运行，stop/start 需要 sudo -n（本机 admin 有 NOPASSWD）；
    # 单元不能设 NoNewPrivileges=true，否则 sudo 无法提权。
    SYSTEMCTL_ARR=("sudo" "-n" "systemctl")
  else
    SYSTEMCTL_ARR=("systemctl")
  fi
}

NEED_SWAP_DEPS=0
case "$MODE" in
  core|lhb|all)
    if [ "$NO_SWAP" != "1" ]; then NEED_SWAP_DEPS=1; fi ;;
  check)
    NEED_SWAP_DEPS=1 ;;
esac

get_kv() { # $1=blob $2=key
  printf '%s\n' "$1" | awk -F= -v k="$2" '$1==k {print substr($0, index($0,"=")+1); exit}'
}

require_cmd() {
  if ! command -v -- "$1" >/dev/null 2>&1; then
    log "error=missing_command name=$1"
    return 1
  fi
  return 0
}

check_private_mode() {
  local path="$1" role="$2" mode perm
  mode="$(stat -c %a -- "$path" 2>/dev/null)" || return 1
  perm=$((8#$mode))
  if [ $((perm & 8#077)) -ne 0 ]; then
    if [ "$ALLOW_INSECURE_PERMS" = "1" ]; then
      log "warning=insecure_permissions_overridden role=$role mode=$mode"
      return 0
    fi
    log "error=insecure_permissions role=$role mode=$mode"
    return 1
  fi
  return 0
}

preflight() {
  local ok=0
  if [ "$(id -u)" = "0" ] && [ "$ALLOW_ROOT" != "1" ]; then
    log "error=refuse_root reason=run_as_db_owner_not_root"
    return 1
  fi
  require_cmd "$NODE_BIN" || ok=1
  require_cmd "$PYTHON_BIN" || ok=1
  require_cmd flock || ok=1
  require_cmd stat || ok=1
  require_cmd awk || ok=1
  require_cmd "$DF_BIN" || ok=1
  require_cmd cp || ok=1
  require_cmd "$CP_BIN" || ok=1
  require_cmd mv || ok=1
  require_cmd chmod || ok=1
  require_cmd date || ok=1
  require_cmd find || ok=1
  if [ "$PLAN_TIMEOUT_SEC" -gt 0 ] || [ "$UPDATE_TIMEOUT_SEC" -gt 0 ]; then
    require_cmd timeout || ok=1
  fi
  if [ ! -f "$CLI_TS" ]; then log "error=missing_cli path=$CLI_TS"; ok=1; fi
  if [ ! -f "$JSON_HELPER" ]; then log "error=missing_json_helper path=$JSON_HELPER"; ok=1; fi
  if [ "$NEED_SWAP_DEPS" = "1" ]; then
    require_cmd "$CURL_BIN" || ok=1
    resolve_systemctl
    require_cmd "${SYSTEMCTL_ARR[0]}" || ok=1
    if [ -z "${VRA_API_TOKEN:-}" ]; then
      if [ -L "$TOKEN_FILE" ] || [ ! -f "$TOKEN_FILE" ] || [ ! -r "$TOKEN_FILE" ]; then
        log "error=health_token_file_unreadable path=$TOKEN_FILE"
        ok=1
      else
        check_private_mode "$TOKEN_FILE" token_file || ok=1
      fi
    fi
  fi
  case "$MODE" in
    core|lhb|all)
      if [ -z "${TDX_API_KEY:-}" ] && [ -z "${TDX_MCP_API_KEY:-}" ]; then
        if [ -L "$TDX_KEY_FILE" ]; then
          log "error=tdx_key_file_symlink path=$TDX_KEY_FILE"
          ok=1
        elif [ -e "$TDX_KEY_FILE" ]; then
          if [ ! -f "$TDX_KEY_FILE" ] || [ ! -r "$TDX_KEY_FILE" ]; then
            log "error=tdx_key_file_unreadable path=$TDX_KEY_FILE"
            ok=1
          else
            check_private_mode "$TDX_KEY_FILE" tdx_key_file || ok=1
          fi
        fi
      fi ;;
  esac
  if [ "$ok" != "0" ]; then return 1; fi

  if [ ! -e "$DB" ]; then log "error=db_missing path=$DB"; return 1; fi
  if [ -L "$DB" ] || [ ! -f "$DB" ]; then log "error=db_not_regular_file path=$DB"; return 1; fi
  if [ ! -d "$DB_DIR" ] || [ -L "$DB_DIR" ]; then log "error=db_dir_invalid path=$DB_DIR"; return 1; fi
  if [ ! -r "$DB" ] || [ ! -w "$DB_DIR" ] || [ ! -x "$DB_DIR" ]; then
    log "error=db_permission_denied db_dir=$DB_DIR"
    return 1
  fi
  local my_uid db_uid dir_uid
  my_uid="$(id -u)"
  db_uid="$(stat -c %u -- "$DB" 2>/dev/null)" || db_uid=""
  dir_uid="$(stat -c %u -- "$DB_DIR" 2>/dev/null)" || dir_uid=""
  if [ "$db_uid" != "$my_uid" ] || [ "$dir_uid" != "$my_uid" ]; then
    if [ "$ALLOW_OWNER_MISMATCH" = "1" ]; then
      log "warning=owner_mismatch_overridden current_uid=$my_uid db_uid=$db_uid dir_uid=$dir_uid"
    else
      log "error=owner_mismatch current_uid=$my_uid db_uid=$db_uid dir_uid=$dir_uid"
      return 1
    fi
  fi
  check_private_mode "$DB" db || return 1
  check_private_mode "$DB_DIR" db_dir || return 1
  if [ -e "${DB}.wal" ]; then
    log "error=production_wal_present path=${DB}.wal"
    return 1
  fi
  return 0
}

check_prod_lock_free() {
  local out rc info active reason
  out="$("$PYTHON_BIN" "$REPO_ROOT/scripts/astock/maintenance_lock.py" status \
    --db "$DB" --lock-file "$PROD_LOCK_FILE" 2>/dev/null)"
  rc=$?
  if [ "$rc" -eq 1 ]; then
    unset out
    return 0
  fi
  if [ "$rc" -eq 0 ]; then
    info="$(printf '%s' "$out" | "$NODE_BIN" "$JSON_HELPER" lock-status - 2>/dev/null)" || info=""
    active="$(get_kv "$info" active)"
    reason="$(get_kv "$info" reason)"
    unset out
    if [ "$active" != "0" ]; then
      log "production_maintenance_lock=active reason=${reason:-maintenance}"
      return 3
    fi
    return 0
  fi
  unset out
  log "error=production_lock_status_failed rc=$rc"
  return 2
}

prod_lock_state_quiet() {
  local out rc info active
  out="$("$PYTHON_BIN" "$REPO_ROOT/scripts/astock/maintenance_lock.py" status \
    --db "$DB" --lock-file "$PROD_LOCK_FILE" 2>/dev/null)"
  rc=$?
  if [ "$rc" -eq 1 ]; then
    unset out
    return 0
  fi
  if [ "$rc" -eq 0 ]; then
    info="$(printf '%s' "$out" | "$NODE_BIN" "$JSON_HELPER" lock-status - 2>/dev/null)" || info=""
    active="$(get_kv "$info" active)"
    unset out
    if [ "$active" = "0" ]; then return 0; fi
    return 1
  fi
  unset out
  return 2
}

wait_for_prod_lock_release() {
  local deadline state
  deadline=$(( $(date +%s) + ROLLBACK_LOCK_WAIT_SEC ))
  while :; do
    prod_lock_state_quiet
    state=$?
    if [ "$state" -eq 0 ]; then
      log "rollback_lock_wait=released"
      return 0
    fi
    if [ "$state" -eq 2 ]; then
      log "error=rollback_lock_status_failed"
      return 1
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      log "error=rollback_lock_still_active wait_sec=$ROLLBACK_LOCK_WAIT_SEC"
      return 1
    fi
    sleep "$ROLLBACK_LOCK_POLL_SEC"
  done
}

check_disk_space() {
  local size_bytes need_bytes need_kb avail_kb state_avail_kb need_state_kb
  size_bytes="$(stat -c %s -- "$DB" 2>/dev/null)" || { log "error=db_stat_failed"; return 1; }
  if ! is_uint "$size_bytes"; then log "error=db_size_invalid"; return 1; fi
  need_bytes=$(( size_bytes * (100 + DISK_GROWTH_PERCENT) / 100 ))
  need_kb=$(( (need_bytes + 1023) / 1024 + DISK_MARGIN_MB * 1024 ))
  avail_kb="$("$DF_BIN" -Pk "$DB_DIR" 2>/dev/null | awk 'NR==2 {print $4}')"
  if ! is_uint "$avail_kb"; then log "error=disk_check_unavailable"; return 1; fi
  if [ "$avail_kb" -lt "$need_kb" ]; then
    log "error=insufficient_disk_space target=db_dir needed_kb=$need_kb available_kb=$avail_kb"
    return 1
  fi
  state_avail_kb="$("$DF_BIN" -Pk "$STATE_DIR" 2>/dev/null | awk 'NR==2 {print $4}')"
  if ! is_uint "$state_avail_kb"; then log "error=disk_check_unavailable target=state_dir"; return 1; fi
  need_state_kb=$(( WORK_MIN_FREE_MB * 1024 ))
  if [ "$state_avail_kb" -lt "$need_state_kb" ]; then
    log "error=insufficient_disk_space target=state_dir needed_kb=$need_state_kb available_kb=$state_avail_kb"
    return 1
  fi
  log "disk_check=ok db_needed_kb=$need_kb db_available_kb=$avail_kb state_available_kb=$state_avail_kb"
  return 0
}

cleanup_stale_files() {
  local mins=$(( STAGING_MAX_AGE_HOURS * 60 ))
  if [ "$mins" -gt 0 ] && [ -d "$DB_DIR" ]; then
    while IFS= read -r -d '' f; do
      case "$f" in
        "$STAGING_DB"|"$STAGING_DB".*) continue ;;
      esac
      if rm -f -- "$f" 2>/dev/null; then
        log "pruned_stale_staging=$(basename -- "$f")"
      fi
    done < <(find "$DB_DIR" -maxdepth 1 -type f \
      \( -name "${DB_NAME}.staging-*" -o -name "${DB_NAME}.rolledback-*" \) \
      -mmin +"$mins" -print0 2>/dev/null)
  fi
  if [ "$RUN_KEEP_DAYS" -gt 0 ] && [ -d "$STATE_DIR/runs" ]; then
    while IFS= read -r -d '' d; do
      [ "$d" = "$RUN_DIR" ] && continue
      if rm -rf -- "$d" 2>/dev/null; then
        log "pruned_old_run=$(basename -- "$d")"
      fi
    done < <(find "$STATE_DIR/runs" -mindepth 1 -maxdepth 1 -type d -mtime "+$RUN_KEEP_DAYS" -print0 2>/dev/null)
  fi
  if [ "$LOG_KEEP_DAYS" -gt 0 ] && [ -d "$LOG_DIR" ]; then
    while IFS= read -r -d '' f; do
      if rm -f -- "$f" 2>/dev/null; then
        log "pruned_old_log=$(basename -- "$f")"
      fi
    done < <(find "$LOG_DIR" -maxdepth 1 -type f -name '*.log' -mtime "+$LOG_KEEP_DAYS" -print0 2>/dev/null)
  fi
}

# ---------------------------------------------------------------- 计划（只读 dry-run）
PLAN_WORK=0
PLAN_BAD=0
PLAN_LHB_WAITING=0
PLAN_CAL_UNCOVERED=0
PLAN_DATES=0
PLAN_NONTRADING=0

run_plan() {
  local out="$RUN_DIR/plan.json" err="$RUN_DIR/plan.stderr"
  local -a args=(
    "$CLI_TS" --db "$DB" --start "$START_DATE" --end "$END_DATE"
    --stages "$STAGES" --dry-run --work-dir "$RUN_DIR/plan-work"
    --python "$PYTHON_BIN" --max-window-days "$BACKFILL_WINDOW_DAYS"
  )
  [ -n "$RUNNER_NOW" ] && args+=(--now "$RUNNER_NOW")
  [ "$FORCE" = "1" ] && args+=(--force)
  if [ "$PLAN_TIMEOUT_SEC" -gt 0 ]; then
    ( cd "$REPO_ROOT" && timeout -k 5 "$PLAN_TIMEOUT_SEC" \
        env -u ASTOCK_HISTORY_LOCK_FILE "$NODE_BIN" "${args[@]}" >"$out" 2>"$err" )
  else
    ( cd "$REPO_ROOT" && env -u ASTOCK_HISTORY_LOCK_FILE "$NODE_BIN" "${args[@]}" >"$out" 2>"$err" )
  fi
}

parse_plan() {
  local info key val
  PLAN_WORK=0; PLAN_BAD=0; PLAN_LHB_WAITING=0; PLAN_CAL_UNCOVERED=0; PLAN_DATES=0; PLAN_NONTRADING=0
  if [ ! -s "$RUN_DIR/plan.json" ]; then return 1; fi
  info="$("$NODE_BIN" "$JSON_HELPER" plan "$RUN_DIR/plan.json" 2>/dev/null)" || return 1
  while IFS='=' read -r key val; do
    case "$key" in
      work_needed) PLAN_WORK="${val:-0}" ;;
      bad) PLAN_BAD="${val:-0}" ;;
      lhb_waiting) PLAN_LHB_WAITING="${val:-0}" ;;
      calendar_uncovered) PLAN_CAL_UNCOVERED="${val:-0}" ;;
      dates_count) PLAN_DATES="${val:-0}" ;;
      non_trading_count) PLAN_NONTRADING="${val:-0}" ;;
    esac
  done <<< "$info"
  is_uint "$PLAN_WORK" || PLAN_WORK=1
  is_uint "$PLAN_BAD" || PLAN_BAD=0
  is_uint "$PLAN_LHB_WAITING" || PLAN_LHB_WAITING=0
  is_uint "$PLAN_CAL_UNCOVERED" || PLAN_CAL_UNCOVERED=0
  is_uint "$PLAN_DATES" || PLAN_DATES=0
  is_uint "$PLAN_NONTRADING" || PLAN_NONTRADING=0
  return 0
}

# ---------------------------------------------------------------- staging 更新
load_tdx_key() {
  if [ -n "${TDX_API_KEY:-}" ] || [ -n "${TDX_MCP_API_KEY:-}" ]; then
    log "tdx_key_source=env"
    return 0
  fi
  if [ -f "$TDX_KEY_FILE" ] && [ ! -L "$TDX_KEY_FILE" ]; then
    local key
    key="$("$NODE_BIN" -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const k=j&&typeof j.apiKey==="string"?j.apiKey.trim():"";if(k.length>=8&&k.length<=256&&/^[\x21-\x7E]+$/.test(k)){process.stdout.write(k);}else{process.exit(1);}}catch(e){process.exit(1);}' "$TDX_KEY_FILE" 2>/dev/null)" || key=""
    if [ -n "$key" ]; then
      export TDX_API_KEY="$key"
      key=""
      log "tdx_key_source=file"
    else
      unset key
      log "warning=tdx_key_file_unreadable path=$TDX_KEY_FILE"
    fi
  else
    log "tdx_key_source=none"
  fi
}

run_update() {
  local out="$RUN_DIR/update.json" err="$RUN_DIR/update.stderr"
  local -a args=(
    "$CLI_TS" --db "$STAGING_DB" --start "$START_DATE" --end "$END_DATE"
    --stages "$STAGES" --no-backup --work-dir "$RUN_DIR/work"
    --python "$PYTHON_BIN" --max-window-days "$BACKFILL_WINDOW_DAYS"
  )
  [ -n "$RUNNER_NOW" ] && args+=(--now "$RUNNER_NOW")
  [ "$FORCE" = "1" ] && args+=(--force)
  if [ "$UPDATE_TIMEOUT_SEC" -gt 0 ]; then
    ( cd "$REPO_ROOT" && timeout -k 30 "$UPDATE_TIMEOUT_SEC" \
        env -u ASTOCK_HISTORY_LOCK_FILE "$NODE_BIN" "${args[@]}" >"$out" 2>"$err" )
  else
    ( cd "$REPO_ROOT" && env -u ASTOCK_HISTORY_LOCK_FILE "$NODE_BIN" "${args[@]}" >"$out" 2>"$err" )
  fi
}

# update 摘要字段
U_CHANGED=0
U_CHANGED_COUNT=0
U_SUMMARY_OK=0
U_VALIDATION_STATUS="missing"
U_VALIDATION_FAILED=0
U_OK=0
U_SKIPPED=0
U_FAILED=0
U_PARTIAL=0
U_NOT_READY=0
U_ROWS=0
U_DATES=0
U_NONTRADING=0
U_CALENDAR_ONLY_CHANGED=0
U_END_NONTRADING=0

parse_update() {
  local info key val
  U_CHANGED=0; U_CHANGED_COUNT=0; U_SUMMARY_OK=0; U_VALIDATION_STATUS="missing"
  U_VALIDATION_FAILED=0; U_OK=0; U_SKIPPED=0; U_FAILED=0; U_PARTIAL=0; U_NOT_READY=0
  U_ROWS=0; U_DATES=0; U_NONTRADING=0; U_CALENDAR_ONLY_CHANGED=0; U_END_NONTRADING=0
  if [ ! -s "$RUN_DIR/update.json" ]; then return 1; fi
  info="$("$NODE_BIN" "$JSON_HELPER" update "$RUN_DIR/update.json" "$END_DATE" 2>/dev/null)" || return 1
  while IFS='=' read -r key val; do
    case "$key" in
      changed) U_CHANGED="${val:-0}" ;;
      changed_count) U_CHANGED_COUNT="${val:-0}" ;;
      summary_ok) U_SUMMARY_OK="${val:-0}" ;;
      validation_status) U_VALIDATION_STATUS="${val:-missing}" ;;
      validation_failed) U_VALIDATION_FAILED="${val:-0}" ;;
      ok_stages) U_OK="${val:-0}" ;;
      skipped_stages) U_SKIPPED="${val:-0}" ;;
      failed_stages) U_FAILED="${val:-0}" ;;
      partial_stages) U_PARTIAL="${val:-0}" ;;
      not_ready_stages) U_NOT_READY="${val:-0}" ;;
      rows_written) U_ROWS="${val:-0}" ;;
      dates_count) U_DATES="${val:-0}" ;;
      non_trading_count) U_NONTRADING="${val:-0}" ;;
      calendar_only_changed) U_CALENDAR_ONLY_CHANGED="${val:-0}" ;;
      end_non_trading) U_END_NONTRADING="${val:-0}" ;;
    esac
  done <<< "$info"
  for key in U_CHANGED U_CHANGED_COUNT U_SUMMARY_OK U_VALIDATION_FAILED U_OK U_SKIPPED U_FAILED U_PARTIAL U_NOT_READY U_ROWS U_DATES U_NONTRADING U_CALENDAR_ONLY_CHANGED U_END_NONTRADING; do
    val="${!key:-0}"
    is_uint "$val" || printf -v "$key" '%s' 0
  done
  return 0
}

# ---------------------------------------------------------------- 健康检查
prepare_health_token() {
  local tok="${VRA_API_TOKEN:-}"
  if [ -z "$tok" ]; then
    if [ ! -f "$TOKEN_FILE" ] || [ -L "$TOKEN_FILE" ]; then
      log "error=health_token_missing path=$TOKEN_FILE"
      return 1
    fi
    tok="$(tr -d '\r\n' < "$TOKEN_FILE" 2>/dev/null)" || tok=""
  fi
  if ! [[ "$tok" =~ ^[A-Za-z0-9._~+/=-]{16,}$ ]]; then
    tok=""
    log "error=health_token_invalid"
    return 1
  fi
  CURL_CFG="$RUN_DIR/curl-auth.conf"
  if ! printf 'silent\nshow-error\nmax-time = %s\nheader = "Authorization: Bearer %s"\n' \
      "$HEALTH_REQUEST_TIMEOUT_SEC" "$tok" > "$CURL_CFG"; then
    tok=""
    log "error=health_config_write_failed"
    return 1
  fi
  chmod 600 -- "$CURL_CFG" 2>/dev/null || true
  tok=""
  return 0
}

fetch_http() {
  local url="$1" body="$2" code
  code="$("$CURL_BIN" --config "$CURL_CFG" --output "$body" --write-out '%{http_code}' \
    --max-time "$HEALTH_REQUEST_TIMEOUT_SEC" "$url" 2>/dev/null)"
  HTTP_RC=$?
  HTTP_CODE="$code"
}

wait_health() {
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  local health_body="$RUN_DIR/.health.json" ready_body="$RUN_DIR/.ready.json"
  local attempt=0 h_code h_rc r_code r_rc h_info r_info h_ok r_ok r_status r_fails r_warns h_fails
  local now
  while :; do
    attempt=$((attempt + 1))
    fetch_http "$HEALTH_URL" "$health_body"; h_rc="$HTTP_RC"; h_code="$HTTP_CODE"
    fetch_http "$READY_URL" "$ready_body"; r_rc="$HTTP_RC"; r_code="$HTTP_CODE"
    h_ok=0; r_ok=0; r_status=""; r_fails=""; r_warns=""; h_fails=""
    if [ -f "$health_body" ]; then
      h_info="$("$NODE_BIN" "$JSON_HELPER" readiness "$health_body" 2>/dev/null)" || h_info=""
      h_ok="$(get_kv "$h_info" ok)"; [ -n "$h_ok" ] || h_ok=0
      h_fails="$(get_kv "$h_info" fails)"
    fi
    if [ -f "$ready_body" ]; then
      r_info="$("$NODE_BIN" "$JSON_HELPER" readiness "$ready_body" 2>/dev/null)" || r_info=""
      r_ok="$(get_kv "$r_info" ok)"; [ -n "$r_ok" ] || r_ok=0
      r_status="$(get_kv "$r_info" status)"
      r_fails="$(get_kv "$r_info" fails)"
      r_warns="$(get_kv "$r_info" warns)"
    fi
    if [ "$h_code" = "200" ] && [ "$h_ok" = "1" ] && [ "$r_code" = "200" ] && [ "$r_ok" = "1" ] \
        && { [ "$r_status" = "ready" ] || [ "$r_status" = "degraded" ]; }; then
      log "health_ok=1 attempts=$attempt health_code=$h_code ready_code=$r_code ready_status=$r_status ready_fails=${r_fails:-none} ready_warns=${r_warns:-none}"
      rm -f -- "$health_body" "$ready_body" 2>/dev/null || true
      return 0
    fi
    now="$(date +%s)"
    if [ "$now" -ge "$deadline" ]; then
      log "health_ok=0 attempts=$attempt health_code=${h_code:-none} health_rc=$h_rc health_fails=${h_fails:-none} ready_code=${r_code:-none} ready_rc=$r_rc ready_ok=${r_ok:-0} ready_status=${r_status:-none} ready_fails=${r_fails:-none} ready_warns=${r_warns:-none}"
      return 1
    fi
    sleep "$HEALTH_INTERVAL_SEC"
  done
}

# ---------------------------------------------------------------- 服务与锁
stop_service() {
  STOP_TIMED_OUT=0
  STOP_ISSUED=0
  SERVICE_ACTIVE_CONFIRMED=0
  log "action=stop_service service=$SERVICE"
  if ! "${SYSTEMCTL_ARR[@]}" stop "$SERVICE" >/dev/null 2>&1; then
    log "error=systemctl_stop_failed service=$SERVICE"
    return 1
  fi
  STOP_ISSUED=1
  local deadline=$(( $(date +%s) + SERVICE_STOP_TIMEOUT_SEC ))
  local out rc state now
  while :; do
    out="$("${SYSTEMCTL_ARR[@]}" is-active "$SERVICE" 2>/dev/null)"
    rc=$?
    state="${out%%$'\n'*}"
    case "$state" in
      inactive|failed|unknown)
        log "service_state=stopped state=$state"
        return 0 ;;
      active|activating|deactivating|reloading)
        ;;
      *)
        if [ "$rc" -eq 3 ] || [ "$rc" -eq 4 ]; then
          log "service_state=stopped state=${state:-unknown} rc=$rc"
          return 0
        fi
        log "error=systemctl_is_active_failed rc=$rc state=${state:-none}"
        return 1 ;;
    esac
    now="$(date +%s)"
    if [ "$now" -ge "$deadline" ]; then
      STOP_TIMED_OUT=1
      log "error=service_stop_timeout state=$state"
      return 1
    fi
    sleep 1
  done
}

start_service() {
  log "action=start_service service=$SERVICE"
  local deadline=$(( $(date +%s) + SERVICE_START_TIMEOUT_SEC ))
  local rc=0 out state now
  "${SYSTEMCTL_ARR[@]}" start "$SERVICE" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    log "error=systemctl_start_failed rc=$rc service=$SERVICE"
    return 1
  fi
  while :; do
    out="$("${SYSTEMCTL_ARR[@]}" is-active "$SERVICE" 2>/dev/null)"
    rc=$?
    state="${out%%$'\n'*}"
    if [ "$state" = "active" ]; then
      SERVICE_ACTIVE_CONFIRMED=1
      SERVICE_STOPPED=0
      log "service_state=active"
      return 0
    fi
    now="$(date +%s)"
    if [ "$now" -ge "$deadline" ]; then
      log "error=service_start_timeout state=${state:-unknown} rc=$rc"
      return 1
    fi
    sleep 1
  done
}

acquire_prod_lock() {
  local out rc token
  out="$("$PYTHON_BIN" "$REPO_ROOT/scripts/astock/maintenance_lock.py" acquire \
    --db "$DB" --lock-file "$PROD_LOCK_FILE" \
    --purpose "daily_update_runner $MODE $RUN_ID" --ttl-minutes "$SWAP_LOCK_TTL_MIN" 2>/dev/null)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    unset out
    log "error=prod_lock_acquire_failed rc=$rc"
    return 1
  fi
  token="$(printf '%s' "$out" | "$NODE_BIN" "$JSON_HELPER" lock-token - 2>/dev/null)" || token=""
  unset out
  if [ -z "$token" ]; then
    log "error=prod_lock_token_parse_failed"
    return 1
  fi
  PROD_LOCK_TOKEN="$token"
  token=""
  PROD_LOCK_HELD=1
  log "prod_lock=acquired"
  return 0
}

release_prod_lock() {
  if [ "$PROD_LOCK_HELD" != "1" ]; then return 0; fi
  local out rc
  out="$(ASTOCK_MAINTENANCE_LOCK_TOKEN="$PROD_LOCK_TOKEN" "$PYTHON_BIN" "$REPO_ROOT/scripts/astock/maintenance_lock.py" release \
    --db "$DB" --lock-file "$PROD_LOCK_FILE" 2>/dev/null)"
  rc=$?
  unset out
  if [ "$rc" -ne 0 ]; then
    log "error=prod_lock_release_failed rc=$rc"
    return 1
  fi
  PROD_LOCK_HELD=0
  PROD_LOCK_TOKEN=""
  log "prod_lock=released"
  return 0
}

fsync_path() {
  local p="$1"
  if command -v sync >/dev/null 2>&1; then
    sync -f -- "$p" 2>/dev/null || sync 2>/dev/null || true
  fi
}

choose_backup_path() {
  local ts base i
  if [ -L "$DB_DIR" ] || [ ! -d "$DB_DIR" ]; then return 1; fi
  ts="$(TZ=Asia/Shanghai date +%Y%m%d-%H%M%S)"
  base="$DB_DIR/${DB_NAME}.bak-$ts"
  if [ ! -e "$base" ] && [ ! -L "$base" ]; then BACKUP_PATH="$base"; return 0; fi
  base="$base-$RUN_ID"
  if [ ! -e "$base" ] && [ ! -L "$base" ]; then BACKUP_PATH="$base"; return 0; fi
  i=1
  while [ "$i" -lt 100 ]; do
    base="$DB_DIR/${DB_NAME}.bak-$ts-$RUN_ID-$i"
    if [ ! -e "$base" ] && [ ! -L "$base" ]; then BACKUP_PATH="$base"; return 0; fi
    i=$((i + 1))
  done
  return 1
}

emit_recovery_guidance() {
  local sc="${SYSTEMCTL_ARR[*]:-systemctl}"
  guidance_line "===== 维护未完成，请人工确认/恢复 ====="
  guidance_line "1) 确认服务状态: $sc is-active $SERVICE；需要时停止: $sc stop $SERVICE"
  guidance_line "2) 生产库: $DB"
  guidance_line "   本次备份: ${BACKUP_PATH:-无}（若仍存在）"
  if [ -n "${FAILED_DB_PATH:-}" ]; then
    guidance_line "   被替换出的新库: $FAILED_DB_PATH"
  fi
  guidance_line "   若需手工恢复备份: mv -- '$DB' '${DB}.broken-${RUN_ID}' && mv -- '${BACKUP_PATH:-<备份路径>}' '$DB'"
  guidance_line "3) 维护锁检查: $PYTHON_BIN scripts/astock/maintenance_lock.py status --db $DB --lock-file $PROD_LOCK_FILE"
  guidance_line "   确认无其他维护进程后释放: $PYTHON_BIN scripts/astock/maintenance_lock.py release --db $DB --lock-file $PROD_LOCK_FILE --force"
  if [ "$ROLLBACK_LOCK_STILL_HELD" = "1" ]; then
    guidance_line "   生产维护锁仍被占用，请先确认其他维护已结束并释放锁，再执行启动服务（不要并发写入生产库）。"
  fi
  if [ "$SERVICE_LEFT_STOPPED" = "1" ]; then
    guidance_line "   服务当前未确认 active（可能仍处于停止/降级）；确认锁/数据库状态后执行: $sc start $SERVICE"
  fi
  guidance_line "4) 目录保持 0700、库/备份文件保持 0600，属主与运行用户一致（admin:admin）"
  guidance_line "5) 启动并检查: $sc start $SERVICE；然后检查 $HEALTH_URL 与 $READY_URL（Bearer token 见 $TOKEN_FILE 或 VRA_API_TOKEN）"
  guidance_line "6) 日志/摘要: $RUN_DIR（日志 $LOG_FILE）"
  guidance_line "===== 恢复指引结束 ====="
}

rollback_swap() {
  local reason="$1"
  log "rollback_start reason=$reason"
  local ok=1 lock_ok=1 can_start=1 restore_ok=1
  if [ "$ROLLBACK_NO_START" = "1" ]; then can_start=0; fi
  if [ "$SERVICE_STOPPED" != "1" ]; then
    if ! stop_service; then
      log "error=rollback_stop_failed"
      ok=0
      can_start=0
    fi
    SERVICE_STOPPED=1
  fi
  if [ "$BACKUP_MOVED" = "1" ] || [ "$STAGING_IN_PLACE" = "1" ]; then
    if [ "$PROD_LOCK_HELD" != "1" ]; then
      if ! acquire_prod_lock; then
        lock_ok=0
        ok=0
        can_start=0
        log "error=rollback_lock_failed"
      fi
    fi
    if [ "$ok" = "1" ] && [ "$lock_ok" = "1" ]; then
      if [ "$STAGING_IN_PLACE" = "1" ] && [ "$BACKUP_MOVED" = "1" ]; then
        if [ -e "$BACKUP_PATH" ] && [ ! -L "$BACKUP_PATH" ]; then
          FAILED_DB_PATH="$DB_DIR/${DB_NAME}.rolledback-$RUN_ID"
          if [ -e "$FAILED_DB_PATH" ]; then
            FAILED_DB_PATH="${FAILED_DB_PATH}-$$"
          fi
          if [ -e "$DB" ]; then
            if ! mv -- "$DB" "$FAILED_DB_PATH"; then
              log "error=rollback_move_new_db_failed"
              restore_ok=0
            fi
          fi
          if [ "$restore_ok" = "1" ]; then
            if mv -- "$BACKUP_PATH" "$DB"; then
              BACKUP_MOVED=0
              STAGING_IN_PLACE=0
              chmod 600 -- "$DB" 2>/dev/null || true
              fsync_path "$DB"
              fsync_path "$DB_DIR"
              log "rollback_db_restored=1 kept_failed_copy=$(basename -- "$FAILED_DB_PATH")"
            else
              log "error=rollback_restore_backup_failed"
              restore_ok=0
            fi
          fi
        else
          log "error=rollback_backup_missing path=$BACKUP_PATH"
          restore_ok=0
        fi
      elif [ "$BACKUP_MOVED" = "1" ]; then
        if mv -- "$BACKUP_PATH" "$DB"; then
          BACKUP_MOVED=0
          chmod 600 -- "$DB" 2>/dev/null || true
          fsync_path "$DB"
          log "rollback_db_restored=1"
        else
          log "error=rollback_restore_backup_failed"
          restore_ok=0
        fi
      fi
      if [ "$restore_ok" != "1" ]; then
        ok=0
        can_start=0
      fi
    else
      # 无法取得/保持锁时不触碰 DB；仅当 DB 未被替换时才可尝试重启
      if [ "$STAGING_IN_PLACE" = "1" ]; then
        can_start=0
        ok=0
      fi
    fi
  elif [ "$SWAP_LOCK_FAILED" = "1" ]; then
    # DB 未变化，但切换锁曾被占用：等待/重试对方释放锁后再尝试重启服务
    if ! wait_for_prod_lock_release; then
      ROLLBACK_LOCK_STILL_HELD=1
      can_start=0
      ok=0
      log "error=rollback_lock_still_active no_restart=1"
    fi
  fi
  if [ "$PROD_LOCK_HELD" = "1" ]; then
    if ! release_prod_lock; then
      ok=0
      can_start=0
      log "error=rollback_lock_release_failed"
    fi
  elif [ "$lock_ok" != "1" ] && [ "$STAGING_IN_PLACE" = "1" ]; then
    can_start=0
  fi
  if [ "$can_start" = "1" ]; then
    if start_service; then
      SERVICE_ACTIVE_CONFIRMED=1
      SERVICE_STOPPED=0
      if wait_health; then
        log "rollback_health_ok=1"
      else
        log "error=rollback_health_failed"
        ok=0
      fi
    else
      log "error=rollback_start_failed"
      ok=0
    fi
  fi
  if [ "$SERVICE_ACTIVE_CONFIRMED" != "1" ] || [ "$SERVICE_STOPPED" = "1" ]; then
    SERVICE_LEFT_STOPPED=1
    ok=0
    log "service_left_stopped=1"
  fi
  if [ "$ok" = "1" ]; then
    log "rollback_complete=1"
    return 0
  fi
  log "error=rollback_failed"
  emit_recovery_guidance
  return 1
}

swap_abort() {
  local reason="$1"
  log "swap_abort reason=$reason"
  if rollback_swap "$reason"; then
    SWAP_OUTCOME="rolled_back"
  else
    SWAP_OUTCOME="rollback_failed"
  fi
}

perform_swap() {
  local current_fp
  IN_SWAP=1
  if ! choose_backup_path; then
    SWAP_OUTCOME="swap_failed"
    log "error=backup_path_unavailable"
    IN_SWAP=0
    return 1
  fi
  if ! stop_service; then
    SWAP_OUTCOME="swap_failed"
    if [ "$STOP_ISSUED" = "1" ]; then
      SERVICE_STOPPED=1
      log "error=stop_service_failed_no_db_change stop_issued=1 stop_timeout=$STOP_TIMED_OUT"
      swap_abort "service_stop_timeout_or_unknown"
    else
      log "error=stop_service_failed_no_db_change stop_issued=0"
      emit_recovery_guidance
    fi
    IN_SWAP=0
    return 1
  fi
  SERVICE_STOPPED=1
  if ! acquire_prod_lock; then
    SWAP_LOCK_FAILED=1
    swap_abort "prod_lock_acquire_failed"
    IN_SWAP=0
    return 1
  fi
  if [ ! -f "$STAGING_DB" ] || [ -L "$STAGING_DB" ]; then
    swap_abort "staging_missing_or_invalid"
    IN_SWAP=0
    return 1
  fi
  if [ -e "${STAGING_DB}.wal" ]; then
    swap_abort "staging_wal_present"
    IN_SWAP=0
    return 1
  fi
  if [ -L "$DB_DIR" ] || [ -L "$DB" ] || [ ! -f "$DB" ]; then
    swap_abort "production_path_invalid"
    IN_SWAP=0
    return 1
  fi
  if [ -e "${DB}.wal" ]; then
    swap_abort "production_wal_present"
    IN_SWAP=0
    return 1
  fi
  # staging 期间生产库指纹（dev:inode:size:mtime）复核，防止外部写入被静默覆盖
  current_fp="$(stat -c '%d:%i:%s:%y' -- "$DB" 2>/dev/null)"
  if [ -z "$PROD_FP_AT_STAGING" ] || [ -z "$current_fp" ] || [ "$current_fp" != "$PROD_FP_AT_STAGING" ]; then
    log "error=production_changed_during_staging action=abort_no_swap"
    swap_abort "production_changed_during_staging"
    guidance_line "检测到生产库在 staging 更新期间发生变化（外部写入或文件被替换），已中止切换且未替换生产库；请确认是否有维护/写入进程后重试。"
    IN_SWAP=0
    return 1
  fi
  if ! mv -- "$DB" "$BACKUP_PATH"; then
    swap_abort "backup_move_failed"
    IN_SWAP=0
    return 1
  fi
  BACKUP_MOVED=1
  chmod 600 -- "$BACKUP_PATH" 2>/dev/null || true
  log "backup_created=$(basename -- "$BACKUP_PATH")"
  if ! mv -- "$STAGING_DB" "$DB"; then
    swap_abort "staging_move_failed"
    IN_SWAP=0
    return 1
  fi
  STAGING_IN_PLACE=1
  chmod 600 -- "$DB" 2>/dev/null || true
  fsync_path "$DB"
  fsync_path "$DB_DIR"
  if ! release_prod_lock; then
    swap_abort "lock_release_failed"
    IN_SWAP=0
    return 1
  fi
  if ! start_service; then
    swap_abort "service_start_failed"
    IN_SWAP=0
    return 1
  fi
  SERVICE_STOPPED=0
  if ! wait_health; then
    swap_abort "health_check_failed"
    IN_SWAP=0
    return 1
  fi
  SWAP_OUTCOME="swapped"
  if [ "$SIGNAL_PENDING" = "1" ]; then
    log "signal_deferred_completed=1"
  fi
  log "swap_complete=1"
  IN_SWAP=0
  return 0
}

cleanup_old_backups() {
  local f base rest idx=0 mtime=0 now_ts cutoff=0 delete
  local -a files=()
  local -a sorted=()
  now_ts="$(date +%s)"
  if [ "$BACKUP_KEEP_DAYS" -gt 0 ]; then
    cutoff=$(( now_ts - BACKUP_KEEP_DAYS * 86400 ))
  fi
  while IFS= read -r -d '' f; do
    [ -f "$f" ] || continue
    [ -L "$f" ] && continue
    base="${f##*/}"
    rest="${base#"${DB_NAME}.bak-"}"
    if [[ ! "$rest" =~ ^[0-9]{8}-[0-9]{6}(-[A-Za-z0-9_.-]+)?$ ]]; then continue; fi
    files+=("$f")
  done < <(find "$DB_DIR" -maxdepth 1 -type f -name "${DB_NAME}.bak-*" -print0 2>/dev/null)
  if [ "${#files[@]}" -eq 0 ]; then return 0; fi
  mapfile -t sorted < <(printf '%s\n' "${files[@]}" | LC_ALL=C sort -r)
  for f in "${sorted[@]}"; do
    base="${f##*/}"
    if [ "$idx" -eq 0 ] || [ "$f" = "$BACKUP_PATH" ]; then
      idx=$((idx + 1))
      continue
    fi
    delete=0
    if [ "$idx" -ge "$BACKUP_KEEP_COUNT" ]; then delete=1; fi
    if [ "$BACKUP_KEEP_DAYS" -gt 0 ]; then
      mtime="$(stat -c %Y -- "$f" 2>/dev/null || echo 0)"
      if is_uint "$mtime" && [ "$mtime" -gt 0 ] && [ "$mtime" -lt "$cutoff" ]; then delete=1; fi
    fi
    if [ "$delete" = "1" ]; then
      if rm -f -- "$f" 2>/dev/null; then
        log "pruned_backup=$base"
      else
        log "warning=prune_backup_failed name=$base"
      fi
    fi
    idx=$((idx + 1))
  done
  return 0
}

# ---------------------------------------------------------------- 主流程
preflight || finish preflight_failed 2
if [ "$PROD_LOCK_FILE" != "${DB}.maintenance.lock" ]; then
  log "prod_lock_file_override=$PROD_LOCK_FILE"
fi

# 生产维护锁只做只读检查（不在这里获取，避免运行中页面看到 maintenance）
check_prod_lock_free
LOCK_RC=$?
if [ "$LOCK_RC" -eq 3 ]; then
  finish skipped_maintenance_lock 0
elif [ "$LOCK_RC" -ne 0 ]; then
  finish preflight_failed 2
fi
# 清理放在只读锁检查之后；生产维护进行中不清理
cleanup_stale_files

if [ "$MODE" = "check" ]; then
  if ! check_disk_space; then finish disk_insufficient 2; fi
  resolve_systemctl
  state_out="$("${SYSTEMCTL_ARR[@]}" is-active "$SERVICE" 2>/dev/null)" || true
  service_state="${state_out%%$'\n'*}"
  log "service_state=${service_state:-unknown}"
  finish check_ok 0 "service_state=${service_state:-unknown}"
fi

# 只读计划（生产库只读打开，不写盘、不加锁、不取数）
run_plan
PLAN_RC=$?
if [ "$PLAN_RC" -ne 0 ]; then
  if [ "$PLAN_RC" -eq 124 ] || [ "$PLAN_RC" -eq 137 ]; then
    finish plan_timeout 3
  fi
  finish plan_failed "$([ "$PLAN_RC" -eq 2 ] && echo 2 || echo 3)" "plan_rc=$PLAN_RC"
fi
if ! parse_plan; then
  finish plan_parse_failed 1
fi
log "plan work_needed=$PLAN_WORK planned_bad=$PLAN_BAD lhb_waiting=$PLAN_LHB_WAITING calendar_uncovered=$PLAN_CAL_UNCOVERED dates=$PLAN_DATES non_trading=$PLAN_NONTRADING"

if [ "$MODE" = "dry-run" ]; then
  if [ "$PLAN_WORK" = "1" ]; then
    finish would_update 0 "dates=$PLAN_DATES" "non_trading=$PLAN_NONTRADING"
  fi
  finish noop 0 "dates=$PLAN_DATES" "non_trading=$PLAN_NONTRADING"
fi

if [ "$PLAN_WORK" = "0" ]; then
  if [ "$PLAN_LHB_WAITING" = "1" ] && [ "$MODE" = "lhb" ]; then
    finish lhb_waiting 0 "reason=before_publish_time"
  fi
  finish noop 0 "dates=$PLAN_DATES" "non_trading=$PLAN_NONTRADING"
fi

# 磁盘余量检查（复制 staging 前）
if ! check_disk_space; then
  finish disk_insufficient 2
fi

# 复制 staging 副本（同目录，便于同文件系统原子 rename）
if [ -e "$STAGING_DB" ] || [ -L "$STAGING_DB" ]; then
  log "error=staging_path_exists path=$STAGING_DB"
  finish staging_path_exists 2
fi
PROD_FP_BEFORE="$(stat -c '%d:%i:%s:%y' -- "$DB" 2>/dev/null)"
if [ -z "$PROD_FP_BEFORE" ]; then
  log "error=production_fingerprint_failed"
  finish fingerprint_failed 2
fi
CLEAN_STAGING_ON_EXIT=1
log "staging_begin path=$(basename -- "$STAGING_DB") start=$START_DATE end=$END_DATE stages=$STAGES"
if ! "$CP_BIN" -- "$DB" "$STAGING_DB"; then
  log "error=staging_copy_failed"
  finish staging_copy_failed 2
fi
chmod 600 -- "$STAGING_DB" 2>/dev/null || true
src_size="$(stat -c %s -- "$DB" 2>/dev/null || echo -1)"
stg_size="$(stat -c %s -- "$STAGING_DB" 2>/dev/null || echo -1)"
if [ "$src_size" != "$stg_size" ] || ! is_uint "$stg_size" || [ "$stg_size" -eq 0 ]; then
  log "error=staging_copy_size_mismatch source=$src_size staging=$stg_size"
  finish staging_copy_size_mismatch 2
fi
PROD_FP_AT_STAGING="$(stat -c '%d:%i:%s:%y' -- "$DB" 2>/dev/null)"
if [ -z "$PROD_FP_AT_STAGING" ] || [ "$PROD_FP_AT_STAGING" != "$PROD_FP_BEFORE" ]; then
  log "error=production_changed_during_staging_copy"
  finish production_changed_during_copy 2
fi
printf '%s\n' "$PROD_FP_AT_STAGING" > "$RUN_DIR/prod.fingerprint" 2>/dev/null || true
chmod 600 -- "$RUN_DIR/prod.fingerprint" 2>/dev/null || true
log "staging_copy=ok size_bytes=$stg_size"

# 取数所需的生产一致环境变量（与 ashare-review-workbench.service 对齐）
VRA_STATE_DIR="${VRA_STATE_DIR:-$STATE_BASE}"; export VRA_STATE_DIR
VRA_FETCH_CONCURRENCY="${VRA_FETCH_CONCURRENCY:-4}"; export VRA_FETCH_CONCURRENCY
VRA_FETCH_QUEUE_TIMEOUT_MS="${VRA_FETCH_QUEUE_TIMEOUT_MS:-30000}"; export VRA_FETCH_QUEUE_TIMEOUT_MS
VRA_FETCH_MAX_BUFFER_MB="${VRA_FETCH_MAX_BUFFER_MB:-12}"; export VRA_FETCH_MAX_BUFFER_MB
VRA_EM_LOCK_TIMEOUT_SEC="${VRA_EM_LOCK_TIMEOUT_SEC:-45}"; export VRA_EM_LOCK_TIMEOUT_SEC
VRA_HTTP_CROSS_PROCESS_THROTTLE="${VRA_HTTP_CROSS_PROCESS_THROTTLE:-1}"; export VRA_HTTP_CROSS_PROCESS_THROTTLE
load_tdx_key

run_update
UPDATE_RC=$?
UPDATE_PARSE_OK=0
if parse_update; then UPDATE_PARSE_OK=1; fi
log "update_result rc=$UPDATE_RC parse_ok=$UPDATE_PARSE_OK validation=$U_VALIDATION_STATUS ok=$U_OK skipped=$U_SKIPPED failed=$U_FAILED partial=$U_PARTIAL not_ready=$U_NOT_READY changed=$U_CHANGED changed_count=$U_CHANGED_COUNT calendar_only=$U_CALENDAR_ONLY_CHANGED end_non_trading=$U_END_NONTRADING rows=$U_ROWS dates=$U_DATES non_trading=$U_NONTRADING"

if [ "$UPDATE_RC" -eq 124 ] || [ "$UPDATE_RC" -eq 137 ]; then
  log "error=update_timeout seconds=$UPDATE_TIMEOUT_SEC"
  maybe_keep_staging
  finish update_timeout 3
fi
if [ "$UPDATE_RC" -ne 0 ]; then
  rc_code=1
  case "$UPDATE_RC" in
    2) rc_code=2 ;;
    3) rc_code=3 ;;
  esac
  if [ "$UPDATE_RC" -eq 3 ] && [ "$UPDATE_PARSE_OK" = "1" ] && [ "$MODE" = "lhb" ] \
      && [ "$U_NOT_READY" -gt 0 ] && [ "$U_FAILED" -eq 0 ] && [ "$U_PARTIAL" -eq 0 ] \
      && [ "$U_VALIDATION_FAILED" = "0" ]; then
    log "update_not_ready=1 mode=lhb no_swap=1"
    maybe_keep_staging
    finish lhb_not_ready 0 "not_ready_stages=$U_NOT_READY"
  fi
  log "error=update_failed rc=$UPDATE_RC"
  maybe_keep_staging
  finish update_failed "$rc_code" "update_rc=$UPDATE_RC" "validation=$U_VALIDATION_STATUS" "failed=$U_FAILED" "partial=$U_PARTIAL" "not_ready=$U_NOT_READY"
fi
if [ "$UPDATE_PARSE_OK" != "1" ]; then
  log "error=update_summary_unparseable"
  maybe_keep_staging
  finish update_summary_unparseable 1
fi
if [ "$U_VALIDATION_FAILED" = "1" ] || [ "$U_SUMMARY_OK" != "1" ]; then
  log "error=update_validation_failed validation=$U_VALIDATION_STATUS summary_ok=$U_SUMMARY_OK"
  maybe_keep_staging
  finish update_validation_failed 3 "validation=$U_VALIDATION_STATUS"
fi
if { [ "$U_END_NONTRADING" = "1" ] || { [ "$U_DATES" = "0" ] && [ "$U_NONTRADING" -gt 0 ]; }; } \
    && { [ "$U_CHANGED" != "1" ] || [ "$U_CALENDAR_ONLY_CHANGED" = "1" ]; }; then
  log "update_noop=1 reason=non_trading_day dates=$U_DATES non_trading=$U_NONTRADING end_non_trading=$U_END_NONTRADING changed=$U_CHANGED calendar_only=$U_CALENDAR_ONLY_CHANGED"
  maybe_keep_staging
  finish noop 0 "update_rc=0" "reason=non_trading_day" "non_trading=$U_NONTRADING"
fi
if [ "$U_CHANGED" != "1" ]; then
  log "update_noop=1 changes=0"
  maybe_keep_staging
  finish noop 0 "update_rc=0" "dates=$U_DATES" "non_trading=$U_NONTRADING"
fi
if [ "$NO_SWAP" = "1" ]; then
  log "no_swap=1 changes=$U_CHANGED_COUNT"
  maybe_keep_staging
  finish no_swap 0 "changed_count=$U_CHANGED_COUNT" "validation=$U_VALIDATION_STATUS"
fi

if ! prepare_health_token; then
  maybe_keep_staging
  finish health_token_error 2
fi

if ! perform_swap; then
  rc=1
  maybe_keep_staging
  extra=()
  if [ -n "$FAILED_DB_PATH" ]; then extra+=("failed_db=$FAILED_DB_PATH"); fi
  if [ -n "$BACKUP_PATH" ] && [ -e "$BACKUP_PATH" ]; then extra+=("backup=$(basename -- "$BACKUP_PATH")"); fi
  if [ "$SERVICE_LEFT_STOPPED" = "1" ]; then extra+=("service_left_stopped=1"); fi
  finish "${SWAP_OUTCOME:-swap_failed}" "$rc" "${extra[@]}"
fi

cleanup_old_backups
finish swapped 0 "backup=$(basename -- "$BACKUP_PATH")" "changed_count=$U_CHANGED_COUNT" "validation=$U_VALIDATION_STATUS"
