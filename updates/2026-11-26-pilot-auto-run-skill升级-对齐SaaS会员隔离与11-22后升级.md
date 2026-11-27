# 2026-11-26 pilot-auto-run skill 升级——对齐 SaaS 模式 / 会员登录隔离 / 11-22 之后的功能升级

> 触发：用户——「`docs/skills/pilot-auto-run/SKILL.md` 也存在很多问题，对齐 pilot 的功能优化升级，
> 注意主系统升级了 saas 模式，会员登录隔离」。
> 范围：只改文档（权威手册 + 两份指针文件的 description 与内容清单），**不改任何前后端代码、不重启服务**。
> 上一次系统性升级对齐到 2026-11-22（见 `updates/2026-11-22-pilot-auto-run-skill升级-对齐11-20至11-22排障与40条移植复审.md`）。

---

## 一、结论先行

| 项 | 结果 |
|---|---|
| 手册 | `docs/skills/pilot-auto-run/SKILL.md`：1951 行 → 2433 行；原稿 1688 行（86%）逐字节保留，264 行被更正，新增 / 改写 746 行 |
| 指针 | `.claude/skills/pilot-auto-run/SKILL.md`（项目级）与 `~/.claude/skills/pilot-auto-run/SKILL.md`（用户级）：description 同步，三份文件 description 逐字节一致（629 字符） |
| 高危问题 | 更正 10 处——照旧手册执行会**直接跑不通或行为出错**（见 §3.1） |
| 中危问题 | 更正 18 处——口径过时、与源码相反或自相矛盾（见 §3.2） |
| 新增内容 | §0 登录与账号、§0.5.1 账号与环境闸门（SaaS 自备配置核对表）、铁律 #21~#26、坑 #84~#96 |
| 实测验证 | sucrase 转译方案（7 文件，产物可加载、零 `@/` 残留）、`pickBeatsPerBatch` 取值、`planVideoSubmit` 返回值、形象照按集过滤语义、登录脚本解析逻辑（离线）——见 §8 |
| 附带发现 | **一个后端回归**（片段级接口归属校验查错表，dev 已加载）——不在本次范围内，**未修**，见 §9 |
| 未做 | 手册中的接口没有发真实请求逐个验证（未登录）；未提交 git |

---

## 二、核查方法与证据来源

以**代码与模板现值为事实源**，逐条对照手册断言：

1. **后端**：controller 路由、DTO 字段全集（全局 `ValidationPipe` 开了 `forbidNonWhitelisted`）、
   service 关键行为、守卫与拦截器（`app.module.ts`、`MemberJwtGuard`、`HttpExceptionFilter`、
   `ResponseInterceptor`、`MemberEnvInterceptor`）、`model-router.service.ts` 的 SaaS 凭证闸门。
2. **提示词模板**：`backend/src/assets/prompts/drama/shared/DIRECTING_CORE.md`、
   `workflow/EPISODE_GENERATION.md`、`workflow/modes/**`、`SCRIPT_REVIEW.md`、`EPISODE_PROMPT_REVIEW.md`
   （`ai-model.service.ts` 含 NUL 字节，检索一律加 `grep -a`）。
3. **前端 pilot**：`projectStore.ts`（白名单 / deriveProgress / 落库序列）、`Wizard.tsx`（步骤定义）、
   各 `Step*.tsx` 的真实请求体、`videoAssembly.ts` / `submitVideo.ts` / `prompts.ts` 的 import 与签名、
   `episodeBatching.ts`。
4. **变更文档**：`updates/` 中 11-18、11-22 ~ 11-26 与本 skill 相关的各篇。
5. **只读查库**（dev 库 `shotlib_local_dev`，PG 14.15，已 `select version()` 确认集群）：仅用于 §9 的交叉验证。
6. **实测**：sucrase 转译 + 产物冒烟（§8.1）；登录脚本的解析逻辑用假响应离线测试（§8.2）。

过程说明：一开始并行派了 6 个只读核查 subagent，启动约 30 分钟后用户手动停止了其中 5 个；
之后由主 agent 直接核查（本文所有结论都来自主 agent 自己读到的代码 / 模板 / 实测）。
唯一跑完的那个（前端契约核查）产出的高危结论，主 agent 逐条抽查了 10 条（`videoAssembly.ts`
的值导入、`planVideoSubmit` 的 `ratio` 与返回字段、`pickBeatsPerBatch` 取值、`PROJECT_DATA_FIELDS`
项数、步骤 13 的合成、任务名、画幅写死 9:16、形象照条目写法、`StepEpisodes` 请求体），全部属实后才采纳。

---

## 三、核查发现

### 3.1 高危（照旧手册执行会跑不通或行为出错）

| # | 旧手册的说法 | 实际 | 证据 |
|---|---|---|---|
| H1 | §0 把登录账密硬编码为超管默认账号密码 | 密码以库为准、可被自助修改；**登录账号决定可见数据、所用配置、任务归属**。手册要求 agent「不得翻代码找默认密码」，自己却写了默认密码 | `auth.service.ts` 的 `doEnsureSeedAdmin`（仅首次创建用 env，之后不覆盖密码） |
| H2 | 续作模式「罗列当前系统全部项目」 | 只列得到**当前登录会员名下**的项目；存量项目全在 uid=1 名下 | `project.service.ts getProjects`：`WHERE p.member_id = :memberId`，缓存 key 含 memberId |
| H3 | 全文没有 SaaS 模式内容 | `SAAS_MODE=true` 时会员严格自备 28 个配置键，不回退 env；没填 ⇒ 模型 `enabled:false` 或提交 400 | `member-env.keys.ts`、`member-env.context.ts`、`model-router.service.ts`（`missingMemberCredential`） |
| H4 | §2 称 `videoAssembly.ts` 的 `@/` 导入全是 `import type`，转译产物零依赖 | 有 **2 条值导入**（`dialogueTiming`、`characterTokenUtils`），转译后残留 `require("@/...")`，runner 启动即 `Cannot find module` | `pilot/contracts/videoAssembly.ts:23-30`；转译实测 |
| H5 | §2 的转译命令 `npx sucrase <单个文件> --transforms typescript -d <目录>` | sucrase 命令行**只接受目录**作输入，单文件写法直接报 `scandir` 错 | `sucrase --help`：`Usage: sucrase [options] <srcDir>`；实测 |
| H6 | 步骤 12 的 `planVideoSubmit` 调用没传 `ratio` | `ratio` 缺省回退硬编码 `'9:16'`，非竖屏项目提交体就错了 | `pilot/video/submitVideo.ts`；转译实测 `ratioDefault:"9:16"` |
| H7 | 「预热入参与真实提交必须同源（用 `plan.prewarm`）」 | `planVideoSubmit` 返回值只有 `mode / endpoint / body`，**没有 `prewarm`** | 转译实测 `hasPrewarm:false` |
| H8 | 坑 #9「陈旧行自愈（Bull 无在途任务，自动放行）」 | 该机制已移除：`checkDuplicateVideoTask` 现在**只做核验 + 429，绝不修改任务行** | `episodes.controller.ts` 的 `checkDuplicateVideoTask` 及其注释 |
| H9 | 全文未提限流 | 全局 **100 次/分钟/IP**；登录 **10 次/分钟**。多 subagent 并行 + 多轮询很容易撞 429，且 429 有「限流」与「防重」两种含义 | `app.module.ts` 的 `ThrottlerModule.forRoot`、`auth.controller.ts` 的 `@Throttle` |
| H10 | 片段分解不检查 `truncated` | 响应带 `truncated`：某批输出超预算被修复管线裁到最后一个完整片段时任务照样成功 ⇒ 拿一批残缺片段继续出视频 | `episode.dto.ts` 的 `GenerateEpisodeResponse` |

### 3.2 中危（口径过时 / 与源码相反 / 自相矛盾）

| # | 旧手册的说法 | 实际 |
|---|---|---|
| M1 | 每批拍数「按预算 2-6 拍/批」；坑 #22 又说「切 3 拍/批」 | `pickBeatsPerBatch` 实际只返回 **2 或 3**：预算 > 0 且 < 60000 ⇒ 2；其余 ⇒ 3（转译实测 7 组取值） |
| M2 | 片段分解 job 轮询上限 60 分钟 | 队列单次最坏 40 分钟 × 最多 3 次尝试 ≈ 120 分钟（2026-11-25 放宽），上限应按 130 分钟 |
| M3 | 密度基线表（§0.5）与新旧形态表（§6.1）互相打架：「每拍 64-83 字（红线 70-110）」「旧形态 70-110」「每片段 ≤ 35 字」「12-15 拍 / 24-36 片段」 | 以模板现值为准：片段对白上限 付费短剧 60 / 故事短片 50；硬约束是「片段数 ≤ 节拍数 × 2」；模板两处的节拍数举例本身就不一致（8-12 与 12-15），不作判据 |
| M4 | 审阅「19 个维度」「维度 16-22」「第 15 项角色清单覆盖检测」 | 2026-11-24 删掉「合规风险」项后：剧本审阅 21 项 + 「9 之二 对白装得下」；片段审阅 14 项（第 12 项含 3 个子项）；角色清单覆盖检测是第 14 项 |
| M5 | 「步骤 12 · 逐片段视频生成 + 整集合成」「步骤 13 纯 UI，agent 无需 API 动作」 | 与源码相反：合成在**步骤 13**（`StepMergePreview.tsx`），该步骤不受门控 |
| M6 | 任务名 `生成片段视频: …` | 实际是 **`生成视频: <片段标题>`**；task_type 清单漏了 `episode-compose` |
| M7 | 一处写「白名单固定 19 项」 | pilot 是 18 项（creator 19 项，多 `musicPrompts`） |
| M8 | `assets/bulk` 出现 12 次，从未写 HTTP 方法与请求体 | 方法是 **PUT**，body 是 `{assets:[{id, category, asset_key, episode_number, data}]}`；且按 `data.name` 同名合并并返回 `idRemap` |
| M9 | 批量 `check-cache` 被写成 IR 预热的主流程 | pilot 页面走**逐片段** `preprocess`；批量 `check-cache` 是 creator PC 批量队列的口径 |
| M10 | 「`currentAvatarIndex` 有值 ⇒ 已确认」 | 新角色本来就是空 / 0，页面第一张恒显示为当前头像 ⇒ 不能用它判断是否确认 |
| M11 | 截帧、剧本任务查询失败的处理未提 | 截帧失败是 HTTP 200 + `success:false`；`GET script/job/:id` 在 job 不存在时也是 200 + `success:false` |
| M12 | `llm-tasks` 建单 body 漏 `sub_id` | 后端视频防重按「`user_id` + `sub_id` + `task_type='episode-video'`」找行 |
| M13 | pilot 页面与 agent 的行为差异未说明 | 页面建项目写死 9:16、不传图片档位；形象照默认名 `形象照N`、`episodeNumber: 0`；片段分解没发 `episodeOutline`；`model` / `videoResolution` 兜底是列表第一项 / 480p |
| M14 | 未提 4K 档位（2026-11-23） | 请求新增可选 `resolution`（`1k/2k/4k`），不传 = 长边 2048；creator PC 默认 `4k`，pilot 页面不传 |
| M15 | 未提自建 / 本地推理模型不再静默兜底（2026-11-25） | `fallback:false` 的模型作为主模型失败时直接抛真实错误 |
| M16 | 「IR 缓存全量失效」只写了 2026-11-21 那一次 | 2026-11-26 SaaS 改造又把签名版本从 v4 升到 v5（direct v6 → v7），存量 IR 行再次整批失效 |
| M17 | agentType「`recommended` 优先，否则第一项」 | `agent-types.json` 里没有 `recommended` 标记 |
| M18 | 「页面改完立即落库」「用户在页面切了风格但没选子风格」 | 页面下拉只改内存，要点「下一步」且三项选齐才落库；切主风格同时清空 5 个字段 |

### 3.3 排版与引用

- 行号引用会漂移（`projectStore.ts:241`、`imageModelSelection.ts:17-19`、`minimaxh3-ir.service.ts:1717-1737` 等）→ 改为只引文件 / 函数名。
- `resolveImageModelForMode` 实际定义在 `shared/utils/imageModelCapability.ts`。
- 坑 #65 写「四个字段」却列了六个；坑 #53 漏了清空的两个字段。

---

## 四、修订方案与落地方式

**原则：未涉及的段落逐字节保留，只动核对过的地方。** 不整篇重写——手册里 96 条坑是实战沉淀，
重写容易丢细节，也容易在"照抄"时引入新偏差。

落地方式：一个补丁工具（`/tmp/pilot-skill-revision/_patch.py`，不入库）+ 7 个补丁脚本：

- 区段替换：以**完整标题行**为起止锚点；
- 整条替换：以「行前缀 → 行前缀」为区间；
- 单点替换：精确子串，必须恰好出现指定次数；
- **所有锚点必须唯一；一个补丁里任何一处对不上就整体不写盘，并一次性列出全部不匹配项。**

这套断言在落地过程中拦下了 10 次锚点错误（都是我凭印象写的原文与实际有出入——半角/全角括号、
缩进空格数、加粗标记位置、多写了几个字），没有一次写坏文件。

---

## 五、逐章节改动

| 位置 | 改动 |
|---|---|
| frontmatter `description`（三份文件） | 开头加「以指定会员账号登录…」；「罗列当前系统全部项目」→「罗列当前登录会员名下的项目」；合成归到合并预览；人工确认点更正为两个；加一句会员隔离 + SaaS |
| 开头 | 加警示块：会员隔离、SaaS 严格自备、归属校验与限流三条硬影响 |
| 模式分流 | 续作模式标注「当前登录会员名下」；加两条：两种模式都先走 §0 登录与 §0.5；存量项目全在 admin 名下 |
| 输入与启动确认 | 对话顺序插入「登录账号」；新增第 2 项「登录账号」（原 2~6 顺延为 3~7，4 处引用同步）；模型选择前加「先按 `enabled` 过滤」；画幅表加「图片档位」一行 + 说明；注明 pilot 页面固定 9:16 |
| 铁律 | #4 加日志脱敏；#5 二次核查加 (d) 取数账号；#6 断点续跑先续登；#10 引用改 §0.5.3；#20 补截帧 / 任务查询；#14 标明 bulk 是 PUT；**新增 #21~#26**（账号即边界、SaaS 不代填不读取密钥、限流预算、token 只登一次、只认 enabled、他人资源 403/404 是隔离生效） |
| §0（重写） | 登录脚本（密码走环境变量、只登一次、失败时得到空串不抛异常）、响应字段、登录与登录态失败形态表、通用约定（失败响应统一形状、HTTP 200 ≠ 成功、超时、限流） |
| §0.5（重写为三小节） | **0.5.1 账号与环境闸门**（7 项：登录的是谁 / 是否 SaaS / 自备配置齐不齐 / 模型可用项 / 产物地址可达 / 限流余量 / 片段级接口自检）+ SaaS 自备配置与流程环节对应表；**0.5.2 代码口径闸门**（原表）；**0.5.3 口径基线**（按模板现值重写） |
| §1（重写） | 任务表按会员隔离；建单字段全集（补 `sub_id`）；task_type 补 `episode-compose`；任务名更正；视频任务行硬口径；新增「兜底找回 jobId」（`jobs-by-project` / `job-by-episode`） |
| §2（重写） | 改用 sucrase Node API 转译 7 个文件（含可直接运行的脚本）；依赖关系表；`buildUniversalReference` / `planVideoSubmit` 等完整签名；`episodeAssets` 链不可 require 的说明 |
| §3.1（重写） | 标题与内容改为「当前登录会员名下」；query 只认三个参数；补 `creative` 类别；直读 403 的含义 |
| §3.2（重写） | `loadProject` 是 5 个请求；白名单 18 项；继承模型也要过 `enabled`；图片档位续作时不传；摘要带账号 |
| §3.3 / §3.4 / §3.6 | 读分集的 403 / 404 含义；片段数正常形态改为硬约束；映射表「12 → 13」；报告要素加取数账号 |
| §4 引言 | 加「集号约定」 |
| §4.0 派活模板 | `TOKEN` 由主 agent下发、禁止自行登录；401 / 429 / 配置缺失 400 的处置；并发度要过限流这一关 |
| 步骤 0 / 0.5 / 4 / 4.5 / 5 | 建项目字段；agentType 无 `recommended`；audiences 默认三档标为 agent 侧约定；页面落库时机；剧本落库的集号与 403；审阅编号 |
| 步骤 6 / 6.5 / 6.7（重写） | 头像请求字段全集（补 `resolution` 等）；新增 **「全池落库」** 小节（PUT、body 结构、必须带全池、同名合并与 `idRemap`、软删行复活）；6.5 的确认信号改为只认对话回复；6.7 的 views / portrait 字段全集、条目写法对照表、`episodeNumber` 语义 |
| 步骤 7 / 8（重写） | 嵌套 DTO 字段全集；`metadata.requestedCount / actualCount` 部分成功的识别与处置；`overwriteAssetId` 在外层；SaaS 下本地磁盘的相对路径提示 |
| 步骤 11（内部三段重写） | (A) 载荷口径改为「无法 require，按表手工构造」；(B) 每批拍数真实取值表；`mergeBatchEpisodes` 的修正条件；`episodeOutline` 的两点须知；**新增「输出截断」处置表**；其余请求字段、轮询上限 130 分钟、默认值口径 |
| 步骤 11.5 | 维度数 14；补审阅重点 |
| 步骤 12（主体重写 + 串行要求重写） | 标题去掉「整集合成」；装配与提交带 `<集号>`；`ratio` 必传；IR 预热改为逐片段 `preprocess` 为主（`irBody` 6 字段、`cached / skipped / 在途` 三种状态、status 单次 50 个 id）；`check-cache` 降为可选的摸底工具；IR 缓存整批失效；SaaS 的 `MEMBER_IR_NOT_CONFIGURED`；两种 429 的区分；轮询的 404 / 403 含义；防重第二层的准确说法 |
| 步骤 12 增补 | 截帧失败是 200 + `success:false`；`index` 是数字且落库后会被重写 |
| 步骤 13（重写） | 改为「连看 + 整集合成」：合成是 agent 在这一步的唯一动作，含请求体与任务面板口径 |
| §5.0 / §5.2 / §5.3 / §5.4 | 项目数据的 409；409 的实际文案；删除接口的 403；bulk 标明 PUT；音乐的 SaaS 提示 |
| §6 / §6.1 | 完成输出加取数账号；§6.1 改为「只列异常信号」，删除互相矛盾的实测数字 |
| §7 坑清单 | 更正 #2 #9 #22 #49 #53 #60 #65 与 #13 #30 #44 的局部；**新增「2026-11-26」一组 #84~#96** |
| §8 | `TOKEN` 也走环境变量；长跑与登录态 |

---

## 六、新增口径要点

1. **账号即边界**：项目、资产、分集、任务、IR 记录都按登录会员隔离；必须用项目属主账号；
   他人资源：项目级 403「无权操作此项目」、任务 403「无权操作此任务记录 / 无权访问该任务」、
   片段级 404「分集不存在」。
2. **登录**：`POST /api/auth/login` → `data.data.{token, expiresAt, member}`，有效期默认 7 天；
   主 agent 只登录一次并把 token 下发；401「登录状态已失效」⇒ 重新登录一次，仍失败停下上报。
3. **SaaS**：开不开以 `GET /api/creator/member-env/settings` 的 `saasMode` 为准，不要假设；
   `values` 是会员 Key 明文 ⇒ agent 只判「是否已填」，不打印、不记录、不调用 PUT；
   遇 `MEMBER_TOKEN_MISSING` / `COMFYUI_NO_BASE_URL` / `MEMBER_IR_NOT_CONFIGURED` ⇒ 停下让用户去「设定」填。
4. **模型**：只在 `enabled===true` 里选（SaaS 下它 = 该会员凭证是否齐备）。
5. **限流**：全局 100 次/分钟/IP、登录 10 次/分钟；单轮询 ≥ 3s、同时活动的轮询 ≤ 2 个；
   `ThrottlerException: Too Many Requests` 是限流，「该片段已有视频生成任务在运行」是防重。

---

## 七、二次核查记录

| 风险点 | 核查方式 | 结论 |
|---|---|---|
| 补丁写坏文件 | 每个补丁的锚点断言；失败不写盘 | 7 个补丁全部通过后才落盘；过程中 9 次锚点不匹配均被拦下 |
| 误改未核对的段落 | 与原稿做行级 diff | 原稿 1952 行中 1688 行逐字节保留 |
| 残留旧口径 | 检索 20+ 个关键词（`生成片段视频`、`npx sucrase`、`prewarm`、`24-36`、`19 项`、`16-22`、`***REMOVED***`、`pilot-local` 等） | 全部清零或只余否定语境 |
| 结构完整性 | 脚本检查 | 33 个代码块围栏全部成对；表格列数一致；表格行缩进一致；无新增连续空行 |
| 列表与表格渲染 | 通读改动章节 | 修正 3 处：「1.5 登录账号」夹在有序列表中间、画幅表新增行缺缩进、铁律 20/21 之间多一个空行 |
| 内部引用一致性 | 检索「启动确认第 N 项」「§0.5.x」「坑 #N」 | 重编号后 4 处引用同步；新增坑编号 84~96 连续且被正确引用 |
| 三份文件 description | 逐字节比对哈希 | 一致，629 字符（低于 skill 描述 1024 字符上限） |
| 敏感信息 | 检索 | 手册与本文均不含任何账号密码、Key；手册明确要求日志脱敏 |
| 影响面 | 该手册只被 `.claude/skills` 指针与源码注释引用，无代码依赖 | 改文档不影响运行时 |

---

## 八、真实验证结果

### 8.1 转译方案实测（只读源码，产物写到 `/tmp`）

- 手册 §2 给出的 sucrase Node API 脚本：7 个文件全部转译成功，产物 7 个 `.js` 共约 117KB，`require("@/` 残留 0。
- 对照：手册旧写法 `npx sucrase <单文件> -d <目录>` 实测报错（`syscall: 'scandir'`）。
- 产物冒烟（只 require + 调纯函数，不发请求）：

| 验证项 | 结果 |
|---|---|
| `buildUniversalReference` / `planVideoSubmit` / `buildGlobalPrompt` 等导出 | 均为 function，全部可加载 |
| `pickBeatsPerBatch` | `32768→2`、`41536→2`、`60000→3`、`83072→3`、`360000→3`、`undefined→3`、`-1→3` |
| `planVideoSubmit` 返回键 | `["mode","endpoint","body"]`，`'prewarm' in plan === false` |
| `ratio` | 不传 ⇒ `"9:16"`；传 `"16:9"` ⇒ `"16:9"` |
| 零参考回退 | `mode:"video"`，endpoint `/api/creator/episode/<id>/video` |
| `isDerivativeVideoRefMode` | `first_frame→false`、`video→true` |
| `buildSceneFullPrompt` 拼接顺序 | `imagePrompt, 画风子分类段, 约束句, 画风hint` |
| `filterCharacterPortraitsByEpisode` | `[0]` 在第 1 集可见；`[0,2]` 在第 2 集只有 `2` 可见；`[0,2]` 在第 3 集（无本集照）两张都可见（回退）；`[0,3]` 在第 2 集 `0` 可见、`3` 不可见 |

### 8.2 登录脚本解析逻辑（离线，假响应）

用成功 / 密码错误 / 账号禁用三种响应体测试手册 §0 的脚本：成功时取到 token、过期时间、会员资料；
两种失败情形下 `TOKEN` 为空串、不抛异常，并打印出状态码与后端文案。

### 8.3 未验证（如实说明）

- 手册里的各个接口**没有发真实请求逐个验证**：验证需要会员账号登录，我没有向用户索取凭据，
  也没有使用仓库里能找到的默认密码去登录。端点、字段、行为均来自读代码与 DTO。
- 后端是否已加载某一版本，只通过「编译产物内容 + 进程启动时间」间接判断（§9），没有运行时请求佐证。

---

## 九、附带发现的后端回归（未修，待决策）

**现象**：2026-11-26「登录隔离核查与修复」给 `episodes.controller.ts` 的 9 个片段级接口加了归属校验
`assertEpisodeOwned`，但它拿**片段 id** 去查了**分集表**：

```ts
// backend/src/apps/portal/creator/modules/drama/interfaces/controllers/episodes.controller.ts
private async assertEpisodeOwned(episodeId, memberId) {
  const row = await this.dramaEpisodeRepo.findOne({        // CreatorDramaEpisodeEntity → creator_drama_episodes（分集表）
    where: { id: episodeId, member_id: memberId }, select: ['id'] });
  if (!row) throw new NotFoundException('分集不存在');
}
```

而这些接口路径里的 `:id` 是**片段 id**（pilot 页面 `StepVideo.tsx` 调 `preprocessH3IrApi(episode.id, …)`；
IR 表按片段 id 存；分集数据里的 `episodes[i].id` 也是片段 id）。

**证据**：

| 证据 | 结果 |
|---|---|
| 实体定义 | `CreatorDramaEpisodeEntity` → `@Entity('creator_drama_episodes')`，`@Unique(['project_id','episode_number'])`，是分集表 |
| 片段存哪 | `syncScenesFromEpisodeData` 把片段写到 `creator_drama_scenes` / `creator_drama_scene_data`；前端片段 id 只存在于 `creator_drama_scene_data.data->>'id'` |
| 只读查库（dev，PG 14.15） | 1565 条片段数据里，片段 id 命中分集表 id 的 **0 条**；命中片段表 id 的 0 条 |
| 编译产物 | `backend/dist/.../episodes.controller.js`（11-26 18:26）含 `assertEpisodeOwned` 6 处，实现与源码一致 |
| 进程 | dev 后端（3001）11-26 18:40:43 启动，晚于编译时间 ⇒ **已加载该版本**；build（3002，17:01 启动）与 stable（`dist-stable` 不含该代码）未加载 |
| 运行时佐证 | **没有**：重启后 dev 访问日志里 IR 预热 / IR 状态 / 视频任务查询这些接口一次都没被调用过（364 条 `/api/creator/episode/` 记录几乎全是 PC 页面轮询 `minimaxh3-ir/logs`） |

**影响（按代码推断，未做运行时验证）**：`POST :id/minimaxh3-ir-preprocess`、`GET minimaxh3-ir/status`、
`GET :id/minimaxh3-ir-detail`、`POST :id/minimaxh3-ir-reset`、`POST minimaxh3-ir/check-cache`、
`POST minimaxh3-ir/export`、`POST minimaxh3-ir/import`、`GET :id/video-task/:taskId`、
`POST :id/video-task/:taskId/cancel` 对**所有人**（含属主）返回 404「分集不存在」⇒ H3 视频的 IR 预热与
视频任务状态轮询在 dev 上会失败。原修复文档的验证只有 `tsc` 与一个不触达校验的 spec，没有做真实请求验证。

**处置**：不在本次范围内，未改后端。手册侧做了两件事：§0.5.1 第 7 项加了开跑前自检，坑 #96 记录了现象与证据。
**建议修法**：改查 `creator_drama_scene_data`（`data->>'id'` = 片段 id 且 `member_id` = 当前会员），
或经 `creator_drama_scenes.episode_id` 关联到分集后校验分集属主；修好后删除手册 §0.5.1 第 7 项与坑 #96。

---

## 十、未做 / 边界

- 没有修改任何前后端代码，没有重启任何服务。
- 没有提交或推送 git。手册文件在 git 里是「已暂存重命名 + 工作区修改」的状态，保持不变。
- 用户级指针 `~/.claude/skills/pilot-auto-run/SKILL.md` 在仓库之外：按它自己写明的同步规则，
  只同步了 description 与「手册内容清单」两处，没有改其它内容。
- 手册里少量未逐条核实的数字保留了原表述（如 `numImages` 补齐上限 8、IR 错误注解「16 条规则 + 兜底」、
  ComfyUI 分组没有双能力模型），它们来自此前几轮的实测记录。

---

## 十一、需要用户做的事

1. **决定 §9 的后端回归怎么处理**（是否由我修）。修好之前，dev 上由 agent 托管的 H3 视频链路会在步骤 12 受阻。
2. 重读一遍手册的 §0、§0.5.1、铁律 #21~#26——这几段是新增的行为约束，请确认与你的预期一致，
   尤其是「agent 不得读取会员 Key 的值」「不得用翻到的默认密码登录」这两条。
3. 下次用这个 skill 时留意：登录账号、SaaS 自备配置核对、限流这三处是新增步骤。

---

## 十二、后续（同日）

本文 §九 的后端回归与 §十一 的两件待决事项，当天已有后续：

1. **后端回归已修复**（用户指示「上面的错误修复一下」）：
   见 `updates/2026-11-26-修复片段级接口归属校验查错表.md`。
   手册里为它临时加的「开跑前自检」项（§0.5.1 第 7 项）与坑 #96 已删除。
2. **登录方式改为链接授权**（用户要求「给出登录链接，用户通过网页登录后返回登录信息」）：
   agent 不再接触账号密码，改为发起授权请求 → 用户在网页登录并点同意 → agent 取回登录信息。
   见 `updates/2026-11-26-agent链接授权登录-不接触密码.md`。
   手册 §0 已重写为「0.0 登录方式：链接授权」，本文 §六 第 1 条与 §十一 第 2 条里「账号密码由用户提供」的
   描述随之作废；「不得读取或代填会员 Key」仍然有效。
   坑清单现为 #1~#96（新增的 #96 是「链接授权的四个坑」，与 §九 提到的旧 #96 不是同一条）。
