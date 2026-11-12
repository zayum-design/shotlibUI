# ComfyUI 接入 Pika H3 Flex 参考生视频 / 首尾帧视频模型(2026-11-11)

## 一、背景与目标

远程 ComfyUI 服务器(算力云 `http://xn-e.suanjiayun.com:57965`,ComfyUI 0.39.0 /
RTX 5090 32GB / templates 0.11.106)新增了 **Pika H3 Flex** 模型族:
Pika 在 MiniMax-H3 底模上做的后训练版本,**只以两个 LoRA 适配器**的形式存在
(`pika_h3_flex_fl2va_v1_bf16` / `pika_h3_flex_ref2va_v1_bf16`,各 1.96GB),
底模(H3 ref2va / text encoder / VAE)本来就在,没有重复下载。

官方把 50 步蒸馏到 **6 步**,一次采样同时出画面 + 立体声。本次目标:
**在项目 ComfyUI 厂商层接入 Pika 的「参考生视频」(Ref2VA)与「首尾帧视频」(FL2VA)模型**,
与既有 H3 系列(`minimax-h3-r2v` / `minimax-h3-fl2v`)并列可选,前端模型下拉自动出现。

部署与采样契约来源:`comfyui-test/pika/README.md`、`comfyui-test/pika/*.api.json`、
`comfyui-test/pika/build_pika_h3_flex_workflows.py`。

---

## 二、服务器实测(只读探测,2026-11-11)

| 项 | 实测值 | 探测方式 |
|---|---|---|
| ComfyUI 版本 | 0.39.0 | `GET /system_stats` |
| GPU | RTX 5090 32GB(cudaMallocAsync) | `GET /system_stats` |
| Pika LoRA | `pika_h3_flex_fl2va_v1_bf16` / `pika_h3_flex_ref2va_v1_bf16` 均已装 | `GET /object_info/LoraLoaderModelOnly` |
| 节点 | `ManualSigmas` / `LoraLoaderModelOnly` / `MiniMaxH3ReferenceToVideo` / `GetVideoComponents` / `LoadImage` / `LoadVideo` 全部存在 | `GET /object_info/<类>` |
| `MiniMaxH3ReferenceToVideo` 入参 | `ref_image_size` 选项 `["match","max"]`(默认 match);`ref_images` autogrow max 9;`ref_videos` max 3 | 同上 |
| `BasicGuider` 入参 | **只有 model / conditioning,没有 cfg**(官方模板里的 `cfg:1.0` 在本机是多余键) | 同上 |
| `CreateVideo` 可选 | `audio` ✓ / `codec` 选项 `["none","auto","h264","av1"]` | 同上 |
| `SaveVideo` | `format` 必填,选项含 `auto` | 同上 |
| VAE / UNET | `minimax_h3_video_vae_int8_convrot` / `minimax_h3_ref2va_pruned_int8_convrot` 等均在 | 同上 |

---

## 三、方案与关键决策

### 3.1 落位:厂商层内部,公共层零改动

Pika 跑在同一台 ComfyUI 服务器上,是 ComfyUI 厂商的**模型族**,不是新厂商,
因此全部改动收敛在 `backend/src/apps/portal/creator/shared/providers/comfyui/`:

- 公共层(controller / dto / service / adapter 路由 / 前端 API 层)**一行未改**;
- 前端模型下拉由后端 `model.json` 驱动(`model-config.service.ts` 通用读取),
  新增变体即自动出现,**前端零改动**;
- IR 侧:`supports.context_ir=true` → 走既有 H3 Context-IR 链路。
  本项目 REF2V 模式的 IR 产物是**六段结构**
  (subject_definitions / summary / retention_analysis / detailed_description /
  overall_soundscape / non_diegetic_music),
  与官方 Pika Ref2VA 模板要求的结构**逐段同构**,IR 产物可直接喂给 Pika,无需改写。

### 3.2 帧数换算:Pika 与 H3 标准版取整方向不同(核心坑)

官方帧数公式(`ComfyMathExpression`):

```
max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17
```

等价于「**向上**取整到最近的 17k+5 网格点」(Python 取模非负)。
而本项目既有的 `secondsToH3Length()` 是「**就近**取整 + 夹在 [124, 362]」:

| 秒数 | Pika(官方) | H3 标准版(既有) |
|---|---|---|
| 5 | 124 | 124 |
| 6 | **158** | **141** |
| 15 | 362 | 362 |

两套不可混用(同一时长出片长度对不上官方基线)。处理方式:
新增 `secondsToPikaFlexLength()`(纯函数),适配器按 **model.json 变体声明的
`length_mode: "pika_flex"`** 选用;其余变体不声明该字段 → 走标准版,
**既有 11 个变体逐字节不变**。

### 3.3 画布:走 H3 原生短边(与官方模板一致)

官方 Pika 模板用 `ResolutionSelector(16:9, 0.98MP)` → **1344×768**,
即 H3 原生短边 768。既有标准阶梯 720p 是 1248×704(短边 704 = 原生的 92%)。
沿用变体已有的 `canvas.short_edge_by_resolution` 机制声明:

```json
"canvas": { "short_edge_by_resolution": { "720p": 768, "1080p": 1088, "480p": 480 } }
```

- 720p → `resolveHdSize` 取「标准与原生逐维大者」= **1344×768**(与官方模板一致);
- 480p → 短边 480(832×480);
- 1080p → 1920×1088;
- **键序 `720p` 打头**:该机制在「请求档位不在 map 内」时回退到 `keys[0]`,
  若把 `480p` 放首位,未传分辨率时会兜底到 480p 短边(画布掉一档)。

### 3.4 时长下限设为 5 秒

`MiniMaxH3ReferenceToVideo.length` 的官方提示词写明「trained range is ~124-362」。
Pika 公式对 4 秒给 107 帧(越出训练下限),故本变体 `duration.min = 5`
(= 124 帧,H3 训练下限),max 仍为 15(= 362 帧)。其余变体的 min=4 不动。

### 3.5 采样契约:六步蒸馏,不能沿用 H3 老路径

官方发布的六步配置:`LoraLoaderModelOnly(strength_model=1.0)` +
`KSamplerSelect(lcm)` + `ManualSigmas("1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0")`
+ `BasicGuider`。**底模老路径(`MiniMaxH3SigmaShift` + `BasicScheduler` 20 步)不是 Flex 路径**,
叠加 turbo/lightning LoRA 会崩。工作流模板严格按官方六步契约生成:

- 模板**不含** `MiniMaxH3SigmaShift` / `BasicScheduler` / `__STEPS__`;
- `guider.model` 接的是 **LoRA 之后**的模型;
- 视频与音频解码取**同一次采样**的输出(音画天然对齐)。

### 3.6 `ref_image_size`:先跟官方(match),max 留给 A/B

服务器 tooltip 原文:`match` 保比例把每张参考图缩放到画布面积;
`max` 用参考管线的 2048 短边,**身份一致性最好但慢数倍**。
本变体默认 `match`(官方模板同款、实测 130s/5s),
`max` 需要时改工作流里 `r2v` 节点一行即可 A/B(已在变体 description 里写明)。

---

## 四、逐文件改动

| 文件 | 改动 |
|---|---|
| `providers/comfyui/workflows/pika-h3-flex-r2v.json` | **新增**。Pika Ref2VA 的 API 格式工作流(语义节点键:`unet`/`clip`/`vae`/`audio_vae`/`lora`/`r2v`/`noise`/`sampler_select`/`sigmas`/`guider`/`sample`/`decode`/`decode_audio`/`create_video`/`save_video`) |
| `providers/comfyui/workflows/pika-h3-flex-fl2v.json` | **新增**。Pika FL2VA 的 API 格式工作流(语义节点键同上,但提示词节点是 `i2v`=`MiniMaxH3ImageToVideo`,并多 `load_first`/`load_last` 两个 LoadImage 节点承载 `__IMAGE_FIRST__`/`__IMAGE_LAST__` 占位符) |
| `providers/comfyui/model.json` | **新增变体** `pika-h3-flex-r2v` 与 `pika-h3-flex-fl2v`(启用、`length_mode=pika_flex`、`canvas` 三档、`duration.min=5`、`context_ir=true`、`concurrent_limit=1`) |
| `providers/comfyui/comfyui-workflow.ts` | **新增** `secondsToPikaFlexLength()`(官方帧数公式)+ 注释说明与 `secondsToH3Length` 的差异 |
| `providers/comfyui/comfyui-video.adapter.ts` | ① 新增 `resolveVariantLength()` 私有方法(按变体 `length_mode` 选帧数换算),`transformRequest()` 与 `submit()` 两处改用它(原为两处各写 `secondsToH3Length`,避免分叉);② 新增 `templateUsesSteps` 判定:env `COMFYUI_H3_HD_STEPS` 覆盖**只在模板真的消费 `__STEPS__` 时**生效(Pika 步数写死在噪声表里,覆盖无意义);③ 原生画布日志由「高清版画布已启用」改为「原生画布已启用」并按是否消费 `__STEPS__` 分别打印步数来源(变体无关化) |
| `providers/comfyui/comfyui-video.pika.spec.ts` | **新增**。35 条断言锁四类不变量(帧数公式 / 采样契约 / 模板语义键 / 变体声明)+ 适配器端到端口径 |
| `app/creator/src/shared/components/ui/EpisodeShotListSection.tsx` | IR 能力判定由 `model.includes('minimax-h3')` 改为按 `supports.context_ir` 查模型列表(见 §6.2) |
| `app/creator/src/modules/create/drama/pilot/steps/StepVideo.tsx` | 同上(pilot 版 IR 标识按钮) |
| `app/creator/src/shared/types/index.ts` | `ModelSupports` 显式声明 `first_last_frame` / `context_ir` 两个能力位(此前靠索引签名) |

### 4.1 首尾帧(FL2VA)变体的两点差异

1. **提示词节点不同**:Ref2VA 用 `MiniMaxH3ReferenceToVideo`(六段参考生成结构),
   FL2VA 用 `MiniMaxH3ImageToVideo`(三段结构 + 首行「首尾帧对齐指令行」)。
   本项目 IR 的 FL2V 模式产出的正是这个格式(首行对齐指令行 + 三段),
   与官方 Pika FL2VA 模板要求的结构一致 → IR 产物可直接喂给 Pika。
2. **画布来源**:官方 FL2VA 模板按**首帧图的实际尺寸**取画布
   (`GetImageSize` → 32 对齐),本项目按**所选画幅/档位**取(与既有
   `minimax-h3-fl2v` 变体同口径)。取舍:本项目首尾帧来自项目自身产出
   (片段首帧图 / 上一片段尾帧),比例与项目画幅一致;若强行按首帧图尺寸取画布,
   前端的分辨率档位选择会失效(标 720p 实出别的尺寸)。
   已在变体 description 里写明:首帧与所选画幅比例不一致时需自行核对。


---

## 五、二次核查

### 5.1 风险点逐条评估

| 风险点 | 评估 | 处置 |
|---|---|---|
| 帧数算错(混用两套公式) | 高 —— 6 秒会差 17 帧 | 变体显式声明 `length_mode`,单测锁 5/6/15 秒与全网格不变量 |
| 画布档位回落错误 | 中 —— map 键序决定未传分辨率时的兜底 | `720p` 打头 + 单测断言 480p 短边确实为 480 |
| 参考图槽位没接上 | 高 —— 模板键名错了参考图会静默丢失 | 模板保留 `r2v` 语义键(适配器靠它注入 `ref_images.ref_image_N`);服务端实测带 3 张参考图 + 参考视频槽位的整图校验通过 |
| 音频丢失 / 音画不同步 | 中 —— 视频音频须来自同一次采样 | 模板两个解码节点都取 `sample` 输出 0;单测断言 |
| `BasicGuider` 多传 `cfg` | 低 —— 本机 0.39.0 无此入参 | 模板**不传** `cfg`(默认即 1.0),服务端校验通过 |
| 叠加 turbo/lightning 加速 LoRA 崩 | 低 | 模板只挂 Pika 官方 LoRA,无其它 LoRA 节点 |
| 步数 env 串扰 | 中 —— `COMFYUI_H3_HD_STEPS` 会作用到任何声明 canvas 的变体 | 改为「模板消费 `__STEPS__` 才生效」;Pika 不消费 → 覆盖失效且日志不误导 |
| 首尾帧变体模板族判错 | 高 —— 模板里若混入 `r2v` 键,IR 输入族判 `unknown` → 缓存判定失效 | FL2VA 模板只用 `i2v` + `load_first`,**无 `r2v` 键**;单测断言 `tpl['r2v']` 为 undefined,并由既有 `minimaxh3-ir.model-class.spec.ts` 遍历断言前后端族一致 |
| 首尾帧文件名注入不上 | 高 —— 键名/占位符拼错则首尾帧静默不生效 | 沿用既有 `h3-fl2v` 的 `load_first`/`load_last` + `__IMAGE_FIRST__`/`__IMAGE_LAST__` 约定;单测断言注入后无残留占位符 |
| 非目标路径回归 | 高 —— 改的是共享适配器 | 见 5.2 |

### 5.2 影响面(grep 调用方)

- `secondsToH3Length` 的调用方:`comfyui-video.adapter.ts` 两处(已改为按变体分派)。
  `grep -rn "secondsToH3Length" backend/src` → 仅适配器与 `comfyui-workflow.ts` 自身。
- `length_mode` 字段是**新增可选字段**,仅 `providers/comfyui/model.json` 内声明,
  公共层(model-config.service / 视频处理 service / 前端)不读该字段 → **零影响**。
- `canvas` 机制是既有机制(`minimax-h3-r2v-hd` 已在用),未改实现,只新增两条声明。
- `resolveVariantLength` 是新增私有方法,未变体(`length_mode` 未声明)一律回落
  `secondsToH3Length` → 既有 11 个变体行为逐字节不变。
- `templateUsesSteps` 只影响「声明了 canvas 且设了 `COMFYUI_H3_HD_STEPS` env」的变体;
  既有唯一满足的是 `minimax-h3-r2v-hd`,其模板**确实消费 `__STEPS__`** → 行为不变。
- 新增的两个工作流模板是**新文件**,不改任何既有模板字节。

### 5.3 独立验证(真实服务器 + 单测)

**① 零 GPU 工作流校验探针**(向 `/prompt` 提交「末尾挂一个不存在的节点」的图:
校验必失败 → 不进队列不占 GPU;若真实节点有问题,报错会排在前面先返回):

```
HTTP 400 | 报错节点: []
error.message: Node '__probe_invalid_node__' not found.
```

→ 除故意造的探针节点外**无任何节点报错**,即整张 Pika 工作流在本机
ComfyUI 0.39.0 上**逐节点校验通过**(0.39.0 的 `BasicGuider` 无 `cfg`、
`ManualSigmas` 存在、`MiniMaxH3ReferenceToVideo` 入参齐备)。

**② 带参考媒体的整图校验**:再跑一遍,额外注入 3 个 `ref_images.ref_image_N`
槽位 + 1 个 `ref_videos.ref_video_0` + `ref_video_audios.ref_video_audio_0`
(模拟适配器运行时注入),结果同上——**动态槽位点分键在本机版本被接受**。

**③ 首尾帧整图校验**:同样的探针手法跑 `pika-h3-flex-fl2v`
(首尾帧用服务器 input 目录里官方模板同款 `ref_popart_woman.png` /
`lastP_spin_jump_hole.png`,避开 LoadImage 的「文件必须存在」校验):

```
HTTP 400 | 报错节点: []
error.message: Node '__probe_invalid_node__' not found.
```

→ FL2VA 整图(UNET + LoRA + i2v + 首尾帧两节点 + 六步采样 + 编解码落盘)校验通过。

**④ 队列零占用**:三次探针后 `GET /queue` 中无本次探针的 prompt_id
(HTTP 400 即未入队;队列里原有条目是用户自己的任务)。

**⑤ 单测**:
- 新增 `comfyui-video.pika.spec.ts`:**35 passed**(r2v 23 + fl2v 12);
- comfyui 厂商目录全量:**15 suites / 249 tests passed**(含既有的
  `minimaxh3-ir.model-class.spec.ts`——该 spec 遍历所有 `context_ir` 变体做
  「前后端 IR 输入族一致性」断言,两个 Pika 变体自动纳入:r2v → r2v 族、
  fl2v → fl2v 族,均通过);
- 后端全量 `npx jest`:**41 suites passed / 1 failed / 540 tests passed**。
  唯一失败套件 `project-sync.service.spec.ts`(找不到 `./services/music-project.service`)
  是 **origin/main 存量问题**(该文件在仓库中根本不存在),与本次改动零关系
  (`git status` 显示本次只动 comfyui 厂商目录 3 个文件 + 新增 4 个文件);
- `tsc -p tsconfig.build.json --noEmit`:**exit 0**;
  含 spec 的 `tsconfig.json` 全量类型检查:报错集中在 4 个**存量** spec
  (`minimaxh3-ir.force-reprocess.spec.ts` 14 处 `never` 收窄问题、
  `project-sync.service.spec.ts` 4 处等),**本次改动的文件零类型错误**。

**⑥ 线上模型列表已生效(只读验证)**:
`nest watch` 自动重编译并重启了 dev 后端(非人工重启),
`GET http://127.0.0.1:3001/api/creator/models` 实测返回 **39** 个模型,
其中 `pika-h3-flex-r2v` 与 `pika-h3-flex-fl2v` 均已带全 `supports` /
`duration`(min=5)/`concurrentLimit=1` 出现在 video 列表
→ **前端模型下拉即可选中,无需改前端**。
日志实证:已有一条 `variantId: pika-h3-flex-r2v` 的真实生成任务在跑。

**⑦ 产物(dist)侧的一个坑(已处理,需知悉)**:
`nest watch` 的资源复制对**新建文件**不敏感——本次新增的
`workflows/pika-h3-flex-fl2v.json` 在多次增量编译后**没有被复制进 `dist`**,
而 `model.json` 被复制了(所以变体出现在模型列表、但模板文件缺失,
选该变体生成会报「工作流模板不存在」)。
因 `dev.sh` 与 `build.sh` 共用 `backend/dist`、且当时 dev 后端正有用户的
生成任务在跑(**不重启服务**约定),故未执行整包 rebuild,
改为把该文件按字节一致手工同步进 `dist`(内容与源文件 `diff` 一致)。
用 dist 侧代码直接验证四个模板均可正常装载:

```
pika-h3-flex-r2v → 节点数 15 | r2v: true  | load_first: false
pika-h3-flex-fl2v → 节点数 17 | r2v: false | load_first: true
h3-r2v            → 节点数 15 | r2v: true  | load_first: false
h3-fl2v           → 节点数 17 | r2v: false | load_first: true
```

→ 下次整包 rebuild(build.sh build / dev.sh 重启)会由资源步骤重新复制,
结果与现在一致(源文件已在仓库内)。

**未做(留给用户)**:
真实出片一次(会占用用户 GPU 队列,当时队列里已有用户自己的生成任务),
按约定我方只做只读验证,出片效果与耗时由用户在 dev 环境实测。

---

## 六、IR(Context-IR)链路:后端本来就支持 Pika,卡在前端两处硬编码

### 6.1 现象与定位

用户反馈「选了 Pika 模型,没有 IR 优化」。**逐层排查后确认:后端 IR 对 Pika 一直在正常跑,
缺的是前端把 IR 相关 UI 按模型 id 硬编码过滤掉了。**

后端实证(dev 日志 + IR 缓存表只读查询):

| 证据 | 内容 |
|---|---|
| 适配器 IR 判定 | `[IR判定] model=pika-h3-flex-r2v 策略=写死强制 service=已接入 启用条件=满足`(28 次) |
| IR 服务实际提交 | `[IR提交](skill) 模式=REF2V model=deepseek-v4-pro ... 参考=7张` |
| 后端启动族自检 | `pika-h3-flex-r2v=r2v, pika-h3-flex-fl2v=fl2v`(两个新变体已自动纳入) |
| IR 缓存表(只读查库) | 3 个片段 `model_variant=pika-h3-flex-r2v` / `ir_backend=skill` / **`ir_processed=t`**,`processed_prompt` 5131/6743/6987 字 → **Pika 的 IR 确实产出并落库了** |

后端判定链全部是**能力位驱动**,与模型 id 无关,天然覆盖 Pika:

- `MinimaxH3IrService.isH3IrModel()` = 「provider 是 comfyui」+「`supports.context_ir === true`」;
- IR 输入族 `irModelClassFromTemplate()`(按 workflow 模板的 `r2v`/`load_first` 语义键)与
  `irModelClassFromSupports()`(按 `supports.reference_image`/`first_last_frame`);
- IR 模式(T2V/FL2V/REF2V)由 **IR 输入的媒体角色**推导(`imageRoles` 含 first_frame → FL2V),
  与最终用哪个视频模型无关;
- 前端预热门 `prewarmH3IrItems()` 也是按 `supports.context_ir` 过滤 → Pika 一样预热。

### 6.2 真正的问题:前端两处 `includes('minimax-h3')` 硬编码

| 位置 | 旧实现 | 影响 |
|---|---|---|
| `app/creator/src/shared/components/ui/EpisodeShotListSection.tsx:64` | `episode.model?.includes('minimax-h3') ?? false` | creator PC 版的「**IR 优化详情**」按钮 + 参考图计数整块消失 → 用户看不到 IR,也点不到「手动重新 IR 优化」 |
| `app/creator/src/modules/create/drama/pilot/steps/StepVideo.tsx:160` | `(ep?.model \|\| videoModel \|\| '').includes('minimax-h3')` | pilot 版的 ✅/⚠️ IR 标识按钮不显示 |

**修法**:两处统一改为按**模型能力位** `supports.context_ir` 判定(与后端 `isH3IrModel` 同口径),
不再依赖模型 id 字面量。改完后任何新增的 H3 族模型都自动有 IR UI,不会再漏。

附带把 `ModelSupports`(`app/creator/src/shared/types/index.ts`)里
`first_last_frame` / `context_ir` 两个能力位显式声明出来(此前只靠索引签名),
让「IR 能力位」成为有文档的正式契约。

### 6.3 附带发现(与 Pika 无关,但会让用户误以为「IR 没跑」)

dev 日志里 366 次 `IR 优化阶段超时(>180s)` 全部集中在 **2026-11-11 14:33~15:36**,
且都指向**同一个片段** `2c3c8362-66e6-4ff9-a4cd-e67e13ab2126`:

- 该片段的 IR 产物反复被 **v4 内容质量门**判不合格:
  「画外音结构不完整: 画外音说话子句绑定了可见 `<Subject N>`」、
  「锁定台词未逐字出现在 `<d>` 中」;
- 每次重试约 4.5 分钟(skill 后端改写 + 校验),3 次重试 ≈ 13 分钟,
  远超适配器给 IR 阶段的 **180s 预算** → 提交被判瞬态失败 → Bull 重试 → 循环;
- 该片段的 IR 缓存行 `ir_processed=false`(17:02:53 因提示词变更被前端重置),
  所以每次生成都要重跑并再次超时。

**判定:这是该片段内容(对白/画外音)触发质量门反复失败,与视频模型无关**
——IR 输入(提示词/时长/画幅/参考媒体)完全不含视频模型 id,
同一个片段用 H3 任何变体都会走到同一条 IR 输入、同样失败。
它不是本次 Pika 接入引入的问题,但会让「Pika 没跑 IR」的观感更严重。
处理建议(需用户定夺,未擅自改动):①放宽该片段的 IR 质量门或人工修提示词;
②把 IR 阶段预算从 180s 提到覆盖 3 次重试(≈15 分钟);
③失败时给出「IR 内容质量门未通过」而非笼统的「IR 优化阶段超时」。

---

## 七、分辨率事故核查:「选 480p 却出 720p」(2026-11-11 晚)

### 7.1 现象与证据链

用户反馈:项目 `b0a8f6c8…`(9:16)用 Pika 生成,选的 480p,实际出的是 720p。

| 环节 | 证据 |
|---|---|
| 实际出片尺寸 | 后端提交诊断:`[提交诊断] ComfyUI submit 入口 variant=pika-h3-flex-r2v ratio=9:16 resolution=(未传) 生效档=(默认) 尺寸=768x1344 画布=原生(短边768)` → **768×1344 = 短边 768 = 720p 档** |
| 请求为何没带分辨率 | 前端提交体送的是 `resolution: episode.videoResolution`;该片段此字段为 undefined → `resolution` 未进请求体 |
| UI 为何显示 480p | 分辨率下拉的显示值是 `episodes[0]?.videoResolution \|\| '480p'` —— **纯显示兜底,从不回写片段** |
| 存量证据 | 该项目 21 个片段行里 **5 个没有 `videoResolution` 字段**(旧 H3 模型那批),其余 16 个是 `480p` |
| 后端为何落到 720p | `readVariantCanvasShortEdge()` 在分辨率缺失时回退到 `canvas.short_edge_by_resolution` 的**第一个键**;Pika 的 canvas map 键序是 `[720p,1080p,480p]` → 首键 = 720p |

**结论:显示与提交不是同一个口径。** UI 显示 480p(兜底),请求不带分辨率,
后端按画布声明首键出 720p —— 三处各自"合理",合起来就是"选 A 出 B"。

### 7.2 修复(前端为主 + 后端兜底)

**前端(根因)**:`app/creator/src/shared/utils/videoResolution.ts` 新增
`resolveEffectiveVideoResolution(episodeResolution, model)`,口径与 UI 下拉显示**逐字一致**
(片段值命中模型档位 → 用它;否则 480p;否则模型声明首档);
`workflowStore.episode.video.ts` 的**全部提交与预览请求体**改用它
(首尾帧 / 纯视频 / 参考生视频 三条路径 + 预览体 + 任务面板与命名快照的分辨率),
即「**显示什么就提交什么**」。

**后端(兜底)**:`readVariantCanvasShortEdge()` 新增 `fallbackResolution` 参数;
适配器传入「变体 `supports.resolutions` 声明的第一档」。
请求没带分辨率时,画布落在**用户默认看到的档位**上,而不是 canvas map 的首键。
- Pika:声明首档 480p → 短边 480(未带分辨率时 480×864,不再是 768×1344 的 720p 档);
- 高清版变体:声明首档 720p = canvas 首键 → **行为逐像素不变**(不碰那条"永远走原生画布"的修复)。

### 7.3 画布对照(Pika 9:16,实测自 dist 代码)

| 档位 | 画布 | 短边 |
|---|---|---|
| 480p | 480×864 | 480 |
| 720p | 768×1344 | 768 |
| 1080p | 1088×1920 | 1088 |
| 未传档位 | 544×960 | 544(标准阶梯默认,不再静默 720p) |

### 7.4 影响面与回归

- 前端改动只在 `workflowStore.episode.video.ts` 的**分辨率取值**一处语义,
  其余是同一个表达式的搬移;instant 流程本就"显示=提交"(`item.videoResolution || '720p'`),
  未改。
- 后端改动是 `readVariantCanvasShortEdge` 的**新增可选参数**,不传时行为与原来完全一致
  (既有 spec `comfyui-shared.size.spec.ts` 未改即通过)。
- 回归:`comfyui-video.pika.spec.ts` 新增 3 条断言
  (480p → 832×480;未带分辨率不得落到 720p 画布;高清版未带分辨率仍短边 768),
  comfyui 目录 **15 suites / 252 tests passed**;前端 `tsc -b` 我方文件零错误。

---

## 八、遗留与待用户验证项

1. **画质/身份一致性 A/B(必须由用户在 dev 环境实测)**:
   `ref_image_size` 现为官方 `match`;若角色一致性弱于 H3 标准版,
   把 `pika-h3-flex-r2v.json` 里 `r2v` 节点的 `ref_image_size` 改成 `"max"`
   (参考编码走 2048 短边,慢数倍),单文件单行即可回退。
2. **耗时**:官方实测 1344×768 / 124 帧 ≈ 130s(5090)。本项目 720p 档画布
   与官方一致(1344×768),理论同量级;若本项目实际更慢,先看是不是
   `max_resolution`/并发抢占导致。
3. **服务器指向**:`backend/.env.development` 已由用户指向
   `http://xn-e.suanjiayun.com:57965?api_key=...`(本机 Pika 部署实例),
   `.env` / `.env.stable` 仍指向旧实例,**未改动**(stable 换指向是验收口径决策,不在本次范围)。
4. **本次接了参考生视频(Ref2VA)+ 首尾帧视频(FL2VA)两个变体**。
   服务器上 Pika 的**文生视频**适配器(`pika_h3_flex_fl2va` 亦可跑纯文生,
   官方另有独立 T2V 模板但用的是同一个 fl2va 底模)尚未接入;
   需要时按同一模式补一个变体即可(模板照官方 `pika_h3_flex_t2v.api.json`
   转成语义节点键即可,注意它用的是 `minimax_h3_fl2va_pruned_int8_convrot` 底模)。
5. **许可提醒**:Pika 权重走 MiniMax-H3 Community License,
   授权区域**不含美国、欧盟、英国、韩国**;商用前需确认部署地是否在授权区内。

---

## 九、复现命令

```bash
# 单测
cd backend && npx jest src/apps/portal/creator/shared/providers/comfyui

# 类型检查(排除 spec)
cd backend && npx tsc -p tsconfig.build.json --noEmit

# 零 GPU 工作流校验探针(见 comfyui-test/pika 部署说明同款思路)
#   末尾挂一个不存在的节点 → 校验必失败 → 不进队列;真实节点有错会先报错
```

> 服务由用户自行重启(dev.sh),本次未重启任何前后端进程。
