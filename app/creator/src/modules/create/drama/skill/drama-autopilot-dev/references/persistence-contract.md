# 入库 JSON 结构契约（drama-autopilot-dev 实施用）

> 目标：pilot 前端写的项目，**现有 creator 应用能重新打开继续编辑**（兼容性验收按第 5 节清单逐项核对）。
> 表：`creator_projects` / `creator_drama_project_data` / `creator_drama_project_assets` / `creator_drama_episodes` / `creator_drama_episode_data` / `image_asset`(creator_drama_project_assets category='image_asset')。

## 1. creator_drama_project_data（PUT /projects/:id/data，category='drama'）

data 列**全量替换**（每次先 GET 合并再 PUT）。顶层键 = PROJECT_DATA_FIELDS 白名单（`app/creator/src/modules/create/drama/workflow/stores/workflowStore.storage.ts:25-30`）：

| 字段 | 类型/说明 |
|---|---|
| `agentType` | 电影风格 id（默认 'realism'） |
| `artStyle` / `artStylePromptHint` | 画风 id + 提示词 |
| `subStyle` / `subStyleHint` | 子风格 id + 提示词 |
| `skills` | 数组（默认 ['character','scene','dialogue','plot']） |
| `genre` | 剧本类型 id |
| `creationMode` | 'drama'/'story'/'mood' |
| `textModel` / `imageModel` / `videoModel` / `sceneModel` / `eraModel` / `voiceModel` | 模型 id（来自 GET /models） |
| `episodeMaxDuration` | 15 或 30 |
| `audioAssets` | 音频资产数组（可空） |
| `era` | 故事背景对象（parseScript 产出，见下） |
| `relationshipNetwork` | 关系网对象（parseScript 产出） |

白名单外键 creator 加载时忽略（`workflowStore.sync.load.ts:307-318`），所以 pilot 自己的扩展字段可同存，但不要覆盖白名单键。

**Era（故事背景）**：`{name, year, location, description, socialBackground, culturalFeatures, visualStyle, globalPrompt}`——globalPrompt 是画风合成要素之一。

## 2. creator_drama_project_assets 资产行

### 2.1 character / scene / prop 行（PUT assets/bulk，episode_number=0）
每实体一行：`{id, category:'character'|'scene'|'prop', asset_key=实体id, episode_number:0, data:{...实体JSON, orderIndex}}`。

**权威实体类型**（复制自 `app/creator/src/shared/types/index.ts`）：

- **Character**：`{id, name, description, imagePrompt, avatarPrompt, voicePrompt?, model?, avatar(旧口径单URL), avatarImages: CharacterImage[], multiViewImages: CharacterImage[](isPortrait=false), fullBodyImages: CharacterImage[](形象照 isPortrait=true 上限9), voiceUrl?, ttsSpeakerId?, characterAudios?, avatarSource?, currentAvatarIndex?}`
- **CharacterImage**：`{id?, assetId?(持久化唯一保留引用), imageUrl?(运行时缓存,持久化剥离), isGenerating?, prompt?, name?, isPortrait?, viewType?('front'/'right'/'back'), ageVariant?, model?, userAssetId?, assetType?, groupId?, episodeNumber?}`
- **Scene**：`{id, name, description, location?, timeOfDay?, season?, weather?, imagePrompt, imageAssetIds[](权威), imageUrls[](兼容旧), model?, isNew?, isDerived?}`
- **Prop**：`{id, name, description?, imagePrompt?, imageAssetIds[], imageUrls?}`

**strip 口径**：持久化前角色图按 `stripCharacterImageUrls`（`workflowStore.storage.ts:124-146`）剥离 imageUrl，仅留 assetId；运行时经 `POST /projects/:id/image-assets/resolve {asset_ids}` 还原。

### 2.2 script 行（category='script'，按分集）
`{id(uuid), category:'script', asset_key, episode_number:N, data:{script, summary, ...}}`——creator 剧本读这里（`workflowStore.sync.load.ts:286-301`）。

### 2.3 image_asset 行（后端自动生成，勿手写）
图片生成成功后后端自动写：`{category:'image_asset', asset_key=id=uuid, data:{asset_type, original_url, thumbnail_url, status:'active', source:'ai', metadata:{prompt,type,...}}}`（`backend/.../workspace/services/image-asset.service.ts:300-360`）。前端只消费返回的 assetIds。

### 2.4 assets/bulk 语义警示（已核查）
- **权威保存+差量软删**：payload 中出现的 category，库中同 category(episode_number=0) 不在 payload 的行被软删。护栏：该 category 载荷为空则跳过；仍被任一 EpisodeData 引用（activeIds/提示词标签）的行跳过（`drama-episode.service.ts:1084-1159`）。
- 逐行合并：id 精确匹配优先，否则按 `data.name` 同名复用旧行（**行 id 可能变**）→ 响应 `idRemap` 必须回写本地实体 id。
- 409 乐观锁冲突重试。
- **→ pilot 每次保存必须提交该 category 的完整列表（含 orderIndex），不得增量。**

## 3. creator_drama_episodes / creator_drama_episode_data

- 分集行：项目创建时 `POST /drama/episodes` 建第 1 集；`(project_id, episode_number)` 唯一。episodeId 本地存 episodeIdMap（creator 用 localStorage key `shotlib_episode_list_{projectId}`，pilot 用自己的等价物）。
- 分集数据（PUT /drama/episodes/:episodeId/data）：`{data:{...EPISODE_DATA_FIELDS, episodes:[...]}, expectedVersion?}`（源：`backend/src/apps/portal/creator/modules/workspace/project-sync/controllers/drama-episode.controller.ts:103`）。

**EPISODE_DATA_FIELDS 白名单**（`workflowStore.storage.ts:40-43`）：`currentStep, topic, previousEpisodeScript, previousEpisodeSummary, previousEpisodeFragments, summary, isEnding, episodes(片段数组), isSimplifiedMode, activeCharacterIds, activeSceneIds, activePropIds, composedVideoUrl`。

**Episode（片段）字段**（`shared/types/index.ts:148-188`，creator 重开兼容关键）：
`{id(uuid前端生成), title, description, videoPrompt, htmlPrompt?, model, generatedVideoUrl?, generatedVideoAssetId?, generatedVideos[](历史), shots:[{id, duration, prompt, referenceImageUrl?, useReferenceAsFirstFrame?, referenceAssets?}], firstFramePrompt, firstFrameImageUrl?(不持久化)+firstFrameImageAssetId, lastFramePrompt, lastFrameImageUrl?+lastFrameImageAssetId, firstLastFrameVideoPrompt?, 首/尾帧对白字段, videoGenerationMode('reference_image'默认), referenceImages[], videoDuration, videoResolution?(默认'480p'), videoTaskId?, videoTaskStatus?, videoTaskError?, videoTaskRetryCount?...}`

- 片段 id 与 creator_drama_episodes.id **无关**，靠 episode_number 桥接。
- 首尾帧 URL 不持久化，靠 `firstFrameImageAssetId/lastFrameImageAssetId` 还原。
- 若片段留有存活 videoTaskId 且无 generatedVideoUrl，creator 打开会**自动续轮询**——pilot 若同步拿到 videoUrl 直接写 generatedVideoUrl 最省事；若异步中断，保留 videoTaskId 即可被 creator 恢复。

## 4. creator_projects

`POST /projects` 建：`{id(前端uuid), name, category:'drama', type:'script', aspect_ratio:'9:16'}`。实体字段见 `creator-project.entity.ts`（member_id/aspect_ratio/episode_count/cover_url/description…）。

## 5. creator 重开兼容性验收清单

pilot 写完一个完整项目后，逐项核对 creator `loadWorkflowFromServer`（`workflowStore.sync.load.ts:204-456`）能恢复：

| # | 检查点 | 加载端点 |
|---|---|---|
| 1 | 角色/场景/道具按行返回，a.data 即实体 JSON，orderIndex 排序正确 | `GET /projects/:id/assets/list?categories=character,scene,prop` |
| 2 | 剧本 script/summary 可读 | `GET /projects/:id/assets?category=script&episode_number=N` |
| 3 | 风格三要素/era/relationshipNetwork/模型配置恢复 | `GET /projects/:id/data?category=drama` |
| 4 | 分集列表与 episodeIdMap 重建 | `GET /drama/episodes?project_id=` |
| 5 | 片段数组恢复（episodes 白名单键齐全） | `GET /drama/episodes/:episodeId` |
| 6 | 角色头像/形象照/场景图/首尾帧 URL 经 assetId 还原可显示 | `POST /projects/:id/image-assets/resolve` |
| 7 | （可选）任务历史在 creator 任务抽屉可见 | `GET /llm-tasks` |

## 6. 版本/编辑审计字段

project_data 行带 `version`（乐观锁，默认 1）、`edit_count`、`last_editor_id`、`data_size`——后端自动维护；分集数据同样 version 乐观锁，pilot 保存失败 409 时重读重试（参照 `workflowStore.sync.save.ts:85-129` saveWithRetry）。
