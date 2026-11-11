# OSS 自定义域名支持 — 新增 OSS_CUSTOM_DOMAIN 配置与全链路地址统一

> 需求:在 env 中增加「阿里云 OSS 自定义域名」配置;设定后,所有 OSS 对外访问地址改为自定义域名。
>
> 来源:复刻商业版 2026-11-05 的同名功能
> (`/Volumes/JsProduct/www/shotlib.com/updates/2026-11-05-OSS自定义域名支持-新增OSS_CUSTOM_DOMAIN配置与全链路地址统一.md`),
> 但开源版**没有 square / mv2 模块**,故只复刻其中①②两类(见下)。

## 一、需求

| 变量 | 位置 | 作用 | 留空时 |
|---|---|---|---|
| `OSS_CUSTOM_DOMAIN` | 后端 `backend/.env*` | 主 OSS bucket 的对外访问域名 | 走默认域名 |
| `OSS_SQUARE_CUSTOM_DOMAIN` | 后端 `backend/.env*` | 广场 bucket 专用域名 | 广场与主 bucket **相同**则复用主域名;不同则走各自默认域名 |
| `VITE_OSS_CUSTOM_DOMAIN` | 前端 `app/creator/.env*` | 供前端识别「已在云端」的素材 | 不参与判断,沿用 `aliyuncs.com` 匹配 |

**判定优先级(后端)**:`OSS_CUSTOM_DOMAIN` > `OSS_ENDPOINT` > `https://{bucket}.{region}.aliyuncs.com`(默认兜底)。
**格式**:可写 `cdn.example.com` 或 `https://cdn.example.com/`(后端自动 trim / 补协议 / 去末尾斜杠)。

## 二、定位:OSS 相关逻辑分三类,换域名后两类会失效

商业版排查结论(开源版同样成立),**只改「生成 URL」等于「改了域名但功能坏了」**:

| 类别 | 位置 | 换域名后的影响 |
|---|---|---|
| ① 生成 OSS 地址 | `CloudStorageService.getPublicUrl()` | 正是要改的 |
| ② 判断「资源已在云端」 | 后端 `drama-asset-processor.isCloudUrl()`、前端 `workflowStore.sync.persist.isUnsyncedImageUrl()` | **静默失效**——自定义域名 URL 不含 `aliyuncs.com`,会被误判为「未同步」 |
| ③ SSRF 域名白名单 | 商业版 `mv2.controller.proxyAudio()` | **直接 403** |

② 的后果不是报错而是**静默劣化**:

- 后端 `isCloudUrl` 误判 → 每次保存把所有素材重新下载再上传一遍;
- 前端 `isUnsyncedImageUrl` 误判 → `workflowStore.sync.save.ts:475` 的 `hasUnsyncedImages(state)` 恒为真
  → 每次防抖保存都触发一次全量 `syncWorkflowToCloudApi` 重传(拖慢保存、产生无谓流量)。

③ 在开源版**不适用**(`mv2` 模块不存在)。

### 核心原则(与商业版一致)

1. **不配置 = 零回归**:三个变量全部留空时,输出与改动前**逐字节一致**
   (`https://{bucket}.{region}.aliyuncs.com`)。清空 env 即完全回滚,不需要数据迁移。
2. **只影响「读」**:ali-oss SDK 的 endpoint 仍走 `OSS_ENDPOINT` 官方 endpoint,签名基于官方域名,
   不会出现 `SignatureDoesNotMatch`;自定义域名只用于对外访问 URL(浏览器/CDN 读)。
3. **单一配置源 + 单一 URL 出口**:新增 `shared/storage/cloud-url.ts` 作为云存储 URL 的唯一构建/判定入口,
   消除原先 `getPublicUrl` 与 processor 的 `isCloudUrl` 各写一份的重复。
4. **域名匹配用 hostname 精确比对**,不用字符串前缀——`https://cdn.x.com.evil.com/a.png` 不得被
   误判为本站资源。

## 三、开源版与商业版的差异

| 商业版有 | 开源版 | 处理 |
|---|---|---|
| `square` 模块(`square.controller.buildPublicUrl`) | ❌ 无(仅 `configuration.ts` 里有无人消费的 `ossSquare` 配置块) | 无需改;`ossSquare.customDomain` 按商业版同构补上,为将来移植留口 |
| `mv2` 模块(`mv2-asset-processor` / `proxyAudio` 白名单) | ❌ 无 | ②的对应载体只有 `drama-asset-processor`;③不适用 |
| `app/creator/.env.development` / `.env.production` / `.env.example` | ❌ 完全没有 `.env` 文件 | 新建 `app/creator/.env.example`(`.gitignore` 有 `!.env.example`,可入库);实际值落到 gitignore 的 `app/creator/.env.production` |
| `app/creator/src/vite-env.d.ts` | ❌ 无(`tsconfig.app.json` 用 `types:["vite/client","node"]`) | 新建,只增补 `VITE_OSS_CUSTOM_DOMAIN` 声明 |
| 根 `.env.example`(dev.sh/build.sh 拷成 `backend/.env.development` / `.env`) | ✅ 有 | 在此处补 `OSS_CUSTOM_DOMAIN` / `OSS_SQUARE_CUSTOM_DOMAIN` |
| `backend/openapi.json` + openapi 脚本 | ❌ 无 | 本次不改任何 DTO/端点 → 无契约文件需更新 |

## 四、逐文件改动

### 新增(后端 2 文件)

**`backend/src/apps/portal/creator/shared/storage/cloud-url.ts`** — 云存储 URL 的单一出口
(纯 TS、零 import,不依赖 Nest,不依赖任何路径别名):

| 导出 | 作用 |
|---|---|
| `normalizeCloudBaseUrl(raw)` | trim → 去末尾 `/` → 无 `://` 时补 `https://`;空串返回 `''` |
| `buildOssPublicUrl(config, objectKey)` | 优先级 customDomain > endpoint > 默认 bucket 域名。`objectKey` **原样拼接** |
| `isCustomDomainUrl(url, customDomain)` | hostname 精确比对;自定义域名若带路径前缀,额外要求路径命中该前缀 |
| `isCloudAssetUrl(url, { ossCustomDomain })` | 合并 processor 里逐行相同的判断,并新增自定义域名匹配 |

> **刻意保持同构**:`getPublicUrl` 在 `prefix=''` 时会产出 `//key` 双斜杠(既有行为)。
> `buildOssPublicUrl` **不剥离前导斜杠**,以保证「未配置自定义域名时输出逐字节不变」。

**`backend/src/apps/portal/creator/shared/storage/cloud-url.spec.ts`** — 18 例单测,覆盖:
归一化(空值/补协议/去斜杠/自定义协议)、URL 构建(默认兜底/自定义域名生效/优先级/前缀斜杠原样)、
域名匹配(命中/后缀伪装拒绝/未配置不命中/**路径前缀命中与不命中**)、云端判定。

### 修改(后端 6 文件)

| 文件 | 改动 |
|---|---|
| `shared/config/configuration.ts` | `storage.oss` 增加 `customDomain`;`storage.ossSquare` 增加 `customDomain`(仅同 bucket 才复用主域名)。`export default () => ({...})` 改为先算局部变量再 return |
| `shared/config/config.service.ts` | 新增 `OssStorageConfig` 接口;`getOSSConfig()` 返回**带类型**的 `OssStorageConfig`(配置缺失时返回 disabled 的空配置)。原返回 `any` → 顺带消除本次引入的 `no-unsafe-member-access` 类隐患 |
| `modules/workspace/cloud-storage.service.ts` | `getPublicUrl()` 的 aliyun 分支改为调用 `buildOssPublicUrl()`。**S3 分支与 `uploadToOSS()` 的 SDK endpoint 均不动** |
| `modules/workspace/services/asset-processors/drama-asset-processor.service.ts` | 构造函数注入 `AppConfigService`;`isCloudUrl()` 改为调用共享 `isCloudAssetUrl()` |
| `.../drama-asset-processor.service.spec.ts` | 构造函数新增参数,补 mock(ts-jest 会因实参不足直接报 TS 错误) |
| `shared/upload/ai-asset-proxy.service.ts` | `getPlatformAssetUrlPrefixes()` 在 provider=aliyun 时**额外**加入官方域名 `https://{bucket}.{region}.aliyuncs.com`(见下「导入链路」) |

`workspace.module.ts` 已 import `AppConfigModule`(导出 `AppConfigService`)→ **无需改模块图**。

### 修改(前端)+ env 示例 + Docker

| 文件 | 改动 |
|---|---|
| `app/creator/src/vite-env.d.ts`(新增) | `ImportMetaEnv` 增补 `readonly VITE_OSS_CUSTOM_DOMAIN?: string` |
| `app/creator/src/.../workflowStore.sync.persist.ts` | `isUnsyncedImageUrl()` 增加自定义域名判断,**按 hostname + 路径前缀比对**(与后端 `isCustomDomainUrl` 同构) |
| `app/creator/.env.example`(新增) | 文档化 `VITE_OSS_CUSTOM_DOMAIN=`,注明「必须与后端 `OSS_CUSTOM_DOMAIN` 一致」 |
| 根 `.env.example` | 新增 `OSS_CUSTOM_DOMAIN=` / `OSS_SQUARE_CUSTOM_DOMAIN=`(及此前未文档化的 `OSS_SQUARE_BUCKET` / `OSS_SQUARE_ACCESS_KEY_*`)及注释 |
| `docker-compose.yml` | 后端 environment 补全 OSS 变量块(此前**一个 OSS 变量都没传**,`UPLOAD_MODE=oss` 在 Docker 下不可用);前端 `creator` 服务补 build arg `VITE_OSS_CUSTOM_DOMAIN` |
| `app/creator/Dockerfile` | 补 `ARG/ENV VITE_OSS_CUSTOM_DOMAIN`——`app/creator/.dockerignore` 排除了 `.env*`,`.env.production` 进不了构建上下文,只能用 build arg 传 |

### 前端口径说明(比商业版更严)

商业版前端只比对 hostname,后端额外要求「自定义域名带路径前缀时路径也须命中」——
两侧口径不一致会导致「后端认得、前端不认」,前端仍退化成每次保存全量重传。
本仓前端按**后端同构**实现(带路径前缀时路径也须命中),消除该缺口。

### 前端 `vite-env.d.ts` 为何不抄商业版全文

商业版那份含 `declare module "*.json"` 通配声明。本仓 `tsconfig.app.json` 用
`moduleResolution: "bundler"`,TS 默认开启 `resolveJsonModule`——通配声明会**遮蔽** TS 内置的
JSON 模块类型,给日后首次 `import x from './x.json'` 埋雷(本仓当前未 import 任何 JSON)。
故本仓只增补 `ImportMetaEnv`,不加通配声明。

## 五、导出 / 导入链路的地址处理

### 导入(transfer-assets)

前端 `useWorkflowImport.ts` 收集导入 json 里的附件 URL → `POST /api/creator/upload/transfer-assets`
→ 后端 `AiAssetProxyService.transferAssets`:
下载原文件 → 重新上传到当前用户的新项目路径 → 返回新 URL(`getPublicUrl` → **自定义域名**)+ 新 assetId。

**白名单**:`isPlatformAssetUrl` 要求 URL 以 `{前缀}/uploads/ai-assets/` 开头。
本次在 `getPlatformAssetUrlPrefixes()` 里**额外加入官方域名**,否则启用自定义域名后,
**存量导出文件里的 `aliyuncs.com` 地址会被判为「非本平台资产」而跳过转存**。

预期(两种域名并存):

```
白名单前缀 = [ 'https://cdn.example.com', 'https://{bucket}.{region}.aliyuncs.com' ]
存量旧地址(aliyuncs) → 转存? true
新地址(自定义域名)   → 转存? true
外部伪造地址         → 转存? false   ← SSRF 防护未被削弱
```

额外加入的官方域名与自定义域名指向**同一个 bucket**,是同一份公共读资源的两个入口,权限等价。

### 新旧地址的最终形态

| 场景 | 地址 |
|---|---|
| 旧项目数据库里的存量数据 | **不变**,仍是 `aliyuncs.com`(不自动迁移,但能正常显示) |
| 旧项目导出 | 仍含老地址 |
| 旧项目导出后再导入 | **部分变成新地址**(角色图/道具图/场景图,且路径须为 `uploads/ai-assets/`) |
| 新生成 / 新上传 | 全部自定义域名 ✓ |

**混合共存无副作用**:两种域名指向同一 bucket、公共读 → 都能显示;后端 `isCloudAssetUrl` 与前端
`isUnsyncedImageUrl` **同时认两种域名** → 不会把老地址误判成「未同步」,**不会触发每次保存全量重传**。

## 六、明确不改动(已逐项 grep 核实)

| 位置 | 原因 |
|---|---|
| `shared/upload/upload.service.ts:178`、`shared/video-compose/video-compose.service.ts:134`、`shared/processing/music/music-processing.service.ts:157,163`、`modules/workspace/workspace.controller.ts:510,516`、`shared/upload/ai-asset-proxy.service.ts:432,560,568` | 全部经 `getPublicUrl()` → **自动生效**,零改动 |
| `app/pilot` | 全仓 grep 无 `aliyuncs` / 云端判定逻辑,只消费后端返回的 URL → 自动生效 |
| `core/common/utils/safe-fetch.util.ts` | **无域名白名单**(只有协议 + 私网 IP + 禁重定向),自定义域名解析到公网 IP 即可用 |
| `backend/src/mock/**` | mock 池里的固定 URL 指向同一 bucket,CNAME 后旧域名仍可访问 |
| `shared/interfaces/controllers/ai-generation-base.controller.ts` | `dashscope.aliyuncs.com` 是模型 API 端点,与 OSS 资源无关 |
| `asset-processors/instant-asset-processor.service.ts:54` | 无 `isCloudUrl` 短路(本来就逐个 http URL 下载到本地) |
| `shared/upload/dto/transfer-assets.dto.ts:16` | 只是 Swagger `@Example` 字符串 |
| `app/creator/src/shared/utils/generatedAssetsHistory.ts:39` | 同名但**协议制**的 `isCloudUrl`(只判 http/https),与云存储域名无关 |
| 前端 `x-oss-process` 图片处理参数 | 那是商业版 `SquarePage.tsx` 才有,开源版无 square 页面 → 无 CDN 查询参数透传问题 |
| `dev.sh` / `build.sh` / `build-stable.sh` / `pilot.sh` | vite 的 `envDir` 默认即 `app/creator`,`envPrefix` 默认 `VITE_`;`npm run dev` 读 `.env.development`,`npm run build` 读 `.env.production` → **三个脚本都无需改动** |

## 七、影响面与风险

| 风险 | 说明 / 缓解 |
|---|---|
| 自定义域名必须已绑定该 bucket 且 bucket 公共读 | 否则图片全挂。属**运维前置条件**,写入下方用户侧验证清单 |
| 前后端 env 不一致 | 失败模式是「静默退化为每次保存全量重传」,**不丢数据**。两处 env 注释互相标注一致性要求 |
| **自定义域名必须直连 200、不可 3xx 跳转** | `safe-fetch.util.ts` 禁重定向(`redirect: 'error'`)+ DNS 私网 IP 拦截。CDN 前置或 http→https 跳转的域名会让**成片合成**(`video-compose`)、**剪映导出**(`jianying-export`)、**智能扩图**(`volcengine-outpaint`)三条链路硬失败 |
| **自定义域名须能被公网访问** | 分镜参考图 URL 会发给第三方模型厂商(`episodes.service.ts` 的 `referenceImageUrls`),厂商从公网回源;内网域名会让厂商取图失败 |
| **自定义域名需为 app 源配置 CORS** | 前端有 `fetch(url).then(r => r.blob())` 的下载路径(`UserTaskPanel.tsx:765`),`<img>/<video>` 不需 CORS,但这条 fetch 需要 |
| 广场 bucket 与主 bucket 不同 | 已用「仅同 bucket 才复用主域名」规避;不同 bucket 需单独配 `OSS_SQUARE_CUSTOM_DOMAIN` |
| `proxyAudio` 白名单放宽 | **开源版无 mv2 模块,不适用** |
| 抽取 `isCloudAssetUrl` 改变行为 | 原实现逐行相同,仅新增 customDomain 一项;已逐行对照 |
| `getOSSConfig()` 改为带类型返回 | 原返回 `any`;现返回 `OssStorageConfig`,配置缺失时返回 disabled 空配置(原 `uploadToOSS` 的 `!config` 分支语义不变,已删掉因此变成死代码的 `!config` 判断)。**未改任何调用方的行为** |
| Docker 链路 | 此前 `docker-compose.yml` 一个 OSS 变量都没传(OSS 模式在 Docker 下本就不可用),本次补全;`.dockerignore` 排除了 `.env*`,故前端改用 build arg 注入 |
| `OSS_ENDPOINT` 语义重叠 | 它同时扮演「SDK endpoint」与「对外 URL base」两个角色。当前为空,本次未动其语义,仅让 `OSS_CUSTOM_DOMAIN` 优先级更高。**若启用 `OSS_ENDPOINT` 作内网 endpoint,需注意它会同时影响对外 URL** |

## 八、验证

### 静态校验

- [x] 后端 `npx tsc --noEmit -p tsconfig.build.json` **零错误**
- [x] 后端全量单测:`npx jest` → **22 suites / 21 通过 / 1 失败 / 266 用例全绿**
      (失败项 `project-sync.service.spec.ts` 报 `Cannot find module './services/music-project.service'`
      —— **存量问题**:开源版已剔除 music 模块,该 spec 未同步删除;与本次改动无关,`git diff` 未触碰该文件)
- [x] 新增 `cloud-url.spec.ts` 18 例 + `drama-asset-processor.service.spec.ts` 6 例 → **24 用例全绿**
- [x] 前端 `npx tsc --noEmit --incremental false` **零错误**(必须 `--incremental false`,裸 tsc 有增量假阴性)
- [x] 前端 `npx vite build` 通过(仅既有 INEFFECTIVE_DYNAMIC_IMPORT 警告)
- [ ] **未跑 `nest build`**:本机 `backend/dist` 正被运行中的 `node dist/src/main.js`(PID 7420)使用,
      `nest build` 会 `deleteOutDir` 清空 `dist/`,且 `dist/` 内含运行时读取的 `model.json` /
      `workflows/*.json` / 提示词 `.txt`(见 `nest-cli.json` 的 assets 规则),构建窗口内会让在跑实例读不到资源。
      按「服务由用户自己重启」的约定,改完只做只读验证 + 静态校验,构建交由用户在停服后执行。
      另:产物别名改写已用**当天 07:02 的 `dist-stable`**(同 `nest build` 产出)交叉验证:
      其源码含 `@/shared/config/config.service`,产物为 `require("../../shared/config/config.service")`,
      全量 `@/` require 计数 = 0 → **`nest build` 会把路径别名改写为相对路径**,本仓新增的
      `@/shared/storage/cloud-url` 导入同样成立(深度 3 先例:`modules/drama/application/services/characters.service.ts`
      → `../../../../shared/processing/image/image-processing.service`)。
- [ ] 定向 eslint:**本仓无任何 eslint 配置文件**(`eslint.config.*` / `.eslintrc*` 全仓为零),
      `backend/package.json` 的 `lint` 脚本是死脚本(`npx eslint` 直接报「couldn't find a config」)→ 无 lint 可跑,非本次引入。

### 端到端链路自查(env → URL)

`buildOssPublicUrl` 四种场景逐一验证:

1. 未设定 → `https://{bucket}.{region}.aliyuncs.com/{key}`(与改动前逐字节一致)
2. 设定 `OSS_CUSTOM_DOMAIN=cdn.x.com` → `https://cdn.x.com/{key}`
3. 广场 bucket 与主 bucket 不同且未单独配 `OSS_SQUARE_CUSTOM_DOMAIN` → 广场走各自默认域名(**不误用主域名**)
4. 广场 bucket 单独配 `OSS_SQUARE_CUSTOM_DOMAIN` → 各用自己的

### 前端构建期注入实测

- [x] `VITE_OSS_CUSTOM_DOMAIN=cdn.test.example.com npx vite build` → 产物中该域名**恰好出现 1 次**,
      位置即 `OSS_CUSTOM_DOMAIN` 常量处(`var t$=\`cdn.test.example.com\``)→ 注入链路通
- [x] 不设该变量重新构建 → 产物中出现次数 **0**,常量为空串 → `isCustomDomainUrl` 恒 false →
      **未配置时前端行为与改动前完全一致**(零回归)

### 配置重构的行为等价性(node 实跑)

`configuration.ts` 把 `export default () => ({...})` 改为先算局部变量再 return,对四组 env 组合
(全未设 / 只设主 bucket / 广场 bucket 独立 / bucket 为空串)实跑对比
`ossBucket` / `ossEnabled` / `ossSquareBucket` / `ossSquareEnabled` 四项 → **全部 SAME**(逐字节一致)。

### 生产验证(部署后由用户确认)

- [ ] 触发一次图片上传 / AI 生图 → 返回 URL 的 host 已变为自定义域名
- [ ] 保存工作流 → 确认**没有**触发全量重新上传(Network 面板无 `cloud-sync` 图片重传)
- [ ] 导入一份**历史导出**的 json → 确认附件成功转存到当前用户名下(不是被跳过)
- [ ] 成片合成 / 剪映导出 / 智能扩图 → 确认不报「目标资源禁止重定向」
- [ ] 清空 `OSS_CUSTOM_DOMAIN` 重启 → URL 回退为 `aliyuncs.com`,功能不变(**回滚验证**)

## 九、二次核查(开发铁律)

### 1. 逐风险点评估(边界条件 / 竞态 / 性能 / 内存)

| 风险点 | 评估 |
|---|---|
| `normalizeCloudBaseUrl(undefined)` | 返回 `''` → `buildOssPublicUrl` 落回默认域名 ✓ |
| `customDomain` 只有空白串 | `trim()` 后为空 → 落回默认域名 ✓ |
| `customDomain` 带尾部斜杠 / 缺协议 | 归一化后拼接,无重复斜杠 ✓ |
| `objectKey` 以 `/` 开头(prefix 为空时) | **刻意保留** `//key` 双斜杠,与历史输出一致(改掉会造成非配置态的字节差异) ✓ |
| `OSS_ENDPOINT` 带多个尾斜杠 | 旧 `replace(/\/$/,'')` 只去一个 → 新 `replace(/\/+$/,'')` 全去。仅当 endpoint 配成 `https://x.com//` 这种畸形值时输出不同,是**修正**不是回归 ✓ |
| `isCustomDomainUrl` 遇到非法 URL | `new URL()` 抛错 → catch 返回 false → 判定为「非本站资源」,退化为原有行为 ✓ |
| `isCustomAssetUrl` 遇到空串 | 首行 `if (!url) return false` ✓ |
| 后缀伪装 `cdn.x.com.evil.com` | hostname 精确比对拒绝 ✓ |
| 大小写 `CDN.X.COM` | 两侧 `.toLowerCase()` 后比对 ✓ |
| `isCloudAssetUrl` 性能 | 原实现是字符串 `includes`,新增分支只在「前面全不命中」时才走 `new URL()`;正常 OSS 链路不走该分支 ✓ |
| 内存/竞态 | 纯函数,无状态、无缓存、无并发 ✓ |
| `getOSSConfig()` 每次调用都读 configService | 原本也是每次读;Nest `ConfigService` 内部有缓存,无回归 ✓ |

### 2. 影响面确认(grep 调用方,非目标路径零改动)

- `getOSSConfig()` 调用方 **5 处**,全部 OSS 相关(`ai-asset-proxy` / `cloud-storage`×3 / `drama-asset-processor`)→ 全部拿到新 `customDomain` 字段,行为符合预期
- `getPublicUrl()` 调用方 **9 处**,全部经同一出口 → **零改动自动生效**
- `isCloudUrl` 仅存在于 `drama-asset-processor.service.ts` 一个文件 ✓
- `new DramaAssetProcessorService(...)` 全仓 **仅 1 处**(spec)→ 已补 mock
- `git diff --name-only` 未触碰 `project-sync` / `safe-fetch` / `mock` / `providers` 等非目标路径 ✓
- **模块图未改**:`workspace.module.ts` 已 import `AppConfigModule`;`AppConfigService` 已在
  `config.module.ts` 的 `providers` + `exports` 中 → `DramaAssetProcessorService` 构造函数新增
  `AppConfigService` 依赖可被 Nest 正常解析(类型元数据 + `@InjectRepository` token 位置不变) ✓
- **路径别名产物安全**:`@/shared/storage/cloud-url` 与既有 `@/shared/...` 导入同机制,
  `nest build` 会改写为相对路径(已用当天 dist-stable 交叉验证)✓
- **`vite-env.d.ts` 形态合法**:全局脚本(无顶层 import/export)→ interface 合并生效;
  `tsc --noEmit` 通过;未引入 `declare module "*.json"` → 不遮蔽 `resolveJsonModule` ✓

### 3. 独立验证

- 新增 18 例单测覆盖 4 个导出函数的边界(空值/协议/斜杠/优先级/伪装/路径前缀)
- 前端构建产物**实测注入与不注入两种情况**(见上)
- 配置重构**实跑四组 env 对比**行为等价
- 后端全量单测 266 用例,唯一失败项经 git diff 证明为存量

## 十、用户侧验证清单

### 部署前准备(运维前置条件)

1. 在 OSS 控制台把自定义域名绑定为目标 Bucket 的 **CNAME**
2. 确认该 Bucket 为**公共读**
3. 确认该域名**直连 200、不做 3xx 跳转**(跳转会让成片合成/剪映导出/智能扩图硬失败)
4. 确认该域名**可被公网解析到公网 IP**(模型厂商要回源取参考图;私网 IP 会被 SSRF 校验拦截)
5. 若该域名需被前端 `fetch` 读取(`UserTaskPanel` 下载),**为 app 源配置 CORS**

### 配置

6. 后端 env 加 `OSS_CUSTOM_DOMAIN=cdn.example.com`(留空 = 保持现状):
   - Docker:`docker-compose.yml` 走**仓库根 `.env`**(同 `DEEPSEEK_API_KEY` 的读法)
   - shell 部署:`backend/.env`(生产 build.sh)/ `backend/.env.stable`(stable)/ `backend/.env.development`(dev)
7. 前端加 `VITE_OSS_CUSTOM_DOMAIN=cdn.example.com`(**两处必须一致**):
   - Docker:`docker-compose.yml` 的 `creator.build.args`(因 `.dockerignore` 排除了 `.env*`)
   - shell 部署:`app/creator/.env.production`(生产构建)/ `app/creator/.env.development`(dev)
8. 前端变量是**构建期**注入 → 改域名需**重新构建前端**才生效

> **上线顺序**:后端先、creator 后。后端先上则新旧地址并存、功能正常;
> 前端后上期间会退化为「每次保存全量重传」的静默劣化(**不丢数据**)。

## 十一、遗留 / 可选后续

- **导入后分集首尾帧 / 视频 / 分镜参考图 / 音频仍为老地址**:需扩展 `useWorkflowImport.ts` 的
  `ensureCharacterImageAssets` 收集范围(现仅收角色图 / 道具图 / 场景图三类)。这是**功能增强**,
  非本次改动的必要项。因新老域名指向同一 bucket,当前不影响显示
- **`OSS_SQUARE_*` 在开源版暂无消费方**:配置已按商业版同构补齐,待 square 模块移植时直接可用
- **Docker 的 OSS 变量补全**:本次顺带修复(`docker-compose.yml` 此前一个 OSS 变量都没传,
  OSS 模式在 Docker 下不可用),属同一改动面的必要修复
