---
name: pilot-auto-run
description: 执行型 skill——(A 新建模式)给一个大模型话题，完全按 pilot（creator 内 /pilot 模块）的 14 步流程自动做完一整集短剧（建项目→选项→剧本生成→【剧本审阅∥观众审阅双线并行→汇总重写】→剧本分解→【头像多 agent 并行出候选→用户确认采用】→多视图+形象照→逐场景→逐道具→关系网/故事背景确认→片段分解→【片段审阅】→逐片段视频生成串行(含 PC 同款片段衍生/视频延长、H3 Context-IR 优化)→整集合成→合并预览连看片段)，除头像候选采用外全程零人工干预；(B 续作模式)罗列当前系统全部项目→打开项目继续创作→选择进入的分集→按该集进度自动询问下一步做什么→可全部托管(零询问跑完剩余步骤)。两种模式所有进度按 pilot 同款契约落库，打开 /pilot/:projectId 即可看到同步更新，任务面板可见全部任务。当用户说「按 pilot 流程自动做一部剧/给这个话题跑完全流程/无人值守做短剧」时用新建模式；当用户说「打开项目继续创作/接着做/把上次那部做完/列一下有哪些项目/做下一集」时用续作模式。
---

# pilot-auto-run：按 pilot 全流程自动做剧（无人值守执行手册）

本 skill 的执行者是一个**大模型 agent**（如 Claude Code）。你扮演 pilot 向导的「自动用户」：
直接调用 pilot 前端所用的同一套后端 API，按 pilot 的 14 步顺序执行，并按 pilot 的
落库契约（项目数据 / 资产池 / 分集数据 / llm-tasks）写入后端。执行期间用户打开
`/pilot/:projectId` 能看到每一步的同步更新；打开任务面板能看到任务条目。
（服务地址与链接口径见 **§0.1 / §0.2**：服务可能在局域网另一台电脑上，链接一律带真实 host。）

## 模式分流（先判模式，再动手）

本 skill 有两种模式，**先判模式**再执行对应流程：

| 模式 | 触发信号 | 入口流程 | 参数来源 |
|---|---|---|---|
| **新建模式** | 用户给了一个**话题**（"用 X 做个短剧"） | §「输入与启动确认」→ 步骤 0 建项目 → **步骤 0.5 预选+二次确认** → §4 14 步 | 启动确认项由用户给；**五个类型由 agent 按剧本预选后经用户二次确认** |
| **续作模式** | 用户提到**已有项目/继续/接着/上次那部/做下一集/列一下项目** | §3 续作模式（列项目 → 打开项目 → 选分集 → 问下一步 → 可托管） | **从已有项目/分集数据继承**，缺失才问 |

- 两者都出现（"打开这个项目接着做，另外再开一个新剧"）→ **先续作**，续作交付后再走新建模式。
- 续作模式的**执行细节**与新建模式完全共用 §4 14 步 / §5 分集数据契约 / §2 装配保真 /
  §1 任务面板——差别只在「入口怎么来、用哪些参数」。
- 续作模式会**问一次**下一步做什么（§3.4 D 步）；用户说「全部托管」则该次询问自动跳过，
  直接零询问跑完（§3.5 E 步）。

## 输入与启动确认（新建模式专用；续作模式见 §3）

> 续作模式**不走本节**：服务地址仍需确认一次，模型 / 画幅 / 分辨率 / 步骤 1-3 选项 / 话题
> 一律**从已有项目与分集继承**（见 §3.2 B 步），不要在续作时把这些问题重新问一遍。

必需输入：**话题（topic）**。
对话顺序固定为：①服务地址 → ②三模型 → ③画幅/分辨率 → ④步骤 1-3 选项 → ⑤衍生策略/项目名 →
⑥输入话题；话题给出即开跑，之后全自动（见文末「确认完成即全自动」）。
启动前向用户确认（或按用户指令直接采用）：
1. **目标服务地址（BASE，后端根地址）**——服务可能跑在**局域网另一台电脑**上：
   | 环境 | 后端（本机默认） | 前端（本机默认） |
   |---|---|---|
   | dev（默认） | `http://localhost:3001` | 5175 |
   | build | `http://localhost:3002` | 5176 |
   | stable | `http://localhost:3003` | 5177 |

   用户给了地址就**直接用**（如「后端在 http://192.168.1.20:3001」「用 X 那台机器」）；
   用户说「在另一台电脑上跑」但没给 IP ⇒ **问一句** IP 或主机名（`xxx.local` 也行，mDNS 同网段通常可解析）。
   **端口以用户给的为准**（另一台机器上可能是 3101/8080，不要按环境表硬套）。
   地址解析、连通性与「连的是哪台机」校验见 **§0.1 / §0.2**（开跑前必做）。
2. **默认模型选择（必选，确定后全程锁定）**：BASE 确定后立即 `GET {BASE}/api/creator/models`，
   按 type 分组列出可选模型（标注 recommended/能力位），让用户**逐一确认文本/图片/视频
   三个默认模型**（可各选一款；用户不挑则取 `recommended ?? 该组第一项`，但必须向用户
   报出最终选定值并获得确认）。**模型一经确定全程锁定**——`textModel`（步骤 4/5/11 的
   剧本生成/校验/分解/片段分解）、`imageModel`（步骤 6/7/8 的头像/多视图/形象照/场景/道具）、
   `videoModel`（步骤 12 全部片段视频，同步到本集所有片段）三个变量贯穿 14 步，
   中途不得更换、不得回退 recommended、不得按片段切换；projectId 级别的所有落库
   （projects/:id/data 的 textModel/imageModel/videoModel）与提交 body 的 model 字段
   一律用这三个锁定值。
3. **画幅与分辨率（必选，同样全程锁定）**：
   | 变量 | 选项 | 默认 | 用途 |
   |---|---|---|---|
   | aspectRatio | 9:16 / 16:9 / 1:1 / 4:3 | 9:16 | 建项目 `aspect_ratio`、装配与提交 body 的 `ratio`、状态查询 query |
   | videoResolution | 480p / 720p / 1080p | 480p | 步骤 11 片段默认值、步骤 12 全部片段 `resolution`（含状态查询 query）、衍生片段分辨率继承 |
   一并报出请用户确认；确认后锁定，全链路一律用这两个值，中途不得变更。
4. **五个「类型」不在此处逐项问**——创作模式 / 剧本类型 / 电影风格 / 子风格 / 画风
   改由你**按剧本（用户给的故事需求）预选**，在**建立项目之后**与用户做**一次汇总二次确认**
   （用户可改任意项），详见 **§4 步骤 0.5**。此处只定两个与剧本无关的固定项：
   | 选项 | 取值 | 默认 |
   |---|---|---|
   | 技能 skills | 固定清单 character/scene/dialogue/plot | 全选（告知用户可删减） |
   | 单集时长上限 episodeMaxDuration | 15 / 30 | 15 |

   **目标受众 audiences** 也一并挪到步骤 0.5 确认——它依赖创作模式，而创作模式那一步才定。
   ⚠️ audiences 为空时后端 `audience-review` 直接 400（"请至少选择一个目标受众群体"）⇒ 步骤 0.5 必须填上。
5. 项目名称（默认：`auto-{话题前12字}-{日期}`）。
6. **衍生策略**（可选，默认 `none`）：
   | 值 | 语义 |
   |---|---|
   | `none`（默认） | 不衍生，片段分解产出多少片段就生成多少 |
   | `last` | 仅对最后一个片段一键衍生 1 条 5s 延续片段 |
   | `all` | 每个片段生成视频后各衍生 1 条 5s 延续片段 |
   | `N,M,...` | 对指定序号（1 起，按可见列表位置）的片段衍生 |
   用户指令含「延长/续拍/衍生」或明确指定片段号时按上表执行，否则 `none`。

**确认完成即全自动**：以上 1-6 项确认完毕、话题给出后 → **步骤 0 建立项目** →
**步骤 0.5 预选 + 二次确认**（**生成前唯一的一次询问**）→ 步骤 4 起全自动，
你**不再向用户发起任何询问**，连续执行步骤 4-13 直到整集合成完成。中途失败走重试/容错/
断点续跑自恢复；只有不可恢复错误（重试耗尽仍失败、衍生链断且前序无法重出）才暂停并向用户
上报现状与已落库进度。

> **人工确认点共 2 个**（其余全自动，不再询问）：
> ① **步骤 0.5 的五项类型二次确认**（生成前，用户可改预选值）；
> ② **步骤 6.5 的头像候选采用确认**（用户要看到候选头像再决定采用哪张）。
> 用户若在启动时说「全程不用问我」「你定」⇒ 步骤 0.5 直接采用你的预选值（并在报告注明
> 「未人工确认，采用 agent 预选」）、步骤 6.5 自动跳过（默认采用首张）。

## 铁律（违反即返工）

1. **只调 API，零代码改动**：不改 backend、不改前端；所有行为用既有 HTTP 接口完成。
2. **不得重启任何服务**（dev.sh/build.sh 都由用户自己管）；你只发 HTTP 请求 + 读日志/库做只读验证。
   ⚠️ 服务在**远端机器**时，本机的库/日志**不是**目标环境（见坑 #44、#47）。
3. **完全按 pilot 流程与契约**，不得自创捷径（如跳过参考装配直接文生视频）。装配逻辑必须
   **复用 pilot 源码**（见「参考装配保真方案」），禁止凭印象重写。
4. **强日志**：每一步打「决策链/状态流转/落库键/轮询计数」日志；轮询必须能区分排队/执行/终态。
5. **二次核查**（开发铁律）：交付前逐项核对——(a) 落库字段与 pilot 白名单一致；
   (b) 打开 /pilot/:projectId 的断点推断（deriveProgress 口径，见下文）能到达步骤 12；
   (c) 任务面板条目齐全且终态正确。
6. **断点续跑**：任一步失败可整体重入——先读后写（先 GET 现状，缺什么补什么），幂等不重复生成。
7. 对话与文档一律中文。
8. **续作模式默认不重做已有产物**：已有视频 / 已有图 / 已有剧本一律跳过（幂等）；
   只有用户明确点名「重做/重新生成 X」才动那**一个**对象，其余保持不动。
9. **续作模式的参数一律继承**：模型 / 画幅 / 分辨率 / 风格选项 / 话题从项目与分集数据读，
   禁止在续作时另起一套新参数（否则同一部剧前后两段规格不一致）。
10. **口径只认一处**：密度 / 对白容量 / 语速 / 拆段阈值以**后端提示词与共享底座**为准
    （§0.5 有 2026-11-16 的基线表）；本手册与任何「记忆里的旧数字」都只是索引。
    ⚠️ 历史坑：episode 级对白上限曾被写成 35（第五轮中间值），实际是 **60**（故事短片 50）——
    用 35 会把每个正常片段误报成超限。
11. **改动不许手抄**：字段过滤口径、分批切分、事件分桶、参考装配都复用 pilot/creator 源码
    （§2 与步骤 11 的转译清单）；凭印象重写必与真实行为漂移。
12. **只问两次**：整条流程里向用户发起的询问只有 ① 步骤 0.5 的五项类型二次确认（生成前）
    ② 步骤 6.5 的头像候选采用确认；其余全部自动推进（审阅/重写/分解/片段/视频一律不打断用户）。
    （唯一例外：步骤 0.5 E 段「用户在页面切了主风格却没选子风格/画风」需补问一次。）
13. **审阅意见不手改**：剧本审阅与观众审阅的两份报告是**只读输入**，
    原样进 `requirement`；不要自己替模型改结论、也不要跳过审阅直接出片。
14. **并行只并行生成**：subagent 并行做「生成」，**落库一律由主 agent 串行做**
    （`assets/bulk` 是差量软删语义，并行写会互相把对方的行软删）。
15. **服务地址只认一处**：BASE / FRONTEND 在启动确认阶段**一次定好**（§0.1），
    **全程不换、不猜 `localhost`**；开跑前用 `qr-host` 核对「连的是哪台机」（§0.2）。
16. **步骤锁定**：到达第 N 步后，第 N 步**之后**的步骤**锁定不可开启**（不许跳步、
    不许提前跑后面的步骤、不许把后面的步骤并行做掉）；第 N 步**之前**的步骤**可以更改**——
    但改了必须**作废并重跑**受影响的下游产物（作废矩阵见 §4 步骤 0.5 末节「步骤锁定的执行语义」）。
17. **项目数据写入必须全量带**：`PUT projects/:id/data` 是**整列替换**（漏一个字段 = 物理删除），
    ⇒ 每次写之前先 GET 读回现值，改完要改的字段后**全量写回**；
    `era`（故事背景）/ `relationshipNetwork`（关系网）/ `sceneModel`/`eraModel`/`voiceModel`/
    `audioAssets` 这些「本步不产生、别人写过」的字段**必须原样回写**（详见 §5.0）。

## 0. API 客户端约定

```bash
BASE=<§0.1 确定的后端地址>          # 例：http://localhost:3001 或 http://192.168.1.20:3101
FRONTEND=<§0.1 确定的前端地址>      # 例：http://localhost:5175 或 http://192.168.1.20:5175
CT="Content-Type: application/json"

# 会员登录取 token（开源版已启用全站强制登录：任意非空 token 不再直通，必须真实登录）
TOKEN=$(curl -s -X POST "$BASE/api/auth/login" -H "$CT" \
  -d '{"username":"admin","password":"***REMOVED***"}' \
  | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['data']['data']['token'])")
AUTH="Authorization: Bearer $TOKEN"
```

> ⚠️ **登录失败 = 后续全部 401**：token 取到空字符串就停下排查（后端是否已重启加载新代码、
> 账号密码是否被改、是否连错机器），不要拿着空 token 往下跑。
> 后端返回体是双层包装，取 token 的路径是 `data.data.token`。

- **响应双层包装**（memory: response-wrapper-double-layer-pitfall）：
  后端统一返回 `{code,message,data:{success,data,...}}`。
  剥层算法：json 含 `code` 且 `data!==undefined` → payload=json.data；
  payload 含 `success` 字段 → `{success:!!success, data:payload.data}`；
  payload 无 `success`（数组或裸对象）→ 视为成功直返。
  ⚠️ `GET /api/creator/llm-tasks` 的内层是 `{success,data,total}`，剥一次后 `data` 即数组。
- 所有生成端点一律 `async:true`（入队返 jobId）；超时放宽：剧本/解析 10 分钟，形象照 5 分钟，
  其余 3 分钟；同步阻塞等待禁止（浏览器 120s 陷阱的 agent 版——长轮询一律后台轮询循环）。

## 0.1 服务地址解析（BASE / FRONTEND）——服务可能跑在局域网另一台电脑上

> **铁律：BASE 不得写死 `localhost`。** 后端/前端可能跑在**局域网里的另一台电脑**上
> （同事的机器、GPU 机器、另一台开发机）。地址选错 ⇒ 后面每一步都打在错误的机器上
> （本机 3001 也在跑，最容易连错）。

### 0.1.1 BASE 的确定（按优先级，用户没说就按前两级问一次）

| 优先级 | 情形 | 动作 |
|---|---|---|
| 1 | 用户给了地址（「后端在 http://192.168.1.20:3001」「用 X 那台机器」） | **直接采用**，规范化后使用 |
| 2 | 用户说「在局域网另一台电脑 / 另一台机器上」但没给 IP | **问一句** IP 或主机名（`xxx.local` 也行，mDNS 同网段通常可解析） |
| 3 | 都没说 | 默认**本机**，按环境表取端口（dev=3001 / build=3002 / stable=3003） |

**规范化**（用户给的地址可能是裸 IP、带路径、带尾斜杠）：
1. 无 `http://` / `https://` 前缀 → 补 `http://`；
2. 去掉尾部 `/`；
3. **端口以用户给的为准**——另一台机器上可能是 3001，也可能是 3101/8080/80，**不要按环境表硬套**；
4. 用户给的是「另一台机器 + 环境名」⇒ 端口仍按环境表取默认值（dev=3001/build=3002/stable=3003）。

### 0.1.2 FRONTEND 的确定（用户要点的那个页面地址）

- 前端与后端**通常在同一台机器** ⇒ `FRONTEND = http://<BASE 的 host>:<前端端口>`；
- 前端端口按环境表取（dev=5175 / build=5176 / stable=5177）；
  ⚠️ **BASE 端口不在 {3001,3002,3003} 时前端端口无法推断** ⇒ 依次探测
  `curl -sI -o /dev/null -w "%{http_code}" http://<host>:<port>/`（5175 → 5176 → 5177），
  探不到就**问用户**（前端可能压根没起，或用的是别的端口）；
- 前端**不在**后端那台机器上（用户明确说「前端在我这、后端在那边」）⇒ 直接问用户要前端地址；
- 用户要在**手机/另一台电脑**上看 ⇒ 用 §0.2 的 `qr-host` 拿局域网 IP 拼前端地址
  （`http://<局域网IP>:<前端端口>`），不要给 `localhost` 链接（对方点开是它自己本机，必然 404）。

### 0.1.3 全程锁定

BASE / FRONTEND 一旦确定就**全程锁定**：所有 HTTP 请求、所有给 subagent 的 prompt
（§4.0 派活模板里的 `BASE=<后端地址>`）、以及交付给用户的 `/pilot/<projectId>` 链接
（必须带 FRONTEND 的 host，不能写 `localhost`），一律用这里的值。**中途不换**。

## 0.2 连通性与「连的是哪台机」校验（**开跑前必做**，远端场景的关键闸门）

```bash
curl -s -o /dev/null -w "%{http_code}\n" -H "$AUTH" {BASE}/api/creator/models   # 必须 200（带登录态）
curl -s {BASE}/api/creator/mobile/qr-host                            # 剥层后 data.host（公开端点，无需鉴权）
```

`GET /api/creator/mobile/qr-host`（公开端点，无需鉴权）返回后端**所在机器**的局域网 IPv4：
开源版 `LanMobileHostResolver` 枚举本机网卡取第一个非内部 IPv4，响应
`{code,message,data:{success:true,data:{host:"192.168.1.20"}}}` ⇒ **剥层后取 `data.host`**；
域名/生产部署返回 `host: null`。

| BASE 的 host | `qr-host` 的 host | 判定 |
|---|---|---|
| `localhost` / `127.0.0.1` | 任意非空 | **连的是本机**（绝不是用户说的那台远端机器）⇒ 若用户要远端，停下重问地址 |
| 局域网 IP | 与 BASE host 相同 | ✅ 连对了 |
| 主机名（`xxx.local`） | 解析后与 BASE host 同 IP | ✅ 连对了（先 `ping`/`dscacheutil -q host -a name <主机名>` 解析再比） |
| 局域网 IP / 主机名 | 与 BASE host 不同 | ⚠️ 不是同一台 ⇒ 停下上报并说明差异（可能是多网卡取错网卡，也可能是地址给错了） |
| 任意 | `null` | 无法核对 ⇒ 至少确认 200 + 与用户口述一致 |

- ⚠️ **只看 HTTP 200 不足以证明连对了机器**（代理/端口转发/SSH 隧道都返回 200）⇒ 必须比对 `host`；
- **派生 FRONTEND**：BASE 的 host 与 `host` 一致 ⇒ 前端就在这台机器上 ⇒ 按 §0.1.2 推端口；
  `host` 为 null ⇒ 用 BASE 的 host 直接套前端端口；
- ⚠️ 顺带记住：**远端机器上才有** Bull 队列 / Redis / 数据库 / ComfyUI。本机的 `psql` / `redis-cli` /
  `lsof` / 日志文件看到的**不是**目标环境（见坑 #44、#47）。

## 0.5 执行前置检查（2026-11-16 升级，**开跑前必做**）

近期升级把「剧本密度 / 对白容量 / 分镜口径」全写在**共享模板**里，而共享模板是
**dist 优先、src 回退**（`backend/dist/assets/prompts/drama/**`）⇒ **只重启会吃旧 dist**，
且**日志上看不出来**（提示词侧改了、注入层没改 ⇒ 模型收到两套口径）。

| 检查 | 怎么查 | 不通过怎么办 |
|---|---|---|
| 后端 dist 是否已 rebuild | 比较 `backend/dist/assets/prompts/drama/shared/SCRIPT_CRAFT.md` 的 mtime 与 `backend/src/assets/prompts/drama/shared/SCRIPT_CRAFT.md` 的 mtime；dist 旧 ⇒ 密度/容量口径全是旧值 | **停下来告诉用户「后端需要 rebuild」**，不要跑（跑出来的剧本密度、语速口径全是旧的，且无法从日志判断） |
| **服务地址是否连对机器** | `GET {BASE}/api/creator/mobile/qr-host` 的 `host` 与 BASE host 比对（§0.2） | 不一致 ⇒ 停下重问地址，别在错的机器上跑 |
| 目标环境是否活着 | `GET {BASE}/api/creator/models` 返回 200 | 停下上报 |
| 目标环境是哪一个 | dev=3001 / build=3002 / stable=3003（**本机默认端口**；远端以用户给的端口为准） | 记进交付报告 |
| **远端专属 · 代码口径是否同源** | 远端后端与本地仓库可能不是同一份代码 | 与用户对齐远端分支/commit；不一致时以**远端后端实际 DTO** 为准（`forbidNonWhitelisted` 的 400 报错就是漂移信号） |
| **远端专属 · dist 提示词口径** | 上表第 1 行的 mtime 比对**只对同机成立** | 请用户在那台机器上比对；无法比对则在报告里注明「dist 口径未核实」 |

> **2026-11-16 已修**：`batchIndex` / `prevBatchEnding` 的队列路径透传是**后端改动**，
> 需要 rebuild 后端才生效；未 rebuild 时分批生成仍会「每批都接上集结尾」（批次边界画面断裂）。

### 2026-11-16 起的口径基线（判读用，别拿旧数字当异常）

| 概念 | 口径 | 出处 |
|---|---|---|
| 正常对白语速 | **6 字/秒**（抢话 8 / 断续哽咽 4） | 《导演核心协议》「对白容量口径」 |
| 单镜时长下限 | 台词正文字数 ÷ 6 + 1 秒 | 同上 |
| 单个 15 秒片段（episode）对白上限 | **60 字**（故事短片 50 字） | 同上「单个片段的对白上限」 |
| 剧本每拍对白（付费短剧） | **70-110 字 / 5-8 回合**（故事短片 60-90 / 4-6；基座 45-70 / 4-6） | 各模式层 |
| 拆段判据 | 一拍 > 60 字 ⇒ **拆成 2-3 个 episode**（正常结果，不是超载） | 片段层模式叠加层 |
| 每集片段数 / 时长 | **24-36 个片段 / 6-9 分钟**（密度复原后的正常形态） | 2026-11-15 第五轮实测 |
| 拍数 | 12-15 拍（**不要**为了片段数去加拍） | 同上 |

⇒ **判读**：看到「一拍 104 字被拆成 2 个 episode」「整集 30 个片段」都是**正常的**；
反过来，若整集只有 12-16 个片段 / 每拍对白 27-39 字 ⇒ 是模型没吃透密度（先查 dist 是否 rebuild）。

## 1. 任务面板可见性协议（llm-tasks）

pilot 任务面板 = creator `useTaskQueueStore` + 每次打开合并后端 `creator_llm_tasks` 表。
你是「页面外执行者」，要让任务可见必须自己写这张表：

- **提交即建单**：`POST /api/creator/llm-tasks`
  ```json
  {
    "project_type": "drama",
    "project_id": "<projectId>",
    "task_type": "<creator 口径类型>",
    "task_name": "<与 pilot 同名，如 生成片段视频: 雨夜告白>",
    "model_id": "<模型 id>",
    "request_data": { "jobId": "...", "episodeId": "..." }
  }
  ```
  task_type 用 creator 口径：`script-generate` `script-review` `script-parse`
  `character-avatar` `character-views` `character-portrait` `scene-image` `prop-image`
  `episode-generate` `episode-video` `minimaxh3-ir`。
- **终态即回写**：`PUT /api/creator/llm-tasks/:id` `{status:"completed"|"failed", error_message?, duration_ms?}`。
  成功任务把产物 URL 放 `response_data` / `resource_urls`（面板历史可点开资源）。
- request_data 里务必带 `jobId` / `videoTaskId`（有则带）——前端据此判「可恢复」。
- ⚠️ **拿到远端 ID 后要回写**（2026-11-16 强调）：提交成功后立刻
  `PUT /api/creator/llm-tasks/:id {request_data:{...条目最新metadata, videoTaskId, jobId}}`
  （后端 `request_data` 是**整列替换** ⇒ 以条目最新 metadata 为底合并，别只传两个字段）。
  不回写 ⇒ ① 后端 `checkDuplicateVideoTask` 拿不到远端 taskId ⇒ 同片段重复提交**不被拦**
  （可能重复计费）；② 刷新后前端判「页面刷新，任务中断（不可恢复）」⇒ 已出片的片段拿不回。
- ⚠️ 抽屉里的**文本任务「重试」目前是空壳**（2026-11-14 核查结论：方案已设计但**未实施**），
  不要把它当成「任务已恢复」的信号——恢复要 agent 自己重跑生成端点 + 回写终态 + 回写业务数据。
- **已知显示口径（向用户说明，勿当故障）**：任务面板合并后端行时，会把「非本页发起的在途行」
  显示为「页面刷新，任务中断（cancelled/failed）」——这是前端对陌生 running 行的既有映射。
  行名/模型/时间是准的；你回写 completed 后再次打开面板即显示正常完成。

## 2. 参考装配保真方案（步骤 12 关键，禁止手抄）

pilot 的视频参考装配是 1200 行逻辑（`contracts/videoAssembly.ts` 的 `buildUniversalReference` +
`video/submitVideo.ts` 的 `planVideoSubmit` + `contracts/prompts.ts`）。**必须原样复用**：

1. 在临时目录（不入库）用 sucrase 把这三个文件转成 JS（creator 的 node_modules 里有 `.bin/sucrase`）：
   ```bash
   npx sucrase app/creator/src/modules/create/drama/pilot/contracts/videoAssembly.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   npx sucrase app/creator/src/modules/create/drama/pilot/video/submitVideo.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   npx sucrase app/creator/src/modules/create/drama/pilot/contracts/prompts.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   ```
   依赖关系：`prompts.ts` / `videoAssembly.ts` 的 `@/` 导入全是 import type（转译即消失，产物零依赖）；
   但 `submitVideo.ts` 有**值导入** `isDerivativeVideoRefMode` from videoAssembly——转译产物里会留下
   `require("@/modules/create/drama/pilot/contracts/videoAssembly")`，必须 sed 改写为
   `require("./videoAssembly.js")`（二次核查点：grep 产物里没有 `@/` 残留才允许运行）。
2. 你的 runner 脚本 `require` 转译产物，得到 `buildUniversalReference` / `planVideoSubmit` /
   `buildGlobalPrompt` / `buildSceneFullPrompt` / `buildPropFullPrompt` 等，**与 pilot 行为逐字节一致**。
3. 提交决策严格走 `planVideoSubmit`：hasReferences → `video-with-references`（body 含
   `videoPrompt/referenceImageUrls/model(=asm.referenceModel)/ratio/duration/resolution/
   episodeNumber/episodeIndex/async/projectId` + 有参考媒体时的 `referenceVideos?/referenceAudios?/
   referenceAudioMap?/derivativeFirstFrames?`）；零参考回退 `video`。
   body 中 `undefined` 字段必须删除；duration 非有限正数时删除。
4. **二次核查**：拿 1 个真实片段跑装配，人工比对输出字段与 pilot 源码注释
   （submitVideo.ts 头部逐字段对照 creator 的说明）一致后才允许批量提交。
5. **片段分解那两个纯函数也要转译复用**（步骤 11 用，别手抄）：
   ```bash
   npx sucrase app/creator/src/modules/create/drama/workflow/utils/episodeBatching.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   npx sucrase app/creator/src/modules/create/drama/workflow/utils/episodeOutline.ts \
     --transforms typescript -d /tmp/pilot-agent/dist
   ```
   - `episodeBatching.ts`：`splitScriptByBeats` / `pickBeatsPerBatch` / `mergeBatchEpisodes`
     （分批切分 + 合并重排 index + 重写 title 序号）；
   - `episodeOutline.ts`：`buildEpisodeOutlineText`（事件分桶文本，creator 与 pilot 同源）；
   - 资产载荷口径 `workflow/utils/episodeAssets.ts` 的 `buildEpisodeAssetPayloads`
     （字段过滤，**不做就会 400**）——它 import 了 `workflowUtils.ts`（含 store 依赖），
     若转译产物带 `@/` 残留无法 require，则**改为直接按步骤 11 的字段表手工构造**
     （字段口径以该文件为准，不要凭印象写）。

## 3. 续作模式：打开已有项目继续创作（列项目 → 选分集 → 问下一步 → 可全部托管）

本节是**续作模式**的完整入口流程。执行细节全部复用 §4 14 步、§5 分集数据契约、
§2 装配保真、§1 任务面板——本节只定义「怎么找到项目、怎么定位分集、下一步做什么、
要不要托管」。

### 3.1 A 步 · 罗列当前系统所有项目

```bash
GET {BASE}/api/creator/projects?status=active&page=1&pageSize=50
```

- ⚠️ **必须翻页**：后端把 drama 项目与 instant 项目**合并后统一分页**（默认 pageSize=20，
  见 `project.service.ts getProjects`），只取第一页会漏项目。逐页取到
  累计条数 ≥ `data.total`、或本页返回空为止。
- 剥层后的形状：`{list:[...], total:N}`（pilot 前端兼容 `items`/`list`/裸数组三种，
  后端实际给 `list`）。
- 过滤 `category==='drama'`（与 pilot 项目列表同口径）。`type==='instant'` 的即时创作
  项目数据在另一套表，pilot 14 步跑不了——照样列出来并标注「即时创作·pilot 流程不适用」，
  用户选中时如实说明并请其改选或改走新建模式。
- 每个项目一行（字段全部取自接口，**不得臆造**）：

  | # | 名称 | 集数 | 画幅 | 更新时间 | 项目 id（前 8 位） |
  |---|---|---|---|---|---|
  | 1 | xxx | 3 | 9:16 | 2026-11-03 21:10 | a1b2c3d4 |

  - 集数取项目行 `episode_count`；为 0 / 缺失时用
    `GET /api/creator/drama/episodes?project_id=<id>` 实测条数兜底（缓存字段可能滞后）。
  - 画幅取项目行 `aspect_ratio`。
- **选中规则**：
  - 用户点名（名称 / 序号 / id 前缀）→ 直接命中；**前缀或名称多命中时列出让用户确认，不猜**；
  - 用户说「你选 / 随便 / 最新的」→ 选 `updated_at` 最新的，并报出选了哪个；
  - 用户说「没做完的 / 要接着做的」→ 选**断点最靠前**的那部（按 3.3 C 步逐集推断，
    优先选 `next` 最小且 >4 的项目；全都做完了则选最近更新的）。
    ⚠️ 判断「哪部没做完」要逐项目探进度（读 projectData + 各分集数据），项目多时**按
    `updated_at` 倒序逐个探**，探到第一个有未完成的即用它，不要一次性把全部项目全探一遍；
  - 托管模式下默认「未完成度最高 + 最近更新」，并报出选择理由。
- ⚠️ **列表有服务端缓存**（`cacheService.setProjectList`，按 member/status/page/pageSize 缓存）：
  刚建的项目可能不在列表里。用户点名的项目列表里找不到时，先
  `GET /api/creator/projects/:id/data?category=drama` 直读验证——能读到就是项目存在、
  只是列表未刷新，如实告知「列表缓存未刷新但项目确实存在」，照常继续。

### 3.2 B 步 · 打开项目（载入项目级数据 + 继承锁定值）

严格复刻 pilot `loadProject`（`pilot/persistence/projectStore.ts`），四个只读请求
（+ 一次图片 URL 还原）：

| 用途 | 请求 | 取值位置 |
|---|---|---|
| 项目全局数据 | `GET /api/creator/projects/:id/data?category=drama` | 剥层后 `res.data = {projectData:{data:{...},version}, episodes:[...]}`；字段在 **`res.data.projectData.data`**（**双层**，直接取 `res.data` 会全 undefined） |
| 资产池 | `GET /api/creator/projects/:id/assets/list?categories=character,scene,prop` | 数组，每行 `data` 即实体 JSON，按 `data.orderIndex` 升序 |
| 分集列表 | `GET /api/creator/drama/episodes?project_id=<id>` | 数组，含 `id/episode_number/title/status/updated_at` → 建 episodeIdMap（集号→episodeId） |
| 模型注册表 | `GET /api/creator/models` | 按 type 分组（能力门控唯一事实源） |

- 资产池分类：`character`→角色（**入池即裁剪**：avatarImages / multiViewImages /
  fullBodyImages 各只留最后一张，pilot `trimCharacterImages` 同口径）、`scene`→场景、
  `prop`→道具。
- **必须还原图片 URL**（pilot `hydrateImageUrls` 同口径，续作模式的关键前置）：
  持久化时角色图片字段被 strip（只留 assetId），`assets/list` 读回来的实体**没有 URL**，
  不还原就没法做步骤 6（头像/多视图/形象照要用参考图 URL）、步骤 7/8、步骤 12 装配。
  收集 assetId：角色三组图片（avatarImages / multiViewImages / fullBodyImages 的 `assetId`）
  + 场景 `imageAssetIds` + 道具 `imageAssetIds` + 片段 `firstFrameImageAssetId` /
  `lastFrameImageAssetId` → `POST /api/creator/projects/:id/image-assets/resolve
  {asset_ids:[...]}` → 响应是 `{assetId: {url, thumbnailUrl, status, ...}}` 的 map，
  **取值的 `.url` 字段**（空串=未还原，当作缺失处理，不要拿空串去提交生成）。
- **继承锁定值**（本模式**不再逐项问用户**，全部从已有数据继承）：

  | 变量 | 来源 |
  |---|---|
  | textModel / imageModel / videoModel | `projectData.data.textModel / imageModel / videoModel` |
  | creationMode / genre / agentType / subStyle / subStyleHint / artStyle / artStylePromptHint / skills / episodeMaxDuration | `projectData.data.*` 同名字段 |
  | aspectRatio | 项目行 `aspect_ratio` |
  | videoResolution | 该集片段 `videoResolution`（**C 步载入分集数据后**取首个非空片段的值）；该集无片段 → 480p |
  | topic / summary | 该集分集数据 `topic` / `summary` |

  - 缺失 / 为空（老项目）→ 兜底：模型取 `recommended ?? 该组第一项`；其余取 pilot 默认
    （creationMode=drama、agentType=realism、skills=character/scene/dialogue/plot、
    episodeMaxDuration=15、aspectRatio=9:16）。**兜底项必须在最终报告逐项列出**
    （哪些是继承的、哪些是兜底的），让用户能发现「这个项目原本没存模型」。
  - ⚠️ **续作模式不做步骤 0.5 的预选与二次确认**：五个类型一律**继承并直接锁定**（用户已在上次
    确认过；再问一遍是打扰）。继承值缺 `subStyleHint`/`artStylePromptHint` 时，
    按 `GET /api/creator/script/agent-types` 里对应项的 `promptHint` **补齐**（hint 漏写 =
    提示词少一层风格约束），补齐后随项目数据一起落库，并在报告里注明「hint 为补齐值」。
    （pilot 页面载入项目时也会自愈同一份 hint——`projectStore.refreshStyleHintsFromPreset`，
    唯一真源是后端预设 `agent-types.json`；agent 侧写的是同一份口径，两边不打架。）
- 载入完成后报一行摘要：
  `项目名 / 集数 / 资产池 角色N(有图M)/场景N(有图M)/道具N(有图M) / 继承的模型·画幅·分辨率`。
- ⚠️ **`PUT /api/creator/projects/:id/data` 是全量替换**（后端 `saveProjectData` 直接用
  载荷覆盖 `data` 列，不做字段合并）：续作时写项目数据**必须把 B 步继承到的全部字段
  一起带上**（PROJECT_DATA_FIELDS 白名单：agentType/artStyle/artStylePromptHint/subStyle/
  subStyleHint/skills/genre/creationMode/textModel/imageModel/videoModel/episodeMaxDuration/
  audioAssets/sceneModel/eraModel/voiceModel/era/relationshipNetwork），只带一两个字段会把
  其余字段清空（老项目的风格/模型就此丢失）。分集数据 `PUT /drama/episodes/:id/data` 同理，
  按 §5 白名单全量写。

### 3.3 C 步 · 列出分集 + 逐集推断进度

对每个分集执行 `GET /api/creator/drama/episodes/:episodeId`：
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

  > 片段数按**当前正常形态 24-36 个/集**展示（2026-11-15 密度复原后）；
  > 老项目可能只有 6-16 个（事故期间的形态），如实展示即可，不要替用户「修正」。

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
 A. 按建议继续（生成剩余片段视频 + 整集合成）      ← 推荐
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
  | 12 | 逐片段生成视频 → 整集合成 | 分集 episodes / composedVideoUrl |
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
- 任务面板（llm-tasks）条目名带集号（如 `第2集 生成片段视频: 片段3-1`），便于在面板里
  分辨是哪一集的任务。

### 3.6 续作模式交付报告要素

项目 id + 项目名 + `/pilot/<projectId>` 直达链接（**用 §0.1 的 FRONTEND 拼，别写 localhost**）+
**连接信息（BASE / FRONTEND / 实际连通到的那台机器 host / 环境）** + 选中的集 +
**锁定值清单（创作模式/剧本类型/电影风格/子风格/画风/受众/时长上限/技能，逐项标注
「继承」还是「兜底」，续作模式还要标「hint 为补齐值」）** + 本集完成到第几步 +
合成视频 URL + 任务统计（成功/失败/跳过）+ 未完成项与原因。

## 4. 执行剧本（14 步 + 多 agent 环节）

> 步骤编号沿用 pilot 页面的 14 步；**带小数号的是多 agent 环节**（不在 pilot 页面步骤条上，
> 由 agent 在对应步骤前后编排执行）：
> `4.5` 审阅双线 ∥ · `4.6` 剧本重写 · `4.7` 复审（可选）· `6.5` 头像候选确认（人工）·
> `6.7` 多视图+形象照 · `11.5` 片段审阅。
>
> 落库契约的**唯一事实源**是 `app/creator/src/modules/create/drama/pilot/persistence/projectStore.ts`
> （PROJECT_DATA_FIELDS / EPISODE_DATA_FIELDS / persistForStep / deriveProgress）。
> 下文是它的执行手册化，冲突时以源码为准。

## 4.0 多 agent 编排规范（2026-11-16 新增）

执行者本身是一个大模型 agent（Claude Code）。**除特别说明外，各步骤由专职 subagent 执行**，
主 agent 只做四件事：**派活 → 收活 → 汇总 → 落库**。

| 角色（subagent） | 负责步骤 | 并行度 |
|---|---|---|
| 剧本审阅 agent | 步骤 4.5a | 与「观众审阅 agent」**并行** |
| 观众审阅 agent | 步骤 4.5b | 与「剧本审阅 agent」**并行** |
| 剧本重写 agent | 步骤 4.6 | 串行（必须等两份审阅报告） |
| 剧本分解 agent | 步骤 5 | 串行 |
| 头像生成 agent | 步骤 6 | **每个角色一个 agent，全部并行** |
| 多视图/形象照 agent | 步骤 6.7 | 角色之间并行；单角色内「多视图 → 形象照」串行 |
| 片段生成 agent | 步骤 11 | 串行（内部再分批） |
| 片段审阅 agent | 步骤 11.5 | 串行（对整集片段集一次） |
| 视频生成 | 步骤 12 | **串行**（逐片段，见步骤 12 的 H3 IR 说明） |

**并行度硬上限**（GPU/ComfyUI 队列是共享资源，超限会互相拖慢）：

| 类型 | 同时在跑的上限 | 理由 |
|---|---|---|
| 文本 agent（审阅类） | **2** | 两个审阅报告已足够；再多只是烧 token |
| 图像 agent（头像/多视图/形象照） | **3** | 超过 3 个并发，ComfyUI 队列排队反而更慢，且显存/显存碎片化风险上升 |
| 视频 | **1**（串行） | 见步骤 12：并发提交会与 IR 预热抢队列、且难定位失败片段 |

**subagent 的职责边界（必须写进 prompt）**：
- subagent **只做「生成」并返回结构化结果**，**不落库**（落库由主 agent 串行做）——
  并行写 `assets/bulk` 会互相踩（差量软删语义 + idRemap），见坑清单 #1；
- subagent 不做重试风暴：单个对象失败重试 ≤ 2 次，仍失败就如实回报，主 agent 决定跳过还是重跑；
- subagent 不自行改剧本/提示词内容（只按输入生成），要改由主 agent 走「审阅 → 重写」链路；
- 每个 subagent 必须回**结构化摘要**（如 `{characterId, avatarUrls, avatarAssetIds}`），
  不要回整段日志。

**派活模板**（给 subagent 的 prompt 里要带全，否则它会自己猜）：

```
你在为短剧项目 <projectId> 执行【<角色名>】。
环境：BASE=<后端地址>  AUTH="Authorization: Bearer <TOKEN>"   # TOKEN 来自 §0 的会员登录步骤
模型：textModel=<文本模型 id>   imageModel=<图片模型 id>
输入：<该角色的 id / 名称 / description / avatarPrompt …>
任务：<一条明确的、可验收的动作>
只调 HTTP API，不要改任何代码，不要重启服务。
返回：<结构化 JSON>，并附一行决策日志（做了什么、花了多久、结果摘要）。
失败重试上限 2 次，仍失败则返回 {error: "..."}，不要静默吞掉。
```

> ⚠️ `BASE` 填 **§0.1 确定的最终地址**（可能是 `http://192.168.1.20:3101` 这类局域网地址），
> **不要让 subagent 自己猜 `localhost`**——猜错就等于在错误的机器上跑。
> 同理 `textModel` / `imageModel` 填启动确认阶段**锁定**的值，不让 subagent 重新挑。


### 步骤 0 · 建立项目
1. `GET /api/creator/models` → 按 type 分组（此表同时是启动确认第 2 项的选模型依据；
   锁定后即存为 textModel/imageModel/videoModel 三个变量，全程不再请求/更换）。
2. `POST /api/creator/projects` `{id:<uuid>, name, category:"drama", type:"script", aspect_ratio:"<锁定画幅 aspectRatio>"}`。
3. `POST /api/creator/drama/episodes` `{project_id, episode_number:1, title:"第1集"}` → 记 `episodeId`。
4. 项目建好后**不急着往下跑**：进入**步骤 0.5**（预选 + 二次确认 + 锁定）。

### 步骤 0.5 · 按剧本预选 → 二次确认 → 锁定（**生成前唯一的一次询问**）

> 为什么放在建项目之后：五个类型（创作模式/剧本类型/电影风格/子风格/画风）决定剧本口径与
> 全部出图风格，**定错 ⇒ 整集白跑**；但让用户面对 5 个下拉框逐项点，又慢又没信息量。
> ⇒ **你按剧本（用户给的故事需求/话题）先挑一套最合适的，落到项目数据里**，
> 用户在 pilot 页面（或对话里）看到的是**已预选好的一整套**，只需在一次对话里说「改哪项」。

**A. 取候选清单**
```bash
GET {BASE}/api/creator/script/genres        # 剧本类型列表（id+name）
GET {BASE}/api/creator/script/agent-types   # 电影风格列表（每项含 subStyles/artStyles 子列表 + promptHint）
```

**B. 按剧本预选五项**（依据 = 用户给的话题/故事需求；每项都要能说出一句**为什么**）：

| 项 | 字段 | 预选依据 | 候选来源 |
|---|---|---|---|
| 创作模式 | `creationMode` | 强钩子强反转/付费点 → `drama`；完整叙事闭环 → `story`；纯画面情绪 → `mood` | 固定三选一 |
| 剧本类型 | `genre` | 按题材（悬疑/情感/都市…）对号入座 | `genres` 列表（id+name） |
| 电影风格 | `agentType` | 按叙事气质（写实/动漫/悬疑…） | `agent-types` 列表（`recommended` 优先，否则第一项） |
| 子风格 | `subStyle` | 在该 agentType 下再选最贴题的一个 | 该 agentType 的 `subStyles`（带 `promptHint`） |
| 画风 | `artStyle` | 视觉质感方向（色调/材质/渲染） | 该 agentType 的 `artStyles`（带 `promptHint`） |

- 选中 `subStyle` / `artStyle` 时**同步记下** `subStyleHint` / `artStylePromptHint`（取该项的
  `promptHint`）——这两个 hint 会注入后续所有生成链路，**漏写 = 提示词少一层风格约束**。
- 附选项同批预选：**目标受众 audiences**（按创作模式给默认三档）+ **单集时长上限**（默认 15）+
  **技能 skills**（默认全选）。
  audiences 默认值（取自前端预设池 `AUDIENCE_PRESETS`，见 `workflow/components/ScriptReviewButton.tsx`）：
  | 创作模式 | 默认受众（3 档） |
  |---|---|
  | drama 付费短剧 | 泛大众短剧受众 / 下沉市场中老年（银发族） / Z 世代学生党 |
  | story 故事短片 | 都市职场女性 / 小镇青年 / 泛大众短剧受众 |
  | mood 氛围情绪短片 | 都市职场女性 / Z 世代学生党 / 甜宠少女心 |
  预设池全集（8 项）：都市职场女性 / 下沉市场中老年（银发族）/ Z 世代学生党 / 男频热血青年 /
  甜宠少女心 / 宝妈群体 / 小镇青年 / 泛大众短剧受众。
  ⚠️ audiences 为空时后端 `audience-review` 直接 400（"请至少选择一个目标受众群体"）⇒ 必须填。

**C. 预选值落库**（让 pilot 页面直接显示预选结果，用户可在页面上直接改）
```bash
PUT {BASE}/api/creator/projects/:id/data
{"category":"drama","data":{...PROJECT_DATA_FIELDS 全量，含 creationMode/genre/agentType/
  subStyle/subStyleHint/artStyle/artStylePromptHint/skills/episodeMaxDuration/
  textModel/imageModel/videoModel}}
```
⚠️ **必须全量带**（后端是整列替换，漏字段 = 物理删除别人的数据，见 §5.0 与坑 #27/#64）。
此刻项目还没解析，`era` / `relationshipNetwork` 尚不存在 ⇒ 传 `null` 即可；
但**锁定值/模型等已有字段一个都不能少**。

**D. 二次确认（一次汇总，用户可改任意项）** —— 报一张表 + 每项一句理由：
```
已按你的剧本预选了一套，确认或直接改（改哪项说哪项即可）：
  ① 创作模式：付费短剧（强钩子强反转，单集 1-2 分钟）
  ② 剧本类型：现代悬疑（与「密室反转」的设定相配）
  ③ 电影风格：悬疑犯罪（冷调压迫感，贴合反转节奏）
  ④ 子风格：密室推理（promptHint：封闭空间、线索逐步揭示）
  ⑤ 画风：冷调写实（promptHint：低饱和、青蓝色调、硬光）
  附：目标受众 = 泛大众短剧受众 / Z 世代学生党；单集时长上限 = 15 秒；技能 = 全选
项目已建好 → {FRONTEND}/pilot/<projectId>（页面里这五项已预选好，可直接改）
```
- 用户回复「都行 / 就这样」⇒ 采用预选值，继续；
- 用户改某项 ⇒ **只改那项**，其余保持预选值；
- ⚠️ 用户改了 `agentType` ⇒ `subStyle` / `artStyle` **必须在新 agentType 下重选**并同步刷新两个
  hint（不能留旧风格的 id，那会拼出串味的提示词）；
- ⚠️ 用户改 `creationMode` ⇒ **重新套 audiences 默认三档**（除非用户同时指定了受众）。

**E. 读回生效值（用户可能在页面里改的，与步骤 6.5 同款「两步」纪律）**
```bash
GET {BASE}/api/creator/projects/:id/data?category=drama
# → 剥层后 res.data.projectData.data（双层！）取 creationMode/genre/agentType/subStyle/artStyle
```
- 以**读回值**为准（用户可能没在对话里改、直接在 pilot 页面改的——页面改完立即落库）；
- 读回值与预选值不同 ⇒ 说明用户在页面改过 ⇒ **不再重复询问**，直接采用读回值；
- 读回值里 `agentType` 有值但 `subStyle`/`artStyle` 为空 ⇒ 用户在页面切了风格但没选子风格/画风
  ⇒ **回到 B 段为新 agentType 预选这两项并落库**，再请用户确认一次（这是唯一允许的第 3 次询问）；
- 全部读回后**再落库一次**（以最终值为准），避免页面内存里的旧值把预选值覆盖回去
  （memory: db-restore-vs-open-frontend / react-stale-closure-writeback）。

**F. 锁定**
五项 + audiences + 时长上限 + 技能 = **本集锁定值**，此后全链路只用这一套（步骤 4 的
`agentType/subStyle/artStyle/genre/creationMode`、步骤 7/8 的画风拼接、步骤 11 的片段提示词、
步骤 12 的视频提交体，全部取锁定值），**中途不得更换**。
锁定后进入**步骤 1-3**（选项类步骤在 pilot 页面上就是展示这五项，确认后点「下一步」即落库）。

#### 步骤锁定的执行语义（贯穿 14 步，agent 与 pilot 页面同口径）

| 语义 | 规则 |
|---|---|
| **顺序推进** | 步骤 N 未完成不得开启步骤 N+1；不许跳步、不许把后面的步骤提前并行做掉 |
| **后面的步骤锁定不可开启** | 到达第 N 步后，第 N 步**之后**未到达的步骤一律锁定；pilot 页面用 `maxReachedStep` 门控（`i > maxReachedStep+1` 禁用），agent 与页面必须同口径，否则页面会把 agent 已跑过的步骤显示成「不可点」 |
| **前面的步骤可以更改** | 用户改前序步骤的值是允许的——但**改了必须作废并重跑**下游产物（见下表），不能只改值不重跑 |
| **改前序的作废矩阵** | 改 `creationMode`/`genre` ⇒ 剧本 + 分解 + 角色/场景/道具图 + 片段 + 视频**全部作废重跑**；改 `agentType`/`subStyle`/`artStyle` ⇒ 角色/场景/道具图 + 片段提示词 + 视频**作废重跑**（剧本可保留）；改 `aspectRatio`/`videoResolution` ⇒ 片段与视频作废重跑；改 `textModel/imageModel/videoModel` ⇒ 仅对应链路的产物作废 |
| **作废怎么落** | 复用各步既有清空语义：片段清空必须显式 `episodesIntent:'clear'`（§5.1）；资产图重生成走步骤 6/7/8 的重跑；剧本重生成走步骤 4 + **必须重跑步骤 5**（坑：片段台词必须逐字来自剧本） |
| **改前序 ⇒ 步骤重新解锁** | 作废完成、锁定值更新后，**当前步骤回退到第一个受影响步骤**重新推进；后面的步骤在重跑到之前保持锁定 |

### 步骤 1-3 · 创作模式/剧本类型/风格（选项类）
- 这三步的取值 = **步骤 0.5 已锁定**的五项（页面上的下拉框显示的就是预选值，用户可改）。
- agent 侧**不再询问**：直接用锁定值。
- 落库（步骤 3 完成时）：`PUT /api/creator/projects/:id/data`
  `{category:"drama", data:{...PROJECT_DATA_FIELDS 全量}}`（含 textModel/imageModel/videoModel 与上述选项）。

### 步骤 4 · 剧本生成
1. `POST /api/creator/script/generate` `{topic, model:textModel, agentType, skills, subStyle, artStyle,
   genre, creationMode, projectId, async:true}` → jobId → Bull 轮询（3s，≤60min）取 `result.data`。
   （`agentType/subStyle/artStyle/genre/creationMode` 一律取**步骤 0.5 锁定值**，不临时改。）
2. 产物 `{script, summary}`。可选 AI 校验：`POST /api/creator/script/review` `{mode:"review",...}`；
   自动流程**不要求**校验通过，生成成功即确认（无人值守，不做人审）。
   ⚠️ `mode:"review"` / `mode:"modify"` **必须带 `creationMode`**（漏传会回落 drama 叠加层，
   故事短片/氛围短片项目被套付费短剧口径）。
   ⚠️ 报告里出现「对白装得下检测 / 维度 16-22」是**新增维度不是误报**；旧标准写成的剧本按
   ⚠️「新标准升级项」标注；氛围情绪短片不会被判「必须有对手」。**不要**据此自动重写剧本。
3. 落库：剧本行 **`PUT /api/creator/projects/:id/assets`**（单行 upsert，不是 assets/bulk！）
   `{category:"script", episode_number:1, data:{script, summary}}`。
   ⚠️ **不要**用 `assets/bulk` 存剧本：script 不在同名合并类里，bulk 每次保存都新增一行 ⇒
   同一集多行剧本，PC 端读剧本（findOne 无排序）可能取到**旧剧本**。
   随后 `PUT /api/creator/drama/episodes/:episodeId/data`（见统一分集数据契约）。

### 步骤 4.5 · 剧本审阅 agent ∥ 观众审阅 agent（**并行**）

两个 subagent **同时**发请求，互不等待（各自轮询自己的 jobId）。

**【剧本审阅 agent】**（专业编剧视角：合理性/密度/结构）

```bash
POST /api/creator/script/review
{ "mode": "review", "script": "<剧本正文>", "summary": "<梗概>",
  "creationMode": "<drama|story|mood>", "characters": [<角色简表，可选>],
  "model": "<textModel>", "projectId": "<id>", "async": true }
```
→ `{ mode:"review", report:"<审阅报告 Markdown>", characterSuggestions:[...] }`

**【观众审阅 agent】**（受众视角：追看意愿/弃剧风险/期待落差）

```bash
POST /api/creator/script/review
{ "mode": "audience-review", "script": "<剧本正文>", "summary": "<梗概>",
  "audiences": ["<受众画像1>", "<受众画像2>", "..."],
  "creationMode": "<mode>", "model": "<textModel>", "projectId": "<id>", "async": true }
```
→ `{ mode:"audience-review", report:"<观众审阅报告 Markdown>" }`

- 后端会按 `audiences` **构建 4 位观众 agent**（身份卡/观剧习惯/追剧偏好），
  各自第一人称观剧，再汇总成「问题 → 改法 → 受益受众」的修改建议。
- ⚠️ `audiences` 缺失/全空 ⇒ 后端 400（"请至少选择一个目标受众群体"）。
- ⚠️ `characters[]`（角色清单，供第 15 项「角色清单覆盖检测」用）**只认 4 个字段**：
  `name`（必填）/ `age`（**必须是字符串**，传数字 400）/ `gender` / `description`。
  **多传 `id` 直接 400**（`id` 不在 DTO 里）——角色 id 传不进去，别按 creator 的实体结构照抄。
- ⚠️ 两份报告**都是 Markdown 文本**，直接进下一步的 requirement，不要自己改写它们的结论。

### 步骤 4.6 · 剧本重写 agent（汇总两份意见 → 改写剧本）

主 agent 把两份报告汇总成**一段结构化 requirement**，再交给重写 agent：

```
## 剧本审阅意见（专业编剧视角）
<步骤 4.5a 的 report 原文>

## 观众审阅意见（目标受众视角）
<步骤 4.5b 的 report 原文>

## 本轮修改要求（按优先级）
1. <两份报告都提到 / 或报告里标为最严重的问题，逐条列>
2. <只被一份报告提到但影响大的>
3. ...
4. 保留不动：<明确列出不要改的要素：人物关系 / 已成立的钩子 / 结局走向>

## 修改约束
- 保持四章节结构与【片段节拍N】标记不变（下游解析靠它）。
- 密度红线按当前创作模式：付费短剧 70-110 字/拍、5-8 回合；故事短片 60-90 字/拍、4-6 回合；
  氛围情绪短片不设密度红线、对白非必须。
- 台词必须装得下：单镜「字数 ÷ 6 + 1 秒 ≤ 单镜时长」；单个 15 秒片段对白 ≤ 60 字（故事短片 50）。
- 不要为了改而改：两份报告都认可的部分保持原样。
```

```bash
POST /api/creator/script/review
{ "mode": "modify", "script": "<原剧本正文>", "requirement": "<上面的汇总>",
  "creationMode": "<mode>", "model": "<textModel>", "projectId": "<id>", "async": true }
```
→ `{ mode:"modify", script:"<完整新剧本>", summary:"<新梗概>" }`

- ⚠️ **返回的是完整新剧本**（不是 diff）⇒ 直接整体替换旧的，不要试图做文本合并。
- ⚠️ `creationMode` 必须带（漏传会回落 drama 叠加层 ⇒ story/mood 被套付费短剧口径）。
- 落库：剧本 upsert（单行）+ 分集数据 `summary`。
- ⚠️ **重写后必须重跑步骤 5（剧本分解）**：片段的台词必须逐字来自剧本，
  旧剧本拆出的片段仍是旧的。

### 步骤 4.7 · 复审（可选，**最多一轮**）

重写后若用户要求复审，再走一轮「审阅 ∥ 观众审阅 → 重写」。
⚠️ **循环上限 2 轮**（审→改→审→改）：每轮都真实计费且可能越改越偏；
第 2 轮后仍未定稿 ⇒ 停下问用户，别继续转。

### 步骤 5 · 剧本分解
1. `POST /api/creator/script/parse` `{script, model:textModel, previousCharacters:[{name,age}],
   agentType, subStyle, artStyle, projectId, async:true}` → job 轮询。
2. 产物 `{characters[], scenes[], props?, era, relationshipNetwork?, episodeOutlines?}`。
   ⚠️ **id 必须 UUID 化**：后端资产行主键是 `@IsUUID()`，LLM 返回的 `char-xxx` / `scene-xxx`
   会让步骤 5-8 的落库**直接 400**。⇒ 实体 id 一律换成 `crypto.randomUUID()`，并**同步改写
   关系网**里的 `fromCharacterId` / `toCharacterId`（否则关系网指向已失效 id ⇒ 关系网空）。
   ⚠️ `episodeOutlines`（分集纲要 / 事件分桶）**不要丢**：它进片段分解提示词 =
   「事件密度防火墙」（防提前表演未来情节）。丢了 ⇒ 第 1 集就把后 3 集的反转演掉。
3. 落库（顺序不可乱）：
   a. `assets/bulk` **全量资产池**（角色/场景/道具，episode_number=0，
      `data={...实体, orderIndex}`；角色图片字段剥离 imageUrl 只留 assetId）；
   b. `projects/:id/data`（era / relationshipNetwork 进项目数据）——
      ⚠️ **必须全量带**（PROJECT_DATA_FIELDS 19 个字段，见「项目数据写入铁律」），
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
  "styleHint": "<artStylePromptHint，可选>", "episodeNumber": 0,
  "projectId": "<id>", "async": true }
```
→ `{ avatarUrls:["<1 张>"], avatarAssetIds:["<assetId>"] }`（**恒 1 张**）

- ⚠️ `avatarPrompt` 不能为空（后端校验）——解析结果若缺，用角色 description +
  姓名/年龄/性别合成一句中文提示词（铁律：只补输入侧，不改产物）。
- `globalPrompt` 只用于后端判定渲染类型，不进最终提示词；画风靠 `styleHint`。
- agent 返回 `{characterId, avatarUrls, avatarAssetIds}` 给主 agent。

**主 agent 汇总后落库（串行，一次 bulk）**：
候选按顺序追加进该角色的 `avatarImages`（`{assetId, imageUrl}`），
`currentAvatarIndex` 指向**第一张**（默认未采用）。
⚠️ `assets/bulk` 是**差量软删**语义 ⇒ 必须带**全池**（全部角色/场景/道具行），
只提交本集角色会把他集行软删；响应 `idRemap` 要回写实体 id。

### 步骤 6.5 · 【人工确认点】头像候选采用确认

**这是整条流程里第二个（也是最后一个）人工确认点**——第一个是步骤 0.5 的五项类型二次确认；
除此之外全自动。

1. 主 agent 汇报：每个角色的候选张数 + 候选图 URL（可直接贴 URL 让用户看），
   并给出 `{FRONTEND}/pilot/<projectId>` 直达链接（pilot 步骤 6 有投票 UI：点选即采用）。
   ⚠️ 链接用 FRONTEND 的 host：服务在局域网另一台电脑时，写 `localhost` 用户在自己电脑上
   点开会打到自己本机，必然「打不开」。
2. **等待用户确认**（对话回复「都选好了」/「A 用第 2 张」等，或在页面点选）。
3. 读回选定结果（**两步，缺一不可**）：
   - ① `GET /api/creator/projects/:id/assets/list?categories=character`
     → 每个角色取 `currentAvatarIndex` 与 `avatarImages[currentAvatarIndex].assetId`。
     ⚠️ **资产行里没有 imageUrl**（持久化时 `stripCharacterForSave` 剥掉了，只留 assetId）
     ⇒ 直接读 `.imageUrl` 一定是 undefined ⇒ 会误判「用户没选」。
   - ② `POST /api/creator/projects/:id/image-assets/resolve {asset_ids:[<选中的 assetId>...]}`
     → 返回 `{assetId: {url, thumbnailUrl, status}}` 的 map，取 **`.url`**（空串=未还原=视为缺失）。
   - 判定：每个角色 `currentAvatarIndex` 有值 **且** resolve 出的 URL 非空 ⇒ 该角色已确认；
     否则视为**未确认**（可能用户还没点，或资产失效）⇒ 不要替他默认采用，继续等用户。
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

1. **多视图** `POST /api/creator/character/:id/views`
   `{model:imageModel, referenceAvatarUrl:<选中头像URL>, globalPrompt,
   imagePrompt:<角色imagePrompt>, aspectRatio:"16:9", episodeNumber:0, projectId, async:true}`
   → `{fullBodyUrls, fullBodyAssetIds}` → **只写进 `multiViewImages`**。
   ⚠️ 端点返回的字段名叫 `fullBodyUrls`，但**它是多视图**（16:9 三视图拼图），
   **不是** `fullBodyImages`（形象照数组）——写错数组 ⇒ 清单里会出现「人物多视图」（见坑 #59）。
2. **形象照**：每个角色 1 个槽位即可（prompt 缺省取角色 `imagePrompt`）：
   `POST /api/creator/character/:id/portrait`
   `{avatarUrl:<选中头像URL>, portraitPrompt, model:imageModel, globalPrompt,
   episodeNumber:0, projectId, async:true}` → 写进 `fullBodyImages`，
   **每条必须 `isPortrait: true`**，且 **name 必须按下面的命名规范**。
   （该端点**支持 `count`** 一次出多张，其余端口径同 creator。）
3. 落库：同步骤 6 的**全池 bulk**（串行、一次提交），`idRemap` 回写。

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
| **不得用通用名** | `形象照1` / `形象照2` / `portrait` 一律不行（撞名 + 认不出是谁） |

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
   - ⚠️ 改名/移除都要**重新全池 bulk**（步骤 6 的落库口径），否则不会生效；
   - ⚠️ 「形象照缺失」是**硬失败**：步骤 6 的完成判定 = 全部角色 `fullBodyImages.length>0`
     ⇒ 缺一个就不能进步骤 7；不要用多视图顶替（铁律：只补输入侧，不拿多视图冒充形象照）。

### 步骤 7 · 场景生成（逐场景，每次 4 张候选）
`POST /api/creator/image-processing/generate`，**嵌套 DTO**：
```json
{
  "modelId": "<imageModel>", "type": "generation", "async": true,
  "projectType": "drama", "projectId": "<id>", "assetType": "scene_image", "episodeNumber": 0,
  "data": { "modelId": "<imageModel>",
            "prompt": "<era.sceneStylePrompt>，<scene.imagePrompt + 画风hint + 纯场景后缀>",
            "promptType": "scene", "numImages": 4 }
}
```
（prompt 拼接规则 = `contracts/prompts.ts` 的 `buildSceneFullPrompt` + 中文逗号拼 globalPrompt，
以 `api/imageApi.ts` 源码为准。）产物 `{images, assetIds}` → `scene.imageUrls/imageAssetIds`。
全部完成后 `assets/bulk` 全池保存。

### 步骤 8 · 道具生成（逐道具，每次 1 张）
同步骤 7 端点，`assetType:"prop_image"`、`data.promptType:"prop"`、`numImages:1`，
prompt 用 `buildPropFullPrompt`（`contracts/prompts.ts`）+ 中文逗号拼 globalPrompt，同口径；产物写 `prop.imageUrls/imageAssetIds`；完成 `assets/bulk` 全池保存。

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
- `imageUrl`（场景/道具）= 当前第一张图 URL。
- **道具身份是名字不是 URL**：URL 只决定「是哪张图」，道具图重生成后靠名字兜底仍能绑定。
- ❌ 绝对不要把完整实体（`gender/imagePrompt/avatarImages/imageAssetIds/model/isNew`…）直接塞进去。
- 复用 pilot 源码 `pilot/utils/assetPayload.ts`（内部转调 creator 唯一事实源
  `workflow/utils/episodeAssets.ts`），或用 sucrase 转译后 `require` 它——**不要手抄**。

**(B) 必须按剧本节拍分批 —— 整集一次调用必炸**

密度复原后一集有 **24-36 个 15 秒片段**，而片段链是一次调用吐整集所有 episode 的 JSON：
单 episode ≈ 10,218 字符 ≈ 5,030 tokens ⇒ 整集 = **15 万-23 万 tokens**
- 32k 输出预算的模型（Qwen3.5-122B-4bit / MiniMax-M2.7 / kimi-k2.6）**必炸**
- 131k（kimi-k3 / MiniMax-M3）**卡边**
- 单次调用逼近 **300 秒静默断流线**（历史事故：moonshot 连接 300s 被中间层掐断）

⇒ **按 `【片段节拍N】` 切批 → 逐批调用 → 合并**。复用
`workflow/utils/episodeBatching.ts`（纯函数，sucrase 转译后可用）：

```js
const { splitScriptByBeats, pickBeatsPerBatch, mergeBatchEpisodes } = require('./episodeBatching.js')
const beatsPerBatch = pickBeatsPerBatch()          // 默认 3 拍/批（2-6）
const batches = splitScriptByBeats(script, beatsPerBatch)
let prevBatchEnding = ''
for (let bi = 0; bi < batches.length; bi++) {
  const data = await callGenerate({
    script: batches[bi].text,
    batchIndex: bi,            // 0 起：第几批
    prevBatchEnding,           // 上一批末片段的 lastFramePrompt
    // …其余字段同下
  })
  const list = data.episodes ?? []
  const last = list[list.length - 1]
  prevBatchEnding = last?.lastFramePrompt || last?.description || ''
}
const episodes = mergeBatchEpisodes(batchResults)  // index 重排 0..N-1 + 重写 title 序号前缀
```

- `mergeBatchEpisodes` **必须用**：模型按「本批第几个」编号，不重排会出现多个「片段1」。
- `batchIndex` / `prevBatchEnding`：**2026-11-16 已补齐队列路径**（后端 processor 与 service
  同源处理）⇒ 第 2 批起用「上一批末片段收尾」承接，批次边界不再断裂。
  ⚠️ 若目标环境**未 rebuild 后端**，这两个字段在队列路径仍被丢弃 ⇒ 每批都接「上集结尾」。
- `episodeOutline`（事件分桶）：从步骤 5 的 `episodeOutlines` 按 `episodeNumber` 取
  `eventBuckets`，拼成 `thisEpisode / reservedForLater / doNotShowYet` 三段文本一并传。
  （复用 `workflow/utils/episodeOutline.ts` 的 `buildEpisodeOutlineText`。）

**其余请求字段**：`{script: 批次文本, characters: 过滤后, scenes: 过滤后, props: 过滤后,
model:textModel, episodeNumber:1, maxEpisodeDuration:15, creationMode, genre, agentType,
subStyle, artStyle, aspectRatio:<锁定画幅>, projectId, async:true}`。

**补默认值**（pilot StepEpisodes 同口径）：id 缺失补 uuid；`model` = videoModel（锁定值）；
`videoGenerationMode='reference_image'`；`videoResolution=<锁定分辨率 videoResolution>`；
`videoDuration=episodeMaxDuration`；`index` 顺位；`shots[].id` 补齐。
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

- 报告结构：`## 审阅结论` / `## 逐项检查结果`（19 个维度，✅⚠️❌ 编码）/ `## 问题清单` / `## 修改建议`。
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
- ⚠️ 该端点**不分批**：一次带全部 episodes（24-36 个片段），慢模型可能吃紧；
  失败就降级为「跳过片段审阅、继续出视频」，并在报告里注明。
- ⚠️ 改写片段提示词**不等于**改剧本（片段台词必须逐字来自剧本）⇒ 只改分镜表达，
  不要在片段层改台词内容。

### 步骤 12 · 逐片段视频生成 + 整集合成（**串行**）
对每集内每个片段（episodeIndex 从 0 计；**可见列表** = `episodes.filter(e=>!e.deleted)`，
衍生前置与上一片段定位一律按可见列表）：
1. **衍生生成前置**（仅 isDerivative 片段，复刻 PC `prepareDerivativeFirstFrame`）：
   见「步骤 12 增补 · 片段衍生」。非衍生片段跳过本步。
2. **装配**：`buildUniversalReference({episode:片段, characters, scenes, props, currentEpisodeNumber:1,
   maxTotalDuration:15, aspectRatio:<锁定画幅>, styleHints:[subStyleHint, artStylePromptHint],
   derivativePrevVideoUrl:<见衍生增补>}, models.video)`。
3. **提交决策**：`planVideoSubmit(片段.id, asm, {models:models.video, episodeNumber:1, episodeIndex,
   projectId, episodeModel:videoModel, resolution:<锁定分辨率>, duration:片段.videoDuration,
   isDerivative:片段.isDerivative, derivativeRefMode:片段.derivativeRefMode})`。
4. **IR 预热门控**：目标模型 `supports.context_ir` 为真时，**先等 IR 完成再提交视频**
   （不等待 ⇒ IR 还没算完就提交 ⇒ adapter 在提交内串行同步跑 IR，每段阻塞 2-3 分钟）。
   流程：
   - 批量场景（一次要生成多段）：**先发一次** `POST /api/creator/episode/minimaxh3-ir/check-cache`
     `{items:[{episodeId, videoPrompt, model, duration, ratio, firstFrameUrl, lastFrameUrl,
     referenceImageUrls}]}`（上限 200 项）拿全部 `status`。
     ⚠️ **禁止逐片段 checkOnly**：逐片段单查会撞全局 100 次/分钟限流 ⇒ 429 ⇒ 静默降级回旧口径
     ⇒ 老问题复发（17 段重复 IR ≈ 40 分钟）。
     `cached` ⇒ 跳过预热（零成本）；`stale` / `absent` ⇒ 预热，并把 `diff.summary` 打进决策日志
     （能一眼看出是提示词头部主体清单变了还是正文变了）。判定接口失败 ⇒ **保守按「需重做」处理**。
   - 单段场景：`POST /api/creator/episode/:id/minimaxh3-ir-preprocess` `{videoPrompt, model, duration,
     ratio, firstFrameUrl, referenceImageUrls}` → status `cached/skipped` 即完成；`processing` 则每 3s 查
     `GET /api/creator/episode/minimaxh3-ir/status?episodeIds=:id`（≤100 次）至 `irProcessed`/`error`。
   - ⚠️ **「要不要重做 IR」只有后端一个权威**（比对**组装后**的提示词快照）。
     **禁止**用本地 prompt 签名（前端提示词+时长+画幅+参考图 URL）判断「这段跑过了」——
     两端口径不一致时前端以为跑过而跳过 ⇒ 后端判快照失效 ⇒ IR 退化成提交内串行同步执行。
     只认后端返回的 `status`。
   任务落库类型 `minimaxh3-ir`。
   **IR 出错处理协议（按错误注解的「建议」段驱动动作，勿按原始错误文案关键词猜）**：
   错误文案格式为「原始错误｜原因:…|建议:…」（后端 annotateIrError 注解，16 条规则+兜底，
   见 `updates/2026-11-03-IR错误返回原因与处理建议注解.md`），按建议分类处置：
   - **建议含「调整提示词/减少参考图」**（如 Context-IR 任务 cancelled/failed 等提示词相关
     错误）：**按建议修改该片段的生成提示词（输入侧）**——保守修订 `episodes[i].videoPrompt`
     （保留 `@角色/#场景/【分镜N】` 结构标记，只改错误点名的内容；建议含减少参考图时同步
     裁剪 `referenceImageUrls` 到尾帧图1+角色头像等关键图）→ `saveEpisodeData` →
     重新 IR 优化（`reprocess:true` 跳缓存强制重跑）→ 成功后继续生成视频。
     每次修订打决策日志（修改点 + 前后摘要）；**改提示词重跑上限 2 次**。
   - **限流（429/rate_limit）/网络瞬断/5xx**：不改提示词，退避后重试；
   - **「IR 已中止」类**：视频队列联动中止，重新触发即可，不改提示词；
   - **环境/密钥类（401/403/后端未配置）**：非 agent 可解，暂停上报用户。
   重试/修订耗尽仍失败 → **降级不阻断**：直接生成视频，交付报告标注该片段未 IR 优化。
   ⚠️ 铁律：**IR 产物（优化后提示词）禁止人工修正**——只能改输入侧提示词或换后端
   （memory: ir-output-never-hand-edit，实测越修越差、21 条修正已全量回滚）。
5. **提交视频**：按 plan.mode POST `/api/creator/episode/:id/video-with-references` 或 `/video`，
   body=plan.body（async:true 已在 body）。响应 `{taskId}` 或 `{jobId}`。
6. **两阶段轮询**（pilot runVideoTask 同口径）：
   - 只有 jobId：每 3-5s `GET /api/creator/queue/job/:jobId`，从 `progress.taskId` 或
     `result.data.taskId` 挖远端 taskId（≤10min）。job `delayed` 且
     `failedReason=="__VIDEO_POLLING_PENDING__"` 是后端延迟自轮询正常协议，**不判死**继续等。
   - 阶段2：每 10s `GET /api/creator/episode/:id/video-task/:taskId?modelId&projectId&episodeNumber&
     episodeIndex&resolution`（≤1080 次≈3h）。
   - `status ∈ completed/success/succeeded/done` 且有 videoUrl → 成；
     `failed` → **容错重查 5 次**（间隔 10s，ComfyUI 执行空窗误报，恢复则重置计数），仍失败才终态；
     `timeout` → 终态失败。
7. **写回**：`episodes[i].generatedVideoUrl = videoUrl`，并即时 `saveEpisodeData`（防中断丢失）。
   ⚠️ 提交成功后**立刻把远端 taskId / jobId 回写后端 llm-tasks 行**：
   `PUT /api/creator/llm-tasks/:id {request_data:{...metadata, videoTaskId, jobId}}`
   （后端 `request_data` 是整列替换 ⇒ 以条目最新 metadata 为底合并）。
   不回写的后果：① 后端 `checkDuplicateVideoTask` 拿不到远端 taskId ⇒ 同片段重复提交**不被拦**
   （可能重复计费）；② 刷新后前端判「页面刷新，任务中断（不可恢复）」⇒ 已出片的片段拿不回。
8. **对白容量体检（只报不改）**：提交前跑一次体检，把超限片段写进交付报告。
   - 口径：正常语速 **6 字/秒**，单镜下限 = 台词正文字数 ÷ 6 + 1 秒；
     单个 15 秒片段对白上限 **60 字**（故事短片 50 字）——⚠️ **不要用 35**（那是 2026-11-15
     第五轮的中间值，会把每个正常片段误报成超限）。
   - 超限 ⇒ 成片会「加速念白（念经）」。
   - ⚠️ **只体检，禁止擅自改 `duration` 顶时长**：分镜提示词里内嵌了单镜秒数
     （`【分镜N | Xs】`），**真正约束台词时长的是提示词里的单镜秒数**，不是请求里的总时长；
     顶总时长治不了念经，却会造成「提示词 / 请求时长 / 面板显示 / 积分预估 / DB 记录」五处口径分叉。
   - 修法交给人（拆节拍 / 精简对白）或交给上游提示词规则；**无人值守流程不自行改剧本**。
9. **衍生连锁**（衍生策略非 none 时）：该片段视频生成成功后，按
   「步骤 12 增补 · 片段衍生」在其后插入衍生片段并继续队列。
全部片段完成 → `POST /api/creator/episode/compose` `{segments:[{videoUrl}...], projectId}`
→ `{videoUrl}` → 分集数据 `composedVideoUrl` + 项目数据（**全量**：锁定值 + 三模型 +
`era`/`relationshipNetwork` 原样透传）落库。

#### 步骤 12 的串行要求与 H3 IR 注意（2026-11-16 强调）

- **视频必须串行提交**（一个片段出完再提交下一个），不要并发：
  ① 并发提交会与 H3 的 IR 预热抢同一队列、互相拖慢；
  ② 并发时哪一段失败难定位，而 H3 的 IR 失败会以「视频生成失败」的形式出现，误判成本高；
  ③ 提交前要等 IR 完成（见下），并发会让等待窗口重叠、限流概率上升。
- **H3（`supports.context_ir`）的 IR 优化**：详细协议见**步骤 12 第 4 条**（批量 check-cache →
  只认后端 status → 预热等完成 → 错误按「建议」段驱动动作 → 失败降级不阻断）。三条易错点：
  1. 批量场景用**一次** `check-cache`（逐片段单查撞 100 次/分钟限流 ⇒ 静默降级 ⇒ 重复 IR）；
  2. 预热**要等完成再提交视频**（否则 IR 在提交内串行同步跑，每段阻塞 2-3 分钟）；
  3. **IR 产物禁止人工修正**（只能改输入侧提示词或换后端，memory: ir-output-never-hand-edit）。
- 衍生片段的尾帧**不进 IR 输入**（H3 走 `derivativeFirstFrames` 后置拼接），
  预热入参与真实提交必须同源（用 `plan.prewarm`）。

### 步骤 12 增补 · 片段衍生（PC 版同款，源：`workflowStore.episode.derive.ts`）

pilot 页面已原生支持片段衍生（StepVideo 片段衔接区 + 一键衍生按钮，2026-11-03 补齐，
与 PC 版同口径）；类型与装配层 `contracts/types.ts`（Episode.isDerivative /
derivativeRefMode / firstFrameImageUrl / firstFrameImageAssetId / firstFrameSourceVideoUrl，
Scene.isDerived）与 `contracts/videoAssembly.ts`（衍生尾帧作图1 / H3 后置拼接 /
derivativePrevVideoUrl → referenceVideos[0]）是衍生的底层事实源。无人值守自动模式下
agent 仍按本节流程自主执行（不依赖页面点击），交互口径与页面一致。

**A. 一键衍生（源片段视频生成成功后执行）**
1. 前置：源片段（可见列表第 N 个，1 起）必须有 `generatedVideoUrl`，否则先正常生成。
2. 截尾帧：`POST /api/creator/video/capture-last-frame` `{videoUrl:<源视频>, projectId}`
   → `{assetId, url, filename}`。（按时间点截帧用 `POST /api/creator/video/capture-frame`
   多传 `timestamp` 秒，可选。）
3. 建衍生场景并入资产池：`{id:<uuid>, name:"片段N视频尾帧 参考场景", description:"片段衍生自动创建",
   location:"", timeOfDay:"", season:"", weather:"", imagePrompt:"", model:"",
   imageUrls:[url], imageAssetIds:[assetId], isDerived:true, isNew:true}` → `assets/bulk` 全池保存。
4. 组装衍生片段（**插在源片段之后**，数组顺序=可见顺序）：
   ```json
   {
     "id": "<uuid>", "title": "片段N衍生", "description": "", "videoPrompt": "",
     "model": "<源片段model>", "videoGenerationMode": "reference_image",
     "videoDuration": 5, "videoResolution": "<源片段resolution或480p>",
     "shots": [{ "id": "<uuid>", "duration": 5, "cameraMovements": [],
                 "shotType": "medium", "cameraAngle": "eye_level",
                 "lighting": "natural", "mood": "bright",
                 "prompt": "延续上一片段的剧情与画面风格。",
                 "rawPrompt": "延续上一片段的剧情与画面风格。" }],
     "isDerivative": true,
     "firstFrameImageUrl": "<尾帧url>", "firstFrameImageAssetId": "<尾帧assetId>",
     "firstFrameSourceVideoUrl": "<源视频URL>",
     "derivativeRefMode": "first_frame",
     "index": "<当前 episodes 数组长度——唯一大 index，防 scene 按 index 匹配互相覆盖>"
   }
   ```
   ⚠️ **禁止**在 prompt 里插「首帧使用片段N视频尾帧参照图片1」类文字（会作为无效图号
   提交给模型；衍生关系只走 isDerivative + firstFrame 字段标记）。
5. 落库：分集数据（episodes 全量，含新片段）+ 项目数据。

**B. 衍生片段生成前置（每个 isDerivative 片段生成前必跑，幂等）**
1. 取可见列表中紧邻上一片段（`episodes.filter(e=>!e.deleted)` 内前一个）；第一个片段
   或上一片段无视频 → **中止该片段**（衍生链断，记 failed 原因，其余片段继续）。
2. 幂等三条件齐（`firstFrameImageAssetId && firstFrameImageUrl &&
   firstFrameSourceVideoUrl === 上一片段当前 generatedVideoUrl`）→ 直接通过。
   上一视频重出（URL 变化）→ 必须重截（否则拿旧尾帧锚定新画面，静默错位）。
   ⚠️ 只凭 assetId 跳过会死锁：URL 不落库靠 resolve 还原，资产行缺失时永远无法自愈。
3. 未就绪则：截尾帧（同 A-2）→ 建衍生场景 isDerived（同 A-3）→ 更新片段
   `firstFrameImageUrl/firstFrameImageAssetId/firstFrameSourceVideoUrl` → 落库。
4. agent 按可见顺序逐个生成，前序完成才轮到衍生片段，天然满足 PC 批量「前序同批跳过
   预截、运行时截帧」的时序要求——但每个衍生片段提交前都要完整跑一遍本检查。

**C. 衍生片段的装配与提交差异**
- `derivativeRefMode='first_frame'`（默认）：`derivativePrevVideoUrl` 传**空串**——
  不提交上一视频；装配内部把尾帧作图1静态软锚点（非 context_ir）或进
  `derivativeFirstFrames` 后置拼接（context_ir，尾帧不进 IR 输入）。agent 无额外动作。
- `derivativeRefMode='video'`（参考视频=视频延长）：`derivativePrevVideoUrl` = 上一片段
  `generatedVideoUrl`（**公网 URL 原样传，禁 asset:// 替换**——AIGC 组视频资产传 asset://
  会被火山判 internal error 500）；装配将其排 `referenceVideos[0]`；`planVideoSubmit`
  opts 传 `isDerivative:true, derivativeRefMode:'video'` 后自动在提示词【分镜时间线】前
  注入「向后延续<Video 1>，画面无缝延续，」。⚠️ 该方式要求目标模型
  `supports.reference_video`，不满足时装配仅告警、接续失效——agent 应预检，不满足则
  回退 `first_frame` 方式并记日志（Seedance 全能参考禁止 firstFrameUrl 锁首帧，勿混用）。
- IR 预热与提交同基础态口径（prewarm 不含 derivativeFirstFrames）；IR 出错按步骤 12
  第 4 条的「IR 出错处理协议」执行（改提示词重试上限同样计 2 次）；
  其余提交/两阶段轮询/写回与常规片段完全一致。
- 衍生片段的视频任务名带「衍生」字样（如 `生成片段视频: 片段2衍生`），llm-tasks
  落库类型同为 `episode-video`。

### 步骤 13 · 合并预览（纯 UI 复核步，agent 无需 API 动作）

2026-11-07 起 pilot 步骤条新增第 14 步（索引 13）「合并预览」：
- 语义 = **连看**已就绪片段视频（默认第 1 个片段，手机端上滑下一段/下滑上一段，
  下方「合并预览」按钮连续播放全部），**不做真实拼接**（真实拼接仍是步骤 12 的
  `POST /api/creator/episode/compose`）。
- **agent 无需任何 API 动作**：本步只读 `episodes[].generatedVideoUrl`，不产生/不修改数据，
  不落库、不建任务。agent 跑到步骤 12 合成完成即为本流程终点；成片与片段视频的
  人工复核由用户在 pilot 页面自行进行。
- 步骤 12 的合成按钮旁有「下一步：合并预览」入口（全部片段出视频后可用），
  `markStepDone(12)` 后放开步骤 13 的步骤条跳转。

## 5. 统一分集数据契约（每步落库都用）

### 5.0 项目数据写入铁律（`PUT projects/:id/data` = **整列替换** ⇒ 必须全量带）

> **2026-11-16 实测事故**：skill 在步骤 11/12 用残缺载荷写项目数据（只带 videoModel 等少数字段），
> 把 `era`（故事背景）与 `relationshipNetwork`（关系网）**写成 null** ⇒
> 「故事背景、关系网空白」。**API 日志证据**：20:17 agent 写入了 era+关系网（有值），
> 20:27 步骤 11 再写一次（era=NULL, rel=NULL）⇒ 被覆盖清空。

**每次写项目数据都必须 read-modify-write 全量**：

```bash
# ① 先读回现值（剥层后 res.data.projectData.data —— 双层！）
GET {BASE}/api/creator/projects/:id/data?category=drama
# ② 在读回值上只改本次要改的字段，其余原样保留
# ③ 全量写回（PROJECT_DATA_FIELDS 19 个字段，一个都不能少）
PUT {BASE}/api/creator/projects/:id/data
{"category":"drama","data":{ ...PROJECT_DATA_FIELDS 全量... }}
```

| 字段 | 谁产生 | 别人写时你要怎么办 |
|---|---|---|
| `creationMode` / `genre` / `agentType` / `subStyle` / `subStyleHint` / `artStyle` / `artStylePromptHint` / `skills` / `episodeMaxDuration` | 步骤 0.5 锁定 | **原样回写**（锁定值） |
| `textModel` / `imageModel` / `videoModel` | 启动确认锁定 | 原样回写（只在对应步骤更新） |
| **`era`（故事背景）** | 步骤 5 解析 | **原样回写**（步骤 5 之后任何一步写项目数据都不能丢） |
| **`relationshipNetwork`（关系网）** | 步骤 5 解析 | **原样回写**（同上） |
| `sceneModel` / `eraModel` / `voiceModel` / `audioAssets` | PC 端 / 别的端 | **原样回写**（漏了 = 清空别人的数据） |

- ⚠️ **漏一个字段 = 物理删除该字段**（后端 `saveProjectData` 直接覆盖 `data` 列，不做合并）；
- ⚠️ 写完**读回自检**：步骤 5 之后 `era` / `relationshipNetwork` 必须非空，
  锁定值（agentType/artStyle/genre/creationMode/skills）必须还在；
- ⚠️ **浏览器开着会反杀**（memory: db-restore-vs-open-frontend）：PC/pilot 页面开着时，
  页面会用自己内存里的旧值整列写回，把 agent 刚写的值覆盖 ⇒ 交付前提醒用户**刷新页面**。

### 5.0.1 分集数据契约

`PUT /api/creator/drama/episodes/:episodeId/data`：
```json
{ "data": { "currentStep": <N>, "topic", "summary", "isEnding": false,
            "episodes": [...], "isSimplifiedMode": false,
            "previousEpisodeScript", "previousEpisodeSummary", "previousEpisodeFragments",
            "activeCharacterIds": [...], "activeSceneIds": [...], "activePropIds": [...],
            "composedVideoUrl": "" },
  "expectedVersion": <version> }
```
- 版本来自 `GET /api/creator/drama/episodes/{episodeId}` → 响应 `episodeData.version`；
  保存响应回 `version`，后续带上。
- ⚠️ **后端是整列全量替换**（不是字段合并）⇒ **白名单字段必须一次带全**，
  漏一个就被物理删除（历史事故：漏 `previousEpisodeScript` ⇒ 续集衔接上下文消失）。
  白名单 = `currentStep/topic/previousEpisodeScript/previousEpisodeSummary/previousEpisodeFragments/
  summary/isEnding/episodes/isSimplifiedMode/activeCharacterIds/activeSceneIds/activePropIds/
  composedVideoUrl`。
  ⚠️ `previousEpisode*` 与 `isSimplifiedMode` 是 **PC 侧写入、agent 侧只透传** ⇒ 载入时读出来、
  保存时原样回写，**不要自己编**。
  ⚠️ `currentStep` 是「创作流程走到第几步」的 UI 索引，PC 与 pilot 粒度不同 —— 双端共用同一列，
  以最后一次写入方为准，agent 不要把它当业务判据（断点判定用 §6 的数据口径）。

### 5.1 片段清空语义（2026-11-15 根治，**极易踩**）

| 写法 | 后端行为 |
|---|---|
| `episodes: [...]`（非空） | replace —— 用新数组替换该集片段 |
| `episodes: []`（空数组） | **keep —— 什么都不删**（旧语义是物理删除整集片段，生产事故：第 1 集 12 片段被删） |
| `data.episodesIntent: 'clear'` | **clear —— 显式清空该集全部片段** |

⇒ **要清空某集片段（重做分解 / 重置该集），必须显式传 `episodesIntent:'clear'`**；
沿用 `episodes: []` 现在是**空操作**（静默不生效）。

### 5.2 409 冲突处理（重试 ≠ 盲写）

- 409 = 乐观锁冲突（别人先写了）。**每次重试前必须重新 GET 读回版本号**，
  拿旧版本硬撞必然再 409（**不能拿同一个 expectedVersion 连试 3 次**）。
- 重试前**自证载荷归属**：读回 `episodeData.data.topic` 与要写的 topic 一致才继续；
  不一致 ⇒ **立即放弃并上报**，禁止把 A 集的载荷写进 B 集。
- 非 409 错误（400 参数错 / 500）**不重试**，直接上报。
- 最多 3 次，每次都要带刷新后的 `expectedVersion`。

## 6. 断点续跑与完成判定（deriveProgress 口径）

pilot 载入项目时按后端数据推断进度，你重入时也按同口径自检：
- step4 完成 ⇔ 该集最新 script 行非空；
- step5 ⇔ 角色>0 且场景>0；step6 ⇔ 全部角色有形象照（fullBodyImages>0）；
- step7 ⇔ 全部场景有图；step8 ⇔ 全部道具有图；
- step11 ⇔ 片段数组非空；step12 ⇔ composedVideoUrl 存在（或**全部未删除**片段有
  generatedVideoUrl；合成 segments 只收有 videoUrl 的行，与 pilot 口径一致）。
**全部达标 = 任务完成**。最后输出：项目 id、/pilot/:projectId 直达链接（用 FRONTEND 拼）、
**连接信息（BASE / FRONTEND / qr-host 的 host / 环境）**、
**最终锁定值（五个类型 + 受众 + 时长上限 + 技能，标注哪些是用户改过的、哪些是 agent 预选的）**、
合成视频 URL、任务统计（成功/失败/耗时）。

> 续作模式的**逐集**进度推断就是这一套口径（§3.3 C 步逐集跑一遍，判定用可见列表
> `episodes.filter(e=>!e.deleted)`）；pilot 页面自己的 `deriveProgress` 用全量 `every`
> （含 deleted），二者只在「页面显示哪个断点」上有差异，agent 一律按可见列表执行。

### 6.1 新旧形态判读（2026-11-16，密度复原后的正常形态）

| 指标 | **当前正常形态**（2026-11-15 密度复原后） | 旧形态（2026-11-14 及更早） | 异常信号 |
|---|---|---|---|
| 剧本每拍对白 | 64-83 字（付费短剧红线 70-110） | 70-110 字 | **27-39 字 ⇒ 模型没吃透密度**（先查后端 dist 是否 rebuild） |
| 每集片段数 | **24-36 个** | 31-35 个 | 12-16 个 ⇒ 拆段被压扁（说明 episode 上限口径没生效） |
| 每集时长 | **6-9 分钟** | ~8 分钟 | ~3.5 分钟 ⇒ 同上 |
| 每片段对白 | ≤ 35 字（上限 60） | 17-29 字 | > 60 字 ⇒ 该拍该拆没拆 |
| 成片语速 | 2-4 字/秒（慢而清楚） | 1.6 字/秒 | > 8 字/秒 ⇒ 念经（某镜把 20+ 字塞进 4-5 秒） |

⇒ **不要**为了「片段变多了」去加拍数（12-15 拍是正常的）；片段多是「一拍 70-110 字按 60 字上限
拆成 2-3 个 episode」的**正常结果**，与旧版第 1-4 集同形态。

## 7. 已知坑清单（先读再动手）

1. **assets/bulk 差量软删**：永远提交全池（跨集全部角色/场景/道具），只提交本集会删掉他集行。
2. **idRemap**：bulk 响应可能把前端 uuid 换成后端 id，必须回写后续引用。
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
9. **「陈旧行自愈（Bull 无在途任务，自动放行）」不是错误**：后端 checkDuplicateVideoTask
   清理上一次被打断（刷新/中断/重启）留下的永久 running 旧行并放行新提交的标记
   （episodes.controller.ts:118-173）。面板见到它=旧行已清理、新提交已放行，无需重试
   与报警；agent 建 llm-tasks 行务必带 episodeId（sub_id=片段 id 口径）防误判陈旧。
10. GB 级产物：合成视频走直链下载，不要整段读进内存。
11. 执行期间**不要 UPDATE 库里的活跃字段**（开着的前端会把内存旧值写回覆盖），
    一切状态变更走 API。
12. **项目列表要翻页**（续作）：后端 drama+instant 合并后统一分页，默认 pageSize=20，
    只取第一页会漏项目（`project.service.ts getProjects`）。
13. **项目列表有服务端缓存**（续作）：新建的项目可能不在首屏列表里
    （`cacheService.setProjectList`）；用户点名的项目找不到时，先直读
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
22. **片段分解必须分批**：密度复原后一集 24-36 片段 ⇒ 整集一次调用 15-23 万 tokens
    （32k 模型必炸、逼近 300 秒静默断流线）。按 `【片段节拍N】` 切 3 拍/批，逐批调用后
    `mergeBatchEpisodes` 合并（**必须重排 index + 重写 title 序号**）。
23. **`batchIndex` / `prevBatchEnding` 需后端 rebuild 才在队列路径生效**（2026-11-16 已补齐
    processor 与 service）；未 rebuild 时每批都接「上集结尾」⇒ 批次边界画面断裂。
24. **episode 级对白上限是 60 字（故事短片 50），不是 35**：35 是 2026-11-15 第五轮中间值，
    用 35 会把每个正常片段误报成「超容量」。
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
    批量场景必须用**一次** `check-cache`（逐片段单查撞 100 次/分钟限流 ⇒ 静默降级 ⇒ 重复 IR）。
31. **IR 预热要 await 完成再提交视频**：不等 ⇒ IR 在提交内串行同步跑，每段阻塞 2-3 分钟。
32. **远端 taskId/jobId 必须回写后端 llm-tasks 行**：不回写 ⇒ 同片段重复提交不被拦（重复计费）
    + 刷新后成片拿不回。
33. **删集后资产池要重拉**：`DELETE /drama/episodes/:id` 会连带软删「本集独占且无人引用」的
    角色/场景/道具/图片/视频 ⇒ 它们从 `assets/list` 消失；用删除前的内存池 bulk 保存会把它复活。
34. **每集开始前重拉分集清单建 episodeIdMap**：`episode_number` 是可变序号，后端 reorder 会整体平移；
    新建分集必须以后端清单为准取号（`max(后端清单集号)+1`）——同号创建接口是**幂等**的
    （会返回旧行 ⇒「新建」变成打开旧集、旧数据整份复活）。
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
44. **本机文件系统假设失效**：`backend/dist/...` 的 mtime 比对（§0.5）、`.build/backend.log`
    堆栈下钻（坑 #4）、`npx sucrase` 转译本地源码——这些**只在服务与仓库同机时**成立。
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
49. **登录态与 agent 无关，但 agent 必须自己登录**：开源版已启用全站强制登录
    （`pilot-local` 这类任意非空 token **不再直通**，会 401）⇒ agent 一律先用 §0 的
    `POST /api/auth/login` 换真实 token，再以 `Authorization: Bearer <token>` 发所有请求；
    agent 不依赖浏览器 cookie；用户在另一台电脑打开前端时登录的是**那个域**的 cookie。
50. **交付链接一律带 FRONTEND 的 host**：服务在远端时写 `localhost` ⇒ 用户在自己电脑上点开是
    自己本机，必然「打不开」；手机/另一台电脑查看用 `qr-host` 的局域网 IP 拼地址。

### 2026-11-17 新增 · 按剧本预选 + 二次确认 + 步骤锁定

51. **预选值必须来自真实 id**：五项预选只能取 `GET /api/creator/script/genres` 与
    `GET /api/creator/script/agent-types` 里的 id；自造/臆测 id ⇒ 步骤 4/7/8/11 的风格约束静默
    落空（**不报错**，只是出图风格不对，最难查）。
52. **hint 必须跟着 id 一起落**：`subStyleHint` / `artStylePromptHint` 是**独立字段**，
    漏写不会报错，只是提示词少一层风格约束 ⇒ 选 `subStyle`/`artStyle` 时**同步记下**该项的
    `promptHint`（续作继承时同理，见 §3.2 B 步）。
    ⚠️ **hint 的唯一真源是后端预设 `agent-types.json`**，项目里存的是历史副本；预设升级后
    （如条漫韩漫 2D→三渲二）旧副本会被追加到提示词末尾与新画风契约正面打架 ⇒
    **一律取本次实时拉到的预设值**，不要用项目里的旧副本（pilot 页面载入时也会自愈，
    见 `projectStore.refreshStyleHintsFromPreset`）。
53. **改了 agentType 必须重选子风格/画风**：页面切主风格会清空 `subStyle`/`artStyle`
    （pilot `StepStyle.tsx` 的 onChange）⇒ agent 侧照抄这个行为，否则会拼出
    「A 主风格 + B 子风格」的串味提示词。
54. **二次确认只问一次、一次问全**：五个类型**汇总成一张表一次问**；不要一项一项问（=5 轮对话，
    用户会烦），也不要拆成两轮问。附选项（受众/时长上限/技能）跟同一轮一起报。
55. **开着的页面会用内存旧值覆盖预选值**：用户在 agent 落库**之前**就打开了 pilot 页面 ⇒ 页面
    在「下一步」时用自己内存里的默认选项整列写回，把 agent 刚落的预选值冲掉
    （memory: db-restore-vs-open-frontend / react-stale-closure-writeback）⇒ 二次确认后**再落一次**
    （以最终值为准），并在话术里提示「页面里已预选好，刷新后可见」。
56. **改前序步骤必须作废下游**：只改值不重跑 ⇒ 剧本/图片/片段/视频口径分叉（典型症状：
    改了画风但角色图还是旧画风）。作废矩阵见 §4 步骤 0.5「改前序的作废矩阵」；
    清片段必须显式 `episodesIntent:'clear'`（§5.1）。
57. **agent 与页面的步骤门控要同口径**：pilot 页面用 `maxReachedStep` 禁用
    `i > maxReachedStep + 1` 的步骤；agent 跳步 ⇒ 页面把「已跑过的步骤」显示成不可点、
    把「没跑的」显示成可点（用户一脸问号）。agent 侧铁律 #16 就是为此存在。
58. **续作模式不做二次确认**：五个类型一律继承并直接锁定（用户上次已确认），只在
    `subStyleHint`/`artStylePromptHint` 缺失时补齐，并在报告里注明「hint 为补齐值」。

### 2026-11-17 新增 · 形象照命名与「人物多视图」错位

59. **`/views` 返回的 `fullBodyUrls` 是「多视图」不是「形象照」**：字段名带 fullBody 极易误导，
    但它是 16:9 三视图拼图 ⇒ 必须写进 **`multiViewImages`**；写进 `fullBodyImages` ⇒
    清单把它当可用形象照列出来（「可用形象照: 人物多视图」）⇒ 片段标注【形象照:人物多视图】
    ⇒ **视频参考图用的是多视图**（2026-11-17 实测：穆生/丑狐/刘爷三个角色的 fullBodyImages
    里就躺着 name='人物多视图'、isPortrait=false 的条目）。
60. **形象照命名三要素**：`<角色名称>-<描述照>`；**非空**（空名被清单过滤 ⇒ 退化成多视图托底）、
    **以角色名开头**（解析层 `portraitMap` 是**全局按名字**索引，先到先得 ⇒ 通用名
    `形象照1` 会让所有角色撞名、绑到别人的图）、**以「照」结尾**（与存量 138 条真实数据一致）。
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
65. **写项目数据的四个「本步不产生、别人写过」的字段**：`era` / `relationshipNetwork` /
    `sceneModel` / `eraModel` / `voiceModel` / `audioAssets` ⇒ **原样回写**，不要自作主张置 null。
66. **浏览器开着会反杀**：PC/pilot 页面开着时，它会用自己内存里的旧值整列写回
    （memory: db-restore-vs-open-frontend）⇒ agent 写完项目数据后，提醒用户**刷新页面**；
    否则用户看到的还是旧值（或把 agent 的新值覆盖掉）。
67. **排查这类「字段莫名为空」的标准动作**：查 API 访问日志
    （`backend/logs/<env>/api/<日期>/<时-分>.log` 保留完整请求体），
    按时间顺序看每一次 `PUT /projects/:id/data` 的 body 里该字段的值 ⇒
    谁在第几分钟把它写成 null，一眼可见（本次实测：20:17 有值 → 20:27 变 null）。

## 8. 建议的 runner 形态

一个 Node 脚本（`/tmp/pilot-agent/`，不入库）：`api.mjs`（剥层+轮询+llm-tasks 登记）+
`assembly.cjs`（sucrase 转译产物）+ `run.mjs`（14 步状态机，每步「读现状→缺则执行→落库→打日志」）。
用 `run_in_background` 长跑，Monitor 盯关键日志行。交付物 = 日志 + 项目 id + 合成 URL。

⚠️ **BASE / FRONTEND 用环境变量注入，不写死在脚本里**：
```bash
BASE=http://192.168.1.20:3001 FRONTEND=http://192.168.1.20:5175 node /tmp/pilot-agent/run.mjs
```
⇒ 换机器只改环境变量，runner 逻辑零改动（服务地址变更是最常见的需求，别让它渗进代码里）。
⚠️ runner 跑在哪台机器上不重要（它只是 HTTP 客户端）；但**转译产物依赖本地仓库的 pilot 源码**
（见坑 #45）。

续作模式在这个 runner 上多两段前置状态机，**共用同一套步骤执行器**：
- `resume.mjs`：**列项目**（翻页取满 total）→ **打开项目**（载入 projectData/资产池/分集列表）
  → **逐集推断进度**（§3.3 口径，可见列表）→ **打印进度表 + 下一步建议**；
- 之后按用户选择分叉：`A` → 从断点跑该集剩余步骤；`D` → 进入托管模式（零询问，
  范围可扩到本项目所有未完成分集，**每集开始前重拉资产池**）；`B/C` → 只跑指定那一步
  或重做点名对象（幂等单步执行）。
- 托管模式跑长任务用 `run_in_background` + Monitor 盯关键日志行；中断后重入按 §6 自检续做。
