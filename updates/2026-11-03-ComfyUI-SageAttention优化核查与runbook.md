# 2026-11-03 ComfyUI H3 720p 生成速度优化核查 + SageAttention runbook

## 背景

用户反馈:生产环境 H3 生成 15s/720p 视频约 30 分钟,社区存在多种优化方案
(cu130 硬件反量化、SageAttention、T8 双时钟 turbo 采样、TE-Speed-MiniMaxH3、
导演台插件、H3ReferenceSuite),要求核查当前链路有无优化空间,硬约束是**画质不能大幅降低**。

## 核查过程(全部只读,未改任何代码)

### 1. 仓库内链路核实

- 生产路径(drama/pilot)实际提交 `minimax-h3-r2v` 标准档(20 步),与用户界面所选
  档位无关:`workflowStore.episode.ts:256`、`workflowStore.ts:318`、`EpisodeGenerate.tsx:249`
  均有 2026-10-29 build 库 69 条任务全落标准档的实证注释。
- 720p 竖屏实际像素 736×1280(`comfyui-shared.ts` RESOLUTION_BASE 按画幅缩放);
  时长→帧数走 H3 网格 17k+5(`comfyui-workflow.ts:52`)。
- 仓库已有 `minimax-h3-r2v-turbo`(4步)/`minimax-h3-r2v-optimized`(8步蒸馏 v1.1)
  两档变体,但生产路径不走。

### 2. 方案筛选(用户确认蒸馏档画质大降后)

| 方案 | 判定 | 理由 |
|---|---|---|
| 4步/8步蒸馏档、T8双时钟采样 | ❌ 划掉 | 用户已实测画质大幅降低,且 T8 同样改画质分布 |
| 降分辨率/降帧数 | ❌ 划掉 | 业务不允许 |
| 内存扩容 | ⚪️ 降级 | profiling 后证明杂项仅 ~2 分钟/任务,不构成主瓶颈 |
| cu130 硬件反量化 | ⚪️ 忽略 | 面向 Blackwell,4090 是 Ada,收益存疑 |
| 导演台/H3ReferenceSuite | ⚪️ 无关 | 画质/一致性方案,不加速 |
| **SageAttention** | ✅ 首选 | 只换 attention kernel,模型/步数/分辨率不动 |
| 参考图降载(9→5/6) | 🟡 备选 |  profiling 证实贡献 ~2.3× s/it,但动 IR 一致性契约,需业务 A/B |

### 3. 服务器 profiling(用户在 ComfyUI 服务器只读采集)

- `/history` 拉取实际任务参数:736×1280 竖屏、length 294(12s)、20 步、9 张参考图。
- tmux 日志拆解:`20/20 [25:32, 76.63s/it]`,任务总 27:39 → **采样占 92%,杂项仅 ~2 分钟**。
  修正了本轮初期"swap 抖动是大头"的预判(数据推翻了它)。
- 同机 480p 短任务基线:480×864/length 141/4 参考图 → 6.85 s/it,总 177 秒。
- **定量模型**:s/it 与 尺寸×帧数 成正比(4.7×) × 参考图数成正比(9/4≈2.25×),
  合计 ~10.6× ≈ 实测 11.2×,闭环。76.6 s/it 无异常开销,服务器健康。
- `free -h`:15GiB 内存用 13GiB + swap 用 5.6GiB,存在压力但不在关键路径上。

### 4. 结论

- 现实目标(画质零妥协):SageAttention 预期 27:39 → 16-19 分钟;
  若再 A/B 参考图降载,可探讨压到 10 分钟级。
- 边界风险:若 MiniMaxH3 原生节点绕过 ComfyUI 全局注意力开关,SageAttention 可能不生效,
  以 s/it 实测为唯一验收标准(已写进 runbook 判定线)。

## 交付物

- 新增 `comfyui-test/智星云/SageAttention加速-runbook.md`:安装前核查/安装/启用重启(P9 顺序)/
  同种子重放验收(s/it ≤58 且画质无劣化)/常态化监控/2 分钟回退/安全红线,全程零密钥。
- 本文件。

## 二次核查

- runbook 中所有路径(`/opt/venv-comfy`、`/opt/run-comfyui.sh`、8800 端口、tmux 会话名)
  与 `comfyui-test/智星云/comfyui_new_server_runbook.md` 逐一对齐;
  sed 命令先加后删对称,回退命令经目检步骤兜底。
- 未触碰任何代码、模型、工作流;纯文档交付,无回归面。
- 待验证项(预期在服务器执行 runbook 后获得):同种子 s/it 对比、GPU 占用曲线、画质抽帧对比。

## 真实验证结果

- 待跑:runbook 第 4 节验收后回填(基线 76.6 s/it / 27:39,任务 id dcfc16c0-2179-480f-bdba-a55eaa1522bf)。
