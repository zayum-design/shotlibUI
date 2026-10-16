# 对话（Chat）API 完整调用文档

## 接口地址

```
POST https://ark.cn-beijing.volces.com/api/v3/chat/completions
```

---

## 概述

发送包含文本、图片、视频等模态的消息列表，模型将生成对话中的下一条消息。

---

## 快速入门

- [在线调试 - API Explorer](https://api.volcengine.com/api-explorer/?action=ChatCompletions)
- [体验中心](https://console.volcengine.com/ark/region:ark+cn-beijing/experience/chat)
- [模型列表](https://www.volcengine.com/docs/82379/1330310)
- [模型计费](https://www.volcengine.com/docs/82379/1544106)
- [获取 API Key](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)
- [开通模型](https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement)
- [文本生成文档](https://www.volcengine.com/docs/82379/1399009)
- [视觉理解文档](https://www.volcengine.com/docs/82379/1362931)
- [接口文档](https://www.volcengine.com/docs/82379/1494384)

---

## 请求参数

### model `string` ✅ 必填

调用的模型 ID（Model ID）。

**说明**：
- 需要先 [开通模型服务](https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement)
- 多个应用及精细管理场景，推荐使用 Endpoint ID 调用
- 详见 [获取 Endpoint ID](https://www.volcengine.com/docs/82379/1099522)

---

### messages `object[]` ✅ 必填

消息列表，不同模型支持不同类型的消息，如文本、图片、视频等。

#### 系统消息 (System)

模型需遵循的指令，包括扮演的角色、背景信息等。

**属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| role | string | ✅ | 此处应为 `system` |
| content | string / object[] | ✅ | 系统消息的内容 |

**content 类型**：

**纯文本**：
```json
{
  "role": "system",
  "content": "You are a helpful assistant."
}
```

**全能参考内容**（文本 + 图片）：
```json
{
  "role": "system",
  "content": [
    {
      "type": "text",
      "text": "You are a helpful assistant."
    },
    {
      "type": "image_url",
      "image_url": {
        "url": "https://example.com/image.jpg",
        "detail": "high"
      }
    }
  ]
}
```

---

#### 用户消息 (User)

用户角色发送的消息。不同模型支持的字段类型不同。

**属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| role | string | ✅ | 此处应为 `user` |
| content | string / object[] | ✅ | 用户信息内容 |

**content 类型**：

**纯文本**：
```json
{
  "role": "user",
  "content": "Hello, how are you?"
}
```

**全能参考内容**：

**文本部分**：
```json
{
  "type": "text",
  "text": "What's in this image?"
}
```

**图片部分**：
```json
{
  "type": "image_url",
  "image_url": {
    "url": "https://example.com/image.jpg 或 data:image/png;base64,<base64_data>",
    "detail": "high"
  }
}
```

**图片参数说明**：

| 参数 | 类型 | 说明 |
|------|------|------|
| url | string | 支持图片链接或 Base64 编码 |
| detail | string | 图片理解精细度：`low`、`high`、`xhigh` |
| image_pixel_limit | object | 输入图片的像素范围（可选） |

**image_pixel_limit 参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| min_pixels | integer | 最小像素限制。doubao-seed-1.8 前：[3136, max_pixels)；doubao-seed-1.8/2.0：[1764, max_pixels) |
| max_pixels | integer | 最大像素限制。doubao-seed-1.8 前：(min_pixels, 4014080]；doubao-seed-1.8/2.0：(min_pixels, 9031680] |

> 图片像素范围需在 [196, 36,000,000]，否则会报错。生效优先级高于 `detail` 字段。

**视频部分**：
```json
{
  "type": "video_url",
  "video_url": {
    "url": "https://example.com/video.mp4 或 data:video/mp4;base64,<base64_data>",
    "fps": 1
  }
}
```

**视频参数说明**：

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| url | string | - | 视频链接或 Base64 编码 |
| fps | float | 1 | 抽帧频率，取值范围：[0.2, 5]。值越高对画面变化越敏感，值越低对画面变化越迟钝但 token 花费少 |

> 不支持理解视频中的音频内容。

---

#### 模型消息 (Assistant)

历史对话中，模型角色返回的消息。用于保持对话一致性，多用于多轮对话及续写模式。

**属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| role | string | ✅ | 此处应为 `assistant` |
| content | string / array | - | 模型消息的内容 |
| reasoning_content | string | - | 思维链内容（仅 doubao-seed-1.8、deepseek-v3.2、doubao-seed-2.0 支持） |
| tool_calls | object[] | - | 工具调用部分 |

> `content` 与 `tool_calls` 至少填写其一。

**tool_calls 属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| id | string | ✅ | 工具调用 ID，由模型生成 |
| type | string | ✅ | 消息类型，当前仅支持 `function` |
| function.name | string | ✅ | 函数名称 |
| function.arguments | string | ✅ | 函数入参，JSON 格式 |

> 模型并不总是生成有效的 JSON，可能会虚构未定义的参数。调用函数前需验证参数有效性。

---

#### 工具消息 (Tool)

历史对话中，调用工具返回的消息。用于工具调用场景。

**属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| role | string | ✅ | 此处应为 `tool` |
| content | string / array | ✅ | 工具返回的消息 |
| tool_call_id | string | ✅ | 模型生成的工具调用请求 ID，用于关联 |

```json
{
  "role": "tool",
  "tool_call_id": "call_abc123",
  "content": "{"result": "success"}"
}
```

---

### thinking `object`

默认值：`{"type":"enabled"}`

控制模型是否开启深度思考模式。

**属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| type | string | ✅ | `enabled` / `disabled` / `auto` |

**type 取值**：
- `enabled`：开启思考模式，模型强制先思考再回答
- `disabled`：关闭思考模式，模型直接回答
- `auto`：自动思考模式，模型根据问题自主判断

> 不同模型是否支持以及默认取值不同，详见 [文档](https://www.volcengine.com/docs/82379/1449737)

---

### stream `boolean`

默认值：`false`

响应内容是否流式返回。

**可选值**：
- `false`：模型生成完所有内容后一次性返回结果
- `true`：按 SSE 协议逐块返回模型生成内容，以 `data: [DONE]` 消息结束

> 当 `stream` 为 `true` 时，可设置 `stream_options` 字段获取 token 用量统计信息。

---

### stream_options `object`

默认值：`null`

流式响应的选项。当 `stream` 为 `true` 时可设置。

**属性**：

| 属性 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| include_usage | boolean | false | 在输出结束前是否输出本次请求的 token 用量信息 |
| chunk_include_usage | boolean | false | 每个 chunk 中是否输出到该时刻的累计 token 用量信息 |

---

### max_tokens `integer`

默认值：`4096`

模型回答最大长度（单位 token）。

**说明**：
- 模型回答不包含思维链内容
- 输出 token 总长度还受模型的上下文长度限制
- 各个模型的取值范围不同，详见 [模型列表](https://www.volcengine.com/docs/82379/1330310)

---

### max_completion_tokens `integer`

控制模型输出的最大长度（包括模型回答和思维链内容，单位 token）。

**取值范围**：[1, 65,536]

**说明**：
- 配置该参数后，`max_tokens` 默认值失效
- 模型按需输出内容（回答和思维链），直到达到该值
- 不可与 `max_tokens` 字段同时设置
- 详见 [文档](https://www.volcengine.com/docs/82379/1449737)

---

### service_tier `string`

默认值：`auto`

控制使用的在线推理模式。

**可选值**：

| 值 | 说明 |
|----|------|
| fast | 优先使用在线推理（低延迟）模式。有低延迟限流配额则使用，否则降级到常规模式 |
| auto | 优先使用在线推理（TPM保障包）模式。有保障包额度则使用，否则降级到常规模式 |
| default | 只使用在线推理（常规）模式，即使有保障包或低延迟配额 |

---

### stop `string / string[]`

默认值：`null`

模型遇到 stop 字段所指定的字符串时将停止继续生成。最多支持 4 个字符串。

> 深度思考能力模型不支持该字段

```json
{
  "stop": ["你好", "天气"]
}
```

---

### reasoning_effort `string`

默认值：`medium`

限制思考的工作量。减少思考深度可提升速度，思考花费的 token 更少。

**取值范围**：`minimal` / `low` / `medium` / `high`

- `minimal`：关闭思考，直接回答
- `low`：轻量思考，侧重快速响应
- `medium`：均衡模式，兼顾速度与深度
- `high`：深度分析，处理复杂问题

> 支持该字段的模型及与 `thinking.type` 的关系见 [文档](https://www.volcengine.com/docs/82379/1449737)

---

### response_format `object`

默认值：`{"type": "text"}`

指定模型回答格式（beta阶段）。

#### 文本格式

模型默认回复文本格式内容。

```json
{
  "response_format": {
    "type": "text"
  }
}
```

#### JSON Object 格式

模型回复内容以JSON对象结构来组织。

```json
{
  "response_format": {
    "type": "json_object"
  }
}
```

> 支持模型请参见 [文档](https://www.volcengine.com/docs/82379/1568221)

#### JSON Schema 格式

模型回复内容遵循 schema 字段定义的JSON结构。

```json
{
  "response_format": {
    "type": "json_schema",
    "json_schema": {
      "name": "custom_response",
      "description": "Custom response format",
      "schema": {
        "type": "object",
        "properties": {
          "name": {"type": "string"},
          "age": {"type": "integer"}
        },
        "required": ["name"]
      },
      "strict": true
    }
  }
}
```

**json_schema 属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| name | string | ✅ | 自定义 JSON 结构的名称 |
| description | string | - | 回复用途描述 |
| schema | object | ✅ | JSON Schema 对象形式的格式定义 |
| strict | boolean | - | 是否严格遵循 schema（默认 false） |

> 支持模型请参见 [文档](https://www.volcengine.com/docs/82379/1568221)

---

### frequency_penalty `float`

默认值：`0`

取值范围：[-2.0, 2.0]

频率惩罚系数。正值会根据新 token 在文本中的出现频率对其进行惩罚，降低模型逐字重复的可能性。

> `doubao-seed-1.8`、`doubao-seed-2.0` 系列模型不支持该字段

---

### presence_penalty `float`

默认值：`0`

取值范围：[-2.0, 2.0]

存在惩罚系数。正值会根据新 token 是否出现在文本中对其进行惩罚，增加模型谈论新主题的可能性。

> `doubao-seed-1.8`、`doubao-seed-2.0` 系列模型不支持该字段

---

### temperature `float`

默认值：`1`

取值范围：[0, 2]

采样温度。控制生成文本时对每个候选词的概率分布进行平滑的程度。

- `0`：模型仅考虑对数概率最大的 token
- 较高的值（如 0.8）：输出更加随机
- 较低的值（如 0.2）：输出更加集中确定

> 建议仅调整 `temperature` 或 `top_p` 其中之一
> 
> `doubao-seed-2-0-pro-260215` 和 `doubao-seed-2-0-lite-260215` 的 temperature 固定为 1，手动指定值被忽略

---

### top_p `float`

默认值：`0.7`

取值范围：[0, 1]

核采样概率阈值。模型会考虑概率质量在 top_p 内的 token 结果。

- `0`：仅考虑对数概率最大的 token
- `0.1`：只考虑概率质量最高的前 10% 的 token
- 取值越大生成随机性越高，取值越低生成确定性越高

> 建议仅调整 `temperature` 或 `top_p` 其中之一
>
> 某些模型的 top_p 值固定，详见 [文档](https://www.volcengine.com/docs/82379/1330310)

---

### logprobs `boolean`

默认值：`false`

是否返回输出 tokens 的对数概率。

- `false`：不返回对数概率信息
- `true`：返回消息内容中每个输出 token 的对数概率

> 带深度思考能力模型不支持该字段

---

### top_logprobs `integer`

默认值：`0`

取值范围：[0, 20]

指定每个输出 token 位置最有可能返回的 token 数量。仅当 `logprobs` 为 `true` 时可设置。

> 带深度思考能力模型不支持该字段

---

### logit_bias `map`

默认值：`null`

调整指定 token 在模型输出内容中出现的概率。

**格式**：`{"<Token_ID>": -100}`

**说明**：
- 键为词表中的 token ID（使用 tokenization 接口获取）
- 值为偏差值，取值范围：[-100, 100]
- `-1`：减少选择的可能性
- `1`：增加选择的可能性
- `-100`：完全禁止选择该 token
- `100`：仅可选择该 token

> 带深度思考能力模型不支持该字段

---

### tools `object[]`

默认值：`null`

待调用工具的列表，模型返回信息中可包含。

**属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| type | string | ✅ | 工具类型，应为 `function` |
| function | object | ✅ | 工具信息 |

**function 属性**：

| 属性 | 类型 | 必填 | 说明 |
|------|------|------|------|
| name | string | ✅ | 函数名称 |
| description | string | - | 函数描述，大模型用于判断是否调用 |
| parameters | object | - | 函数参数，JSON Schema 格式描述 |

**parameters 格式示例**：

```json
{
  "type": "object",
  "properties": {
    "location": {
      "type": "string",
      "description": "城市名称"
    },
    "unit": {
      "type": "string",
      "enum": ["celsius", "fahrenheit"],
      "description": "温度单位"
    }
  },
  "required": ["location"]
}
```

> 详见 [JSON Schema 文档](https://json-schema.org/understanding-json-schema)

**完整示例**：

```json
{
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "获取指定地点的天气信息",
        "parameters": {
          "type": "object",
          "properties": {
            "location": {
              "type": "string",
              "description": "城市名称"
            },
            "unit": {
              "type": "string",
              "enum": ["celsius", "fahrenheit"]
            }
          },
          "required": ["location"]
        }
      }
    }
  ]
}
```

> 支持该字段的模型请参见 [文档](https://www.volcengine.com/docs/82379/1330310)

---

### parallel_tool_calls `boolean`

默认值：`true`

本次请求，模型返回是否允许包含多个待调用的工具。

- `true`：允许返回多个待调用的工具
- `false`：允许返回的待调用工具 ≤ 1

---

### tool_choice `string / object`

本次请求，模型返回信息中是否有待调用的工具。

> 仅 `doubao-seed-1.6` 及之后系列模型支持

**字符串值**：

| 值 | 说明 |
|----|------|
| none | 模型返回信息中不可含有待调用的工具 |
| required | 模型返回信息中必须含待调用的工具 |
| auto | 模型自行判断返回信息是否有待调用的工具（默认） |

**对象值**（指定特定工具）：

```json
{
  "tool_choice": {
    "type": "function",
    "function": {
      "name": "get_weather"
    }
  }
}
```

---

## 响应参数

### 非流式调用返回

#### 响应结构

```json
{
  "id": "chatcmpl-xxx",
  "model": "doubao-seed-2-0-260128",
  "service_tier": "default",
  "created": 1234567890,
  "object": "chat.completion",
  "choices": [
    {
      "index": 0,
      "finish_reason": "stop",
      "message": {
        "role": "assistant",
        "content": "Hello! How can I help you?",
        "reasoning_content": null,
        "tool_calls": null
      },
      "logprobs": null,
      "moderation_hit_type": null
    }
  ],
  "usage": {
    "total_tokens": 150,
    "prompt_tokens": 50,
    "completion_tokens": 100,
    "prompt_tokens_details": {
      "cached_tokens": 0
    },
    "completion_tokens_details": {
      "reasoning_tokens": 0
    }
  }
}
```

#### 参数说明

| 参数 | 类型 | 说明 |
|------|------|------|
| id | string | 本次请求的唯一标识 |
| model | string | 本次请求实际使用的模型名称和版本 |
| service_tier | string | `scale`：使用TPM保障包；`default`：未使用保障包 |
| created | integer | 请求创建时间的 Unix 时间戳（秒） |
| object | string | 固定为 `chat.completion` |

**choices 属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| index | integer | 当前元素在 choices 列表的索引 |
| finish_reason | string | 模型停止生成的原因 |
| message | object | 模型输出的内容 |
| logprobs | object | 对数概率信息 |
| moderation_hit_type | string | 敏感信息分类标签 |

**finish_reason 取值**：

| 值 | 说明 |
|----|------|
| stop | 模型输出自然结束或命中 stop 字段 |
| length | 模型输出因达到限制而被截断（max_tokens、max_completion_tokens 或 context_window） |
| content_filter | 模型输出被内容审核拦截 |
| tool_calls | 模型调用了工具 |

**message 属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| role | string | 固定为 `assistant` |
| content | string | 模型生成的消息内容 |
| reasoning_content | string | 模型思维链内容（仅深度推理模型支持） |
| tool_calls | object[] | 模型生成的工具调用 |

**logprobs 属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| content | object[] | 每个 token 的对数概率信息 |

**content 元素**：

| 属性 | 类型 | 说明 |
|------|------|------|
| token | string | 当前 token |
| bytes | integer[] | 当前 token 的 UTF-8 值 |
| logprob | float | 当前 token 的对数概率 |
| top_logprobs | object[] | 最有可能的标记列表 |

**usage 属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| total_tokens | integer | 消耗的总 token 数量（输入 + 输出） |
| prompt_tokens | integer | 输入内容的 token 数量 |
| completion_tokens | integer | 模型输出内容的 token 数量 |
| prompt_tokens_details | object | 输入 token 的细节信息 |
| completion_tokens_details | object | 输出 token 的细节信息 |

**completion_tokens_details.reasoning_tokens**：思维链内容花费的 token 数

---

### 流式调用返回

#### 响应结构

每次流式响应返回一个 chunk，格式如下：

```json
{
  "id": "chatcmpl-xxx",
  "model": "doubao-seed-2-0-260128",
  "service_tier": "default",
  "created": 1234567890,
  "object": "chat.completion.chunk",
  "choices": [
    {
      "index": 0,
      "finish_reason": null,
      "delta": {
        "role": "assistant",
        "content": "Hello",
        "reasoning_content": null,
        "tool_calls": null
      },
      "logprobs": null,
      "moderation_hit_type": null
    }
  ],
  "usage": null
}
```

最后一条消息为：
```json
{"data": "[DONE]"}
```

#### 参数说明

| 参数 | 类型 | 说明 |
|------|------|------|
| object | string | 固定为 `chat.completion.chunk` |
| choices[].delta | object | 模型输出的增量内容 |
| usage | object | token 用量（默认为 null，需设置 stream_options.include_usage） |

**delta 属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| role | string | 固定为 `assistant` |
| content | string | 增量文本内容 |
| reasoning_content | string | 增量思维链内容 |
| tool_calls | object[] | 增量工具调用 |

> 流式调用时，默认不统计 token 用量信息（usage 为 null）。设置 `stream_options.include_usage` 为 `true` 时才返回。

---

## 工具调用示例

### 请求示例

```json
{
  "model": "doubao-seed-2-0-260128",
  "messages": [
    {
      "role": "user",
      "content": "北京今天的天气怎样？"
    }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "获取指定地点的天气信息",
        "parameters": {
          "type": "object",
          "properties": {
            "location": {
              "type": "string",
              "description": "城市名称"
            }
          },
          "required": ["location"]
        }
      }
    }
  ]
}
```

### 响应示例（模型调用工具）

```json
{
  "id": "chatcmpl-xxx",
  "model": "doubao-seed-2-0-260128",
  "choices": [
    {
      "index": 0,
      "finish_reason": "tool_calls",
      "message": {
        "role": "assistant",
        "content": null,
        "tool_calls": [
          {
            "id": "call_abc123",
            "type": "function",
            "function": {
              "name": "get_weather",
              "arguments": "{\"location\": \"北京\"}"
            }
          }
        ]
      }
    }
  ],
  "usage": {
    "total_tokens": 100,
    "prompt_tokens": 80,
    "completion_tokens": 20
  }
}
```

### 继续对话（传入工具结果）

```json
{
  "model": "doubao-seed-2-0-260128",
  "messages": [
    {
      "role": "user",
      "content": "北京今天的天气怎样？"
    },
    {
      "role": "assistant",
      "tool_calls": [
        {
          "id": "call_abc123",
          "type": "function",
          "function": {
            "name": "get_weather",
            "arguments": "{\"location\": \"北京\"}"
          }
        }
      ]
    },
    {
      "role": "tool",
      "tool_call_id": "call_abc123",
      "content": "{\"temperature\": \"25°C\", \"condition\": \"晴天\", \"humidity\": \"60%\"}"
    }
  ]
}
```

---

## 重要说明

### 图片处理

- 支持多种格式：jpeg、png、webp 等
- 支持 URL 链接或 Base64 编码
- `detail` 参数控制理解精细度（low/high/xhigh）
- 可通过 `image_pixel_limit` 自定义像素范围

### 视频处理

- 支持 mp4、mov 等格式
- 支持 URL 链接或 Base64 编码
- `fps` 参数控制抽帧频率
- 不支持理解视频中的音频内容

### 深度思考

- 不同模型对思考模式的支持不同
- `thinking.type` 控制是否启用
- `reasoning_effort` 控制思考深度
- 详见 [深度思考文档](https://www.volcengine.com/docs/82379/1449737)

### 工具调用

- 模型生成的参数可能不符合预期，需在调用前验证
- 多工具调用需确保工具 ID 匹配以避免混淆
- `parallel_tool_calls` 控制是否允许并行调用

### 流式响应

- 设置 `stream` 为 `true` 启用流式输出
- 若需 token 用量统计，设置 `stream_options.include_usage` 为 `true`
- 流式响应以 `data: [DONE]` 消息结束

---

## 相关文档

- [文本生成 API](https://www.volcengine.com/docs/82379/1399009)
- [视觉理解模型](https://www.volcengine.com/docs/82379/1362931)
- [视频理解说明](https://www.volcengine.com/docs/82379/1895586)
- [深度思考能力](https://www.volcengine.com/docs/82379/1449737)
- [JSON 格式返回](https://www.volcengine.com/docs/82379/1568221)
- [错误码文档](https://www.volcengine.com/docs/82379/1299023)
- [模型列表](https://www.volcengine.com/docs/82379/1330310)