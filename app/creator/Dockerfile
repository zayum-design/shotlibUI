# shotlib 开源版前端 — 生产镜像
# 构建: docker build -t shotlib-oss-creator .
# 运行: 由根目录 docker-compose.yml 编排(不单独运行)

# ---- 构建阶段 ----
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

# 前端构建期注入的 VITE_* 变量。
# .dockerignore 排除了 .env*,故 .env.production 无法进入构建上下文,
# 只能用 build arg 传入(docker-compose.yml 已透传 VITE_OSS_CUSTOM_DOMAIN)。
ARG VITE_OSS_CUSTOM_DOMAIN=""
ENV VITE_OSS_CUSTOM_DOMAIN=${VITE_OSS_CUSTOM_DOMAIN}

COPY . .
RUN npm run build

# ---- 运行阶段 ----
FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
