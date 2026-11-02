# 2026-11-02 stable 刷新任务全消失——Cookie 门槛与历史合并后恢复修复

> 用户实测：`http://localhost:5177/create/drama/workflow/54aa0bd1-7b21-4901-9d74-7319de216717?episode=4&step=3`
> 页面刷新后任务全部消失。只读核查确认任务并未被删除：stable 后端历史中仍有该项目 35 条记录，
> 排查时 Bull 中还有 2 个 active 视频 job。根因是前端把 `member_token` Cookie 错当成唯一登录态，
> 开源版没有该 Cookie，导致历史加载与所有恢复通道被静默跳过；另修复历史合并后的恢复时序与无 ID 视频条目的接续。

---

## 1. 定位过程与证据

### 1.1 不是任务数据被清空

对 stable（3003）做只读查询：

- `GET /api/creator/llm-tasks?limit=100`：返回 35 条，均属于当前本地用户；最新记录属于项目
  `54aa0bd1-7b21-4901-9d74-7319de216717`。
- 其中包括多条 `minimaxh3-ir` 已完成记录，以及 `episode-video` running/cancelled 记录。
- `GET /api/creator/queue/jobs-by-project/:projectId`：接口本身可用；排查当时返回 50 条轻量记录，
  最前面有 2 个 active 视频 job。
- 日志虽在 09:23 出现过一次用户主动 `clear-all`，但 09:27 后又新建了上述任务；刷新后没有再次发生
  `clear-all`，所以本次“全消失”不是再次清空导致的。

### 1.2 前端恢复被 Cookie 门槛整体短路

开源版 `app/creator/src/shared/stores/authStore.ts` 明确是固定本地用户：

- `member.id = 1`；
- `isAuthenticated = true`；
- 不签发、也不依赖 `member_token` Cookie。

但 `taskQueueStore.ts` 以下入口都用 `getMemberTokenFromCookie()` 判断“是否登录”：

1. 500ms 本地中断恢复；
2. `loadBackendTasks()` 历史加载；
3. 800ms 后端历史初始化；
4. 登录状态监听。

因此开源版 stable 刷新后这些逻辑全部不执行。`.stable/backend.log` 交叉验证：

- 后端启动时注册了 `/api/creator/queue/jobs-by-project/:projectId`；
- 整份日志没有任何实际 `jobs-by-project` 请求；
- 也没有前端初始化应发出的 `GET /api/creator/llm-tasks`。

这证明不是“反查条件没匹配”，而是请求根本没有发出。

### 1.3 另外两个恢复断点

1. **500/800ms 时序空洞**：本地恢复固定在 500ms，后端历史 800ms 才开始加载；历史合并后没有第二遍
   通用恢复，后端水合出来的文本/图片条目可能永远等不到反查。
2. **无 ID 视频条目不进入视频恢复桥**：`backendTaskToEntry()` 将后端 running/polling 且无 ID 的行映射为
   `cancelled`；视频侧订阅和 `checkPendingVideoTasks()` 原来只接特定 `failed`，所以即使历史加载修好，
   这些视频条目也无法进入已有的 `episodeId → job-by-episode` 反查链。

---

## 2. 修改方案

### 2.1 统一用 authStore 的真实登录状态

文件：`app/creator/src/shared/stores/taskQueueStore.ts`

- 静态引入 `useAuthStore`，所有恢复/历史加载门槛改为
  `useAuthStore.getState().isAuthenticated`。
- 不改 `api.ts`：有 `member_token` 时仍按原逻辑附 `Authorization: Bearer ...`；开源版无 Cookie 时由后端
  本地用户机制处理。
- 不改后端鉴权：`llm-tasks` 仍按当前用户查询，`jobs-by-project` 仍执行 `memberId + projectId` 双过滤。
- 静态引入同时保证 `userStorage` 的 userId resolver 在首次 `loadPersistedTasks()` 前注册，避免先读 guest
  再于 1s 后覆盖内存任务。
- `prevScopeUserId` 初始化为当前 member id，开源版首个 1s tick 不再无意义重水合；后续真实登录/换号仍会
  按新的 `member.id` 重新加载对应用户数据。

### 2.2 历史合并后统一复跑，且并发只登记一次后续复跑

同文件新增 `recoverAllTasks()`：

- 每遍依次执行原有 `recoverInterruptedTasks()` 和 `recoverOrphanQueueTasks()`，不改变任务匹配、结算、
  图片写回或“自动恢复不重投”的计费护栏。
- 用 `recoveryRun` 记录当前 Promise、`recoveryPending` 登记后续复跑：
  - 无恢复在跑：立即开始一遍；
  - 已有恢复在跑：不并发执行，只登记一次后续复跑；
  - 当前遍结束后若存在 pending，再执行一遍，保证历史合并新增的条目被看到。
- 500ms 本地恢复、登录监听、用户切换统一调用该入口。
- `loadBackendTasks()` 的 `finally` 也等待统一恢复，覆盖成功、空列表和失败后的重试路径，消除 500/800ms
  时序空洞。
- 新增 `[recoverAllTasks]` 决策日志，记录每一遍与并发复跑登记。

### 2.3 无 ID 视频任务复用现有 job-by-episode 通道

文件：

- `app/creator/src/shared/stores/taskQueueStore.ts`
- `app/creator/src/modules/create/drama/workflow/stores/workflowStore.episode.video.ts`

不新增基于错误文案的分类，改用结构化标记：

1. `backendTaskToEntry()` 仅在“后端状态是 running/polling，且 request_data 没有任何可恢复 ID”的分支写入
   `metadata.refreshInterrupted = true`。
2. 视频任务队列订阅额外识别 `cancelled + refreshInterrupted`，沿用现有 300ms 事件桥调用
   `checkPendingVideoTasks()`。
3. `interruptedVideoTasks` 同样纳入该标记，使条目进入原有
   `noIdTasks → job-by-episode → resumeBullVideoPolling` 路径。
4. **反查重入锁 + 终态清除标记**：`NO_ID_RECOVERY_PROBES` 防止页面挂载、数据加载和任务订阅并发启动
   重复探测；找回 job/taskId、被其他路径接管、反查失败或缺少 episodeId 时才将标记清为 `false`。

第 4 点是二次核查补出的必要防护，同时覆盖两个方向：若恢复后仍保留 true，用户之后手动取消会再次满足
`cancelled + refreshInterrupted`，导致任务被误复活；若在反查刚开始就清除，70 秒探测窗口内再次刷新又会
失去接管依据。因此标记保留到终态，运行期用重入锁防重复，刷新后新页面仍可重新接管。

手动取消的后端行本身已经是 cancelled，不经过 running/polling 映射分支，不会获得该标记；反查未命中后
`markUnrecoverable()` 将条目改为 failed，也不会再次命中 cancelled 分支。

---

## 3. 逐文件改动

### `app/creator/src/shared/stores/taskQueueStore.ts`

- 替换 Cookie 登录判断为 authStore 登录状态。
- 静态引入 authStore，修正首次用户域水合顺序。
- 后端无 ID 在途行增加 `refreshInterrupted` 结构化标记。
- 新增统一、可串行复跑的 `recoverAllTasks()`。
- 后端历史加载结束后统一恢复；登录与用户切换入口补齐无 ID 第二遍恢复。

### `app/creator/src/modules/create/drama/workflow/stores/workflowStore.episode.video.ts`

- 任务队列订阅接收后端水合的无 ID 刷新中断条目。
- `checkPendingVideoTasks()` 将这类条目路由到已有 noIdTasks 反查。
- 新增无 ID 反查重入锁，并在恢复/失败/被接管等终态清除标记；既防重复探测和手动取消后误复活，
  也允许探测窗口内连续刷新后重新接管。

### 后端

零改动。无需修改 DTO、controller、队列接口或任何厂商代码。

---

## 4. 二次核查

| 风险点 | 核查结论 |
|---|---|
| 后期增加真实用户登录 | 不固定用户 1、不删除登录监听、不改 token 注入或后端鉴权；auth 初始化较晚时由 `false → true` 监听补触发，换号按 member.id 重新水合 |
| 多入口并发恢复 | in-flight Promise + pending 复跑，避免并发执行图片 handler/反查；运行中新增历史条目由下一遍覆盖 |
| 手动取消后误复活 | 手动取消行无标记；标记在恢复/失败/被接管等终态清除，后续手动取消不会满足恢复条件 |
| 探测窗口内连续刷新 | 标记不提前消费，新页面可重新接管；模块级 `NO_ID_RECOVERY_PROBES` 防当前页面多入口重复探测 |
| 重复提交/重复计费 | 未新增任何生成提交；仍只查询既有 Bull/远端任务，图片自动恢复不重投护栏不变 |
| 反查未命中 | 沿用原指数退避与 `markUnrecoverable()`，最终标记可重新生成，不静默重投 |
| 空历史/历史查询失败 | `finally` 仍执行本地恢复；原有 5s 一次性重试保留，重试结束也会统一恢复 |
| 轮询重复启动 | 通用恢复串行复跑；视频原有 `ACTIVE_BULL_POLLS` / `ACTIVE_VIDEO_POLLS` 锁不变 |
| 用户存储隔离 | authStore 在首次任务水合前注册 resolver；真实换号仍重新加载对应用户前缀 |
| 影响面 | 仅 2 个前端文件；生成提交、模型路由、厂商适配器、后端接口均零改动 |

补充边界：恢复成功后又手动取消、反查进行中再次刷新这两个相反方向的风险均已专门处理；这是本改动最容易引入的回归点。

---

## 5. 真实验证结果

### 5.1 只读数据与接口验证

- stable 历史接口实际返回 35 条，证明刷新后“没有任务”是前端展示/恢复问题，不是数据库无记录。
- 项目 `jobs-by-project` 接口只读调用成功，排查时有 2 个 active 视频 job。
- 对无 ID 的视频历史行继续只读验证 `job-by-episode`：
  - 片段 `211be80a-60ad-4236-9d83-27132ed925fd` 能反查到 Bull job，当前状态为 failed，
    失败原因为 `执行失败(execution_start, execution_cached, execution_interrupted)`；恢复链会据真实状态结算，
    不会重新提交。
  - 片段 `06ce232e-0f0a-45b8-9e9e-d22d00986bea` 当前未找到对应 job，将走既有未命中结算路径。

### 5.2 静态检查与构建

- `git diff --check`：通过。
- 前端本地 TypeScript：
  `app/creator/node_modules/.bin/tsc --noEmit -p app/creator/tsconfig.app.json --composite false`：通过。
- `npm --prefix app/creator run build`：通过，4202 个模块完成转换并生成产物。
- 构建仅有既有的 chunk 大小、`INEFFECTIVE_DYNAMIC_IMPORT` 和 Vite 配置前向兼容警告，无新增构建错误。
- ESLint：仓库未找到 `eslint.config.*` 或 `.eslintrc*`，无法执行有效校验；不声称 ESLint 已通过。
- 前端无对应单测脚本/测试框架，本次未虚构单测结果。

### 5.3 尚未做的验证

按项目约定未自行浏览器实测、未重启服务。stable 当前运行的仍是旧产物，需用户重建/重启后实测。

---

## 6. 用户实测步骤

1. 重建并重启 stable 前端（后端无改动，可随 stable 流程整体操作）。
2. 打开或刷新原 URL：
   `http://localhost:5177/create/drama/workflow/54aa0bd1-7b21-4901-9d74-7319de216717?episode=4&step=3`。
3. 打开“生成任务历史”：预期此前消失的 35 条左右历史记录重新出现（数量会随后续新增/结算变化）。
4. Console 预期出现：
   - `[recoverAllTasks] 开始第1遍恢复`；
   - `[backendTaskToEntry]` 后端历史水合日志；
   - 无 ID 视频存在时，`[checkPendingVideoTasks] ... 按 episodeId 反查后端任务`。
5. Network 预期出现 `GET /api/creator/llm-tasks?limit=100`；无 ID 视频出现
   `GET /api/creator/queue/job-by-episode/:episodeId`。
6. 对文本/图片的“提交响应未返回就刷新”场景，仍应看到 `[recoverOrphanQueueTasks]` 与后端
   `[jobs-by-project]`；当前项目若只有视频中断条目，不会为了视频强行调用 jobs-by-project。
7. 已失败/已无 job 的任务按真实状态结算；不会自动重新生成。恢复成功的任务之后手动取消，不应再次复活。
