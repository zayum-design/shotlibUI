## 2. 参考装配保真方案（步骤 12 关键，禁止手抄）

pilot 的视频参考装配是 1300+ 行逻辑（`contracts/videoAssembly.ts` 的 `buildUniversalReference` +
`video/submitVideo.ts` 的 `planVideoSubmit` + `contracts/prompts.ts`）。**必须原样复用**：

1. **用 sucrase 的 Node API 转译下面 7 个文件**，产物**平铺**输出到同一个临时目录（不入库）。
   ⚠️ **不要用 `npx sucrase <单个文件> -d <目录>`**——sucrase 的命令行只接受**目录**作输入
   （`Usage: sucrase [options] <srcDir>`），单文件写法一跑就报 `scandir` 错（2026-11-26 实测）。
   把下面脚本存成 `/tmp/pilot-agent/transpile.cjs`，在 `<仓库>/app/creator` 目录下运行：

   ```js
   // node /tmp/pilot-agent/transpile.cjs [输出目录]   —— 只读前端源码，产物写入输出目录
   const path = require('path'), fs = require('fs');
   const sucrase = require(require.resolve('sucrase', { paths: [process.cwd()] })); // 从 app/creator 解析
   const SRC = path.join(process.cwd(), 'src');
   const OUT = process.argv[2] || '/tmp/pilot-agent/dist';
   const P = 'modules/create/drama/pilot', W = 'modules/create/drama/workflow', U = 'shared/utils';
   const FILES = [
     `${P}/contracts/videoAssembly.ts`,   // ① 装配（有 2 条值导入，见下表）
     `${P}/video/submitVideo.ts`,         // ② 提交决策
     `${P}/contracts/prompts.ts`,         // ③ 提示词拼接（零依赖）
     `${W}/utils/dialogueTiming.ts`,      // ④ ① 的依赖（零依赖）
     `${U}/characterTokenUtils.ts`,       // ⑤ ① 的依赖（零依赖）
     `${W}/utils/episodeBatching.ts`,     // ⑥ 片段分批（零依赖，步骤 11 用）
     `${W}/utils/episodeOutline.ts`,      // ⑦ 事件分桶文本（零依赖，步骤 11 用）
   ];
   const REWRITE = { // 转译后残留的 @/ 别名 require → 平铺目录内的相对路径（共 3 条）
     '@/modules/create/drama/workflow/utils/dialogueTiming': './dialogueTiming.js',
     '@/shared/utils/characterTokenUtils': './characterTokenUtils.js',
     '@/modules/create/drama/pilot/contracts/videoAssembly': './videoAssembly.js',
   };
   fs.mkdirSync(OUT, { recursive: true });
   for (const f of FILES) {
     const code = fs.readFileSync(path.join(SRC, f), 'utf8');
     let js = sucrase.transform(code, { transforms: ['typescript'], filePath: f }).code;
     for (const [from, to] of Object.entries(REWRITE)) js = js.split(from).join(to);
     fs.writeFileSync(path.join(OUT, path.basename(f, '.ts') + '.js'), js);
   }
   ```

   **依赖关系（2026-11-26 核实并实测转译通过；旧口径「`videoAssembly.ts` 零依赖」已作废）**：

   | 文件 | 值导入（转译后保留为 require） | 说明 |
   |---|---|---|
   | `prompts.ts` | 无（仅 `import type`） | 零依赖 |
   | `videoAssembly.ts` | **2 条**：`workflow/utils/dialogueTiming`（对白时长 / 容量验算）、`shared/utils/characterTokenUtils`（`@角色` 标记转换） | 这两个被依赖文件自身零 import。**不带它们，`require("./videoAssembly.js")` 必报 `Cannot find module '@/...'`，runner 一启动就挂**（坑 #87） |
   | `submitVideo.ts` | **1 条**：`isDerivativeVideoRefMode` from videoAssembly | 改写成 `./videoAssembly.js` |
   | `episodeBatching.ts` / `episodeOutline.ts` | 无 | 纯函数 |

   **二次核查点：转译后 `grep 'require("@/' <输出目录>/*.js` 必须零命中，才允许运行。**
2. 你的 runner 脚本 `require` 转译产物，得到 `buildUniversalReference` / `planVideoSubmit` /
   `buildGlobalPrompt` / `buildSceneFullPrompt` / `buildPropFullPrompt` 等，**与 pilot 行为逐字节一致**。
   签名（2026-11-26 核实）：
   ```ts
   buildUniversalReference(params: {
     episode; characters; scenes; props?; unfilteredCharacters?;
     currentEpisodeNumber?; maxTotalDuration?;          // 默认 15
     derivativePrevVideoUrl?; styleHints?: (string | undefined)[];
     aspectRatio?;                                      // 声明未用（画幅靠 planVideoSubmit 的 ratio 生效）
     getFormatter?; creationMode?; silent?;
   }, models: PilotVideoModel[]): UniversalReferenceResult
   planVideoSubmit(episodeId, asm, opts: {
     models; episodeNumber; episodeIndex; projectId; episodeModel;
     resolution?;      // 默认 '480p'
     duration?;        // 声明未用：body.duration 恒取 asm.totalDuration
     ratio?;           // ⚠️ 默认 '9:16' —— 必须显式传锁定画幅
     isDerivative?; derivativeRefMode?;
   }): { mode: 'video-with-references' | 'video'; endpoint: string; body: Record<string, any> }
   buildGlobalPrompt(era: Era | null, subStyleHint: string, artStylePromptHint: string): string
   buildSceneFullPrompt(scene, artStylePromptHint?, styleSystemPrompt?): string
   buildPropFullPrompt(prop, artStylePromptHint?, styleSystemPrompt?): string
   ```
   ⚠️ `planVideoSubmit` 的返回值**只有 `mode / endpoint / body` 三个字段，没有 `prewarm`**
   （旧口径已作废）：IR 预热入参从 `plan.body` 现取 6 个字段（见步骤 12）。
   `plan.endpoint` 是带片段 id 的完整路径（`/api/creator/episode/<片段id>/video-with-references` 或 `/video`），可直接 POST。
3. 提交决策严格走 `planVideoSubmit`：hasReferences → `video-with-references`（body 含
   `videoPrompt/referenceImageUrls/model(=asm.referenceModel)/ratio/duration/resolution/
   episodeNumber/episodeIndex/async/projectId` + 有参考媒体时的 `referenceVideos?/referenceAudios?/
   referenceAudioMap?/derivativeFirstFrames?`）；零参考回退 `video`（`model` 取 `episodeModel`）。
   body 中 `undefined` 字段已由它删除；duration 非有限正数时也已删除。
4. **二次核查**：拿 1 个真实片段跑装配，人工比对输出字段与 pilot 源码注释
   （submitVideo.ts 头部逐字段对照 creator 的说明）一致后才允许批量提交。
5. **片段分解的纯函数也走同一份转译产物**（步骤 11 用，别手抄）：
   - `episodeBatching.ts`：`splitScriptByBeats(script, beatsPerBatch)` / `pickBeatsPerBatch(outputTokenBudget?)` /
     `mergeBatchEpisodes(batches)`（分批切分 + 合并重排 index + 重写 title 序号）；
   - `episodeOutline.ts`：`buildEpisodeOutlineText(outlines, episodeNumber?)`（事件分桶文本，creator 与 pilot 同源）；
   - 资产载荷口径 `workflow/utils/episodeAssets.ts` 的 `buildEpisodeAssetPayloads`
     （字段过滤，**不做就会 400**）：它值导入了 `workflowUtils.ts`，而后者依赖 zustand store / IndexedDB
     ⇒ **整条链无法在 Node 里 require**（pilot 的 `utils/assetPayload.ts` 也因 `@/` 值导入它而同样不可用）
     ⇒ 转而**按步骤 11 的字段表手工构造**（字段口径以 `episodeAssets.ts` 源码为准，不要凭印象写）。

### 步骤 12 · 逐片段视频生成（**每片段一个 subagent 并行，并发 2~3**；整集合成在步骤 13）

**编排模型（2026-11-26 升级）**：主 agent 把每个可见片段派给一个**视频片段生成 subagent**
（Claude Code 原生 Agent tool），每个 agent 独立完成「装配 → IR 预热 → 提交 → 两阶段轮询」，
返回结构化结果；主 agent **串行收活 + 串行落库**。
**同时在跑的 agent 上限 2~3**（GPU/ComfyUI 队列共享，见 `multi-agent.md` 的硬上限表）；
同一片段内部仍严格串行（IR 必须等完成才提交），**并行只发生在片段之间**。
派活模板、返回契约、401 处置见 `multi-agent.md`。

对每集内每个片段（episodeIndex 从 0 计；**可见列表** = `episodes.filter(e=>!e.deleted)`，
衍生前置与上一片段定位一律按可见列表）：
1. **衍生生成前置**（仅 isDerivative 片段，复刻 PC `prepareDerivativeFirstFrame`）：
   见「步骤 12 增补 · 片段衍生」。非衍生片段跳过本步。
2. **装配**：`buildUniversalReference({episode:片段, characters, scenes, props, currentEpisodeNumber:<集号>,
   maxTotalDuration:episodeMaxDuration, styleHints:[subStyleHint, artStylePromptHint], creationMode,
   derivativePrevVideoUrl:<见衍生增补>}, models.video)`。
3. **提交决策**：`planVideoSubmit(片段.id, asm, {models:models.video, episodeNumber:<集号>, episodeIndex,
   projectId, episodeModel:videoModel, resolution:<锁定分辨率>, ratio:<锁定画幅>,
   isDerivative:片段.isDerivative, derivativeRefMode:片段.derivativeRefMode})`。
   ⚠️ **`ratio` 必须显式传**（漏传会静默回退硬编码的 `'9:16'`，非竖屏项目的提交体就错了——旧手册漏了它）；
   `duration` 选项声明未用，body 时长恒取装配结果的 `totalDuration`。
4. **IR 预热门控**：目标模型 `supports.context_ir` 为真时，**先等 IR 完成再提交视频**
   （不等待 ⇒ IR 还没算完就提交 ⇒ adapter 在提交内串行同步跑 IR，每段阻塞 2-3 分钟）。
   **pilot 页面的口径 = 逐片段预热**（agent 串行出片，照此即可）：
   - 入参**从 `plan.body` 现取 6 个字段**（与真实提交同源；`plan` 上**没有** `prewarm` 字段）：
     ```js
     const irBody = {
       videoPrompt: plan.body.videoPrompt, model: plan.body.model,
       duration: plan.body.duration, ratio: plan.body.ratio,
       firstFrameUrl: plan.body.firstFrameUrl,          // pilot 装配路径不产生该键 ⇒ undefined ⇒ 首帧不进 IR
       referenceImageUrls: plan.body.referenceImageUrls,
     }
     ```
   - `POST /api/creator/episode/:id/minimaxh3-ir-preprocess`（`:id` = **片段 id**）body 即 `irBody`
     （字段全集：`videoPrompt`（必填，空 ⇒ 400「缺少提示词」）/ `model?` / `reprocess?` / `checkOnly?` /
     `duration?` / `ratio?` / `firstFrameUrl?` / `lastFrameUrl?` / `referenceImageUrls?` / `projectId?`）
     → 剥层后 `res.data.status`：
     - `cached` ⇒ 命中缓存，零成本，直接提交视频（任务名改用 `IR复用: …`）；
     - `skipped` ⇒ 模型或 IR 后端不具备条件，未执行优化（**不是失败**）⇒ 直接提交视频，报告注明；
     - 其余（在途）⇒ 每 3s 查 `GET /api/creator/episode/minimaxh3-ir/status?episodeIds=<片段id>`
       （单次最多 50 个 id）至 `res.data[片段id].irProcessed`（完成）/ `.error`（失败）；
       上限 100 次（≈ 5 分钟）。IR 服务并发默认 5，别人的批量任务占满时会在队列里等；**超时不阻断**，继续提交。
   - 预热与提交**必须同源**：`firstFrameUrl` / `lastFrameUrl` 进 IR 缓存签名。creator PC 有个片段级开关
     「首帧进 IR」（`episode.irIncludeFirstFrame`，批量路径不支持）会把衍生首帧置顶进参考图——
     **pilot 装配层不支持该开关**（衍生尾帧走 `derivativeFirstFrames` 后置拼接，不进 IR）
     ⇒ agent 一律走基础态、不传首尾帧，预热与提交自然同源。
   - **批量 `check-cache` 是 creator PC 批量队列的口径，不是 pilot 的**（pilot 页面不做批量缓存判定；
     旧手册把它写成主流程，已更正）。agent 串行出片**不需要**它；确实要一次摸底（比如续作前想知道哪些片段的
     IR 要重做）可用 `POST /api/creator/episode/minimaxh3-ir/check-cache`
     `{items:[{episodeId, videoPrompt, model?, duration?, ratio?, firstFrameUrl?, lastFrameUrl?, referenceImageUrls?}]}`
     （上限 200 项；只读、不触发 IR；返回每项 `status ∈ cached / stale / absent` 与 `diff.summary`）。
     ⚠️ **禁止逐片段循环调它**——那正是撞全局限流的老问题。
   - ⚠️ **「要不要重做 IR」只有后端一个权威**（比对**组装后**的提示词快照）。
     **禁止**用本地 prompt 签名（前端提示词+时长+画幅+参考图 URL）判断「这段跑过了」——
     两端口径不一致时前端以为跑过而跳过 ⇒ 后端判快照失效 ⇒ IR 退化成提交内串行同步执行。
     只认后端返回的 `status`。
   - ⚠️ **IR 缓存整批失效属预期，不是故障**：IR 输入签名含口径版本号，SaaS 下还含会员的 IR 配置画像。
     2026-11-26 SaaS 改造把版本号从 v4 升到 v5（direct 从 v6 升到 v7）⇒ **存量 IR 行全部失效**，
     每个片段首次提交都会重跑一次 IR（每段 20~95s × 20-36 段 ≈ 8~60 分钟）。之后负面词表 / 模板 /
     会员 IR 配置一变也会触发同样的事。⇒ 交付报告里写明「本次为 IR 全量重做」，不要当成异常反复重试。
   - ⚠️ **SaaS 专属**：会员没在「设定」里选 IR 后端（`MINIMAXH3_IR_BACKEND`）⇒ H3 视频提交直接
     400 `MEMBER_IR_NOT_CONFIGURED`（不再静默跳过 IR）。这是配置缺失，停下让用户去填（铁律 #22）。
   - ⚠️ **IR 质量门已加严（2026-11-21）**：`overall_soundscape` 必须写出**具体声源**，
     `Room tone.` / `Quiet ambience.` 这类占位底噪会被**拒收重采样**（每次 20~95s）；
     `non_diegetic_music` 业务口径恒为 `N/A`（本项目背景音乐由后期统一配轨，模型不生成配乐）。
     ⇒ 重采样成本上升，但**仍按错误注解的「建议」段驱动动作**，不要按文案关键词猜（坑 #8）。
   - ⚠️ **`unrecoverable` 不是一档，是三类，处置各不相同（2026-11-21 核实）**：
     后端终态化时会把 `OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED` 与 `details.unrecoverable===true`
     统一标成 `unrecoverable:true` 抛给公共层（`minimaxh3-ir.service.ts`），
     所以**只看到 `unrecoverable:true` 不能一律「不重试不改提示词」**——必须按 **error code** 分流：

     | 错误码 | 含义 | 正确处置 |
     |---|---|---|
     | `OPENH3_REFERENCE_IMAGE_UNAVAILABLE` | 参考图**全部**确认失效（不降级为纯文本写作） | **换参考图 / 重新生成该图**；重试必然再死 |
     | `OPENH3_CONTEXT_BUDGET_EXCEEDED` | 上下文预算不足（**视觉 token 占大头**） | **减少参考图数量**，或让管理员上调 vLLM `--max-model-len`；同输入重试必然再超 |
     | `OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED` | direct 输出校验失败（台词逐字/牌面/别名等），已按预算重采样仍失败 | **改输入侧提示词**后重跑（改输入侧不违反「IR 产物禁止人工修正」）；同样输入重试无意义 |

     ⇒ 三类都**不要无脑重试**，但**第 2 类要减参考图、第 3 类要改输入侧**；
     仍按错误注解的「建议」段驱动动作（坑 #8），不要按文案关键词猜。
   - ⚠️ 最终 prompt 里「**禁止生成背景音乐，但环境音必须要有**」这条会出现**两次**
     （pilot 装配后缀一次 + 后端 `VIDEO_NEGATIVES` 出口再挂一次）⇒ **属预期**，
     语义一致，不要当成重复注入 bug 去排查。
   任务落库类型 `minimaxh3-ir`。
   **IR 出错处理协议（按错误注解的「建议」段驱动动作，勿按原始错误文案关键词猜）**：
   错误文案格式为「原始错误｜原因:…|建议:…」（后端 annotateIrError 注解，16 条规则+兜底，
   见 `updates/2026-11-03-IR错误返回原因与处理建议注解.md`），按建议分类处置：
   - **建议含「调整提示词/减少参考图」**（如 Context-IR 任务 cancelled/failed 等提示词相关
     错误）：**按建议修改该片段的生成提示词（输入侧）**——保守修订 `episodes[i].videoPrompt`
     （保留 `@角色/#场景/【分镜N】` 结构标记，只改错误点名的内容；建议含减少参考图时同步
     裁剪 `referenceImageUrls` 到尾帧图1+角色头像等关键图）→ `saveEpisodeData` →
     重新 IR 优化（`reprocess:true` 跳缓存强制重跑）→ 成功后继续生成视频。
     每次修订打决策日志（修改点 + 前后摘要）；**改提示词重跑上限 2 次**。
   - **限流（429/rate_limit）/网络瞬断/5xx**：不改提示词，退避后重试；
   - **「IR 已中止」类**：视频队列联动中止，重新触发即可，不改提示词；
   - **环境/密钥类（401/403/后端未配置）、SaaS 配置缺失类**：非 agent 可解，暂停上报用户。
   重试/修订耗尽仍失败 → **降级不阻断**：直接生成视频，交付报告标注该片段未 IR 优化。
   ⚠️ 铁律：**IR 产物（优化后提示词）禁止人工修正**——只能改输入侧提示词或换后端
   （memory: ir-output-never-hand-edit，实测越修越差、21 条修正已全量回滚）。
5. **提交视频**：`POST {BASE}{plan.endpoint}`（即 `/api/creator/episode/:id/video-with-references` 或 `/video`，
   **`:id` 是片段 id**），body=plan.body（`async:true` 已在 body）。响应 `{taskId}` 或 `{jobId}`。
   ⚠️ 两种 429 要分清：`ThrottlerException: Too Many Requests` = 撞全局限流（退避后续，任务没丢）；
   `该片段已有视频生成任务在运行，请等待完成后再试` = 后端防重（同片段有在途 Bull job，或 running 任务行
   携带的远端 taskId 仍在跑）⇒ **找回在途任务接着等**（§1 的 `job-by-episode`），不要当失败重提。
6. **两阶段轮询**（pilot runVideoTask 同口径）：
   - 只有 jobId：每 3-5s `GET /api/creator/queue/job/:jobId`，从 `progress.taskId` 或
     `result.data.taskId` 挖远端 taskId（≤10min）。job `delayed` 且
     `failedReason=="__VIDEO_POLLING_PENDING__"` 是后端延迟自轮询正常协议，**不判死**继续等。
     ⚠️ job 被 `removeOnComplete`/Redis 抖动清掉 ⇒ `/queue/job/:jobId` 返 **404「任务不存在」** ⇒
     **改查 `GET /api/creator/llm-tasks/:id`**（按 id 查单条任务行，2026-11-21 新增）拿终态与产物。
     （**403「无权访问该任务」** = 这个 job 不是当前会员提交的 ⇒ 登录账号不对，见铁律 #26。）
   - 阶段2：每 10s `GET /api/creator/episode/:id/video-task/:taskId?modelId&projectId&episodeNumber&
     episodeIndex&resolution`（≤1080 次≈3h）。这一步带归属校验：不是本人的片段 ⇒ 404「分集不存在」
   - `status ∈ completed/success/succeeded/done` 且有 videoUrl → 成；
     `failed` → **容错重查 5 次**（间隔 10s，ComfyUI 执行空窗误报，恢复则重置计数），仍失败才终态；
     `timeout` → 终态失败。
 7. **写回（主 agent 串行做，subagent 不落库）**：收齐 subagent 的结构化结果后，主 agent 逐个
    `episodes[i].generatedVideoUrl = videoUrl`，并即时 `saveEpisodeData`（防中断丢失）。
    ⚠️ 提交成功后**立刻把远端 taskId / jobId 回写后端 llm-tasks 行**：
   `PUT /api/creator/llm-tasks/:id {request_data:{videoTaskId, jobId}}`
   （⚠️ **2026-11-21 起后端 `request_data` 已改为「合并」语义** ⇒ 只回写这两个字段即可，
   不必先 GET 全量 metadata；旧的「整列替换 ⇒ 以条目最新 metadata 为底合并」口径已作废）。
   不回写的后果：① 后端防重的第二层（running 行携带的远端 `videoTaskId`）失效 ⇒ Bull job 已结束
   但远端仍在跑的窗口期，同片段重复提交**不被拦**（可能重复计费）；
   ② 刷新后前端判「页面刷新，任务中断（不可恢复）」⇒ 已出片的片段拿不回。
8. **对白容量体检（只报不改）**：提交前跑一次体检，把超限片段写进交付报告。
   - 口径：正常语速 **6 字/秒**，单镜下限 = 台词正文字数 ÷ 6 + 1 秒；
     单个 15 秒片段对白上限 **60 字**（三模式统一）——⚠️ **不要用 35**（那是 2026-11-15
     第五轮的中间值，会把每个正常片段误报成超限）。
   - ⚠️ 电影叙事 / 氛围影像**没有对白密度下限**（2026-11-29 三模式提示词完全隔离）：
     零对白的片段、长镜、空镜、硬切都是合法的，体检只查「超 60 字」，不要因为「台词太少」报问题。
   - 超限 ⇒ 成片会「加速念白（念经）」。
   - ⚠️ **只体检，禁止擅自改 `duration` 顶时长**：分镜提示词里内嵌了单镜秒数
     （`【分镜N | Xs】`），**真正约束台词时长的是提示词里的单镜秒数**，不是请求里的总时长；
     顶总时长治不了念经，却会造成「提示词 / 请求时长 / 面板显示 / 积分预估 / DB 记录」五处口径分叉。
   - 修法交给人（拆节拍 / 精简对白）或交给上游提示词规则；**无人值守流程不自行改剧本**。
9. **衍生连锁**（衍生策略非 none 时）：该片段视频生成成功后，按
   「步骤 12 增补 · 片段衍生」在其后插入衍生片段并继续队列。

全部**可见**片段都有 `generatedVideoUrl` ⇒ 进入**步骤 13**（整集合成在那里做）。

#### 步骤 12 的并行边界与 H3 IR 注意（2026-11-26 改为片段间并行）

- **片段之间并行、片段内部串行**（2026-11-26 升级）：
  - **可并行**：不同片段的 subagent 同时跑「装配 → IR 预热 → 提交 → 轮询」，最多 2~3 个并发；
    后端提交返回 jobId/taskId，各 agent 轮询自己的任务互不依赖。
  - **必须串行**：① **同一片段内部** IR 预热必须等完成才提交（否则 IR 在提交内串行同步跑，每段阻塞 2-3 分钟）；
    ② **落库**由主 agent 串行做（`episodes[i].generatedVideoUrl` / llm-tasks 回写 / 衍生片段插入）；
    ③ 并发上限 2~3，不要无限并发——超过 3 会与 H3 IR 预热抢 ComfyUI 队列、互相拖慢，且显存碎片风险上升；
    ④ 全局限流 100 次/分钟/IP 是所有 subagent 共用，多个轮询循环不要同时高频打。
  - **失败定位**：每个 subagent 按 `multi-agent.md` 的返回契约带回 `{episodeId, episodeNumber, jobId,
    videoUrl, status, error}`，主 agent 据此定位是哪一段失败；H3 的 IR 失败会以「视频生成失败」出现，
    按 §第 4 条的 IR 错误注解协议判，不要当成普通视频失败盲目重试。
- **H3（`supports.context_ir`）的 IR 优化**：详细协议见**步骤 12 第 4 条**（逐片段 `preprocess` →
  只认后端 status → 预热等完成 → 错误按「建议」段驱动动作 → 失败降级不阻断）。四条易错点：
  1. IR 预热**每片段只发一次** `preprocess`，状态用 `status` 轮询；不要循环调 `check-cache`
     （100 次/分钟是按 IP 计的全局限流，所有 subagent 共用）；
  2. 预热**要等完成再提交视频**（否则 IR 在提交内串行同步跑，每段阻塞 2-3 分钟）；
  3. **IR 产物禁止人工修正**（只能改输入侧提示词或换后端，memory: ir-output-never-hand-edit）；
  4. 预热入参与真实提交**同源**（都从 `plan.body` 取；`irBody` 不含 `derivativeFirstFrames`——
     衍生尾帧不进 IR 输入，H3 走后置拼接）。

### 步骤 12 增补 · 片段衍生（PC 版同款，源：`workflowStore.episode.derive.ts`）

pilot 页面已原生支持片段衍生（StepVideo 片段衔接区 + 一键衍生按钮，2026-11-03 补齐，
与 PC 版同口径）；类型与装配层 `contracts/types.ts`（Episode.isDerivative /
derivativeRefMode / firstFrameImageUrl / firstFrameImageAssetId / firstFrameSourceVideoUrl，
Scene.isDerived）与 `contracts/videoAssembly.ts`（衍生尾帧作图1 / H3 后置拼接 /
derivativePrevVideoUrl → referenceVideos[0]）是衍生的底层事实源。无人值守自动模式下
agent 仍按本节流程自主执行（不依赖页面点击），交互口径与页面一致。

**A. 一键衍生（源片段视频生成成功后执行）**
1. 前置：源片段（可见列表第 N 个，1 起）必须有 `generatedVideoUrl`，否则先正常生成。
2. 截尾帧：`POST /api/creator/video/capture-last-frame` `{videoUrl:<源视频>, projectId}`
   → `{assetId, url, filename}`。⚠️ **截帧失败是 HTTP 200 + `success:false` + `message`**
   （`videoUrl` / `projectId` 缺失才是 400）⇒ 必须判 `success` 再取值（坑 #91）。
   （按时间点截帧用 `POST /api/creator/video/capture-frame`
   多传 `timestamp` 秒，可选。）
3. 建衍生场景并入资产池：`{id:<uuid>, name:"片段N视频尾帧 参考场景", description:"片段衍生自动创建",
   location:"", timeOfDay:"", season:"", weather:"", imagePrompt:"", model:"",
   imageUrls:[url], imageAssetIds:[assetId], isDerived:true, isNew:true}` → `PUT assets/bulk` 全池保存。
4. 组装衍生片段（**插在源片段之后**，数组顺序=可见顺序）：
   ```json
   {
     "id": "<uuid>", "title": "片段N衍生", "description": "", "videoPrompt": "",
     "model": "<源片段model>", "videoGenerationMode": "reference_image",
     "videoDuration": 5, "videoResolution": "<源片段resolution或480p>",
     "shots": [{ "id": "<uuid>", "duration": 5, "cameraMovements": [],
                 "shotType": "medium", "cameraAngle": "eye_level",
                 "lighting": "natural", "mood": "bright",
                 "prompt": "延续上一片段的剧情与画面风格。",
                 "rawPrompt": "延续上一片段的剧情与画面风格。" }],
     "isDerivative": true,
     "firstFrameImageUrl": "<尾帧url>", "firstFrameImageAssetId": "<尾帧assetId>",
     "firstFrameSourceVideoUrl": "<源视频URL>",
     "derivativeRefMode": "first_frame",
     "index": <当前 episodes 数组长度>
   }
   ```
   `index` 是**数字**：取当前 `episodes` 数组长度，保证唯一且大——防止 scene 按 index 匹配互相覆盖
   （落库后端会把它重写为 0 基数组位置，这是正常的，不用改回）。
   ⚠️ **禁止**在 prompt 里插「首帧使用片段N视频尾帧参照图片1」类文字（会作为无效图号
   提交给模型；衍生关系只走 isDerivative + firstFrame 字段标记）。
5. 落库：分集数据（episodes 全量，含新片段）+ 项目数据。

**B. 衍生片段生成前置（每个 isDerivative 片段生成前必跑，幂等）**
1. 取可见列表中紧邻上一片段（`episodes.filter(e=>!e.deleted)` 内前一个）；第一个片段
   或上一片段无视频 → **中止该片段**（衍生链断，记 failed 原因，其余片段继续）。
2. 幂等三条件齐（`firstFrameImageAssetId && firstFrameImageUrl &&
   firstFrameSourceVideoUrl === 上一片段当前 generatedVideoUrl`）→ 直接通过。
   上一视频重出（URL 变化）→ 必须重截（否则拿旧尾帧锚定新画面，静默错位）。
   ⚠️ 只凭 assetId 跳过会死锁：URL 不落库靠 resolve 还原，资产行缺失时永远无法自愈。
3. 未就绪则：截尾帧（同 A-2）→ 建衍生场景 isDerived（同 A-3）→ 更新片段
   `firstFrameImageUrl/firstFrameImageAssetId/firstFrameSourceVideoUrl` → 落库。
4. agent 按可见顺序逐个生成，前序完成才轮到衍生片段，天然满足 PC 批量「前序同批跳过
   预截、运行时截帧」的时序要求——但每个衍生片段提交前都要完整跑一遍本检查。

**C. 衍生片段的装配与提交差异**
- `derivativeRefMode='first_frame'`（默认）：`derivativePrevVideoUrl` 传**空串**——
  不提交上一视频；装配内部把尾帧作图1静态软锚点（非 context_ir）或进
  `derivativeFirstFrames` 后置拼接（context_ir，尾帧不进 IR 输入）。agent 无额外动作。
- `derivativeRefMode='video'`（参考视频=视频延长）：`derivativePrevVideoUrl` = 上一片段
  `generatedVideoUrl`（**公网 URL 原样传，禁 asset:// 替换**——AIGC 组视频资产传 asset://
  会被火山判 internal error 500）；装配将其排 `referenceVideos[0]`；`planVideoSubmit`
  opts 传 `isDerivative:true, derivativeRefMode:'video'` 后自动在提示词【分镜时间线】前
  注入「向后延续<Video 1>，画面无缝延续，」。⚠️ 该方式要求目标模型
  `supports.reference_video`，不满足时装配仅告警、接续失效——agent 应预检，不满足则
  回退 `first_frame` 方式并记日志（Seedance 全能参考禁止 firstFrameUrl 锁首帧，勿混用）。
- IR 预热与提交同基础态口径（预热入参 `irBody` 不含 derivativeFirstFrames）；IR 出错按步骤 12
  第 4 条的「IR 出错处理协议」执行（改提示词重试上限同样计 2 次）；
  其余提交/两阶段轮询/写回与常规片段完全一致。
- 衍生片段的视频任务名带「衍生」字样（如 `生成视频: 片段2衍生`），llm-tasks
  落库类型同为 `episode-video`。

### 步骤 13 · 合并预览（连看 + **整集合成**）

pilot 的步骤条共 14 步，第 14 步（索引 13）是「合并预览」，它做两件事：
- **连看**：把已就绪的片段视频按顺序连播（纯 UI，agent 无需 API 动作）；
- **合成整集**（真实拼接；2026-11-07 起从步骤 12 移到了这里）：页面的「合成整集」按钮在
  **全部可见片段都有视频**且尚未合成时可点。该步骤**不受步骤门控限制**，任何时候都能点开。

⚠️ 手册旧版把合成写在步骤 12、并称步骤 13「agent 无需 API 动作」——**与源码相反，现更正**。
**整集合成是 agent 在步骤 13 要做的唯一动作**：

```bash
POST {BASE}/api/creator/episode/compose
{ "segments": [{"videoUrl": "<片段1视频>"}, {"videoUrl": "<片段2视频>"}, ...],   # 按可见顺序，只含有视频的片段
  "projectId": "<projectId>" }
```
→ 剥层后 `{videoUrl}` → 写分集数据 `composedVideoUrl`（+ 项目数据全量回写，§5.0）。
pilot 页面合成后同样 `saveEpisodeData` + `saveProjectData`，并把步骤 12 标记为完成。
任务面板：`task_type='episode-compose'`，任务名 `合成整集视频`。

⚠️ **合成失败是 HTTP 200 + `success:false`**（2026-11-21：合成会先做**音轨探测**，
探测失败会**中止合并**并返回 `{success:false, message:"第 N 个片段音轨探测失败…", data:{videoUrl:''}}`）
⇒ **必须判 `success`，不能只看 HTTP 状态码**；注意**判在哪一层**（§0 剥层算法）：
- **未剥层**（直接读原始响应体）：判 `json.data.success`，失败文案在 `json.data.message`；
- **已按 §0 剥层**：判**顶层** `res.success`（剥层后 `res.data` 已是 `payload.data` = `{videoUrl}`，
  `res.data.success` 恒为 undefined ⇒ 照它判会把**每一次成功合成都误判成失败**）；
  失败文案剥层时会被丢掉 ⇒ 要贴原文就保留原始响应体或从 `json.data.message` 取。
`success:false` 时按「该片段视频损坏」处理（重出该片段再合成）。

**agent 跑到步骤 13 合成完成即为本流程终点**；成片与片段视频的人工复核由用户在 pilot 页面自行进行。

