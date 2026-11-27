## 8. 建议的 runner 形态

一个 Node 脚本（`/tmp/pilot-agent/`，不入库）：`api.mjs`（剥层+轮询+llm-tasks 登记）+
`assembly.cjs`（sucrase 转译产物）+ `run.mjs`（14 步状态机，每步「读现状→缺则执行→落库→打日志」）。
用 `run_in_background` 长跑，Monitor 盯关键日志行。交付物 = 日志 + 项目 id + 合成 URL。

⚠️ **BASE / FRONTEND / TOKEN 用环境变量注入，不写死在脚本里**：
```bash
ORIGIN=<§0.1 自发现得到的服务根地址> TOKEN=<主 agent 经链接授权拿到的 token> node /tmp/pilot-agent/run.mjs
# runner 内部：BASE=FRONTEND=$ORIGIN（同域部署），端点路径从 .well-known 发现结果取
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
- **长跑与登录态**：token 默认 7 天有效；视频阶段单集可达数小时、多集托管更久 ⇒ runner 启动时与每个大阶段
  开始前检查 `TOKEN_EXPIRES_AT`，不足就停下来让主 agent 重新链接授权（runner 自己不发起授权）。收到 401 一律
  **暂停并上报**，不要把 401 当成可重试的瞬态错误；收到 403 / 片段级 404 同理（多半是账号不对）。
