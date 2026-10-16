# 视频生成 API 完整调用文档

## 一、接口概览

| 接口 | 方法 | 地址 |
|------|------|------|
| 创建任务 | POST | `https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks` |
| 查询任务 | GET | `https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/{id}` |

**鉴权方式**：API Key（Header: `Authorization: Bearer {api_key}`）

**前置条件**：账户余额 ≥ 200 元（使用 seedance 2.0 系列）

**数据保留**：任务记录保留7天，视频URL有效期24小时

---

## 二、接口1：创建视频生成任务

### 请求参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `model` | string | ✅ | - | 模型ID |
| `content` | object[] | ✅ | - | 输入内容数组 |
| `callback_url` | string | ❌ | - | 回调通知地址 |
| `return_last_frame` | boolean | ❌ | false | 是否返回尾帧图像 |
| `service_tier` | string | ❌ | default | `default`(在线)/`flex`(离线，半价) |
| `execution_expires_after` | integer | ❌ | 172800 | 超时秒数，范围[3600,259200] |
| `generate_audio` | boolean | ❌ | true | 是否生成同步音频 |
| `draft` | boolean | ❌ | false | 样片模式（仅seedance 1.5 pro） |
| `tools` | object[] | ❌ | - | 工具配置，如`[{"type":"web_search"}]` |
| `requires_compliance` | string | ❌ | - | 用户标识，长度≤64 |
| `resolution` | string | ❌ | 见说明 | `480p`/`720p`/`1080p` |
| `ratio` | string | ❌ | 见说明 | `16:9`/`4:3`/`1:1`/`3:4`/`9:16`/`21:9`/`adaptive` |
| `duration` | integer | ❌ | 5 | 时长秒，`-1`=自动 |
| `frames` | integer | ❌ | - | 帧数（优先于duration） |
| `seed` | integer | ❌ | -1 | 随机种子 |
| `camera_fixed` | boolean | ❌ | false | 固定摄像头 |
| `watermark` | boolean | ❌ | false | 是否包含水印 |

### content 元素类型详解

#### 1. 文本信息

```json
{
    "type": "text",
    "text": "提示词内容"
}
```

**提示词限制**：
- 中文≤500字，英文≤1000词
- seedance 2.0 额外支持日语、印尼语、西班牙语、葡萄牙语

#### 2. 图片信息

```json
{
    "type": "image_url",
    "image_url": {
        "url": "URL 或 Base64 或 asset://ID"
    },
    "role": "first_frame"
}
```

**role取值**：
- `first_frame`：首帧图片
- `last_frame`：尾帧图片
- `reference_image`：参考图片

**图片要求**：
- 格式：jpeg、png、webp、bmp、tiff、gif（1.5 pro 还支持 heic/heif）
- 大小：<30MB
- 宽高比：(0.4, 2.5)
- 边长：[300, 6000]px
- 数量：首帧1张，首尾帧2张，参考图1-9张(2.0)或1-4张(1.0 lite)

#### 3. 视频信息（仅 seedance 2.0 & 2.0 fast）

```json
{
    "type": "video_url",
    "video_url": {
        "url": "URL 或 asset://ID"
    },
    "role": "reference_video"
}
```

**视频要求**：
- 格式：mp4、mov
- 时长：单个2-15s，最多3个，总时长≤15s
- 大小：<50MB
- 分辨率：480p、720p
- 宽高比：[0.4, 2.5]
- 总像素：[409600, 927408]
- 帧率：[24, 60]fps

#### 4. 音频信息（仅 seedance 2.0 & 2.0 fast）

```json
{
    "type": "audio_url",
    "audio_url": {
        "url": "URL 或 Base64 或 asset://ID"
    },
    "role": "reference_audio"
}
```

**音频要求**：
- 格式：wav、mp3
- 时长：单个2-15s，最多3个，总时长≤15s
- 大小：<15MB
- **注意**：不可单独输入音频，必须包含参考视频或图片

#### 5. 样片信息（仅 seedance 1.5 pro）

```json
{
    "type": "draft_task",
    "draft_task": {
        "id": "样片任务ID"
    }
}
```

### 各模型能力对照表

| 模型系列 | 文生视频 | 图生视频(首帧) | 图生视频(首尾帧) | 参考图生视频 | 参考视频/音频 | 样片模式 | 1080p |
|---------|---------|--------------|----------------|-----------|------------|--------|-------|
| seedance 2.0 & 2.0 fast | ✅ | ✅ | ✅ | ✅(1-9图) | ✅ | ❌ | ❌ |
| seedance 1.5 pro | ✅ | ✅ | ✅ | ❌ | ❌ | ✅ | ✅ |
| seedance 1.0 pro | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ✅ |
| seedance 1.0 pro fast | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ |
| seedance 1.0 lite | ✅ | ✅ | ✅ | ✅(1-4图) | ❌ | ❌ | ⚠️部分支持 |

### 输入组合规则

**seedance 2.0 系列**：
- 全能参考参考：参考图片(0-9) + 参考视频(0-3) + 参考音频(0-3) + 文本(可选)
- 图生视频-首帧：首帧图片(1) + 文本(可选)
- 图生视频-首尾帧：首帧图片(1) + 尾帧图片(1) + 文本(可选)
- 文生视频：文本

**其他模型**：
- 图生视频-首帧：首帧图片(1) + 文本(可选)
- 图生视频-首尾帧：首帧图片(1) + 尾帧图片(1) + 文本(可选)
- 文生视频：文本

### 场景互斥说明

**图生视频-首帧**、**图生视频-首尾帧**、**全能参考参考生视频** 为3种互斥场景，**不可混用**。

如需"首尾帧+全能参考参考"效果，使用图生视频-首尾帧模式。

### 宽高比与分辨率对照表

| 分辨率 | 宽高比 | seedance 1.0 系列像素值 | seedance 1.5/2.0 像素值 |
|--------|--------|----------------------|----------------------|
| 480p | 16:9 | 864×480 | 864×496 |
| 480p | 4:3 | 736×544 | 752×560 |
| 480p | 1:1 | 640×640 | 640×640 |
| 480p | 3:4 | 544×736 | 560×752 |
| 480p | 9:16 | 480×864 | 496×864 |
| 480p | 21:9 | 960×416 | 992×432 |
| 720p | 16:9 | 1248×704 | 1280×720 |
| 720p | 4:3 | 1120×832 | 1112×834 |
| 720p | 1:1 | 960×960 | 960×960 |
| 720p | 3:4 | 832×1120 | 834×1112 |
| 720p | 9:16 | 704×1248 | 720×1280 |
| 720p | 21:9 | 1504×640 | 1470×630 |

### adaptive 适配规则

- **文生视频**：根据提示词智能选择
- **首帧/首尾帧生视频**：根据首帧图片比例选择
- **全能参考参考**：优先按提示词意图，否则以第一个媒体文件为准（视频>图片）

### 请求示例

#### 示例1：文生视频

```json
{
    "model": "doubao-seedance-1-5-pro-251215",
    "content": [
        {
            "type": "text",
            "text": "一只慵懒的橘猫在午后的阳光下打哈欠"
        }
    ],
    "resolution": "720p",
    "ratio": "16:9",
    "duration": 5,
    "watermark": false,
    "generate_audio": true
}
```

#### 示例2：图生视频（首帧）

```json
{
    "model": "doubao-seedance-2-0-260128",
     "content": [
        {
            "text": "女孩抱着狐狸，女孩睁开眼，温柔地看向镜头，狐狸友善地抱着，镜头缓缓拉出，女孩的头发被风吹动",
            "type": "text"
        },
        {
            "image_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_image/i2v_foxrgirl.png"
            },
            "type": "image_url"
        }
    ],
    "duration": 8,
    "ratio": "16:9"
}
```


#### 示例3：图生视频（首尾帧）

```json
{
    "model": "doubao-seedance-2-0-260128",
    "content": [
        {
            "type": "text",
            "text": "花朵从含苞待放到完全绽放的过程"
        },
        {
            "type": "image_url",
            "image_url": {"url": "https://example.com/start.jpg"},
            "role": "first_frame"
        },
        {
            "type": "image_url",
            "image_url": {"url": "https://example.com/end.jpg"},
            "role": "last_frame"
        }
    ],
    "duration": 8,
    "ratio": "16:9"
}
```



#### 示例4：图生视频（参考图）

```json
{
    "model": "doubao-seedance-2-0-260128",
    "content": [
        {
            "text": "[图1]戴着眼镜穿着蓝色T恤的男生和[图2]的柯基小狗，坐在[图3]的草坪上，3D卡通风格",
            "type": "text"
        },
        {
            "image_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_image/seelite_ref_1.png"
            },
            "role": "reference_image",
            "type": "image_url"
        },
        {
            "image_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_image/seelite_ref_2.png"
            },
            "role": "reference_image",
            "type": "image_url"
        },
        {
            "image_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_image/seelite_ref_3.png"
            },
            "role": "reference_image",
            "type": "image_url"
        }
    ],
    "duration": 8,
    "ratio": "16:9"
}
```

#### 示例5：全能参考参考生视频

```json
{
    "model": "doubao-seedance-2-0-260128",
    "content": [
        {
            "text": "全程使用视频1的第一视角构图，全程使用音频1作为背景音乐。第一人称视角果茶宣传广告，seedance牌「苹苹安安」苹果果茶限定款；首帧为图片1，你的手摘下一颗带晨露的阿克苏红苹果，轻脆的苹果碰撞声；2-4 秒：快速切镜，你的手将苹果块投入雪克杯，加入冰块与茶底，用力摇晃，冰块碰撞声与摇晃声卡点轻快鼓点，背景音：「鲜切现摇」；4-6 秒：第一人称成品特写，分层果茶倒入透明杯，你的手轻挤奶盖在顶部铺展，在杯身贴上粉红包标，镜头拉近看奶盖与果茶的分层纹理；6-8 秒：第一人称手持举杯，你将图片2中的果茶举到镜头前（模拟递到观众面前的视角），杯身标签清晰可见，背景音「来一口鲜爽」，尾帧定格为图片2。背景声音统一为女生音色。",
            "type": "text"
        },
        {
            "image_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_image/r2v_tea_pic1.jpg"
            },
            "role": "reference_image",
            "type": "image_url"
        },
        {
            "image_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_image/r2v_tea_pic2.jpg"
            },
            "role": "reference_image",
            "type": "image_url"
        },
        {
            "role": "reference_video",
            "type": "video_url",
            "video_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_video/r2v_tea_video1.mp4"
            }
        },
        {
            "audio_url": {
                "url": "https://ark-project.tos-cn-beijing.volces.com/doc_audio/r2v_tea_audio1.mp3"
            },
            "role": "reference_audio",
            "type": "audio_url"
        }
    ],
    "generate_audio": true
}
```

### 响应

```json
{
    "id": "cgt-20250331175019-68d9t"
}
```

---

## 三、接口2：查询视频生成任务

### 请求

```
GET https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/{id}
```

**路径参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | string | ✅ | 任务ID |

### 响应参数

| 参数 | 类型 | 说明 |
|------|------|------|
| `id` | string | 任务ID |
| `model` | string | 使用的模型 |
| `status` | string | 任务状态 |
| `error` | object/null | 错误信息{code, message} |
| `created_at` | integer | 创建时间戳(秒) |
| `updated_at` | integer | 更新时间戳(秒) |
| `content` | object | 输出内容 |
| `content.video_url` | string | 视频URL（24小时有效） |
| `content.last_frame_url` | string | 尾帧URL（需开启return_last_frame） |
| `seed` | integer | 实际使用的种子 |
| `resolution` | string | 实际分辨率 |
| `ratio` | string | 实际宽高比 |
| `duration` | integer | 实际时长（秒） |
| `frames` | integer | 实际帧数 |
| `framespersecond` | integer | 帧率 |
| `generate_audio` | boolean | 是否包含音频 |
| `draft` | boolean | 是否为样片 |
| `draft_task_id` | string | 样片任务ID |
| `service_tier` | string | 实际服务等级 |
| `execution_expires_after` | integer | 超时阈值 |
| `usage` | object | Token用量 |
| `usage.completion_tokens` | integer | 输出token数（计费依据） |
| `usage.total_tokens` | integer | 总token数（=completion_tokens） |
| `usage.tool_usage.web_search` | integer | 联网搜索调用次数 |

### 任务状态说明

| 状态 | 说明 |
|------|------|
| `queued` | 排队中 |
| `running` | 生成中 |
| `succeeded` | 成功，从content.video_url获取视频 |
| `failed` | 失败，查看error信息 |
| `cancelled` | 已取消（仅排队中任务可取消），24h自动删除 |
| `expired` | 超时 |

### 响应示例

#### 成功响应

```json
{
    "id": "cgt-20250331175019-68d9t",
    "model": "doubao-seedance-1-5-pro-251215",
    "status": "succeeded",
    "error": null,
    "created_at": 1743414684,
    "updated_at": 1743414712,
    "content": {
        "video_url": "https://xxx.tos-cn-beijing.volces.com/xxx.mp4",
        "last_frame_url": null
    },
    "seed": 42,
    "resolution": "720p",
    "ratio": "16:9",
    "duration": 5,
    "framespersecond": 24,
    "generate_audio": true,
    "usage": {
        "completion_tokens": 1200,
        "total_tokens": 1200
    }
}
```

#### 失败响应

```json
{
    "id": "cgt-20250331175019-68d9t",
    "status": "failed",
    "error": {
        "code": "InvalidParameter",
        "message": "图片尺寸不符合要求"
    }
}
```

---

## 四、完整调用流程

### 流程图

```
1. POST /tasks → 获得 task_id
2. 轮询 GET /tasks/{id}（建议间隔2-5秒）
3. 判断 status：
   - succeeded → 从 content.video_url 下载视频
   - failed → 查看 error 信息
   - expired → 任务超时
   - queued/running → 继续轮询
```

### Python 示例代码

```python
import requests
import time

API_KEY = "your-api-key"
BASE_URL = "https://ark.cn-beijing.volces.com/api/v3"

headers = {
    "Authorization": f"Bearer {API_KEY}",
    "Content-Type": "application/json"
}

# 步骤1：创建任务
create_payload = {
    "model": "doubao-seedance-1-5-pro-251215",
    "content": [{"type": "text", "text": "一只猫在打哈欠"}],
    "duration": 5,
    "ratio": "16:9"
}

response = requests.post(
    f"{BASE_URL}/contents/generations/tasks",
    json=create_payload,
    headers=headers
)
task_id = response.json()["id"]
print(f"任务已创建: {task_id}")

# 步骤2：轮询查询结果
while True:
    response = requests.get(
        f"{BASE_URL}/contents/generations/tasks/{task_id}",
        headers=headers
    )
    data = response.json()
    status = data["status"]
    
    if status == "succeeded":
        video_url = data["content"]["video_url"]
        print(f"视频生成成功: {video_url}")
        break
    elif status == "failed":
        error = data["error"]
        print(f"生成失败: {error['code']} - {error['message']}")
        break
    elif status == "expired":
        print("任务已超时")
        break
    else:
        print(f"当前状态: {status}，继续等待...")
        time.sleep(3)
```

### curl 示例

```bash
# 创建任务
curl -X POST https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "doubao-seedance-1-5-pro-251215",
    "content": [{"type": "text", "text": "一只猫在打哈欠"}],
    "duration": 5
  }'

# 查询任务
curl -X GET https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/{task_id} \
  -H "Authorization: Bearer YOUR_API_KEY"
```

### 回调通知

若设置了 `callback_url`，任务状态变化时会收到 POST 请求，内容与查询接口响应一致。

回调会发送以下状态：queued、running、succeeded、failed、expired

---

## 五、重要限制和注意事项

### 数据有效期

| 数据类型 | 有效期 |
|---------|--------|
| 任务记录 | 7天 |
| 视频URL | 24小时 |
| 尾帧URL | 24小时 |

### 参数传递方式

**推荐方式**（强校验）：在 request body 中直接传入参数

```json
{
    "duration": 5,
    "ratio": "16:9"
}
```

**旧方式**（弱校验）：在文本后追加 `--parameters`

```json
{
    "text": "提示词 --duration 5 --ratio 16:9"
}
```

### 费用说明

- `flex` 离线推理模式价格为在线推理的 **50%**
- seedance 2.0 系列有最低 token 用量限制
- 计费依据：`usage.completion_tokens`

### 人脸使用限制

**seedance 2.0 系列不支持直接上传含有真人人脸的参考图/视频**

如需使用肖像，需使用平台提供的解决方案。

### 图片裁剪规则

当 `ratio` 与上传图片宽高比不一致时，会进行居中裁剪。

### 有声视频说明

- 生成的有声视频均为**单声道**
- 与传入的音频声道数无关

### duration 与 frames

- frames 优先级高于 duration
- 二者只返回一个
- frames 遵循 `25 + 4n` 公式

### seed 说明

- 相同 seed 值生成类似结果，但不保证完全一致
- 默认值 -1 表示使用随机数

---

## 六、常见错误码

| 错误码 | 说明 | 解决方案 |
|--------|------|---------|
| `InvalidParameter` | 参数错误 | 检查参数格式和取值范围 |
| `ModelNotSupported` | 模型不支持该功能 | 确认模型能力范围 |
| `InsufficientBalance` | 余额不足 | 充值，确保 ≥200 元 |
| `TaskNotFound` | 任务不存在或已过期 | 确认任务ID在7天内 |
| `RateLimitExceeded` | 请求频率超限 | 降低请求频率或升级配额 |
| `TaskCancelled` | 任务已取消 | 排队中的任务可被取消 |

---

## 七、相关链接

- [体验中心](https://console.volcengine.com/ark/region:ark+cn-beijing/experience/vision)
- [模型列表](https://www.volcengine.com/docs/82379/1330310)
- [模型计费](https://www.volcengine.com/docs/82379/1544106)
- [获取 API Key](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)
- [调用教程](https://www.volcengine.com/docs/82379/1366799)
- [错误处理文档](https://www.volcengine.com/docs/82379/1299023)
- [TOS 数据订阅](https://www.volcengine.com/docs/6349/2280949)
