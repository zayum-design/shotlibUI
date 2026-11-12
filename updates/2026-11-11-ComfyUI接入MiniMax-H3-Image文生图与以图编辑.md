# ComfyUI 接入 MiniMax-H3-Image(文生图 / 以图编辑)(2026-11-11)

## 一、背景与目标

远程 ComfyUI(dev 环境指向的新实例 `http://180.127.11.167:11994`,
ComfyUI **0.45.2** / RTX 4090 48GB / templates 0.11.106)新增了 **MiniMax-H3-Image**
权重,即 MiniMax H3 的图片分支(33.1B DiT,开源权重),**一个 checkpoint 同时覆盖
文生图与以图编辑**,蒸馏到 6 步采样、无 CFG。

本次目标:把**文生图**与**以图编辑**两条链路接进 ComfyUI 厂商层,
与既有 Qwen-Image-2.1 系列并列可选(前端模型下拉自动出现)。

部署记录与工作流来源:`comfyui-test/pika和minimaxh3图片生成/workflows/minimax_h3_image/`
(README + 官方模板转出的 API 工作流 + 校验脚本);
官方文档:docs.comfy.org/tutorials/image/minimax/minimax-h3-image
(采样契约、画布面积、参考图规则)。

---

## 二、服务器实测(只读探测,2026-11-11)

| 项 | 实测值 |
|---|---|
| ComfyUI | 0.45.2(torch 2.15.0+cu132),GPU RTX 4090 48GB |
| 扩散模型 | `minimax_h3_image_pruned_w4a8.safetensors`(12.55GB,w4a8;官方模板的 int8_convrot 21GB 本机磁盘放不下) |
| 文本编码器 | 复用 `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors`(15.69GB,与 H3 视频共用;官方模板写的是 27GB 的 int8_convrot) |
| 图像 VAE | `minimax_h3_image_vae_fp16.safetensors`(1.17GB) |
| 提示词扩写模型 | `qwen3.5_9b_w4a8_gptq.safetensors`(7.34GB)——本项目**不使用**(见 §3.1) |
| 节点 | `MiniMaxH3ImageConditioning` / `ConditioningZeroOut` / `KSampler` / `VAEDecode` / `SaveImage` 全部就位 |

---

## 三、方案与关键决策

### 3.1 不接提示词扩写模型(省 7.34GB 加载 + 几十秒推理)

官方模板在采样前挂了一个 `TextGenerateV2`(用 Qwen3.5-9B 把短提示词扩写成详细 caption,
并挑选画幅比例)。本项目**不接**它:

- 项目侧的图像提示词(角色形象照 / 场景图 / 道具图)本身已经是长而具体的描述,
  扩写模型是"锦上添花",不是必需项;
- 官方文档明确:**官方 t2i 模板默认把扩写器关掉**(提示词原样进模型),我们与官方默认一致;
- 少加载一个 7.34GB 模型、少一次 8192-token 的系统提示词推理
  (本地实测 4MP 冷启动 ~15 分钟,大头就是模型加载)。

需要时可在工作流里补回 `TextGenerateV2` 链路(服务器已装好扩写模型)。

### 3.2 采样契约写死在模板里(6 步 / cfg 1 / euler / simple)

该模型自带 PDD sigma 网格(`MiniMaxH3ImageModelSampling`),**步数改了会掉出蒸馏网格**。
故模板里 `steps=6 / cfg=1 / euler / simple / denoise=1` **写死**,不吃业务侧 `steps`
(模型.json 里同时声明 `steps: 6` 让契约可见)。负向条件用 `ConditioningZeroOut`
(引导为 1 → 没有 CFG 分支 → 不传负向提示词,想避开的元素写进正向提示词)。

### 3.3 画布:按项目画幅派生 + 面积锁 4MP(新增 `target_megapixels`)

模型**按 ~4MP 面积调优**(官方:低于 4MP 效果差,可用区间 4~20MP),
而项目图片链路的默认画布只有 ~0.5MP(16:9 → 960×544)——直接送进去会出糊图。

处理:变体可声明 `target_megapixels`,图片适配器按**业务画幅等比放大**到该面积,
边长对齐 32(模型要求所有边是 32 的倍数)。1 MP = 1024×1024 像素
(官方模板 4MP → 2048×2048,与我们的换算口径一致)。

| 业务画幅 | 基础画布(现有阶梯) | 放大到 4MP 后 |
|---|---|---|
| 16:9 | 960×544 | **2720×1536**(3.98MP) |
| 1:1 | 832×832 | **2048×2048**(4.19MP,与官方 4MP 默认一致) |
| 9:16 | 544×960 | 1536×2720 |

新增能力位语义(与既有 `max_side` 互斥、语义不同):
- `max_side`:长边**上限**,给 Qwen-Image 这类小画布模型提速;
- `target_megapixels`:目标**面积**,给按面积调优的模型用(如 H3-Image)。
  声明了目标面积的变体**不吃长边上限**——两者语义不同,后者由面积单独决定。

### 3.4 画布解析单一事实源(避免"显示与提交两套口径")

图片适配器新增私有方法 `resolveCanvas()`,`transformRequest()` 与 `process()` 共用。
(视频链路刚踩过同类坑:UI 显示 480p、请求不带分辨率、后端按默认画布出 720p。)

### 3.5 以图编辑:参考图走条件节点,不做 VAEEncode+denoise

该模型的编辑语义与 Qwen-Image-Edit 完全不同:
- Qwen-Image-Edit:`VAEEncode(参考图)` + `denoise=0.85` 保留底图结构;
- **H3-Image**:参考图作为 `<Picture 1>` 送进 `MiniMaxH3ImageConditioning` 的
  `images.image_1`,**画布与 latent 都由模型按提示词重新生成**,没有 denoise 概念。

所以本变体的 `denoise` 参数不参与(模板里没有 `__DENOISE__` 占位符,注入值无处可去,
对结果零影响)。

**画幅口径与官方不同(已评估)**:官方编辑模板按**参考图实际尺寸**取画布
(源图 → 缩放到 4MP → GetImageSize);本变体按**项目画幅**取。
取舍:项目里的"扩图/编辑"场景,目标画布就是项目画幅(按参考图尺寸取反而会锁死在旧画幅);
参考图与项目画幅一致时两者等价。已在变体 description 里写明。

参考图**不做预处理**(官方文档:参考图无需准备,ComfyUI 内部自己缩放:
视觉侧 1024 短边、VAE 侧 1024~2048 短边,均在 32 网格上),
故不引入官方模板里的 `ResizeImageMaskNode` 链;也**不引入** `ImageCompare`
前后对比节点(它会多产出一张图,污染上游"一张图一个资产"的资产流)。

---

## 四、逐文件改动

| 文件 | 改动 |
|---|---|
| `providers/comfyui/workflows/minimax-h3-image-t2i.json` | **新增**。文生图工作流(语义节点键:`unet`/`clip`/`vae`/`conditioning`/`negative`/`sample`/`decode`/`save`) |
| `providers/comfyui/workflows/minimax-h3-image-edit.json` | **新增**。以图编辑工作流(多 `load_image` 节点 → `images.image_1`) |
| `providers/comfyui/model.json` | **新增变体** `minimax-h3-image-t2i` / `minimax-h3-image-edit`(`steps: 6`、`target_megapixels: 4`、能力位区分文生图/以图编辑、`negative_prompt: false`) |
| `providers/comfyui/comfyui-shared.ts` | **新增** `scaleCanvasToMegapixels()`(等比放大到目标面积 + 32 对齐) |
| `providers/comfyui/comfyui-image.adapter.ts` | ① 新增私有 `resolveCanvas()`(transformRequest 与 process 共用,含 `target_megapixels` 分支);② 新增 `[图片提交诊断]` 日志(尺寸/面积/目标MP/参考图数),与视频链路的 `[提交诊断]` 同口径;③ `transformRequest` 改走变体感知画布(原先固定 1344 上限) |
| `providers/comfyui/comfyui-image.h3image.spec.ts` | **新增**。19 条断言锁四类不变量(采样契约 / 模型文件 / 语义键 / 画布面积) |

---

## 五、二次核查

### 5.1 风险点逐条评估

| 风险点 | 评估 | 处置 |
|---|---|---|
| 模型文件名写错 | 高 —— ComfyUI 直接 400 拒绝,任务不入队 | 用**服务器实际安装**的文件名(w4a8 + nvfp4_awq),不是官方模板的 int8_convrot;且适配器提交前有 `validateWorkflowModelFiles` 预检,缺文件会给出明确中文错误 |
| 步数被业务侧改掉 | 高 —— 掉出蒸馏网格,画面崩 | 步数写死在模板(不消费 `__STEPS__`),model.json 同步声明 6 |
| 画布低于模型下限 | 高 —— <4MP 效果差 | 新增 `target_megapixels`,画布按画幅放大到 4MP;单测断言 16:9/1:1 的实际尺寸与面积 |
| 参考图静默丢失 | 中 —— 编辑版靠 `load_image` 键触发上传与注入 | 保留既有 `load_image` 语义键 + `__IMAGE_1__` 占位符;单测断言注入后文件名落位、`images.image_1` 连线正确 |
| 多产出一张图 | 中 —— `ImageCompare` 会多产一张 | 不引入该节点;单测断言 SaveImage 数量恒为 1 |
| 既有图片变体受影响 | 高 —— 改了共享适配器 | `target_megapixels` 是**新增可选字段**,未声明的变体走原逻辑;单测断言 Qwen-Image 16:9 仍是 960×544(逐字节不变) |
| 显存/耗时 | 高 —— 33B 模型 48GB 卡,4MP 冷启动 ~15 分钟 | 已在变体 description 写明;`target_megapixels` 可调(8/16MP) |

### 5.2 影响面(grep 调用方)

- `scaleCanvasToMegapixels` 为**新增导出函数**,只被 comfyui 图片适配器调用;
- `resolveCanvas` 为**新增私有方法**,`transformRequest` 与 `process` 两处改用它
  (原 `process` 内联的一段,原 `transformRequest` 用固定 1344 上限——现在两处同源);
- `target_megapixels` 只在 comfyui 的 model.json 内声明,
  公共层(model-config.service / 图片处理 service / 前端)不读该字段 → 零影响;
- 新增的两个工作流模板是**新文件**,不改任何既有模板字节;
- 前端无需改动:图片模型列表来自后端模型列表接口,新变体自动出现
  (`supports.image_to_image` 决定它能否出现在"以图"选择器里,已在 model.json 声明)。

### 5.3 独立验证(真实服务器 + 单测)

**① 零 GPU 工作流校验探针**(末尾挂一个不存在的节点 → 校验必失败 → 不进队列不占 GPU;
真实节点若有错,报错会排在前面先返回):

```
minimax-h3-image-t2i.json  [文生图]   HTTP 400 | 报错节点=[] | ✓ 仅探针报错(真实节点全过)
minimax-h3-image-edit.json [以图编辑] HTTP 400 | 报错节点=[] | ✓ 仅探针报错(真实节点全过)
```

→ 两条整图(含 `MiniMaxH3ImageConditioning` / `ConditioningZeroOut` / KSampler /
VAEDecode / SaveImage,编辑版另含 `images.image_1` 动态槽位)在本机 ComfyUI 0.45.2 上
**逐节点校验通过**。

**② 单测**:
- 新增 `comfyui-image.h3image.spec.ts`:**19 passed**;
- comfyui 厂商目录全量:**16 suites / 271 tests passed**;
- 后端全量 `npx jest`:**45 suites / 589 tests 全绿**;
- `tsc -p tsconfig.build.json --noEmit`:**exit 0**。

**③ 线上模型列表已生效(只读验证)**:
`GET http://127.0.0.1:3001/api/creator/models` 实测返回 **41** 个模型,
`minimax-h3-image-t2i`(t2i=True/i2i=False)与 `minimax-h3-image-edit`
(t2i=False/i2i=True)均已出现在 image 列表 → 前端下拉可直接选中。

---

## 六、遗留与待用户验证项

1. **真实出片必须由用户在 dev 环境实测**:4MP 单张冷启动约 15 分钟
   (大头是 12.55GB 权重首次加载),模型常驻后单张快很多。
   本次只做只读校验,**未提交任何真实生成任务**(会长时间占用用户 GPU)。
2. **画幅与比例**:`target_megapixels: 4` 是保守起点(官方 ~4MP 起、可用到 20MP)。
   48GB 显存可以往上抬(改 model.json 的 `target_megapixels` 为 8/16 即可,无需改代码);
   抬之前建议先在 4MP 下确认出图质量与耗时可接受。
3. **提示词风格**:H3-Image 读的是"详细英文 caption"(官方用扩写器就是这个目的)。
   本项目的中文提示词直接送进去**是否吃得住,需要实测**;
   若效果不佳,两条路:①在模型.json 之外加一层中文→英文 caption 改写;
   ②把官方 `TextGenerateV2` 扩写链补回工作流(服务器已装好扩写模型)。
4. **以图编辑的画幅口径**与官方不同(按项目画幅 vs 按参考图尺寸),见 §3.5;
   若参考图比例与项目画幅不一致,画面会被重构而非保真。
5. **许可提醒**:权重走 MiniMax-H3 Community License,
   授权区域**不含美国、欧盟、英国、韩国**;商用前需确认部署地是否在授权区内。

---

## 七、复现命令

```bash
# 单测
cd backend && npx jest src/apps/portal/creator/shared/providers/comfyui

# 类型检查(排除 spec)
cd backend && npx tsc -p tsconfig.build.json --noEmit

# 零 GPU 工作流校验探针(末尾挂不存在的节点 → 校验必失败 → 不进队列)
```

> 服务由用户自行重启(dev.sh),本次未重启任何前后端进程
> (期间 `nest watch` 因 .ts 改动自动重编译过一次,dist 资源已同步)。
