#!/usr/bin/env bash
# =============================================================================
# shotlib pilot（app/pilot 短剧全流程独立前端）启动脚本
#
# 用法:
#   ./pilot.sh [dev|build|stable] [start|stop|restart|status|logs]
#   后缀默认 dev，命令默认 start。例：
#   ./pilot.sh              = pilot 前端挂到 dev 环境启动
#   ./pilot.sh stable       = pilot 前端挂到 stable 环境
#   ./pilot.sh build stop   = 停止 pilot-build 前端
#
# 复用规则（用户定）：后缀环境的【后端/数据库/Redis/表】全部整体复用——
#   pilot 不起自己的后端、不建自己的库，pilot 前端直接代理到后缀环境
#   已在运行的后端：
#     dev    → 后端 http://localhost:3001（./dev.sh 启动，库 shotlib_local_dev，Redis db1）
#     build  → 后端 http://localhost:3002（./build.sh，库 shotlib_local_build，Redis db2）
#     stable → 后端 http://localhost:3003（./build-stable.sh，库 shotlib_local_stable，Redis db3）
#   数据表就是后缀环境自己的表，pilot 写入的数据与 creator 写入的同在一份。
#
# pilot 唯一自有的是前端进程与端口（5178/5179/5180）：
#   5175-5177 已被各环境 creator 前端占用，端口无法共用。
#
# 前置:对应环境的后端已在运行（本脚本启动前会探测，未运行则提示先启动该环境）。
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
FRONTEND_DIR="$ROOT/app/pilot"

# ---------- 环境后缀解析（第一参数为 dev/build/stable 时消费之） ----------
ENV_SUFFIX="${1:-dev}"
case "$ENV_SUFFIX" in
  dev|build|stable) [[ $# -gt 0 ]] && shift ;;
  *) ENV_SUFFIX="dev" ;;   # 首参数是命令（如 ./pilot.sh stop）时按 dev 处理
esac
CMD="${1:-start}"

# ---------- 按后缀定 profile（后端整环境复用；仅前端端口自有） ----------
case "$ENV_SUFFIX" in
  dev)
    BACKEND_PORT=3001
    FRONTEND_PORT=5178
    ENV_START_HINT="./dev.sh"
    ;;
  build)
    BACKEND_PORT=3002
    FRONTEND_PORT=5179
    ENV_START_HINT="./build.sh"
    ;;
  stable)
    BACKEND_PORT=3003
    FRONTEND_PORT=5180
    ENV_START_HINT="./build-stable.sh"
    ;;
esac

RUN_DIR="$ROOT/.pilot-$ENV_SUFFIX"
FRONTEND_PID_FILE="$RUN_DIR/frontend.pid"
FRONTEND_LOG="$RUN_DIR/frontend.log"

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

# 后端整环境复用：启动前探测后缀环境后端是否已在跑
check_backend_alive() {
  if ! nc -z localhost "$BACKEND_PORT" 2>/dev/null; then
    die "后缀环境后端 :$BACKEND_PORT 未运行。请先启动 ${ENV_START_HINT}（pilot 复用其数据库/Redis/表，不起自己的后端）"
  fi
  log "复用后端 http://localhost:${BACKEND_PORT}（数据库/Redis/表均为 $ENV_SUFFIX 环境自有）"
}

ensure_deps() {
  if [[ ! -d "$FRONTEND_DIR/node_modules" ]]; then
    log "安装 pilot 前端依赖(npm install,首次较慢)..."
    (cd "$FRONTEND_DIR" && npm install --no-audit --no-fund)
  fi
}

# ---------- 启动 ----------

start_frontend() {
  force_free_port "$FRONTEND_PORT" "$FRONTEND_PID_FILE" "前端"
  log "启动前端  → http://localhost:$FRONTEND_PORT (日志: $FRONTEND_LOG, 代理: :$BACKEND_PORT)"
  (
    cd "$FRONTEND_DIR"
    # 代理指向后缀环境后端（复用其 API/数据库/队列；绝不另起后端）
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
  command -v node >/dev/null || die "未安装 Node.js(需 20+)"
  mkdir -p "$RUN_DIR"
  check_backend_alive
  ensure_deps
  start_frontend
  wait_ready "$FRONTEND_PORT" "前端"
  echo
  log "✅ pilot-$ENV_SUFFIX 启动完成:"
  log "   前端(pilot): http://localhost:$FRONTEND_PORT"
  log "   后端(复用):  http://localhost:${BACKEND_PORT}（$ENV_SUFFIX 环境，数据表同一份）"
  log "   管理: ./pilot.sh $ENV_SUFFIX stop | restart | status | logs"
}

cmd_stop() {
  force_free_port "$FRONTEND_PORT" "$FRONTEND_PID_FILE" "前端"
  log "已停止"
}

cmd_status() {
  local fp="" bp=""
  [[ -f "$FRONTEND_PID_FILE" ]] && fp="$(cat "$FRONTEND_PID_FILE")"
  pid_alive "$fp" && echo "前端   运行中 (pid=$fp, :$FRONTEND_PORT)" || echo "前端   未运行 (:$FRONTEND_PORT $(port_pid "$FRONTEND_PORT" | grep -q . && echo '被其他进程占用' || echo '空闲'))"
  bp="$(port_pid "$BACKEND_PORT")"
  [[ -n "$bp" ]] && echo "后端   运行中 (pid=$bp, :${BACKEND_PORT}，$ENV_SUFFIX 环境)" || echo "后端   未运行 (:$BACKEND_PORT) — pilot 依赖此后端，请先 $ENV_START_HINT"
}

cmd_logs() {
  log "跟踪日志(Ctrl+C 退出)"
  tail -f "$FRONTEND_LOG" 2>/dev/null
}

case "$CMD" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *) echo "用法: $0 [dev|build|stable] [start|stop|restart|status|logs]" >&2; exit 1 ;;
esac
