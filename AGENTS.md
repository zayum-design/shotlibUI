# AGENTS.md — opencode 铁律记录

> 创建：2026-11-26。本文件是 opencode 的铁律清单记录，**事实源为 [CLAUDE.md](./CLAUDE.md)**——
> CLAUDE.md 铁律更新时须同步到此处；两者冲突时以 CLAUDE.md 为准。

## 全局铁律（来自 ~/.claude/CLAUDE.md）

### 开发铁律：二次核查
所有代码开发（新功能/修 bug/重构）在实施或提交前，必须对改动做二次核查：
1. 逐风险点评估是否引入新 bug（边界条件/竞态/性能/内存）；
2. 逐一确认对现有功能的影响面（grep 调用方，非目标路径零改动）；
3. 复杂改动需独立验证（单测/日志链路/只读探测），确认零回归才动手或交付。

### 技能安装铁律：新装 skill 必须生成说明文档
- 每当安装任何 skill 时，必须在 `/Volumes/Data/skills/` 新增对应的中文说明文档（`中文功能简述-skill名称.md`，含 `## 作用`/`## 触发时机`/`## 用法`/`## 来源` 四节）。
- 以该 skill 的 SKILL.md 为唯一事实源，安装后先完整读取再写文档；批量安装时逐个校验数量/重名/遗漏/空内容。

### 语言规范
- 所有对话和文档使用中文；代码注释使用中文；技术文档使用 markdown 格式。

## 项目铁律（来自项目 CLAUDE.md「开发要点」，2026-11-26 快照）

1. **会员可自备配置只经 `getMemberEnvValue` 读取（2026-11-26 起）**
   `SAAS_MODE` 开启后会员个人配置（厂商 Key、OSS 六键、COMFYUI_BASE_URL、MINIMAXH3_IR_BACKEND 及连接参数）一律经 `shared/member-env/member-env.context.ts` 的 `getMemberEnvValue()` 读取；禁止在构造函数/doInitialize 把 Key 缓存进单例字段（适配器是单例，并发请求会串 Key——缓存字段一律 getter 化）；新增可覆盖键必须先登记 `member-env.keys.ts` 白名单；IR 缓存签名必须包含影响产物的 IR 配置画像（`resolveIrBackendProfile`）。

2. **厂商隔离（2026-10-23 起）**
   单厂商功能/行为变化一律在 `shared/providers/<vendor>/` 内解决；公共层（controller/dto/service/adapter 路由/前端 API 层/提交请求结构）与单厂商逻辑严格隔离，不得为单厂商特性修改公共层接口。

3. **AI 附件短命地址不得入库（2026-11-21 起）**
   大模型返回的图片/视频/音频地址都是短命签名地址，任何路径不得把原始地址写进 `original_url`/`imageUrls`/分镜提示词 `<ref url>`；必须先经 `AiAssetProxyService.proxyUrl/proxyUrls/transferAssets` 转存为本站 OSS 地址才可入库；导入转存 SSRF 白名单必须覆盖厂商自托管对象存储域名，接入新厂商时同步核查其产物地址是否在白名单内。

4. **ComfyUI 工作流严格照抄厂商官方 JSON（2026-11-21 起）**
   工作流以厂商官方 JSON 为唯一权威，整份复制进 `providers/comfyui/workflows/`；不要手搓节点、不要 `__TOKEN__` 逐个注入；只替换必须变的字段（prompt/seed/时长/文件名前缀），其余一个字节不动；提示词（tags）严格按厂商「提示词规范.md」写，不要自由发挥。

5. **提示词格式必须与目标模型族匹配（2026-11-21 起）**
   同一套提示词不能跨模型族复用（如 ACE-Step 要一句话流 tags，MiniMax Music 3 要结构化 caption）；用错族会拿不到关键维度（实测语音带占比 88.4%、低频缺失）；前端提交前校验族匹配并拦截，后端防呆报错；切换音乐模型后必须重新生成提示词。

6. **任务产物必须落库到 `creator_llm_tasks` 行（2026-11-21 起）**
   产物不能只存在 Bull job 返回值里；worker 完成/失败都要把终态与产物（`response_data`/`resource_urls`/`remoteTaskId`）回写任务行，前端轮询 404 时查行兜底；本机只能有一个 Bull worker 进程组（多实例并发完成时 `removeOnComplete` 会误删刚完成的 job）。

7. **前端表单校验与提交兜底口径一致（2026-11-21 起）**
   确认/提交按钮的 disabled 或必填条件，必须与提交处理函数里的兜底逻辑口径一致；两处口径矛盾表现为「点了没反应」；改任一侧都要同步核查另一侧。

8. **前端新增请求字段必须同步声明 DTO（2026-11-21 起）**
   后端全局 ValidationPipe 开了 `forbidNonWhitelisted: true`，前端多传一个后端 DTO 没声明的字段会直接 400；改任何 `api/*.ts` 请求体前，先确认对应 `@Body() dto` 类里有该字段声明。

9. **AI 改写必须按字段类型注入对应素材画风要求（2026-11-27 起）**
   `POST /api/creator/script/rewrite-prompt`（前端 `PromptAiRewriteButton`）的系统提示词必须带当前项目画风的**对应素材**画风要求：avatar→avatar 素材、fullbody→views 素材、portrait→portrait 素材、scene→scene 素材、prop→prop 素材，controller 按 `KIND_TO_STYLE_ASSET` 映射经 `StylePresetService.resolveStyleAssetTexts(artStyle)` 取素材 md 正向传入 `styleAsset`，注入 `ASSET_PROMPT_REWRITE.md` 模板的画风保留块。改写结果必须完整保留画风要点：**锚点词（三渲二/赛璐璐平涂/写实摄影质感/低饱和等）严禁遗漏或同义替换、置于事实描述之后、禁新增其他风格词、事实描述一字不删**。非图片类 kind（voice/global/firstFrame/lastFrame/firstLastFrameVideo/shot）在映射表外 ⇒ styleAsset 为空、模板块自动移除；**新增图片类 kind 时必须同步登记该映射表**，否则新字段的改写结果会丢失画风锚点（与「头像出衣服」同源的画风漂移问题）。

## 运维铁律（2026-11-26 部署实践新增）

10. **部署脚本禁用「ssh 双引号内嵌 nginx 配置」**
    含 nginx 变量（`$host`/`$uri`/`$CERT_DIR`）的配置放进 `ssh_exec "..."` 会经「本地展开 → 远程展开 → heredoc 展开」三层转义，实测两类损坏（变量清空成空指令、`\"...\"` 引号丢失）。一律**本地生成配置文件 → scp 上传 → 远程只执行无变量固定命令**（deploy.sh nginx 段即此模式，复改时不得回退）。

11. **登录态 cookie 必须与页面同域**
    生产为同域部署：前端 `VITE_API_BASE_URL` 必须留空（nginx 在前端域名下把 `/api` 反代到本机后端）。跨子域（api.*）种的 `member_token` cookie 页面 JS 读不到 ⇒ 登录成功后被弹回登录页。`.env.production` 由 deploy.sh 生成，禁止手工填 API 域名。

## 生成链路速查（来自 CLAUDE.md）

前端 `workflowStore.episode.video.ts` → `episodeApi.ts` → 后端 `episodes.controller.ts` → `episodes.service.ts` → `video-processing.service.ts` → `model-sdk.service.ts` → `model-router.service.ts` → `providers/comfyui/comfyui-video.adapter.ts`
