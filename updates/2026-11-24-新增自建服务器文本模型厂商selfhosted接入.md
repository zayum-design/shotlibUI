# 新增「自建文本模型」独立厂商（selfhosted）接入

> 日期：2026-11-24
> 分支：main（未推送）

## 一、需求定位

自建了一台 OpenAI 兼容推理服务器，需要作为**独立厂商**接入 shotlib 文本模型链路，
首批支持两个文本模型：

- `qwen3.8-27b-uncensored`
- `xverse-ent`

硬性约束（来自需求）：

1. **独立厂商**：厂商 id、显示名、变体清单自成一套，不与现有厂商混用。
2. **服务地址 + 端口走 env**：内网地址/端口不写进代码、不写进 `model.json`（避免内网拓扑入库）。
3. **Token 走 env**：鉴权 Token 只放 `.env*`，绝不入库。
4. **首批 2 个模型**：两个变体均可在前端选择调用。

后端协议（以用户提供的 curl 为准，标准 OpenAI 兼容）：

```
POST http://<host>:<port>/v1/chat/completions
Authorization: Bearer <token>
{ "model": "qwen3.8-27b-uncensored" | "xverse-ent",
  "messages": [{ "role": "user", "content": "..." }] }
```

## 二、方案

按项目「厂商隔离」铁律，**新建独立厂商目录 `providers/selfhosted/`**，公共层零改动：

- 厂商 id：`selfhosted`（中文名「自建文本模型」）
- 服务基址 env：`SELFHOSTED_BASE_URL`（**含 `/v1`** 的 OpenAI 兼容基址，如 `http://<host>:<port>/v1`）
- Token env：`SELFHOSTED_API_KEY`（Bearer）

适配器完全复用现成 OpenAI 兼容模式（对照 `deepseek` 适配器），只在「服务基址来源」上做厂商内收敛：

- `doInitialize()` 从 `model.json` 的 `config.baseUrlEnv` 拿到 env 名，再读 `process.env[该名]` 作为 baseUrl；
- 地址/Token 任一缺失 → `config.enabled = false`（不硬编码兜底地址）；
- 请求 `POST {baseUrl}/chat/completions`，响应解析 `choices[0].message.content` / `reasoning_content` / `usage`；
- **流式不覆盖**：基类通用 `streamProcess` 拼的是 `{config.baseUrl}/chat/completions`，
  因 baseUrl 已含 `/v1`，天然得到 `/v1/chat/completions`，与 `process()` 路径一致，零特判。

这种「env 基址含 `/v1`」是 vLLM / OpenAI 兼容服务的业界惯例（`OPENAI_BASE_URL` 通常含 `/v1`），
也正好让基类 SSE 实现的硬编码后缀 `/chat/completions` 无需改动即正确。

## 三、模型 id 的确定

用户直接在需求里给出了两个 `model` 名（`qwen3.8-27b-uncensored` / `xverse-ent`），
以及一条可工作的 curl，故 model id 为**已知值**，无需探测猜测。

> ⚠️ 本轮接入时**远端服务尚未启动**（`curl http://180.127.11.177:14265/v1/models` 连接失败），
> 因此未做 `GET /v1/models` 的只读交叉核对；待用户启动远端后，可用该端点复核服务端实际
> 加载的模型 id 是否与 `model.json` 一致（不一致则只改 `model.json` 的变体 id，不动代码）。

## 四、逐文件改动

### 1.（新增）`backend/src/apps/portal/creator/shared/providers/selfhosted/model.json`

厂商清单。`config` 只声明 env 名与端点路径，**不写内网地址**；变体 `baseUrl` 留空串占位
（真实地址运行时由 env 注入，见适配器 `resolveBaseUrl()`）。

```json
{
  "id": "selfhosted",
  "name": "自建文本模型",
  "config": {
    "apiKeyEnv": "SELFHOSTED_API_KEY",
    "baseUrlEnv": "SELFHOSTED_BASE_URL",
    "apiPath": "/chat/completions"
  },
  "variants": [
    { "id": "qwen3.8-27b-uncensored", "type": "text", "baseUrl": "", "enabled": true,
      "priceType": "free", "fallback": false, "maxOutputTokens": 32768, "rpm": 60 },
    { "id": "xverse-ent", "type": "text", "baseUrl": "", "enabled": true,
      "priceType": "free", "fallback": false, "maxOutputTokens": 32768, "rpm": 60 }
  ]
}
```

字段口径：

- `priceType: "free"`、`fallback: false`：本地/自建推理不计费，且不参与云端失败后的静默兜底
  （沿用既有 oMLX 本地变体约定，避免用户被无感知改派到自建模型）。
- `maxOutputTokens: 32768`：输出上限，适配器对超限 `max_tokens` 做钳制，防请求被判超限失败。

### 2.（新增）`providers/selfhosted/selfhosted.adapter.ts`

`SelfHostedAdapter extends BaseAdapter`：

- `config`：`modelId: 'selfhosted'`、`modelType: 'text'`、`apiKeyEnv: 'SELFHOSTED_API_KEY'`，`baseUrl` 留空。
- `doInitialize()`：先读 `model.json`（确定 `apiKeyEnv` / `baseUrlEnv` / 变体 / `maxOutputTokens` 上限），
  再 `this.config.baseUrl = resolveBaseUrl()`（只取 env、去尾斜杠），最后校验 Token 与地址，
  任一缺失 → 打印明确 warn 并 `enabled = false`。
- `resolveBaseUrl()`：`process.env[baseUrlEnv]`，去尾部斜杠；不读变体 `baseUrl`（杜绝内网地址入库）。
- `process()`：`POST {resolveBaseUrl()}/chat/completions`，`Authorization: Bearer <token>`，
  复用基类 `fetchWithTimeout`（自动记录外部 API 日志）与 `handleHttpError` / `handleBusinessError`。
- `transformRequest()`：主 id `selfhosted` → 取第一个启用变体；否则视为具体变体 id。
  `systemPrompt` 并入 messages；对 `maxTokens/max_tokens` 做 `maxOutputTokens` 钳制；
  透传 `temperature/top_p/presence_penalty/frequency_penalty/stream`。
- `transformResponse()`：取 `content`，`reasoning_content` 放 `extra.reasoningContent`；
  正文空但有思考时打 warn（同 deepseek 的处理）。
- **不覆盖 `streamProcess`**：继承基类通用 SSE 实现，路径为 `{config.baseUrl}/chat/completions`
  = `{含 /v1 的 env 基址}/chat/completions`，与 `process()` 一致。

### 3.（新增）`providers/selfhosted/error-parser.ts`

`SelfHostedErrorParser extends BaseErrorParser`，OpenAI 兼容格式错误解析：

- 错误码精确映射（`authentication_error` / `not_found_error` / `rate_limit_error` /
  `context_length_exceeded` / `overloaded_error` 等）+ 文本匹配兜底；
- 覆盖 `parseHttpError`，401/403 → `ErrorCategory.AUTH` 且不可重试；404 → 不可重试；
- 鉴权/无效请求/内容策略 → `retryable: false`，其余（忙/内部错误/网络）可重试。

### 4. `backend/src/apps/portal/creator/shared/ai/ai.module.ts`

- import `SelfHostedAdapter`；
- 加入 `providers` 与 `exports` 数组（DI 可注入；缺 exports 时 `AdapterInitService` 注入失败）。

### 5. `backend/src/apps/portal/creator/shared/ai/application/adapter-init.service.ts`

- import `SelfHostedAdapter`；
- 构造注入新增 `private readonly selfHostedAdapter: SelfHostedAdapter`；
- 加入启动注册数组 `adapters`（否则适配器永不注册进 `ModelRouter`，前端列表拿不到、调用即 404）。

### 6. env 配置（4 个文件）

- `backend/.env`、`backend/.env.development`、`backend/.env.stable`：
  在「创作模块」区块前新增「自建文本模型」区块，填 `SELFHOSTED_BASE_URL` / `SELFHOSTED_API_KEY`。
- 根目录 `.env.example`：补同名字段骨架（值留空，供下游部署填写）。

```dotenv
# ---- 自建文本模型(OpenAI 兼容推理服务器)----
# 服务基址(含 /v1);换服务器改这里即可,代码不硬编码
SELFHOSTED_BASE_URL=http://<host>:<port>/v1
# 服务鉴权 Token(Bearer);与服务端保持一致
SELFHOSTED_API_KEY=<token>
```

> 说明：三个环境文件填同一台自建推理服务器地址（该服务器独立于 dev/build/stable 各自的后端实例）。
> 代码和 `model.json` 里**不出现**该地址与 Token。

### 7. `providers/README_AI厂商模型配置说明.md`

- 厂商列表补 `selfhosted` 行；
- 关键字段说明补 `config.baseUrlEnv`、`config.apiPath`；
- 变体一览补「自建文本模型（selfhosted）」子章节。

## 五、二次核查（逐风险点）

1. **厂商隔离**：改动全部落在 `providers/selfhosted/` 内 + 两处通用注册文件（加一行 import/条目）
   + env + README，**公共层（controller / dto / service / adapter 路由 / 前端 API 层）逻辑零改动**。
2. **类型检查**：`npx tsc --noEmit -p tsconfig.build.json` → **EXIT=0，无错误**。
3. **引用有效性**：`ErrorCategory.AUTH/CONTENT_POLICY/QUOTA_EXCEEDED/API_ERROR`、
   基类 `parseHttpError/tryParseJson/isContentPolicyError`、`sanitizeErrorMessage(@core/...)`、
   全部 `ModelCapability` 值均确认存在。
4. **不硬编码地址/密钥**：`model.json` 的变体 `baseUrl` 为空串；适配器 `resolveBaseUrl()` 只读 env；
   Token 只经 `getApiKey()`（读 `config.apiKeyEnv` 对应 env）获取。
5. **env 注入链路**：`@nestjs/config` 加载 `.env*` 时写入 `process.env`，`selfhosted` 用
   `process.env[SELFHOSTED_BASE_URL]` 读取——与现有 `omlx` 读 `process.env.OMLX_BASE_URL` 同机制，
   已验证可用。stable 环境 `build-stable.sh` 用 dotenv(override) 预载 `.env.stable`，同链路生效。
6. **dist 资源**：`nest-cli.json` / `nest-cli.stable.json` 均有
   `apps/portal/creator/shared/providers/**/model.json` 的 assets 规则，新目录自动打包进
   `dist/src` / `dist-stable/src`，无需改构建配置。
7. **流式路径一致**：基类 `streamProcess` 拼 `{config.baseUrl}/chat/completions`；因 baseUrl 含 `/v1`，
   得到 `/v1/chat/completions`，与 `process()` 完全一致，无需覆盖。
8. **前端零改动**：前端无厂商 id→名称/图标的硬编码映射（grep 确认仅有 `model='deepseek'` 这类
   函数默认入参，非映射表）；模型列表由后端 `ModelConfigService.getEnabledVariants()` 动态下发，
   新变体自动出现。
9. **兜底边界**：`fallback: false` 只表示「别人失败时不静默改派到本模型」，不影响本模型失败后
   兜底到其他模型；属安全设定。

## 六、验证

- [x] `model.json` JSON 合法，两变体字段正确（`node -e JSON.parse` 校验通过）
- [x] 后端类型检查通过（`tsc --noEmit -p tsconfig.build.json` EXIT=0）
- [ ] 后端重启后：日志出现 `[AdapterInit] ✓ 注册成功: selfhosted (text)`（待用户重启实测）
- [ ] 前端模型选择器出现 `[自建] Qwen3.8 27B Uncensored` / `[自建] XVERSE Ent`（待用户重启实测）
- [ ] 远端服务启动后，实际调用两模型成功返回（待用户启动远端 + 实测）
- [ ] 可选：`GET {SELFHOSTED_BASE_URL}/models` 核对服务端实际模型 id 与 `model.json` 一致

> 本仓库约定：服务由用户自己重启，我这边不重启前后端；远端推理服务本轮尚未启动，
> 故上述运行时验证项待用户侧完成。

## 七、追加：Qwen3.8 混合推理的思考开关处理（同日补充）

### 背景

远端确认 `qwen3.8-27b-uncensored` 是 **Qwen3.8 混合推理模型**，思考默认开启，且
思考以 `<think>…</think>` **内嵌在正文 content 里**（不是 OpenAI 的 `reasoning_content` 字段）；
关闭方式为请求体加 `"chat_template_kwargs":{"enable_thinking":false}`（统一接口原样透传）。

若不处理：短剧长文本生成会先烧大段思考预算、变慢，且非流式 `content` 会把思考混进
剧本/JSON 正文（流式路径的基类 `createThinkTagSplitter` 已能分流，非流式不能）。

### 改动（仍全部收敛在 `providers/selfhosted/` 内，公共层零改动）

1. `model.json`：仅给 `qwen3.8-27b-uncensored` 变体加 `"thinkingDefault": false`（支持思考、默认关闭）；
   `xverse-ent` **不加**该字段 → 不注入 `chat_template_kwargs`，避免向不识别的后端发送。
2. `selfhosted.adapter.ts`：
   - 新增 `variantThinkingDefaultMap`，`doInitialize` 读 `variant.thinkingDefault`（配置驱动，禁止按模型名推断）。
   - `transformRequest` 注入思考开关（**仅当**变体声明了 `thinkingDefault` 或调用方显式传开关）：
     合并 `parameters.chat_template_kwargs`，`enable_thinking` 取值优先级
     `chat_template_kwargs.enable_thinking`（显式原样透传）> `parameters.enableThinking` >
     `parameters.thinking`（bool 或 `{type}`）> 变体 `thinkingDefault`。
   - 新增 `resolveEnableThinking()` 解析上述优先级。
   - `transformResponse` 新增 `splitEmbeddedThink()` 兜底：把 `<think>…</think>`、
     省略开标签的「思考</think>答案」、以及只有开标签被截断的形态，统一剥离到
     `reasoningContent`，正文只留答案。`content` 无标签时原样返回（XVERSE 零影响）。
3. 流式无需改动：基类 `streamProcess` 的 `createThinkTagSplitter` 已把 content 内嵌的
   `<think>/</think>` 分流为 reasoning 事件。

### 二次核查（追加）

- 类型检查 `tsc --noEmit -p tsconfig.build.json` → **EXIT=0**。
- `model.json` 校验：`qwen3.8-27b-uncensored.thinkingDefault=false`、`xverse-ent.thinkingDefault=undefined`。
- 变体隔离：XVERSE 不注入 `chat_template_kwargs`；仅在调用方显式传思考参数时才会带上，
  且带了也走 `splitEmbeddedThink` 兜底——无思考标签时原样返回。
- 默认关思考只影响 Qwen 变体；其余厂商与公共层零影响。

### 使用方式

- 默认（不传参数）：Qwen 直出正文，无 `<think>` 标签。
- 开启思考：请求 `parameters.enableThinking = true`（或 `thinking: true` / `chat_template_kwargs.enable_thinking: true`）。
- 若后续要把默认改为开：只改 `model.json` 该变体的 `thinkingDefault` 为 `true`，无需动代码。

## 八、追加：qwen 标 reasoning:true 支持深度思考（2026-11-25，实测修正）

### 实测发现（推翻第七节「`<think>` 标签」假设）

远端服务起来后实测 `44001/v1/chat/completions`（vllm-0.27.1）：

1. **思考是英文裸文本**，混在 `content` 开头，**无 `<think>` 标签、无 `reasoning_content` 字段**
   （`message.reasoning` 为 null；流式 `delta` 也只有 `content`，无 `reasoning_content`）。
2. 思考里会**夹杂中文引用**（模型把用户的中文问题原文引用进英文思考），如
   `We need answer riddle... User: "一个农夫有17只羊..." Translation: ...` ——
   中英混杂，导致「首个中文字符」这类分界启发式失效（会把引用误当正文起点）。
3. `chat_template_kwargs.enable_thinking` 有效：`true`=英文思考+答案，`false`=纯答案。

因此第七节按「`<think>` 标签」写的 `splitEmbeddedThink` 分流、基类 `createThinkTagSplitter`
分流，对 qwen 均不生效（无标签），且裸思考无法可靠剥离。

### 修正

1. `model.json`：`qwen3.8-27b-uncensored` 加 `"reasoning": true`（模型级深度思考能力标记）。
   后端 `model-registry` 两条下发路径均透传 `reasoning`，前端据此启用深度思考开关与
   流式深度思考端点（`isReasoningVariant`）。
2. 思考开关仍 `thinkingDefault: false`（默认关闭）：请求注入 `enable_thinking:false` →
   content 直出**纯答案**，保证中文短剧剧本不被英文思考污染。
3. `selfhosted.adapter.ts` 回退为简洁版：仅保留 `thinkingDefault` 注入逻辑与
   `splitEmbeddedThink`（<think> 标签兜底，兼容未来可能带标签的模型），**不做**裸思考剥离
   （不可靠）。

### 结论与权衡

- qwen 被正确识别为「推理模型」（`reasoning:true`），前端深度思考开关可用、流式端点放行；
- 因裸思考无法可靠剥离，思考**默认关闭**（纯答案）。深度思考开关开启时走流式，但输出纯答案
  （无英文思考混入）——这是 qwen 裸思考格式下的安全选择，避免「英文思考污染中文剧本」。
- 若后续服务端升级支持 `reasoning_content` 字段或 `<think>` 标签，只需在
  `transformResponse` / 覆盖 `streamProcess` 里补分流，不动公共层。

### 二次核查（追加）

- 类型检查 `tsc --noEmit -p tsconfig.build.json` → **EXIT=0**。
- `model.json`：`qwen3.8-27b-uncensored.reasoning=true, thinkingDefault=false`；
  `xverse-ent` 两者均 undefined。
- 链路核实：`model-registry.controller` 两条路径（AI SDK / ModelConfigService）均下发
  `reasoning`（第 81/130 行），前端 `toModelConfig` 消费 `m.reasoning` → 深度思考开关可用。
- 公共层零改动（仅 `providers/selfhosted/` 内 model.json + adapter）。

## 九、追加：新增 qwen3.8-27b-f16 变体 + 服务器地址迁移 + 思考默认开（2026-11-25）

### 改动

1. **新增变体** `qwen3.8-27b-f16`（model.json）：Qwen3.8 27B F16 全精度混合推理模型，
   `reasoning: true`、`thinkingDefault: true`，与 `qwen3.8-27b-uncensored` 同规格（32768 输出上限、free、fallback:false）。
2. **服务器地址迁移**：自建推理服务器统一接口换到 `180.127.11.166:21877`（该接口已加载全部 4 个模型：
   `vl` / `qwen3.8-27b-uncensored` / `xverse-ent` / `qwen3.8-27b-f16`）。三个环境 env 已同步：
   `SELFHOSTED_BASE_URL=http://180.127.11.166:21877/v1`（.env / .env.development / .env.stable）。
   **仍是单一服务器地址**，未引入变体级 baseUrl（f16 与其余变体共用 `SELFHOSTED_BASE_URL`）。
3. **思考默认开启**：用户确认「接受英文思考混入正文」，故 `qwen3.8-27b-uncensored` 与
   `qwen3.8-27b-f16` 的 `thinkingDefault` 由 `false` 改为 `true` —— 请求注入
   `chat_template_kwargs.enable_thinking: true`，英文裸思考原样留在 content（不剥离），
   用户接受正文含思考过程。

### 说明

- adapter 无需改动：`doInitialize` 已按变体动态读取 `reasoning`/`thinkingDefault`/`maxOutputTokens`，
  新变体自动生效；思考注入走既有 `resolveEnableThinking`（变体 thinkingDefault=true → 开思考）。
- 裸英文思考不剥离（用户接受），`splitEmbeddedThink` 仅兜底 `<think>` 标签形态（对 qwen 无副作用）。
- 变体 id `qwen3.8-27b-f16` 符合既有命名风格，无 URL/DB 特殊字符问题。

### 二次核查

- `model.json` 3 变体校验：两个 qwen 变体 `reasoning=true, thinkingDefault=true`，xverse 两者 undefined。
- 三环境 `SELFHOSTED_BASE_URL` 一致性：均为 `http://180.127.11.166:21877/v1`。
- 公共层零改动；f16 与旧变体共用同一 env 地址，不引入变体级地址机制。
