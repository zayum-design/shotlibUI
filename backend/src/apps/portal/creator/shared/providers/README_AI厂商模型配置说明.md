# AI 厂商模型配置说明

## 厂商列表

| 厂商 ID | 中文名称 | 说明 |
|---------|---------|------|
| `deepseek` | 深度求索 | 文本对话模型 |
| `volcengine` | 即梦 | 火山引擎，支持文本/图片/视频生成 |
| `moonshot` | 月之暗面 | 文本对话模型 |
| `minimax` | MiniMax | 文本对话模型，支持多语言编程、Agent 工作流 |
| `aliyun` | 阿里云 | 图片/视频生成模型（万相、千问、Z-Image、HappyHorse） |
| `suno` | Suno AI | 音乐生成模型 |
| `nano-banana` | Nano Banana | 图片生成模型 |
| `omlx` | oMLX 本地推理 | 本机 oMLX 推理服务（Anthropic Messages 兼容协议），文本模型 |
| `selfhosted` | 自建文本模型 | 自建 OpenAI 兼容推理服务器（Qwen3.8-27B-Uncensored / XVERSE-Ent），服务地址与 Token 走 env |

## model.json 结构

每个厂商目录下有一个 `model.json`，定义该厂商的模型变体（variants）和全局配置：

```json
{
  "id": "厂商ID",
  "name": "厂商中文名称",
  "description": "厂商描述",
  "variants": [
    {
      "id": "模型变体ID（全局唯一）",
      "name": "模型显示名称",
      "type": "text | image | video | music",
      "baseUrl": "API 地址",
      "apiDocUrl": "API 文档地址（可选）",
      "enabled": true,
      "priceType": "per_1k_tokens | per_image | per_second | per_track",
      "price": 单价（分）,
      "credit_price": 积分单价,
      "concurrency": 并发数,
      "rpm": 每分钟请求数
    }
  ],
  "config": {
    "apiKeyEnv": "环境变量名"
  }
}
```

## 关键字段说明

| 字段 | 级别 | 说明 |
|------|------|------|
| `id` | 厂商/变体 | 全局唯一标识 |
| `type` | 变体 | `text`(文本)、`image`(图片)、`video`(视频)、`music`(音乐) |
| `enabled` | 变体 | 是否启用，`false` 则前端不展示 |
| `baseUrl` | 变体 | API 请求地址 |
| `apiDocUrl` | 变体/厂商 | API 文档地址，用于前端 preview 模式展示 |
| `priceType` | 变体 | 计费类型：`per_1k_tokens`(文本按千 token)、`per_image`(图片按张)、`per_second`(视频按秒)、`per_track`(音乐按首) |
| `price` | 变体 | 单价（单位：分），计费单位由 `priceType` 决定 |
| `credit_price` | 变体 | 积分单价，计费单位由 `priceType` 决定 |
| `concurrency` | 变体 | 该模型最大并发数 |
| `rpm` | 变体 | 该模型每分钟最大请求数 |
| `async` | 变体 | 是否异步任务（需轮询结果） |
| `supports` | 变体 | 能力标记，如是否支持图生图、文生视频等 |
| `fallback` | 变体 | 是否参与「主模型失败后的静默兜底」（默认 `true`）。`false` = 不会被 ModelRouter 自动改派，仍可被前端显式选择。典型场景：本地推理模型速度特性与云端差异极大，静默改派会让用户遭遇无感知的长时间挂起 |
| `requestTimeoutMs` | 变体 | 该变体单次请求的**最小时长预算**（毫秒），缺省=不设下限。后端适配器按 `max(调用方超时, 本值)` 取实际超时下限；前端同步消费同一字段（+5 分钟余量）放大该模型的请求超时。典型场景：本机 oMLX 推理约 50 token/s，生成整集剧本需十分钟级，沿用 10/40 分钟默认超时会提前掐断 |
| `duration` | 变体 | 视频/音乐时长范围 `{ min, max, default }` |
| `maxOutputTokens` | 变体 | **自设**的单次输出上限（毫秒/token），非厂商限制。口径=**思考+正文合计**（推理模型的 reasoning_content 计入该预算）。⚠️ 若它小于 `业务 maxTokens + config.reasoningTokenBuffer`，附加的推理预算会被静默吃掉（思考吃满预算→正文 0 字，2026-11-14 稳定版事故：minimaxi 32768 封顶使 24000 推理缓冲从未生效，厂商实测上限为 524288）|
| `reasoningEffort` | 变体 | 推理模型的思考深度档位（MiniMax：low/medium/high/xhigh/max）。⚠️ **省略=上游默认 max**（minimaxi 的 `supports.effort_default` 即 max）→ 未约束的推理链会耗尽输出预算导致正文为空/JSON 截断。凡是 reasoning 变体都应显式配置 |
| `config.apiKeyEnv` | 厂商 | API Key 对应的环境变量名 |
| `config.baseUrlEnv` | 厂商 | 服务基址对应的环境变量名。适配器从该 env 读取 baseUrl（优先于硬编码/变体 baseUrl），未配置则该变体禁用。适合自建/内网服务，避免把地址写进 model.json |
| `config.apiPath` | 厂商 | OpenAI 兼容端点路径（如 `/chat/completions`）；当 `baseUrlEnv` 的基址已含 `/v1` 时只拼该路径 |
| `thinkingDefault` | 变体 | 是否支持思考开关及默认是否开启（仅对内嵌 `<think>…</think>` 的混合推理模型，如自建 Qwen3.8）。声明后适配器注入 `chat_template_kwargs.enable_thinking`；调用方可用 `parameters.enableThinking` / `parameters.thinking` / `parameters.chat_template_kwargs.enable_thinking` 覆盖。**未声明的变体不注入该参数**（避免向不识别的后端发送） |

## 适配器初始化规范

每个适配器的 `doInitialize()` 必须按以下规范读取 `model.json`：

1. 读取 `model.json` 解析变体列表
2. 将 `config.apiKeyEnv` 填充到 `this.config.apiKeyEnv`
3. 将第一个 enabled 变体的 `apiDocUrl` 填充到 `this.config.apiDocUrl`
4. 若 API Key 未配置，调用 `this.disableIfNoEnvApiKey()`（基类方法，SaaS 模式下不因 env 缺 Key 禁用）

> ⚠️ 2026-11-26 SaaS 模式改造后：**禁止在 doInitialize/构造函数把 API Key 缓存进
> `this.apiKey` 字段**——适配器是单例，缓存字段会让并发请求互相覆盖 Key（会员 A 的
> Key 被会员 B 覆盖后 A 用错凭据）。基类已提供 `protected get apiKey()` getter（每次
> 现取、SaaS 模式感知），子类直接用 `this.apiKey` / `this.getApiKey()` 即可；任何对
> `this.apiKey` 的赋值会因「getter 无 setter」在编译期报错。

示例（volcengine-image.adapter.ts，SaaS 改造后）：

```typescript
protected async doInitialize(): Promise<void> {
  const configPath = path.resolve(__dirname, 'model.json');
  if (fs.existsSync(configPath)) {
    const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const variants = modelConfig.variants?.filter(
      (v: any) => v.enabled !== false && v.type === 'image',
    ) || [];
    this.config.variants = variants;
    this.config.apiKeyEnv = modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
    const firstVariant = this.config.variants?.[0];
    this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
  }

  if (this.disableIfNoEnvApiKey()) {
    this.logger.warn(`[${this.config.modelId}] API密钥未配置`);
  }
}
```

## BaseAdapter 基类方法

所有适配器继承 `BaseAdapter`，基类提供以下通用方法：

| 方法 | 说明 | 是否必须覆盖 |
|------|------|------------|
| `process(request)` | 同步处理请求 | 必须 |
| `healthCheck()` | 健康检查 | 必须 |
| `transformRequest(request)` | 统一请求 → 厂商请求 | 必须 |
| `transformResponse(rawResponse, metadata)` | 厂商响应 → 统一响应 | 必须 |
| `submit(request)` | 提交异步任务 | 异步模型必须 |
| `query(taskId, modelId?)` | 查询异步任务状态 | 异步模型必须 |
| `buildPreviewBody(mode, params)` | 构建 preview 请求体 | 可选 |
| `getApiBaseUrl(variantId?)` | 获取 API Base URL | 可选 |
| `getApiDocUrl()` | 获取 API 文档 URL | 可选（默认返回 `this.config.apiDocUrl`） |
| `buildPreviewHeaders()` | 构建 preview Headers | 可选 |
| `getMaskedApiKey()` | 获取脱敏 API Key | 可选（默认从 `config.apiKeyEnv` 读取） |
| `getPromptPaths(promptType)` | 获取提示词模板路径 | 可选（默认返回全局 `src/assets/prompts/` 路径） |

**厂商专属提示词**: 如 Volcengine 需要覆盖 `getPromptPaths()`，在默认路径前追加 `providers/volcengine/prompts/` 下的约定路径。

## 并发控制

每个模型变体独立配置 `concurrency` 和 `rpm`：

- **concurrency**：同一模型同时进行的任务数上限，超限任务进入排队（pending）
- **rpm**：每分钟允许的 API 请求数，用于频率控制

前端任务队列 (`taskQueueStore`) 通过 `modelVariant` 字段追踪每个任务使用的模型，调用 `canSubmitForVariant(variantId, maxConcurrency)` 决定是否允许提交。

## 错误处理

每个厂商目录下应包含一个 `error-parser.ts`，实现统一的错误解析接口：

```typescript
import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import { ErrorCategory, ParsedModelError } from '@/shared/ai/domain/errors/model-error-parser.interface';

export class MyProviderErrorParser extends BaseErrorParser {
  protected readonly providerName = 'MyProvider';

  parseBusinessError(rawData: any): ParsedModelError | null {
    // 解析 HTTP 200 但 body 中包含业务错误的场景
    if (!rawData || !rawData.error) return null;
    // ...
  }
}
```

适配器中使用统一入口处理错误：

```typescript
// HTTP 非 2xx 错误
if (!response.ok) {
  await this.handleHttpError(response);
}

// HTTP 200 但 body 中包含业务错误
this.handleBusinessError(rawData);
```

错误分类（`ErrorCategory`）：
- `HTTP_ERROR` — HTTP 层错误（4xx/5xx）
- `API_ERROR` — API 业务错误
- `CONTENT_POLICY` — 内容策略违规（如敏感词、内容安全）
- `QUOTA_EXCEEDED` — 配额超限
- `TIMEOUT` — 超时
- `NETWORK` — 网络错误
- `UNKNOWN` — 未知

## 添加新厂商

1. 在 `providers/` 下创建新目录，目录名即厂商 ID
2. 创建 `model.json`，按上述结构填写（必须包含 `config.apiKeyEnv` 和变体的 `apiDocUrl`）
3. 创建对应的适配器（adapter），继承 `BaseAdapter`
4. 创建 `error-parser.ts`，实现错误解析
5. 确保 adapter 的 `doInitialize()` 读取 `model.json` 填充 `apiKeyEnv` 和 `apiDocUrl`
6. 确保 env 中配置了 `apiKeyEnv` 对应的环境变量
7. **无需修改任何 controller/service 代码** — 所有厂商信息通过 `ModelMetadataService` 自动获取

## 现有变体一览

### DeepSeek（深度求索）
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `deepseek-v4-flash` | DeepSeek V4 Flash | text |
| `deepseek-v4-pro` | DeepSeek V4 Pro | text |

### oMLX（本地推理）
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `Qwen3.5-122B-A10B-4bit` | Qwen3.5-122B-A10B-4bit（本地） | text |
| `Qwen3.8-27B-Uncensored-MLX-8bit` | Qwen3.8-27B-Uncensored-MLX-8bit（本地） | text |
| `Qwen3-Coder-Next-MLX-4bit` | Qwen3-Coder-Next-MLX-4bit（本地·代码模型） | text |
| `DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-OptiQ-4bit` | DeepSeek-V4-Pro-Qwen3.5-9B（本地） | text |

### 自建文本模型（selfhosted）
| 变体 ID | 名称 | 类型 | reasoning |
|---------|------|------|-----------|
| `qwen3.8-27b-uncensored` | [自建] Qwen3.8 27B Uncensored | text | ✅ 深度思考 |
| `qwen3.8-27b-f16` | [自建] Qwen3.8 27B F16 | text | ✅ 深度思考 |
| `xverse-ent` | [自建] XVERSE Ent | text | — |

> 服务基址与 Token 全部通过 env 配置：`SELFHOSTED_BASE_URL`（含 `/v1` 的 OpenAI 兼容基址）+ `SELFHOSTED_API_KEY`（Bearer Token）。代码与 model.json 不硬编码。
>
> `qwen3.8-27b-uncensored` / `qwen3.8-27b-f16` 为混合推理模型（`reasoning:true`，前端深度思考开关可用），
> 思考是**英文裸文本**（无 `<think>` 标签、无 `reasoning_content`，混在 content 开头）。经确认
> **接受英文思考混入正文**，故 `thinkingDefault:true` 默认**开启**思考（注入
> `chat_template_kwargs.enable_thinking:true`，不剥离裸思考）。需关闭时传 `parameters.enableThinking=false`。

### MiniMax
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `MiniMax-M2.7` | MiniMax M2.7 | text |
| `MiniMax-M2.7-highspeed` | MiniMax M2.7 极速版 | text |

### 火山引擎（即梦）
| 变体 ID | 名称 | 类型 | 状态 |
|---------|------|------|------|
| `doubao-seed-evolving` | 豆包 Seed Evolving | text | 在售 |
| `doubao-seed-2-1-pro-260628` | 豆包对话 2.1 pro | text | 在售 |
| `doubao-seedream-5-0-pro-260628` | 即梦-5.0-pro | image | 在售（默认图片模型） |
| `doubao-seedream-5-5-261028` | 即梦-5.5（官方最新旗舰） | image | 在售 |
| `doubao-seedream-5-0-flash-260915` | 即梦-5.0-flash | image | 在售（5.0-lite 官方平替，0.12 元/张） |
| `doubao-seedream-5-0-260128` | 即梦-5.0 | image | **已下线**（2026-11，厂商下线快照） |
| `doubao-seedream-5-0-lite-260128` | 即梦-5.0-lite | image | **已下线**（2026-11，厂商下线快照） |
| `doubao-seedance-2-5-260628` | 即梦-Seedance 2.5 | video | 在售 |
| `doubao-seedance-2-0-260128` | 即梦-Seedance 2.0 | video | 在售 |
| `doubao-seedance-2-0-fast-260128` | 即梦-Seedance 2.0 fast | video | 在售 |
| `doubao-seedance-2-0-mini-260615` | 即梦-Seedance 2.0 mini | video | 在售 |

> 图片模型像素值合法区间（厂商实测）：面积 ∈ [921600, 4624220]（pro/flash）、
> [921600, 8294400]（5.5）；快照版本可能被厂商定期下线，下线后接口返回
> `InvalidEndpoint.ClosedEndpoint`，应在 model.json 停用并切换新快照。

### Moonshot（月之暗面）
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `moonshot-v1` | Moonshot V1 | text |
| `moonshot-v2` | Moonshot V2 | text |

### 阿里云
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `wan2.7-image-pro` | 万相-文生图 2.7 Pro | image |
| `wan2.7-image` | 万相-文生图 2.7 | image |
| `wan2.6-image` | 万相-文生图 2.6 | image |
| `wan2.6-t2i` | 万相-文生图 V2 | image |
| `wan2.5-t2i-preview` | 万相-文生图 2.5 预览版 | image |
| `qwen-image-2.0-pro-2026-04-22` | 千问-文生图 2.0 Pro | image |
| `qwen-image-2.0` | 千问-文生图 2.0 | image |
| `qwen-image-plus` | 千问-文生图 Plus | image |
| `qwen-image-max` | 千问-文生图 Max | image |
| `z-image-turbo` | Z-Image Turbo | image |
| `wan2.7-i2v-2026-04-25` | 万相-图生视频 2.7 | video |
| `wan2.7-r2v` | 万相-参考生视频 2.7 | video |
| `wan2.7-t2v-2026-04-25` | 万相-文生视频 2.7 | video |
| `wan2.6-t2v` | 万相-文生视频 2.6 | video |
| `wan2.6-r2v-flash` | 万相-参考生视频 2.6 flash | video |
| `happyhorse-1.0-i2v` | HappyHorse-首帧图生视频 | video |
| `happyhorse-1.0-r2v` | HappyHorse-参考图生视频 | video |

### Suno AI
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `V5_5` | V5.5 | music |
| `V5` | V5 | music |
| `V4_5PLUS` | V4.5+ | music |
| `V4_5ALL` | V4.5-all | music |
| `V4_5` | V4.5 | music |
| `V4` | V4 | music |

### Nano Banana
| 变体 ID | 名称 | 类型 |
|---------|------|------|
| `nano-banana` | Nano Banana | image |
| `gpt-image-2` | GPT Image 2 | image |
| `nanobanan-2` | Nano Banan 2 | image |
| `gpt-image-2-2k` | GPT Image 2 2K | image |
| `nanobanan-2-2k` | Nano Banan 2 2K | image |
| `nanobanan-2-4k` | Nano Banan 2 4K | image |
| `gpt-image-2-4k` | GPT Image 2 4K | image |
