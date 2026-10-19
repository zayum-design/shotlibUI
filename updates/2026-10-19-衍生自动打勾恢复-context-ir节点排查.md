# 2026-10-19 衍生自动打勾恢复 + ComfyUI Context-IR 节点排查

## 问题一:剧本分解后关联片段不再自动打勾「衍生」

### 排查过程

用户反馈「片段分解返回全部没有片段衍生打勾;原来分解时关联片段会自动打勾,核验修改里也有核验」。

全链路核查发现**代码完好**:

1. 提示词 `EPISODE_GENERATION.md` 第 10 条 + 自检清单第 13 条,自首提交(114b934)起就要求 LLM 输出 `continuesFromPrevious`;
2. 后端 `ai-model.service.ts` `enrichEpisodes` 有转换 `isDerivative: index > 0 && ep.continuesFromPrevious === true`,同步与流式端点(episodes.controller.ts:384 → finalizeGeneratedEpisodes)共用;
3. 前端 `workflowStore.episode.ts` 用 `...ep` 展开,字段不丢。

**数据库实况**(shotlib_oss):
- 10:28:38 分解的 20 个片段全部 `isDerivative=false`(字段存在,说明转换执行了——是 LLM 全部没输出 true,或输出字符串 `"true"` 被严格 `===` 挡掉);
- 10:20 经「校验修改」新增的 5 个片段 `isDerivative` 字段整个缺失——`applyEpisodePromptChanges` add 分支从不构建该字段,且 `EPISODE_PROMPT_MODIFY.md`/`EPISODE_PROMPT_REVIEW.md` 从未要求 LLM 输出/核验该字段(这就是用户说的「核验修改里也有核验,现在没有了」)。

### 修复

1. **后端 `ai-model.service.ts` enrichEpisodes**:
   - 宽松解析:兼容字符串 `"true"`(部分模型布尔/字符串混用);
   - 诊断日志:逐片段打印 `continuesFromPrevious` 原始值+类型+最终 isDerivative;
   - **同场景兜底**(用户选定):字段完全缺失且非首片段时,比较相邻片段首个 `【场景:X】` 标记,一致→isDerivative=true;LLM 明确输出 false 时尊重模型判断、不兜底;
   - 新增工具函数 `extractSceneMarker`(类前文件级)。
2. **校验/修改链路**:
   - `EPISODE_PROMPT_REVIEW.md`:核验项 14「衍生(延续)标记核验」+ 输出格式逐项检查结果/问题清单补对应行;
   - `EPISODE_PROMPT_MODIFY.md`:新增片段必须输出 `continuesFromPrevious` 布尔字段(输出格式示例同步补);
   - 后端 `buildEpisodePromptListText`:每片段打印 `衍生标记(isDerivative):true/false`,校验端可见现状;
   - 前端 `workflowStore.script.ts`:
     - `reviewEpisodePrompts` 的 `episodePayload` 补 `isDerivative` 字段;
     - `applyEpisodePromptChanges` add 分支:宽松转换 `continuesFromPrevious`,缺失时按同场景兜底(首个新增片段承接最后一个未删除片段,多个新增依次承接前一个),并打判定日志。

### 注意

- `PromptLoaderService` 有内存缓存,nest watch 不监听 .md——改提示词后必须重启后端才能生效(本次 .ts 改动已触发重启,缓存已清)。
- 同场景兜底依赖提示词里出现 `【场景:X】` 标记;分解提示词本身要求 LLM 标注场景,正常都有。

## 问题二:ComfyUI Context-IR 节点「丢失」

### 现象

每次提交告警:「服务器未安装 MiniMaxH3ContextIR 自定义节点(comfyui-nodes/shotlib-h3-context-ir),跳过提示词优化,使用原始提示词」(.dev-old/backend.log 7 连)。

### 排查实锤

远程探测(读 .env COMFYUI_BASE_URL):
- `GET /object_info/MiniMaxH3ContextIR` → HTTP **200 但空 `{}`**(不是 404);
- 全量 object_info 共 989 个类,无任何 shotlib 前缀类(只有官方 `MinimaxHailuo03ContextIRNode`,语义不同不能替代)。

本地 `comfyui-test/shotlib-h3-context-ir/`(与 zip 包 md5 一致):纯标准库、Python 3.12 下导入注册正常;服务器 ComfyUI 0.39.0 + Python 3.12.3 环境兼容。

**结论:节点代码没问题,是服务器侧模块未注册**——`custom_nodes/shotlib-h3-context-ir/` 目录虽在(用户确认),但 ComfyUI 启动时未加载(未重启 / 启动导入失败 / 服务器重建后目录不在扫描路径)。HTTP API 看不到启动日志,属托管平台操作范畴。

### 客户端改进(本次已改)

- `comfyui-api.ts`:`hasClassNode` 拆出 `probeClassNode`(返回 installed + detail:HTTP 状态/响应长度/异常信息);
- `comfyui-video.adapter.ts`:未安装告警附带探测详情——「200 空对象=目录在但启动未注册,需重启 ComfyUI;404=路由不存在」,下次一眼定位。

### 待办(平台侧)

1. 在托管平台**重启 ComfyUI 服务**;
2. 重启后探针验证:`GET /object_info/MiniMaxH3ContextIR` 返回非空即恢复;
3. 仍空 → 看服务器启动日志 `Cannot import`/`Traceback` + shotlib-h3-context-ir,或重传 `comfyui-test/shotlib-h3-context-ir.zip` 解压覆盖后再重启。

## 验证方式

1. 重新「生成片段」→ 后端日志出现逐片段 continuesFromPrevious 诊断行;DB 查同场景连续片段 isDerivative=true;前端片段卡衍生开关自动打勾。
2. 「校验修改」含新增片段 → 新片段带 isDerivative;审阅报告含衍生一致性核验。
3. ComfyUI 重启后提交 turbo-fast 视频 → 后端日志「服务器已安装 MiniMaxH3ContextIR」,工作流含 context_ir 节点。
