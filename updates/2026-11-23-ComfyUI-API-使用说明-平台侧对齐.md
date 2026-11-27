# 2026-11-23 对齐《20261123-ComfyUI-API-使用说明》：平台侧两处偏差修正

> 起因：服务器侧新增了《20261123-ComfyUI-API-使用说明》(ComfyUI 0.45.2 实况)，
> 逐条比对后**发现平台侧 cancel 实现与文档有出入**，本轮修正 + 补文档缺口。

---

## 一、结论先行

平台侧与该 API 文档比对，发现 **2 处真实偏差**（均已修正并加回归测试）：

| # | 平台原实现 | 文档/实测的正确做法 | 实测证据 |
| --- | --- | --- | --- |
| 1 | `DELETE /history/{taskId}` 删历史 | `POST /history` + `{"delete":[taskId]}` | **DELETE → HTTP 405 Method Not Allowed**（该端点根本不存在）；POST → **200** |
| 2 | `POST /interrupt` **不带 body**（= 全局中断） | `POST /interrupt` + `{"prompt_id":taskId}`（只中断指定任务） | 文档 §8 明写支持按 prompt_id 中断 |

> ⚠️ 第 1 条是**从未生效过**的删除逻辑：原注释以为「DELETE history 会清干净走 CANCELLED 路径」，
> 实际 405 → 历史记录一直残留，取消后走的是「执行失败(interrupted)」分支而非「已取消」分支。
> 第 2 条是**误伤风险**：全局中断会把队列里**别人正在跑**的任务一起打断
> （服务器放行多个来源网段，存在并发客户端）。

---

## 二、实测证据（新服务器 `http://180.127.11.167:12476`，ComfyUI 0.45.2）

```text
DELETE /history/00000000-0000-0000-0000-000000000000
  → 405: Method Not Allowed          ← 端点不存在

POST /history  {"delete":["00000000-0000-0000-0000-000000000000"]}
  → 200                             ← 正确做法
```

（用的是不存在的 id，无副作用；`POST /interrupt` **未测**——它会中断正在跑的生产任务。）

---

## 三、改动清单

### 代码（平台侧）

| 文件 | 改动 |
| --- | --- |
| `backend/.../comfyui/comfyui-video.adapter.ts` | `cancel()` 改为：①`POST /interrupt` 带 `{"prompt_id":taskId}` **精准中断**（不被接受时回退全局中断并打日志，保持旧行为不引入新退化）；②`POST /history` + `{"delete":[taskId]}` 删记录（不再用 DELETE） |
| `backend/.../comfyui/comfyui-video.cancel.spec.ts` | **新增**契约 spec（4 例）：精准中断必须带 prompt_id／成功时不得再发全局中断／删历史必须是 `POST /history` 且**不得**出现 `DELETE /history/{id}`／两步失败不抛错 |

### 文档（服务器侧手册 `comfyui-test/20261123-ComfyUI-API-使用说明.md`）

| 位置 | 补充 |
| --- | --- |
| §2 端点速查 | 补 `GET /features`（并注明**不含** attention 后端） |
| §11 错误与排错 | 补两行：`DELETE /history/{id}` → 405 的正解；`/interrupt` 不带 prompt_id 会全局中断 |
| §12.1 | 补 **§12.1.1 公网入口**：shotlib 后端实际用的是 `http://180.127.11.167:12476?api_key=…`（NAT 转发到本机 8800），原文档只写了本机 8800 的防火墙策略，**外部客户端按原文会连不上**；并注明公网 IP 会变、三份 env 都要同步 |
| §13（新增） | **平台侧对接补充**：平台侧新增的 4K 超分串联工作流与 sage 探针节点放在哪、平台侧 cancel 的两处修正、平台侧用到的其余端点行为与本文一致的部分 |

---

## 四、二次核查

### 4.1 cancel() 行为变化的影响面

| 场景 | 改前 | 改后 | 是否退化 |
| --- | --- | --- | --- |
| 用户点「停止生成」 | 全局 interrupt（**可能打断别人的任务**）+ 删记录 405 失败 | 精准 interrupt（只断自己的）+ 删记录成功 | **改进**（误伤消除 + 记录真清掉） |
| 取消后 query 的终态 | 历史记录残留 → 走 `status_str==='error'`(interrupted) 分支 → FAILED | 记录已删 → 走「不在队列也不在 history」分支 → FAILED + 「任务已在 ComfyUI 侧被取消或删除」 | 都是 **FAILED 终态**，前端体验一致（文案更准） |
| 取消后刷新页面恢复轮询 | 查到残留记录 → interrupted → 判失败 | 查不到记录 → 不在队列 → 判失败 | 一致 |
| 任务**已完成**的瞬间点停止 | 记录残留 → query 仍能取到 completed + 产物 | 记录被删 → 取不到产物 | ⚠️ 但 `cancelVideoTask` 的语义本就是「尽力而为，前端停止轮询后结果自然被丢弃」（前端点了停止就不再等产物），**产物丢失是用户主动取消的结果**，非缺陷 |
| ComfyUI 节点缓存 | 不受影响（缓存是服务端独立 dict，删 history 不清缓存） | 同 | 无变化 |
| 批量队列停止 | 逐个 cancel | 逐个 cancel（各自精准） | 改进（不再互相打断） |

调用链：`cancelVideoTask`(video-processing.service) → `modelSDK.cancel` → `model-router.service` → `adapter.cancel` —— 仅 comfyui 视频适配器受影响，其它厂商适配器未动。

### 4.2 其它核对项（一致，无需改）

| 文档条目 | 平台实现 | 结论 |
| --- | --- | --- |
| `/upload/image` 表单字段名 `image`（视频也走它） | `form.append('image', blob, filename)` | ✅ 一致 |
| `/view` 的 `filename` 不带路径 | `buildViewUrl` 用 `filename` + `subfolder` + `type` 三个独立参数 | ✅ 一致 |
| 视频产物在 `outputs["<节点id>"]["images"]` | `collectOutputUrls` 收 `images` + `gifs`，按 `type=='output'` 过滤 | ✅ 一致 |
| 同参数重提交命中节点缓存秒回 | 已知（测耗时须换种子） | ✅ 一致 |
| `joinComfyUrl` 把路径插在 `?api_key=` 之前 | 已实现 | ✅ 一致 |
| 跑完调 `/free`、队列忙时不要调 | 平台侧**不自动调** `/free` | ⚠️ 有意为之：自动 `/free` 需判断「队列空闲」，误判会卸掉他人正在用的模型；ComfyUI 自身有显存管理，会按压力卸载。列为遗留项 |

---

## 五、验证

| 项 | 结果 |
| --- | --- |
| 后端 `tsc --noEmit -p tsconfig.build.json` | EXIT=0 |
| 新增 cancel 契约 spec | 4/4 通过 |
| comfyui 厂商全量 jest | 25 suite / 433 test 全通过 |
| 后端全量 jest | 70+ suite 全通过 |

---

## 六、遗留项

- [ ] `POST /interrupt` 带 `prompt_id` 的**实际**行为未实测（会中断生产任务）；
      待生产空窗期在**有任务在跑**时验证「只断自己的、不打断别的」
- [ ] 平台侧是否应自动调 `/free`（需「队列空闲」判定）—— 倾向不做，理由见 §4.2
- [ ] 服务器侧 `minimax_h3_native_*`（原生 H3 + RelayVSR 串联）与平台侧
      `pika-h3-flex-r2v-4k`（Pika + RelayVSR 串联）是两条平行实现，可评估是否统一到一条
