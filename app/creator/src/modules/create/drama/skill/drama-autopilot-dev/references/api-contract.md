# API 契约清单（drama-autopilot-dev 实施用）

> 所有端点前缀 `/api/creator`；baseURL 直连后端 dev `:3000`（开源版 guard 直通本地固定用户，无需真实 token，带 `Authorization: Bearer <任意>` 即可）。
> 响应统一经 ResponseInterceptor 包 `{code,message,data}`，内层多为 `{success,data,message?,error?}`——**必须走契约层 unpack 兼容两种**（源：`app/creator/src/shared/services/projectSyncRaw.ts:48-70`）。
> 标注约定：✅preview=支持 preview=true；❌preview=不支持；async 列为 `true` 时的行为。

---

## 0. 基础设施

| 端点 | 说明 | 源 |
|---|---|---|
| `GET /models` | 模型注册表（text/image/video/voice 数组；ModelInfo 含 id/duration范围/supports 能力位(first_frame,last_frame,reference_image,reference_video,generate_audio,context_ir)/recommended/reasoning）。**模型选择与能力门控唯一事实源** | `app/creator/src/modules/create/drama/workflow/api/modelApi.ts` |
| `GET /queue/job/:jobId` | Bull 任务状态：`{jobId,state(waiting/active/delayed/completed/failed),result,failedReason,progress,queue:{position,waitingCount,runningCount,max,etaSeconds}}` | `backend/src/apps/portal/creator/shared/ai/queue-status.controller.ts:90` |
| `GET /queue/jobs-by-project/:projectId` | 项目任务反查（找回 jobId） | 同文件 :212 |
| `POST /queue/job/:jobId/cancel` | 取消排队中任务 | 同文件 :353 |
| `GET /queue/job-by-episode/:episodeId` | 按片段反查 job | 同文件 :150 |
| `POST /llm-tasks` / `PUT /llm-tasks/:id` / `GET /llm-tasks` | 任务历史读写（可选接入） | `backend/src/apps/portal/creator/shared/task-history/creator-llm-task.controller.ts:18` |

**async 通用语义**（核查结论）：`async:true` 且 Redis 存在 → `{success,data:{jobId,status:'queued'}}`，入队即预扣（失败回滚 400）；Redis 不存在 → 回退同步直返产物。视频类 `video-with-frames`/`video-with-references` 无队列时回退 CLIENT_SIDE 模式直返 taskId。dev 环境 Redis db1 常开，正常走 jobId。

---

## 1. 选项类（步骤 1-3）

| 端点 | 响应 data | 源 |
|---|---|---|
| `GET /script/genres` | `{items:[...剧本类型]}`（默认选第一项） | `scriptApi.ts:517` |
| `GET /script/agent-types` | `{items:[{id,name,icon,description,promptHint,subStyles:[...],artStyles:[...]}]}`（电影风格=agentType，默认 realism） | `scriptApi.ts:494` |
| `GET /script/skills` | `{items:[...]}`（默认 ['character','scene','dialogue','plot']） | `scriptApi.ts:540` |
| `GET /script/development-directions` | 分集发展方向（第2集+用，可略） | `scriptApi.ts` |

创作模式 `creationMode`：本地三选一 `drama`(付费短剧)/`story`(故事短片)/`mood`(氛围情绪短片)（源：`ScriptInput.tsx:443-447`）。

字段落点（PROJECT_DATA_FIELDS）：`creationMode/genre/agentType/subStyle/subStyleHint/artStyle/artStylePromptHint/skills/textModel/imageModel/sceneModel/eraModel/videoModel/voiceModel/episodeMaxDuration(默认15)`。

---

## 2. 剧本生成与校验（步骤 4）

### 生成
- `POST /script/generate` ✅preview(简化prompt,有漂移) ❌SSE 走 reasoning 模型时可用 `POST /script/generate-stream`
- body：`{topic*, model, agentType, skills, subStyle, artStyle, genre, creationMode, isEnding?, projectId?, async, preview}`
- 同步/async 成功：`{script, summary}`（async 经 job result.data）
- 源：`backend/.../drama/interfaces/controllers/scripts.controller.ts:272`；前端封装 `scriptApi.ts:43`

### 校验/修改
- `POST /script/review` ❌preview
- body：`{mode('review'|'modify'|'audience-review'), script*, summary?, requirement?(modify必填), characters?, audiences?, creationMode?, model?, async, projectId?}`
- 响应：`{mode, report?/script?/summary?, characterSuggestions?}`
- 流式版：`POST /script/review-stream`（SSE，done 带同上）
- 源：`scripts.controller.ts:1093`；前端 `scriptApi.ts:327`

**确认门**：生成→展示 script/summary→用户确认（或提修改要求走 review/modify）→**确认后才落库**：script 写资产行（category='script', episode_number=N）+ episode data 写 topic/summary（见 persistence-contract.md）。

---

## 3. 剧本分解（步骤 5）

- `POST /script/parse` ✅preview(2026-11-07 起与真实生成同源：渲染真实 SCRIPT_PARSING.md 模板) / `POST /script/parse-stream`（SSE）
- body：`{script*, model?, previousCharacters?[](年龄基线), agentType?, subStyle?, artStyle?, creationMode?, genre?, projectId?, async, preview}`
  - `creationMode`：后端注入**剧集结构叠加层**（剧本生成侧 drama/story/mood），决定分集纲要 `episodeOutlines` 的 dramaticFunction/emotionalArc/cliffhanger 形态
  - `genre`：后端注入**剧本类型题材指引块**（2026-11-07 新增）——影响角色/场景/道具提取口径与分集纲要的题材贴合度
- 响应：`{characters[], scenes[], props[], era(故事背景{name,year,location,description,socialBackground,culturalFeatures,visualStyle,globalPrompt}), relationshipNetwork, episodeOutlines?}`
- 源：`scripts.controller.ts:819`；前端 `scriptApi.ts:572`
- 配套：`POST /script/complete-characters`（缺失角色补全，❌preview）；`POST /script/voice-prompts`（音色提示词，可选）

**确认门**：结果确认后落库：characters/scenes/props 行（assets/bulk）+ era/relationshipNetwork（PUT project data）。

---

## 4. 角色生成（步骤 6，逐角色循环：头像→多视图→形象照）

| 端点 | body 关键字段 | 响应 data | preview |
|---|---|---|---|
| `POST /character/:id/avatar` | `{avatarPrompt, model, globalPrompt, referenceAvatarUrl?, episodeNumber?(=0), projectId?, async, preview}` | `{avatarUrls[], avatarAssetIds[]}` | ✅ |
| `POST /character/:id/views` | `{model, referenceAvatarUrl?(=当前头像), globalPrompt?, imagePrompt?, aspectRatio?('16:9'), episodeNumber?, async, preview}` | `{fullBodyUrls[], fullBodyAssetIds[]}`（多视图） | ✅ |
| `POST /character/:id/portrait` | `{avatarUrl*(头像参考), portraitPrompt, model?, count?, aspectRatio?, globalPrompt?, episodeNumber?, async, preview}` | `{portraitUrls[], portraitAssetIds[]}` | ✅ |
| `POST /character/:characterId/fullbody/:index` | 单张多视图重生成 `{prompt?, model?, imagePrompt?, globalPrompt?, async, preview}` | 单张 URL+assetId | ✅ |
| `POST /character/:id/expand-view` | 扩图 `{referenceImageUrl*, expandPrompt?, async, preview}` | 新视图 | ✅ |

- 源：`backend/.../drama/interfaces/controllers/characters.controller.ts:78,206,336,468,592`
- globalPrompt 合成（复制自 `workflowStore.character.ts:55` 思路）：`era.globalPrompt + subStyleHint + artStylePromptHint`
- 请求体构造函数可复制：`app/creator/src/modules/create/drama/workflow/api/characterApi.ts` 的 `buildGenerateAvatarRequestBody` 等
- 生成成功→预览图→确认或重生成→全部角色完成后 strip imageUrl 走 assets/bulk 保存（形象照 isPortrait=true 进 fullBodyImages，多视图 isPortrait=false；上限 9 张/角色）

---

## 5. 场景图（步骤 7，逐场景循环）

- `POST /image-processing/generate` ✅preview
- ⚠️ **body 为后端 DTO 嵌套结构**（`image-processing.dto.ts:175` ImageProcessingRequest；已核对，契约初版描述的扁平结构有误）：
```json
{
  "modelId": "<模型>", "type": "generation", "async": true, "preview": false,
  "projectType": "drama", "projectId": "<项目id>", "assetType": "scene_image", "episodeNumber": 0,
  "data": { "modelId": "<模型>", "prompt": "<globalPrompt，prompt 已拼进>", "promptType": "scene",
            "aspectRatio": "...", "numImages": 4, "sceneMultiView": false, "referenceImages": [] }
}
```
- globalPrompt **由前端以中文逗号拼进 prompt**（creator sceneApi.ts:89 逐行口径：`${globalPrompt}，${prompt}`），不是独立字段
- 响应（同步）：`{images[], assetIds[], modelId, type, processingTime, prompt, metadata}`；async：`{jobId,status}`（job result 同同步结构）
- 单视角重生成：同端点 `data.referenceImages=[原图]`（creator 视角图走独立请求体，见 sceneApi.ts buildSceneViewRequestBody，带 viewAngle/viewIndex）
- 源：`backend/src/apps/portal/creator/shared/processing/image/image-processing.controller.ts:75`；前端 `sceneApi.ts:78-110`

## 6. 道具图（步骤 8，逐道具循环）

- 同 `/image-processing/generate` 嵌套 body，`data.promptType:'prop'`、顶层 `assetType:'prop_image'`、numImages=1
- prompt = buildPropFullPrompt（`imagePrompt+「纯道具特写、无人物、纯色背景」后缀`），源 `propApi.ts`
- 保存：prop.imageAssetIds

---

## 7. 关系网 / 故事背景（步骤 9-10）

无独立生成端点。parseScript 已产出 `relationshipNetwork` 与 `era`；前端展示+编辑→确认→随 PUT project data 落库（字段在白名单内）。编辑入口对应 creator 的 `updateEra`（`workflowStore.ts:749`）。

---

## 8. 片段分解（步骤 11）

- `POST /episode/generate` ✅preview（真实模板渲染，不漂移）/ `POST /episode/generate-stream`（SSE）
- body：`{script*, characters?[], scenes?[], props?[], model?, episodeNumber?, episodeOutline?, maxEpisodeDuration?(默认15), creationMode?, genre?, agentType?/subStyle?/artStyle?, projectId?, async, preview}`
  - `creationMode`：后端注入片段分解的创作模式结构叠加层（drama/story/mood）
  - `genre`：后端注入片段分解的**剧本类型题材指引块**（2026-11-07 新增）——不同题材 → 不同分镜（爽点/必备元素/节奏悬念/禁忌）；缺省 → 该块整块移除，提示词与改动前逐字一致
- 响应：`{episodes: EpisodeDto[]}`（id/title/description/videoPrompt/shots[]/firstFramePrompt/lastFramePrompt/对白字段…）
- 纯请求体驱动，不要求资产已入库；源：`episodes.controller.ts:175`
- 可选审阅：`POST /script/review-episodes`（review 出报告 / modify 出 changes）❌preview，流式版 `review-episodes-stream`
- 单片段按新简介重生成：`POST /episode/regenerate-shots`（❌preview）/ `-stream`
- 简介生成：`POST /episode/generate-synopsis`（idea→80-150字，❌preview）

**确认门**：结果确认后 `PUT /drama/episodes/:episodeId/data` 落库（data.episodes=片段数组）。

---

## 9. 片段视频（步骤 12，逐片段循环）+ 合成

### 提交前（默认 reference_image 模式）
1. 参考装配：复制 `workflowStore.episode.utils.ts:799-1278` buildUniversalReferenceRequest，按优先级组装 `referenceImageUrls`：
   衍生尾帧(仅isDerivative) > 分镜首帧(useReferenceAsFirstFrame) > 分镜附件图(!<ref>) > 角色(头像avatarImages[0]+形象照fullBodyImages[0]回退多视图+@<portrait>标签) > 场景imageUrls[0] > 衍生上一视频(referenceVideos[0])；参考音频 ttsSpeakerId→referenceAudios+referenceAudioMap。
2. prompt 加工链：convertPromptToHtml 标签转换 → buildCharRef 注入[图N]/[音频N] → actingPrefix → withVisualStyleSuffix（源 `workflowStore.episode.video.ts:375-523`）。
3. 出口硬校验：characters/scenes 为空但提示词残留【角色：/【场景：→ 阻断提示。
4. IR 预热（仅模型 supports.context_ir）：`POST /episode/:id/minimaxh3-ir-preprocess` `{videoPrompt, model, duration?, ratio?, firstFrameUrl?/referenceImageUrls?, reprocess?}` → `{status:'cached'|'processing'|'skipped'}`；失败不阻断。

### 提交（async 恒 true）
| 端点 | body | 响应 | preview |
|---|---|---|---|
| `POST /episode/:id/video-with-references`（有参考时） | `{videoPrompt, referenceImageUrls[], model(=referenceModel：episode.model 支持 reference_image 用之否则回退首个 supports.reference_image), ratio(=项目画幅), duration(=min(Σshot.duration, maxEpisodeDuration)), resolution(episode.videoResolution 默认'480p'), referenceVideos?, referenceAudios?/referenceAudioMap?, derivativeFirstFrames?(H3衍生), episodeNumber, episodeIndex, async, projectId}` | 含 `taskId`（或 jobId） | ✅ |
| `POST /episode/:id/video`（零参考回退） | `{videoPrompt, model, duration, ratio, resolution, episodeNumber, episodeIndex, async, projectId}` | 同上 | ✅ |
| `POST /episode/:id/video-with-frames`（首尾帧模式，可选） | `{videoPrompt, firstFrameUrl, lastFrameUrl?, model, generateAudio(=模型supports.generate_audio), ratio, duration(episode.videoDuration\|\|5), resolution, async, projectId}` | 同上 | ✅ |

- 源：`episodes.controller.ts:758,1152,1310`；前端 `episodeApi.ts:466,491,532`
- ⚠️ 远端视频 URL 是公网地址，参考视频**不要**换 asset://（火山判 500）。

### 轮询（两阶段）
1. 提交响应有 taskId → 直接阶段2；只有 jobId → `GET /queue/job/:jobId` 轮询（3s，workerSleep）从 `progress.taskId`/`result.data.taskId` 挖远端 taskId。
2. `GET /episode/:id/video-task/:taskId?modelId&projectId&episodeNumber&episodeIndex&resolution&referenceMode`（10s 间隔，workerSleep，上限约3h）：`status ∈ completed/success/succeeded/done` 且 `videoUrl` 存在 → 完成，写 episode.generatedVideoUrl + generatedVideoAssetId；failed/timeout → 失败可重试。取消：`POST /episode/:id/video-task/:taskId/cancel`。
- 源：`episodeApi.ts:680`；轮询逻辑参照 `workflowStore.episode.video.ts:1284,2206`

### 合成
- `POST /episode/compose` ❌preview：`{segments:[{videoUrl}], projectId}` → `{videoUrl}`（ffmpeg 拼整集，5min 超时）；写 episode data `composedVideoUrl`。

---

## 10. 项目与保存端点（贯穿全程）

| 端点 | body | 说明 | 源 |
|---|---|---|---|
| `POST /projects` | `{id*(前端uuid), name*, category:'drama', type:'script', aspect_ratio:'9:16'}` | 建项目（id 原样落库） | `projectSyncRaw.ts:84` |
| `POST /drama/episodes` | `{project_id*, episode_number:1, title:'第1集'}` | 建分集行，返回 episodeId | `projectSyncRaw.ts:450` |
| `PUT /projects/:id/data` | `{category:'drama', data:{...PROJECT_DATA_FIELDS}}` | **data 列全量替换**（先读合并再写） | `projectSyncRaw.ts:137` |
| `PUT /projects/:id/assets/bulk` | `{assets:[{id*, category*, asset_key*, episode_number?, data*}]}` | **权威保存+差量软删**，响应 `{assets,idRemap}`，409 重试 | `project-assets.controller.ts:81` |
| `PUT /drama/episodes/:episodeId/data` | `{data:{...EPISODE_DATA_FIELDS, episodes:[...]}, expectedVersion?}` | 片段数据，乐观锁 409 重试 | `workspace/project-sync/controllers/drama-episode.controller.ts:103` |
| `GET /projects/:id/assets/list?categories=character,scene,prop` | — | 按行读资产（a.data 即实体 JSON，按 orderIndex 排序） | `workflowStore.sync.load.ts:238` |
| `GET /projects/:id/data?category=drama` | — | 项目全局数据 | 同 :307 |
| `GET /drama/episodes?project_id=` | — | 分集列表（建 episodeIdMap） | 同 :324 |
| `GET /drama/episodes/:episodeId` | — | 分集数据（含 episodes 片段数组） | 同 :358 |
| `POST /projects/:id/image-assets/resolve` | `{asset_ids:[...]}` | assetId→URL 还原 | 同 :95 |
