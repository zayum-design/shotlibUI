# 2026-10-26 IR 双后端:官方云端 IR / 开源 h3-prompt-writing skill,env 切换

## 背景

ComfyUI 的 MiniMax H3(supports.context_ir)此前唯一 IR 方式是调 MiniMax 云端
`/v2/h3_context_ir`(20~40s、账户级并发上限 429、消耗 MiniMax 额度)。
MiniMax 官方开源了 [MiniMax-H3](https://github.com/MiniMax-AI/MiniMax-H3) 仓库,
其中 `skills/h3-prompt-writing` 是纯 Markdown 的 H3 提示词改写规范(T2VA/I2VA/
FL2VA/L2VA 三核心字段结构 + Ref2VA 六段格式),不依赖任何外部 API。
本次把它本地化为 **IR 的第二后端**:本地文本大模型按 skill 规范改写提示词,
替代云端 IR。两种后端 env 一键切换,**IR 任务流程零改动**。

## 切换方式(三环境 .env / .env.development / .env.stable 均已加注释条目)

```
# 默认 official(现状零变化);改 skill 走本地改写
MINIMAXH3_IR_BACKEND=official        # official | skill
# skill 模式必填:model.json 已注册的 text 模型(无代码内写死默认)
MINIMAXH3_IR_SKILL_MODEL=kimi-k3
```

**2026-10-26 落地配置**:三环境(backend/.env / .env.development / .env.stable)均已开启
`MINIMAXH3_IR_BACKEND=skill` + `MINIMAXH3_IR_SKILL_MODEL=deepseek-v4-pro`
(enabled=true,DEEPSEEK_API_KEY 三环境均已配置;根目录 .env.example 仍保留 official 默认样例)。

- official:判定三要素不变(MINIMAX_API_KEY + comfyui provider + supports.context_ir),
  云端并发闸门 / task_id 续查 / pending_task_id 仅本后端使用,行为与改动前**逐字节一致**。
- skill:判定 = MINIMAXH3_IR_SKILL_MODEL 已配置且已注册 + comfyui provider +
  supports.context_ir;**不再要求 MINIMAX_API_KEY**;不调 MiniMax 云端,不占云端并发闸门,
  无 task_id 续查(skill 不落 pending_task_id)。

## 实现(全部在厂商层,公共层零改动)

**新增 `providers/comfyui/h3-skill/`**
- `references-base-en.txt` / `references-ref-en.txt`:官方原文逐字复制(README 标注来源/拉取时间)
- `skill-system-prompt.md`:基于官方 SKILL.md 改写的系统提示词模板(`{{MODE}}`/`{{DURATION}}`/`{{RATIO}}`/`{{REFERENCE_LIST}}` 占位)
- `prompt-builder.ts`:`buildH3SkillSystemPrompt()`(按模式装配,T2V/FL2V 不附 ref 指南省上下文)
  + `validateH3SkillOutput()` 必备字段校验(T2V/FL2V 三核心字段,FL2V 额外要求首行对齐指令;
  REF2VA 六段名)。校验失败=可重试错误,进既有重试循环(默认 3 次),终态硬失败不回退原文。

**修改 `minimaxh3-ir.service.ts`(唯一逻辑改动层)**
- `IR_BACKEND` / `IR_SKILL_MODEL` env 常量;`isH3IrModel()` 按后端区分前置条件
- `callContextIrApi` 按后端路由(official 走云端闸门 + POST/轮询;skill 走
  `callSkillRewriteOnce()`:经 ModelSDKService.process(chat) 调改写模型,剥 markdown
  围栏 → 校验 → 返回)。重试/中止(inflight 单飞/clearEpoch/abortedEpisodes)/预热/
  缓存读写两端完全共用
- 表行新增 `ir_backend` 列(varchar16 默认 official),行可用比较含后端相等校验:
  **切换后端后旧缓存行自动整体失效一次**(防跨后端脏复用);续查仅 official(双条件保护)

**修改 `comfyui-video.adapter.ts`**:`irKeyConfigured` 判定收敛为
`minimaxH3Ir.isH3IrModel(modelId)`(official 时等价于原 key 判定);日志注明后端启用条件。

**构建**:`nest-cli.json` / `nest-cli.stable.json` assets 增加
`h3-skill/*.txt` 与 `h3-skill/*.md` 拷贝(非 ts 文件都不会进 dist,md/txt 都要显式声明;
首版漏了 md 导致运行时报「h3-skill 文件缺失」,已补规则并热修 dist)。

## 行为矩阵

| 场景 | official(默认) | skill |
|---|---|---|
| 无 MINIMAX_API_KEY | 跳过 IR 直出(现状) | **正常改写**(不依赖) |
| 未配 MINIMAXH3_IR_SKILL_MODEL | 不受影响 | 跳过 IR 直出 + 启动 warn |
| IR 失败 | 重试 3 次,硬失败退款重试 | 同(含输出校验失败重试) |
| 切换后端 | 旧行失效重跑一次 | 同(双向) |
| 衍生尾帧 | 后置拼接不变 | 同(skill 的 `<Picture N>` 按基础数组编号,追加帧在其后,不冲突) |

## 遗留权衡

- 改写 LLM 不看参考图(纯文本改写),参考清单仅固定 `<Picture N>` 编号/角色语义;
  官方 IR 云端能看到图——两者输出质量需在 dev 实测对比(同一输入 diff processed_prompt)
- skill 模式系统提示词约 4 万字符(T2V/FL2V 约 1.9 万),靠专用表缓存命中摊薄
- skill 模式改写耗时取决于所配文本模型(通常数秒),不再受 MiniMax 429 账户并发约束

## 首跑排障补丁(2026-10-26 下午实测)

首跑「赌桌梭哈对决」(episode 21a3d690,REF2V/15s/7 参考图)暴露两个问题,已修:

1. **deepseek-v4-pro 被 180s 默认超时掐断**:`[DeepSeekAdapter] 请求失败 elapsed=180019ms`
   → ModelRouter 兜底降级 deepseek-v4-flash(24.5s 完成,输出合格六段,IR 总耗时 204.6s)。
   修复:skill 调改写显式传 `options.timeout=600000`(reasoning 模型处理 4 万字符系统
   提示词需 3 分钟以上;180s 不够)。**重启后 pro 将正常使用,不再静默降级。**
2. **base.adapter 超时文案 bug**:响应体传输中途被超时中止时,clone 读取把 AbortError
   吞成 `[无法读取响应体]`,调用方 .json() 得到误导性 `Body is unusable: Body has
   already been read`。修复:`fetchWithTimeout` 在读体失败且 signal 已中止时重抛
   AbortError,各适配器既有 `err.name==='AbortError'→超时异常` 分支即可正确分类。
   全适配器受益,非 abort 路径行为不变。
3. **改提示词重新生成面板无 IR 条目(前端)**:「IR优化」条目由 prewarmH3IrItems 创建,
   但 `irPrewarmedThisSession` 登记位只在会话内防双发、提示词修改后不清除 → 下次生成
   预热被跳过,IR 退回 adapter submit 内静默执行(后端日志可见 [IR提交](skill),面板无条目)。
   修复:`workflowStore.irEntry.ts` 新增 `invalidateIrPrewarm(episodeId)`,
   `updateEpisode` 与 `applyEpisodePromptChanges` 的 H3 reset 分支同步调用
   (与后端 reset 同一咽喉,衍生尾帧-only 放行分支不受影响)。

## 验证

- `tsc --noEmit` 零错误;prompt-builder 装配/校验冒烟全过(占位替换/模式分支/缺字段校验)
- 待用户重启 dev 后实测:切 `MINIMAXH3_IR_BACKEND=skill` 单段生成 → 日志出现
  `[IR提交](skill) → [IR完成](skill)`;表行 `ir_backend=skill`;切回 official 旧行自动失效
