# CLAUDE.md — shotlib 开源版开发约定

> **2026-10-18 起重大变化:本仓库已与商业版(`/Volumes/JsProduct/www/shotlib.com`)彻底分离,不再进行 oss-sync 同步。**
> 原"同步白名单/铁律"全部失效——所有文件直接在本仓库修改,不存在"下次同步被覆盖"的风险,
> 也不要再去商业版改代码或修改其 `oss-sync/manifest.json`。

## 项目结构

- 后端:`backend/`(NestJS, creator 应用在 `backend/src/apps/portal/creator/`)
- 前端:`app/creator/src/`(React + zustand,工作流代码在 `modules/create/drama/workflow/`)
- ComfyUI 适配器:`backend/src/apps/portal/creator/shared/providers/comfyui/`(开源版专属,
  环境变量 `COMFYUI_BASE_URL` 指向 ComfyUI 服务器)
- **模拟 ComfyUI 测试厂商:`test-vendor/`**——零依赖 mock 服务器,图片/视频实时渲染
  (画面带提交提示词+生成时间+参考附件),批量/停止/占位测试不用真实 GPU。
  用法见 `test-vendor/README.md`

## 开发要点

- **铁律:厂商隔离(2026-10-23 起)**——涉及单独厂商的功能/行为变化,一律在该厂商文件夹
  `backend/src/apps/portal/creator/shared/providers/<vendor>/` 内解决;公共层(controller /
  dto / service / adapter 路由 / 前端 API 层 / 提交请求结构)与单厂商逻辑严格隔离,
  **不得为单厂商特性修改公共层接口**。厂商行为自识别/收敛于厂商层(如 IR 靠提示词
  引导语标记自识别衍生片段),公共层零改动。
- 历史排障文档在 `updates/*.md`(2026-10-18 前的文档提到"商业版为唯一事实源",该语境已失效)
- 修改建议先看 `updates/` 最新文档,避免重复踩坑
- 生成链路:前端 `workflowStore.episode.video.ts` → `episodeApi.ts` → 后端 `episodes.controller.ts`
  → `episodes.service.ts` → `video-processing.service.ts` → `model-sdk.service.ts`
  → `model-router.service.ts` → `providers/comfyui/comfyui-video.adapter.ts`

## 语言规范

- 所有对话和文档都使用中文
- 代码注释使用中文
- 技术文档使用 markdown 格式
