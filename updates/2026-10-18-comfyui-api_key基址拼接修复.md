# 已完成记录：ComfyUI 基址携带 `?api_key=` 时请求路径拼接修复

> 状态：**已修复（待重启后端生效）** · 记录日期：2026-10-18

## 一、背景

算家云等托管 ComfyUI 网关要求 API 鉴权，两种方式任选：

- Header：`Authorization: Bearer sk-...`
- Query：`?api_key=sk-...`

用户在 `backend/.env` 中配置：

```
COMFYUI_BASE_URL=http://xn-e.suanjiayun.com:51500?api_key=sk-f83ff2f09ecc4407ba448dcf376d363d
```

此时生成视频仍失败。

## 二、根因

代码全部用 `` `${baseUrl}/<path>` `` 拼 URL。基址带 query 时路径被拼进 query 串：

```
http://xn-e.suanjiayun.com:51500?api_key=xxx/prompt   ← 路径成了 query 的一部分，必然 404/401
```

## 三、修复内容（已落码）

**`backend/src/apps/portal/creator/shared/providers/comfyui/comfyui-api.ts`**
- 新增导出 `joinComfyUrl(baseUrl, path)`：请求路径插在 query 串之前（`…/prompt?api_key=xxx`）；
- `submitPrompt` / `getPromptHistory` / `hasClassNode` / `isPromptInQueue` / `uploadImage` 全部改用该助手；
- `buildViewUrl`（产物下载地址）：把 baseUrl 自带的 `api_key` 与 `filename/subfolder/type` **合并进同一 query 串**（避免双 `?`）。

**`comfyui-video.adapter.ts` / `comfyui-image.adapter.ts`**
- 健康检查 `${getComfyBaseUrl()}/system_stats` 同样改用 `joinComfyUrl`。

**`comfyui-shared.ts`**
- `getComfyBaseUrl()` 注释明确支持「纯基址」与「带 `?api_key=` 基址」两种形态。

## 四、无需改动/兼容性

- `ai-asset-proxy.service.ts` 白名单校验用 `new URL(...).origin` 比较，天然兼容带 query 的配置；
- 纯基址形态（如 `http://127.0.0.1:8188`）行为不变；
- 已实测验证拼接结果（submit/history/upload/view 四种 URL 均正确）；`tsc --noEmit` 无新增错误。

## 五、备注

- 当前只实现了 query 方式（与用户 env 配置一致）；如需改用 `Authorization: Bearer` Header（避免 key 出现在 URL/日志中），可另行补充；
- 未提交 git，重启后端后生效。
