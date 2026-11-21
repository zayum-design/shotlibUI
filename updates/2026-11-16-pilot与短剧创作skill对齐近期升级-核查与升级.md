# pilot 与短剧创作 skill 对齐近期升级：核查与升级

> 日期:2026-11-16
> 触发:用户 ——「**阅读 updates 中最近的升级,核查与 pilot 和短剧创作 skill 的相关的功能进行升级**」
> 范围:`app/creator/src/modules/create/drama/pilot/**`（creator 内 /pilot 向导）+
> `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`（agent 执行手册）+
> 两处必要的后端补齐
>
> 近期升级的来源文档（11-13 ~ 11-15 共 11 篇，见 §一）

---

## 一、结论先行

| 项 | 结果 |
|---|---|
| 核查方式 | 读 11 篇近期 upgrades 文档 → 提炼「pilot/skill 必须跟进的契约」→ 两个独立 agent 交叉审查 pilot 代码与后端契约 → 我自己复核关键结论（含一次 class-validator 实弹） |
| **实锤硬故障 1** | **pilot 步骤 11 片段分解必然 400**：直接传完整角色/场景/道具实体，而后端 DTO 是强类型 + 全局 `forbidNonWhitelisted` ⇒ 实测 27 个字段被逐条拒绝 |
| **实锤硬故障 2** | **pilot 片段分解未分批**：密度复原后一集 24-36 片段 ⇒ 整集一次调用 15-23 万 tokens（32k 模型必炸）+ 逼近 300 秒静默断流线 |
| **实锤硬故障 3** | **episode 级对白上限常量陈旧**：前端 `35` vs 后端权威 `60`（故事短片 50）⇒ 正常片段被大面积误报「超容量」（前端纯函数测试**存量就是红的**，本次修绿） |
| 落库数据丢失 | 项目/分集数据是**整列替换**，pilot 漏写 `sceneModel/eraModel/voiceModel/audioAssets/previousEpisode*` ⇒ PC 侧已选模型与续集衔接上下文被清空 |
| 后端补齐 | 异步队列路径**丢 `batchIndex`/`prevBatchEnding`**（第六轮只落地了流式端点）⇒ 批次衔接在 async 下从未生效（creator 同样受害） |
| skill 手册 | 新增 §0.5 执行前置 + 口径基线、步骤 4/5/11/12 重写、§5 分片清空语义与 409 纪律、坑清单 +17 条 |
| 验证 | 后端 **22 套件 / 388 断言全绿**；前端纯函数 **38 + 32 断言全绿**；前后端 `tsc` 无错误；**class-validator 实弹复现** 400 与修复后通过 |
| **部署** | ⚠️ **必须 rebuild 后端**——本次含后端改动（`batchIndex` 透传）+ 共享模板 dist 优先 |

---

## 二、近期升级里「与 pilot / skill 有关」的契约清单

来自 [[对白语速过快根因修复-容量口径跨链统一]]、[[恢复第1-4集节奏-密度复原与拆段阈值回调]]、
[[分集清单前后端分叉致第9集起不显示-根治]]、[[第1集片段被空数组保存物理删除-根治]]、
[[IR质量门逐字与声源路由修复]]、[[IR质量门二次核查复核修复]]、
[[删除分集后数据残留与新建同号分集重复数据-根治]]、[[IR缓存权威判定与批量重复优化根治]]、
[[主体清单道具丢失与分镜提示词只显示文字-根因与修复]]、[[历史任务抽屉重试空壳核查-文本任务恢复待实施]]、
[[剧本生成提示词优化-提取剧作手艺合同+三模式分化+消除三处冲突]]

| # | 变更 | 对 pilot/skill 的含义 |
|---|---|---|
| 1 | 对白容量口径：语速 **6 字/秒**、单镜下限 = 字数÷6+1 秒、单 episode **≤60 字**（故事短片 50） | 体检常量必须同源；skill 要写死「60/50，不是 35」 |
| 2 | 密度复原：付费短剧 **70-110 字/拍**、拆段判据 60 字 ⇒ 一拍拆 2-3 个 episode ⇒ **24-36 片段/集、6-9 分钟** | 分批成为**必须**；判读基线要更新 |
| 3 | 片段链分批（`episodeBatching.ts`）+ `batchIndex`/`prevBatchEnding` | pilot 必须接分批 |
| 4 | `episodes` 空数组 = **保留**（不是删除）；清空须显式 `episodesIntent:'clear'` | skill 步骤 11 与 §5 都要写清 |
| 5 | 409 乐观锁：刷新版本基准 + 归属自证，禁止盲写 | pilot 的 409 重试当前是空转（版本从不刷新） |
| 6 | 分集清单以后端为准（`episode_number` 可变序号、同号创建幂等） | pilot 已在用服务端清单 ✓，但 skill 要强调「每集前重拉」 |
| 7 | IR 判定收敛为**后端唯一权威**（比对组装后快照）；新增批量 `check-cache`（逐片段单查撞限流） | pilot 当前不 await 预热 ⇒ 退化成提交内串行 IR |
| 8 | 道具身份是**名字**不是图片 URL；全角冒号容错 | pilot 装配层已按名字建 map ✓ |
| 9 | 主体清单三层契约 | 载荷必须带 `avatarUrl/fullBodyUrl/imageUrl` + 形象照名（否则参考图全丢） |
| 10 | 抽屉文本任务「重试」**未实施**（空壳） | skill 必须写明：不能指望它恢复任务 |
| 11 | 创作模式 + 剧本类型接入三条链 | pilot 已透传 ✓；skill 补 `creationMode` 必传（review/modify） |

---

## 三、三处硬故障（实锤）

### 3.1 pilot 步骤 11 必然 400

**证据**：后端 `GenerateEpisodeRequest.characters/scenes/props` 是强类型 DTO
（`CharacterInfoDto`: id/name/description/age/avatarUrl/fullBodyUrl），
全局 ValidationPipe = `whitelist:true + forbidNonWhitelisted:true`
（`backend/src/main.ts:128-135`、`backend/src/app.module.ts:151-158`）；
pilot `StepEpisodes.tsx` 直接传 store 里的**完整实体**。

**实弹验证**（临时 jest 探针，跑完即删）：

```
[probe] pilot 形状校验结果: 被拒：
  characters.0.property gender should not exist
  characters.0.property imagePrompt should not exist
  ... （共 27 个）
[probe] creator 形状校验结果: 通过
```

⇒ 即使绕过校验，DTO 只认 `avatarUrl/fullBodyUrl/imageUrl`，传 `avatarImages/imageUrls`
⇒ **主体清单里没有任何参考图** ⇒ 2026-11-13「道具丢失 / 分镜提示词只显示文字」的根因复发。

**修**：抽出共享纯模块 `workflow/utils/episodeAssets.ts`（creator 与 pilot **共用一份口径**），
pilot 经 `pilot/utils/assetPayload.ts` 薄封装调用；`GenerateEpisodesBody` 的类型改成
**后端 DTO 口径**（类型即约束，杜绝再传错）。

### 3.2 pilot 未分批

单 episode ≈ 10,218 字符 ≈ 5,030 tokens ⇒ 24-36 片段 = **15 万-23 万 tokens**
（32k 输出预算的模型必炸，131k 卡边，单次调用逼近 300 秒静默断流线）。
creator 已在 `workflowStore.episode.ts` 分批，pilot 没有。

**修**：pilot `StepEpisodes.tsx` 接入 `episodeBatching.ts` 的
`splitScriptByBeats` / `pickBeatsPerBatch` / `mergeBatchEpisodes`；
逐批调用时传 `batchIndex` / `prevBatchEnding`；合并后 index 重排 + title 序号重写。

### 3.3 episode 级对白上限陈旧（存量红测）

`dialogueTiming.ts` 的 `EPISODE_DIALOGUE_MAX_CHARS = 35` 是 2026-11-15 第五轮中间值，
第六轮已按「台词占比 0.7 与字上限自洽」拍板改为 **60**（故事短片 50），
后端权威出处 `DIRECTING_CORE.md`「单个片段的对白上限」。
而 `tests/dialogue-timing/check-dialogue-timing.ts` **已经按 60 写断言**
⇒ 前端纯函数测试**在我改动前就是红的**（没人跑）。

**修**：常量 35 → 60，新增 `EPISODE_DIALOGUE_MAX_CHARS_STORY = 50` 与
`getEpisodeDialogueMaxChars(creationMode)`；creator 三处体检与 pilot 装配层全部按模式取值。

---

## 四、逐文件改动明细

### 前端 · 共享层（creator 与 pilot 共用）

| 文件 | 改动 |
|---|---|
| `workflow/utils/dialogueTiming.ts`（新） | episode 上限 35→**60**；新增 story 50 与 `getEpisodeDialogueMaxChars(creationMode)` |
| `workflow/utils/episodeAssets.ts`（新） | 从 `episodeApi.ts` 抽出 `buildEpisodeAssetPayloads`（纯模块，无 store 依赖），creator 与 pilot 共用 |
| `workflow/utils/episodeOutline.ts`（新） | 从 `episodeApi.ts` 抽出 `buildEpisodeOutlineText(outlines, episodeNumber)`（事件分桶文本） |
| `workflow/api/episodeApi.ts` | 改为 import 上面两个共享模块；本地包装函数改名 `buildCurrentEpisodeOutlineText`（**避免同名遮蔽导致递归**） |
| `workflow/api/workflowApi.ts` | 补 `export * from '../utils/episodeAssets'`（保住 `workflowApi.buildEpisodeAssetPayloads` 的既有调用点） |
| `workflow/stores/workflowStore.episode.video.ts` | `VideoSubmitDeps` 加 `creationMode`；`prepareVideoSubmitDeps` 透传；episode 级体检按模式取阈值 |
| `shared/components/ui/EpisodeCardVideoPanel.tsx` | 片段面板 episode 级体检按 `creationMode` 取阈值 |

### 前端 · pilot 模块

| 文件 | 改动 |
|---|---|
| `pilot/utils/assetPayload.ts`（新） | 薄封装：直接转调 creator 的 `buildEpisodeAssetPayloads`（**单一事实源**，不另写口径） |
| `pilot/api/episodeApi.ts` | `GenerateEpisodesBody` 的 characters/scenes/props 改成**后端 DTO 口径**类型；新增 `batchIndex` / `prevBatchEnding` |
| `pilot/steps/StepEpisodes.tsx` | **分批生成**（切批→逐批→合并）+ 载荷过滤 + 事件分桶透传；任务条目名带批号 |
| `pilot/steps/StepParse.tsx` | 解析 id **统一 UUID 化**（后端主键 `@IsUUID()`，LLM 的 `char-xxx` 会 400）；**同步改写关系网**角色 id 引用（映射表与实体同源） |
| `pilot/steps/StepVideo.tsx` | 装配调用传 `creationMode`；视频提交传 `ratio: aspectRatio`（此前硬编码 9:16 ⇒ 改画幅即分叉）；**IR 预热改 `await`**（不等 ⇒ IR 在提交内串行同步跑，每段阻塞 2-3 分钟） |
| `pilot/contracts/videoAssembly.ts` | 接入 **episode 级**对白体检（此前只有逐镜），阈值按 `creationMode` |
| `pilot/persistence/projectStore.ts` | ①项目数据补 `sceneModel/eraModel/voiceModel/audioAssets` 的读写（整列替换漏写=清空）②分集数据补 `previousEpisodeScript/Summary/Fragments` 与 `isSimplifiedMode` 的读写 ③**409 重试改为刷新版本基准 + 非 409 不重试** ④`saveEpisodeData` 支持 `clearEpisodes` ⇒ 发 `episodesIntent:'clear'` ⑤剧本落库改**单行 upsert** ⑥`idRemap` 回写补关系网引用 ⑦新增 `episodeOutlines` 状态 |
| `pilot/api/projectApi.ts` | 新增 `saveProjectAssetApi`（`PUT /projects/:id/assets` 单行 upsert） |
| `pilot/api/taskHistoryApi.ts` | `updateLlmTaskApi` 支持 `request_data` / `response_data` |
| `pilot/tasks/taskStore.ts` | 新增 `syncRemoteIds`：拿到远端 taskId/jobId 后回写后端 llm_tasks 行（防重复计费 + 刷新可恢复） |

### 后端（两处，都是「近期升级的遗漏」）

| 文件 | 改动 |
|---|---|
| `modules/drama/application/services/episodes.service.ts` | 连续性锚点改与流式端点同源：`batchIndex>0` ⇒ 用 `prevBatchEnding`；批次 0 ⇒ 查上一集结尾 |
| `shared/ai/processors/ai-job.processor.ts` | `GenerateEpisodeJobData` 加 `batchIndex` / `prevBatchEnding` 并透传（**此前 processor 手工挑字段，把这两个丢掉了** ⇒ 队列路径永远「每批接上集」） |

### skill 执行手册

| 位置 | 改动 |
|---|---|
| 新增 §0.5 | **执行前置检查**（后端 dist 是否 rebuild——共享模板 dist 优先，只重启吃旧 dist 且日志无痕）+ **口径基线表**（6 字/秒、60/50 字上限、70-110 字/拍、24-36 片段/集） |
| §1 任务面板 | 远端 ID 回写要求；抽屉文本任务「重试」是空壳（未实施） |
| §2 装配保真 | 补 `episodeBatching.ts` / `episodeOutline.ts` 的 sucrase 转译清单；资产载荷口径的处理说明 |
| 铁律 | 新增第 10 条「口径只认一处」、第 11 条「改动不许手抄」 |
| 步骤 4 | `creationMode` 必传（review/modify）；审阅报告新增维度不是误报；**剧本落库改单行 upsert** |
| 步骤 5 | **id 必须 UUID 化** + 关系网引用同步改写；`episodeOutlines` 不能丢 |
| 步骤 11 | **大改**：请求体字段过滤表（多传/少传都 400）+ 分批切分与合并 + `batchIndex`/`prevBatchEnding` + 事件分桶 |
| 步骤 12 | IR 判定只认后端 status、批量 `check-cache`、**预热要 await**；远端 ID 回写；**对白体检只报不改**（禁止顶时长） |
| §5 | 整列替换的字段清单；**§5.1 片段清空语义**（空数组=保留、clear 才删）；**§5.2 409 纪律**（刷新版本 + 归属自证） |
| §3.3 / §6 | 进度表示例与判读基线更新到 24-36 片段 / 6-9 分钟；新增 §6.1 新旧形态判读表 |
| §7 坑清单 | 新增 21-37 共 17 条 |

指针文件 `.claude/skills/pilot-auto-run/SKILL.md` 只同步 frontmatter description
（**内容一律以源码树那份为准，两处不要各改一份**）。

---

## 五、二次核查（逐风险点）

| 风险点 | 结论 |
|---|---|
| 把 `buildEpisodeAssetPayloads` 抽走会不会打断 creator 的既有调用点？ | `workflowApi.ts` 补 re-export ⇒ `workflowApi.buildEpisodeAssetPayloads` 调用点零改动；`tsc` 全绿 ✓ |
| 抽模块会不会引入循环依赖？ | `episodeAssets → workflowUtils → workflowStore.episode.utils → projectSync.service`（**不 import workflowApi/api**）⇒ 无环 ✓ |
| `episodeApi.ts` 里本地函数与 import 同名会不会无限递归？ | **会**——已改名 `buildCurrentEpisodeOutlineText` ✓（这是抽取时的真陷阱，已避开） |
| 对话上限 35→60 会不会漏判？ | 后端权威值就是 60（`DIRECTING_CORE.md`）⇒ 35 才是错值；改后前端纯函数 38 断言全绿 ✓ |
| 故事短片（50 字）用 60 判会不会漏报？ | creator 提交路径用 `getEpisodeDialogueMaxChars(creationMode)` 按模式取 ✓；`workflowStore.episode.utils.ts` 的装配层体检用默认 60（故事短片 50-60 字会漏报一次）——**只影响 warn 文案，不影响行为**，记录为已知偏差 |
| pilot 分批会不会破坏「逐拍覆盖」解析？ | `splitScriptByBeats` 以 `【片段节拍N】` 为单位切、场头部随批走、剥形象照描述（防串装束）⇒ 与 creator 同源 ✓ |
| 剧本从 bulk 改 upsert 会不会丢数据？ | 后端 `saveProjectAssets` 按 `(project, category, episode_number)` 命中已有行并**整列替换 data** ⇒ 覆盖写、不会堆积；pilot 写的 `{script, summary}` 完整 ✓ |
| 409 重试改成刷新版本，会不会写坏数据？ | 刷新的是**版本号**不是载荷；且非 409 直接抛（不再盲试）⇒ 比原实现更保守 ✓ |
| `episodesIntent:'clear'` 会不会误删？ | 只在显式 `clearEpisodes` 时发；正常保存路径不发 ⇒ 后端按「非空=replace / 空=keep」推断 ✓ |
| pilot 补写 `sceneModel` 等字段会不会覆盖 PC 侧的新值？ | 载入时已从后端同步进 store ⇒ 保存时原样回写；**双端同时开**仍会互相覆盖（全量替换的固有问题，非本次引入）——记录 |
| IR 预热改 await 会不会卡住 UI？ | 单片段生成本来就是逐个点；预热是必要等待（creator 批量路径同样先预热再提交）；失败不阻断 ✓ |
| 后端 `batchIndex` 透传会不会影响非分批调用？ | `batchIndex` 缺省 = 0 ⇒ 走原「查上一集结尾」分支，**行为不变** ✓ |
| 共享模板类改动是否需要 rebuild？ | 本次**没有**改共享模板（提示词口径由 11-13~11-15 的既有改动提供）；但**后端代码改动**（processor/service）需要 rebuild 才生效 ⇒ 已在 §0.5 与手册里写明 |

---

## 六、验证

| 层级 | 手段 | 结果 |
|---|---|---|
| **故障实弹** | 临时 jest 探针（class-validator + 后端 DTO + 全局 ValidationPipe） | pilot 形状 **被拒 27 字段**、creator 形状 **通过** ⇒ 定位成立；探针已删 ✓ |
| 后端回归 | `npx jest src/.../shared/ai src/.../modules/workspace` | **22 套件 / 388 断言全绿** ✓ |
| 后端类型 | `npx tsc -p tsconfig.build.json --noEmit` | 无错误 ✓ |
| 前端类型 | `npx tsc -b`（app/creator） | 无错误 ✓ |
| 前端纯函数 | `tests/dialogue-timing`（38）+ `tests/episode-batching`（32） | 全绿 ✓（对话体检测试**改动前是红的**，本次修绿） |
| 手册一致性 | 源码树为唯一事实源，指针文件只同步 frontmatter | ✓ |

**未做浏览器实测**：pilot 步骤 11 的端到端（400 → 通过）需要真实模型调用与 GPU，
按「不得浏览器自测、用户实测」的约定，改完交用户在 dev 环境实测。
**未重启任何服务**（服务由用户自己管）。

---

## 七、部署与实测判读

1. **必须 rebuild 后端**：`batchIndex`/`prevBatchEnding` 的队列路径透传是后端改动；
   共享模板（`DIRECTING_CORE` / `SCRIPT_CRAFT` / 各 `modes/*.md`）本身也是 dist 优先。
2. **前端需重新构建**（新增 3 个共享模块 + pilot 侧 9 个文件改动）。
3. 实测判读（用户在 dev 环境跑一遍 pilot 步骤 11-12）：
   - 步骤 11 **不再 400**；控制台出现「分批生成: N 批 × ≤3 拍」；
   - 每批的 `batchIndex` 递增；合并后 index 连续、title 序号不重复；
   - 步骤 12 提交前控制台出现 `[对白时长体检]`（只在真超限时出现）——**出现即说明有镜装不下台词**，
     按「拆节拍 / 精简对白」处理，**不要改 duration**；
   - 任务面板出现「生成片段（第1/N批）」多条 + 「IR优化/IR复用」条目。

---

## 八、本轮**不做**（留待后续）

| 项 | 原因 |
|---|---|
| pilot 落库剥离运行期字段（`firstFrameImageUrl` / `isGenerating*` / `videoTaskId` 等进库） | creator 侧有清理逻辑，pilot 没有；改动面较大、与本次故障无关；入库的是脏数据但 PC 载入时会复位 |
| pilot 角色图片裁剪口径与 creator 对齐（pilot 只留最后一张，creator 保留全部候选供投票） | 双端来回切会丢候选；属产品口径问题，需用户拍板 |
| `currentStep` 双端语义统一 | creator 与 pilot 的步骤粒度不同（PC 步骤条 vs pilot 0-13），统一需要产品决策 |
| 故事短片在装配层体检也按 50 字取阈值 | `buildUniversalReferenceRequest` 是位置参数长签名，加参数要改 5 个调用点；只影响 warn 文案 |
| 非人类角色 `gender:"不适用"` 导致后端参考图校验整段跳过 | 需同步改 `subjectManifest.ts` + 后端正则 + 既有 spec 断言 |
| 存量 pilot 项目的剧本多行数据清理 | 只影响历史数据；新的已改 upsert，不再产生多行 |
| pilot UI 加「清空该集片段」按钮 | 误删风险高（一次空数组保存曾毁掉整集片段）；语义已支持（`saveEpisodeData({clearEpisodes:true})`），agent 侧可直接调 API，UI 暂不暴露入口 |

---

## 九、相关文档

- [[对白语速过快根因修复-容量口径跨链统一]]（语速 6 字/秒、容量口径来源）
- [[恢复第1-4集节奏-密度复原与拆段阈值回调]]（密度复原 70-110、分批生成、episode 上限 60）
- [[第1集片段被空数组保存物理删除-根治]]（`episodesIntent` 语义）
- [[IR缓存权威判定与批量重复优化根治]]（后端唯一权威 + 批量 check-cache）
- [[删除分集后数据残留与新建同号分集重复数据-根治]]（分集清单口径）
- [[主体清单道具丢失与分镜提示词只显示文字-根因与修复]]（道具按名字绑定、载荷字段口径）
