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

## 用途

`MINIMAXH3_IR_BACKEND=skill` 时,`minimaxh3-ir.service.ts` 不再调 MiniMax 云端
`/v2/h3_context_ir`,而是把片段提示词交给本地文本大模型(模型 id 由 env
`MINIMAXH3_IR_SKILL_MODEL` 配置),按本 skill 规范改写为 H3 推荐结构后提交。
IR 任务流程(预热/缓存表/单飞/重试/中止/状态查询)与 official 后端完全一致。
