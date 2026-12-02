## 7. 已知坑清单（先读再动手）

1. **assets/bulk 差量软删**：永远提交全池（跨集全部角色/场景/道具），只提交本集会删掉他集行。
2. **idRemap**：`PUT assets/bulk` 对 character / scene / prop 按 **`data.name` 同名合并**——载荷里的新 id 若与既有
   存活行同名，会被并进旧行（`data.id` 也被改写为旧 id），响应 `idRemap` 给出 `新 id → 旧 id`；必须回写实体 id 及全部引用。
3. **角色图片持久化**：strip imageUrl、只留 assetId；展示侧用
   `POST /api/creator/projects/:id/image-assets/resolve {asset_ids:[...]}` 还原 URL。
4. **错误分类禁靠文案**：失败要记录结构化状态（job failedReason / errorDetail），
   「系统繁忙」类笼统文案必须下钻 `.build/backend.log` 或后端日志拿真实堆栈。
   ⚠️ **服务跑在远端机器时本机没有这个日志文件**（见 #44）⇒ 改用 API 返回的 `errorDetail`，
   或请用户到那台机器上捞。
5. **fallback 模型治理**：返回的 modelId 可能与提交不一致，日志记 returnvalue.modelId 备查。
6. **同一片段防重复提交**：重入时先查该片段是否已有 videoUrl 或在途任务，有则跳过。
7. **衍生片段**：index 必须取当前数组长度的唯一大值（防 scene 按 index 匹配互相覆盖）；
   衍生前置幂等必须 assetId+URL+来源视频三齐全，缺一即重截（只凭 assetId 会死锁）；
   'video' 方式的上一视频只能传公网 URL，asset:// 会被火山判 500。
8. **IR 错误处理**：按错误注解「建议」段驱动动作，禁止按原始错误文案关键词分类
   （memory: error-classification-never-by-message-text）；IR 产物禁止人工修正，
   出错只能改输入侧片段提示词（保守修订+2 次上限）或降级不阻断。
9. **同片段视频防重的真实机制（2026-11-26 更正）**：后端 `checkDuplicateVideoTask` 现在**只做核验 + 429，
   绝不修改任务行**——旧版的「陈旧行自愈」已随 2026-11-03 的根治移除，面板上不会再出现那条日志。
   防重两层：① Bull 在途 job（同会员 + 同片段 + 任务名以 `generate-video` 开头）；② 该片段
   `task_type='episode-video'`、`sub_id=片段 id` 的 running / polling 任务行携带的远端 `request_data.videoTaskId`
   仍在跑。命中 ⇒ 429「该片段已有视频生成任务在运行，请等待完成后再试」⇒ 找回在途任务接着等，不要重提。
   agent 建 llm-tasks 行**务必带 `sub_id=片段 id`、`task_type='episode-video'`**，拿到远端 id 后回写
   `request_data.videoTaskId`。
10. GB 级产物：合成视频走直链下载，不要整段读进内存。
11. 执行期间**不要 UPDATE 库里的活跃字段**（开着的前端会把内存旧值写回覆盖），
    一切状态变更走 API。
12. **项目列表要翻页**（续作）：后端 drama+instant 合并后统一分页，默认 pageSize=20，
    只取第一页会漏项目（`project.service.ts getProjects`）。
13. **项目列表有服务端缓存**（续作）：新建的项目可能不在首屏列表里
    （`project-sync.cache.service`）；用户点名的项目找不到时，先直读
    `GET /api/creator/projects/:id/data?category=drama` 验证项目是否真实存在。
14. **`projects/:id/data` 是双层**（续作）：字段在 `data.projectData.data`，
    取错层会「继承到空模型/空风格」。
15. **剧本是多行**（续作）：每次保存新增一行，取 `created_at` 最大的一行（别只取第一行）。
16. **角色按集过滤、场景道具不过滤**（续作）：角色按 `activeCharacterIds` 过滤
    （字段缺失→回退全池）；场景/道具是项目级全量（pilot 同口径，别自创过滤）。
17. **形象照 ≠ 头像**（续作）：步骤 6 完成判定看 `fullBodyImages`（形象照），
    不是 `avatarImages`。
18. **instant 项目不适用**（续作）：即时创作项目数据在另一套表，pilot 14 步跑不了，
    选中时如实说明。
19. **可见列表口径**（续作）：进度判定一律用 `episodes.filter(e=>!e.deleted)`；
    pilot 页面自己的 deriveProgress 用全量 `every`（含 deleted），只影响页面显示差异。
20. **续作不重做已有产物**（续作）：已有视频/图/剧本默认跳过；重做只限用户点名的对象。

### 2026-11-16 新增（近期升级带来的坑）

21. **片段分解的请求体字段必须过滤**：`POST /api/creator/episode/generate` 是强类型 DTO +
    全局 `forbidNonWhitelisted` ⇒ 完整实体（gender/imagePrompt/avatarImages/…）**直接 400**
    （实测 27 个多余字段）。只传 `characters{id,name,description,age,avatarUrl,fullBodyUrl}` /
    `scenes{id,name,description,imageUrl}` / `props{id,name,description,imageUrl}`。
22. **片段分解必须分批**：密度复原后一集 20-36 片段 ⇒ 整集一次调用 15-23 万 tokens
    （32k 模型必炸）。按 `【片段节拍N】` 切批（实际每批 2 或 3 拍，取值见步骤 11 的表），逐批调用后
    `mergeBatchEpisodes` 合并（**必须重排 index + 重写 title 序号**）。每批都要查 `truncated`（坑 #88）。
23. **`batchIndex` / `prevBatchEnding` 需后端 rebuild 才在队列路径生效**（2026-11-16 已补齐
    processor 与 service）；未 rebuild 时每批都接「上集结尾」⇒ 批次边界画面断裂。
24. **episode 级对白上限是 60 字（三模式统一），不是 35**：35 是 2026-11-15 第五轮中间值，
    用 35 会把每个正常片段误报成「超容量」。（旧的「故事短片 50 字」随 2026-11-29 三模式提示词隔离作废：
    电影叙事 / 氛围影像只有 60 字这个物理上限，**没有对白密度下限**。）
24之二. **拿付费短剧的口径去判电影叙事 / 氛围影像**（2026-11-29 三模式提示词完全隔离后的头号坑）：
    电影叙事一拍只出一个片段、整集可以三到五成节拍没有对白；氛围影像默认零对白、可以全片无人——
    这些都是**设计**，不是「模型没吃透密度」。按付费短剧标准（每拍 70-110 字、开场钩子、集末悬念）
    去判并触发重写，会把电影 / 氛围剧本改回对白密集的短剧。审阅 / 重写前先读项目的 `creationMode`。
25. **清空片段要显式 `episodesIntent:'clear'`**：`episodes: []` 现在是**空操作**（保留），
    沿用旧写法会以为删了其实没删。
26. **409 重试前必须刷新版本号并自证载荷归属**：拿旧版本连撞 3 次必然失败；
    把别集载荷写进本集会毁掉那一集。
27. **项目/分集数据是整列替换**：白名单字段漏一个 = 物理删除（`sceneModel/eraModel/voiceModel/
    audioAssets/previousEpisode*` 这类「本端不管理但别人写过」的字段**必须原样回写**）。
28. **剧本资产用单行 upsert**（`PUT /projects/:id/assets`），不要用 `assets/bulk` 追加行
    ⇒ 否则一集多行剧本，PC 端可能读到旧剧本。
29. **解析产出的实体 id 必须 UUID 化**（后端主键 `@IsUUID()`），并同步改写关系网里的角色 id 引用。
30. **IR「要不要重做」只有后端一个权威**：禁止用本地 prompt 签名判断；
    pilot 页面是逐片段 `preprocess`（一次调用即返回，不循环查缓存）；若要用批量 `check-cache`，
    整批只发**一次**——逐片段循环调会撞 100 次/分钟全局限流（按 IP）⇒ 429 ⇒ 调用方静默降级 ⇒ 重复 IR。
31. **IR 预热要 await 完成再提交视频**：不等 ⇒ IR 在提交内串行同步跑，每段阻塞 2-3 分钟。
32. **远端 taskId/jobId 必须回写后端 llm-tasks 行**：不回写 ⇒ 同片段重复提交不被拦（重复计费）
    + 刷新后成片拿不回。
    ⚠️ **2026-11-21 起 `request_data` 是「合并」语义**（不再是整列替换）⇒ 只回写
    `{videoTaskId, jobId}` 即可，不必先 GET 全量 metadata（旧口径已作废）。
    ✅ 队列 404 时改查 `GET /api/creator/llm-tasks/:id`（按 id 查单条）拿终态。
33. **删集后资产池要重拉**：`DELETE /drama/episodes/:id` 会连带软删「本集独占且无人引用」的
    角色/场景/道具/图片/视频 ⇒ 它们从 `assets/list` 消失；用删除前的内存池 bulk 保存会把它复活。
    ⚠️ **2026-11-21 起更危险**：`assets/bulk` 现在**能复活软删行**（查询去掉了软删过滤）
    ⇒ 用旧内存池 bulk 会把被回收的行**真的复活**；同轮修复后，删集时「本集独占且无人引用」
    的资产现在会**真的被回收**（存活引用扫描已排除本集自己的快照）。
34. **每集开始前重拉分集清单建 episodeIdMap**：`episode_number` 是可变序号，后端 reorder 会整体平移；
    新建分集必须以后端清单为准取号（`max(后端清单集号)+1`）——同号创建接口是**幂等**的
    （会返回旧行 ⇒「新建」变成打开旧集、旧数据整份复活）。
    ⚠️ **2026-11-21 起多一个理由**：agent 用**陈旧 episodeId** 写某集收到 **404** ⇒
    前端会把该集登记为 confirmed-gone 并**从清单里剔除** ⇒ 用户端那一集会「消失」。
    ⇒ 重入时**先重拉分集清单与 episodeId**，再动任何写操作。
35. **提交视频前核对片段 id 仍存在**：批量队列续跑不校验片段 id，可能向 ComfyUI 提交真实计费任务。
36. **后端不钳制单镜时长与对白占比**（只钳制总时长）⇒ 这两项要 agent 自检。
37. **非人类角色 `gender:"不适用"` 时后端角色行正则不匹配 ⇒ 参考图绑定校验整段跳过**
    ⇒ 自检时要看这类角色的参考图是否真的提交了。
38. **审阅链的角色清单字段极窄**：`script/review` 的 `characters[]` 只认
    `name/age/gender/description`，**多传 `id` → 400**，`age` 传数字 → 400。
39. **审阅链的异步路径（2026-11-16 已修）此前丢 `creationMode` 与 `characters`**：
    ⇒ story/mood 项目的审阅/修改被套 drama 口径、角色覆盖检测整体失效。
    已随本轮补齐（controller 入队 + processor 透传）⇒ **需 rebuild 后端才生效**。
40. **头像端点一次只出 1 张**（后端写死 `numImages: 1`；`count` 只属于形象照端点）
    ⇒ 多候选靠多次调用（可并行），别指望一次请求拿 4 张。
41. **头像候选必须全部保留**：pilot 载入项目时若把候选裁到「只留最后一张」，
    用户投中的那张就会消失（2026-11-16 已改口径为保留全部候选）。

### 2026-11-16 新增 · 服务跑在局域网另一台电脑（remote BASE）

42. **BASE 连通 ≠ 连对了机器**：本机 3001 常常也在跑，curl 通了不代表连的是用户说的那台
    ⇒ 必须用 `GET {BASE}/api/creator/mobile/qr-host` 的 `host` 比对（§0.2）。这是本组最易中招的坑。
43. **端口不能按环境表硬套**：另一台机器上后端可能是 3101/8080/80；**端口以用户给的为准**，
    前端端口另行探测/询问（§0.1.2）。
44. **本机文件系统假设失效**：`backend/dist/...` 的 mtime 比对（§0.5.2）、`.build/backend.log`
    堆栈下钻（坑 #4）、用 sucrase 转译本地源码——这些**只在服务与仓库同机时**成立。
    远端时：日志要用户在那台机器上捞；转译仍在本机做（口径漂移风险见 #45）。
45. **远端后端与本地仓库可能不是同一份代码**：装配/字段口径以**远端后端实际 DTO** 为准
    （`forbidNonWhitelisted` 的 400 报错就是漂移信号）；不一致时先与用户对齐分支/commit。
    ⚠️ 若**本机根本没有这份仓库**（只把 skill 拷过去了）⇒ 无法转译复用 pilot 源码
    ⇒ 只能按 §5 字段表手写 body，口径风险高，**开跑前明确告知用户并请其确认**。
46. **参考图/视频 URL 必须是模型侧能访问的地址**：`UPLOAD_MODE=oss` 时是公网域名
    （`getPublicUrl` ⇒ OSS 自定义域名，✓ 模型拉得到）；`local` 模式返回的是
    `/uploads/ai-assets/...` **相对路径**，模型侧（ComfyUI / 第三方 API）**拉不到**
    ⇒ 远端或 local 部署必须确认 `UPLOAD_MODE=oss`（或 `UPLOAD_BASE_URL` 指向可公网访问的地址），
    否则表现为「生成成功但参考图无效 / 画面是空的」。
47. **别用本机的 Redis / DB / 进程状态判断远端**：Bull 队列、数据库、ComfyUI 都在**服务那台**机器上；
    本机 `psql` / `redis-cli` / `lsof` 看到的不是目标环境（跨环境查库会查错库，见 memory
    `dev-backend-uses-test-database`）。
48. **前端代理目标要跟着 BASE 走**：前端与后端不在同一台机器时，前端的 `VITE_API_PROXY_TARGET`
    必须指向 BASE 的 host:port（dev.sh / build.sh 默认写死 `http://localhost:<本机端口>`）
    ⇒ 否则前端侧表现为「页面能开但所有请求 502 / 跨域失败」；前端直连后端（`VITE_API_BASE_URL`）
    时依赖后端 CORS 放行该 origin——私网 origin 已放行（`isPrivateNetworkOrigin` 覆盖
    10./172.16-31./192.168./127./localhost/*.local`），开发环境全放行 ⇒ 局域网打开前端不会被拒。
49. **登录走链接授权（2026-11-26）**：全站强制登录，任意非空 token 不再直通。agent 发起
    `POST /api/auth/agent/request` 拿到授权链接与私钥 → 用户在 `{FRONTEND}/agent-auth?auth=<authId>`
    登录并点同意 → agent 凭私钥轮询 `POST /api/auth/agent/:authId/token`，取回与网页登录同口径的会员
    会话（§0.0）。**不向用户要密码**。**数据按会员隔离**：
    换账号 = 换一套可见的项目 / 资产 / 任务，他人资源一律 403 / 404（坑 #84）。
50. **交付链接一律带 FRONTEND 的 host**：服务在远端时写 `localhost` ⇒ 用户在自己电脑上点开是
    自己本机，必然「打不开」；手机/另一台电脑查看用 `qr-host` 的局域网 IP 拼地址。

### 2026-11-17 新增 · 类型候选选择 + 步骤锁定（2026-11-27 起由「预选+二次确认」升级为「近似候选菜单 + 用户逐项选择」）

51. **候选值必须来自真实 id**：五项候选只能取 `GET /api/creator/script/genres` 与
    `GET /api/creator/script/agent-types` 里的 id；自造/臆测 id ⇒ 步骤 4/7/8/11 的风格约束静默
    落空（**不报错**，只是出图风格不对，最难查）。
52. **hint 必须跟着 id 一起落**：`subStyleHint` / `artStylePromptHint` 是**独立字段**，
    漏写不会报错，只是提示词少一层风格约束 ⇒ 选 `subStyle`/`artStyle` 时**同步记下**该项的
    `promptHint`（续作继承时同理，见 §3.2 B 步）。
    ⚠️ **hint 的唯一真源是后端预设 `agent-types.json`**，项目里存的是历史副本；预设升级后
    （如条漫韩漫 2D→三渲二）旧副本会被追加到提示词末尾与新画风契约正面打架 ⇒
    **一律取本次实时拉到的预设值**，不要用项目里的旧副本（pilot 页面载入时也会自愈，
    见 `projectStore.refreshStyleHintsFromPreset`）。
53. **改了 agentType 必须重选子风格/画风**：页面切主风格会清空 `subStyle` / `subStyleHint` /
    `artStyle` / `artStylePromptHint` / `artStyleSystemPrompts` 五项（pilot `StepStyle.tsx` 的 onChange）
    ⇒ agent 侧照抄这个行为，否则会拼出「A 主风格 + B 子风格」的串味提示词。
54. **候选选择只问一次、一次问全**：五个类型的近似候选**汇总成一张编号菜单一次问**（用户报编号
    即可）；不要一项一项问（=5 轮对话，用户会烦），也不要拆成两轮问。附选项（受众/时长上限/技能）
    跟同一轮一起报。⚠️ **用户未报选择前不得落库锁定、不得进入下游**——推荐项只是初始显示，
    不是替用户拍板（2026-11-27 起）。
55. **开着的页面会用内存旧值覆盖选定值**：用户在 agent 落库**之前**就打开了 pilot 页面 ⇒ 页面
    在「下一步」时用自己内存里的默认选项整列写回，把 agent 刚落的推荐/选定值冲掉
    （memory: db-restore-vs-open-frontend / react-stale-closure-writeback）⇒ 用户选定后**再落一次**
    （以最终值为准），并在话术里提示「页面里先按推荐整套显示，选定后以对话里报的为准」。
56. **改前序步骤必须作废下游**：只改值不重跑 ⇒ 剧本/图片/片段/视频口径分叉（典型症状：
    改了画风但角色图还是旧画风）。作废矩阵见 §4 步骤 0.5「改前序的作废矩阵」；
    清片段必须显式 `episodesIntent:'clear'`（§5.1）。
57. **agent 与页面的步骤门控要同口径**：pilot 页面用 `maxReachedStep` 禁用
    `i > maxReachedStep + 1` 的步骤；agent 跳步 ⇒ 页面把「已跑过的步骤」显示成不可点、
    把「没跑的」显示成可点（用户一脸问号）。agent 侧铁律 #16 就是为此存在。
58. **续作模式不做候选选择**：五个类型一律继承并直接锁定（用户上次已选定），只在
    `subStyleHint`/`artStylePromptHint` 缺失时补齐，并在报告里注明「hint 为补齐值」。

### 2026-11-17 新增 · 形象照命名与「人物多视图」错位

59. **`/views` 返回的 `fullBodyUrls` 是「多视图」不是「形象照」**：字段名带 fullBody 极易误导，
    但它是 16:9 三视图拼图 ⇒ 必须写进 **`multiViewImages`**；写进 `fullBodyImages` ⇒
    清单把它当可用形象照列出来（「可用形象照: 人物多视图」）⇒ 片段标注【形象照:人物多视图】
    ⇒ **视频参考图用的是多视图**（2026-11-17 实测：穆生/丑狐/刘爷三个角色的 fullBodyImages
    里就躺着 name='人物多视图'、isPortrait=false 的条目）。
60. **形象照命名三要素**：`<角色名称>-<描述照>`；**非空**（空名被清单过滤 ⇒ 退化成多视图托底）、
    **以角色名开头**（解析层 `portraitMap` 是**全局按名字**索引，先到先得 ⇒ 通用名
    `形象照1` 会让所有角色撞名、绑到别人的图）、**以「照」结尾**（与存量真实数据一致）。
    ⚠️ pilot 页面「添加形象照」的**默认名恰恰是 `形象照N`**——页面生成的靠人手动改名；agent 生成的必须自己起名。
61. **形象照写错不会报错**：只会在成片里变成「人物多视图」⇒ 步骤 6.7 落库后**必须读回自检**
    （`GET projects/:id/assets/list?categories=character`）：`fullBodyImages` 非空、
    每条 `isPortrait===true`、name 合规；不合格就修（改名不用重出图，缺图才重生成）。
62. **存量错位条目会自愈，但解析层故意不动**：清单层已过滤 `isPortrait===false`
    （`workflow/utils/episodeAssets.ts`）⇒ **重新分解片段**后清单里不再出现「人物多视图」；
    解析层/装配层**不改**——存量片段提示词里的【形象照:人物多视图】仍要绑到那张图，
    改了会**丢参考图**（画面变差）。
63. **形象照缺失是硬失败**：步骤 6 的完成判定 = 全部角色 `fullBodyImages.length>0`；
    缺一个不能进步骤 7。**不要拿多视图顶替**（多视图是 16:9 拼图，作为参考图质量远低于 3:4 形象照）。

### 2026-11-16 新增 · 故事背景 / 关系网空白（项目数据被整列覆盖）

64. **`PUT projects/:id/data` 是整列替换**（后端 `saveProjectData` 直接覆盖 `data` 列）：
    任何一次只带少数字段的写入，都会把**没带的字段物理删掉** ⇒ 步骤 11/12 的
    「项目数据（videoModel）」这种残缺写法，会把 `era`（故事背景）与
    `relationshipNetwork`（关系网）清成 null ⇒ **「故事背景、关系网空白」**。
    ⇒ 一律 read-modify-write 全量（§5.0），写完读回自检。
65. **写项目数据时六个「本步不产生、别人写过」的字段**：`era` / `relationshipNetwork` /
    `sceneModel` / `eraModel` / `voiceModel` / `audioAssets` ⇒ **原样回写**，不要自作主张置 null
    （creator 侧还多一个 `musicPrompts`，按 19 项写时一并带上）。
66. **浏览器开着会反杀**：PC/pilot 页面开着时，它会用自己内存里的旧值整列写回
    （memory: db-restore-vs-open-frontend）⇒ agent 写完项目数据后，提醒用户**刷新页面**；
    否则用户看到的还是旧值（或把 agent 的新值覆盖掉）。
67. **排查这类「字段莫名为空」的标准动作**：查 API 访问日志
    （`backend/logs/<env>/api/<日期>/<时-分>.log` 保留完整请求体），
    按时间顺序看每一次 `PUT /projects/:id/data` 的 body 里该字段的值 ⇒
    谁在第几分钟把它写成 null，一眼可见（本次实测：20:17 有值 → 20:27 变 null）。

### 2026-11-20 ~ 11-22 新增 · 模型能力位 / 资产转存 / 契约变更（40 条移植复审 + 11 篇排障）

68. **视频模型必须带「参考图」能力位**：`videoModel` 必须 `supports.reference_image === true`
    —— pilot 是全能参考路径。`minimax-h3-fl2v` / `pika-h3-flex-fl2v` 的 `reference_image=false`
    ⇒ 参考图全丢（它们 `context_ir=true`，**看着很合适，别被误导**）。
69. **图片模型要按能力位分两个**：pilot 步骤 6/6.7 共用同一个 `imageModel` ⇒ 当 `imageModel`
    只有单一能力位时：用纯 t2i 模型 ⇒ 形象照/多视图**静默丢参考图**（后端只打 console.log）；
    用纯 i2i 模型 ⇒ 其工作流有**强制参考图节点** ⇒ 头像/场景/道具提交即失败。
    ⇒ 锁 `imageModel`（文生图）+ `imageEditModel`（图生图）两个（见启动确认的能力位门禁）。
    ⚠️ **ComfyUI 分组没有双能力模型，但 apiyi（`gpt-image-2.5-*` / `nano-banana-*`）与
    volcengine（`doubao-seedream-5-0-*`）都是双能力（t2i+i2i）** ⇒ 选到双能力模型时
    **单一 `imageModel` 即可**，别硬拆两个（拆了反而画风不一致）。
    ⇒ 一切以 `GET /api/creator/models` 的实际 `supports` 为准，不按分组印象下结论。
70. **`styleHint` 必传（头像 `/avatar`、`/views`、`/portrait` 三处）**：它参与后端「动漫 vs 写实」
    判定（`detectRenderKind(globalPrompt, imagePrompt, styleHint)`）⇒ 漏传时动漫项目的
    **头像 / 多视图 / 形象照都**会掉回写实模板（同一角色两种画风）。是 `@IsOptional()`
    ⇒ 漏传**不报错**，只是画风错。
70b. **`styleSystemPrompt` 是「画风在某一类素材上的独立着重点」，四类各传各的**：
    画风只有一段通用风格词，丢给头像/形象照多视图/场景/道具时四类图各丢一块
    （头像不要求画风的头饰耳饰、形象照不要求年代服饰鞋履手饰、场景不要求年代建筑家具、
    道具不要求年代产物）。四段由后端按 `agentType+artStyle` 派生
    （`GET /script/art-style-hints`），**映射：头像→`avatar`、多视图/形象照→`portrait`、
    场景→`scene`、道具→`prop`**。
    ⚠️ 与 `styleHint` 的分工不能混：`styleHint` 是**单画风通用词**且参与渲染方式判定，
    往里塞子分类段会让整族画风的模板选择集体翻转；子分类段只能走 `styleSystemPrompt`。
    该字段 `@IsOptional()` ⇒ 漏传不报错，只是少了着重点约束。
71. **`script/parse` 必须显式传 `creationMode`**（2026-11-29 起三模式提示词完全隔离）：
    后端按 `creationMode` 路由——`drama`→`drama/`、`story`→`cinema/`、`mood`→`atmosphere/`；
    **不传 ⇒ 按付费短剧（drama）整套提示词处理**（对 story/mood 项目是彻底错配：
    剧本分解会按短剧口径写角色描述与分集纲要）。
    `genre` 一并传，且必须是**所选模式题材库里的 id**（三个库完全隔离：`story` 的题材从
    `GET /api/creator/script/genres?creationMode=story` 取，`mood` 同理；付费短剧库的 id 在新库里无效）。
72. **资产转存失败会静默降级成短命地址**：生成路径 `proxyUrl` 失败 ⇒ 返回原始地址
    （火山 TOS `X-Tos-Expires=86400` ⇒ 24h 后失效）⇒ 库里留下「今天能看、明天死链」的图
    ⇒ 多视图/形象照/道具图**整批**丢失且不报错。
    ⇒ 步骤 6/6.7/7/8 落库后**必须校验图片 URL 主机名**（命中 `*.tos-*.volces.com` ⇒ 重生成）。
    （导入链路的白名单已补上厂商对象存储域名 ⇒ 导入不再丢图；**生成**路径未变。）
73. **分批转译产物必须用最新版**：`episodeBatching.ts` 的 `stripPortraitDescriptions` 曾误伤节拍正文
    （剥掉破折号后的内容 ⇒ **对白与动作整段丢失**），`mergeBatchEpisodes` 曾让批次边界的
    `isDerivative` 恒为 false ⇒ 批次边界首尾帧硬切。⇒ 每次开工**重新转译**，别复用旧 `/tmp` 产物。
74. **409 已无副作用**（2026-11-21：分集数据保存改成单事务、版本先校验）
    ⇒ 「刷新版本号再重试」现在安全；但 **`expectedVersion` 不传 = 不校验** ⇒ 每次都要带。
75. **合成失败是 HTTP 200 + `success:false`**（音轨探测失败会中止合并）
    ⇒ 必须判 `success` 且**判对层级**：未剥层判 `json.data.success`，已剥层判**顶层** `res.success`
    （剥层后 `res.data` 已是 `{videoUrl}` ⇒ 判 `res.data.success` 会把成功误判成失败）。
76. **`overwriteAssetId` 是一图替一图**：`numImages` 保持 1；**以响应返回的 `assetIds` 为准回写**
    （可能是新 id）；类别不匹配 ⇒ 后端静默回退为新建（不会损坏原资产）。
77. **形象照/参考图一律按名字绑定，绝不按下标**：`portrait-index` 是数组下标，跨集会漂移
    （全库实测 29% 解析到别的槽位）；形象照槽位是**跨集共享的一条数组**（用 `episodeNumber`
    标记所属集），9 张上限是**每集**口径。
78. **IR 缓存会「一次性全量失效」**（`VIDEO_NEGATIVES` 加了第 8 条 ⇒ `prompt_snapshot` 逐字比对）
    ⇒ 首轮全量重跑 IR 属**预期**（8~60 分钟），别当成异常反复重试。
79. **IR 质量门加严 + `unrecoverable` 分三类**：环境音段只写 `Room tone.` 之类占位会被拒收重采样；
    `details.unrecoverable===true` 实际来自**三个不同的厂商错误码**，处置各不相同：
    `OPENH3_REFERENCE_IMAGE_UNAVAILABLE`（换参考图/重生成该图）、
    `OPENH3_CONTEXT_BUDGET_EXCEEDED`（**减参考图**或上调 `--max-model-len`）、
    `OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED`（**改输入侧提示词**后重跑）。
    ⇒ 一律不要无脑重试，但别把后两类也当成「不可救」而直接放弃。
    最终 prompt 里「禁止生成背景音乐，但环境音必须要有」出现**两次**（pilot 后缀 + 后端出口）
    ⇒ **属预期**。
80. **首尾帧模式不在 pilot 范围**：`submitVideo.ts` 明示只复刻 reference 装配路径
    ⇒ 片段的 `videoGenerationMode` 固定 `reference_image`；改成 `first_last_frame` 会走
    `POST /episode/:id/video-with-frames`，与 pilot 装配层不匹配。
81. **新增 .md 资产后必须 rebuild + 重启后端**：`nest start --watch` 只拷**已存在**的资产，
    新增 md 不进 dist ⇒ 运行时抛「h3-skill 文件缺失」（音色护栏、音乐模板都会踩）。
82. **陈旧 episodeId 会把分集「搞没」**：用已删除/已平移的 episodeId 写 ⇒ 404 ⇒
    前端登记 confirmed-gone ⇒ 该集从清单剔除。⇒ 重入先重拉分集清单。
83. **重新分解失败时不要发 `episodes:[]` + `episodesIntent:'clear'`**：解析失败就清空会把
    服务端已有片段物理删掉（不可回滚）。⇒ 分解成功后再写片段数据。

### 2026-11-26 新增 · 会员隔离 / SaaS / 手册勘误（对齐 11-22 ~ 11-26 升级）

84. **数据按登录会员隔离，换账号即换一套数据**：项目 / 资产 / 分集 / 任务 / IR 记录都按登录会员过滤。
    - 项目级：他人项目 403「无权操作此项目」；项目不存在 404「项目不存在」；
    - 任务：他人任务 403「无权操作此任务记录」；他人 Bull job 403「无权访问该任务」；
    - 片段级（IR 预热 / 状态 / 详情 / reset / check-cache / export / import、视频任务查询与取消）：
      他人片段一律 404「分集不存在」（不区分「无权」与「不存在」，防枚举）；判属主看**片段数据表**
      （`creator_drama_scene_data.data->>'id'` + `member_id`），视频任务查询 / 取消另认即时创作的**项目 id**。
      ⇒ 片段必须**已落库**才过得了校验：先写分集数据、再做 IR 预热与视频轮询（手册流程本来就是这个顺序）；
    - `GET episode/minimaxh3-ir/logs` 限超级管理员（全局日志含全部会员的提示词）。
    存量数据全在超管 `admin`（uid=1）名下；会员被删除时其项目 / 任务 / 配置会被级联清除，
    在途 token 立即失效（401）。
85. **SaaS 模式下会员严格自备配置，不回退 env**：`GET /api/creator/member-env/settings` 的
    `saasMode` 为真时，28 个键（文本 Key 4 / 图片视频 Key 8 / 语音音乐 Key 2 / 存储上传 7 / ComfyUI 与 IR 7）
    只认会员自己填的值。没填 ⇒ 对应模型 `enabled:false`，或提交即 400：
    `MEMBER_TOKEN_MISSING`（缺 Key）、`COMFYUI_NO_BASE_URL`（缺 ComfyUI 地址）、
    `MEMBER_IR_NOT_CONFIGURED`（H3 视频未选 IR 后端）。都是「非 agent 可解」，停下让用户去右上角「设定」填。
    agent 不调用 `PUT member-env/settings`，不记录 `values` 的值（它是会员的 Key 明文）。
86. **全局限流 100 次/分钟/IP，登录 10 次/分钟**：多 subagent 并行 + 多个轮询循环共用这一个额度，
    很容易撞（429，文案 `ThrottlerException: Too Many Requests`）。对策：token 只登一次并下发、
    单轮询 ≥ 3s、同时活动的轮询 ≤ 2 个、429 退避 ≥ 30s。别和后端的「同片段在途」429 弄混（坑 #9）。
87. **`videoAssembly.ts` 不是零依赖**：它有 2 条值导入（`workflow/utils/dialogueTiming`、
    `shared/utils/characterTokenUtils`），sucrase 转译后残留 `require("@/...")`。§2 的转译清单必须带上这两个
    文件并改写 3 条 require，否则 runner 一启动就 `Cannot find module`。
    另：**sucrase 命令行只接受目录**（`sucrase [options] <srcDir>`），「单文件 + `-d`」的写法直接报错——
    用 §2 给的 Node API 脚本。
88. **片段分解的 `truncated` 是静默残缺**：某批输出超预算、被修复管线裁到最后一个完整片段时，
    `truncated:true` 但任务照样成功 ⇒ 不查就会拿一批缺尾的片段继续出视频。每批必查，为真就把该批切小重跑。
89. **`planVideoSubmit` 漏传 `ratio` 会静默回退 9:16**；`plan` 对象上**没有** `prewarm` 字段
    （IR 预热入参从 `plan.body` 取）。旧手册这两处都写错了。
90. **自建 / 本地推理模型失败不再静默兜底**（2026-11-25）：`selfhosted` / `omlx` 的变体都标了
    `fallback:false`——作为主模型失败时直接抛真实错误（如 `自建文本模型调用失败: fetch failed`），
    不再被换成 deepseek。这是预期行为：如实上报。小上下文自建模型（32768）常装不下片段分解的大
    system prompt（报 `exceeds context`）⇒ 换云端大上下文模型。
91. **HTTP 200 + `success:false` 的端点又多了两个**：`video/capture-last-frame` / `capture-frame` 失败不抛错
    （`{success:false, message}`；`videoUrl` / `projectId` 缺失才是 400）；`GET script/job/:id` 在 job 不存在时
    也是 200 + `success:false`（而 `GET queue/job/:id` 是 404）。⇒ 衍生流程里必须判 `success` 再取
    `data.assetId / data.url`，否则拿 undefined 去建衍生场景。
92. **`assets/bulk` 的三个隐藏语义**（2026-11-26 核实）：方法是 **PUT**、body 是
    `{assets:[{id, category, asset_key, episode_number, data}]}`；① `character/scene/prop` 按
    **`data.name` 同名合并**到旧行并返回 `idRemap`（不回写 ⇒ 后续 id 全部失效）；② 差量软删对
    「仍被任一分集数据引用」的行有护栏，但没被引用的行照删 ⇒ 仍必须带全池；③ 载荷按 id 命中软删行会复活它。
93. **pilot 页面与 agent 的几处行为差异**（照页面写会出错，或页面做不了）：
    ① 页面建项目**写死 9:16**、不传图片档位（= 2K）⇒ 非 9:16 / 4K 的项目不能在 pilot 页面手动续作；
    ② 页面形象照默认名是 `形象照N`、`episodeNumber: 0`（agent 必须按命名规范写、按所属集号写）；
    ③ 页面片段分解**没发** `episodeOutline`（agent 应发），`model` / `videoResolution` 兜底是
    「视频列表第一项 / 480p」（agent 写锁定值）；④ 页面 IR 走**逐片段** `preprocess`，
    批量 `check-cache` 是 creator PC 批量队列的口径；⑤ 页面建分集后「合并预览 / 整集合成」在步骤 13，
    不在步骤 12。
94. **`currentAvatarIndex` 不能当「已确认」信号**：新角色本来就是空 / 0，页面第一张恒显示为当前头像，
    投第一张与没投在数据上无法区分 ⇒ 头像确认与否只认用户的对话回复，读回值只用来取选中下标。
95. **模型列表因人而异**：SaaS 下 `enabled` = 该会员凭证是否齐备。别拿「平台配了哪些模型」的印象去选；
    每次开跑都以**当前账号**的 `/models` 为准，并在报告里写明取数账号。
96. **链接授权的四个坑**（2026-11-26 新增的登录方式，§0.0）：
    ① **账号 = 点同意的那个**——用户浏览器里登着谁，拿到的就是谁；想换账号要先注销再登录目标账号，
       已打开的确认页要**刷新**才会换成新账号；
    ② **在途的授权请求存在后端内存里**——后端重启就丢（轮询得到 `not_found`），重新发起一次即可；
       多实例部署时「确认」与「轮询」必须落在同一实例（当前是单实例）；
    ③ **同意后只有 2 分钟领取窗口**——拿到 `authorized` 要立刻把 `TOKEN` 存进环境变量；agent 进程在这
       2 分钟内被杀还能重取同一份，过了就得请用户重新授权；
    ④ **确认页提示「链接不存在或已过期」**——是这条授权请求过期 / 被处理后清掉了，不是登录失败；
       别让用户反复刷新，重新发起一条新链接。
97. **设定图开关三层判定，带不带 `sheetLayout` 都可能「静默不是新版式」**（2026-11-27 实测：
    生产部署后多视图仍是旧三视图）：后端 `resolveSheetLayout` 要求**三条件同时满足**——
    ① 后端 env `CHARACTER_SHEET_REF=true`（总闸，默认关闭）；② 请求带
    `sheetLayout:"avatar_expressions"`；③ 有参考头像。**任一不满足 ⇒ 静默回退经典版式，
    接口照样 200**。⇒ 步骤 6.7 必须先拉 `GET /character/sheet-ref-enabled` 决定带不带字段；
    带 ≠ 一定生效，**实际版式只认响应回传**（views 看 `data.sheetLayout`、portrait 看
    `data.portraitSheetLayouts[]`），回传了才写 `sheetAssetId` 标记。标记的意义在 workflow PC 端：
    有标记的图装配时免交头像（设定图单张参考）；agent 没写标记也不会坏——pilot 装配已无条件单张，
    只是 workflow 端会对该图走「头像+图」两张的旧方式。

