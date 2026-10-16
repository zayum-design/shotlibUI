# 阿里云万相2.7图生视频API文档

万相2.7-图生视频模型支持**全能参考输入**（文本/图像/音频/视频），可完成**首帧生视频、首尾帧生视频、视频续写（首视频片段续写/首视频片段+尾帧续写）**三大任务。

## 核心特性

- **基础设置**：支持整数级视频时长（2～15秒）、指定视频分辨率（720P/1080P）、智能改写prompt、添加水印
- **音频能力**：支持自动配音或上传音频，实现声画同步
- **多镜头叙事**：可生成包含多个镜头的视频，镜头切换时保持主体一致

**快速入口**：
- 在线体验：[北京](https://bailian.console.aliyun.com/cn-beijing?tab=model#/efm/model_experience_center/vision?currentTab=videoGenerate)｜[新加坡](https://modelstudio.console.aliyun.com/ap-southeast-1?tab=dashboard#/efm/model_experience_center/vision?currentTab=videoGenerate)｜[弗吉尼亚](https://modelstudio.console.aliyun.com/us-east-1?tab=dashboard#/efm/model_experience_center/vision?currentTab=videoGenerate)
- [API参考](https://help.aliyun.com/zh/model-studio/image-to-video-general-api-reference)

## 快速开始

| 输入提示词 | 输入首视频片段（2秒） | 输入尾帧图像 | 输出视频（12秒，续写10秒） |
|-----------|---------------------|-------------|--------------------------|
| 男人低头向下看到地上的木箱，他弯下腰，小心翼翼打开箱盖，他紧盯着箱内的东西，嘴唇颤抖的微微张开，皱着眉头，眼睛微微张大，露出惊恐的表情。 | | ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9000146771/p1067170.webp) | |

### 准备工作

在调用前，需要完成以下准备工作：

1. [获取API Key](https://help.aliyun.com/zh/model-studio/get-api-key)
2. [配置API Key到环境变量](https://help.aliyun.com/zh/model-studio/configure-api-key-through-environment-variables)
3. [安装DashScope SDK](https://help.aliyun.com/zh/model-studio/install-sdk)

## Python SDK

### 版本要求
请确保 DashScope Python SDK 版本**不低于** `1.25.16`。若版本过低，可能会触发 "url error, please check url!" 等错误。

### 示例代码

```python
# -*- coding: utf-8 -*-
from http import HTTPStatus
from dashscope import VideoSynthesis
import dashscope
import os

# 以下为北京地域URL，各地域的URL不同
# 获取URL：https://help.aliyun.com/zh/model-studio/image-to-video-general-api-reference
dashscope.base_http_api_url = 'https://dashscope.aliyuncs.com/api/v1'

# 若没有配置环境变量，请用百炼API Key将下行替换为：api_key="sk-xxx"
# 各地域的API Key不同。获取API Key：https://help.aliyun.com/zh/model-studio/get-api-key
api_key = os.getenv("DASHSCOPE_API_KEY")

media = [
    {
        "type": "first_clip",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/cqcbkw/wan2.7-i2v-video-continuation.mp4"
    },
    {
        "type": "last_frame",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/mrwahg/wan2.7-i2v-video-continuation.webp"
    }
]

def sample_sync_call():
    print('----sync call, please wait a moment----')
    rsp = VideoSynthesis.call(
        api_key=api_key,
        model="wan2.7-i2v",
        media=media,
        resolution="720P",
        duration=12,
        watermark=True,
        prompt="男人低头向下看到地上的木箱，他弯下腰，小心翼翼打开箱盖，他紧盯着箱内的东西，嘴唇颤抖的微微张开，皱着眉头，眼睛微微张大，露出惊恐的表情。",
    )
    if rsp.status_code == HTTPStatus.OK:
        print(rsp.output.video_url)
    else:
        print('Failed, status_code: %s, code: %s, message: %s' %
              (rsp.status_code, rsp.code, rsp.message))

if __name__ == '__main__':
    sample_sync_call()
```

## Java SDK

### 版本要求
请确保 DashScope Java SDK 版本**不低于** `2.22.14`。若版本过低，可能会触发 "url error, please check url!" 等错误。

### 示例代码

```java
// Copyright (c) Alibaba, Inc. and its affiliates.

import com.alibaba.dashscope.aigc.videosynthesis.VideoSynthesis;
import com.alibaba.dashscope.aigc.videosynthesis.VideoSynthesisParam;
import com.alibaba.dashscope.aigc.videosynthesis.VideoSynthesisResult;
import com.alibaba.dashscope.exception.ApiException;
import com.alibaba.dashscope.exception.InputRequiredException;
import com.alibaba.dashscope.exception.NoApiKeyException;
import com.alibaba.dashscope.utils.Constants;
import com.alibaba.dashscope.utils.JsonUtils;

import java.util.ArrayList;
import java.util.List;

public class Image2Video {

    static {
        // 以下为北京地域url，若使用新加坡地域的模型，需将url替换为：https://dashscope-intl.aliyuncs.com/api/v1
        Constants.baseHttpApiUrl = "https://dashscope.aliyuncs.com/api/v1";
    }

    // 若没有配置环境变量，请用百炼API Key将下行替换为：apiKey="sk-xxx"
    // 各地域的API Key不同。获取API Key：https://help.aliyun.com/zh/model-studio/get-api-key
    static String apiKey = System.getenv("DASHSCOPE_API_KEY");

    public static void syncCall() {
        VideoSynthesis videoSynthesis = new VideoSynthesis();
        final String prompt = "男人低头向下看到地上的木箱，他弯下腰，小心翼翼打开箱盖，他紧盯着箱内的东西，嘴唇颤抖的微微张开，皱着眉头，眼睛微微张大，露出惊恐的表情。";
        List<VideoSynthesisParam.Media> media = new ArrayList<VideoSynthesisParam.Media>(){{
            add(VideoSynthesisParam.Media.builder()
                    .url("https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/cqcbkw/wan2.7-i2v-video-continuation.mp4")
                    .type("first_clip")
                    .build());
            add(VideoSynthesisParam.Media.builder()
                    .url("https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/mrwahg/wan2.7-i2v-video-continuation.webp")
                    .type("last_frame")
                    .build());
        }};
        VideoSynthesisParam param =
                VideoSynthesisParam.builder()
                        .apiKey(apiKey)
                        .model("wan2.7-i2v")
                        .prompt(prompt)
                        .media(media)
                        .watermark(true)
                        .duration(12)
                        .resolution("720P")
                        .build();
        VideoSynthesisResult result = null;
        try {
            System.out.println("---sync call, please wait a moment----");
            result = videoSynthesis.call(param);
        } catch (ApiException | NoApiKeyException e){
            throw new RuntimeException(e.getMessage());
        } catch (InputRequiredException e) {
            throw new RuntimeException(e);
        }
        System.out.println(JsonUtils.toJson(result));
    }

    public static void main(String[] args) {
        syncCall();
    }
}
```

## cURL调用

### 步骤1：创建任务获取任务ID

```bash
curl --location 'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis' \
    -H 'X-DashScope-Async: enable' \
    -H "Authorization: Bearer $DASHSCOPE_API_KEY" \
    -H 'Content-Type: application/json' \
    -d '{
    "model": "wan2.7-i2v",
    "input": {
        "prompt": "男人低头向下看到地上的木箱，他弯下腰，小心翼翼打开箱盖，他紧盯着箱内的东西，嘴唇颤抖的微微张开，皱着眉头，眼睛微微张大，露出惊恐的表情。",
        "media": [
            {
                "type": "first_clip",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/cqcbkw/wan2.7-i2v-video-continuation.mp4"
            },
            {
                "type": "last_frame",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/mrwahg/wan2.7-i2v-video-continuation.webp"
            }
        ]
    },
    "parameters": {
        "resolution": "720P",
        "duration": 12,
        "prompt_extend": true,
        "watermark": true
    }
}'
```

### 步骤2：根据任务ID获取结果

将`{task_id}`完整替换为上一步接口返回的`task_id`的值。`task_id`查询有效期为24小时。

```bash
curl -X GET https://dashscope.aliyuncs.com/api/v1/tasks/{task_id} \
--header "Authorization: Bearer $DASHSCOPE_API_KEY"
```

### 输出示例

> `video_url` 有效期24小时，请及时下载视频。

```json
{
    "request_id": "c1209113-8437-424f-a386-xxxxxx",
    "output": {
        "task_id": "966cebcd-dedc-4962-af88-xxxxxx",
        "task_status": "SUCCEEDED",
        "video_url": "https://dashscope-result-sh.oss-accelerate.aliyuncs.com/xxx.mp4?Expires=xxx",
         ...
    },
    ...
}
```

## 适用范围

各地域支持的模型有所差异，且资源相互独立。调用时，确保**模型、Endpoint URL 和 API Key 均属于同一地域**，跨地域调用将会失败。

### 中国内地

服务部署范围为[中国内地](https://help.aliyun.com/zh/model-studio/regions/#080da663a75xh)时，模型推理计算资源仅限于中国内地；静态数据存储于您所选的地域。该部署范围支持的地域：华北2（北京）。

| 模型名称 | 能力支持 | 输入模态 | 输出视频规格 |
|---------|---------|---------|------------|
| wan2.7-i2v **推荐** | 有声视频 首帧生视频、首尾帧生视频、视频续写、视频续写+尾帧控制 多镜头叙事、声画同步 | 文本、图像、音频、视频 | 分辨率档位：720P、1080P 视频时长：[2s, 15s]（整数） 固定规格：30fps、MP4 (H.264编码) |

### 国际

服务部署范围为[国际](https://help.aliyun.com/zh/model-studio/regions/#080da663a75xh)时，模型推理计算资源在全球范围内动态调度（不含中国内地）；静态数据存储于您所选的地域。该部署范围支持的地域：新加坡。

| 模型名称 | 能力支持 | 输入模态 | 输出视频规格 |
|---------|---------|---------|------------|
| wan2.7-i2v **推荐** | 有声视频 首帧生视频、首尾帧生视频、视频续写、视频续写+尾帧控制 多镜头叙事、声画同步 | 文本、图像、音频、视频 | 分辨率档位：720P、1080P 视频时长：[2s, 15s]（整数） 固定规格：30fps、MP4 (H.264编码) |

**说明**：本文的示例代码适用于**北京地域**。

## 核心能力

### 首帧生视频

**支持模型**：`wan2.7系列模型`

**参数设置**：`media` 数组中的 `type` 字段支持以下两种组合：

- **首帧**：指定`type`为`first_frame`，模型自动为视频配音
- **首帧+音频**：指定`type`为`first_frame`和 `driving_audio`，模型将依据该音频驱动视频生成（如口型同步、动作卡点）

| 输入提示词 | 输入首帧图像 | 输出视频 |
|-----------|-------------|---------|
| 一幅都市奇幻艺术的场景。一个充满动感的涂鸦艺术角色。一个由喷漆所画成的少年，正从一面混凝土墙上活过来。他一边用极快的语速演唱一首英文rap，一边摆着一个经典的、充满活力的说唱歌手姿势。场景设定在夜晚一个充满都市感的铁路桥下。灯光来自一盏孤零零的街灯，营造出电影般的氛围，充满高能量和惊人的细节。视频的音频部分完全由rap构成，没有其他对话或杂音。 | ![rap](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9000146771/p1067184.png) **输入音频**： | |

#### Python SDK示例

```python
# -*- coding: utf-8 -*-
from http import HTTPStatus
from dashscope import VideoSynthesis
import dashscope
import os

dashscope.base_http_api_url = 'https://dashscope.aliyuncs.com/api/v1'
api_key = os.getenv("DASHSCOPE_API_KEY")

media = [
    {
        "type": "first_frame",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20250925/wpimhv/rap.png"
    },
    {
        "type": "driving_audio",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20250925/ozwpvi/rap.mp3"
    }
]

def sample_sync_call():
    print('----sync call, please wait a moment----')
    rsp = VideoSynthesis.call(
        api_key=api_key,
        model="wan2.7-i2v",
        media=media,
        resolution="720P",
        duration=10,
        watermark=True,
        prompt="一幅都市奇幻艺术的场景。一个充满动感的涂鸦艺术角色。一个由喷漆所画成的少年，正从一面混凝土墙上活过来。他一边用极快的语速演唱一首英文rap，一边摆着一个经典的、充满活力的说唱歌手姿势。场景设定在夜晚一个充满都市感的铁路桥下。灯光来自一盏孤零零的街灯，营造出电影般的氛围，充满高能量和惊人的细节。视频的音频部分完全由rap构成，没有其他对话或杂音。",
    )
    if rsp.status_code == HTTPStatus.OK:
        print(rsp.output.video_url)
    else:
        print('Failed, status_code: %s, code: %s, message: %s' %
              (rsp.status_code, rsp.code, rsp.message))

if __name__ == '__main__':
    sample_sync_call()
```

### 首尾帧生视频

**支持模型**：`wan2.7系列模型`

**参数设置**：`media` 数组中的 `type` 字段支持以下两种组合：

- **首帧+尾帧**：指定`type`为`first_frame`和`last_frame`，模型自动为视频配音
- **首帧+尾帧+音频**：指定`type`为`first_frame`、`last_frame`和 `driving_audio`，模型将依据该音频驱动视频生成

| 输入提示词 | 输入首帧图像 | 输入尾帧图像 | 输出视频 |
|-----------|-------------|-------------|---------|
| 清晨太阳刚刚升起，在南瓜地里面，有一颗小南瓜上面挂着露珠，突然小南瓜"咔擦"一声，出现了裂缝，从裂缝中透出金光，小南瓜伴随着金光裂开，出现一团白雾，一只小兔子在南瓜裂开的南瓜中央出现。 | ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9000146771/p1067182.webp) | ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9000146771/p1067183.webp) | |

#### Python SDK示例

```python
# -*- coding: utf-8 -*-
from http import HTTPStatus
from dashscope import VideoSynthesis
import dashscope
import os

dashscope.base_http_api_url = 'https://dashscope.aliyuncs.com/api/v1'
api_key = os.getenv("DASHSCOPE_API_KEY")

media = [
    {
        "type": "first_frame",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/welyei/wan2.7-i2v-first-frame.webp"
    },
    {
        "type": "last_frame",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/zongha/wan2.7-i2v-last-frame.webp"
    }
]

def sample_sync_call():
    print('----sync call, please wait a moment----')
    rsp = VideoSynthesis.call(
        api_key=api_key,
        model="wan2.7-i2v",
        media=media,
        resolution="720P",
        duration=15,
        watermark=True,
        prompt="清晨太阳刚刚升起，在南瓜地里面，有一颗小南瓜上面挂着露珠，突然小南瓜\"咔擦\"一声，出现了裂缝，从裂缝中透出金光，小南瓜伴随着金光裂开，出现一团白雾，一只小兔子在南瓜裂开的南瓜中央出现。",
    )
    if rsp.status_code == HTTPStatus.OK:
        print(rsp.output.video_url)
    else:
        print('Failed, status_code: %s, code: %s, message: %s' %
              (rsp.status_code, rsp.code, rsp.message))

if __name__ == '__main__':
    sample_sync_call()
```

### 视频续写

**支持模型**：`wan2.7系列模型`

**功能介绍**：对输入的首段视频进行内容续写。生成结果包含原始输入片段，其时长计入总生成时长。例如：输入2秒视频，输出设置为12秒，则最终生成12秒视频（原始2秒 + 续写10秒）。

**参数设置**：`media` 数组中的 `type` 字段支持以下两种组合：

- **首视频片段**：指定`type`为`first_clip`，续写视频
- **首视频片段+尾帧续写**：指定`type`为`first_clip`和`last_frame`，在续写首视频的同时控制视频结束状态与尾帧一致

#### 首视频片段续写

| 输入提示词 | 输入首视频片段（2秒） | 输出视频（12秒，续写10秒） |
|-----------|---------------------|--------------------------|
| 面包师端上刷好的面包，将刷子放到一旁，镜头跟随面包师，去斜后方的烤炉进行烤制，面包师关上烤炉门，他站在烤炉旁边，看着正在烤炉里的面包，闻了闻面包的香气，说："so good"。 | | |

#### 首视频片段+尾帧续写

| 输入提示词 | 输入首视频片段（2秒） | 输入尾帧图像 | 输出视频（12秒，续写10秒） |
|-----------|---------------------|-------------|--------------------------|
| 男人低头向下看到地上的木箱，他弯下腰，小心翼翼打开箱盖，他紧盯着箱内的东西，嘴唇颤抖的微微张开，皱着眉头，眼睛微微张大，露出惊恐的表情。 | | ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9000146771/p1067170.webp) | |

#### Python SDK示例

```python
# -*- coding: utf-8 -*-
from http import HTTPStatus
from dashscope import VideoSynthesis
import dashscope
import os

dashscope.base_http_api_url = 'https://dashscope.aliyuncs.com/api/v1'
api_key = os.getenv("DASHSCOPE_API_KEY")

media = [
    {
        "type": "first_clip",
        "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260414/rptnhd/wan2.7-i2v-video-continuation-2.mp4"
    }
]

def sample_sync_call():
    print('----sync call, please wait a moment----')
    rsp = VideoSynthesis.call(
        api_key=api_key,
        model="wan2.7-i2v",
        media=media,
        resolution="720P",
        duration=12,
        watermark=True,
        prompt="面包师端上刷好的面包，将刷子放到一旁，镜头跟随面包师，去斜后方的烤炉进行烤制，面包师关上烤炉门，他站在烤炉旁边，看着正在烤炉里的面包，闻了闻面包的香气，说：\"so good\"。",
    )
    if rsp.status_code == HTTPStatus.OK:
        print(rsp.output.video_url)
    else:
        print('Failed, status_code: %s, code: %s, message: %s' %
              (rsp.status_code, rsp.code, rsp.message))

if __name__ == '__main__':
    sample_sync_call()
```

## 如何输入素材

通过 `media` 数组传入素材，每个数组元素需指定 `type`和 `url`，每种 `type` 在 `media` 数组中最多出现一次。

**说明**：仅支持以下特定的素材组合，传入其他组合将报错。

### 首帧生视频

```json
// 组合一：首帧，自动配音
{
  "media": [
    { "type": "first_frame", "url": "https://example.com/image.jpg" }
  ]
}

// 组合二：首帧+驱动音频，自定义音频
{
  "media": [
    { "type": "first_frame", "url": "https://example.com/image.jpg" },
    { "type": "driving_audio", "url": "https://example.com/audio.mp3" }
  ]
}
```

### 首尾帧生视频

```json
// 组合一：首帧+尾帧，自动配音
{
  "media": [
    { "type": "first_frame", "url": "https://example.com/image1.jpg" },
    { "type": "last_frame", "url": "https://example.com/image2.jpg" }
  ]
}

// 组合二：首帧+尾帧+驱动音频，自定义音频
{
  "media": [
    { "type": "first_frame", "url": "https://example.com/image1.jpg" },
    { "type": "last_frame", "url": "https://example.com/image2.jpg" },
    { "type": "driving_audio", "url": "https://example.com/audio.mp3" }
  ]
}
```

### 视频续写

```json
// 组合一：首视频片段
{
  "media": [
    { "type": "first_clip", "url": "https://example.com/video.mp4" }
  ]
}

// 组合二：首视频片段+尾帧
{
  "media": [
    { "type": "first_clip", "url": "https://example.com/video.mp4" },
    { "type": "last_frame", "url": "https://example.com/last_image.jpg" }
  ]
}
```

### 输入图像

- **图像数量**：首帧 (`type=first_frame`)最多传入1张；尾帧 (`type=last_frame`)最多传入1张
- **输入方式**：
  - **公网URL**：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.png
  - **临时URL**：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.png
  - **Base64 编码字符串**：遵循 `data:{MIME_type};base64,{base64_data}` 的格式

| 图像格式 | MIME Type |
|---------|-----------|
| JPEG | image/jpeg |
| JPG | image/jpeg |
| PNG | image/png |
| BMP | image/bmp |
| WEBP | image/webp |

### 输入音频

- **音频数量**：音频 (`type=driving_audio`)最多传入1个
- **输入方式**：
  - **公网URL**：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.mp3
  - **临时URL**：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.mp3

### 输入视频

- **视频数量**：首视频片段 (`type=first_clip`)最多传入1个
- **输入方式**：
  - **公网URL**：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.mp4
  - **临时URL**：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.mp4

## 输出视频

- **视频数量**：1个
- **输出视频规格**：不同模型支持的输出规格有所差异，请参见[适用范围](#适用范围)
- **输出视频URL有效期**：**24小时**
- **输出视频尺寸**：由输入首帧/首视频片段和设置的分辨率`resolution`决定

模型会保持输入素材（首帧图像或首视频片段）的原始宽高比，在该比例下将总像素数缩放至 `resolution` 对应的目标值附近，并自动微调宽高为16的整数倍。

## 计费与限流

- 模型免费额度和计费单价请参见[模型价格](https://help.aliyun.com/zh/model-studio/model-pricing#27fb5ee25b6gv)
- 模型限流请参见[万相系列](https://help.aliyun.com/zh/model-studio/rate-limit#a729d7b6bar7y)
- 计费说明：
  - 输入不计费，输出计费。按成功生成的**视频秒数**计费
  - 模型调用失败或处理错误不产生任何费用，也不消耗[新人免费额度](https://help.aliyun.com/zh/model-studio/new-free-quota)
  - 图生视频还支持[节省计划](https://help.aliyun.com/zh/model-studio/billing-for-model-studio#b0a1f8c35b9wo)

## API文档

[万相-图生视频2.7 API参考](https://help.aliyun.com/zh/model-studio/image-to-video-general-api-reference)

## 常见问题

### Q: wan2.7-i2v与wan2.6-i2v及早期系列模型有什么区别？

A：相比wan2.6-i2v及早期系列模型，wan2.7-i2v 新增了以下能力：

- 支持首帧生视频、首尾帧生视频、视频续写三大任务（早期模型仅支持首帧生视频）
- 通过 `media` 数组统一传入图像、音频、视频等全能参考素材（早期模型仅支持通过 `img_url` 传入图像）

### Q：wan2.7模型如何制作多镜头视频？

A：通过 `prompt` 指定镜头结构即可，支持以下方式：

- 直接指定：在 prompt 中写明"生成多镜头视频"
- 分镜或时间戳：按时间段描述每个镜头，例如"第1个镜头全景，男孩边唱rap边跳舞"、"第1个镜头全景[1-5秒] 男孩边唱rap边跳舞，第2个镜头全景[6-10秒] 镜头切换至观众欢呼"
- 如未明确指定镜头类型，模型将根据 prompt 内容自行判断

### Q：为什么不能直接设置视频宽高比（如 16:9）？

A：当前 API 不支持直接指定视频宽高比。您只能通过 `resolution` 参数设置视频的分辨率。

`resolution` 控制的是视频的总像素数量，而非固定比例。模型会尽量保持输入首帧图像或首视频片段的原始宽高比（近似），并在此基础上进行微调，以满足视频编码要求（即长和宽均需为16的整数倍）。



### 万相-参考生视频模型支持全能参考输入（文本/图像/视频/音频），可将人物或物体作为主角，根据提示词生成自然生动的表演视频。






# 阿里云万相-参考生视频API文档（全能参考输入）

万相-参考生视频模型支持**全能参考输入**（文本/图像/视频/音频），可将人物或物体作为主角，根据提示词生成自然生动的表演视频。

**快速入口：**[API参考](https://help.aliyun.com/zh/model-studio/wan-video-to-video-api-reference)｜[Prompt指南](https://help.aliyun.com/zh/model-studio/text-to-video-prompt)

## 快速开始

### 示例场景

| **输入提示词**：视频1抱着图2，在图3的椅子上弹奏一支舒缓的乡村民谣，并说道："今天的阳光真好。"图1手中拿着一束向日葵，路过视频1，把手中的花放到视频1旁边的桌子上，并说道："真好听，能不能再唱一遍"。 |
| --- |
| **输入图像（图1）** > 参考人物 | **输入视频（视频1）** > 参考人物 | **输入图像（图2）** > 参考物体 | **输入图像（图3）** > 参考物体 | **输入图像（图4）** > 参考背景 | **输出视频（多镜头，有声视频）** |
| ![image](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/5068146771/p1067295.png) **输入参考音色**： | **输入参考音色**： | ![image](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/5068146771/p1067329.png) | ![wan-r2v-object4](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052555.png) | ![wan-r2v-backgroud5](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052556.png) | |

### 准备工作

在调用前，需要完成以下准备工作：

1. [获取API Key](https://help.aliyun.com/zh/model-studio/get-api-key)
2. [配置API Key到环境变量](https://help.aliyun.com/zh/model-studio/configure-api-key-through-environment-variables)
3. [安装DashScope SDK](https://help.aliyun.com/zh/model-studio/install-sdk)

## 适用范围

各地域支持的模型有所差异，且资源相互独立。调用时，请务必确保模型、接入地址及 API Key **均属于同一地域**，否则将导致调用失败。

### 中国内地

服务部署范围为[中国内地](https://help.aliyun.com/zh/model-studio/regions/#080da663a75xh)时，模型推理计算资源仅限于中国内地；静态数据存储于您所选的地域。该部署范围支持的地域：华北2（北京）。

| **模型名称** | **能力支持** | **输入模态** | **输出视频规格** |
| --- | --- | --- | --- |
| wan2.7-r2v `**推荐**` | 有声视频 多主体参考生视频，支持为主体配置音色 | 文本、图像、视频、音频 | 分辨率档位：720P、1080P 视频时长：\[2s, 10s\]（整数） 固定规格：30fps、MP4 (H.264编码) |
| wan2.6-r2v-flash | 有声视频、无声视频 单角色/多角色生视频 多镜头叙事、声画同步 > 生成速度更快，性价比高 | 文本、图像、视频 | 分辨率档位：720P、1080P 视频时长：\[2s, 10s\]（整数） 固定规格：30fps、MP4（H.264编码） |
| wan2.6-r2v | 有声视频 单角色/多角色生视频 多镜头叙事、声画同步 | 文本、图像、视频 | 分辨率档位：720P、1080P 视频时长：\[2s, 10s\]（整数） 固定规格：30fps、MP4（H.264编码） |

### 全球

服务部署范围为[全球](https://help.aliyun.com/zh/model-studio/regions/#080da663a75xh)时，模型推理计算资源在全球范围内动态调度；静态数据存储于您所选的地域。该部署范围支持的地域：美国（弗吉尼亚）。

| **模型名称** | **能力支持** | **输入模态** | **输出视频规格** |
| --- | --- | --- | --- |
| wan2.6-r2v `**推荐**` | 有声视频 单角色/多角色生视频 多镜头叙事、声画同步 | 文本、视频 | 分辨率档位：720P、1080P 视频时长：5s、10s 固定规格：30fps、MP4（H.264编码） |

### 国际

服务部署范围为[国际](https://help.aliyun.com/zh/model-studio/regions/#080da663a75xh)时，模型推理计算资源在全球范围内动态调度（不含中国内地）；静态数据存储于您所选的地域。该部署范围支持的地域：新加坡。

| **模型名称** | **能力支持** | **输入模态** | **输出视频规格** |
| --- | --- | --- | --- |
| wan2.7-r2v `**推荐**` | 有声视频 多主体参考生视频，支持为主体配置音色 | 文本、图像、视频、音频 | 分辨率档位：720P、1080P 视频时长：\[2s, 10s\]（整数） 固定规格：30fps、MP4 (H.264编码) |
| wan2.6-r2v-flash | 有声视频、无声视频 单角色/多角色生视频 多镜头叙事、声画同步 > 生成速度更快，性价比高 | 文本、图像、视频 | 分辨率档位：720P、1080P 视频时长：\[2s, 10s\]（整数） 固定规格：30fps、MP4（H.264编码） |
| wan2.6-r2v | 有声视频 单角色/多角色生视频 多镜头叙事、声画同步 | 文本、图像、视频 | 分辨率档位：720P、1080P 视频时长：\[2s, 10s\]（整数） 固定规格：30fps、MP4（H.264编码） |

**说明**：本文的示例代码适用于**北京地域**。如使用其他地域，请参见[API参考](https://help.aliyun.com/zh/model-studio/wan-video-to-video-api-reference)。


curl --location 'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis' \
    -H 'X-DashScope-Async: enable' \
    -H "Authorization: Bearer $DASHSCOPE_API_KEY" \
    -H 'Content-Type: application/json' \
    -d '{
    "model": "wan2.7-r2v",
    "input": {
        "prompt": "视频1抱着图3，在图4的椅子上弹奏一支舒缓的乡村民谣，并说道：“今天的阳光真好。”图1手中拿着图2，路过视频1，把手中的图2放到视频1旁边的桌子上，并说道：“真好听，能不能再唱一遍”。 ",
        "media": [
            {
                "type": "reference_image",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260408/sjuytr/wan-r2v-object-girl.jpg",
                "reference_voice": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260408/gbqewz/wan-r2v-girl-voice.mp3"
            },
            {
                "type": "reference_video",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260129/qigswt/wan-r2v-role2.mp4",
                "reference_voice": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260408/isllrq/wan-r2v-boy-voice.mp3"
            },
            {
                "type": "reference_image",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260129/rtjeqf/wan-r2v-object3.png"
            },
            {
                "type": "reference_image",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260129/qpzxps/wan-r2v-object4.png"
            },
            {
                "type": "reference_image",
                "url": "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260129/wfjikw/wan-r2v-backgroud5.png"
            }
        ]
    },
    "parameters": {
        "resolution": "720P",
        "ratio": "16:9",
        "duration": 10,
        "prompt_extend": false,
        "watermark": true
    }
}'



## 核心能力（wan2.7系列模型）

### 单图参考（多宫格图）

**支持模型**：`wan2.7系列模型`。

**功能介绍**：输入一张多宫格图（故事板），模型自动识别多宫格布局，生成角色、场景和镜头一致的视频。建议单次**仅传入一张**多宫格图。

**参数设置**：
- `media.type`：设置为`reference_image`（参考图像）。
- `media.url`：多宫格图像的 URL 或 base64 编码字符串。
- `prompt`：当参考素材有且仅有一张图片或一个视频，则可表述为"**参考图片**"或"**参考视频**"。

| **输入提示词**：参考图片 ，3D卡通冒险电影风，角色Q版但材质细腻，动作流畅，色彩鲜明，保持角色与森林场景一致，不要加入文字。氛围： 冒险、轻快、神秘、童趣。角色： 小男孩探险家：圆帽、背包、短斗篷。小伙伴：会飞的小机器人，圆形身体，蓝色发光眼。场景： 奇幻森林，巨大树根、蘑菇、藤蔓、藏宝洞口、阳光光束。分镜脚本： 1. 全景：奇幻森林里高大树木与光束交错，环境神秘明亮。 2. 中景：小男孩拨开藤蔓向前探路。 3. 中景：小机器人飞在他身边，用蓝光扫描前方。 4. 特写：一张旧藏宝图在男孩手里展开。 5. 近景：他露出兴奋表情，眼睛亮起来。 6. 动作镜头：两人跳过树根和小溪，继续深入森林。 7. 中景：藤蔓后方露出一个被苔藓覆盖的宝箱。 8. 特写：宝箱边缘闪出金色光芒。 9. 收束镜头：男孩和小机器人站在宝箱前惊喜对望，冒险感拉满。 |
| --- |
| **输入多宫格图像** | **输出视频** |
| ![banana_storyboard](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/5068146771/p1067239.webp) | |

### 多主体参考+音色定制

**支持模型**：`wan2.7系列模型`。

**功能介绍**：支持传入多个参考图像和参考视频作为主体素材，并可为每个主体独立指定音色，实现多角色同框互动与音色区分。

**参数设置**：
- `media`：参考素材数组。
  - `media.type`：支持 `reference_image`（参考图像）和 `reference_video`（参考视频）。**参考图像 + 参考视频 ≤ 5**。
  - `media.url`：素材的 URL；图像还支持 base64 编码字符串。
  - `media.reference_voice`（可选）：为主体指定音色的音频 URL，推荐与 `reference_image` 或 `reference_video` 搭配使用。
    **音频生效逻辑**：若 `reference_video` 本身包含音频且未指定 `reference_voice`，默认使用视频原声；若同时传入，`reference_voice` 将覆盖视频原声。
- `prompt`：在提示词中指代参考素材，规则如下：
  - 使用"**图1、图2**"指代 `reference_image` 素材，使用"**视频1、视频2**"指代 `reference_video` 素材，英文提示词则写为"**Image 1**"、"**Video 1**"这类标识。
  - 按照`media`数组定义参考素材的引用顺序，图和视频分别计数。

| **输入提示词**：视频1抱着图2，在图3的椅子上弹奏一支舒缓的乡村民谣，并说道："今天的阳光真好。"图1手中拿着一束向日葵，路过视频1，把手中的花放到视频1旁边的桌子上，并说道："真好听，能不能再唱一遍"。 |
| --- |
| **输入图像（图1）** > 参考人物 | **输入视频（视频1）** > 参考人物 | **输入图像（图2）** > 参考物体 | **输入图像（图3）** > 参考物体 | **输入图像（图4）** > 参考背景 | **输出视频（多镜头，有声视频）** |
| ![image](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/5068146771/p1067295.png) **输入参考音色**： | **输入参考音色**： | ![image](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/5068146771/p1067329.png) | ![wan-r2v-object4](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052555.png) | ![wan-r2v-backgroud5](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052556.png) | |

### 多主体参考+首帧控制

**支持模型**：`wan2.7系列模型`。

**功能介绍**：在主体参考基础上加入首帧控制，让画面构图和内容走向更加可控。

**参数设置**：
- `media`：参考素材数组。
  - `media.type`：支持 `first_frame`、`reference_image`（参考图像）和 `reference_video`（参考视频）。
    首帧图像最多1张，参考图像和参考视频至少传入1个，**参考图像 + 参考视频 ≤ 5**。
  - `media.url`：素材的 URL；图像还支持 base64 编码字符串。
- `prompt`：在提示词中指代参考素材，规则如下：
  - 使用"**图1、图2**"指代 `reference_image` 素材，使用"**视频1、视频2**"指代 `reference_video` 素材，英文提示词则写为"**Image 1**"、"**Video 1**"这类标识。
  - 按照`media`数组定义参考素材的引用顺序，图和视频分别计数。
  - 首帧无需在提示词中引用。

| **输入提示词**：俯拍在一个蓝色的星球上，镜头逐渐推进到星球上面给到图1特写，他拿着图2，一边吃着图2，一边说："怎么没人找我来玩呀？" |
| --- |
| **输入首帧** > 参考首帧 | **输入图像（图1）** > 参考主体 | **输入图像（图2）** > 参考物体 | **输出视频** > 以首帧的宽高比生成视频 |
| ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052557.webp) | ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052558.webp) | ![wan2](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052559.webp) | |

## 核心能力（wan2.6系列模型）

**说明**：wan2.7 新增多宫格图生视频、音色定制、首帧控制功能，**推荐优先使用 wan2.7**。

### 多角色互动

**支持模型**：`wan2.6系列模型`。

**功能介绍**：支持最多**5个**角色合拍，生成自然对话和互动，适用于访谈、对话、教学等场景。

**参数设置**：
- `reference_urls`：最多传入 **5个** URL。每个URL可以指向一张图像或一段视频。
  - 图像数量：1～5。参考图可以是人物、物体和背景。
  - 视频数量：1～3。推荐用于人物或物体参考，不建议使用背景或空镜视频。
  - 每个参考素材（视频或图像）仅包含单一角色。
- `shot_type`：推荐设置为`multi`，用于多镜头切换，增强互动表现力；也支持设置为`single`，单镜头固定视角。
- `prompt`：
  - 提示词通过"**character1、character2**"这类标识引用角色。角色顺序与 `reference_urls` 数组一一对应，即第 1 个 URL 为 character1，第 2 个为 character2，依此类推。
  - 还可以通过提示词来指定生成的镜头结构。

| **输入提示词**：character2 坐在靠窗的椅子上，手持 character3，在 character4 旁演奏一首舒缓的美国乡村民谣。character1 对character2开口说道："听起来不错"。 |
| --- |
| **输入视频character1** > 参考人物 | **输入视频character2** > 参考人物 | **输入图像character3** > 参考物体 | **输入图像character4** > 参考背景 | **输出视频（多镜头，有声视频）** |
| | | ![wan-r2v-object4](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052555.png) | ![wan-r2v-backgroud5](https://help-static-aliyun-doc.aliyuncs.com/assets/img/zh-CN/9459060771/p1052556.png) | |

### 单角色表演

**支持模型**：`wan2.6系列模型`。

**功能介绍**：基于参考视频和参考图像中的角色在不同场景中展现完整表演，适用于个人品牌、产品代言、教育培训等。

**参数设置**：
- `reference_urls`：传入1个视频或1张图像。
- `shot_type`：推荐设置为`multi`，用于多镜头切换，增强互动表现力；也支持设置为`single`，单镜头固定视角。
- `prompt`：使用"**character1**"引用参考素材中的角色。

| **输入提示词**：展示最新款智能手表的多功能性和时尚设计。第1个镜头\[0-3秒\] character1在办公室中抬起手腕查看手表，屏幕显示日程提醒。第2个镜头\[3-5秒\] 特写镜头，手表屏幕切换到健康监测界面，显示心率和步数数据。第3个镜头\[5-8秒\] character1在健身房运动，手表自动识别运动模式并开始记录。第4个镜头\[8-10秒\] 手表收到消息通知，character1轻触屏幕查看详情，操作流畅自然。 |
| --- |
| **输入视频character1** > 参考人物 | **输出视频（多镜头，有声视频）** |
| | |

### 生成无声视频

**支持模型**：`wan2.6-r2v-flash`。

**功能介绍**：适用于无需音频的纯视觉展示场景，如动态海报、无声短视频等。

**参数设置**：
- `audio`：若需生成无声视频，必须**显式设置** `audio = false`。
- `shot_type`：推荐设置为`multi`，用于多镜头切换，增强互动表现力；也支持设置为`single`，单镜头固定视角。
- `prompt`：传入一个参考素材时，使用"character1"引用角色。

| **输入提示词**：character1一边喝奶茶，一边随着音乐即兴跳舞。 |
| --- |
| **输入视频character1** > 参考人物 | **输出视频（无声视频）** |
| | |

## 如何输入参考素材

### wan2.7系列模型

参考图像、视频和音频均传入`media`数组。

#### 输入图像
- **首帧数量**：首帧（`media.type=first_frame`）最多1张。
- **参考图像数量**：参考图像（`media.type=reference_image`）最多5张，同时满足**参考图像 + 参考视频 ≤ 5**。
- **输入方式**：
  - 公网URL：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.png。
  - 临时URL：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.png。
  - Base64 编码字符串：遵循 `data:{MIME_type};base64,{base64_data}` 的格式，其中：
    - {base64_data}：图像文件经过 Base64 编码后的字符串。
    - {MIME_type}：图像的媒体类型，需与文件格式对应。

| **图像格式** | **MIME Type** |
| --- | --- |
| JPEG | image/jpeg |
| JPG | image/jpeg |
| PNG | image/png |
| BMP | image/bmp |
| WEBP | image/webp |

#### 输入视频
- **参考视频数量**：参考视频（`media.type=reference_video`）最多5个，同时满足**参考图像 + 参考视频 ≤ 5**。
- **输入方式**：
  - 公网URL：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.mp4。
  - 临时URL：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.mp4。

#### 输入音频
- **使用限制**：参考音色（`media.reference_voice`）只能与 `reference_image` 或 `reference_video` 搭配使用，为对应主体角色指定音色。
- **输入方式**：
  - 公网URL：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.mp3。
  - 临时URL：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.mp3。

### wan2.6系列模型

参考图像和视频均传入`reference_urls`数组。

#### 输入图像
- **图像数量**：最多5张。
- **总数限制**：图像 + 视频 ≤ 5。
- **输入方式**：
  - 公网URL：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.png。
  - 临时URL：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.png。

#### 输入视频
- **视频数量**：最多3个。
- **总数限制**：图像 + 视频 ≤ 5。
- **输入方式**：
  - 公网URL：支持 HTTP 或 HTTPS 协议。示例：https://xxxx/xxx.mp4。
  - 临时URL：支持OSS协议，必须通过[上传文件获取临时 URL](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)。示例：oss://dashscope-instant/xxx/xxx.mp4。

## 输出视频

- **视频个数**：1个。
- **视频规格**：格式为MP4。详细规格请参见[支持的模型](#适用范围)。
- **视频URL有效期**：**24小时**。
- **视频尺寸**：
  - **wan2.7系列模型**：通过 `resolution` 控制分辨率档位（720P/1080P），通过 `ratio` 控制宽高比（16:9、9:16、1:1、4:3、3:4）。
    - 传入首帧图像时：`ratio` 参数被忽略，输出视频的宽高比与首帧图像近似。
    - 未传入首帧图像时：由 `ratio` 参数指定宽高比，默认为 16:9。
  - **wan2.6系列模型**：由参数 `size` 指定的分辨率决定。例如，当 `size` 设置为 `1280*720` 时，输出视频的宽高比为 16:9。

## 计费与限流

- 模型免费额度和计费单价请参见[万相-参考生视频](https://help.aliyun.com/zh/model-studio/model-pricing#5c3d28ad8a4x8)。
- 模型限流请参见[万相系列](https://help.aliyun.com/zh/model-studio/rate-limit#a729d7b6bar7y)。
- 计费说明：
  - 输入图像不计费，输入视频和输出视频按 **视频秒数** 计费。
  - 模型调用失败或处理错误不产生任何费用，也不消耗[新人免费额度](https://help.aliyun.com/zh/model-studio/new-free-quota)。
- 计费公式**：**`**总计费时长（秒） = 输入视频计费时长（秒） + 输出视频时长（秒）**`。
  - **输入视频计费时长**：上限 5 秒。`单个视频截断上限 = 5秒 ÷ 参考素材总数（参考图像 + 参考视频，首帧图像不计入）`，每个视频按 `min(实际时长, 截断上限)` 计费，多个视频累加。
    - 1 个参考素材：单个视频截断上限 5秒。
    - 2 个参考素材：单个视频截断上限 2.5秒。
    - 3 个参考素材：单个视频截断上限 1.65秒。
    - 4 个参考素材：单个视频截断上限 1.25秒。
    - 5 个参考素材：单个视频截断上限 1秒。
  - **输出视频计费时长**：模型成功生成的视频秒数。

**更多示例：输入视频计费时长计算**

- **输入1个参考素材：单视频截断上限为5秒。**
  - 若为视频：`输入计费时长=min(视频时长，5s)`。
  - 若为图像：免费。
- **输入2个参考素材：单视频截断上限为2.5秒。**
  - 若1个视频+1张图像：`输入计费时长=min(视频1时长，2.5s)`。
  - 若2个视频：`输入计费时长=min(视频1时长，2.5s)+ min(视频2时长，2.5s)`。
- **输入3个参考素材：单视频截断上限为1.65秒。**
  - 若1个视频+2张图像：`输入计费时长=min(视频1时长，1.65s)`。
  - 若3个视频：`输入计费时长=min(视频1时长，1.65s)+ min(视频2时长，1.65s)+min(视频3时长，1.65s)`。
- **输入4个参考素材：单视频截断上限为1.25秒。**
  - 若2个视频+2张图像：`输入计费时长=min(视频1时长，1.25s)+ min(视频2时长，1.25s)`。
  - 若3个视频+1张图像：`输入计费时长=min(视频1时长，1.25s)+ min(视频2时长，1.25s)+min(视频3时长，1.25s)`。
- **输入5个参考素材：单视频截断上限为1秒。**
  - 若1个视频+4张图像：`输入计费时长=min(视频1时长，1s)`。
  - 若3个视频+2张图像：`输入计费时长=min(视频1时长，1s)+ min(视频2时长，1s)+min(视频3时长，1s)`。

## API文档

[参考生视频API参考](https://help.aliyun.com/zh/model-studio/wan-video-to-video-api-reference)

## 常见问题

#### Q：如何在提示词中引用参考素材？

A：引用方式取决于所使用的模型和功能：

**wan2.7系列模型**
- 参考图像通过"**图1、图2**"这类标识指代，参考视频通过"**视频1、视频2**"这类标识指代。英文提示词则写为"**Image 1**"、"**Video 1**"这类标识。
- 图和视频分别计数。顺序与 `media` 数组中同类型素材的顺序一致。
- 若参考素材有且仅有一张图片或一个视频，可简化为"参考图片"或"参考视频"。
- 首帧图像通常无需在提示词中引用。

示例：
```json
{
    "input": {
        "prompt": "视频1在弹吉他，图1手中拿着一束花，路过视频1",
        "media": [
            {
                "type": "first_frame",
                "url":  "https://example.com/scene.jpg"
            },
            {
                "type": "reference_video",
                "url":  "https://example.com/girl.mp4"           // 视频1
            },
            {
                "type": "reference_image",
                "url": "https://example.com/boy.png"             // 图1
            }
        ]
    }
}
```

**wan2.6系列模型**
使用 `character1`、`character2` 这类标识引用参考素材中的角色，顺序与 `reference_urls` 数组一致。

示例：
```json
{
    "input": {
        "prompt": "character2 坐在椅子上弹吉他，character1 走过来说：'听起来不错'",
        "reference_urls": [
            "https://example.com/girl.mp4", // character1
            "https://example.com/boy.png"   // character2
        ]
    }
}
```

#### Q：reference_voice 可以与首帧图像搭配使用吗？

A：**不推荐**。`media.reference_voice` 推荐与 `reference_image`（参考图像）或 `reference_video`（参考视频）搭配使用，用于为对应主体指定音色。
