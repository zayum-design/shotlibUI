#!/usr/bin/env bash
# =============================================================================
# shotlib 开源版「稳定版」一键脚本(build-stable 版)
#
# 与 build.sh(验证生产构建,经常随源码重编)对应:
# 本脚本维护一套完全独立的稳定运行环境——build.sh 的重启/重编译/换库/清队列
# 都不会影响本环境,适合作为长期不动的演示/验收环境。
#
# 与 build.sh 的隔离清单(逐项独立):
#   运行目录  .stable/(pid/日志)        ↔ build.sh 用 .build/
#   后端产物  backend/dist-stable/      ↔ build.sh 用 backend/dist/
#   前端产物  app/creator/dist-stable/  ↔ build.sh 用 app/creator/dist/
#   配置文件  backend/.env.stable       ↔ build.sh 用 backend/.env
#   数据库    shotlib_local_stable      ↔ build.sh 用 shotlib_local_build
#   业务日志  logs/stable/              ↔ build.sh 用 logs/build/(dev 用 logs/dev)
#   Redis     逻辑库 db=3               ↔ build.sh 用 db=2(dev 用 db=1)
#   端口      后端 :3003 前端 :5177     ↔ build.sh 用 3002/5176(dev 用 3001/5175)
#
# 用法:
#   ./build-stable.sh            构建并启动后端(:3003) + 前端(:5177),端口被占时强制释放
#   ./build-stable.sh run        跳过构建,直接用已有 dist-stable 启动(首次须先 build 过一次)
#   ./build-stable.sh stop       停止两端
#   ./build-stable.sh restart    重新构建并启动
#   ./build-stable.sh status     查看运行状态
#   ./build-stable.sh logs       跟踪两端日志(Ctrl+C 退出)
#
# 前置:本机 PostgreSQL 已运行(5432);首次自动创建 shotlib_local_stable 库
#       (表结构由后端 synchronize 自动创建,可用 DB_DATABASE 改名)。
#       本机 Redis 已运行(6379);使用逻辑库 db=3(可用 REDIS_DB 改名)。
#       后端配置在 backend/.env.stable(首次自动从 backend/.env 复制;
#       .env 不存在则先按 build.sh 逻辑从 .env.development/.env.example 生成再复制)。
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$ROOT/backend"
FRONTEND_DIR="$ROOT/app/creator"
RUN_DIR="$ROOT/.stable"
BACKEND_PID_FILE="$RUN_DIR/backend.pid"
FRONTEND_PID_FILE="$RUN_DIR/frontend.pid"
BACKEND_LOG="$RUN_DIR/backend.log"
FRONTEND_LOG="$RUN_DIR/frontend.log"
BACKEND_PORT=3003
FRONTEND_PORT=5177
DB_NAME="${DB_DATABASE:-shotlib_local_stable}"
# Redis 逻辑库:与 build.sh(db=2)/dev.sh(db=1)隔离,互不捞对方残留的 Bull 任务
REDIS_DB_INDEX="${REDIS_DB:-3}"
STABLE_ENV_FILE="$BACKEND_DIR/.env.stable"

# ---------- 工具函数 ----------

log()  { echo "[build-stable.sh] $*"; }
warn() { echo "[build-stable.sh] ⚠️  $*"; }
die()  { echo "[build-stable.sh] ❌ $*" >&2; exit 1; }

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

# 稳定版专属 env:首次从 backend/.env.development 复制(AI Key/厂商地址与 dev 一致),
# 并改写环境指向键——load-stable-env.js 是 dotenv override 语义,文件值会盖过
# 脚本进程注入值,不改写的话 stable 会错绑 3001/连 dev 的库/写 dev 日志。
# 之后本环境的 AI Key/厂商地址等一律改 .env.stable,不要动 .env / .env.development。
ensure_backend_env() {
  if [[ -f "$STABLE_ENV_FILE" ]]; then
    return 0
  fi
  [[ -f "$BACKEND_DIR/.env.development" ]] || die "缺少 backend/.env.development(稳定版 env 的复制来源)"
  cp "$BACKEND_DIR/.env.development" "$STABLE_ENV_FILE"
  # 逐 key 改写整行(原文件带行内注释,整行替换最稳妥)
  sed -i '' \
    -e 's/^NODE_ENV=.*/NODE_ENV=production                  # build-stable.sh 显式固定生产模式(与 build.sh 一致)/' \
    -e 's/^PORT=.*/PORT=3003                            # stable 后端端口;build-stable.sh 亦进程级注入同值/' \
    -e 's/^DB_DATABASE=.*/DB_DATABASE=shotlib_local_stable     # stable 专属库;build-stable.sh 亦进程级注入同值/' \
    -e 's/^LOG_DIR=.*/LOG_DIR=logs\/stable/' \
    "$STABLE_ENV_FILE"
  # REDIS_DB 原文件只有注释没有值,追加显式行(在 REDIS_ENABLED 行后)
  sed -i '' '/^REDIS_ENABLED=true/ a\
REDIS_DB=3                           # stable 专属逻辑库(与 dev db1 \/ build db2 隔离)
' "$STABLE_ENV_FILE"
  # 文件头注释仍写着 dev,替换标题行避免误导
  sed -i '' \
    -e 's/^# backend\/.env.development — dev 专属配置.*/# backend\/.env.stable — 稳定版专属配置(build-stable.sh \/ NODE_ENV=production)/' \
    -e 's/^# 加载优先级(2026-10-20 修正).*/# 由 .env.development 复制并改写环境指向键;稳定版配置改动一律改本文件/' \
    "$STABLE_ENV_FILE"
  warn "已生成 backend/.env.stable(复制自 .env.development 并改写 NODE_ENV/PORT/DB_DATABASE/LOG_DIR/REDIS_DB)"
  warn "AI Key/厂商地址与 dev 一致;稳定版的差异化配置请编辑这个文件"
}

ensure_deps() {
  local dir="$1" name="$2"
  if [[ ! -d "$dir/node_modules" ]]; then
    log "安装 $name 依赖(npm install,首次较慢)..."
    (cd "$dir" && npm install --no-audit --no-fund)
  fi
}

# ---------- 构建(产物目录与 build.sh 完全分开) ----------

build_backend() {
  # -c 换 nest-cli 配置(assets 拷到 dist-stable);-p 换 tsconfig(outDir=dist-stable),
  # 二者缺一不可:不加 -p 时 tsc 仍按 tsconfig.json 编译进 dist/,与 build.sh 互踩
  log "构建后端(nest build -c nest-cli.stable.json -p tsconfig.build.stable.json → dist-stable)..."
  (cd "$BACKEND_DIR" && npx nest build -c nest-cli.stable.json -p tsconfig.build.stable.json)
  [[ -f "$BACKEND_DIR/dist-stable/src/main.js" ]] || die "后端构建产物缺失: dist-stable/src/main.js"
  log "后端构建完成 → $BACKEND_DIR/dist-stable"
}

build_frontend() {
  log "构建前端(tsc -b && vite build --outDir dist-stable)..."
  (cd "$FRONTEND_DIR" && npx tsc -b && npx vite build --outDir dist-stable)
  [[ -d "$FRONTEND_DIR/dist-stable" ]] || die "前端构建产物缺失: app/creator/dist-stable"
  log "前端构建完成 → $FRONTEND_DIR/dist-stable"
}

# ---------- 启动 ----------

start_backend() {
  force_free_port "$BACKEND_PORT" "$BACKEND_PID_FILE" "后端"
  log "启动后端(生产模式) → http://localhost:$BACKEND_PORT (日志: $BACKEND_LOG)"
  (
    cd "$BACKEND_DIR"
    # env 注入走 load-stable-env.js(不能用 bash source:env 文件大量行内注释
    # 会被 source 进值里)。它用 dotenv(override) 把 .env.stable 预载进
    # process.env,nest 之后读 .env 时不会覆盖已存在的 key——稳定版拿到
    # .env.stable 的完整配置,缺 key 才兜底 .env。后端代码零改动。
    # 以下关键变量再显式覆盖,含义与 build.sh 相同,只是指向稳定版自己的资源:
    # PORT 防错绑 3001/3002;CORS 白名单放行 5177 前端;DB_DATABASE 指向独立库;
    # REDIS_DB 隔离 Bull keyspace;LOG_DIR 业务日志写 logs/stable。
    NODE_ENV=production \
      PORT="$BACKEND_PORT" \
      CORS_ALLOWED_ORIGINS="http://localhost:$FRONTEND_PORT,http://localhost:5176,http://localhost:5175,http://localhost:5174,http://localhost:5173" \
      DB_DATABASE="$DB_NAME" \
      REDIS_DB="$REDIS_DB_INDEX" \
      LOG_DIR="${LOG_DIR:-logs/stable}" \
      nohup node -r ./load-stable-env.js dist-stable/src/main.js > "$BACKEND_LOG" 2>&1 &
    echo $! > "$BACKEND_PID_FILE"
  )
}

start_frontend() {
  force_free_port "$FRONTEND_PORT" "$FRONTEND_PID_FILE" "前端"
  log "启动前端(vite preview) → http://localhost:$FRONTEND_PORT (日志: $FRONTEND_LOG)"
  (
    cd "$FRONTEND_DIR"
    # 代理指向稳定版后端 3003;--outDir 让 preview 服务 dist-stable 而非 dist;
    # VITE_PREVIEW_PORT 覆盖配置里的 5175 默认端口;
    # --strictPort 固定 5177:被占时直接报错退出,绝不静默顺延到其它端口
    VITE_API_PROXY_TARGET="http://localhost:$BACKEND_PORT" \
      VITE_PREVIEW_PORT="$FRONTEND_PORT" \
      nohup npx vite preview --outDir dist-stable --strictPort > "$FRONTEND_LOG" 2>&1 &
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
  warn "$name 端口 $port 60 秒内未就绪,请查看日志: ./build-stable.sh logs"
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
  build_backend
  build_frontend
  start_backend
  wait_ready "$BACKEND_PORT" "后端"
  start_frontend
  wait_ready "$FRONTEND_PORT" "前端"
  echo
  log "✅ 部署完成(稳定版,与 build.sh 全隔离;改代码后需 ./build-stable.sh restart 才生效):"
  log "   前端(创作平台): http://localhost:$FRONTEND_PORT"
  log "   后端(API): http://localhost:$BACKEND_PORT"
  log "   数据库: $DB_NAME (自动建表)"
  log "   配置: backend/.env.stable"
  log "   管理: ./build-stable.sh stop | restart | run | status | logs"
}

# 跳过构建,直接运行已有产物(验证构建结果或快速重启用)
cmd_run() {
  check_node
  check_pg_cluster
  check_postgres
  mkdir -p "$RUN_DIR"
  ensure_backend_env
  [[ -f "$BACKEND_DIR/dist-stable/src/main.js" ]] || die "尚未构建过,请先执行 ./build-stable.sh"
  [[ -d "$FRONTEND_DIR/dist-stable" ]] || die "前端尚未构建过,请先执行 ./build-stable.sh"
  start_backend
  wait_ready "$BACKEND_PORT" "后端"
  start_frontend
  wait_ready "$FRONTEND_PORT" "前端"
  echo
  log "✅ 已用现有 dist-stable 启动(未重新构建)"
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
  [[ -f "$STABLE_ENV_FILE" ]] && echo "配置   backend/.env.stable 已存在" || echo "配置   backend/.env.stable 未生成"
  pg_cluster_report
}

# 从 dev 库全量同步数据到 stable 库(覆盖式):
# 停 stable 两端 → 删 stable 库 → 重建 → pg_dump|psql 逐表复制 → 用现有 dist-stable 重启。
# 用 SYNC_SOURCE_DB=xxx 可换同步来源(默认 shotlib_local_dev)。
# 注意:dev 后端运行中也能同步(pg_dump 走快照,不锁库);只覆盖 stable 库,dev 数据不动。
cmd_sync_db() {
  local DEV_DB="${SYNC_SOURCE_DB:-shotlib_local_dev}"
  psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DEV_DB" || die "来源库 $DEV_DB 不存在"
  warn "即将删库重建 $DB_NAME 并从 $DEV_DB 全量复制(稳定端已有改动将丢失)"
  cmd_stop
  if psql -h localhost -lqt 2>/dev/null | cut -d'|' -f1 | grep -qw "$DB_NAME"; then
    dropdb -h localhost "$DB_NAME" && log "已删除旧库 $DB_NAME"
  fi
  createdb -h localhost "$DB_NAME" || die "建库失败(检查 psql 连通性)"
  log "复制数据($DEV_DB → $DB_NAME)..."
  pg_dump -h localhost "$DEV_DB" | psql -h localhost -d "$DB_NAME" -q || die "数据复制失败"
  log "同步完成,用现有 dist-stable 重启..."
  cmd_run
}

cmd_logs() {
  log "跟踪日志(Ctrl+C 退出)"
  tail -f "$BACKEND_LOG" "$FRONTEND_LOG" 2>/dev/null
}

case "${1:-start}" in
  start)   cmd_start ;;
  run)     cmd_run ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  sync-db) cmd_sync_db ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *) echo "用法: $0 [start|run|stop|restart|sync-db|status|logs]" >&2; exit 1 ;;
esac
