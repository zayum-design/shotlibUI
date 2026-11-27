### 步骤 0 · 建立项目
1. `GET /api/creator/models` → 按 type 分组（此表同时是启动确认第 3 项的选模型依据；
   锁定后即存为 textModel/imageModel/videoModel 三个变量，全程不再请求/更换；
   `imageEditModel` 由步骤 0.5 之后按能力位派生，同样全程不再更换）。
2. `POST /api/creator/projects` `{id:<uuid>, name, category:"drama", type:"script", aspect_ratio:"<锁定画幅 aspectRatio>"}`
   （`id` 必填且必须是 UUID，由 agent 生成；另可选 `description?` / `cover_url?`；多传其它字段 400。
   项目建在**当前登录会员**名下——这就是「属主」的由来）。
3. `POST /api/creator/drama/episodes` `{project_id, episode_number:1, title:"第1集"}` → 记 `episodeId`。
4. 项目建好后**不急着往下跑**：进入**步骤 0.5**（预选 + 二次确认 + 锁定）。

### 步骤 0.5 · 按剧本预选 → 二次确认 → 锁定（**生成前唯一的一次询问**）

> 为什么放在建项目之后：五个类型（创作模式/剧本类型/电影风格/子风格/画风）决定剧本口径与
> 全部出图风格，**定错 ⇒ 整集白跑**；但让用户面对 5 个下拉框逐项点，又慢又没信息量。
> ⇒ **你按剧本（用户给的故事需求/话题）先挑一套最合适的，落到项目数据里**，
> 用户在 pilot 页面（或对话里）看到的是**已预选好的一整套**，只需在一次对话里说「改哪项」。

**A. 取候选清单**
```bash
GET {BASE}/api/creator/script/genres        # 剧本类型列表（id+name）
GET {BASE}/api/creator/script/agent-types   # 电影风格列表（每项含 subStyles/artStyles 子列表 + promptHint）
```

**B. 按剧本预选五项**（依据 = 用户给的话题/故事需求；每项都要能说出一句**为什么**）：

| 项 | 字段 | 预选依据 | 候选来源 |
|---|---|---|---|
| 创作模式 | `creationMode` | 强钩子强反转/付费点 → `drama`；完整叙事闭环 → `story`；纯画面情绪 → `mood` | 固定三选一 |
| 剧本类型 | `genre` | 按题材（悬疑/情感/都市…）对号入座 | `genres` 列表（id+name） |
| 电影风格 | `agentType` | 按叙事气质（写实/动漫/悬疑…） | `agent-types` 的 `items[]`，按题材对号入座（预设里**没有** `recommended` 标记；`subStyles[]` 与 `artStyles[]` 都挂在 agentType 下、彼此平级） |
| 子风格 | `subStyle` | 在该 agentType 下再选最贴题的一个 | 该 agentType 的 `subStyles`（带 `promptHint`） |
| 画风 | `artStyle` | 视觉质感方向（色调/材质/渲染） | 该 agentType 的 `artStyles`（带 `promptHint`） |

- 选中 `subStyle` / `artStyle` 时**同步记下** `subStyleHint` / `artStylePromptHint`（取该项的
  `promptHint`）——这两个 hint 会注入后续所有生成链路，**漏写 = 提示词少一层风格约束**。
- **再拉一次画风的「素材子分类系统提示词」**（画风只有一段通用风格词，头像/形象照多视图/
  场景/道具四类图各丢一块；四段由后端派生，**不要自己拼**）：
  ```bash
  GET {BASE}/api/creator/script/art-style-hints?agentType=<agentType>&artStyle=<artStyle>
  → { success:true, data:{ avatar:"…", portrait:"…", scene:"…", prop:"…" } }
  ```
  四个键各是一段**互不干扰的独立提示词**，着重点不同：
  | 键 | 用在哪 | 着重点 |
  |---|---|---|
  | `avatar` | 头像 `/avatar` | 画风相关的头饰、耳饰、帽冠 |
  | `portrait` | 多视图 `/views`、形象照 `/portrait` | 符合年代的服饰、鞋履、手上的饰物 |
  | `scene` | 场景图 prompt | 符合年代的建筑、室内装饰、家具 |
  | `prop` | 道具图 prompt | 符合年代的产物 |
  ⚠️ 这四段**不入库**（项目数据是整列全量替换，多存一个字段就多一处"漏带=被清空"的风险），
  每次跑流程按 `agentType+artStyle` 现取即可。
  ⚠️ 拉取失败时**照常继续**（不传该字段即可，后端提示词逐字节不变，只是少了着重点约束）。
- 附选项同批预选：**目标受众 audiences**（按创作模式给默认三档）+ **单集时长上限**（默认 15）+
  **技能 skills**（默认全选）。
  audiences 默认值（**agent 侧约定**：前端只提供 8 项预设池 `AUDIENCE_PRESETS`，见
  `workflow/components/ScriptReviewButton.tsx`，并没有「按创作模式给默认三档」的映射；下表是 agent 为了
  「一次问全」自定的起手值，用户可改）：
  | 创作模式 | 默认受众（3 档） |
  |---|---|
  | drama 付费短剧 | 泛大众短剧受众 / 下沉市场中老年（银发族） / Z 世代学生党 |
  | story 故事短片 | 都市职场女性 / 小镇青年 / 泛大众短剧受众 |
  | mood 氛围情绪短片 | 都市职场女性 / Z 世代学生党 / 甜宠少女心 |
  预设池全集（8 项）：都市职场女性 / 下沉市场中老年（银发族）/ Z 世代学生党 / 男频热血青年 /
  甜宠少女心 / 宝妈群体 / 小镇青年 / 泛大众短剧受众。
  ⚠️ audiences 为空时后端 `audience-review` 直接 400（"请至少选择一个目标受众群体"）⇒ 必须填。

**C. 预选值落库**（让 pilot 页面直接显示预选结果，用户可在页面上直接改）
```bash
PUT {BASE}/api/creator/projects/:id/data
{"category":"drama","data":{...PROJECT_DATA_FIELDS 全量，含 creationMode/genre/agentType/
  subStyle/subStyleHint/artStyle/artStylePromptHint/skills/episodeMaxDuration/
  textModel/imageModel/videoModel}}
```
⚠️ **必须全量带**（后端是整列替换，漏字段 = 物理删除别人的数据，见 §5.0 与坑 #27/#64）。
此刻项目还没解析，`era` / `relationshipNetwork` 尚不存在 ⇒ 传 `null` 即可；
但**锁定值/模型等已有字段一个都不能少**。

**D. 二次确认（一次汇总，用户可改任意项）** —— 报一张表 + 每项一句理由：
```
已按你的剧本预选了一套，确认或直接改（改哪项说哪项即可）：
  ① 创作模式：付费短剧（强钩子强反转，单集 1-2 分钟）
  ② 剧本类型：现代悬疑（与「密室反转」的设定相配）
  ③ 电影风格：悬疑犯罪（冷调压迫感，贴合反转节奏）
  ④ 子风格：密室推理（promptHint：封闭空间、线索逐步揭示）
  ⑤ 画风：冷调写实（promptHint：低饱和、青蓝色调、硬光）
  附：目标受众 = 泛大众短剧受众 / Z 世代学生党；单集时长上限 = 15 秒；技能 = 全选
项目已建好 → {FRONTEND}/pilot/<projectId>（页面里这五项已预选好，可直接改）
```
- 用户回复「都行 / 就这样」⇒ 采用预选值，继续；
- 用户改某项 ⇒ **只改那项**，其余保持预选值；
- ⚠️ 用户改了 `agentType` ⇒ `subStyle` / `artStyle` **必须在新 agentType 下重选**并同步刷新两个
  hint（不能留旧风格的 id，那会拼出串味的提示词）；
- ⚠️ 用户改 `creationMode` ⇒ **重新套 audiences 默认三档**（除非用户同时指定了受众）。

**E. 读回生效值（用户可能在页面里改的，与步骤 6.5 同款「两步」纪律）**
```bash
GET {BASE}/api/creator/projects/:id/data?category=drama
# → 剥层后 res.data.projectData.data（双层！）取 creationMode/genre/agentType/subStyle/artStyle
```
- 以**读回值**为准（用户可能在 pilot 页面改过；⚠️ 页面里的下拉**只改内存**，要点「下一步」才落库，
  且主风格 / 子风格 / 画风三项都选了按钮才可点）；
- 读回值与预选值不同 ⇒ 说明用户在页面改过 ⇒ **不再重复询问**，直接采用读回值；
- 读回值里 `agentType` 有值但 `subStyle`/`artStyle` 为空 ⇒ 多半是老项目数据缺项（页面切主风格会同时清空这两项，且不选齐三项无法落库）
  ⇒ **回到 B 段为新 agentType 预选这两项并落库**，再请用户确认一次（这是唯一允许的第 3 次询问）；
- 全部读回后**再落库一次**（以最终值为准），避免页面内存里的旧值把预选值覆盖回去
  （memory: db-restore-vs-open-frontend / react-stale-closure-writeback）。

**F. 锁定**
五项 + audiences + 时长上限 + 技能 = **本集锁定值**，此后全链路只用这一套（步骤 4 的
`agentType/subStyle/artStyle/genre/creationMode`、步骤 7/8 的画风拼接、步骤 11 的片段提示词、
步骤 12 的视频提交体，全部取锁定值），**中途不得更换**。
锁定后进入**步骤 1-3**（选项类步骤在 pilot 页面上就是展示这五项，确认后点「下一步」即落库）。

#### 步骤锁定的执行语义（贯穿 14 步，agent 与 pilot 页面同口径）

| 语义 | 规则 |
|---|---|
| **顺序推进** | 步骤 N 未完成不得开启步骤 N+1；不许跳步、不许把后面的步骤提前并行做掉 |
| **后面的步骤锁定不可开启** | 到达第 N 步后，第 N 步**之后**未到达的步骤一律锁定；pilot 页面用 `maxReachedStep` 门控（`i > maxReachedStep+1` 禁用），agent 与页面必须同口径，否则页面会把 agent 已跑过的步骤显示成「不可点」 |
| **前面的步骤可以更改** | 用户改前序步骤的值是允许的——但**改了必须作废并重跑**下游产物（见下表），不能只改值不重跑 |
| **改前序的作废矩阵** | 改 `creationMode`/`genre` ⇒ 剧本 + 分解 + 角色/场景/道具图 + 片段 + 视频**全部作废重跑**；改 `agentType`/`subStyle`/`artStyle` ⇒ 角色/场景/道具图 + 片段提示词 + 视频**作废重跑**（剧本可保留）；改 `aspectRatio`/`videoResolution` ⇒ 片段与视频作废重跑；改 `textModel`/`imageModel`/`imageEditModel`/`videoModel` ⇒ 仅对应链路的产物作废（`imageEditModel` ⇒ 只作废多视图/形象照） |
| **资产存活校验失败** | 该图**重生成** ⇒ 步骤 11 已落库的片段里含旧参考图 URL / 名字绑定 ⇒ **必须重跑步骤 11**（或至少重跑步骤 12 的装配取资产池），否则视频仍用旧图 |
| **作废怎么落** | 复用各步既有清空语义：片段清空必须显式 `episodesIntent:'clear'`（§5.1）；资产图重生成走步骤 6/7/8 的重跑；剧本重生成走步骤 4 + **必须重跑步骤 5**（坑：片段台词必须逐字来自剧本） |
| **改前序 ⇒ 步骤重新解锁** | 作废完成、锁定值更新后，**当前步骤回退到第一个受影响步骤**重新推进；后面的步骤在重跑到之前保持锁定 |

### 步骤 1-3 · 创作模式/剧本类型/风格（选项类）
- 这三步的取值 = **步骤 0.5 已锁定**的五项（页面上的下拉框显示的就是预选值，用户可改）。
- agent 侧**不再询问**：直接用锁定值。
- 落库（步骤 3 完成时）：`PUT /api/creator/projects/:id/data`
  `{category:"drama", data:{...PROJECT_DATA_FIELDS 全量}}`（含 textModel/imageModel/videoModel 与上述选项）。

### 步骤 4 · 剧本生成
1. `POST /api/creator/script/generate` `{topic, model:textModel, agentType, skills, subStyle, artStyle,
   genre, creationMode, projectId, async:true}` → jobId → Bull 轮询（3s，≤60min）取 `result.data`。
   （`agentType/subStyle/artStyle/genre/creationMode` 一律取**步骤 0.5 锁定值**，不临时改。）
2. 产物 `{script, summary}`。可选 AI 校验：`POST /api/creator/script/review` `{mode:"review",...}`；
   自动流程**不要求**校验通过，生成成功即确认（无人值守，不做人审）。
   ⚠️ `mode:"review"` / `mode:"modify"` **必须带 `creationMode`**（**2026-11-21 起口径变了**：
   后端已把创作模式叠加层改成**条件注入**——不传 `creationMode` ⇒ **完全没有叠加层**
   （剧集结构 / 幕标题 / 节拍功能 / 对白密度一整块缺失），**不再回落 drama**。
   ⇒ 一律显式传锁定值 `creationMode`。
   ⚠️ 报告里出现「9 之二 · 对白装得下检测」是**新增标准不是误报**（剧本审阅共 21 项检查 + 这一项；
   2026-11-24 起原「合规风险」项已删除、其后编号前移，不要再按「16-22」对号）；旧标准写成的剧本按
   ⚠️「新标准升级项」标注；氛围情绪短片不会被判「必须有对手」。**不要**据此自动重写剧本。
3. 落库：剧本行 **`PUT /api/creator/projects/:id/assets`**（单行 upsert，不是 assets/bulk！）
   `{category:"script", episode_number:<该集集号>, data:{script, summary}}`
   （不传 `episode_number` 时后端对 script 类默认按第 1 集；新建模式即第 1 集，续作其它集必须显式传集号）。
   响应是保存后的资产行；他人项目 ⇒ 403「无权操作此项目」。
   ⚠️ **不要**用 `PUT assets/bulk` 存剧本：script 不在同名合并类里，bulk 每次保存都新增一行 ⇒
   同一集多行剧本，PC 端读剧本（findOne 无排序）可能取到**旧剧本**。
   随后 `PUT /api/creator/drama/episodes/:episodeId/data`（见统一分集数据契约）。

### 步骤 4.5 · 剧本审阅 agent ∥ 观众审阅 agent（**并行**）

两个 subagent **同时**发请求，互不等待（各自轮询自己的 jobId）。

**【剧本审阅 agent】**（专业编剧视角：合理性/密度/结构）

```bash
POST /api/creator/script/review
{ "mode": "review", "script": "<剧本正文>", "summary": "<梗概>",
  "creationMode": "<drama|story|mood>", "characters": [<角色简表，可选>],
  "model": "<textModel>", "projectId": "<id>", "async": true }
```
→ `{ mode:"review", report:"<审阅报告 Markdown>", characterSuggestions:[...] }`

**【观众审阅 agent】**（受众视角：追看意愿/弃剧风险/期待落差）

```bash
POST /api/creator/script/review
{ "mode": "audience-review", "script": "<剧本正文>", "summary": "<梗概>",
  "audiences": ["<受众画像1>", "<受众画像2>", "..."],
  "creationMode": "<mode>", "model": "<textModel>", "projectId": "<id>", "async": true }
```
→ `{ mode:"audience-review", report:"<观众审阅报告 Markdown>" }`

- 后端会按 `audiences` **构建 4 位观众 agent**（身份卡/观剧习惯/追剧偏好），
  各自第一人称观剧，再汇总成「问题 → 改法 → 受益受众」的修改建议。
- ⚠️ `audiences` 缺失/全空 ⇒ 后端 400（"请至少选择一个目标受众群体"）。
- ⚠️ `characters[]`（角色清单，供第 14 项「角色清单覆盖检测」用——2026-11-24 删掉合规项后编号由 15 前移为 14）**只认 4 个字段**：
  `name`（必填）/ `age`（**必须是字符串**，传数字 400）/ `gender` / `description`。
  **多传 `id` 直接 400**（`id` 不在 DTO 里）——角色 id 传不进去，别按 creator 的实体结构照抄。
- ⚠️ 两份报告**都是 Markdown 文本**，直接进下一步的 requirement，不要自己改写它们的结论。

### 步骤 4.6 · 剧本重写 agent（汇总两份意见 → 改写剧本）

主 agent 把两份报告汇总成**一段结构化 requirement**，再交给重写 agent：

```
## 剧本审阅意见（专业编剧视角）
<步骤 4.5a 的 report 原文>

## 观众审阅意见（目标受众视角）
<步骤 4.5b 的 report 原文>

## 本轮修改要求（按优先级）
1. <两份报告都提到 / 或报告里标为最严重的问题，逐条列>
2. <只被一份报告提到但影响大的>
3. ...
4. 保留不动：<明确列出不要改的要素：人物关系 / 已成立的钩子 / 结局走向>

## 修改约束
- 保持四章节结构与【片段节拍N】标记不变（下游解析靠它）。
- 密度红线按当前创作模式：付费短剧 70-110 字/拍、5-8 回合；故事短片 60-90 字/拍、4-6 回合；
  氛围情绪短片不设密度红线、对白非必须。
- 台词必须装得下：单镜「字数 ÷ 6 + 1 秒 ≤ 单镜时长」；单个 15 秒片段对白 ≤ 60 字（故事短片 50）。
- 不要为了改而改：两份报告都认可的部分保持原样。
```

```bash
POST /api/creator/script/review
{ "mode": "modify", "script": "<原剧本正文>", "requirement": "<上面的汇总>",
  "creationMode": "<mode>", "model": "<textModel>", "projectId": "<id>", "async": true }
```
→ `{ mode:"modify", script:"<完整新剧本>", summary:"<新梗概>" }`

- ⚠️ **返回的是完整新剧本**（不是 diff）⇒ 直接整体替换旧的，不要试图做文本合并。
- ⚠️ `creationMode` 必须带（**2026-11-21 起漏传 = 完全没有创作模式叠加层**：
  剧集结构 / 幕标题 / 节拍功能 / 对白密度一整块缺失；**不再回落 drama**）。
- 落库：剧本 upsert（单行）+ 分集数据 `summary`。
- ⚠️ **重写后必须重跑步骤 5（剧本分解）**：片段的台词必须逐字来自剧本，
  旧剧本拆出的片段仍是旧的。

### 步骤 4.7 · 复审（可选，**最多一轮**）

重写后若用户要求复审，再走一轮「审阅 ∥ 观众审阅 → 重写」。
⚠️ **循环上限 2 轮**（审→改→审→改）：每轮都真实计费且可能越改越偏；
第 2 轮后仍未定稿 ⇒ 停下问用户，别继续转。

