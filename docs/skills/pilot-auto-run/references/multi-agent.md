## 4. 执行剧本（14 步 + 多 agent 环节）

> 步骤编号沿用 pilot 页面的 14 步；**带小数号的是多 agent 环节**（不在 pilot 页面步骤条上，
> 由 agent 在对应步骤前后编排执行）：
> `4.5` 审阅双线 ∥ · `4.6` 剧本重写 · `4.7` 复审（可选）· `6.5` 头像候选确认（人工）·
> `6.7` 多视图+形象照 · `11.5` 片段审阅。
>
> 落库契约的**唯一事实源**是 `app/creator/src/modules/create/drama/pilot/persistence/projectStore.ts`
> （PROJECT_DATA_FIELDS / EPISODE_DATA_FIELDS / persistForStep / deriveProgress）。
> 下文是它的执行手册化，冲突时以源码为准。
>
> **集号约定**：新建模式全程只做第 1 集，手册示例里的集号写死为 1；续作模式把 `<集号>` 及所有带集号的
> 字段（`episodeNumber` / `episode_number` / `currentEpisodeNumber` / `episodeId`）换成选中分集的真实值，
> 并在每集开始前重拉分集清单核对 `episodeId`（坑 #34、#82）。

## 4.0 多 agent 编排规范（2026-11-16 新增）

执行者本身是一个大模型 agent（Claude Code）。**除特别说明外，各步骤由专职 subagent 执行**，
主 agent 只做四件事：**派活 → 收活 → 汇总 → 落库**。

| 角色（subagent） | 负责步骤 | 并行度 |
|---|---|---|
| 剧本审阅 agent | 步骤 4.5a | 与「观众审阅 agent」**并行** |
| 观众审阅 agent | 步骤 4.5b | 与「剧本审阅 agent」**并行** |
| 剧本重写 agent | 步骤 4.6 | 串行（必须等两份审阅报告） |
| 剧本分解 agent | 步骤 5 | 串行 |
| 头像生成 agent | 步骤 6 | **每个角色一个 agent，全部并行** |
| 多视图/形象照 agent | 步骤 6.7 | 角色之间并行；单角色内「多视图 → 形象照」串行 |
| 片段生成 agent | 步骤 11 | 串行（内部再分批） |
| 片段审阅 agent | 步骤 11.5 | 串行（对整集片段集一次） |
| **视频片段生成 agent** | **步骤 12** | **每片段一个 agent 并行**：每个 agent 独立提交+轮询自己的 jobId；**并发上限 2~3**；落库由主 agent 串行做（见步骤 12） |

> **subagent 契约文件（工具无关，静态可读）**：在 `agents/` 下（线上同域路径
> `{ORIGIN}/docs/skills/pilot-auto-run/agents/<文件>`），主 agent 派活前先 Read 对应契约：
> 剧本审阅=`pilot-script-reviewer`、观众审阅=`pilot-audience-reviewer`、
> 剧本重写=`pilot-script-rewriter`、头像=`pilot-avatar-agent`、多视图/形象照=`pilot-views-agent`、
> 场景/道具=`pilot-image-agent`、片段审阅=`pilot-segment-reviewer`、视频片段=`pilot-video-agent`。
> 每个契约文件自带输入契约、职责边界与结构化返回契约；主 agent 只派活、收活、汇总、串行落库。
> 各 AI 工具用自己的多 agent 机制派活即可；Claude Code 用户若装了仓库 `.claude/agents/` 下的同名定义，
> 可用对应 `subagent_type`，但契约内容以 `agents/` 静态文档为准。

**并行度硬上限**（GPU/ComfyUI 队列是共享资源，超限会互相拖慢）：

| 类型 | 同时在跑的上限 | 理由 |
|---|---|---|
| 文本 agent（审阅类） | **2** | 两个审阅报告已足够；再多只是烧 token |
| 图像 agent（头像/多视图/形象照） | **3** | 超过 3 个并发，ComfyUI 队列排队反而更慢，且显存/显存碎片化风险上升 |
| **视频片段 agent（步骤 12）** | **2~3** | 后端提交返回 jobId、每个 agent 独立轮询互不依赖；超过 3 会与 H3 IR 预热抢 ComfyUI 队列、拖慢整体并放大显存碎片风险。单片段内部（IR 优化 → 提交 → 轮询）仍串行，片段之间才并行 |

**subagent 的职责边界（必须写进 prompt）**：
- subagent **只做「生成」并返回结构化结果**，**不落库**（落库由主 agent 串行做）——
  并行写 `assets/bulk` 会互相踩（差量软删语义 + idRemap），见坑清单 #1；
- subagent 不做重试风暴：单个对象失败重试 ≤ 2 次，仍失败就如实回报，主 agent 决定跳过还是重跑；
- subagent 不自行改剧本/提示词内容（只按输入生成），要改由主 agent 走「审阅 → 重写」链路；
- 每个 subagent 必须回**结构化摘要**（如 `{characterId, avatarUrls, avatarAssetIds}`），
  不要回整段日志。

**派活模板**（给 subagent 的 prompt 里要带全，否则它会自己猜）：

```
你在为短剧项目 <projectId> 执行【<角色名>】。
环境：ORIGIN=<§0.1 自发现得到的服务根地址>   BASE=$ORIGIN   FRONTEND=$ORIGIN
      端点：<从 {ORIGIN}/.well-known/shotlib-agent.json 取到的相对路径，拼到 ORIGIN 使用>
      TOKEN=<主 agent 经链接授权拿到的 token>   # 只用这个，禁止自行登录或发起授权
      用法：每个请求都带 -H "Authorization: Bearer $TOKEN"
模型：textModel=<文本模型 id>   imageModel=<图片模型 id（文生图）>   imageEditModel=<图片模型 id（图生图，仅形象照/多视图用）>
输入：<该角色的 id / 名称 / description / avatarPrompt / 片段 id 与编号 …>
任务：<一条明确的、可验收的动作>
只调 HTTP API，不要改任何代码，不要重启服务。**不要落库**——结果回主 agent 串行落库。
返回：<结构化 JSON>，并附一行决策日志（做了什么、花了多久、结果摘要）。
失败重试上限 2 次，仍失败则返回 {error: "..."}，不要静默吞掉。
收到 401 ⇒ 立即停止并返回 {error:"UNAUTHORIZED"}（不要重登、不要换账号，由主 agent 重新弹链接请用户再次登录）；
收到 429 且文案是 Too Many Requests ⇒ 退避 30s 以上再续（任务没丢）；
收到 400 且文案含「未配置 / 尚未配置 / 请在右上角「设定」中填写」⇒ 立即停止并原样返回该文案（不要重试、不要换模型）。
```

**视频片段 agent 专用返回契约**（步骤 12 每个 agent 必须按此回）：
`{episodeId, episodeNumber, jobId, videoUrl, remoteTaskId, status, error}`，
其中 `videoUrl` 必须是转存后的本站地址（不得把厂商短命签名地址回传落库）；
**不落库**，由主 agent 收齐后串行写回。

> ⚠️ `BASE` 填 **§0.1 自发现得到的最终服务根地址**（或用户指定的局域网地址），
> **不要让 subagent 自己猜 `localhost`**——猜错就等于在错误的机器上跑。
> 同理 `textModel` / `imageModel` 填启动确认阶段**锁定**的值，不让 subagent 重新挑。
> ⚠️ **并发度还要过限流这一关**（铁律 #23）：全局 100 次/分钟/IP 是所有 subagent 共用的。
> 图像并发 3 时、各自 3~5s 轮询一次 ≈ 36~60 次/分钟，已占大半 ⇒ 这段时间主 agent **不要**再开别的轮询；
> 轮询循环要集中（一个 subagent 只留一个轮询），不要每个阶段各起一个。


