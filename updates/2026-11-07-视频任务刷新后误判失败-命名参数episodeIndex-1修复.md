# 2026-11-07 视频任务「刷新后立刻变成失败」：命名参数 episodeIndex=-1 修复

> 现象：视频任务生成中**刷新页面**，任务立刻变成
> 「错误:视频资产命名要求 episodeIndex 为大于等于 0 的整数」——
> 远端任务其实还在跑，却被前端判成失败。
>
> 根因：刷新后恢复轮询时 workflow 数据尚未加载完 → 前端算出的 `episodeIndex` 是 **-1**
> → 后端命名严格校验直接抛错 → **状态查询接口返回失败** → 前端按「后端确认终态」归为不可恢复失败。

---

## 一、证据（后端真实日志）

`backend/logs/dev/api/2026-11-7/` 里解析全部 `video-task` 状态查询请求：

```
命中请求数: 48
17 次  episodeNumber=1 & episodeIndex=3   （正常）
 9 次  episodeNumber=1 & episodeIndex=0   （正常）
 4 次  episodeNumber=1 & episodeIndex=-1  ← 报错
```

请求样本：

```
GET /api/creator/episode/27458233-.../video-task/bcece33b-...?
    modelId=minimax-h3-r2v-hd&projectId=e66bbfcf-...&episodeNumber=1&episodeIndex=-1
```

- `episodeIndex=-1` 共命中 29 次日志（dev 当日 11:39/11:40 等）；
- 后端堆栈指向 `buildDramaVideoAssetNaming` 的严格校验分支。

---

## 二、根因链

| 环节 | 行为 | 问题 |
|---|---|---|
| 刷新恢复 | 任务队列 store 水合 → 订阅回调 → `checkPendingVideoTasks()` → `resumeBullVideoPolling` → `pollVideoTaskStatus` | 此时 **workflow 数据还没加载完**，`get().episodes` 为空 |
| 前端算命名 | `episodeIndex: get().episodes.findIndex(e => e.id === episodeId)` | 找不到 → **-1** |
| 前端发参 | `episodeNumber=1`（currentEpisodeNumber）+ `episodeIndex=-1` | **只传了半个坐标** |
| 后端校验 | `buildDramaVideoAssetNaming`：`两个都缺省 → 旧随机命名；只传一个或非法 → 直接抛错` | 抛错 → 状态查询失败 |
| 前端判定 | `response.data?.status === 'failed' \|\| response.data?.error` → 归为**不可恢复**失败 | **正在生成的任务被判失败** |

补充：命名上下文原先在**轮询开始前算一次**，整个轮询会话都固定用那个（可能是 -1 的）值 →
即使数据随后加载完成，本次轮询也永远不会纠正。

---

## 三、修复（三层，前端为主 + 后端兜底）

### 1. 前端 API 层（`workflow/api/episodeApi.ts`）

命名参数必须**成对**发送：`episodeIndex` 非法（非整数或 < 0）时，
**episodeNumber 与 episodeIndex 都不发** → 后端走「两个都缺省 → 旧随机命名」分支 → **不再报错**。

### 2. 前端轮询层（`workflow/stores/workflowStore.episode.video.ts`）

命名上下文**每轮重算**（原先只在轮询开始前算一次）：
- 数据加载完成后的下一轮自动用上正确的 index（优先取片段上持久化的 `videoTaskNaming` 快照，
  即**提交时**的 index，与最终转存的文件名一致）；
- 加载完成前 index 仍为 -1 → 走第 1 层的「都不发」→ 任务正常继续轮询。

### 3. 后端兜底（`modules/drama/application/services/`）

- `drama-video-naming.helper.ts`：新增 `buildDramaVideoAssetNamingSafe()`
  —— 命名参数非法时**不抛错**，退回 `undefined`（旧随机命名）；
- `episodes.service.ts`：`buildVideoAssetNaming(..., lenient)` 增加容错开关，
  **状态查询路径**用容错版，**提交路径**保持严格（生成前拦截，避免产物命名不一致）。

> 判定依据：命名只影响「完成态转存」的文件名，**不影响任务能否跑完**；
> 让一次命名校验失败把正在生成的任务打死，代价远大于文件名不带 `E05/ep_N` 前缀。

---

## 四、改动文件清单

| 文件 | 改动 |
|---|---|
| `app/creator/.../workflow/api/episodeApi.ts` | 命名参数成对发送；`episodeIndex` 非法时两个都不发 |
| `app/creator/.../workflow/stores/workflowStore.episode.video.ts` | 命名上下文每轮重算（`resolveNaming()`） |
| `backend/.../drama/application/services/drama-video-naming.helper.ts` | 新增 `buildDramaVideoAssetNamingSafe()`（容错版） |
| `backend/.../drama/application/services/episodes.service.ts` | `buildVideoAssetNaming` 增加 `lenient` 参数；状态查询路径改用容错版 |
| `backend/.../drama/application/services/drama-video-naming.helper.spec.ts` | 新增 5 例（合法照常产出 / `episodeIndex=-1` 退回 undefined / 4 类非法参数不抛错） |

---

## 五、二次核查

| # | 风险点 | 核查结论 |
|---|---|---|
| 1 | 前端改成「都不发」会不会让**所有**视频都退回随机命名 | 否：只有 `episodeIndex` 非法（刷新后数据未加载）时才省略；数据加载完成后的下一轮即恢复规范命名 ✓ |
| 2 | 完成态转存的文件名会不会与提交时不一致 | 提交时的命名存在片段的 `videoTaskNaming` 快照里，每轮重算优先取它 → 与提交时一致 ✓ |
| 3 | 后端容错会不会放过真正的命名 bug | 容错**只用于状态查询路径**；提交路径仍抛错拦截（`generateVideo` 等提交入口不变）✓ |
| 4 | 容错后产物名变成随机名会不会破坏幂等 | 随机名路径本就是转存层的既有兜底（`buildPrefix` + `ai_<ts>_<rand>`），不参与命名分配表 ✓ |
| 5 | 会不会影响 pilot / instant 的轮询 | pilot 用自己的 API（`drama/pilot/api/episodeApi.ts`），参数形状未变；instant 调用时本来就不传命名坐标 → 行为不变；两者都额外受后端容错保护 ✓ |
| 6 | 旧客户端完全不传坐标 | 仍走「两个都缺省 → 旧随机命名」，行为不变 ✓ |

---

## 六、验证结果

| 项 | 结果 |
|---|---|
| 后端单测 | `npx jest src/apps/portal/creator/modules/drama/ src/apps/portal/creator/shared/upload/` → **5 suites / 50 tests 全通过**（含新增 5 例容错用例） |
| 前端类型 | `cd app/creator && npx tsc -b` → **EXIT=0** |
| 后端类型 | `npx tsc --noEmit -p tsconfig.json` → 20 条报错**全在 4 个既存 spec 文件**，本轮改动文件零报错 |
| 日志证据 | 解析 dev 当日全部状态查询请求：`episodeIndex=-1` 的 4 次即报错来源，与根因一一对应 |

### 待用户在 dev 实测（需重启后端）

1. 视频任务生成中 → **刷新页面** → 任务应保持「生成中」并继续轮询，**不再立刻变成错误**；
2. 刷新后看后端日志：状态查询请求的 `episodeIndex` 应为真实下标（数据加载后）或**两个参数都不带**（加载前）；
3. 任务完成后，产物文件名应为规范名 `E05/ep_N_<模型>_<分辨率>.mp4`（数据加载后转存）。

---

## 七、遗留

- **分镜提示词里没有场景**（同一测试项目 `e66bbfcf-...`）：用户已明确本轮不处理，
  待单独排查（方向：片段关联的场景 id 在导入后的解析链路）。
