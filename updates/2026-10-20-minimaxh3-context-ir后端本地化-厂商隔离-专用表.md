# 2026-10-20 MiniMax H3 Context-IR 后端本地化(厂商隔离 + minimaxh3 专用表)

## 背景

ComfyUI 渠道的 MiniMax H3 视频模型(`minimax-h3-*`,supports.context_ir=true)此前把提示词二次优化
放在 ComfyUI 工作流内的自定义节点 `MiniMaxH3ContextIR`(包 `comfyui-nodes/shotlib-h3-context-ir`)里执行:
节点内同步调 MiniMax 云端 API(20~40s),占用工作流执行/GPU 排队,批量时逐段串行放大。

本次把该节点的功能**整体搬进后端厂商层**,并按用户要求做了两件事:

1. **处理完全收进 `providers/comfyui/`,与业务层完全隔离**——控制器/队列处理器不出现任何 H3/IR 逻辑,
   只新增两个薄端点(reset/preprocess)转发给厂商服务。
2. **新建 minimaxh3 前缀专用表** `minimaxh3_prompt_cache`(一行一片段):
   - `ir_processed` 标志 + 提示词快照;片段提示词修改 → 重置 false → 下次生成重新优化
   - 即使前端不重置,adapter 侧快照比对也会自动识别提示词变化并重处理(双保险)

## 架构

```
点击生成/批量生成
  → episodes.controller(薄端点仅 reset/preprocess;生成端点零改动)
  → ai-job.processor(零改动)
  → episodes.service → video-processing.service(仅透传 episodeId 一个通用字段)
  → comfyui-video.adapter submit():
      supports.context_ir && KEY → MinimaxH3IrService.resolveForSubmit()
        → assembleMinimaxH3IrInputs()(反AI后缀[幂等]+标签转换[幂等]+ratio/duration/参考媒体,与节点链路逐项对齐)
        → 查 minimaxh3_prompt_cache: ir_processed && 快照/变体/时长/画幅一致 → 直接复用
        → 未命中 → POST /v2/h3_context_ir → 3s×200 轮询 → upsert 表(ir_processed=true)
      → prompt = 优化结果,工作流不再注入 context_ir 节点(探测/注入代码已删)
  → POST ComfyUI /prompt
```

IR 入参提示词就是 adapter `submit()` 里现成的 `prompt` 变量(反AI后缀在 video-processing 追加、
标签转换在 adapter 内),经双幂等组装链后**预热端点与提交必然同快照**——上一轮"缓存 key 对不上"的
风险在新架构下不复存在。

## 改动清单

**后端(厂商层,新增)**
- `shared/providers/comfyui/entities/minimaxh3-prompt-cache.entity.ts` — 专用表实体(synchronize 自动建表)
- `shared/providers/comfyui/minimaxh3-ir.service.ts` — assemble/resolveForSubmit/resetByEpisode/
  preprocessEpisode/warmUp/callContextIrApi(协议照搬 Python 节点)+ inflight 按 episodeId 单飞
- `shared/providers/comfyui/minimaxh3-ir.module.ts` — @Global 模块(adapter-init 手工实例化适配器,
  全局导出才能注入)

**后端(厂商层,修改)**
- `comfyui-video.adapter.ts` — 删节点探测/注入(probeClassNode、CONTEXT_IR_NODE、context_ir 注入),
  submit() 改为本地 IR;`hasClassNode`(r2v 拆帧)保留
- `adapter-init.service.ts` — `new ComfyUIVideoAdapter(this.minimaxH3Ir)` 注入服务

**后端(通用,非 H3 逻辑)**
- `model-config.service.ts` — 加 `findVariant()`(+VariantConfig.workflow 字段声明)
- `video-processing.service.ts` — 加 public `appendVideoPromptDirectives()`;三处 parameters 携带 episodeId
- `episodes.service.ts` — 三个 generateVideo* 请求带 `episodeId: id`
- `episodes.controller.ts` — 两个薄端点:`POST :id/minimaxh3-ir-reset`、
  `POST :id/minimaxh3-ir-preprocess`(不查防重/不扣积分/不写 llm_tasks)
- `drama.module.ts` — 注册 MinimaxH3IrModule

**前端**
- `workflowStore.episode.video.ts` — 抽 `prepareVideoSubmitDeps()` + `buildEpisodeVideoSubmitRequest()`
  (返回 {mode, invoke, prewarm},doGenerate 调 invoke;预热与真实提交同一构造出口,字节级一致)
- `workflowStore.batchVideoQueue.ts` — startBatchVideoQueue 并行预热(supports.context_ir 且**非衍生**
  的条目;衍生片段最终提示词依赖上一片段视频,预热必然失效故跳过,提交时 adapter 兜底)
- `workflowStore.episode.ts` — updateEpisode 咽喉点:提示词字段(videoPrompt/firstLastFrameVideoPrompt/
  firstFramePrompt/lastFramePrompt/shots)实际变化且模型是 H3 → fire-and-forget reset
- `workflowStore.script.ts` — applyEpisodePromptChanges(set 直写不经 updateEpisode)末尾对触及的 H3 片段 reset
- `episodeApi.ts` / `api.ts` — 两个新端点登记

**测试基建**
- `test-vendor/server.js` — 模拟 `POST /v2/h3_context_ir` + `GET /v2/query/video_generation/:id`
  (MOCK_IR_DELAY_MS 默认 4000;MOCK_IR_FAIL=1 验证失败路径),已实测通过

## 行为矩阵

| 场景 | 行为 |
|---|---|
| MINIMAX_API_KEY 缺失 | 全链路不处理 IR,原始提示词直出(现状) |
| episodeId 缺失(非 drama 链路) | 正常本地 IR,但不读写专用表,warn 日志 |
| 换首/尾帧/参考图(提示词未变) | `images_sig`(参考媒体签名)不一致 → 自动重新优化;前端换帧也触发 reset |
| IR API 失败 | 硬失败不回退:任务失败退款重试;不落表,重试自然重调 |
| 提示词修改 | 前端 reset(ir_processed=false)+ adapter 快照比对兜底,下次生成重新优化 |
| 改分辨率 | 不重做 IR(IR 输入与分辨率无关,正确行为) |
| 批量生成 | 启动即并行预热非衍生片段;串行视频队列每段提交时命中表 |
| ComfyUI 未装旧 IR 节点 | 无影响:新链路不探测不注入节点 |

## 遗留权衡

- IR 在 adapter.submit 内同步 await(VariantConcurrencyGuard 槽位内),冷缓存占槽 20~40s——与
  旧节点链路完全同权;批量靠预热消除,单段冷启动与现状持平
- 预热跳过衍生片段(每段轮到提交时占槽 20~40s,相对 9min 视频占比小)
- `minimaxh3_prompt_cache` 只增不减(一行一片段,量小)

## 验证方式(dev 环境,服务由用户自行重启)

1. test-vendor 启动:`COMFYUI_BASE_URL=http://127.0.0.1:8188 MINIMAX_API_BASE=http://127.0.0.1:8188
   MINIMAX_API_KEY=dummy node test-vendor/server.js`
2. 单段生成(mock 4s):后端日志顺序 `[IR检查] → [IR提交] task_id → [IR完成] → [IR复用]`(下次同片段);
   工作流无 `context_ir` 节点;DB `minimaxh3_prompt_cache` 出现一行 ir_processed=true
3. 修改片段提示词 → 前端自动调 reset → 表行 ir_processed=false → 再生成重新 IR
4. 批量生成:N 条 `[mock] IR 任务` 日志几乎同时出现(并行预热,无衍生片段时),视频串行
5. 失败路径:`MOCK_IR_FAIL=1` → 任务失败、错误透出 `Context-IR 任务failed`
6. 降级:去掉 MINIMAX_API_KEY → 原始提示词直出
