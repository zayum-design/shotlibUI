# seedream 角色图未转存 OSS 致多视图丢失——导入转存白名单补火山 TOS

> 日期：2026-11-21
> 范围：AI 生成附件转存链路（`AiAssetProxyService` 生成转存 + 导入转存白名单）
> 触发：用户报「角色通过 seedream 生成的图片一直是原始地址，压根没转存到 OSS，导致部分多视图丢失」
>   （stable 实例 `http://localhost:5177`，项目 `0ae15917-cd62-4ad6-9215-f64e9928c2b4`）

---

## 一、问题定位

### 1.1 现象

stable 库 `shotlib_local_stable` 项目 `0ae15917` 中，5 张角色图 + 1 张道具图的
`image_asset.data.original_url` 存的是**火山引擎 TOS 原始签名地址**（`ark-acg-cn-beijing.tos-cn-beijing.volces.com`），
而非本站 OSS 地址：

```
asset_key=2c8c4418(家仆多视图)  original_url=https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/...X-Tos-Expires=86400...
asset_key=fee04327(刘爷多视图)  original_url=同上 TOS 原始地址
asset_key=c048abd6(门外人多视图) original_url=同上
asset_key=ce59fb72(丑狐-冬夜斗篷照) / 8a356b3b(门外人-常规照) / 2b8988c6(道具雪花细丝大银) 同样
```

TOS 签名有效期 `X-Tos-Expires=86400`（24 小时），地址签发日为 2026-11-19，
到 11-20 即失效 → 3 个角色的多视图（家仆/刘爷/门外人）+ 2 张形象照 + 1 张道具图全部死链，
前端 hydrate 后图片空白 / 多视图槽位丢失。

### 1.2 根因：两级缺失，短命地址一路漏到了库里

#### 第一级：生成时转存失败（11-19 网络抖动，已修）

`dev` 库 `shotlib_local_dev` 项目 `18fe04ef` 里 9 行 seedream 图（metadata 形状
`{prompt, type:'generation', steps, cfgScale, seed}` = 生成路径产物）同样存 TOS 原始地址，
生成时间 2026-11-19 22:49~23:08。

根因：`ImageProcessingService.process` → `proxyUrlsAsAsset` → `proxyUrl` 下载 TOS 地址时
网络抖动失败，走「**降级保留原地址**」静默把短命地址入库（`proxyUrl` 的 catch 返回 `remoteUrl`）。

该问题已于 2026-11-20 的 `fetchWithRetry`（60s 超时 + 3 次重试）修复，本次实测
（活体探测：用 `VOLCENGINE_API_KEY` 调 seedream 出新图 → 复刻 `proxyUrl` 下载）
返回 `200 image/jpeg 100KB`，下载链路当前正常。

#### 第二级：导入时白名单拒绝转存（本次根治对象）

项目 `0ae15917` 是 11-20 10:02 从 `18fe04ef` **导入**而来（其 image_asset 行 metadata 形状
为 `{characterId, characterName, name, prompt, kind}` = 前端 `useWorkflowImport.ts` 导入路径）。

导入转存走 `AiAssetProxyService.transferAssets`，其 SSRF 安全白名单
`getPlatformAssetOrigins()` + `isOfficialBucketHost()` + `isAllowedForeignAssetUrl()`：

- 本站 baseUrl / OSS 官方域名 / 自定义域名 / 广场 bucket / `OSS_TRANSFER_SOURCE_ORIGINS`
  —— 只认 `origin + /uploads/` 前缀；
- `*.oss-*.aliyuncs.com` / `*.s3*.amazonaws.com` —— 官方云 bucket 域名，路径仍限 `/uploads/`；
- ComfyUI 服务器（`COMFYUI_BASE_URL` 同 origin）—— 完整路径放行。

**火山 TOS 域名（`*.tos-*.volces.com`）不在上述任何一类** ⇒ 被判「非本平台资产地址，已跳过」，
返回 `{ error: '非本平台资产地址，已跳过' }`。

前端 `useWorkflowImport.ts` 的兜底（`createImageAssets`，见 `ensureCharacterImageAssets`）
把转存失败的条目**按原始 URL 建 image_asset 行**（`original_url: p.url`），于是短命地址
被写进 stable 库，道具 `imageUrls[]` 与 4 段分镜提示词里的 `<ref url="https:/ark-acg-...">`
引用同样残留原始地址。

**一句话根因**：火山 TOS 是「厂商自托管对象存储」的短命签名地址，既不在生成路径
（已修，能转存）之外，也不在导入转存的 SSRF 白名单里，导致导入时无法把它复制成本站地址。

---

## 二、方案

### 2.1 导入转存白名单补「厂商自托管对象存储」

`backend/src/apps/portal/creator/shared/upload/ai-asset-proxy.service.ts` 新增：

```ts
/** 厂商自托管对象存储地址（火山引擎 TOS 等）：DNS 由云厂商控制，无 SSRF 风险；
 *  对象 key 是厂商私有路径（非 /uploads/），URL 带 HMAC 签名（覆盖完整 key），只能读公开可读对象。 */
private isVendorObjectStoreUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    // 仅匹配「bucket.tos-<region>.volces.com」；后缀伪装(…volces.com.evil.com)不匹配
    return /^[a-z0-9][a-z0-9-]*\.tos-[a-z0-9-]+\.volces\.com$/.test(host);
  } catch {
    return false;
  }
}
```

并在 `transferAssets` 的放行判定里并入第三类：

```ts
const isPlatform = this.isPlatformAssetUrl(url, allowedOrigins);
const isAllowedForeign = !!comfyBaseUrl && this.isAllowedForeignAssetUrl(url, comfyBaseUrl);
const isVendorObjectStore = this.isVendorObjectStoreUrl(url);
if (!isPlatform && !isAllowedForeign && !isVendorObjectStore) { /* 跳过 */ }
```

TOS 命中后走 `else` 分支（与 ComfyUI 相同）直接 `fetch` 下载，再 `uploadBufferToStorage`
上传到当前用户项目路径，`createFromUrl` 建行——**把短命地址复制成本站 OSS 地址**。

### 2.2 接口描述同步

`upload.controller.ts` 的 `POST upload/transfer-assets` 描述补充「厂商自托管对象存储
（如火山 TOS）的 HMAC 签名地址」也在白名单内，避免接口文档与实际口径漂移。

### 2.3 安全口径

- TOS 域名 DNS 由火山控制，不会解析到内网地址 → 与既有 `*.oss-*.aliyuncs.com` 同级别的「无 SSRF 风险」；
- 对象地址带 `TOS4-HMAC-SHA256` 签名且 `X-Tos-SignedHeaders=host`，签名覆盖完整对象 key
  ⇒ 只能读「公开可读 + 签名有效」的对象，无法借导入任取内网/私有资源；
- 正则要求「合法 bucket 名前缀 + `.tos-<region>.volces.com` 结尾」，后缀伪装域名
  （`x.tos-cn-beijing.volces.com.evil.com`）与裸 TOS 域名（`tos-cn-beijing.volces.com`）均不匹配。

---

## 三、二次核查（开发铁律）

### 3.1 影响面

| 项 | 结论 |
|---|---|
| 公共层接口 | 未新增/修改任何 DTO 字段、controller/service 公共签名、前端 API 请求结构；仅扩展 `transferAssets` **内部**白名单判定与接口描述文案 |
| 厂商隔离 | 改动落在公共的「SSRF 安全白名单」——该白名单本就枚举 aliyun/S3/ComfyUI 等厂商地址，属共享安全策略而非单厂商行为，新增火山 TOS 与既有 aliyun/S3 同构 |
| 生成路径 | 未改动；`proxyUrl` 本就对任意 http(s) 地址下载转存（仅跳过本站 baseUrl） |
| 其它调用方 | `transferAssets` 仅被 `POST upload/transfer-assets`（前端 `projectSyncApi.transferAssets`）调用，判定收紧为「放行多了一类」，原拒绝行为不变 |
| 视频/音频 | 不涉及 |

### 3.2 边界

| 情况 | 处理 |
|---|---|
| 火山 TOS 地址导入 | 放行 → 下载 → 转存成本站 OSS ✅ 本次修复 |
| 后缀伪装 `…volces.com.evil.com` | 拒绝 ✅（正则不匹配） |
| 裸 TOS 域名（无 bucket） | 拒绝 ✅ |
| 其它外站（evil/cdn） | 拒绝 ✅（行为不变） |
| 转存仍失败（网络） | 前端仍走建行兜底保留原地址，但导入完成提示里已含「转存失败清单」 |

### 3.3 验证

- 新增回归测试 `ai-asset-proxy.service.spec.ts`（5 项）：放行 TOS 签名地址 / 拒绝后缀伪装 /
  拒绝裸 TOS 域名 / 拒绝外站 / `transferAssets` 对 TOS 地址真实下载并转存建行。
- 后端 `npx jest` → **66 suites / 959 tests 全通过**（零回归）。
- 后端 `npx tsc --noEmit` → 本次改动文件 0 错误（存量 20 个错误全在无关 spec：comfyui/openh3/ai-job）。
- 活体探测：seedream 出新图 → 复刻 `proxyUrl` 下载返回 `200 image/jpeg 100KB`，生成路径转存正常。

---

## 四、遗留

- **存量死链无法自动找回**：已过期的 6 张图（家仆/刘爷/门外人 多视图、丑狐/门外人 形象照、
  雪花细丝大银道具图）TOS 签名已失效，无法回源重传，需用户在界面**重新生成**这几张图。
- **生成路径「降级保留原地址」仍是设计取舍**（转存失败不阻断生成）。本次未改；
  若未来要彻底杜绝「转存失败即死链」，可改为「转存失败 ⇒ 标记资产行 `status=transfer_pending`，
  由后台定时补传」，属独立改动。
- 白名单目前仅覆盖火山 TOS；若后续接入其它「厂商自托管对象存储」厂商（返回短命签名地址的），
  需按同一模式把其域名补进 `isVendorObjectStoreUrl`（或抽成可配置项）。
