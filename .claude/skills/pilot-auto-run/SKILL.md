---
name: pilot-auto-run
description: 执行型 skill——(A 新建模式)给一个大模型话题，完全按 pilot（creator 内 /pilot 模块）的 14 步流程自动做完一整集短剧（建项目→选项→剧本生成→【剧本审阅∥观众审阅双线并行→汇总重写】→剧本分解→【头像多 agent 并行出候选→用户确认采用】→多视图+形象照→逐场景→逐道具→关系网/故事背景确认→片段分解→【片段审阅】→逐片段视频生成串行(含 PC 同款片段衍生/视频延长、H3 Context-IR 优化)→整集合成→合并预览连看片段)，除头像候选采用外全程零人工干预；(B 续作模式)罗列当前系统全部项目→打开项目继续创作→选择进入的分集→按该集进度自动询问下一步做什么→可全部托管(零询问跑完剩余步骤)。两种模式所有进度按 pilot 同款契约落库，打开 /pilot/:projectId 即可看到同步更新，任务面板可见全部任务。当用户说「按 pilot 流程自动做一部剧/给这个话题跑完全流程/无人值守做短剧」时用新建模式；当用户说「打开项目继续创作/接着做/把上次那部做完/列一下有哪些项目/做下一集」时用续作模式。
---

# pilot-auto-run（指针文件｜执行手册已迁至 app 源码树）

⚠️ **本文件是指针，不是执行手册。**

本 skill 的权威执行手册（唯一事实源）已迁到 drama 模块内，与被它驱动的 pilot 代码同处一地：

```
app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md
```

**执行本 skill 前，必须先完整 Read 上面那份文件**（含：14 步执行剧本、装配保真方案、
任务面板协议、统一分集数据契约、已知坑清单、**续作模式**的列项目/选分集/问下一步/全部托管）。

> 为什么留这个指针：Claude Code 只自动发现 `<项目>/.claude/skills/<name>/SKILL.md`，
> 源码树里的 skill 不会被自动发现。保留本指针（frontmatter 与权威文件保持一致）可继续
> 触发与展示，实际内容一律以源码树那份为准——**两处不要各改一份**。
>
> 要改 skill 内容：改 `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`，
> 改完把本指针的 frontmatter description 同步一下即可。
