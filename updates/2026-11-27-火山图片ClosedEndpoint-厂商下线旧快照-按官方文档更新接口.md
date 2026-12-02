# 2026-11-27 - 火山引擎图片生成报 ClosedEndpoint-厂商下线旧快照-按官方文档更新接口

> 范围：图片生成链路（VolcEngine 厂商层，符合厂商隔离铁律，公共层零改动）
> 触发：用户报「[VolcEngine] The request targeted an endpoint that is currently closed or temporarily unavailable.」

## 根因（日志 + 只读探测双重定位）

- `backend/logs/dev/llm/2026-11-27/11-17.log`：当日 24 次失败**全部**是头像生成链路显式选用的 `doubao-seedream-5-0-lite-260128`。
- 用非法 size（1x1）零计费探测三个图片模型（`.env.development` 的 Key，实测通过参数校验即在线）：

| 模型 ID | 探测结果 |
|---|---|
| `doubao-seedream-5-0-pro-260628` | ✅ 在线（返回参数校验错误） |
| `doubao-seedream-5-0-260128` | ❌ `InvalidEndpoint.ClosedEndpoint` |
| `doubao-seedream-5-0-lite-260128` | ❌ `InvalidEndpoint.ClosedEndpoint` |

- 厂商 2026-10-09 官方文档（`docs/README_2026-10-09-可用火山模型 .md` L1803）早已预告这两个 `260128` 快照「即将下线」，2026-11 真正下线。
- 厂商错误码 `InvalidEndpoint.ClosedEndpoint` 未登记映射，英文原文直接透传给用户。

## 修复（全部在 `shared/providers/volcengine/` 内）

按火山官方文档（模型列表 / Seedream 5.5 教程 / 模型价格页，2026-11-27 抓取核对）更新：

1. **model.json**
   - 两个 `260128` 快照 `enabled:false`（历史任务查询保留，description 注明勿重新启用）；
   - 新增 `doubao-seedream-5-0-flash-260915`（5.0-lite 官方平替，输出 0.12 元/张 = 2 积分，`enabled:true`）；
   - 新增 `doubao-seedream-5-5-261028`（官方最新旗舰，预设完整但 `enabled:false`——**实测账号未开通该模型服务（ModelNotOpen）**，需先在火山方舟控制台开通，开通后改 `enabled:true` 即上架）；
   - pro 变体声明修正为官方口径：`min_pixels=921600`（实测厂商下限 1280x720）、参考图上限 14→10、1K 档可交付（resolutions=['1k','2k']）；
   - 在售三变体 `aspect_presets` 统一按**厂商档位面积语义**（1K≈1MP / 2K≈4MP）重造，全部 16 倍数对齐且面积合规：
     `1:1 [1024²,2048²]`、`16:9 [1280x720, 2560x1440]`、`21:9 [3024x1296]`(单档)、`4:3 [1152x864, 2304x1728]`、`3:2 [1248x832, 2496x1664]`。
     ⚠️ 21:9 厂商档长边(1512/3024)与业务档位长边(1024/2048)错位，就近会命中错档 ⇒ 保持单档（与旧系统行为一致）。
2. **error-parser.ts**
   - 登记错误码映射：`InvalidEndpoint.ClosedEndpoint` → 「当前模型版本已下线或暂时不可用，请切换其他模型后重试」；
   - `ModelNotOpen` → 「该模型服务尚未开通，请先在服务商控制台开通后使用」；
   - 两者均归入永久故障 `retryable=false`（HTTP 400 路径天然 false，业务层 200+error 路径显式特判），防止反复重试打死模型。
3. **端到端实测（计费探测，共约 0.25 元）**
   - flash `1280x720`（1K 档）✅ 出图、flash `2560x1440`（2K 档）✅ 出图；
   - 5.5 → `ModelNotOpen`（账号未开通，见上）。

## 排障时踩的坑（记录防复发）

- **「长边」是 `Math.max(w,h)`**：`'1280x720'` 的长边是 1280（宽）。最初按「第二个数字」算就近，预设设计整体错一档，靠探针逐元素调试发现。
- **业务档位长边语义 ≠ 厂商档位面积语义**：业务「2k」= 长边 2048，厂商「2K」≈ 4.2MP 面积。若 16:9 预设里放 1920x1080，业务 2k 会就近命中 1080p 导致交付缩水一半 ⇒ 预设必须按面积档构造，中间档（1080p/1536²）一律不放。
- 默认图片模型 = `getEnabledVariants()` 第一个 image 变体（`model-metadata.service.ts:85`）：pro 保持在第一位 ⇒ 默认行为不变。

## 影响面（二次核查）

- 默认模型不变（pro-260628）；
- 前端模型列表来自 enabled 变体 ⇒ 两个死模型自动消失、flash 自动上架；
- `retryable` 消费方核查：`model-router`(143/253/421)、`base.adapter`(1117)、`polling-manager`(62) 语义均正确（永久故障不计熔断、不重试、轮询即停）；
- 超范围旧引用同步：`frame-image.dto.ts` swagger example、`providers/README_AI厂商模型配置说明.md` 火山表、`docs/skills/pilot-auto-run/references/startup.md`；
- 单测：`volcengine-image.resolution.spec.ts` 重写（23 用例）+ 新增 `error-parser.spec.ts`（3 用例），volcengine 全量 30 用例通过；`tsc --noEmit` 本次改动文件零错误。

## 遗留事项

- [ ] **需人工**：在火山方舟控制台开通 `doubao-seedream-5-5-261028`，开通后把 model.json 中该变体 `enabled` 改为 `true`（配置已就绪）。
- 头像/分镜等业务若曾显式选择 lite-260128，重新生成时需改选在售模型（前端列表已自动更新）。
