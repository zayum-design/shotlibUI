# 2026-10-24 新增稳定版环境 build-stable.sh — 与 dev/build 全项隔离

## 背景与动机

此前本机只有两个环境:`dev.sh`(开发,3001/5175)与 `build.sh`(生产构建验证,3002/5176)。
`build.sh` 既承担"验证生产构建产物"的职责,又被当作相对稳定的环境使用——
每次 `./build.sh restart` 重编都会**覆盖 `backend/dist` 与 `app/creator/dist`**,
而 dev 的 `nest start --watch` 也在实时重编同一个 `dist` 目录
(见 `updates/` 中 dev/build 共享 dist 互踩的排障记录),运行中的实例随时可能被
另一端的重编影响。缺少一个"长期不动、不被折腾"的环境。

为此新增第三个环境 **`build-stable.sh`(稳定版,3003/5177)**,与 `build.sh` 逐项隔离,
`build.sh` 的重启/重编/换库/清队列对稳定版零影响,适合作为长期演示/验收环境。

## 三环境隔离总表

| 项 | dev.sh | build.sh | build-stable.sh(新) |
|---|---|---|---|
| 运行目录(pid/日志) | `.dev/` | `.build/` | `.stable/` |
| 后端产物 | (ts-node,无 dist) | `backend/dist/` | **`backend/dist-stable/`** |
| 前端产物 | (vite dev,无 dist) | `app/creator/dist/` | **`app/creator/dist-stable/`** |
| 配置文件 | `backend/.env.development` | `backend/.env` | **`backend/.env.stable`** |
| 数据库 | `shotlib_local_dev` | `shotlib_local_build` | **`shotlib_local_stable`** |
| 业务日志 | `logs/dev/` | `logs/build/` | **`logs/stable/`** |
| Redis 逻辑库 | db=1 | db=2 | **db=3** |
| 后端端口 | 3001 | 3002 | **3003** |
| 前端端口 | 5175 | 5176 | **5177** |

稳定版初始数据 2026-10-24 由 `shotlib_local_dev` 全量复制
(`pg_dump | psql`,dev 后端在线也可复制,走快照不锁库;逐表 count 精确核对 20 张表一致,
自增序列 `last_value` 一并带过去);配置文件由 `backend/.env.development` 复制并改写
环境指向键,AI Key/厂商地址与 dev 一致。

## 新增/改动文件

- **`build-stable.sh`**(新):命令与 build.sh 对齐
  `start | run | stop | restart | sync-db | status | logs`。
  `sync-db` 为新增能力:停 stable 两端 → 删 stable 库 → 重建 → 从 dev 库
  覆盖重同步(`SYNC_SOURCE_DB=xxx` 可换来源)→ 用现有 dist-stable 重启。
- **`backend/nest-cli.stable.json`**(新):nest-cli 配置副本,assets 目标改为 `dist-stable/src`。
- **`backend/tsconfig.build.stable.json`**(新):extends `tsconfig.build.json`,
  `outDir` 改写为 `./dist-stable`。
- **`backend/load-stable-env.js`**(新):env 预加载器,启动命令为
  `node -r ./load-stable-env.js dist-stable/src/main.js`,见下文坑 2。
- **`backend/.env.stable`**(新,git 忽略):首次执行脚本时由 `.env.development` 复制
  并 sed 改写 5 个环境指向键生成;已存在则不动(用户手改优先)。
- **`build.sh` / `dev.sh` / `build-stable.sh`**(改):三端前端启动命令统一加
  `--strictPort`,端口被占时报错退出而非静默顺延,见坑 3。
- **`.gitignore`**(改):增加 `/.stable/`、`dist-stable/`(`.env.stable` 已被既有
  `.env.*` 规则覆盖)。

## 三个关键坑(二次核查记录,复用价值高)

### 坑 1:只给 nest build 换 `-c` 不换 `-p`,产物仍写进 dist/

`nest build -c nest-cli.stable.json` 只让 **assets 拷贝**改道 `dist-stable`,
tsc 编译输出仍按 `tsconfig.json` 的 `outDir: ./dist` 走——与 build.sh 互踩。
必须同时 `-p tsconfig.build.stable.json`。已实测:构建后 `dist/` 原样、
`dist-stable/` 产物 + `model.json`/`workflows`/`voices.json` 等 assets 齐全。

### 坑 2:.env.stable 不能用 `bash source` 注入,且 override 语义会盖掉脚本注入值

两个叠加问题:

1. **不能 `source`**:现有 env 文件大量行内注释
   (`PORT=3001  # dev 后端端口`),bash source 会把注释文本吃进值里。
2. **override 方向**:loader 用 `dotenv.config({ override: true })` 预载
   `.env.stable`,即**文件值盖过进程注入值**。`.env.development` 里写死的
   `NODE_ENV=development / PORT=3001 / DB_DATABASE=shotlib_local_dev / LOG_DIR=logs/dev`
   若不改写,stable 后端会错绑 3001、连 dev 的库、写 dev 的日志——脚本里
   显式注入的值全部失效。所以首次生成 `.env.stable` 时必须 sed 改写这 4 个键
   并补 `REDIS_DB=3`。

后端零改动的原理:`@nestjs/config` 按 NODE_ENV 选择 env 文件,生产分支写死读 `.env`,
无法在不改后端代码的前提下换文件;`load-stable-env.js` 利用 dotenv
"不覆盖已存在的进程环境变量"的默认语义反向操作——先把 `.env.stable` 以
override 灌进 process.env,nest 随后读 `.env` 时同名 key 全部落空,
仅 `.env.stable` 缺失的 key 兜底取 `.env`。

验证方式:`node -r ./load-stable-env.js -e "console.log(process.env.DB_DATABASE)"`
实测注入 32 个 key,五个环境指向键全部正确,行内注释被 dotenv 正确剥离。

### 坑 3:端口"硬编码"≠端口"固定",vite 默认静默顺延

`FRONTEND_PORT=517x` 变量本就硬编码,但 vite/preview 默认 `strictPort=false`:
**端口被占时静默 +1 顺延**。dev 的 5175 被占会顺到 5176 撞 build,build 的 5176
被占会顺到 5177 撞 stable,表现为"页面能打开但连的不是预期环境",极难排查。
修复:三端启动命令统一加 `--strictPort`,被占即报错退出;配合各脚本既有的
`force_free_port` 启动前强杀占用者,构成双保险。

## 使用方法

```bash
./build-stable.sh            # 首次:建库(已预置 dev 数据)+ 构建 dist-stable + 启动
./build-stable.sh run        # 跳过构建直接启动(须构建过一次)
./build-stable.sh sync-db    # 从 dev 库覆盖重同步 stable 库(稳定端改动会丢)
./build-stable.sh logs       # 跟踪日志(Ctrl+C 退出)
./build-stable.sh stop
```

排障入口:运行日志 `.stable/{backend,frontend}.log`,业务日志 `logs/stable/`,
数据库 `psql -h localhost -d shotlib_local_stable`,队列 `redis-cli -n 3 keys '*creator-ai-generation*'`。
