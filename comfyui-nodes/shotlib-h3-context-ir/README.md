# shotlib-h3-context-ir(ComfyUI 自定义节点)

MiniMax H3 **Context-IR 提示词优化**节点:在 ComfyUI 工作流内调用 MiniMax 云端
Context-IR 服务优化提示词,优化结果直接连到 H3 生成节点(`MiniMaxH3ImageToVideo` /
`MiniMaxH3ReferenceToVideo`)的 `prompt` 输入 —— **「先优化、后生成」在服务器端一条
工作流串行完成**,shotlib 后端提交后不再阻塞等待优化轮询。

```
[原始提示词] → MiniMaxH3ContextIR → (optimized_prompt) → H3 生成节点 prompt
```

## 安装

```bash
# 方式一:复制
cp -r comfyui-nodes/shotlib-h3-context-ir <ComfyUI根目录>/custom_nodes/

# 方式二:软链(仓库更新后无需重新复制)
ln -s /path/to/shotlibUI/comfyui-nodes/shotlib-h3-context-ir <ComfyUI根目录>/custom_nodes/shotlib-h3-context-ir
```

重启 ComfyUI 后,访问 `http://<comfyui>/object_info/MiniMaxH3ContextIR`
能返回节点信息即安装成功。

## API Key

优先级:**节点输入 `api_key`** > 环境变量 `MINIMAX_API_KEY`。

- 后端提交时会自动把环境变量 MINIMAX_API_KEY 填入节点输入;
- 介意 Key 明文留在工作流/history 记录里的话,可在 ComfyUI 服务器只设
  `MINIMAX_API_KEY` 环境变量,节点输入留空。

API 基址默认 `https://api.minimax.cn`(国内平台),环境变量 `MINIMAX_API_BASE` 可覆盖。

## 输入说明

| 输入 | 说明 |
|---|---|
| `prompt` | 原始提示词(多行文本) |
| `duration` | 目标视频时长 4~15 秒 |
| `ratio` | 画幅;留空 = 不指定(首尾帧/参考生成模式) |
| `api_key` | MiniMax API Key(可选,留空读环境变量) |
| `image_urls` | 参考图 URL,每行一个(须 MiniMax 云端可访问的公网地址) |
| `image_roles` | 与 `image_urls` 逐行对齐的角色:`first_frame` / `last_frame` / `reference_image`;缺省全部 `reference_image` |
| `fallback_on_error` | 失败时返回原始提示词(默认开)而非让执行报错 |

## 行为

- 提交 `/v2/h3_context_ir` 任务后每 3 秒轮询,最多约 180 秒(通常 20~40 秒完成);
- 任何失败(网络 / 鉴权 / 超时 / 空结果):`fallback_on_error=True` 时**返回原始提示词**,
  视频生成继续;`False` 时抛错,本次工作流执行失败;
- 相同输入被 ComfyUI 缓存时不会重复调用云端(节省配额)。
