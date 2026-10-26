# 2026-10-22 修复:批量生成切后台 tab 后推进卡住/跳段 —— Web Worker 防节流定时器

> 现象:批量生成视频时切到其他浏览器 tab,「一个任务结束,下一个任务好像就卡住了」「跳到了下一个演示视频段」。
> 根因:**Chrome 对后台 tab 的定时器强节流**,不是后端卡住——任务在后端照常生成,是前端检测/推进链被拖到分钟级。
> 修复:把推进链的 sleep 计时移入 **Web Worker**(Worker timer 不受页面可见性节流),并给失败分支加强快照日志。仅前端 3 个文件,零后端改动。

## 根因

### 1. 后台 tab 定时器强节流(「卡住」主因)

批量队列推进与视频轮询全部是主线程 `setTimeout`/`setInterval` 链:

| 链路 | 原实现 | 作用 |
|---|---|---|
| `waitEpisodeVideoDone` | 2s setTimeout 循环 | 等片段出终态→才提交下一片段(批量推进的节拍器) |
| `pollVideoTaskStatus` | 10s 循环 + 60s 查询超时 | 视频任务状态写回(`isGenerating`/`generatedVideoUrl`) |
| `resumeBullVideoPolling` | 5s 自调度 ×3 处 | Bull job 阶段轮询,单片段提交与批量共用 |

Chrome 对**隐藏 ≥5 分钟**的页面启用 intensive throttling:嵌套 timer 链降为 **1 次/分钟**。批量生成必然超过 5 分钟,于是切 tab 后:

- 视频真实完成后,前端最多拖 1~2 分钟才检测到并提交下一片段;
- 若下一片段是衍生片段,再叠加运行时截帧 + 现场 IR(MiniMax 本项目实测单次 6~7.5 分钟)→ 空窗观感即「卡住」。

切回 tab 后节流解除,队列又恢复秒级推进——与用户「切 tab 才卡」的观察完全吻合。

### 2. 失败可见性差(「跳段」感知)

`runQueue` 的失败**不熔断**设计(`workflowStore.batchVideoQueue.ts`):片段失败即 advance 继续后续片段,防止一片段失败卡死全队列(2026-10-20 治理的有意设计)。但 `waitEpisodeVideoDone` 的失败 return **没有状态快照日志**,后台节流期间失败原因更难被注意到,感知为「静默跳过」。
跳段的根源多数仍是**真实失败**(IR 现场优化报错/厂商失败),节流只是放大了空窗并掩盖了原因。

## 修复内容

### 改动文件清单(本次共 3 个,均前端)

| 文件 | 变更 | 说明 |
|---|---|---|
| `app/creator/src/shared/utils/workerTimer.ts` | **新增**(未跟踪新文件) | `workerSleep(ms)`,Blob 内联 Worker |
| `app/creator/src/modules/create/drama/workflow/stores/workflowStore.batchVideoQueue.ts` | 15 行变更,全部本次 | import + 3 处 workerSleep + 失败快照日志 |
| `app/creator/src/modules/create/drama/workflow/stores/workflowStore.episode.video.ts` | import + 5 处 workerSleep | ⚠️ 该文件 git 工作区另含本次之前已有的未提交改动,`git diff` 行数不全是本次的 |

`tsc -b` 编译零错误(2026-10-22 验证)。

### 新文件 `app/creator/src/shared/utils/workerTimer.ts`

Blob 内联 Web Worker,导出 `workerSleep(ms)`:

- Worker 的 `setTimeout` 不受页面可见性节流 → 后台 tab 中 sleep 仍是真实毫秒级;
- Worker 创建失败(CSP/环境不支持)自动降级回主线程 `setTimeout`,行为同旧实现,零回归;
- 一次性 sleep 语义(seq 自增 + Map 分发,resolve 即删),多路并发互不串扰。

### sleep 替换(8 处,计划 7 处 + 核查时补 1 处)

`workflowStore.batchVideoQueue.ts`:
- `waitEpisodeVideoDone` 主循环 2s(:301)
- `waitForTakeover` 2s(:321)
- runQueue 等 episodes 就绪 500ms(:411)

`workflowStore.episode.video.ts`:
- `pollVideoTaskStatus` 60s 查询超时 race(:1184)
- `pollVideoTaskStatus` 主循环 + catch 分支 sleep(:1321/:1371)
- `resumeBullVideoPolling` 自调度 3 处:正常继续 5s(:2063)、首轮 3s(:2066)、**查询失败重试 5s(:1938,计划外补查发现,同一 poll 闭包的失败分支,同链必须一起换)**

### 失败快照日志

`waitEpisodeVideoDone` 判定失败前打印片段状态全貌(`isGenerating`/`videoTaskStatus`/`videoTaskError`),配合既有 `❌条目失败` 日志与 message.warning 弹窗——下次再出现「跳段」,console 可直接区分真实失败 vs 误判。**判定逻辑未动**。

### 有意不动的定时器(控制改动面)

| 位置 | 用途 | 理由 |
|---|---|---|
| `irPoller` setInterval 3s | 预热 IR 条目状态展示 | 仅 UI;现场 IR 在后端 Bull 内,不阻塞推进 |
| `VIDEO_PROGRESS_TIMERS` | 模拟进度条动画 | 纯 UI |
| `recoveryTriggerTimer` / 刷新恢复触发 / 探测循环 | 一次性恢复路径 | 节流拉长间隔反而更宽容 |
| `reconcileVideoTaskEntries` 20s | 条目终态对账 | 只补条目不改片段状态,延迟无碍 |
| 提交瞬态错误重试延迟 | 一次性 | 后台下晚点重试无碍 |

## 二次核查记录

- `tsc -b` 编译零错误;
- grep 复核:两文件非目标 setTimeout/setInterval 零改动(影响面仅上列 8 处 + import);
- 停止/取消语义不变:`runToken` 检查都在 sleep 返回之后,workerSleep 只换计时介质;
- 降级路径与旧实现行为完全一致;前台 postMessage 往返 <1ms,精度无感差异。

## 验证方式(用户重启前端后)

1. 重跑批量生成,**切其他 tab ≥5 分钟**再回来:
   - console `[batchVideoQueue]`/`[pollVideoTaskStatus]`/`[resumeBullVideoPolling]` 日志时间戳仍为秒级节奏(不再 60s 一跳);
   - 一个任务结束后,下一片段秒级提交(后端日志可见提交请求)。
2. 若有片段失败:console 有「判定失败快照 + ❌条目失败」,message.warning 提示,条目带原因与重试按钮——不再是静默跳过。
3. 回归:前台批量正常、单片段生成正常、停止/重试/「包含已生成」正常。

## 关联

- `updates/2026-10-22-批量IR任务只有4个核查-衍生首帧模式排除预热设计行为.md`(同日前置核查:衍生片段排除预热是设计行为;MiniMax IR 实测 6~7.5 分钟是本空窗的放大器)
- `updates/2026-10-21-批量视频生成轮询误杀假轮询状态标签错误分层六连修.md`(错误分层/unrecoverable 标记基线)
