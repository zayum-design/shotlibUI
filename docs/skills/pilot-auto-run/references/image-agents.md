### 步骤 5 · 剧本分解
1. `POST /api/creator/script/parse` `{script, model:textModel, previousCharacters:[{name,age}],
   agentType, subStyle, artStyle, creationMode:<锁定值>, genre:<锁定 genre id>, projectId, async:true}`
   → job 轮询。
   ⚠️ **`creationMode` 必须传**（2026-11-29 起后端按创作模式路由到三套**完全隔离**的提示词集：
   `drama`→`drama/`、`story`→`cinema/`、`mood`→`atmosphere/`；**不传 = 按付费短剧（drama）整套提示词处理**）。
   ⇒ 漏传的典型症状：电影叙事 / 氛围影像项目的分解产物按短剧口径生成——角色描述里出现「冲突 / 悬念」
   类设定、分集纲要要求「留钩」（这两种模式的分解不写这些）。
   `genre` 必须是**所选模式题材库里的 id**（三库完全隔离，付费短剧库的 id 在新库里无效）。
   `genre` 一并传（题材指引块；不传则该块为空）。
   ⚠️ `previousCharacters[]` 的 `age` 必须是**字符串**（传数字 400）。
2. 产物 `{characters[], scenes[], props?, era, relationshipNetwork?, episodeOutlines?}`。
   ⚠️ **id 必须 UUID 化**：后端资产行主键是 `@IsUUID()`，LLM 返回的 `char-xxx` / `scene-xxx`
   会让步骤 5-8 的落库**直接 400**。⇒ 实体 id 一律换成 `crypto.randomUUID()`，并**同步改写
   关系网**里的 `fromCharacterId` / `toCharacterId`（否则关系网指向已失效 id ⇒ 关系网空）。
   ⚠️ `episodeOutlines`（分集纲要 / 事件分桶）**不要丢**：它进片段分解提示词 =
   「事件密度防火墙」（防提前表演未来情节）。丢了 ⇒ 第 1 集就把后 3 集的反转演掉。
3. 落库（顺序不可乱）：
   a. `PUT assets/bulk` **全量资产池**（方法、body 结构、同名合并与 `idRemap` 见步骤 6「全池落库」；角色/场景/道具，episode_number=0，
      `data={...实体, orderIndex}`；角色图片字段剥离 imageUrl 只留 assetId）；
   b. `projects/:id/data`（era / relationshipNetwork 进项目数据）——
      ⚠️ **必须全量带**（PROJECT_DATA_FIELDS 全量，见「项目数据写入铁律」；
      pilot 白名单 **18** 项、creator 白名单 **19** 项（多 `musicPrompts`）——按 19 项写，多的无害），
      本步要把 `era` / `relationshipNetwork` **写进去**（分解产物里的原值，
      关系网的 id 已按角色名重映射）；
   c. 分集数据（activeCharacterIds/activeSceneIds/activePropIds = 本集视图全 id）。
4. **落库后自检（必做）**：`GET {BASE}/api/creator/projects/:id/data?category=drama`
   → 剥层后 `res.data.projectData.data` 里 **`era` 与 `relationshipNetwork` 必须非空**
   （2026-11-16 实测事故：skill 在步骤 11/12 用残缺载荷写项目数据，把这两个字段**写成 null**
   ⇒ 故事背景与关系网空白；自检能当场发现）。空 ⇒ 重新执行 b 并再读一次。

### 步骤 6 · 头像生成（**多 agent 并行**，产出候选待用户采用）

**并行结构**：N 个角色 ⇒ N 个头像 subagent **同时**跑（图像并发上限 3，见 §4.0）。
每个角色内部再派 **K 个头像 agent 并行**（默认 K=3）——因为后端头像端点
**一次只返回 1 张**（`characters.service.ts` 写死 `numImages: 1`），
多张候选只能靠多次调用拼出来，而这些调用互不依赖 ⇒ 天然可并行。
⚠️ 并发前先算限流账（铁律 #23）：3 个 agent 各自 3~5s 轮询一次 ≈ 36~60 次/分钟。

```
角色 A ─┬─ agent A1 → 头像候选 1 ┐
        ├─ agent A2 → 头像候选 2 ├→ 汇总 → 落库（主 agent 串行做）
        └─ agent A3 → 头像候选 3 ┘
角色 B ─┬─ agent B1 …            （同结构，角色之间也并行）
```

**每个头像 agent 的动作**（只生成、不落库）：

```bash
POST /api/creator/character/:id/avatar
{ "avatarPrompt": "<角色头像提示词>", "model": "<imageModel>",
  "globalPrompt": "<buildGlobalPrompt(era, subStyleHint, artStylePromptHint)>",
  "styleHint": "<artStylePromptHint，**必传**>",
  "styleSystemPrompt": "<artStyleHints.avatar，画风的头饰/耳饰/帽冠着重点；无则省略>",
  "episodeNumber": 0,
  "projectId": "<id>", "async": true }
```
→ `{ avatarUrls:["<1 张>"], avatarAssetIds:["<assetId>"] }`（**恒 1 张**）
（可传字段全集：`avatarPrompt`（必填）/ `referenceAvatarUrl?` / `model?` / `globalPrompt?` /
`styleHint?` / `styleSystemPrompt?` / `imagePrompt?` / `width?` / `height?` / `aspectRatio?` /
`resolution?`（图片档位）/ `preview?` / `async?` / `episodeNumber?` / `projectId?` /
`overwriteAssetId?`；多传 ⇒ 400。）

- ⚠️ `avatarPrompt` 不能为空（后端校验）——解析结果若缺，用角色 description +
  姓名/年龄/性别合成一句中文提示词（铁律：只补输入侧，不改产物）。
- `globalPrompt` 只用于后端判定渲染类型，不进最终提示词；画风靠 `styleHint`。
- ⚠️ **`styleHint` 必传**（头像同款后果）：后端头像路径也用
  `detectRenderKind(globalPrompt, imagePrompt, styleHint)` 判「动漫 vs 写实」
  ⇒ 漏传时**动漫项目的头像同样掉回写实模板**（同一角色两种画风），且**不报错**。
  它是 `@IsOptional()` ⇒ 漏传不会 400，但画风会错。
- agent 返回 `{characterId, avatarUrls, avatarAssetIds}` 给主 agent。

**⚠️ 步骤 6/6.7 的模型必须按能力位分流（2026-11-21）**：头像/场景/道具用**文生图**模型
（`imageModel`），多视图/形象照用**图生图**模型（`imageEditModel`，见启动确认的能力位门禁）。
用错的后果是**静默**的：后端发现模型不能消费参考图时只裁剪参考图 + 打一条
`[CharactersService] 模型 xxx 不支持参考图,已裁剪头像参考(纯文生图)` 的 console.log，
**接口照样返回 200** ⇒ 多视图/形象照与头像**不像**，全程不报错。
⇒ 步骤 6.7 提交前自检：`imageEditModel` 的 `supports` 能消费参考图，否则**停下换模型**。
（⚠️ pilot 页面三处用的都是同一个 `imageModel`；按能力位拆成两个是 agent 侧加强。）

#### 全池落库（步骤 5 / 6 / 6.7 / 7 / 8 通用；手册各处说的「全池 bulk」都是它）

候选按生成顺序**追加**进该角色的 `avatarImages`（每条 `{assetId, imageUrl}`，**全部候选都保留**）；
**不要预设 `currentAvatarIndex`**（留空即可——pilot 页面取参考图时用 `currentAvatarIndex || 0`，
未投票自然落到第一张；写 0 反而让「用户是否已确认」无从判断，见步骤 6.5）。

`PUT /api/creator/projects/:id/assets/bulk`（注意是 **PUT**）：

```json
{ "assets": [
    { "id": "<角色A的 uuid>", "category": "character", "asset_key": "<同 id>", "episode_number": 0,
      "data": { "id": "<同 id>", "name": "角色A", "orderIndex": 0, "…": "<角色实体其余字段>" } }
] }
```

- 每项**只允许** `id / category / asset_key / episode_number / data` 五个字段（`forbidNonWhitelisted`）；
  `id` 必须是 UUID 且 = `asset_key` = `data.id`；`category` ∈ `character` / `scene` / `prop`；
  项目级资产 `episode_number: 0`；角色图片字段按持久化口径剥离 `imageUrl` 只留 `assetId`
  （读回时用 `image-assets/resolve` 还原）。响应：`{assets:[保存后的行], idRemap:{载荷 id: 既有行 id}}`。
- **必须带全池**（该项目全部角色 + 场景 + 道具行）：后端是「权威保存」——载荷里出现过的 category，
  其存活行中「既不在载荷里、名字也不在载荷里」的会被软删。对「仍被任一分集数据引用」的行有护栏
  （跳过不删），但没被任何分集引用的行照删 ⇒ **不要赌护栏**，永远带全池。
- ⚠️ **同名合并**：`character / scene / prop` 按 **`data.name`** 匹配既有存活行——载荷里某个实体
  换了新 id 但名字与旧行相同 ⇒ 后端**合并进旧行**（`data.id` 被改写为旧 id，并在响应 `idRemap`
  里给出 `新 id → 旧 id`）⇒ **每次 bulk 后都要读 `idRemap` 回写**实体 id 与所有引用
  （分集 `activeCharacterIds`、关系网、片段 `subjects` 等），否则后续调用全部指向不存在的 id。
- 载荷按 id 命中**软删行**会把它**复活**（`deleted_at` 置空）⇒ 删除资产后不要再用旧内存池 bulk（坑 #33）。
- 并发写会互相覆盖 ⇒ **落库一律由主 agent 串行做**（铁律 #14）；
  返回 409「已被其他会话修改」⇒ 重拉 `assets/list` 再提交。

### 步骤 6.5 · 【人工确认点】头像候选采用确认

**这是整条流程里第二个（也是最后一个）人工确认点**——第一个是步骤 0.5 的五项类型候选选择；
除此之外全自动。

1. 主 agent 汇报：每个角色的候选张数 + 候选图 URL（可直接贴 URL 让用户看），
   并给出 `{FRONTEND}/pilot/<projectId>` 直达链接（pilot 步骤 6 有投票 UI：点选即采用）。
   ⚠️ 链接用 FRONTEND 的 host：服务在局域网另一台电脑时，写 `localhost` 用户在自己电脑上
   点开会打到自己本机，必然「打不开」。
   ⚠️ 用户要用**项目属主账号**登录后才能在 pilot 页面看到这个项目（登录隔离）。
2. **等待用户确认**（对话回复「都选好了」/「A 用第 2 张」等，或在页面点选）。
3. 读回选定结果（**两步，缺一不可**）——用来取「用户选了第几张」：
   - ① `GET /api/creator/projects/:id/assets/list?categories=character`
     → 每个角色取 `currentAvatarIndex`（无值按 0）与 `avatarImages[该下标].assetId`。
     ⚠️ **资产行里没有 imageUrl**（持久化时 `stripCharacterForSave` 剥掉了，只留 assetId）
     ⇒ 直接读 `.imageUrl` 一定是 undefined ⇒ 会误判「用户没选」。
   - ② `POST /api/creator/projects/:id/image-assets/resolve {asset_ids:[<选中的 assetId>...]}`
     → 返回 `{assetId: {url, thumbnailUrl, status}}` 的 map，取 **`.url`**（空串=未还原=视为缺失）。
   - 判定分两件事：
     - **「用户确认了没有」只认用户在对话里的明确回复**（或用户明确说「我在页面上点好了」）。
       ⚠️ **不能用 `currentAvatarIndex` 推断**：新角色本来就是空 / 0，页面第一张恒显示为当前头像，
       「投了第一张」与「没投」在数据上无法区分（坑 #94）。
     - 「选中的图还在不在」看 resolve：URL 非空 ⇒ 采用；为空 ⇒ 该角色候选缺失，
       回到步骤 6 补生成，**不要替用户默认采用**。
   （投票在 pilot 页面点选会**立即落库**，2026-11-16 已修；此前只改内存，agent 读不到。）
4. ⚠️ 用户未确认前**不得**进入步骤 6.7（多视图/形象照以选中的头像为参考图）。
5. ⚠️ 若用户明确说「不用选，你定」⇒ 默认采用第一张，并在报告里注明「未人工确认，采用默认首张」。

### 步骤 6.7 · 多视图 + 形象照 agent（采用头像后）

**依赖关系**：多视图与形象照**都只依赖选中的头像**，两者之间无依赖 ⇒ 可并行；
角色之间也可并行（图像并发上限 3）。

```
每个角色 ─┬─ 多视图 agent ─┐
          └─ 形象照 agent ─┴→ 汇总 → 落库（主 agent 串行做）
```

0. **先拉设定图开关（2026-11-27 起，必做）**：
   `GET {BASE}/api/creator/character/sheet-ref-enabled` → 剥层后 `res.data.enabled`。
   - `enabled === true` ⇒ 本步骤的多视图 / 形象照请求**都带 `sheetLayout: "avatar_expressions"`**
     （人物设定图新版式：左栏 1/3 宽＝上格正面头肩特写 + 下格 2×2 四宫格表情；
       右栏 2/3 宽＝正/侧/背三个全身视图，脸部透明挖空）；
   - `enabled` 为 false / undefined / 请求失败 ⇒ **不带 `sheetLayout`**（旧经典三视图，行为不变）。
   ⚠️ 后端还有 **env 总闸**（`CHARACTER_SHEET_REF`，默认关闭）二次判定：请求带了但总闸关着，
   后端**静默回退经典版式、不报错**——所以**实际版式只认响应回传**（见下方标记规则），
   不要以为带了字段就一定是新版式（坑 #97）。
1. **多视图** `POST /api/creator/character/:id/views`
   `{model:imageEditModel, referenceAvatarUrl:<选中头像URL>, globalPrompt,
    styleHint:<artStylePromptHint>, imagePrompt:<角色imagePrompt>, aspectRatio:"16:9",
    styleSystemPrompt:<artStyleHints.portrait，年代服饰/鞋履/手上饰物着重点；无则省略>,
    episodeNumber:0, projectId, async:true, sheetLayout:"avatar_expressions"<开关开启时才带>}`
   （可选字段全集：`views?` / `model?` / `referenceAvatarUrl?` / `globalPrompt?` / `styleHint?` /
    `styleSystemPrompt?` / `imagePrompt?` / `width?` / `height?` / `aspectRatio?` / `resolution?` /
    `preview?` / `async?` / `episodeNumber?` / `projectId?` / `sheetLayout?`（`@IsIn` 只认
    `avatar_expressions`，传别的值 400）；pilot 页面固定 `aspectRatio:'16:9'`、不传档位。）
   → `{fullBodyUrls, fullBodyAssetIds, sheetLayout?}` → **只写进 `multiViewImages`**（每条
   `{assetId, imageUrl, isPortrait: false}`；pilot 页面是**整体替换**该数组、不写 `name`）。
   ⚠️ **`sheetLayout` 标记规则（2026-11-27）**：响应 `data.sheetLayout === "avatar_expressions"`
   ⇒ 该条目**追加写 `sheetAssetId: <对应 assetId>`**（设定图标记）；**没回传** ⇒ 不写
   （后端回退经典版式了，标记了会丢面部参考）。标记绑定 assetId：上传/拖拽替换后
   `assetId` 变化 ⇒ 标记自动失效（`sheetAssetId === assetId` 才算设定图）。
   ⚠️ **`styleHint` 必传**（2026-11-21 修）：它参与后端的「渲染方式判定」
   （`detectRenderKind(globalPrompt, imagePrompt, styleHint)`：动漫 vs 写实）⇒ 漏传时
   动漫项目会掉回写实模板 ⇒ **同一个角色两种画风**（首次三渲二、重生成变真人）。
   该字段是 `@IsOptional()` ⇒ 漏传**不报 400**，只是画风错，务必带上。
   ⚠️ 端点返回的字段名叫 `fullBodyUrls`，但**它是多视图**（16:9 三视图拼图），
   **不是** `fullBodyImages`（形象照数组）——写错数组 ⇒ 清单里会出现「人物多视图」（见坑 #59）。
2. **形象照**：每个角色 1 个槽位即可（prompt 缺省取角色 `imagePrompt`）：
   `POST /api/creator/character/:id/portrait`
   `{avatarUrl:<选中头像URL>, portraitPrompt, model:imageEditModel, globalPrompt,
    styleHint:<artStylePromptHint>,
    styleSystemPrompt:<artStyleHints.portrait，同多视图段；无则省略>,
    episodeNumber:<所属集号>, projectId, async:true, sheetLayout:"avatar_expressions"<开关开启时才带>}`
   （`avatarUrl` / `portraitPrompt` **必填**；可选 `model?` / `count?`（默认 1）/ `globalPrompt?` /
    `styleHint?` / `styleSystemPrompt?` / `aspectRatio?` / `resolution?` / `preview?` / `async?` /
    `episodeNumber?` / `projectId?` / `overwriteAssetId?` / `sheetLayout?`。该端点**支持 `count`** 一次出多张
    → `{portraitUrls, portraitAssetIds, portraitSheetLayouts?}`，其余端口径同 creator。
    ⚠️ **标记规则同上**：`data.portraitSheetLayouts` 是**与 `portraitUrls` 下标对齐的数组**，
    第 i 项 === `"avatar_expressions"` ⇒ 第 i 条形象照写 `sheetAssetId: <portraitAssetIds[i]>`；
    该数组缺失 ⇒ 全部不标记。）
   ⚠️ 同上，**`styleHint` 必传**（漏传 ⇒ 动漫项目形象照掉回写实模板）。
   ⚠️ 参考头像的字段名这里是 **`avatarUrl`**（多视图端点用的则是 `referenceAvatarUrl`，别混）。

   **形象照 / 多视图条目怎么写回角色实体**：

   | 数组 | 条目字段 | 说明 |
   |---|---|---|
   | `multiViewImages[]` | `{assetId, imageUrl, isPortrait: false, sheetAssetId?}` | 多视图（16:9 三视图拼图 / 开关开启时为设定图版式） |
   | `fullBodyImages[]` | `{assetId, imageUrl, isPortrait: true, prompt, name, episodeNumber, sheetAssetId?}` | 形象照，一条 = 一个槽位（每角色上限 9） |

   `sheetAssetId`（可选，2026-11-27 新增）：响应回传了设定图版式才写（值 = 同条目的
   `assetId`）。它随 `assets/bulk` 的 `data` 原样落库，读回原样带出——标记了的图在装配侧
   按「设定图」消费；没标记的图照旧。

   | 字段 | pilot 页面的写法 | **agent 的写法** |
   |---|---|---|
   | `isPortrait` | `true` | `true`（清单层只认 `isPortrait !== false`） |
   | `imageUrl` / `assetId` | 响应的 `portraitUrls[i]` / `portraitAssetIds[i]` | 同左（落库前按持久化口径剥离 `imageUrl`） |
   | `prompt` | 该槽位的提示词 | 该张的 `portraitPrompt` |
   | `name` | **默认 `形象照N`**（通用名） | **必须按下方命名规范** `<角色名>-<描述照>`——页面的默认名多角色会撞名 |
   | `episodeNumber` | **写 `0`** | 写**所属集号**（新建模式 = 1）。语义（2026-11-26 转译实测）：`undefined` = 对所有分集可见；等于当前集号 = 本集专属照；小于当前集号（含 0）= 历史分集的照——**本集有自己的专属照时会被清空，否则回退使用**；大于当前集号 = 未来分集的照，一律不可见 |

   **设定图与单张参考口径（2026-11-27 起，agent 无额外动作但必须知道）**：
   装配层（`pilot/contracts/videoAssembly.ts`，步骤 12 的转译产物）已是**单张口径**——
   角色参考图**只提交 1 张形象照**（面部/表情/装束/发型四连引用指向同一张），**不再单独提交头像**
   （2026-11-27 起**无条件生效**，与设定图标记无关；旧项目同样单张，面部参考由形象照承担）。
   ⇒ 若你在装配结果里发现「参考图里没有角色头像」，那是**预期行为**，不要当 bug 去补头像。

3. 落库：同步骤 6 的**全池 bulk**（串行、一次提交），`idRemap` 回写。
   ⚠️ **续作模式**读到的形象照若叫 `形象照N`（pilot 页面生成的），说明它用的是通用名——
   **只上报、建议改名，用户同意后再改**（改名不用重出图，但要重新全池 bulk；
   续作铁律 #8：不擅自动用户已有数据）。

#### 形象照命名规范（**硬约束**，错了就会「出现人物多视图」）

> **name = `<角色名称>-<描述照>`**：角色名 + `-` + 一句**装束/年龄/场景描述** + 「照」。
> 例：`苏清鸢-月白襦裙照`、`穆生-冬夜破屋照`、`程晨-出差便装照`、`李艾艾-孕妇便装照`。

| 规则 | 说明 |
|---|---|
| **非空** | 空名会被清单层过滤掉 ⇒ 该角色**没有可用形象照** ⇒ 片段退化成「多视图托底」 |
| **以角色名开头** | 片段层按名字标注【形象照:xxx】，解析层**按名字全局回绑** ⇒ 通用名（`形象照1`）会让所有角色撞名，绑到别人的图 |
| **以「照」结尾** | 与存量数据一致（139 条真实形象照全部符合），也让人一眼看出是形象照不是多视图 |
| **跨角色唯一** | 同名 ⇒ 解析层 `portraitMap` 先到先得，后面的角色绑错图 |
| **不得叫「人物多视图」** | 「人物多视图」是**多视图数组**里的名字（`multiViewImages[].name`），**不是形象照名**；把它写进 `fullBodyImages` ⇒ 清单列出「可用形象照: 人物多视图」⇒ 片段标注【形象照:人物多视图】⇒ **视频参考图用的是多视图**（2026-11-17 实测：穆生/丑狐/刘爷三个角色就是这样错的） |
| **不得用通用名** | `形象照1` / `形象照2` / `portrait` 一律不行（撞名 + 认不出是谁）。⚠️ 这正是 pilot 页面「添加形象照」的**默认名**——页面生成的形象照要靠人手动改名，agent 生成的必须自己起名 |

- **描述照怎么写**：取角色的装束/年龄/场景（角色 `description` + `imagePrompt` 里的关键信息），
  与该形象照的 `portraitPrompt` **对应**（提示词写什么装束，名字就叫什么照）。
- **多张形象照**（同角色不同装束/年龄）⇒ 每张各起各的名：`程晨-出差便装照` / `程晨-婚礼新郎装照`，
  且名字必须互相区分（解析层按名字定位）。
- ⚠️ 形象照的 `prompt` 建议**沿用多视图的描述再换装束**（参考图=多视图），
  这样「参考图内容」与「名字里的装束」一致，不会出现名实不符。

4. **落库后自检（必做，2026-11-17 新增）** —— 形象照写错**不会报错**，只会在成片里
   变成「人物多视图」，所以必须主动读回检查：
   ```bash
   GET {BASE}/api/creator/projects/:id/assets/list?categories=character
   ```
   逐角色核对（读到的 `data` 即实体）：
   | 检查 | 不合格怎么修 |
   |---|---|
   | `fullBodyImages` 非空 | 空 ⇒ 形象照没生成/没落库 ⇒ **重跑该角色形象照**（步骤 6.7 第 2 条） |
   | 每条 `fullBodyImages[].isPortrait === true` | 出现 `false` ⇒ **多视图落错数组** ⇒ 从 `fullBodyImages` 移除该条（它应在 `multiViewImages`） |
   | 每条 name 非空 / 以角色名开头 / 以「照」结尾 / 不叫「人物多视图」 | 不合格 ⇒ **改名**（改名字不重出图；若 assetId 在、只是名字错，改名即可） |
   | `multiViewImages` 里的条目 `isPortrait === false` | 对 ✓（多视图本来就该是 false） |
   | 开关开启且响应回传了版式的条目带 `sheetAssetId`（= 自身 assetId） | 缺失 ⇒ 补写该字段后**重新全池 bulk**（不重出图）；未回传版式的条目**不该有**该字段，多了 ⇒ 删掉再 bulk |
   - ⚠️ 改名/移除都要**重新全池 bulk**（步骤 6 的落库口径），否则不会生效；
   - ⚠️ 「形象照缺失」是**硬失败**：步骤 6 的完成判定 = 全部角色 `fullBodyImages.length>0`
     ⇒ 缺一个就不能进步骤 7；不要用多视图顶替（铁律：只补输入侧，不拿多视图冒充形象照）。

### 步骤 6/7/8 · 资产存活校验（短命地址护栏，2026-11-21 新增，**必做**）

生成路径的资产转存（`AiAssetProxyService.proxyUrl`）**失败时会静默降级返回原始地址**
（火山 TOS 签名地址带 `X-Tos-Expires=86400` ⇒ **24h 后失效**）⇒ 库里留下的是
「今天能看、明天死链」的图。2026-11-21 实测：多视图 / 形象照 / 道具图**整批**丢失，
而任何一步都不报错。

⇒ **步骤 6/6.7/7/8 落库后逐个检查图片 URL 的主机名**：

```bash
# ① 取资产池（角色图片字段被 strip，只有 assetId；场景/道具的 imageUrls 还在）
GET {BASE}/api/creator/projects/:id/assets/list?categories=character,scene,prop
# ② 把所有角色图片的 assetId 一次性还原成 URL（返回 map，取 .url；空串=未还原=缺失）
POST {BASE}/api/creator/projects/:id/image-assets/resolve {asset_ids:[...]}
```

| 检查 | 判据 | 不合格怎么办 |
|---|---|---|
| 角色三组图片（`avatarImages` / `multiViewImages` / `fullBodyImages`） | **用 resolve 出的 `url`** 判主机名（资产行里根本没有 `imageUrl` 字段，直接读会恒为 undefined ⇒ 护栏静默失效） | **重新生成该图**（换模型 / 重跑该步骤），不要留到 24h 后 |
| 场景 / 道具的 `imageUrls` | 直接判 `imageUrls` 里每条的主机名 | 同上 |

- 已知短命域名：**`*.tos-*.volces.com`**（火山 TOS 签名地址，`X-Tos-Expires` 24h）；
  其余「厂商自托管对象存储」域名按同一原则判（域名不在本站 OSS 域名下 ⇒ 视为短命）。
- **转存白名单已放宽**（2026-11-21）：导入链路 `POST /api/creator/upload/transfer-assets`
  的白名单已覆盖 `*.tos-*.volces.com` ⇒ **导入**路径不再丢图；**生成**路径仍是
  「失败即降级」，所以上面的校验是 agent 侧的兜底。
- ⚠️ **已死链的存量图救不回来**（`original_url` 就是那张短命地址，本地无副本）
  ⇒ 只能重新生成；**续作模式**遇到此类资产**只上报「需重生成」**（等用户点名才重做，
  见铁律 #8），不要擅自重出用户已有资产。

- ⚠️ **SaaS 专属**：会员未配 OSS（`UPLOAD_MODE` 未填）时资产落**平台本地磁盘**，URL 是 `/uploads/...`
  相对路径——不会 24h 过期，但**模型侧拉不到**（坑 #46）；配了自己的 OSS 则落会员 bucket、长期有效。

### 步骤 7 · 场景生成（逐场景，每次 4 张候选）
`POST /api/creator/image-processing/generate`，**嵌套 DTO**：
```json
{
  "modelId": "<imageModel>", "type": "generation", "async": true,
  "projectType": "drama", "projectId": "<id>", "assetType": "scene_image", "episodeNumber": 0,
  "data": { "modelId": "<imageModel>",
            "prompt": "<era.sceneStylePrompt>，<scene.imagePrompt + 画风子分类段(artStyleHints.scene) + 纯场景后缀 + 画风hint>",
            "promptType": "scene", "numImages": 4, "sceneMultiView": false }
}
```
（prompt 拼接规则 = `contracts/prompts.ts` 的 `buildSceneFullPrompt(scene, artStylePromptHint, artStyleHints.scene)`，
前面用**中文逗号**拼 `globalPrompt`（= `era.sceneStylePrompt`），以 `api/imageApi.ts` 源码为准。）

可传字段（多传 ⇒ 400）——外层：`modelId` / `type`（`generation`）/ `data` / `parameters?` / `preview?` /
`projectId?` / `projectType?` / `assetType?` / `episodeNumber?` / `createAssets?` / `overwriteAssetId?` / `async?`；
`data` 内：`modelId` / `prompt` / `negativePrompt?` / `width?` / `height?` / `aspectRatio?` / `resolution?` /
`numImages?` / `referenceImage?` / `referenceImages?` / `promptType?` / `sceneMultiView?` / `viewAngle?` /
`viewIndex?` / `parameters?`（`sequentialGeneration` / `sequentialMaxImages` 虽有声明但别传——张数由服务层补齐循环独占）。
产物 `{images, assetIds, metadata}` → `scene.imageUrls/imageAssetIds`。全部完成后 `PUT assets/bulk` 全池保存。
> **数量契约（2026-11-22 修）**：`numImages` 现由后端服务层**兑现**——厂商一次只出 1 张时
> （ComfyUI/即梦均如此），后端会继续请求补齐到目标数量（上限 8 张），
> 所以 `numImages:4` 的目标是 4 张。补齐调用不沿用调用方 seed（同 seed 会出同一张图）。
> ⚠️ **可能是「部分成功」**（2026-11-26 核实）：补齐超时 / 撞厂商限流 / 厂商空返回时，后端会**提前收手**
> 并照常返回 200 ⇒ 必须比对响应的 `metadata.requestedCount` 与 `metadata.actualCount`：
> `actualCount < requestedCount` 就是只出到了一部分（pilot 页面对此弹黄色提示）。
> 处置：对缺的视角**按单张重生成补齐**（`numImages:1` + `referenceImages:[当前图 URL]`，
> 与 pilot 页面单张重生成的口径一致）；补不齐如实上报，不要把 1 张当成 4 张。
⚠️ **重做某一张图（传 `overwriteAssetId`）时的三条口径**（creator PC 页面口径，2026-11-21 修；
`overwriteAssetId` 在**外层**，与 `data` 同级）：
① 覆盖语义是**一图替一图** ⇒ **`numImages` 保持 1**（>1 的多余图会被丢弃、白烧算力）；
② **以响应返回的 `assetIds`/`images` 为准回写资产行**，不要沿用请求里的旧 assetId 数组
（响应可能只回一项，或因回退而给**新** id）；
③ `overwriteAssetId` 必须与 `assetType` **类别匹配**（image↔image_asset / *_video↔video_asset /
*_voice↔voice_asset）⇒ 不匹配时后端**静默回退为新建**（不会损坏原资产，但拿到的 assetId 是新的）。

### 步骤 8 · 道具生成（逐道具，每次 1 张）
同步骤 7 端点，`assetType:"prop_image"`、`data.promptType:"prop"`、`numImages:1`（同样可比对
`metadata.actualCount`），可选传 `data.resolution`（图片档位，默认不传），
prompt 用 `buildPropFullPrompt(prop, artStylePromptHint, artStyleHints.prop)`（`contracts/prompts.ts`），
前面用中文逗号拼 `globalPrompt`，同口径——
**画风子分类段（`artStyleHints.prop`，年代产物着重点）插在「道具描述」之后、「纯道具后缀」之前**，
画风 hint 仍置尾（与 creator 同口径）；产物写 `prop.imageUrls/imageAssetIds`；完成 `PUT assets/bulk` 全池保存。

### 步骤 9-10 · 关系网确认 / 故事背景确认（纯确认步骤）
无需生成；把分解产出的 `relationshipNetwork`、`era` 随 `projects/:id/data` 落库（白名单字段）。
deriveProgress 口径：步骤 5 完成即视为 9/10 完成。
⚠️ 落库同样受「项目数据写入铁律」约束：**全量带**（步骤 5 已写的 era/关系网**原样回写**，
不要只带这两个字段——那会把锁定值/模型/风格全清空）。

### 步骤 11 · 片段分解（⚠️ 2026-11-16 大改：必须分批 + 必须过滤字段）

**两个硬约束，违反必失败**：

**(A) 请求体字段必须过滤 —— 少一个都 400，多一个也 400**

后端 `GenerateEpisodeRequest` 的 `characters/scenes/props` 是**强类型 DTO**，全局 ValidationPipe 是
`whitelist:true + forbidNonWhitelisted:true` ⇒ **任何未声明字段都会整请求 400**
（实测：`characters.0.property gender should not exist` …共 27 个）。

| 数组 | 只允许这 6/4/4 个字段 |
|---|---|
| `characters[]` | `id, name, description, age, avatarUrl, fullBodyUrl` |
| `scenes[]` | `id, name, description, imageUrl` |
| `props[]` | `id, name, description, imageUrl` |

- `avatarUrl` = 选中头像的 URL；`fullBodyUrl` = 多视图 URL；
- `description` 末尾追加 `可用形象照: 形象照名1、形象照名2`（无形象照时用「多视图」托底）——
  片段层按**名字**标注【形象照:xxx】，解析层按名字回绑；
  ⚠️ **形象照一律按「名字」绑定，绝不按下标**：提示词里的 `portrait-index` 是**数组下标**，
  跨集会漂移（2026-11-20 全库实测 3477 条标签里 **29% 解析到别的槽位**）⇒
  名字 + 所属分集才是稳定身份（这也是「形象照命名规范」是硬约束的原因）；
  ⚠️ 形象照槽位是**跨集共享的一条数组**（每条用 `episodeNumber` 标记所属分集，
  `undefined` = 对所有分集可见）⇒ 9 张上限是**每集**口径，不是整条数组长度；
  agent 侧用 `filterCharacterPortraitsByEpisode` 按集过滤（pilot 装配层自带同口径实现）；
- `imageUrl`（场景/道具）= 当前第一张图 URL。
- **道具身份是名字不是 URL**：URL 只决定「是哪张图」，道具图重生成后靠名字兜底仍能绑定。
- ❌ 绝对不要把完整实体（`gender/imagePrompt/avatarImages/imageAssetIds/model/isNew`…）直接塞进去。
- ⚠️ **角色音色（`voicePrompt`）不在 payload 里，但会被装配侧自动拼进「角色锁定行」**：
  pilot 装配（`pilot/contracts/videoAssembly.ts`）从**角色实体**取 `char.voicePrompt`
  追加到锁定行**最后一段**（与 creator 的 `subjectManifest.ts` 同口径）⇒ 音色能进最终提示词。
  ⇒ **不要**把 `voicePrompt` 塞进 `characters[]`（DTO 只认 6 个字段 ⇒ `forbidNonWhitelisted` 直接 400）。
  ⇒ 音色在 **IR 改写环节可能被丢**（2026-11-19 实测：IR 产物里 `subject_definitions` 含音色的
  只有 58%，官方 REF2V 指南里音色在 `subject_definitions` 没有槽位，模型会把它挪到台词上）。
  这属**后端护栏**范围（`h3-skill/overlay-voice-timbre.md`，要求把音色写进 `<Subject N>` 定义句），
  **新增 md 资产 ⇒ 需 rebuild + 重启后端**才生效 ⇒ agent 侧**不要**手工改写音色描述去「补」
  （手工改前置提示词还会让音色从此不再自动跟随角色变更）。
- 口径以 creator 唯一事实源 `workflow/utils/episodeAssets.ts` 的 `buildEpisodeAssetPayloads` 为准
  （**不要凭印象手抄**）。⚠️ 它值导入了依赖 store 的 `workflowUtils.ts`，pilot 的
  `utils/assetPayload.ts` 又用 `@/` 值导入了它 ⇒ **两者都无法在 Node 里直接 `require`**（§2 第 5 条）
  ⇒ 按本表手工构造，逐字段对照该源码。

**(B) 必须按剧本节拍分批 —— 整集一次调用必炸**

密度复原后一集有 20-36 个 15 秒片段，而片段链是一次调用吐整集所有 episode 的 JSON：
单 episode ≈ 10,218 字符 ≈ 5,030 tokens、一拍 ≈ 12,000 正文 token ⇒ 整集 = **15 万-23 万 tokens**
- 32k 输出预算的模型（oMLX / selfhosted / 火山 reasoning）**必炸**
- 131k（kimi-k3 / MiniMax-M3）**卡边**
- 队列单次请求最坏 40 分钟，逼近静默断流线

⇒ **按 `【片段节拍N】` 切批 → 逐批调用 → 合并**。复用
`workflow/utils/episodeBatching.ts`（纯函数，§2 的转译清单已带上）：

```js
const { splitScriptByBeats, pickBeatsPerBatch, mergeBatchEpisodes } = require('./episodeBatching.js')
// 传模型「正文预算」= /api/creator/models 的 outputTokenBudget（= maxOutputTokens − 思考缓冲；未配置则 undefined）
const budget = models.text.find((m) => m.id === textModel)?.outputTokenBudget
const beatsPerBatch = pickBeatsPerBatch(budget)    // 实际只会返回 2 或 3（见下表）
const batches = splitScriptByBeats(script, beatsPerBatch)
const batchResults = []
let prevBatchEnding = ''
for (let bi = 0; bi < batches.length; bi++) {
  const data = await callGenerate({
    script: batches[bi].text,
    batchIndex: bi,            // 0 起的整型：第几批
    prevBatchEnding,           // 上一批末片段的 lastFramePrompt
    // …其余字段同下
  })
  if (data.truncated) { /* ⚠️ 该批输出被截断，见下「输出截断」 */ }
  const list = data.episodes ?? []
  batchResults.push(list)
  const last = list[list.length - 1]
  prevBatchEnding = last?.lastFramePrompt || last?.description || ''
}
const episodes = mergeBatchEpisodes(batchResults)  // index 重排 0..N-1 + 重写 title 序号前缀
```

**每批拍数的真实取值**（`pickBeatsPerBatch` = `clamp(min(预算, 72000) × 0.6 ÷ 12000, 2, 6)`；
2026-11-25 起后端 `/models` 下发 `outputTokenBudget`，2026-11-26 转译实测确认。
旧口径「按预算 2-6 拍/批」「固定切 3 拍/批」都已作废）：

| 文本模型的 `outputTokenBudget` | 每批拍数 | 例（2026-11-25 对账） |
|---|---|---|
| 未下发 / ≤ 0 | **3** | 没配 `maxOutputTokens` 的模型 |
| > 0 且 < 60000 | **2** | oMLX / selfhosted（32768）、火山 reasoning 变体（41536） |
| ≥ 60000 | **3** | deepseek-v4（360000）、kimi-k3（83072）、MiniMax-M3（107000+） |

- `mergeBatchEpisodes` **必须用**：模型按「本批第几个」编号，不重排会出现多个「片段1」。
  它还会做一件事：每批的第 0 个片段若声明了 `continuesFromPrevious === true`，修正为
  `isDerivative: true`（否则批次边界首尾帧硬切、衔接断裂）。
- ⚠️ **必须用最新源码重新转译**（2026-11-21 两处修复，旧转译产物会静默出错）：
  ① `stripPortraitDescriptions` 的正则原先会剥掉**节拍正文里任意破折号之后**的内容
  （`【片段节拍1】张三推门进来，低声说——你终于回来了。他把包扔在沙发上。` ⇒ 只剩前半句）
  ⇒ **对白与动作整段丢失**，且不报错。现已锚定在「形象照名」之后；
  ② `mergeBatchEpisodes` 现会修正**批次边界**那一段的 `isDerivative`
  （原先每批第 0 个片段恒被判非衍生 ⇒ 批次边界首尾帧硬切，批次衔接断）。
  ⇒ 每次开工前重新跑一遍 §2 的转译，别复用上次的 `/tmp` 产物。
- `batchIndex` / `prevBatchEnding`：**2026-11-16 已补齐队列路径**（后端 processor 与 service
  同源处理）⇒ 第 2 批起用「上一批末片段收尾」承接，批次边界不再断裂。
  ⚠️ 若目标环境**未 rebuild 后端**，这两个字段在队列路径仍被丢弃 ⇒ 每批都接「上集结尾」。
- `episodeOutline`（事件分桶）：从步骤 5 的 `episodeOutlines` 按 `episodeNumber` 取
  `eventBuckets`，拼成 `thisEpisode / reservedForLater / doNotShowYet` 三段文本一并传
  （复用 `workflow/utils/episodeOutline.ts` 的 `buildEpisodeOutlineText`，§2 的转译清单已带上）。
  ⚠️ 两点须知（2026-11-26 核实）：
  ① **pilot 页面目前算了这个字段但没发出去**（creator PC 页面会发；后端 DTO 接收 `episodeOutline?: string`）
  ——agent 传上更稳，属 agent 侧加强；
  ② `episodeOutlines` **不落库**（不在项目 / 分集任何白名单里）⇒ 只有新建模式能从步骤 5 的内存产物里拿到；
  **续作模式读不到 ⇒ 不传**（后端该块为空），并在报告里注明。

**⚠️ 输出截断（`truncated`，2026-11-26 补，极易漏）**：片段分解的响应是
`{episodes:[...], truncated?: boolean, repairStrategy?: string}`。`truncated === true` 表示该批模型输出
超预算、JSON 半截被修复管线**裁到了最后一个完整片段** ⇒ **这一批的片段是残缺的**（后面的节拍没演到），
而任务照样显示成功。⇒ **每批必查**：

| 信号 | 含义 | 处置 |
|---|---|---|
| 某批响应 `truncated === true` | 该批输出超预算被裁 | 把这一批**切小重跑**（对整集剧本用 `splitScriptByBeats(script, 1)` 得到按单拍的切分，只重跑对应的那几拍）；或换 `outputTokenBudget` 更大的模型并**重跑整集**（不要混用两个模型的产物） |
| 任务因输出被长度截断而失败（续写耗尽） | 模型输出预算不够 | 同上，减小批 |
| 整集片段数 > 节拍数 × 2，且某批片段数异常多 | 模型在复读剧本 | 重跑该批（§6.1） |
| 自建小上下文模型报 `N tokens exceeds context 32768` | 该模型装不下片段分解的大 system prompt | **换云端大上下文模型**（自建 / 本地推理模型失败不再静默兜底到云端，见坑 #90） |

**其余请求字段**：`{script: 批次文本, characters: 过滤后, scenes: 过滤后, props: 过滤后,
model:textModel, episodeNumber:<集号>, maxEpisodeDuration:<15 或 30>, creationMode, genre, agentType,
subStyle, artStyle, aspectRatio:<锁定画幅>, episodeOutline?, batchIndex, prevBatchEnding, projectId, async:true}`
（可选 `preview?: boolean`——只回预览信息不生成，核对提示词时用；多传 DTO 外的字段 ⇒ 400。）

**轮询与超时**：`async:true` 返回 `{jobId, status:'queued'}` ⇒ `GET /api/creator/queue/job/:jobId`
每 3-5s 一次。队列路径**单次最坏 40 分钟 × 最多 3 次尝试 ≈ 120 分钟**（2026-11-25 放宽：后端队列超时
600s → 1200s；自建模型的非流式 300s 断流已改流式聚合）⇒ 单批轮询上限按 **130 分钟**，不要 60 分钟就判死。

**补默认值**（pilot 页面口径 + agent 侧统一）：id 缺失补 uuid；`videoGenerationMode='reference_image'`；
`videoDuration=episodeMaxDuration`；`index` 顺位；`shots[].id` 补齐。
⚠️ pilot 页面对 `model` / `videoResolution` 的兜底是「视频模型列表第一项 / `480p`」——
**agent 一律写锁定值**（`model=videoModel`、`videoResolution=<锁定分辨率>`）：提交视频时的全局分辨率取自
`episodes[0].videoResolution`，写锁定值才能保证页面与 agent 口径一致。
落库：分集数据（episodes 全量）+ 项目数据（**全量**：锁定值 + 三模型 + `era`/`relationshipNetwork`
**原样透传**，只把 `videoModel` 更新成锁定值）。


### 步骤 11.5 · 片段审阅 agent（片段生成后、出视频前）

对步骤 11 产出的**整集片段**做一次审阅（分镜提示词合理性 / 主体引用 / 镜头语言 / 时长分配）。

```bash
POST /api/creator/script/review-episodes
{ "script": "<剧本正文>", "episodes": [<全部片段对象>],
  "characters": [{"id":"<id>","name":"<名>","fullBodyImages":[{"name":"<形象照名>"}]}],
  "mode": "review", "creationMode": "<mode>", "model": "<textModel>",
  "projectId": "<id>", "async": true }
```
→ `{ mode:"review", report:"<片段审阅报告 Markdown>" }`

- 报告结构：`## 审阅结论` / `## 逐项检查结果`（**14 个维度**，第 12 项含 12.1 镜头决策 / 12.2 情绪词与画面分层 /
     12.3 对白归属三个子项；✅⚠️❌ 编码；2026-11-24 起原「合规风险」项已删除）/ `## 问题清单` / `## 修改建议`。
     审阅会重点查、也最容易出 ❌ 的几项：出镜角色的**形象照覆盖度**（每个出镜角色都必须标注形象照或「多视图」托底）、
     带形象照标记的角色 prompt 里**不应再写服装文字**、`{对白}` 之前最近的那个角色名**必须是说话人**
     （否则出片串台词）、相邻片段的 `isDerivative` 标记与尾帧→首帧承接。
- ⚠️ **报告结构随创作模式不同**（2026-11-29 三模式隔离，2026-11-30 二次升级）：上面的「14 个维度」是付费短剧的；
     电影叙事是 14 项、氛围影像是 16 项，**末尾都多一项「可生成性」**（视频模型拍不拍得动：画内人数、每镜两层运动、
     手上的精细活、关键道具是否被遮住又露出、递物与接触是否放在切点上；氛围影像另查无人项目里会不会凭空画出人），
     并会查「上一片段末镜里已完成的动作 / 变化，有没有被下一片段重演」。**不要按付费短剧的项数去对号**。
- **可选的按建议改写**（`mode:"modify"`）：返回的是**结构化变更集**（不是 diff）：
  ```json
  { "mode":"modify", "changes": { "episodes": [
      { "id":"<片段id>", "videoPrompt":"<新的完整提示词>",
        "shots":[{"id":"<镜id>","prompt":"<新的完整镜提示词>"}] },
      { "id":"<片段id>", "deleted": true },
      { "id":"__new__1", "title":"…", "description":"…", "shots":[…] } ] } }
  ```
  ⇒ 按 `id` 合并回片段数组（只覆盖返回里带了的字段；`deleted:true` 表示删该片段；
  `__new__` 前缀 = 新增片段）。**新值是完整新提示词，不是修改说明** ⇒ 直接覆盖，不要拼接。
- ⚠️ 该端点**不分批**：一次带全部 episodes（20-36 个片段），慢模型可能吃紧；
  失败就降级为「跳过片段审阅、继续出视频」，并在报告里注明。
- ⚠️ 改写片段提示词**不等于**改剧本（片段台词必须逐字来自剧本）⇒ 只改分镜表达，
  不要在片段层改台词内容。

