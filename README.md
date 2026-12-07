# shotlib 开源版（剧本 → 分集 → 分镜 → AI 视频/音乐）

从 [shotlib](https://shotlib.com) 商业版派生的开源版本。**2026-10-18 起已与商业版彻底分离、独立演进**，不再做 `oss-sync` 同步。

- ✅ **会员登录与数据隔离**：全站强制登录，项目按会员隔离；超管可添加/禁用/删除会员；支持 agent 链接授权登录（不接触密码）
- ✅ **三种创作模式**：付费短剧 `drama`、电影叙事 `cinema`（模式 id `story`）、氛围影像 `atmosphere`（模式 id `mood`），提示词与题材库完全隔离
- ✅ **创意短视频**：口播/种草/剧情短片/Vlog/测评/教程，5 步工作流复用短剧链路
- ✅ **AI 视频提示词优化（IR）**：`official` / `skill` / `openh3`（含 `direct`）三后端，缓存复用、并发闸门、详情弹窗、导出导入携带 IR
- ✅ **音乐配乐**：ACE-Step / Suno / MiniMax Music 3，提示词按模型族分流，产物入项目音频库
- ✅ **多厂商模型**：DeepSeek / Moonshot / MiniMax / 火山引擎 / 阿里百炼 / Nano Banana / APIyi / oMLX / selfhosted / h3c 等，模型清单由各厂商 `model.json` 驱动
- ✅ **异步任务体系**：Bull 队列 + 并发守卫 + 防重事实源 + 刷新/关浏览器后可恢复；产物落库可找回
- ✅ **画风体系**：52 个画风 + 312 份素材 md（avatar/views/portrait/scene/prop/video），分解写入、三层可编辑、AI 改写保留画风锚点
- ✅ **pilot 自动做剧**：creator 内嵌 `/pilot/:projectId`，配套 `pilot-auto-run` skill（新建/续作、多 agent 编排、近乎零人工干预）
- ✅ **三套本地环境**：dev / build / stable 各自独立端口、数据库、Redis 库与目录，可同时运行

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
| 会员与 SaaS | 登录/登出/改密、成员管理、`SAAS_MODE` 下会员自备 Key/OSS/ComfyUI/IR 配置、项目创作锁（423） |
| pilot 自动做剧 | `/pilot/:projectId`：选项→剧本→审阅重写→头像确认→资产→片段→视频→合并预览；`docs/skills/pilot-auto-run/SKILL.md` 为唯一手册 |
| ComfyUI / 自建模型 | 文生图、图生图、r2v/fl2v、首尾帧、参考生视频、4K 超分与 SageAttention 加速变体；本地 h3c / oMLX / selfhosted |

## 快速开始（Docker Compose）

前置要求：Docker 20.10+。

```bash
git clone https://github.com/<your-org>/shotlibUI.git
cd shotlibUI
cp backend/.env.example .env      # 按需填写 AI 供应商 Key
docker compose up -d --build
```

打开 http://localhost:8080，先登录。初始超管账号来自 `OSS_ADMIN_USERNAME` / `OSS_ADMIN_PASSWORD`（示例 `admin` / `***REMOVED***`；未配置时代码兜底 `admin` / `***REMOVED***`），首次登录后请在「我的 → 修改密码」改掉。账号由超管在 `/admin/members` 添加。

服务构成：

| 服务 | 说明 |
|------|------|
| `db` | PostgreSQL 16，数据卷 `db-data` 持久化；后端默认自动建表（`DB_SYNCHRONIZE=true`） |
| `backend` | NestJS 后端（:3000） |
| `creator` | 前端 nginx（:8080），静态资源 + `/api`、`/uploads` 反代 |

停止/清理：`docker compose down`；连数据卷一起清理：`docker compose down -v`。

> 注意：`docker-compose.yml` 的 environment 仍是较早的口径，未透传 `JWT_SECRET`、`COMFYUI_BASE_URL`、`SAAS_MODE`、IR 等新变量。需要完整能力请用下面的本地脚本或 `deploy.sh`，或在 compose 中自行补全。

## 本地开发（三套隔离环境）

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

```bash
./build-stable.sh   # 稳定演示环境：后端 :3003 前端 :5177
./build-stable.sh sync-db   # 从 dev 库覆盖重同步（SYNC_SOURCE_DB 可换源）
./build-stable.sh status / logs / stop / restart
```

| 环境 | 后端/前端 | 数据库 | Redis 库 | 运行目录 |
|------|-----------|--------|----------|----------|
| dev | 3001 / 5175 | `shotlib_local_dev` | db1 | `.dev/` |
| build | 3002 / 5176 | `shotlib_local_build` | db2 | `.build/` |
| stable | 3003 / 5177 | `shotlib_local_stable` | db3 | `.stable/`、`dist-stable/` |

三端完全隔离、可同时运行；`build.sh` 需改代码后重新 `restart`（不会热重编）。脚本会做 PostgreSQL 集群指纹自检，避免双实例抢 5432（`SKIP_PG_CLUSTER_CHECK=1` 可跳过）。

手动方式：

```bash
cd backend && npm install && npm run start:dev
cd app/creator && npm install && VITE_API_PROXY_TARGET=http://localhost:3001 npm run dev
```

生产部署：`./deploy.sh`（同域部署时前端 `VITE_API_BASE_URL` 必须留空，由 nginx 在前端域名下反代 `/api`，否则 cookie 跨子域读不到）。

## 配置

配置模板见 `backend/.env.example`；dev / stable 分别用 `backend/.env.development`、`backend/.env.stable`。dev 下 `.env.development` 优先于 `.env`，启动脚本进程级注入的 `PORT`/`DB_DATABASE`/`REDIS_DB` 优先级最高。

| 分组 | 关键变量 |
|------|----------|
| 系统/数据库 | `NODE_ENV`、`PORT`、`LOG_DIR`、`CORS_ALLOWED_ORIGINS`、`DB_*`、`DB_SYNCHRONIZE` |
| 队列 | `REDIS_ENABLED`（false=同步调用）、`REDIS_HOST/PORT/PASSWORD/DB`；Bull 异步队列为图片/视频/IR/音乐主链路，本机只能有一个 worker 进程组 |
| 会员/SaaS | `JWT_SECRET`、`JWT_EXPIRES_IN`、`OSS_ADMIN_USERNAME/PASSWORD`、`SAAS_MODE`、`SAAS_ALLOW_PRIVATE_URLS` |
| 上传/资产 | `UPLOAD_MODE`、`UPLOAD_BASE_URL`、`OSS_*`、`OSS_CUSTOM_DOMAIN`、`OSS_TRANSFER_SOURCE_ORIGINS` |
| 创作开关 | `CREATOR_SCENE_IMAGE_ASPECT_RATIO`（留空=跟随项目）、`CHARACTER_SHEET_REF`、`SKILL_EDIT_LOCK_TTL_HOURS` |
| ComfyUI | `COMFYUI_BASE_URL`（可带 `?api_key=`）、`CREATOR_EXTRA_MODEL_CONFIG_DIRS`、`COMFYUI_IMAGE_POLL_TIMEOUT_MIN`、`COMFYUI_H3_HD_STEPS` 等 |
| IR | `MINIMAXH3_IR_BACKEND=official\|skill\|openh3`、`MINIMAXH3_IR_CONCURRENCY`（默认 5）、`MINIMAXH3_IR_SKILL_MODEL`、`MINIMAXH3_IR_OPENH3_URL/MODE/EFFORT`、进阶重试/内联预算参数 |
| AI Key | `DEEPSEEK_API_KEY`、`MOONSHOT_API_KEY`、`MINIMAX_API_KEY`、`VOLCENGINE_API_KEY`/`VOLCENGINE_AK/SK`、`ALIYUN_DASHSCOPE_API_KEY`、`NANO_BANANA_API_KEY`、`APIYI_API_KEY`、`SUNO_API_KEY`、`OMLX_BASE_URL/API_KEY`、`SELFHOSTED_BASE_URL/API_KEY`、`H3C_BINARY_PATH/MODEL_DIR` |

模型清单（供应商、模型 ID、计费描述、能力位）由 `backend/src/apps/portal/creator/shared/providers/<vendor>/model.json` 单一配置源驱动，新增供应商只需加目录 + 配置。`SAAS_MODE` 开启后会员个人配置（厂商 Key、OSS 六键、ComfyUI、IR 连接参数）在右上角「设定」维护，一律经 `getMemberEnvValue()` 读取，不回退 env。

生效方式：模型配置实时读；提示词模板带文件指纹自动重读；新增 `.md` 资产与后端 `.ts` 变动需重新构建/重启（stable 尤甚）。前端新增请求字段须先在后端 DTO 声明（全局 `forbidNonWhitelisted: true`）。

## 生成链路与目录结构

主路径：
`workflowStore.episode.video.ts → episodeApi.ts → episodes.controller.ts → episodes.service.ts → video-processing.service.ts → model-sdk.service.ts → model-router.service.ts → providers/comfyui/comfyui-video.adapter.ts`

```
backend/
  src/apps/portal/creator/
    modules/{auth,creative,drama,mobile,workspace}/  业务模块
    shared/{ai,member-env,model-registry,processing,providers,storage,task-history,upload,video-compose,...}/
    shared/providers/<vendor>/model.json + adapter + workflows/   厂商隔离
  src/assets/prompts/{drama,cinema,atmosphere,creative,music}/    三模式 + 创意 + 音乐提示词
  src/assets/presets/{drama,cinema,atmosphere}/                   题材库与发展方向
app/creator/src/
  modules/admin/             会员管理
  modules/create/{drama,creative,entry,generate}/
    drama/workflow/          短剧工作流与 store（含 pilot）
    drama/skill/             创作类 skill 权威副本
  shared/                    共享组件/状态/API/工具
docs/skills/pilot-auto-run/  pilot 唯一手册与 agent 定义
docker-compose.yml           编排入口
dev.sh / build.sh / build-stable.sh / deploy.sh
```

## 与商业版的关系

本仓库自 2026-10-18 起与商业版彻底分离：不再同步、不再有白名单/接缝约束，**所有改动直接在本仓库完成**。会员体系、SaaS 自备配置、三种创作模式、音乐、4K、画风架构等均为开源版独立演进的结果。开发约定与铁律见 `CLAUDE.md` / `AGENTS.md`（会员配置经 `getMemberEnvValue`、厂商隔离、AI 附件转存后才入库、ComfyUI 工作流照抄官方 JSON、提示词族匹配、产物落库、前后端口径一致、请求字段同步声明 DTO）。

## 更新记录

`updates/` 目录按日期记录本仓库的修复与待执行计划（含根因、方案、验证清单）。以下为全部文件名：

```
2026-10-18-批量队列页面级确认-跨集写入根因-生成期禁自动保存-Ref2VA模型-防重复提交升级说明.md
2026-10-18-跨项目导入视频错串修复-批量队列取消-整页Loading-加速版模型.md
2026-10-18-开源版幻影批量提交排查-build.sh生产模式-oss-sync-protect机制.md
2026-10-18-片段视频错串修复计划.md
2026-10-18-片段视频错串根因修复.md
2026-10-18-comfyui-api_key基址拼接修复.md
2026-10-19-停止批量后永远排队卡死-轮询取消不终止-Bull重试复活-守卫并发超额.md
2026-10-19-多视图形象照参考图模型过滤-场景道具图锁16比9.md
2026-10-19-衍生自动打勾恢复-context-ir节点排查.md
2026-10-19-批量生成视频双任务根因修复-衍生分支陈旧快照spread丢episodeId.md
2026-10-19-创意模块短视频创作全流程.md
2026-10-19-comfyui视频720p分辨率支持实测.md
2026-10-19-turbo加速版模型手动选择.md
2026-10-20-短剧生成队列重启防重复提交-任务面板等待置顶-远程任务ID展示.md
2026-10-20-批量视频排障-env优先级覆盖+僵尸任务死锁+取消闭环+IR链路验证.md
2026-10-20-导入不载入视频后片段2幽灵视频-残留轮询写回-导入复用项目id.md
2026-10-20-build后端错绑3001端口-env未注入PORT-macOS同端口暗中接管.md
2026-10-20-H3-IR后端化+批量队列治理+全链路日志-全部改动文件清单.md
2026-10-20-minimaxh3-context-ir后端本地化-厂商隔离-专用表.md
2026-10-21-六项功能改动+IR写死强制+env漂移误判排障-回退恢复全流程.md
2026-10-22-画风按钮预览图-资产映射+悬停大图.md
2026-10-22-深度思考流卡死治理+断点续传+图片异步任务化+厂商配置修正+二次核查铁律.md
2026-10-22-剧本修改差异弹窗防空白误关+kimi深度思考卡住排障.md
2026-10-22-H3-IR停止重启重复根治-task_id续查+衍生片段排除预热+模型选择同步持久化.md
2026-10-22-批量IR任务只有4个核查-衍生首帧模式排除预热设计行为.md
2026-10-22-step1风格全链路注入-剧本解析角色形象照道具视频+H3动漫锚定.md
2026-10-22-批量生成切后台tab卡住跳段修复-WebWorker防节流定时器.md
2026-10-23-导入清空风格锚点致第3集全链路丢画风-根因定位与修复.md
2026-10-23-续跑批量提交ComfyUI前5-7分钟空窗-零预热+旧IR缓存行口径失配.md
2026-10-23-衍生尾帧剥离IR输入-批量全量预热恢复-厂商隔离收敛.md
2026-10-23-kimi-k3深度思考返回空不全根因修复-length截断感知续传+截断透明化.md
2026-10-24-新增稳定版环境build-stable-三环境全项隔离与端口固定.md
2026-10-24-单片段生成IR任务条目可见+IR轮询渲染环路排查埋点.md
2026-10-25-条漫画风头像出真人-后端动漫检测词表漂移+解析模板写实锚点写死.md
2026-10-25-全分类画风提示词核验-通用矛盾清除+15处独立性问题.md
2026-10-25-动漫画风按标准电影分类重排+新增6个3D动画电影画风(3D平行模板链路).md
2026-10-25-画风预览图ComfyUI批量生成-subStyles子风格画风补全与入库脚本.md
2026-10-25-IR吃基础态契约重构-衍生尾帧后置拼接-云端并发闸门429治理.md
2026-10-25-kimi-k3片段截断根因-官方1M预算字段对齐-截断告警透传.md
2026-10-25-导出zip第8集视频缺失-本地缓存episodes清空-beforeunload直写与导出中转链治理.md
2026-10-26-剧本分解资产复制-形象照去全局词-片段简介重生成分镜-分镜标记去重七版治理.md
2026-10-26-商业短剧片段分解叠加层落地-EPISODE_DRAMA空转治理-对白70铁律-节拍密度收紧.md
2026-10-26-启用火山引擎即梦视频图片接口-Seedance全家桶+Seedream三档.md
2026-10-26-IR双后端-官方云端IR与开源h3-prompt-writing-skill-env切换.md
2026-10-27-形象照本地上传静默失效-槽位口径三层不一致-确认添加被slice裁掉.md
2026-10-27-下载数据必然失败-浏览器120s零首字节掐断-export-zip异步三段式重构.md
2026-10-27-多视图托底形象照提交链断裂-模板规则缺失与enrich混合形态语境断链.md
2026-10-27-片段tab拖拽排序双根因-下标跨数组错位与key重挂载-按id重排修复.md
2026-10-28-新服务器60225缺qwen-image套件-道具图全fallback失败-补装runbook.md
2026-10-28-IR第三后端openh3-OpenH3-IR-sidecar+5090本地VL-替代按素材计费的官方IR.md
2026-10-28~30-IR提示词优化全景.md
2026-10-29-H3视频新增优化版变体-LightX2V-8步v1.1蒸馏-与标准加速极速三档并行.md
2026-10-29-IR产物补挂通用表演质量块与禁令块-提交时尾部拼接不落库.md
2026-10-29-IR提示词批量增强落库-项目bc5d7086第3到12集.md
2026-10-29-skill模式复用official缓存-过渡期跳过IR对比.md
2026-10-30-生产排障-IR请求零人物图根因-角色未加载静默提交+出口校验拦截.md
2026-10-30-生产排障-图片N转换缺口+说话人归属v3.md
2026-10-30-视频队列任务不占Bull槽位-哨兵错误驱动延迟自轮询改造.md
2026-10-30-h3-skill画外音护栏-画外音编号与主体错位防代说.md
2026-10-30-任务历史IR优化详情弹窗.md
2026-10-30-IR优化详情弹窗入口迁移+五轮交互修正.md
2026-10-31-分镜特写描述强化-特写正文必须写特写级画面.md
2026-10-31-角色音色方言约定升级-约定方言以剧本为准未约定一律普通话.md
2026-10-31-IR-direct锁定台词-sidecar修复服务器AI执行文档.md
2026-10-31-IR-direct模式上线+台词Picture剥离+衍生首帧锚点+道具截断合规方案.md
2026-10-31-IR专机部署Runbook-5090-32G-direct模式生产版.md
2026-10-31-Step2剧本分解道具提示词升级-道具出现2次及以上才分解出道具.md
2026-11-01-异步任务关浏览器可恢复-快赢三项-jobs-by-project反查找回.md
2026-11-01-视频资产命名统一-OSS与导出统一到E05-ep_2-模型-分辨率.mp4.md
2026-11-01-app-pilot独立前端首版落地-M0-M6实施.md
2026-11-01-drama-autopilot-dev开发型skill落地-app-pilot独立前端全流程方案.md
2026-11-01-IR-sidecar优化部署与回滚Runbook.md
2026-11-01-IR-sidecar音频协议升级部署与回滚Runbook.md
2026-11-01-IR-Skill英文锁定台词误判与全半角标点重试修复.md
2026-11-01-IR-Skill角色声线标注句号导致台词锁定失败追加修复.md
2026-11-01-IR优化详情按钮显示优化状态与处理类型.md
2026-11-01-剧本分解批量生成去除全局loading-遮罩阻断异步队列任务.md
2026-11-02-片段分解电话声源提示词与可见通话误判修复.md
2026-11-02-生成任务历史模型标签增加视频分辨率.md
2026-11-02-视频徽标前置显示分辨率.md
2026-11-02-IR-direct-Subject与speaker对齐及语义一致性质量门.md
2026-11-02-IR详情弹窗无记录任务进度展示.md
2026-11-02-pilot模型下拉空与下一步保存及老项目完整载入修复.md
2026-11-02-stable刷新任务全消失-Cookie门槛与历史合并后恢复修复.md
2026-11-03-防重自杀式陈旧行自愈根治-Bull为防重事实源.md
2026-11-03-修复下载数据分集空白-localStorage配额满走IndexedDB主缓存.md
2026-11-03-ComfyUI-SageAttention优化核查与runbook.md
2026-11-03-修复视频提交超时重试导致ComfyUI重复提交双任务.md
2026-11-03-IR重优化永久中止修复-清除陈旧取消标记.md
2026-11-03-IR错误返回原因与处理建议注解.md
2026-11-03-pilot整合进creator模块.md
2026-11-03-pilot全自动做剧执行型skill.md
2026-11-03-step5视频合成显示片段合计时长.md
2026-11-04-H3-720p-15s耗时二次核查与加速路径重定位.md
2026-11-04-IR-direct参考图错位根治+牌面事实闸门.md
2026-11-05-pilot-auto-run-skill续作模式-列项目选分集问下一步全托管.md
2026-11-06-片段分镜角色令牌契约升级-对白保护.md
2026-11-06-真人版导出文件风格改写-逆袭翻身+写实主义.md
2026-11-06-分镜形象照重复挂载修复-导入形象照id未重映射.md
2026-11-06-参考图超限警告-IR详情按钮前提示.md
2026-11-06-片段生成画幅镜头合同.md
2026-11-06-H3-21:9远景人脸模糊根因+高清版模型id.md
2026-11-06-H3画幅修复+衍生首帧让位+1080p支持+加速参数画质调优.md
2026-11-06-IR优化重复执行修复-签名登记与批量预热跳过.md
2026-11-06-IR导出导入深度审阅修复-7个确定bug.md
2026-11-06-导出导入携带IR优化内容+extra_tokens超限修复.md
2026-11-06-OSS自定义域名支持-新增OSS_CUSTOM_DOMAIN配置与全链路地址统一.md
2026-11-07-批量生成视频只生成一个就停住-队列死等根因与修复.md
2026-11-07-视频任务刷新后误判失败-命名参数episodeIndex-1修复.md
2026-11-07-剧本分解与片段分解接入创作模式及剧本类型.md
2026-11-07-导入资产转存三条根因修复.md
2026-11-07-IR任务刷新恢复-接管后端真实状态.md
2026-11-07-IR导出导入二次核查-首尾帧转存与并发写入修复.md
2026-11-07-换视频模型不再重跑IR-IR输入族缓存复用.md
2026-11-07-pilot任务面板同步+合并预览+布局修正.md
2026-11-08-片段生成提示词优化-视线锚定+微表情工程+按创作模式分配秒数.md
2026-11-08-批量生成视频语音播报-TTS缓存复用.md
2026-11-08-剧本分解非人类贯穿角色漏分解修复.md
2026-11-08-片段标题命名规范统一.md
2026-11-08-片段生成表情缺失根因核查与二次优化.md
2026-11-08-片段分解提示词深度优化+旁白电话表演契约.md
2026-11-08-导入第2-4集同步失败-SaveGuard跨集快照误拦截修复.md
2026-11-08-复审发现范文违规与drama无对白镜秒数冲突修复.md
2026-11-08-角色指代契约V12+对白归属唯一修复.md
2026-11-09-片段分解情绪基调失衡-面部僵硬阴郁根因与平衡优化.md
2026-11-09-批量IR预热独立按钮-复刻批量生成视频内预热.md
2026-11-10-新增h3c本地推理厂商-h3c命令行MiniMax-H3参考生视频.md
2026-11-10-IR缓存复用判定放宽-仅保留提示词与模型族.md
2026-11-10-剧本分解图片重新生成覆盖原地址不产生新URL.md
2026-11-10-校验修改分镜与videoPrompt分家-幽灵分镜修复.md
2026-11-11-下载数据新增合并成片视频-export-zip-merged目录.md
2026-11-11-片段分解特写动作独立成行强化.md
2026-11-11-片段生成主体清单与可编辑前置提示词.md
2026-11-11-ComfyUI接入MiniMax-H3-Image文生图与以图编辑.md
2026-11-11-ComfyUI接入Pika-H3-Flex参考生视频模型.md
2026-11-12-主体清单改一行多个-紧凑卡片网格.md
2026-11-12-深度审查-片段分解改动硬伤修复与未决项.md
2026-11-12-画面分层改构图决策-前景后景按需使用.md
2026-11-12-镜内分段改导演镜头决策-撤销配额式强制.md
2026-11-12-对白归属事故修复-剧本口径补正+核查链新增校验.md
2026-11-12-片段分解零落地根因-范文形状驱动+分层情绪词字段化.md
2026-11-12-片段分解子镜头分段规则去歧义与核查同步.md
2026-11-12-片段分解情绪词库补充.md
2026-11-12-片段分解机位段契约替换子镜头字段.md
2026-11-12-片段分解画面分层前景中景后景加强.md
2026-11-12-片段分解镜内子镜头改结构化字段与根因定位.md
2026-11-12-片段视频时长口径统一为分镜时长之和.md
2026-11-12-角色名年龄阶段后缀兜底与参考图不提交修复.md
2026-11-12-片段分解阶段0-镜头决策条件化+情绪词兜底+存量不误判.md
2026-11-12-提示词模板缓存感知mtime与子镜头范文示例.md
2026-11-12-project-sync单测加载失败修复.md
2026-11-13-主体清单角色形象照可改-弹窗点选切换.md
2026-11-13-主体清单道具丢失与分镜提示词只显示文字-根因与修复.md
2026-11-13-画面分层升级专业摄影口径-机位景深与前景动机.md
2026-11-13-剧本生成提示词优化-提取剧作手艺合同+三模式分化+消除三处冲突.md
2026-11-13-停用IR优化前自动前置的表演指令约束块.md
2026-11-13-IR质量门散文台词误杀修复.md
2026-11-14-删除分集后数据残留与新建同号分集重复数据-根治.md
2026-11-14-历史任务抽屉重试空壳核查-文本任务恢复待实施.md
2026-11-14-动漫画风升级三渲二3D渲染.md
2026-11-14-IR缓存权威判定与批量重复优化根治.md
2026-11-14-MiniMax思考吃满输出预算与上游断流诊断.md
2026-11-14-新增oMLX本地文本模型服务-Anthropic协议.md
2026-11-14-废弃并删除独立版pilot前端-app-pilot.md
2026-11-15-对白语速过快根因修复-容量口径跨链统一.md
2026-11-15-第1集片段被空数组保存物理删除-根治.md
2026-11-15-恢复第1-4集节奏-密度复原与拆段阈值回调.md
2026-11-15-分集清单前后端分叉致第9集起不显示-根治.md
2026-11-15-IR质量门二次核查复核修复.md
2026-11-15-IR质量门逐字与声源路由修复.md
2026-11-16-形象照命名错位致人物多视图与故事背景关系网空白-根治.md
2026-11-16-项目列表突然全空-Postgres双实例抢5432根因与集群指纹自检.md
2026-11-16-动漫画风新增中国学派三渲二.md
2026-11-16-工作流页头新增全集合并成片弹窗.md
2026-11-16-工作流项目内页新增生成统计弹窗.md
2026-11-16-pilot与短剧创作skill对齐近期升级-核查与升级.md
2026-11-16-pilot自动做剧skill支持局域网服务地址-地址解析与连机校验.md
2026-11-16-短剧创作skill升级为多agent编排-审阅重写与头像确认.md
2026-11-17-图片生成下拉框按能力位分流-文生图与图生图编辑.md
2026-11-17-三渲二系统提示词增强.md
2026-11-17-第18集片段重复根因与清除.md
2026-11-17-pilot按剧本预选五项类型与步骤锁定.md
2026-11-18-开源版会员体系-登录与添加会员.md
2026-11-18-重新生成假成功与历史任务全部清除.md
2026-11-19-ComfyUI修复MiniMax-H3-Image参考图寻址.md
2026-11-19-H3-IR角色音色保留护栏-skill改写丢音色.md
2026-11-20-火山首尾帧视频不支持该画面比例-根治.md
2026-11-20-短剧音乐配乐-顶部入口与全类型音乐提示词.md
2026-11-20-首尾帧图生图模型未生效致参考图未提交-根治.md
2026-11-20-主体清单角色行式与场景道具竖版卡片.md
2026-11-20-跨集形象照被整体截断致前几集形象照丢失.md
2026-11-20-首尾帧视频模式下拉框漏掉ComfyUI首尾帧模型-根治.md
2026-11-20-IR参考图平台侧下载压缩内联与死链根因修复.md
2026-11-21-分镜提示词道具引用显示图片编号与主体清单自动补全-根治.md
2026-11-21-形象照本地上传确认按钮标题必填矛盾-根治.md
2026-11-21-短剧音乐配乐全链路升级与可靠性根治-本轮修改汇总.md
2026-11-21-二次复审-11-20全量修复的自查与补漏.md
2026-11-21-回流报告-开源版1108-1116移植复审发现的36个bug与修法.md
2026-11-21-剧本分解场景道具删除功能.md
2026-11-21-开源版40条移植复审bug修复记录.md
2026-11-21-音乐生成严格对齐ACE-Step官方工作流与提示词规范.md
2026-11-21-IR优化丢失环境音与背景音乐-三条根因根治.md
2026-11-21-音乐任务刷新恢复与MiniMax格式错配-根治.md
2026-11-21-seedream角色图未转存OSS致多视图丢失-根治.md
2026-11-21-下载数据zip缺失道具图片-根治.md
2026-11-22-场景选4视角仍只出1张-根治.md
2026-11-22-ComfyUI优化高清版4K超分变体.md
2026-11-22-pilot-auto-run-skill升级-对齐11-20至11-22排障与40条移植复审.md
2026-11-23-内心独白画外音校验失败根因修复.md
2026-11-23-画风子分类与四条链路独立系统提示词.md
2026-11-23-图片4K分辨率档位机制-头像形象照场景图.md
2026-11-23-4K保真RTX-VSR路线与显存处置.md
2026-11-23-ComfyUI-API-使用说明-平台侧对齐.md
2026-11-23-ComfyUI-sage加速变体.md
2026-11-23-IR服务并发数-ENV可配默认5-超出的进队列.md
2026-11-23-IR首帧进IR开关-弹窗checkbox-手动生效批量不支持.md
2026-11-23-OCR复审修复-厂商隔离与档位崩溃.md
2026-11-23-omlx接入DeepSeek-V4-Pro-Qwen3.5-9B融合模型.md
2026-11-23-relayvsr文档更新-4K超分方案对齐.md
2026-11-24-移除片段分解与审阅的内容合规条款.md
2026-11-24-新增自建服务器文本模型厂商selfhosted接入.md
2026-11-25-自建模型非流式300s断流与片段超时根治.md
2026-11-25-自建模型失败被静默兜底到deepseek-修复.md
2026-11-25-片段生成思考模式批次进度丢失与token超限根治.md
2026-11-26-会员禁用与删除功能.md
2026-11-26-修复片段级接口归属校验查错表.md
2026-11-26-登录隔离核查与修复.md
2026-11-26-首页暗黑切换按钮.md
2026-11-26-agent链接授权登录-不接触密码.md
2026-11-26-backend-workspace模块整理-对齐DDD分层.md
2026-11-26-modules目录整理-归位错位文件统一creative层级.md
2026-11-26-pilot-auto-run-skill升级-对齐SaaS会员隔离与11-22后升级.md
2026-11-26-saas模式会员个人配置设定.md
2026-11-26-首页双Tab与列表统计修复.md
2026-11-27-头像出衣服-大头照约束与画风词冲突修正.md
2026-11-27-男生头像出耳钉耳环-画风专属段耳饰具名词残留修正.md
2026-11-27-画风词对象化审计-整体画面式描述清零.md
2026-11-27-画风架构改造全量记录-分解写入+三层可编辑+素材md.md
2026-11-27-角色设定图版式与单图参考模式-env开关.md
2026-11-27-项目创作锁-Skill独占编辑防网页pilot反向覆盖.md
2026-11-27-新增志怪邵氏三渲二画风+step1子风格默认不选中.md
2026-11-27-AI改写注入对应素材画风要求.md
2026-11-27-火山图片ClosedEndpoint-厂商下线旧快照-按官方文档更新接口.md
2026-11-27-P0-画风精简52+素材md资产312份生成.md
2026-11-27-P1-后端画风架构-分解注入+确定性兜底+中性骨架.md
2026-11-27-P2-前端画风架构-撤注入+视频画风第③层.md
2026-11-27-P2b-融入画风按钮+视频画风编辑框.md
2026-11-27-P3-退役代码清理.md
2026-11-27-Seedance合规审查补齐-送审口径单张形象照化.md
2026-11-28-角色图片生成历史与选择-头像多视图形象照.md
2026-11-28-AI改写提示词重建-Step3分解与Step4片段分镜全量接入.md
2026-11-29-三种创作模式系统提示词完全隔离-电影叙事与氛围影像全链升级.md
2026-11-29-场景图四视角槽位-正面先出视角参照正面生成.md
2026-11-29-片段生成多场景角度智能参考-升级方案待确认.md
2026-11-29-形象照复用历史-未标记分集旧照第2集起进复用区.md
2026-11-29-H3参考音频接入-独立ref_audios与IR改写.md
2026-11-30-升级附录-氛围影像提示词逐文件改动.md
2026-11-30-升级附录-电影叙事提示词逐文件改动.md
2026-11-30-头像全出头盔-画风专属段战将护具强制描述清除.md
2026-11-30-电影叙事与氛围影像提示词二次升级-基于高star开源skill调研.md
2026-12-01-片段生成后批量生成头像形象照场景道具仍可用-分镜参考图实时更新.md
2026-12-01-电影叙事与氛围影像实测问题修复-分镜槽位做减法与人形非人类.md
```

## License

[Apache-2.0](LICENSE)
