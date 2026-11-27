# CLAUDE.md — shotlib 开源版开发约定

> **2026-10-18 起重大变化:本仓库已与商业版(`/Volumes/JsProduct/www/shotlib.com`)彻底分离,不再进行 oss-sync 同步。**
> 原"同步白名单/铁律"全部失效——所有文件直接在本仓库修改,不存在"下次同步被覆盖"的风险,
> 也不要再去商业版改代码或修改其 `oss-sync/manifest.json`。

## 项目结构

- 后端:`backend/`(NestJS, creator 应用在 `backend/src/apps/portal/creator/`)
- 前端:`app/creator/src/`(React + zustand,工作流代码在 `modules/create/drama/workflow/`)
- ComfyUI 适配器:`backend/src/apps/portal/creator/shared/providers/comfyui/`(开源版专属,
  环境变量 `COMFYUI_BASE_URL` 指向 ComfyUI 服务器)
- **模拟 ComfyUI 测试厂商:`test-vendor/`**——零依赖 mock 服务器,图片/视频实时渲染
  (画面带提交提示词+生成时间+参考附件),批量/停止/占位测试不用真实 GPU。
  用法见 `test-vendor/README.md`

## 开发要点

- **铁律:会员可自备配置只经 `getMemberEnvValue` 读取(2026-11-26 起)**——`SAAS_MODE` 开启后
  会员在右上角「设定」维护自己的接口 Key/OSS/ComfyUI 地址/IR 后端(严格自备,不回退 env)。
  **厂商 Key、OSS 六键、COMFYUI_BASE_URL、MINIMAXH3_IR_BACKEND 及其连接参数,一律经
  `shared/member-env/member-env.context.ts` 的 `getMemberEnvValue()` 读取**(无上下文自动回退
  `process.env`,行为与旧代码一致);**禁止在构造函数/doInitialize 把 Key 缓存进单例字段**
  (适配器是单例,并发请求会串 Key——缓存字段一律 getter 化);新增可覆盖键必须先登记
  `member-env.keys.ts` 白名单(前端面板/保存校验同源);IR 缓存签名必须包含影响产物的
  IR 配置画像(`resolveIrBackendProfile`),否则不同会员的 IR 缓存互相串用。
- **铁律:厂商隔离(2026-10-23 起)**——涉及单独厂商的功能/行为变化,一律在该厂商文件夹
  `backend/src/apps/portal/creator/shared/providers/<vendor>/` 内解决;公共层(controller /
  dto / service / adapter 路由 / 前端 API 层 / 提交请求结构)与单厂商逻辑严格隔离,
  **不得为单厂商特性修改公共层接口**。厂商行为自识别/收敛于厂商层(如 IR 靠提示词
  引导语标记自识别衍生片段),公共层零改动。
- **铁律:AI 附件短命地址不得入库(2026-11-21 起)**——大模型返回的图片/视频/音频地址
  (火山 TOS、ComfyUI 网关、豆包 TOS 等)都是「短命签名地址」,过期即失效。**任何路径
  (生成/导入/兜底建行)都不得把原始地址静默写进 `original_url` / `imageUrls` / 分镜提示词
  的 `<ref url>`**;必须先经 `AiAssetProxyService.proxyUrl/proxyUrls/transferAssets` 转存为
  本站 OSS 地址才可入库。导入转存的 SSRF 白名单必须覆盖厂商自托管对象存储域名
  (如 `*.tos-*.volces.com`);接入新厂商时,同步核查其产物地址是否在白名单内(否则导入
  时被「非本平台资产地址」拒掉,短命地址漏进库,24h 后多视图/形象照/道具图整批丢失)。
- **铁律:ComfyUI 工作流严格照抄厂商官方 JSON(2026-11-21 起)**——每个 ComfyUI 模型(图片/视频/音乐)
  的工作流以厂商提供的官方工作流 JSON 为唯一权威,直接整份复制进 `providers/comfyui/workflows/`。
  **不要手搓工作流节点、不要用 `__TOKEN__` 占位符逐个注入节点参数**(实测踩坑:音乐链路曾因
  `format.quality` 空串、`steps` 被 clamp 压到 100 等隐蔽偏差,导致音质爆差、频谱质心 661→1936Hz)。
  只替换必须变的字段(prompt / seed / 时长 / 文件名前缀),其余**一个字节不动**。
  提示词(tags)严格按厂商的「提示词规范.md」写(如 ACE-Step 有专门的 6+1 维结构 + 硬规则 +
  官方实测样例),**不要凭感觉写、不要自由发挥**——音乐生成模型的 tags 极敏感,自由发挥的 tags
  (多主奏/不协和摩擦词/具象音效词/缺调式锚点)会直接变成刺耳噪声。
- **铁律:提示词格式必须与目标模型族匹配(2026-11-21 起)**——同一套提示词**不能跨模型族复用**:
  ACE-Step 要「一句话流 tags」,MiniMax Music 3 要「结构化 caption(Global Metadata/Mood/Instruments/
  Vocals/Production)」。用 ACE-Step 的 tags 喂 MiniMax → tags 里没有乐器信息 → 模型拿不到
  `Instruments:` 维度 → **输出只剩人声念白**(实测:语音带占比 88.4%、低频鼓/贝斯仅 5.7%,
  修正后低频升到 28.0%)。前端提交前必须校验族匹配并拦截,后端也要防呆报错——
  **切换音乐模型后必须重新生成提示词**,不能让用户带着旧提示词直接生成。
- **铁律:任务产物必须落库到 `creator_llm_tasks` 行(2026-11-21 起)**——产物**不能只存在 Bull job
  的返回值**里:job 被 `removeOnComplete`/Redis 抖动/多实例误删后,前端轮询 `/queue/job/:id` 拿到
  404 → 弹窗永远 loading、刷新判「已终止」。worker 完成/失败都要把终态与产物
  (`response_data`/`resource_urls`/`remoteTaskId`)回写任务行,前端轮询 404 时查行兜底。
  另:本机**只能有一个 Bull worker 进程组**——Bull 0.x 多实例并发完成时 `removeOnComplete`
  会误删刚完成的 job。
- **铁律:前端表单校验与提交兜底口径一致(2026-11-21 起)**——确认/提交按钮的 `disabled`
  或必填条件,必须与提交处理函数里的兜底逻辑口径一致(如「本地上传」的标题可用文件名兜底,
  则按钮不得强制标题必填)。两处口径矛盾会表现为「点了没反应」——逻辑明明支持兜底,UI 却
  阻止提交。改任一侧都要同步核查另一侧。
- **铁律:前端新增请求字段必须同步声明 DTO(2026-11-21 起)**——后端全局 `ValidationPipe`
  开了 `forbidNonWhitelisted: true`,前端多传一个后端 DTO 没声明的字段,
  会直接 400 `property xxx should not exist`,前端只能看到一句无上下文的报错。
  改任何 `api/*.ts` 的请求体前,先确认对应 `@Body() dto` 类里有该字段声明。
- 历史排障文档在 `updates/*.md`(2026-10-18 前的文档提到"商业版为唯一事实源",该语境已失效)
- 修改建议先看 `updates/` 最新文档,避免重复踩坑
- 生成链路:前端 `workflowStore.episode.video.ts` → `episodeApi.ts` → 后端 `episodes.controller.ts`
  → `episodes.service.ts` → `video-processing.service.ts` → `model-sdk.service.ts`
  → `model-router.service.ts` → `providers/comfyui/comfyui-video.adapter.ts`

## 语言规范

- 所有对话和文档都使用中文
- 代码注释使用中文
- 技术文档使用 markdown 格式
