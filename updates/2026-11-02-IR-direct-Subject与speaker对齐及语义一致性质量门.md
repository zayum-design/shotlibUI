# 2026-11-02 IR direct Subject/speaker 对齐与语义一致性质量门

## 背景与定位

dev 环境当前为 `MINIMAXH3_IR_BACKEND=openh3`、`MINIMAXH3_IR_OPENH3_MODE=direct`。赌场片段出现五类问题：角色 Subject 与 speaker 编号错位、独立画外音漏识别、sitcom 只剩风格标签、高饱和源被写成 desaturated、牌面未露却写成 reveal numbers。

真实日志定位：

- `backend/logs/dev/api/2026-11-2/10-41.log:14714`：`locked=4 verbatim=4 voiceover=0 accepted=true`，说明 `{请开牌。}（画外音…）` 未被提取为画外音，现有 VO 质量门整组未启动。
- 同日志完整坏稿显示：荷一官写成 `He Yiguan (S1)`，苏一福写成 `Su Yifu (S3)`，林一宸写成 `Lin Yichen (S2)`；输出全局风格照抄官方示例 `desaturated color palette`；Shot 4 又写 `reveal the numbers`。
- 同日志 `[spliceSupplementaryBlocks] 表演质量块=有`，确认通用表演块最终提交链路未丢，不能再修出口补挂。

关键契约：`<Subject N>` 是视觉实体，`(Sx)` 是声源；本项目独立画外音必须 `Sx > max(Subject)`。本例 4 个 Subject，独立“请开牌”应使用 `(S5)`，不是 `(S4)`。

## 方案

采用“direct 专属提示词护栏 + 高信号输出质量门 + 现有三次重采样”。不修改 sidecar 输出，不人工改稿，不改公共 controller/DTO/前端；skill/official 默认行为保持原样。

## 逐文件改动

### `backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.ts`

- `detectVoiceover` 增加台词结束位置参数。
- 识别紧邻台词后的短括号注记，如 `{请开牌。}（画外音，短促，一字一顿）`。
- 只有括号内明确含“画外音/off-screen/voiceover”才标记；普通 `(音量提高)`、`(短促)` 不误判。
- `<d>` 与 `{}` 两种台词格式统一传入结束位置；不扫描后续动作句，避免串扰。

### `backend/src/apps/portal/creator/shared/providers/comfyui/h3-skill/prompt-builder.ts`

- `buildH3SkillSystemPrompt` 增加可选 `extraOverlayFile`。
- 缺省调用（skill/官方兼容路径）完全保持旧提示词；仅传入额外 overlay 时才追加。

### 新增 `backend/src/apps/portal/creator/shared/providers/comfyui/h3-skill/overlay-direct-semantics.md`

direct 专属护栏，追加在 direct system prompt 末尾：

- Subject 与 speaker 是两套编号，禁止按发言顺序重排 Subject。
- 人物首次具名出现写 `<Subject N>, Name`；说话写 `<Subject N> (Sx), Name`；具名时必须与正确 Subject 紧邻同现。
- 赌场正确映射：荷一官 `<Subject 2> (S1)`、苏一福 `<Subject 4> (S2)`、林一宸 `<Subject 3> (S3)`；独立画外音 `(S5)`。
- 每个 Shot 保留具体动作对象、微表情起止、重心/手势弧线、听者与旁观者反应；sitcom 必须落实为可见滑稽动作/巧合/反应，不能只保留风格词。
- 源提示词是风格、布光、色彩和视觉事实唯一事实源；官方示例不得反向污染。
- 源文明确高饱和时不得写全局 desaturated/low-saturation。
- 源分镜要求牌面未露时，结束帧不得显示数字、点数、花色或提前开牌结果。

### `backend/src/apps/portal/creator/shared/providers/comfyui/h3-output-quality.ts`

- `H3OutputQualityOptions` 增加可选 `sourcePrompt`；仅 direct 生产调用传入，skill/旧调用零变化。
- metrics 新增：`subjectInvalidCount`、`speakerInvalidCount`、`semanticInvalidCount`、`semanticSkipCount`。
- 解析 `subject_definitions` 中明确的中英双语角色名（如 `He Yiguan (荷一官)`）建立别名索引；不猜拼音、不按图片顺序推断身份，歧义别名跳过并记录原因。
- 校验 `detailed_description` 中每名角色的首次具名引用必须有正确 `<Subject N>` 紧邻绑定；台词内容先掩码，不把台词中的称呼当视觉引用。
- 从输出自身 `<Subject N> (Sx)` / 具名说话子句还原可见声源；按实际台词顺序要求 S1/S2/S3 递增、同角色复用、不同角色不共用；环境 Subject 不得作为普通说话人。
- 保留现有独立画外音 `Sx > max(Subject)` 与三重锚定规则，不放宽。
- 源语义检查：
  - 源明确“画面高饱和”而全局 opening 写 desaturated/low-saturation 时拒收；
  - 同一全局 opening 同时写低饱和与高饱和时拒收；
  - 源分镜明确“点数未露/牌面不可辨认”时，对应输出 Shot 明确 `reveal numbers/ranks/values` 或“点数已可见”时拒收；`without revealing`、`stop` 等否定语境不误杀。

### `backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-direct.ts`

- `inspectOpenH3DirectOutput` / `validateOpenH3DirectOutput` 末尾增加可选 `sourcePrompt`，保持旧调用兼容。
- `buildOpenH3DirectMessages` 传入 `overlay-direct-semantics.md`。

### `backend/src/apps/portal/creator/shared/providers/comfyui/minimaxh3-ir.service.ts`

- `callOpenH3DirectOnce` 将 `inputs.prompt` 传入质量门。
- `[IR台词指标]` 日志新增 `subjectBad/speakerBad/semanticBad/semanticSkip` 与跳过原因。
- 缓存签名拆分为 direct 专属版本：`openh3 + direct` 使用 `v5-direct`，official/skill 继续使用 `v4`，避免跨后端无谓整体失效。
- 旧 direct 成功坏稿缓存会在下次使用时懒重算一次；不手工清表。
- 保留现有 Picture>9 越界治理、三次重试、错误协议与表演块出口补挂。

## 测试与验证

新增/更新：

- `openh3-client.spec.ts`：后缀画外音识别、普通 delivery 注记不误判。
- `h3-output-quality.spec.ts`：四 Subject 赌场合法样例通过；真实坏稿回放命中 Subject 缺失、speaker 顺序、VO S5 防代说、高饱和反转、牌面 reveal；局部高饱和对象与后续纯 Subject 引用不误杀。
- `openh3-direct.spec.ts`：direct overlay 存在、sourcePrompt 可选透传、metrics 新字段。
- `minimaxh3-ir.cache-v4.spec.ts`：direct 独立 `v5-direct` 签名与 official/skill `v4` 公式隔离。
- 新增 `minimaxh3-ir.splice.spec.ts`：纯 IR 详情不存表演块，最终提交恰好补挂一次；已含时不重复补挂。

已运行：

- `npx jest src/apps/portal/creator/shared/providers/comfyui --runInBand`：**7 suites / 132 tests 全部通过**。
- `python3 -m pytest test_ir_sidecar_dialogue.py -q`：**12 passed**。
- `npx tsc --noEmit --pretty false`：仓库存在既有无关类型错误；本次修改文件经定向 grep 确认无新增 TypeScript 错误。

## 二次核查

- grep 全部 `inspectH3OutputQuality` / `inspectOpenH3DirectOutput` / `validateOpenH3DirectOutput` 调用方：skill 旧调用未传 `sourcePrompt`，行为不变。
- 公共 controller / DTO / adapter / 前端 API 零改动。
- sidecar 只消费权威 `dialogue` 元数据，不改模型输出；本次未修改 sidecar 协议。
- 保留当前工作区既有未提交改动（Picture>9 治理、sidecar 旧协议清理、相关文档），未覆盖。

## 部署与回滚

- `overlay-direct-semantics.md` 匹配既有 `nest-cli*.json` 的 `h3-skill/*.md` assets 规则，需重新编译后端产物后重启 dev。
- 回滚：移除 direct overlay 参数、sourcePrompt 传参与 `v5-direct` 版本即可；旧 direct 缓存行会因签名回退恢复命中。

## 待用户实测

请重启 dev 后端后用同一赌场片段重新生成，重点看日志：

- `subjectBad=0 speakerBad=0 semanticBad=0`
- 独立画外音为 `(S5)` 且满足全员闭嘴/声源/soundscape。
- Subject 映射为荷 `<Subject 2>`、苏 `<Subject 4>`、林 `<Subject 3>`。
- sitcom 具体表演/旁观者反应是否改善；此项最终仍需看真实出片，文本质量门不能保证喜剧效果本身。
