# 2026-10-23 kimi-k3 深度思考「返回为空/不全」根因修复：length 截断感知续传 + 截断透明化

> 承接 2026-10-22 两篇（深度思考流卡死治理/kimi 排障结论）。上次治理解决了「断流被当成功」，
> 本次解决其遗留观察项之外的新根因：**模型思考链失控吃满 max_tokens 预算**——不是断流、
> 不是旧进程，是流正常收尾（有 [DONE]）但正文 0 字或半截。

## 一、根因（生产日志实证）

2026-10-22 21:05 build 环境 `.build/backend.log`：

```
20:38:22 POST /api/creator/episode/generate-stream（片段分解，kimi-k3）
21:05:19 [streamProcess] model=kimi-k3 流式结束 elapsed=1612s reasoning=105249字符 content=0字符
21:05:19 POST ... - Status: 201（流正常收尾）
```

**机制**：kimi-k3 的 `reasoning_content` 计入 `max_tokens` 输出预算。片段分解端点
`maxTokens 32000 + reasoningTokenBuffer 16000 = 48000`，复杂提示词（全量剧本+角色+场景+道具）
下思考链失控跑满 48000 token（105249 字符）→ `finish_reason=length` → 正文 0 字或半截 →
上游照常发 `[DONE]` 正常收尾。所有流式端点统一「maxTokens+16000 buffer」模式，全部踩同一坑。

- **「为空」**：正文 0 字 → controller `!content.trim()` → error「模型返回内容为空」
  （响亮但无法自愈：temperature=1 下重试同提示词思考照样超长）；
- **「不全」（静默，危害更大）**：思考吃掉大半预算 → 正文半截被 length 截断 → 修复管线
  `repairEpisodesArrayJson` 静默截到最后一个完整片段 → done 携带残缺数据 → 前端照单全收零告警；
  片段修改 modify 模式 `done?.changes || {episodes:[]}` 零校验 → 流断显示「提示词无需修改」。

**已排除**：build 旧进程（两后端 20:28 启动已加载 11:56 治理代码）；中间层 300s 掐断
（本次流持续 1612s 无断流——reasoning 增长日志全程连续）。

## 二、修复（三项）

### A. finish_reason=length 感知 + 纳入断点续传（核心）

- `model-adapter.type.ts` 新导出 `StreamProcessResult { finishReason?: string }`，
  `streamProcess`/`streamProcessWithResume` 生成器 **return 值**携带（不进事件流——
  controller else 分支会把未知 type 的 undefined 拼进 content，禁止新事件 type）；
- `base.adapter.ts streamProcess`：循环内捕获 `chunk.choices[0].finish_reason`
  （parseSseChunks 本就 yield 整 chunk，无需改它）；结束日志追加 `finish_reason=...`；
- `streamProcessWithResume`：闭包包装器捕获 return 值（for-await 拿不到 return、yield*
  无法与循环体内去重/累计逻辑共存——`const wrap = async function* (gen) { r = yield* gen }`，
  原循环体零改动）；length 视为第二类可续传中断：
  - 未耗尽 → 心跳 `[输出达到长度上限被截断，正在自动续写…]` + 1s + 重试；
  - 耗尽 → 抛 `OUTPUT_TRUNCATED_BY_LENGTH`（retryable=false，消息含思考/正文字符数）；
  - 续传指令三分支：**length+正文空**（生产主场景）→「思考已充分，立即停止思考，直接从头
    完整输出全部正文」（防重试再跑满长思考）；length+正文有 → 正文续传（措辞对齐 length）；
    异常断流 → 原指令一字不动（零回归红线）；
  - 中断原因 `lastAttemptInterrupt` 仅在两个重试入口赋值（catch='stream-cut'、length 分支='length'），
    逐轮必刷新，无残留路径。
- 单测 `stream-resume.spec.ts` 13→19 用例（stub 加 `finishReasons` 注入 + `collectWithResult`）。

### B. 截断透明化（「不全」从静默变可见）

- `json-repair.utils.ts`：`tryRepairIncompleteJson` 加可选出参 `stats`，丢弃性截断置位
  （不传 stats 行为逐字节不变）。**关键发现：贪婪正则 `\{[\s\S]*\}` 匹配到最后一个 `}`，
  其后的残缺结构片段（`},{"title":` ——length 截断的典型形态）在提取阶段即被丢弃**——
  计为 `json-tail-drop`；残尾仅剩 `]}],` 等结构括号（缺外层闭合形态）不算丢弃防误标。
  strategy：`json-tail-drop` / `balance-cut` / `last-complete-element` / `episodes-array`；
- `ai-model.service.ts`：`parseEpisodeGenerationResponse` 返回 `{data, repair?}`；
  新增 `finalizeGeneratedEpisodesDetailed`（truncated/repairStrategy），原 `finalizeGeneratedEpisodes`
  一行委托（签名不变，同步/队列路径零改动）；
- `episodes.controller.ts`：done 事件条件展开 `...(truncated ? {truncated:true, repairStrategy} : {})`
  （老前端拿到的事件逐字节一致，后端可先行上线）；
- **B2** `scripts.controller.ts review-episodes-stream` modify 分支：裸 `extractJsonString+JSON.parse`
  接入修复管线——截断 changes 从「解析失败零结果」变「部分结果+truncated」（勾选确认制 UI 下安全）；
- 前端 `workflowStore.episode.ts`：`truncated → message.warning('输出被截断，仅生成 N 个片段...')`。

### C. 前端 modify 模式补 done 校验（消灭「提示词无需修改」假象）

`workflowStore.script.ts` 三处（`!done || !changes` → failTask+报错+return null；
空数组 → completeTask+info「模型未返回需要修改的条目」）：
- `reviewEpisodePrompts` 流式分支（原 `done?.changes || {episodes:[]}`）；
- `reviewEpisodePrompts` 队列分支（`resultData.changes || {episodes:[]}`）；
- `reviewAssetPrompts` 队列分支（`resultData.changes || {characters:[],scenes:[]}`，
  该函数仅队列路径）。四处调用方（两个 ReviewButton 组件）均有 `if (!result) return` 守卫，null 安全。

### D. 队列路径静默 fallback 透明化——缓期

`model-router` 已打 `metadata.isFallback` 但队列处理器未透传、前端轮询只读 data；
修复横切所有处理器+多个轮询消费点，与本次事故无关，另立任务。

## 三、验证

- 后端 jest **56/56 全过**（stream-resume 19 + json-repair 新 spec 6 + 既有 31）；
  唯一 failed suite `project-sync.service.spec.ts` 为**既有破损**（初版派生起就引用不存在的
  `music-project.service`），与本次无关；
- `tsc --noEmit` 后端仅剩既有错误（project-sync/ai-asset-proxy 的 TS2307、spec StubAdapter
  `process` 签名——HEAD 即存在）；前端 `tsc -p tsconfig.app.json` 零错误；
- 非目标路径零改动：creative.controller、6 处 for-await SSE 消费段、parseSseChunks、
  fetchStream、非流式 transformResponse、各厂商适配器 diff 零触及。

## 四、改动文件清单

**后端**：`model-adapter.type.ts`（StreamProcessResult+两签名）、`base.adapter.ts`（finish_reason
捕获/length 续传/指令三分支）、`base.adapter.stream-resume.spec.ts`（+6 用例）、
`json-repair.utils.ts`（stats 出参/tailDropped/cut 标志）、`json-repair.utils.spec.ts`（新增 6 用例）、
`ai-model.service.ts`（parse 返回结构/Detailed）、`episodes.controller.ts`（done 带 truncated）、
`scripts.controller.ts`（B2 修复管线）。
**前端**：`episodeApi.ts`/`scriptApi.ts`（done 类型可选字段）、`workflowStore.episode.ts`（截断警告）、
`workflowStore.script.ts`（三处 modify 校验）。

## 五、排障知识沉淀

1. **「reasoning=X字符 content=0字符 流式结束」= 思考吃满输出预算的指纹**：流正常收尾说明
   不是断流；reasoning 远超 reasoningTokenBuffer 说明模型自行发挥。看 `finish_reason`
   （本次改造后结束日志带该字段）即可实锤。
2. **reasoning_content 计入 max_tokens 是推理模型通行行为**：调 maxTokens 时要给思考留预算，
   但预算给得再大也可能被复杂提示词跑满——治理靠「length 感知+续写」而非无限加大预算。
3. **贪婪正则 `\{[\s\S]*\}` 是隐性截断器**：匹配到最后一个 `}`，其后的残缺片段在「提取」
   阶段就丢了，比修复函数的显式截断更隐蔽。凡「提取+修复」管线，统计丢弃要在提取层埋点。
4. **生成器 return 值是绕开「禁止新事件 type」约束的正道**：for-await 拿不到 return、yield*
   无法插入循环体逻辑——闭包包装器 `wrap = async function* (gen) { r = yield* gen }` 两全。
5. **「静默空对象当成功」要区分两种语义**：`!done || !changes`（真异常，报错）vs
   `changes 存在但空数组`（合法空结果，info 提示）——一刀切报错会把「模型判断无需修改」误伤。

## 六、重启验证（用户操作）

1. 重启 dev/build 后端加载新代码；
2. build 选 kimi-k3+深度思考跑真实片段分解（复杂长剧本）——若再遇思考超长，思考行应出现
   「[输出达到长度上限被截断，正在自动续写…]」且最终 episodes 非空；日志可见
   `finish_reason=length` + `[streamResume] ... 自动续写`；
3. 片段修改正常路径出勾选列表；deepseek 普通生成回归一次确认行为不变。
