# 新增 h3c 本地推理厂商 —— h3.c 命令行 MiniMax-H3 参考生视频(r2v)

日期:2026-11-10
类型:新功能

---

## 一、定位与背景

用户请求:`/Volumes/Python/h3.c/` 也是视频生成的,新增一个 `h3c` 厂商,用 `/Volumes/Python/h3.c/MiniMax-H3` 生成视频。

经 `AskUserQuestion` 澄清:
- **变体范围**:只做 r2v(参考生视频),不做 t2v 文生视频 / fl2v 首尾帧。
- **档位数量**:标准 + 快速 + 高清三档。

`h3.c` 是 antirez 开发的 MiniMax H3 **原生 Apple Metal 推理引擎**(`h3` 二进制 + `MiniMax-H3` 模型目录),**不是 HTTP 服务**,而是本地阻塞命令,单视频几分钟~几十分钟。这与仓库里所有 HTTP 厂商(moonshot/minimaxi/aliyun/comfyui…)有本质区别,故适配器必须走「spawn 子进程 + query 轮询退出码」模型,而非 HTTP submit/query。

关键事实源:`/Volumes/Python/h3.c/README_CN.md` + `main.c` 源码(本次开发反复对照,避免臆测 CLI)。

---

## 二、方案总览

| 环节 | 决策 |
|---|---|
| 任务模型 | 异步子进程:submit 下载参考图 → `spawn(h3, args)` → 立即返回 taskId(PENDING);query 轮询子进程退出码 + 输出文件是否存在;cancel kill 进程 |
| 产物路径 | 落盘 `process.cwd()/uploads/h3c/<taskId>.mp4`(与既有上传功能 `fetchAssetBuffer` 的 `cwd/uploads` 约定一致),返回相对 URL `/uploads/h3c/<taskId>.mp4`,前端经静态服务访问;参考图经 `fetchAssetBuffer` 下载(本站 URL 读磁盘,外网 URL 走 SSRF 防护) |
| 尺寸 | 只提供 h3.c 真实支持的两档:短边 480(标准)/短边 768(原生上限),**不复用 ComfyUI 阶梯**(见下方二次核查) |
| 复用参数 | 只用 `--reuse`(标准 2 / 快速 3 / 高清 1),**弃用 `--core-reuse`**(二者互斥) |
| 时长 | 按 MPS attention 上限钳制:480p 1~3 秒(默认 2),768p 1~2 秒(默认 2) |
| 注册 | 静态编译期注册(ai.module + adapter-init),model.json 由 ModelConfigService 自动扫描 `providers/h3c/` 发现,**无需** `CREATOR_EXTRA_MODEL_CONFIG_DIRS` |
| 前端 | 无需改动(模型清单自动来自 model.json enabled 变体 + ModelRouter) |

---

## 三、逐文件改动

### 新增 4 个文件(均位于 `backend/src/apps/portal/creator/shared/providers/h3c/`)

1. **`model.json`** —— 三档 r2v 变体,均 `enabled: true` / `type: "video"` / `priceType: "free"` / `concurrent_limit: 1`;顶层 `referenceNoteStyle: "indexed"`、`config.proxyDefault: false`。
   - `h3c-r2v`(标准,recommended):steps 20 / reuse 2 / layers 45,duration 1~3(默认 2),resolutions `["480p","768p"]`。
   - `h3c-r2v-fast`(快速):steps 8 / reuse 3 / layers 40,duration 1~3(默认 2),resolutions `["480p"]`。
   - `h3c-r2v-hd`(高清):steps 40 / reuse 1 / layers 50,`polling_timeout_ms: 28800000`,duration 1~2(默认 2),resolutions `["768p"]`。

2. **`h3c-error.parser.ts`** —— 最小错误解析器:h3c 是本地进程无 HTTP,`parseBusinessError` 恒返回 null,失败信息由 adapter 从子进程 stderr 提取后直接抛 ModelException。

3. **`h3c-size.ts`** —— 尺寸映射。含 `STANDARD_ASPECT`(短边 480,如 16:9→864×480)与 `HD_ASPECT`(短边 768,如 16:9→1344×768)两张表,全部 32 对齐、乘积 ≤ 768×1344;`resolveH3CSize(ratio, resolution)` 仅认 `768p` 落原生画布,其余档位(含 720p/1080p)一律回退短边 480 防超限。

4. **`h3c-video.adapter.ts`** —— `H3CVideoAdapter extends BaseAdapter`。
   - `config`:modelId `h3c-video` / modelType video / `capabilities [VIDEO_GENERATION, ASYNC_TASK]` / `isAsync true` / `pollingMode CLIENT_SIDE`。
   - `doInitialize`:读 `H3C_BINARY_PATH`(默认 `/Volumes/Python/h3.c/h3`)、`H3C_MODEL_DIR`(默认 `/Volumes/Python/h3.c/MiniMax-H3`);加载 model.json 变体到 `variantTuning`;环境缺失则 `config.enabled = false`。
   - `submit`:变体/环境校验 → prompt 非空校验 → `pruneFinished()` 回收 + `countRunning()` 并发兜底(同刻只 1 任务)→ 下载参考图(≤9)/参考视频(≤3)到 `os.tmpdir()` → `mkdirSync(cwd/uploads/h3c)` → `buildArgs`(含 `-o outputPath`)→ `spawn` → 存 record(proc/stdoutTail/stderrTail/exitCode/finishedAt/tempDir),监听 stdout/stderr data(尾部截 8000 字节)、error、close → 返回 PENDING。
   - `query`:无 record 时按产物文件是否存在回退(服务重启后);`finishedAt === null` → RUNNING;`exitCode === 0` 且产物存在 → COMPLETED + urls;否则 FAILED + stderrTail;完成后 `cleanupTempDir` + `tasks.delete`。
   - `cancel`:SIGTERM kill + 清 tempDir。
   - `buildArgs`:`-d modelDir -p prompt --width/--height/--seconds/--steps/--reuse/--layers/--seed --use-slower-row-major-attention-output -o outputPath` + `--ref-image`×N + `--ref-video`×N。
   - `convertReferenceMarks`:`[图N]/[图片N]→<Picture N>`、`[视频N]→<Video N>`(对齐前端方括号标记 → h3.c Ref2VA 尖括号标签)。
   - `clampDuration(raw, hd)`:480p 钳 1~3、768p 钳 1~2。

### 修改 2 个文件(注册接线)

5. **`backend/src/apps/portal/creator/shared/ai/ai.module.ts`** —— 导入 `H3CVideoAdapter`,加入 providers + exports。

6. **`backend/src/apps/portal/creator/shared/ai/application/adapter-init.service.ts`** —— 构造函数注入 `h3cVideoAdapter`(suno 之后),加入 `onModuleInit` 的 adapters 数组。

### 修改 1 个文件(文档)

7. **`.env.example`** —— 新增 `H3C_BINARY_PATH` / `H3C_MODEL_DIR` 说明块(均带本机默认值兜底)。

---

## 四、二次核查(铁律:零回归才交付)

### 4.1 逐风险点评估(发现并修复的硬伤)

| 风险 | 初版问题 | 修复 |
|---|---|---|
| **尺寸超限(致命)** | 初版沿用 comfyui-shared 阶梯(960×544/1248×704/1920×1088);但 h3.c 是 768p 模型,乘积上限 768×1344,1920×1088=2088960 超标一倍必崩 | 重写 `h3c-size.ts`,只用 480p/768p 两档真实画布 |
| **`--reuse` 与 `--core-reuse` 互斥** | model.json 每档同时设 reuse + coreReuse,buildArgs 同时传两者;README 明确「互斥,后出现生效」→ reuse 被 core-reuse 覆盖失效 | 弃用 coreReuse,只保留 reuse |
| **时长超出 MPS 上限** | 初版 clampDuration 4~15 秒;README 实测 864×480 仅 2~3 秒(4 秒崩) | 钳 480p 1~3、768p 1~2,默认 2 |
| **参考标记未转换** | 前端产出 `[图N]/[图片N]/[视频N]`,h3.c 要求 `<Picture N>/<Video N>`;初版直接透传 → 参考图不会被引用 | 新增 `convertReferenceMarks` 转换 |
| **`-o` 输出路径缺失** | 初版 buildArgs 无 `-o outputPath`,h3 会输出到默认 `outputs/h3.mp4`,query 永远找不到产物 | 先算 outputPath 再传给 buildArgs,加 `-o` |
| **seed 空串锁 0** | 初版 `Number(params.seed)!==null` 恒真,`''`→seed 0 | 改为 `seedRaw!=='' && isFinite` 才取整,否则随机 |
| **内存泄漏** | 任务完成后 record 未回收 | query 完成即 `tasks.delete` + submit 前 `pruneFinished` |

### 4.2 类型/链路核对(逐一对齐源码)

- `BaseAdapter` 抽象方法签名(`submit?/query?/cancel?/process/transformRequest/transformResponse/createErrorParser`、`buildSuccessResponse`)—— 全部匹配 `model-adapter.type.ts` / `base.adapter.ts`。
- `UnifiedModelRequest.input.text/referenceImageUrls/referenceVideoUrls`、`parameters` —— 匹配 `unified-request.type.ts`。
- `fetchAssetBuffer(url, ownBaseUrl, { timeoutMs, maxSizeBytes })` 返回 `Promise<Buffer>` —— 匹配 `asset-fetch.util.ts` / `safe-fetch.util.ts`。
- `ModelException(message, code, statusCode, retryable)` —— 匹配。
- `TaskStatus.{PENDING,RUNNING,COMPLETED,FAILED}`、`HealthStatus`、`ModelCapability.{VIDEO_GENERATION,ASYNC_TASK}`、`PollingMode.CLIENT_SIDE` —— 匹配 `task-status.enum.ts`。
- 注册链路:`adapter.config.variants`(doInitialize 加载)→ `registerAdapter` 把每个 enabled variant.id 映射到 adapter → `resolveAdapter('h3c-r2v')` 命中 → `modelSDK.submit` → `modelRouter.executeAsync` → `adapter.submit`;前端轮询 → `modelSDK.query` → `queryAsyncTask` → `adapter.query`。
- `H3CErrorParser` 实现 `BaseErrorParser` 的 `providerName`(abstract readonly)+ `parseBusinessError`(abstract)—— 匹配。
- model.json 自动发现:`ModelConfigService` 扫描 `providers/*/model.json`,h3c 无需额外 env。
- nest-cli assets:`providers/**/model.json` 已覆盖,编译后落到 `dist/src/.../providers/h3c/model.json`,`locateModelJson` 三候选路径均命中。

### 4.3 CLI 参数对照 h3.c 源码(main.c)

`-d/--model-dir`、`-p/--prompt`、`-o/--output`、`--width/--height/--seconds/--steps/--reuse/--layers/--seed/--ref-image/--ref-video/--use-slower-row-major-attention-output` 全部在 `main.c` 的 `getopt_long` options 表中确认存在且语义一致。`--ref-image` 最多 9 张、参考输入总计最多 12 个,submit 里 `slice(0,9)` + `slice(0,3)` 符合。

---

## 五、验证结果(如实说明)

1. **TypeScript 编译检查**(`npx tsc --noEmit -p tsconfig.json`):**h3c 相关文件零编译错误**。输出中仅有的报错均为仓库既有的 `.spec.ts` 测试文件(project-sync.service.spec / base.adapter.stream-resume.spec / ai-job.processor.ir-error.spec / minimaxh3-ir.force-reprocess.spec),与本改动无关。
2. **影响面**:新增 4 文件 + 修改 ai.module / adapter-init / .env.example 三处接线,**未改动任何公共层接口**(controller/dto/service/model-router/model-sdk/前端 API 层零改动),符合「厂商隔离」铁律。h3c 逻辑完全收敛在 `providers/h3c/` 内,厂商行为(尺寸/时长/复用/标记转换)由厂商层自识别。
3. **未实际运行生成**:h3.c 单视频数分钟~数十分钟且占用本机 GPU,且按约定我不重启前后端服务。真实出片效果、画质与耗时需用户在 dev 环境重启后端后实测(重启后模型清单出现 `[H3C]参考生视频` 三档,提交即 spawn h3 进程)。

---

## 六、遗留与后续可做(非本次范围)

- 长时长(≥4 秒)需降分辨率 512×288 + `--token-reduction` + `--core-reuse`,本次 r2v 首版直接钳短时长未做该分支。
- `--ref-video` 当前带内嵌声音(h3.c 语义);若参考视频仅要动作不要声音,可改 `--ref-silent-video`。
- 单任务并发兜底为进程内 Map,服务重启后不可续跑(已有「产物存在即判完成」的回退,但不可取消已丢句柄的任务)。

---

## 七、实测排障(2026-11-10 补充)

用户 dev 环境首次实测报错:

```
tokenizer 0/1 tokenizer 1/1 h3: cannot compile h3_shaders.metal: The file "h3_shaders.metal" couldn't be opened because there is no such file.
```

**根因**:h3.c 从**工作目录(cwd)**加载 `h3_shaders.metal`(h3_gpu.m:353-354 `shader_source_path ? shader_source_path : "h3_shaders.metal"`,相对路径字面量,无 env 覆盖)。初版 `spawn` 未指定 `cwd`,子进程继承了后端 cwd(`backend/`),该目录下无 shader 文件 → 编译失败。

**修复**:
1. `doInitialize` 对 `H3C_BINARY_PATH`/`H3C_MODEL_DIR` 做 `path.resolve` 归一为绝对路径,并新增 `this.workDir = path.dirname(this.binaryPath)`(即 `/Volumes/Python/h3.c`)。
2. `spawn` options 增加 `cwd: this.workDir`,等价于 README 的 `cd /Volumes/Python/h3.c && ./h3`。

产物路径(`-o`)、参考图临时文件、模型目录(`-d`)均为绝对路径,不受 cwd 变化影响,其余行为零改动。

---

## 八、真实进度透传(2026-11-11 补充)

用户问「如何查看生成真实进度」。初版只把 h3.c 的 stderr 进度(格式 `\r%-25s %4d/%-4d`,如 `denoise 12/20`)收进内存尾部 `stderrTail`,既不打日志也不透传前端——运行中前端只能看到 `RUNNING + elapsedSeconds`。

本次加两处:
1. **实时日志**:`proc.stderr` data 监听里解析最新阶段进度,变化时打一条 `[H3CVideoAdapter] 进度 taskId=... denoise 12/20`,排障 `tail -f` 即可追踪真实去噪步数。
2. **query 透传**:RUNNING 分支从 stderrTail 解析 `{phase, completed, total}` 放进 `extra.progress`,前端轮询可显示「去噪 12/20」。

实现要点:
- 新增 `parseProgress(tail)`:取 stderr 尾部最后一次出现的「阶段名 + completed/total」即最新进度。
- `H3CTaskRecord` 增 `lastProgressKey` 字段,变化才打日志,避免每 chunk 刷屏。
- 复用同一 `parseProgress` 于日志与 query,进度口径一致。

格式实锤(2026-11-11 用户实测补充):
- 源码 `h3_cli.c:122` 唯一进度打印 `fprintf(stderr, "\r%-25s %4d/%-4d", phase, completed, total)`——阶段名在前、同阶段 `\r` 覆盖、切阶段换行;阶段名除 tokenizer / text encoder / denoise / video VAE load 外还有 **`Qwen vision`**(参考图视觉编码,每张 27 步)。
- 用户实测贴出的形态 `18/27 Qwen vision`(数字在前)实为 `\r` 折叠/终端折行的视觉错乱,真实字节仍是阶段名在前。
- 为不赌方向,`parseProgress` 改为**双向兼容**(`phase completed/total` 与 `completed/total phase`),取最后出现的最新进度;阶段名字符类收敛为纯字母+空格(不吞数字)。

二次核查:
- `npx tsc --noEmit` 无 h3c 报错;node 内联对 h3.c 真实 stderr 字节(`\r` 覆盖式)、`\r` 折叠后的数字在前形态、多阶段混合(tokenizer / text encoder / Qwen vision / denoise)逐一验证均取最新值正确。
- 仅改 h3c 厂商层单文件,公共层零改动;`parseProgress` 只读 `record.stderrTail`,`lastProgressKey` 只在 stderr 回调(单线程事件循环)内写,无竞态;无新增内存累积。

前端消费方式(后续可做):轮询 query 响应的 `data.extra.progress`(如 `{phase:'denoise', completed:12, total:20}`),映射为「去噪 12/20」展示;本次未改前端,透传数据已就绪。
