# 2026-10-25 导出 zip 第8集视频缺失 — 本地缓存 episodes 清空 + beforeunload 无防护直写 + 导出缓存中转链治理

> 一句话:导出包 `videos/E08/` 为空,但服务端 27 个片段+视频全部完好——
> 前端导出数据组装以浏览器 localStorage 缓存为准且不做完整性校验,
> 坏缓存(某会话内存 episodes 清空后被 beforeunload 无防护直写落盘)在
> 导出前的服务端刷新静默失败后未被覆盖,空数据原样打进 zip。
> 三轮核验收敛修复方案:导出改内存组装不经缓存中转 + beforeunload 拒写 + 导出校验阻断(待实施)。

## 现象(build 环境,5176)

用户在 `?episode=8&step=4` 页面通过「下载数据」导出 zip,解压到
`/Volumes/Data/AI短剧/我对着阎王耍我的色子二两/bc5d7086-3444-4646-a52a-9ce8a5030fb8`:

- `videos/E08/` 目录**存在但为空**(其余 E01-E07/E09-E11 均有片段视频文件)
- 第8集片段视频明明在 10-24 12:43~15:00 全部生成完成(27/27)

## 排查证据链(三轮核验)

### 1. 服务端数据零损失(DB 实证,shotlib_local_build)

| 表 | 证据 |
|---|---|
| `creator_drama_project_assets` | 第8集 **27 条 video_asset 记录**(10-24 12:43~15:00 逐段生成,带标题与 OSS URL) |
| `creator_drama_episode_data` | 第8集快照 10-24 15:05 后**未被改动**,episodes 以 `{scene_id}` 引用格式存 27 个片段 |
| `creator_drama_scene_data` | 27 行完整(标题+`generatedVideoUrl` 全在),member_id=1 一致 |

后端保存时把 episodes 压缩为 scene_id 引用数组(`drama-episode.service.ts:454`),
读取时 `assembleEpisodesFromRefs`(:566)从 scene_data 还原——模拟执行还原逻辑:
**27/27 片段全部带标题和视频 URL**。服务端链路完好。

### 2. 导出包数据指纹(决定性对比)

`workflow.json` 中 `episodesData['8']` 与服务器快照**除 `episodes`(27→0)外逐字段一致**
(连 `previousEpisodeFragments` 31 个、`currentStep=1` 都一致),仅多出
`buildCompleteProjectData` 后期附加的 `script` 字段。

→ 导出用的就是服务器同源快照的**坏缓存副本**,不是下载失败,不是后端丢数据。
`E08` 空目录是 `processDramaEpisodes` 按「有第8集但 0 片段」忠实创建的
(episodeNumber 建目录在前,空数组不进循环,`drama-asset-processor.service.ts:356-365`)。

### 3. 写 epKey 的位置穷举(6 处,逐一定罪)

| 写入点 | 判定 |
|---|---|
| `workflowUtils.ts:673` saveWorkflowStateToLocal(含 frame/character/episode 等多个业务调用方,另有 idbStorage 双写) | **排除**——`smartMerge`(:587)有空数组保护:「空数组不覆盖非空数组」 |
| `useWorkflowImport.ts:1291` | 排除——需用户主动导入 |
| `useWorkflowSync.ts:553` applyCloudWorkflowData | 排除——写的是服务器数据(27) |
| `workflowStore.sync.episode.ts:75` loadAllEpisodesFromServer | 排除——服务器是 27 |
| **`workflowStore.sync.ts:125` beforeunload 直写** | **唯一可行**——无 SaveGuard、无版本保护,内存坏状态关页即落盘(含另一标签页污染共享 localStorage 的可能) |

### 4. 防抖反杀假设被证伪(第二轮的过强论断,第三轮修正)

`debouncedSave` 防抖仅 1s,但「内存 27→0」的瞬间防抖保存会触发
`validateSave` → SaveGuard「片段数骤降 BLOCKED」(workflowSaveGuard.ts:279)
→ **不写盘、不上传**,且快照保持 27 持续拦截。

硬反证:若「页面刷新后加载失败(快照 null 首存放行)」的反杀路径发生过,
`episodes:[]` 会同步上传服务器(后端 `delete episodes` 键)——但服务器第8集
自 10-24 15:05 完好未动。**此路被 DB 事实排除。SaveGuard 在本次事故中立功。**

## 根因链(每环有代码或数据实证)

```
[1] 某会话内存第8集 episodes 27→0        ← 触发源未明(切集时序/异常 set,无日志不可回溯)
[2] SaveGuard 拦下所有自动保存           ← 服务器保持完好(DB 事实吻合)
[3] 用户关页/刷新 → beforeunload 直写     ← 坏缓存落盘(唯一无防护写入点)
[4] 导出会话(凌晨批量生成期间后端忙)      ← loadAll 11集串行请求,第8集失败静默跳过,
    loadAllEpisodesFromServer 刷新失败       坏缓存未被覆盖(必要条件:若成功导出必好)
[5] buildCompleteProjectData 读坏缓存     ← 后端回退条件只查「key 缺失」,
    (useWorkflowSync.ts:377/391)            不查「缓存存在但 episodes 为空」→ 空包
```

其中 [1][4] 无法回溯(浏览器端/后端均无对应日志),但 [2][3][5] 有代码级实证,
链条自洽闭合。

## 设计缺陷清单(修复靶点)

1. **导出数据组装以 localStorage 为准且经「写缓存→读缓存」中转**
   (`handleDownloadData` → `loadAllEpisodesFromServer` 写缓存 → `buildCompleteProjectData` 读缓存),
   对缓存时序、写入方、完整性零防御。
2. **后端回退条件只覆盖「缓存 key 缺失」**,「缓存存在但 episodes 为空」直接采信。
3. **beforeunload 备份绕过 SaveGuard**——SaveGuard 三道闸(saveToServerImpl/persistWorkflowState
   均过 validateSave)在 beforeunload 直写路径全部失效。
4. **静默失败链**:loadAll 单集失败仅 console.warn;导出空片段无任何警示——
   「静默出空包」贯穿全程,用户直到解压才发现。
5. 修复时须防两个反向误伤:**合法空集**(用户有意删光片段/新集未分解,本地空是正确状态,
   不能无条件回退拉回旧片段)、**当前集未同步数据**(内存可能比服务器新,纯用服务器返回值会导旧)。

## 修复方案(三轮核验收敛,待实施)

| # | 改动 | 位置 | 说明 |
|---|------|------|------|
| 1 | `loadAllEpisodesFromServer` 返回 `{episodesData: Map, failedEpNumbers, sceneCounts}` | workflowStore.sync.episode.ts | 调用方仅 useWorkflowSync.ts:600 一处(re-export 两处无消费),影响面可控;scene_count 实体已有(creator-drama-episode.entity.ts:63),列表接口已返回,零额外请求 |
| 2 | 导出改**内存组装**:当前集以内存 store `extractEpisodeData` 实时提取为准(保未同步新数据),其余集服务器返回优先、服务器缺失的集回退本地缓存(兼容新建未同步集),**删除对 localStorage 中转的依赖** | useWorkflowSync.ts handleDownloadData | 对缓存时序/写入方的一切依赖消亡 |
| 3 | 导出校验:`scene_count>0` 但该集组装片段=0 → **阻断+提示刷新重试**;`failedEpNumbers` 非空或列表接口失败 → 提示「该集为本地缓存版本」 | handleDownloadData | 防再出静默空包;全 0 项目(未分解)不误报 |
| 4 | `beforeunload` 写盘前加与 SaveGuard 同判据的「episodes 骤降拒写」 | workflowStore.sync.ts:125 | 堵坏缓存产生源;与现有 SaveGuard「删光片段需分批」行为一致,不引入新矛盾 |
| 5 | 切集/加载链路加强日志(内存 episodes 数量变化打点) | workflowStore 相关 | 定位根因链 [1] 触发源,符合强日志铁律 |

**已知限制**:若某集 scene_data 行缺失(引用格式还原出 `{scene_id}` 空壳而非空数组),
导出校验「=0」拦不住(数量>0 但内容空壳)——属后端数据完整性范畴,本项目第8集数据完好,
不在本次修复范围,留作观察项。

## 用户侧立即恢复(不改代码)

1. 强刷页面(⌘⇧R,重新从服务器加载第8集)后重新导出,第8集应恢复 27 个视频
2. 控制台确认本地缓存现状:
   ```js
   Object.keys(localStorage).filter(k=>k.includes('episode_8')).forEach(k=>{
     const d=JSON.parse(localStorage[k]);
     console.log(k, 'episodes:', d.episodes?.length)
   })
   ```
3. IndexedDB(`idbStorage`)可能有完好数据副本(workflowUtils.ts:675 双写),可作诊断备份

## 经验沉淀

- **「写缓存→读缓存」中转模式是隐性耦合源**:写入方(6 处)与读取方(导出/回退)之间
  无版本、无完整性契约,任何一端异常都静默传导到最终产物。低频关键路径(导出)应直连数据源。
- **SaveGuard 的防护边界要画清楚**:三道闸覆盖了自动保存全路径,但 beforeunload 同步直写
  是漏网之鱼——「最后一刻保数据」与「拦坏数据」在 beforeunload 上是同一行代码的取舍。
- **服务端乐观锁是最后一道防线且本次立功**:localStorage 无版本保护,
  服务器 409 挡住了坏数据上云,才保住「服务端零损失、本地可恢复」的结局。
