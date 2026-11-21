# ComfyUI 修复:MiniMax-H3-Image 参考图寻址(<Picture N> 标签)(2026-11-19)

## 一、问题

`/create/drama/workflow/` step3 剧本分解 → 生成**多视图** / **形象照**,
选择 **MiniMax H3 Image 以图编辑**(`minimax-h3-image-edit`)时,
**提交到 ComfyUI 的参考图没有被模型认领**(用户反馈:「参考图的节点没有挂上去」)。

## 二、定位(只读排查,零 GPU)

### 2.1 链路逐段核对:参考图确实进了工作流

| 段 | 位置 | 结论 |
|---|---|---|
| 前端提交 | `workflowStore.character.ts` → `buildGenerateCharacterViewsRequestBody` / `buildGenerateCharacterPortraitRequestBody` | ✅ 带 `referenceAvatarUrl` / `avatarUrl` |
| 模型能力位 | `GET /api/creator/models` 实测(2026-11-19 stable api 日志) | ✅ `minimax-h3-image-edit` → `image_to_image=true`,前端的「图生图」下拉能选中并提交该 id |
| 后端裁剪 | `characters.service.ts::canConsumeReferenceImage` → `model-config.service.getVariantSupports`(按 variant id 精确查) | ✅ `image_to_image===true` → 参考图不被裁掉 |
| 参考图入参 | `image-processing.service.ts` → `input.imageUrls=[头像URL]` | ✅ |
| 上传+连线 | `comfyui-image.adapter.ts` → `uploadImage` → `__IMAGE_1__` → `load_image` → `conditioning.images.image_1` | ✅ |

**实网证据**(扫 `backend/logs/*/api/*/*.log` 里 ComfyUI `/prompt` 提交体):
2026-11-12 ~ 11-14 共 **94 次** `shotlib/h3_image_edit` 提交,每次都带
`load_image`(`shotlib_ref_*.png`)+ `conditioning.images.image_1 = ["load_image", 0]`
——**参考图节点是接上了的**。

### 2.2 真正的缺口:提示词里没有 `<Picture N>`

把上述 94 次提交体里的 `conditioning.inputs.prompt` 抓出来看,参考图说明是:

```
参考图说明：图1为该角色的头像，人物的头部轮廓、脸型、发型与体型比例必须与图1保持一致……
```

**中文序号「图1」,不是模型认识的标签 `<Picture 1>`。**

上游规则(`docs.comfy.org/tutorials/image/minimax/minimax-h3-image`):

> The image editing template sends the source image to the model as `<Picture 1>`.
> Additional images are labelled in order, `<Picture 2>`, `<Picture 3>` … and
> **the prompt addresses each one by its label**.

官方 API 模板(`workflow_templates/templates/api_minimax_h3_image_image_edit.json`,
本地副本 `comfyui-test/pika和minimaxh3图片生成/workflows/minimax_h3_image/minimax_h3_image_edit.api.json`)
的提示词原文就是「Replace the vintage yellow taxi **in <Picture 1>** with …」。

上游节点源码(`comfy_extras/nodes_minimax_h3.py::MiniMaxH3ImageConditioning.execute`):

```python
cond = clip.encode_from_tokens_scheduled(clip.tokenize(prompt, images=vision_images, picture_label="Picture %d: "))
```

- 参考图**无条件**被拼进文本条件(标签 `Picture 1: `)+ VAE 参考 latent;
- 但**提示词是原样编码**的(不像 p-h3-image 那样自动补 `Edit <Picture 1>. ` 前缀),
  提示词里没有 `<Picture N>` → **模型不知道「图1」指的是哪张图,参考图等于没被寻址**。

而本项目**刻意不接官方提示词扩写器**(`updates/2026-11-11-…MiniMax-H3-Image….md` §3.1),
扩写器原本负责把提示词改写成「点名 `<Picture N>` 的参考感知描述」——这一步没人做,
标签必须由厂商层自己补。

> 顺带澄清:官方模板的连线键就是 `images.image_1`(不是 `images.image_0`),
> 本仓库模板与官方一致,连线写法没问题;`TemplatePrefix` 生成 `image_0..image_99`,
> 未提交的槽位是 `None`,`_image_refs` 会过滤掉 → 单张参考图始终是 `<Picture 1>`。

## 三、方案(厂商层自识别,公共层零改动)

铁律:单厂商行为收敛在 `providers/comfyui/` 内,公共层(controller / dto / service /
前端 API 层)不碰。本次改动**全部在 ComfyUI 厂商目录**。

在 `comfyui-image.adapter.ts` 增加「参考图寻址改写」:

1. **判据(自识别)**:工作流里存在 `MiniMaxH3ImageConditioning` 节点且该节点挂了
   `images.image_N` 槽位 → 该工作流按 `<Picture N>` 寻址参考图。
   - H3 **文生图**工作流用的是同一个条件节点但没有 `images.*` 槽位 → 不改写;
   - Qwen-Image-Edit(`TextEncodeQwenImageEdit`)等其它工作流 → 不改写。
2. **改写**:提示词里的中文序号「图1」/「图片2」/「图 3」/「[图片1]」→「`<Picture N>`」。
   - 序号 > 实际挂载张数(图片链路只挂 1 张)时**保持原文**——造出模型找不到的
     悬空 `<Picture 2>` 比留中文序号更糟;
   - 提示词完全没提参考图(头像 / 年龄变体头像链路)→ 补上游默认编辑指令
     `Edit <Picture 1>. `(上游 `PH3_IMAGE_EDIT` 同款写法)。
3. **日志**:命中改写时打 `[图片参考寻址] variant=… 含标签=…`;参考图 >1 张时打
   `[图片提交诊断] … 只挂载第 1 张` 警告(图片链路只上传 1 张,其余不进工作流)。
4. `transformRequest()`(调试视图)与 `process()`(真实提交)共用同一改写函数,
   保持「预览 = 提交」同口径。

改写效果(真实业务提示词):

```
前: 参考图说明：图1为该角色的头像，人物的头部轮廓、脸型、发型与体型比例必须与图1保持一致……
后: 参考图说明：<Picture 1>为该角色的头像，人物的头部轮廓、脸型、发型与体型比例必须与<Picture 1>保持一致……
```

## 四、逐文件改动

| 文件 | 改动 |
|---|---|
| `backend/src/apps/portal/creator/shared/providers/comfyui/comfyui-image.adapter.ts` | 新增 `usesPictureTagAddressing()` / `rewriteChineseReferenceTags()` / `rewritePictureAddressing()` 三个导出函数;`process()` 与 `transformRequest()` 接入改写;新增 `[图片参考寻址]` 日志与多参考图警告 |
| `backend/src/apps/portal/creator/shared/providers/comfyui/comfyui-image.h3image.spec.ts` | 新增 9 条断言(见 §六) |

**未改动**:工作流模板 JSON、`model.json`、公共层 service / controller / dto、前端。
(前端零改动的理由:模型能力位分流已在 `imageModelCapability.ts` 落地,
多视图/形象照下拉只列 `image_to_image` 变体,提交链路本就正确。)

## 五、二次核查

### 5.1 风险点逐条

| 风险点 | 评估 | 处置 |
|---|---|---|
| 误改 Qwen-Image-Edit 的提示词 | 高(共用同一适配器) | 判据绑定 `MiniMaxH3ImageConditioning` + `images.image_N` 槽位;单测断言逐字节不变 |
| 误改 H3 文生图工作流 | 中(同条件节点) | 文生图模板没有 `images.*` 槽位 → 判据为假;单测断言 |
| 中文「图N」误伤正文 | 中 | 全量 grep `backend/src/assets/prompts/drama/`:**模板里没有任何「图N」**,「图1」只出现在运行时拼的参考图说明里;正则只吃「图+数字」 |
| 造出悬空 `<Picture N>` | 中 | 序号 > 实际挂载张数不改写;单测断言 |
| 重复改写(幂等) | 低 | 已含 `<Picture N>` 直接返回;单测断言 |
| 预览/提交两套口径 | 中 | `transformRequest` 与 `process` 共用同一函数 |
| 多参考图只挂 1 张 | 既有 | 保持现状(模板只有 `images.image_1`),补警告日志;模型侧支持 16 张,要放开需另开一条改造 |
| 前端行为 | 无 | 前端零改动 |

### 5.2 影响面(grep 调用方)

- `rewritePictureAddressing` / `rewriteChineseReferenceTags` / `usesPictureTagAddressing`
  均为**新增导出**,只被 `comfyui-image.adapter.ts` 自身与 spec 调用;
- `transformRequest` 改了 `prompt` 字段的取值:原 `request.input.text` → 改写后的文本。
  调用方只有适配器内部与 spec(`transformRequest` 的用途是「调试/预览请求体」,
  与 `process()` 保持同口径是正向修复);
- `process()` 内 `refImage` 提取位置前移(只读字段,无副作用),其余逻辑顺序不变。

### 5.3 独立验证

- `npx jest src/apps/portal/creator/shared/providers/comfyui` → **17 suites / 316 tests 全绿**
  (新增 9 条:`comfyui-image.h3image.spec.ts` 19 → 28 条);
- `npx tsc -p tsconfig.build.json --noEmit` → **exit 0**;
- 真实业务提示词跑 `transformRequest` 实测:改写后含 `<Picture 1>`,文生图变体逐字节不变
  (临时探针 spec 已删除)。

## 六、新增断言清单(`comfyui-image.h3image.spec.ts`)

1. 以图编辑工作流按 `<Picture N>` 寻址;
2. 文生图工作流不按 `<Picture N>` 寻址;
3. 「图1」→「<Picture 1>」,且不残留中文序号;
4. 没提参考图 → 补 `Edit <Picture 1>. ` 前缀;
5. 已含 `<Picture N>` 不重复改写(幂等);
6. `[图片1]` → `<Picture 1>`(与视频链路同口径);
7. 序号超出实际挂载张数 → 不改写(不造悬空标签);
8. Qwen-Image-Edit 提示词逐字节不变;
9. H3 文生图工作流提示词逐字节不变。

## 七、遗留 / 待用户验证

1. **真实出片必须由用户在 dev/build 环境实测**(改的是后端 → 需用户重启服务;
   本次未重启任何进程)。4MP 单张冷启动约 15 分钟(权重首次加载),常驻后快很多。
2. **提示词语言**:H3-Image 官方读的是「详细英文 caption」,本项目送的是中文长模板,
   是否吃得住仍需实测(该项在 `updates/2026-11-11-…` §六.3 已记录,本次未处理)。
3. **相邻既有问题(非本次范围)**:「重新生成单张全身照/形象照」(`/fullbody/:index`)
   请求体里**没有参考图字段**,任何图生图变体(不止 H3)在该入口都会拿到
   `NO_REFERENCE_IMAGE` 400。要修需先定产品口径(用头像当参考?用上一张多视图当参考?),
   另开一条改造。
4. 多参考图(H3 支持 16 张):图片链路目前只挂 1 张,要放开需在模板里加
   `images.image_2..N` 槽位 + 业务层按 `reference_image_max_count` 传多图。

> 服务由用户自行重启(dev.sh / build.sh),本次未重启任何前后端进程。
