# IR direct 台词治理 — 服务器部署与回滚执行文档

> 适用：远程 sidecar 已应用过初版“末尾锁定台词清单”补丁。此次为主仓库深查后的完整版本，增加幂等、语言协议、多行空白和嵌套提取修复。
>
> **远程实际文件可能与我方文档存在差异。部署前必须先审查 diff 并备份，禁止直接覆盖未知改动。**

## 1. 主仓库权威文件

```text
backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/ir-sidecar.py
backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/test_ir_sidecar_dialogue.py
```

部署时使用**完整文件替换**，不要再机械执行旧版“新增函数/新增调用点”补丁，否则会产生两份注入逻辑。

本版本行为：

- 从最后一个含 `【原始提示词】` 的用户文本提取锁定台词；
- 只从哨兵前的原 prompt 提取，旧清单中的 `<d>` 不会被二次提取；
- 每次以“原文 + 一份清单”重建，重复执行结果不变；
- 语言与 Nest 对齐：11 种英文 canonical 标签 + 中文别名；未知语言不进入清单；
- 去 `<Picture N>` 后，所有连续空白（含单换行/tab）归一为单空格；
- 跳过已识别 `<d>` 区间内的 brace，避免嵌套重复提取；
- system、图片 part、URL、temperature、seed、max_tokens 不变；
- 不修改模型返回，不放宽 Nest 校验，不做自动中文替换。

日志形态：

```text
[ir-write] locked_dialogue_guard action=injected count=3
[ir-write] locked_dialogue_guard action=already_present count=3
[ir-write] locked_dialogue_guard action=no_dialogue count=0
[ir-write] locked_dialogue_guard action=removed_stale count=0
```

## 2. 部署前：取得远程现状并备份

在 IR 专机执行：

```bash
export IR_HOME=/root/sj-fs/openh3
export TS=$(date +%Y%m%d-%H%M%S)

cp "$IR_HOME/sidecar/ir-sidecar.py" \
  "$IR_HOME/sidecar/ir-sidecar.py.bak-$TS-dialogue-guard"

sha256sum "$IR_HOME/sidecar/ir-sidecar.py"
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

将远程当前文件或 diff 与主仓库版本比较。重点确认：

1. 是否有人工额外改动；
2. `inject_locked_dialogue_guard` 和调用点是否只有一份；
3. 远程清单标题是否仍为 `【锁定台词——最高优先级,输出前逐句核对】`；
4. 是否存在尚未回传主仓库的修复。

**发现未审查差异时先停止部署并回传，不得覆盖。**

## 3. 本地/服务器纯函数验证

上传完整 `ir-sidecar.py` 和 `test_ir_sidecar_dialogue.py` 到 `$IR_HOME/sidecar/` 后，先不重启：

```bash
cd "$IR_HOME/sidecar"
python -m py_compile ir-sidecar.py test_ir_sidecar_dialogue.py
python -m unittest -v test_ir_sidecar_dialogue.py
```

测试必须全部通过，覆盖：

- 二次执行和预置旧清单不重复注入；
- 中文标点、语言映射、未知语言；
- 多行空白、嵌套 brace、Picture 清理；
- 无台词消息逐字节不变；
- system 与图片 part 不变。

测试失败不得部署。

## 4. 只重启 sidecar

不要重启 vLLM，不操作 ComfyUI。

```bash
export IR_HOME=/root/sj-fs/openh3
source "$IR_HOME/venv/h3ir/bin/activate"

pgrep -af 'ir-sidecar.py'
# 仅 kill 上一步确认的 sidecar PID,不要杀 vLLM
kill <旧 sidecar PID>

VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python "$IR_HOME/sidecar/ir-sidecar.py" --host 0.0.0.0 --port 8080 \
  > "$IR_HOME/logs/ir-sidecar.log" 2>&1 &

sleep 3
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

若实际由 systemd/supervisor 管理，使用对应方式重启，避免重复进程。健康检查必须 `ok:true` 且 `models:["vl"]`。

## 5. stable 联合验收

先单独点“重新 IR 优化”，不要直接跑整批视频。

至少覆盖：

1. `下午三点，门给你们留着。敢来就行。` 等单句中文标点；
2. 三句以上复杂多镜头；
3. 无台词片段；
4. 同一复杂片段连续 3 次。

检查：

- sidecar 每个 HTTP attempt 只出现一次注入日志；
- 清单只有一份，输出没有 `[DIALOGUE-N]`；
- Nest `[IR台词指标]` 成功稿满足：
  `verbatim=locked、missing=0、duplicate=0、markerLeak=0、accepted=true`；
- 正常返回的持续坏稿只运行 IR 内部预算次数，随后 references Bull release→discard，不出现第二轮 Bull 提交；
- 网络/429/5xx 不携带 `unrecoverable`，保持原重试；
- 外层 300 秒硬超时是独立既有边界，不计入“正常返回校验失败”的预算验收。

## 6. 回滚

出现以下任一情况立即回滚：

- 无台词请求行为变化；
- 清单重复、正常台词被误拒；
- 普通网络错误不再重试；
- Bull 取消、退款、pending 或并发租约异常；
- IR 出片质量下降。

远程 sidecar 回滚：

```bash
export IR_HOME=/root/sj-fs/openh3
cp "$IR_HOME/sidecar/ir-sidecar.py.bak-<部署时TS>-dialogue-guard" \
  "$IR_HOME/sidecar/ir-sidecar.py"
# 按 §4 只重启 sidecar,再检查 /health
```

主仓库回滚使用实施前文件快照，不使用 `git stash`，避免影响其他未提交改动。

回滚后保留 sidecar 日志、Nest `[IR台词指标]` 和失败全文重新归因，不能用放宽校验掩盖问题。

## 7. 完成反馈

服务器端 AI 必须返回：

1. 部署前备份路径与远程 diff 审查结果；
2. `py_compile`、unittest 输出；
3. `/health` 与新 PID；
4. 每个验收片段的注入日志和 Nest 指标；
5. 成功/失败真实结果，不能把“重启成功”当成“修复有效”。
