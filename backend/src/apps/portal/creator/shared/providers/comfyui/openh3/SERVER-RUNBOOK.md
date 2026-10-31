# 5090 服务器 IR 服务 Runbook(升 32B + 分时切换 + 运维)

> **给服务器端 AI**:你运行在算家云 RTX 5090 32GB 容器上,维护一套「OpenH3-IR 视频提示词
> 编译服务」(h3ir + vLLM VL 模型)。宿主方的视频生产后端经公网映射访问你。本文分三部分:
> **任务 A(立即执行)**:VL 模型 7B→32B 升档;**任务 B**:写分时切换脚本;**第三部分**:
> 运维手册与踩坑档案。逐节执行,每步有验收,不过就停并回报,不要绕过。

---

## 0. 当前状态(2026-10-28 晚,历史部署已存在)

```
/root/sj-fs/openh3/                    # 工作目录(数据盘,容器重建不丢)
  models/qwen2.5-vl-7b-instruct-awq/   # 当前 VL 模型(要被 32B 替换)
  venv/h3ir/                           # Python 3.12 venv(open-h3-ir==0.4.1 + vllm)
  logs/                                # vllm.log / h3ir.log
  start.sh                             # 幂等启动脚本(当前起 vLLM+h3ir)
/ir-service.sh                         # 平台系统盘上的旧管理脚本(start|stop|...)
~/.local/share/h3ir/                   # h3ir state(含 cache/cards/ 分析器卡片缓存)
```

- 服务形态:**分时模式**——vLLM(127.0.0.1:8000,绝不对公网)+ h3ir(0.0.0.0:8080,
  公网映射 `http://xn-e.suanjiayun.com:60225` → 容器 8080)独占 GPU;ComfyUI(生成视频,
  也用 8080)在 IR 期间停止,生成期间反向。**平台只允许映射 8080 一个端口**。
- 现状问题:7B 模型对生产复杂度(多图+数千字中文意图)写作失败,brief 回退确定性
  draft,剧情/台词/场景全部丢失——这就是升 32B 的原因。

## 1. 硬约束(违反任何一条即停)

1. vLLM **只监听 127.0.0.1**;h3ir 对外只经 8080(平台映射),不开任何新映射端口。
2. 显存:vLLM 用 `--gpu-memory-utilization` 限制;分时模式独占卡可用 0.85。
3. 版本锁死:`open-h3-ir==0.4.1`;升级须宿主方确认。
4. **换模型名/换模型档必清 h3ir 卡片缓存**(`~/.local/share/h3ir/cache/cards/`)——缓存键
   含 model_id,旧卡片会让新配置「看起来生效但带图请求仍走旧路」(已踩过,见坑档案)。
5. 模型名三处一致(见坑档案):vLLM `--served-model-name` = h3ir `H3IR_LLM_MODEL`,
   统一用 `vl` 这个固定名,写死在脚本里,不靠自动探测。
6. 动 ComfyUI 仅限分时切换(停/起),不改其任何配置参数。

---

## 任务 A:VL 模型升档 7B → Qwen2.5-VL-32B-Instruct-AWQ

### A1 下载(ModelScope,~19GB)

```bash
source /root/sj-fs/openh3/venv/h3ir/bin/activate
modelscope download --model Qwen/Qwen2.5-VL-32B-Instruct-AWQ \
  --local_dir /root/sj-fs/openh3/models/qwen25-vl-32b-awq
# 验收:目录含 config.json 与 safetensors 分片;du -sh ≈ 19GB 量级
```

### A2 重写 start.sh(固定名 vl + 32B + 清缓存)

```bash
cat > /root/sj-fs/openh3/start.sh <<'EOF'
#!/usr/bin/env bash
# openh3 IR 服务启动(分时·IR 模式):vLLM(32B) + h3ir(0.0.0.0:8080)。幂等。
set -e
export OPENH3_HOME="$(cd "$(dirname "$0")" && pwd)"
source "$OPENH3_HOME/venv/h3ir/bin/activate"
MODEL_DIR="$OPENH3_HOME/models/qwen25-vl-32b-awq"

# 1) vLLM:只绑 127.0.0.1;served 名固定 vl;32B 独占卡 util 0.85
if ! curl -s --max-time 3 http://127.0.0.1:8000/v1/models | grep -q '"vl"'; then
  pkill -f "vllm serve" 2>/dev/null || true; sleep 3
  HF_HUB_OFFLINE=1 nohup vllm serve "$MODEL_DIR" \
    --served-model-name vl --host 127.0.0.1 --port 8000 \
    --max-model-len 32768 --gpu-memory-utilization 0.85 \
    > "$OPENH3_HOME/logs/vllm.log" 2>&1 &
fi
until curl -s http://127.0.0.1:8000/v1/models | grep -q '"vl"'; do sleep 5; done

# 2) h3ir:对外 8080(平台映射);H3IR_LLM_MODEL 与 served 名一致(=vl)
if ! curl -s --max-time 3 http://127.0.0.1:8080/v1/capabilities >/dev/null 2>&1; then
  pkill -f "h3ir serve" 2>/dev/null || true; sleep 2
  H3IR_LLM_URL=http://127.0.0.1:8000/v1 H3IR_LLM_MODEL=vl \
  nohup h3ir serve --host 0.0.0.0 --port 8080 > "$OPENH3_HOME/logs/h3ir.log" 2>&1 &
fi
sleep 2
curl -s http://127.0.0.1:8080/v1/capabilities | head -c 200; echo; echo IR-MODE OK
EOF
chmod +x /root/sj-fs/openh3/start.sh
```

### A3 切换执行(顺序不能乱:停旧 → 清缓存 → 起新)

```bash
pkill -f "vllm serve"; pkill -f "h3ir serve"; sleep 3
rm -rf ~/.local/share/h3ir/cache/cards/*          # 铁律 4:换模型必清
bash /root/sj-fs/openh3/start.sh
# 验收:
ss -tlnp | grep -E ':(8000|8080)'   # 期望:127.0.0.1:8000(vLLM) + 0.0.0.0:8080(h3ir)
nvidia-smi --query-gpu=memory.used --format=csv   # 记录 32B 实际占用(预期 ~27GB)
h3ir doctor 2>/dev/null | grep -E "health|model|chat|vision" || true
```

### A4 带图验收(必须带图!纯文本 ready 不代表 analyzer 路径正常)

```bash
cd /root/sj-fs/openh3/assets
SHA=$(sha256sum test-ref.png | cut -d' ' -f1)
curl -s -X PUT --data-binary @test-ref.png http://127.0.0.1:8080/v1/assets/$SHA
# 复杂中文意图 + dialogue 台词(贴近宿主方真实负载)
curl -s http://127.0.0.1:8080/v1/briefs -H 'content-type: application/json' -d '{
  "intent":"现代澳门赌场贵宾厅,绿绒扑克长桌堆满筹码。荷官从牌靴抽出最后一张公共牌翻到桌心;左侧玩家把整堆筹码哗啦推过押注线,手指敲桌挑衅;右侧玩家不紧不慢一摞摞跟注,最后平拍桌面。明亮情景喜剧影棚布光。",
  "seconds":10,
  "assets":[{"sha256":"'"$SHA"'","kind":"image","role":"subject"}],
  "dialogue":[{"text":"梭哈,敢跟吗?","language":"Chinese"},{"text":"跟,一分不少。","language":"Chinese"}]
}' | tee /root/sj-fs/openh3/assets/brief-32b-test.json | head -c 400
```

**验收标准(回传 brief-32b-test.json 全文)**:
- `"status"` 为 `ready`(或至少 `improved`/非 `degraded`);
- `detailed_description` 含实际剧情(发牌/推筹码/跟注),不再是
  "the scene is established" 模板句;
- 台词以 `<d>[Chinese] 梭哈,敢跟吗?</d>` 形态逐字出现在 shots 中;
- `provenance.analyzer_model` 为本地 32B 路径。
- 若仍 degraded:回传 JSON 里的 `fallback_reason` 与 `rejected_rules`(定性用)。

---

## 任务 B:分时切换脚本(IR 模式 ↔ ComfyUI 模式)

宿主方的工作流是「批量 IR 预热(全部完成入缓存)→ 切 ComfyUI 批量生成」。写两个脚本:

```bash
cat > /root/sj-fs/openh3/mode-ir.sh <<'EOF'
#!/usr/bin/env bash
# 切到 IR 模式:停 ComfyUI(若在跑)→ 起 vLLM+h3ir
set -e
pkill -f -i "comfyui|main.py.*--port 8080" 2>/dev/null || true
pkill -f "python.*comfy" 2>/dev/null || true; sleep 3
exec bash /root/sj-fs/openh3/start.sh
EOF

cat > /root/sj-fs/openh3/mode-comfy.sh <<'EOF'
#!/usr/bin/env bash
# 切到 ComfyUI 模式:停 IR 服务(释放显存)→ 起 ComfyUI(8080)
# 注意:按本机 ComfyUI 的实际启动方式改下面这行(启动命令/工作目录以现状为准,
#       用 ps auxww | grep -i comfy 找到它原本怎么起的,原样照抄,只确保 --port 8080)
set -e
pkill -f "vllm serve" 2>/dev/null || true
pkill -f "h3ir serve" 2>/dev/null || true
sleep 5   # 等 vLLM 显存释放(nvidia-smi 确认 used 归零再加余量)
nvidia-smi --query-gpu=memory.used --format=csv
cd <ComfyUI 实际目录>
nohup python main.py --port 8080 > /root/sj-fs/openh3/logs/comfyui.log 2>&1 &
sleep 5; curl -s http://127.0.0.1:8080/system_stats | head -c 120; echo; echo COMFY-MODE OK
EOF
chmod +x /root/sj-fs/openh3/mode-ir.sh /root/sj-fs/openh3/mode-comfy.sh
```

**验收**:两个脚本各跑一遍来回切换,`nvidia-smi` 显示显存正确腾挪(IR 模式 ~27GB /
Comfy 模式空闲),切换后各自服务 curl 正常。ComfyUI 启动命令以**现状为准**(先
`ps auxww | grep -i comfy` 看它现在怎么起的,找不到就查平台镜像的启动项),照抄不改参数。
**切换终态停在 IR 模式**(宿主方接下来要重测)。

---

## 运维手册

### 日常命令

| 操作 | 命令 |
|---|---|
| 起服务(IR 模式) | `bash /root/sj-fs/openh3/start.sh` |
| 切 IR / 切生成 | `bash /root/sj-fs/openh3/mode-ir.sh` / `mode-comfy.sh` |
| 看日志 | `tail -f /root/sj-fs/openh3/logs/{vllm,h3ir}.log` |
| 服务健康 | `curl -s http://127.0.0.1:8080/v1/capabilities \| head -c 200` |
| 显存 | `nvidia-smi --query-gpu=memory.used,memory.free --format=csv` |

### 宿主方访问路径

`http://xn-e.suanjiayun.com:60225` → 容器 8080 → h3ir(`/v1/briefs` `/v1/assets/*` 等);
ComfyUI 生成期共用 8080(分时)。宿主方后端 env 已指向 60225。

### 踩坑档案(历史故障,复发按此查)

| 症状 | 根因 | 处置 |
|---|---|---|
| 带图 502 `llm-error`,日志拉 hf-mirror 上不存在的仓库名 | h3ir 卡片缓存残留旧 model_id 的毒卡片 | `rm -rf ~/.local/share/h3ir/cache/cards/*` 后重启 |
| 404 `Repository Not Found`(模型名) | served-name / H3IR_LLM_MODEL / 请求三处名字不一致,vLLM 把陌生名当 HF 仓库在线拉 | 统一固定名 `vl`;确保 `HF_HUB_OFFLINE=1` |
| 纯文本请求 ready 但带图 502 | analyzer(读图)与写作是两条路径,纯文本不覆盖 | **验收必须带图** |
| doctor 全绿但服务仍报错 | doctor 是独立进程,不反映 serve 常驻进程 env/缓存 | 以 `curl /v1/briefs` 带图实测为准 |
| brief 内容是模板句("scene is established"/白背景) | 写作失败回退确定性 draft(degraded),不消费剧情 | 7B 已证实扛不住生产复杂度→升 32B;若 32B 仍 degraded 看 fallback_reason |
| vLLM OOM | util 超预算或与 ComfyUI 同跑 | 分时切换;util ≤0.85 |
| 下载 hf 仓库 401/404 | HF_ENDPOINT 指向镜像且仓库不存在/Xet 协议 | 模型走 ModelScope;保持 `HF_HUB_OFFLINE=1` |

### 回执格式(本次任务完成后)

①A3 的 ss/nvidia-smi/doctor 输出;②`brief-32b-test.json` 全文(含 status 与 provenance);
③mode-ir.sh / mode-comfy.sh 已就位 + 来回切换各一次的结果;④32B 实际显存占用;
⑤若 A4 仍 degraded:fallback_reason + rejected_rules 原文。
