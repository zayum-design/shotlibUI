# shotlib 开源版（剧本 → 分集 → 分镜 → AI 视频/音乐）

从 [shotlib](https://shotlib.com) 商业版派生的开源版本。**2026-10-18 起已与商业版彻底分离、独立演进**，不再做 `oss-sync` 同步。

- ✅ **无登录：固定本地用户（OSS_LOCAL_MEMBER_ID，默认 1），打开即用**
- ✅ **三种创作模式**：付费短剧 `drama`、电影叙事 `cinema`（模式 id `story`）、氛围影像 `atmosphere`（模式 id `mood`），提示词与题材库完全隔离
- ✅ **创意短视频**：口播/种草/剧情短片/Vlog/测评/教程，5 步工作流复用短剧链路
- ✅ **AI 视频提示词优化（IR）**：`official` / `skill` / `openh3`（含 `direct`）三后端，缓存复用、并发闸门、详情弹窗、导出导入携带 IR
- ✅ **音乐配乐**：ACE-Step / Suno / MiniMax Music 3，提示词按模型族分流，产物入项目音频库
- ✅ **多厂商模型**：DeepSeek / Moonshot / MiniMax / 火山引擎 / 阿里百炼 / Nano Banana / APIyi / oMLX / selfhosted / h3c 等，模型清单由各厂商 `model.json` 驱动
- ✅ **异步任务体系**：Bull 队列 + 并发守卫 + 防重事实源 + 刷新/关浏览器后可恢复；产物落库可找回
- ✅ **画风体系**：52 个画风 + 312 份素材 md（avatar/views/portrait/scene/prop/video），分解写入、三层可编辑、AI 改写保留画风锚点
- ✅ **pilot 自动做剧**：creator 内嵌 `/pilot/:projectId`，配套 `pilot-auto-run` skill（新建/续作、多 agent 编排、近乎零人工干预）
- ✅ **两套本地环境**：dev / build 各自独立端口、数据库、Redis 库与目录，可同时运行

> 未接入支付/订阅；积分仅作本地扣减口径，无真实计费。

## 功能

| 模块 | 说明 |
|------|------|
| 剧本工作流 | 粘贴剧本 → AI 解析分集/场景 → 角色头像/多视图/形象照 → 分镜提示词 → 批量或逐镜头生成图片/视频；Step3 分解、Step4 片段、版本保存与恢复 |
| 三种创作模式 | 付费短剧／电影叙事／氛围影像，各有独立系统提示词、题材库与发展方向；互不串味 |
| 创意短视频 | 顶层「创意」入口，6 种视频类型 + 5 档时长 + 4 平台预设 |
| 音乐配乐 | 工作流页头入口，9 类配乐提示词、深度思考流式生成、批量生成、播放器/下载、历史任务恢复 |
| 资产与画风 | 项目资产库、主体清单（角色行式/场景道具卡片）、参考图、4K 档位、画风预设与素材 md、角色图片生成历史与复用 |
| IR 提示词优化 | 三后端可切、逐字质量门、台词锁定、参考音频、首帧进 IR 开关、IR 详情弹窗与批量预热 |
| 任务与导出 | 悬浮任务面板、远程任务 ID、失败重试、一键清历史、导出 zip（异步三段式 + 合并成片 `merged/`）、导入转存 |
| 固定本地用户 | 无登录固定身份，数据按固定 member_id 隔离 |
| pilot 自动做剧 | `/pilot/:projectId`：选项→剧本→审阅重写→头像确认→资产→片段→视频→合并预览；`docs/skills/pilot-auto-run/SKILL.md` 为唯一手册 |
| ComfyUI / 自建模型 | 文生图、图生图、r2v/fl2v、首尾帧、参考生视频、4K 超分与 SageAttention 加速变体；本地 h3c / oMLX / selfhosted |

## 快速开始（Docker Compose）

前置要求：Docker 20.10+。

```bash
git clone https://github.com/zayum-design/shotlibUI.git
cd shotlibUI
cp backend/.env.example .env      # 按需填写 AI 供应商 Key
docker compose up -d --build
```

打开 http://localhost:8080 即可使用；无需登录，数据挂在固定本地用户（`OSS_LOCAL_MEMBER_ID`，默认 1）名下。

服务构成：

| 服务 | 说明 |
|------|------|
| `db` | PostgreSQL 16，数据卷 `db-data` 持久化；后端默认自动建表（`DB_SYNCHRONIZE=true`） |
| `backend` | NestJS 后端（:3000） |
| `creator` | 前端 nginx（:8080），静态资源 + `/api`、`/uploads` 反代 |

停止/清理：`docker compose down`；连数据卷一起清理：`docker compose down -v`。

> 注意：`docker-compose.yml` 的 environment 仍是较早的口径，未透传 `COMFYUI_BASE_URL`、IR 等变量。需要完整能力请用下面的本地脚本，或在 compose 中自行补全。

## 本地开发（两套隔离环境）

一键脚本（自动装依赖、建库、拉起前后端；端口被占时强杀重启）：

```bash
./dev.sh            # 开发：后端 :3001 前端 :5175
./dev.sh stop       # 停止；还支持 restart / status / logs / reset-db
```

```bash
./build.sh          # 生产构建验证：后端 :3002 前端 :5176（先编译，再 vite preview）
./build.sh run      # 跳过构建直接用已有 dist
./build.sh status / logs / stop / restart
```

| 环境 | 后端/前端 | 数据库 | Redis 库 | 运行目录 |
|------|-----------|--------|----------|----------|
| dev | 3001 / 5175 | `shotlib_local_dev` | db1 | `.dev/` |
| build | 3002 / 5176 | `shotlib_local_build` | db2 | `.build/` |

两端完全隔离、可同时运行；`build.sh` 需改代码后重新 `restart`（不会热重编）。脚本会做 PostgreSQL 集群指纹自检，避免双实例抢 5432（`SKIP_PG_CLUSTER_CHECK=1` 可跳过）。

手动方式：

```bash
cd backend && npm install && npm run start:dev
cd app/creator && npm install && VITE_API_PROXY_TARGET=http://localhost:3001 npm run dev
```

## 配置

配置模板见 `backend/.env.example`；dev 用 `backend/.env.development`。dev 下 `.env.development` 优先于 `.env`，启动脚本进程级注入的 `PORT`/`DB_DATABASE`/`REDIS_DB` 优先级最高。

| 分组 | 关键变量 |
|------|----------|
| 系统/数据库 | `NODE_ENV`、`PORT`、`LOG_DIR`、`CORS_ALLOWED_ORIGINS`、`DB_*`、`DB_SYNCHRONIZE` |
| 队列 | `REDIS_ENABLED`（false=同步调用）、`REDIS_HOST/PORT/PASSWORD/DB`；Bull 异步队列为图片/视频/IR/音乐主链路，本机只能有一个 worker 进程组 |
| 固定本地用户 | `OSS_LOCAL_MEMBER_ID`（默认 1，无登录固定身份）；JWT/管理员账号等不再需要 |
| 上传/资产 | `UPLOAD_MODE`、`UPLOAD_BASE_URL`、`OSS_*`、`OSS_CUSTOM_DOMAIN`、`OSS_TRANSFER_SOURCE_ORIGINS` |
| 创作开关 | `CREATOR_SCENE_IMAGE_ASPECT_RATIO`（留空=跟随项目）、`CHARACTER_SHEET_REF`、`SKILL_EDIT_LOCK_TTL_HOURS` |
| ComfyUI | `COMFYUI_BASE_URL`（可带 `?api_key=`）、`CREATOR_EXTRA_MODEL_CONFIG_DIRS`、`COMFYUI_IMAGE_POLL_TIMEOUT_MIN`、`COMFYUI_H3_HD_STEPS` 等 |
| IR | `MINIMAXH3_IR_BACKEND=official\|skill\|openh3`、`MINIMAXH3_IR_CONCURRENCY`（默认 5）、`MINIMAXH3_IR_SKILL_MODEL`、`MINIMAXH3_IR_OPENH3_URL/MODE/EFFORT`、进阶重试/内联预算参数 |
| AI Key | `DEEPSEEK_API_KEY`、`MOONSHOT_API_KEY`、`MINIMAX_API_KEY`、`VOLCENGINE_API_KEY`/`VOLCENGINE_AK/SK`、`ALIYUN_DASHSCOPE_API_KEY`、`NANO_BANANA_API_KEY`、`APIYI_API_KEY`、`SUNO_API_KEY`、`OMLX_BASE_URL/API_KEY`、`SELFHOSTED_BASE_URL/API_KEY`、`H3C_BINARY_PATH/MODEL_DIR` |

模型清单（供应商、模型 ID、计费描述、能力位）由 `backend/src/apps/portal/creator/shared/providers/<vendor>/model.json` 单一配置源驱动，新增供应商只需加目录 + 配置。所有配置（厂商 Key、OSS、ComfyUI、IR 连接参数）统一从 `process.env` 读取。

生效方式：模型配置实时读；提示词模板带文件指纹自动重读；新增 `.md` 资产与后端 `.ts` 变动需重新构建/重启。前端新增请求字段须先在后端 DTO 声明（全局 `forbidNonWhitelisted: true`）。

## 生成链路与目录结构

主路径：
`workflowStore.episode.video.ts → episodeApi.ts → episodes.controller.ts → episodes.service.ts → video-processing.service.ts → model-sdk.service.ts → model-router.service.ts → providers/comfyui/comfyui-video.adapter.ts`

```
backend/
  src/apps/portal/creator/
    modules/{creative,drama,mobile,workspace}/      业务模块
    shared/{ai,model-registry,processing,providers,storage,task-history,upload,video-compose,...}/
    shared/providers/<vendor>/model.json + adapter + workflows/   厂商隔离
  src/assets/prompts/{drama,cinema,atmosphere,creative,music}/    三模式 + 创意 + 音乐提示词
  src/assets/presets/{drama,cinema,atmosphere}/                   题材库与发展方向
app/creator/src/
  modules/create/{drama,creative,entry,generate}/
    drama/workflow/          短剧工作流与 store（含 pilot）
    drama/skill/             创作类 skill 权威副本
  shared/                    共享组件/状态/API/工具
docs/skills/pilot-auto-run/  pilot 唯一手册与 agent 定义
docker-compose.yml           编排入口
dev.sh / build.sh
```

## 与商业版的关系

本仓库自 2026-10-18 起与商业版彻底分离：不再同步、不再有白名单/接缝约束，**所有改动直接在本仓库完成**。无登录固定本地用户、三种创作模式、音乐、4K、画风架构等均为开源版独立演进的结果。

## License

[Apache-2.0](LICENSE)
