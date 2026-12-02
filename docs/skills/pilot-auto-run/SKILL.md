---
name: pilot-auto-run
description: 执行型 skill——经链接授权（用户在网页登录并同意）取得会员登录信息后调用 creator 后端，完全按 pilot（creator 内 /pilot 模块）的 14 步流程自动做剧，所有进度按 pilot 同款契约落库，打开 /pilot/:projectId 即可看到同步更新，任务面板可见全部任务。(A 新建模式)给一个大模型话题，按所选创作模式自动做完一整集（付费短剧 / 电影叙事的一个段落 / 氛围影像；建项目→选项→剧本生成→【剧本审阅∥观众审阅双线并行→汇总重写】→剧本分解→【头像多 agent 并行出候选→用户确认采用】→多视图/设定图+形象照（sheet-ref 开关版式）→逐场景→逐道具→关系网/故事背景确认→片段分解→【片段审阅】→逐片段视频生成并行（多片段 subagent 同时提交+轮询，主 agent 串行落库）(含 PC 同款片段衍生/视频延长、H3 Context-IR 优化)→合并预览(连看+整集合成)），除「五项类型候选选择（agent 按话题出近似候选菜单、用户逐项报编号，不替用户拍板）」与「头像候选采用」外全程零人工干预；(B 续作模式)罗列当前登录会员名下的项目→打开项目继续创作→选择进入的分集→按该集进度自动询问下一步做什么→可全部托管(零询问跑完剩余步骤)。主系统已是会员登录隔离 + SaaS 模式：数据按登录会员隔离，SaaS 下会员严格自备接口 Key/OSS/ComfyUI/IR 配置，须请用户用项目属主账号授权并在开跑前做账号与自备配置检查。当用户说「按 pilot 流程自动做一部剧/给这个话题跑完全流程/无人值守做短剧 / 做一部电影 / 做氛围影像」时用新建模式；当用户说「打开项目继续创作/接着做/把上次那部做完/列一下有哪些项目/做下一集」时用续作模式。
---

# pilot-auto-run：按 pilot 全流程自动做剧（按需读取版）

> **本文件是入口路由，不是完整手册。** 详细内容按阶段拆在 `references/` 下，
> **到哪一步才 Read 哪个文件**——不要一次性把全部章节读进上下文（会挤占工作记忆，
> 导致执行时漏掉真正的口径）。执行载体是 **Claude Code 原生 subagent（Agent tool）**。

## 0. 先判模式（分流）

| 模式 | 触发信号 | 必读文件 |
|---|---|---|
| **新建模式** | 用户给了一个话题（「用 X 做个短剧 / 做部电影 / 做段氛围影像」） | `references/startup.md` → `references/auth-and-env.md` → 按步骤读 `script.md` / `image-agents.md` / `video-agents.md` |
| **续作模式** | 用户提到已有项目 / 继续 / 接着 / 上次那部 / 做下一集 / 列一下项目 | `references/resume.md`（先读）→ `references/auth-and-env.md`（地址与登录）→ 按进度读对应步骤文件 |

两者都出现 ⇒ 先续作，交付后再走新建。**两种模式都先做 §0 登录与 §0.5 前置检查**。

> ⚠️ **创作模式决定一切口径（2026-11-29 三种创作模式的系统提示词完全隔离）**
> 项目有三种创作模式：`drama` 付费短剧 / `story` 电影叙事 / `mood` 氛围影像，**后端是三套互相独立的
> 提示词集**（`drama/`、`cinema/`、`atmosphere/`），题材库也各有一套。步骤 0.5 锁定 `creationMode` 之后，
> 候选筛选、剧本审阅、判读、重写、片段审阅**一律按该模式的口径**——**不得拿付费短剧的标准**
> （每拍对白字数、开场钩子、集末悬念、台词占比）去判另两种模式：电影叙事一拍只出一个片段、
> 整集可以没有几句台词；氛围影像默认零对白、可以全片无人——这些是设计，不是异常。
> 各环节口径见 `references/auth-and-env.md` §0.5.3（基线表）与 `references/script.md` 步骤 0.5 / 4.5 / 4.6。
> 任何接口的 `creationMode` 都**必须显式传锁定值**（不传 = 后端按付费短剧整套提示词处理）。

## 1. 强制读取顺序（Progressive Disclosure）

| 时机 | 必读文件 | 内容 |
|---|---|---|
| 开跑前（两种模式都要） | `references/startup.md` | 模式分流、启动确认、铁律全文 |
| 开跑前（两种模式都要） | `references/auth-and-env.md` | 链接授权登录、well-known 地址自发现、连通性校验、账号/SaaS/隔离/限流前置闸门 |
| 派 subagent 前 | `references/multi-agent.md` | 角色表、并行度上限、职责边界、派活模板 |
| 步骤 0 ~ 4.7 | `references/script.md` | 建项目、候选选择确认、剧本生成/审阅/重写/复审、剧本分解 |
| 步骤 6 ~ 11.5 | `references/image-agents.md` | 头像、多视图/形象照（设定图版式，sheet-ref 开关）、场景、道具、片段分解、资产存活校验 |
| 步骤 12 ~ 13 | `references/video-agents.md` | 参考装配保真、逐片段视频生成（并行）、合并预览、整集合成 |
| **每次写库前** | `references/data-contract.md` | 任务面板协议、项目/分集数据契约、409 冲突、删除与配乐 |
| 断点续跑 / 完成判定 | `references/resume.md` | 列项目、推断进度、托管模式、deriveProgress 口径 |
| 遇到问题 / 交付前 | `references/pitfalls.md` | 97 条已知坑（**先读再动手，交付前再核一遍**） |
| 长跑 runner（可选） | `references/runner.md` | `/tmp/pilot-agent/` 脚本形态与环境变量注入 |

> 线上读取时这些是同域相对路径：`{ORIGIN}/docs/skills/pilot-auto-run/references/<文件>`；
> 本地仓库则直接 Read 同目录的 `references/<文件>`。

## 2. 铁律摘要（违反即返工；全文见 `references/startup.md`）

1. **服务地址只认 §0.1 的 well-known 自发现**：不猜 `localhost`，不写死 IP/端口。
2. **登录走链接授权**：agent 不接触密码（§0.0）；401 ⇒ 重新弹链接请用户再次登录。
3. **账号由「点同意的那个账号」决定**：不能替用户选；续作必须是项目属主（他人资源 403/404）。
4. **只问两次**：① 步骤 0.5 五项类型候选选择（近似候选菜单、用户报编号，不得替用户拍板）；② 步骤 6.5 头像候选采用；其余全自动推进。
5. **顺序推进、步骤锁定**：到达第 N 步后，N 之后的步骤不得提前开启。
6. **并行只并行生成**：subagent 并行做「生成」，**落库一律由主 agent 串行做**（assets/bulk 差量软删，并行写互相覆盖）。
7. **项目数据整列替换**：`PUT projects/:id/data` 写前必须先 GET 读回、全量回写。
8. **模型按能力位锁定**：只在 `enabled===true` 里选，`supports` 必须满足参考图等能力位；四个模型一旦锁定全程不换。
9. **资产落库后验存活**：短命签名地址不得入库，必须经转存为本站地址。
10. **口径只认后端提示词与共享底座**：手册与记忆里的旧数字都只是索引。
11. **断点续跑先重新授权**：先读后写、幂等不重复生成；遇到 401 暂停上报，不当瞬态错误重试。
12. **全局限流 100 次/分钟/IP**：所有 subagent 与轮询共用；调试/交付一律中文。
13. **开跑前对项目加锁，收尾必解锁**：`POST /api/creator/projects/:id/edit-lock/acquire` →
    全程只用链接授权票据（带 `via=agent`）写库 → 结束/失败都 `.../release`。项目被锁时网页/pilot
    整列保存会收到 423（只读），避免两端旧快照反向覆盖 Skill 的创作内容。详见 `references/auth-and-env.md`。

## 3. 多 agent 编排摘要（全文见 `references/multi-agent.md`）

**执行载体**：**任意具备多 agent 能力的 AI 工具**（Claude Code 的 Agent tool、WorkBuddy 的多 agent 等）。
每个 subagent 是独立上下文，只拿派活模板里的输入；**工具无关**——不依赖任何插件系统。

**8 个角色的完整契约已作为静态文档发布**：`agents/pilot-script-reviewer.md` /
`agents/pilot-audience-reviewer.md` / `agents/pilot-script-rewriter.md` / `agents/pilot-avatar-agent.md` /
`agents/pilot-views-agent.md` / `agents/pilot-image-agent.md` / `agents/pilot-segment-reviewer.md` /
`agents/pilot-video-agent.md`（线上同域可读：`{ORIGIN}/docs/skills/pilot-auto-run/agents/<文件>`）。
**派活前先 Read 对应契约文件**，按其中的输入契约/职责边界/输出契约派活；编排口径见 `references/multi-agent.md`。
（Claude Code 用户也可安装仓库 `.claude/agents/` 下同名定义获得原生 subagent，但非必须。）

| 角色（subagent） | 步骤 | 并行度 |
|---|---|---|
| 剧本审阅 agent | 4.5a | 与「观众审阅 agent」并行 |
| 观众审阅 agent | 4.5b | 与「剧本审阅 agent」并行 |
| 剧本重写 agent | 4.6 | 串行（汇总两份审阅意见） |
| 头像生成 agent | 6 | **每个角色一个 agent 并行**；单角色内 K 个候选并行 |
| 多视图 / 形象照 agent | 6.7 | 角色之间并行；单角色内「多视图 → 形象照」串行（派活带设定图开关 `sheetRefEnabled`） |
| 片段审阅 agent | 11.5 | 片段之间并行 |

上表 4 个审阅 / 重写 agent 的**立场随创作模式分化**（见各自契约文件里的「按创作模式的审阅立场」表）——
**派活时必须在任务里写明项目的 `creationMode`**；不告诉它们模式，它们会按付费短剧标准整理意见，
把电影叙事 / 氛围影像的剧本判成「对白太少 / 没有钩子 / 没有故事」。
| **视频片段生成 agent** | **12** | **每片段一个 agent 并行（提交 + 轮询），并发上限 2~3；落库主 agent 串行** |

**硬边界**（必须写进每个 subagent 的 prompt）：
- subagent **只做「生成」并返回结构化摘要**，**不落库**、不自行登录、不发起授权；
- 单个对象失败重试 ≤ 2 次，仍失败如实回报，由主 agent 决定跳过或重跑；
- 不改剧本/提示词内容，要改走「审阅 → 重写」链路；
- 派活模板必须带齐：`ORIGIN / BASE / FRONTEND`（或发现文档端点）、`TOKEN`、锁定模型值、限流口径。

## 4. 步骤 → 文件速查

```
步骤 0 ~ 4.7    → references/script.md
步骤 6 ~ 11.5   → references/image-agents.md
步骤 12 ~ 13    → references/video-agents.md
每次写库         → references/data-contract.md
续作/断点/完成   → references/resume.md
排障/交付前      → references/pitfalls.md
```

## 5. 一句话执行契约

以项目属主账号链接授权 → 自发现服务地址 → 按模式分流 → 逐步 Read 对应 reference →
subagent 并行生成、主 agent 串行落库 → progress 同步到 `/pilot/:projectId` 与任务面板 →
交付前读 `pitfalls.md` 做二次核查。
