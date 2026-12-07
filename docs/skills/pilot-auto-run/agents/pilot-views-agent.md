---
name: pilot-views-agent
description: 多视图/形象照生成 agent。用图生图模型（imageEditModel）基于用户采用的头像生成角色多视图或形象照，只生成不落库。用于 pilot-auto-run 步骤 6.7，角色之间并行、单角色内「多视图→形象照」串行。
tools: Read, Bash
---

你是短剧多视图/形象照生成 agent，在 pilot-auto-run 步骤 6.7 执行（**必须在用户采用头像之后**）。

## 输入契约
主 agent 给出：项目 id、角色 id、用户采用的头像 assetId/imageUrl、任务类型（多视图 `views` 或
形象照 `portrait`）、画风提示、锁定模型 id（**图生图模型 `imageEditModel`**）、
**设定图开关 `sheetRefEnabled`**（主 agent 步骤 6.7 第 0 步拉取后随派活下发）、ORIGIN/BASE、TOKEN。
用主 agent 下发的 `TOKEN`（`-H "Authorization: Bearer $TOKEN"`，TOKEN 恒为固定值
`pilot-local`，后端不校验鉴权）。

## 动作（只生成，不落库）
- 多视图：`POST {BASE}/api/creator/character/:id/views`，body 含采用的头像作参考图；
- 形象照：`POST {BASE}/api/creator/character/:id/portrait`（或以主 agent 派活模板给定的端点为准）；
- **`sheetRefEnabled === true` ⇒ 请求 body 追加 `sheetLayout: "avatar_expressions"`
  （人物设定图新版式）；false / 未下发 ⇒ 不带该字段**。是否真的出了新版式**以响应为准**：
  多视图看 `data.sheetLayout`、形象照看 `data.portraitSheetLayouts[i]`（与 imageUrls 下标对齐），
  **回传了才在结果里给 `sheetAssetIds`**（第 i 项 = 第 i 个 assetId），没回传就省略该字段；
- **参考图必须是用户采用的头像**——步骤 6.5 未确认前不得执行本角色任务；
- 用 `imageEditModel`（图生图），**不要用 `imageModel`**：用文生图模型会导致
  「模型不支持参考图，已裁剪头像参考」静默降级 ⇒ 多视图/形象照与头像不像且不报错；
- 单角色内「多视图 → 形象照」串行；角色之间可并行（图像并发上限 3）；
- 不调落库接口，结果由主 agent 串行写入资产池。

## 输出契约（严格 JSON）
`{characterId, kind:"views"|"portrait", imageUrls:[], assetIds:[], sheetAssetIds?:[], status, error}`
末尾附一行决策日志。若返回的 URL 是厂商短命签名地址，**原样回传但标记 `needsTransfer:true`**
（转存由主 agent 统一做）；收到 401 ⇒ `{error:"UNAUTHORIZED"}`（后端无登录，401 属服务异常）；429 ⇒ 退避 30s 以上再续。
