# 2026-11-26 后端 modules 整理——workspace 模块对齐 DDD 分层

> 范围:`backend/src/apps/portal/creator/modules/`。**零逻辑改动**,只移动文件 + 更新 import 路径。
> 与同日前端整理(`updates/2026-11-26-modules目录整理-归位错位文件统一creative层级.md`)配套。
> 整理尺度经用户确认:workspace 对齐四模块分层;project-sync 只做内部归位不拆顶层;entities 不动。

---

## 一、背景与诊断

`auth` / `creative` / `drama` / `mobile` 四模块结构统一规范:
`application/{dto,services}` + `entities` + `interfaces/controllers` + `<module>.module.ts` 根文件。
唯独 **workspace** 不守分层,4 个乱点:

| # | 问题 | 现状 |
|---|------|------|
| 1 | 模块根散落 4 个类文件 | `workspace.controller.ts`、`workspace.service.ts`、`cloud-storage.service.ts`、`cloud-url-replacer.service.ts` |
| 2 | 服务层命名不一致 | 自己用 `services/`,其他模块用 `application/services/` |
| 3 | services 套 services | `services/asset-processors/` 两层嵌套 |
| 4 | project-sync 同类文件两处放 | 根上散着 `project-sync.controller/service/cache.service.ts`,与 `controllers/`、`services/` 目录并存 |

移动前依赖面核查:

- `cloud-storage.service` 外部引用 ×7(`shared/upload` ×5 含 2 个 spec、`shared/processing/music` ×1、`shared/video-compose` ×1),`@/` 别名与相对路径两种写法;
- `workspace.service` 外部引用 ×1(`shared/interfaces/controllers/ai-generation-base.controller.ts`);
- `workspace.module` ×4、`project-sync.module` ×1、`project-sync/entities/*` ×20 外部引用——**根文件/entities 不动,这些引用零改动**;
- `project-sync.controller/service/cache` 模块外**零引用**(仅 module.ts 与 spec 引用)。

## 二、目标结构(已落地)

```
workspace/
├── workspace.module.ts            (留根,Nest 惯例)
├── index.ts                       (留根,4 处导出路径已更新)
├── application/
│   └── services/
│       ├── workspace.service.ts / cloud-storage.service.ts / cloud-url-replacer.service.ts   ← 根迁入
│       ├── asset-io.service.ts / asset-processor.service.ts /
│       │   export-task.registry.ts / workflow-export.service.ts                              ← services/ 迁入
│       └── asset-processors/                     ← 整目录迁入(含 2 个 spec,./ 引用不变)
├── interfaces/
│   └── controllers/
│       └── workspace.controller.ts               ← 根迁入
└── project-sync/
    ├── project-sync.module.ts     (留根)
    ├── controllers/
    │   └── project-sync.controller.ts            ← 根迁入(9 个子 controller 原地不动)
    ├── dto/  entities/                           ← 完全不动(entities 被外部 20 处引用)
    └── services/
        ├── project-sync.service.ts / project-sync.cache.service.ts   ← 根迁入
        ├── project-sync.service.spec.ts          ← 从根迁入(与被测文件同目录)
        └── (9 个领域 service 原地不动)
```

不拆 project-sync 顶层模块的理由:它是 workspace 功能子域,嵌套合理;拆顶层要动
`creator-app.module.ts` 注册 + 大量 entity 引用路径,风险大收益小。

## 三、逐文件改动

### 3.1 文件移动(13 个,全部 git mv)

workspace 根 4 个 + workspace/services/ 4 个 + services/asset-processors/ 整目录(4 文件含 2 spec)
+ project-sync 根 4 个(controller / service / cache / spec)。

### 3.2 import 更新

**workspace 模块内(~20 处)**:

| 文件 | 改动 |
|------|------|
| `workspace.module.ts` | 10 处:4 个根文件 → `./application/services/`、`./interfaces/controllers/`;6 个 `./services/...` → `./application/services/...` |
| `index.ts` | 3 处 export 同步 |
| `application/services/workspace.service.ts` | `./services/asset-processor.service`、`./services/workflow-export.service` → 同目录化 `./`;`./cloud-storage.service` 不变(同迁) |
| `interfaces/controllers/workspace.controller.ts` | 4 处 `./` → `../../application/services/` |
| `application/services/asset-processors/drama-asset-processor.service.ts` | `../../project-sync/entities/...` → `../../../project-sync/...`(加深一层) |
| asset-processors 内 `../asset-io.service` | 不变(与上级 services/ 的相对关系未变) |
| `application/services` 其余文件 | 相互引用全部同目录化,零改动 |

**project-sync 内(~25 处)**:

| 文件 | 改动 |
|------|------|
| `project-sync.module.ts` | 3 处根散文件 → `./services/`、`./controllers/` |
| `services/project-sync.service.ts` | `./services/x.service` ×6 同目录化;`./dto/` ×4 → `../dto/`;`./entities/` ×1 → `../entities/`;**`import('./entities/...')` 类型内联引用 ×1**(214 行,sed 按 `from './entities/` 匹配漏掉,由 tsc 抓出后改 `../entities/`) |
| `services/project-sync.service.spec.ts` | 迁入 services/ 后:`./services/x.service` ×8 同目录化;`./entities/` ×17 → `../entities/`;`./project-sync.service`、`./project-sync.cache.service` 与被测文件恰好同目录,零改动 |
| `controllers/` 7 个子 controller | `../project-sync.service` → `../services/project-sync.service`(7 处);`../dto/` 引用不变 ✓ |
| `services/` 4 个领域 service | `../project-sync.cache.service` → `./project-sync.cache.service`(4 处);`../entities/`、`../dto/` 不变 ✓ |

**外部(8 处)**:`cloud-storage.service` ×7 + `workspace.service` ×1,
`@/modules/workspace/<file>` 与 `../../modules/workspace/<file>` 两种写法均加 `application/services/` 层:
`shared/upload/{upload.service, ai-asset-proxy.service, ai-asset-proxy.service.spec, orphan-asset-cleanup.service, orphan-asset-cleanup.service.spec}`、
`shared/processing/music/music-processing.service.ts`、`shared/video-compose/video-compose.service.ts`、
`shared/interfaces/controllers/ai-generation-base.controller.ts`。

## 四、二次核查

1. **逐风险点评估**:
   - 纯移动 + import 替换,无逻辑改动;Nest 依赖注入按 class 引用注册,文件位置不影响运行时行为;
   - controller 路由前缀、module 注册表均未动;
   - `@/` 别名指向 `src/apps/portal/creator/*`,别名叫法不因目录内层移动变化(只有显式写到文件名的路径需要改);
   - spec 与被测文件同目录整体迁移,`./` 引用层数不变。
2. **影响面 grep**:全 src 扫描旧路径
   (`workspace/cloud-storage.service'`、`workspace/workspace.service'`、`workspace/cloud-url-replacer`、
   `workspace/workspace.controller'`、`workspace/services/`、`project-sync/project-sync.service|controller|cache`)——**零残留**。
3. **独立验证**:
   - `npx tsc --noEmit -p tsconfig.build.json` 最终**退出码 0**(构建口径,排除 spec);
     过程中 tsc 抓出 12+1 处首轮遗漏(controllers/ 子 controller 引用、services/ 领域 service 对 cache 的引用、
     `import('./entities/...')` 类型内联写法),全部修复后归零——印证「头部 grep 不足以覆盖文件中部引用,
     必须以编译器兜底」;
   - `npx jest`(受影响 6 个 suite:project-sync.service / drama-episode.service / drama-asset-processor /
     drama-merged-video / ai-asset-proxy / orphan-asset-cleanup)——**6 passed, 76 tests passed**,
     日志中 ERROR/WARN 为用例故意模拟的失败场景输出。
4. **git 重命名识别**:13 个移动全部 R,历史保留;工作区既有未提交修改零影响。

## 五、验证结果与遗留

- tsc 构建口径零错误、受影响 76 个单测全绿;
- **未重启后端**(按约定由用户重启;注意 memory「dev/build 共用 backend/dist」——重启前若 build 环境在跑,
  先 `dev.sh stop`/对应环境 stop 再起,避免 dist 互相污染);
- 前端本次零改动;后端整理不影响任何 HTTP 契约与数据库结构。
