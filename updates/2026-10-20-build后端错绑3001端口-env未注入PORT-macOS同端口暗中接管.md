# build.sh 后端错绑 3001 端口（.env PORT 未注入 + macOS 同端口暗中接管）

日期：2026-10-20
状态：已修复（build.sh / dev.sh 注入 PORT），等待 `./dev.sh restart && ./build.sh restart` 后验证

## 背景

2026-10-20 完成 dev/build 环境隔离（独立库 shotlib_local_dev / shotlib_local_build、
Redis 逻辑库 db1/db2、端口 3001,5175 / 3002,5176，见上一篇隔离改动）。用户首次
`./build.sh restart` 后发现：build 前端 :5176 页面能打开但 API 全部失败，
任务历史却显示 38 条旧记录。

## 现象与取证

1. `lsof -nP -iTCP:3001 -iTCP:3002 -iTCP:5175 -iTCP:5176 -sTCP:LISTEN`：
   **:3002 没有任何监听**；:3001、:5175、:5176 各有一个进程。
2. `.build/frontend.log` 全是 `http proxy error: /api/... ECONNREFUSED`
   （:5176 的 vite preview 代理目标是 `http://localhost:3002`，无监听）。
3. `.build/backend.log`：`Application is running on: http://0.0.0.0:3001`
   —— build 后端绑到了 **3001 而不是 3002**。
4. 三个库任务历史核实：`shotlib_local_build` 0 条、`shotlib_local_dev` 0 条、
   `shotlib_oss_test` 386 条——用户看到的 38 条**与任何库都对不上**。

## 根因（两个叠加）

1. **build.sh 没注入 `PORT`**：后端端口读 `backend/.env` 的 `PORT=3001`
   （dev 的端口）。`build.sh` 里改了 `BACKEND_PORT=3002` 只影响脚本自己的
   端口检查和前端代理目标，后端进程实际绑定的仍是 .env 的 3001。
2. **macOS `SO_REUSEADDR` 同端口暗中接管**：Node 监听默认设 `SO_REVEADDR`，
   macOS 允许第二个进程绑定同一端口——dev 后端（8:11:53 启动）绑 3001 时
   build 后端（8:09:05 已在 3001 上）**不报错但不再收到连接**，
   `lsof` 也只显示后启动者的 PID。表面「两个都正常」，实际流量全被 dev 后端接走。

用户看到的 38 条任务历史 = 浏览器 localStorage 里 :5175 origin 的本地持久化
任务（`shotlib_task_queue`，按用户隔离），面板加载时本地恢复 + 后端历史合并；
build 新库是空的，与任何库对不上正是因为看的不是 build 端页面。

## 修复

- **build.sh `start_backend`**：注入 `PORT="$BACKEND_PORT"`（3002）——
  与 `DB_DATABASE`/`REDIS_DB`/`CORS_ALLOWED_ORIGINS` 同一进程级 env 注入块，
  优先级高于 `backend/.env`。
- **dev.sh `start_backend`**：显式注入 `PORT="$BACKEND_PORT"`（3001），
  防止 .env 端口被改后 dev 错绑。

## 验证

1. `./dev.sh restart && ./build.sh restart` 后：
   `lsof -nP -iTCP:3001 -iTCP:3002 -iTCP:5175 -iTCP:5176 -sTCP:LISTEN`
   四个端口应各有且仅有一个监听进程。
2. 浏览器访问 http://localhost:5176（build 端）：任务历史为 0 条（或仅新产生的），
   API 无 ECONNREFUSED（frontend.log 不再刷 proxy error）。
3. http://localhost:5175（dev 端）：旧 localStorage 任务记录仍显示属预期，
   可用面板底部「清空」清零。
4. 顺序无关：两端端口错开后，先启动哪个都不会再互抢。

## 注意

- macOS 同端口双绑**不报 EADDRINUSE**，排障时不能只看进程「活着」，
  必须 `lsof` 确认监听 PID 与 pid 文件一致。
- 以后新增环境脚本，后端启动必须同步注入 `PORT`，不能只改脚本里的端口变量。
