# 2026-11-11 下载数据新增合并成片视频（export-zip 增加 merged/ 目录）

> 一句话：短剧「下载数据」导出的 zip 此前**只含片段视频、不含整集合并成片**；
> 本次把合并成片（分集级 `composedVideoUrl`）纳入导出，落到独立目录 `merged/`，
> 按 `ep_{集号}.mp4` 命名。

## 一、定位（问题根因）

### 1.1 成片与片段视频是两类资产，此前只处理了后者

- **片段视频**：片段级字段，在 `episodes[]` 数组内 —— `generatedVideoUrl` / `generatedVideos[].url`
  → 由 `DramaAssetProcessorService.processDramaEpisodes()` 处理，落 `videos/E05/ep_2_模型_分辨率.mp4`
- **合并成片**：**分集级**字段 `composedVideoUrl`（在 `EPISODE_DATA_FIELDS` 白名单里，
  `workflowStore.storage.ts:42`），整集只有一份，挂在分集数据对象上而非 `episodes[]` 内

`processDramaEpisodes()` 只遍历 `episodes[]`，**从不读 `composedVideoUrl`** →
合并成片从来没进过导出包。

### 1.2 前端导出 payload 也漏了当前集的成片

`useWorkflowSync.buildCompleteProjectData()` 组装 `currentEpisodeData` 时逐字段列举，
**未包含 `composedVideoUrl`**。而 `handleDownloadData()` 会先 `loadAllEpisodesFromServer()`
用服务端数据覆盖本地缓存 —— 合并成片是 1s 防抖落库，**合并后立刻点下载会拿到旧值/空值**。

### 1.3 调用点位置错误（首次实现时踩到，真实导出验证发现）

首版把 `processMergedVideos()` 放在 `data.version === 2 && data.projectAssets` 分支**内部**。
真实导出验证时发现：缺 `projectAssets` 的导出数据（老项目/部分结构）走旧格式分支，
成片被**静默漏掉**。成片是分集级能力，与 v2/旧格式、`projectAssets` 是否存在无关。

## 二、方案

| 层 | 做法 |
|---|---|
| 后端处理器 | 新增 `processDramaMergedVideos()`：按集号分组去重 → 下载到 `merged/` → 改写 URL |
| 后端命名 | `buildMergedVideoFileName()` → `ep_{集号}{扩展名}`（扩展名取自 URL，无效则兜底 `.mp4`） |
| 后端导出服务 | `processMergedVideos()` 收集来源并调用；**放在格式分支之外** |
| 后端 Facade | `AssetProcessorService` 增 `processDramaMergedVideos` 委托 |
| 前端 | `buildCompleteProjectData()` 的 `currentEpisodeData` 补 `composedVideoUrl`（取内存态） |

### 2.1 目录与命名

- 目录：zip 根下 `merged/`（与 `videos/E05/` 分离 —— 片段 vs 成片一眼可辨）
- 命名：`ep_{集号}.mp4`，如 `merged/ep_1.mp4`、`merged/ep_3.mp4`
  （集号 = 分集号，与 `episodesData` 的 key 一致）
- 与片段视频命名（`ep_2_模型_分辨率.mp4`，`ep_2` 是集内片段序号）**刻意区分**，
  避免两者混淆

### 2.2 URL 来源与优先级

同一集的成片 URL 可能出现在两处：

1. `episodesData[N].composedVideoUrl` —— 服务端分集数据
2. `currentEpisodeData.composedVideoUrl` —— 前端内存态

**当前集内存态优先**（合并后立即下载的竞态场景下内存态更新鲜）。
后端按集号分组，**同一集只下载一次**（成片 40–80MB，重复下载代价高），
下载成功后把两处 URL 统一改写成同一个相对路径。

### 2.3 双 JSON 职责分离（沿用既有约定）

| 文件 | 成片 URL | 用途 |
|---|---|---|
| `workflow.json` | `./merged/ep_N.mp4`（相对路径） | 本地工作流，zip 内自包含 |
| `workflow-cloud.json` | 原始 OSS URL | 重新导入用 |

`originalData` 是处理前的深拷贝，天然不受 URL 改写影响 —— 无需额外处理。

## 三、逐文件改动

### 3.1 `backend/.../services/asset-processors/drama-asset-processor.service.ts`

1. 新增常量 `MERGED_VIDEO_TIMEOUT_MS = 5 分钟`
   —— 整集成片 40–80MB，远大于片段视频，`downloadFile` 默认 30s 超时会中途掐断
2. `saveImageFile()` 增可选参数 `timeoutMs`（默认 undefined → 走 30s 原行为）
3. 新增 `processDramaMergedVideos()`：
   - 按集号分组（`Map<number, {url, datas}>`），同集只下载一次
   - 下载失败 → **保留原 URL**（不改成指向不存在文件的相对路径）
   - 下载失败 → `fs.unlink(targetPath)` 删除半截文件
     （`downloadFile` 中断时流已落盘，残留的坏 mp4 比缺片更难排查）
   - `savedImages.push` 只在**真正落盘并改写了 URL** 时计数
     （非导出模式 + 云端 URL 时不下载，不应计入导出资产数）
4. 新增 `buildMergedVideoFileName()`：集号 + URL 扩展名（`/^\.[a-z0-9]{2,5}$/` 校验，
   无效兜底 `.mp4`）；同集重名递增 `_v2`

### 3.2 `backend/.../services/workflow-export.service.ts`

1. 提取 `const isInstant = ...`（原为内联条件，新增分支后避免条件漂移）
2. 新增私有方法 `processMergedVideos()`：收集 `episodesData[N]` + `currentEpisodeData` 两处来源
3. 调用点**放在 instant/format 分支之外**（`if (!isInstant)`）

### 3.3 `backend/.../services/asset-processor.service.ts`

Facade 增 `processDramaMergedVideos` 委托（沿用既有委托写法）。

### 3.4 `app/creator/src/.../hooks/useWorkflowSync.ts`

`buildCompleteProjectData()` 的 `currentEpisodeData` 补：

```ts
composedVideoUrl: state.composedVideoUrl || '',
```

取**内存态**而非缓存 —— `handleDownloadData` 会先用服务端数据覆盖本地缓存，
合并成片是 1s 防抖落库，合并后立刻下载会拿到旧值。

## 四、二次核查

### 4.1 风险点逐条评估

| 风险 | 评估 | 处置 |
|---|---|---|
| 成片 40–80MB 下载被 30s 超时掐断 | 高 | 放宽到 5 分钟（`MERGED_VIDEO_TIMEOUT_MS`） |
| 下载中断残留半截文件进 zip | 中 | 失败时 `fs.unlink` 清理 |
| 下载失败仍改写 URL → 指向不存在的文件 | 中 | 失败保留原 URL |
| 同集两处来源重复下载大文件 | 中 | 按集号分组去重，只下一次 |
| 缺 `projectAssets` 的数据静默漏成片 | 高 | 调用点移出格式分支（真实验证发现并修正） |
| 合并后立即下载拿到旧值 | 中 | 前端取内存态；后端当前集内存态优先 |
| `savedImages` 计数虚高 | 低 | 仅真正落盘时计数 |
| 误伤 instant 分类 | 低 | `if (!isInstant)` 排除 |
| 前端导入端读到相对路径 404 | 低 | 相对路径只进 `workflow.json`（本就禁止导入）；导入用 `workflow-cloud.json`（原始 URL） |
| 旧格式导出数据漏成片 | 中 | 调用点移出 v2 分支后已覆盖 |

### 4.2 影响面确认（grep 调用方）

- `processDramaMergedVideos` —— 新增方法，仅 `workflow-export.service.ts` 调用
- `processDramaEpisodes` —— **未改动签名**，现有 4 处调用点（export + workspace sync）零改动
- `saveImageFile` —— 新增可选参数，**所有既有调用点不传该参数**，行为不变
- `AssetProcessorService` Facade —— 仅新增委托，既有委托未动
- `EPISODE_DATA_FIELDS` / `extractEpisodeData` —— **未改动**
- `useWorkflowImport` —— **未改动**（导入行为完全不变）
- pilot / instant —— 未触碰（pilot 无导出入口；instant 走 `category='instant'` 独立分支）

### 4.3 独立验证

**类型检查**
- 后端 `tsc -p tsconfig.build.json --noEmit` → 通过
- 前端 `tsc -b` → 通过

**单元测试（新增 7 条，全部通过）**
`drama-merged-video.spec.ts`：
1. 文件名为 `ep_{集号}`，扩展名取自 URL
2. URL 无有效扩展名兜底 `.mp4`
3. 同集多来源只下载一次，两处 URL 统一改写
4. 不同集分别下载，文件名带各自集号
5. 下载失败保留原 URL、不计入 savedImages
6. 合并成片下载使用放宽的超时（≥5 分钟）
7. 非法集号（0/负数/NaN）被忽略

存量 suite `drama-asset-processor.service.spec.ts` 6 条仍通过。
`project-sync.service.spec.ts` 加载失败为**改动前既有基线问题**
（缺 `music-project.service` 模块，`git stash` 验证确认与本次无关）。

**真实端到端验证**（dev 环境，未重启服务，`nest start --watch` 自动重编译）

用目标项目 `804b21a7-a545-47f4-bcc5-38547f5cee87` 的**真实库数据**构造 payload 调真实接口：

```
merged/ep_1.mp4   39445797 bytes   208.5s
merged/ep_2.mp4   77879927 bytes   448.4s
merged/ep_4.mp4   52486689 bytes   297.8s
merged/ep_5.mp4   76573564 bytes   444.3s
merged/ep_6.mp4   53628029 bytes   398.4s
```

- 数据库核对：6 集中 **5 集有 `composedVideoUrl`**（第 3 集为空）→ 导出结果**精确一致**
- `ffprobe` 探测 5 个文件：时长/体积均正常，**全部完整可播放**
- `workflow.json`：`episodesData[N].composedVideoUrl` = `./merged/ep_N.mp4`
- `workflow-cloud.json`：原始 OSS URL **未被改写**（导入无影响）
- `savedImagesCount: 5` 与实际成片数一致

**竞态场景验证**（模拟"合并后立即下载"：当前集内存态 URL 指向不存在文件）
- ep_3 下载失败 → **zip 内无 `merged/ep_3.mp4`**（坏文件清理生效）
- `currentEpisodeData.composedVideoUrl` **保留原 URL**，不指向不存在的文件
- 成功的 ep_1 正常落盘并改写相对路径

## 五、遗留与说明

1. **导入端未改**：`useWorkflowImport` 不动，导入行为与本次改动前完全一致。
   导入用 `workflow-cloud.json`，成片 URL 是原始 OSS 地址，无需转存
   （若需跨项目转存成片，是独立需求）。
2. **zip 体积显著增大**：本项目从 ~93KB 涨到 ~299MB —— 成片本身就是大文件，
   属预期。若用户反馈下载变慢，可考虑后续加"仅导出成片/不含成片"开关。
3. **成片是 OSS 上的独立文件**：不依赖片段视频的 zip 归档方式，
   故与 `videos/E05/` 分开存放，避免与片段混淆。

## 六、涉及文件清单

```
backend/src/apps/portal/creator/modules/workspace/services/asset-processors/drama-asset-processor.service.ts   (改)
backend/src/apps/portal/creator/modules/workspace/services/workflow-export.service.ts                          (改)
backend/src/apps/portal/creator/modules/workspace/services/asset-processor.service.ts                           (改)
app/creator/src/modules/create/drama/workflow/hooks/useWorkflowSync.ts                                         (改)
backend/src/apps/portal/creator/modules/workspace/services/asset-processors/drama-merged-video.spec.ts           (增)
```
