# 批量生成视频「双任务」根因修复（衍生分支陈旧快照 spread 丢 episodeId）

日期：2026-10-19
状态：根因已定位并修复，等待用户端到端验证

## 现象

点「批量生成视频」后，任务历史里**每个片段（片段1 除外）出现 2 个同样的任务条目**：
一个「轮询中」、一个「执行中」。刷新页面停止任务后再点批量生成，依然是 2 个。
片段1 永远只出现 1 个。

## 排查路径（全部靠日志陷阱取证，不靠推理）

1. 后端 87MB 日志（`.dev/backend.log`，在**仓库根目录**不在 backend 下）证明：
   片段2+ 每个片段有 **2 次 `POST /api/creator/llm-tasks` 登记 + 1 次提交**；
   片段1 只有 1 次登记 + 1 次提交。即问题在前端登记了两个任务条目。
2. `addTask` 陷阱抓到两个创建来源：`workflowStore.batchVideoQueue.ts` 的 `runQueue`
   （排队中条目，正常）和 `workflowStore.episode.video.ts` 的 `doGenerate`
   （运行中条目，**复用未命中**才新建）。
3. 单实例指纹（INSTANCE_ID）打印一次 → 排除 zustand store 双实例。
4. 全量内存条目 dump 抓到决定性证据：批量建出的条目**活着**，但
   `metadata.episodeId === undefined`（日志里显示为 ∅ 配 `subId` 真值），
   而 doGenerate 自己建的条目 episodeId 正常 → 复用过滤
   `t.metadata?.episodeId === episodeId` 永远失配 → 第二次 addTask。
5. `updateTask` 丢弃陷阱抓到元凶调用栈：`runQueue` 衍生片段分支。

## 根因

`workflowStore.batchVideoQueue.ts` 的 `runQueue` 里：

```ts
const tq = useTaskQueueStore.getState();   // ← addTask 之前取的快照
...
const entryId = tq.addTask({...});          // 新条目只存在于 store 新状态里
if (item.isDerivative) {
  // 衍生片段：截上一片段尾帧耗时较长，先更新阶段文案
  tq.updateTask(entryId, { status: 'pending', metadata: { ...tq.tasks.find((t) => t.id === entryId)?.metadata, stage: '正在载入衍生参考视频…' } });
  //                                             ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  // 陈旧快照 tq.tasks 里还没有新条目,find 返回 undefined,{...undefined, stage} = {stage}
  // → metadata 被整体替换,episodeId/projectId/backendId 全部丢失
}
```

`updateTask` 是浅合并 `{...t, ...updates}`，updates 里带 `metadata` 键就会**整体替换** metadata。
于是该条目对 `doGenerate` 的复用过滤不可见，`doGenerate` 又建一个条目 → 双任务。

**片段1 为什么没事**：片段1 不是衍生片段（`isDerivative=false`），不进这个分支。
「刷新后重新批量又是 2 个」：localStorage 持久化的条目把 ∅ 状态带进新会话。

## 修复

1. **`workflowStore.batchVideoQueue.ts`**：衍生分支改用最新快照
   `useTaskQueueStore.getState().tasks.find(...)`（另两处 metadata 更新此前已是这么写的，
   只有这一处漏了），并加注释说明为何不能复用上方 `tq`。
2. **`taskQueueStore.ts` `updateTask`**：加永久防御性合并——episode-video 条目的
   metadata.episodeId 若被「新 metadata 缺 episodeId 而旧的有」的方式整体替换，
   自动改为浅合并保住关键字段。同类错误以后不会再丢字段。

## 已清理

所有排查陷阱（addTask 创建栈、updateTask 丢弃栈、vanish 检测、INSTANCE_ID 指纹、
doGenerate 过滤为空/复用未命中 dump）已全部移除，`tsc --noEmit` 通过。

## 验证方式

硬刷新后点批量生成视频：每个片段（含衍生片段）任务历史**只出现 1 个条目**，
该条目正常走完 排队中→生成中→轮询中→已完成，控制台只剩
`复用排队中任务 taskId=...` 这类正常日志。

**2026-10-19 已验证通过**：连续三轮复现（07:36/07:38/07:40），每个片段每次运行
均只产生 1 个任务条目，双任务特征（同刻两条、复用未命中）未再出现。

## 附带修复：单张参考图死链拖垮整单提交

验证过程中暴露的第二个问题：提交失败「系统繁忙」的真实原因是后端取参考图
`fetch failed`。当前项目（库 shotlib_oss_test）有 4 个道具（当票/令牌/假账纸/油纸包）
+ 4 个图片资产保存着旧云端 ComfyUI 隧道地址 `xn-e.suanjiayun.com:57077/view?...`，
隧道早已下线（.env 现指向本地 127.0.0.1:8188），取料必失败；连续失败 5 次触发
minimax-h3-r2v 熔断（冷却 30s），之后全部快速失败成「系统繁忙」。

修复（comfyui-video.adapter.ts submit）：r2v 参考图取料改为**逐张容错**——
单张失败只 warn 跳过，并同步重排提示词里 `<Picture N>` 标记（失败的移除、
成功的按原序重编号），保证与 ref_image_N 槽位一一对应；取料阶段移到 params
构建之前，使重排后的 prompt 真正注入工作流。今后任何历史死链资产都不会再
拖垮整个视频提交。注意：这只解决"能生成"；死链道具图本身仍建议在前端重新生成
（道具卡片重生成会整体替换 imageUrls/imageAssetIds），否则视频里缺少该道具参考。

坑位备忘：dev.sh 启动的后端连 **shotlib_oss_test**（环境变量覆盖 .env），
查库排障别查 shotlib_oss；后端日志在仓库根 .dev/backend.log，时间戳 UTC。

## 排障工具备忘

- 后端日志时间戳是 UTC，本地 UTC+8，直接同数字对比即可。
- 日志整块 JSON.parse 大多失败（cookie 行被截断），用滑动窗口正则提取字段更稳。
- 先 `sed 's/\x1b\[[0-9;]*m//g'` 去 ANSI 转义。
