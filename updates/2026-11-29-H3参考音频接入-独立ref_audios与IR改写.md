# H3 参考音频接入——独立 `ref_audios` 与 IR 改写全链路

> 日期：2026-11-29
> 需求：当前视频生成走 ComfyUI + MiniMax H3，但音频参考没有加进去，需升级。
>
> 背景：官方 `MiniMaxH3ReferenceToVideo` 节点原生支持三路独立参考音频
> `ref_audios.ref_audio_0..2`（另有 `ref_video_audios` 是「参考视频自带音轨」，二者不同）。
> 项目此前只在提示词侧产出 `[音频N]` 标记，模型声明未开放音频能力、IR 不认识该标记、
> 适配器上传/注入链路缺失——音频附件被前端按能力门控丢弃，即使带进来也无法在提示词里寻址。
> 依据：`comfyui-test/minimax_h3_lightx2v_视频参考.json` 官方模板说明
> （ref_images 9 / ref_videos 3 / ref_audios 3，提示词按连接顺序用 `<Picture N>` / `<Video N>` / `<Audio N>` 点名）。

## 改动

### 新增纯函数模块

| 文件 | 内容 |
|---|---|
| `shared/providers/comfyui/h3-audio-refs.ts`（新建） | `H3_MAX_REF_AUDIOS=3`；`normalizeAudioReferenceTags(prompt, keptOriginalIndices?)`：`[音频N]`→`<Audio N>` 幂等转换，传入存活下标时删除失败项标签并按最终连接顺序重编号；`audioExtensionFromUrl`：从 URL pathname 提取 mp3/wav/flac/ogg/m4a/aac，无法识别回退 `.mp3`（TTS 预览口径） |

### 后端

| 文件 | 内容 |
|---|---|
| `comfyui-video.adapter.ts` | ① r2v 模板提交前把 `[音频N]` 转 `<Audio N>`；② 参考音频取料（120s 超时）→ `/upload/image`（form 字段仍为 `image`，加 `type=input`，保留真实音频扩展名）→ 核心 `LoadAudio` 节点 → 点分键 `ref_audios.ref_audio_N` 注入；③ 槽位按**取料成功的顺序密集分配**，避免失败空洞导致 `<Audio N>` 与实际连接顺序错位；④ 单条失败只跳过并删标重编号，不拖垮整单；⑤ 超 3 条尾部跳过并剔除越界引用；⑥ 始终回写 `r2v.inputs.prompt`（`injectWorkflow` 在音频注入前已执行，不回写会留下悬空标签）；⑦ 探测 `LoadAudio` 缺失给可操作错误；⑧ 提交诊断日志加 `refAudios=N` |
| `minimaxh3-ir.service.ts` | `MinimaxH3IrRawInput`/`MinimaxH3IrInputs` 加 `referenceAudioUrls`/`audioUrls`；`assembleMinimaxH3IrInputs` 在 r2v 下按 3 条上限组装音频并做标签转换与越界剔除；缓存签名**仅在真的挂了音频时**追加音频行（无音频存量片段签名逐字节不变，旧缓存不整体失效）；skill 改写参考清单追加 `<Audio N> role=reference_audio(...)`；仅音频无图片也判 REF2V；输出质量校验传 `audioCount`；日志补音频条数 |
| `h3-output-quality.ts` | `H3OutputQualityOptions` 加可选 `audioCount`：仅在 `>0` 时校验 `<Audio N>` 越界（幻觉引用），缺省行为与旧调用一致 |
| `model.json` | 11 个 H3 r2v / Pika H3 Flex r2v 变体（含 4K 超分与 sage 标注版）的 `supports` 增加 `reference_audio: true` 与 `reference_audio_max_count: 3`；t2v/fl2v 不变（`MiniMaxH3ImageToVideo` 不在本次范围） |
| `episode-video.dto.ts` | `MinimaxH3IrCacheCheckItem` 与 `MinimaxH3IrPreprocessRequest` 声明 `referenceAudioUrls?: string[]`（`forbidNonWhitelisted` 防 400） |
| `episodes.controller.ts` | 批量缓存判定、单片段 `checkOnly`、预热三处均透传 `referenceAudioUrls` |

### 前端

| 文件 | 内容 |
|---|---|
| `workflowStore.episode.video.ts` | `EpisodeVideoSubmitPlan.prewarm` 增加 `referenceAudioUrls`，构造计划时带 `refData.referenceAudios`（预热与真实提交基础态字节级一致，避免提交时判 stale 同步重跑 IR） |
| `workflowStore.irEntry.ts` | `irPrewarmSignature` 纳入 `referenceAudioUrls`（与后端缓存签名契约同步） |
| `workflow/api/episodeApi.ts` / `pilot/api/episodeApi.ts` | IR 预热/批量判定请求体类型补 `referenceAudioUrls` |
| `pilot/steps/StepVideo.tsx` | 手动 IR 与批量预热两处 `trackIrTask` 入参带 `referenceAudioUrls: plan.body.referenceAudios` |

### 测试

| 文件 | 内容 |
|---|---|
| `h3-audio-refs.spec.ts`（新建） | 标签转换幂等、中间失败删标重编号、全失败清空、超 3 上限、扩展名回退 |
| `minimaxh3-ir.audio-reference.spec.ts`（新建） | r2v 转换与越界剔除、超 3 条截断后签名一致、无音频签名与旧口径一致、fl2v/t2v 零改动 |

## 说明

- **寻址口径**：前端 `[音频N]` 与 `referenceAudios` 数组顺序一一对应；后端转换为 H3 官方 `<Audio N>`，槽位按成功连接的顺序密集编号，图片/视频/音频各自独立编号。
- **缓存零回归**：`audioUrls` 为空时不改变 IR 签名；实测历史签名 `c8eb8a4f...` 与改动前公式逐字节一致（本地以 `v7-direct` + 配置画像复算核对）。
- **铁律 7/8**：模型能力声明与提交兜底同步（前端 `supports.reference_audio` 门控 → 后端实际注入）；新增请求字段已在两条 IR 链路 DTO 中声明。
- **厂商隔离**：全部改动落在 `providers/comfyui/` 与其专属 IR 服务，公共层仅新增可选字段透传，其他厂商零改动。
- **官方 IR 通道**：音频本体不送文本 IR 模型，仅以 `<Audio N>` 标签与 URL 入签；若官方 Context-IR 对无音频内容的标签有拒收，需改用 skill/openh3 后端（该路径已把音频清单写进任务参数）。

## 验证

- 后端 `npm run build` 通过；前端 `npx tsc -p tsconfig.app.json --noEmit` 通过（仓库无 eslint 配置，`npm run lint` 不可用为既有状态）。
- comfyui 目录 29 个套件、502 个用例通过（含 3 个新增 spec）；另 1 个套件为下述既有失败。
- 全量后端单测：1269/1270 通过；2 个失败均为**改动前既有**：`minimaxh3-ir.cache-v4.spec.ts` 断言 `v6-direct` 而代码 HEAD 已为 `v7-direct`（已用 `git show HEAD:` 与哈希复算确认）；`characters.service.spec.ts` 无测试用例。本轮未改动这两处。

## 深度核查（生成链路）

新增 `comfyui-video.audio-ref.spec.ts`：mock 网络边界、真实调用 `adapter.submit()`，断言最终提交给 `/prompt` 的工作流——`<Audio N>` 与 `ref_audios.ref_audio_N` 一一对应、LoadAudio 节点存在、扩展名正确、失败重编号、超 3 截断、无音频零改动、缺节点报错。5/5 通过。

逐层追踪音频字段链路均贯通：前端 `referenceAudios` → `episodes.controller.ts:1634` → `episodes.service.ts:800` → `video-processing.service.ts:565` → `UnifiedModelRequest.input.referenceAudioUrls` → `model-sdk.service.ts:79`（原样透传）→ `model-router.service.ts:243` → `adapter.submit()`。官方模板槽位名经 `comfyui-test/minimax_h3_lightx2v_视频参考.json` 核对为 `ref_audios.ref_audio_N`，与注入键一致。

**核查中发现并修复一处非目标路径回归**：原先提交前无条件把 `[音频N]` 转为 `<Audio N>`，当请求未挂参考音频（如存量片段提示词仍带该标记、且未走 IR）时会留下悬空标签；已改为仅 `referenceAudioUrls.length > 0` 时转换，并由新增运行时用例锁定。

风险复核：①边界 0/1/2/3/4 条、单条失败、全部失败均有用例；②槽位按成功顺序密集分配，无空洞错位；③上传串行、单条 120s、总阶段预算受既有 300s 约束，最多 3 个 Blob；④`injectWorkflow` 在前、音频 prompt 回写在后，顺序已验证；⑤无音频存量 IR 签名经哈希复算逐字节一致；⑥其他厂商与非 r2v 变体零改动。

## 未覆盖 / 注意

- t2v（`MiniMaxH3TextToVideo`/`MiniMaxH3ImageToVideo` 分支）与 fl2v 未声明音频能力，适配器也只在 r2v 模板注入，即使请求带了音频也不进 IR、不进工作流。
- 服务器需有 ComfyUI 核心节点 `LoadAudio`（≥ 0.31）；缺失时提交前结构化报错，不静默跳过。
- 音频取料失败为单条跳过（与参考图同口径）；若全部失败，提示词中所有 `<Audio N>` 被移除，生成退化为无音频参考，不报错中断。
