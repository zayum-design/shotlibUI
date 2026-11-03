# 2026-11-03 pilot 整合进 creator 模块（/pilot 路由 + 头部二维码按钮）

## 需求

pilot（全流程创作向导）从独立应用（app/pilot，5178 端口）搬进 creator，作为
`modules/create/drama/` 下与 workflow/mobile 并列的模块，不再单独启动端口；
项目页右上角「手机二维码」按钮后新增 pilot 按钮，点击弹二维码，
手机扫码（免登票据）访问 `/pilot/:projectId`，与 mobile 模块并列使用。

**app/pilot 独立版完整保留**（用户明确要求不得删除），仍可用 pilot.sh 启动 5178 作开发调试通道。

## 方案与改动（全部前端，后端零改动）

### 1. 源码复制 `app/pilot/src` → `app/creator/src/modules/create/drama/pilot/`（37 文件）

| 原路径 | 新路径 |
|---|---|
| `src/api/`（8 文件） | `pilot/api/` |
| `src/contracts/`（types/prompts/videoAssembly；workerTimer 不复制） | `pilot/contracts/` |
| `src/persistence/projectStore.ts` | `pilot/persistence/` |
| `src/steps/`（17 文件） | `pilot/steps/` |
| `src/tasks/` | `pilot/tasks/` |
| `src/home/` | `pilot/home/` |
| `src/video/submitVideo.ts` | `pilot/video/` |
| `src/App.tsx` | `pilot/PilotApp.tsx` |

- 导入机械替换：`@/api|contracts|persistence|steps|tasks|home|video/` →
  `@/modules/create/drama/pilot/*`；`@/contracts/workerTimer` → `@/shared/utils/workerTimer`
  （creator 原文件，删副本）；main.tsx/index.css 不复制。
- 依赖版本核对：antd 6.3.3 / zustand 5 / react 19 与 creator 完全一致，零冲突。

### 2. 鉴权改造（仅 `pilot/api/client.ts`）

`Authorization` 头改为 **cookie member_token 优先**（复用 creator
`shared/config/api.ts:142-145` `getMemberTokenFromCookie`，creator 登录态/免登票据兑换后的
跨端口 cookie 直接可用），为空回退 `pilot-local`（开源版 guard 直通）。7 个 api 模块签名不变。

### 3. 路由 + 免登门

- `src/app/AppRouter.tsx` 新增 `<Route path="/pilot/:projectId?" element={<PilotPage/>}/>`。
- 新增 `pilot/PilotPage.tsx`：
  - `?t=` 票据 → `redeemMobileTicket`（复用 mobile api，同 MobileTicketGate 口径）→
    `history.replaceState` 去参（防刷新重放）；兑换失败不阻断（开源版本地直通兜底）；
  - 路由带 `:projectId` → `listProjectsApi` 查项目名后直接 `loadProject`（覆盖 LS 恢复，二维码直达）；
  - 门控渲染 `<PilotApp/>`（原三态路由 + LS 恢复逻辑原样保留，`pilot_current_project` key 不变）。

### 4. 头部按钮（与 mobile 并列）

- 新增 `pilot/components/PilotQRButton.tsx`：结构 1:1 对照 `MobileQRButton`
  （Button + Modal + QRCodeSVG 220 + issueMobileTicket 5 分钟一次性 + qr-host 局域网 IP），
  二维码 URL `${qrBase}/pilot/${projectId}?t=${ticket}`；lucide Rocket 图标。
- `WorkflowPageHeader.tsx:136` MobileQRButton 后挂载。

### 5. creator vite.config.ts 加 /uploads 本地兜底

`serveLocalUploads` 中间件并入 creator vite.config（dev/preview 均挂，路径穿越防护 + MIME）：
后端 dist 读写错位导致 /uploads 404 的问题，creator 本地文件资源（合成视频等）同样受益。

## 二次核查

- `npx tsc -b`（creator 全量）零错误；
- 临时端口 5199 实测：`/src/modules/create/drama/pilot/PilotPage.tsx` 正常 transform(200)；
  本地存在的 uploads 文件经兜底返回 200/image/png，OSS-only 文件未命中正确走代理；
- PilotPage 门控先于 PilotApp 挂载，直达载入与 LS 恢复不冲突（PilotApp boot 复用刚写入的 LS）。

## 待用户验证（重启 dev.sh 后）

1. `http://localhost:5175/pilot` 打开向导项目列表；`/pilot/<projectId>` 直达项目；
2. 项目页头部手机二维码按钮后出现 🚀 按钮，弹窗二维码为局域网 IP，手机扫码（同网）打开 pilot 可操作；
3. 抽测：载入项目→模型下拉有值、场景图显示（验证 /uploads 兜底在 creator 生效）；
4. app/pilot 独立版（5178）仍可用作对照。

---

## 追加（同日）：复用 VisualPromptEditor + 新页面打开按钮 + 暗黑模式

### 复用 creator VisualPromptEditor（不再自写渲染器）

- 新增 `pilot/steps/pilotPromptUtils.ts` `normalizePromptMarkers()`：pilot 后端模板的
  非标形态归一化为 creator 原生形态——① 去掉标签前「实体:」前缀（`角色:@<role…>` → `@<role…>`）；
  ② 全局清 `:undefined`；③ 裸标记 `角色:名` → `【角色:名】`（负向回顾断言防双包）；
- StepEpisodes 提示词折叠区改 `VisualPromptEditor readOnly`；**StepVideo 的纯文本编辑框
  直接换成可编辑的 VisualPromptEditor**（creator 同款 pill 编辑体验，编辑产出仍为标准标记文本）；
- 自写的 `PromptDisplay.tsx` 已从 creator 副本删除（app/pilot 独立版保留）。

### 二维码弹窗「新页面打开」

MobileQRButton 与 PilotQRButton 的弹窗均新增按钮（ExternalLink 图标）：
`window.open(qrUrl, '_blank', 'noopener')` 直接新标签打开（票据在打开时兑换，PC 亦可直达）。

### 暗黑模式

- 根因：/pilot 路由在 App.tsx 的 ConfigProvider 之外，pilot 页面此前完全无主题接入。
- `PilotApp.tsx` ConfigProvider 接入 creator `useThemeStore`：algorithm dark/default +
  token 口径 1:1 对照 `src/app/App.tsx:322-329`；
- Wizard 头部新增 `ThemeToggle`（复用 creator 同款，切的是全局 themeStore，整站同步，
  状态持久化后端+localStorage）；
- 硬编码浅色块全部换 antd token（Wizard 头部 #fff、StepCharacters/StepScript/PreviewDocModal
  的 #f6f8fa → token.colorBgContainer/colorFillTertiary）。
- `tsc -b` 通过。

### 待验证

重启 dev.sh 后：/pilot 暗黑/亮色切换（头部 ☀/🌙 按钮）全站同步；提示词 pill 编辑+悬停预览；
两个二维码弹窗「新页面打开」；手机扫码进入 pilot。

---

## 追加（同日）：手机浏览器强优化

### 布局（Wizard.tsx）

- 新增 `pilot/hooks/useIsMobile.ts`（antd Grid.useBreakpoint，<768px）驱动布局分支；
- **手机端：左侧 48px 竖排步骤条，纯图标无文字**（13 步配 antd 图标，FileAdd→VideoCamera），
  点击仍受 maxReachedStep 门控；内容区在右侧；
- 手机端内容区上方显示「步骤 N/13 · 名称」文字指示（纯图标步骤条的方向补充）；
- 桌面端保持顶部横向文字+图标步骤条（横向滚动兜底）；
- 头部紧凑化：标题缩小、项目名单行省略、任务中心/返回分集/返回项目列表改纯图标+Tooltip，
  ThemeToggle 保持。

### 通用细节（pilotMobile.css，作用域 .pilot-root，不影响 creator 其他页面）

卡片/内容区内边距 12px/8px、步骤侧栏 48px、跳转下拉满宽（场景/道具选择器加
pilot-jump-select 类）、生成图片 max-width 100% 不溢出、按钮组换行间距、长文本断词。

### 弹窗宽度（Modal/Drawer 渲染在 body 门户，CSS 作用域够不到，走组件 width）

TaskPanel 抽屉 420 → 手机 100%；PreviewDocModal 640 → 100%；StepScript 校验报告 720/修改 560 → 100%。

### 二次核查

- `tsc -b` 通过；桌面端布局路径不变（isMobile 为 false 时与原来一致）；
- 步骤条跳转门控两形态共用同一 handler。
- 待手机实测：左步骤条点击回跳、弹窗全宽、图片不溢出、长提示词不换行撑破。

### 步骤图标圆底+小图片（同日追加）

Wizard 新增 `StepBadge`：步骤节点统一为 26px 圆形徽标——
- 资产类步骤圆底直接放实体缩略图：角色=投票选中头像、场景/道具=第一张图、
  片段/视频=首帧（视频步优先已生成片段的首帧）；激活步描边高亮（colorPrimary），否则淡边框；
- 其余步骤彩色圆底+白色 antd 图标（激活步主色底，未完成步灰底）；
- 手机竖排条与桌面横条两形态共用；`tsc -b` 通过。

### 步骤徽标调整（同日追加 2）

用户反馈后定稿：全部步骤统一圆底白图标（不显示实体图片），徽标 26→36px 加大；
手机左栏 48→96px（左边距翻倍），项间距 10→14px。`tsc -b` 通过。

### 步骤徽标椭圆修复（同日追加 3）

- 根因：antd Avatar 在 Steps 的 `.ant-steps-item-icon` 容器内被挤压成椭圆；
- 改纯 span 徽标（固定 36×36 + borderRadius 50% + inline-flex 居中 + flex:none），圆形稳定不受容器影响；
- 右边距：`.ant-steps-item-content`（空标题仍占位的容器）整区隐藏，
  步骤项 `display:flex; justify-content:center`，右侧留白归零。`tsc -b` 通过。

### 步骤栏布局再调（同日追加 4）

- 图标 box：Steps `position: sticky; top:0` 固定顶对齐，侧栏内 `align-items:flex-end` 靠右；
- 圆底断线间距：item padding-bottom 14→7（减半）；
- 右侧内容区独立滚动：`Layout` 改 `height:100vh`，Content `overflowY:auto; height:calc(100vh-64px)`，
  内容超高出滚动条，步骤栏不随内容滚动。`tsc -b` 通过。

- 图标左边距过大：侧栏 96→60px（左边距 ≈52→17px，减少 2/3）。`tsc -b` 通过。

- 分集选择页「新增分集」：手机端纯 + 图标按钮（aria-label 保留语义），桌面端文字版不变。`tsc -b` 通过。

- Wizard 头部「任务中心」按钮去掉 PC 版（桌面保留右下角悬浮按钮唯一入口），手机端头部图标保留。`tsc -b` 通过。

- 分集页 ⊕ 按钮遮标题：卡片头标题区 `flex:1;min-width:0;overflow:hidden` + 文字省略；
  手机端隐藏副标题、项目名单行省略（max-width 180）。`tsc -b` 通过。

- 修正：分集页标题改动还原（非问题根因）；真正处理=**去掉头部「任务中心」按钮**
  （PC+手机头部都不再有任何任务按钮，任务唯一入口=右下角悬浮按钮）。`tsc -b` 通过。

- 任务入口定稿：右下角悬浮按钮去掉；右上角「任务中心」恢复（手机=图标，桌面=文字版）。`tsc -b` 通过。

### 统一头部 + 任务入口定稿（同日追加 5）

- 新增 `home/PilotHeader.tsx`（向导页/分集页共用头部：标题+项目名+[任务中心][主题切换][返回分集?][返回项目列表]）；
- 分集选择页顶部挂同款头部（不显示「返回分集」）；
- 右下角悬浮任务按钮移除，任务唯一头部入口（手机=图标/桌面=文字）；
- TaskPanel 上移到 PilotApp 全局单实例（三页共用）。`tsc -b` 通过。

- 头部压扁：PilotHeader 显式 `height:56; lineHeight:56px`（非 Layout 上下文时 token 高度不生效）；向导内容区 calc 同步 64→56。
- 分集重复「第N集」：title 与集号正则相同（`^第\s*N\s*集$`）时不再显示 title。`tsc -b` 通过。

- 步骤条 box 左边距 +10px（侧栏 60→70）。`tsc -b` 通过。

- 步骤条右边距减半（Steps padding-right 8→4）。`tsc -b` 通过。

- 手机端卡片操作区防挤压：card extra `white-space:normal;max-width:62%` + 内部 Space 换行靠右；
  ModelSelect「文本/图片/视频模型」标签手机隐藏（.pilot-model-select-label），下拉收窄 220→136
  （.pilot-model-select）。头像/形象照等卡片操作区不再挤成一片。`tsc -b` 通过。

- ModelSelect 前置「文本/图片/视频模型」标签**整体移除**（placeholder 自带提示），CSS 隐藏规则同步清理。`tsc -b` 通过。

- 头像/多视图/形象照卡片操作区：手机端不再放 Card extra（窄屏天然拥挤），移到卡片内容区顶部
  占满换行；桌面端 extra 不变。`tsc -b` 通过。

### 去掉预览门控（同日追加 6）

用户要求：生成前不再需要请求预览。已全部移除：
- 所有「预览请求」按钮删除（StepCharacters 头像/多视图/形象照槽位、StepScenes、StepProps、StepVideo）；
- StepVideo「确认生成」不再要求 lastPlan——现场 `buildPlan()` 装配直接提交（与重新生成同路径）；
  lastPlan/previewOpen/previewDoc/PreviewDocModal/handlePreview 全链路清理，Phase 去掉 'preview'；
- StepCharacters/StepScenes/StepProps 的死代码（handlePreview/预览状态/预览弹窗）同步清理；
- 生成按钮禁用条件仅剩生成中/必要输入缺失（如缺头像参考、空提示词）。`tsc -b` 通过。

- 剧本分解统计区：Statistic（默认大字）换成 12px 文字——标签弱化色（type=secondary），
  数值主色（token.colorText）。`tsc -b` 通过。

### 视频生成：全局模型/分辨率 + IR 服务标识（同日追加 7）

- **顶部全局设置卡**：视频模型下拉 + 分辨率下拉（480p/720p/1080p）一次选择，
  `syncAllEpisodes` 同步到本集全部片段（episodes[].model/videoResolution 全一致，刷新经分集数据保留）；
  片段卡内原单片段模型下拉移除；buildPlan 显式用全局 videoModel/globalResolution；
- **IR 服务标识（PC 版同款）**：context_ir 模型生成时 `trackIrTask` 登记任务面板
  「IR提示词优化 · 片段名」条目（status=polling）→ preprocess 返回 cached/skipped 即完成、
  processing 则 3s 轮询 `/minimaxh3-ir/status` 至 irProcessed（IR已优化）/error（失败）/100 次超时；
  失败不阻断视频生成主流程；taskStore 导出 addTask/updateTask；pilot episodeApi 新增
  fetchH3IrStatusApi；TaskPanel 的 episode-ir 条目显示已查询次数。
- `tsc -b` 通过。

### IR 优化标识常显（同日追加 8）

PC 版（EpisodeShotListSection.tsx:64,236-240）口径照搬到 pilot StepVideo：
- 片段卡右上角常显：H3 IR 模型（model 含 'minimax-h3'）时
  `✅ {backend}`（已优化，绿，backend=优化类型，来自 /minimaxh3-ir-detail）或
  `⚠️ 未优化`（琥珀）；
- 进入步骤批量查 /minimaxh3-ir/status 得 irProcessed，已优化的逐个查 detail 拿 backend；
  生成中 IR 优化完成时实时更新 badge；episodeApi 新增 fetchH3IrDetailApi。
- `tsc -b` 通过。

- 步骤条差一位修复：门控「N ≤ maxReached+1」（上一步完成即可打开），前沿步骤图标可回点；
  原先「N ≤ maxReached」导致正所在步骤及回跳后的前进图标永远禁用。`tsc -b` 通过。

### IR 优化可点击触发/重新优化（同日追加 9）

- IR 标识改为按钮：未优化 → `⚠️ 未优化（点击优化）`，已优化 → `✅ backend（重新优化）`；
- 点击后 `buildPlanFor(片段)` 现场装配 IR 入参（与生成路径同口径）→ trackIrTask；
  重新优化走 preprocess `reprocess:true`（跳缓存强制重跑）并先把标识回退为未优化（PC 同口径）；
- irBusy 防重入；完成自动翻转 ✅。`tsc -b` 通过。

### IR 详情查看弹窗（同日追加 10）

- 新增 `pilot/components/IrDetailDialog.tsx`（antd 版，信息架构对齐 creator IrDetailDialog）：
  状态行（状态/类型 modelVariant/后端 backend/时长/比例/添加/更新时间）、原始提示词、
  IR 优化后提示词（只读）、「重新 IR 优化」按钮；
- 交互：已优化标识点击=打开弹窗查看（文案「✅ backend（查看）」）；重新优化移入弹窗
  （受理后标识回退未优化、任务中心跟踪、完成翻转）；未优化标识点击仍直接触发优化。`tsc -b` 通过。

### 任务历史与 PC 版同步（同日追加 11）

根因：pilot 任务面板纯内存（zustand），刷新/重开即空，与 PC 版（UserTaskPanel +
后端 /api/creator/llm-tasks 历史）完全脱节——「IR 任务完成后变空」「历史列表始终空」皆因此。

双向同步实现：
- 新增 `pilot/api/taskHistoryApi.ts`（query/create/update/delete llm-tasks，pilot client 剥层口径）；
- **pilot 任务落库**：taskStore.addTask 异步 createLlmTask（project_type=drama + 当前 projectId；
  episode-ir 写后端类型名 minimaxh3-ir；IR 快速终态补写）；updateTask 在终态
  （completed/failed/cancelled）且已有 backendId 时同步 updateLlmTask（状态/错误/耗时）；
- **历史合并**：TaskPanel 打开时按 project 拉 llm-tasks（limit 100），backendToEntry 映射
  （PC 口径：后端在途行无任务ID→cancelled、带ID→failed「页面刷新，任务中断」；
  minimh3-ir→episode-ir；request_data 并入 metadata），按 backendId 去重合并、时间倒序；
- 删除按钮同步 deleteLlmTask。
- 反向可见性：PC 面板按全局拉历史，pilot 落库行 PC 同样可见——真正双向。
- `tsc -b` 通过。

- 历史合并修复（双层剥层陷阱）：llm-tasks 响应内层即 `{success,data,total}`，pilot client 的
  unwrap 会再剥一层——queryLlmTasksApi 泛型直接用 `LlmTask[]`（res.data 即数组）、
  createLlmTaskApi 返回 `res.data`（LlmTask 行）；已 curl 实测 5178 代理查询返回正常、
  库表 creator_llm_tasks 有 pilot 行（id=1767 IR提示词优化）。`tsc -b` 通过。

### 任务机制统一为 PC 一套（同日追加 12）

用户要求：pc 和 pilot 用一套任务机制、两边同步。实现：
- **`pilot/tasks/taskStore.ts` 重写为 creator `useTaskQueueStore` 的适配层**：store 状态/动作
  全部代理（同一 tasks 数组、同一 llm-tasks 后端表、同一套刷新恢复 recoverAllTasks/
  历史合并 loadBackendTasks/IR 续跑机制）；addTask 注入 pilot 项目 id（creator 靠
  metadata.projectId 推断，pilot 项目不在 creator projectStore）+ 类型映射
  （episode-ir→minimaxh3-ir、compose→episode-video）；
- pilot TaskPanel 删除自管历史合并/IR 续跟（已由 creator store 统一负责），
  渲染 creator TaskEntry（metadata 宽松 Record 本地收窄）；type 判断改 minimaxh3-ir；
- 保留 pilot runTask/runVideoTask/cancelTask 提交轮询实现（经适配层读写）；
- TaskEntry/TaskStatus 直接 re-export creator 类型；
- 开源版 authStore isAuthenticated 恒 true，creator 恢复/合并机制在 pilot 路由同样生效。
- `tsc -b` 通过。

效果：pilot 发起的任务 PC 任务面板实时可见（同一 store），PC 发起的 pilot 也可见；
刷新双方都不丢（后端表 + 恢复机制共用）。

- 适配层崩溃修复：`adapt()` 每次返回新对象导致 useSyncExternalStore getSnapshot 未缓存
  → Maximum update depth 死循环；改为以 creator state 引用为键缓存适配结果（state 仅在 set 时换引用）。
  Drawer `width` 弃用警告改 `styles.wrapper`。`tsc -b` 通过。

- 任务入口收敛：统一后 pilot 抽屉与 PC UserTaskPanel 共用 isUserTaskPanelOpen（浮动按钮一开两个都弹）；
  按用户要求去掉 pilot 头部「任务中心」按钮 + 删除 pilot TaskPanel 抽屉（tasks/TaskPanel.tsx 删除），
  任务唯一入口=creator 右下角浮动任务按钮（同一 store，历史/在途全同步）。`tsc -b` 通过。

- 历史 53 vs 1 排查：pilot 与 PC 已是同一 store/同一面板组件（UserTaskPanel 渲染全量 tasks 无项目过滤）；
  差异仅在历史加载时机（loadBackendTasks 首次加载可能失败/时机问题）。处置：
  creator taskQueueStore 导出 loadBackendTasks/recoverAllTasks；UserTaskPanel 标题旁加
  「刷新历史」按钮（手动重拉后端 llm-tasks 合并）。`tsc -b` 通过。

- 两端历史不一致修正：localhost 与 192.168.3.214 是不同源（localStorage 各自独立），历史合并原先
  只在应用启动跑一次 → 两端列表漂移。UserTaskPanel 改为**每次打开面板都从后端 llm-tasks 重新合并**
  （backendId 去重幂等；保留标题旁「刷新历史」手动入口）。`tsc -b` 通过。

- 幽灵/重复任务条目修复：creator `updateTask` 仅 cancelled 落后端，pilot 的
  completed/failed 全走 updateTask → 后端行停留 running → 下次载入被映射成
  「页面刷新前中断（无任务ID）」幽灵条目，与本地完成条目**重复成对**。
  适配层 updateTask 拦截终态改走 `completeTask(id, result, duration)`/`failTask`；
  runTask/runVideoTask 完成时把产物（头像/视频 URL 等）放入 result（历史带资源）。
  存量幽灵行：任务面板里手动删除（删除按钮已同步删后端行）。`tsc -b` 通过。

- 视频重复提交修复：日志实证同一片段有 2 次 video-with-references POST（多端共享任务 store 后
  双端可同时点提交）。StepVideo.handleGenerate 加**在途去重守卫**——该片段已有
  running/polling 的 episode-video 任务则拒绝并提示。`tsc -b` 通过。
- 顺带核实：job `delayed` + failedReason=__VIDEO_POLLING_PENDING__ 是后端「视频延迟自轮询」
  正常协议（10s 自唤醒，最多 720 次/2h），非故障；ComfyUI 是否收到任务属后端 comfy 消费侧，
  与前端无关（后端零改动）。

- 视频 FAILED 假阴性容错：根因=ComfyUI 执行中空窗（prompt 已出 /queue、未入 /history，
  后端 comfyui-video.adapter.ts:511-525 双无即判 FAILED「已取消或删除」），实测视频随后正常产出。
  后端禁改，前端容错：runVideoTask 阶段2 收到 failed 不立即判死——容错重查 5 次（间隔 10s，
  条目 stage 显示「状态异常，容错重查 N/5」），恢复正常则重置计数；5 次仍失败才终态。
  状态端点已核实为现查厂商实时（queryVideoTaskStatus→videoProcessingService.queryTaskStatus），
  重查有效。`tsc -b` 通过。

- 手机端竖滑左右晃动修复：根因=内容区存在超视口宽子元素引发横向滚动/回弹。
  pilotMobile.css 加溢出防护——根容器/Layout/Content `overflow-x:hidden; max-width:100vw`，
  卡片/图片/视频/pre/textarea/下拉 `max-width:100%`，contenteditable 编辑器
  `word-break:break-word; overflow-wrap:anywhere`。`tsc` 无需（纯 CSS）。

---

## 追加修复 13（push 后本轮）：「陈旧行自愈」误伤 PC 在途任务 + pilot 任务后端不防重

### 问题现象

PC 版任务面板中「进行中/排队中」的任务，在 pilot 的历史任务里显示
`错误：陈旧行自愈（Bull 无在途任务，自动放行）` 且被置为已取消——同一任务两端状态不一致。

### 定位（逐层核实）

1. 文案来源：`backend .../episodes.controller.ts:163`——视频提交防重
   `checkDuplicateVideoTask`：同片段存在 running 的 llm_tasks 行时，交叉核验 Bull 队列
   （active/waiting/delayed 中 name 以 `generate-video` 开头且 episodeId/memberId 匹配的 job）；
   **核验 miss 即判定「陈旧行」，把该行置 cancelled（error_message='陈旧行自愈…'）并放行本次提交**。
   设计意图是清理"前端刷新残留的永久 running 行"（注释 120-122 行）。
2. 查询键：`findRunningTaskBySubId(memberId, episodeId, 'episode-video')`——**以 llm_tasks.sub_id
   匹配片段 id**。
3. 只读核查 dev 库：`SELECT id, task_type, status, sub_id IS NOT NULL ... ORDER BY id DESC LIMIT 8`
   ——**pilot 创建的全部行（1766-1773，含 episode-video/minimaxh3-ir/character-portrait）
   sub_id 全为 NULL**。
4. 根因链：pilot 适配层 `addTask` 只把 episodeId 放进 metadata，而 creator `addTask` 持久化时
   `sub_id = meta.subId`——pilot 没传 subId → 行 sub_id 为 NULL。后果有二：
   - **① pilot 的重复提交后端永不拦截**（按 sub_id 查在途永远查不到 pilot 自己的行；
     前端在途守卫只在同源 store 生效，挡不住手机端另源提交）——即早前「两个一样的任务」的另一半根因；
   - **② pilot 提交同片段时，checkDuplicate 命中的是 PC 的行**（PC 行 sub_id 有值且 running），
     Bull 核验一旦出现瞬态 miss（任务完成瞬间 job 已清理、网关抖动等），就把 **PC 正在进行的行
     误判陈旧自愈**置 cancelled——用户看到两端不一致。

### 修复（仅前端一处）

`app/creator/src/modules/create/drama/pilot/tasks/taskStore.ts` 适配层 `addTask`：
传 **`subId = metadata.episodeId`**（对齐 PC 口径；缺省回退 meta.subId），
metadata 同时保留 projectId。此后 pilot 任务的 llm 行 sub_id 与 PC 同规约：
- 后端防重可正常拦截 pilot 重复提交（429「该片段已有视频生成任务在运行」）；
- 陈旧自愈只可能命中真正无在途 job 的行，不再误伤 PC 在途任务；
- 历史/恢复按 sub_id（片段）关联口径统一。

### 二次核查

- Bull job name 核对：`generate-video` / `generate-video-with-frames` /
  `generate-video-with-references`（ai-job.processor.ts:1004/1194/1289）均以
  `generate-video` 开头——name 匹配条件本身无误，问题只在 sub_id 查询键；
- 存量影响：此前被误自愈的行保持 cancelled，不影响后续提交，用户可面板内删除
  （删除按钮同步删后端行）；修复后新建的行 sub_id 正确；
- `tsc -b` 通过；本轮仅此一处前端改动。

### 待验证

pilot 提交视频任务后查 llm-tasks 行 sub_id 应等于片段 id；同片段重复提交应被后端 429 拦截；
PC 在途任务不再被 pilot 提交误标记。
