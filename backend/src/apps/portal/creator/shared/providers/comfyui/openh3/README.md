# openh3 后端部署手册(OpenH3-IR sidecar + 5090 VL)

> IR 第三后端(2026-10-28):`MINIMAXH3_IR_BACKEND=openh3` 时启用。官方云端 IR 按输入素材
> 计费(账单实测一条 r2v 片段 ¥5-7),本方案把「看图改写 + Context-IR 校验编译」搬到
> 自有 5090,每条边际成本 ≈¥0.02-0.05。official / skill 两后端保留,env 一键互切,
> 切换后旧缓存行自动整体失效一次(ir_backend 列机制)。

## 架构

```
NestJS 后端(本仓库,厂商层 minimaxh3-ir.service)
   │  PUT /v1/assets/{sha256}(参考图字节,幂等) + POST /v1/briefs(同步编译,40~120s)
   ▼
5090 服务器(32GB)
   ├─ vLLM :8000   Qwen3-VL-32B-AWQ(OpenAI 兼容,能看图;显存紧则降级,见下)
   └─ h3ir :8420   pip install open-h3-ir(编译器,零 GPU)
```

## 一、5090 侧部署(PoC,半天)

```bash
# 1) Python 3.10~3.12(3.13 未测);建议独立 venv
python3.11 -m venv ~/h3ir && source ~/h3ir/bin/activate

# 2) 锁版本安装(项目年轻,作者自述 pin a commit;升级前先跑通再动)
pip install open-h3-ir==0.4.1

# 3) vLLM 起 VL 写作模型(OpenH3-IR 作者实测 27B-4bit 级即可)
pip install vllm
vllm serve Qwen/Qwen3-VL-32B-AWQ --port 8000 --max-model-len 131072
#   显存不够 32B-AWQ(权重~19GB+KV cache)时的降级路径:
#   vllm serve Qwen/Qwen3-VL-30B-A3B-AWQ --port 8000   # MoE 激活3B,快3~5倍
#   vllm serve Qwen/Qwen3-VL-8B-AWQ --port 8000        # 最省,质量基线对比后定

# 4) h3ir 服务指向本机 VL 端点
export H3IR_LLM_URL=http://127.0.0.1:8000/v1
export H3IR_LLM_MODEL=Qwen/Qwen3-VL-32B-AWQ   # 端点只服务一个模型时可省略
h3ir serve --port 8420

# 5) 自检(排障第一步,别跳过):端点是否活/模型能否看图/上下文长度
h3ir doctor    # 关注 vision_ok=true
```

## 二、PoC 必验四点(5090 上 curl,不通过不接后端)

```bash
# 0) 字段名核对(权威来源;与 openh3-client.ts 顶部常量不一致只改 client 一处)
curl -s localhost:8420/v1/contract | head -100
curl -s localhost:8420/v1/capabilities

# 1) 上传一张参考图(内容寻址,sha256 由字节算出)
SHA=$(sha256sum ref.png | cut -d' ' -f1)
curl -X PUT --data-binary @ref.png localhost:8420/v1/assets/$SHA

# 2) 编译一条真实片段提示词(含 <d>[中文] ...</d> 对白)
curl -s localhost:8420/v1/briefs -H 'content-type: application/json' \
  -d "{\"intent\":\"<粘贴真实片段提示词>\",\"seconds\":10,\"attachments\":[{\"sha256\":\"$SHA\",\"media\":\"image\",\"role\":\"reference_image\"}]}"
```

| # | 验证点 | 通过标准 |
|---|---|---|
| a | 附件标签对齐 | 附件按数组序得 `<Picture 1..N>`,brief 中标签不重编号 |
| b | 台词逐字保留 | 输出中 `<d>` 内文案与输入逐字节一致 |
| c | 响应三层结构 | 取 `ir` 层(字符串或 ir.document)作为 processed_prompt,含官方六段/三字段结构 |
| d | 首尾帧语义 | fl2v 两附件(first_frame/last_frame role)→ 推导 fl2va 且产出首行对齐指令 |

## 三、后端接入(env)

三环境(backend/.env / .env.development / .env.stable)已加注释条目,PoC 通过后:

```bash
MINIMAXH3_IR_BACKEND=openh3
# ⚠️ URL 只填到端口(不要带 /v1/ir-write、也不要带 ?token=):
#    代码会自行拼接 /v1/ir-write、/v1/assets、/v1/briefs。
#    写成 http://host:port/v1/ir-write?token=xxx 会被拼成 ?token=xxx/v1/ir-write → 401。
MINIMAXH3_IR_OPENH3_URL=http://<5090内网IP>:8420
# 托管/网关版 IR 服务要求鉴权时填(2026-11-24),以 Authorization: Bearer 透传;
# 自建 sidecar 无鉴权留空。token 绝不能塞进上面 URL 的 query。
# MINIMAXH3_IR_OPENH3_TOKEN=ir-AM-xxxxxxxx
# IR 服务并发数(2026-11-23):批量生成视频会先批量预热 IR,超过此并发数的进入队列
# (进程内 FIFO)。默认 5;全部 IR 后端生效(official/skill/openh3)。
MINIMAXH3_IR_CONCURRENCY=5
```

重启后端,启动横幅应出现 `IR后端=openh3` 与 `IR服务并发闸门=5`;生成片段时日志链:
`[IR提交](openh3) → [IR完成](openh3)`;表行 `ir_backend='openh3'`。
切回 official/skill 时 openh3 旧行自动失效重跑(现成机制)。

> ⚠️ **批量预热必须限并发**(2026-11-23 修复):此前并发闸门只约束 official 后端,
> skill/openh3 **完全无限流** —— 批量生成视频时几十个片段的 IR 一次性全部提交给本地模型/GPU,
> 会把 sidecar 打爆(排队/OOM/超时全灭)。现在 `MINIMAXH3_IR_CONCURRENCY` 对全部后端生效。
> 前端另有 `VITE_IR_CONCURRENCY`(同值)做「在途任务」排队,避免请求风暴;后端是硬上限。

## 四、常见故障

| 现象 | 处置 |
|---|---|
| 启动横幅无 openh3,日志「未配置 MINIMAXH3_IR_OPENH3_URL」 | env 未配/拼错,H3 片段将跳过 IR 直出(warn 提示) |
| `[IR提交](openh3)` 报 HTTP 502/超时 | 5090 上 h3ir serve 未起 / 后端到 5090 网络不通 / 安全组未放 8420 |
| 编译超时(>600s) | vLLM 模型过大或排队,换 30B-A3B 降级档;看 vLLM 日志确认 |
| 上传参考图失败跳过(r2v) | 原图 URL 后端不可达;日志有 warn,标签自动重编号,不影响整条 |
| brief 校验失败重试 3 次 | `h3ir doctor` 查 VL 端点;换模型档位;响应原文在调试日志 |
| 质量不满意 | h3ir 支持 creativity 四档(restrained/balanced/bold/extreme)与 director 画像,二期评估透出 |

## 五、来源与许可

- OpenH3-IR:<https://pypi.org/project/open-h3-ir/>(ruashots,Apache 2.0;MiniMax 官方 awesome-minimax-h3-integration 收录)
- 注意:MiniMax H3 模型权重适用 MiniMax H3 Community License(欧盟/英/韩/美除外;商用 UI 需显著标注;年营收 >2000 万美元需书面授权)——约束的是 H3 权重本身,与本 sidecar 无关,自部署生成端时须知悉。
