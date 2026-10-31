# 2026-10-28 IR 第三后端 openh3:OpenH3-IR sidecar + 5090 本地 VL,替代按素材计费的官方 IR

> 一句话:官方云端 IR 按输入素材计费(账单实测一条 r2v 片段 **¥5-7**),批量不可承受;
> 新增第三后端 `openh3`——调自有 5090 上的 OpenH3-IR sidecar(VL 真读参考图 + 编译校验),
> 每条边际成本 ≈¥0.02-0.05。**official/skill 两后端逐字节零改动**,env 一键互切。

## 背景与决策链

- **价格实锤**:MiniMax 定价页 Context-IR 按 token 计费(输入 ¥5.8/M、输出 ¥23/M),
  但输入素材沿视频生成口径计费——图片 5 张内免费/超出 ¥0.2/张,**输入视频 ¥0.5/秒(768P)**;
  用户账单实测一条片段 IR ¥5-7(≈0.5/秒)。批量 39 片段一轮 IR ≈¥200-270。
- **现状 skill 后端**(deepseek-v4-pro 纯文本)不看参考图:ModelSDK 全链路无多模态能力,
  参考图只有 `<Picture N>` 编号没有内容;`<Video N>` 标签更是完全盲写。
- **调研核实**(防二手资料误导):
  - 用户资料中的 "IR-Packer"(Nuva Lab 10.20 配套 FastH3-Omni 发布)**不存在**——
    Nuva-Lab GitHub 仅 3 个不相关仓库,PyPI 无此包;FastH3-Omni 真实存在但其
    packing(`fastvideo.pipelines.basic.minimax_h3.packing`)是推理管线内部张量代码。
  - [OpenH3-IR](https://pypi.org/project/open-h3-ir/)(ruashots,Apache 2.0,v0.4.1,
    MiniMax 官方 awesome 列表收录)是该形态唯一成熟落地实现:VL 模型真读参考图、
    100+ 条命名校验规则(官方示例必须 PASS/16 个单缺陷 mutant 必须按名 FAIL)、
    帧网格对齐、**台词逐字锁定(不经写作模型)**、retention 强制声明、creativity 四档。
  - 5090(32GB)可跑 Qwen3-VL-32B-AWQ(权重~19GB);OpenH3-IR 作者实测 27B-4bit 级即够。
  - 成本对比(每条 IR):官方 ¥5-7 / 云 M3 API ≈¥0.1-0.2 / **本地 5090 ≈¥0.02-005**(电费+折旧)。

## 架构

```
NestJS 后端(厂商层 minimaxh3-ir.service,IR_BACKEND=openh3 时)
   │  PUT /v1/assets/{sha256}(参考图字节,内容寻址幂等,进程内去重)
   │  POST /v1/briefs(同步编译 40~120s,超时 600s)
   ▼
5090:h3ir serve :8420(pip install open-h3-ir==0.4.1,编译器零 GPU)
        └─ H3IR_LLM_URL → 本机 vLLM :8000(Qwen3-VL,OpenAI 兼容)
```

## 改动文件(全部收敛在厂商层,公共层/前端零改动)

| 文件 | 改动 |
|---|---|
| `providers/comfyui/openh3/openh3-client.ts` | 新增。协议封装:fetchImageAsset(下载+sha256)/putOpenH3Asset(去重上传)/postOpenH3Brief(600s)/extractOpenH3IrText(三层解析)/fetchOpenH3Capabilities/renumberPictureTags(失败重编号)。字段名常量集中文件头(PoC 对齐点单一来源) |
| `providers/comfyui/openh3/openh3-client.spec.ts` | 新增。单测 17 项:重编号边界(中间/首/尾/超范围/无失败)/响应解析(字符串/对象/缺失/空串)/上传去重与 4xx/下载 404 与空内容/brief 500 与非 JSON |
| `providers/comfyui/openh3/README.md` | 新增。5090 部署手册 + **PoC 必验四点** + 故障表 |
| `providers/comfyui/minimaxh3-ir.service.ts` | 纯增量:IR_BACKEND 枚举加 'openh3'+IR_OPENH3_URL 常量;isH3IrModel 加分支(URL 已配);callContextIrApiLoop 三路由;新增 callOpenH3Once(上传→重编号→编译→validateH3SkillOutput 双保险);启动横幅三分支+openh3 探测(不阻塞不设门槛) |
| `backend/.env` / `.env.development` / `.env.stable` | 各加 openh3 注释条目(**默认仍 skill,不切换**);`.env.example` 同步 |
| `test-vendor/server.js` | 加 /v1/assets/*(sha 校验日志)、/v1/briefs(按附件推导模式返回合法骨架,MOCK_H3IR_FAIL=1 模拟失败)、/v1/capabilities|contract——无 5090 冒烟 |

## 行为矩阵

| 场景 | official | skill | openh3(新) |
|---|---|---|---|
| 启用判定 | MINIMAX_API_KEY | IR_SKILL_MODEL 已注册 | IR_OPENH3_URL 已配置 |
| 看参考图 | ✅(云端) | ❌ 纯文本 | ✅(VL 像素级) |
| 校验 | 云端黑盒 | 字段存在性 | h3ir 100+ 规则 + 字段存在性双保险 |
| 并发闸门/pending_task_id | 占/有 | 不占/无 | 不占/无(同 skill) |
| 重试/中止/预热/缓存 | 共用循环 | 共用 | 共用(callOpenH3Once 抛错即进既有重试) |
| 切换后端 | 旧行自动失效 | 同 | 同(ir_backend 列机制,varchar16 容得下) |

openh3 专属语义:fl2v 首尾帧任一上传失败→直接抛错重试(锚点不可降级);r2v 单张失败→跳过+`<Picture N>` 重编号(与适配器取料失败同语义);r2v 全部失败→抛错不降级纯文本。

## 5090 部署 + PoC(用户操作,半天,手册见 openh3/README.md)

1. `pip install open-h3-ir==0.4.1`(锁版本,项目年轻作者自述 pin a commit)
2. `vllm serve Qwen/Qwen3-VL-32B-AWQ --port 8000`(显存紧降级 30B-A3B/8B)
3. `H3IR_LLM_URL=http://127.0.0.1:8000/v1 h3ir serve --port 8420`;`h3ir doctor` 看 vision_ok
4. **PoC 必验四点**(不过不接后端):a) 附件标签对齐 b) `<d>` 台词逐字保留
   c) 响应三层取 ir 层 d) fl2v 首尾帧推导;同时 curl `/v1/contract` 核对附件字段名
   (与 openh3-client.ts 头部常量不一致只改 client 一处)
5. 通过后 env 切 `MINIMAXH3_IR_BACKEND=openh3` + `MINIMAXH3_IR_OPENH3_URL=http://<5090>:8420`

## 验证(已做 / 待用户重启后实测)

已做:后端 `tsc --noEmit` 本次改动零新增错误(7 个存量错误 stash 基线一致);
单测 17/17 过;test-vendor `node --check` 过。

待实测(dev):横幅 `IR后端=openh3 sidecar=...` + sidecar 探测日志 → 单片段生成
`[IR提交](openh3) → [IR完成](openh3)` → 表行 `ir_backend='openh3'`(只读 DB 核对,
processed_prompt 含结构段且 `<d>` 台词逐字保留)→ 二次生成 `[IR复用]` 1ms →
切回 skill 旧行自动失效。无 5090 时可 `MINIMAXH3_IR_OPENH3_URL` 指 test-vendor 冒烟。

## 二次核查结论(铁律逐项)

- grep 全部 `ir_backend` 消费点:L758(isRowUsable)/L507(missReasons)/L812(upsertRow)
  自动泛化;L540-541 续查双条件仅 official(openh3 不落 pending_task_id,正确不进);
  L674 savePendingTaskId 硬编码 'official' 仅 official 路径调用。
- official/skill 分支逐字节未动(仅 try 路由由三元改为 if 提前返回,语义等价);
  闸门/轮询/续查/savePendingTaskId 全在 official 专属路径。
- 竞态:uploadedAssets Set 单线程安全,无淘汰(每条 64 字符,量级无害);进程重启
  重传一次(h3ir PUT 幂等)。中止联动与 skill 同构(同步长请求不可中断,结果照常
  入表缓存不浪费)。
- 衍生尾帧拼接兼容:openh3 brief 的 `<Picture N>` 编号=IR 输入附件序,与 official/
  skill 同口径,适配器后置拼接/取料失败重编号零影响。
- 前端/公共层零改动(controller 四端点、dto、episodeApi 契约不变)→ 零回归面。

## 二期候选(另立计划)

参考视频进 IR(h3ir 支持 video 附件+ffmpeg 拆帧,根治 `<Video N>` 盲写;官方口径
输入视频 ¥0.5/秒 vs 本地仅 prefill 变长,价差最大场景)/director·creativity 旋钮透出/
独立音频参考(需先解决 ComfyUI 链路丢弃问题)。

---

## 附录:远程服务器(5090 / 算家云容器)部署 Runbook

> **给服务器端 AI 的执行说明**:你运行在一台租赁的 GPU 容器(算家云,RTX 5090 32GB,
> Ubuntu + CUDA)上。你的任务:部署两个只监听本机的 IR 服务(vLLM + h3ir),供宿主
> 方本地后端经 SSH 隧道调用。按章节顺序执行,每步都有「验收」——**验收不过就停下,
> 保存完整报错输出并报告,不要自行绕过**。执行环境可能有差异(路径/端口/已装软件),
> 遇到与文档不符的现状,先报告再动手。

### 0. 背景与硬约束(先读,违反任何一条即停)

**背景**:这台服务器用 ComfyUI 跑 MiniMax H3 视频生成。生成前的「提示词优化(IR)」
环节要搬到本机:OpenH3-IR(开源 Context-IR 编译器)+ 一个能看图的 VL 大模型。
宿主方的后端会通过 SSH 隧道访问 `http://127.0.0.1:8420`。

**硬约束**:
1. **不许动 ComfyUI**:不改它的配置/端口/进程/模型;不许重启它。
2. **两个新服务只监听 `127.0.0.1`**:vLLM 用 8000(被占则顺延 8001/8002,并在报告中注明),h3ir 用 8420(被占同理)。绝不能监听 `0.0.0.0`。
3. **显存预算**:ComfyUI 生成模型优先。vLLM 必须用 `--gpu-memory-utilization` 限制
   预分配,给 ComfyUI 留足(见第 5 节档位表)。**不要**让 vLLM 占超过预算。
4. 版本锁定:`open-h3-ir==0.4.1`。升级版本必须先经宿主方确认。
5. 所有文件(venv/模型缓存/日志)放在第 2 节规划的数据盘目录,不放系统盘临时目录
   (容器重建即丢)。

### 1. 前置自检(逐条执行并记录输出)

```bash
# a) GPU 与显存余量(记录:总显存/已用/空闲;若 ComfyUI 当时空闲,注明「空闲时口径,
#    生成时占用更高,档位选择按保守值」)
nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free --format=csv

# b) Python 版本(需要 3.10/3.11/3.12 之一;3.13 不受支持——若只有 3.13,
#    用 conda/uv 建 3.11 环境再继续)
python3 --version

# c) 磁盘(模型下载需要 10~25GB,放在余量最大的挂载点)
df -h

# d) 确认 ComfyUI 在跑及其端口(只看不动;已知它占用平台开放的唯一对外端口)
ps aux | grep -i -E 'comfy|main.py' | grep -v grep | head -5
ss -tlnp 2>/dev/null | grep -E ':(8188|6006|8000|8420)' || echo "8000/8420 空闲"

# e) 网络与下载源(模型从 ModelScope 拉,HuggingFace 直连可能超时;学术加速可选)
curl -sI --max-time 8 https://modelscope.cn | head -1
```

**验收**:每条命令有输出且无报错;8000/8420 无冲突;Python 在支持列表内。
任何一条异常 → 停,报告现状。

### 2. 目录规划(数据盘,容器重建不丢)

```bash
# 算家云实例一般挂载数据盘(实例详情页可见挂载点,常见 /root/data 或类似);
# 找到它,统一放 openh3 工作目录:
# 若不确定挂载点:df -h 里选容量最大且非 / 和 /tmp 的挂载点,并在报告中注明所选路径。
export OPENH3_HOME=<数据盘挂载点>/openh3      # 示例:/root/data/openh3
mkdir -p $OPENH3_HOME/{models,logs,venv,assets}
cd $OPENH3_HOME
```

### 3. 安装 open-h3-IR(锁 0.4.1)

```bash
cd $OPENH3_HOME
python3.11 -m venv venv/h3ir 2>/dev/null || python3 -m venv venv/h3ir
source venv/h3ir/bin/activate
pip install -U pip
pip install open-h3-ir==0.4.1
# 验证:
h3ir --help | head -5
h3ir controls   # 无模型也能跑:应输出 23 controls, 0 failing
```

**验收**:`h3ir controls` 输出 `23 controls, 0 failing`(数字以该版本实际为准,非零
failing → 停,报告)。`h3ir` 命令不存在的 PATH 问题:用 `python -m` 形式或
`pip show -f open-h3-ir` 找到入口。

### 4. 下载 VL 模型(ModelScope 源)

> 2026-10-28 修正:初版 runbook 写的 `Qwen/Qwen3-VL-8B-AWQ` 在 ModelScope/hf-mirror 均 404
> ——官方 Qwen3-VL 只发布 bf16 / FP8 / GGUF 三种,AWQ 仅有社区第三方版(不采用)。
> 档位表已按真实存在的模型名修正。

按「ComfyUI 生成时仍剩的显存」选档(注意:先拿 ComfyUI **生成时**的 nvidia-smi 峰值,
空闲口径会高估余量;不确定就先选 S 档验证链路,后续按实测数据升档):

| 档位 | 模型(ModelScope 真实存在) | 权重体积 | 适用 |
|---|---|---|---|
| L(≥24GB 空闲) | `Qwen/Qwen3-VL-8B-Instruct`(bf16) | ~17GB | 质量最好 |
| M(≥13GB 空闲) | `Qwen/Qwen3-VL-8B-Instruct-FP8`(官方量化,5090 原生支持 FP8) | ~9GB | 生产推荐档 |
| S(<13GB 空闲,**链路验证默认**) | `Qwen/Qwen2.5-VL-3B-Instruct-AWQ` | ~2.5GB | PoC 跑通/与 ComfyUI 挤卡共存 |

```bash
pip install -U modelscope
# S 档(链路验证):
modelscope download --model Qwen/Qwen2.5-VL-3B-Instruct-AWQ --local_dir $OPENH3_HOME/models/qwen25-vl-3b-awq
# M 档(生产,拿到显存实测数据后升):
# modelscope download --model Qwen/Qwen3-VL-8B-Instruct-FP8 --local_dir $OPENH3_HOME/models/qwen3-vl-8b-fp8
# 验证:目录内有 config.json 与 safetensors 分片
ls -lh $OPENH3_HOME/models/qwen25-vl-3b-awq | head
```

**验收**:下载完整无报错,config.json 存在。

### 5. 启动 vLLM(只监听 127.0.0.1,显存限额)

> **显存机制(重要,勿踩坑)**:`--gpu-memory-utilization` 是 **vLLM 要求的显存占总显存
> 的比例**,不是"占空闲显存的比例"——vLLM 不管别的进程占了多少,启动时按
> `总显存 × utilization` 向 GPU 要预算。若 ComfyUI 已占 X GB,必须满足
> `X + 32×utilization ≤ 32`,否则 vLLM 直接 OOM 报错。ComfyUI 生成时的峰值 X 不知道
> 之前,S 档用 0.12(≈3.8GB,含 2.5GB 权重 + 少量 KV)最稳。

```bash
# 5090(Blackwell)需要较新 vLLM;装在同一个 venv 里
pip install -U vllm
# 冒烟:能识别 5090
python -c "import torch; print(torch.__version__, torch.cuda.get_device_name(0))"

# S 档(3B-AWQ)启动示例——utilization 压到 0.12,max-model-len 降到 32768 省 KV:
nohup vllm serve $OPENH3_HOME/models/qwen25-vl-3b-awq \
  --served-model-name qwen-vl \
  --host 127.0.0.1 --port 8000 \
  --max-model-len 32768 \
  --gpu-memory-utilization 0.12 \
  > $OPENH3_HOME/logs/vllm.log 2>&1 &

# M 档(8B-FP8)升档时:路径换 qwen3-vl-8b-fp8,utilization 0.40(≈12.8GB),max-model-len 65536

# 等待就绪(模型加载 1~5 分钟;就绪前 /v1/models 会拒绝连接)
until curl -s http://127.0.0.1:8000/v1/models | grep -q qwen-vl; do sleep 5; echo waiting; done
curl -s http://127.0.0.1:8000/v1/models
```

**验收**:
1. `/v1/models` 返回含 `qwen-vl`;
2. `ss -tlnp | grep 8000` 确认绑定的是 `127.0.0.1:8000` 而非 `0.0.0.0`;
3. `nvidia-smi` 记录 vLLM 实际占用 ≤ 档位预算(S 档 ≈3.8GB);
4. `tail -20 $OPENH3_HOME/logs/vllm.log` 无 error/crash;
5. **记录两个显存数并回传**:①vLLM 起来后的 `nvidia-smi` used;②ComfyUI 跑一条
  H3 生成时的 used 峰值(没有条件就注明)。任何一条不过 → 停,贴 vllm.log 最后 50 行。

### 6. 启动 h3ir(编译器,零 GPU)

```bash
source $OPENH3_HOME/venv/h3ir/bin/activate
export H3IR_LLM_URL=http://127.0.0.1:8000/v1
export H3IR_LLM_MODEL=qwen-vl

# 先自检(排障第一步):关注 vision_ok=true(端点活着 + 模型能看图)
h3ir doctor

# 通过后正式启动(同样只绑 127.0.0.1;若该版本不支持 --host 参数,
# 报告并在报告中注明改用 0.0.0.0+未映射端口——平台侧未开放端口映射即不可达,风险可控)
nohup h3ir serve --host 127.0.0.1 --port 8420 > $OPENH3_HOME/logs/h3ir.log 2>&1 &

# 验证
curl -s http://127.0.0.1:8420/v1/capabilities | head -c 500
```

**验收**:`h3ir doctor` 关键项通过(端点存活/模型可读图/上下文长度);
`/v1/capabilities` 有 JSON 返回。

### 7. PoC 验收(四点,全过才算部署完成)

```bash
cd $OPENH3_HOME/assets
# 造一张测试图(无现成图片时)
ffmpeg -y -f lavfi -i color=c=steelblue:s=768x1024 -frames:v 1 test-ref.png 2>/dev/null || \
  python3 -c "from PIL import Image; Image.new('RGB',(768,1024),(70,90,140)).save('test-ref.png')"

# 7.1 契约快照(重要:发给宿主方核对后端 client 字段名)
curl -s http://127.0.0.1:8420/v1/contract > contract.json
head -c 800 contract.json

# 7.2 资产上传(sha256 内容寻址)
SHA=$(sha256sum test-ref.png | cut -d' ' -f1)
curl -s -X PUT --data-binary @test-ref.png http://127.0.0.1:8420/v1/assets/$SHA

# 7.3 编译一条含中文对白的真实感提示词
curl -s http://127.0.0.1:8420/v1/briefs -H 'content-type: application/json' -d '{
  "intent": "夜晚的赌桌前,穿黑色风衣的女人坐下,对面男人推出一摞筹码。她开口:<d>[中文] 这一局,我押全部。</d> 镜头从全景推到她特写。<Picture 1>",
  "seconds": 10,
  "attachments": [{"sha256": "'$SHA'", "media": "image", "role": "reference_image"}]
}' | tee brief-sample.json
```

| # | 验收点 | 通过标准 |
|---|---|---|
| a | 附件标签对齐 | brief 中引用 `<Picture 1>`,无自行重编号 |
| b | **台词逐字保留** | 输出中 `<d>[中文] 这一局,我押全部。</d>` 逐字节一致 |
| c | 响应三层 | JSON 含 presentation/plan/ir;ir(或 ir.document)为结构化文本 |
| d | 模式推导 | 有附件时为 ref2va 形态(含 subject_definitions 等六段) |

**产物回传**:把 `contract.json` 与 `brief-sample.json` 原文发给宿主方(用于核对
后端 client 的请求字段名与响应解析——不一致时宿主方改后端一处常量即可,服务器端不用改)。

### 8. 常驻脚本(容器/服务重启后一键拉起)

```bash
cat > $OPENH3_HOME/start.sh <<'EOF'
#!/usr/bin/env bash
# 一键启动 openh3 IR 服务(幂等:已在跑则跳过);供容器重启后执行
set -e
export OPENH3_HOME="$(cd "$(dirname "$0")" && pwd)"
source "$OPENH3_HOME/venv/h3ir/bin/activate"
# 1) vLLM(S 档 3B;升档时同步换模型路径与 utilization,见第 4/5 节档位表)
curl -s --max-time 3 http://127.0.0.1:8000/v1/models | grep -q qwen-vl || \
  nohup vllm serve "$OPENH3_HOME/models/qwen25-vl-3b-awq" \
    --served-model-name qwen-vl --host 127.0.0.1 --port 8000 \
    --max-model-len 32768 --gpu-memory-utilization 0.12 \
    > "$OPENH3_HOME/logs/vllm.log" 2>&1 &
# 2) h3ir(等 vLLM 就绪再起)
until curl -s http://127.0.0.1:8000/v1/models | grep -q qwen-vl; do sleep 5; done
curl -s --max-time 3 http://127.0.0.1:8420/v1/capabilities >/dev/null || \
  H3IR_LLM_URL=http://127.0.0.1:8000/v1 H3IR_LLM_MODEL=qwen-vl \
  nohup h3ir serve --host 127.0.0.1 --port 8420 > "$OPENH3_HOME/logs/h3ir.log" 2>&1 &
sleep 2; curl -s http://127.0.0.1:8420/v1/capabilities | head -c 200; echo; echo OK
EOF
chmod +x $OPENH3_HOME/start.sh
bash $OPENH3_HOME/start.sh   # 立即执行一次验证
```

### 9. 故障速查

| 症状 | 处置 |
|---|---|
| vLLM 起不来,日志含 `sm_120`/`no kernel image` | vLLM/CUDA 版本过旧不支持 5090,`pip install -U vllm`;仍失败贴日志上报 |
| vLLM OOM | 降 `--gpu-memory-utilization`(0.30→0.25)或换更小档模型;先确认不是 ComfyUI 加载了新模型 |
| `h3ir doctor` 报 vision_ok=false | 换有视觉能力的模型(本 runbook 的 Qwen3-VL 系均可);检查 H3IR_LLM_URL 带 `/v1` |
| brief 编译超时(>5 分钟) | 看 vllm.log 是否排队/上下文超限;降 `--max-model-len` 或换小档 |
| 8420/8000 被占 | 顺延端口并在报告注明实际端口(宿主方 env 同步改) |

### 10. 安全红线(部署完成后自查)

```bash
# 两个新服务都不得对外监听:
ss -tlnp | grep -E ':(8000|8420)'   # 期望只出现 127.0.0.1:xxxx,不得出现 0.0.0.0/[::]
```

- 不在算家云控制台为本服务新开任何对外端口映射(对外只保留 ComfyUI 那一个);
  宿主方经 SSH 隧道访问,公网不可达是**设计要求**,不是缺陷。
- `contract.json`/`brief-sample.json` 只回传宿主方,不公开。

## 2026-10-28 下午:5090 实测回执 + 后端契约修正(第二版)

### 5090 部署实测结论

- 部署全绿:`/root/sj-fs/openh3`(Qwen2.5-VL-7B-Instruct-AWQ + vLLM util 0.60 + h3ir 0.4.1),
  `h3ir doctor` health/chat_ok/vision_ok 全过;**单次 brief 编译实测 ~15-20s**(compose+fix)。
- **PoC b 项(台词逐字保留)三轮归因**(产物见 tests/ir-5090-openh3-test.md):
  - Test 1 `<d>` 嵌 intent + 素材矛盾 → 台词被 Q2-unlicensed-addition 拒掉;
  - Test 2 `<d>` 嵌 intent + 素材匹配 → 仍不保留(says:[] 为空);
  - Test 3 **顶层 `dialogue` 字段传台词 → `ir.prompt` 中 `<d>[Chinese] …</d>` 逐字保留 ✅**,
    且 D4-dialogue-not-verbatim 规则会拦截写作模型对台词的任何改写。
  - 结论:`<d>` 嵌 intent 不被 h3ir 识别为锁定对白,必须走 contract 的 `dialogue` 数组。
- 三轮 `status=degraded` 均因烂测试图(纯色块,书面稿反复被规则拒绝→回退确定性草稿);
  真实形象照预期走正常路径——**生产实测时关注 status 字段**。
- 现状:ComfyUI 已停(为跑 7B 让显存,用户授权)——**生成链路中断中**,恢复方案待定:
  3B 共存(24+3.8GB)/分时(缓存表命中不依赖 GPU)/租第二台 3090 专机(推荐,7B 质量档)。

### contract v2 对照 → 后端 client 修正(第二版改动)

| 项 | 第一版(推断) | 第二版(实测 contract) |
|---|---|---|
| 附件字段 | `attachments` | **`assets`** |
| 媒体类型字段 | `media: 'image'` | **`kind: 'image'`** |
| role 词汇 | 透传 first_frame/last_frame/reference_image | **映射**:first_frame→`frame_anchor_first`、last_frame→`frame_anchor_last`、reference_image→`subject`(未知回退 subject) |
| 台词 | 留在 intent 里 | **提取 `<d>[中文]…</d>` → 顶层 `dialogue: [{text, language}]`**(语言映射中文→Chinese 等 11 种词汇表;未知语言留在 intent 并 warn) |
| 画幅 | 未传 | 有值时传 **`aspect`**(词汇表与 H3_RATIOS 一致) |
| 响应解析 | ir 字符串/ir.document 兜底 | **`ir.prompt` 优先**(实测形态:ir 为对象含 prompt/sections/manifest) |

改动文件:`openh3-client.ts`(协议层重写,单测 26 项全过:dialogue 提取 5 项/role 映射 2 项/
请求组装 4 项/上传下载 6 项/重编号 5 项/解析 5 项 等)、`minimaxh3-ir.service.ts` callOpenH3Once
(role 映射 + 台词提取剥离 + aspect)、test-vendor mock 同步 contract 口径(dialogue 回填验证链路)。

### 首跑 502 排障闭环(2026-10-28 傍晚,典型坑,后续换模型必看)

现象:后端实测报 `HTTP 502 llm-error`「Repository Not Found … hf-mirror.com/…/qwen2.5-vl-7b-instruct-4bit」,
且**持续三轮修复无效**、服务器侧 grep 配置/进程 env 均无此名、曾被(服务器 AI)误诊为宿主方后端配置错误。

根因(服务器 AI 最终定位):**h3ir 的 analyzer 卡片缓存**(`~/.local/share/h3ir/cache/cards/`)存有旧配置
时代(H3IR_LLM_MODEL=qwen2.5-vl-7b-instruct-4bit + hf-mirror 在线)生成的毒卡片。缓存键 =
`sha256(资产sha|analyzer版本|model_id|kind)`——带图请求按图 sha 命中旧卡片 → 按旧 model 语义处理 →
在线拉取不存在的仓库 → 404 → llm-error 502。纯文本请求不经 analyzer,故纯文本验证一直 ready
(这就是「验证全绿但带图必挂」的假象来源)。修复:清空 cache/cards(已备份)→ 重启 h3ir →
带图验收(analyse_s=0.65 真实读图 / analyzer_model=本地路径 / ir.prompt 产出)✅。

三条经验:
1. **验证必须用带图请求**:analyzer(读图)与纯文本写作是两条路径,纯文本 ready 不代表带图可用;
   `h3ir doctor` 是独立进程,也不反映 serve 常驻进程与缓存的配置漂移。
2. **换模型名/换端点必须清 h3ir 缓存**(`~/.local/share/h3ir/cache/cards/`),缓存键含 model_id,
   旧卡片会让新配置「看起来生效但带图仍走旧路」。
3. 链路错误定位顺序:错误 JSON 的 code 词表(llm-error 等)属于 h3ir contract——出现即说明错误
   产自 5090 内部或其上游,与宿主方后端无关(宿主方后端源代码 grep 该模型名=0,命中全是日志)。

遗留质量观察项:带图请求当前 `status: degraded`(T6-time-past-end/T12 等写作规则不过→回退确定性
draft)。烂测试图会常态触发;真实形象照若也高频 degraded,考虑升 VL 档(14B/32B)或 effort=max。

### Mac(M4 Max 128GB)本地方案结论:当前不可行,资产保留

- `/Volumes/Data/openh3` 已部署 h3ir + Qwen3-VL-8B-4bit(5.3GB)——但 **mlx-lm 0.32.2(最新)
  的 server 仅给 muse_spark 注册了图片 processor,Qwen VL 的 image_url 被「Only 'text'
  content type」拒绝**(chat_ok=True 仅文本);等上游支持后一条命令可复活。
- 网络制约:GitHub(brew/Portable Ruby)与 ollama.com 直链均不通(HTTP2 framing/0 字节),
  Ollama 路线也装不上。本机 pip 须走官方源(清华镜像不收录 open-h3-ir/mlx-lm);
  HF 下载须 `HF_HUB_DISABLE_XET=1`(Xet 协议被 hf-mirror 拒 401)。
- MLX 模型选型教训:Qwen2.5-VL 系 MLX 转换(2025 年初)与新版 mlx-lm 结构不匹配
  (缺 338 参数→generation thread died);须选近期转换版(Qwen3-VL-8B-Instruct-4bit 为 2025-10)。

### 部署完成标志(给宿主方的回执)

回执包含:①`h3ir doctor` 输出 ②四点 PoC 的通过情况与 `brief-sample.json` 原文
③`contract.json` 原文 ④实际端口/模型档位/vLLM 显存占用 ⑤start.sh 已就位。
宿主方收到后:核对 contract 字段 → 本机起 SSH 隧道(`autossh -M 0 -N -L
8420:127.0.0.1:8420 root@<服务器>`)→ env 切 `MINIMAXH3_IR_BACKEND=openh3` +
`MINIMAXH3_IR_OPENH3_URL=http://127.0.0.1:8420` → 重启后端看
`[IR提交](openh3) → [IR完成](openh3)` 日志链。



-----------------------------------------------

先把集成层最后一块短板补上——角色绑定 note 传递(治“6 张图被读成 6 个人”的根，不依赖模型档位)：

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.ts)
Added 4 lines, removed 1 line
  阿拉伯文: 'Arabic',
};

/** brief 单个附件条目(contract.asset_fields:name by sha256,kind 取 image) */
/** brief 单个附件条目(contract.asset_fields:name by sha256,kind 取 image;note 为绑定语义) */
export interface OpenH3BriefAsset {
  sha256: string;
  kind: 'image';
  role: string;
  /** 该参考图的用途说明(取自提示词中的部图/服装图绑成同一角色、
   *  标注场景图「仅风格参考」等;CLI 的 --image path:"the pilot" 注释语法即此字段) */
  note?: string;
}

/** brief 的 dialogue 条目(contract.dialogue_fields:text/language/speaker/voiceover) */

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.ts)
Added 40 lines
  return H3IR_ROLE_MAP[role] || 'subject';
}

/**
 * 从提示词提取每张参考图的「绑定语句」作为 asset note(2026-10-28 角色分裂根治项)。
 * 生产提示词的图片语义全在文本里(「面  <Picture 5>」「穿衣穿搭
 * 造型、装束样式严格遵守 <Picture 1>」「场景:参考 <Picture 7>…仅做风格参考」)——
 * 不传 note 时 analyzer 把每张图当独 ote 让它知道
 * 「Picture 5 的脸 + Picture 3 的衣服 = 同一个角色」「Picture 6 是风格参考不是主体」。
 *
 * 提取规则(刻意保守,宁缺毋滥):按句读切分(。;;\n 与中文分号),只收
 * ① 含 <Picture N> 引用 ② 句长 ≤120  超长)
 * 的短句,每图去重后最多 3 句、总长 ≤280 字拼接。
 * @returns 下标数组(0 起,对应图片序):传 note
 */
export function extractOpenH3AssetNote
  prompt: string,
  pictureCount: number,
): Array<string | undefined> {
  const byPic = new Map<number, string
  const sentences = prompt.split(/(?<=[。;;!?!?\n])|(?<=;)/);
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s || s.length > 120) continue
    const pics = [...s.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1]));
    if (!pics.length) continue;
    for (const n of new Set(pics)) {
      if (n < 1 || n > pictureCount) c
      const list = byPic.get(n) ?? [];
      // 归一后去重(分镜里同一条绑定句
      const norm = s.replace(/\s+/g, ' ');
      if (!list.some((x) => x === norm
      byPic.set(n, list);
    }
  }
  return Array.from({ length: pictureC
    const list = byPic.get(i + 1);
    if (!list?.length) return undefine
    const note = list.slice(0, 3).join(' | ').slice(0, 280);
    return note || undefined;
  });
}

/** 单张参考图「下载 + 哈希」结果(存 ABodyInit 原生接受) */
export interface OpenH3ImageAsset {
  sha256: string;

  Thought for 6s

service 侧接入 note,并补单测:

⏺ Update(backend/src/apps/portal/creator/shared/p3-ir.service.ts)
Added 1 line
  postOpenH3Brief,
  extractOpenH3IrText,
  extractOpenH3Dialogue,
  extractOpenH3AssetNotes,
  mapOpenH3Role,
  fetchOpenH3Capabilities,
  renumberPictureTags,

⏺ Update(backend/src/apps/portal/creator/shared/p3-ir.service.ts)
Added 8 lines, removed 2 lines

    // 1) 参考图逐张「下载 + 上传」(串行:图量≤9、单张秒级;失败语义按模式区分;
    //    role 映射为 h3ir 词汇表:first / last_frame→
    //    frame_anchor_last / reference_image→subject,contract v2 实测口径)
    const okAttachments: Array<{ sha2}> = [];
    //    frame_anchor_last / reference_image→subject,contract v2 实测口径)。
    //    note 携带提示词中该图的绑定同一人」/场景图「仅风格
    //    参考」等)——不传时 analyzer 会把每张图当独立主体(6 图变 6 人的角色分裂根因)
    const assetNotes = extractOpenH3A
      inputs.prompt,
      inputs.imageUrls.length,
    );
    const okAttachments: Array<{ sha2 note?: string }> = [];
    const failedIdx: number[] = [];
    let transferredCount = 0; // 实际计)
    for (let i = 0; i < inputs.imageUrls.length; i++) {

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/minimaxh3-ir.service.ts)
Added 5 lines, removed 1 line
          HTTP_TIMEOUT_MS,
        );
        if (transferred) transferredCount++;
        okAttachments.push({ sha256: enH3Role(role) });
        okAttachments.push({
          sha256: asset.sha256,
          role: mapOpenH3Role(role),
          note: assetNotes[i],
        });
      } catch (e) {
        const msg = (e as Error)?.message || String(e);
        if (isFl2v) {

⏺ Update(backend/src/apps/portal/creator/shared/p3-ir.service.ts)
Added 1 line
          sha256: a.sha256,
          kind: 'image' as const,
          role: a.role,
          ...(a.note ? { note: a.note } : {}),
        })),
        dialogue: dialogue.length ? dialogue : undefined,
      },

⏺ Update(backend/src/apps/portal/creator/shared/ppenh3-client.spec.ts)
Added 39 lines
  });
});

describe('extractOpenH3AssetNotes(绑定语句提取)', () => {
  const PROD_LIKE = [
    '【表演指令——角色必须活着】每个角色此刻都要有目标与阻碍,用行为和微表情去追逐。',
    '- 李艾艾(女):专属面部五官长相全程绝对不能改动;',
    '穿衣穿搭造型、装束样式严格遵守 <Picture 1>;',
    '- 场景:参考 <Picture 7>(商场门口) 要按剧情描述和需要进行调整',
    '【分镜1 | 3s】中景固定,李艾艾一手提着婴儿用品袋[图片1]、一手扶着腰从玻璃门里出来,一辆酒红色跑车[图片
2]急刹在路边,她目光抬向跑车,眉心从放松剧情发展与表演细节变化全身镜头',
  ].join('\n');

  it('面部/服装/场景绑定句分别归到对应图的 note', () => {
    const notes = extractOpenH3AssetNo
    expect(notes[4]).toContain('面部五官长相全程锁定完美复刻 <Picture 5>');
    expect(notes[0]).toContain('穿衣穿<Picture 1>');
    expect(notes[6]).toContain('图片仅做风格参考');
  });

  it('超长分镜句(>120字)不进 note,无绑> {
    const notes = extractOpenH3AssetNotes(PROD_LIKE, 7);
    expect(notes[1]).toBeUndefined(); 里出现
    expect(notes[2]).toBeUndefined();
  });

  it('重复出现的同一绑定句去重(分镜中
    const notes = extractOpenH3AssetNotes(
      '面部锁定 <Picture 3>。分镜里又 n面部锁定 <Picture 3>。',
      3,
    );
    expect(notes[2]).toBe('面部锁定 <Picture 3>');
  });

  it('无任何引用时全 undefined', () =>
    expect(extractOpenH3AssetNotes('没有任何图片引用的提示词', 3)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('putOpenH3Asset(资产上传)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();

  Thought for 3s, ran 2 shell commands

spec 漏了 import,补上：

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.spec.ts)
Added 1 line
  renumberPictureTags,
  extractOpenH3IrText,
  extractOpenH3Dialogue,
  extractOpenH3AssetNotes,
  mapOpenH3Role,
  putOpenH3Asset,
  fetchImageAsset,

  Thought for 8s, ran 2 shell commands

测试样例设计有误(第二句带前缀“分镜里又说”，本就不是同一句)——改成真实的“完全相同句子重复”场景：

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.spec.ts)
Added 11 lines, removed 3 lines
    expect(notes[2]).toBeUndefined();
  });

  it('重复出现的同一绑定句去重(分镜中
  it('完全相同的绑定句多次出现只收一次(分镜中逐字重复引用)', () => {
    const notes = extractOpenH3AssetNo
      '面部锁定 <Picture 3>。分镜里又说 面部锁定 <Picture 3>。\n面部锁定 <Picture 3>。',
      '面部锁定 <Picture 3>。第一分镜  \n第二分镜重复:面部锁定 <Picture 3>。',
      3,
    );
    expect(notes[2]).toBe('面部锁定 <Picture 3>');
    // 后两次出现带了「第X分镜重复:」 核心句在内且总量受控(≤3 句)
    expect(notes[2]).toContain('面部锁定 <Picture 3>');
    expect(notes[2]!.split(' | ').leng);
    // 逐字相同的重复不再叠加
    const dup = extractOpenH3AssetNote
      '面部锁定 <Picture 3>。\n面部锁定 <Picture 3>。',
      3,
    );
    expect(dup[2]).toBe('面部锁定 <Pic
  });

  it('无任何引用时全 undefined', () => {

  Thought for 16s, ran 2 shell commands

句尾句号保留问题——实现里剥掉句读符更干净：

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.ts)
Added 1 line, removed 1 line
  const byPic = new Map<number, string[]>();
  const sentences = prompt.split(/(?<=
  for (const raw of sentences) {
    const s = raw.trim();
    const s = raw.trim().replace(/[。;;\s]+$/, '');
    if (!s || s.length > 120) continue
    const pics = [...s.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1]));
    if (!pics.length) continue;

  Thought for 13s, ran 1 shell command

34/34 全过。补上"最佳"的最后一块:h3ir 的 efforttandard/max——质量优先给 max,env 可调):

⏺ Update(backend/src/apps/portal/creator/shared/ppenh3-client.ts)
Added 3 lines, removed 1 line
  language: string;
}

/** brief 请求体(字段名与 contract.brief_fields 一致:intent/assets/seconds/aspect/dialogue) */
/** brief 请求体(字段名与 contract.briets/seconds/aspect/dialogue/effort) */
export interface OpenH3BriefRequest {
  intent: string;
  seconds: number;
  aspect?: string;
  assets: OpenH3BriefAsset[];
  dialogue?: OpenH3DialogueLine[];
  /** 写作投入档位(fast/standard/max);max=更多写作与修正轮次,质量优先 */
  effort?: 'fast' | 'standard' | 'max';
}

/**

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/openh3/openh3-client.ts)
Added 1 line
  };
  if (request.aspect) body.aspect = re
  if (request.dialogue?.length) body.dialogue = request.dialogue;
  if (request.effort) body.effort = re
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/briefs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/minimaxh3-ir.service.ts)
Added 9 lines
const IR_SKILL_MODEL = (process.env.MINIMAXH3_IR_SKILL_MODEL || '').trim();
/** openh3 后端 sidecar 地址(env 配置,,缺失时 isH3IrModel 返回 false) */
const IR_OPENH3_URL = (process.env.MINIMAXH3_IR_OPENH3_URL || '').trim();
/**
 * openh3 写作投入档位(env MINIMAXH3_IR_OPENH3_EFFORT:fast/standard/max,默认 max)——
 * IR 质量优先(2026-10-28 用户定向"最  作与修正轮次,
 * 慢约一档但 degraded 概率最低;吞吐敏感可 env 降 standard
 */
const IR_OPENH3_EFFORT: 'fast' | 'standard' | 'max' = (() => {
  const v = (process.env.MINIMAXH3_IR_().toLowerCase();
  return v === 'fast' || v === 'standard' ? v : 'max';
})();
// Context-IR 支持的画幅(与适配器 H3_RATIOS 一致);空串=adaptive
const H3_RATIOS = ['21:9', '16:9', '4:;
// Context-IR 参考图上限(实测超 9 张报 400: invalid params, reference 场景参考图最多 9 张 (2013));

⏺ Update(backend/src/apps/portal/creator/shared/providers/comfyui/minimaxh3-ir.service.ts)
Added 1 line
          ...(a.note ? { note: a.note } : {}),
        })),
        dialogue: dialogue.length ? dialogue : undefined,
        effort: IR_OPENH3_EFFORT,
      },
      600_000,
    );

  Thought for 11s, ran 1 shell command







-----------------------------------------------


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

---

## 2026-10-28 深夜:首条生产 IR「效果很差」归因 + 四项修复(第三版改动)

### 归因:产物 100% 是 h3ir 确定性草稿兜底(status=degraded)

用户实测产出(白背景/四镜头推右定拉轮转/零剧情/4 句台词全堆 Shot 1 的 S1/Subject 1-10 角色分裂)
与 h3ir 源码 `draft.py` 模板**逐字一致**(DRAFT_CAMERA 轮转、"still in frame"、
"Room tone continues throughout the video."、summary 固定句、"The frame holds" 句式)。
**含义:5090 写作模型产物被 100+ 校验规则拒光,回退到不消费剧情的保底草稿**;
analyzer 确实读了图(Subject 描述有 mole/stubble 等像素级细节),但写作成果被整个丢弃。
编译 178s 也符合「compose+多轮 fix 仍失败」的形态。

### 我方四项修复(全部厂商层,单测 46/46,tsc 7 个存量错误基线不变)

| # | 问题 | 修复 |
|---|---|---|
| 1 | **note 提取失效(bug 实锤)**:切分正则 `;!?` 全是半角,生产绑定句 129-146 字+全角 `;` → 整句超 120 上限被丢 → 6 张人物图全部裸传(6 图 6 人根因) | 正则补全角 `;;;`,生产真实赌场提示词回归测试 |
| 2 | **观测黑洞**:响应信封 status/source/fallback_reason/rejected_rules 全被丢弃,degraded 发生日志无迹 | 新增 `extractOpenH3BriefMeta`,每次 brief 记录 status/source/analyzer/fix 轮次;**degraded 抛错中止**(用户决策:草稿兜底=出烂片,不如失败;进既有重试循环) |
| 3 | **场景图 role=subject** → Picture 7 被拆成桌子/轮盘/筹码/牌 4 个主体 | `resolveOpenH3AssetRole`:note 含「风格/画风参考」→ style,含「场景/环境+参考」→ environment;收紧正则防人物绑定句误判;首尾帧锚点绝不被改写 |
| 4 | **台词全挂 S1**:dialogue 未传 speaker,h3ir 兜底全归 Subject 1 | `extractOpenH3Dialogue` 建角色名单(【角色:X】+「- 名字(男/女)」条目),按台词前 800 字窗内最近提及归属 speaker(contract speaker 字段) |

### 待服务器侧排查(写作失败的真正原因)

- **拉 5090 的 `h3ir.log` 里 `falling back to the draft — …` 行** → 看是哪条规则拒的
  (新版后端日志也会打 rejected_rules,重跑一次即可见)。
- 确认当前 VL 模型档位(7B 还是 32B):响应 provenance.analyzer_model 现已入日志。
- 2026-10-28 23 时许 `http://xn-e.suanjiayun.com:60225` 完全不通(curl 连接失败)——
  服务器可能停机或切 ComfyUI 模式,重测前先确认 IR 模式在线。

---

## 2026-10-28 深夜②:新 sidecar(62648)六轮实测——7B 是能力天花板,必须升 32B

测试设施:`tests/irtest/`(生产真实提示词快照 + 7 张生产参考图[Pic7 为替代场景图,原图已删]
+ `run-brief-test.ts` 复用厂商层真实函数装配请求,每轮 request/response/ir-prompt/summary 全落盘)。
运行:`cd backend && npx ts-node --transpile-only ../tests/irtest/run-brief-test.ts <轮次> max`。

### 六轮矩阵(全部 effort=max,7 图+4 台词+2351 字生产意图)

| 轮 | 变量 | 结果 | rejected_rules |
|---|---|---|---|
| 01 | 修复后全量装配 | degraded | P5(相机词汇)+D4(梭哈句) |
| 02 | +shots=4 +creativity=restrained | degraded | D4×4(**台词全丢**——restrained 让 7B 保守到不敢写台词,禁用) |
| 03 | +shots=4(balanced) | degraded | P5+D4×3 |
| 04 | +shots=4 +针对性 constraints | degraded | P5+D10×4(台词全回来了但**每句重复进 2 个 <d>**) |
| 05 | **简单对照**(1 图+107 字+2 台词) | ✅ **ready**,3.6s,0 修正轮 | 无 |
| 06 | 配对 note+自动 shots(=生产新装配) | degraded | P5+D4×3 |

### 结论

1. **服务器功能正常,7B 写作模型扛不住生产复杂度**——简单提示词秒过;生产复杂度下
   在「丢台词/重复台词/相机词汇缺失」之间反复横跳,2 轮修正(MAX_FIX_ROUNDS 硬编码)救不回。
   **唯一根治:按 Runbook 任务 A 升 Qwen2.5-VL-32B-Instruct-AWQ**——62648 实测
   analyzer_model 仍是 `qwen2.5-vl-7b-instruct-awq`,32B 从未落地。
2. **我方四项修复 + 两项新增全部验证生效**(round-06 请求级核对):
   note 全提取(全角分号修复)/场景图 role=style(Picture 7 不再拆成多主体,被拒产物中
   已正确表述为 "style and composition reference")/台词 speaker 全对(荷一官/苏一福/林一宸)
   /状态全量入日志+degraded 抛错;新增:**跨图「同一人物」配对 note**(角色定义行含 ≥2 图时
   互指,治 6 图 6 人)与 **shots 自动预声明**(extractOpenH3ShotCount 取【分镜N】最大 N)。
   单测 51/51,tsc 7 个存量错误基线不变。
3. **creativity=restrained 禁用**(台词全丢);constraints 写法有方向性价值(台词全召回),
   待 32B 到位后再评估是否纳入生产。
4. 升 32B 后验收:重跑 `round-07`(生产全量)——通过标准 status=ready + Subject ≤4
   (3 角色合并+场景 style)+ 4 句台词各一次且说话人正确 + rejected_rules 为空。

---

## 2026-10-29:32B 实测五轮(round-07~14)归因 + direct 模式(自研 sidecar 替代 h3ir 写作管线)

### 32B 实测结论(round-07~14,全记录 tests/irtest/rounds/)

1. **32B 内容已达生产级**:剧情四拍、动作弧线、说话人全对(round-08/11 证据)——7B 时代的内容崩坏治愈。
2. **但 h3ir 管线本身是污染源**:
   - compose 首过偶有 markdown 装饰(`### **标题:**`),触发校验失败进 fix 轮;
   - **fix 轮(模型自改)越修越坏**:丢台词(round-09 把 2 句写进"修改说明"而正文没有)、
     抄校验规则例句(`[video editing] <Video 1>` 幻觉)、开头加寒暄、结尾加解释段;
   - 5 轮生产复杂度仅 **1 轮 ready**(round-11,槽位标记首过),其余全部 degraded 且被拒稿不可用。
3. **关键正面对照(round-11)**:台词剥离后在原位留 `[DIALOGUE-N]` 槽位标记 →
   首过 ready+0 修正轮+台词全部落位+说话人全对。证明「首过不出错」是命门,fix 轮是毒药。

### 决策:direct 模式(用户拍板,一步到位)

h3ir 写作管线整个绕开:**我方 h3-skill 提示词(skill 后端生产验证同一套)直接组装
OpenAI 多模态消息 → 自研 ir-sidecar(薄代理)转发 32B vLLM**。提示词完全自控、
无修正轮、VL 真读图;h3ir 服务停用不卸载(env 可回切 briefs)。

### 改动清单

| 文件 | 内容 |
|---|---|
| `openh3/sidecar/ir-sidecar.py` | 新增。服务器侧薄代理:GET /health + POST /v1/ir-write(转发 vLLM 127.0.0.1:8000),监听 8080 与 ComfyUI 分时;复用 h3ir venv(fastapi/uvicorn/httpx) |
| `openh3/openh3-direct.ts` + spec | 新增。buildOpenH3DirectMessages(图文交错+note)/validateOpenH3DirectOutput(台词逐字+幻觉媒体+图片越界,比 skill 严)/postOpenH3DirectWrite;单测 12 项 |
| `minimaxh3-ir.service.ts` | `MINIMAXH3_IR_OPENH3_MODE=direct` 分支(callOpenH3DirectOnce);横幅带 mode;briefs 路径逐字节保留可回切 |
| `openh3-client.ts` | 槽位标记 slotMarkers(round-11 关键变量,env MINIMAXH3_IR_OPENH3_SLOTS 默认开)/speaker 富化(名字+参考图锚点)/面部图防污染后缀(「仅面部参考」)/被拒稿机械自愈(degraded 时的兜底,briefs 路径) |
| `tests/irtest/` | 测试设施:生产真实提示词+7 图+run-brief-test.ts(IR_SIMPLE/IR_SLOTS/IR_CONSTRAINTS 旋钮),14 轮全记录 |

### 附录 C:服务器部署 ir-sidecar Runbook(给服务器端 AI)

> 前提:vLLM 32B 已在跑(127.0.0.1:8000,served-name=vl)。本任务:停用 h3ir,
> 在同一端口(8080)起 ir-sidecar。vLLM 不动。

```bash
# 1) 文件就位(宿主方仓库路径,scp 或 git 同步):
#    backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/ir-sidecar.py
#    → /root/sj-fs/openh3/sidecar/ir-sidecar.py
mkdir -p /root/sj-fs/openh3/sidecar
# 2) 停 h3ir(保留 venv,不卸载,可回切)
pkill -f "h3ir serve" || true
# 3) 起 sidecar(复用 h3ir venv,依赖已随 open-h3-ir 装齐)
source /root/sj-fs/openh3/venv/h3ir/bin/activate
VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python /root/sj-fs/openh3/sidecar/ir-sidecar.py --host 0.0.0.0 --port 8080 \
  > /root/sj-fs/openh3/logs/ir-sidecar.log 2>&1 &
# 4) 验收
curl -s http://127.0.0.1:8080/health   # 期望 {"ok":true,...,"models":["vl"]}
curl -s http://127.0.0.1:8080/v1/ir-write -H 'content-type: application/json' -d '{
  "messages":[{"role":"user","content":"用一句话介绍你自己"}],
  "max_tokens":64
}' | head -c 300   # 期望 200 + {"text":...}
# 5) start.sh/mode 脚本同步:把 h3ir serve 行替换为上面的 sidecar 启动行(分时脚本同改)
```

宿主方切换:env `MINIMAXH3_IR_OPENH3_MODE=direct`(URL 不变,8080 同端口)→ 重启后端 →
日志看 `[IR提交](openh3-direct) → [IR完成](openh3-direct)`。
回切:env 去掉 MODE 或 =briefs + 服务器起 h3ir。

---

## 2026-10-30:新 IR 专机(i-1.gpushare.com:43027)基准实测 + 说话人归属 v2

### 基准设施

`tests/irtest/cases/alley/`:古装窄巷用例——build 库 official 行的**同一份输入**
(原提示词 + 12 图按官方口径截前 9)+ `official-ir.txt` 官方产出(裁判基准)。
官方基准判词:主体合并(脸+衣合一)、表演弧线、台词逐字全满分;但**丢了 2 张脸照**
(Picture 10/12 被 9 图截断丢弃)——天花板是「剧情满分+图片覆盖 75%」。
(注意:基准搭建时踩了道具图选错的坑——两条「麻绳」道具行取第一条是铜壶,
**多候选资产必须目检**,已修正为真麻绳。)

### 四轮结果(全记录 rounds/bench-*)

| 轮 | 用例 | 结果 | 说明 |
|---|---|---|---|
| bench-alley-01 | 古装 | 422 over-capacity | 12 图超 h3ir 上限 9——官方当年也是截 9 跑的 |
| bench-alley-02 | 古装 | ✅ ready(71s,0 修正轮) | 剧情/动作全保留;但「清鸢回家吧」错给打手(我方归属 bug) |
| bench-alley-03 | 古装 | degraded → **自愈成功**(8348 字) | 自愈首次实战立功:标题去装饰/台词去重/前缀归一/裁尾声 |
| bench-alley-04 | 古装 | degraded,自愈正确拒绝 | 修正轮把台词写进「修改说明」清单而正文没有——内容缺失拒收 |
| bench-casino-05 | 赌场 | ✅ **ready**,质量新高 | 4 台词逐字落位;**服装污染消失**(林一宸终穿礼服,retention 出现 attribute_transfer);「开牌」无提示由模型自决 |

### 本轮代码改动(厂商层,75/75 单测,tsc 基线不变)

1. **说话人归属 v2**:① 语境裁到当前分镜(跨分镜提及不干扰)② 介词宾语剔除
   (从X后/向X/对X…不是说话人)③ 冲突熔断(台词前 100 字内有另一角色名→不归属,
   让模型从语境自决——错误提示比没有更糟,实测模型会照错)。花名册正则兼容
   【角色:X(…)】带参形态。
2. **自愈门槛加固**:台词必须在 detailed_description 段内的 <d> 中(防修正轮
   「修改说明」清单混入计数);自愈加清 --- 分隔线。
