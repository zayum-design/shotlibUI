# 2026-11-03 pilot-auto-run 执行型 skill：给话题全自动按 pilot 流程做剧

## 需求

写一个大模型读的 skill：给一个话题，完全按照 pilot 流程自动做完一整集短剧
（剧本概述 → 全部视频生成），全程不要人工干预；所有步骤的更新内容都能在
pilot 页面（/pilot/:projectId）同步看到，包括进行中的任务。

## 方案

新增执行型 skill `.claude/skills/pilot-auto-run/SKILL.md`（与既有开发型
`drama-autopilot-dev` 并列；后者是开发 pilot 前端用，本 skill 是「扮演 pilot
用户跑全流程」用，零代码改动、纯 HTTP 驱动）。

skill 内容全部以 creator 内 pilot 副本源码为唯一事实源逐文件核实后写成：

| 主题 | 核实来源 |
|---|---|
| 13 步顺序/每步端点与 body | `pilot/steps/Step*.tsx`、`pilot/api/*.ts` |
| 落库白名单/步骤→保存映射/断点推断 | `pilot/persistence/projectStore.ts`（PROJECT_DATA_FIELDS / EPISODE_DATA_FIELDS / persistForStep / deriveProgress） |
| 鉴权与剥层 | `pilot/api/client.ts`（Bearer `pilot-local` 开源版直通；`{code,message,data:{success,data}}` 双层） |
| 任务面板可见性 | `pilot/api/taskHistoryApi.ts` + creator `shared/stores/taskQueueStore.ts:33-95`（backendTaskToEntry 映射口径） |
| 轮询协议 | `pilot/tasks/taskStore.ts`（Bull 3s/60min；视频两阶段 10s/3h；failed 容错重查 5 次） |
| 视频装配保真 | `pilot/contracts/videoAssembly.ts`（1210 行，全自包含）+ `pilot/video/submitVideo.ts` + `pilot/contracts/prompts.ts` |

skill 的七个核心设计：

1. **任务面板可见协议**：agent 每次提交任务即 `POST /api/creator/llm-tasks` 建单
   （creator 口径 task_type，request_data 带 jobId/videoTaskId），终态
   `PUT` 回写——pilot 任务面板每次打开都会合并这张表。
   同时如实记录已知显示口径：页面外在途行会被前端映射为「页面刷新，任务中断」
   （taskQueueStore.ts:53-70 对陌生 running 行的既有假设），回写 completed 后正常。
2. **装配保真**：禁止凭印象重写 1200 行装配逻辑；用 creator node_modules 自带
   sucrase 把 videoAssembly/submitVideo/prompts 三个文件转译为 JS 直接 require，
   与 pilot 逐字节一致。
3. **13 步剧本逐步写明**：端点、body、轮询、落库顺序、可见性，每步注明二次核查点。
4. **统一分集数据契约**：乐观锁 version（409 重试 3 次）随写随带。
5. **断点续跑**：重入时按 deriveProgress 同口径自检，读现状→缺则补→幂等。
6. **已知坑清单**：assets/bulk 差量软删必须全池、idRemap 回写、strip imageUrl、
   `__VIDEO_POLLING_PENDING__` 是正常协议、IR 失败不阻断、防重复提交等
   （全部来自 updates/ 历史排障与 memory）。
7. **runner 形态建议**：/tmp 下 Node 状态机 + run_in_background + Monitor 盯日志。

## 改动文件

- 新增 `.claude/skills/pilot-auto-run/SKILL.md`（唯一改动，纯文档）

## 二次核查（对 skill 内容本身）

1. sucrase 转译可行性：`videoAssembly.ts`/`prompts.ts` 的 `@/` 导入全为 import type
   （转译即消失）；`submitVideo.ts` 有值导入 `isDerivativeVideoRefMode`——skill 已
   写明转译后 require 路径需 sed 改写为 `./videoAssembly.js` 且 grep 无 `@/` 残留；
2. 分集版本号读取端点修正：`GET /api/creator/drama/episodes/{episodeId}` 响应
   `episodeData.version`（初稿误写为 list 端点，已修）；
3. 道具提示词函数：`buildPropFullPrompt` 确在 `contracts/prompts.ts:47`（初稿漏写，已补）；
4. 零回归面：未改任何代码，仅新增 skill 文档，无运行路径受影响。

## 待用户验证

1. 下次让 Claude「按 pilot 流程给话题 X 自动做剧」时，确认新 skill 被触发；
2. 实跑中观察：/pilot/:projectId 步骤同步、任务面板条目（含在途行的「中断」
   显示口径是否符合预期文案）、断点重入是否正常。

---

## 追加（同日）：步骤 12 增补片段衍生（PC 版同款）

### 需求

skill 步骤 12 缺失片段衍生能力，参照 PC 版（creator workflow）补齐并更新 skill。

### 源码核实结论（关键前提）

pilot 副本**已完整具备衍生的类型与装配支持**，缺的只是 UI 与编排：
- `pilot/contracts/types.ts`：Episode.isDerivative / derivativeRefMode('video'|'first_frame') /
  firstFrameImageUrl / firstFrameImageAssetId / firstFrameSourceVideoUrl / deleted / index，
  Scene.isDerived 全部在位（274-326 行）；
- `pilot/contracts/videoAssembly.ts`：衍生尾帧作图1（867-883，非 context_ir 置顶图1 /
  context_ir 走 derivativeFirstFrames 后置拼接）、derivativePrevVideoUrl → referenceVideos[0]（739）、
  reference_video 能力告警（751-753）均已实现；
- `pilot/video/submitVideo.ts`：planVideoSubmit opts 本就接收 isDerivative/derivativeRefMode，
  'video' 方式自动注入「向后延续<Video 1>，画面无缝延续，」引导语（104-112）。

因此 skill 只需补齐 PC `workflowStore.episode.derive.ts` 的两个动作编排，agent 即可
纯 API 实现衍生，零代码改动。

### skill 增补内容（`.claude/skills/pilot-auto-run/SKILL.md`）

1. **启动确认新增「衍生策略」参数**：none（默认）/ last / all / 指定序号列表；
2. **步骤 12 重排为 8 条**：新增「衍生生成前置」与「衍生连锁」两条，装配/提交决策
   补 derivativePrevVideoUrl 与 isDerivative/derivativeRefMode 入参；
3. **新增「步骤 12 增补 · 片段衍生」章节**：
   - A 一键衍生（复刻 deriveEpisodeFromVideo）：`POST /api/creator/video/capture-last-frame`
     截尾帧 → 建 isDerived 衍生场景入资产池 → 组装 5s 衍生片段（isDerivative /
     firstFrame 三字段 / derivativeRefMode='first_frame' / **index 取数组长度唯一大值**）
     插源片段后 → 落库；prompt 禁插尾帧参照文字（无效图号陷阱）；
   - B 生成前置（复刻 prepareDerivativeFirstFrame）：紧邻上一片段定位按可见列表
     （filter !deleted）、幂等三条件（assetId+URL+**来源视频 URL 指纹**）、缺一重截
     （只凭 assetId 会死锁的踩坑记录）、链断中止单片段不拖垮全队列；
   - C 提交差异：'first_frame' 传空串不提交上一视频；'video' 方式上一视频只传公网 URL
     （asset:// 被火山判 500 的实测结论）、要求 supports.reference_video 预检回退；
     IR 预热同基础态口径；
4. **完成判定修正**：step12 按全部**未删除**片段有视频判定（pilot allGenerated
   的 episodes.every 含 deleted，skill 明确按可见列表口径）；
5. **已知坑清单**新增衍生三坑（index 冲突/幂等死锁/asset:// 500）；
6. frontmatter description 补「含 PC 同款片段衍生/视频延长」。

### 二次核查

逐字段对照 PC `workflowStore.episode.derive.ts`（衍生片段字段 121-155、幂等检查
184-202、截帧端点 25-52）与 pilot 装配（858-883）：场景字段、片段字段、index 语义、
截帧端点 body、两种 derivativeRefMode 的装配行为全部一致；skill 步骤 12 编号重排后
通读无误；零代码改动。

### 待用户验证

带衍生策略实跑一次（如 all）：衍生片段出现在 /pilot 步骤 12、尾帧作图1/参考视频
两种模式产物连续性、上一视频重出后重截行为。

---

## 追加 2（同日）：pilot 页面补齐片段衍生功能（StepVideo）

### 需求

pilot 页面（/pilot 步骤 12）也缺失片段衍生功能，参照 PC 版补齐。

### 方案（全部前端，后端零改动）

前提核实：pilot 的 `contracts/types.ts` 与 `contracts/videoAssembly.ts` 原生支持衍生
（isDerivative/derivativeRefMode/firstFrame 三字段、尾帧作图1、derivativePrevVideoUrl、
H3 derivativeFirstFrames 后置），缺的只是 UI 与编排——与 PC 版
（`workflowStore.episode.derive.ts` + `EpisodeCard` 片段衔接区 +
`EpisodeCardVideoPanel` 一键衍生按钮）对齐补齐。

**新增文件（2）**：
- `pilot/api/videoApi.ts`：`captureFrameApi` —— `POST /api/creator/video/capture-last-frame`
  `{videoUrl, projectId}` / `capture-frame` 多传 `timestamp`（逐字段对照 PC captureFrameAsset）；
- `pilot/video/derive.ts`：pilot 版两个衍生动作（复刻 PC 口径，适配 pilot zustand/落库通道）：
  - `pilotDeriveEpisodeFromVideo`（=deriveEpisodeFromVideo）：截尾帧 → 建 isDerived 衍生场景
    （入资产池+本集视图）→ 组装 5s 衍生片段（isDerivative + firstFrame 三字段 +
    derivativeRefMode='first_frame' + **index=episodes.length 唯一大值**）插源片段后 →
    `saveAssets` 全池 + `saveEpisodeData` 权威落库；
  - `pilotPrepareDerivativeFirstFrame`（=prepareDerivativeFirstFrame）：可见列表定位紧邻
    上一片段 → 幂等三条件（assetId+URL+**来源视频 URL 指纹**，缺一重截）→ 截帧 + 衍生场景
    + 更新片段三字段 + 落库；落库失败不阻断（生成前幂等检查自愈）。

**修改 `pilot/steps/StepVideo.tsx`**：
1. 片段衔接区（canDerive=非首个可见片段）：Radio.Group（首帧参考/参考视频，
   optionType button）+ Switch 衍生片段 + 提示文案 + 预览区（参考视频=上一视频播放器；
   首帧参考=尾帧图；上一视频未生成=警告；截帧中=进行中）——1:1 对照 PC EpisodeCard
   片段衔接区（PC 的「从视频选一帧」自定义选帧弹窗未纳入 v1，默认尾帧）；
2. 开关/方式切换处理：开启或切回首帧参考即预截尾帧（幂等），关闭清除 firstFrame 三字段，
   状态 best-effort 落 `saveEpisodeData`；
3. 生成前置守卫 `guardDerivativeBeforeGenerate`：衍生片段生成前上一片段必须有已生成
   视频，否则拦截提示；通过后装配前**重读最新片段**（prepare 刚注入的 firstFrame 字段
   对闭包 ep 已过期，PC EpisodeCard 同款处理）；
4. `buildPlanFor` 补衍生入参：'video' 方式取上一片段 generatedVideoUrl 作
   derivativePrevVideoUrl（公网 URL，禁 asset://），opts 传 isDerivative/derivativeRefMode
   （planVideoSubmit 自动注入「向后延续<Video 1>」引导语）；'first_frame' 方式传空串；
5. 「片段衍生」按钮（phase=done 且有视频）：一键衍生后自动跳到新插入片段（index+1）。

### 二次核查

- `npx tsc -b`（creator 全量）零错误；
- 非衍生路径零行为变化：derivativePrevVideoUrl 恒空串（装配 `url ? [url] : []` 与
  undefined 等价）、planVideoSubmit 新增 opts 传 undefined 时 isDerivativeVideoRefMode
  判 false 不注入引导语、守卫对非衍生片段立即返回 true；
- 影响面 grep：buildPlanFor/pilotDerive/pilotPrepare 调用方全部收敛在 StepVideo 内，
  无其他页面/模块引用；
- 衍生踩坑全部继承 PC 版注释：index 唯一大值、幂等三条件死锁、prompt 禁插尾帧文字、
  asset:// 火山 500；
- 幂等链路走查：开关开启截帧+落库 → 生成前守卫再查（来源未变）→ 命中跳过不重复建场景；
  上一视频重出 → 来源 URL 变化 → 自动重截。

### 待用户验证（重启 dev.sh 后）

1. 步骤 12 非首个片段卡片显示「片段衔接」区，开关/Radio 可切、刷新后状态保留；
2. 开启衍生后显示上一视频尾帧图（或参考视频播放器），上一片段未生成时给警告且生成被拦截；
3. 已生成片段点「片段衍生」→ 提示已插入并跳到新片段，新片段带 5s 分镜与衍生标记；
4. 衍生片段「确认生成」→ 视频承接上一片段画面（首帧参考模式）；切「参考视频」模式
   重新生成 → 无缝接续效果；
5. 上一片段「重新生成」后再生成衍生片段 → 尾帧自动重截（画面不错位）。

---

## 追加 3（同日）：skill 启动流程增加默认模型/画幅/分辨率选择并全程锁定

### 需求

skill 中确定 dev/build/stable 环境后，应让用户选择默认使用的文本/图片/视频模型、
项目视频比例、生成视频的分辨率；步骤 1 的各个选项也要逐项对话和用户确认；
话题输入之后就全部自动，不再询问。

### 改动（仅 `.claude/skills/pilot-auto-run/SKILL.md`，纯文档）

1. **启动确认第 2 项升级为必选**：环境确定后立即 `GET /api/creator/models`，按 type
   分组列出（标 recommended/能力位），让用户逐一确认 text/image/video 三款默认模型；
   用户不挑则取 `recommended ?? 第一项`，但必须报出最终选定值并获确认；
2. **新增锁定铁律**：三个变量（textModel 步骤 4/5/11、imageModel 步骤 6/7/8、
   videoModel 步骤 12 全部片段）贯穿 13 步，中途不换、不回退、不按片段切换；
   projects/:id/data 落库与提交 body 的 model 字段一律用锁定值；
3. 步骤 0 去掉「各取 recommended 作默认」的自主裁决表述（改为锁定值的读取依据）；
4. 步骤 11 片段默认值 `model` 明确为 videoModel（锁定值），去掉「注册表首个」回退口径；
5. **新增启动确认第 3 项「画幅与分辨率（必选，全程锁定）」**：aspectRatio
   （默认 9:16，用于建项目 aspect_ratio、装配/提交 body 的 ratio、状态查询 query）与
   videoResolution（默认 480p，用于步骤 11 片段默认值、步骤 12 全部片段 resolution、
   衍生片段分辨率继承）两个变量，确认后全链路锁定、中途不得变更；
6. 步骤 0/1-3/11/12 中硬编码的 "9:16"、"480p" 全部替换为锁定变量引用；
7. **新增启动确认第 4 项「步骤 1-3 选项逐项对话确认」**：创作模式（固定三选一含说明）、
   剧本类型（genres 列表）、风格三要素（agent-types 的 subStyles/artStyles 含 promptHint）、
   技能（默认全选可删减）、单集时长上限（15/30，默认 15）逐项列出默认值请用户确认或改选，
   确认值锁定；步骤 1-3 剧本改为「直接使用锁定值，不再询问」；
8. **新增「确认完成即全自动」声明 + 固定对话顺序**（①环境→②模型→③画幅/分辨率→
   ④步骤1-3选项→⑤衍生策略/项目名→⑥话题；话题给出即开跑）：此后 agent 不再发起
   任何询问，连续跑完步骤 1-13，失败自恢复，仅不可恢复错误才暂停上报。

### 二次核查

- 全文已无「不指定则用 recommended」类自主裁决残留；步骤 4/5/11 的 `model:textModel`、
  步骤 6/7/8 的 `model:imageModel`、步骤 12 的 `episodeModel:videoModel` 与锁定规则一致；
- grep 确认 skill 中不再有裸 `"9:16"`/`"480p"` 硬编码（多视图图片生成的 aspectRatio:"16:9"
  是图片生成参数，与项目视频画幅无关，保留；选项表中的默认值声明与衍生片段
  「源片段resolution或480p」回退语义属合法残留）；
- 选项来源与 pilot StepMode/StepGenre/StepStyle 源码核对一致（创作模式固定三选一、
  genre 走 /script/genres、风格三要素走 /script/agent-types 子列表、skills 无 pilot
  选择界面默认四项、episodeMaxDuration 固定默认 15）；
- 纯文档改动，零代码影响。

### 待用户验证

下次实跑时观察：启动阶段是否按固定顺序依次确认环境→模型→画幅/分辨率→步骤1-3
各选项→话题，确认后全链路（含落库、提交 body、任务面板 model_id、合成视频规格）
恒为选定值且中途零询问。

---

## 追加 4（同日）：IR 出错按错误提示修改片段生成提示词

### 需求

skill 步骤 12 的 IR 预热门控原口径是「IR 失败不阻断视频主流程」一刀切；要求改为：
IR 出错时按错误提示（处理建议）修改片段生成的提示词（输入侧）后重试。

### 改动（仅 `.claude/skills/pilot-auto-run/SKILL.md`，纯文档）

1. **步骤 12 第 4 条改写为「IR 出错处理协议」**：依据后端 annotateIrError 注解的
   「原始错误｜原因:…|建议:…」格式（16 条规则+兜底，源
   `updates/2026-11-03-IR错误返回原因与处理建议注解.md`），**按「建议」段驱动动作**：
   - 建议含「调整提示词/减少参考图」→ 保守修订 episodes[i].videoPrompt（保留
     @角色/#场景/【分镜N】结构标记，只改错误点名内容；必要时同步裁剪参考图）
     → saveEpisodeData → reprocess:true 重跑 IR → 成功后再生成；修订上限 2 次，打决策日志；
   - 限流/网络/5xx → 退避重试不改提示词；「IR 已中止」类 → 重新触发；
     环境/密钥类 → 暂停上报用户；
   - 重试/修订耗尽 → 降级不阻断直接生成，交付报告标注未 IR 优化。
2. **铁律声明**：IR 产物（优化后提示词）禁止人工修正——只能改输入侧或换后端
   （memory: ir-output-never-hand-edit，实测越修越差、21 条修正已回滚）；与改输入侧
   提示词不冲突；
3. 衍生增补 C 节与已知坑清单同步：IR 错误按「建议」段分类（禁按文案关键词，
   memory: error-classification-never-by-message-text）、改提示词上限 2 次。

### 二次核查

- 协议与后端 annotateIrError 规则表逐类对齐（提示词相关/限流/中止/环境四类动作分明）；
- 「IR 失败不阻断」旧口径仅保留在「重试耗尽降级」出口，非默认路径；
- 纯文档改动，零代码影响。

### 待用户验证

制造一次提示词相关 IR 失败（如参考图过多），观察 agent 是否按建议修订 videoPrompt、
reprocess 重跑、任务面板 minimaxh3-ir 条目终态正确。

---

## 追加 5（同日）：排障记录——「陈旧行自愈（Bull 无在途任务，自动放行）」口径入 skill

### 现象

任务面板出现条目「生成片段视频: 片段3-1：鞋后跟 · 已取消 · 错误:陈旧行自愈
（Bull 无在途任务，自动放行）」，用户询问是否故障。

### 定位（只读核查）

- 产生点：后端 `episodes.controller.ts:118-173 checkDuplicateVideoTask`——视频提交防重
  时查到该片段 llm_tasks 有 running 行，交叉核验 Bull（active/waiting/delayed）无在途
  generate-video job → 判定陈旧行（前端中断/刷新未回写终态的永久 running 行，会把后续
  提交 429 拦死）→ 自愈置 cancelled + 该 error_message + 放行新提交；
- 结论：**非任务失败**，是旧行清理痕迹，新提交已正常放行；唯一边角是 Bull 交叉核验
  依赖 job data 的 episodeId/memberId 键（pilot taskStore.ts:62-64 subId 口径已修）。

### 改动

skill 已知坑清单新增第 9 条：该文案的语义、无需重试与报警、agent 建单带 episodeId
防误判。（纯文档一行，零代码影响。）
