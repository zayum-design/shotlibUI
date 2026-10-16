> ## Documentation Index
> Fetch the complete documentation index at: https://platform.kimi.com/docs/llms.txt
> Use this file to discover all available pages before exploring further.

# 模型列表

> 模型定价信息参见 [产品定价](pricing/chat) 页面。

<Note>
  Kimi K3 发布后，`kimi-k2.5` 和 `moonshot-v1` 系列模型已停止向新注册用户开放（全平台正式下线时间为 8 月 31 日），请尽快切换至新模型。
</Note>

## 多模态模型

| 模型名称                       | 描述                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `kimi-k3`                  | Kimi 迄今能力最强的模型，拥有 2.8 万亿参数，原生支持视觉理解，并拥有 100 万 token 上下文窗口，面向软件工程、知识工作和深度推理等前沿智能场景而设计。 |
| `kimi-k2.7-code`           | Kimi 的 Coding 模型，在长上下文中更可靠地遵循指令，能以更高的成功率完成编程任务，上下文 256k                               |
| `kimi-k2.7-code-highspeed` | Kimi K2.7 Code 的高速版模型，输出速度约 180 Tokens/s，短上下文场景可达 260 Token/s，带来更极致的编程体验。             |
| `kimi-k2.6`                | 支持视觉与文本输入、思考与非思考模式、对话与 Agent 任务，上下文 256k                                              |
| `kimi-k2.5`                | 在 Agent、代码、视觉理解及一系列通用智能任务上取得开源 SoTA 表现，同时支持视觉与文本输入、思考与非思考模式、对话与 Agent 任务。上下文 256k     |

## 生成模型 Moonshot V1

| 模型名称                              | 描述                                 |
| --------------------------------- | ---------------------------------- |
| `moonshot-v1-8k`                  | 适用于生成短文本，上下文长度 8k                  |
| `moonshot-v1-32k`                 | 适用于生成长文本，上下文长度 32k                 |
| `moonshot-v1-128k`                | 适用于生成超长文本，上下文长度 128k               |
| `moonshot-v1-8k-vision-preview`   | Vision 视觉模型，理解图片内容并输出文本，上下文长度 8k   |
| `moonshot-v1-32k-vision-preview`  | Vision 视觉模型，理解图片内容并输出文本，上下文长度 32k  |
| `moonshot-v1-128k-vision-preview` | Vision 视觉模型，理解图片内容并输出文本，上下文长度 128k |

> 注：以上 Moonshot V1 模型的区别仅在于最大上下文长度(包括输入和输出)，效果上并无差异。

## 已下线模型

> `kimi-k2` 系列模型已于 **2026 年 5 月 25 日下线**，不再维护和支持。请使用最新模型 [kimi-k3](/docs/guide/kimi-k3-quickstart) ，以获得持续支持和更强推理能力。

| 模型名称                     | 描述  |
| ------------------------ | --- |
| `kimi-k2-0905-preview`   | 已下线 |
| `kimi-k2-0711-preview`   | 已下线 |
| `kimi-k2-turbo-preview`  | 已下线 |
| `kimi-k2-thinking`       | 已下线 |
| `kimi-k2-thinking-turbo` | 已下线 |

> `kimi-latest` 已于 **2026 年 1 月 28 日下线**，将不再维护和支持。请直接使用 Kimi 最新模型 [kimi-k3](/docs/guide/kimi-k3-quickstart) ，以获得持续支持和更强推理能力。

> `kimi-thinking-preview` 已于 **2025 年 11 月 11 日下线**，不再维护和支持。建议直接升级至最新模型 [kimi-k3](/docs/guide/kimi-k3-quickstart) ，以获得思考能力。

如需更多支持，请 [联系销售](https://platform.kimi.com/contact-sales)
