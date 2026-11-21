#!/usr/bin/env bash
# =============================================================================
# shotlib 开源版本地一键部署脚本
#
# 用法:
#   ./dev.sh            一键部署并启动后端(:3001) + 前端(:5175)
#                       端口被占时强制关闭旧进程后重启
#   ./dev.sh stop       停止两端
#   ./dev.sh restart    强制重启
#   ./dev.sh status     查看运行状态
#   ./dev.sh logs       跟踪两端日志(Ctrl+C 退出)
#   ./dev.sh reset-db   重置测试数据库(清空全部数据,后端启动时自动重建表)
#
# 数据库:默认使用独立开发库 shotlib_local_dev(与 build.sh 的 shotlib_local_build、
#       旧测试库 shotlib_oss_test 完全隔离,不污染稳定环境数据;
#       可用 DB_DATABASE 环境变量改名)。首次运行自动建库,
#       表结构由后端 synchronize 自动创建。
# Redis: 使用逻辑库 db=1(Bull 队列/缓存/手机票据与 build.sh 的 db=2 隔离,
#       互不捞对方残留的排队任务;可用 REDIS_DB 环境变量改名)。
# 前置:本机 PostgreSQL 已运行(5432);本机 Redis 已运行(6379);
#       后端配置在 backend/.env.development(首次自动从 .env.example 生成骨架,
#       AI Key 需自行填写)。
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$ROOT/backend"
FRONTEND_DIR="$ROOT/app/creator"
RUN_DIR="$ROOT/.dev"
BACKEND_PID_FILE="$RUN_DIR/backend.pid"
FRONTEND_PID_FILE="$RUN_DIR/frontend.pid"
BACKEND_LOG="$RUN_DIR/backend.log"
FRONTEND_LOG="$RUN_DIR/frontend.log"
BACKEND_PORT=3001
FRONTEND_PORT=5175
DB_NAME="${DB_DATABASE:-shotlib_local_dev}"
# Redis 逻辑库:与 build.sh(db=2)隔离,防止互相处理对方残留的 Bull 任务
REDIS_DB_INDEX="${REDIS_DB:-1}"

# ---------- 工具函数 ----------

log()  { echo "[dev.sh] $*"; }
warn() { echo "[dev.sh] ⚠️  $*"; }
die()  { echo "[dev.sh] ❌ $*" >&2; exit 1; }

# 端口是否被占用(返回占用 PID,无则空)
port_pid() { lsof -ti ":$1" 2>/dev/null || true; }

# 强制释放端口:先杀 PID 文件记录的进程,再杀端口占用者
force_free_port() {
  local port="$1" pid_file="$2" name="$3"
  local pid=""
  if [[ -f "$pid_file" ]]; then
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      log "停止 $name(pid=$pid)"
      kill "$pid" 2>/dev/null || true
      sleep 1
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$pid_file"
  fi
  pid="$(port_pid "$port")"
  if [[ -n "$pid" ]]; then
    warn "$name 端口 $port 被进程 $pid 占用,强制关闭"
    kill -9 $pid 2>/dev/null || true
    sleep 1
    [[ -z "$(port_pid "$port")" ]] || die "$name 端口 $port 仍被占用,请手动处理: lsof -i :$port"
  fi
}

pid_alive() { [[ -n "$1" ]] && kill -0 "$1" 2>/dev/null; }

# ---------- 环境检查 ----------

check_node() {
  command -v node >/dev/null || die "未安装 Node.js(需 20+)"
  command -v npm >/dev/null || die "未安装 npm"
  log "Node $(node -v) / npm $(npm -v)"
}

check_postgres() {
  if ! nc -z localhost 5432 2>/dev/null; then
    die "PostgreSQL 未运行(需 5432)。macOS: brew services start postgresql@14"
  fi
  if psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DB_NAME"; then
    log "数据库 $DB_NAME 已存在"
  else
    log "创建数据库 $DB_NAME ..."
    createdb -h localhost "$DB_NAME" || die "建库失败(检查 psql 连通性)"
    log "数据库 $DB_NAME 已创建(首次启动自动建表)"
  fi
}

# ---------- PG 集群指纹自检(防「双 Postgres 实例抢 5432 → 静默连到空库」) ----------
# 背景(2026-11-16 事故):本机同时装了两套 Postgres(PG14 存真实数据 / PG16 是空壳),
#   PG16 的 launchd KeepAlive 在 PG14 停机瞬间抢走 5432,应用随即静默连到
#   「有表结构、0 行」的空集群——接口全 200 不报错,前端只表现为「项目全没了」。
#   这里用集群指纹(pg_control_system().system_identifier)锁住「5432 背后该是哪个集群」:
#   集群被换掉时直接中止启动,而不是让人对着空库排查几小时。
#   指纹文件:<RUN_DIR>/pg-cluster.id;确实要换集群时删掉该文件(或加 SKIP_PG_CLUSTER_CHECK=1)。
PG_CLUSTER_ID_FILE="$RUN_DIR/pg-cluster.id"

pg_cluster_id() {
  psql -h localhost -d postgres -tAc "select system_identifier from pg_control_system();" 2>/dev/null | tr -d '[:space:]' || true
}

pg_server_version() {
  psql -h localhost -d postgres -tAc "show server_version;" 2>/dev/null | tr -d '[:space:]' || true
}

check_pg_cluster() {
  [[ "${SKIP_PG_CLUSTER_CHECK:-0}" == "1" ]] && { warn "已按 SKIP_PG_CLUSTER_CHECK=1 跳过 PG 集群指纹自检"; return 0; }
  local cur expect
  cur="$(pg_cluster_id)"
  if [[ -z "$cur" ]]; then
    warn "读不到 PG 集群指纹(PG 未运行或权限不足),跳过自检"
    return 0
  fi
  if [[ -f "$PG_CLUSTER_ID_FILE" ]]; then
    expect="$(tr -d '[:space:]' < "$PG_CLUSTER_ID_FILE")"
    if [[ "$expect" != "$cur" ]]; then
      die "5432 背后的 PG 集群已被更换(期望指纹 $expect,当前 $cur / 版本 $(pg_server_version))!
   本机若同时装了多套 Postgres,launchd 的 KeepAlive 会在旧实例停机时抢走 5432,
   应用会静默连到「有表结构没有数据」的另一个集群,表现为项目/分集突然全空。
   排查: psql -h localhost -tAc \"select version()\"   /   brew services list | grep postgresql
   确认无误后: rm $PG_CLUSTER_ID_FILE  再启动(或加 SKIP_PG_CLUSTER_CHECK=1 跳过)"
    fi
    log "PG 集群指纹校验通过: $cur (版本 $(pg_server_version))"
  else
    mkdir -p "$RUN_DIR"
    echo "$cur" > "$PG_CLUSTER_ID_FILE"
    log "已记录 PG 集群指纹: $cur (版本 $(pg_server_version)) → $PG_CLUSTER_ID_FILE"
  fi
  # 多实例共存 = 本次事故的根因,顺手提示
  if command -v brew >/dev/null 2>&1; then
    local pg_list pg_running
    pg_list="$(brew services list 2>/dev/null | grep postgresql || true)"
    pg_running="$(printf '%s\n' "$pg_list" | grep -c 'started' || true)"
    if [[ "${pg_running:-0}" -gt 1 ]]; then
      warn "检测到 $pg_running 个 Postgres 服务同时在跑(抢 5432 隐患): $(printf '%s\n' "$pg_list" | awk '{print $1}' | tr '\n' ' ')"
    fi
  fi
  return 0
}

# 只读版:status 时打印指纹与目标库数据量,不写指纹文件
pg_cluster_report() {
  local cur expect rows
  cur="$(pg_cluster_id)"
  if [[ -z "$cur" ]]; then echo "PG集群   未运行或读不到指纹"; return 0; fi
  expect="(未记录)"; [[ -f "$PG_CLUSTER_ID_FILE" ]] && expect="$(tr -d '[:space:]' < "$PG_CLUSTER_ID_FILE")"
  echo "PG集群   指纹 $cur / 版本 $(pg_server_version) / 期望 $expect"
  [[ "$expect" != "$cur" ]] && echo "PG⚠     期望 $expect,当前 $cur —— 集群被换过,数据可能不在这个集群!"
  rows="$(psql -h localhost -d "$DB_NAME" -tAc "select count(*) from creator_drama_projects;" 2>/dev/null | tr -d '[:space:]' || true)"
  [[ -n "$rows" ]] && echo "数据量   $DB_NAME.creator_drama_projects = $rows 行"
  return 0
}

ensure_backend_env() {
  if [[ ! -f "$BACKEND_DIR/.env.development" ]]; then
    if [[ -f "$ROOT/.env.example" ]]; then
      cp "$ROOT/.env.example" "$BACKEND_DIR/.env.development"
      warn "已生成 backend/.env.development(骨架),请填写 AI 供应商 Key 后重新执行"
      warn "当前可先运行:未填 Key 时对应模型不可用,其余功能正常"
    else
      die "缺少 .env.example"
    fi
  fi
}

ensure_deps() {
  local dir="$1" name="$2"
  if [[ ! -d "$dir/node_modules" ]]; then
    log "安装 $name 依赖(npm install,首次较慢)..."
    (cd "$dir" && npm install --no-audit --no-fund)
  fi
}

# ---------- 启动 ----------

start_backend() {
  force_free_port "$BACKEND_PORT" "$BACKEND_PID_FILE" "后端"
  log "启动后端  → http://localhost:$BACKEND_PORT (日志: $BACKEND_LOG, 数据库: $DB_NAME)"
  (
    cd "$BACKEND_DIR"
    # 后端连独立开发库(进程环境变量优先级高于 backend/.env.development;
    # 用户名/密码等仍取 .env.development,不在这里覆盖)
    export DB_DATABASE="$DB_NAME"
    # PORT 注入:.env 里写死的端口若被改,dev 会错绑——显式与 BACKEND_PORT 对齐
    export PORT="$BACKEND_PORT"
    # Redis 逻辑库 db=1:与 build.sh(db=2)的队列/缓存/票据 keyspace 完全隔离
    export REDIS_DB="$REDIS_DB_INDEX"
    # 业务日志目录 logs/dev:与 build.sh(logs/build)隔离,排障不再混两环境请求
    export LOG_DIR="${LOG_DIR:-logs/dev}"
    nohup npm run start:dev > "$BACKEND_LOG" 2>&1 &
    echo $! > "$BACKEND_PID_FILE"
  )
}

start_frontend() {
  force_free_port "$FRONTEND_PORT" "$FRONTEND_PID_FILE" "前端"
  log "启动前端  → http://localhost:$FRONTEND_PORT (日志: $FRONTEND_LOG)"
  (
    cd "$FRONTEND_DIR"
    # 关键:代理指向开源版后端 3001,而非商业版默认 3000。
    # --strictPort 固定 5175:被占时直接报错退出,绝不静默顺延到 5176/5177
    # 撞 build/stable 前端(vite 默认 strictPort=false 会顺延,排查过端口漂移)
    VITE_API_PROXY_TARGET="http://localhost:$BACKEND_PORT" \
      nohup npm run dev -- --strictPort > "$FRONTEND_LOG" 2>&1 &
    echo $! > "$FRONTEND_PID_FILE"
  )
}

# 等待端口就绪(最多 60s),失败不中止(留下日志供排查)
wait_ready() {
  local port="$1" name="$2"
  for _ in $(seq 1 60); do
    if nc -z localhost "$port" 2>/dev/null; then
      log "$name 端口 $port 已就绪"
      return 0
    fi
    sleep 1
  done
  warn "$name 端口 $port 60 秒内未就绪,请查看日志: ./dev.sh logs"
  return 0
}

cmd_start() {
  check_node
  check_pg_cluster
  check_postgres
  mkdir -p "$RUN_DIR"
  ensure_backend_env
  ensure_deps "$BACKEND_DIR" "后端"
  ensure_deps "$FRONTEND_DIR" "前端"
  start_backend
  wait_ready "$BACKEND_PORT" "后端"
  start_frontend
  wait_ready "$FRONTEND_PORT" "前端"
  echo
  log "✅ 部署完成:"
  log "   前端(创作平台): http://localhost:$FRONTEND_PORT"
  log "   后端(API/Swagger): http://localhost:$BACKEND_PORT"
  log "   数据库: $DB_NAME (自动建表)"
  log "   管理: ./dev.sh stop | restart | status | logs"
}

cmd_stop() {
  force_free_port "$BACKEND_PORT" "$BACKEND_PID_FILE" "后端"
  force_free_port "$FRONTEND_PORT" "$FRONTEND_PID_FILE" "前端"
  log "已停止"
}

cmd_status() {
  local bp="" fp=""
  [[ -f "$BACKEND_PID_FILE" ]] && bp="$(cat "$BACKEND_PID_FILE")"
  [[ -f "$FRONTEND_PID_FILE" ]] && fp="$(cat "$FRONTEND_PID_FILE")"
  pid_alive "$bp" && echo "后端   运行中 (pid=$bp, :$BACKEND_PORT)" || echo "后端   未运行 (:$BACKEND_PORT $(port_pid "$BACKEND_PORT" | grep -q . && echo '被其他进程占用' || echo '空闲'))"
  pid_alive "$fp" && echo "前端   运行中 (pid=$fp, :$FRONTEND_PORT)" || echo "前端   未运行 (:$FRONTEND_PORT $(port_pid "$FRONTEND_PORT" | grep -q . && echo '被其他进程占用' || echo '空闲'))"
  psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DB_NAME" && echo "数据库 $DB_NAME 已存在" || echo "数据库 $DB_NAME 不存在"
  pg_cluster_report
}

cmd_logs() {
  log "跟踪日志(Ctrl+C 退出;后端=蓝前缀,前端=黄前缀)"
  tail -f "$BACKEND_LOG" "$FRONTEND_LOG" 2>/dev/null
}

# 重置测试库:删库重建(空库),重启后端使其自动建表
cmd_reset_db() {
  check_pg_cluster
  log "重置测试数据库 $DB_NAME ..."
  cmd_stop
  if psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DB_NAME"; then
    dropdb -h localhost "$DB_NAME" && log "已删除旧库 $DB_NAME"
  fi
  createdb -h localhost "$DB_NAME" || die "建库失败(检查 psql 连通性)"
  log "已重建空库 $DB_NAME(后端启动时自动建表)"
  cmd_start
}

case "${1:-start}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  reset-db) cmd_reset_db ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *) echo "用法: $0 [start|stop|restart|reset-db|status|logs]" >&2; exit 1 ;;
esac
