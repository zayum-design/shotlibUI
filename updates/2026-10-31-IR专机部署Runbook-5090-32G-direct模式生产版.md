# IR 专机部署 Runbook(5090-32G · direct 模式生产版)

> 一句话:IR 提示词优化由自有 GPU 机承载——vLLM 跑 Qwen2.5-VL-32B-AWQ 读参考图,
> ir-sidecar 薄代理直喂我方 h3-skill 提示词(direct 模式,无 h3ir compose/fix、
> 无 analyzer 剪枝)。5090-32G 是当前生产配置;**4090-24G 单卡装不下 32B,不可行**。
> 本文档为可交付服务器端 AI 执行的完整部署+验收 Runbook。

---

## 1. 硬件与显存账本

| 项 | 配置 | 说明 |
|---|---|---|
| 生产机型 | 智星云 **5090-32G** | 当前 IR 专机(i-2.gpushare.com:34565) |
| 显存 | 权重 19GB + KV + vLLM 开销 ≈ **27GB** | util 0.85 独占卡,32G 刚好 |
| 磁盘 | ~35GB(模型 19GB + venv/torch ~10GB) | 数据盘 ≥60GB |
| **4090-24G 能否部署** | **单卡不行** | 27GB > 24GB;须降 7B(质量不达标)/更低量化(收益递减)/双卡并行(成本翻倍)——均不推荐生产 |

**分工铁律**:IR 专机只装 IR 栈,不装 ComfyUI(两摊显存装不下共存;ComfyUI 出片在另一台 4090-48G)。

---

## 2. 架构(direct 模式)

```
NestJS 后端(厂商层 minimaxh3-ir.service,MINIMAXH3_IR_BACKEND=openh3 + MODE=direct)
   │  POST /v1/ir-write(多模态消息:system=h3-skill 模板 + user=参考图URL+原始提示词)
   ▼
公网 http://<host>:<port> → 容器 8080 → ir-sidecar(薄代理,只转发)
   │  OpenAI 兼容 /v1/chat/completions
   ▼
vLLM(127.0.0.1:8000,只绑本机)
   └─ Qwen2.5-VL-32B-Instruct-AWQ(权重 ~19GB,served-model-name=vl)
```

**direct vs briefs(为何选 direct)**:h3ir 的 compose(自由写作)+ fix(模型自改)
管线在生产复杂度下被反复击穿——analyzer 主动剪枝参考图、compose 产出非结构化散文
(六段全缺)、修正轮丢台词。direct 砍掉整个写作管线,用我方验证过的 h3-skill 模板
强约束结构,图片全量进多模态消息(无剪枝环节),实测首过率高、耗时 ~37s(briefs 150s+)。

---

## 3. 部署步骤(服务器容器内执行)

### 3.1 目录与 venv

```bash
export IR_HOME=/root/sj-fs/openh3   # 按实际数据盘路径调整
mkdir -p $IR_HOME/{models,logs,venv,sidecar}
apt update && apt install -y python3.12 python3.12-venv python3-pip git
python3.12 -m venv $IR_HOME/venv/h3ir && source $IR_HOME/venv/h3ir/bin/activate
pip install -U pip
```

### 3.2 下载模型(~19GB,ModelScope 源)

```bash
pip install -U modelscope
modelscope download --model Qwen/Qwen2.5-VL-32B-Instruct-AWQ \
  --local_dir $IR_HOME/models/qwen25-vl-32b-awq
ls $IR_HOME/models/qwen25-vl-32b-awq   # 确认权重文件齐(config.json + safetensors)
```

### 3.3 起 vLLM(只绑 127.0.0.1;**必须带多模态上限参数**)

```bash
pip install -U vllm   # 50 系卡需新版 torch(sm_120 内核);驱动 ≥570

HF_HUB_OFFLINE=1 nohup vllm serve $IR_HOME/models/qwen25-vl-32b-awq \
  --served-model-name vl --host 127.0.0.1 --port 8000 \
  --max-model-len 32768 --gpu-memory-utilization 0.85 \
  --limit-mm-per-prompt image=16 \
  > $IR_HOME/logs/vllm.log 2>&1 &

# 等权重加载(~1-2 分钟)后确认
curl -s http://127.0.0.1:8000/v1/models | head -c 200; echo
# 期望:返回含 "vl" 的模型列表
```

**三个关键点**:
- `--limit-mm-per-prompt image=16`:**必须加**。vLLM 默认单 prompt 图片上限是 4,
  IR 参考图最多 9 张会被 400 拒绝(2026-10-31 实测踩坑)。16 留足余量。
  若该版本不认这个写法,换 JSON 形式 `--limit-mm-per-prompt '{"image":16}'`。
- `--served-model-name vl`:固定名 `vl`,与 sidecar 的 `VLLM_MODEL` 一致(三处一致铁律)。
- `HF_HUB_OFFLINE=1`:防运行时去 HuggingFace 拉仓库(离线环境必配)。

### 3.4 起 ir-sidecar(替代 h3ir,占用容器 8080)

```bash
# 仓库文件:backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/ir-sidecar.py
# 传到 $IR_HOME/sidecar/ir-sidecar.py(scp 或粘贴)

# fastapi/uvicorn/httpx 若没装过(全新 venv):
pip install fastapi uvicorn httpx

source $IR_HOME/venv/h3ir/bin/activate
VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python $IR_HOME/sidecar/ir-sidecar.py --host 0.0.0.0 --port 8080 \
  > $IR_HOME/logs/ir-sidecar.log 2>&1 &

sleep 5
curl -s http://127.0.0.1:8080/health; echo
# 期望:{"ok":true,"vllm_url":"http://127.0.0.1:8000/v1","model":"vl","models":["vl"]}
```

**若曾是 h3ir 在跑**:先 `pkill -f "h3ir serve"` 释放 8080,再起 sidecar(端口互斥)。

### 3.5 公网验证(平台把容器 8080 映射为公网端口)

```bash
# 平台控制台确认 8080 的公网映射地址,假设为 http://<host>:<port>
curl -s http://<host>:<port>/health; echo
# 期望:{"ok":true,...,"models":["vl"]}
```

### 3.6 带图实测(验收铁律:纯文本过不代表 VL 通路正常)

```bash
curl -s http://<host>:<port>/v1/ir-write \
  -H 'content-type: application/json' \
  -d '{
    "messages":[
      {"role":"system","content":"你是 IR 提示词写作器。"},
      {"role":"user","content":[
        {"type":"text","text":"用一句话描述这张图里的人物穿着。"},
        {"type":"image_url","image_url":{"url":"https://<一张可公网访问的测试图URL>"}}
      ]}
    ]
  }'; echo
# 期望:{"text":"...(正确的服装描述)...","finish_reason":"stop",...}
```

---

## 4. 后端接入(dev/build/stable 各自的 env)

```env
MINIMAXH3_IR_BACKEND=openh3
MINIMAXH3_IR_OPENH3_MODE=direct
MINIMAXH3_IR_OPENH3_URL=http://<host>:<port>
```

重启后端,启动横幅应显示 `mode=direct`。对片段点「重新 IR 优化」验证。

---

## 5. 验收标准(direct 首测全过线)

- 日志 `[IR提交](openh3-direct)` + 参考清单全量
- 产物**六段齐全**(subject_definitions/summary/retention_analysis/detailed_description/overall_soundscape/non_diegetic_music)
- **全部参考图被引用**(无剪枝)
- 台词逐字进 `<d>[Chinese] …</d>`,说话人正确
- 每角色脸照+装束照合并为单 Subject
- 单次耗时 ~37-90s(无修正轮)
- 落库 `minimaxh3_prompt_cache.ir_processed=true`

---

## 6. 运维速查

| 症状 | 排查 |
|---|---|
| `/health` ok:false | vLLM 没起或模型名≠vl → 回 §3.3 核对;`tail $IR_HOME/logs/vllm.log` |
| direct 400 `At most N image(s)` | vLLM 没带 `--limit-mm-per-prompt image=16` → 回 §3.3 重启 |
| 带图 502 llm-error | 看 `$IR_HOME/logs/ir-sidecar.log`;多为 vLLM OOM(降 util 0.85→0.80)或图片 URL 拉不到 |
| 端口连接 refused | 实例停/平台映射变 → 控制台核对公网地址;`ss -tlnp \| grep 8080` |
| 换模型后异常 | 三处模型名一致(vLLM served-name = VLLM_MODEL = vl);`HF_HUB_OFFLINE=1` |
| 显存 OOM | 有他进程占卡或 util 过高;`nvidia-smi`;降 `--gpu-memory-utilization` |

**硬约束**:
1. vLLM 只听 127.0.0.1;对外只放行 sidecar 的 8080(平台唯一映射端口)
2. 验收**必须带图**(analyzer/VL 是独立路径)
3. 三处模型名一致 + `HF_HUB_OFFLINE=1`
4. 50 系卡驱动 ≥570,`pip install -U vllm` 自带新版 torch

## 7. 当前生产部署

| 机器 | 地址 | 用途 |
|---|---|---|
| 智星云 5090-32G | `http://i-2.gpushare.com:34565` | **当前 IR 专机**(vLLM + ir-sidecar,direct 模式) |
| 智星云 4090-48G | ComfyUI 出片(独立) | 与 IR 分离,不抢卡 |
