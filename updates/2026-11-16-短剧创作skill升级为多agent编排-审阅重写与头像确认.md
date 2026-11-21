# 短剧创作 skill 升级为多 agent 编排（审阅双线 / 重写 / 头像并行与确认 / 片段审阅 / 串行视频）

> 日期:2026-11-16
> 触发:用户 ——「**skill升级,增加剧本审阅agent,观众审阅agent,重新生成剧本的agent将剧本审阅和观众审阅的意见汇总修改生成剧本,
> 然后是剧本分解agent,分解后是头像生成agent,头像生成可以多agent并行同时生成多个头像,生成的头像返回显示图片出来待用户确定是否采用,
> 采用后用多视图和形象照生成的agent并发串行生成图片,之后就是片段生成的agent和片段审阅agent出片段,之后串行生成视频,
> 注意comfyUI的h3模型的ir优化**」
>
> 承接:[[2026-11-16-pilot与短剧创作skill对齐近期升级-核查与升级]]（同日第一轮：把 pilot 与 skill 对齐近期升级）

---

## 一、结论先行

| 项 | 结果 |
|---|---|
| 升级对象 | `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`（agent 执行手册，**唯一事实源**）+ 指针文件 frontmatter |
| 新增 agent 环节 | `4.5` 剧本审阅 ∥ 观众审阅（**并行**）· `4.6` 汇总重写 · `4.7` 复审（可选，上限 2 轮）· `6` 头像多 agent 并行 · `6.5` **人工确认点** · `6.7` 多视图+形象照 · `11.5` 片段审阅 · `12` 视频**串行** + H3 Context-IR 规范 |
| 新增编排规范 | §4.0「多 agent 编排规范」：角色表、并行度硬上限（文本 2 / 图像 3 / 视频 1）、subagent 职责边界、派活模板 |
| 人工确认点 | **全流程唯一一次询问**（头像候选采用）；其余全自动（铁律新增第 12-14 条） |
| 顺带修的后端缺陷 | 审阅链**异步路径丢了 `creationMode` 与 `characters`** ⇒ story/mood 项目的审阅/修改被套 drama 口径、角色覆盖检测整体失效 |
| 顺带修的 pilot 缺陷 | ①头像候选载入时被裁成最后一张（投票刷新即失效）②投票只改内存不落库（agent 读不到用户选择） |
| 验证 | 后端 **22 套件 / 388 断言全绿**；前后端 `tsc` 无错误；前端纯函数 38 + 32 全绿 |

---

## 二、流程总览（升级后）

```
步骤 0-3  建项目 + 选项（新增：目标受众 audiences）
   ↓
步骤 4    剧本生成 agent
   ↓
步骤 4.5  ┌ 剧本审阅 agent  (script/review mode=review)        ┐ 并行
          └ 观众审阅 agent  (script/review mode=audience-review) ┘
   ↓ 汇总两份报告 → 结构化 requirement
步骤 4.6  剧本重写 agent (script/review mode=modify) → 完整新剧本
   ↓ （重写后必须重跑步骤 5）
步骤 4.7  复审（可选，最多 2 轮）
   ↓
步骤 5    剧本分解 agent (script/parse)
   ↓
步骤 6    头像生成 agent：N 角色 × K 候选，**多 agent 并行**
   ↓
步骤 6.5  【人工确认点】用户看候选 → 采用（pilot 页面投票，投票即落库）
   ↓
步骤 6.7  多视图 agent ∥ 形象照 agent（角色之间并行，单角色内两者无依赖）
   ↓
步骤 7-8  场景 / 道具
   ↓
步骤 11   片段生成 agent（内部按节拍分批）
   ↓
步骤 11.5 片段审阅 agent (script/review-episodes mode=review，可选 modify)
   ↓
步骤 12   视频生成：**串行** + H3 Context-IR 规范（批量 check-cache → 等 IR 完成 → 出片）
```

---

## 三、逐项设计

### 3.1 审阅双线（步骤 4.5）

后端**同端点三种 mode**（`scripts.controller.ts:1129`）：

| mode | 用途 | 必填 | 返回 |
|---|---|---|---|
| `review` | 剧本审阅（专业编剧视角） | `script` | `{mode, report, characterSuggestions}` |
| `audience-review` | 观众审阅（构建 4 位观众 agent 逐个第一人称观剧） | `script` + `audiences[]` | `{mode, report}` |
| `modify` | 按要求改写剧本 | `script` + `requirement` | `{mode, script(完整新剧本), summary}` |

- **并行**：两个 agent 同时发请求、各自轮询自己的 jobId，互不等待。
- `audiences` 来自启动确认（新增项），默认值取自前端预设池 `AUDIENCE_PRESETS`（8 项），
  按创作模式给 3 档；为空时后端 400 ⇒ 必须先确认。
- 观众审阅链**不注入**共享底座（registry `drama/script-audience-review` 的 sharedVars 为空），
  只注入 `summary / audienceList / modeGuide`。

### 3.2 汇总重写（步骤 4.6）

- 主 agent 把两份 report **原样**放进 requirement，再补「本轮修改要求（按优先级）」与「修改约束」
  （保持四章节与【片段节拍N】、密度红线、装得下约束）。
- 后端 modify 链**不解析意见结构**（`SCRIPT_MODIFY.md` 只有一个 `{{requirement}}` 自由文本槽位），
  所以 requirement 的结构化由 agent 负责。
- ⚠️ 返回的是**完整新剧本**（不是 diff）⇒ 整体替换，不做文本合并。
- ⚠️ 重写后**必须重跑步骤 5**：片段台词必须逐字来自剧本。
- ⚠️ 循环上限 2 轮（审→改→审→改），每轮真实计费且可能越改越偏。

### 3.3 头像并行与人工确认（步骤 6 / 6.5）

**关键事实**：头像端点**一次只返回 1 张**（`characters.service.ts` 写死 `for (let i = 0; i < 1; i++)`
+ `numImages: 1`；`count` 参数只存在于**形象照**端点）⇒ 多张候选只能靠多次调用拼出来，
而这些调用互不依赖 ⇒ 天然适合多 agent 并行。

- 并行结构：N 个角色 × K 个候选 agent（默认 K=3），图像并发上限 3（见 §4.0）。
- **subagent 只生成不落库**（`assets/bulk` 是差量软删语义，并行写会互删）⇒ 主 agent 汇总后**串行一次 bulk**。
- **人工确认点**：pilot 步骤 6 已有投票 UI（点选即采用），agent 汇报候选 URL + `/pilot/<id>` 直达链接，
  等用户确认后读回 `currentAvatarIndex`。
- ⚠️ 用户未确认前**不得**进入 6.7（多视图/形象照以选中头像为参考图）。
- 用户说「不用选」⇒ 默认采用首张并在报告注明。

### 3.4 片段审阅（步骤 11.5）

- `POST /api/creator/script/review-episodes`：`mode=review` → `{mode, report}`（19 维度 ✅⚠️❌ 编码）。
- `mode=modify` → **结构化变更集** `{mode, changes:{episodes:[{id, videoPrompt?, shots?[], deleted?, __new__ 前缀=新增}]}}`；
  新值是**完整新提示词**（不是 diff）⇒ 按 id 覆盖合并回片段数组。
- ⚠️ 该端点**不分批**（一次带全部 episodes）；失败降级为「跳过片段审阅继续出视频」并注明。
- ⚠️ 片段层改写只改分镜表达，**不改台词内容**（台词必须逐字来自剧本）。

### 3.5 视频串行 + H3 Context-IR（步骤 12）

- **串行**的三个理由：与 IR 预热抢队列、并发失败难定位、并发拉高限流概率。
- H3 IR 三条易错点：批量用**一次** `check-cache`（逐片段单查撞 100 次/分钟限流 ⇒ 静默降级 ⇒ 重复 IR）、
  预热**等完成再提交**、**IR 产物禁止人工修正**。

---

## 四、顺带修的三个真实缺陷

### 4.1 后端：审阅链异步路径丢 `creationMode` 与 `characters`

**症状**：`scripts.controller.ts` 的异步入队 payload 与 `ai-job.processor.ts` 的 `ReviewScriptJobData`
都没有这两个字段 ⇒ ① 模式叠加层永远回落 `drama`（story/mood 项目被套付费短剧标准）；
② 第 15 项「角色清单覆盖检测」整体失效、`characterSuggestions` 永远出不来。
**为何现在才致命**：前端默认就走异步，而本轮新加的审阅/重写 agent **必然走异步**
⇒ 不修的话，story/mood 项目的审阅报告与改写口径都是错的。

**修**：`ReviewScriptJobData` 加 `creationMode` / `characters`；controller 入队带上；
processor 透传给 `reviewScript` / `modifyScript`。

### 4.2 pilot：头像候选载入时被裁成最后一张

`trimCharacterImages` 旧口径「每类只留最后一张 + currentAvatarIndex=0」
⇒ 用户投票选中的头像在重新载入项目后**消失**，且 index 被归 0（可能指向另一张）。
**修**：改为保留全部候选，只把 `currentAvatarIndex` 夹到合法范围（对齐 creator）。

### 4.3 pilot：头像投票只改内存不落库

`voteAvatar` 只 `patchCharacter({currentAvatarIndex})`（纯本地 set）⇒ 用户在页面做了选择，
但库里读不到 ⇒ 「用户确认采用」这条链路断在最后一步。
**修**：投票后立即 `saveAssets()`（失败只告警不阻断投票）。

---

## 五、逐文件改动明细

| 文件 | 改动 |
|---|---|
| `drama/skill/pilot-auto-run/SKILL.md`（权威） | 新增 §4.0 多 agent 编排规范；新增步骤 4.5 / 4.6 / 4.7 / 6.5 / 6.7 / 11.5；改写步骤 6、步骤 12；启动确认新增「目标受众 audiences」；铁律新增第 12-14 条；续作模式建议表补新环节；§4 标题与 frontmatter 更新 |
| `.claude/skills/pilot-auto-run/SKILL.md`（指针） | 仅同步 frontmatter description（内容以权威文件为准） |
| `backend/.../scripts.controller.ts` | 审阅任务入队补 `creationMode` + `characters` |
| `backend/.../ai-job.processor.ts` | `ReviewScriptJobData` 补两个字段并透传给 `reviewScript` / `modifyScript` |
| `app/.../pilot/persistence/projectStore.ts` | `trimCharacterImages` 改为保留全部候选（投票可持久） |
| `app/.../pilot/steps/StepCharacters.tsx` | 头像投票后立即落库（`saveAssets`） |

---

## 六、二次核查（逐风险点）

| 风险点 | 结论 |
|---|---|
| 审阅与观众审阅并行会不会把后端队列打爆？ | 两个文本任务，Bull 排队即可；并发上限 2（§4.0）✓ |
| 并行写 assets/bulk 会不会互删？ | **已规避**：subagent 只生成不落库，主 agent 串行一次 bulk（铁律第 14 条）✓ |
| 头像并发 3 会不会拖慢每个？ | ComfyUI 是共享队列，超限只是排队变慢，不会失败；上限取 3 保守 ✓ |
| 用户不确认头像，流程会卡死吗？ | 确认点是**唯一**必答点；用户说「你定」则默认首张并注明 ⇒ 不会卡死 ✓ |
| 重写后的剧本会不会破坏解析契约？ | requirement 里明确「保持四章节与【片段节拍N】」；且**重写后重跑分解** ⇒ 双保险 ✓ |
| 审阅报告被 agent 二次加工会不会失真？ | 铁律第 13 条：两份报告**原样**进 requirement，不改结论 ✓ |
| 审阅 modify 返回结构化变更，合并错了会毁片段吗？ | 新值是完整提示词、按 id 覆盖；`deleted:true` 显式标记；`__new__` 前缀新增 ⇒ 可判别 ✓ |
| 片段审阅不分批，24-36 片段会不会爆？ | 有降级路径（失败跳过审阅继续出视频并注明）✓ |
| 后端补 `creationMode`/`characters` 会不会影响既有异步调用？ | 只补传，缺省仍 undefined ⇒ 行为不变 ✓ |
| pilot 保留全部头像候选会不会让资产行变大？ | 头像候选是 assetId 引用（图片本体在 image_asset 行），JSON 体积增量很小 ✓ |
| 投票即落库会不会造成频繁写？ | 每次点选一次全池 bulk（角色通常 3-8 个）⇒ 可接受 ✓ |

---

## 七、验证

| 层级 | 手段 | 结果 |
|---|---|---|
| 后端回归 | `npx jest src/.../shared/ai src/.../modules/workspace` | **22 套件 / 388 断言全绿** ✓ |
| 后端类型 | `npx tsc -p tsconfig.build.json --noEmit` | 无错误 ✓ |
| 前端类型 | `npx tsc -b`（app/creator） | 无错误 ✓ |
| 前端纯函数 | `tests/dialogue-timing`（38）+ `tests/episode-batching`（32） | 全绿 ✓ |
| 手册自检 | 全文检索确认新环节编号（4.5/4.6/4.7/6/6.5/6.7/11.5/12）齐全、指针 frontmatter 与权威一致 | ✓ |

**未做浏览器实测**：头像候选的完整链路（生成 → 页面投票 → 落库 → agent 读回）
需要真实图片模型调用，按约定交用户在 dev 环境实测。
**未重启任何服务**。

---

## 八、部署与实测判读

1. **必须 rebuild 后端**：本轮含后端改动（审阅链透传 `creationMode`/`characters`）。
2. **前端需重新构建**（pilot 两个文件 + 手册）。
3. 实测判读：
   - 剧本审阅与观众审阅**并行**发出（任务面板两条条目），两份报告都到；
   - 观众审阅报告里有「观众群体画像（构建的观众 agent）」四段 ⇒ audiences 生效；
   - **story/mood 项目**的审阅报告应体现本模式标准（不是付费短剧口径）⇒ 验证后端透传生效；
   - 步骤 6 产生多张候选 ⇒ pilot 页面能看到候选网格并点选 ⇒ **刷新页面后候选仍在、选中项不变**
     （验证 4.2/4.3 的修复）；
   - 步骤 11.5 出片段审阅报告；步骤 12 逐片段串行出片，H3 模型先做批量 check-cache。

---

## 九、本轮**不做**

| 项 | 原因 |
|---|---|
| 头像端点支持「一次出多张」的参数 | 后端写死 `numImages: 1`；改后端要动图像管线的其余端点，超出本次范围（skill 已用多次并行调用达成同样效果） |
| `mode` 字段加 `@IsIn` 校验 | 后端 DTO 只有 Swagger enum、没有 `@IsIn`，传错会静默落 review 分支；属独立小修，可下轮做 |
| 观众审阅也注入共享底座（DIRECTING_CORE/SCRIPT_CRAFT） | 属提示词链设计变更，超出「skill 升级」范围 |
| 审阅 agent 与观众审阅 agent 的**结论合并打分** | 两份报告都是自由 Markdown，无结构化严重度字段（只有末尾 json 块）；自动合并会误判，交给主 agent 按原文汇总 |
| pilot 页面加「审阅/重写」按钮 | creator 侧已有 `ScriptReviewButton`；pilot 是页面外 agent 调 API，UI 不必重复 |
