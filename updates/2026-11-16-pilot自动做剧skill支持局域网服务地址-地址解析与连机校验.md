# pilot-auto-run skill 升级：服务地址支持局域网其他电脑

> 日期：2026-11-16
> 范围：`app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`（执行手册唯一事实源）
> 类型：**纯文档/规程升级，零代码改动**（后端、前端、脚本一律未动）

## 一、需求

`/create/drama/workflow/` 这条创作链的自动执行手册（pilot-auto-run skill）里，**服务地址是写死的
`localhost`**：

| 位置 | 改前 |
| --- | --- |
| 启动确认第 1 项「目标环境」 | 硬编码 `http://localhost:3001 / 3002 / 3003` |
| §0 API 客户端约定 | `BASE=http://localhost:3001  # 按环境替换` |
| §0.5 执行前置检查 | 只判「返回 200 就算活着」 |
| 交付链接 | 写 `/pilot/<projectId>`，**不带 host** ⇒ 用户在自己电脑点开会打到自己本机 |
| §8 runner 形态 | 建议脚本内写死 BASE |

⇒ 后端/前端跑在**局域网另一台电脑**上时，agent 会**连错机器**（本机 3001 常在跑，curl 也通，
但打的是本机），且交付给用户的链接必然「打不开」。用户明确要求：服务地址可能是局域网中的其他电脑，
也要能用。

## 二、定位（改动前现状）

| 位置 | 现状 |
| --- | --- |
| skill 手册 | `app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`（1174 行） |
| skill 指针 | `.claude/skills/pilot-auto-run/SKILL.md`（24 行，只指路；frontmatter description 必须与权威文件一致） |
| 后端监听 | `backend/src/main.ts:158` `app.listen(port, '0.0.0.0')` ⇒ **后端本来就支持局域网访问** |
| 前端监听 | `app/creator/vite.config.ts` `server.host:'0.0.0.0'` / `preview.host:'0.0.0.0'` ⇒ **前端本来就支持局域网访问** |
| CORS | `backend/src/core/common/utils/cors-origins.util.ts` → `isPrivateNetworkOrigin` 放行 10./172.16-31./192.168./127./localhost/*.local；开发环境全放行 ⇒ **局域网打开前端不会被拒** |
| 局域网 IP 发现能力 | `backend/src/apps/portal/creator/creator-app.module.ts:23` `LanMobileHostResolver`（枚举本机网卡取第一个非内部 IPv4），经 `MobileModule.register({hostResolver})` 注入，由 `GET /api/creator/mobile/qr-host`（`@Public()`）暴露 |

⇒ **结论：基础设施全部具备 LAN 能力，缺口 100% 在 skill 手册的地址处理上** ⇒ 只改文档，零代码改动。

## 三、方案

在手册里补齐「地址解析 → 连机校验 → 端口派生 → 交付链接」的完整闭环：

1. **§0.1 服务地址解析（BASE / FRONTEND）**
   - 0.1.1 BASE 的确定：用户给了地址就直接用；说「在另一台电脑」但没给 IP 就**问一句**；都没说才默认本机。
     附**规范化**规则（补协议、去尾斜杠、**端口以用户给的为准**，不按环境表硬套）。
   - 0.1.2 FRONTEND 的确定：前端与后端通常同机 ⇒ `http://<BASE host>:<前端端口>`；端口表
     dev=5175/build=5176/stable=5177；**BASE 端口不在 {3001,3002,3003} 时端口无法推断** ⇒
     依次探测 5175/5176/5177，探不到就问用户；手机查看用 `qr-host` 的局域网 IP 拼地址。
   - 0.1.3 全程锁定：所有请求、所有 subagent prompt、所有交付链接一律用定好的值，中途不换。
2. **§0.2 连通性与「连的是哪台机」校验**
   - `GET {BASE}/api/creator/models` 200 **不足以**证明连对了机器（代理/端口转发/SSH 隧道都返回 200）；
   - 改用 `GET {BASE}/api/creator/mobile/qr-host` 的 `host`（= 后端所在机器的局域网 IPv4）**比对**，
     给出 5 行判定表（localhost / IP / 主机名 / 不一致 / null）。
   - 兼作 FRONTEND 的派生依据。
3. **§0.5 前置检查**加 3 行：连机校验、远端代码口径同源、远端 dist 口径（mtime 比对只对同机成立）。
4. **铁律加第 15 条**「服务地址只认一处」。
5. **§7 坑清单加 42-50**（9 条 LAN 专属坑）。
6. **交付链接**：§3.6 / §6 / 步骤 6.5 三处改为「用 FRONTEND 拼」，禁写 localhost。
7. **§8 runner**：BASE/FRONTEND 改环境变量注入，换机器只改环境变量、runner 零改动。

## 四、逐文件改动

**唯一改动文件**：`app/creator/src/modules/create/drama/skill/pilot-auto-run/SKILL.md`

| 章节 | 改动 |
| --- | --- |
| 开头导语 | 补一句「服务地址与链接口径见 §0.1/§0.2」 |
| 启动确认第 1 项 | 「目标环境」→「目标服务地址（BASE）」，表格列名改「后端/前端（**本机默认**）」，补「用户给了直接用 / 没给 IP 就问 / 端口以用户给的为准」 |
| 铁律 | 新增第 15 条「服务地址只认一处」 |
| §0 | 代码块 `BASE=`/`FRONTEND=` 改为占位符 + LAN 举例 |
| **§0.1 / §0.2（新增）** | 服务地址解析 + 连机校验（见上） |
| §0.5 | 前置检查表加 3 行；「目标环境是哪一个」注明远端端口以用户给的为准 |
| §4.0 派活模板 | 模板后补一句：BASE 填 §0.1 的最终地址，不让 subagent 猜 localhost；模型填锁定值 |
| §6.5 | 直达链接改 `{FRONTEND}/pilot/<projectId>` + localhost 失效说明 |
| §3.6 / §6 | 交付报告/最终输出补「连接信息（BASE / FRONTEND / qr-host 的 host / 环境）」 |
| §7 | 坑 #4 补「远端本机没有这个日志文件」；**新增 42-50** |
| §8 | BASE/FRONTEND 环境变量注入 + 转译依赖本地仓库的提醒 |

**未改动**：`.claude/skills/pilot-auto-run/SKILL.md`（指针文件，frontmatter description 与权威文件
已核对**一致**，本次未改权威文件的 frontmatter ⇒ 无需同步）、后端全部源码、前端全部源码、
dev.sh / build.sh / build-stable.sh。

## 五、二次核查

| 核查项 | 方法 | 结果 |
| --- | --- | --- |
| 文档结构无破坏 | 列出全部标题 + 检查层级 | ✅ 章节号无冲突；`## 0 → 0.1 → 0.2 → 0.5` 层级连续 |
| 坑清单编号连续 | 抽取 §7 全部编号去重排序 | ✅ 1-50 连续无缺号、无重号 |
| 交叉引用有效 | 核对文中引用的 `#42/#44/#45/#47`、§0.1/§0.1.2/§0.2/§0.5 | ✅ 全部存在且指向正确 |
| 指针文件 frontmatter 同步 | python 解析两份 frontmatter 的 description 做全等比较 | ✅ 一致 |
| `qr-host` 端点真实存在且免鉴权 | 只读探针 curl（无 Authorization 头） | ✅ 200，响应结构与文档写的一致 |
| `qr-host` 返回值 = 后端所在机器 LAN IP | 探针输出 192.168.3.214，与 `ipconfig getifaddr en0` 一致 | ✅ 一致 |
| `models` 端点探活 | `curl -o /dev/null -w %{http_code}` | ✅ 200 |
| 后端/前端确实监听 0.0.0.0 | 读 main.ts / vite.config.ts | ✅ 均 0.0.0.0 |
| CORS 私网放行 | 读 cors-origins.util.ts | ✅ `isPrivateNetworkOrigin` 覆盖私网段 |
| 坑 #46「local 模式模型拉不到图」 | 读 `ai-asset-proxy.service.ts:727 uploadBufferToStorage` + `cloud-storage.service.ts:207 getPublicUrl` + `cloud-url.ts buildOssPublicUrl` | ✅ oss 模式→公网域名（自定义域名>endpoint>bucket）；local 模式→`/uploads/...` 相对路径 |
| 影响面 | 只改 1 个 .md，无代码 ⇒ 运行时零影响；该文件是 agent 的执行依据 | ✅ 不影响任何线上功能 |
| 未误改他人内容 | 逐段比对 diff，只动地址相关段落 | ✅ 未触碰审阅/分批/IR 等既有口径 |

## 六、真实验证结果

只读探针（未重启任何服务、未改任何数据）：

```
$ curl -s http://localhost:3001/api/creator/mobile/qr-host
{"code":200,"message":"success","data":{"success":true,"data":{"host":"192.168.3.214"}}}
$ curl -s -o /dev/null -w "models:%{http_code}" http://localhost:3001/api/creator/models
models:200
$ ipconfig getifaddr en0
192.168.3.214
```

⇒ 文档中「剥层后取 `data.host`」「`host` 即后端所在机器的局域网 IPv4」「`/api/creator/models`
返回 200 即存活」三条描述**与真实行为逐字一致**。

## 七、遗留与注意

1. **端口推断依赖约定**：远端机器若沿用本仓库的 dev.sh/build.sh 默认端口，端口表仍成立；
   改过端口则必须由用户给出（文档已要求「端口以用户给的为准」，不猜）。
2. **主机名 vs IP**：`qr-host` 只返回 IP，用 `xxx.local` 访问时文档要求先解析再比对。
3. **远端代码版本漂移**：文档已列为坑 #45 与 §0.5 检查项，但**无法由 agent 单方面核实**，
   需与用户对齐；这是本次升级无法在文档层消除的残余风险。
4. **本机无仓库时**（只把 skill 拷到远端机器）：无法 sucrase 转译复用 pilot 源码，
   只能手写 body（口径风险高）——文档已要求开跑前明确告知用户。
5. 本次**未改任何代码**，因此不需要 rebuild、不需要重启前后端。
