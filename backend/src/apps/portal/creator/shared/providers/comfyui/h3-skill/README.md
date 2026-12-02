# h3-skill — MiniMax 官方 h3-prompt-writing skill 本地化(IR skill 后端用)

本目录文件**逐字复制**自 MiniMax 官方开源仓库
[MiniMax-AI/MiniMax-H3](https://github.com/MiniMax-AI/MiniMax-H3) 的
`skills/h3-prompt-writing/`(拉取时间 2026-10-26,上游 `pushed_at=2026-08-15`):

| 本仓库文件 | 上游来源 |
|---|---|
| `references-base-en.txt` | `skills/h3-prompt-writing/references/base-en.txt`(T2VA/I2VA/FL2VA/L2VA 提示词结构指南) |
| `references-ref-en.txt` | `skills/h3-prompt-writing/references/ref-en.txt`(Ref2VA 全参考六段改写格式指南) |
| `skill-system-prompt.md` | 基于上游 `SKILL.md` 改写的**系统提示词模板**(占位符由 `prompt-builder.ts` 填充) |

上游仓库无 LICENSE 文件(仅随仓库发布),此处仅作内部提示词素材使用并保留出处标注。
上游更新后如需跟进,对比上述两个 references 文件差异后同步替换即可。

## 本项目补充的护栏(非上游原文)

以下文件是**本项目自己加的护栏**,不改官方指南原文,只在其后追加(近因效应):

| 文件 | 作用 | 生效路径 |
|---|---|---|
| `overlay-voiceover-guard.md` | 画外音结构(固定句式 + 全员闭嘴声明 + 声源路由) | skill / direct |
| `overlay-voice-timbre.md` | **角色音色保留**:源提示词角色行里的音色描述必须写进该角色的 `<Subject N>` 定义句,不得只挂在说话镜头上 | skill(`minimaxh3-ir.service.ts` 的 `callSkillRewriteOnce`) |
| `overlay-direct-semantics.md` | direct 专属语义一致性(Subject/speaker 编号、参考图绑定、牌面事实) | direct(`openh3/openh3-direct.ts`) |

音色护栏的由来:官方 REF2V 指南把 `<Subject N>` 定义为「可复用的**可见**内容」,
音色只在其余位置有槽位(① `<Audio N>` 音频参考 —— 仅当片段挂了独立参考音频、
ComfyUI 节点 `MiniMaxH3ReferenceToVideo` 的 `ref_audios` 有输入时可用;
② detailed_description 里说话人首次出现)。
实测(skill 后端 292 条真实改写):音色在 `subject_definitions` 里只有 170 条保留(58%),
其余被降级挪进说话镜头;**该片段没有台词的角色,音色在最终提示词里彻底消失**。

> ⚠️ 新增 `.md` 资产后必须让后端**重启**一次:`nest start --watch` 只在**文件变更**时
> 拷贝已存在的资产,**新增文件不会被自动拷进 dist**(会报「h3-skill 文件缺失」)。
> `nest-cli.json` / `nest-cli.stable.json` 的 assets 已含 `h3-skill/*.md` 通配,构建产物会带上。

## 用途

`MINIMAXH3_IR_BACKEND=skill` 时,`minimaxh3-ir.service.ts` 不再调 MiniMax 云端
`/v2/h3_context_ir`,而是把片段提示词交给本地文本大模型(模型 id 由 env
`MINIMAXH3_IR_SKILL_MODEL` 配置),按本 skill 规范改写为 H3 推荐结构后提交。
IR 任务流程(预热/缓存表/单飞/重试/中止/状态查询)与 official 后端完全一致。
