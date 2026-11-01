#!/usr/bin/env bash
# =============================================================================
# shotlib pilot（app/pilot 短剧全流程独立前端）一键部署脚本
#
# 用法:
#   ./pilot.sh [dev|build|stable] [start|stop|restart|reset-db|status|logs]
#   后缀默认 dev，命令默认 start。例：
#   ./pilot.sh                 = pilot-dev 一键启动
#   ./pilot.sh stable          = pilot-stable 一键启动
#   ./pilot.sh build stop      = 停止 pilot-build
#   ./pilot.sh dev logs        = 跟踪 pilot-dev 两端日志
#   ./pilot.sh stable reset-db = 重置 pilot-stable 数据库
#
# 环境复用规则（用户定）：后缀决定复用哪个环境的 env 配置文件——
#   dev    → backend/.env.development（NODE_ENV=development）
#   build  → backend/.env（NODE_ENV=production）
#   stable → backend/.env.stable（NODE_ENV=production + pilot-load-env.js 预载）
#   env 文件提供 AI Key/厂商地址/ComfyUI 指向等全部配置。
#
# 运行时隔离（不与 dev/build/stable 任何环境冲突）：
#   数据库  shotlib_local_pilot_dev / _build / _stable（各自独立，可用 DB_DATABASE 改名）
#   Redis   逻辑库 db=4/5/6（dev=1/build=2/stable=3 之外，互不捞对方队列任务；
#           可用 REDIS_DB 改名）
#   端口    后端 3004/3005/3006，前端(pilot) 5178/5179/5180
#   日志    logs/pilot-dev / pilot-build / pilot-stable（与三环境 logs 目录隔离）
#
# 后端运行方式：直接跑已编译产物 node dist/src/main.js（不启动 nest watch），
#   因此可与 dev.sh 的 watch 并存且不存在 backend/dist 编译竞争；
#   代码更新请先由 dev.sh watch 编译或 backend 下 npm run build，再 ./pilot.sh restart。
#   dist 不存在时首次自动 npm run build。
#
# 前置:本机 PostgreSQL(5432) 与 Redis(6379) 已运行；对应环境的 env 文件已存在
#   （dev: dev.sh 首次自动生成骨架；build: build.sh；stable: build-stable.sh）。
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$ROOT/backend"
FRONTEND_DIR="$ROOT/app/pilot"
ENV_LOADER="$ROOT/pilot-load-env.js"

# ---------- 环境后缀解析（第一参数为 dev/build/stable 时消费之） ----------
ENV_SUFFIX="${1:-dev}"
case "$ENV_SUFFIX" in
  dev|build|stable) [[ $# -gt 0 ]] && shift ;;
  *) ENV_SUFFIX="dev" ;;   # 首参数是命令（如 ./pilot.sh stop）时按 dev 处理
esac
CMD="${1:-start}"

# ---------- 按后缀定 profile ----------
case "$ENV_SUFFIX" in
  dev)
    NODE_ENV_VALUE="development"
    BACKEND_PORT=3004
    FRONTEND_PORT=5178
    DB_DEFAULT="shotlib_local_pilot_dev"
    REDIS_DEFAULT=4
    ;;
  build)
    NODE_ENV_VALUE="production"
    BACKEND_PORT=3005
    FRONTEND_PORT=5179
    DB_DEFAULT="shotlib_local_pilot_build"
    REDIS_DEFAULT=5
    ;;
  stable)
    NODE_ENV_VALUE="production"
    BACKEND_PORT=3006
    FRONTEND_PORT=5180
    DB_DEFAULT="shotlib_local_pilot_stable"
    REDIS_DEFAULT=6
    ;;
esac

DB_NAME="${DB_DATABASE:-$DB_DEFAULT}"
REDIS_DB_INDEX="${REDIS_DB:-$REDIS_DEFAULT}"
RUN_DIR="$ROOT/.pilot-$ENV_SUFFIX"
BACKEND_PID_FILE="$RUN_DIR/backend.pid"
FRONTEND_PID_FILE="$RUN_DIR/frontend.pid"
BACKEND_LOG="$RUN_DIR/backend.log"
FRONTEND_LOG="$RUN_DIR/frontend.log"
LOG_DIR_NAME="logs/pilot-$ENV_SUFFIX"

# stable 的 env 预载器（复用 .env.stable 但钉死 pilot 隔离键）
STABLE_ENV_FILE="$BACKEND_DIR/.env.stable"

# ---------- 工具函数 ----------

log()  { echo "[pilot.sh:$ENV_SUFFIX] $*"; }
warn() { echo "[pilot.sh:$ENV_SUFFIX] ⚠️  $*"; }
die()  { echo "[pilot.sh:$ENV_SUFFIX] ❌ $*" >&2; exit 1; }

port_pid() { lsof -ti ":$1" 2>/dev/null || true; }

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
}

check_postgres() {
  if ! nc -z localhost 5432 2>/dev/null; then
    die "PostgreSQL 未运行(需 5432)。macOS: brew services start postgresql@16"
  fi
  if psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DB_NAME"; then
    log "数据库 $DB_NAME 已存在"
  else
    log "创建数据库 $DB_NAME ..."
    createdb -h localhost "$DB_NAME" || die "建库失败(检查 psql 连通性)"
    log "数据库 $DB_NAME 已创建(首次启动自动建表)"
  fi
}

# 按后缀确认 env 配置文件存在（复用对应环境的配置；缺失时指引先去初始化该环境）
check_env_file() {
  case "$ENV_SUFFIX" in
    dev)
      [[ -f "$BACKEND_DIR/.env.development" ]] || die "缺少 backend/.env.development(可先跑 ./dev.sh 生成骨架)"
      ;;
    build)
      [[ -f "$BACKEND_DIR/.env" ]] || die "缺少 backend/.env(可先跑 ./build.sh 生成)"
      ;;
    stable)
      [[ -f "$STABLE_ENV_FILE" ]] || die "缺少 backend/.env.stable(可先跑 ./build-stable.sh 生成)"
      ;;
  esac
}

ensure_deps() {
  local dir="$1" name="$2"
  if [[ ! -d "$dir/node_modules" ]]; then
    log "安装 $name 依赖(npm install,首次较慢)..."
    (cd "$dir" && npm install --no-audit --no-fund)
  fi
}

# 后端跑已编译产物；dist 不存在则先编译一次
ensure_backend_dist() {
  if [[ ! -f "$BACKEND_DIR/dist/src/main.js" ]]; then
    log "未检测到 backend/dist 产物,先执行一次编译(npm run build)..."
    (cd "$BACKEND_DIR" && npm run build) || die "后端编译失败"
  fi
}

# ---------- 启动 ----------

start_backend() {
  force_free_port "$BACKEND_PORT" "$BACKEND_PID_FILE" "后端"
  log "启动后端  → http://localhost:$BACKEND_PORT (日志: $BACKEND_LOG, 数据库: $DB_NAME, Redis db=$REDIS_DB_INDEX)"
  (
    cd "$BACKEND_DIR"
    export DB_DATABASE="$DB_NAME"
    export PORT="$BACKEND_PORT"
    export REDIS_DB="$REDIS_DB_INDEX"
    export LOG_DIR="$LOG_DIR_NAME"
    if [[ "$ENV_SUFFIX" == "stable" ]]; then
      # 复用 .env.stable 全部配置,但 pilot 隔离键由 pilot-load-env.js 最后钉死
      # (.env.stable 内写死的 DB/端口/REDIS_DB/LOG_DIR 不能盖过 pilot 注入)
      export PILOT_BACKEND_DIR="$BACKEND_DIR"
      export PILOT_DB_NAME="$DB_NAME"
      export PILOT_BACKEND_PORT="$BACKEND_PORT"
      export PILOT_REDIS_DB="$REDIS_DB_INDEX"
      export PILOT_LOG_DIR="$LOG_DIR_NAME"
      NODE_ENV=production \
        nohup node -r "$ENV_LOADER" dist/src/main.js > "$BACKEND_LOG" 2>&1 &
    else
      # dev/build:.env 文件被 nest 读取,进程注入优先级更高,直接生效
      NODE_ENV="$NODE_ENV_VALUE" \
        nohup node dist/src/main.js > "$BACKEND_LOG" 2>&1 &
    fi
    echo $! > "$BACKEND_PID_FILE"
  )
}

start_frontend() {
  force_free_port "$FRONTEND_PORT" "$FRONTEND_PID_FILE" "前端"
  log "启动前端  → http://localhost:$FRONTEND_PORT (日志: $FRONTEND_LOG, 代理: :$BACKEND_PORT)"
  (
    cd "$FRONTEND_DIR"
    # pilot 前端固定自身端口;代理指向 pilot 后端（绝不指向 dev/build/stable 后端）
    VITE_API_PROXY_TARGET="http://localhost:$BACKEND_PORT" \
      nohup npm run dev -- --strictPort --port "$FRONTEND_PORT" > "$FRONTEND_LOG" 2>&1 &
    echo $! > "$FRONTEND_PID_FILE"
  )
}

wait_ready() {
  local port="$1" name="$2"
  for _ in $(seq 1 60); do
    if nc -z localhost "$port" 2>/dev/null; then
      log "$name 端口 $port 已就绪"
      return 0
    fi
    sleep 1
  done
  warn "$name 端口 $port 60 秒内未就绪,请查看日志: ./pilot.sh $ENV_SUFFIX logs"
  return 0
}

cmd_start() {
  check_node
  check_postgres
  mkdir -p "$RUN_DIR"
  check_env_file
  ensure_deps "$FRONTEND_DIR" "pilot 前端"
  ensure_backend_dist
  start_backend
  wait_ready "$BACKEND_PORT" "后端"
  start_frontend
  wait_ready "$FRONTEND_PORT" "前端"
  echo
  log "✅ pilot-$ENV_SUFFIX 部署完成:"
  log "   前端(pilot):       http://localhost:$FRONTEND_PORT"
  log "   后端(API):         http://localhost:$BACKEND_PORT"
  log "   数据库: $DB_NAME (自动建表)"
  log "   env 配置复用: $(case "$ENV_SUFFIX" in dev) echo backend/.env.development;; build) echo backend/.env;; stable) echo backend/.env.stable;; esac)"
  log "   管理: ./pilot.sh $ENV_SUFFIX stop | restart | status | logs"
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
}

cmd_logs() {
  log "跟踪日志(Ctrl+C 退出)"
  tail -f "$BACKEND_LOG" "$FRONTEND_LOG" 2>/dev/null
}

cmd_reset_db() {
  log "重置 pilot-$ENV_SUFFIX 数据库 $DB_NAME ..."
  cmd_stop
  if psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DB_NAME"; then
    dropdb -h localhost "$DB_NAME" && log "已删除旧库 $DB_NAME"
  fi
  createdb -h localhost "$DB_NAME" || die "建库失败(检查 psql 连通性)"
  log "已重建空库 $DB_NAME(后端启动时自动建表)"
  cmd_start
}

case "$CMD" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  reset-db) cmd_reset_db ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *) echo "用法: $0 [dev|build|stable] [start|stop|restart|reset-db|status|logs]" >&2; exit 1 ;;
esac
