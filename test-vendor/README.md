# 模拟 ComfyUI 测试厂商

零依赖的独立 mock 服务器,模拟 ComfyUI 的任务面(/prompt、/history、/queue、
/upload/image、/view、/interrupt),供全链路测试批量生成、停止、占位回写等功能,
不需要真实 GPU 服务器。

## 产物画面(按测试要求)

- **图片**:每次 `/view` 都**实时渲染**一张 PNG,画面显示:
  提交的**提示词**、**生成时间**(提交时刻)、**实时渲染时间**(拉取时刻,两者不同即证明实时渲染)、
  **提交的参考附件地址**(LoadImage/LoadVideo 文件名)、任务号、尺寸
- **视频**:单帧文字视频(h264 mp4,1 帧 ≈ 1 秒),画面内容与图片一致

### 提示词排版(2026-10-20 起)

视频提示词很长(角色前缀 + 分镜时间线,常 500+ 字),改为**先测量后绘制**:

- 先算出底部信息区(提交/渲染时间一行、任务号/尺寸一行、参考附件内联)的精确高度,
  剩余空间全部留给提示词;信息区从原来的 5+ 行压缩为 3 行,字段不丢
- 提示词**自适应字号**:视频从 26px 逐级降到 14px,选「能完整放下」的最大字号;
  图片仍从大号开始降
- 最小字号也放不下时(如 480p 画布 + 超长提示词),按可用行数截断,
  末行标注 `⋯(提示词过长,已截断)`,保证绝不与底部信息重叠
- 720p 及以上分辨率实测可完整显示 500 字级提示词

## 启动

```bash
./test-vendor/start.sh          # 默认端口 8188
./test-vendor/start.sh 8190     # 指定端口
```

后端指向 mock(改 `backend/.env`):

```bash
COMFYUI_BASE_URL=http://127.0.0.1:8188
```

重启后端后,创作页选任意 `[ComfyUI]` 模型生成即可,行为与真实服务器一致
(提交 → 排队 → 轮询 history → /view 拉产物 → 转存 OSS)。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8188` | 监听端口 |
| `MOCK_IMAGE_DELAY_MS` | `6000` | 图片任务"采样"时长 |
| `MOCK_VIDEO_DELAY_MS` | `12000` | 视频任务"采样"时长(任务间另加 0~2s 错开) |
| `MOCK_VIDEO_FRAMES` | `1` | 单帧视频帧数(播放器兼容差可调大,视觉仍是静帧) |
| `MOCK_IR_DELAY_MS` | `4000` | MiniMax Context-IR 任务"优化"时长(真实 20~40s 的加速版) |
| `MOCK_IR_FAIL` | 未设置 | 置 `1` 时 IR 任务直接 `failed`(验证后端失败路径) |
| `MOCK_DATA_DIR` | `./data` | 视频缓存目录(图片不缓存,每次实时渲染) |
| `PYTHON_PATH` / `FFMPEG_PATH` | `python3` / `ffmpeg` | 渲染依赖路径 |

## 与真实 ComfyUI 的行为对齐

- **串行队列**:同真实服务器,任务按提交顺序执行,`/queue` 返回
  `queue_running`(1 个)+ `queue_pending`(其余),未完成任务的 `/history/:id` 返回 404
- **history 结构**:`outputs.save.images`(图片)/ `outputs.save_video.gifs`(视频),
  与 `collectOutputUrls` 的消费方式一致;中断任务 `status_str=error` +
  `execution_interrupted`
- **取消语义**:`POST /interrupt` 中断执行中的任务;`DELETE /history/:id` /
  `POST /history/delete` 删除记录(查询侧据此判"已取消")
- **自定义节点探测**:`/object_info/*` 除 `GetVideoComponents` 外恒 404 —— H3 提示词优化已
  后端本地化(`MinimaxH3IrService`),不再探测/注入 `MiniMaxH3ContextIR` 节点
- **MiniMax Context-IR 模拟**:`POST /v2/h3_context_ir` + `GET /v2/query/video_generation/:id`
  两个端点模拟 MiniMax 协议。把 `COMFYUI_BASE_URL` 与 `MINIMAX_API_BASE` 都指向本 mock
  (任意非空 `MINIMAX_API_KEY` 即可),即可无 Key 验证 H3 本地 IR 全链路:
  提交视频 → 适配器查 `minimaxh3_prompt_cache` 表 → miss 时 mock 4s 后返回
  `[IR优化] 原提示词` → 工作流不再含 `context_ir` 节点

## 文件

- `server.js` — mock 服务器(纯 Node http,无 npm 依赖)
- `render.py` — PIL 实时渲染器(中文提示词,字体自动回退)
- `start.sh` — 启动脚本
- `data/` — 视频缓存(可删,自动生成;不入库)
