# CLAUDE.md — shotlib 开源版开发铁律

本仓库是商业版(`/Volumes/JsProduct/www/shotlib.com`)的**机械派生物**,由 `oss-sync` 机制生成。以下铁律优先级高于一切常规开发直觉。

## 铁律 1:禁止修改同步白名单内的任何文件

同步白名单(真源在商业版 `oss-sync/manifest.json`)覆盖:

| 区域 | 路径 |
|---|---|
| 后端 | `backend/src/core/`、`backend/src/mock/`、`backend/src/apps/portal/creator/{guards,interceptors,shared,modules/drama,modules/workspace}/`、`backend/src/assets/{prompts,presets}/drama/` |
| 前端 | `app/creator/src/{app,shared}/`、`app/creator/src/modules/create/{drama,generate}/`、`app/creator/src/modules/create/components/CreatePageModals.tsx` |
| 构建配置 | 两端 package.json / tsconfig* / nest-cli.json / vite.config.ts 等(copyFiles 清单内) |
| 接缝文件 | authStore.ts、billing/*、creator-aware-jwt-auth.guard.ts、AppRouter.tsx 等(replace 清单内) |

这些文件每次同步都会被商业版内容**整文件覆盖**(`rsync --delete`,新增文件也会被删)。在其中做的任何修改,下次同步即丢失,且无任何警告。

## 铁律 2:新增功能必须另起新文件,且不得复制商业版已有文件

- 新代码只允许创建在**白名单目录树之外**的新文件里,不允许复制商业版某文件到本仓库再改(复制体既脱离同步升级,又构成"重复")
- **后端允许区**:`backend/src/apps/portal/creator/modules/<新目录>/`(注意:creator 应用**未启用 module-scanner**,新模块需在商业版 `oss-sync/replacements/.../creator-app.module.ts` 接线后随同步生效——该 replacement 是开源版专用接线文件,见 ComfyUIModule 范例);`backend/src/plugins/` 等全新目录
- **前端允许区**:`app/creator/src/modules/<新目录>/` —— 注意:新页面需要路由入口,而 AppRouter 是接缝文件不可改,因此前端新功能应以「挂进现有页面的组件/弹窗」形态交付,或先回商业版加路由
- **根目录**:脚本、文档、配置任意(如 dev.sh、docker-compose.yml、comfyui-nodes/)
- 后端新模块的运行时扩展若需接入白名单内的服务(如模型路由/模型清单),应通过商业版已有的配置驱动接缝(如 `CREATOR_EXTRA_MODEL_CONFIG_DIRS` env、`ModelRouterService.registerAdapter()` 运行时注册),**不得**修改白名单服务文件
- 拿不准某路径是否在白名单内:看商业版 `oss-sync/manifest.json`,或在开源版仓库执行 `git status` —— 凡是同步会碰的路径,预先修改会被 sync.sh 守卫拦截

## 铁律 3:白名单文件的"修正"永远提交到商业版

发现 bug、想改进 drama 功能 → 去商业版改(加 `OSS-REMOVE` 标记或走 CostPolicy/quota 接缝)→ 重新同步。在开源版直接修 = 制造下次同步的冲突源,严格禁止。

## 铁律 4:同步是单向的,唯一方向是 商业版 → 开源版

不存在"把开源版的改动回灌商业版"的路径。开源版专属的允许区文件(白名单外)不受同步影响,可自由维护;白名单内的,只有商业版一个写入方。

## 日常同步

在**本仓库(开源版)**对 AI 工具说「按 oss-sync/SYNC.md 同步」。sync.sh 第 0 步守卫会检查白名单文件是否有本地未提交修改,有则**中止同步并列出清单**(防止覆盖);确认放弃这些修改时才用 `FORCE=1` 强制。
