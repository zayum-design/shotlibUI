---
name: drama-autopilot-dev
description: 开发「短剧全流程独立前端」（app/pilot）。当用户要求一键自动完成短剧创作全流程（剧本生成/校验→剧本分解→角色头像/形象照/多视图→场景→道具→关系网/故事背景确认→片段分解→逐片段确认+视频生成），且要求前端完全独立于现有 creator、后端复用同一套接口、自带独立任务系统实时进度、逐步确认+预览+重新生成时使用。
---

# drama-autopilot-dev（指针文件｜执行手册已迁至 app 源码树）

⚠️ **本文件是指针，不是执行手册。**

本 skill 的权威执行手册（唯一事实源）已迁到 drama 模块内，与被它驱动的代码同处一地：

```
app/creator/src/modules/create/drama/skill/drama-autopilot-dev/SKILL.md
app/creator/src/modules/create/drama/skill/drama-autopilot-dev/references/api-contract.md
app/creator/src/modules/create/drama/skill/drama-autopilot-dev/references/persistence-contract.md
```

**执行本 skill 前，必须先完整 Read 上面三份文件**（SKILL.md 含目标/铁律/可行性结论/里程碑/
十二步 API 速查/历史坑速查；references 两份含端点级契约与入库 JSON 结构——
skill 正文里写的 `references/api-contract.md`、`references/persistence-contract.md`
是相对该目录的路径，不要按 cwd 找）。

> 为什么留这个指针：Claude Code 只自动发现 `<项目>/.claude/skills/<name>/SKILL.md`，
> 源码树里的 skill 不会被自动发现。保留本指针（frontmatter 与权威文件保持一致）可继续
> 触发与展示，实际内容一律以源码树那份为准——**两处不要各改一份**。
>
> 要改 skill 内容：改 `app/creator/src/modules/create/drama/skill/drama-autopilot-dev/` 下
> 的文件，改完把本指针的 frontmatter description 同步一下即可。
