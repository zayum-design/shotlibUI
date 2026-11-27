## 1. 任务面板可见性协议（llm-tasks）

pilot 任务面板 = creator `useTaskQueueStore` + 每次打开合并后端 `creator_llm_tasks` 表。
你是「页面外执行者」，要让任务可见必须自己写这张表。⚠️ **这张表按会员隔离**：
`creator_llm_tasks.user_id` = 建单时的登录会员；列表 / 单条 / 更新 / 删除都只认属主
（用他人任务 id ⇒ 403「无权操作此任务记录」）。⇒ **必须用项目属主账号建单**，否则用户在面板里
看不到 agent 的任务；会员被删除时其任务行会被一并清除。

- **提交即建单**：`POST /api/creator/llm-tasks`
  ```json
  {
    "project_type": "drama",
    "project_id": "<projectId>",
    "sub_id": "<片段 id（仅片段级任务：视频 / IR / 合成）>",
    "task_type": "<creator 口径类型>",
    "task_name": "<与 pilot 同名，如 生成视频: 雨夜告白>",
    "model_id": "<模型 id>",
    "request_data": { "jobId": "...", "episodeId": "..." }
  }
  ```
  可传字段全集：`project_type`（必填）/ `project_id?` / `sub_id?` / `task_type`（必填）/ `task_name?`
  （超 255 字符会被截断）/ `prompt?` / `request_data?` / `model_id?` / `credits_used?`；
  多传其它字段直接 400。
  task_type 用 creator 口径（pilot 各步骤实际写入后端的值）：
  `script-generate` `script-review` `script-parse` `character-avatar` `character-views`
  `character-portrait` `scene-image` `prop-image` `episode-generate` `episode-video`
  `minimaxh3-ir` `episode-compose`。
- **任务名与 pilot 页面同款**（面板里两端条目长得一样；⚠️ 没有叫「生成片段视频」的任务名）：
  `生成剧本: <话题>` / `校验审阅剧本` / `修改剧本` / `解析剧本` / `生成角色头像: <角色名>` /
  `生成角色全身照: <角色名>` / `生成角色形象照: <角色名>` / `生成场景图片: <场景名>` /
  `生成道具图片: <道具名>` / `生成片段（第N/M批）`（单批为 `生成片段`）/ **`生成视频: <片段标题>`** /
  `IR优化: <片段标题>`（命中缓存改名 `IR复用: <片段标题>`）/ `合成整集视频`。
  多集托管时在名字前加集号（如 `第2集 生成视频: 片段3-1`），便于在面板里分辨是哪一集的任务。
- **终态即回写**：`PUT /api/creator/llm-tasks/:id`
  `{status:"completed"|"failed"|"cancelled", error_message?, duration_ms?, response_data?, resource_urls?}`
  （`status` 只接受 `running / polling / completed / failed / cancelled`）。成功任务把产物 URL 放
  `response_data` / `resource_urls`（面板历史可点开资源）。
- request_data 里务必带 `jobId` / `videoTaskId`（有则带）——前端据此判「可恢复」。
- ⚠️ **拿到远端 ID 后要回写**（2026-11-16 强调）：提交成功后立刻
  `PUT /api/creator/llm-tasks/:id {request_data:{videoTaskId, jobId}}`
  （⚠️ **2026-11-21 起后端 `request_data` 已改为「合并」语义**——
  `creator-llm-task.service.ts` 现在是 `{...旧值, ...新值}`，**不再整列覆盖**
  ⇒ 只回写这两个字段是安全的，不必先 GET 全量 metadata；旧的「必须以条目最新 metadata
  为底合并」口径已作废）。
  不回写的后果：① 后端视频防重的第二层（running 行携带的远端 `videoTaskId`）拿不到远端 taskId；
  ② 刷新后前端判「页面刷新，任务中断（不可恢复）」⇒ 已出片的片段拿不回。
  视频任务行的硬口径（后端 `checkDuplicateVideoTask` 就是按这个找行的）：**`task_type='episode-video'`**、
  **顶层 `sub_id=片段 id`**、running / polling 状态、`request_data.videoTaskId`（见坑 #9）。
- ✅ **兜底查单**（2026-11-21）：`GET /api/creator/llm-tasks/:id`（**按 id 查单条任务行**，
  `ParseIntPipe` 要数字 id）⇒ 队列 job 被 `removeOnComplete`/Redis 抖动清掉后
  `/queue/job/:jobId` 返 404 时，改查本接口拿终态与产物（步骤 12 第 6 条用得上）。
- ✅ **兜底找回 jobId**（2026-11-26 补；断点续跑时 runner 进程被杀、jobId 丢失用）：
  `GET /api/creator/queue/jobs-by-project/:projectId?episodeNumber=<集号>` → 本人本项目最近 50 条任务
  `{jobId, name, state, timestamp, finishedOn, failedReason, result}`（按 进行中 > 排队 > 已完成 > 已失败、
  再按提交时间倒序）；片段级可用 `GET /api/creator/queue/job-by-episode/:episodeId` 直接拿该片段最新的 job。
  两者都**只返回本人任务**，匹配不到 ⇒ 404。
- ⚠️ 抽屉里的**文本任务「重试」目前是空壳**（2026-11-14 核查结论：方案已设计但**未实施**），
  不要把它当成「任务已恢复」的信号——恢复要 agent 自己重跑生成端点 + 回写终态 + 回写业务数据。
- **已知显示口径（向用户说明，勿当故障）**：任务面板合并后端行时，会把「非本页发起的在途行」
  显示为「页面刷新，任务中断（cancelled/failed）」——这是前端对陌生 running 行的既有映射。
  行名/模型/时间是准的；你回写 completed 后再次打开面板即显示正常完成。

## 5. 统一分集数据契约（每步落库都用）

### 5.0 项目数据写入铁律（`PUT projects/:id/data` = **整列替换** ⇒ 必须全量带）

> **2026-11-16 实测事故**：skill 在步骤 11/12 用残缺载荷写项目数据（只带 videoModel 等少数字段），
> 把 `era`（故事背景）与 `relationshipNetwork`（关系网）**写成 null** ⇒
> 「故事背景、关系网空白」。**API 日志证据**：20:17 agent 写入了 era+关系网（有值），
> 20:27 步骤 11 再写一次（era=NULL, rel=NULL）⇒ 被覆盖清空。

**每次写项目数据都必须 read-modify-write 全量**：

```bash
# ① 先读回现值（剥层后 res.data.projectData.data —— 双层！）
GET {BASE}/api/creator/projects/:id/data?category=drama
# ② 在读回值上只改本次要改的字段，其余原样保留
# ③ 全量写回（PROJECT_DATA_FIELDS 全量，一个都不能少；pilot 18 项 / creator 19 项（多 musicPrompts））
PUT {BASE}/api/creator/projects/:id/data
{"category":"drama","data":{ ...PROJECT_DATA_FIELDS 全量... }}
```

| 字段 | 谁产生 | 别人写时你要怎么办 |
|---|---|---|
| `creationMode` / `genre` / `agentType` / `subStyle` / `subStyleHint` / `artStyle` / `artStylePromptHint` / `skills` / `episodeMaxDuration` | 步骤 0.5 锁定 | **原样回写**（锁定值） |
| `textModel` / `imageModel` / `videoModel` | 启动确认锁定 | 原样回写（只在对应步骤更新） |
| **`era`（故事背景）** | 步骤 5 解析 | **原样回写**（步骤 5 之后任何一步写项目数据都不能丢） |
| **`relationshipNetwork`（关系网）** | 步骤 5 解析 | **原样回写**（同上） |
| `sceneModel` / `eraModel` / `voiceModel` / `audioAssets` | PC 端 / 别的端 | **原样回写**（漏了 = 清空别人的数据） |
| `musicPrompts`（音乐提示词记录） | §5.4 配乐 | **原样回写**（pilot 白名单 18 项里没有它，但 creator 有 ⇒ 按 19 项写；漏了 = 配乐记录与 `promptId` 线索丢失，§5.4 的 `recover-by-prompt` 就用不上了） |

- ⚠️ **漏一个字段 = 物理删除该字段**（后端 `saveProjectData` 直接覆盖 `data` 列，不做合并）；
- ⚠️ 写完**读回自检**：步骤 5 之后 `era` / `relationshipNetwork` 必须非空，
  锁定值（agentType/artStyle/genre/creationMode/skills）必须还在；
- ⚠️ **项目数据写入也有乐观锁**（服务端内部版本号，请求侧带不了版本）：并发写同一个项目时后端返回
  409「数据已被其他会话修改，请刷新后重试」⇒ 同样「重读 → 在读回值上改 → 重写」，最多 3 次。
- ⚠️ **浏览器开着会反杀**（memory: db-restore-vs-open-frontend）：PC/pilot 页面开着时，
  页面会用自己内存里的旧值整列写回，把 agent 刚写的值覆盖 ⇒ 交付前提醒用户**刷新页面**。

### 5.0.1 分集数据契约

`PUT /api/creator/drama/episodes/:episodeId/data`：
```json
{ "data": { "currentStep": <N>, "topic", "summary", "isEnding": false,
            "episodes": [...], "isSimplifiedMode": false,
            "previousEpisodeScript", "previousEpisodeSummary", "previousEpisodeFragments",
            "activeCharacterIds": [...], "activeSceneIds": [...], "activePropIds": [...],
            "composedVideoUrl": "" },
  "expectedVersion": <version> }
```
- 版本来自 `GET /api/creator/drama/episodes/{episodeId}` → 响应 `episodeData.version`；
  保存响应回 `version`，后续带上。
- ⚠️ **后端是整列全量替换**（不是字段合并）⇒ **白名单字段必须一次带全**，
  漏一个就被物理删除（历史事故：漏 `previousEpisodeScript` ⇒ 续集衔接上下文消失）。
  白名单 = `currentStep/topic/previousEpisodeScript/previousEpisodeSummary/previousEpisodeFragments/
  summary/isEnding/episodes/isSimplifiedMode/activeCharacterIds/activeSceneIds/activePropIds/
  composedVideoUrl`。
  ⚠️ `previousEpisode*` 与 `isSimplifiedMode` 是 **PC 侧写入、agent 侧只透传** ⇒ 载入时读出来、
  保存时原样回写，**不要自己编**。
  ⚠️ `currentStep` 是「创作流程走到第几步」的 UI 索引，PC 与 pilot 粒度不同 —— 双端共用同一列，
  以最后一次写入方为准，agent 不要把它当业务判据（断点判定用 §6 的数据口径）。

### 5.1 片段清空语义（2026-11-15 根治，**极易踩**）

| 写法 | 后端行为 |
|---|---|
| `episodes: [...]`（非空） | replace —— 用新数组替换该集片段 |
| `episodes: []`（空数组） | **keep —— 什么都不删**（旧语义是物理删除整集片段，生产事故：第 1 集 12 片段被删） |
| `data.episodesIntent: 'clear'` | **clear —— 显式清空该集全部片段** |

⇒ **要清空某集片段（重做分解 / 重置该集），必须显式传 `episodesIntent:'clear'`**；
沿用 `episodes: []` 现在是**空操作**（静默不生效）。

### 5.2 409 冲突处理（重试 ≠ 盲写）

- 409 = 乐观锁冲突（别人先写了；文案形如「分集数据已被其他会话修改（当前版本 vN，你的版本 vM），请刷新后重试」）。**每次重试前必须重新 GET 读回版本号**，
  拿旧版本硬撞必然再 409（**不能拿同一个 expectedVersion 连试 3 次**）。
- ✅ **2026-11-21 起 409 是「无副作用」的失败**（后端已把分集数据保存改成**单事务**：
  先校验 `expectedVersion` → 再同步片段行 → 再写 `episode_data`，三步同事务、失败整体回滚）
  ⇒ 上面这套「刷新版本号再重试」现在**第一次是安全的**（此前是拿旧载荷盲写，
  409 时片段行已被覆盖 ⇒ 该集片段变空且无法自愈）。
- 重试前**自证载荷归属**：读回 `episodeData.data.topic` 与要写的 topic 一致才继续；
  不一致 ⇒ **立即放弃并上报**，禁止把 A 集的载荷写进 B 集。
- 非 409 错误（400 参数错 / 500）**不重试**，直接上报。
- 最多 3 次，每次都要带刷新后的 `expectedVersion`。
- ⚠️ **`expectedVersion` 不传 = 不校验**（不会 409）⇒ agent 必须**每次都带**，
  否则会盲写覆盖别人的改动。

## 5.3 场景 / 道具删除（**续作模式**里用户点名「删掉某个场景/道具」时走本节）

pilot 的 14 步**没有删除动作**（只有生成），但续作模式允许用户点名删除 ⇒ agent 按下面
**4 步**做（与 PC 侧 `workflowStore.removeScene/removeProp` 同口径）：

1. **跨集引用检查**（先做，防止删了别的集还在用）：
   - **扫描文本集要与后端同口径**（`workflow/utils/assetUsageCount.ts`）：分镜正文 +
     分镜参考图提示词 + `rawReferencePrompt` + 首/尾帧提示词 + 片段简介 + `videoPrompt`，
     **主体清单命中也算引用**；
   - 其余集：优先读本地缓存，缓存缺失则回退 `GET /api/creator/drama/episodes/:episodeId`；
   - 场景按 **id** 精确匹配（`scene-id="{id}"`）；**道具按名字**匹配
     （`【道具:名字】` / `!<ref …>名字</ref>`，兼容全角冒号）——道具 URL 会漂移，**名字才是稳定身份**；
   - 检查异常时**按「有引用」保守处理**（不许删）。
2. **删除**：`DELETE /api/creator/projects/:id/assets/item?category=scene|prop&asset_key=<资产id>&episode_number=0`
   → `{success:true, message:'资产已删除'}`（他人项目 ⇒ 403「无权操作此项目」）。
3. **全池 `PUT assets/bulk` 重写**（坑 #1、#92：必须带全池，否则软删他集行；body 结构见步骤 6「全池落库」）。
   ⚠️ **必须先把被删条目从内存池里剔除再提交**：`assets/bulk` 现在**能复活软删行**
   （坑 #33）⇒ 若仍带着刚删的那条提交，行会被复活 ⇒ **删除等于没删**。
   ⇒ 提交后**复查** `assets/list` 确认该行确实消失。
4. **分集数据全量写回**（§5.0.1 白名单一次带全）：把该 id 从 `activeSceneIds`/`activePropIds` 移除，
   并把**片段级** `episodes[i].subjects` 里对应的条目清掉（⚠️ `subjects` 挂在**片段**上，
   不在 §5.0.1 的分集数据白名单里 ⇒ 靠 `episodes` 数组带回去；**只删 kind 匹配的条目**，
   **不要清空整个数组**——清空会让装配层从「IR 清单路径」切回「分镜文本兜底反解」，
   参考图整批丢失；**删到只剩最后一个主体时要保留**它，PC 侧同样不清空到 0）。

⚠️ **不要**在片段里删引用（片段提示词里的 `【道具:名】` 仍能按名字兜底绑定），
但要告诉用户「该道具已从清单移除，历史片段仍保留引用标注」。

## 5.4 配乐 / 音乐（**pilot 14 步之外**，用户明确要「带配乐的短剧」时才做）

> **pilot 的 14 步里没有音乐环节**（`pilot/steps/` 无 StepMusic；`PROJECT_DATA_FIELDS` 里的
> `audioAssets` 只用于**原样回写**）。⇒ 配乐是**可选扩展**，做完不改变 14 步的完成判定。

> ⚠️ **SaaS 专属**：音乐模型同样只认会员自备配置（`SUNO_API_KEY`，或 ComfyUI 音乐所需的
> `COMFYUI_BASE_URL`）——没填则对应音乐模型不可用，先按 §0.5.1 核对。

**A. 音乐接口（后端共 9 个路由，下表列全部 9 个；路径以 `music-processing.controller.ts` 为准）**

| 方法 | 路径 | 关键字段 |
|---|---|---|
| GET | `/api/creator/music/models` | —（`{models:[{id,name,maxDuration,creditPrice}]}`） |
| GET | `/api/creator/music/prompt-types` | —（9 类配乐目录：opening/suspense/conflict/emotion/triumph/melancholy/warm/reveal/ending） |
| POST | `/api/creator/music/prompts` | `model` + `creationMode/genre/agentType/subStyle/artStyle/summary` + **`eraName/eraYear/eraLocation/eraCulture/eraSocial`** + **`plotBeats`** + `targetModel?`/`customPrompt?`；响应含 `requestText`（**用户段原文**，`fullText` 仅供排障） |
| POST | `/api/creator/music/prompts-stream` | 同上（SSE：`reasoning`/`content`/`done`/`error`；`done` 事件带 `requestText`） |
| POST | `/api/creator/music/prompt-preview` | 同上 ⇒ `{requestText, fullText}`，**预览将要发给文本模型的提示词**（调参/排障用，不必提交） |
| POST | `/api/creator/music/generate` | `prompt`(必填)/`model`/`duration`/`seed`/**`targetModel`**/`bpm`/`keyscale`/`language`/`projectId` |
| GET | `/api/creator/music/tasks/:taskId` | — |
| GET | `/api/creator/music/download` | query `path`（**必须 `/uploads/` 前缀相对路径**，禁 `..`/`//`）、`filename`、`inline=1` |
| POST | `/api/creator/music/recover-by-prompt` | `{promptId, modelId?, projectId?}` ← **队列丢单的兜底**（2026-11-21 新增） |

**B. ⚠️ 提示词族必须与模型族匹配（硬铁律，违反后端直接报错）**

| 目标模型 | 提示词形态 | 后端行为 |
|---|---|---|
| ACE-Step 系（`ace-step-1.5-xl-sft`） | **一句话流 tags**（6+1 维） | 走 tags 体检（`music-tags-guard.ts`） |
| MiniMax Music 3（`minimax-music3-t2m`） | **结构化 caption**（`Global Metadata:`/`Mood:`/`Instruments:`/`Vocals:`/`Production:` 五维） | 缺任一维度 ⇒ **直接 throw**：「提示词格式与 MiniMax Music 3 不匹配（缺少维度：X、Y）。MiniMax 需要结构化 caption（Global Metadata/Mood/Instruments/Vocals/Production），请在音乐配乐弹窗里用 MiniMax 模型重新生成音乐提示词后再生成。」（`music-processing.service.ts:348-352`，按 code 判定，别按文案关键词猜） |

⇒ **`targetModel` 必传**；模板由后端按模型族分派（`music-prompt.service.ts` 的 `isMinimaxTarget`）。
⇒ **切换音乐模型后必须重新生成提示词**，不许拿旧模型的提示词直接生成。

**C. 配乐内容必须贴本集戏**：`era*`（步骤 5 的 `era`）+ `plotBeats`（步骤 11 的片段标题+简介）
都要传 ⇒ 通用桥段式配乐是最常见的差评点。

**D. 轮询与兜底**（⚠️ 三段式，别只查一处）：
1. `generate` → `{jobId}` → `GET /api/creator/queue/job/:jobId` 轮询；
2. **提交成功后立刻把远端任务 ID 回写 llm-tasks 行**：`PUT /api/creator/llm-tasks/:id
   {request_data:{remoteTaskId:<远端 task id>}}`（§1 口径：后端 `creator-llm-task.service.ts`
   走 `remoteTaskId` 字段，前端「可恢复」判定也只认它）⇒ 不回写 ⇒ 刷新后音乐任务被判
   「不可恢复」；
3. **队列记录被清理（404）时**：先 `GET /api/creator/llm-tasks/:id` 取回终态与
   `remoteTaskId`，再用 `POST /api/creator/music/recover-by-prompt {promptId}` 取回产物
   （⚠️ `promptId` 是 **ComfyUI 的 prompt_id**，只能从队列 job 的返回体 / 任务行里拿
   ——`/music/prompts` 与 `/music/generate` 的响应体里都没有它）；
   **两处都取不到 ⇒ 明确报错结束，不要无限重试**。

**E. 落库**：产物进项目级 `audioAssets`（+ `musicPrompts`）⇒ 按 §5.0 的**全量写入铁律**一起带。
⚠️ **`musicPrompts` 只在 creator 的 19 项白名单里，pilot 的 `saveProjectData`（18 项）不带它**
⇒ pilot 页面下一次保存会把 `musicPrompts` **整列清空** ⇒ 写回时必须带上（后端不校验字段，
多写无害）。

