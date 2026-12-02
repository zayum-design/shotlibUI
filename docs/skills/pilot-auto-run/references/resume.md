## 3. 续作模式：打开已有项目继续创作（列项目 → 选分集 → 问下一步 → 可全部托管）

本节是**续作模式**的完整入口流程。**进入前先请用户用项目属主账号完成 §0.0 链接授权与 §0.5 前置检查。**
执行细节全部复用 §4 14 步、§5 分集数据契约、
§2 装配保真、§1 任务面板——本节只定义「怎么找到项目、怎么定位分集、下一步做什么、
要不要托管」。

### 3.1 A 步 · 罗列当前登录会员名下的全部项目

```bash
GET {BASE}/api/creator/projects?status=active&page=1&pageSize=50
```

- ⚠️ **只列得到当前登录会员名下的项目**（服务端按 `member_id` 过滤，缓存 key 也含会员 id）。
  会员体系上线前的存量项目全部挂在超管 `admin`（uid=1）名下 ⇒ 换成普通会员登录看到空列表是
  **正常**的；用户说的「全部项目」如果指的是存量项目，就得先请用户用属主账号授权（§0.0）。
- ⚠️ **必须翻页**：后端把 drama 项目与 instant 项目**合并后统一分页**（默认 pageSize=20，
  见 `project.service.ts getProjects`），只取第一页会漏项目。逐页取到
  累计条数 ≥ `data.total`、或本页返回空为止。query 只认 `status`（`active` / `trashed`）、
  `page`、`pageSize` 三个参数，多传 ⇒ 400。
- 剥层后的形状：`{list:[...], total:N}`（pilot 前端兼容 `items`/`list`/裸数组三种，
  后端实际给 `list`）。
- 过滤 `category==='drama'`（与 pilot 项目列表同口径）。其余项目 **pilot 14 步跑不了**——照样列出来并标注：
  - `type==='instant'`：即时创作，数据在另一套表；
  - `category==='creative'`（2026-11-26 起首页单独一个 Tab 的「创意视频」）：它的 `type` 也是 `script`，
    **判定要看 `category`，不要看 `type`**。

  用户选中时如实说明并请其改选或改走新建模式。
- 每个项目一行（字段全部取自接口，**不得臆造**）：

  | # | 名称 | 集数 | 画幅 | 更新时间 | 项目 id（前 8 位） |
  |---|---|---|---|---|---|
  | 1 | xxx | 3 | 9:16 | 2026-11-03 21:10 | a1b2c3d4 |

  - 集数取项目行 `episode_count`；为 0 / 缺失时用
    `GET /api/creator/drama/episodes?project_id=<id>` 实测条数兜底（缓存字段可能滞后）。
  - 画幅取项目行 `aspect_ratio`（⚠️ pilot 页面固定按 9:16 操作，见「启动确认」第 4 项）。
- **选中规则**：
  - 用户点名（名称 / 序号 / id 前缀）→ 直接命中；**前缀或名称多命中时列出让用户确认，不猜**；
  - 用户说「你选 / 随便 / 最新的」→ 选 `updated_at` 最新的，并报出选了哪个；
  - 用户说「没做完的 / 要接着做的」→ 选**断点最靠前**的那部（按 3.3 C 步逐集推断，
    优先选 `next` 最小且 >4 的项目；全都做完了则选最近更新的）。
    ⚠️ 判断「哪部没做完」要逐项目探进度（读 projectData + 各分集数据），项目多时**按
    `updated_at` 倒序逐个探**，探到第一个有未完成的即用它，不要一次性把全部项目全探一遍；
  - 托管模式下默认「未完成度最高 + 最近更新」，并报出选择理由。
- ⚠️ **列表有服务端缓存**（`project-sync.cache.service`，按 member / status / page / pageSize 缓存）：
  刚建的项目可能不在列表里。用户点名的项目列表里找不到时，先
  `GET /api/creator/projects/:id/data?category=drama` 直读验证——能读到就是项目存在、
  只是列表未刷新，如实告知「列表缓存未刷新但项目确实存在」，照常继续。
  **直读返回 403「无权操作此项目」** ⇒ 该项目属于别的会员（当前授权账号不是属主）⇒ 请用户换属主账号重新授权，
  不要试别的接口绕过；404「项目不存在」才是真的没有。

### 3.2 B 步 · 打开项目（载入项目级数据 + 继承锁定值）

严格复刻 pilot `loadProject`（`pilot/persistence/projectStore.ts`）：**5 个只读请求**
（图片 URL 还原不在这一步，在 C 步选中分集之后才做）：

| 用途 | 请求 | 取值位置 |
|---|---|---|
| 项目全局数据 | `GET /api/creator/projects/:id/data?category=drama` | 剥层后 `res.data = {projectData:{data:{...},version}, episodes:[...]}`；字段在 **`res.data.projectData.data`**（**双层**，直接取 `res.data` 会全 undefined） |
| 画风预设 | `GET /api/creator/script/agent-types` | 会话内缓存一次；用于 hint 自愈（见下） |
| 资产池 | `GET /api/creator/projects/:id/assets/list?categories=character,scene,prop` | 数组，每行 `data` 即实体 JSON，按 `data.orderIndex` 升序 |
| 分集列表 | `GET /api/creator/drama/episodes?project_id=<id>` | 数组，含 `id/episode_number/title/status/updated_at` → 建 episodeIdMap（集号→episodeId） |
| 模型注册表 | `GET /api/creator/models` | 按 type 分组（能力门控唯一事实源；SaaS 下只认 `enabled===true` 的） |

- 资产池分类：`character`→角色（**候选全留**：avatarImages / multiViewImages / fullBodyImages
  **不裁剪**，pilot `trimCharacterImages`（`projectStore.ts`）只把 `currentAvatarIndex`
  夹到合法范围、越界归 0 —— 旧口径「每类只留最后一张」已于 2026-11-16 废除，
  照旧裁剪会让用户投中的头像/多视图/形象照当场消失）、`scene`→场景、
  `prop`→道具。
- **必须还原图片 URL**（pilot `hydrateImageUrls` 同口径，续作模式的关键前置）：
  持久化时角色图片字段被 strip（只留 assetId），`assets/list` 读回来的实体**没有 URL**，
  不还原就没法做步骤 6（头像/多视图/形象照要用参考图 URL）、步骤 7/8、步骤 12 装配。
  收集 assetId：角色三组图片（avatarImages / multiViewImages / fullBodyImages 的 `assetId`；
  **只收本集视图的角色**——按 `activeCharacterIds` 过滤后的那批）
  + 场景 `imageAssetIds` + 道具 `imageAssetIds` + 片段 `firstFrameImageAssetId` /
  `lastFrameImageAssetId` → `POST /api/creator/projects/:id/image-assets/resolve
  {asset_ids:[...]}` → 响应是 `{assetId: {url, thumbnailUrl, status, ...}}` 的 map，
  **取值的 `.url` 字段**（空串=未还原，当作缺失处理，不要拿空串去提交生成）。
- **继承锁定值**（本模式**不再逐项问用户**，全部从已有数据继承）：

  | 变量 | 来源 |
  |---|---|
  | textModel / imageModel / videoModel | `projectData.data.textModel / imageModel / videoModel` |
  | **imageEditModel**（形象照/多视图） | **项目数据里没有这个字段**（pilot 白名单共 18 项，见 §5.0）⇒ 兜底取「**图生图组第一个 `enabled` 的模型**」（`image_to_image===true` 或 `reference_image_max_count>=1`），与 creator 页面 `resolveImageModelForMode`（`shared/utils/imageModelCapability.ts`）的回退一致；**必须在报告里标为「兜底值」** |
  | creationMode / genre / agentType / subStyle / subStyleHint / artStyle / artStylePromptHint / skills / episodeMaxDuration | `projectData.data.*` 同名字段 |
  | aspectRatio | 项目行 `aspect_ratio`（⚠️ pilot 页面固定按 9:16 操作、不读这个值，见「启动确认」第 4 项） |
  | videoResolution | 该集片段 `videoResolution`（**C 步载入分集数据后**取首个非空片段的值）；该集无片段 → 480p |
  | imageResolution（图片档位） | 项目数据里没有 ⇒ 续作时**不传**（与 pilot 页面一致）；用户明确要 4K 才传 `4k` |
  | topic / summary | 该集分集数据 `topic` / `summary` |

  - 缺失 / 为空（老项目）→ 兜底：模型取「`enabled===true` 里 `recommended` 优先，否则该组第一项」；
    其余取 pilot 默认（creationMode=drama、agentType=realism、skills=character/scene/dialogue/plot、
    episodeMaxDuration=15、aspectRatio=9:16）。**兜底项必须在最终报告逐项列出**
    （哪些是继承的、哪些是兜底的），让用户能发现「这个项目原本没存模型」。
  - ⚠️ **继承的模型也要过 `enabled` 与能力位门禁**（2026-11-21 / 11-26）：老项目可能存着
    `reference_image=false` 的 fl2v 视频模型（参考图全丢）或纯文生图图片模型（形象照丢参考图）；
    也可能存着**当前账号用不了的模型**（SaaS 下别的账号填过 Key、这个账号没填 ⇒ `enabled:false`）
    ⇒ 继承后**立刻对照当前账号的 `GET /api/creator/models`**，
    不满足就**换模型并在报告里说明**（这一步属于「模型口径修正」，不是重新选型，不打断用户）。
  - ⚠️ **续作模式不做步骤 0.5 的候选选择**：五个类型一律**继承并直接锁定**（用户已在上次
    确认过；再问一遍是打扰）。继承值缺 `subStyleHint`/`artStylePromptHint` 时，
    按 `GET /api/creator/script/agent-types` 里对应项的 `promptHint` **补齐**（hint 漏写 =
    提示词少一层风格约束），补齐后随项目数据一起落库，并在报告里注明「hint 为补齐值」。
    （pilot 页面载入项目时也会自愈同一份 hint——`projectStore.refreshStyleHintsFromPreset`，
    唯一真源是后端预设 `agent-types.json`；agent 侧写的是同一份口径，两边不打架。）
- 载入完成后报一行摘要：
  `账号 uid / 项目名 / 集数 / 资产池 角色N(有图M)/场景N(有图M)/道具N(有图M) / 继承的模型·画幅·分辨率`。
- ⚠️ **`PUT /api/creator/projects/:id/data` 是全量替换**（后端 `saveProjectData` 直接用
  载荷覆盖 `data` 列，不做字段合并）：续作时写项目数据**必须把 B 步继承到的全部字段
  一起带上**（PROJECT_DATA_FIELDS 白名单：agentType/artStyle/artStylePromptHint/subStyle/
  subStyleHint/skills/genre/creationMode/textModel/imageModel/videoModel/episodeMaxDuration/
  audioAssets/sceneModel/eraModel/voiceModel/era/relationshipNetwork
  ——**pilot 18 项**；creator 的 `workflowStore.storage.ts` 是 **19 项**（多 `musicPrompts`）
  ⇒ **按 19 项写**，`musicPrompts` 也要带上，否则 pilot 页面下一次保存会把它清空），
  只带一两个字段会把其余字段清空（老项目的风格/模型就此丢失）。分集数据
  `PUT /drama/episodes/:id/data` 同理，按 §5 白名单全量写。
  ⚠️ **画风的四段子分类系统提示词（avatar/portrait/scene/prop）不在白名单里、也不要加进去**：
  它是按 `agentType+artStyle` **现算**的派生值（`GET /script/art-style-hints`），
  落库反而多一处"漏带=被整列清空"的风险；每次跑流程现取即可。

### 3.3 C 步 · 列出分集 + 逐集推断进度

对每个分集执行 `GET /api/creator/drama/episodes/:episodeId`
  （不存在 ⇒ 404「分集不存在」；不是本人项目 ⇒ 403「无权操作此项目」——后者说明登录账号不对）：
- 剥层后 `res.data = {episode, episodeData, scenes}`；分集创作数据在
  **`res.data.episodeData.data`**（`topic/summary/episodes[]/activeCharacterIds/
  activeSceneIds/activePropIds/composedVideoUrl/currentStep`）；
  `res.data.episodeData.version` = 乐观锁版本号（**续作写回时必带**，409 重读重试 ≤3 次）。
- 该集剧本：`GET /api/creator/projects/:id/assets/list?categories=script` → 过滤
  `episode_number===该集集号` → 按 `created_at` 升序取**最后一行**的 `data.script`
  （剧本是「每次保存新增一行」，取最后一行 = 最新剧本）。
- 该集角色视图 = 资产池角色按 `activeCharacterIds` 过滤；**字段缺失（老数据）→ 回退全池**；
  场景 / 道具**不按集过滤**（项目级全量，pilot 同口径）。
- **进度推断（与 pilot `deriveProgress` 同口径，判定一律用可见列表
  `episodes.filter(e=>!e.deleted)`）**：

  | 步骤 | 判定条件 |
  |---|---|
  | 4 剧本 | 该集最新 script 行非空 |
  | 5 剧本分解 | 角色数>0 且 场景数>0 |
  | 6 角色 | 全部角色 `fullBodyImages.length>0`（**形象照**，不是头像） |
  | 7 场景 | 全部场景 `imageAssetIds.length>0` |
  | 8 道具 | 全部道具 `imageAssetIds.length>0` |
  | 11 片段分解 | 片段数组非空 |
  | 12 视频 | `composedVideoUrl` 非空 **或** 全部可见片段都有 `generatedVideoUrl` |
  | 1/2/3 选项 | 恒视为完成（继承项目已存值） |
  | 9/10 关系网 / 背景 | 随步骤 5 完成 |

> ⚠️ **审阅双线（4.5/4.6）、头像确认点（6.5）、片段审阅（11.5）不参与断点判定**
> （它们是增强环节，不是数据里程碑）⇒ 续作时若剧本已存在，断点仍显示「步骤 5」，
> **不会**提示「可以审阅了」。用户点名要审阅/重写时才走这些环节。

- 展示表：

  | 集 | 标题 | 剧本 | 角色(形象照/总) | 场景(有图/总) | 道具(有图/总) | 片段 | 有视频 | 合成 | 断点 | 建议下一步 |
  |---|---|---|---|---|---|---|---|---|---|---|
  | 1 | 第1集 | ✅ | 3/3 | 8/8 | 2/2 | 31 | 31/31 | ✅ | 已完成 | — |
  | 2 | 第2集 | ✅ | 3/5 | 8/8 | 2/2 | 28 | 20/28 | ❌ | 步骤12 | 生成剩余 8 个片段视频 + 整集合成 |

  > 片段数的正常形态见 §0.5.3（硬约束：片段数 ≤ 节拍数 × 2）；
  > 片段偏多或偏少都如实展示，不要替用户「修正」。

- **分集选择**：用户点名集号 / 标题 → 直接进；否则列出让用户挑；用户说「你选」→
  选**断点最靠前的那一集**（`next` 最小且 >4 的优先；全完成则选最后一集）。
- 用户要「新增一集」→ `POST /api/creator/drama/episodes {project_id, episode_number: 最大集号+1,
  title:"第N集"}`，然后按下面「空集特例」继续。

### 3.4 D 步 · 按进度「询问下一步做什么」（续作模式唯一一次必问）

**先给事实，再给选项**，让用户一句话回答即可：

```
第 2 集进度：剧本 ✅｜角色形象照 3/5｜场景 8/8｜道具 2/2｜片段 28 个，已有视频 20/28｜整集合成 ❌
断点 = 步骤 12（逐片段视频生成）
建议下一步：把剩下 8 个片段的视频生成掉，再合成整集。
请选择：
 A. 按建议继续（生成剩余片段视频 → 步骤 13 整集合成）      ← 推荐
 B. 只做某一步（说步骤名，如「只补角色形象照」「只做片段分解」）
 C. 重做某一步（说清对象，如「重出第 3 个片段」「重新生成角色小美的头像」）
 D. 全部托管：不再询问，一路跑到本集完成
 E. 换一集 / 回项目列表
```

- **建议下一步映射表**（断点 → 动作 → 完成后落库）：

  | 断点 next | 建议动作 | 完成后落库 |
  |---|---|---|
  | 4 | 生成剧本（沿用项目已存的 genre / 风格 / 模型，话题=该集 topic）→ **审阅双线 ∥ → 汇总重写**（4.5/4.6） | 剧本资产行（upsert）+ 分集数据 |
  | 5 | 剧本分解（产出角色 / 场景 / 道具） | 资产池全量 bulk + 项目数据 + 分集 activeIds |
  | 6 | 逐角色：**头像多 agent 并行出候选 → 用户确认采用（6.5，人工）→ 多视图 + 形象照（6.7）** | 资产池全量 bulk |
  | 7 | 逐场景生成（每次 4 张候选） | 资产池全量 bulk |
  | 8 | 逐道具生成（每次 1 张） | 资产池全量 bulk |
  | 11 | 片段分解（内部按节拍分批）→ **片段审阅（11.5）** | 分集 episodes + 项目数据 videoModel |
  | 12 → 13 | 逐片段生成视频 →（步骤 13）整集合成 | 分集 episodes / composedVideoUrl |
  | 已完成 | 无需生成；可选：重生成某片段 / 加衍生片段 / 新增分集 | —— |

- **空集特例**（选中的分集既无剧本也无片段——例如刚新增的一集）：断点 = 4，
  但**步骤 0（建项目）跳过**（项目已存在），**步骤 1-3 选项直接用继承值**（不再问），
  从步骤 4 开始跑。
- 选项 B / C 必须是**幂等的单步执行**：先读现状 → 缺则补；用户点名的对象才重做，
  其余一律不动。重做产物后**立刻回写落库**，并把该集进度重新推断一次。
- 用户回答后**立即开跑**，不再追加确认（除非遇到不可恢复错误）。

### 3.5 E 步 · 全部托管（全托管模式）

「全部托管」= 选定分集后**零询问**连续执行到该集完成，失败自恢复，只有不可恢复错误
才暂停上报。与 §「输入与启动确认」末尾的「确认完成即全自动」同铁律。

- **托管范围**（用户一句话可指定；默认如下）：

  | 用户说 | 托管范围 |
  |---|---|
  | 「全部托管」/「你全包」/「自动做完」 | **当前选中的这一集**，跑到整集合成完成 |
  | 「整部剧都托管」/「全剧做完」 | 本项目**所有未完成分集**依次跑（每集从各自断点续跑） |
  | 「所有项目都托管」 | 所有 drama 项目 × 所有分集 |

- 托管期内**禁止**：重启任何服务（dev.sh / build.sh 归用户管）；UPDATE 库里活跃字段
  （开着的前端会把内存旧值写回覆盖，memory: db-restore-vs-open-frontend）；
  改已有片段的视频（默认幂等跳过；重生成必须用户点名）。
- ⚠️ **托管模式下的头像确认点（2026-11-16）**：托管 = 零询问 ⇒ **步骤 6.5 自动跳过**，
  默认采用**第一张候选**（currentAvatarIndex=0），并在交付报告里逐角色标注
  「未人工确认，采用默认首张」。用户可在托管前点名某角色用第几张
  （如「第 2 集林小满用第 3 张头像」）——该指令优先于默认值。
- 托管期内沿用全部既有护栏：同片段视频防重（已有 videoUrl 或在途任务则跳过）、
  IR 出错按「建议」改输入侧（≤2 次）、失败重试与降级、llm-tasks 建单与终态回写。
- **多集托管**：每集开始前**重新拉一次资产池**（3.2 B 步口径），避免用旧池 bulk 保存
  把他集行软删；每集跑完输出一句小结，最后给总表。
- 每集小结要素：集号 / 完成到第几步 / 合成视频 URL / 成功·失败·跳过数。
- 中断（用户 Ctrl+C、进程被杀）后**可直接重入**：按 §6 断点续跑口径自检续做。
- 任务面板（llm-tasks）条目名带集号（如 `第2集 生成视频: 片段3-1`），便于在面板里
  分辨是哪一集的任务。

### 3.6 续作模式交付报告要素

项目 id + 项目名 + `/pilot/<projectId>` 直达链接（**用 §0.1 的 FRONTEND 拼，别写 localhost**）+
**连接信息（BASE / FRONTEND / 实际连通到的那台机器 host / 环境）** + 选中的集 +
**锁定值清单（创作模式/剧本类型/电影风格/子风格/画风/受众/时长上限/技能，逐项标注
「继承」还是「兜底」，续作模式还要标「hint 为补齐值」）** + 本集完成到第几步 +
合成视频 URL + 任务统计（成功/失败/跳过）+ 未完成项与原因 + **取数账号（uid / 用户名）与 `saasMode`**。

## 6. 断点续跑与完成判定（deriveProgress 口径）

pilot 载入项目时按后端数据推断进度，你重入时也按同口径自检：
- step4 完成 ⇔ 该集最新 script 行非空；
- step5 ⇔ 角色>0 且场景>0；step6 ⇔ 全部角色有形象照（fullBodyImages>0）；
- step7 ⇔ 全部场景有图；step8 ⇔ 全部道具有图；
- step11 ⇔ 片段数组非空；step12 ⇔ composedVideoUrl 存在（或**全部未删除**片段有
  generatedVideoUrl；合成 segments 只收有 videoUrl 的行，与 pilot 口径一致）。
**全部达标 = 任务完成**。最后输出：项目 id、/pilot/:projectId 直达链接（用 FRONTEND 拼）、
**连接信息（BASE / FRONTEND / qr-host 的 host / 环境）、取数账号（uid / 用户名）与 `saasMode`**、
**最终锁定值（五个类型 + 受众 + 时长上限 + 技能，标注哪些是用户改过的、哪些是 agent 推荐且用户未改的）**、
合成视频 URL、任务统计（成功/失败/耗时）。

> 续作模式的**逐集**进度推断就是这一套口径（§3.3 C 步逐集跑一遍，判定用可见列表
> `episodes.filter(e=>!e.deleted)`）；pilot 页面自己的 `deriveProgress` 用全量 `every`
> （含 deleted），二者只在「页面显示哪个断点」上有差异，agent 一律按可见列表执行。

### 6.1 形态判读（口径见 §0.5.3，此处只列异常信号）

§0.5.3 的基线表是唯一口径来源（以模板现值为准）。判读时只看下面四类**异常信号**；
其余形态差异（片段多一点少一点、某拍被拆成 2-3 个片段）都是正常的。
⚠️ **电影叙事 / 氛围影像**（2026-11-29 三模式提示词完全隔离）：一拍只出一个片段、整集对白很少、
氛围影像全片无人，都是**设计**而不是异常——下表第 3 行只适用于付费短剧。

| 异常信号 | 含义 | 先查什么 |
|---|---|---|
| 整集片段数 > 节拍数 × 2 | 模型复读或过度拆分（整集 JSON 可能近百万字符，撞输出预算被截断） | 某批 `truncated` 是否为真；是否在混用两个模型的产物 |
| 单个 15 秒片段对白 > 60 字（三模式统一） | 该拍该拆没拆 ⇒ 成片加速念白 | 文本模型的 `outputTokenBudget` 是否太小；模板 dist 是否 rebuild |
| **仅付费短剧**：每拍对白远低于 70-110 字、整集只有寥寥几个片段 | 模型没吃透密度 | 后端 dist 是否 rebuild；是否选了小上下文 / 小输出预算的模型 |
| 某批片段数 = 0，或节拍没演完就结束 | 输出被截断、或任务其实失败了 | `truncated` / `failedReason`；按步骤 11「输出截断」处置 |

**不要**为了「片段变多了」去加拍数；片段多是「一拍 70-110 字按 60 字上限拆成 2 个 episode」的
**正常结果**。

