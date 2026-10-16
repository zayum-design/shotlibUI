# shotlib 开源版前端 — 生产镜像
# 构建: docker build -t shotlib-oss-creator .
# 运行: 由根目录 docker-compose.yml 编排(不单独运行)

# ---- 构建阶段 ----
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

# ---- 运行阶段 ----
FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
