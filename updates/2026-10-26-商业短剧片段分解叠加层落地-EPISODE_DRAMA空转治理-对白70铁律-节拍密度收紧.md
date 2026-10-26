# 2026-10-26 商业短剧片段分解叠加层落地——EPISODE_DRAMA 空转治理 + 对白70%铁律 + 节拍密度收紧

> 一句话:片段分解链路早已把 `creationMode` 传到 `loadEpisodeModeOverlay`,但 drama(商业短剧)
> 模式的叠加层文件 `EPISODE_DRAMA.md` 是"无额外覆盖"的空转确认——商业短剧拿到的分解规则与
> 基座宽松默认零差异,导致对白密度远低于铁律、一个节拍被碎拆成多个 episode 节奏拖沓。
> 本次把叠加层重写为真实约束(对白 ≥70% / 一节拍一 episode 原则 / shot 提速),并同步消除
> 基座模板中 80% 与 70% 两个数字的歧义。

## 现象

用户报告(商业短剧模式):

1. 片段明细对白太松散,完全没有按商业短剧 70% 以上对白的铁律分解;
2. 剧本中片段 1 在片段生成中被分成 2 个阶段(episode),整个剧情节奏慢、拖沓。

## 核查结论:链路是通的,问题在叠加层内容

### 链路逐环确认(全部 ✅,无需改代码)

| 环节 | 文件 | 证据 |
|---|---|---|
| 前端 store→API(普通队列) | `workflowStore.episode.ts:172` | `get().creationMode` 已传 |
| 前端 store→API(流式深度思考) | `workflowStore.episode.ts:148` | 已传 |
| 前端预览 | `workflowStore.episode.ts:420` | 已传 |
| 后端 controller 队列/流式/预览 | `episodes.controller.ts:301/413/222` | 三处均透传 |
| 后端 service | `episodes.service.ts:242` | `creationMode: body.creationMode` |
| prompt 装配 | `ai-model.service.ts:1497` | `loadEpisodeModeOverlay(options.creationMode)` |
| 注册表映射 | `prompt-type.registry.ts:60-64` | drama→`modes/episode/EPISODE_DRAMA` |
| 文件加载 | `prompt-loader.service.ts:166-170` | 未知模式回退 drama |

### 根因:EPISODE_DRAMA.md 是空转确认

原文件核心一句:**"本模式无额外覆盖——基座 EPISODE_GENERATION 的默认规则即为本模式规则"**。

对比三个模式的叠加层:

| 模式 | 叠加层 | 真实覆盖条款 |
|---|---|---|
| story | `EPISODE_STORY.md` | ✅ 对白放宽 60%、结尾档案差异化、空镜放宽 1-2 个 |
| mood | `EPISODE_MOOD.md` | ✅ 对白非必须、空镜合法化、情绪曲线组织 |
| **drama(商业短剧)** | `EPISODE_DRAMA.md` | ❌ **零覆盖**,只有 7 条"确认基座默认" |

商业短剧是三模式中对结构规则要求最严的,叠加层却是空的。基座的宽松条款直接被当成
商业短剧规则执行:

- 基座"台词占提示词 80% 铁律"——商业短剧实际对白量常撑不到 80%,LLM 在
  "不达标就重写"的循环里要么反复重写要么干脆忽略,最终对白占比远低于 70%;
- 基座"一个节拍放不下时拆成多个 episode"(第三节第 1 条)——无收紧条件,
  LLM 遇到信息稍密的节拍就碎拆,片段 1 被拆成 2 集、节奏拖沓。

## 修复一:重写 EPISODE_DRAMA.md(核心)

新增真实覆盖条款(每条明示"覆盖基座 X 条款",与 STORY/MOOD 写法一致):

### 一、节拍拆分密度(覆盖基座第三节第 1-4 条)

- **一个 `【片段节拍N】` 原则上只拆成一个 episode**;仅三条例外允许拆二:
  ①单句对白字数 > 40 字;②剧本明确场景切换/时间跳跃;③shots 时长压缩后仍超上限。
- **开场节拍不特例放宽**:禁止拆成「氛围建立 + 进入正题」两个 episode;
  开场必须在第一个 episode 内完成黄金三秒强冲突。
- **episode 总数收紧**:严禁超过剧本节拍数(含必要拆分增量),
  优先压缩无对白 shot 而非拆 episode 分摊。

### 二、节奏提速(覆盖基座五段节奏条款)

- 每个 shot 必须交付新信息,禁止连续 2 个无新信息 shot;
- shot 数优先 2-3 个(最多 4 个),单 shot 时长优先 4-7 秒(而非拉满 10 秒);
- 无对白 shot ≤2 秒(基座 3 秒)、每集最多 1 个(基座允许 2 个连续)、禁止连续 2 个。

### 三、对白密度(覆盖基座 80% 铁律)

- **台词占比 70% 铁律**:逐 episode 验算「含对白 shot duration 总和 ÷ 总 duration ≥ 0.7」;
- 占比不足时压缩无对白 shot 时长,严禁稀释对白、严禁画面填充替代对白。

### 四-六、结尾档案/情感转折节拍/角色密度

- 非末集延续锚点、末集默认悬念定格(剧本明确收束除外)——与基座一致,显式确认;
- 情感转折节拍单独成集且 shot ≤3、单 episode 主要角色 ≤4 人——与基座一致,显式确认。

### 七、drama 特有自检清单(6 项,追加在基座第九节自检之外)

节拍拆分密度 / 开场是否拖沓 / episode 总数 / 对白密度 70% / 节奏是否够快 / 集末留钩。

## 修复二:基座 EPISODE_GENERATION.md 消歧义(2 处)

基座两处"80%"表述(第四节对白条款 + 第九节自检 3.1)更新为:

> (创作模式叠加层另有规定时从其规定,drama 模式按 ≥ 0.7 验算、story 模式按 ≥ 0.6 验算、
> mood 模式按叠加层对白政策验算)

避免 drama 模式下基座 80% 与叠加层 70% 两个数字在提示词里互相打架。

## 影响面(二次核查)

| 面 | 结论 |
|---|---|
| story/mood 模式 | 零影响,走各自叠加层文件 |
| 剧本生成 script-generation | 零影响,用 `SCRIPT_MODE_OVERLAYS`(modes/SHORT_DRAMA 等不同文件) |
| 历史存量项目 | 默认 creationMode='drama',下次重新生成分解时拿到新约束——期望行为;已生成片段数据不受影响 |
| 提示词长度 | drama 叠加层 771 字符 → ~2000 字符,总长仍在 maxTokens=32000 安全范围 |
| 调用方 | `EPISODE_MODE_OVERLAYS.drama` 唯一引用点 `prompt-loader.service.ts:168`,路径精确一致 |

## 验证

- 提示词装配日志:`[buildEpisodeGenerationPrompt] creationMode=drama 叠加层=N字`
  重启后 N 应从 771 变为 ~2000,可只读确认叠加层生效;
- 重新生成商业短剧片段后,逐 episode 用 `含对白 shot duration ÷ 总 duration` 抽查对白占比
  是否 ≥0.7,episode 数是否 ≤ 剧本节拍数。

## 排障指引(后续若再遇"对白松散/节奏慢")

1. 先 grep 后端日志 `[buildEpisodeGenerationPrompt] creationMode=`,确认模式值与叠加层字数;
2. 若 creationMode 为空 → 前端 store 未传(查 `workflowStore.episode.ts` 三处);
3. 若叠加层字数 ≈771 → 读到的是旧文件(确认改的是
   `backend/src/assets/prompts/drama/workflow/modes/episode/EPISODE_DRAMA.md`,
   且 PromptLoader 重启后才重新读盘);
4. 若占比仍不达标 → 剧本侧对白量先天不足(叠加层第三节第 3 条:该节拍不适合商业短剧),
   需回 step2 改剧本而非分解层硬凑。
