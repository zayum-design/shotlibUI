# oMLX 接入 DeepSeek-V4-Pro-Qwen3.5-9B 本地融合模型

> 日期：2026-11-23
> 分支：main（未推送）

## 一、需求定位

oMLX 本地推理服务上新部署了一个「deepseek qwen」融合模型，需要接入 shotlib 文本模型链路，
让前端能够选择并调用它。

## 二、方案

复用现有 `OmlxAdapter`（Anthropic Messages 兼容协议，`OMLX_BASE_URL` + `OMLX_API_KEY`），
**只改 `omlx/model.json` 的 variants**，零公共层改动。

OmlxAdapter 在 `doInitialize()` 时动态读取 `model.json` 的 `variants`（过滤 `enabled !== false`），
并据 `variant.reasoning` / `variant.maxOutputTokens` / `variant.requestTimeoutMs` 建映射，
所以新增变体不需要改任何适配器代码。

## 三、模型 id 的确定（只读探测，非猜测）

通过只读探测本机 oMLX 服务拿到准确模型 id，避免凭空猜模型名导致请求 404：

```
GET http://127.0.0.1:8000/health
  -> {"status":"healthy","default_model":"Qwen3-Coder-Next-MLX-4bit",
      "engine_pool":{"model_count":4,"loaded_count":2}}

GET http://127.0.0.1:8000/v1/models  (带 OMLX_API_KEY)
  -> data 列表共 4 个模型：
     - DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-OptiQ-4bit  (max_model_len=262144)
     - Qwen3-Coder-Next-MLX-4bit
     - Qwen3.5-122B-A10B-4bit
     - Qwen3.8-27B-Uncensored-MLX-8bit
```

`model.json` 里此前只声明了后 3 个，缺第一个 `DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-OptiQ-4bit`
——即本次要接入的「deepseek qwen」模型（9B、OptiQ 4bit 量化、UNCENSORED heretic 微调、上下文 26 万）。

## 四、逐文件改动

### 1. `backend/src/apps/portal/creator/shared/providers/omlx/model.json`

在 `variants` 数组末尾新增一项：

```json
{
  "id": "DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-OptiQ-4bit",
  "name": "[ShotLib] DeepSeek-V4-Pro-Qwen3.5-9B（本地）",
  "type": "text",
  "baseUrl": "http://127.0.0.1:8000",
  "apiDocUrl": "http://127.0.0.1:8000/docs",
  "description": "本机 oMLX 运行的 DeepSeek-V4-Pro × Qwen3.5 9B 融合模型（UNCENSORED heretic 微调、OptiQ 4bit 量化），支持深度思考（thinking 增量），上下文 26 万，输出上限 32768 token。本地推理无 API 费用。",
  "enabled": true,
  "reasoning": true,
  "maxOutputTokens": 32768,
  "priceType": "free",
  "fallback": false,
  "requestTimeoutMs": 3600000,
  "rpm": 60
}
```

各字段口径与既有本地变体（`Qwen3.5-122B-A10B-4bit` 等）保持一致：
- `type: text`、`baseUrl` 走 oMLX 服务地址、`priceType: free`（本地推理不计费）
- `fallback: false`：本地模型不参与云端失败后的静默兜底（沿用既有 oMLX 变体约定）
- `requestTimeoutMs: 3600000`：单次请求最小时长预算，避免慢速本地推理被调用方短超时掐断
- `maxOutputTokens: 32768`：输出上限，与其余 oMLX 变体一致
- `reasoning: true`：该模型是 DeepSeek-V4-Pro 融合模型，按推理模型接入

### 2. `backend/src/apps/portal/creator/shared/providers/README_AI厂商模型配置说明.md`

「现有变体一览」章节补 oMLX 子章节（原 README 漏列 oMLX），补齐 4 个变体清单。

## 五、二次核查

1. **厂商隔离**：改动全部落在 `providers/omlx/` 目录内 + README 文档，公共层
   （controller / dto / service / adapter 路由 / 前端 API 层 / 提交请求结构）零改动。
2. **无需改 OmlxAdapter**：adapter 已动态读 model.json 变体，新变体自动进入
   `variantBaseUrlMap` / `reasoningModelSet` / `variantMaxOutputTokensMap` / `variantRequestTimeoutMap`。
3. **nest-cli assets**：`nest-cli.json` 已声明 `apps/portal/creator/shared/providers/**/model.json`
   为 asset，改动后 rebuild 即复制进 dist，无需额外配置。
4. **前端零改动**：前端从后端拉取模型清单，无硬编码 oMLX 模型名；超时预算走
   `requestTimeoutMs` 通用字段（`modelTimeout.ts` / `workflowStore.model.ts` 已通用支持）。
5. **variant id 合法性**：含大写/连字符/点号，与既有变体 id（如 `Qwen3.5-122B-A10B-4bit`、
   `Qwen3-Coder-Next-MLX-4bit`）同风格，无 URL/DB 特殊字符问题。
6. **reasoning 的兜底说明**：reasoning 字段只影响 OmlxAdapter 里
   `chat_template_kwargs.enable_thinking` 的布尔值；若实测该 9B 模型的 chat 模板不响应思考开关
   （输出无 thinking 块），把该字段改为 `false` 即可，其余零影响。

## 六、验证

- [x] model.json 修改后 JSON 合法（`node -e 'JSON.parse(...)'` 校验通过）
- [x] oMLX 服务 `/v1/models` 已确认该模型存在（`DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-OptiQ-4bit`）
- [ ] 后端重启后，ModelConfigService 读到新变体、前端模型选择器出现该模型（待用户重启 + 实测）

> 本仓库约定：服务由用户自己重启。本次仅改 model.json 静态配置，需重启后端后再生效。
