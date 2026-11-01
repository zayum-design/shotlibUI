# 2026-11-01 异步任务关浏览器可恢复——快赢三项（jobs-by-project 反查找回）

> 一句话：异步任务本来就跑在服务端 Bull 队列里、关浏览器不中断；真正的断点是
> **前端丢失 jobId 后无法找回**（"提交响应未返回就刷新"窗口）+ **文本任务恢复成
> polling 后无人驱动到终态**。本次新增 `jobs-by-project` 业务键反查接口与第二遍恢复
> 通道，LLM 文本队列任务（剧本/解析/审阅/创意/片段/分镜重生成）与**图片任务**
> （场景/道具/头像/多视图/形象照，第二轮修复）刷新或关浏览器后可自动找回并
> 续跑到结算（图片类同时写回工作流卡片）。

---

## 1. 背景与问题定位

全量盘点（详见调查结论）后的三条关键事实：

1. **图片类结果落库**（`image-processing.service.ts` → `image_asset` 表），关浏览器可找回；
2. **视频类结果不落库**（只转存 OSS 不建 DB 行），靠 Bull job returnvalue + taskId；
3. **绝大多数 LLM 文本类 processor 只 `return {data}` 不落库**，结果只存在于
   Bull job returnvalue（Redis）+ 前端内存。

恢复链路原有缺口：

| 缺口 | 位置 | 后果 |
|---|---|---|
| `loadPersistedTasks` 把无 jobId 的在途任务直接判死 | `taskQueueStore.ts`（原 :159-166） | "响应丢失窗口"的任务永久 failed |
| `job-by-episode` 只匹配 `job.data.episodeId` | `queue-status.controller.ts:160-168` | LLM 文本 job 无 episodeId，反查不到 |
| 文本任务恢复成 polling 后无人驱动 | `recoverInterruptedTasks` 只改状态 | 永远停在中途态，不结算 |
| SSE 类入口结果只活在连接里 | `episodeApi.ts` / `creativeApi.ts` / `scriptApi.ts` 各 stream 函数 | 关浏览器必丢（本次未动，见 §7） |

## 2. 快赢 #1：generate 模块 resumeRecordPolling——核实为死代码，未实施

调查发现 `app/creator/src/modules/create/generate/` 整个页面模块在本仓库**无路由**
（`app/AppRouter.tsx` 全部路由中无 `/create/generate`），`generateApi` /
`resumeRecordPolling` 仅被同模块 `generateProjectStore` 引用，`generateSessionStore`
无任何页面消费。给死代码接线没有意义，**该项跳过**。若未来恢复 generate 页面路由，
`resumeRecordPolling` 的接入点应选在会话内容载入后（对含 pending result 的 record
逐个调用）。

## 3. 快赢 #2 + #3：jobs-by-project 反查通道（本次核心）

### 3.1 后端

**新接口** `queue-status.controller.ts`：

```
GET /api/creator/queue/jobs-by-project/:projectId?episodeNumber=
```

- 扫描 `getJobs(['active','waiting','delayed','completed','failed'])`（与 job-by-episode
  同模式）；
- 过滤：`Number(job.data.memberId) === memberId`（仅本人，与 job-by-episode 同口径）
  + `String(job.data.projectId) === projectId`（+ 可选 `episodeNumber` 精确匹配，
  空串按 undefined 处理）；
- 排序：状态优先级（active>waiting>delayed>completed>failed）同状态取最新，截断 50 条；
- **只回传轻量字段**（jobId/name/state/timestamp/finishedOn/failedReason/result），
  不回传 `job.data`——其中含提示词/参考图等业务数据；
- 带 `[jobs-by-project] memberId=… 命中=N 条` 决策日志。

**job data 补 projectId**（原来只有 generate-episode / regenerate-episode-shots 带）：

| 文件 | 改动 |
|---|---|
| `drama/application/dto/script.dto.ts` | GenerateScriptRequest / ParseScriptRequest / ReviewScriptRequest / ReviewAssetsRequest / ReviewEpisodesRequest 各加可选 `projectId` |
| `creative/application/dto/idea.dto.ts` | GenerateCreativeIdeaRequest 加可选 `projectId` |
| `scripts.controller.ts` | 5 处 `aiQueue.add` data 注入 `projectId: body.projectId` |
| `creative.controller.ts` | 1 处 `aiQueue.add('generate-creative-idea')` 注入 |

注意：全局 `ValidationPipe whitelist: true`（`backend/src/main.ts:129`），DTO 不加字段
请求体里的 projectId 会被直接剥离——DTO 与控制器必须成对改。

### 3.2 前端

**请求体注入 projectId**：
- `scriptApi.ts`：6 个队列模式请求体加 `projectId: getProjectId()`（新增 helper，
  口径与 episodeApi 一致：`workflowStore.currentProjectId ?? projectStore.currentProjectId`）；
- `creativeApi.ts`：`generateCreativeIdeaApi` body 注入（接口加 `projectId?: string`）。

**taskQueueStore.ts 三处**：

1. **addTask 本地条目补 projectId**（`:326` 起）：原来自动解析的 projectId 只进后端
   llm_tasks 行，本地条目 metadata 没有——反查的业务键必须从建单起就落在本地。现把
   解析结果合并进 `newTask.metadata`。旧存量条目无此字段，只能靠后端行路径恢复。

2. **第二遍恢复 `recoverOrphanQueueTasks`**（store 初始化 500ms 后与
   `recoverInterruptedTasks` 串行触发）：
   - 匹配载体：error 为「页面刷新，任务中断」（本地判死）或「页面刷新前中断（无任务ID，
     不可恢复）」（backendTaskToEntry 对后端 running 行的 cancelled 映射）且无
     jobId/videoJobId、metadata.projectId 存在、type 在映射表内的条目；
   - **type → Bull job name 映射表**（LLM 文本任务 + 图片/帧任务；视频任务走
     checkPendingVideoTasks 的 job-by-episode 双路探测，不在此通道）：

     | 条目 type | job name |
     |---|---|
     | script-generate | generate-script / generate-creative-idea（**两个**：creative 创意生成与 drama 剧本生成共用条目 type，按时间窗就近匹配） |
     | script-parse | parse-script |
     | script-review | review-script |
     | asset-review | review-assets |
     | episode-review | review-episodes |
     | episode-generate | generate-episode |
     | episode-shots-regeneration | regenerate-episode-shots |
     | scene-image / prop-image | generate-image（两个 type 共用，按时间窗就近匹配） |
     | character-avatar | generate-avatar |
     | character-views | generate-views |
     | character-portrait | generate-portrait |
     | first-frame | generate-first-frame |
     | last-frame | generate-last-frame |

   - **时间窗匹配**：`job.timestamp - entry.createdAt ∈ [-5min, +15min]`，窗内取
     时间戳最近者；**前窗放宽到 5 分钟**因为条目 createdAt 是客户端时钟、
     job.timestamp 是服务器时钟，时钟漂移会吃掉前窗；
   - **一个 job 只认领一个条目**（usedJobIds 去重，含已有条目占用的 jobId）；
   - 结算：completed → `completeTask(id, result)`；failed → 按 failedReason 判死并补记
     jobId；active/waiting/delayed → 恢复 polling + 补记 jobId + 起续跑循环；
   - 全程决策链日志 `[recoverOrphanQueueTasks]`（匹配条件/候选数/时间差/结算去向）。

3. **续跑循环 `settleRecoveredJob`**：每 5s 查 `queue/job/:id`，终态结算，
   上限 60 分钟（与提交路径 pollJobStatus 一致），条目被删/取消即退出。
   **必须自带续跑**——原有 jobId 恢复路径把文本任务置 polling 后没有任何驱动方
   （视频有 resumeBullVideoPolling 接管，文本没有），不自带就是换个姿势挂起。
   sleep 用 `workerSleep`（Web Worker 定时器），后台 tab 隐藏 ≥5min 不被 Chrome
   节流成 1 分钟一拍。

## 4. 防错配设计（三道防线）

跨项目/同窗并发提交时最坏情况是什么——**不匹配（保持 failed），不会错结算**：

1. **项目隔离**：jobs-by-project 按 projectId + memberId 双过滤，旧 job（data 无
   projectId）天然不在结果集；
2. **任务名隔离**：7 类文本 job name 精确匹配，script-generate 双名同窗撞车时
   就近取一、另一条保持 failed；
3. **一次性认领**：usedJobIds 保证一个 Bull job 只结算一个条目。

## 5. 第二轮修复：图片任务自动恢复（用户实测反馈）

用户实测反馈：「生成图片页面刷新后任务列表都是错误：页面刷新，任务中断」。
第一版只覆盖了 LLM 文本任务，图片任务断链。四个根因与修复：

1. **图片 type 未纳入反查映射表**——`JOB_NAME_BY_TASK_TYPE` 补齐 7 个图片/帧
   type（见 §3.2 表）；`scene-image`/`prop-image` 共用 `generate-image` 名，
   与 script-generate 双名同策略：按时间窗就近匹配，同窗撞车保持 failed 不错结算。
2. **generate-image 的 job.data 嵌套**——图片入队 data 是
   `{request: {...request, memberId}, credits}`（`image-processing.controller.ts`），
   memberId/projectId 在 `data.request` 下而非顶层，后端 jobs-by-project 过滤
   取不到必然漏匹配。后端 queue-status.controller.ts 做归一化：
   `data.memberId ?? data.request.memberId`、`data.projectId ?? data.request.projectId`
   （其余控制器入队的图片 job 本就在顶层，归一化对它们透明）。
3. **恢复成 polling 无人驱动**——图片任务与文本任务不同：结果必须
   「提取产物 + 按 kind 写回 workflowStore 卡片」（道具/场景/角色卡），
   generic 的 completeTask 只结算抽屉卡，卡片永远转圈。
   新增 `IMAGE_WRITE_BACK_TYPES`（scene-image/prop-image/character-avatar/
   character-views/character-portrait），命中后委托已注册的
   `retryImageTaskHandler`（即 imageResume.retryImageTask），统一走
   产物提取 + writebackByKind 写回链。character-fullbody/character-expand
   仍不纳入：其 Bull name 归属未核实，缺匹配只是不恢复，不会错结算。
4. **自动恢复 ≠ 手动重试（计费护栏）**——`retryImageTask(task, opts?: {auto})`
   增加 auto 模式：静默（console 替代 message 弹窗，批量恢复不弹爆）；
   **任务失败/记录缺失时不重新提交**（二级重投会重复计费，自动路径不经
   用户确认不允许），终点为 `failTask('任务已失败（自动恢复不重投，可手动点重试重新生成）')`。
   手动重试按钮（UserTaskPanel）不传 opts，行为不变。

**委托接入点（taskQueueStore.ts 两处 + 注册处一处）**：

- `recoverInterruptedTasks`（有 jobId 通道）：图片类条目循环开头委托
  `imageHandler(task, {auto:true})`，无注册 handler 时回落通用路径
  （非工作流页面刷新等场景）；
- `recoverOrphanQueueTasks`（无 jobId 反查通道）：匹配到 job 后先把 jobId
  补进 metadata 并重新取条目，再委托 handler——completed / 在途 / failed
  三种状态都由 handler 统一覆盖，generic 三分支只对非图片 type 生效；
- `useRegisterDramaTaskHandlers.ts`：注册时透传 opts
  `(task, opts) => retryImageTask(task, opts)`。

## 6. 二次核查结论

- 前后端 `tsc --noEmit` 零错误（后端仅剩 4 个**改动前已存在**的 spec 报错：
  force-reprocess / project-sync / stream-resume / ir-error spec，与本次无关）；
- addTask metadata 合并：全仓无 metadata 深比较调用方，新增 projectId 字段无副作用；
- 入队 data 新增字段对 processor 透明（只解构已知字段）；
- 新接口无单厂商逻辑，符合厂商隔离铁律；DTO 变更均为可选字段，旧前端兼容。

## 7. 验证方式（用户实测）

需**重启后端**（前端 dev 热更新自动生效）：

**文本任务**：

1. 工作流页提交一个异步文本任务（生成剧本 / 生成片段，非深度思考模式）；
2. 提交后**立刻刷新页面**（模拟响应丢失窗口），或生成中途直接关浏览器再打开；
3. 预期：任务面板该条目短暂显示「页面刷新，任务中断」后被自动改回——
   控制台出现 `[recoverOrphanQueueTasks] … 找回 job=… state=…`；
4. 任务完成后条目自动结算为完成（结果可在任务面板查看）；
5. 后端日志可见 `[jobs-by-project] … 命中=N 条`。

**图片任务（第二轮修复验证）**：

1. 工作流页提交一个图片生成（场景图 / 道具图 / 角色头像均可）；
2. 提交后**立刻刷新页面**（模拟响应丢失窗口），或生成中途关浏览器再打开；
3. 预期：任务面板该条目短暂显示「页面刷新，任务中断」后被自动改回——
   控制台出现 `[recoverOrphanQueueTasks] …(scene-image) 找回 job=…` 与
   `[imageResume:auto] …` 日志；
4. 任务完成后**抽屉卡结算 + 对应卡片自动出现图片**（writebackByKind 写回）；
5. 若后端任务本身已失败：条目自动判死为「任务已失败（自动恢复不重投，可手动点重试重新生成）」
   ——不会静默重投（计费护栏），手动点「重试」才重新生成。

## 8. 遗留缺口（本次未动，中期项）

1. **SSE 类入口关浏览器必丢**：分镜重生成流 / 整集生成流 / 剧本与创意各 stream /
   简介生成 / 视频合成，结果只活在连接里（断连还 abort 上游）。改造方向：
   SSE 只做体验层、结果落库可重查，或整体转队列。
2. **结算不回流业务**：恢复完成的 regenerate-shots / creative-idea / script-generate
   只结算到任务面板 + llm_tasks，episode/剧本不会自动写回工作区卡片（图片类有
   imageResume 手动写回，文本类无等价物）。
3. **LLM 文本结果不落库**：processor 只 return 不写表，Bull completed job 过
   保留期后结果永久失联。根治需对齐 generate-episode 的
   `persistGeneratedEpisodesFallback` 模式为各文本 job 加落库。
4. **视频产物无 DB 索引**：转存 OSS 不建行，靠 jobId/taskId 找回。
5. generate 模块（`modules/create/generate`）为无路由死代码，待确认删除或恢复。
