---
name: drama-autopilot-dev
description: 开发「短剧全流程独立前端」（app/pilot）。当用户要求一键自动完成短剧创作全流程（剧本生成/校验→剧本分解→角色头像/形象照/多视图→场景→道具→关系网/故事背景确认→片段分解→逐片段确认+视频生成），且要求前端完全独立于现有 creator、后端复用同一套接口、自带独立任务系统实时进度、逐步确认+预览+重新生成时使用。
---

# 开发型 Skill：短剧全流程独立前端（app/pilot）

## 目标

开发一个**完全独立**的短剧全自动创作前端，让用户**先建立项目**，然后按 12 步流程走完：选择创作模式 → 剧本类型 → 电影风格/子风格/画风 → 输入话题生成剧本（含校验）→ 分解剧本 → 逐角色提示词确认+生成（头像/多视图/形象照）→ 逐场景确认+生成 → 逐道具确认+生成 → 关系网确认 → 故事背景确认 → 片段分解 → 逐片段提示词确认+视频生成 → 合成整集。

硬性要求：
- 每一步任务**开始前必须用户确认**，确认后才执行；
- 所有生成结果有**预览**，可**重新生成**（循环直到用户满意）；
- 所有结果**直接入库**（走现有保存端点，creator 应用可重新打开继续编辑）；
- **独立任务系统**实时展示进度（排队位次/ETA/状态/耗时）；
- 每个任务完成自动继续下一个。

## 铁律与边界（违反即返工）

1. **后端零改动**：只调 `backend` 现有 HTTP 接口，一个文件都不许改（符合「厂商隔离/公共层不动」铁律）。
2. **前端完全独立**：新建 `app/pilot/` 独立 vite+React+TS 工程（端口 5178），**不得 import `app/creator` 的任何 store/组件/hook**；前端私有契约（类型、prompt 拼接、包装剥层、ID 生成）以**复制源码**方式带走（复制≠引用，复制后可按本 skill 裁剪）。
3. **逐步确认优先于自动化**：任何生成调用前必须有用户确认门；preview 端点先展示将发往模型的请求文档。
4. 遵守仓库约定：中文注释、强日志（决策链/状态流转）、后台 tab 轮询用 worker 定时器、不做浏览器自测（交用户实测）、不重启用户服务。

## 可行性结论（已源码核查，勿凭直觉推翻）

✅ **整体可行**。关键事实：
- 生成接口（character/episode/video）**不校验资产是否已入库**，:id 仅用于日志/命名/厂商缓存键；唯一硬依赖是 `projectId` 指向真实存在的项目（图片落 image_asset 行时校验归属）。资产 UUID 前端 `crypto.randomUUID()` 预生成即可。
- 生成类端点 `preview=true` 统一在扣费前返回 `{preview:{local,remote,apiDocUrl}}`，不调模型不扣费。
- 图片生成后端**自动落 image_asset 行**并返回 assetIds（= asset_key），「持久化只存 assetId、运行时 resolve 还原 URL」契约成立。
- dev 环境 Redis 常开，`async:true` 返回 `{jobId,status:'queued'}`；无队列回退同步直返产物。

**4 个修正点（容易踩，必须照做）**：
1. **preview 覆盖不全**：`script/review`、`review-assets`、`review-episodes`、`complete-characters`、`generate-synopsis`、`regenerate-shots`、`compose` **不支持 preview**；且 `script/generate`、`script/parse` 的 preview 是手写简化 prompt、与真实请求有漂移。→ 剧本/分解/审阅这类**文本步骤的确认门 = 生成出结果给用户看、确认后才落库**，不要用 preview 文档当确认依据。
2. **默认视频链路是「全能参考」reference_image 模式**（不是首尾帧）：`videoGenerationMode` 默认 `'reference_image'` → 参考装配（7 类优先级：衍生尾帧/分镜首帧/附件图/角色头像+形象照/场景图/衍生视频/参考音频）→ 有参考走 `video-with-references`、零参考回退纯文生 `video`。**首帧不是默认链路前置**。参考装配 + prompt 加工链是最大的复刻块，源在 `app/creator/src/modules/create/drama/workflow/stores/workflowStore.episode.utils.ts:799-1278` 与 `workflowStore.episode.video.ts`，必须整体复制。出口硬校验：characters/scenes 为空但提示词残留【角色：/【场景：标记会 throw。
3. **`PUT projects/:id/assets/bulk` 是「权威保存+差量软删」语义**（不是 upsert）：payload 中出现的 category，库中同 category 不在 payload 的行被软删（护栏：空载荷跳过；仍被 EpisodeData 引用的行跳过）。→ **每次保存必须提交该 category 的完整列表**；响应 `idRemap` 必须回写本地；409 乐观锁重试。
4. **模型列表运行时来自 `GET /api/creator/models`**（后端 model.json 注册表），前端硬编码只是占位。能力门控（context_ir/first_frame/generate_audio/reasoning）一律以注册表返回为准，否则行为漂移。IR 预热仅对 comfyui+context_ir 模型、非强制、失败不阻断。

## 实施前必读

- 端点级契约（方法/路径/请求体/响应/剥层/preview/async 行为）：`references/api-contract.md`
- 入库 JSON 结构与 creator 重开兼容性：`references/persistence-contract.md`

## 里程碑

### M0 工程脚手架
- `app/pilot/`：vite + React + TS，端口 5178；`VITE_API_BASE_URL` 默认 `http://localhost:3000`；README 记录 CORS 注意（dev 模式/私网 origin 放行，生产公网需配 `CORS_ALLOWED_ORIGINS`）。
- 技术栈尽量轻：zustand（状态）+ antd 或同等组件库（项目惯例），不引入后端没有的新依赖理念。
- 验收：`pnpm dev` 起服务、空白首页可开。

### M1 契约复制层（src/contracts/）
从 `app/creator` **复制**（带中文注释注明来源文件）：
- 类型：`app/creator/src/shared/types/index.ts` 的 Character/CharacterImage/Scene/Prop/Episode/Era/RelationshipNetwork 等；
- prompt 拼接：`sceneApi.buildSceneFullPrompt`、`propApi.buildPropFullPrompt`、globalPrompt 三要素合成（era.globalPrompt+subStyleHint+artStylePromptHint）；
- 视频参考装配 + prompt 加工链：`workflowStore.episode.utils.ts:799-1278`（buildUniversalReferenceRequest 及依赖）+ `workflowStore.episode.video.ts` 的 convertPromptToHtml/buildCharRef/withVisualStyleSuffix/actingPrefix 加工链；
- 剥层：`projectSyncRaw.ts` unpack 的双层包装兼容逻辑（`{code,message,data}` + 内层 `{success,data}`）；
- worker 定时器：`shared/utils/workerTimer.ts`（防后台 tab 节流）；
- strip/hydrate：`workflowStore.storage.ts` 的 stripCharacterImageUrls（持久化只存 assetId）与图片 URL 还原思路。
- 验收：契约层单测/类型检查通过，关键函数与源文件逐行比对无遗漏。

### M2 入库链路（src/persistence/）
- 项目创建三连：`POST /api/creator/projects`（id=前端 uuid，category=drama，type=script）→ `POST /api/creator/drama/episodes`（第1集）→ 本地存 episodeIdMap。
- 保存封装：`PUT /projects/:id/data`（全量替换语义，先读-合并-写）、`PUT /projects/:id/assets/bulk`（完整 category 列表 + idRemap 回写 + 409 重试）、`PUT /drama/episodes/:episodeId/data`（乐观锁重试）、script 资产行（category=script, episode_number=N）。
- 图片 URL 还原：`POST /projects/:id/image-assets/resolve {asset_ids}`。
- 验收：写库后只读查 DB（用只读 SQL）交叉比对四类表数据形状正确。

### M3 十二步向导 UI（src/steps/）
- 流程从「建立项目」开始：项目名输入 → 创建三连（见 M2）→ 成功后进入创作步骤条；项目创建失败（如重名/网络）就地重试，不进入后续步骤。
- 步骤条 + 每步确认门。确认门分两类：
  - **生成类端点**（角色头像/多视图/形象照、场景、道具、片段视频）：先 `preview=true` 展示将发往模型的请求文档 → 用户确认 → 正式提交；
  - **文本类端点**（剧本生成/校验、剧本分解、片段分解、审阅类）：生成出结果 → 展示给用户 → 用户确认/要求修改 → 确认后才落库并进入下一步。
- 每步结果预览（图片直接展示、剧本/提示文本文本域展示）+「重新生成」按钮（回到该步重新执行，已落库的旧值被覆盖）。
- 步骤顺序与锁定：未完成前序步骤不得跳到后续（参考 EpisodeSidebarSteps 的 clickable 语义）。
- 验收：静态走查 12 步每步的确认/预览/重生成三要素齐全。

### M4 独立任务系统（src/tasks/）
- 自建 zustand task store（全新实现，不引用 taskQueueStore），每条任务：id/类型/名称/状态（pending/running/polling/completed/failed/cancelled）/metadata（jobId、videoTaskId、排队位次、ETA）/耗时/pollCount。
- 提交封装兼容三种形态：① Bull jobId → `GET /queue/job/:id` 轮询（3s，含 position/etaSeconds 展示）；② 同步直返产物；③ 视频两阶段（先 Bull jobId 挖远端 taskId，再 `GET /episode/:id/video-task/:taskId` 轮询，10s 间隔，workerSleep）。
- 任务面板组件：全局抽屉，实时展示状态/进度/排队/耗时，支持取消（`POST /queue/job/:id/cancel`）。
- 可选：调 `POST /api/creator/llm-tasks` 写任务历史，creator 任务抽屉也能看到。
- 验收：模拟三种形态（mock 响应）面板状态流转正确。

### M5 视频链路复刻（src/video/）
- 按 M1 复制的装配链实现片段视频提交：默认 reference_image 模式 → 有参考 `video-with-references` / 零参考回退 `video`；duration=min(Σshot.duration, episodeMaxDuration 默认15)；resolution 默认 '480p'；ratio 取项目画幅；async=true。
- context_ir 模型先做 IR 预热（`POST /episode/:id/minimaxh3-ir-preprocess`，失败不阻断）；衍生片段（isDerivative）先做幂等首帧截帧（`prepareDerivativeFirstFrame` 思路）。
- 进度展示：视频模拟进度曲线可参考 `shared/utils/videoProgress.ts`（START=8/CEIL=95/TAU=45s）。
- 验收：与 creator 现有提交 body 逐字段 diff（对照 workflowStore.episode.video.ts:375-523）。

### M6 二次核查与验收
- `git diff --stat backend/` 必须为空（零后端改动）；
- `pnpm build`（tsc）通过；
- creator 重开兼容性逐项核对（按 persistence-contract.md 加载端点清单）；
- 交用户在 dev 环境实测全流程，我不做浏览器自测。

## 十二步流程 → API 序列速查（细节见 references/api-contract.md）

| 步 | 内容 | 端点 | 确认门类型 |
|---|---|---|---|
| 0 | **建立项目**（入口前置）：输入项目名 → 创建项目 → 自动建第1集 → 存 episodeIdMap | `POST /projects`（id=前端uuid，category=drama，type=script，aspect_ratio=9:16）→ `POST /drama/episodes`（episode_number=1，title=第1集） | 输入名称确认即创建，之后的创作全部挂在该项目下 |
| 1 | 创作模式 drama/story/mood | 本地字段 creationMode | 选择即确认 |
| 2 | 剧本类型 | `GET /script/genres` | 选择即确认 |
| 3 | 电影风格/子风格/画风 | `GET /script/agent-types` | 选择即确认 |
| 4 | 话题/剧本生成+校验 | `POST /script/generate`(async)→`GET /queue/job/:id`；`POST /script/review`(review/modify) | 结果确认后落库 |
| 5 | 分解剧本 | `POST /script/parse`(async) → characters/scenes/props/era/relationshipNetwork | 结果确认后落库 |
| 6 | 逐角色：头像→多视图→形象照 | `POST /character/:id/avatar`、`:id/views`、`:id/portrait` | preview 文档确认→生成→预览→可重生成 |
| 7 | 逐场景图 | `POST /image-processing/generate`(promptType=scene) | 同上 |
| 8 | 逐道具图 | `POST /image-processing/generate`(promptType=prop) | 同上 |
| 9 | 关系网确认 | 编辑 relationshipNetwork → `PUT /projects/:id/data` | 结果确认 |
| 10 | 故事背景确认 | 编辑 era → `PUT /projects/:id/data` | 结果确认 |
| 11 | 片段分解 | `POST /episode/generate`(async)；可选 `POST /script/review-episodes` 审阅 | 结果确认后落库 |
| 12 | 逐片段视频+合成 | 参考装配→`POST /episode/:id/video-with-references`（零参考回退 `/video`）→两阶段轮询；全部完成 `POST /episode/compose` | preview 文档确认→生成→预览→可重生成 |

## 历史坑速查

- 形象照三层契约：前端拼清单（fullBodyImages, isPortrait=true, 上限9/角色）/后端模板规则/前端解析层，三层口径必须一致（详见 persistence-contract.md）。
- 双层包装剥层：ResponseInterceptor 包 `{code,message,data}`，controller 再包 `{success,data}`，各端点剥层口径不一，统一走 M1 复制的 unpack。
- 资产 ID 前端预生成（crypto.randomUUID），生成接口不查库，顺序自由。
- 持久化图片只存 assetId 不存 URL，运行时 resolve 还原。
- 后台 tab 隐藏 ≥5min 定时器降为 1 次/分钟：轮询一律 workerSleep。
- assets/bulk 差量软删：每次提交完整 category 列表。
- IR 仅 comfyui+context_ir 模型；IR 终态失败在提交路径是硬失败，预热失败不阻断。
- 视频远端 URL 是公网地址，参考视频不要换 asset://（会被判 500）。
- 浏览器 120s 零首字节掐断：耗时生成一律 async 任务化，不走同步阻塞请求。
