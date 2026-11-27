# 2026-11-23 IR「首帧进 IR」开关 —— IR 详情弹窗加 checkbox（默认关，批量不支持）

> 一句话：IR 提示词优化详情弹窗的「重新 IR 优化」按钮前新增「首帧进 IR」勾选框；
> 勾选后该片段的 IR 参考图输入并入首帧图（衍生片段 = 上一片段视频尾帧），IR 转写时**看得见首帧**；
> 默认不勾选 → 行为与改动前逐字节一致；**批量 IR 预热与批量生成视频不支持**该开关（强制基础态）。

---

## 一、定位：首帧为什么没走 IR

### 1.1 现象

用户反馈：IR 优化时如果有首帧参考，原流程是「IR 完毕后提交给模型时把首帧图片和提示词再拼接」，
首帧**没有参与 IR 转写**，希望首帧图也进 IR。

### 1.2 根因（代码 + 数据双证）

**代码链路**（H3 Context-IR 专属路径）：

| 环节 | 文件:行 | 行为 |
|---|---|---|
| 前端收集尾帧 | `workflowStore.episode.utils.ts` `buildUniversalReferenceRequest` | context_ir 模型走 `derivativeFirstFrames` 字段（**不进 `referenceImageUrls`**），提示词**不注入**首帧引导语 |
| 后端 IR 输入 | `minimaxh3-ir.service.ts` `assembleMinimaxH3IrInputs` | r2v 只吃 `referenceImageUrls` → **IR 从没见过首帧图** |
| 适配器后置拼接 | `comfyui-video.adapter.ts` L578+ | **IR 返回之后**才把尾帧追加为参考数组最后一张，并注入「首帧严格参考 `<Picture N>`」 |

即：这是 2026-10-25「IR 吃基础态契约重构」（`updates/2026-10-25-IR吃基础态契约重构-衍生尾帧后置拼接-云端并发闸门429治理.md`）
的既定设计 —— 为保住批量并行预热（尾帧是运行时产物，预热时还不存在，带进 IR 必失配 → IR 双跑计费），
刻意把首帧排除在 IR 输入之外。

**数据实证**（只读查 dev 库 `shotlib_local_dev`，PG14）：

```sql
select episode_id, (processed_prompt like '%首帧%') as prod_has_shouzheng, ...
from minimaxh3_prompt_cache ...
```

3 个 `isDerivative=true` 的片段，IR 产物里「首帧」字样命中数 = **0** —— 实证 IR 全程没见过首帧图。

### 1.3 关键约束（本次改动的设计依据）

1. **IR 输入图集必须与视频提交参考图数组一致**：否则 IR 产物的 `<Picture N>` 引用会悬空。
   → 首帧若进 IR，必须同时进参考数组（不能只塞给 IR）。
2. **IR 缓存复用判据 = `prompt_snapshot` 逐字一致 + 同族**（2026-11-10 起放宽，参考图签名不再参与判定）。
   → 首帧进 IR 会改提示词（多一句「首帧严格参考 [图1]」）→ 快照必变 → 必须让**手动 IR 与随后的视频提交用同一份入参**，
   否则手动 IR 的产物会被提交侧按基础态重算（白花 ¥5-7 且产物被覆盖）。
3. **9 槽硬上限**（H3 节点 `ref_images` max=9）：首帧必须**置顶图1**，不能排末位（末位会被 9 槽截断挤掉，IR 就又看不见了）。

---

## 二、方案（用户 2026-11-23 指定）

> 「增加首帧进 IR 出 checkbox，在 IR 的 dialog 的 IR 优化按钮前面，选中后首帧进 IR，默认不选中，
> 批量 ir 和批量生成视频不支持首帧进 IR」

- 开关粒度 = **片段级**（`episode.irIncludeFirstFrame`，默认 `undefined`=关）。
  片段对象整体持久化（后端 `data: Record<string, any>`），**无需后端 DTO 改动**。
- 生效范围：手动「重新 IR 优化」+ 单片段生成视频 + 单片段 IR 预热。
- **不生效**：批量 IR 预热（`并行`/`续跑`）、批量生成视频 —— 强制基础态。
- 打开时的 IR 输入变化：衍生首帧图（上一片段视频尾帧）**置顶为图1**并入 `referenceImageUrls`，
  提示词同步注入「首帧严格参考 [图1]，【分镜1 | …」→ IR 转写时看得见首帧并据此写衔接描述。

---

## 三、逐文件改动

### 3.1 `app/creator/src/shared/types/index.ts`
- `Episode` 增 `irIncludeFirstFrame?: boolean`（含口径注释：默认关、批量不支持）。

### 3.2 `app/creator/src/modules/create/drama/workflow/stores/workflowStore.episode.utils.ts`
- `buildUniversalReferenceRequest(...)` 末尾增可选参数 `irOptions?: { includeFirstFrameInIr?: boolean }`（**默认参数，既有调用方零改动**）。
- 衍生首帧收集分支：
  - `useDerivativeDeferredSplice = context_ir && !includeFirstFrameInIr`
  - 开关关闭 → 维持既有「后置拼接」契约（尾帧走 `derivativeFirstFrames`，不进 IR）。
  - 开关打开 → 走旧契约路线：`addImageUrl(尾帧)` 置顶图1 + `shotFirstFrameMap.set(0, 1)`
    → 进 `referenceImageUrls` → **进 IR 输入**；提示词注入「首帧严格参考 [图1]」。
- 分镜级「作为分镜首帧图」(`shot.useReferenceAsFirstFrame`)：
  - 衍生片段 + 开关打开时**跳过 shot[0] 自有首帧参照**（与旧契约一致）：
    分镜1 的首帧位只能有一个锚点（承接尾帧），两个「首帧」打架会让 IR 写出自相矛盾的提示词，
    且未绑定的图会被 H3 IR 当成独立主体（「6 图变 6 人」的分裂根因）。

### 3.3 `app/creator/src/modules/create/drama/workflow/stores/workflowStore.episode.video.ts`
- `prepareVideoSubmitDeps(get, episodeId, assetIdMap?, irOptions?)`：把开关透传给装配函数。
- `prewarmH3IrItems(items, projectId, tag, irOptions?)`：预热可带开关（单片段用）；批量调用点不传 → 基础态。
- `generateEpisodeVideo(episodeId, assetIdMap?, opts?)`：
  - `opts.disableIrFirstFrame=true` → 强制基础态（批量生成视频用）。
  - 否则读片段级 `episode.irIncludeFirstFrame` → 装配与单片段预热都按同一口径。

### 3.4 `app/creator/src/modules/create/drama/workflow/stores/workflowStore.batchVideoQueue.ts`
- `retryIrTask(episodeId, opts?)`：接受 `includeFirstFrameInIr`，并**写回片段级开关**
  （否则手动 IR 的产物会被随后的提交按基础态重算 → 手动 IR 白跑）。
- 批量提交：`generateEpisodeVideo(item.episodeId, undefined, { disableIrFirstFrame: true })`（批量不支持该开关）。
- 批量预热（`并行`/`续跑`）不传开关 → 基础态，**预热与提交仍字节级一致**（不会 IR 双跑）。

### 3.5 `app/creator/src/modules/create/drama/workflow/components/IrDetailDialog.tsx`
- 新增 props：`includeFirstFrame` / `onIncludeFirstFrameChange` / `firstFrameDisabledReason`。
- 抽出 `renderReoptimizeControls()`：**「首帧进 IR」checkbox + 「重新 IR 优化」按钮**同排，
  checkbox 在按钮**前面**；两处入口（无记录空态 / 有详情态）共用同一份渲染，避免两处口径漂移。
- disabled 的 Checkbox 外包 `<span>`（disabled 元素不派发鼠标事件，否则 tooltip 弹不出禁用原因）。

### 3.6 `app/creator/src/shared/components/ui/EpisodeShotListSection.tsx`
- 勾选变化 → `updateEpisode(episode.id, { irIncludeFirstFrame })`（写片段级，自动持久化）。
- 「重新 IR 优化」→ `retryIrTask(episode.id, { includeFirstFrameInIr })`。
- `firstFrameDisabledReason`（禁用时给出**真实原因**，不静默吞掉）：
  - 非 IR 模型 → 「当前视频模型不支持 IR 优化」
  - 非「衍生片段·首帧参考」方式 → 「仅…可并入 IR（首尾帧模式的首帧本就进 IR）」
  - 衍生片段但还没首帧图 → 「需先生成上一片段视频（截取尾帧）才会有」
- **参考图编号现算同步开关**（`handleOpenIrDetail` + `refImageCount`）：
  首帧占图1位 → 编号整体前移一位，弹窗的「图片N ↔ 参考图」对照与计数必须同口径，否则错位。

### 3.7 `app/creator/src/modules/create/drama/workflow/components/SubjectManifestPanel.tsx`
- 主体清单的 `[图N]` 现算同步开关（首帧占图1位 → 编号前移，不同步会让用户照面板改提示词绑错图）。
- 「形象照已换，要重跑 H3 IR 优化吗？」→ 重跑时带上片段级开关（否则入参失配 → 重复计费）。

### 3.8 `app/creator/src/modules/create/drama/workflow/hooks/useRegisterDramaTaskHandlers.ts`
- 任务面板 IR 失败条目的「重试」→ 带片段级开关（同一口径，避免重复计费）。

### 3.9 后端
**零改动**：首帧经 `referenceImageUrls` 既有通道进 IR 输入
（`MinimaxH3IrPreprocessRequest.referenceImageUrls` → `preprocessEpisode` → `buildInputs` → `assembleMinimaxH3IrInputs`）。

---

## 四、二次核查（逐风险点）

| 风险点 | 核查结论 |
|---|---|
| 既有调用方被签名变更打断？ | 新参数全部为**可选且末尾追加**；`tsc -b --force` 全量零错误 ✅ |
| 开关默认关时行为是否逐字节不变？ | `useDerivativeDeferredSplice = context_ir && !includeFirstFrameInIr` → 关闭时与改前**完全一致**；批量三个调用点均不传开关 ✅ |
| 批量预热与批量提交是否仍同口径？ | 两者都强制基础态 → 仍字节级一致 → **不会 IR 双跑** ✅ |
| 手动 IR 的产物会被提交覆盖（白跑）？ | 开关写回片段级 → 单片段生成/预热同口径 → 提交命中缓存 ✅ |
| IR 产物 `<Picture N>` 悬空？ | 首帧进 `referenceImageUrls` → 与提交参考数组**同一数组** → 编号一致 ✅ |
| 首帧被 9 槽上限挤掉？ | 置顶图1 → 必占槽位；末位方案会被 `slice(0,9)` 截掉（IR 又看不见首帧）✅ |
| 9+ 张参考图时编号漂移？ | 前后端同一数组 + 既有截断/重编号逻辑（`assembleMinimaxH3IrInputs` 剔越界 `<Picture N>`、适配器取料失败重编号）✅ |
| 首帧未绑定会被 IR 当独立主体？ | 提示词注入「首帧严格参考 [图1]」→ 有绑定语句 ✅ |
| IR 转写会不会把引导语改写掉（首帧变成孤儿图）？ | 与**已在生产使用的分镜级首帧参考图**同一条机制（H3 基础态下分镜首帧参照也是「提示词内联引导语 → IR 产物引用 `<Picture N>`」），IR 保留 `<Picture N>` 绑定已在主体清单上实证（产物含 `<Picture 6>` 等）。本开关只是把同一机制扩展到衍生首帧 ✅（dev 库无分镜级首帧参照样本，未单独取样实证；建议用户在 IR 详情弹窗核对产物里首帧是否被引用） |
| 分镜1 出现两个「首帧」锚点？ | 衍生 + 开关打开时跳过 shot[0] 自有首帧参照（旧契约同款）✅ |
| 批量里带开关的片段被「强制基础态」误伤？ | 只影响 IR 输入口径，视频生成逻辑不变；日志明确标注 ✅ |
| 开关是否持久化？ | 片段对象整体入库（`data: Record<string, any>`），载入侧 `{...ep}` 不丢字段 ✅ |
| 开关是否误触发 IR 缓存重置（重复计费）？ | **未**加入 `PROMPT_INVALIDATE_FIELDS` → `updateEpisode` 不 reset IR 行 ✅（加入会与手动 IR 产生 reset 竞态） |
| pilot 自动流程是否被波及？ | pilot 有独立 IR 通道（`trackIrTask`），不经过 `retryIrTask`；批量/自动流程按设计不支持该开关 ✅ |

---

## 五、验证结果

- `cd app/creator && npx tsc -b --force` → **零错误**（含全量重建）。
- 数据侧只读核对：`minimaxh3_prompt_cache` 确认改动前 IR 产物零「首帧」（问题成立）。
- 工作流模板核对：`MiniMaxH3ReferenceToVideo` 的 `ref_images.ref_image_N` 为**通用列表**，无「首图特殊语义」→
  首帧从末位移到图1 不影响模型侧语义（绑定靠提示词 `<Picture N>`）。
- **浏览器实测由用户在 dev/build 环境执行**（本机不擅自启停服务）：
  1. 衍生片段 → IR 详情弹窗 → 勾选「首帧进 IR」→ 点「重新 IR 优化」
     → console 应见 `[buildUniversalReferenceRequest] 衍生首帧参考: 上一视频尾帧作图1…；「首帧进IR」已开`
     → 任务面板 IR 条目 → 完成后弹窗「IR 优化后提示词」应含首帧衔接描述。
  2. 同一片段点「生成视频」→ 后端日志 `[IR接入] 优化完成` 命中缓存（不再重复跑 IR）。
  3. 批量生成视频：日志应出现「批量路径: 强制基础态 IR」，且批量预热/提交均不含首帧。

---

## 六、遗留与说明

- 开关打开的片段在**批量生成**时会被强制基础态 → 其首帧版 IR 产物被基础态产物覆盖；
  之后若回到单片段生成，提交侧按开关口径重算（可能再跑一次 IR）。这是「批量不支持首帧进 IR」的直接后果，
  按用户指令执行。
- 首尾帧模式（fl2v）的片段本就由后端把首帧以 `first_frame` 角色送进 IR，无需本开关（UI 已明确禁用并说明原因）。
- 非衍生片段在参考图模式下没有可并入的首帧图（首帧图只在首尾帧模式/衍生捕获两种来源产生），UI 已禁用并说明。

---

## 七、OCR 复审（open-code-review-delegate）与修复

复审方式：`ocr delegate preview/rule` + 逐文件人工审查（OCR 原生 agent 不参与，走本对话 API 链路），
范围限定本次改动的 10 个文件（工作区其余 99 个文件是本次会话之前的既有工作，已排除）。
结果：**0 critical / 1 high / 2 medium / 2 low**，10/10 文件全覆盖。

### 7.1 High（已修）：尾帧重截后 IR 缓存不失效 → 复用旧首帧描述的产物

**根因**：`workflowStore.episode.ts` 两条「首/尾帧字段变化不重置 IR 缓存」豁免
（`derivativeTailFieldsOnly` / `r2vFrameFieldsOnly`）的立论前提是**帧不进 IR 输入**
（尾帧走 `derivativeFirstFrames`，2026-10-25 契约）。本改动让开关打开时尾帧**进了** `referenceImageUrls`，
前提失效而豁免仍生效：

1. 上一片段视频重出 → `prepareDerivativeFirstFrame` 幂等失效 → 重截尾帧 → `firstFrameImageUrl` 变；
2. `updateEpisode` 命中豁免 → **不 reset IR 行**；
3. 后端缓存判据只剩 `prompt_snapshot` 逐字一致（2026-11-10 起 `images_sig` 不再参与判定），
   而提示词里只有「首帧严格参考 [图1]」——**不含图片 URL** → 快照逐字一致 → 复用按旧尾帧写的产物；
4. → 视频首帧是新的、提示词描述的是旧的 → 承接失效（正是本需求要修的东西）。

**修法**：`irIncludesFirstFrame`（口径与装配层 `isDerivativeFirstFrameMode` 完全一致）加入两条豁免的判定：
- `isDerivativeFirstFrameH3` 前置 `!irIncludesFirstFrame`（开关打开时整条豁免失效）；
- `r2vFrameFieldsOnly` 里首帧三字段（`firstFrameImageUrl` / `firstFrameImageAssetId` / `firstFrameSourceVideoUrl`）
  在开关打开时不再适用豁免；末帧两字段（r2v 下仍不进 IR 输入）维持豁免。

### 7.2 Medium（已修）：勾选开关后 IR 按钮仍显示「已优化」

**根因**：`irIncludeFirstFrame` 不在 `PROMPT_INVALIDATE_FIELDS` → 勾选不触发 IR 状态重置，
`irInputsVersion` 也不变 → 按钮仍显示已优化，而产物已与新输入失配（生成时才静默重跑一次 IR，¥5-7）。

**修法**：
- `irIncludeFirstFrame` 加入 `PROMPT_INVALIDATE_FIELDS` → 勾选即视作 IR 输入变更 →
  reset IR 行 + 清预热登记 + 按钮自动转「未优化」；
- 勾选瞬间本地乐观回退按钮态（`setIrButtonDetail(... irProcessed: false)`），
  避免后端 reset 往返期间用户误以为「已优化」。

### 7.3 Medium（已修）：IR 详情弹窗「图片N ↔ 参考图」对照错位一位

**根因**：对照图集是前端**现算**的（按当前开关状态），但弹窗展示的 IR 产物可能是开关切换**之前**生成的
（旧编号）→ 展示的图与产物里的 `<Picture N>` 不是同一张。
后端 IR 行里本就存着权威图集 `reference_image_urls`（= IR 实际输入的 URL 序列），但 `getIrDetail` 没返回。

**修法**：
- 后端 `minimaxh3-ir.service.ts` `getIrDetail` 增返回 `referenceImageUrls: parseRefImageUrls(row.reference_image_urls)`；
- 前端 `EpisodeIrDetail` 增 `referenceImageUrls?: string[]`；
- `IrDetailDialog` 的对照优先用后端权威图集，后端未返回时才退回前端现算。

### 7.4 Low（未改，记录备查）

- `buildUniversalReferenceRequest` 已 13 个位置参数，新开关只能靠末尾追加位置传递 —— 可维护性隐患，
  建议后续新增开关改走对象参数（本次改动面大、回归风险高于收益，不动）。
- 在途 IR 时点「重新 IR 优化」会沿用**进行中的基础态** IR（开关不生效），下次生成按开关口径重算 →
  多跑一次 IR，最终产物正确；影响面小（需在批量预热在途时点该按钮）。

### 7.5 修复后的验证

- `cd app/creator && npx tsc -b --force` → **零错误**；
- `cd backend && npx tsc -p tsconfig.build.json --noEmit` → **零错误**；
- `cd backend && npx jest src/apps/portal/creator/shared/providers/comfyui/minimaxh3-ir` → **10 suites / 59 tests 全过**；
- 复审修复项逐条自查：豁免失效条件与装配层口径一致（`isDerivative` + `derivativeRefMode ?? 'first_frame'`）、
  声明顺序无 TDZ、`PROMPT_INVALIDATE_FIELDS` 的三处用法（失效判定 / 两条豁免 / 按钮态版本号）语义均已核对。

