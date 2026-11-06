# 2026-11-06 导出/导入携带 IR 优化内容 + extra_tokens 超限修复

> 两件事：
> 1. **用户需求**：导出的 JSON 中没有 IR 优化的内容，要增加；导入时把 IR 数据也导入。
> 2. **线上阻塞修复**：`extra_tokens` 超服务端上限，ComfyUI 拒绝提交（HTTP 400）。
>
> 方案：**方案 C**（用户拍板）——按导入后的新状态重算行可用性快照，
> 重算成功则导入的 IR 行**真正可用**（命中缓存，省一次 MiniMax IR 调用），
> 数据不足则优雅降级（保留产物供查看，下次生成自动重跑）。

---

## 一、线上阻塞：ComfyUI 拒绝提交 `sparse: extra_tokens`

### 现象

用户实测报错：`ComfyUI 拒绝提交(HTTP 400): sparse: extra_tokens`

### 根因

2026-11-06 的画质调优把 `extra_tokens` 从 256 调到 **512**，但服务端节点定义
（`/object_info/BlockSparseAttention`）里该字段是 **`max: 256`**：

```json
"extra_tokens": ["INT", {"default": 256, "min": 0, "max": 256, "step": 64,
  "tooltip": "... 256 recommended, 0 disables. Ignored for VSA."}]
```

**我只读了 tooltip 的 "256 recommended"，没读 max 约束** → 提交超限被拒。
错误前缀 `sparse` 是**节点 ID**，字段名 `extra_tokens` —— 是节点级校验失败。

### 修复

- `H3_ACCEL_PARAMS.sparseExtraTokens`：512 → **256**
- 模板 `h3-r2v-accel.json`：`extra_tokens` 512 → **256**
- 单测新增「稀疏参数全部落在服务端合法区间内」断言（防复发）

### 服务端实测验证（图校验，不占 GPU）

用真实模板提交 `/prompt`，`node_errors` 里**无 sparse 节点**：

```
HTTP 400 | error: Prompt outputs failed validation
出错节点: ['load_ref_1']        ← 我编的假图片名 x.png
sparse 节点是否报错: False       ← 稀疏节点零错误
```

（另用差分法确认：顶层 `extra_tokens` / 点分键 `selection.extra_tokens` / 不传 三种写法
服务端均接受，**问题只在数值超限**。）

---

## 二、导出/导入携带 IR 优化内容

### 现状（只读实证）

| 事实 | 位置 |
|---|---|
| IR 结果存后端专用表 `minimaxh3_prompt_cache`，**按前端片段 id 索引** | `entities/minimaxh3-prompt-cache.entity.ts:18` |
| 导入时**片段 id 被 `generateId()` 重映射** | `importIdRemapUtils.ts:104` |
| `remapImportedIds` **不返回 shotIdMap**（只有 char/scene/prop 三个） | `importIdRemapUtils.ts:194-202` |
| 导入时**图片 URL 被转存改写** | `useWorkflowImport.ts:371` |
| `images_sig` = sha1(口径版本 + URL+role 序列) | `minimaxh3-ir.service.ts:272-280` |
| 行可用性校验 `isRowUsable`：sig + 快照 + 变体 + 时长 + 画幅 + 后端 | `minimaxh3-ir.service.ts:921-939` |
| `upsertRow` 是 **private**，无接口能写入指定 episode 的 IR 行 | `minimaxh3-ir.service.ts:977` |
| 导出 JSON 顶层无任何 IR 字段 | `useWorkflowSync.ts:488-499` |
| `clearProjectData` **不删** IR 表 → 每次导入留一批孤儿行 | `drama-episode.service.ts:1317-1367` |

**核心难点**：IR 表键（片段 id）与 `images_sig` 依赖的 URL 在导入时**双双改变**，
原样搬运的行必然被判失效（看似已优化实则失效）。

### 方案 C 实现

#### 1. 实体加列：参考图 URL 序列

`minimaxh3_prompt_cache` 新增 `reference_image_urls`（text，JSON 数组字符串）。
`images_sig` 是哈希，单靠它无法在导入后重建签名 → 必须存下 URL 序列。
`synchronize: true` 自动加列（旧行为空数组，不影响行可用性判定）。

#### 2. 后端：service 两个 public 方法

- `exportRowsByEpisodeIds(ids)`：批量查行，导出含**重建 IR 输入所需的全部要素**
  （URL 序列 / 提示词快照 / 时长 / 画幅 / 变体 / 后端 / 产物）
- `importRows(rows)`：按新状态重算两项快照后 upsert
  - `images_sig`：按**新 URL** 重算，口径与 `assembleMinimaxH3IrInputs` 逐比特一致
  - `prompt_snapshot`：**后端用权威反AI后缀模板现算**（前端复现会与提交路径漂移——
    反AI后缀是后端 prompt 模板，前端无权威副本）

#### 3. 后端：两个端点

| 端点 | 用途 |
|---|---|
| `GET /api/creator/episode/minimaxh3-ir/export?episodeIds=...` | 批量导出 IR 行 |
| `POST /api/creator/episode/minimaxh3-ir/import` | 导入写入 IR 行 |

#### 4. 前端：导出侧

`useWorkflowSync.ts` 的 `buildCompleteProjectData` 收集各分集片段 id →
批量调导出端点 → 结果放 `projectData.irData`（键=片段 id）。
**失败无害**：导出照常进行，只是不含 IR。

#### 5. 前端：导入侧

- `importIdRemapUtils.ts`：新增 `shotIdMap`（旧片段 id → 新片段 id），
  在 `remapEpisodeIds` 重生成片段 id 时记录，一并从 `remapImportedIds` 返回
- `useWorkflowImport.ts`：新增 `importIrRows()`——把 `irData` 的键经 `shotIdMap`
  映射到新片段 id，按**导入后的新状态**（图片已转存、id 已重映射）现算
  参考图 URL 序列与提示词，再调导入端点
- **调用时机**：所有分集保存到后端**之后**（参考图 URL 转存完成才算得出最终值，
  否则签名不匹配 → 行看似已优化实则失效）

#### 6. 优雅降级（方案 C 的 C）

重算所需数据缺失（URL 未随行带出 / 后端不同 / 变体缺失）时：
行以 `ir_processed=false` 落库并**保留 `processed_prompt` 供查看**，
不抛错、不阻断导入；下次生成自动重跑 IR（与原行为一致，只是产物不丢）。

跨账号导入时 `ir_backend` 可能不同（official vs skill vs openh3），
`isRowUsable` 的 backend 校验会判失败 —— 降级路径正好覆盖这种情况。

---

## 三、改动文件清单

| 文件 | 改动 |
|---|---|
| `backend/.../comfyui/entities/minimaxh3-prompt-cache.entity.ts` | 新增 `reference_image_urls` 列 |
| `backend/.../comfyui/minimaxh3-ir.service.ts` | `upsertRow` 落库 URL 序列；新增 `exportRowsByEpisodeIds` / `importRows`；新增 `IrExportRow` / `IrImportRow` 类型 + 解析辅助 |
| `backend/.../drama/interfaces/controllers/episodes.controller.ts` | 新增导出/导入两个端点 |
| `app/creator/.../shared/config/api.ts` | 新增两个端点常量 |
| `app/creator/.../workflow/api/episodeApi.ts` | 新增 `exportMinimaxH3IrApi` / `importMinimaxH3IrApi` + 类型 |
| `app/creator/.../workflow/hooks/useWorkflowSync.ts` | 导出时收集 IR → `projectData.irData` |
| `app/creator/.../workflow/utils/importIdRemapUtils.ts` | 新增 `shotIdMap`（旧→新片段 id） |
| `app/creator/.../workflow/hooks/useWorkflowImport.ts` | 新增 `importIrRows()` + 调用点 |
| `backend/.../comfyui/comfyui-video.adapter.ts` | `extra_tokens` 512→256 + 边界注释 |
| `backend/.../comfyui/workflows/h3-r2v-accel.json` | `extra_tokens` 512→256 |
| `backend/.../comfyui/comfyui-video.accel.spec.ts` | 断言同步 + 新增「参数在合法区间」防复发用例 |
| `backend/.../comfyui/minimaxh3-ir.export-import.spec.ts` | **新增**：导出/导入契约测试（5 例） |

---

## 四、二次核查

| # | 检查项 | 结果 |
|---|---|---|
| 1 | 重算 sig 与生成时口径是否一致 | 新单测断言：按新 URL 重算的 sig **逐比特等于** `assembleMinimaxH3IrInputs` 用新 URL 现算的值 ✓（这是缓存能否命中的决定性条件） |
| 2 | 旧 URL 的 sig 与新 URL 是否确实不同 | 单测断言 `not.toBe` ✓（证明必须重算，不能原样搬运） |
| 3 | prompt 快照能否由前端复现 | **不能**——反AI后缀是后端 prompt 模板，前端无权威副本 → 改由后端 `appendVideoPromptDirectives` 现算 ✓ |
| 4 | r2v 的 role 是否需要前端传 | 不需要——r2v 恒为 `reference_image`（`minimaxh3-ir.service.ts:329`），单测固化 ✓；fl2v 才是 first_frame/last_frame，单测区分 ✓ |
| 5 | 片段 id 重映射是否漏了某处 | `remapEpisodeIds` 是唯一重生成片段 id 的地方（`importIdRemapUtils.ts:104`），shotIdMap 在此记录 ✓ |
| 6 | IR 导入时机 | 在**所有分集保存到后端之后**（URL 转存完成才算得出最终值）✓ |
| 7 | 导入失败是否阻断其余导入 | `importIrRows` 内部 try/catch 兜底，失败仅告警 ✓ |
| 8 | 导出失败是否阻断导出 | 同上，失败仅告警，导出照常 ✓ |
| 9 | 公共层零改动 | controller 端点 / IR service / 前端 hook 与 api 层；**未改** dto/service/适配器路由 ✓ |
| 10 | 新增列对旧行的影响 | `nullable` + 旧行 null → `parseRefImageUrls` 返回空数组 → 不影响行可用性判定（sig 判定用 `images_sig` 列）✓ |
| 11 | 全量单测 | `comfyui/` **12 suites / 180 tests 全通过** ✓ |
| 12 | 类型检查 | 后端 37 条（与改动前一致，全部在既存 `minimaxh3-ir.force-reprocess.spec.ts`）；前端 `tsc --noEmit` **0 错** ✓ |
| 13 | 提交范围 | 工作区有其他任务改动（OSS 存储/配置/workflowStore 等），本轮**只提交本任务文件** ✓ |

---

## 五、真实验证结果

- `npx jest src/.../providers/comfyui/` → **12 suites / 180 tests 全通过** ✓
- 服务端图校验（不占 GPU）：真实 accel 模板提交 → `sparse` 节点**零错误** ✓
- 导出端点实测：dev 后端 `GET /api/creator/episode/minimaxh3-ir/export` → HTTP 200 ✓

**待用户实测**（需 rebuild + 重启后端）：
1. 导出 → JSON 内应含 `irData`（键=片段 id，含 processedPrompt 等）
2. 导入 → 后端日志应出现 `[IR导入] 写入 N 行:可用 X / 降级 Y`，
   **可用数应接近导出时的行数**（若全降级 → 说明重算口径或数据有偏差，需回查）
3. 导入后首次生成该片段 → 应命中 IR 缓存（不重复调 MiniMax，控制台可见 IR 状态）

---

## 六、遗留（未做，待你定）

1. **`clearProjectData` 不删 IR 表** → 每次导入留一批孤儿行（旧片段 id）。
   本轮未动（涉及公共层删除语义，风险高于收益）；如需清理另开一轮。
2. **导出的 IR 数据含 `promptSnapshot`**（可能较长）→ JSON 体积增长。
   若嫌大可只带 `processedPrompt` + 重算所需要素，代价是失去"原始提示词"对照。
