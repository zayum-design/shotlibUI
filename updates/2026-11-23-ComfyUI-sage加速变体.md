# 2026-11-23 ComfyUI 厂商：新增 SageAttention「加速版」模型变体

> 需求：阅读 `comfyui-test/sage`，给 ComfyUI 厂商**再增加一个 sage 加速的选项**。
> 落地形态（用户确认）：**标注型变体 + 探针节点**；覆盖 **R2V + FL2V + 4K**。

---

## 一、结论先行

新增三个标注型变体（工作流与标准版**逐字节相同**）：

| 变体 id | 对应标准版 | 加速来源 |
| --- | --- | --- |
| `pika-h3-flex-r2v-sage` | Pika H3 Flex 参考生视频 | ComfyUI 进程级开关 `--use-sage-attention` |
| `pika-h3-flex-fl2v-sage` | Pika H3 Flex 首尾帧视频 | 同上 |
| `pika-h3-flex-r2v-4k-sage` | Pika H3 Flex 优化高清版(4K超分) | 同上（**只作用于生成段**，超分段不吃 ComfyUI attention） |

配套一个**只读探针节点** `ShotLibSageProbe`（`comfyui-test/shotlib-sage-probe/`），
让平台侧能读到「这台 ComfyUI 当前跑在 pytorch 还是 sage 后端」，
从而在提交日志里**如实标注**该变体当前是否真的有加速效果。

---

## 二、关键事实（含一条决定方案形态的硬约束）

### 2.1 ⚠️ 硬约束：sage 是**进程级**开关，工作流层面无法切换

ComfyUI 里的接线链（服务器源码实测，2026-11-23）：

```
comfy/cli_args.py:151            parser.add_argument("--use-sage-attention", ...)
comfy/model_management.py:1793   def sage_attention_enabled(): return args.use_sage_attention
comfy/ldm/modules/attention.py:925
        if model_management.sage_attention_enabled():
            optimized_attention = attention_sage        ← 模块导入期赋值
comfy/ldm/minimax/model.py:207   (MiniMax-H3 的 DiT)
        out = optimized_attention(q, k, v, ...)          ← 注意力在整块 DiT 内部
```

**结论**：`optimized_attention` 在**模块导入期**就被定死，进程内不可切换；
而 H3 的注意力在**整块 DiT 内部**，不是工作流节点
→ **平台侧无法按请求切换 sage**，做不出「选这个模型就自动走 sage」的真正 per-request 方案。

> 这与既有的 `minimax-h3-r2v-accel`（`BlockSparseAttention` + `ModelAttentionBackend`
> **节点**级加速）性质完全不同：后者 ComfyUI 0.43 专门为它加了节点，才能做成工作流差异。

### 2.2 ComfyUI 的 API 不暴露 attention 后端

实测（`GET /system_stats`、`GET /features` 全量字段）：**没有任何 attention 后端字段**。
故平台侧必须靠服务器侧配合才能读到状态。

### 2.3 服务器实测（`COMFYUI_BASE_URL=http://180.127.11.167:12476`）

| 项 | 实测值 |
| --- | --- |
| ComfyUI | 0.45.2，`argv = [main.py, --listen 0.0.0.0, --port 8800, --enable-cors-header, --enable-assets, --fast-disk]` |
| 内存 / 显存 | RAM 40GB（旧的 15.6GB 那台已换）/ VRAM 44.4GB（RTX 4090） |
| 注册节点 | 1076 个；**有** `RelayVSR*`（4K 超分可用）、`BlockSparseAttention`/`ModelAttentionBackend`（H3 accel 可用）；**无任何 sage 节点** |
| **sage 开关** | `argv` 里**没有** `--use-sage-attention` → **当前未开启** |
| sageattention 包 | 未装（只装包不开关会让 ComfyUI `exit(-1)`，`attention.py:33-42`） |

### 2.4 ⚠️ `/object_info` 的参数下发规则（实测决定探针节点怎么设计）

对服务器上 1076 个节点全量统计：

| 输入类型 | 总数 | 下发 `default`？ | 实测样例 |
| --- | --- | --- | --- |
| STRING | 428 | **283 个带 default** → STRING 的 default **一定下发** | `SaveImage.filename_prefix = ["STRING", {"default":"ComfyUI", ...}]` |
| COMBO | 大量 | **不下发 default**，只下发 `options` | `UNETLoader.weight_dtype = [["default","fp8_e4m3fn",...], {"advanced":true}]` |

→ 探针节点的状态**不能靠 COMBO 的 default**，必须：
1. **STRING 的 default**（首选，一定下发）
2. **COMBO 的单选项 options[0]**（冗余通道）

### 2.5 sage 的实际收益与代价（来自 `comfyui-test/sage/03-基准测试.md`）

- 注意力部分在 H3 真实形状(H=56,D=128)下：L=4096 → 1.36x，L=8192 → 1.58x，L=16384 → **1.76x**
- H3 整体预期 **1.1~1.3x**（注意力只占前向的一部分），**待生产空窗期 A/B 实测**
- 精度：余弦相似度 **0.99991**，但 int8 Q·K 量化 → **逐像素与标准版有差异**
  → 不可用于「同种子严格复现」场景

---

## 三、方案设计

### 3.1 标注型变体（不是"假加速"）

变体在 model.json 里声明 `sage_accel: true`，工作流指向**标准版的同一份文件**：

```json
{
 "id": "pika-h3-flex-r2v-sage",
 "workflow": "pika-h3-flex-r2v",     ← 与标准版同一个 key → 同一份文件
 "sage_accel": true,
 ...
}
```

- **加速完全来自服务器进程是否带 `--use-sage-attention`**
- 服务器未开启 → 出片与标准版**完全一致**（不报错、不降级、不静默承诺加速）
- 变体描述里写明前提条件与「逐像素有差异」的注意事项

### 3.2 探针节点：为什么不提交探针任务

ComfyUI 队列是**串行**的 —— 提交一个探针任务会排在生产任务后面等几分钟，完全不可用。
本节点改用 `/object_info`（**纯只读 HTTP，不占队列**）：把真实后端写进
`INPUT_TYPES()` 的参数默认值/选项，ComfyUI 的 `/object_info` 会**现算** `INPUT_TYPES()`
→ 平台侧一次 `GET /object_info/ShotLibSageProbe` 就能读到实时状态。

### 3.3 平台侧行为

| 环节 | 行为 |
| --- | --- |
| 探测 | `GET /object_info/ShotLibSageProbe`，**60 秒缓存 + 并发去重**；失败一律降级为 `unknown`（不抛错） |
| 提交时 | sage 变体打一行日志：`[sage加速] variant=… 当前 attention 后端 = sage/pytorch` |
| 健康检查 | 顺带探测一次，让「当前后端」在健康检查日志里可见 |
| 任务回传 | 提交响应的 `extra.sageBackend` 随任务带出（非 sage 变体为 `unknown`），便于排障 |
| **生成行为** | **零改变**：画布、档位、帧数公式、工作流全部与标准版一致 |

---

## 四、逐文件改动

### 新增

| 文件 | 内容 |
| --- | --- |
| `comfyui-test/shotlib-sage-probe/__init__.py` | ComfyUI 节点注册入口 |
| `comfyui-test/shotlib-sage-probe/nodes.py` | 探针节点实现（零依赖，只用标准库 + ComfyUI 自带模块） |
| `comfyui-test/shotlib-sage-probe/README.md` | 部署/验证/回滚说明 |
| `backend/.../comfyui/comfyui-sage.ts` | 平台侧探测：`parseSageBackend` / `probeSageBackend` / `getCachedSageBackend` / `describeSageBackend` / `isSageAccelVariant` |
| `backend/.../comfyui/comfyui-video.sage.spec.ts` | 契约 spec（21 例） |

### 修改

| 文件 | 改动 |
| --- | --- |
| `backend/.../comfyui/model.json` | 新增 3 个 sage 变体（`sage_accel: true`） |
| `backend/.../comfyui/comfyui-video.adapter.ts` | ①`submit()` 里对 sage 变体探测并打标；②提交响应 `extra.sageBackend`；③`healthCheck()` 顺带探测一次 |
| `backend/.../comfyui/comfyui-video.pika.spec.ts` | Pika 家族白名单加入 3 个 sage 变体（它们与标准版共用帧数公式） |

---

## 五、二次核查

### 5.1 既有功能影响面

| 风险点 | 结论 |
| --- | --- |
| 非 sage 变体的提交路径 | `isSageAccelVariant` 为 false → **不发起任何探测**，零 HTTP 开销、零行为变化 |
| `healthCheck()` 改动 | 只在 `/system_stats` 成功时**追加**一次探测（失败被 catch 吞掉），健康判定逻辑未变 |
| 探测失败 | 全部降级 `unknown`，**不抛错、不阻断提交**（提交路径必须绝不被探测拖累） |
| 60 秒缓存 | 首次提交多一次约毫秒级 HTTP（`/object_info` 不占队列），之后 60 秒内零开销 |
| 并发探测 | `inflight` 去重，多请求同时提交只发一次 HTTP |
| 画布/档位/帧数 | sage 变体与标准版**逐项相同**（spec 已锁），出片尺寸与标准版完全对齐 |
| 工作流 | sage 变体指向标准版的**同一份工作流文件**（spec 已锁），不存在"偷偷换工作流" |
| 公共层隔离 | 未改 controller / dto / service / 前端 API 层；全部逻辑在 `providers/comfyui/` 内 |
| 前端 | **零改动**（模型下拉本就按 model.json 的 variants 动态生成，新变体自动出现） |
| 既有 spec | Pika 家族白名单已扩展；其余 20+ 个 comfyui spec 未受影响 |

### 5.2 新功能自身的边界

- **精度**：sage 走 int8 Q·K 量化，逐像素与标准版有差异（余弦 0.99991）
  → 变体描述里已写明「勿用于同种子严格复现场景」
- **4K + sage**：加速**只作用于生成段**；RelayVSR 超分是它自己的像素域模型，
  不走 ComfyUI 的 attention 后端 → 已在描述里写明
- **静默回退**：ComfyUI 内置异常回退（`attention.py:744`），sage 跑挂会自动退回 pytorch
  且任务不失败 → **性能会悄悄掉回原样**，只能靠日志/探针发现（已在描述里提示）
- **包与开关必须同时在/同时不在**：只装 `sageattention` 不开开关 → ComfyUI `exit(-1)` 起不来

---

## 六、验证结果

| 项 | 结果 |
| --- | --- |
| 后端 `tsc --noEmit -p tsconfig.build.json` | **EXIT=0** |
| 后端全量 jest | **69 suite / 1013 test 全通过**（含新增 sage spec 21 例 + 4K spec） |
| comfyui 厂商 jest | **24 suite / 429 test 全通过** |
| `model.json` JSON 合法性 + 变体 id 唯一性 | 通过（22 个变体，3 个带 `sage_accel`） |
| 探针节点 Python 语法 | `py_compile` 通过（类/方法结构已核对） |
| dist 产物 | `model.json` 已补拷；`comfyui-sage.js` 已编译；三个 sage 变体自愈查找命中、工作流选择正确 |
| `/object_info` 下发规则 | 服务器实测确认（STRING default 一定下发 / COMBO 只下发 options）→ 探针节点载体据此设计 |

---

## 七、需要你在服务器侧做的两件事

### ① 部署探针节点（一次性）

```bash
cp -r shotlib-sage-probe /opt/ComfyUI/custom_nodes/
bash /opt/run-comfyui.sh restart        # 队列非空会拒绝重启,等队列空
curl -s http://127.0.0.1:8800/object_info/ShotLibSageProbe | python3 -m json.tool
```

未部署时平台侧**不会报错**，只是日志里显示「sage 状态未知(探针未部署)」。

### ② 开启 sage（真正的加速开关）

```bash
/opt/venv-comfy/bin/pip install --no-deps sageattention==1.0.6   # 若未装
bash /opt/sage/scripts/sage-toggle.sh on                          # 要求队列为空,会重启 ComfyUI
```

开启后，探针的 `status.default` 会变成 `backend=sage; sageattention=1.0.6`，
平台侧提交日志即打印「当前 attention 后端 = sage」。

> ⚠️ 包与开关必须同时在/同时不在：只装包不开关 → ComfyUI 启动时 `exit(-1)`。
> ⚠️ 开关会**重启 ComfyUI**（中断当时在跑的任务），务必等队列空。

---

## 八、遗留项

- [ ] 生产空窗期做 A/B：同种子（换种子避免 ComfyUI 节点缓存秒回），
      pytorch vs sage 各跑一条，测真实整体加速比并比对画质
- [ ] 若 A/B 收益显著，考虑把 sage 设为**常开全局**（此时三个变体的差异只剩标注意义，
      可保留用于 A/B 对照分组）
- [ ] 若将来 ComfyUI 提供 per-request 的 attention 后端选择 API，
      可把 `sage_accel` 从"标注"升级为"真正按请求切换"（`comfyui-sage.ts` 的探测层已就位）
- [ ] 未做 FL2V + 4K 的组合变体（4K 目前只有 R2V）
