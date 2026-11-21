# 新增 oMLX 本地文本模型服务（Anthropic Messages 兼容协议）

> 日期：2026-11-14
> 目标：把本机 oMLX 推理服务（`http://127.0.0.1:8000`）接入项目文本模型体系，
> 作为可选的本地文本模型出现在前端模型下拉里（剧本/分镜等文本生成链路）。

---

## 一、定位：先探测 oMLX 服务实际能力（不猜）

本机 oMLX 版本 `0.7.3`（`/Applications/oMLX.app`，FastAPI/uvicorn）。实测结论：

| 探测项 | 结果 |
|--------|------|
| `/health` | 免鉴权，返回 `{"status":"healthy","default_model":"Qwen3-Coder-Next-MLX-4bit"}` |
| `/v1/messages`（Anthropic Messages） | 支持，请求/响应结构与 Claude 官方一致 |
| `/v1/chat/completions`（OpenAI 兼容） | 同样支持（本次**未**采用，理由见下） |
| 鉴权 | 必填；`x-api-key` 与 `Authorization: Bearer` 两种头都接受；无 key → 401 |
| 已装模型 | `Qwen3-Coder-Next-MLX-4bit`、`Qwen3.5-122B-A10B-4bit`、`Qwen3.8-27B-Uncensored-MLX-8bit`（`max_model_len` 262144） |
| API Key 来源 | `~/.omlx/settings.json` → `auth.api_key` |
| 深度思考 | 由 `chat_template_kwargs.enable_thinking` 控制（**不是** Anthropic 的 `thinking.budget_tokens`）；122B/27B 有效，Coder 模型模板不支持思考 |
| 思考默认行为 | 122B/27B 的 chat 模板**默认开着思考**——不显式关掉会吃满输出预算（实测 `max_tokens=200` 时正文 0 字，`output_tokens` 全被思考占用） |
| 流式格式 | 标准 Anthropic SSE：`message_start` → `content_block_delta(text_delta/thinking_delta)` → `message_delta(stop_reason)` → `message_stop`（**无 `[DONE]`**） |

**采用 Anthropic 协议**（用户指定 `Anthropic 模型地址 http://127.0.0.1:8000`），不走 OpenAI 兼容端点——
后者虽能复用基类现成的 SSE 解析，但与用户指定协议不符，且思考开关在 OpenAI 端点上无对应参数。

---

## 二、方案：厂商隔离（公共层零厂商特判）

按 CLAUDE.md「厂商隔离铁律」：oMLX 的一切行为收敛在 `providers/omlx/` 内，
公共层只新增**通用机制**，不含任何 omlx 标识/文案/类型特判。

1. **新增 provider 目录** `backend/src/apps/portal/creator/shared/providers/omlx/`
   （`model.json` + `omlx.adapter.ts` + `error-parser.ts` + 单测）——
   与 `deepseek`/`moonshot` 等既有厂商同构，`model.json` 放在厂商目录即被
   `ModelConfigService` 扫描到，前端模型列表**零改动**自动出现。
2. **公共层只做两件事**（都是所有厂商共用的注册点/通用机制，非单厂商接口）：
   - `ai.module.ts` / `adapter-init.service.ts`：注册适配器（与其余 12 个厂商同款 3 行）
   - `model-router.service.ts`：新增**通用**兜底开关读取（见第五节）

---

## 三、逐文件改动

### 新增

| 文件 | 说明 |
|------|------|
| `backend/src/apps/portal/creator/shared/providers/omlx/model.json` | 厂商清单：`id=omlx`，3 个 text 变体，`baseUrl=http://127.0.0.1:8000`，`maxOutputTokens=32768`，`priceType=free`，`fallback=false` |
| `backend/src/apps/portal/creator/shared/providers/omlx/omlx.adapter.ts` | Anthropic Messages 适配器（非流式 `process` + 自实现 Anthropic SSE `streamProcess`） |
| `backend/src/apps/portal/creator/shared/providers/omlx/error-parser.ts` | oMLX 错误解析（`{"error":{message,type,...}}`），本地服务语义：鉴权失败/模型未找到 → 不可重试；服务忙 → 可重试 |
| `backend/src/apps/portal/creator/shared/providers/omlx/omlx.adapter.spec.ts` | 14 条单测：请求体构造/响应解析/SSE 解析 |

### 修改

| 文件 | 改动 |
|------|------|
| `shared/ai/ai.module.ts` | 注册 + 导出 `OmlxAdapter`（3 行） |
| `shared/ai/application/adapter-init.service.ts` | 注入 + 加入适配器初始化列表（3 行） |
| `shared/ai/application/model-router.service.ts` | `findFallbackModels` 增加通用跳过条件：`model.json` 变体声明 `fallback:false` 则不参与静默兜底（5 行，通用机制） |
| `shared/providers/model-config.service.ts` | `VariantConfig` 增加通用字段 `fallback?: boolean`（默认 true=参与兜底） |
| `shared/providers/README_AI厂商模型配置说明.md` | 厂商表补 omlx 行；字段表补 `fallback` 说明 |
| `backend/.env` / `backend/.env.development`（均 gitignore，不入库） | `OMLX_BASE_URL=http://127.0.0.1:8000`、`OMLX_API_KEY=sk-omlx-…` |

### 适配器关键行为（均为配置驱动，不按模型名推断）

- **system 独立字段**：Anthropic 协议 `system` 不进 `messages`；`input.messages` 里的 `system` 角色自动上提合并。
- **max_tokens 必填**：Anthropic 协议强制必填 → 未传时用 `model.json config.defaultMaxTokens`(8192)；
  超过变体 `maxOutputTokens`(32768) 按上限封顶并打 warn。
- **思考开关**：`model.json variant.reasoning` 决定默认是否 `chat_template_kwargs.enable_thinking`；
  调用方可用 `parameters.enableThinking` / `parameters.thinking.type` 显式覆盖。
  → 122B/27B 标 `reasoning: true`（前端会出现「深度思考」入口），Coder 模型不标（模板不支持思考）。
- **流式收尾**：Anthropic 无 `[DONE]`，以 `message_stop` 为结束标记；**缺失即判上游断流**
  （抛 `UPSTREAM_STREAM_CUTOFF`，不把截断输出当成功），沿用基线「空闲掐流 120s + 结束标记校验」两道防线。
- **截断续传**：`stop_reason=max_tokens` → 归一化为基类续传层认的 `length`，触发自动续写（与 kimi-k3 截断续传同一条链路）。
- **健康检查**：打本机 `/health`（免鉴权）确认服务在跑；服务未启动时模型自动从前端下拉消失。

---

## 四、二次核查（按项目「开发铁律」）

### 4.1 风险点逐条评估

| 风险点 | 结论 |
|--------|------|
| 新增适配器打挂既有厂商 | `doInitialize` 抛错只影响自身注册（`AdapterInitService` 逐个 try/catch）；实测全量 781 条单测通过 |
| 公共层被单厂商污染 | 公共层只加「注册 3 行」+「通用 fallback 开关读取」；无 omlx 字样、无厂商类型判断 |
| 思考吃满输出预算致正文为空 | 默认按 `variant.reasoning` 显式设置 `enable_thinking`（非 reasoning 变体强制 false）；另有「正文为空 + 有思考」告警日志 |
| 流被截断当成成功 | 无 `message_stop` 一律抛错（可重试），由基类续传层接管 |
| 密钥泄漏 | 只走 env；日志侧 `sanitizeApiHeaders` 掩码 `x-api-key`/`Authorization` |
| 本地服务未启动 | 适配器初始化不失败；健康检查判 UNHEALTHY → 模型从前端下拉消失，不产生报错噪音 |
| 环/自调用 | 无 |
| 内存/并发 | SSE 逐块消费不全量缓冲；无新增共享可变状态 |
| 环境变量优先级陷阱 | dev 走 `.env.development`（优先）→ `.env`；两个文件都写了同一组键，build（仅读 `.env`）同样可用 |

### 4.2 影响面（grep 调用方确认非目标路径零改动）

- `ModelConfigService`：新增**可选**字段 `fallback`，旧数据无该字段时行为完全不变（`undefined !== false` → 仍参与兜底）。
- `findFallbackModels`：新增一个 `continue` 分支，只在变体显式声明 `fallback:false` 时命中；现存 12 个厂商无一声明 → **兜底行为零变化**。
- `ai.module.ts` / `adapter-init.service.ts`：纯增量。
- 前端：**零改动**（模型列表由 `GET /api/creator/models` 配置驱动下发）。

### 4.3 独立验证

- `tsc -p tsconfig.build.json --noEmit` → 0 错
- `tsc -p tsconfig.json --noEmit` → 16 条错误全部落在 3 个**既有** spec 文件
  （`base.adapter.stream-resume.spec.ts` / `ai-job.processor.ir-error.spec.ts` / `minimaxh3-ir.force-reprocess.spec.ts`），与本次改动无关（基线既有问题）
- `npx jest`（全量）→ **51 suites / 781 tests 全绿**
- 新增单测 14 条全绿

---

## 五、为什么加 `fallback: false`（通用机制，非厂商特判）

`ModelRouter.findFallbackModels` 的兜底候选 = 所有「model.json 中 enabled 且健康且能力重叠」的同类型模型。
新增 omlx 变体后，它们会进入云端文本模型的兜底池——**云端失败时被静默改派到本地模型**，
而本地模型约 50 token/s（生成整集剧本需十分钟级），用户侧表现为「突然变慢/长时间挂起」，
且完全无感知（正是项目此前治理过的「静默兜底」类事故）。

处理方式（沿用项目既有「变体级通用配置」惯例，如 `polling_timeout_ms`）：
`model.json` 变体可声明 `fallback: false` 表示「不参与主模型失败后的静默改派，仍可被前端显式选择」。
公共层只读该字段、不含任何厂商判断；omlx 三个变体均声明 `fallback: false`。

---

## 六、真实验证结果（连本机 oMLX，适配器真实代码）

| 用例 | 结果 |
|------|------|
| `healthCheck()` | `healthy`（打 `/health`） |
| `process()`（Coder 模型，关思考） | success=true，正文「短剧是时长通常在1-10分钟内、节奏紧凑、情节完整的微型戏剧作品。」，tokens `{prompt:27, completion:23, total:50}`，耗时 8.1s |
| `streamProcess()`（122B，开思考） | reasoning 506 字符（thinking_delta 正常分流）+ content「25 * 4 等于 100。」，`finishReason=end_turn`，耗时 3s |
| `ModelConfigService` 扫描 | 厂商列表含 `omlx`，3 个 text 变体全部 enabled |

> 验证用临时 live spec 跑完即删（不入库）。

---

## 七、超时预算：本地模型放宽到 60 分钟（`requestTimeoutMs` 通用机制）

本地推理约 50 token/s，生成整集剧本需十分钟级，而既有超时对文本生成是三重的：

| 层 | 原超时 | 位置 |
|----|--------|------|
| 前端直连 fetch | 10 分钟 | `scriptApi.ts` 等 `timeout: 10 * 60 * 1000` |
| 前端 SSE | 45 分钟 | `scriptApi.ts` / `episodeApi.ts` 的 `timeout: 2700000` |
| 后端 adapter 调用 | 10 分钟 / 40 分钟 | `ai-model.service.ts` 的 `timeout: 600000`；SSE controller 的 `2400000` |

三处都会把本地模型提前掐断。处理方式：新增**通用**变体级字段 `requestTimeoutMs`
（语义=「该变体单次请求的最小时长预算」），一处配置、三处消费，公共层不含厂商知识。

### 配置（omlx 三个变体各一份）

```json
"requestTimeoutMs": 3600000   // 60 分钟
```

### 消费链路

| 消费方 | 规则 | 效果 |
|--------|------|------|
| 后端适配器（`omlx.adapter.ts`） | `实际超时 = max(调用方超时, 变体预算)` | 调用方给 10/40 分钟 → 自动放宽到 60 分钟（并打 warn 日志）；调用方给更大 → 尊重调用方 |
| 前端请求层（creator `shared/config/api.ts` + pilot `api/client.ts`） | `实际超时 = max(基础超时, 预算 + 5 分钟余量)` | 10/45 分钟 → 65 分钟。余量保证浏览器比服务端晚放弃，能收到服务端的超时错误而不是「网络中断」 |
| 前端模型列表（`/api/creator/models`） | 变体字段透传为 `requestTimeoutMs` | 前端按模型登记预算，只有声明了预算的模型才放宽，其余模型超时行为零变化 |

沿用 moonshot 适配器「流式至少 40 分钟下限」的同类做法（`Math.max(timeout, 2400000)`），
改动同样收敛在厂商层 + 通用字段读取。

### 逐文件改动（本次追加）

| 文件 | 改动 |
|------|------|
| `providers/omlx/model.json` | 3 个变体加 `requestTimeoutMs: 3600000` |
| `providers/model-config.service.ts` | `VariantConfig.requestTimeoutMs?: number` |
| `shared/model-registry/dto/model.dto.ts` | `ModelItem.requestTimeoutMs?: number` |
| `shared/model-registry/model-registry.controller.ts` | 两条路径（SDK / 回退）均透传该字段 |
| `providers/omlx/omlx.adapter.ts` | 新增 `resolveTimeout()`，`process`/`streamProcess` 均取该值 |
| `app/creator/src/shared/utils/modelTimeout.ts`（新增） | 模型超时预算登记 + 解析（含 5 分钟余量） |
| `app/creator/src/shared/config/api.ts` | `apiRequest`/`loggedFetch` 按请求体里的 `model` 放宽超时 |
| `app/creator/src/shared/types/index.ts`、`.../api/modelApi.ts` | `ModelConfig`/`ModelInfo` 加 `requestTimeoutMs` |
| `.../workflow/stores/workflowStore.model.ts` | 加载模型后登记超时预算 |
| `app/pilot/src/api/modelTimeout.ts`（新增）、`api/client.ts`、`api/../contracts/types.ts`、`persistence/projectStore.ts` | pilot 独立前端同机制（否则同一模型两个前端表现不一致） |

### 验证

- 新增单测「超时下限取 model.json 的 requestTimeoutMs」：调用方 600000 → 实际 3600000；调用方 5400000 → 实际 5400000 ✓
- 后端 `tsc -p tsconfig.build.json` 0 错；`tsc -p tsconfig.json` 错误仍只在 3 个既有 spec 文件（基线）
- 全量 jest **51 suites / 782 tests 全绿**（较上轮 +1）
- creator 前端 `tsc -b --noEmit` 0 错；pilot 前端 `tsc -b --noEmit` 0 错

---

## 八、dev 实测暴露的漏点：**任务轮询上限**（本次追加修复）

### 现象

用户在 dev 选 `Qwen3.8-27B-Uncensored-MLX-8bit（本地）` 生成剧本，任务面板报「**任务轮询超时**」，
但后端其实早已把剧本生成好了。

### 定位（只读排查，未重启任何服务）

| 证据 | 结论 |
|------|------|
| `GET /api/creator/queue/job/fb6bafe8…` 返回 `state: completed` | **后端任务成功**，剧本正文完整 |
| `backend/logs/dev/llm/2026-11-14/17-11.log`：oMLX 调用 `duration: 1679305` ms | 单次本地生成耗时 **28 分钟**，产出 22048 token，`stop_reason: end_turn`（正常收尾，非截断） |
| `app/creator/.../api/aiJobApi.ts` 的 `pollJobStatus` 默认 `maxWaitTime = 10 分钟` | **前端轮询 10 分钟就放弃** → 误报「任务轮询超时」，而后端还在跑 |

**上一轮只放宽了「请求超时」，漏了「任务轮询超时」这一层**——剧本生成走的是异步队列
（Bull job + 前端轮询），请求超时管不到它。

### 修复（同一套通用机制，第三处消费）

`pollJobStatus` 新增可选 `model` 参数，轮询上限按模型预算放宽：

```ts
const effectiveMaxWaitTime = resolveRequestTimeout(model, maxWaitTime);
// = max(调用方上限, 模型预算 + 5 分钟余量)
```

文本模型相关的轮询点全部带上模型 id：

| 位置 | 原上限 | 现在 |
|------|--------|------|
| `workflowStore.script.ts` × 5（生成/审阅/改写/资产审阅/片段审阅/深度思考解析） | 10 / 20 分钟 | 慢速模型 → 65 分钟 |
| `workflowStore.episode.ts` × 2（分集生成 / 重新生成分镜） | 60 分钟 | 慢速模型 → 65 分钟 |
| `creativeStore.ts`（创意生成） | 10 分钟 | 慢速模型 → 65 分钟 |
| `InstantSceneReviewButton.tsx`（即时创作场景审阅） | 10 分钟 | 慢速模型 → 65 分钟 |
| creator 内嵌 pilot `pilot/tasks/taskStore.ts` | 60 分钟 | 慢速模型 → 65 分钟 |
| 独立 pilot `app/pilot/src/tasks/taskStore.ts` | 60 分钟 | 慢速模型 → 65 分钟 |

未声明 `requestTimeoutMs` 的模型（全部云端模型）轮询上限**完全不变**。

### 验证

- creator / pilot / 内嵌 pilot 三处类型检查全绿
- 后端全量 jest **52 suites / 791 tests 全绿**（含工作区并行的其它改动）

---

## 九、使用方式
1. **确认 oMLX 在跑**：`curl http://127.0.0.1:8000/health` → `{"status":"healthy",...}`
2. **配置 key**：oMLX 管理面板 → API Key；同步到 `backend/.env.development` 的 `OMLX_API_KEY`
   （key 变了要改这里并重启后端）。换机器改 `OMLX_BASE_URL`。
3. **重启后端**（服务由用户重启）：dev `dev.sh` / build `build.sh`
4. **前端选择**：剧本/分镜等文本模型的模型下拉里会出现三个带「[ShotLib] …（本地）」的模型；
   其中 122B / 27B 带「深度思考」入口。
5. **超时**：选本地模型时请求时长预算自动放宽到 60 分钟（前端 65 分钟 / 后端 ≥60 分钟），
   不会被 10/40/45 分钟的默认超时掐断；其他云端模型的超时行为完全不变。

---

## 十、已知限制（如实记录）

- **速度**：本地 4bit 量化约 50 token/s（122B）。整集剧本（数万 token）在本机需十分钟级，
  适合调试/小段文本/离线兜底，不适合当生产主力文本模型。
- **上下文与输出上限**：变体 `maxOutputTokens=32768`（oMLX `sampling.max_tokens` 同值）；
  剧本流式链路默认请求 `maxTokens=36000`，适配器会按上限封顶到 32768 并打 warn。
- **思考开关是模型级**：oMLX 由 chat 模板决定，`enable_thinking` 对 Coder 模型无效（模板不支持思考），
  故 Coder 变体未标 `reasoning`。
- **`.env.stable` 未配置**：stable 指向远端新服务器（60225），本机 `127.0.0.1:8000` 不可达，故未写入；
  若 stable 环境也要用本地 oMLX，需在对应机器上装 oMLX 并自行配置。
- **oMLX key 是本机设置**：oMLX 面板改 key 后必须同步 `.env` 并重启后端，否则 401。
