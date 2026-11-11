---
name: pilot-auto-run
description: 执行型 skill——(A 新建模式)给一个大模型话题，完全按 pilot（creator 内 /pilot 模块）的 14 步流程自动做完一整集短剧（建项目→选项→剧本生成→剧本分解→逐角色头像/多视图/形象照→逐场景→逐道具→关系网/故事背景确认→片段分解→逐片段视频生成(含 PC 同款片段衍生/视频延长)→整集合成→合并预览连看片段)，全程零人工干预；(B 续作模式)罗列当前系统全部项目→打开项目继续创作→选择进入的分集→按该集进度自动询问下一步做什么→可全部托管(零询问跑完剩余步骤)。两种模式所有进度按 pilot 同款契约落库，打开 /pilot/:projectId 即可看到同步更新，任务面板可见全部任务。当用户说「按 pilot 流程自动做一部剧/给这个话题跑完全流程/无人值守做短剧」时用新建模式；当用户说「打开项目继续创作/接着做/把上次那部做完/列一下有哪些项目/做下一集」时用续作模式。
---

# pilot-auto-run：按 pilot 全流程自动做剧（无人值守执行手册）

本 skill 的执行者是一个**大模型 agent**（如 Claude Code）。你扮演 pilot 向导的「自动用户」：
直接调用 pilot 前端所用的同一套后端 API，按 pilot 的 14 步顺序执行，并按 pilot 的
落库契约（项目数据 / 资产池 / 分集数据 / llm-tasks）写入后端。执行期间用户打开
`/pilot/:projectId` 能看到每一步的同步更新；打开任务面板能看到任务条目。

## 模式分流（先判模式，再动手）

本 skill 有两种模式，**先判模式**再执行对应流程：

| 模式 | 触发信号 | 入口流程 | 参数来源 |
|---|---|---|---|
| **新建模式** | 用户给了一个**话题**（"用 X 做个短剧"） | §「输入与启动确认」→ §4 14 步 | 全部由用户逐项确认 |
| **续作模式** | 用户提到**已有项目/继续/接着/上次那部/做下一集/列一下项目** | §3 续作模式（列项目 → 打开项目 → 选分集 → 问下一步 → 可托管） | **从已有项目/分集数据继承**，缺失才问 |

- 两者都出现（"打开这个项目接着做，另外再开一个新剧"）→ **先续作**，续作交付后再走新建模式。
- 续作模式的**执行细节**与新建模式完全共用 §4 14 步 / §5 分集数据契约 / §2 装配保真 /
  §1 任务面板——差别只在「入口怎么来、用哪些参数」。
- 续作模式会**问一次**下一步做什么（§3.4 D 步）；用户说「全部托管」则该次询问自动跳过，
  直接零询问跑完（§3.5 E 步）。

## 输入与启动确认（新建模式专用；续作模式见 §3）

> 续作模式**不走本节**：环境仍需确认一次，模型 / 画幅 / 分辨率 / 步骤 1-3 选项 / 话题
> 一律**从已有项目与分集继承**（见 §3.2 B 步），不要在续作时把这些问题重新问一遍。

必需输入：**话题（topic）**。
对话顺序固定为：①环境 → ②三模型 → ③画幅/分辨率 → ④步骤 1-3 选项 → ⑤衍生策略/项目名 →
⑥输入话题；话题给出即开跑，之后全自动（见文末「确认完成即全自动」）。
启动前向用户确认（或按用户指令直接采用）：
1. **目标环境**（后端 Base URL）：
   | 环境 | 后端 | 前端 |
   |---|---|---|
   | dev（默认） | `http://localhost:3001` | 5175 |
   | build | `http://localhost:3002` | 5176 |
   | stable | `http://localhost:3003` | 5177 |
2. **默认模型选择（必选，确定后全程锁定）**：环境确定后立即 `GET /api/creator/models`，
   按 type 分组列出可选模型（标注 recommended/能力位），让用户**逐一确认文本/图片/视频
   三个默认模型**（可各选一款；用户不挑则取 `recommended ?? 该组第一项`，但必须向用户
   报出最终选定值并获得确认）。**模型一经确定全程锁定**——`textModel`（步骤 4/5/11 的
   剧本生成/校验/分解/片段分解）、`imageModel`（步骤 6/7/8 的头像/多视图/形象照/场景/道具）、
   `videoModel`（步骤 12 全部片段视频，同步到本集所有片段）三个变量贯穿 14 步，
   中途不得更换、不得回退 recommended、不得按片段切换；projectId 级别的所有落库
   （projects/:id/data 的 textModel/imageModel/videoModel）与提交 body 的 model 字段
   一律用这三个锁定值。
3. **画幅与分辨率（必选，同样全程锁定）**：
   | 变量 | 选项 | 默认 | 用途 |
   |---|---|---|---|
   | aspectRatio | 9:16 / 16:9 / 1:1 / 4:3 | 9:16 | 建项目 `aspect_ratio`、装配与提交 body 的 `ratio`、状态查询 query |
   | videoResolution | 480p / 720p / 1080p | 480p | 步骤 11 片段默认值、步骤 12 全部片段 `resolution`（含状态查询 query）、衍生片段分辨率继承 |
   一并报出请用户确认；确认后锁定，全链路一律用这两个值，中途不得变更。
4. **步骤 1-3 选项逐项对话确认（必选）**：pilot 步骤 1-3 的每个选项都列出默认值，
   逐项请用户确认或改选，确认值即锁定：
   | 选项 | 选项来源 | 默认值 |
   |---|---|---|
   | 创作模式 creationMode | 固定三选一：drama 付费短剧（强钩子强反转，单集1-2分钟）/ story 故事短片（完整叙事闭环）/ mood 氛围情绪短片（弱剧情） | drama |
   | 剧本类型 genre | `GET /api/creator/script/genres` 列表（id+name） | 列出请用户挑，不挑取第一项 |
   | 风格三要素 agentType/subStyle/artStyle | `GET /api/creator/script/agent-types`（每项含 subStyles/artStyles 子列表与 promptHint） | agentType 取 recommended/第一项；subStyle/artStyle 列出请用户挑（含 promptHint 说明），不挑取第一项；选中后同步记下 subStyleHint/artStylePromptHint |
   | 技能 skills | 固定清单 character/scene/dialogue/plot | 全选（告知用户可删减） |
   | 单集时长上限 episodeMaxDuration | 15 / 30 | 15 |
5. 项目名称（默认：`auto-{话题前12字}-{日期}`）。
6. **衍生策略**（可选，默认 `none`）：
   | 值 | 语义 |
   |---|---|
   | `none`（默认） | 不衍生，片段分解产出多少片段就生成多少 |
   | `last` | 仅对最后一个片段一键衍生 1 条 5s 延续片段 |
   | `all` | 每个片段生成视频后各衍生 1 条 5s 延续片段 |
   | `N,M,...` | 对指定序号（1 起，按可见列表位置）的片段衍生 |
   用户指令含「延长/续拍/衍生」或明确指定片段号时按上表执行，否则 `none`。

**确认完成即全自动**：以上 1-6 项确认完毕、话题给出后，进入全自动阶段——你**不再向用户
发起任何询问**，连续执行步骤 1-13 直到整集合成完成。中途失败走重试/容错/断点续跑自恢复；
只有不可恢复错误（重试耗尽仍失败、衍生链断且前序无法重出）才暂停并向用户上报现状与已落库进度。

## 铁律（违反即返工）

1. **只调 API，零代码改动**：不改 backend、不改前端；所有行为用既有 HTTP 接口完成。
2. **不得重启任何服务**（dev.sh/build.sh 都由用户自己管）；你只发 HTTP 请求 + 读日志/库做只读验证。
3. **完全按 pilot 流程与契约**，不得自创捷径（如跳过参考装配直接文生视频）。装配逻辑必须
   **复用 pilot 源码**（见「参考装配保真方案」），禁止凭印象重写。
4. **强日志**：每一步打「决策链/状态流转/落库键/轮询计数」日志；轮询必须能区分排队/执行/终态。
5. **二次核查**（开发铁律）：交付前逐项核对——(a) 落库字段与 pilot 白名单一致；
   (b) 打开 /pilot/:projectId 的断点推断（deriveProgress 口径，见下文）能到达步骤 12；
   (c) 任务面板条目齐全且终态正确。
6. **断点续跑**：任一步失败可整体重入——先读后写（先 GET 现状，缺什么补什么），幂等不重复生成。
7. 对话与文档一律中文。
8. **续作模式默认不重做已有产物**：已有视频 / 已有图 / 已有剧本一律跳过（幂等）；
   只有用户明确点名「重做/重新生成 X」才动那**一个**对象，其余保持不动。
9. **续作模式的参数一律继承**：模型 / 画幅 / 分辨率 / 风格选项 / 话题从项目与分集数据读，
   禁止在续作时另起一套新参数（否则同一部剧前后两段规格不一致）。

## 0. API 客户端约定

```bash
BASE=http://localhost:3001        # 按环境替换
AUTH="Authorization: Bearer pilot-local"   # 开源版 guard 直通，任意非空 token 即可
CT="Content-Type: application/json"
```

- **响应双层包装**（memory: response-wrapper-double-layer-pitfall）：
  后端统一返回 `{code,message,data:{success,data,...}}`。
  剥层算法：json 含 `code` 且 `data!==undefined` → payload=json.data；
  payload 含 `success` 字段 → `{success:!!success, data:payload.data}`；
  payload 无 `success`（数组或裸对象）→ 视为成功直返。
  ⚠️ `GET /api/creator/llm-tasks` 的内层是 `{success,data,total}`，剥一次后 `data` 即数组。
- 所有生成端点一律 `async:true`（入队返 jobId）；超时放宽：剧本/解析 10 分钟，形象照 5 分钟，
  其余 3 分钟；同步阻塞等待禁止（浏览器 120s 陷阱的 agent 版——长轮询一律后台轮询循环）。

## 1. 任务面板可见性协议（llm-tasks）

pilot 任务面板 = creator `useTaskQueueStore` + 每次打开合并后端 `creator_llm_tasks` 表。
你是「页面外执行者」，要让任务可见必须自己写这张表：

- **提交即建单**：`POST /api/creator/llm-tasks`
  ```json
  {
    "project_type": "drama",
    "project_id": "<projectId>",
    "task_type": "<creator 口径类型>",
    "task_name": "<与 pilot 同名，如 生成片段视频: 雨夜告白>",
    "model_id": "<模型 id>",
    "request_data": { "jobId": "...", "episodeId": "..." }
  }
  ```
  task_type 用 creator 口径：`script-generate` `script-review` `script-parse`
  `character-avatar` `character-views` `character-portrait` `scene-image` `prop-image`
  `episode-generate` `episode-video` `minimaxh3-ir`。
- **终态即回写**：`PUT /api/creator/llm-tasks/:id` `{status:"completed"|"failed", error_message?, duration_ms?}`。
  成功任务把产物 URL 放 `response_data` / `resource_urls`（面板历史可点开资源）。
- request_data 里务必带 `jobId` / `videoTaskId`（有则带）——前端据此判「可恢复」。
- **已知显示口径（向用户说明，勿当故障）**：任务面板合并后端行时，会把「非本页发起的在途行」
  显示为「页面刷新，任务中断（cancelled/failed）」——这是前端对陌生 running 行的既有映射。
  行名/模型/时间是准的；你回写 completed 后再次打开面板即显示正常完成。

## 2. 参考装配保真方案（步骤 12 关键，禁止手抄）

pilot 的视频参考装配是 1200 行逻辑（`contracts/videoAssembly.ts` 的 `buildUniversalReference` +
`video/submitVideo.ts` 的 `planVideoSubmit` + `contracts/prompts.ts`）。**必须原样复用**：

1. 在临时目录（不入库）用 sucrase 把这三个文件转成 JS（creator 的 node_modules 里有 `.bin/sucrase`）：
   ```bash
   npx sucrase app/creator/src/modules/create/drama/pilot/contracts/videoAssembly.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   npx sucrase app/creator/src/modules/create/drama/pilot/video/submitVideo.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   npx sucrase app/creator/src/modules/create/drama/pilot/contracts/prompts.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   ```
   依赖关系：`prompts.ts` / `videoAssembly.ts` 的 `@/` 导入全是 import type（转译即消失，产物零依赖）；
   但 `submitVideo.ts` 有**值导入** `isDerivativeVideoRefMode` from videoAssembly——转译产物里会留下
   `require("@/modules/create/drama/pilot/contracts/videoAssembly")`，必须 sed 改写为
   `require("./videoAssembly.js")`（二次核查点：grep 产物里没有 `@/` 残留才允许运行）。
2. 你的 runner 脚本 `require` 转译产物，得到 `buildUniversalReference` / `planVideoSubmit` /
   `buildGlobalPrompt` / `buildSceneFullPrompt` / `buildPropFullPrompt` 等，**与 pilot 行为逐字节一致**。
3. 提交决策严格走 `planVideoSubmit`：hasReferences → `video-with-references`（body 含
   `videoPrompt/referenceImageUrls/model(=asm.referenceModel)/ratio/duration/resolution/
   episodeNumber/episodeIndex/async/projectId` + 有参考媒体时的 `referenceVideos?/referenceAudios?/
   referenceAudioMap?/derivativeFirstFrames?`）；零参考回退 `video`。
   body 中 `undefined` 字段必须删除；duration 非有限正数时删除。
4. **二次核查**：拿 1 个真实片段跑装配，人工比对输出字段与 pilot 源码注释
   （submitVideo.ts 头部逐字段对照 creator 的说明）一致后才允许批量提交。

## 3. 续作模式：打开已有项目继续创作（列项目 → 选分集 → 问下一步 → 可全部托管）

本节是**续作模式**的完整入口流程。执行细节全部复用 §4 14 步、§5 分集数据契约、
§2 装配保真、§1 任务面板——本节只定义「怎么找到项目、怎么定位分集、下一步做什么、
要不要托管」。

### 3.1 A 步 · 罗列当前系统所有项目

```bash
GET {BASE}/api/creator/projects?status=active&page=1&pageSize=50
```

- ⚠️ **必须翻页**：后端把 drama 项目与 instant 项目**合并后统一分页**（默认 pageSize=20，
  见 `project.service.ts getProjects`），只取第一页会漏项目。逐页取到
  累计条数 ≥ `data.total`、或本页返回空为止。
- 剥层后的形状：`{list:[...], total:N}`（pilot 前端兼容 `items`/`list`/裸数组三种，
  后端实际给 `list`）。
- 过滤 `category==='drama'`（与 pilot 项目列表同口径）。`type==='instant'` 的即时创作
  项目数据在另一套表，pilot 14 步跑不了——照样列出来并标注「即时创作·pilot 流程不适用」，
  用户选中时如实说明并请其改选或改走新建模式。
- 每个项目一行（字段全部取自接口，**不得臆造**）：

  | # | 名称 | 集数 | 画幅 | 更新时间 | 项目 id（前 8 位） |
  |---|---|---|---|---|---|
  | 1 | xxx | 3 | 9:16 | 2026-11-03 21:10 | a1b2c3d4 |

  - 集数取项目行 `episode_count`；为 0 / 缺失时用
    `GET /api/creator/drama/episodes?project_id=<id>` 实测条数兜底（缓存字段可能滞后）。
  - 画幅取项目行 `aspect_ratio`。
- **选中规则**：
  - 用户点名（名称 / 序号 / id 前缀）→ 直接命中；**前缀或名称多命中时列出让用户确认，不猜**；
  - 用户说「你选 / 随便 / 最新的」→ 选 `updated_at` 最新的，并报出选了哪个；
  - 用户说「没做完的 / 要接着做的」→ 选**断点最靠前**的那部（按 3.3 C 步逐集推断，
    优先选 `next` 最小且 >4 的项目；全都做完了则选最近更新的）。
    ⚠️ 判断「哪部没做完」要逐项目探进度（读 projectData + 各分集数据），项目多时**按
    `updated_at` 倒序逐个探**，探到第一个有未完成的即用它，不要一次性把全部项目全探一遍；
  - 托管模式下默认「未完成度最高 + 最近更新」，并报出选择理由。
- ⚠️ **列表有服务端缓存**（`cacheService.setProjectList`，按 member/status/page/pageSize 缓存）：
  刚建的项目可能不在列表里。用户点名的项目列表里找不到时，先
  `GET /api/creator/projects/:id/data?category=drama` 直读验证——能读到就是项目存在、
  只是列表未刷新，如实告知「列表缓存未刷新但项目确实存在」，照常继续。

### 3.2 B 步 · 打开项目（载入项目级数据 + 继承锁定值）

严格复刻 pilot `loadProject`（`pilot/persistence/projectStore.ts`），四个只读请求
（+ 一次图片 URL 还原）：

| 用途 | 请求 | 取值位置 |
|---|---|---|
| 项目全局数据 | `GET /api/creator/projects/:id/data?category=drama` | 剥层后 `res.data = {projectData:{data:{...},version}, episodes:[...]}`；字段在 **`res.data.projectData.data`**（**双层**，直接取 `res.data` 会全 undefined） |
| 资产池 | `GET /api/creator/projects/:id/assets/list?categories=character,scene,prop` | 数组，每行 `data` 即实体 JSON，按 `data.orderIndex` 升序 |
| 分集列表 | `GET /api/creator/drama/episodes?project_id=<id>` | 数组，含 `id/episode_number/title/status/updated_at` → 建 episodeIdMap（集号→episodeId） |
| 模型注册表 | `GET /api/creator/models` | 按 type 分组（能力门控唯一事实源） |

- 资产池分类：`character`→角色（**入池即裁剪**：avatarImages / multiViewImages /
  fullBodyImages 各只留最后一张，pilot `trimCharacterImages` 同口径）、`scene`→场景、
  `prop`→道具。
- **必须还原图片 URL**（pilot `hydrateImageUrls` 同口径，续作模式的关键前置）：
  持久化时角色图片字段被 strip（只留 assetId），`assets/list` 读回来的实体**没有 URL**，
  不还原就没法做步骤 6（头像/多视图/形象照要用参考图 URL）、步骤 7/8、步骤 12 装配。
  收集 assetId：角色三组图片（avatarImages / multiViewImages / fullBodyImages 的 `assetId`）
  + 场景 `imageAssetIds` + 道具 `imageAssetIds` + 片段 `firstFrameImageAssetId` /
  `lastFrameImageAssetId` → `POST /api/creator/projects/:id/image-assets/resolve
  {asset_ids:[...]}` → 响应是 `{assetId: {url, thumbnailUrl, status, ...}}` 的 map，
  **取值的 `.url` 字段**（空串=未还原，当作缺失处理，不要拿空串去提交生成）。
- **继承锁定值**（本模式**不再逐项问用户**，全部从已有数据继承）：

  | 变量 | 来源 |
  |---|---|
  | textModel / imageModel / videoModel | `projectData.data.textModel / imageModel / videoModel` |
  | creationMode / genre / agentType / subStyle / subStyleHint / artStyle / artStylePromptHint / skills / episodeMaxDuration | `projectData.data.*` 同名字段 |
  | aspectRatio | 项目行 `aspect_ratio` |
  | videoResolution | 该集片段 `videoResolution`（**C 步载入分集数据后**取首个非空片段的值）；该集无片段 → 480p |
  | topic / summary | 该集分集数据 `topic` / `summary` |

  - 缺失 / 为空（老项目）→ 兜底：模型取 `recommended ?? 该组第一项`；其余取 pilot 默认
    （creationMode=drama、agentType=realism、skills=character/scene/dialogue/plot、
    episodeMaxDuration=15、aspectRatio=9:16）。**兜底项必须在最终报告逐项列出**
    （哪些是继承的、哪些是兜底的），让用户能发现「这个项目原本没存模型」。
- 载入完成后报一行摘要：
  `项目名 / 集数 / 资产池 角色N(有图M)/场景N(有图M)/道具N(有图M) / 继承的模型·画幅·分辨率`。
- ⚠️ **`PUT /api/creator/projects/:id/data` 是全量替换**（后端 `saveProjectData` 直接用
  载荷覆盖 `data` 列，不做字段合并）：续作时写项目数据**必须把 B 步继承到的全部字段
  一起带上**（PROJECT_DATA_FIELDS 白名单：agentType/artStyle/artStylePromptHint/subStyle/
  subStyleHint/skills/genre/creationMode/textModel/imageModel/videoModel/episodeMaxDuration/
  audioAssets/sceneModel/eraModel/voiceModel/era/relationshipNetwork），只带一两个字段会把
  其余字段清空（老项目的风格/模型就此丢失）。分集数据 `PUT /drama/episodes/:id/data` 同理，
  按 §5 白名单全量写。

### 3.3 C 步 · 列出分集 + 逐集推断进度

对每个分集执行 `GET /api/creator/drama/episodes/:episodeId`：
- 剥层后 `res.data = {episode, episodeData, scenes}`；分集创作数据在
  **`res.data.episodeData.data`**（`topic/summary/episodes[]/activeCharacterIds/
  activeSceneIds/activePropIds/composedVideoUrl/currentStep`）；
  `res.data.episodeData.version` = 乐观锁版本号（**续作写回时必带**，409 重读重试 ≤3 次）。
- 该集剧本：`GET /api/creator/projects/:id/assets/list?categories=script` → 过滤
  `episode_number===该集集号` → 按 `created_at` 升序取**最后一行**的 `data.script`
  （剧本是「每次保存新增一行」，取最后一行 = 最新剧本）。
- 该集角色视图 = 资产池角色按 `activeCharacterIds` 过滤；**字段缺失（老数据）→ 回退全池**；
  场景 / 道具**不按集过滤**（项目级全量，pilot 同口径）。
- **进度推断（与 pilot `deriveProgress` 同口径，判定一律用可见列表
  `episodes.filter(e=>!e.deleted)`）**：

  | 步骤 | 判定条件 |
  |---|---|
  | 4 剧本 | 该集最新 script 行非空 |
  | 5 剧本分解 | 角色数>0 且 场景数>0 |
  | 6 角色 | 全部角色 `fullBodyImages.length>0`（**形象照**，不是头像） |
  | 7 场景 | 全部场景 `imageAssetIds.length>0` |
  | 8 道具 | 全部道具 `imageAssetIds.length>0` |
  | 11 片段分解 | 片段数组非空 |
  | 12 视频 | `composedVideoUrl` 非空 **或** 全部可见片段都有 `generatedVideoUrl` |
  | 1/2/3 选项 | 恒视为完成（继承项目已存值） |
  | 9/10 关系网 / 背景 | 随步骤 5 完成 |

- 展示表：

  | 集 | 标题 | 剧本 | 角色(形象照/总) | 场景(有图/总) | 道具(有图/总) | 片段 | 有视频 | 合成 | 断点 | 建议下一步 |
  |---|---|---|---|---|---|---|---|---|---|---|
  | 1 | 第1集 | ✅ | 3/3 | 8/8 | 2/2 | 6 | 6/6 | ✅ | 已完成 | — |
  | 2 | 第2集 | ✅ | 3/5 | 8/8 | 2/2 | 6 | 4/6 | ❌ | 步骤12 | 生成剩余 2 个片段视频 + 整集合成 |

- **分集选择**：用户点名集号 / 标题 → 直接进；否则列出让用户挑；用户说「你选」→
  选**断点最靠前的那一集**（`next` 最小且 >4 的优先；全完成则选最后一集）。
- 用户要「新增一集」→ `POST /api/creator/drama/episodes {project_id, episode_number: 最大集号+1,
  title:"第N集"}`，然后按下面「空集特例」继续。

### 3.4 D 步 · 按进度「询问下一步做什么」（续作模式唯一一次必问）

**先给事实，再给选项**，让用户一句话回答即可：

```
第 2 集进度：剧本 ✅｜角色形象照 3/5｜场景 8/8｜道具 2/2｜片段 6 个，已有视频 4/6｜整集合成 ❌
断点 = 步骤 12（逐片段视频生成）
建议下一步：把剩下 2 个片段的视频生成掉，再合成整集。
请选择：
 A. 按建议继续（生成剩余片段视频 + 整集合成）      ← 推荐
 B. 只做某一步（说步骤名，如「只补角色形象照」「只做片段分解」）
 C. 重做某一步（说清对象，如「重出第 3 个片段」「重新生成角色小美的头像」）
 D. 全部托管：不再询问，一路跑到本集完成
 E. 换一集 / 回项目列表
```

- **建议下一步映射表**（断点 → 动作 → 完成后落库）：

  | 断点 next | 建议动作 | 完成后落库 |
  |---|---|---|
  | 4 | 生成剧本（沿用项目已存的 genre / 风格 / 模型，话题=该集 topic） | 剧本资产行 + 分集数据 |
  | 5 | 剧本分解（产出角色 / 场景 / 道具） | 资产池全量 bulk + 项目数据 + 分集 activeIds |
  | 6 | 逐角色：头像 → 多视图 → 形象照 | 资产池全量 bulk |
  | 7 | 逐场景生成（每次 4 张候选） | 资产池全量 bulk |
  | 8 | 逐道具生成（每次 1 张） | 资产池全量 bulk |
  | 11 | 片段分解 | 分集 episodes + 项目数据 videoModel |
  | 12 | 逐片段生成视频 → 整集合成 | 分集 episodes / composedVideoUrl |
  | 已完成 | 无需生成；可选：重生成某片段 / 加衍生片段 / 新增分集 | —— |

- **空集特例**（选中的分集既无剧本也无片段——例如刚新增的一集）：断点 = 4，
  但**步骤 0（建项目）跳过**（项目已存在），**步骤 1-3 选项直接用继承值**（不再问），
  从步骤 4 开始跑。
- 选项 B / C 必须是**幂等的单步执行**：先读现状 → 缺则补；用户点名的对象才重做，
  其余一律不动。重做产物后**立刻回写落库**，并把该集进度重新推断一次。
- 用户回答后**立即开跑**，不再追加确认（除非遇到不可恢复错误）。

### 3.5 E 步 · 全部托管（全托管模式）

「全部托管」= 选定分集后**零询问**连续执行到该集完成，失败自恢复，只有不可恢复错误
才暂停上报。与 §「输入与启动确认」末尾的「确认完成即全自动」同铁律。

- **托管范围**（用户一句话可指定；默认如下）：

  | 用户说 | 托管范围 |
  |---|---|
  | 「全部托管」/「你全包」/「自动做完」 | **当前选中的这一集**，跑到整集合成完成 |
  | 「整部剧都托管」/「全剧做完」 | 本项目**所有未完成分集**依次跑（每集从各自断点续跑） |
  | 「所有项目都托管」 | 所有 drama 项目 × 所有分集 |

- 托管期内**禁止**：重启任何服务（dev.sh / build.sh 归用户管）；UPDATE 库里活跃字段
  （开着的前端会把内存旧值写回覆盖，memory: db-restore-vs-open-frontend）；
  改已有片段的视频（默认幂等跳过；重生成必须用户点名）。
- 托管期内沿用全部既有护栏：同片段视频防重（已有 videoUrl 或在途任务则跳过）、
  IR 出错按「建议」改输入侧（≤2 次）、失败重试与降级、llm-tasks 建单与终态回写。
- **多集托管**：每集开始前**重新拉一次资产池**（3.2 B 步口径），避免用旧池 bulk 保存
  把他集行软删；每集跑完输出一句小结，最后给总表。
- 每集小结要素：集号 / 完成到第几步 / 合成视频 URL / 成功·失败·跳过数。
- 中断（用户 Ctrl+C、进程被杀）后**可直接重入**：按 §6 断点续跑口径自检续做。
- 任务面板（llm-tasks）条目名带集号（如 `第2集 生成片段视频: 片段3-1`），便于在面板里
  分辨是哪一集的任务。

### 3.6 续作模式交付报告要素

项目 id + 项目名 + `/pilot/<projectId>` 直达链接 + 选中的集 + 继承/兜底的参数清单 +
本集完成到第几步 + 合成视频 URL + 任务统计（成功/失败/跳过）+ 未完成项与原因。

## 4. 14 步执行剧本

> 落库契约的**唯一事实源**是 `app/creator/src/modules/create/drama/pilot/persistence/projectStore.ts`
> （PROJECT_DATA_FIELDS / EPISODE_DATA_FIELDS / persistForStep / deriveProgress）。
> 下文是它的执行手册化，冲突时以源码为准。

### 步骤 0 · 建立项目
1. `GET /api/creator/models` → 按 type 分组（此表同时是启动确认第 2 项的选模型依据；
   锁定后即存为 textModel/imageModel/videoModel 三个变量，全程不再请求/更换）。
2. `POST /api/creator/projects` `{id:<uuid>, name, category:"drama", type:"script", aspect_ratio:"<锁定画幅 aspectRatio>"}`。
3. `POST /api/creator/drama/episodes` `{project_id, episode_number:1, title:"第1集"}` → 记 `episodeId`。

### 步骤 1-3 · 创作模式/剧本类型/风格（选项类）
- 各选项在**启动确认第 4 项**已逐项与用户锁定，这里直接使用锁定值，不再询问。
- 落库（步骤 3 完成时）：`PUT /api/creator/projects/:id/data`
  `{category:"drama", data:{...PROJECT_DATA_FIELDS 全量}}`（含 textModel/imageModel/videoModel 与上述选项）。

### 步骤 4 · 剧本生成
1. `POST /api/creator/script/generate` `{topic, model:textModel, agentType, skills, subStyle, artStyle,
   genre, creationMode, projectId, async:true}` → jobId → Bull 轮询（3s，≤60min）取 `result.data`。
2. 产物 `{script, summary}`。可选 AI 校验：`POST /api/creator/script/review` `{mode:"review",...}`；
   自动流程**不要求**校验通过，生成成功即确认（无人值守，不做人审）。
3. 落库：剧本行 `PUT /api/creator/projects/:id/assets/bulk`
   `{assets:[{id:<uuid>, category:"script", asset_key:"script-ep1", episode_number:1,
   data:{script, summary}}]}`（**每次保存新增一行**，pilot 读最新一行）；
   随后 `PUT /api/creator/drama/episodes/:episodeId/data`（见统一分集数据契约）。

### 步骤 5 · 剧本分解
1. `POST /api/creator/script/parse` `{script, model:textModel, previousCharacters:[{name,age}],
   agentType, subStyle, artStyle, projectId, async:true}` → job 轮询。
2. 产物 `{characters[], scenes[], props?, era, relationshipNetwork?}`；**缺 id 的实体补 uuid**。
3. 落库（顺序不可乱）：
   a. `assets/bulk` **全量资产池**（角色/场景/道具，episode_number=0，
      `data={...实体, orderIndex}`；角色图片字段剥离 imageUrl 只留 assetId）；
   b. `projects/:id/data`（era / relationshipNetwork 进项目数据）；
   c. 分集数据（activeCharacterIds/activeSceneIds/activePropIds = 本集视图全 id）。

### 步骤 6 · 角色生成（逐角色循环：头像→投票→多视图→形象照）
对每个角色（globalPrompt = `buildGlobalPrompt(era, subStyleHint, artStylePromptHint)`）：
1. **头像** `POST /api/creator/character/:id/avatar` `{avatarPrompt, model:imageModel, globalPrompt,
   episodeNumber:0, projectId, async:true}` → `{avatarUrls, avatarAssetIds}`。
   ⚠️ UI 门控要求 avatarPrompt 非空——解析结果若缺 `avatarPrompt`，用角色 description +
   姓名/年龄/性别合成一句中文提示词（铁律：只补输入侧，不改产物）。
   候选写入 `avatarImages`（assetId+imageUrl），投票选中 = **第一张**（currentAvatarIndex=0）。
2. **多视图** `POST /api/creator/character/:id/views` `{model, referenceAvatarUrl:<选中头像URL>,
   globalPrompt, imagePrompt:<角色imagePrompt>, aspectRatio:"16:9", episodeNumber:0, projectId,
   async:true}` → `{fullBodyUrls, fullBodyAssetIds}` → `multiViewImages`。
3. **形象照**：每个角色 1 个槽位即可（prompt 缺省取角色 `imagePrompt`）：
   `POST /api/creator/character/:id/portrait` `{avatarUrl:<选中头像URL>, portraitPrompt, model,
   globalPrompt, episodeNumber:0, projectId, async:true}` → `fullBodyImages=[{isPortrait:true,
   name:"形象照1", prompt, assetId, imageUrl, episodeNumber:0}]`。
4. 每个角色完成即 `assets/bulk` 全池保存（差量软删语义：必须带全部角色/场景/道具行，
   只提交本集会把他集行软删！）；响应 `idRemap` 要回写实体 id。

### 步骤 7 · 场景生成（逐场景，每次 4 张候选）
`POST /api/creator/image-processing/generate`，**嵌套 DTO**：
```json
{
  "modelId": "<imageModel>", "type": "generation", "async": true,
  "projectType": "drama", "projectId": "<id>", "assetType": "scene_image", "episodeNumber": 0,
  "data": { "modelId": "<imageModel>",
            "prompt": "<era.sceneStylePrompt>，<scene.imagePrompt + 画风hint + 纯场景后缀>",
            "promptType": "scene", "numImages": 4 }
}
```
（prompt 拼接规则 = `contracts/prompts.ts` 的 `buildSceneFullPrompt` + 中文逗号拼 globalPrompt，
以 `api/imageApi.ts` 源码为准。）产物 `{images, assetIds}` → `scene.imageUrls/imageAssetIds`。
全部完成后 `assets/bulk` 全池保存。

### 步骤 8 · 道具生成（逐道具，每次 1 张）
同步骤 7 端点，`assetType:"prop_image"`、`data.promptType:"prop"`、`numImages:1`，
prompt 用 `buildPropFullPrompt`（`contracts/prompts.ts`）+ 中文逗号拼 globalPrompt，同口径；产物写 `prop.imageUrls/imageAssetIds`；完成 `assets/bulk` 全池保存。

### 步骤 9-10 · 关系网确认 / 故事背景确认（纯确认步骤）
无需生成；把分解产出的 `relationshipNetwork`、`era` 随 `projects/:id/data` 落库（白名单字段）。
deriveProgress 口径：步骤 5 完成即视为 9/10 完成。

### 步骤 11 · 片段分解
`POST /api/creator/episode/generate` `{script, characters, scenes, props, model:textModel,
episodeNumber:1, maxEpisodeDuration:15, creationMode, agentType, subStyle, artStyle, projectId,
async:true}` → job 轮询 → `{episodes:[...]}`。
**补默认值**（pilot StepEpisodes 同口径）：id 缺失补 uuid；`model` = videoModel（锁定值）；
`videoGenerationMode='reference_image'`；`videoResolution=<锁定分辨率 videoResolution>`；
`videoDuration=episodeMaxDuration`；`index` 顺位；`shots[].id` 补齐。
落库：分集数据（episodes 全量）+ 项目数据（videoModel）。

### 步骤 12 · 逐片段视频生成 + 整集合成
对每集内每个片段（episodeIndex 从 0 计；**可见列表** = `episodes.filter(e=>!e.deleted)`，
衍生前置与上一片段定位一律按可见列表）：
1. **衍生生成前置**（仅 isDerivative 片段，复刻 PC `prepareDerivativeFirstFrame`）：
   见「步骤 12 增补 · 片段衍生」。非衍生片段跳过本步。
2. **装配**：`buildUniversalReference({episode:片段, characters, scenes, props, currentEpisodeNumber:1,
   maxTotalDuration:15, aspectRatio:<锁定画幅>, styleHints:[subStyleHint, artStylePromptHint],
   derivativePrevVideoUrl:<见衍生增补>}, models.video)`。
3. **提交决策**：`planVideoSubmit(片段.id, asm, {models:models.video, episodeNumber:1, episodeIndex,
   projectId, episodeModel:videoModel, resolution:<锁定分辨率>, duration:片段.videoDuration,
   isDerivative:片段.isDerivative, derivativeRefMode:片段.derivativeRefMode})`。
4. **IR 预热门控**：目标模型 `supports.context_ir` 为真时，先
   `POST /api/creator/episode/:id/minimaxh3-ir-preprocess` `{videoPrompt, model, duration, ratio,
   firstFrameUrl, referenceImageUrls}` → status `cached/skipped` 即完成；`processing` 则每 3s 查
   `GET /api/creator/episode/minimaxh3-ir/status?episodeIds=:id`（≤100 次）至 `irProcessed`/`error`。
   任务落库类型 `minimaxh3-ir`。
   **IR 出错处理协议（按错误注解的「建议」段驱动动作，勿按原始错误文案关键词猜）**：
   错误文案格式为「原始错误｜原因:…|建议:…」（后端 annotateIrError 注解，16 条规则+兜底，
   见 `updates/2026-11-03-IR错误返回原因与处理建议注解.md`），按建议分类处置：
   - **建议含「调整提示词/减少参考图」**（如 Context-IR 任务 cancelled/failed 等提示词相关
     错误）：**按建议修改该片段的生成提示词（输入侧）**——保守修订 `episodes[i].videoPrompt`
     （保留 `@角色/#场景/【分镜N】` 结构标记，只改错误点名的内容；建议含减少参考图时同步
     裁剪 `referenceImageUrls` 到尾帧图1+角色头像等关键图）→ `saveEpisodeData` →
     重新 IR 优化（`reprocess:true` 跳缓存强制重跑）→ 成功后继续生成视频。
     每次修订打决策日志（修改点 + 前后摘要）；**改提示词重跑上限 2 次**。
   - **限流（429/rate_limit）/网络瞬断/5xx**：不改提示词，退避后重试；
   - **「IR 已中止」类**：视频队列联动中止，重新触发即可，不改提示词；
   - **环境/密钥类（401/403/后端未配置）**：非 agent 可解，暂停上报用户。
   重试/修订耗尽仍失败 → **降级不阻断**：直接生成视频，交付报告标注该片段未 IR 优化。
   ⚠️ 铁律：**IR 产物（优化后提示词）禁止人工修正**——只能改输入侧提示词或换后端
   （memory: ir-output-never-hand-edit，实测越修越差、21 条修正已全量回滚）。
5. **提交视频**：按 plan.mode POST `/api/creator/episode/:id/video-with-references` 或 `/video`，
   body=plan.body（async:true 已在 body）。响应 `{taskId}` 或 `{jobId}`。
6. **两阶段轮询**（pilot runVideoTask 同口径）：
   - 只有 jobId：每 3-5s `GET /api/creator/queue/job/:jobId`，从 `progress.taskId` 或
     `result.data.taskId` 挖远端 taskId（≤10min）。job `delayed` 且
     `failedReason=="__VIDEO_POLLING_PENDING__"` 是后端延迟自轮询正常协议，**不判死**继续等。
   - 阶段2：每 10s `GET /api/creator/episode/:id/video-task/:taskId?modelId&projectId&episodeNumber&
     episodeIndex&resolution`（≤1080 次≈3h）。
   - `status ∈ completed/success/succeeded/done` 且有 videoUrl → 成；
     `failed` → **容错重查 5 次**（间隔 10s，ComfyUI 执行空窗误报，恢复则重置计数），仍失败才终态；
     `timeout` → 终态失败。
7. **写回**：`episodes[i].generatedVideoUrl = videoUrl`，并即时 `saveEpisodeData`（防中断丢失）。
8. **衍生连锁**（衍生策略非 none 时）：该片段视频生成成功后，按
   「步骤 12 增补 · 片段衍生」在其后插入衍生片段并继续队列。
全部片段完成 → `POST /api/creator/episode/compose` `{segments:[{videoUrl}...], projectId}`
→ `{videoUrl}` → 分集数据 `composedVideoUrl` + 项目数据（videoModel）落库。

### 步骤 12 增补 · 片段衍生（PC 版同款，源：`workflowStore.episode.derive.ts`）

pilot 页面已原生支持片段衍生（StepVideo 片段衔接区 + 一键衍生按钮，2026-11-03 补齐，
与 PC 版同口径）；类型与装配层 `contracts/types.ts`（Episode.isDerivative /
derivativeRefMode / firstFrameImageUrl / firstFrameImageAssetId / firstFrameSourceVideoUrl，
Scene.isDerived）与 `contracts/videoAssembly.ts`（衍生尾帧作图1 / H3 后置拼接 /
derivativePrevVideoUrl → referenceVideos[0]）是衍生的底层事实源。无人值守自动模式下
agent 仍按本节流程自主执行（不依赖页面点击），交互口径与页面一致。

**A. 一键衍生（源片段视频生成成功后执行）**
1. 前置：源片段（可见列表第 N 个，1 起）必须有 `generatedVideoUrl`，否则先正常生成。
2. 截尾帧：`POST /api/creator/video/capture-last-frame` `{videoUrl:<源视频>, projectId}`
   → `{assetId, url, filename}`。（按时间点截帧用 `POST /api/creator/video/capture-frame`
   多传 `timestamp` 秒，可选。）
3. 建衍生场景并入资产池：`{id:<uuid>, name:"片段N视频尾帧 参考场景", description:"片段衍生自动创建",
   location:"", timeOfDay:"", season:"", weather:"", imagePrompt:"", model:"",
   imageUrls:[url], imageAssetIds:[assetId], isDerived:true, isNew:true}` → `assets/bulk` 全池保存。
4. 组装衍生片段（**插在源片段之后**，数组顺序=可见顺序）：
   ```json
   {
     "id": "<uuid>", "title": "片段N衍生", "description": "", "videoPrompt": "",
     "model": "<源片段model>", "videoGenerationMode": "reference_image",
     "videoDuration": 5, "videoResolution": "<源片段resolution或480p>",
     "shots": [{ "id": "<uuid>", "duration": 5, "cameraMovements": [],
                 "shotType": "medium", "cameraAngle": "eye_level",
                 "lighting": "natural", "mood": "bright",
                 "prompt": "延续上一片段的剧情与画面风格。",
                 "rawPrompt": "延续上一片段的剧情与画面风格。" }],
     "isDerivative": true,
     "firstFrameImageUrl": "<尾帧url>", "firstFrameImageAssetId": "<尾帧assetId>",
     "firstFrameSourceVideoUrl": "<源视频URL>",
     "derivativeRefMode": "first_frame",
     "index": "<当前 episodes 数组长度——唯一大 index，防 scene 按 index 匹配互相覆盖>"
   }
   ```
   ⚠️ **禁止**在 prompt 里插「首帧使用片段N视频尾帧参照图片1」类文字（会作为无效图号
   提交给模型；衍生关系只走 isDerivative + firstFrame 字段标记）。
5. 落库：分集数据（episodes 全量，含新片段）+ 项目数据。

**B. 衍生片段生成前置（每个 isDerivative 片段生成前必跑，幂等）**
1. 取可见列表中紧邻上一片段（`episodes.filter(e=>!e.deleted)` 内前一个）；第一个片段
   或上一片段无视频 → **中止该片段**（衍生链断，记 failed 原因，其余片段继续）。
2. 幂等三条件齐（`firstFrameImageAssetId && firstFrameImageUrl &&
   firstFrameSourceVideoUrl === 上一片段当前 generatedVideoUrl`）→ 直接通过。
   上一视频重出（URL 变化）→ 必须重截（否则拿旧尾帧锚定新画面，静默错位）。
   ⚠️ 只凭 assetId 跳过会死锁：URL 不落库靠 resolve 还原，资产行缺失时永远无法自愈。
3. 未就绪则：截尾帧（同 A-2）→ 建衍生场景 isDerived（同 A-3）→ 更新片段
   `firstFrameImageUrl/firstFrameImageAssetId/firstFrameSourceVideoUrl` → 落库。
4. agent 按可见顺序逐个生成，前序完成才轮到衍生片段，天然满足 PC 批量「前序同批跳过
   预截、运行时截帧」的时序要求——但每个衍生片段提交前都要完整跑一遍本检查。

**C. 衍生片段的装配与提交差异**
- `derivativeRefMode='first_frame'`（默认）：`derivativePrevVideoUrl` 传**空串**——
  不提交上一视频；装配内部把尾帧作图1静态软锚点（非 context_ir）或进
  `derivativeFirstFrames` 后置拼接（context_ir，尾帧不进 IR 输入）。agent 无额外动作。
- `derivativeRefMode='video'`（参考视频=视频延长）：`derivativePrevVideoUrl` = 上一片段
  `generatedVideoUrl`（**公网 URL 原样传，禁 asset:// 替换**——AIGC 组视频资产传 asset://
  会被火山判 internal error 500）；装配将其排 `referenceVideos[0]`；`planVideoSubmit`
  opts 传 `isDerivative:true, derivativeRefMode:'video'` 后自动在提示词【分镜时间线】前
  注入「向后延续<Video 1>，画面无缝延续，」。⚠️ 该方式要求目标模型
  `supports.reference_video`，不满足时装配仅告警、接续失效——agent 应预检，不满足则
  回退 `first_frame` 方式并记日志（Seedance 全能参考禁止 firstFrameUrl 锁首帧，勿混用）。
- IR 预热与提交同基础态口径（prewarm 不含 derivativeFirstFrames）；IR 出错按步骤 12
  第 4 条的「IR 出错处理协议」执行（改提示词重试上限同样计 2 次）；
  其余提交/两阶段轮询/写回与常规片段完全一致。
- 衍生片段的视频任务名带「衍生」字样（如 `生成片段视频: 片段2衍生`），llm-tasks
  落库类型同为 `episode-video`。

### 步骤 13 · 合并预览（纯 UI 复核步，agent 无需 API 动作）

2026-11-07 起 pilot 步骤条新增第 14 步（索引 13）「合并预览」：
- 语义 = **连看**已就绪片段视频（默认第 1 个片段，手机端上滑下一段/下滑上一段，
  下方「合并预览」按钮连续播放全部），**不做真实拼接**（真实拼接仍是步骤 12 的
  `POST /api/creator/episode/compose`）。
- **agent 无需任何 API 动作**：本步只读 `episodes[].generatedVideoUrl`，不产生/不修改数据，
  不落库、不建任务。agent 跑到步骤 12 合成完成即为本流程终点；成片与片段视频的
  人工复核由用户在 pilot 页面自行进行。
- 步骤 12 的合成按钮旁有「下一步：合并预览」入口（全部片段出视频后可用），
  `markStepDone(12)` 后放开步骤 13 的步骤条跳转。

## 5. 统一分集数据契约（每步落库都用）

`PUT /api/creator/drama/episodes/:episodeId/data`：
```json
{ "data": { "currentStep": <N>, "topic", "summary", "isEnding": false,
            "episodes": [...], "isSimplifiedMode": false,
            "activeCharacterIds": [...], "activeSceneIds": [...], "activePropIds": [...],
            "composedVideoUrl": "" },
  "expectedVersion": <version> }
```
- 版本来自 `GET /api/creator/drama/episodes/{episodeId}` → 响应 `episodeData.version`；
  **409 冲突 → 重读版本重试，最多 3 次**。
- 保存响应回 `version`，后续带上。

## 6. 断点续跑与完成判定（deriveProgress 口径）

pilot 载入项目时按后端数据推断进度，你重入时也按同口径自检：
- step4 完成 ⇔ 该集最新 script 行非空；
- step5 ⇔ 角色>0 且场景>0；step6 ⇔ 全部角色有形象照（fullBodyImages>0）；
- step7 ⇔ 全部场景有图；step8 ⇔ 全部道具有图；
- step11 ⇔ 片段数组非空；step12 ⇔ composedVideoUrl 存在（或**全部未删除**片段有
  generatedVideoUrl；合成 segments 只收有 videoUrl 的行，与 pilot 口径一致）。
**全部达标 = 任务完成**。最后输出：项目 id、/pilot/:projectId 直达链接、
合成视频 URL、任务统计（成功/失败/耗时）。

> 续作模式的**逐集**进度推断就是这一套口径（§3.3 C 步逐集跑一遍，判定用可见列表
> `episodes.filter(e=>!e.deleted)`）；pilot 页面自己的 `deriveProgress` 用全量 `every`
> （含 deleted），二者只在「页面显示哪个断点」上有差异，agent 一律按可见列表执行。

## 7. 已知坑清单（先读再动手）

1. **assets/bulk 差量软删**：永远提交全池（跨集全部角色/场景/道具），只提交本集会删掉他集行。
2. **idRemap**：bulk 响应可能把前端 uuid 换成后端 id，必须回写后续引用。
3. **角色图片持久化**：strip imageUrl、只留 assetId；展示侧用
   `POST /api/creator/projects/:id/image-assets/resolve {asset_ids:[...]}` 还原 URL。
4. **错误分类禁靠文案**：失败要记录结构化状态（job failedReason / errorDetail），
   「系统繁忙」类笼统文案必须下钻 `.build/backend.log` 或后端日志拿真实堆栈。
5. **fallback 模型治理**：返回的 modelId 可能与提交不一致，日志记 returnvalue.modelId 备查。
6. **同一片段防重复提交**：重入时先查该片段是否已有 videoUrl 或在途任务，有则跳过。
7. **衍生片段**：index 必须取当前数组长度的唯一大值（防 scene 按 index 匹配互相覆盖）；
   衍生前置幂等必须 assetId+URL+来源视频三齐全，缺一即重截（只凭 assetId 会死锁）；
   'video' 方式的上一视频只能传公网 URL，asset:// 会被火山判 500。
8. **IR 错误处理**：按错误注解「建议」段驱动动作，禁止按原始错误文案关键词分类
   （memory: error-classification-never-by-message-text）；IR 产物禁止人工修正，
   出错只能改输入侧片段提示词（保守修订+2 次上限）或降级不阻断。
9. **「陈旧行自愈（Bull 无在途任务，自动放行）」不是错误**：后端 checkDuplicateVideoTask
   清理上一次被打断（刷新/中断/重启）留下的永久 running 旧行并放行新提交的标记
   （episodes.controller.ts:118-173）。面板见到它=旧行已清理、新提交已放行，无需重试
   与报警；agent 建 llm-tasks 行务必带 episodeId（sub_id=片段 id 口径）防误判陈旧。
10. GB 级产物：合成视频走直链下载，不要整段读进内存。
11. 执行期间**不要 UPDATE 库里的活跃字段**（开着的前端会把内存旧值写回覆盖），
    一切状态变更走 API。
12. **项目列表要翻页**（续作）：后端 drama+instant 合并后统一分页，默认 pageSize=20，
    只取第一页会漏项目（`project.service.ts getProjects`）。
13. **项目列表有服务端缓存**（续作）：新建的项目可能不在首屏列表里
    （`cacheService.setProjectList`）；用户点名的项目找不到时，先直读
    `GET /api/creator/projects/:id/data?category=drama` 验证项目是否真实存在。
14. **`projects/:id/data` 是双层**（续作）：字段在 `data.projectData.data`，
    取错层会「继承到空模型/空风格」。
15. **剧本是多行**（续作）：每次保存新增一行，取 `created_at` 最大的一行（别只取第一行）。
16. **角色按集过滤、场景道具不过滤**（续作）：角色按 `activeCharacterIds` 过滤
    （字段缺失→回退全池）；场景/道具是项目级全量（pilot 同口径，别自创过滤）。
17. **形象照 ≠ 头像**（续作）：步骤 6 完成判定看 `fullBodyImages`（形象照），
    不是 `avatarImages`。
18. **instant 项目不适用**（续作）：即时创作项目数据在另一套表，pilot 14 步跑不了，
    选中时如实说明。
19. **可见列表口径**（续作）：进度判定一律用 `episodes.filter(e=>!e.deleted)`；
    pilot 页面自己的 deriveProgress 用全量 `every`（含 deleted），只影响页面显示差异。
20. **续作不重做已有产物**（续作）：已有视频/图/剧本默认跳过；重做只限用户点名的对象。

## 8. 建议的 runner 形态

一个 Node 脚本（`/tmp/pilot-agent/`，不入库）：`api.mjs`（剥层+轮询+llm-tasks 登记）+
`assembly.cjs`（sucrase 转译产物）+ `run.mjs`（14 步状态机，每步「读现状→缺则执行→落库→打日志」）。
用 `run_in_background` 长跑，Monitor 盯关键日志行。交付物 = 日志 + 项目 id + 合成 URL。

续作模式在这个 runner 上多两段前置状态机，**共用同一套步骤执行器**：
- `resume.mjs`：**列项目**（翻页取满 total）→ **打开项目**（载入 projectData/资产池/分集列表）
  → **逐集推断进度**（§3.3 口径，可见列表）→ **打印进度表 + 下一步建议**；
- 之后按用户选择分叉：`A` → 从断点跑该集剩余步骤；`D` → 进入托管模式（零询问，
  范围可扩到本项目所有未完成分集，**每集开始前重拉资产池**）；`B/C` → 只跑指定那一步
  或重做点名对象（幂等单步执行）。
- 托管模式跑长任务用 `run_in_background` + Monitor 盯关键日志行；中断后重入按 §6 自检续做。
