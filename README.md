# shotlibUI（剧本 → 分集 → 分镜 → AI 视频/音乐）

shotlibUI 是一个独立的开源 AI 创作工具：从剧本到成片的完整链路，无登录、本地即用，模型与成本透明可算。

- 🌐 **项目预览地址**：https://ui-web.shotlib.com/
- 🎬 **一键成片案例**：

  <video src="https://local-build-shotlibui.shotlib.com/uploads/ai-assets/1/drama/d3e06c3b-7dc6-4f44-846d-cc108a440a8c/video/compose_2543806c-5814-4c04-9655-70656b4e614e.mp4" controls width="480"></video>

  <video src="https://local-dev.shotlib.com/uploads/ai-assets/1/drama/cefca550-367b-4776-9184-91992cfa2040/video/compose_1794220371131.mp4" controls width="480"></video>

- ✅ **三种创作模式**：付费短剧 `drama`、电影叙事 `cinema`（模式 id `story`）、氛围影像 `atmosphere`（模式 id `mood`），提示词与题材库完全隔离
- ✅ **创意短视频**：口播/种草/剧情短片/Vlog/测评/教程，5 步工作流复用短剧链路
- ✅ **AI 视频提示词优化（IR）**：`official` / `skill` / `openh3`（含 `direct`）三后端，缓存复用、并发闸门、详情弹窗、导出导入携带 IR
- ✅ **音乐配乐**：ACE-Step / Suno / MiniMax Music 3，提示词按模型族分流，产物入项目音频库
- ✅ **多厂商模型**：DeepSeek / Moonshot / MiniMax / 火山引擎 / 阿里百炼 / Nano Banana / APIyi / oMLX / selfhosted / h3c 等，模型清单由各厂商 `model.json` 驱动
- ✅ **异步任务体系**：Bull 队列 + 并发守卫 + 防重事实源 + 刷新/关浏览器后可恢复；产物落库可找回
- ✅ **画风体系**：52 个画风 + 312 份素材 md（avatar/views/portrait/scene/prop/video），分解写入、三层可编辑、AI 改写保留画风锚点
- ✅ **pilot 自动做剧**：creator 内嵌 `/pilot/:projectId`，配套 `pilot-auto-run` skill（新建/续作、多 agent 编排、近乎零人工干预）
- ✅ **手机端创作**：工作流页二维码 → 手机扫码直入 pilot 向导；skill 由 agent 托管，进度在手机端同步可见
- ✅ **两套本地环境**：dev / build 各自独立端口、数据库、Redis 库与目录，可同时运行

> 未接入支付/订阅；积分仅作本地扣减口径，无真实计费。

## 栈鱼与 shotlibUI 的来历

**栈鱼**是一位深耕互联网 **24 年**的程序员、创业者。他自喻是一只做全栈开发的鱼——「栈」是技术栈，「鱼」是自己——于是有了这个名字。从前端到后端、从架构到部署，全栈曾是他的立身之本；随着 AI 时代的到来，全栈开发也许会成为历史，心底难免留有一丝遗憾。

shotlibUI 便是这份执念的延续：把「从剧本到成片」的全链路——剧本、分集、分镜、图片、视频、音乐、合并——尽可能完整地交给一个人（或一个 agent）掌控。它不是某个大厂的封闭产品，而是一个独立演进的开源版本：**无登录、本地即用、模型与成本透明可算**。

> 名字里的那点遗憾，最终变成了一句玩笑式的坚持：鱼还是那条全栈的鱼，只是如今栈里多了 AI。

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

## pilot 与 skill 使用指南

### pilot：网页端 14 步向导

- **入口**：`/pilot`（无项目时先列项目）或 `/pilot/:projectId`（按 id 载入指定项目）。后端无登录，固定本地用户 uid=1，全部项目即本机数据。
- **流程**：建项目 → 五项候选选择 → 创作模式/剧本类型/风格 → 剧本生成 → 剧本审阅 ∥ 观众审阅 → 汇总重写 → 角色头像 → 多视图/形象照 → 场景图 → 道具图 → 关系网/故事背景 → 片段分解 → 逐片段视频 → 合并预览（连看 + 整集合成）。
- **任务与恢复**：所有进度落库到项目/分集与任务面板；刷新或关浏览器后重开 `/pilot/:projectId` 可继续，不必重跑已完成任务。
- **手机入口**：工作流页头部的 pilot 二维码按钮扫码后直接在手机打开 `/pilot/:projectId`（本地开发会自动换成局域网 IP），二维码不再携带登录票据；手机上可继续向导、查看任务进度与成片。

### skill：agent 自动做剧

- **安装与事实源**：`.claude/skills/pilot-auto-run/SKILL.md` 是指针文件（供 Claude Code 自动发现），唯一执行手册是 `docs/skills/pilot-auto-run/SKILL.md`；配套 `references/`（启动、环境、剧本、图片、视频、数据契约、续作、已知坑）与 `agents/`（8 个角色契约）。
- **触发**：在具备多 agent 能力的 AI 工具中说「按 pilot 流程自动做一部剧 / 给这个话题跑完全流程 / 无人值守做短剧 / 做一部电影 / 做氛围影像」走**新建模式**；说「打开项目继续创作 / 接着做 / 把上次那部做完 / 列一下有哪些项目 / 做下一集」走**续作模式**。
- **新建模式**：服务地址自发现（`{ORIGIN}/.well-known/shotlib-agent.json`）→ 确认三个默认模型并全程锁定 → 五项候选由 agent 出近似菜单、用户逐项报编号 → 之后全自动跑完 14 步。
- **续作模式**：翻页列出全部项目 → 选项目与分集 → 询问下一步做什么；用户说「全部托管」则跳过该次询问，零询问跑完剩余步骤。
- **编排边界**：subagent 只负责生成并返回结构化摘要，不落库、不配置鉴权（鉴权头恒为 `Bearer pilot-local`），单对象失败重试 ≤ 2 次；落库一律由主 agent 串行完成，视频片段 agent 并发 2~3。
- **人工确认点**：仅「五项类型候选选择」与「头像候选采用」两处（续作模式另有一步「下一步做什么」，可托管跳过）。
- **手机协同**：skill 运行在 agent 工具里而非手机浏览器；它写入的进度同步到 `/pilot/:projectId` 与任务面板，因此用手机扫码进入 pilot 即可实时查看 agent 的创作进展与结果。

> 详细口径按阶段读取：`references/script.md`（步骤 0~4.7）、`image-agents.md`（步骤 6~11.5）、`video-agents.md`（步骤 12~13）、`data-contract.md`（每次写库）、`resume.md`（断点续跑）、`pitfalls.md`（交付前二次核查）。

## ComfyUI 中的 MiniMax H3

MiniMax H3 是 MiniMax 开源的「图 + 视频 + 音频」一体化生成模型族，ComfyUI 原生提供对应节点。本项目的自建 ComfyUI 链路（由 `COMFYUI_BASE_URL` 指定服务器）围绕它做了完整对接，模型清单集中在 `backend/src/apps/portal/creator/shared/providers/comfyui/model.json`，工作流文件集中在同目录的 `workflows/`，严格照抄厂商官方 JSON，只替换提示词/种子/时长/文件名前缀等必须改动的字段。

### 三条分支

| 分支 | 变体 id | 能力 |
|------|---------|------|
| **H3 Image**（图片分支，33.1B DiT 开源权重） | `minimax-h3-image-t2i` / `minimax-h3-image-edit` | 文生图与以图编辑共用一个 checkpoint；6 步蒸馏、无 CFG（不传负向提示词，要避开的东西写进正向提示词）；画布按项目画幅派生并锁 **4MP**（官方可用 4~20MP，低于 4MP 效果差，故不提供 1k 档） |
| **H3 Video**（视频分支） | `minimax-h3-t2v` / `minimax-h3-fl2v` / `minimax-h3-r2v` | 文生视频、首尾帧、参考生视频（最多 9 张参考图 / 3 段参考视频 / 3 段参考音频）；时长 4~15 秒，480p / 720p / 1080p，支持 Context IR 提示词优化 |
| **Pika H3 Flex**（社区后训练 LoRA） | `pika-h3-flex-r2v` / `pika-h3-flex-fl2v` 及加速/4K 变体 | 在 H3 底模上蒸馏到 6 步，一次采样同时出画面 + 立体声；1344×768 / 5 秒实测约 120~130 秒，比 H3 标准版（20 步）快一个量级 |

### 实战效果与 IR 优化口径

- **文戏**：对白、情绪、人物走位一类场面，自建 MiniMax H3 的效果**完全可以媲美 Seedance 2.0 等商业模型**。
- **武戏**：武打/动作场面明显拉胯——动作「不听指令」，实际生成与提示词要求对不上；目前不建议用 H3 承担重点武戏。
- **IR 优化**：作者实测走的是 **`skill` 后端 + DeepSeek V4 Flash**（`MINIMAXH3_IR_BACKEND=skill`、`MINIMAXH3_IR_SKILL_MODEL=deepseek-v4-flash`），文戏效果确实好很多。
- **官方接口未测**：`official` 后端没有做过对照测试，不要据此推断官方接口的效果；上述结论仅针对自建 ComfyUI + skill IR 这条链路。

### 加速变体

- `minimax-h3-r2v-accel`：ComfyUI ≥ 0.43 内置 BlockSparseAttention（sol-attn）+ comfy-kitchen INT8 attention，步数/分辨率/参考图数量与标准版完全一致，只换注意力实现。
- `minimax-h3-r2v-turbo` / `minimax-h3-r2v-optimized`：LightX2V 蒸馏 LoRA，4 步（约 3~5 倍）与 8 步 v1.1（约 5~8 倍，质量明显好于 4 步）。
- `minimax-h3-r2v-turbo-fast`：1 步 + 240p，秒级出片，仅用于队列/衍生衔接联调，不保证画质。
- `*-sage` 变体：**标注型**，工作流与标准版逐字节相同，加速来自 ComfyUI 进程级开关 `--use-sage-attention`（平台无法代开/代关；`sage-toggle.sh on` 会重启 ComfyUI）。已在 RTX 4090 上实测通过，余弦相似度 0.99991。⚠️ 画质风险：H3 的 attention 在 sage 的 int8/FP8 内核下 token 数过大时会出现后半段糊成褐色块、远景脸糊（社区实测量级约 9 万 token），遇到该症状先关 sage 对照验证。
- `minimax-h3-r2v-hd`：H3 原生画布（短边 768）+ 40 步采样，专治 21:9 远景人脸模糊，代价是 21:9/720p/10s 约 95 分钟、15s 约 140 分钟。

### 4K 两段式与画质路线

H3 生成权重与 RelayVSR 超分权重不能同驻显存，因此 **4K 档一律两段提交**：先用 4MP（图片）或对应档位画布（视频）生成低清图/视频 → `POST /free` 卸载生成权重 → 共享的 `comfyui-image-upscale-4k` / `pika-h3-flex-r2v-4k` 工作流（RelayVSR 2x + Lanczos 归一到长边 4096 / 4K 交付宽度）。直出 4096 会外推出训练分布，远景人脸必糊。

视频 4K 另有一条**保真路线** `pika-h3-flex-r2v-4k-rt`：用 NVIDIA 官方 RTX VSR 节点只缩放不编造细节（实测忠实度 0.98、细节保留 1.05），远景小脸不糊不闪，显存占用也更低；代价是画面偏软。社区包 RelayVSR 路线锐度更高，但约 23% 细节是模型「编」出来的、每帧不同。

### 部署与实测口径

- 服务器最低 ComfyUI 0.43，**H3 Image 需 ≥ 0.45.0**（上游 `ede4e5fe` 才原生支持）；部署实测环境为 ComfyUI 0.45.2 / RTX 4090 48GB。
- H3 Image 权重：扩散模型 w4a8 12.55 GB + VAE 1.17 GB + 扩写模型 7.34 GB；本项目变体**不接提示词扩写**（项目侧提示词已足够详细，同时省掉 7.34 GB 加载开销）。
- 采样契约：6 步 / cfg 1 / euler / simple，模型自带 PDD sigma 网格，步数乱改会掉出蒸馏网格。
- 许可：MiniMax-H3 Community License，授权区域**不含美国、欧盟、英国、韩国**。
- 实测耗时（4090 48GB）：H3 Image 4MP 冷启动约 15 分钟（大头是首次加载 12.55 GB 权重），常驻后 8~10 分钟/张；Pika H3 Flex 1344×768/5 秒约 120~130 秒。

## 成本估算（自建 ComfyUI + 租赁显卡）

> 本节是**运营口径测算**，不是产品计费。仓库本身无支付/订阅，积分仅作本地扣减。所有数字按下列公开假设折算，实际以租赁账单与服务器实测为准。

### 计费口径

| 项 | 口径 |
|----|------|
| 显卡租赁 | **RTX 4090（48G 显存）2.5 元/小时** = 0.0417 元/分钟 = **0.000694 元/秒** |
| 视频生成 | Pika H3 Flex **Sage 加速版**实测：**480p / 15 秒约 3 分钟**，**720p / 15 秒约 15 分钟** |
| 生图模型 | 已改用 **Qwen-Image-2.1（开源）** 与 **MiniMax H3 Image（开源）**，无 API 调用费，只摊显卡机时 |
| 剧本模型 | **DeepSeek V4 Pro**：`price = 0.55 分/千 token`（≈ 5.5 元/百万 token，`backend/.../providers/deepseek/model.json`） |

### 视频每秒生成成本

| 档位 | 15 秒耗时 | 单条成本 | 折合每秒 | 折合每分钟成片 |
|------|-----------|----------|----------|----------------|
| 480p（审片档） | ~3 分钟 | 3 × 2.5/60 = **0.125 元** | **0.0083 元/秒**（约 0.83 分） | 0.5 元 |
| 720p（交付档） | ~15 分钟 | 15 × 2.5/60 = **0.625 元** | **0.0417 元/秒**（约 4.17 分） | 2.5 元 |

> 1080p / 4K 档按各变体 description 的耗时另行折算；`concurrent_limit = 1`，一张卡一次只能跑一个视频任务，耗时即墙钟时间。

### 生图成本（开源模型，仅显卡机时）

| 模型 / 变体 | 单张耗时（实测） | 单张成本 |
|-------------|------------------|----------|
| Qwen-Image-2.1 文生图 | 1~2 分钟/张 | **0.042~0.083 元** |
| Qwen-Image-2.1 M4Max 优化版 | ~4 分钟/张（本机 M4 Max 口径） | ~0.167 元 |
| Qwen-Image-2.1 4K 两段式 | 生成 + RelayVSR 超分 | 按两段实测机时相加 |
| MiniMax H3 Image 4MP | 冷启动 ~15 分钟（一次性）；常驻后 8~10 分钟/张 | 冷启动 **0.625 元**；常驻 **0.33~0.42 元/张** |
| MiniMax H3 Image 以图编辑 4MP | 冷启动 ~14 分钟，常驻后同上 | ~0.58 元 / 0.33~0.42 元 |
| 4K 档（H3 / Qwen 两段式） | 预算 ~12 分钟/张 | ~0.5 元/张 |

### 剧本成本（DeepSeek V4 Pro）

- 单次剧本生成（含 system prompt 与推理）按 1.5 万~3 万 token 估：**0.08~0.17 元/次**。
- 一集全流程（剧本 → 分集 → 分镜分解 → IR 优化 → AI 改写 → 审阅重写，约 8~12 次调用）按 10 万~20 万 token 估：**0.55~1.1 元/集**。

### 整部 10 分钟剧总成本

假设：10 分钟 = 600 秒，切为 **40 个 15 秒片段**；配套图片 **40 张**（角色头像/多视图/形象照、场景、道具、首尾帧）；剧本走完整 agent 链；一次成功、不含重试。

| 成本项 | 480p 审片档 | 720p 交付档 |
|--------|-------------|-------------|
| 视频（40 × 15 秒） | 5.00 元（机时 2 小时） | 25.00 元（机时 10 小时） |
| 图片 40 张（Qwen-Image-2.1） | 1.7~3.3 元（机时 1~1.3 小时） | 1.7~3.3 元 |
| 图片 40 张（MiniMax H3 Image，常驻） | 13.3~16.7 元（机时 5.3~6.7 小时） | 13.3~16.7 元 |
| 剧本（DeepSeek V4 Pro 全流程） | 0.55~1.1 元 | 0.55~1.1 元 |
| **合计（Qwen 生图）** | **约 7.3~9.4 元** | **约 27.3~29.4 元** |
| **合计（H3 Image 生图）** | **约 18.9~22.8 元** | **约 38.9~42.8 元** |

> 失败重出按 ×1.2~1.5 预留预算；多卡并行可线性缩短墙钟时间，但成本不变。若用 5 秒片段（120 个），视频成本翻倍；若用 4K 档，按上表 4K 单价另算。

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

## License

[Apache-2.0](LICENSE)
