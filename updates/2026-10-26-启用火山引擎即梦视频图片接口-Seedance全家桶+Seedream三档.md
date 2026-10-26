# 2026-10-26 启用火山引擎(即梦)视频/图片生成接口——Seedance 2.5+2.0 全家桶 + Seedream 5.0 三档

> 一句话:火山引擎 provider 代码与 API key 早已就位,但 `model.json` 中 4 个视频模型
> (Seedance 系列)与 3 个图片模型(Seedream 系列)的 `enabled` 全部为 false。
> 本次按用户确认全部置 true,视频/图片生成下拉框即出现即梦模型。
> ModelConfigService 每次实时 readFileSync,**无需重启后端**,下次拉取模型列表即生效。

## 改动范围

唯一改动文件:`backend/src/apps/portal/creator/shared/providers/volcengine/model.json`
(7 行 `enabled: false → true`,其余字段零改动,JSON 解析验证通过)。

### 视频模型(4 个全启用)

| 模型 id | 名称 | 时长 | 分辨率 | 720p 单价 | 并发 |
|---|---|---|---|---|---|
| doubao-seedance-2-5-260628 | Seedance 2.5 | 4-30s | 480p-1080p | 1.51 元/秒(17 积分) | 10 |
| doubao-seedance-2-0-260128 | Seedance 2.0 | 4-15s | 480p-4K | 0.99 元/秒(11 积分) | 25 |
| doubao-seedance-2-0-fast-260128 | Seedance 2.0 fast | 4-15s | 480p-720p | 0.80 元/秒(9 积分) | 2 |
| doubao-seedance-2-0-mini-260615 | Seedance 2.0 mini | 4-15s | 480p-720p | 0.50 元/秒(6 积分) | 3 |

- 四者均 `async: true`,任务查询走 `taskQueryUrl + taskQueryPath=/contents/generations/tasks/{taskId}`;
- Seedance 2.5 是唯一支持 30s 长片段的模型(`duration.max=30`),对应前端"片段时长上限 30s"
  选项(episodeMaxDuration);其余 max=15s;
- 均声明 `requires_compliance: true` / `requires_compliance_key: "seedance"`,
  合规检查由 `volcengine-compliance.ts` 在厂商层处理(SEEDANCE_DATA_KEY + asset:// scheme)。

### 图片模型(3 个全启用)

| 模型 id | 名称 | 分辨率档 | 单价 |
|---|---|---|---|
| doubao-seedream-5-0-pro-260628 | Seedream 5.0 pro | 2K/4K | 0.35 元/张(4 积分) |
| doubao-seedream-5-0-260128 | Seedream 5.0 | 2K/3K | 0.25 元/张(3 积分) |
| doubao-seedream-5-0-lite-260128 | Seedream 5.0 lite | 2K/3K | 0.22 元/张(3 积分) |

- 三者参考图上限均为 14 张(`reference_image_max_count`),支持文生图/图生图;
- 尺寸走 `aspect_presets`(1:1/16:9/21:9/4:3/3:2),公共层按像素区间(min/max_pixels)选档。

### 保持关闭(不在本次范围)

- `seed-audio-1.0`(豆包音频生成)、`seed-icl-2-0` / `seed-icl-1.0`(Seed ICL 音色设计)。

## 前置条件核查(均已就位)

| 项 | 状态 |
|---|---|
| provider 代码 | ✅ volcengine/ 目录含 video/image/text/outpaint/tts 全套 adapter + error-parser + prompt.transformer |
| API key | ✅ 三个环境均已配置 `VOLCENGINE_API_KEY`(backend/.env / .env.development / .env.stable) |
| 适配器注册 | ✅ `ai-providers.module.ts` 已有 volcengine 模块 |

## 生效机制(为什么不用重启)

`ModelConfigService.getAllModelConfigs()`(`model-config.service.ts:111`)在每次调用时
实时 `fs.readFileSync` 各 provider 的 model.json,**无进程内缓存**。前端拉取模型列表
(如模型下拉框数据源)走的是这条实时链路,所以 model.json 落盘后下一次请求即返回新清单。

> 注意:`prompt-loader.service.ts` 的叠加层模板有 `promptCache`,与 model.json 无关,
> 不受影响。

## 验证

1. 前端打开视频模型下拉框,应出现 4 个 Seedance 变体;图片模型下拉框应出现 3 个 Seedream 变体;
2. 后端日志(只读)可查 `[ModelConfigService]` 相关或模型列表接口返回;
3. 试生成一条 720p / 5s 的 Seedance 2.0 mini 视频,验证异步任务链路
   (提交→taskId→轮询 `/contents/generations/tasks/{taskId}`→取回视频 URL)。

## 排障指引(后续若模型不生效/调用失败)

1. **下拉框看不到模型** → 确认改的是 `providers/volcengine/model.json` 且 JSON 无语法错
   (启动日志有 `[ModelConfigService] 读取模型配置 volcengine 失败` 则解析挂了);
2. **401/403** → API key 失效或未注入进程(`env 文件优先级陷阱`:先看 lsof 进程实际环境);
3. **429** → 检查 `concurrent_limit`(2.0 fast 仅 2,批量生成时最容易撞),Bull 并发应 ≤ 该值;
4. **提交成功但视频取不回** → 查 taskQuery 链路日志,确认 `taskQueryPath` 的 `{taskId}`
   被正确替换;
5. **合规报错** → Seedance 专属合规检查(volcengine-compliance.ts),报错信息经
   `error-parser.ts` 脱敏(隐藏模型名),看原始日志定位。
