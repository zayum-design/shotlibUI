# L40S 48GB 专职 IR 服务器 Runbook(Qwen2.5-VL-32B-AWQ 最佳档)

> **给 L40S 服务器端 AI**:这台 48GB L40S 将作为**专职 IR(视频提示词编译)服务器**:
> vLLM(Qwen2.5-VL-32B-Instruct-AWQ)+ h3ir(open-h3-ir==0.4.1)。另一台 5090 回归专职
> 视频生成,本机不再与任何生成任务分时。宿主方后端(在用户 Mac)经网络访问你的 h3ir。
> 逐节执行,每步有验收;不过就停,保存完整报错回报,不要绕过。

## 0. 档位决策(为什么是 32B-AWQ)

| 候选 | 权重+32k KV | 48GB 单卡 | 结论 |
|---|---|---|---|
| **Qwen2.5-VL-32B-Instruct-AWQ** | ~19+8=27GB | ✅ 从容,可并发 | **本方案**(OpenH3-IR 作者基准 27B 之上) |
| Qwen2.5-VL-72B-Instruct-AWQ | ~40+10=50GB | ❌ 放不下 32k 上下文 | 需双卡(vLLM `-tp 2`),本方案留的天花板 |
| Qwen3-VL-30B-A3B-AWQ(MoE) | ~17+8=25GB | ⚠️ 第三方量化 | 可选速度档,质量验收后再说 |

## 1. 硬约束

1. vLLM **只监听 127.0.0.1:8000**,绝不公网;h3ir 对外监听见 §3 网络形态。
2. 版本锁死 `open-h3-ir==0.4.1`;升级须宿主方确认。
3. **换模型/换模型名必清 `~/.local/share/h3ir/cache/cards/`**(缓存键含 model_id,旧卡片
   会让带图请求走旧配置——已踩过的坑)。
4. 模型名三处一致:vLLM `--served-model-name vl` = h3ir `H3IR_LLM_MODEL=vl`,写死脚本。
5. 全程 `HF_HUB_OFFLINE=1`(模型走 ModelScope 下载后离线跑,根绝在线拉取)。

## 2. 系统自检

```bash
nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv   # L40S 48GB,记录已用
python3 --version                                                     # 需 3.10~3.12
df -h /root                                                           # 模型+venv 需 ~25GB
curl -sI --max-time 8 https://modelscope.cn | head -1                # 下载源可达
ss -tlnp | grep -E ':(8000|8080|8420)' || echo "端口空闲"
```

## 3. 网络形态(二选一,按本机实际情况)

**形态 A(有公网 IP / 安全组可开端口)**:h3ir 监听 `0.0.0.0:8420`,安全组/防火墙只放行
8420 给宿主方出口 IP(更佳);回传 `http://<公网IP>:8420`。

**形态 B(算家云式单端口映射)**:平台控制台「开放端口」映射到容器 8080,h3ir 监听
`0.0.0.0:8080`,回传平台分配的独立地址。

**先探测本机属于哪种**:有公网 IP 直连能力 → A;平台容器+网页控制台 → B。
两种形态的启动脚本仅在 h3ir 的 `--port` 上不同,下文以变量 `$H3IR_PORT` 表示(=8420 或 8080)。

## 4. 部署(全量,新机从零)

```bash
# 4.1 工作目录(数据盘/大容量挂载点;找不到就 /root/openh3 并在回执注明)
export OPENH3_HOME=/root/openh3    # 按实际数据盘调整
mkdir -p $OPENH3_HOME/{models,logs,venv,assets} && cd $OPENH3_HOME

# 4.2 venv + 安装(pip 若走国内镜像缺包,加 -i https://pypi.org/simple)
python3.12 -m venv venv/h3ir 2>/dev/null || python3 -m venv venv/h3ir
source venv/h3ir/bin/activate && pip install -U pip
pip install open-h3-ir==0.4.1
pip install -U vllm
pip install -U modelscope pillow
h3ir controls    # 验收:0 failing

# 4.3 模型下载(ModelScope,~19GB)
modelscope download --model Qwen/Qwen2.5-VL-32B-Instruct-AWQ \
  --local-dir $OPENH3_HOME/models/qwen25-vl-32b-awq
# 验收:config.json + safetensors 分片齐全,du -sh ≈19GB

# 4.4 启动脚本(H3IR_PORT 按第 3 节形态替换)
cat > $OPENH3_HOME/start.sh <<EOF
#!/usr/bin/env bash
# L40S 专职 IR:vLLM(32B,127.0.0.1)+ h3ir(0.0.0.0:\$H3IR_PORT)。幂等。
set -e
export OPENH3_HOME="\$(cd "\$(dirname "\$0")" && pwd)"
source "\$OPENH3_HOME/venv/h3ir/bin/activate"
if ! curl -s --max-time 3 http://127.0.0.1:8000/v1/models | grep -q '"vl"'; then
  pkill -f "vllm serve" 2>/dev/null || true; sleep 3
  HF_HUB_OFFLINE=1 nohup vllm serve "\$OPENH3_HOME/models/qwen25-vl-32b-awq" \\
    --served-model-name vl --host 127.0.0.1 --port 8000 \\
    --max-model-len 32768 --gpu-memory-utilization 0.85 \\
    > "\$OPENH3_HOME/logs/vllm.log" 2>&1 &
fi
until curl -s http://127.0.0.1:8000/v1/models | grep -q '"vl"'; do sleep 5; done
if ! curl -s --max-time 3 http://127.0.0.1:\$H3IR_PORT/v1/capabilities >/dev/null 2>&1; then
  pkill -f "h3ir serve" 2>/dev/null || true; sleep 2
  H3IR_LLM_URL=http://127.0.0.1:8000/v1 H3IR_LLM_MODEL=vl \\
  nohup h3ir serve --host 0.0.0.0 --port \$H3IR_PORT > "\$OPENH3_HOME/logs/h3ir.log" 2>&1 &
fi
sleep 2
curl -s http://127.0.0.1:\$H3IR_PORT/v1/capabilities | head -c 200; echo; echo IR OK
EOF
chmod +x $OPENH3_HOME/start.sh

# 4.5 首次启动(冷启 vLLM 加载 19GB 权重约 1~3 分钟)
rm -rf ~/.local/share/h3ir/cache/cards/*   # 铁律:新部署先清缓存
bash $OPENH3_HOME/start.sh
# 验收:
ss -tlnp | grep -E ':(8000|'"$H3IR_PORT"')'   # 127.0.0.1:8000 + 0.0.0.0:H3IR_PORT
nvidia-smi --query-gpu=memory.used --format=csv   # 预期 ~40GB(0.85×48)
```

## 5. 带图验收(必须带图;纯文本 ready 不覆盖 analyzer 路径)

```bash
cd $OPENH3_HOME/assets
python3 -c "from PIL import Image,ImageDraw; img=Image.new('RGB',(768,1024),(70,90,140)); d=ImageDraw.Draw(img); d.ellipse([280,150,488,358],fill=(235,220,200)); d.polygon([(300,358),(468,358),(520,780),(248,780)],fill=(30,30,35)); img.save('test-ref.png')"
SHA=$(sha256sum test-ref.png | cut -d' ' -f1)
curl -s -X PUT --data-binary @test-ref.png http://127.0.0.1:$H3IR_PORT/v1/assets/$SHA

# 生产级复杂用例(中文剧情+绑定 note+台词 dialogue+effort=max——与宿主方真实负载同构)
curl -s http://127.0.0.1:$H3IR_PORT/v1/briefs -H 'content-type: application/json' -d '{
  "intent":"现代商场门口,白天。年轻女人一手提着婴儿用品袋一手扶腰走出玻璃门,步伐从平稳到放缓;一辆酒红色跑车急刹在路边,她脚步顿住,目光从台阶抬向跑车,眉心从放松到微微蹙起,手指逐渐收紧。国漫3D动画电影质感,高对比自然光。",
  "seconds":10,
  "assets":[{"sha256":"'"$SHA"'","kind":"image","role":"subject",
             "note":"女主服装造型参考,面部锁定另一张面部照,本图仅服装与发型"}],
  "dialogue":[{"text":"站住。你就是李艾艾吧?","language":"Chinese"}],
  "effort":"max"
}' | tee $OPENH3_HOME/assets/brief-l40s-test.json | head -c 400
```

**验收标准(回传 brief-l40s-test.json 全文)**:
- `"status"` = `ready`(非 degraded);
- detailed_description 含实际剧情(扶腰出门/急刹/顿住/眉心变化),非模板句;
- 台词 `<d>[Chinese] 站住。你就是李艾艾吧?</d>` 逐字在 shots 中;
- `provenance.analyzer_model` 为本地 32B 路径;
- 记录编译耗时(effort=max 预期 30~90s)。
- 若仍 degraded:回传 `fallback_reason` + `rejected_rules` 原文(定性是模型还是规则)。

## 6. 天花板:双 L40S 上 72B(将来可选)

若加第二张 L40S:`vllm serve …-tp 2 --gpu-memory-utilization 0.92` 跑
`Qwen2.5-VL-72B-Instruct-AWQ`(40GB 权重分双卡,KV 充裕)。部署结构不变,只换模型目录
与 `-tp 2`。**换模型必清 h3ir 缓存**(铁律 3)。

## 7. 运维速查

| 操作 | 命令 |
|---|---|
| 起/停 | `bash $OPENH3_HOME/start.sh` / `pkill -f "vllm serve"; pkill -f "h3ir serve"` |
| 日志 | `tail -f $OPENH3_HOME/logs/{vllm,h3ir}.log` |
| 健康 | `curl -s http://127.0.0.1:$H3IR_PORT/v1/capabilities \| head -c 200` |
| 坑档案 | 与 5090 runbook 相同(毒缓存/名字漂移/纯文本盲区/验证必带图),处置见彼文档 §运维 |

## 8. 回执格式

①§2 自检输出;②网络形态(A/B)与最终对外地址;③§4.5 的 ss/nvidia-smi;④
`brief-l40s-test.json` 全文与编译耗时;⑤异常与处置记录。
宿主方收到后:后端 env 切到本机地址 → 用真实片段(李艾艾)重测 → 与 skill 输出逐段对比。
