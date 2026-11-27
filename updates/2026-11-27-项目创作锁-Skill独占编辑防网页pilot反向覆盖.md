# 项目创作锁:Skill 独占编辑,阻断网页/pilot 反向覆盖(2026-11-27)

## 需求与问题(用户提出)

> skill 创作时,将 PC web 和 pilot 端锁定编辑保存为只读,防止两端反向保存覆盖 skill 的创作内容。

Skill(pilot-auto-run)经链接授权拿到会员票据后直接调后端 API 写库,而用户可能同时在 PC web / pilot
打开同一项目。两端内存里持有的是**旧快照**,一点保存就把 Skill 刚写入的内容整列覆盖回去。

### 现有机制为什么挡不住(核查结论)

| 路径 | 现状 | 为何挡不住 |
|---|---|---|
| `PUT /projects/:id/data` | `SaveProjectDataDto` 无 `expectedVersion`;`project.service.ts:674-685` 的「乐观锁」用服务端自己读到的 `record.version` 当 update 条件 | 条件恒命中,旧快照无条件覆盖 |
| `PUT /drama/episodes/:id/data` | 控制器内联 `{ data, expectedVersion? }`,`drama-episode.service.ts:760-769` 有版本校验 | `expectedVersion` **可选**,前端不传即跳过校验 |
| 按「端」区分 | agent 授权签发的票据与网页登录票据同口径(`auth.service.ts` 旧 `issueMemberToken`) | 后端无法判断请求来自 Skill 还是网页,前端置灰只是 UI 层,挡不住直接调 API |

⇒ 结论:不能只在前端把两端置只读,必须有后端强约束;也不能按「端」区分,得按**票据来源**区分。

## 核心方案

**项目级创作锁 + agent 票据来源标记**:

1. 给 agent 链接授权签发的票据加 `via=agent` 声明(`auth.service.ts:272` 新增 `issueAgentMemberToken`,
   `:231` `validateToken` 暴露 `via`,`member-jwt.guard.ts:57` 写入 `request.user.via`),网页登录票据没有。
   Skill 调用方式完全不变(照旧用链接授权拿到的 `$TOKEN`),无需额外传自定义 header。
2. 新表 `creator_project_edit_locks`(project_id 主键 + member_id + expires_at),由 `DB_SYNCHRONIZE=true` 自动建表。
3. `ProjectEditLockService` 提供 acquire / renew / release / getStatus / assertWritable:
   - 放行:**无锁**,或「持锁会员本人 + agent 票据」;
   - 拒绝:其余(含**持锁会员本人的网页票据**——这正是两端只读的核心用例)→ HTTP **423 + `PROJECT_EDIT_LOCKED`**;
   - TTL 默认 24h(`SKILL_EDIT_LOCK_TTL_HOURS` 可覆盖),agent 每次写入自动续期,进程崩溃也不会永久锁死。
4. `ProjectEditLockGuard` 挂在所有会覆盖项目内容的写接口所在 Controller 上,后端强约束;
   前端只做「只读横幅 + 保存按钮禁用」的体验层。

## 逐文件改动

### 后端(认证来源标记)
| 文件 | 改动 |
|---|---|
| `modules/auth/application/services/auth.service.ts` | `MemberSession` 加 `via?: 'agent'`;`:231` validateToken 透传 `payload.via`;`:272` 新增 `issueAgentMemberToken()`(同密钥/有效期/账号校验,仅多 `via=agent` 声明) |
| `modules/auth/guards/member-jwt.guard.ts` | `:57` `request.user` 写入 `via` |
| `modules/auth/application/services/agent-auth.service.ts` | `:221` 改调 `issueAgentMemberToken` |
| `modules/auth/application/services/agent-auth.service.spec.ts` | mock 名同步改为 `issueAgentMemberToken` |

### 后端(创作锁)
| 文件 | 职责 |
|---|---|
| `modules/workspace/project-sync/entities/creator-project-edit-lock.entity.ts`(新) | 表 `creator_project_edit_locks`,project_id 主键 + member_id + expires_at + 时间戳 |
| `modules/workspace/project-sync/services/project-edit-lock.service.ts`(新) | 锁的读写与准入判定;`PROJECT_EDIT_LOCKED_CODE`;423 文案带到期时间;过期锁顺带清理 |
| `modules/workspace/project-sync/services/project-edit-lock.service.spec.ts`(新) | 8 个单测 |
| `modules/workspace/project-sync/controllers/project-edit-lock.controller.ts`(新) | GET `projects/:id/edit-lock` + POST `.../acquire` `.../renew` `.../release`;acquire/renew/release **仅 agent 票据**(网页票据 403),全部先 `assertProjectOwned` 校验归属 |
| `modules/workspace/project-sync/guards/project-edit-lock.guard.ts`(新) | 仅拦截 POST/PUT/PATCH/DELETE;projectId 解析优先级:快照恢复反查 → `/projects/:id` → 分集 id 反查(drama/旧版) → `body.project_id`;无登录态直通 |
| `modules/workspace/project-sync/guards/project-edit-lock.guard.spec.ts`(新) | 7 个单测(路径解析/GET 放行/无登录态直通) |
| `modules/workspace/project-sync/services/project.service.ts` | 新增 public `assertProjectOwned()`,复用私有 `verifyProjectOwnership` 口径 |
| `modules/workspace/project-sync/project-sync.module.ts` | forFeature 注册新实体;providers 加 service+guard;controllers 加 lock controller;exports 加 service |

### 后端(Guard 挂载点,零接口/DTO 契约改动)
`controllers/` 下 6 个文件各加一行 `@UseGuards(ProjectEditLockGuard)`(含 import):
`project.controller.ts`、`project-assets.controller.ts`、`image-asset.controller.ts`、
`drama-episode.controller.ts`、`episode.controller.ts`、`snapshot.controller.ts`。
GET 与其他模块(生成类)接口不受影响。

### 前端
| 文件 | 改动 |
|---|---|
| `app/creator/src/shared/config/api.ts` | `:349` 收 423 派发 `shotlib:project-edit-locked` 全局事件 |
| `app/creator/src/shared/api/projectEditLockApi.ts`(新) | GET 锁状态 |
| `app/creator/src/shared/stores/projectEditLockStore.ts`(新) | 状态 + `load(projectId)` + 监听 423 事件 + TTL 到期自动解锁 |
| `app/creator/src/shared/components/ui/ProjectReadOnlyBanner.tsx`(新) | 只读提示横幅 |
| `app/creator/src/modules/create/drama/workflow/components/WorkflowPageHeader.tsx` | 按 projectId 加载锁状态;横幅;保存按钮 `disabled` 且 title 改「Skill 创作中,项目只读」 |
| `app/creator/src/modules/create/drama/pilot/home/PilotHeader.tsx` | 同上(项目切换时 clear/load) |

### Skill 手册
| 文件 | 改动 |
|---|---|
| `docs/skills/pilot-auto-run/SKILL.md` | 铁律新增 #13:开跑前 acquire、收尾 release、全程用链接授权票据 |
| `docs/skills/pilot-auto-run/references/auth-and-env.md` | 新增 §0.6:423 原因、四种 curl 命令、403 边界、423 前端表现、续作模式同样加锁 |

## 接口一览

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/creator/projects/:id/edit-lock` | 登录 + 项目属主 | 返回 `{ locked, expiresAt }`,不暴露持锁人 |
| POST | `/api/creator/projects/:id/edit-lock/acquire` | **仅 agent 票据** + 属主 | 加锁;他人持锁未到期 → 423 |
| POST | `/api/creator/projects/:id/edit-lock/renew` | 仅 agent 票据 + 属主 | 续期 |
| POST | `/api/creator/projects/:id/edit-lock/release` | 仅 agent 票据 + 属主 | 解锁 |

写接口被锁时的响应:
```json
{ "code": "PROJECT_EDIT_LOCKED", "message": "项目正在由 Skill 创作中(锁定至 ...),暂时只读;请等待 Skill 完成后再编辑", "data": null }
```

## 二次核查结果(逐项)

1. **非目标路径零改动**:未改任何 DTO 契约(尤其 `SaveProjectDataDto` 没加字段,避免 `forbidNonWhitelisted` 400);GET 与生成类接口不受 guard 影响。
2. **鉴权时序**:全局 guard 顺序 Throttler → MemberJwt → Roles,controller 级锁 guard 在其后执行,`request.user.via` 已就绪;`@Public` 无 user 时 guard 直通。
3. **来源区分可靠性**:agent 票据带 `via`,网页票据不带;持锁会员用网页票据仍被拒(单测覆盖),杜绝「同一账号自己把锁绕过」。
4. **越权边界**:他人 agent 票据也不能写被锁项目(单测覆盖);acquire/renew/release 都用 `assertProjectOwned` 校验归属。
5. **死锁防护**:TTL 到期即自动失效并清理;agent 每次写入自动续期,长跑任务不会因为 TTL 到期突然失去写权限。
6. **projectId 解析**:覆盖项目维度、drama 分集、旧版分集、快照恢复、body.project_id 五类路径(7 个 guard 单测逐条断言);解析不到则不拦,零误伤。
7. **异常透传**:423 经既有 `HttpExceptionFilter` 原样透传(`code/message/data` 结构不变),前端 `api.ts` 既有错误处理链直接识别。
8. **TypeORM 兼容**:`upsert` 需 0.3+,当前 `typeorm@^0.3.28` 满足。
9. **类型检查**:后端 `tsc -p tsconfig.build.json --noEmit` 通过;前端 `tsc -b` 通过。
10. **ESLint**:仓库缺 `eslint.config.js`(ESLint 9 不再读 `.eslintrc`),本次无法执行 lint,已如实记录。

## 真实验证

```
npx jest .../workspace/project-sync --runInBand  → 4 suites, 35 passed
npx jest .../modules/auth --runInBand            → 2 suites, 20 passed
后端 tsc -p tsconfig.build.json --noEmit          → 通过
前端 tsc -b                                      → 通过
```

锁服务 8 项覆盖:无锁放行 / 他人持锁网页 423 / 他人 agent 423 / 本人 agent 放行并续期 /
**本人网页 423** / 过期锁清理 / acquire 撞锁 423 / acquire 无锁写行。
Guard 7 项覆盖:GET 放行、项目维度取 id、drama 分集反查、旧版分集反查、快照恢复反查、
body.project_id 兜底、无登录态直通。

## 上线步骤与边界

1. **后端 rebuild + 重启**(新实体、新 controller/guard、新 auth 声明都要进 dist);前端 rebuild。
2. 新表靠生产 `.env` 的 `DB_SYNCHRONIZE=true` 自动创建,无需手工迁移。
3. **Skill 必须重新走一次链接授权**——旧票据没有 `via=agent` 声明,会被自己加的锁挡住(423);
   手册 §0.6 已写明。
4. Skill 开跑 acquire,无论成功/失败都要在 finally release;异常退出由 TTL 兜底。
5. 网页/pilot 被锁期间:页头显示只读横幅、保存按钮禁用;若仍通过脚本直接调 API,后端 423 兜底。
6. Skill release 后,已打开的页面需在 TTL 到期或刷新后恢复编辑(前端状态没有轮询解锁,
   但后端立即放行——这是有意的保守设计,避免页面在 Skill 仍在写时自行放开)。
7. 锁时长可用 `SKILL_EDIT_LOCK_TTL_HOURS` 调整(默认 24h),改后需重启后端。
