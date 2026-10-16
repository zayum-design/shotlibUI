# 图片生成 API 完整调用文档

## 接口地址

```
POST https://ark.cn-beijing.volces.com/api/v3/images/generations
```

---

## 概述

本文介绍图片生成模型如 Seedream 5.0 lite 的调用 API，包括输入输出参数、取值范围、注意事项等信息。

### 不同模型支持的图片生成能力简介

#### doubao-seedream-5.0-lite、doubao-seedream-4.5/4.0

**生成组图**（配置 `sequential_image_generation` 为`auto`）
- **多图生组图**：根据输入的多张参考图片（2-14张）+ 文本提示词，生成一组内容关联的图片（输入的参考图数量+最终生成的图片数量≤15张）
- **单图生组图**：根据输入的单张参考图片 + 文本提示词，生成一组内容关联的图片（最多生成14张图片）
- **文生组图**：根据输入的文本提示词，生成一组内容关联的图片（最多生成15张图片）

**生成单图**（配置 `sequential_image_generation` 为`disabled`）
- **多图生图**：根据输入的多张参考图片（2-14张）+ 文本提示词，生成单张图片
- **单图生图**：根据输入的单张参考图片 + 文本提示词，生成单张图片
- **文生图**：根据输入的文本提示词，生成单张图片

#### doubao-seedream-3.0-t2i

- **文生图**：根据输入的文本提示词，生成单张图片

---

## 鉴权说明

本接口仅支持 API Key 鉴权，请在 [获取 API Key](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) 页面获取长效 API Key。

---

## 快速入门

- [体验中心](https://console.volcengine.com/ark/region:ark+cn-beijing/experience/vision?type=GenImage)
- [模型列表](https://www.volcengine.com/docs/82379/1330310)
- [模型计费](https://www.volcengine.com/docs/82379/1544106)
- [API Key](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)
- [调用教程](https://www.volcengine.com/docs/82379/1548482)
- [接口文档](https://www.volcengine.com/docs/82379/1666945)
- [常见问题](https://www.volcengine.com/docs/82379/1359411)
- [开通模型](https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement)

---

## 请求参数

### 请求体

#### model `string` ✅ 必填

本次请求使用模型的 Model ID 或推理接入点（Endpoint ID）。

---

#### prompt `string` ✅ 必填

用于生成图像的提示词，支持中英文。

**建议**：不超过300个汉字或600个英文单词。字数过多信息容易分散，模型可能因此忽略细节，只关注重点，造成图片缺失部分元素。

参考资料：
- [Seedream 4.0 提示词指南](https://www.volcengine.com/docs/82379/1829186)
- [Seedream 3.0 提示词指南](https://www.volcengine.com/docs/82379/1795150)

---

#### image `string/array`

> doubao-seedream-3.0-t2i 不支持该参数

输入的图片信息，支持 URL 或 Base64 编码。其中，doubao-seedream-5.0-lite/4.5/4.0 支持单图或多图输入。

**URL 格式**：请确保图片URL可被访问。

**Base64 格式**：`data:image/<图片格式>;base64,<Base64编码>`

注意：`<图片格式>` 需小写，如 `data:image/png;base64,<base64_image>`

**单张图片要求**：

| 要求项 | doubao-seedream-5.0-lite/4.5/4.0 | doubao-seedream-3.0-t2i |
|--------|----------------------------------|------------------------|
| 图片格式 | jpeg、png、webp、bmp、tiff、gif | jpeg、png |
| 宽高比范围 | [1/16, 16] | [1/3, 3] |
| 宽高长度 | > 14 px | > 14 px |
| 文件大小 | ≤ 10MB | ≤ 10MB |
| 总像素 | ≤ 6000×6000=36000000 px | - |

**多图支持**：doubao-seedream-5.0-lite/4.5/4.0 最多支持传入 14 张参考图。

---

#### size `string`

指定生成图像的尺寸信息。支持两种方式配置，不可混用。

##### doubao-seedream-5.0-lite

**方式 1：指定分辨率**
- 可选值：`2K`、`3K`
- 在 prompt 中用自然语言描述图片宽高比、形状或用途，由模型判断生成大小

**方式 2：指定宽高像素值**
- 默认值：`2048x2048`
- 总像素取值范围：[3686400, 10404496]
- 宽高比取值范围：[1/16, 16]

**推荐的宽高像素值**：

| 分辨率 | 宽高比 | 宽高像素值 |
|--------|--------|----------|
| 2K | 1:1 | 2048×2048 |
| 2K | 4:3 | 2304×1728 |
| 2K | 3:4 | 1728×2304 |
| 2K | 16:9 | 2848×1600 |
| 2K | 9:16 | 1600×2848 |
| 2K | 3:2 | 2496×1664 |
| 2K | 2:3 | 1664×2496 |
| 2K | 21:9 | 3136×1344 |
| 3K | 1:1 | 3072×3072 |
| 3K | 4:3 | 3456×2592 |
| 3K | 3:4 | 2592×3456 |
| 3K | 16:9 | 4096×2304 |
| 3K | 9:16 | 2304×4096 |
| 3K | 2:3 | 2496×3744 |
| 3K | 3:2 | 3744×2496 |
| 3K | 21:9 | 4704×2016 |

##### doubao-seedream-4.5

**方式 1：指定分辨率**
- 可选值：`2K`、`4K`
- 在 prompt 中用自然语言描述图片宽高比、形状或用途，由模型判断生成大小

**方式 2：指定宽高像素值**
- 默认值：`2048x2048`
- 总像素取值范围：[3686400, 16777216]
- 宽高比取值范围：[1/16, 16]

**推荐的宽高像素值**：

| 分辨率 | 宽高比 | 宽高像素值 |
|--------|--------|----------|
| 2K | 1:1 | 2048×2048 |
| 2K | 4:3 | 2304×1728 |
| 2K | 3:4 | 1728×2304 |
| 2K | 16:9 | 2848×1600 |
| 2K | 9:16 | 1600×2848 |
| 2K | 3:2 | 2496×1664 |
| 2K | 2:3 | 1664×2496 |
| 2K | 21:9 | 3136×1344 |
| 4K | 1:1 | 4096×4096 |
| 4K | 3:4 | 3520×4704 |
| 4K | 4:3 | 4704×3520 |
| 4K | 16:9 | 5504×3040 |
| 4K | 9:16 | 3040×5504 |
| 4K | 2:3 | 3328×4992 |
| 4K | 3:2 | 4992×3328 |
| 4K | 21:9 | 6240×2656 |

##### doubao-seedream-4.0

**方式 1：指定分辨率**
- 可选值：`1K`、`2K`、`4K`
- 在 prompt 中用自然语言描述图片宽高比、形状或用途，由模型判断生成大小

**方式 2：指定宽高像素值**
- 默认值：`2048x2048`
- 总像素取值范围：[921600, 16777216]
- 宽高比取值范围：[1/16, 16]

**推荐的宽高像素值**：

| 分辨率 | 宽高比 | 宽高像素值 |
|--------|--------|----------|
| 1K | 1:1 | 1024×1024 |
| 1K | 4:3 | 1152×864 |
| 1K | 3:4 | 864×1152 |
| 1K | 16:9 | 1280×720 |
| 1K | 9:16 | 720×1280 |
| 1K | 3:2 | 1248×832 |
| 1K | 2:3 | 832×1248 |
| 1K | 21:9 | 1512×648 |
| 2K | 1:1 | 2048×2048 |
| 2K | 4:3 | 2304×1728 |
| 2K | 3:4 | 1728×2304 |
| 2K | 16:9 | 2848×1600 |
| 2K | 9:16 | 1600×2848 |
| 2K | 3:2 | 2496×1664 |
| 2K | 2:3 | 1664×2496 |
| 2K | 21:9 | 3136×1344 |
| 4K | 1:1 | 4096×4096 |
| 4K | 3:4 | 3520×4704 |
| 4K | 4:3 | 4704×3520 |
| 4K | 16:9 | 5504×3040 |
| 4K | 9:16 | 3040×5504 |
| 4K | 2:3 | 3328×4992 |
| 4K | 3:2 | 4992×3328 |
| 4K | 21:9 | 6240×2656 |

##### doubao-seedream-3.0-t2i

指定生成图像的宽高像素值。

- 默认值：`1024x1024`
- 单张图片像素取值范围：[512×512, 2048×2048]

**推荐的宽高像素值**：

| 宽高比 | 宽高像素值 |
|--------|----------|
| 1:1 | 1024×1024 |
| 4:3 | 864×1152 |
| 3:4 | 1152×864 |
| 16:9 | 1280×720 |
| 9:16 | 720×1280 |
| 3:2 | 832×1248 |
| 2:3 | 1248×832 |
| 21:9 | 1512×648 |

---

#### seed `integer`

默认值：`-1`

> 仅 doubao-seedream-3.0-t2i 支持该参数

随机数种子，用于控制模型生成内容的随机性。

**取值范围**：[-1, 2147483647]

**注意**：
- 相同的请求下，模型收到不同的seed值（不指定seed值、令seed取值为-1，或手动变更seed值），将生成不同的结果
- 相同的请求下，模型收到相同的seed值，会生成类似的结果，但不保证完全一致

---

#### sequential_image_generation `string`

默认值：`disabled`

> 仅 doubao-seedream-5.0-lite/4.5/4.0 支持该参数

控制是否开启组图功能。组图是指基于输入内容生成的一组内容关联的图片。

**可选值**：
- `auto`：自动判断模式，模型会根据用户提供的提示词自主判断是否返回组图及组图包含的图片数量
- `disabled`：关闭组图功能，模型只会生成一张图

---

#### sequential_image_generation_options `object`

> 仅当 `sequential_image_generation` 为 `auto` 时生效

组图功能的配置选项。

**属性**：

##### max_images `integer`

默认值：`15`

指定本次请求最多可生成的图片数量。

**取值范围**：[1, 15]

**注意**：实际生成的图片数量受到 `max_images` 和输入参考图数量的影响。输入的参考图数量 + 最终生成的图片数量 ≤ 15张。

---

#### tools `array of object`

> 仅 doubao-seedream-5.0-lite 支持该参数

配置模型要调用的工具。

**属性**：

##### type `string`

指定使用的工具类型。

**可选值**：
- `web_search`：联网搜索功能

**说明**：
- 开启联网搜索后，模型会根据用户的提示词自主判断是否搜索互联网内容（如商品、天气等），提升生成图片的时效性，但也会增加一定的时延
- 实际搜索次数可通过字段 `usage.tool_usage.web_search` 查询，如果为 0 表示未搜索

---

#### stream `boolean`

默认值：`false`

> 仅 doubao-seedream-5.0-lite/4.5/4.0 支持该参数

控制是否开启流式输出模式。

**可选值**：
- `false`：非流式输出模式，等待所有图片全部生成结束后再一次性返回所有信息
- `true`：流式输出模式，即时返回每张图片输出的结果，在生成单图和组图场景下均生效

---

#### guidance_scale `float`

模型输出结果与prompt的一致程度，又称为文本权重。值越大，模型自由度越小，与用户输入的提示词相关性越强。

**取值范围**：[1, 10]

> doubao-seedream-3.0-t2i 默认值：2.5
> doubao-seedream-5.0-lite/4.5/4.0 不支持

---

#### output_format `string`

默认值：`jpeg`

> 仅 doubao-seedream-5.0-lite 支持该参数

指定生成图像的文件格式。

**可选值**：
- `png`
- `jpeg`

**说明**：doubao-seedream-4.5/4.0、doubao-seedream-3.0-t2i 模型生成图像的文件格式默认为 jpeg，不支持自定义设置。

---

#### response_format `string`

默认值：`url`

指定生成图像的返回格式。

**可选值**：
- `url`：返回图片下载链接。**链接在图片生成后24小时内有效，请及时下载图片。**
- `b64_json`：以 Base64 编码字符串的 JSON 格式返回图像数据

---

#### watermark `boolean`

默认值：`true`

是否在生成的图片中添加水印。

**可选值**：
- `false`：不添加水印
- `true`：在图片右下角添加"AI生成"字样的水印标识

---

#### optimize_prompt_options `object`

> 仅 doubao-seedream-5.0-lite/4.5/4.0 支持该参数

提示词优化功能的配置。

**属性**：

##### mode `string`

默认值：`standard`

设置提示词优化功能使用的模式。

**可选值**：
- `standard`：标准模式，生成内容的质量更高，耗时较长
- `fast`：快速模式，生成内容的耗时更短，质量一般（doubao-seedream-5.0-lite/4.5 当前不支持）

---

## 响应参数

### 非流式响应参数

#### model `string`

本次请求使用的模型 ID，格式为 `<模型名称>-<版本>`。

---

#### created `integer`

本次请求创建时间的 Unix 时间戳（秒）。

---

#### data `array`

输出图像的信息。

**说明**：doubao-seedream-5.0-lite/4.5/4.0 模型生成组图场景下，组图生成过程中某张图生成失败时：
- 若失败原因为审核不通过：仍会继续请求下一个图片生成任务
- 若失败原因为内部服务异常（500）：不会继续请求下一个图片生成任务

**可能类型**：

##### 生成成功的图片信息 `object`

**属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| url | string | 图片的 url 信息，当 `response_format` 指定为 `url` 时返回。**该链接将在生成后 24 小时内失效** |
| b64_json | string | 图片的 base64 信息，当 `response_format` 指定为 `b64_json` 时返回 |
| size | string | 图像的宽高像素值，格式为 `<宽像素>x<高像素>`，如 `2048×2048`（仅 doubao-seedream-5.0-lite/4.5/4.0 支持） |

##### 错误信息 `object`

某张图片生成失败时返回。

**属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| error.code | string | 错误码，参见错误码文档 |
| error.message | string | 错误提示信息 |

---

#### tools `array of object`

本次请求配置的模型调用工具。

**属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| type | string | 配置的调用工具类型，如 `web_search` |

---

#### usage `object`

本次请求的用量信息。

**属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| generated_images | integer | 模型成功生成的图片张数，不包含生成失败的图片。仅对成功生成图片按张数进行计费 |
| output_tokens | integer | 模型生成的图片花费的 token 数量。计算逻辑为：`sum(图片长*图片宽)/256`，然后取整 |
| total_tokens | integer | 本次请求消耗的总 token 数量。当前不计算输入 token，故与 `output_tokens` 值一致 |
| tool_usage | object | 使用工具的用量信息 |
| tool_usage.web_search | integer | 调用联网搜索工具次数，仅开启联网搜索时返回 |

---

#### error `object`

本次请求如发生错误，对应的错误信息。

**属性**：

| 属性 | 类型 | 说明 |
|------|------|------|
| code | string | 错误码，参见错误码文档 |
| message | string | 错误提示信息 |

---

### 流式响应参数

> 当前仅 doubao-seedream-5.0-lite/4.5/4.0 支持流式响应

Doubao-seedream-5.0-lite/4.5/4.0 支持流式输出模式。当您调用图片生成API 并将 `stream` 设置为 `true` 时，服务器会通过 Server-Sent Events（SSE）实时向客户端推送事件。

#### image_generation.partial_succeeded

当任意图片生成成功时返回该事件。

**参数说明**：

| 参数 | 类型 | 说明 |
|------|------|------|
| type | string | 此处应为 `image_generation.partial_succeeded` |
| model | string | 本次请求使用的模型 ID，格式为 `<模型名称>-<版本>` |
| created | integer | 本次请求创建时间的 Unix 时间戳（秒） |
| image_index | integer | 本次生图请求中，本次事件对应图片在请求中的序号（从 0 开始累加） |
| url | string | 本次事件对应图片的下载 URL。当请求中配置 `response_format` 为 `url` 时返回 |
| b64_json | string | 本次事件对应图片的 Base64 编码。当请求中配置 `response_format` 为 `b64_json` 时返回 |
| size | string | 图像的宽高像素值，格式为 `<宽像素>×<高像素>`，如 `2048×2048` |

**返回示例**：

```json
{
  "type": "image_generation.partial_succeeded",
  "model": "doubao-seedream-5-0-260128",
  "created": 1589478378,
  "image_index": 0,
  "url": "https://...",
  "size": "2048×2048"
}
```

---

#### image_generation.partial_failed

当任意图片生成失败时返回该事件。

**说明**：
- 若失败原因为审核不通过：仍会继续请求下一个图片生成任务
- 若失败原因为内部服务异常（500）：不会继续请求下一个图片生成任务

**参数说明**：

| 参数 | 类型 | 说明 |
|------|------|------|
| type | string | 此处应为 `image_generation.partial_failed` |
| model | string | 本次请求使用的模型 ID，格式为 `<模型名称>-<版本>` |
| created | integer | 本次请求创建时间的 Unix 时间戳（秒） |
| image_index | integer | 本次生图请求中，本次事件对应图片在请求中的序号（从 0 开始累加） |
| error.code | string | 错误码，参见错误码文档 |
| error.message | string | 错误提示信息 |

**返回示例**：

```json
{
  "type": "image_generation.partial_failed",
  "model": "doubao-seedream-5-0-260128",
  "created": 1589478378,
  "image_index": 2,
  "error": {
    "code": "OutputImageSensitiveContentDetected",
    "message": "The request failed because the output image may contain sensitive information."
  }
}
```

---

#### image_generation.completed

请求的所有图片（无论成功或失败）均处理完毕后返回，是该流式返回的最后一个响应事件。

**参数说明**：

| 参数 | 类型 | 说明 |
|------|------|------|
| type | string | 此处应为 `image_generation.completed` |
| model | string | 本次请求使用的模型 ID，格式为 `<模型名称>-<版本>` |
| created | integer | 本次请求创建时间的 Unix 时间戳（秒） |
| tools | array of object | 本次请求配置的模型调用工具 |
| tools.type | string | 配置的调用工具类型，如 `web_search` |
| usage | object | 本次请求的用量信息 |
| usage.generated_images | integer | 模型成功生成的图片张数 |
| usage.output_tokens | integer | 模型生成的图片花费的 token 数量 |
| usage.total_tokens | integer | 本次请求消耗的总 token 数量 |
| usage.tool_usage | object | 使用工具的用量信息 |
| usage.tool_usage.web_search | integer | 调用联网搜索工具次数 |

**返回示例**：

```json
{
  "type": "image_generation.completed",
  "model": "doubao-seedream-5-0-260128",
  "created": 1589478378,
  "tools": [
    {
      "type": "web_search"
    }
  ],
  "usage": {
    "generated_images": 2,
    "output_tokens": 1000,
    "total_tokens": 1000,
    "tool_usage": {
      "web_search": 1
    }
  }
}
```

---

#### error

本次请求如发生错误，对应的错误信息。

**参数说明**：

| 参数 | 类型 | 说明 |
|------|------|------|
| error.code | string | 错误码，参见错误码文档 |
| error.message | string | 错误提示信息 |

**返回示例**：

```json
{
  "error": {
    "code": "BadRequest",
    "message": "The request failed because it is missing one or multiple required parameters. Request ID: {id}"
  }
}
```

---

## 重要说明

### 图片URL有效期

- 返回的图片URL在生成后 **24 小时内有效**，请及时下载图片
- 推荐配置火山引擎 TOS 提供的数据订阅功能，将推理产物自动转存到自己的 TOS 桶中，便于长期备份或二次加工
- 详见 [TOS 数据订阅](https://www.volcengine.com/docs/6349/2280949)

### 参数组合校验

采用像素值方式指定尺寸时，需同时满足总像素取值范围和宽高比取值范围：
- 总像素是对单张图宽度和高度的像素乘积限制，而不是对宽度或高度的单独值进行限制
- **有效示例**：`3750x1250` → 总像素=4687500，宽高比=3（均符合要求）
- **无效示例**：`1500x1500` → 总像素=2250000，未达最低要求

### 组图功能说明

- 启用组图时，输入的参考图数量 + 最终生成的图片数量 ≤ 15 张
- 单图和多图配置下，最多生成 14 张或 15 张图片（取决于是否有参考图）

---

## 相关文档

- [错误码文档](https://www.volcengine.com/docs/82379/1299023)
- [Seedream 5.0 lite 提示词优化指南](https://www.volcengine.com/docs/82379/1829186)
- [Seedream 4.0 提示词指南](https://www.volcengine.com/docs/82379/1829186)
- [Seedream 3.0 提示词指南](https://www.volcengine.com/docs/82379/1795150)