# 统一大模型 SDK 架构

## 架构概览

```
┌─────────────────────┐
│     业务调用方       │  Controller / Bull Queue Processor
│  (drama / mtv /     │  ├── AIModelService (脚本/剧集/歌词/解析)
│   music / ad ...)   │  └── AIJobProcessor / ScriptGenerationProcessor
└──────────┬──────────┘
           │ 统一调用
┌──────────▼──────────┐
│     Model SDK       │ ← 统一入参、统一返回、统一异常
│  (ModelSDKService)  │   屏蔽 text/image/video/music 差异
└──────────┬──────────┘
           │ 统一路由
┌──────────▼──────────┐
│    Model Router     │ ← 路由、负载均衡、熔断降级、健康检查
│ (ModelRouterService)│   支持 fallback、重试、超时控制
└──────────┬──────────┘
           │
       ┌───┼───┐
       ▼   ▼   ▼
    ┌──┐ ┌──┐ ┌──┐
    │A │ │B │ │C │ ← 各模型适配器 (只负责参数转换+原始API调用)
    │d │ │d │ │d │
    └──┘ └──┘ └──┘
```

## 核心设计

### 1. 统一请求/响应

**UnifiedModelRequest** - 所有模型调用的统一入口参数
```typescript
{
  modelId: string;           // 目标模型ID
  taskType: 'text' | 'image' | 'video' | 'music';
  operation: string;         // generate, chat, edit, frames_to_video...
  input: UnifiedInput;       // 统一输入(text, imageUrl, videoUrl, firstFrameUrl...)
  parameters?: Record<string, any>; // 厂商特定参数
  options?: {                // 调用选项
    timeout?: number;
    retries?: number;
    fallbackModelIds?: string[];
    routingStrategy?: RoutingStrategy;
    pollingMode?: PollingMode;
  };
}
```

**UnifiedModelResponse** - 所有模型调用的统一返回格式
```typescript
{
  success: boolean;
  data: {
    content?: string;        // 文本内容
    urls?: string[];         // 媒体URL
    taskId?: string;         // 异步任务ID
    status?: TaskStatus;     // 任务状态
    progress?: number;       // 进度
  };
  metadata: {
    modelId: string;
    processingTime: number;
    tokens?: { prompt, completion, total };
    isFallback?: boolean;
    rawResponse?: any;       // 原始模型响应
  };
  error?: { code, message, retryable };
}
```

### 2. 统一异常体系

- `ModelException` - 基类异常
- `ModelNotFoundException` - 模型未找到
- `ModelUnavailableException` - 模型不可用(熔断)
- `ModelTimeoutException` - 请求超时
- `ModelQuotaExceededException` - 配额超限
- `ModelContentFilteredException` - 内容过滤
- `ModelParameterException` - 参数校验失败
- `AsyncTaskFailedException` - 异步任务失败
- `AllFallbacksFailedException` - 所有fallback失败
- `PollingTimeoutException` - 轮询超时

### 3. Model Router 能力

**路由策略**
- `EXACT` - 精确匹配 modelId
- `FALLBACK` - 主模型失败时自动fallback到同类型模型
- `ROUND_ROBIN` - 轮询
- `LEAST_LATENCY` - 最低延迟优先
- `HEALTH_PRIORITY` - 健康度优先

**熔断器**
- 状态: CLOSED → OPEN → HALF_OPEN → CLOSED
- 触发: 连续失败5次或错误率>50%
- 恢复: 30s冷却 → 3次连续成功 → CLOSED

**健康监控**
- 定时轮询各模型 healthCheck()
- 维护健康状态缓存
- 不健康模型自动从路由池剔除

**负载均衡**
- 轮询、最低延迟、健康度优先

### 4. 轮询统一

支持两种模式:
- `SERVER_SIDE` - SDK内部轮询直到完成(Suno、Nano Banana)
- `CLIENT_SIDE` - 提交返回taskId,前端轮询(Video)

统一配置: interval, maxAttempts, timeout, backoff

### 5. 适配器列表

| 适配器 | 默认 modelId | 类型 | 同步/异步 | 轮询模式 | 模型清单 |
|--------|------|------|-----------|----------|----------|
| DeepSeekAdapter | `deepseek` | text | 同步 | - | deepseek-v4-flash, deepseek-v4-pro |
| MoonshotAdapter | `moonshot` | text | 同步 | - | moonshot 系列 |
| MiniMaxAdapter | `minimax` | text | 同步 | - | MiniMax-M2.7, MiniMax-M2.7-highspeed |
| VolcEngineTextAdapter | `volcengine-text` | text | 同步 | - | 豆包对话 |
| VolcEngineImageAdapter | `volcengine-image` | image | 同步 | - | doubao-seedream 系列 |
| VolcEngineVideoAdapter | `volcengine-video` | video | 异步 | CLIENT_SIDE | 即梦视频 |
| AliyunImageAdapter | `aliyun-image` | image | 同步/异步 | - | 万相/千问图片 |
| AliyunVideoAdapter | `aliyun-video` | video | 异步 | CLIENT_SIDE | 万相/HappyHorse 视频 |
| SunoAdapter | `suno` | music | 异步 | SERVER_SIDE | Suno 音乐生成 |
| NanoBananaImageAdapter | `nano-banana` | image | 异步 | SERVER_SIDE | Nano Banana / GPT-Image 系列 |

> 适配器在 `AdapterInitService.onModuleInit()` 中统一注册到 `ModelRouter`。

### 6. 模型配置服务 (ModelConfigService)

旧架构的 `ModelLoaderService` + `AIServiceFactory` 已清理，替换为精简的 `ModelConfigService`：

- **职责**: 纯数据读取，负责解析各厂商 `model.json`，提供变体价格、baseUrl、provider 查询
- **路径**: `shared/providers/model-config.service.ts`
- **方法**: `getEnabledVariants()`、`getVariantBaseUrl()`、`getVariantCreditPrice()`、`findProviderByVariantId()`、`getProviderConfig()`、`getVariantApiDocUrl()` 等
- **依赖**: 零依赖，直接读取 `providers/{vendor}/model.json`

### 7. 模型元数据服务 (ModelMetadataService)

**新增服务**，集中提供模型相关的元数据查询，彻底消除 controller/service 中的厂商硬编码：

- **路径**: `shared/ai/application/model-metadata.service.ts`
- **职责**: 通过 `ModelConfigService` + `ModelRouterService` 提供统一的厂商无关查询接口
- **核心方法**:
  - `getAdapter(modelId)` - 获取适配器实例
  - `getApiDocUrl(modelId)` - 从 adapter 或 model.json 读取 API 文档地址
  - `getApiKeyEnv(modelId)` - 获取 API Key 环境变量名
  - `getBaseUrl(modelId)` - 获取 Base URL
  - `getMaskedApiKey(modelId)` - 获取脱敏后的 API Key
  - `getPromptPaths(modelId, promptType)` - 获取提示词模板查找路径
  - `getDefaultModelId(type)` - 获取指定类型的默认模型ID（第一个 enabled variant）

> **设计原则**: Controller 和 Service 不再通过 `modelId.includes('xxx')` 推断厂商。所有厂商信息统一从 `ModelMetadataService` 获取，删除一个厂商只需删除 `providers/` 下对应文件夹或在 `model.json` 中禁用模型。

### 8. BaseAdapter 基类能力

所有适配器继承 `BaseAdapter`，基类提供通用能力：

```typescript
// 子类必须实现
abstract process(request): Promise<UnifiedModelResponse>
abstract healthCheck(): Promise<HealthStatus>
abstract transformRequest(request): any
abstract transformResponse(rawResponse, metadata): UnifiedModelResponse

// 可选实现（用于 preview 模式）
buildPreviewBody?(mode, params): any       // 构建预览请求体
getApiBaseUrl?(variantId?): string         // 获取 API Base URL
getApiDocUrl?(): string                    // 获取 API 文档 URL
buildPreviewHeaders?(): Record<string, string>  // 构建预览 Headers
getMaskedApiKey?(): string                 // 获取脱敏 API Key
getPromptPaths?(promptType): string[]      // 获取提示词模板查找路径

// 子类可选覆盖
doInitialize(): Promise<void>              // 初始化逻辑（默认读取 model.json）
```

**适配器初始化规范**:

每个适配器的 `doInitialize()` 必须读取 `model.json` 填充元数据：

```typescript
protected async doInitialize(): Promise<void> {
  this.apiKey = this.getApiKey();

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

  if (!this.apiKey) {
    this.config.enabled = false;
  }
}
```

**Volcengine 特有**: `volcengine-text.adapter.ts` 覆盖 `getPromptPaths()`，在默认路径前追加 `providers/volcengine/prompts/` 下的约定路径，支持厂商专属提示词模板。

### 9. Bull 队列处理器

`processors/` 下集中收口所有异步任务,统一 queue 名 `ai-generation`,通过任务 name 路由到具体处理函数。覆盖:

- **脚本/剧集**: parse-script, generate-script, generate-episode, generate-image
- **角色绘制**: generate-avatar, generate-views, generate-portrait, regenerate-view, expand-view
- **视频生成**: generate-video, generate-first-frame, generate-last-frame, generate-video-with-frames, generate-video-with-references, generate-scene-shots
- **音乐**: generate-music
- **MTV 模块**: mtv-generate-first-frame / last-frame / avatar / scenes / portraits / video / video-with-frames / multimodal-video / speech-recognition
- **广告模块**: advertisement-generate-first-frame / last-frame / avatar / scenes / portraits / video / video-with-frames / multimodal-video / speech-recognition

处理器只做编排和持久化,实际模型调用走 `AIModelService` → `ModelSDKService`。

## 文件结构

```
ai/
├── ai.module.ts                          # 模块定义,聚合 application/domain/infrastructure
│
├── application/                          # 应用层:业务编排 + SDK 公开接口
│   ├── ai-model.service.ts               # 业务门面(parseScript/generateScript/...)
│   ├── model-sdk.service.ts              # 统一 SDK 入口(process/submit/query)
│   ├── model-router.service.ts           # 路由网关(策略 + 注册中心)
│   ├── model-metadata.service.ts         # 模型元数据查询(消除厂商硬编码)
│   ├── circuit-breaker.service.ts        # 熔断器
│   ├── health-monitor.service.ts         # 健康监控
│   ├── load-balancer.service.ts          # 负载均衡
│   ├── adapter-init.service.ts           # 启动时注册所有适配器
│   └── dto/
│       └── ai-model.dto.ts               # 业务层 DTO
│
├── domain/                               # 领域层:类型 / 异常 / 适配器基类
│   ├── types/
│   │   ├── unified-request.type.ts       # 统一请求类型
│   │   ├── unified-response.type.ts      # 统一响应类型
│   │   ├── model-adapter.type.ts         # 适配器接口 IModelAdapter + AdapterConfig
│   │   └── task-status.enum.ts           # TaskStatus/HealthStatus/PollingMode/RoutingStrategy
│   ├── exceptions/
│   │   └── model.exception.ts            # 统一异常(10 个具体异常类)
│   └── adapters/
│       └── base.adapter.ts               # 适配器基类(BaseAdapter)
│
├── infrastructure/                       # 基础设施层:跨适配器的通用能力
│   └── polling/
│       ├── polling-manager.service.ts    # 轮询管理(SERVER_SIDE 模式由它驱动)
│       └── polling-strategy.type.ts
│
└── processors/                           # Bull 队列处理器
    ├── ai-job.processor.ts               # 主处理器,覆盖 30+ 任务类型
    └── script-generation.processor.ts    # 脚本生成专用处理器

providers/                                # 厂商适配器 + 模型配置(按厂商聚合)
├── ai-providers.module.ts                # 导出 ModelConfigService + VolcEngineOutpaintService
├── model-config.service.ts               # 读取 model.json,提供变体/价格/baseUrl/apiDocUrl 查询
│
├── aliyun/
│   ├── aliyun-image.adapter.ts
│   ├── aliyun-video.adapter.ts
│   └── model.json
├── deepseek/
│   ├── deepseek.adapter.ts
│   └── model.json
├── minimaxi/
│   ├── minimaxi.adapter.ts
│   └── model.json
├── moonshot/
│   ├── moonshot.adapter.ts
│   └── model.json
├── nano-banana/
│   ├── nano-banana-image.adapter.ts
│   ├── model.json
│   └── res.json                          # 原始厂商模型列表(用于同步)
├── suno/
│   ├── suno.adapter.ts
│   └── model.json
└── volcengine/
    ├── volcengine-text.adapter.ts
    ├── volcengine-image.adapter.ts
    ├── volcengine-video.adapter.ts
    ├── volcengine-outpaint.service.ts    # 独立业务服务(扩图),保留
    └── model.json
```

> **设计原则**: `providers/` 目录下每个厂商文件夹只保留 `adapter + model.json` (+ 独立业务服务如 outpaint)。所有旧 `*Service`、`AIServiceFactory`、`ModelLoaderService` 已清理。

## 使用方式

### 业务层调用示例

```typescript
// 文本生成
const response = await this.modelSDK.process({
  modelId: 'deepseek-v4-flash',
  taskType: 'text',
  operation: 'chat',
  input: { text: '你好' },
  systemPrompt: '你是一个助手',
});

// 图片生成
const response = await this.modelSDK.process({
  modelId: 'doubao-seedream-4-0-250828',
  taskType: 'image',
  operation: 'generate',
  input: { text: '一只可爱的猫' },
});

// 视频生成(异步提交)
const response = await this.modelSDK.submit({
  modelId: 'wan2.7-i2v',
  taskType: 'video',
  operation: 'image_to_video',
  input: { firstFrameUrl: 'https://...', text: '让猫动起来' },
  options: { pollingMode: PollingMode.CLIENT_SIDE },
});
// response.data.taskId

// 查询异步任务
const result = await this.modelSDK.query(taskId, modelId);

// 音乐生成(服务端轮询)
const response = await this.modelSDK.submit({
  modelId: 'suno',
  taskType: 'music',
  operation: 'generate',
  input: { text: '一首轻快的流行歌曲' },
  options: { pollingMode: PollingMode.SERVER_SIDE },
});

// Nano Banana 图片生成(异步+服务端轮询)
const response = await this.modelSDK.submit({
  modelId: 'nano-banana',
  taskType: 'image',
  operation: 'generate',
  input: { text: '科幻城市' },
  parameters: { width: 1024, height: 1024 },
  options: { pollingMode: PollingMode.SERVER_SIDE },
});
```

### 在 Bull Queue 中异步调用

```typescript
// Controller 入队
const job = await this.aiQueue.add('parse-script', {
  modelId: 'deepseek-v4-flash',
  script: '...',
});

// AIJobProcessor 出队
@Process('parse-script')
async handleParseScript(job: Job) {
  const { modelId, script } = job.data;
  return await this.aiModelService.parseScript(modelId, { script });
}
```

### 模型配置读取

```typescript
// 获取所有启用的变体(含 credit_price)
const variants = this.modelConfigService.getEnabledVariants();

// 查询指定变体的积分价格
const price = this.modelConfigService.getVariantCreditPrice('nano-banana-2');

// 查询变体所属厂商
const provider = this.modelConfigService.findProviderByVariantId('gpt-image-2');

// 查询变体 API 文档地址
const apiDocUrl = this.modelConfigService.getVariantApiDocUrl('wan2.7-i2v');

// 获取厂商完整配置
const providerConfig = this.modelConfigService.getProviderConfig('aliyun');
```

### 通过 ModelMetadataService 消除硬编码

```typescript
// 获取 API 文档地址（不再手写 if/else 判断）
const apiDocUrl = this.modelMetadataService.getApiDocUrl(modelId);

// 获取脱敏 API Key
const maskedKey = this.modelMetadataService.getMaskedApiKey(modelId);

// 获取默认模型ID
const defaultImageModel = this.modelMetadataService.getDefaultModelId('image');
const defaultVideoModel = this.modelMetadataService.getDefaultModelId('video');

// 获取提示词模板路径
const promptPaths = this.modelMetadataService.getPromptPaths(modelId, 'script');
```

## 提示词资源

业务层用到的 prompt 模板存放在 `backend/src/assets/prompts/`,按模块/场景分目录:

- `drama/workflow/` - 工作流模式(剧本生成、剧本分解、剧集生成)
- `drama/instant/` - 即时模式(角色形象、镜头生成)
- `mtv/`、`advertisement/`、`music/` 等

加载逻辑见 `AIModelService.loadPromptTemplate()`,**dev 走 `src/assets/`,prod 走 `dist/assets/`**(deploy 脚本会排除源码目录),两条路径都会尝试。

**厂商专属提示词**: Volcengine 等厂商可在 `providers/volcengine/prompts/` 下放置专属提示词模板，适配器通过覆盖 `getPromptPaths()` 方法将其加入查找路径列表。
