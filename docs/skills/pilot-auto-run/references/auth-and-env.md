## 0. 登录与 API 客户端约定（**链接授权 + 会员隔离**）

主系统已启用**全站强制登录**：除网页登录、链接授权的发起与领取、`mobile/qr-host`、扫码票据兑换外，
所有接口都必须带有效会员 token（`Authorization: Bearer <token>`），否则 401「请先登录」。token 同时决定
**数据可见范围**（项目 / 资产 / 分集 / 任务 / IR 记录都按它对应的会员 id 过滤）。

### 0.0 登录方式：链接授权（**agent 全程不接触账号密码**）

你**不要**向用户要账号密码，也**不要**调 `POST /api/auth/login`。流程是三步：
**你发起授权请求 → 用户在网页上登录并点「同意」 → 你取回登录信息**。

```bash
ORIGIN=<§0.1 自发现得到的服务根地址>  # 形如 https://ui-web.shotlib.com，无尾斜杠；来自手册 URL 或用户给定地址
BASE="$ORIGIN"                       # 同域部署：nginx/Vite 把 /api 反代到后端，故 API 根即 ORIGIN
FRONTEND="$ORIGIN"                   # 同域部署：前端根即 ORIGIN；跨机部署时以 §0.1 的发现结果为准
CT="Content-Type: application/json"
# 取响应里 data.data.<键>（失败时得到空串，不抛异常）
jget() { python3 -c "import sys,json;d=json.load(sys.stdin);x=((d.get('data') or {}).get('data') or {});print(x.get(sys.argv[1]) if x.get(sys.argv[1]) is not None else '')" "$1"; }

# ① 发起授权请求（公开接口，不需要登录态）。响应里带私钥：解析完立刻丢，私钥只留在环境变量里
REQ=$(curl -s -X POST "$BASE/api/auth/agent/request" -H "$CT" -d '{"label":"pilot-auto-run"}')
AUTH_ID=$(printf '%s' "$REQ" | jget authId)
AUTH_SECRET=$(printf '%s' "$REQ" | jget secret)
USER_CODE=$(printf '%s' "$REQ" | jget userCode)
unset REQ
[ -n "$AUTH_ID" ] && [ -n "$AUTH_SECRET" ] || { echo "发起授权请求失败（后端是否已加载链接授权接口？）"; exit 1; }
export AUTH_ID AUTH_SECRET
```

② **把链接和核对码发给用户，然后停下等**（这是登录步骤，不计入铁律 #12 的「只问两次」）：

> 请在浏览器打开下面的链接，登录后点「同意授权」（**10 分钟内有效**）：
> `{FRONTEND}/agent-auth?auth=<AUTH_ID>`
> 页面上的核对码应是 **`<USER_CODE>`** —— 不一致就不要同意。

③ **轮询取回登录信息**（每 3 秒一次、只轮询这一个接口；链接 10 分钟过期，超过就停）：

```bash
while true; do
  BODY=$(python3 -c "import json,os;print(json.dumps({'secret':os.environ['AUTH_SECRET']}))")
  RESP=$(curl -s -X POST "$BASE/api/auth/agent/$AUTH_ID/token" -H "$CT" -d "$BODY"); unset BODY
  STATUS=$(printf '%s' "$RESP" | jget status)
  case "$STATUS" in
    authorized) break ;;
    pending)    python3 -c "import time;time.sleep(3)" ;;
    *)          echo "授权未完成：${STATUS}（$(printf '%s' "$RESP" | jget message)）"; unset AUTH_SECRET; exit 1 ;;
  esac
done
unset AUTH_SECRET
TOKEN=$(printf '%s' "$RESP" | jget token)
TOKEN_EXPIRES_AT=$(printf '%s' "$RESP" | jget expiresAt)
printf '%s' "$RESP" | python3 -c "import sys,json;d=json.load(sys.stdin);m=((d.get('data') or {}).get('data') or {}).get('member') or {};print('[登录] uid=%s username=%s superAdmin=%s status=%s' % (m.get('id'),m.get('username'),m.get('isSuperAdmin'),m.get('status')))"
unset RESP                      # 登录信息原文用完即丢
AUTH="Authorization: Bearer $TOKEN"
export TOKEN TOKEN_EXPIRES_AT   # 之后 runner / subagent 一律从环境变量取
```

`authorized` 时 `data.data` 是 `{status, token, expiresAt, member:{id, username, isSuperAdmin, status, createdAt}}`
——与网页登录**同口径**的会员会话（同一把密钥、同一有效期 `JWT_EXPIRES_IN`，默认 **7 天**）。

| 轮询状态 | 含义 | 处置 |
|---|---|---|
| `pending` | 用户还没点同意 | 继续等（到链接过期为止） |
| `authorized` | 已同意 | 取 `token`，向用户报一句「已以 xxx（uid N）登录」，继续 |
| `denied` | 用户点了拒绝；或同意后、领取前该账号被禁用 / 删除 | 停下，问用户是否换账号重新授权 |
| `expired` | 10 分钟内没处理；或同意后超过 2 分钟才来领取 | 重新走一遍 ①②③ |
| `not_found` | 请求不存在（**后端重启会丢在途请求**），或私钥不对 | 重新发起一次；仍失败 ⇒ 停下上报 |

**四条口径**：

- **账号由用户决定，你不能选**：拿到的是「在确认页点同意的那个账号」的会话。新建模式——先告诉用户
  「想把项目建在哪个账号下，就用哪个账号登录后同意」；续作模式——**必须请用户用项目属主账号登录后同意**
  （否则项目列不到、接口 403）。取回后核对 `member.username`，与预期不符就停下说明，不要将就着往下跑。
- **核对码防冒充**：把 `userCode` 显示给用户，确认页上显示的也是它——有人把别的授权链接冒充成你的，
  核对码就对不上。
- **私钥与票据不外泄**：`AUTH_SECRET`、`TOKEN` 不打印、不写报告、不进日志；私钥只用于第 ③ 步轮询。
  你只发起一次授权、只保留一条轮询；subagent 不参与登录（派活模板只下发 `TOKEN`）。
- **链接用 FRONTEND 的 host**（不是 BASE）：那是用户要点的页面；服务在局域网另一台电脑、或用户要在
  手机上点时见 §0.1.2。用户不想用浏览器里当前的账号时，让 TA 先注销、再用目标账号登录（然后刷新确认页）。

之后请求 401「登录状态已失效，请重新登录」⇒ token 过期，或**会员已被禁用 / 删除**（服务端每个请求都回查
会员状态）⇒ 重新走一遍链接授权；仍失败 ⇒ 停下上报，不得自行换账号继续。
⚠️ 若 ① 返回 **404** ⇒ 目标后端还没有这个接口（2026-11-26 新增，需重启 / 部署后才加载）⇒ 停下告诉用户，
**不要改用账号密码登录**。

**通用约定**

- **响应双层包装**（memory: response-wrapper-double-layer-pitfall）：
  后端统一返回 `{code:200,message:'success',data:{success,data,...}}`。
  剥层算法：json 含 `code` 且 `data!==undefined` → payload=json.data；
  payload 含 `success` 字段 → `{success:!!success, data:payload.data}`；
  payload 无 `success`（数组或裸对象）→ 视为成功直返。
  ⚠️ `GET /api/creator/llm-tasks` 的内层是 `{success,data,total}`，剥一次后 `data` 即数组。
- **失败响应统一是 `{code:<HTTP 状态码>, message, data:null}`**（HTTP 状态码与之相同）：
  400 参数错（`message` 是**字符串数组**，逐条列出违规字段）、401 未登录、403 无权（隔离）、
  404 不存在、409 版本冲突、429 限流或防重。**先看 HTTP 状态码与 `message`，再决定处置**。
- **HTTP 200 ≠ 成功**：少数端点用 `success:false` 表达失败（合成、截帧、剧本任务查询……见铁律 #20 与坑 #91）
  ⇒ 每个响应都要判剥层后的 `success`。
- 所有生成端点一律 `async:true`（入队返 `{jobId, status:'queued'}`）；超时放宽：剧本 / 审阅 / 解析 10 分钟，
  形象照 / 场景 / 道具 / 合成 5 分钟，其余 3 分钟；**片段分解的队列路径最坏约 120 分钟**（见步骤 11）；
  同步阻塞等待禁止（浏览器 120s 陷阱的 agent 版——长轮询一律后台轮询循环）。
- **限流**：全局 100 次/分钟/IP。轮询间隔 ≥ 3s；429 的识别与退避见铁律 #23。

## 0.1 服务地址解析（BASE / FRONTEND）——well-known 自发现，适配任意部署域名

> **铁律：不要猜 `localhost`，也不要在脚本里写死任何 IP 或端口。** 部署域名会变，服务也可能跑在
> 局域网另一台电脑；地址选错 ⇒ 后面每一步都打在错误的机器上（本机 3000/3001 也在跑，最容易连错）。

### 0.1.1 自发现（首选，零询问）

你读到本手册时已经持有它的 URL（线上形如 `{ORIGIN}/docs/skills/pilot-auto-run/SKILL.md`）：

1. 取 `{ORIGIN}` = 手册 URL 的 `scheme://host[:port]`（去掉路径、查询串、尾斜杠）；
2. `curl -s "{ORIGIN}/.well-known/shotlib-agent.json"` 拉取发现文档，得到：
   - `schema_version` = `1.0`（**不认识的版本 ⇒ 停下上报，不要猜端点**）
   - `api_base` = `/api`，`uploads_base` = `/uploads`，`frontend_base` = `/`
   - `endpoints.agent_auth_request` = `/api/auth/agent/request`
   - `endpoints.agent_auth_poll` = `/api/auth/agent/{authId}/token`
   - `endpoints.authorize_page` = `/agent-auth?auth={authId}`
   - `endpoints.qr_host` = `/api/creator/mobile/qr-host`
3. 所有 URL = `{ORIGIN}` + 发现文档中的相对路径；`BASE = FRONTEND = {ORIGIN}`。
   **同域部署**：生产 nginx 与 dev/preview 的 Vite 都把 `/api`、`/uploads` 反代到后端，
   所以一个 origin 同时覆盖前端与 API —— **部署到任何新域名都无需改手册或脚本**。
4. 把发现结果存进环境变量（如 `ORIGIN`、`AUTH_REQUEST_PATH`），后续脚本只用变量，
   不要二次硬编码路径。

发现成功 ⇒ **不要再问用户地址**，直接进入 §0.2 连通性校验。

### 0.1.2 兜底：本地文件 / 发现失败 / 用户指定

只在以下情形向用户确认一次地址，拿到后规范化（补 `http://` / `https://`、去尾 `/`）并全程锁定：
- 本手册是从**本地文件**读的（没有 URL，取不到 ORIGIN）；
- 发现请求 404 / 超时（老版本部署没有发现文档）；
- 用户明确说「服务在另一台机器 / 用另一个域名」⇒ **以用户给的为准**。

用户只给了主机名/IP 没给端口时，才参考旧环境表取默认端口（dev=3001 / build=3002 / stable=3003，
前端 dev=5175 / build=5176 / stable=5177）；**用户给了端口就用用户的**，不要硬套。
用户说「在另一台电脑」但没给 IP ⇒ 问一句 IP 或主机名（`xxx.local` 也行）。
这种跨端口/跨机场景下 BASE 与 FRONTEND 可能不同，分别以发现文档或用户给的值为准；
用户要在手机/另一台电脑上看 ⇒ 用 §0.2 的 `qr-host` 拼局域网地址，别给 `localhost` 链接。

### 0.1.3 全程锁定

BASE / FRONTEND（以及发现文档里的所有端点路径）一旦确定就**全程锁定**：所有 HTTP 请求、
所有给 subagent 的 prompt（§4.0 派活模板里的 `BASE=<服务根地址>`）、以及交付给用户的
`/pilot/<projectId>` 链接（必须带 FRONTEND 的 host，不能写 `localhost`），一律用这里的值。
**中途不换**。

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

## 0.5 执行前置检查（**开跑前必做**；2026-11-16 建立，2026-11-26 补账号 / SaaS / 隔离 / 限流）

按顺序过下表，**任一项不通过就停下上报**（写清楚是哪一项、证据是什么），不要带着问题开跑。
§0.5.1 是 2026-11-26 新增的「账号与环境闸门」，§0.5.2 是原有的「代码口径闸门」。

### 0.5.1 账号与环境闸门（2026-11-26 新增）

| # | 检查 | 怎么查 | 不通过怎么办 |
|---|---|---|---|
| 1 | **登录的是谁** | §0.0 取回的 `member.id / username`（或 `GET {BASE}/api/auth/me`） | 与用户预期的账号不一致 ⇒ 请用户用正确账号重新授权 |
| 2 | **是不是 SaaS 模式** | `GET {BASE}/api/creator/member-env/settings` → 剥层后 `res.data.saasMode` | `false` ⇒ 走平台 env，第 3 项跳过；`true` ⇒ 必做第 3 项 |
| 3 | **SaaS 专属 · 该会员自备配置齐不齐** | 同一响应的 `res.data.values`（**只判非空，绝不打印值**）：计划用到的厂商 Key、`COMFYUI_BASE_URL`、`MINIMAXH3_IR_BACKEND`（及该后端所需项）、`UPLOAD_MODE` 与 OSS 四键是否已填 | 缺什么报什么：「当前账号未配置 `XXX`，请在右上角「设定」里填写后重试」。**agent 不代填**（铁律 #22） |
| 4 | **模型列表有没有可用项** | `GET {BASE}/api/creator/models` → 按 type 统计 `enabled===true` 的数量 | 文本 / 图片 / 视频任一组为 0 ⇒ 停下上报（多半是第 3 项缺 Key / 缺 ComfyUI 地址） |
| 5 | **产物地址是否模型侧可达** | 看该账号任一已生成资产的 URL：是以 `http(s)://` 开头的绝对地址，还是 `/uploads/...` 相对路径；SaaS 下也可看第 3 项里 `UPLOAD_MODE` 是否为 `oss` | 相对路径 ⇒ 模型侧（ComfyUI / 第三方 API）拉不到参考图，表现「生成成功但参考图无效」⇒ 上报（坑 #46） |
| 6 | **限流余量** | 不用专门查；记住全局 100 次/分钟/IP 即可 | 同机还有别人的批量任务 / PC 页面在跑时预算会被分走 ⇒ 轮询间隔放宽到 5s 以上 |

SaaS 自备配置与流程环节的对应关系（`saasMode=true` 时逐项核对；键名即「设定」面板里的项）：

| 流程环节 | 依赖的自备键 | 缺失后的表现 |
|---|---|---|
| 剧本生成 / 审阅 / 分解 / 片段分解（文本模型） | 所选模型厂商的 Key：`DEEPSEEK_API_KEY` / `MOONSHOT_API_KEY` / `VOLCENGINE_API_KEY` / `SELFHOSTED_API_KEY` / `OMLX_API_KEY` | 模型 `enabled:false`；强行提交 ⇒ 400 `MEMBER_TOKEN_MISSING` |
| 头像 / 多视图 / 形象照 / 场景 / 道具（图片模型） | 对应图片厂商 Key（`MINIMAX_API_KEY` / `VOLCENGINE_API_KEY` / `ALIYUN_DASHSCOPE_API_KEY` / `NANO_BANANA_API_KEY` / `APIYI_API_KEY`）；ComfyUI 模型还需 `COMFYUI_BASE_URL` | 同上；ComfyUI 缺地址 ⇒ `COMFYUI_NO_BASE_URL` |
| 片段视频（视频模型） | 视频厂商 Key；ComfyUI 视频模型需 `COMFYUI_BASE_URL` | 同上 |
| H3 视频的提示词优化（IR） | `MINIMAXH3_IR_BACKEND` + 该后端所需项（`official` 需 `MINIMAX_API_KEY`；`skill` 需 `MINIMAXH3_IR_SKILL_MODEL`；`openh3` 需 `MINIMAXH3_IR_OPENH3_URL`） | **未选后端 ⇒ H3 视频生成直接不可用**：提交即 400 `MEMBER_IR_NOT_CONFIGURED`（不再静默跳过 IR） |
| 资产落盘 / 转存 | `UPLOAD_MODE`（未填 = 平台本地磁盘）+ 选 oss 时的 `OSS_REGION` / `OSS_BUCKET` / `OSS_ACCESS_KEY_ID` / `OSS_ACCESS_KEY_SECRET` | 选了 oss 但四键不全 ⇒ 转存报错；用本地磁盘 ⇒ 产物是相对路径（见上表第 5 项） |
| 配乐（可选，§5.4） | 音乐模型厂商 Key（`SUNO_API_KEY`）或 `COMFYUI_BASE_URL` | 对应音乐模型 `enabled:false` |

### 0.5.2 代码口径闸门

近期升级把「剧本密度 / 对白容量 / 分镜口径」全写在**共享模板**里，而共享模板是
**dist 优先、src 回退**（`backend/dist/assets/prompts/drama/**`）⇒ **只重启会吃旧 dist**，
且**日志上看不出来**（提示词侧改了、注入层没改 ⇒ 模型收到两套口径）。

| 检查 | 怎么查 | 不通过怎么办 |
|---|---|---|
| 后端 dist 是否已 rebuild | 比较 `backend/dist/assets/prompts/drama/shared/SCRIPT_CRAFT.md` 的 mtime 与 `backend/src/assets/prompts/drama/shared/SCRIPT_CRAFT.md` 的 mtime；dist 旧 ⇒ 密度/容量口径全是旧值 | **停下来告诉用户「后端需要 rebuild」**，不要跑（跑出来的剧本密度、语速口径全是旧的，且无法从日志判断） |
| **服务地址是否连对机器** | `GET {BASE}/api/creator/mobile/qr-host` 的 `host` 与 BASE host 比对（§0.2） | 不一致 ⇒ 停下重问地址，别在错的机器上跑 |
| 目标环境是否活着 | `GET {BASE}/api/creator/models` 返回 200（带登录态） | 停下上报 |
| 目标环境是哪一个 | 以 §0.1 **自发现的 ORIGIN**（或用户指定地址）为准；旧默认端口仅作兜底 | 记进交付报告 |
| **远端专属 · 代码口径是否同源** | 远端后端与本地仓库可能不是同一份代码 | 与用户对齐远端分支/commit；不一致时以**远端后端实际 DTO** 为准（`forbidNonWhitelisted` 的 400 报错就是漂移信号） |
| **远端专属 · dist 提示词口径** | 上表第 1 行的 mtime 比对**只对同机成立** | 请用户在那台机器上比对；无法比对则在报告里注明「dist 口径未核实」 |
| **新增 .md 资产是否已进 dist**（2026-11-21 起） | `nest start --watch` 只在**文件变更**时拷贝**已存在**的资产，**新增 .md 不会被拷进 dist** ⇒ 新增护栏/模板（如 `h3-skill/overlay-voice-timbre.md`、`assets/prompts/music/*.md`）后未 rebuild ⇒ 运行时抛「h3-skill 文件缺失」 | 告诉用户「后端需要 rebuild 并重启一次」（watch 模式下新增 md 必须重启后端，不 rebuild 不生效） |

> **2026-11-16 已修**：`batchIndex` / `prevBatchEnding` 的队列路径透传是**后端改动**，
> 需要 rebuild 后端才生效；未 rebuild 时分批生成仍会「每批都接上集结尾」（批次边界画面断裂）。

### 0.5.3 口径基线（判读用；**以模板现值为准**，别拿旧数字当异常）

唯一事实源 = 后端提示词模板。**2026-11-29 起三种创作模式的系统提示词完全隔离**，各自一套目录、互不引用：

| 模式 | 提示词目录 | 形态 |
|---|---|---|
| `drama` 付费短剧 | `backend/src/assets/prompts/drama/` | 基座模板 + 叠加层 `workflow/modes/SHORT_DRAMA.md`、`workflow/modes/episode/EPISODE_DRAMA.md` |
| `story` 电影叙事（原「故事短片」，id 不变） | `backend/src/assets/prompts/cinema/` | 自带 `workflow/`（10 个链路模板）+ `shared/`（导演守则 / 剧作方法 / 镜头语言 / 画幅合同）+ `directives/`（深度思考自检 / 片段时长规则） |
| `mood` 氛围影像（原「氛围情绪短片」，id 不变） | `backend/src/assets/prompts/atmosphere/` | 与 `cinema/` 同构 |

两套新模式**没有叠加层**；旧文件 `drama/workflow/modes/STORY.md`、`MOOD.md`、
`drama/workflow/modes/episode/EPISODE_STORY.md`、`EPISODE_MOOD.md` **已删除**——别再去找它们。
题材库同样隔离：`presets/drama/workflow/genres.json` / `presets/cinema/workflow/genres.json` /
`presets/atmosphere/workflow/genres.json`。下表是 2026-11-29 按模板核对的现值；模板再改时以模板为准（铁律 #10）。

| 概念 | 口径 | 出处 |
|---|---|---|
| 正常对白语速 | **6 字/秒**（抢话 8 / 断续哽咽 4） | `DIRECTING_CORE.md`「对白容量口径」 |
| 单镜时长下限 | 台词正文字数 ÷ 6 + 1 秒 | 同上 |
| 单个 15 秒片段（episode）对白上限 | **三模式统一 60 字**（这是「说得多快才不念经」的物理上限，与模式无关）；**电影叙事 / 氛围影像不设对白密度下限** | 付费短剧 `drama/shared/DIRECTING_CORE.md`「单个片段的对白上限」；电影叙事 `cinema/shared/DIRECTING_CORE.md`「一个片段（episode）的对白上限」；氛围影像 `atmosphere/shared/DIRECTING_CORE.md`「对白」 |
| 剧本每拍对白 | **付费短剧**：对抗拍 **70-110 字 / 5-8 回合**（信息拍 4-6 回合 / 60-100 字），基座默认 45-70 字 / 4-6 回合。**电影叙事：不设每拍下限**（单句 ≤ 25 字、每拍硬上限 60 字、建议 ≤ 40 字；零对白拍合法，整集三到五成无对白是常态）。**氛围影像：默认零对白**（只言片语每拍 ≤ 1 句、每句 ≤ 12 字；旁白整集 ≤ 3 句、每句 ≤ 15 字） | 付费短剧 `drama/workflow/modes/SHORT_DRAMA.md`；电影叙事 `cinema/workflow/SCRIPT_GENERATION.md`「产能红线」；氛围影像 `atmosphere/workflow/SCRIPT_GENERATION.md`「产能红线」 |
| 拆段判据 | **付费短剧**：一拍对白 > 60 字 ⇒ 拆成 2-3 个 episode（正常结果，不是超载）。**电影叙事 / 氛围影像：一拍 = 一个 episode**（一拍约 15 秒的镜头组）；仅当剧本在该拍内明确换了场景或时间、或该拍台词 > 60 字，才拆成 2 个 | 付费短剧 `drama/workflow/modes/episode/EPISODE_DRAMA.md`；电影叙事 / 氛围影像各自的 `EPISODE_GENERATION.md`「从节拍到片段」 |
| 每集片段数（硬约束） | **总片段数 ≤ 剧本节拍数 × 2**（三模式相同）；超出 ⇒ 模型在复读或过度拆分 | 同上 |
| 每集节拍数 / 时长（举例值，**不作判据**） | **付费短剧**：模板两处举例并不一致——剧本层写「8-12 拍 ⇒ 16-36 片段、4-9 分钟」，片段层举例「12-15 拍 ⇒ 24-30 片段」。**电影叙事**：12-20 拍 ⇒ 约 12-20 个片段 ≈ 3-5 分钟（一集 = 影片的一个段落）。**氛围影像**：8-14 拍 ⇒ 约 8-14 个片段 ≈ 2-3.5 分钟（一集 = 一段情绪旅程）。输入是完整故事文本时可不受节拍数限制 | 付费短剧 `SHORT_DRAMA.md` / `EPISODE_DRAMA.md`；两种新模式的 `SCRIPT_GENERATION.md` |
| 每批拍数（步骤 11 分批） | `pickBeatsPerBatch(outputTokenBudget)` 实际只返回 **2 或 3**：预算 > 0 且 < 60000 ⇒ 2 拍（如 32k 档的 oMLX / selfhosted、火山 reasoning）；≥ 60000 或拿不到预算 ⇒ 3 拍 | `workflow/utils/episodeBatching.ts`（2026-11-26 转译实测） |

⇒ **判读**：付费短剧模式下，看到「一拍 104 字被拆成 2 个 episode」「整集 30 个片段」都是**正常的**；
反过来，下面三类才是异常信号（处置见 §6.1）：① 整集片段数 > 节拍数 × 2（三模式通用）；② 单个 15 秒片段
对白超过 60 字（三模式通用）；③ **仅付费短剧**：每拍对白远低于 70-110 字、整集只有寥寥几个片段
（模型没吃透密度：先查 dist 是否 rebuild、是否选了小上下文模型）。
⚠️ **电影叙事 / 氛围影像下，「一拍只出一个片段」「整集没有几句台词」「氛围影像全片无人」都是正常的**，
不要当成「模型没吃透」去重跑——那是这两种模式的设计（2026-11-29）。


### 0.6 项目创作锁（Skill 独占编辑，2026-11-27）

**为什么必须有**：`PUT /api/creator/projects/:id/data` 与分集/资产保存都是**整列替换**。
Skill 跑到一半时，用户若同时在 PC web 或 pilot 打开同一项目，两端内存里是旧快照；
它们一点保存就会把 Skill 刚写入的内容整列覆盖回去（现有乐观锁对 projectData 形同虚设）。
所以 Skill 必须先给项目加锁，让网页/pilot 的写入统一收到 **423（只读）**。

**机制**：后端按 token 的 `via=agent` 声明区分来源——
链接授权签发的票据带此声明，网页登录的票据没有。项目被锁时：
「同会员 + agent 票据」可写（Skill 自己），其余（网页/pilot）一律 423。
锁有 TTL（默认 24h，`SKILL_EDIT_LOCK_TTL_HOURS` 可覆盖），Skill 每次写入自动续期，
异常退出也不会永久锁死。

**命令（全程用链接授权拿到的 `$TOKEN`，不要用网页登录 token）**：

```bash
# 开跑前：确认项目属于授权账号，然后加锁
curl -s -X POST "$BASE/api/creator/projects/$PID/edit-lock/acquire" -H "$AUTH"   # 423=他人持有，停下上报
# 长跑任务每个大阶段可显式续期（agent 写入时也会自动续期）
curl -s -X POST "$BASE/api/creator/projects/$PID/edit-lock/renew"   -H "$AUTH"
# 收尾/异常退出前务必释放（finally 块）
curl -s -X POST "$BASE/api/creator/projects/$PID/edit-lock/release" -H "$AUTH"
# 网页/pilot 读只读状态（不暴露持锁人）
curl -s "$BASE/api/creator/projects/$PID/edit-lock" -H "$AUTH"
```

- acquire / renew / release 只接受 agent 票据；用网页票据调用会 403。
- 续作模式打开老项目继续创作时同样要先 acquire，结束后 release。
- 423 的前端表现：页头出现「项目只读」横幅，保存按钮禁用；等 Skill release 后自动恢复。
