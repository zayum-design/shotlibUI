#!/bin/bash
set -e

# ============================================
# shotlib 开源版全栈部署脚本（参照商业版 deploy.sh）
# ============================================
# 用法：
#   ./deploy.sh                    # 构建并部署前后端
#   SKIP_BUILD=true ./deploy.sh      # 跳过本地构建直接部署
#   SKIP_FRONTEND=true ./deploy.sh   # 仅部署后端
#   SKIP_BACKEND=true ./deploy.sh    # 仅部署前端
#   SKIP_NGINX=true ./deploy.sh      # 跳过 nginx 配置写入
#
# 与商业版的关键差异：
#   1. 本次部署【自动提交 .env】：以本地 backend/.env 为模板，自动适配服务端差异
#      （NODE_ENV/PORT/数据库凭据/CORS/LOG_DIR）后上传到远程，无需手工登录服务器创建。
#      远程已有 .env 时保留其数据库凭据（密码不回退），其余配置以本地为准。
#   2. 前端目录 web/（vite build 产物），后端目录 backend/（nest build 产物）。
#   3. 开源版无 /api/health，健康探针用 /api/maintenance/status。
#   4. 开源版无微信支付 certs/、无迁移（DB_SYNCHRONIZE=true 自动建表），相应阶段省略。
#
# 可通过环境变量覆盖默认配置：
#   DEPLOY_HOST        远程服务器地址（默认：8.133.247.34）
#   DEPLOY_USER        远程登录用户（默认：root）
#   DEPLOY_SSH_KEY     SSH 私钥路径（默认：~/.ssh/id_rsa）
#   DEPLOY_REMOTE_DIR  远程部署目录（默认：/www/wwwroot/ui-web.shotlib.com）
# ============================================

RED=$'\033[0;31m'
GREEN=$'\033[0;32m'
YELLOW=$'\033[1;33m'
BLUE=$'\033[0;34m'
CYAN=$'\033[0;36m'
BOLD=$'\033[1m'
NC=$'\033[0m'

# 默认配置（可通过环境变量覆盖）
REMOTE_HOST="${DEPLOY_HOST:-8.133.247.34}"
REMOTE_USER="${DEPLOY_USER:-root}"
SSH_KEY="${DEPLOY_SSH_KEY:-$HOME/.ssh/id_rsa}"
REMOTE_DIR="${DEPLOY_REMOTE_DIR:-/www/wwwroot/ui-web.shotlib.com}"
BACKUP_DIR="${DEPLOY_BACKUP_DIR:-/www/backups/ui-web.shotlib.com}"
SKIP_BUILD="${SKIP_BUILD:-false}"
SKIP_FRONTEND="${SKIP_FRONTEND:-false}"
SKIP_BACKEND="${SKIP_BACKEND:-false}"
SKIP_NGINX="${SKIP_NGINX:-false}"
SKIP_PREFLIGHT="${SKIP_PREFLIGHT:-false}"
SYSTEMD_SERVICE="${SYSTEMD_SERVICE:-shotlib-oss-backend}"
SERVICE_USER="${DEPLOY_SERVICE_USER:-shotlib}"

# 域名（nginx 与前端构建注入用）
WEB_DOMAIN="${WEB_DOMAIN:-ui-web.shotlib.com}"
API_DOMAIN="${API_DOMAIN:-api.ui-web.shotlib.com}"

FRONTEND_LOCAL="app/creator"
BACKEND_LOCAL="backend"

# ============================================
# 工具函数
# ============================================
print_stage() {
    echo ""
    echo -e "${BLUE}${BOLD}=========================================="
    echo -e " $1"
    echo -e "==========================================${NC}"
}

print_step() { echo -e "${YELLOW}▸${NC} $1"; }
print_ok()   { echo -e "  ${GREEN}✓${NC} $1"; }
print_warn() { echo -e "  ${YELLOW}⚠${NC} $1"; }
print_err()  { echo -e "  ${RED}✗${NC} $1" >&2; }
die()        { print_err "$1"; exit 1; }

ssh_exec() {
    ssh -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 \
        "$REMOTE_USER@$REMOTE_HOST" "$@"
}

scp_exec() {
    scp -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new "$@"
}

# ============================================
# 头部信息
# ============================================
print_stage "shotlib 开源版全栈部署"
echo -e "  远程服务器：${GREEN}$REMOTE_USER@$REMOTE_HOST${NC}"
echo -e "  远程目录：  ${GREEN}$REMOTE_DIR（前端 web/ + 后端 backend/）${NC}"
echo -e "  域名：      ${GREEN}https://$WEB_DOMAIN / https://$API_DOMAIN${NC}"
echo -e "  SSH 密钥：  ${GREEN}$SSH_KEY${NC}"
echo -e "  systemd：   ${GREEN}$SYSTEMD_SERVICE${NC}"
[ "$SKIP_BUILD" = "true" ]    && echo -e "  ${YELLOW}模式：跳过本地构建${NC}"
[ "$SKIP_FRONTEND" = "true" ] && echo -e "  ${YELLOW}模式：跳过前端部署${NC}"
[ "$SKIP_BACKEND" = "true" ]  && echo -e "  ${YELLOW}模式：跳过后端部署${NC}"

# ============================================
# 阶段 1：前置检查
# ============================================
if [ "$SKIP_PREFLIGHT" != "true" ]; then
    print_stage "1/4  前置检查"

    print_step "检查本地工具"
    for tool in ssh scp rsync; do
        command -v "$tool" >/dev/null 2>&1 || die "本地缺少 $tool，请先安装"
    done
    print_ok "ssh / scp / rsync 都已安装"

    if [ "$SKIP_BUILD" != "true" ]; then
        command -v node >/dev/null 2>&1 || die "本地缺少 node（构建阶段需要）"
        LOCAL_NODE_VER=$(node -v | sed 's/^v//' | cut -d. -f1)
        [ "$LOCAL_NODE_VER" -lt 18 ] && die "本地 Node 版本过低（$(node -v)），需要 ≥ 18"
        print_ok "本地 Node $(node -v)"
    fi

    [ "$SKIP_FRONTEND" != "true" ] && [ ! -d "$FRONTEND_LOCAL" ] && die "$FRONTEND_LOCAL 目录不存在"
    [ "$SKIP_BACKEND" != "true" ]  && [ ! -d "$BACKEND_LOCAL" ]  && die "$BACKEND_LOCAL 目录不存在"
    [ ! -f "$BACKEND_LOCAL/.env" ] && die "本地 $BACKEND_LOCAL/.env 不存在（.env 自动提交以此为模板）"
    print_ok "项目目录齐全"

    print_step "检查 SSH 连接"
    [ -f "$SSH_KEY" ] || die "SSH 密钥不存在：$SSH_KEY"
    ssh_exec "echo ok" >/dev/null 2>&1 || die "无法 SSH 连接到 $REMOTE_USER@$REMOTE_HOST"
    print_ok "SSH 已连通"

    print_step "检查远程环境"
    REMOTE_INFO=$(ssh_exec "
        command -v node >/dev/null 2>&1 && echo \"NODE_VER=\$(node -v)\" || echo 'NODE_VER='
        ls /www/server/pgsql/bin/psql >/dev/null 2>&1 && echo 'PSQL_BIN=/www/server/pgsql/bin/psql' || command -v psql >/dev/null 2>&1 && echo \"PSQL_BIN=\$(command -v psql)\" || echo 'PSQL_BIN='
        pgrep -x postgres >/dev/null 2>&1 && echo 'PG_RUNNING=yes' || echo 'PG_RUNNING=no'
        redis-cli ping >/dev/null 2>&1 && echo 'REDIS=yes' || echo 'REDIS=no'
        [ -f '$REMOTE_DIR/backend/.env' ] && echo 'REMOTE_ENV=yes' || echo 'REMOTE_ENV=no'
    ")
    eval "$REMOTE_INFO"

    [ -z "$NODE_VER" ] && die "远程未检测到 Node（先在服务器安装 Node ≥ 20）"
    print_ok "远程 Node $NODE_VER"
    [ "$PG_RUNNING" = "yes" ] || die "远程 PostgreSQL 未运行"
    print_ok "PostgreSQL 运行中"
    [ "$REDIS" = "yes" ] || print_warn "远程 Redis 未响应（后端 REDIS_ENABLED=true 时 Bull 队列将不可用）"
    [ "$PSQL_BIN" = "" ] && die "远程未找到 psql"
    print_ok "psql 可用（$PSQL_BIN）"

    if [ "$REMOTE_ENV" = "yes" ]; then
        print_ok "远程 backend/.env 已存在（数据库凭据将保留，其余以本地为准）"
    else
        print_warn "远程无 .env，首次部署将生成数据库强密码并建库"
    fi
else
    print_stage "1/4  前置检查（已跳过）"
    [ -f "$SSH_KEY" ] || die "SSH 密钥不存在：$SSH_KEY"
    ssh_exec "echo ok" >/dev/null 2>&1 || die "SSH 连接失败"
fi

# ============================================
# 阶段 2：本地构建
# ============================================
if [ "$SKIP_BUILD" != "true" ]; then
    print_stage "2/4  本地构建"

    if [ "$SKIP_BACKEND" != "true" ]; then
        print_step "构建后端(nest build)..."
        (cd "$BACKEND_LOCAL" && npm run build)
        [ -f "$BACKEND_LOCAL/dist/src/main.js" ] || die "后端构建产物缺失: dist/src/main.js"
        print_ok "后端构建完成 → $BACKEND_LOCAL/dist"
    fi

    if [ "$SKIP_FRONTEND" != "true" ]; then
        print_step "写入前端生产环境文件(app/creator/.env.production)..."
        cat > "$FRONTEND_LOCAL/.env.production" <<EOF
# 由 deploy.sh 自动生成（勿手工编辑，下次部署会覆盖）
# API 基址必须留空（同域部署）：前端 nginx 把 /api 反代到本机后端。
# 绝不能填 API 域名——跨子域时后端种的 member_token cookie 归 api 子域所有，
# 页面 JS 读不到 ⇒ 登录成功后 isAuthenticated=false ⇒ 弹回登录页。
VITE_API_BASE_URL=
# OSS 自定义域名：必须与后端 .env 的 OSS_CUSTOM_DOMAIN 一致，否则素材认不出「已在云端」
VITE_OSS_CUSTOM_DOMAIN=$(grep -E '^OSS_CUSTOM_DOMAIN=' "$BACKEND_LOCAL/.env" | head -1 | cut -d= -f2-)
# IR 并发数：与后端 MINIMAXH3_IR_CONCURRENCY 保持一致
VITE_IR_CONCURRENCY=5
EOF
        print_ok ".env.production 已生成"
        print_step "构建前端(tsc -b && vite build)..."
        (cd "$FRONTEND_LOCAL" && npm run build)
        [ -d "$FRONTEND_LOCAL/dist" ] || die "前端构建产物缺失: app/creator/dist"
        # 附带仓库文档：/docs/skills/** 路径可访问（如 pilot-auto-run 的 SKILL.md）
        if [ -d "docs/skills" ]; then
            mkdir -p "$FRONTEND_LOCAL/dist/docs"
            rm -rf "$FRONTEND_LOCAL/dist/docs/skills"
            cp -R docs/skills "$FRONTEND_LOCAL/dist/docs/"
            print_ok "docs/skills 已并入前端产物（/docs/skills/** 可访问）"
        fi
        # 生成 Claude Code 插件包：marketplace.json + pilot-auto-run.zip（用户一条命令安装 skill + 8 个 subagent）
        if [ -f "scripts/build-plugin.sh" ]; then
            ./scripts/build-plugin.sh "$FRONTEND_LOCAL/dist"
            print_ok "插件包已生成（/.claude-plugin/marketplace.json + /plugins/pilot-auto-run.zip）"
        fi
        print_ok "前端构建完成 → $FRONTEND_LOCAL/dist"
    fi
else
    print_stage "2/4  本地构建（已跳过）"
fi

# ============================================
# 阶段 3：部署
# ============================================
print_stage "3/4  部署"

# ---------- 3.1 备份远程数据库与后端 dist（永久保留，不做清理） ----------
backup_remote() {
    # 时间戳本地生成、文件名直接内插进远程脚本，避免多层引号嵌套拼接出错
    local TS
    TS=$(date +%Y%m%d-%H%M%S)
    ssh_exec "
        set -e
        mkdir -p '$BACKUP_DIR'
        if [ -f '$REMOTE_DIR/backend/.env' ]; then
            set -a; source '$REMOTE_DIR/backend/.env'; set +a
            export PGPASSWORD=\"\$DB_PASSWORD\"
            PGDUMP_BIN=\$(ls /www/server/pgsql/bin/pg_dump 2>/dev/null || command -v pg_dump 2>/dev/null || true)
            if [ -n \"\$PGDUMP_BIN\" ]; then
                \"\$PGDUMP_BIN\" -h \"\${DB_HOST:-localhost}\" -p \"\${DB_PORT:-5432}\" \
                    -U \"\$DB_USERNAME\" -d \"\$DB_DATABASE\" --no-owner --no-privileges \
                    | gzip > '$BACKUP_DIR/deploy-$TS.sql.gz' \
                    && echo \"  ✓ 数据库备份: deploy-$TS.sql.gz (\$(du -h '$BACKUP_DIR/deploy-$TS.sql.gz' | cut -f1))\"
            else
                echo '  ⚠ 未找到 pg_dump，跳过数据库备份'
            fi
        else
            echo '  ⚠ 远程 .env 不存在，跳过数据库备份'
        fi
        if [ -d '$REMOTE_DIR/backend/dist' ]; then
            tar -czf '$BACKUP_DIR/backend-dist-$TS.tar.gz' -C '$REMOTE_DIR/backend' dist \
                && echo \"  ✓ 后端 dist 备份: backend-dist-$TS.tar.gz\"
        fi
        echo '  ✓ 备份目录: $BACKUP_DIR（永久保留）'
    " || print_warn "远程备份失败（继续部署，建议手动检查）"
}

if [ "$SKIP_BACKEND" != "true" ]; then
    print_step "备份远程数据库与后端 dist"
    backup_remote
fi

# ---------- 3.2 .env 自动提交（本地模板 → 服务端适配 → 上传） ----------
# 适配规则：
#   NODE_ENV=production / PORT=3000
#   DB: 用户 shotlib_oss / 库 shotlib_oss / 密码沿用远程已有值，否则生成强随机
#   DB_SYNCHRONIZE=true（自动建表，开源版无 init.sql/migrations）
#   LOG_DIR=logs/prod
#   CORS_ALLOWED_ORIGINS=https://$WEB_DOMAIN（前端跨域调用 API 域名）
#   其余（JWT/OSS/ComfyUI/AI Key/SAAS_MODE 等）逐行照抄本地 backend/.env
prepare_and_upload_env() {
    print_step "生成并上传 .env（自动提交）"

    # 取远程已有 DB 凭据（无则空）
    REMOTE_DB=$(ssh_exec "
        if [ -f '$REMOTE_DIR/backend/.env' ]; then
            grep -E '^DB_USERNAME=' '$REMOTE_DIR/backend/.env' || true
            grep -E '^DB_PASSWORD=' '$REMOTE_DIR/backend/.env' || true
            grep -E '^DB_DATABASE=' '$REMOTE_DIR/backend/.env' || true
        fi
    " 2>/dev/null || true)
    R_DB_USERNAME=$(echo "$REMOTE_DB" | grep -oE 'DB_USERNAME=.*' | cut -d= -f2-)
    R_DB_PASSWORD=$(echo "$REMOTE_DB" | grep -oE 'DB_PASSWORD=.*' | cut -d= -f2-)
    R_DB_DATABASE=$(echo "$REMOTE_DB" | grep -oE 'DB_DATABASE=.*' | cut -d= -f2-)

    [ -z "$R_DB_USERNAME" ] && R_DB_USERNAME="shotlib_oss"
    [ -z "$R_DB_DATABASE" ] && R_DB_DATABASE="shotlib_oss"
    if [ -z "$R_DB_PASSWORD" ]; then
        R_DB_PASSWORD=$(openssl rand -hex 24)
        print_ok "已生成数据库强密码（首次部署）"
    else
        print_ok "沿用远程已有数据库密码"
    fi

    export DEPLOY_DB_USERNAME="$R_DB_USERNAME" DEPLOY_DB_PASSWORD="$R_DB_PASSWORD" DEPLOY_DB_DATABASE="$R_DB_DATABASE"

    # 以本地 .env 为模板逐行改写（其余行原样保留 = 自动提交全部配置）
    python3 - "$BACKEND_LOCAL/.env" /tmp/deploy.env <<PYEOF
import os, re, sys
src, dst = sys.argv[1], sys.argv[2]
overrides = {
    'NODE_ENV': 'production',
    'PORT': '3000',
    'DB_HOST': 'localhost',
    'DB_PORT': '5432',
    'DB_USERNAME': os.environ['DEPLOY_DB_USERNAME'],
    'DB_PASSWORD': os.environ['DEPLOY_DB_PASSWORD'],
    'DB_DATABASE': os.environ['DEPLOY_DB_DATABASE'],
    'DB_SYNCHRONIZE': 'true',
    'LOG_DIR': 'logs/prod',
    'CORS_ALLOWED_ORIGINS': 'https://${WEB_DOMAIN},https://${API_DOMAIN}',
    'REDIS_ENABLED': 'true',
    'REDIS_DB': '2',
}
seen = set()
out = []
for line in open(src, encoding='utf-8'):
    # 本地模板最后一行可能无换行符——必须补齐，否则后续 overrides 行会拼接到该行尾
    if line and not line.endswith('\n'):
        line += '\n'
    m = re.match(r'^([A-Z0-9_]+)=', line)
    if m:
        key = m.group(1)
        seen.add(key)
        if key in overrides:
            out.append(f'{key}={overrides[key]}\n')
            continue
    out.append(line)
for k, v in overrides.items():
    if k not in seen:
        out.append(f'{k}={v}\n')
open(dst, 'w', encoding='utf-8').write(''.join(out))
print(f'适配完成：{len(overrides)} 项覆盖，其余照抄本地')
PYEOF
    print_ok "本地模板已适配（数据库/CORS/NODE_ENV/LOG_DIR）"

    scp_exec -q /tmp/deploy.env "$REMOTE_USER@$REMOTE_HOST:$REMOTE_DIR/backend/.env"
    rm -f /tmp/deploy.env
    ssh_exec "chmod 600 '$REMOTE_DIR/backend/.env'"
    print_ok ".env 已上传到 $REMOTE_DIR/backend/.env（权限 600）"

    # 幂等初始化数据库用户与库（密码与 .env 保持一致）
    print_step "初始化数据库用户与库（幂等）"
    ssh_exec "
        set -e
        PSQL='$PSQL_BIN'
        sudo -u postgres \$PSQL -tAc \"SELECT 1 FROM pg_roles WHERE rolname='$R_DB_USERNAME'\" | grep -q 1 \
            || sudo -u postgres \$PSQL -c \"CREATE USER $R_DB_USERNAME WITH PASSWORD '$R_DB_PASSWORD';\"
        sudo -u postgres \$PSQL -c \"ALTER USER $R_DB_USERNAME WITH PASSWORD '$R_DB_PASSWORD';\" >/dev/null
        sudo -u postgres \$PSQL -tAc \"SELECT 1 FROM pg_database WHERE datname='$R_DB_DATABASE'\" | grep -q 1 \
            || sudo -u postgres \$PSQL -c \"CREATE DATABASE $R_DB_DATABASE OWNER $R_DB_USERNAME;\"
        sudo -u postgres \$PSQL -c \"GRANT ALL PRIVILEGES ON DATABASE $R_DB_DATABASE TO $R_DB_USERNAME;\" >/dev/null
        sudo -u postgres \$PSQL -d '$R_DB_DATABASE' -c 'GRANT ALL ON SCHEMA public TO $R_DB_USERNAME; ALTER SCHEMA public OWNER TO $R_DB_USERNAME;' >/dev/null
        echo '  ✓ 数据库用户/库就绪（表结构由 DB_SYNCHRONIZE 自动创建）'
    "
}

# ---------- 3.3 前端上传 ----------
if [ "$SKIP_FRONTEND" != "true" ]; then
    [ ! -d "$FRONTEND_LOCAL/dist" ] && die "前端构建产物不存在：$FRONTEND_LOCAL/dist（SKIP_BUILD=true 时须先构建过）"
    print_step "rsync 前端 → $REMOTE_DIR/web/"
    ssh_exec "mkdir -p $REMOTE_DIR/web" >/dev/null
    rsync -az --delete \
        -e "ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new" \
        "$FRONTEND_LOCAL/dist/" \
        "$REMOTE_USER@$REMOTE_HOST:$REMOTE_DIR/web/" \
        | tail -3
    ssh_exec "chown -R www:www $REMOTE_DIR/web"
    print_ok "前端部署完成"
fi

# ---------- 3.4 后端上传 ----------
if [ "$SKIP_BACKEND" != "true" ]; then
    [ ! -d "$BACKEND_LOCAL/dist" ] && die "后端构建产物不存在：$BACKEND_LOCAL/dist（SKIP_BUILD=true 时须先构建过）"

    prepare_and_upload_env

    print_step "rsync 后端 → $REMOTE_DIR/backend/"
    ssh_exec "mkdir -p $REMOTE_DIR/backend" >/dev/null
    rsync -az --delete \
        --exclude='/.env' \
        --exclude='/.env.*' \
        --exclude='/node_modules/' \
        --exclude='/src/' \
        --exclude='/tests/' \
        --exclude='/test/' \
        --exclude='/coverage/' \
        --exclude='/.git/' \
        --exclude='/logs/' \
        --exclude='/uploads/' \
        --exclude='/workspace/' \
        --exclude='/dist-stable/' \
        --exclude='/scripts/' \
        --exclude='/nest-cli*.json' \
        --exclude='/tsconfig*.json' \
        --exclude='/typeorm.config.ts' \
        --exclude='/Dockerfile' \
        --exclude='/ENV.md' \
        --exclude='*.log' \
        --exclude='.DS_Store' \
        -e "ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new" \
        "$BACKEND_LOCAL/" \
        "$REMOTE_USER@$REMOTE_HOST:$REMOTE_DIR/backend/" \
        | tail -3
    print_ok "后端代码上传完成（dist + package.json + lockfile）"

    print_step "清理远程遗留 src/（防 ModelConfigService 优先读到旧 src/assets）"
    ssh_exec "[ -d '$REMOTE_DIR/backend/src' ] && rm -rf '$REMOTE_DIR/backend/src' && echo '  ✓ src/ 已清理' || echo '  ✓ src/ 不存在'"

    # ---------- 3.5 服务器端：npm ci + systemd + 重启 + 健康检查 ----------
    print_step "服务器端：安装依赖 + systemd 重启"
    ssh -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new "$REMOTE_USER@$REMOTE_HOST" bash -s <<REMOTE_SCRIPT
        set -e
        set -o pipefail
        cd "$REMOTE_DIR/backend"

        NODE_BIN=\$(command -v node)
        NPM_BIN=\$(dirname "\$NODE_BIN")/npm
        export PATH="\$(dirname "\$NODE_BIN"):\$PATH"
        echo "  ✓ Node \$(\$NODE_BIN -v)"

        [ ! -f ".env" ] && { echo "  ✗ .env 不存在"; exit 1; }
        [ ! -f "package-lock.json" ] && { echo "  ✗ package-lock.json 不存在（npm ci 需要）"; exit 1; }

        echo "  ▸ npm ci --omit=dev（国内镜像）..."
        \$NPM_BIN config set registry https://registry.npmmirror.com
        NODE_OPTIONS="--max-old-space-size=1024" \$NPM_BIN ci --omit=dev --no-audit --no-fund 2>&1 | tail -3
        echo "  ✓ 依赖安装完成"

        if [ ! -d "node_modules/tsconfig-paths" ]; then
            echo "  ▸ 补装 tsconfig-paths..."
            \$NPM_BIN install tsconfig-paths --no-audit --no-fund --silent
        fi

        # 服务运行用户（低权限，无登录 shell）
        if ! id "$SERVICE_USER" >/dev/null 2>&1; then
            useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
            echo "  ✓ 已创建服务用户 $SERVICE_USER"
        fi

        mkdir -p logs/prod uploads workspace
        chown -R "$SERVICE_USER:$SERVICE_USER" "$REMOTE_DIR/backend" 2>/dev/null \
            || echo "  ⚠ 个别文件属主修改跳过"

        echo "  ▸ 写入 systemd 单元..."
        cat > /etc/systemd/system/$SYSTEMD_SERVICE.service <<EOF
[Unit]
Description=shotlib OSS Backend API
After=network.target postgresql.service redis-server.service

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$REMOTE_DIR/backend
ExecStart=\$(command -v node) -r tsconfig-paths/register dist/src/main
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=768
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$REMOTE_DIR/backend

[Install]
WantedBy=multi-user.target
EOF
        systemctl daemon-reload
        systemctl enable $SYSTEMD_SERVICE >/dev/null 2>&1
        echo "  ▸ 重启服务..."
        systemctl restart $SYSTEMD_SERVICE

        echo "  ▸ 等待服务启动（最多 30 秒）..."
        for i in \$(seq 1 30); do
            sleep 1
            systemctl is-active --quiet $SYSTEMD_SERVICE && { echo "  ✓ 服务已 active（\${i}s）"; break; }
            [ \$i -eq 30 ] && { echo "  ✗ 30 秒未启动，最近日志："; journalctl -u $SYSTEMD_SERVICE -n 40 --no-pager; exit 1; }
        done

        echo "  ▸ 健康检查 /api/maintenance/status..."
        API_OK=false
        for i in \$(seq 1 20); do
            sleep 1
            BODY=\$(curl -sf --max-time 3 http://127.0.0.1:3000/api/maintenance/status 2>/dev/null) && { echo "  ✓ API 响应: \$BODY"; API_OK=true; break; }
        done
        [ "\$API_OK" = "false" ] && { echo "  ⚠ API 20 秒未响应，最近日志："; journalctl -u $SYSTEMD_SERVICE -n 30 --no-pager; exit 1; }
REMOTE_SCRIPT
    print_ok "后端部署完成"
fi

# ---------- 3.6 nginx 站点配置（本地生成 → scp 上传 → 远程 reload，零远程转义） ----------
# 历史教训：把含 nginx 变量（$host/$uri）的配置放进 ssh 双引号命令里，会经过
# 「本地展开 → 远程展开 → heredoc 展开」三层转义，实测引号丢失/变量清空两类损坏。
# 改为本地写文件后 scp 上传，远程只执行无变量的固定命令。
if [ "$SKIP_NGINX" != "true" ]; then
    print_step "生成 nginx 站点配置（本地生成，scp 上传）"

    NGINX_DIR=/www/server/panel/vhost/nginx

    # 取远程 SSL 证书目录（未签发为空 → 写 80 端口配置，首次部署场景）
    CERT_DIR_LOCAL=$(ssh_exec 'for d in /etc/letsencrypt/live/*/; do [ -f "${d}fullchain.pem" ] && echo "${d%/}" && break; done' 2>/dev/null || true)

    TMP_NGINX=$(mktemp -d /tmp/shotlib-nginx.XXXXXX)

    # well-known ACME 验证 location（两域名共用 web 目录做 webroot，供 certbot 续期）
    for WK_DOMAIN in "$WEB_DOMAIN" "$API_DOMAIN"; do
        cat > "$TMP_NGINX/well-known-$WK_DOMAIN.conf" <<EOF
location ~* ^/\.well-known/acme-challenge/(.*)\$ {
    root ${REMOTE_DIR}/web;
    default_type "text/plain";
}
EOF
    done

    if [ -n "$CERT_DIR_LOCAL" ]; then
        # ---- https 版 web 站点 ----
        # /api 同域反代是登录闭环的关键：member_token cookie 必须种在页面同域，
        # 跨子域（api.*）种的 cookie 页面 JS 读不到 ⇒ 登录成功后被弹回登录页。
        cat > "$TMP_NGINX/${WEB_DOMAIN}.conf" <<EOF
server
{
    listen 80;
    server_name ${WEB_DOMAIN};
    root ${REMOTE_DIR}/web;
    include ${NGINX_DIR}/well-known/${WEB_DOMAIN}.conf;

    # HTTP 全部 301 到 HTTPS（ACME 验证除外）
    location / {
        return 301 https://\$host\$request_uri;
    }
}

server
{
    listen 443 ssl;
    http2 on;
    server_name ${WEB_DOMAIN};
    index index.html;
    root ${REMOTE_DIR}/web;

    ssl_certificate ${CERT_DIR_LOCAL}/fullchain.pem;
    ssl_certificate_key ${CERT_DIR_LOCAL}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    # API 同域反代：登录态 cookie 种在页面同域下，前端 JS 可读
    client_max_body_size 500m;
    location /api {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_buffering off;
    }

    # SPA 回退：前端路由 404 一律回 index.html
    location / {
        try_files \$uri \$uri/ /index.html;
    }

    # 仓库文档静态服务：/docs/skills/** 直接读文件（如 pilot-auto-run/SKILL.md）
    location /docs/ {
        try_files \$uri =404;
    }

    # markdown 文档以 markdown 类型返回（浏览器/工具可直接拉取阅读）
    location ~* ^/docs/.*\.md\$ {
        default_type text/markdown;
        try_files \$uri =404;
    }

    # vite 产物指纹文件长缓存
    location ~* \.(js|css|png|jpg|jpeg|gif|svg|woff2?)\$ {
        expires 30d;
        add_header Cache-Control "public, immutable";
        try_files \$uri =404;
    }

    access_log /www/wwwlogs/${WEB_DOMAIN}.ssl.log;
    error_log /www/wwwlogs/${WEB_DOMAIN}.ssl.error.log;
}
EOF

        # ---- https 版 api 站点（直连通道：脚本/外部系统跨域调用，CORS 白名单控制） ----
        cat > "$TMP_NGINX/${API_DOMAIN}.conf" <<EOF
server
{
    listen 80;
    server_name ${API_DOMAIN};
    include ${NGINX_DIR}/well-known/${API_DOMAIN}.conf;

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server
{
    listen 443 ssl;
    http2 on;
    server_name ${API_DOMAIN};

    ssl_certificate ${CERT_DIR_LOCAL}/fullchain.pem;
    ssl_certificate_key ${CERT_DIR_LOCAL}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    # 全站反代到后端 NestJS
    client_max_body_size 500m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        # SSE 流式响应不缓冲
        proxy_buffering off;
    }

    access_log /www/wwwlogs/${API_DOMAIN}.ssl.log;
    error_log /www/wwwlogs/${API_DOMAIN}.ssl.error.log;
}
EOF
    else
        # ---- 80 端口兜底版（证书未签发时的首次部署场景） ----
        cat > "$TMP_NGINX/${WEB_DOMAIN}.conf" <<EOF
server
{
    listen 80;
    server_name ${WEB_DOMAIN};
    index index.html;
    root ${REMOTE_DIR}/web;

    include ${NGINX_DIR}/well-known/${WEB_DOMAIN}.conf;

    # API 同域反代（80 兜底版）：登录态 cookie 种在页面同域下
    client_max_body_size 500m;
    location /api {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_buffering off;
    }

    # SPA 回退：前端路由 404 一律回 index.html
    location / {
        try_files \$uri \$uri/ /index.html;
    }

    # 仓库文档静态服务：/docs/skills/** 直接读文件（如 pilot-auto-run/SKILL.md）
    location /docs/ {
        try_files \$uri =404;
    }

    # markdown 文档以 markdown 类型返回（浏览器/工具可直接拉取阅读）
    location ~* ^/docs/.*\.md\$ {
        default_type text/markdown;
        try_files \$uri =404;
    }

    # vite 产物指纹文件长缓存
    location ~* \.(js|css|png|jpg|jpeg|gif|svg|woff2?)\$ {
        expires 30d;
        add_header Cache-Control "public, immutable";
        try_files \$uri =404;
    }

    access_log /www/wwwlogs/${WEB_DOMAIN}.log;
    error_log /www/wwwlogs/${WEB_DOMAIN}.error.log;
}
EOF

        cat > "$TMP_NGINX/${API_DOMAIN}.conf" <<EOF
server
{
    listen 80;
    server_name ${API_DOMAIN};

    include ${NGINX_DIR}/well-known/${API_DOMAIN}.conf;

    # 全站反代到后端 NestJS
    client_max_body_size 500m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        # SSE 流式响应不缓冲
        proxy_buffering off;
    }

    access_log /www/wwwlogs/${API_DOMAIN}.log;
    error_log /www/wwwlogs/${API_DOMAIN}.error.log;
}
EOF
    fi

    scp_exec -q \
        "$TMP_NGINX/well-known-$WEB_DOMAIN.conf" \
        "$REMOTE_USER@$REMOTE_HOST:$NGINX_DIR/well-known/$WEB_DOMAIN.conf"
    scp_exec -q \
        "$TMP_NGINX/well-known-$API_DOMAIN.conf" \
        "$REMOTE_USER@$REMOTE_HOST:$NGINX_DIR/well-known/$API_DOMAIN.conf"
    scp_exec -q \
        "$TMP_NGINX/${WEB_DOMAIN}.conf" "$TMP_NGINX/${API_DOMAIN}.conf" \
        "$REMOTE_USER@$REMOTE_HOST:$NGINX_DIR/"
    rm -rf "$TMP_NGINX"

    # 远程只执行无变量命令：清理宝塔旧 html_ 前缀站点（端口冲突）+ 校验 + reload
    # 宝塔 nginx 常以独立进程运行（非 systemd 单元），优先 nginx -s reload
    ssh_exec "
        rm -f ${NGINX_DIR}/html_${WEB_DOMAIN}.conf ${NGINX_DIR}/html_${API_DOMAIN}.conf
        nginx -t && { nginx -s reload 2>/dev/null || systemctl reload nginx 2>/dev/null || true; } \
            && echo '  ✓ nginx 配置生效（证书目录: ${CERT_DIR_LOCAL:-未签发，暂为 80 端口}）'
    " || die "nginx 配置失败"
fi

# ============================================
# 阶段 4：完成
# ============================================
print_stage "4/4  部署完成"
echo -e "  ${GREEN}✓ 全栈部署成功${NC}"
[ "$SKIP_FRONTEND" != "true" ] && echo -e "    前端：${GREEN}$REMOTE_DIR/web/${NC} → http://$WEB_DOMAIN"
[ "$SKIP_BACKEND" != "true" ]  && echo -e "    后端：${GREEN}$REMOTE_DIR/backend/${NC}（systemd: $SYSTEMD_SERVICE）→ http://$API_DOMAIN"

cat <<EOF

${YELLOW}${BOLD}▶ 验证与后续${NC}

  ${CYAN}# 健康检查（本机）${NC}
  ssh -i $SSH_KEY $REMOTE_USER@$REMOTE_HOST "curl -s http://127.0.0.1:3000/api/maintenance/status"

  ${CYAN}# 实时日志${NC}
  ssh -i $SSH_KEY $REMOTE_USER@$REMOTE_HOST "journalctl -u $SYSTEMD_SERVICE -f"

  ${CYAN}# 修改 .env 后重启${NC}
  ssh -i $SSH_KEY $REMOTE_USER@$REMOTE_HOST "systemctl restart $SYSTEMD_SERVICE"

  ${CYAN}# 浏览器访问（需 DNS 解析生效）${NC}
  http://$WEB_DOMAIN

${YELLOW}▶ HTTPS：等域名 A 记录（$WEB_DOMAIN / $API_DOMAIN → $REMOTE_HOST）生效后，
  在宝塔面板两站点申请 Let's Encrypt 证书并开启强制 HTTPS，
  或直接运行 deploy.sh --ssl（待实现）后手动配置。${NC}

${YELLOW}▶ 回滚（如需）：
  数据库：gunzip -c $BACKUP_DIR/deploy-<时间戳>.sql.gz | sudo -u postgres psql shotlib_oss
  后端 dist：tar -xzf $BACKUP_DIR/backend-dist-<时间戳>.tar.gz -C $REMOTE_DIR/backend/
  然后 systemctl restart $SYSTEMD_SERVICE${NC}
EOF

echo ""
echo -e "${BLUE}本次部署 .env 已自动提交（模板=本地 backend/.env，数据库/CORS/NODE_ENV 已适配服务端）${NC}"
