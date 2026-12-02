# Sand AI 视频生成 API 参考（Ark 兼容协议）

> 来源：https://platform.sand.ai/docs/ark-generations/ 等官方文档，接入日期 2026-11-28。
> 本适配器经 **Volcengine Ark 兼容协议** 接入（Native v2 无 first_frame/last_frame 角色）。

## 认证

```
Authorization: Bearer <SAND_API_KEY>
```

Key 在 Open Platform Console（/app/keys/）创建，存于服务端 `SAND_API_KEY`；
SaaS 模式下会员经「设定」面板自备（member-env 白名单）。

## 接口（本适配器使用）

### 1. 创建生成任务

`POST https://api.sand.ai/compatible/ark/api/v3/contents/generations/tasks`

| 字段 | 类型 | 规则 |
|------|------|------|
| `model` | string | 必填，如 `magi-2` |
| `content` | array | 必填，1~21 项；纯文本需一条非空白 text；有媒体时 text 可选；text ≤15000 字符 |
| `duration` | integer | 必填，4~30 秒 |
| `ratio` | string | 必填，`21:9` / `16:9` / `4:3` / `1:1` / `3:4` / `9:16` |
| `resolution` | string | 仅 `1080p`（缺省即 1080p） |
| `seed` | integer | 0~4294967295；缺省或 -1 随机 |
| `generate_audio` | boolean | 默认 true |
| `enhance_prompt` | boolean | 可选，提示词增强开关 |

**content[] 类型与角色**（`role` 是每项上的字符串字段）：

| type | 字段 | role 取值 | 限额 |
|------|------|-----------|------|
| `text` | `text` | 省略 | ≤1 项 |
| `image_url` | `image_url.url` | `reference_image` / `first_frame` / `last_frame` | 通用参考图≤10；帧角色每种≤1 |
| `video_url` | `video_url.url` | `reference_video`（必填 role） | ≤5，各 2~30s，合计≤30s |
| `audio_url` | `audio_url.url` | `reference_audio`（必填 role） | ≤5，合计≤30s |

约束：
- **帧请求（first_frame/last_frame）不得混入通用参考素材**（图/视频/音频）；
  仅首帧、或首帧+尾帧两种组合，role 标识帧、与数组顺序无关。
- **仅一张图且无其他媒体**时，role 缺省视为 first_frame。
- 媒体 URL：`asset://<ID>`（本组织上传的素材）、公网 HTTPS 直链（无需鉴权）；
  图片/音频还接受 `data:<MIME>;base64,<data>`。
- 禁传 `watermark`（任何值都 400）；禁传 `frames`/`return_last_frame` 等 Ark 未支持参数。

响应 `200`：`{"id": "987654321"}`。创建**不幂等**——超时/丢响应后不要盲目重发（可能重复计费）。

### 2. 轮询任务

`GET /compatible/ark/api/v3/contents/generations/tasks/{id}`

| status | 动作 |
|--------|------|
| `queued` / `running` | 继续轮询 |
| `succeeded` | 从 `content.video_url` 下载（**短命地址，1 小时过期**，须转存本站 OSS） |
| `failed` / `cancelled` / `expired` | 停止轮询，看 `error.code` / `error.message` |

成功响应还可能带 `duration` / `framespersecond` / `seed` / `resolution` / `ratio` / `generate_audio`。

建议每 10 秒轮询单个任务；多任务按组织读配额（20 次/60s）错峰。

### 3. 上传素材

`POST https://api.sand.ai/v1/assets` · `multipart/form-data` · 字段名 `file`

响应 `200`：`{"id": 123456789}`（**JSON number int64，JS 直接 parse 会丢精度**，
须无损提取十进制数字串，引用格式 `asset://<id>`）。

| 素材 | 格式 | 单文件 | 单任务 |
|------|------|--------|--------|
| 图片 | JPEG/PNG/WebP/BMP/TIFF/GIF/HEIC/HEIF | <30MB | ≤10 |
| 视频 | MP4/MOV (H.264/H.265) | ≤200MB，2~30s | ≤5，合计≤30s |
| 音频 | WAV/MP3 | ≤15MB，2~30s | ≤5，合计≤30s |

图片要求：边长 16~10000px，总像素 ≤16M，长短边比 ≤100。
上传限流 20 次/60s；整体 multipart ≤200MB；重复上传产生不同素材（各自保存 id）。

上传错误（HTTP 400，字符串 code，前导零必须保留）：
`00003` 缺文件/扩展名 · `00200` 扩展名不支持 · `00202` 内容/尺寸/时长非法 · `00204` 超大小上限。

## 限流（组织级，全 Key 共享）

- 创建生成：20 次/60s；轮询读取：20 次/60s；上传：20 次/60s
- 并发生成上限：**5 个**（达到后任务排队等待容量）
- HTTP 429 = `RateLimitExceeded`（Ark）

## 错误格式

非 2xx：`{"error": {"code", "type", "param", "message"}}`；
400 字段级错误 `error.param` 指明字段（如 `content[1].role`）。
常见 code：`InvalidParameter` `MissingParameter` `InvalidEndpointOrModel.NotFound`
`InputSensitiveContentDetected` `InsufficientBalance` `AuthenticationError` `AccessDenied`
`ResourceNotFound` `AssetNotFound` `RateLimitExceeded` `InternalServiceError` `ServiceUnavailable`。

## 本平台适配要点

- 变体 id = 厂商模型名（`magi-2`），`model` 字段直传。
- 提交超时 120s；轮询读 15s；素材下载 60s（大小上限按类型钳制）；上传 120s。
- 参考素材一律走 `/v1/assets` 上传 → `asset://` 引用：本地存储模式的相对/内网 URL
  Sand 服务端不可达，直链方案不可用。
- 帧模式下混入的通用参考素材按协议丢弃（告警日志）。
- 产物 `content.video_url` 为短命地址，由公共层 `AiAssetProxyService.proxyUrls`
  统一转存本站 OSS 后入库（铁律 3），适配器只回原始 URL。
- 适配器文件：`sand-video.adapter.ts`；错误解析：`sand-error.parser.ts`；
  模型清单：`model.json`（变体 `magi-2`，4~30s，ratio 枚举 6 种，1080p）。
