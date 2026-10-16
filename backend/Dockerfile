# =============================================================================
# shotlib 开源版后端 — 生产镜像
# 构建: docker build -t shotlib-oss-backend .
# 运行: 由根目录 docker-compose.yml 编排(不单独运行)
#
# 多阶段:deps(含原生模块编译链) → build(tsc) → prod(仅生产依赖)
# =============================================================================

# ---- 依赖阶段:安装全部依赖(原生模块 sqlite3/bcrypt 需编译链) ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

# ---- 构建阶段 ----
FROM deps AS build
COPY . .
RUN npm run build

# ---- 生产阶段:仅生产依赖 + 编译产物 ----
FROM node:22-bookworm-slim AS prod
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund \
    && apt-get purge -y python3 make g++ && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/dist ./dist
COPY typeorm.config.ts ./
# 本地上传目录(UPLOAD_MODE=local 时使用,建议 compose 挂卷持久化)
RUN mkdir -p /app/uploads
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
