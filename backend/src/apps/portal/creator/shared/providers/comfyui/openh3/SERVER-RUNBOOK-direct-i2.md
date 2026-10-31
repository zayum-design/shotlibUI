# IR 专机全切 direct 模式 Runbook(i-2.gpushare.com:34565)

> 目标:废弃 h3ir 写作管线,全量切换 ir-sidecar direct 模式——我方 h3-skill 提示词
> 直喂本机 vLLM(32B VL),无 compose/fix、无 analyzer 剪枝。vLLM 保留不动,
> 只把对外的 h3ir 换成 ir-sidecar,**复用原端口(容器 8080 ↔ 公网 34565)**,
> 平台映射与后端 URL 均不用改,后端仅加 `MINIMAXH3_IR_OPENH3_MODE=direct`。

## 现状(切换前)

```
公网 http://i-2.gpushare.com:34565 → 容器 8080 → h3ir(/v1/briefs)
容器内:vLLM 127.0.0.1:8000(Qwen2.5-VL-32B-AWQ,served-model-name=vl)
```

## 切换后

```
公网 http://i-2.gpushare.com:34565 → 容器 8080 → ir-sidecar(/v1/ir-write)
容器内:vLLM 127.0.0.1:8000(不动)
```

---

## 步骤(在 IR 专机容器内执行)

### 1) 拿到 ir-sidecar.py

仓库文件:`backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/ir-sidecar.py`
放到服务器(假设沿用 h3ir 目录 `/root/sj-fs/openh3`):

```bash
mkdir -p /root/sj-fs/openh3/sidecar /root/sj-fs/openh3/logs
# 用 scp 或粘贴把 ir-sidecar.py 放到 /root/sj-fs/openh3/sidecar/ir-sidecar.py
ls -l /root/sj-fs/openh3/sidecar/ir-sidecar.py   # 确认存在
```

### 2) 确认 vLLM 仍在跑(direct 依赖它,不动)

```bash
curl -s http://127.0.0.1:8000/v1/models | head -c 200; echo
# 期望:返回含 "vl" 的模型列表。若没有,先按原 runbook 起 vLLM(见文末附录)。
```

### 3) 停掉 h3ir(只停写作管线,vLLM 保留)

```bash
# 找到 h3ir serve 进程并停掉
ps auxww | grep -i "h3ir serve" | grep -v grep
pkill -f "h3ir serve"
sleep 2
# 确认 8080 已空出
ss -tlnp | grep ':8080' || echo "8080 已释放"
```

### 4) 起 ir-sidecar(占用容器 8080,公网仍走 34565)

```bash
# 复用 h3ir 的 venv(fastapi/uvicorn/httpx 已随 open-h3-ir 装好)
source /root/sj-fs/openh3/venv/h3ir/bin/activate

VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python /root/sj-fs/openh3/sidecar/ir-sidecar.py --host 0.0.0.0 --port 8080 \
  > /root/sj-fs/openh3/logs/ir-sidecar.log 2>&1 &

sleep 5
curl -s http://127.0.0.1:8080/health; echo
# 期望:{"ok":true,"vllm_url":"http://127.0.0.1:8000/v1","model":"vl","models":["vl"]}
# 若 ok:false → vLLM 没起或模型名不是 vl,回第 2 步核对
```

### 5) 从公网验证(本机或任意机器)

```bash
curl -s http://i-2.gpushare.com:34565/health; echo
# 期望:{"ok":true,...,"models":["vl"]}
```

### 6) 带图实测(direct 的真实验收——必须带图,纯文本过不代表 VL 通路正常)

```bash
# 准备一张测试图 test.png(任意人物/场景图),先算 sha 再上传不必要——direct 由
# 后端在消息里带 URL,服务器内网拉 OSS。这里直接用一条最小多模态消息验证:
curl -s http://i-2.gpushare.com:34565/v1/ir-write \
  -H 'content-type: application/json' \
  -d '{
    "messages":[
      {"role":"system","content":"你是 IR 提示词写作器。"},
      {"role":"user","content":[
        {"type":"text","text":"用一句话描述这张图里的人物穿着。"},
        {"type":"image_url","image_url":{"url":"https://local-shotlib-test.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/1/drama/9797ee9a-af56-4af5-b7c7-1a0ec7a82a7c/image/ai_1793016111462_9ddfaf.jpg"}}
      ]}
    ]
  }'; echo
# 期望:返回 {"text":"...(对图中唐代荷官服装的描述)...","finish_reason":"stop",...}
# 若 text 为空/finish_reason=length → 调大 max_tokens;若 502 → 看 ir-sidecar.log
```

---

## 后端(dev)切换配置

`backend/.env.development` 加一行(URL 不变):

```env
MINIMAXH3_IR_OPENH3_MODE=direct
```

重启 dev 后端,启动横幅应显示 `mode=direct`。然后对片段点「重新 IR 优化」。

---

## 验收标准(direct 首测)

- 日志 `[IR提交](openh3-direct)` + `参考清单` 全量打印
- 产物六段齐全(subject_definitions/summary/retention_analysis/detailed_description/overall_soundscape/non_diegetic_music)
- 台词逐字、说话人正确(苏福两句都归苏福)
- 全部 7 张参考图被引用(无 analyzer 剪枝环节,不应再丢图)
- 单次耗时 ~60-90s(无修正轮,不再 150s+)

## 回滚

```bash
pkill -f ir-sidecar.py
source /root/sj-fs/openh3/venv/h3ir/bin/activate
H3IR_LLM_URL=http://127.0.0.1:8000/v1 H3IR_LLM_MODEL=vl \
  nohup h3ir serve --host 0.0.0.0 --port 8080 > /root/sj-fs/openh3/logs/h3ir.log 2>&1 &
# 后端 env 把 MINIMAXH3_IR_OPENH3_MODE=direct 删掉(默认回 briefs),重启
```

## 附录:vLLM 若没在跑

```bash
source /root/sj-fs/openh3/venv/h3ir/bin/activate
HF_HUB_OFFLINE=1 nohup vllm serve /root/sj-fs/openh3/models/qwen25-vl-32b-awq \
  --served-model-name vl --host 127.0.0.1 --port 8000 \
  --max-model-len 32768 --gpu-memory-utilization 0.85 \
  > /root/sj-fs/openh3/logs/vllm.log 2>&1 &
# 等权重加载(~1-2 分钟)后 curl http://127.0.0.1:8000/v1/models 确认
```
