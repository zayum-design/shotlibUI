# 新服务器(60225)缺 qwen-image 套件 → stable 道具图全 fallback 失败 — 排障与补装 Runbook

> 2026-10-28。stable 环境(:3003/:5177)生成道具图片(任务 2299「结婚证」)报
> 「所有 fallback 模型均失败…最后错误: 模型服务暂时过载」。排查结论:**新服务器
> 60225 从未装过 qwen-image 图片套件**(与 2026-10-22 的 64918 事件同款处境),
> 「过载」是熔断器文案掩盖了真实根因。修复 = 在新服务器补装 3 个模型文件(共 ~16.4GB)。

## 一、根因链

1. **主模型 qwen-image-t2i 走 ComfyUI,预检直接被拒**(`.stable/backend.log`):

   ```
   [ModelRouter] 主模型 qwen-image-t2i 失败: ComfyUI 服务器(http://xn-e.suanjiayun.com:60225)
   缺少模型文件: qwen_image_2.1_Q8_0.gguf、qwen3vl_8b_int8_convrot.safetensors、
   qwen_image_2.1_vae_bf16.safetensors。任务未提交
   ```

   `.env.stable` 指向的 60225 是**纯视频容器**(object_info 实测 18 个模型文件,全是
   MiniMax H3 视频 + qwen3vl_32b VL,无任何 qwen_image 图片模型);对照 62391(28 个
   文件,三个所需文件全在,且 H3 套件是 60225 的超集)。

2. **「模型服务暂时过载」是假象**:首轮失败计入熔断器后 30s 窗口内所有尝试被拒
   (`model-router.service.ts` 统一抛该文案),掩盖真实根因。排障口诀:**见「过载」
   先翻 stdout 日志找 `[ModelRouter] 主模型 xxx 失败` 的首条真实错误**。

3. **fallback 链各模型独立失败原因**(与本次根因无关,仅同步):
   | 模型 | 真实错误 | 性质 |
   |---|---|---|
   | doubao-seedream ×3 | `[VolcEngine] 输入文本包含敏感信息` | 提示词「结婚证」「国徽」触发内容审核 |
   | gpt-image-2.5 ×3、nano-banana ×2 | `[API易] HTTP 403` | API易 key 无权限/欠费 |
   | qwen-image-edit | `图生图模式需要提供参考图` | 文生图请求兜底到图生图模型的候选筛选缺陷(待治) |

## 二、给服务器端 AI 的执行说明(60225 容器)

> 你运行在算家云 RTX 5090 32GB 容器(Ubuntu + CUDA,对外 ComfyUI 网关 60225)上。
> 任务:给本机 ComfyUI 补装 3 个 qwen-image 2.1 模型文件,使文生图工作流可提交。
> 按章节执行,每步有「验收」——**验收不过就停,保存完整报错输出并报告,不要绕过**。

### 0. 硬约束

1. **只新增数据文件**:不改 ComfyUI 配置/端口/进程,**不许重启 ComfyUI**
   (模型目录有新文件后 ComfyUI 按目录 mtime 自动重新扫描,object_info 无需重启即刷新)。
2. 下载共 ~16.4GB,先确认磁盘余量 ≥ 20GB。
3. 下载源用 ModelScope(国内直连快);HuggingFace 直连可能超时,勿用。
4. 断点续传:网络抖动中断后重跑同一命令(`curl -C -`),不要删了重下。

### 1. 前置自检

```bash
# a) 磁盘余量(装文件的分区 ≥ 20GB)
df -h

# b) 定位 ComfyUI 根目录:先看进程,拿不到再用已知模型文件反查
ps aux | grep -i 'main.py' | grep -v grep | head -3
# 若上步看不到路径,用 60225 上必有的 VL 文件反查(models 目录的父目录即 ComfyUI 根):
find / -name 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors' -not -path '/proc/*' 2>/dev/null | head -3
```

**验收**:拿到 ComfyUI 根目录(下称 `$COMFY`),其下存在 `models/unet`、
`models/text_encoders`、`models/vae`(名字可能带 `ComfyUI/models/...` 前缀)。
若目录名不同(如 `models/diffusion_models`),按实际存在的为准并在报告中注明。

### 2. 下载并就位(3 个文件)

```bash
COMFY=<上一步定位的 ComfyUI 根目录>

# 文本编码器 8.7GB → models/text_encoders/(文件名与工作流精确匹配,勿改)
curl -L -C - --retry 5 -o "$COMFY/models/text_encoders/qwen3vl_8b_int8_convrot.safetensors" \
  "https://modelscope.cn/models/Comfy-Org/Qwen-Image-2.1/resolve/master/text_encoders/qwen3vl_8b_int8_convrot.safetensors"

# VAE 0.6GB → models/vae/
curl -L -C - --retry 5 -o "$COMFY/models/vae/qwen_image_2.1_vae_bf16.safetensors" \
  "https://modelscope.cn/models/Comfy-Org/Qwen-Image-2.1/resolve/master/vae/qwen_image_2.1_vae_bf16.safetensors"

# 主模型 GGUF 7.1GB → models/unet/(源文件是连字符命名,必须重命名为下划线,工作流按名精确引用)
curl -L -C - --retry 5 -o "$COMFY/models/unet/qwen_image_2.1_Q8_0.gguf" \
  "https://modelscope.cn/models/unsloth/Qwen-Image-2.1-GGUF/resolve/master/qwen-image-2.1-Q8_0.gguf"
```

**验收**(大小偏差 >5% 即为下载不完整,重跑续传):

```bash
ls -l "$COMFY/models/unet/qwen_image_2.1_Q8_0.gguf" \
      "$COMFY/models/text_encoders/qwen3vl_8b_int8_convrot.safetensors" \
      "$COMFY/models/vae/qwen_image_2.1_vae_bf16.safetensors"
# 预期约:7.1G / 8.7G / 0.6G
```

### 3. 生效验收(不重启)

```bash
# ComfyUI 按目录 mtime 自动重扫;调用 object_info 确认三个文件名出现在选项里
curl -s http://127.0.0.1:8188/object_info | tr ',' '\n' | grep -c \
  -e qwen_image_2.1_Q8_0.gguf -e qwen3vl_8b_int8_convrot.safetensors -e qwen_image_2.1_vae_bf16.safetensors
# 预期 ≥ 3(端口按实际监听口;容器内通常 8188)
```

若 grep 计数 < 3:等 30s 重试一次;仍不过 → 停,报告输出(可能是非标准目录结构,
需宿主方确认放置路径),**不要重启 ComfyUI**。

### 4. 宿主方(本地)最终验收

服务器侧验收通过后,宿主方在 stable 前端(:5177)重试道具图片生成:
- 后端对 object_info 有 5 分钟缓存——若重试仍报「缺少模型文件」,等 5 分钟或重启
  stable 后端(`./build-stable.sh stop && ./build-stable.sh run`)后必过预检;
- 成功标准:任务进 ComfyUI 队列(ComfyUI web 页面可见),1-2 分钟出图。

## 三、留痕

- 文件源核验(2026-10-28):ModelScope `Comfy-Org/Qwen-Image-2.1`(官方,含
  text_encoders/vae)与 `unsloth/Qwen-Image-2.1-GGUF`(主模型 GGUF),三个直链
  HTTP 200 实测可下。
- 历史同款:2026-10-22 64918 实例(见
  `updates/2026-10-22-深度思考流卡死治理….md` 第三节),当时处置是换实例;
  本次 stable 固定用新服务器,改为补装。
