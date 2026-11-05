# 2026-11-05 pilot-auto-run skill 升级：续作模式（列项目 → 选分集 → 问下一步 → 可全部托管）

## 需求

升级 `.claude/skills/pilot-auto-run/SKILL.md`，增加：

1. **罗列当前系统所有项目**的功能；
2. **打开项目继续创作**；
3. **选择进入的分集**；
4. **根据分集的进度自动询问下一步做什么**；
5. **可以全部托管**（无人值守跑完剩余步骤）。

## 方案

原 skill 只有一条「新建模式」链路（输入话题 → 13 步全自动跑完一整集），
无法「接着上次那部继续做」。本次新增**续作模式**作为并列入口：

- 顶部加「模式分流」段：**新建模式**（给了话题）与**续作模式**（提到已有项目/继续/
  接着/做下一集）二选一，两者都出现则先续作；
- 新增 **§3 续作模式**（A 列项目 → B 打开项目 → C 列分集+逐集推断进度 →
  D 问下一步 → E 全部托管 → 交付报告），原 13 步等章节顺延为 §4-§8；
- 续作模式的**执行细节零新写**：完全复用既有 §4 13 步 / §5 分集数据契约 /
  §2 装配保真 / §1 任务面板协议，新章节只定义「入口怎么来、用哪些参数、下一步做什么、
  要不要托管」；
- 续作模式的参数**一律从已有项目/分集继承**（模型/画幅/分辨率/风格选项/话题），
  不把新建模式那 6 项确认重新问一遍；仅「目标环境」仍需确认一次；
- 「问下一步」只问**一次**（给出进度事实 + A~E 五个选项）；用户回「全部托管」则该次询问
  自动跳过，进入零询问托管。

### 关键设计决策

| 决策 | 取法 | 理由 |
|---|---|---|
| 进度判定口径 | 与 pilot `deriveProgress` 同源，判定用**可见列表** `episodes.filter(e=>!e.deleted)` | pilot 页面用全量 `every`（含 deleted），agent 执行侧必须与步骤 12 的片段口径一致 |
| 锁定值来源 | 项目 `projectData.data` + 项目行 `aspect_ratio` + 该集片段 `videoResolution` | 同一部剧前后两段规格必须一致，否则画面/时长不连贯 |
| 已有产物 | 默认**跳过**（幂等），重做只限用户点名对象 | 续作不是重跑；重生成要花钱且会覆盖 |
| 托管范围 | 默认「当前这一集」；「整部剧」→ 本项目所有未完成分集；「所有项目」→ 全量 | 一句话可扩展，默认最保守 |
| 空集（新建分集） | 步骤 0 跳过（项目已存在）、步骤 1-3 用继承值，从步骤 4 跑 | 不该为已有项目重复走选项确认 |

## 源码核实（新增章节的全部事实源）

| 事实 | 核实来源 |
|---|---|
| 项目列表端点与分页 | `backend/.../project-sync/controllers/project.controller.ts:27`（`GET projects`）+ `dto/project-sync.dto.ts:79`（`status/page/pageSize`）+ `services/project.service.ts:246`（**drama+instant 合并后统一分页**，默认 pageSize=20，返回 `{list,total}`） |
| 项目行字段 | `entities/creator-project.entity.ts`（`category/type/aspect_ratio/episode_count/updated_at`） |
| 项目数据双层结构 | `services/project.service.ts:523`（返回 `{projectData:{data,version}, episodes}`）→ 字段在 `res.data.projectData.data` |
| **项目数据是全量替换** | `services/project.service.ts:581-660`（`saveProjectData` 直接用载荷覆盖 `data` 列，无字段合并） |
| 资产池行结构 | `services/project.service.ts:886`（`listProjectAssets` 按 `categories` 过滤，返回行含 `data` 实体 JSON） |
| 图片 URL 还原 | `shared/upload/image-asset.service.ts:365`（返回 `Record<assetKey,{url,thumbnailUrl,...}>`，**值是对象，取 `.url`**；空串=未还原） |
| 分集列表 | `controllers/drama-episode.controller.ts:21`（`GET drama/episodes?project_id=`）→ `services/drama-episode.service.ts:63`（按 `episode_number ASC`） |
| 分集详情与版本号 | `controllers/drama-episode.controller.ts:34` → `services/drama-episode.service.ts:74`（返回 `{episode, episodeData, scenes}`，`episodeData.version` 为乐观锁版本） |
| 进度推断口径 | `app/creator/.../pilot/persistence/projectStore.ts:157`（`deriveProgress`） |
| 载入/选集流程 | `projectStore.ts:257`（`loadProject`）、`:304`（`selectEpisode`） |
| 角色按集过滤、场景道具不过滤 | `projectStore.ts:319-328`（注释明写「creator 步骤3场景/道具库本就是项目级全量陈列」） |
| 图片 strip 与还原 | `projectStore.ts:133/614`（`stripCharacterForSave` / `hydrateImageUrls`） |
| instant 项目独立表 | `services/project.service.ts:539`（instant 走 `instantProjectService`，资产在另一套表） |
| 列表服务端缓存 | `services/project.service.ts:253`（`cacheService.getProjectList/setProjectList`） |
| 路由与深链 | `app/creator/src/app/AppRouter.tsx:37`（`/pilot/:projectId?`） |

## 逐文件改动

**唯一改动文件**：`.claude/skills/pilot-auto-run/SKILL.md`（纯文档，+263 行，402 → 647 行）
> ⚠️ 该文件已于同日**迁至** `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`
> （见文末「追加：skill 迁入 drama 模块」），本节描述的是迁移前的内容状态。

1. **frontmatter description**：拆成 (A 新建模式) / (B 续作模式) 两段，并写明各自的
   触发语（"给这个话题跑完全流程" → 新建；"打开项目继续创作/接着做/做下一集" → 续作）；
2. **新增「模式分流（先判模式，再动手）」段**：两模式对照表 + 两者都出现时的处理顺序；
3. **「输入与启动确认」** 标题改为「（新建模式专用；续作模式见 §3）」，并在开头加引用块
   说明续作时模型/画幅/分辨率/选项/话题一律继承、不得重问；
4. **铁律新增 2 条**：#8 续作默认不重做已有产物；#9 续作参数一律继承；
5. **新增 §3 续作模式**（6 个子节，见下）；
6. **章节重排**：原 §3 13 步 → §4、§4 分集数据契约 → §5、§5 断点续跑 → §6、
   §6 已知坑 → §7、§7 runner → §8（正文无 `§N` 硬引用，grep 确认无悬挂引用）；
7. **§6 断点续跑** 末尾补一句：逐集进度推断即本节口径，pilot 页面 deriveProgress 用全量
   `every`（含 deleted），差异只影响页面显示；
8. **§7 已知坑清单** 修掉原「两个 10」的编号重复（原第二个 10 改为 11），新增 12-20 共
   9 条续作专属坑（分页、缓存、双层、多行剧本、按集过滤、形象照≠头像、instant 不适用、
   可见列表口径、不重做已有产物）；
9. **§8 runner 形态** 补 `resume.mjs` 前置状态机（列项目→打开→逐集推断→打印进度表）与
   A/D/B-C 三条分叉、托管模式的资产池重拉与重入自检。

### §3 续作模式子节内容

- **3.1 A 步 · 罗列当前系统所有项目**：`GET /api/creator/projects?status=active&page&pageSize`，
  **必须翻页取满 total**（drama+instant 合并后统一分页，默认 20 会漏）；
  过滤 `category==='drama'`；`type==='instant'` 标注「pilot 流程不适用」；
  每行展示 `# / 名称 / 集数 / 画幅 / 更新时间 / id 前 8 位`（集数取 `episode_count`，
  为 0 时用分集列表实测兜底）；选中规则四条（点名 / 你选 / 没做完的 / 托管默认）；
  列表缓存导致找不到时直读 `projects/:id/data` 验证。
- **3.2 B 步 · 打开项目**：四个只读请求（projectData / assets/list / 分集列表 / models）
  + **图片 URL 还原**（collect assetId → `image-assets/resolve` → 取 `.url`，
  空串当缺失）；**继承锁定值表**（模型三件套 / 选项九项 / aspectRatio / videoResolution /
  topic+summary）+ 缺失兜底规则与「兜底项必须在报告逐项列出」；**全量替换警告**
  （写项目数据必须带全白名单字段，否则清空老项目风格/模型）。
- **3.3 C 步 · 列出分集 + 逐集推断进度**：分集详情取值位置（`res.data.episodeData.data`
  与 `.version`）；剧本取 `categories=script` 中 `episode_number` 匹配且 `created_at`
  最大的一行；角色按 `activeCharacterIds` 过滤（缺失回退全池）、场景道具不过滤；
  **进度判定表**（步骤 4/5/6/7/8/11/12 + 1/2/3 恒完成 + 9/10 随步骤 5）；
  **逐集进度展示表**（11 列）；分集选择规则与「新增一集」端点。
- **3.4 D 步 · 按进度「询问下一步做什么」**：先给事实再给选项的**问法样例**（5 个选项
  A/B/C/D/E）；**断点→建议动作→落库映射表**；**空集特例**（步骤 0 跳过、1-3 用继承值）；
  B/C 必须是幂等单步执行且重做后立刻回写 + 重算进度。
- **3.5 E 步 · 全部托管**：托管范围三档（当前集 / 本项目全部未完成集 / 所有项目）；
  托管期三条禁止（不重启服务 / 不 UPDATE 活跃字段 / 不擅自重生成视频）；
  沿用既有护栏（视频防重、IR 改输入侧 ≤2 次、重试降级、llm-tasks 建单回写）；
  **多集托管每集开始前重拉资产池**（防旧池 bulk 软删他集行）；每集小结要素；
  中断后可重入；任务条目名带集号。
- **3.6 交付报告要素**：项目 id/名 + `/pilot/<projectId>` 深链 + 选中集 + 继承/兜底参数
  清单 + 完成到第几步 + 合成视频 URL + 任务统计 + 未完成项与原因。

## 二次核查

### 1. 逐风险点评估（新增内容会不会把执行带歪）

| 风险点 | 评估 | 处置 |
|---|---|---|
| 续作时另起参数导致规格漂移 | 高（同一部剧前后模型/画幅不一致） | 铁律 #9 + B 步继承表 + 兜底项必须报出 |
| 写项目数据只带一两个字段 → 清空老项目风格/模型 | 高（`saveProjectData` 是全量替换，无合并） | B 步「全量替换警告」显式列出白名单全字段 |
| assets/list 读回的实体没有图片 URL → 步骤 6/12 拿不到参考图 | 高（持久化 strip 了 imageUrl） | B 步把「图片 URL 还原」列为关键前置，并写明 resolve 返回**对象**取 `.url`、空串当缺失 |
| 项目列表只取第一页 → 漏项目 | 中 | A 步「必须翻页取满 total」+ 已知坑 12 |
| 列表缓存导致「刚建的项目查不到」 | 中 | A 步给出直读验证路径 + 已知坑 13 |
| 取 `res.data` 当项目字段 → 全 undefined（看起来「继承到空模型」） | 中 | B 步取值位置写明 `res.data.projectData.data` + 已知坑 14 |
| 剧本取错行（多行） | 中 | C 步按 `created_at` 取最大行 + 已知坑 15 |
| 进度判定含 deleted 片段 → 误判已完成 | 中 | C 步与 §6 均写明可见列表口径 + 已知坑 19 |
| 托管模式误重生成已有视频（花钱+覆盖） | 高 | 铁律 #8 + E 步禁止项 + 已知坑 20 |
| 多集托管用旧池 bulk → 软删他集行 | 高 | E 步「每集开始前重拉资产池」 |
| 选到 instant 项目 → 流程根本跑不通 | 中 | A 步标注不适用 + 已知坑 18 |
| 分集写回 409（乐观锁） | 中 | C 步带 `episodeData.version`，409 重读重试 ≤3（与 §5 一致） |
| 章节重排产生悬挂引用 | 中 | grep 全文确认正文无 `§N` 硬引用；所有新引用均指向存在的章节（§3.1-§3.6/§4/§5/§6/§7/§8） |

### 2. 影响面（grep 调用方，非目标路径零改动）

- 本次**唯一改动文件是 `.claude/skills/pilot-auto-run/SKILL.md`**（纯 Markdown），
  `git diff --stat` 确认无任何 `.ts/.tsx/.json` 改动；backend/frontend 运行路径零影响；
- skill 内文新增的所有端点均**复用既有 pilot 端点**，无新增/改动任何接口：
  `GET /api/creator/projects`、`GET /api/creator/projects/:id/data`、
  `GET /api/creator/projects/:id/assets/list`、`POST /api/creator/projects/:id/image-assets/resolve`、
  `GET /api/creator/drama/episodes`、`GET /api/creator/drama/episodes/:episodeId`、
  `POST /api/creator/drama/episodes`、`GET /api/creator/models` —— 全部来自
  `pilot/api/projectApi.ts` 与后端既有 controller，**无新增接口**；
- 章节重排只改标题文字（§3→§4 等），13 步正文与分集数据契约正文逐字未动。

### 3. 独立验证

- 端点/字段/取值位置逐条回源码核对（见上「源码核实」表 15 项）；
- 章节编号连续性：grep `^#{2,3} ` 输出核对为
  模式分流 → 输入与启动确认 → 铁律 → §0 API 约定 → §1 任务面板 → §2 装配保真 →
  §3 续作模式(3.1-3.6) → §4 13 步 → §5 分集数据契约 → §6 断点续跑 → §7 已知坑 →
  §8 runner，**无跳号无重号**；
- 已知坑清单编号连续 1-20（原「两个 10」已修正）；
- 交叉引用检查：`§3.2`/`§3.3`/`§3.4`/`§3.5`/`§4`/`§5`/`§6` 全部指向存在的章节；
- 零回归面：纯文档，不触发任何运行时行为。

## 待用户验证

本次为纯文档改动，无运行时可验证项，需在下次实跑时观察：

1. 说「打开项目继续创作」→ 是否列出**全部**项目（含第 2 页以后的）；
2. 打开某项目 → 逐集进度表与建议下一步是否与 /pilot 页面显示的断点一致；
3. 回答 A（按建议继续）→ 是否只补缺失步骤、不动已有产物；
4. 回答 D（全部托管）→ 是否零询问跑到本集合成完成、任务面板条目带集号；
5. 打开一个**老项目**（模型/风格未存）→ 兜底项是否被逐项报出；
6. 托管整部剧（多集）→ 第 2 集开始前是否重拉资产池、他集角色/场景行是否未被软删。

---

## 追加（同日）：续作模式的两个执行前置补强

### 需求

实跑前复查发现两处会导致「照 skill 执行也跑不通」的缺口，补强。

### 改动（仍为纯文档）

1. **图片 URL 还原前置**（§3.2 B 步）：补明 assetId 收集口径（角色三组图片的 `assetId`
   + 场景/道具 `imageAssetIds` + 片段 `firstFrameImageAssetId`/`lastFrameImageAssetId`）、
   端点 `POST /api/creator/projects/:id/image-assets/resolve {asset_ids:[...]}`、
   响应是 `{assetId:{url,...}}` 的 map（**取值 `.url`，空串=未还原按缺失处理**）；
2. **项目数据全量替换警告**（§3.2 B 步 + 已知坑）：`PUT /api/creator/projects/:id/data`
   后端直接覆盖 `data` 列，续作写数据必须带全 PROJECT_DATA_FIELDS 白名单字段，
   只带一两个会把其余字段清空（老项目风格/模型丢失）；
3. **取值位置表述精确化**：`res.data.projectData.data` / `res.data.episodeData.data`
   与 `res.data.episodeData.version`，避免「直接取 data」歧义；
4. **videoResolution 继承时机**：该集片段值需 C 步载入分集数据后才可取（B 步已改口径）；
5. **项目级探进度成本**：A 步补「按 `updated_at` 倒序逐个探，探到第一个未完成的即用，
   不要一次性全探一遍」。

### 二次核查

- resolve 响应形状已回 `shared/upload/image-asset.service.ts:365-420` 逐字段核实
  （`url/thumbnailUrl/status/assetType/metadata/data`，且 drama 分支按 `asset_key` 匹配）；
- `saveProjectData` 全量替换语义已回 `services/project.service.ts:581-660` 核实
  （`data: globalData` 直接覆盖 + 乐观锁 version）；
- 上述五点均为**表述/口径补强**，未新增端点、未改动既有 13 步与新建模式流程；
- 零回归面：仍为纯文档改动。

---

## 追加：skill 迁入 drama 模块（源码树内）

### 需求

用户要求：在 `app/creator/src/modules/create/drama` 下新建 skill 目录，把 skill 文件放进去
（与它驱动的 pilot 代码同处一地）。

### 改动

1. **新增目录**：`app/creator/src/modules/create/drama/skill/`
2. **权威文件迁入**（`git mv`，保留文件历史）：
   `.claude/skills/pilot-auto-run/SKILL.md`
   → `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`（647 行，内容零改动）
3. **原位置留指针 stub**（24 行）：`.claude/skills/pilot-auto-run/SKILL.md`
   —— frontmatter（name + description）与权威文件逐字一致，正文写明「本文件是指针不是执行手册，
   执行前必须完整 Read `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`」。

### 为什么保留指针而不是直接搬走

Claude Code **只自动发现 `<项目>/.claude/skills/<name>/SKILL.md`**（用户级 `~/.claude/skills/`
与插件目录同理），源码树里的 skill 目录不在发现路径内。直接搬走会让本 skill 从可用技能列表里
消失、触发语不再自动命中（功能回退）。指针 stub 保留 frontmatter → 发现与触发照旧，
权威内容只在源码树一份，避免两处各改一份的漂移。

### 二次核查

1. **文件完整性**：迁入后 647 行、frontmatter 与正文与改版后完全一致（`git mv` 未改内容）；
2. **发现链路可用**：迁移后 skill 仍出现在可用技能列表中（frontmatter 有效）；
3. **前端构建零影响**：`app/creator/tsconfig.app.json` 的 `include:["src"]` 只编译 TS/TSX，
   `.md` 不参与；实跑 `npx tsc -b`（app/creator）**零错误零输出**；vite 不打包未被 import 的
   资源文件 → 该 .md 不进产物，只随仓库走；
4. **单一事实源**：权威内容仅一份（源码树），指针文件不含任何流程正文，不会与权威文件分叉；
5. **影响面**：git status 确认本轮仅动 `.claude/skills/pilot-auto-run/` 与
   `app/creator/src/modules/create/drama/skill/` 两处（+ 1 个 updates 文档），无任何
   `.ts/.tsx` 运行路径改动。

### 待用户验证

1. 下次说「按 pilot 流程自动做一部剧」，确认 skill 仍被自动触发并按指针读源码树那份执行；
2. 若不要这个指针（只要源码树一份即可），删掉 `.claude/skills/pilot-auto-run/` 即可——
   代价是该 skill 不再出现在可用技能列表、需手动指路调用。

### 备注

同目录还有一个 `drama-autopilot-dev`（开发型 skill，在 `.claude/skills/` 下，含
`references/` 子目录）。本次未动它——如也要一并迁入 `drama/skill/`，同样用
`git mv .claude/skills/drama-autopilot-dev app/creator/src/modules/create/drama/skill/`
+ 留指针即可，说一声我来做。

---

## 追加 2（11-06）：drama-autopilot-dev 一并迁入 drama 模块

### 改动

1. **整目录迁入**（`git mv`，保留历史）：
   `.claude/skills/drama-autopilot-dev/`（SKILL.md + references/api-contract.md +
   references/persistence-contract.md）
   → `app/creator/src/modules/create/drama/skill/drama-autopilot-dev/`
2. **原位置留指针**（26 行）：`.claude/skills/drama-autopilot-dev/SKILL.md`
   —— frontmatter 与权威文件逐字一致；正文写明权威文件 + 两份 references 的**完整路径**，
   并注明「skill 正文里的 `references/api-contract.md` 是相对该目录的路径，不要按 cwd 找」。
3. **顺带修正**：pilot-auto-run 指针文件的 frontmatter 与权威文件有一个字符差异
   （`→整集合成）` 处桩文件是全角 `）`、权威文件是半角 `)`）——改为**用权威文件的
   frontmatter 直接覆盖生成**，杜绝手抄漂移。

### 二次核查

| 项 | 结果 |
|---|---|
| references 可达性 | 两份 references 随目录整体迁移，SKILL.md 里的 `references/xxx.md` 是相对该目录的路径 → 迁移后仍可达（逐个文件存在性验证通过） |
| frontmatter 一致性 | 两个指针文件与各自权威文件 `diff <(sed -n '1,4p')` **逐字一致**（pilot-auto-run 的半/全角差异已修） |
| 发现链路 | 迁移后**两个 skill 都仍在可用技能列表**（自动发现与触发未断） |
| 前端构建 | `npx tsc -b`（app/creator）退出码 **0**——`.md` 不参与 TS 编译，也不进 vite 产物 |
| 影响面 | 纯文件位置迁移 + 指针新增，无任何 `.ts/.tsx` 改动 |

### 迁入后的最终结构

```
app/creator/src/modules/create/drama/skill/
├── drama-autopilot-dev/            ← 开发型 skill 权威文件
│   ├── SKILL.md
│   └── references/{api-contract,persistence-contract}.md
└── pilot-auto-run/                  ← 执行型 skill 权威文件
    └── SKILL.md

.claude/skills/                      ← 仅留指针（保证 Claude Code 自动发现）
├── drama-autopilot-dev/SKILL.md
└── pilot-auto-run/SKILL.md
```
