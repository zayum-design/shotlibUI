# 2026-11-01 drama-autopilot-dev 开发型 skill 落地——app/pilot 完全独立前端全流程方案

> 一句话：为「短剧全流程全自动创作」需求沉淀了一个**开发型 skill**
> `.claude/skills/drama-autopilot-dev/`（SKILL.md + 两份 references），指导智能体开发
> `app/pilot/` **完全独立**的新前端（端口 5178）——复用 backend :3000 同一套接口、
> **后端零改动**，覆盖建项目→剧本生成/校验→分解→角色头像/形象照/多视图→场景→
> 道具→关系网/故事背景确认→片段分解→逐片段确认+视频生成→合成整集，自带独立
> 任务系统实时进度、逐步确认、结果预览、可重新生成。skill 已完成源码级可行性
> 核查与二次核查，尚未开始开发 app/pilot 本体。

---

## 1. 背景与需求

需求原文要点：给 `create/drama/workflow/` 的能力写一个 skill，智能体通过 skill 能
整个完成从剧本生成（含校验）、剧本分解（角色头像/形象照/多视图）、片段生成到
视频生成的全部步骤，直接入库；单独的任务系统展示任务进度；每一步任务开始前都要
客户确认，确认后开始任务；所有生成结果要有预览、可重新生成；12 步流程
（建立项目→创作模式→剧本类型→电影风格/子风格/画风→输入话题→分解剧本→逐角色
确认生成→逐场景确认生成→逐道具确认生成→关系网确认→故事背景确认→片段分解→
逐片段确认生成）。

形态决策过程：先澄清了「操作型 skill（智能体直接调 API 帮用户跑流程）」与
「开发型 skill（开发成产品功能）」两种形态，用户选定**开发型**——产出是可持续的
产品能力，任何用户在产品内一键走完全流程，且「独立任务系统/实时进度/系统级
预览」只有产品形态能真正满足。

架构决策（用户确认）：
1. **后端完全复用现有接口、零改动**（符合「厂商隔离/公共层不动」铁律）；
2. **前端完全独立**：新建 `app/pilot/` 独立 vite+React+TS 工程（端口 5178），不
   import `app/creator` 任何运行时模块；前端私有契约（类型/prompt 拼接/包装剥层/
   ID 生成）以**复制源码**方式带走，不跨工程引用。

## 2. 可行性核查结论（三轮源码核查，skill 已固化）

### 2.1 成立的关键事实
- 生成接口（character/episode/video）**不校验资产是否已入库**，:id 仅用于日志/
  命名/厂商缓存键；唯一硬依赖是 `projectId` 指向真实项目（图片落 image_asset 行时
  校验归属）。资产 UUID 前端 `crypto.randomUUID()` 预生成即可，生成→拿 assetIds→
  再权威保存，顺序自由。
- 生成类端点 `preview=true` 统一在扣费前返回 `{preview:{local,remote,apiDocUrl}}`，
  不调模型不扣费（开源版 CostPolicy 本就是 Noop）。
- 图片生成后端**自动落 image_asset 行**并返回 `avatarAssetIds`/`portraitAssetIds`/
  `fullBodyAssetIds`/`assetIds`（=asset_key），「持久化只存 assetId、运行时 resolve
  还原 URL」契约后端原生支持。
- dev 环境 Redis db1 常开，`async:true` 返回 `{jobId,status:'queued'}`；无队列回退
  同步直返产物；视频两阶段（Bull jobId→远端 taskId）轮询链路确认。
- CORS：dev 模式全放行、私网 origin 放行、Authorization 头放行；生产公网需配
  `CORS_ALLOWED_ORIGINS`。

### 2.2 四个修正点（易凭直觉踩错，skill 中已显著标注）
| # | 修正点 | 依据 |
|---|---|---|
| 1 | preview 覆盖不全：`script/review`、`review-assets`、`review-episodes`、`complete-characters`、`generate-synopsis`、`regenerate-shots`、`compose` 不支持 preview；且 `script/generate`/`script/parse` 的 preview 是手写简化 prompt，与真实请求有漂移 → 文本步骤确认门 = 「生成出结果→用户确认→确认后才落库」 | `scripts.controller.ts:333,836` 仅两处 preview 分支，注释自承"简化版" |
| 2 | 默认视频链路是**全能参考 reference_image 模式**（非首尾帧）：`videoGenerationMode` 默认 `'reference_image'` → 7 类优先级装配参考（衍生尾帧/分镜首帧/附件图/角色头像+形象照/场景图/衍生视频/参考音频）→ 有参考 `video-with-references`、零参考回退纯文生 `video`。首帧不是默认链路前置。装配逻辑约 480 行，是复刻成本最大块 | `workflowStore.episode.video.ts:260,375-523`、`workflowStore.episode.utils.ts:799-1278` |
| 3 | `PUT projects/:id/assets/bulk` 是**权威保存+差量软删**语义（非 upsert）：payload 中出现的 category，库中同 category 不在 payload 的行被软删（护栏：空载荷跳过、仍被 EpisodeData 引用的行跳过）；按 id 精确匹配否则按 data.name 同名合并（响应 idRemap 须回写）；409 乐观锁重试 → 每次保存必须提交该 category 完整列表 | `drama-episode.service.ts:917-1161` |
| 4 | 模型列表必须运行时读 `GET /api/creator/models`（model.json 注册表），前端硬编码只是占位；能力门控（context_ir/first_frame/generate_audio/reasoning）以注册表为准。IR 预热仅 comfyui+context_ir 模型、非强制、失败不阻断 | `modelApi.ts`、`minimaxh3-ir.service.ts:490-507` |

### 2.3 creator 重开兼容性（入库契约的验收目标）
pilot 写的项目必须能被现有 creator 重新打开继续编辑。creator 加载端点
（`workflowStore.sync.load.ts:204-456`）：`GET /projects/:id/assets/list`（角色/场景/
道具按行，orderIndex 排序）、`GET /projects/:id/assets?category=script`、`GET
/projects/:id/data?category=drama`（PROJECT_DATA_FIELDS 白名单）、`GET
/drama/episodes?project_id=`（episodeIdMap）、`GET /drama/episodes/:id`（episodes 片段
数组）、`POST /projects/:id/image-assets/resolve`（assetId→URL 还原）。关键口径：
形象照=角色 `fullBodyImages[]`（isPortrait=true，上限 9/角色，只存 assetId）；
场景权威字段 `imageAssetIds[]`；片段与分集表靠 episode_number 桥接（片段 id ≠
creator_drama_episodes.id）。

## 3. 交付物结构

```
.claude/skills/drama-autopilot-dev/
├── SKILL.md                        # 主文件：目标边界/4修正点/M0-M6里程碑/12步API速查/历史坑
└── references/
    ├── api-contract.md             # 全端点契约：方法/路径/请求体/响应/preview/async/来源行号
    └── persistence-contract.md     # 入库JSON契约 + creator重开兼容性7项验收清单
```

里程碑（M0–M6）：M0 工程脚手架（vite+React+TS，5178）→ M1 契约复制层（类型/prompt
拼接/剥层/workerTimer/参考装配链整体复制）→ M2 入库链路（项目创建三连+三类保存+
409 重试+idRemap 回写）→ M3 十二步向导 UI（两类确认门）→ M4 独立任务系统（兼容
Bull jobId 轮询/同步直返/视频两阶段三种形态）→ M5 视频链路复刻（reference_image
默认+IR 预热门控+两阶段轮询）→ M6 二次核查与验收（`git diff backend/` 为空 +
build 通过 + 兼容性核对 + 用户实测）。

提交记录：`df57708`（3 文件 376 行）+ 第 0 步"建立项目"补丁（未提交）。

## 4. skill 用法

### 4.1 怎么触发
在 Claude Code 会话中（仓库根目录）直接输入：
```
/drama-autopilot-dev
```
或用自然语言说出等价意图，例如「开发短剧全流程独立前端」「一键自动创作短剧的
独立应用」。skill 的 description 已覆盖这些触发词，智能体会自动加载 SKILL.md 并
按里程碑拆解实施；端点细节与入库字段以 references 两份文档为准（渐进加载，主
文件保持精简）。

### 4.2 调用后智能体会做什么
1. 按 M0→M6 顺序实施，每个里程碑有明确验收标准；
2. 全程遵守铁律：**后端零改动**（`git diff --stat backend/` 必须为空）、前端不
   import app/creator 运行时模块、契约代码**复制**不引用；
3. 每步生成前有用户确认门：生成类端点先 `preview=true` 展示将发往模型的请求
   文档；文本类端点（剧本/分解/审阅）生成出结果→确认→才落库；
4. 任务系统实时展示排队位次/ETA/状态/耗时，视频走两阶段轮询；
5. 完成后按 M6 清单验收并交给用户在 dev 环境实测（不做浏览器自测）。

### 4.3 验收口径（M6）
- 零后端改动；`pnpm build`（tsc）通过；
- creator 重开兼容性按 persistence-contract.md §5 七项清单逐项核对；
- 用户在 dev 环境（dev.sh，:3000 + pilot :5178）实测完整 12 步流程。

## 5. 边界与后续

- skill 是开发指导书，**app/pilot 本体尚未开发**；开发在调用 skill 后进行。
- 本次未触碰任何业务代码，无运行风险；工作区其他在途改动与本文档无关。
- 多集（第 2 集+）续写、发展方向选择、衍生片段、SSE 深度思考流式等进阶能力
  在 skill 中标注为可选/可略，首期按单集主链路交付。
