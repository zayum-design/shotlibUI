# IR direct 锁定台词修复 — 服务器端 AI 执行文档

> 目标：在 IR 专机的 `ir-sidecar.py` 中，于请求转发 vLLM 前，把原始提示词中的锁定台词以编号清单追加到最后一条用户文本消息末尾，降低 32B 模型翻译、改写、漏写中文台词的概率。
>
> **不需要调整模型权重、vLLM 参数、temperature，也不允许放宽 NestJS 后端的逐字校验。**
>
> 本文档可直接交给服务器端 AI 执行。只修改 sidecar；不要重启 vLLM，不要操作 ComfyUI。

---

## 1. 故障与修复方向

当前 direct 请求只在 system prompt 中笼统要求“台词保持原语言、逐字不改”。原始台词埋在长提示词中，模型会偶发：

- 把中文台词整句翻译成英文，却仍标 `[Chinese]`；
- 改写台词或标点；
- 多台词片段漏句、错位。

NestJS 后端因此报：

```text
openh3 direct 输出校验失败(mode=REF2V):
锁定台词未逐字出现在 <d> 中: …(已自动重试2次)
```

**修复必须发生在输入侧**：sidecar 从 `【原始提示词】` 提取台词，把逐字清单追加到同一条用户文本的末尾，利用近因效应明确要求模型复制。

禁止采用以下“假修复”：

1. 在模型返回后把英文/改写台词替换为中文；
2. 删除或放宽后端逐字校验；
3. 自动改原始台词、统一标点来迎合模型；
4. 只靠增加重试次数碰运气。

---

## 2. 修改文件与运行边界

服务器部署文件：

```text
/root/sj-fs/openh3/sidecar/ir-sidecar.py
```

日志：

```text
/root/sj-fs/openh3/logs/ir-sidecar.log
```

运行链路：

```text
NestJS → ir-sidecar:8080 → vLLM 127.0.0.1:8000
```

只允许修改 `ir-sidecar.py`，并可新增一个纯函数测试文件。不要修改 vLLM 启动参数，不要改公网端口，不要动其他服务。

先备份：

```bash
export IR_HOME=/root/sj-fs/openh3
cp "$IR_HOME/sidecar/ir-sidecar.py" \
  "$IR_HOME/sidecar/ir-sidecar.py.bak-20261031-dialogue-guard"
```

---

## 3. 实现要求

### 3.1 提取口径与 NestJS 保持一致

支持两种台词形态：

1. 已有标签：`<d>[Chinese] 台词</d>`，语言标签保留；
2. 前端花括号：`{中文台词}`，语言按 `Chinese`。

花括号提取限制：单行、1～300 字、含中文；英文/数字参数花括号不误判。

台词中的 `<Picture N>` 是图片引用，不属于口播，提取时剥离；剥离后收敛连续空白并 trim。

多个台词按在原始提示词中的出现顺序编号。

### 3.2 在 sidecar 顶部增加

在现有 `import re` 不存在时补上；已有则复用，不要重复 import。

```python
import re


_DIALOGUE_BRACE_RE = re.compile(r"\{([^{}\n]{1,300})\}")
_DIALOGUE_TAG_RE = re.compile(r"<d>\s*\[([^\]]+)\]\s*([\s\S]*?)</d>")
_DIALOGUE_PICTURE_RE = re.compile(r"<Picture\s+\d+>")
_DIALOGUE_CHINESE_RE = re.compile(r"[一-鿿]")


def _clean_locked_dialogue(text: str) -> str:
    """图片标记不属于口播;其他文字与标点必须原样保留"""
    cleaned = _DIALOGUE_PICTURE_RE.sub("", text or "")
    return re.sub(r"\s{2,}", " ", cleaned).strip()


def extract_locked_dialogues(prompt: str) -> list[tuple[str, str]]:
    """按原文顺序返回 (language, 逐字台词)"""
    found: list[tuple[int, str, str]] = []

    for match in _DIALOGUE_TAG_RE.finditer(prompt or ""):
        language = (match.group(1) or "Chinese").strip() or "Chinese"
        text = _clean_locked_dialogue(match.group(2))
        if text:
            found.append((match.start(), language, text))

    for match in _DIALOGUE_BRACE_RE.finditer(prompt or ""):
        text = _clean_locked_dialogue(match.group(1))
        # 与后端口径一致:花括号只提取含中文的段,英文参数保留原样且不当台词
        if text and _DIALOGUE_CHINESE_RE.search(text):
            found.append((match.start(), "Chinese", text))

    found.sort(key=lambda item: item[0])
    return [(language, text) for _, language, text in found]


def inject_locked_dialogue_guard(messages: list[Any]) -> int:
    """把锁定台词追加到最后一个含【原始提示词】的用户文本块;返回锁定句数"""
    for message in reversed(messages):
        if message.get("role") != "user":
            continue
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for part in reversed(content):
            if part.get("type") != "text":
                continue
            text = part.get("text") or ""
            marker = "【原始提示词】"
            if marker not in text:
                continue
            original_prompt = text.split(marker, 1)[1]
            dialogues = extract_locked_dialogues(original_prompt)
            if not dialogues:
                return 0

            lines = [
                "\n\n【锁定台词——最高优先级,输出前逐句核对】",
                f"本次共 {len(dialogues)} 句锁定台词。必须分别逐字复制到 "
                "detailed_description 中对应镜头的 <d>[语言] …</d> 内,每句恰好一次。",
                "禁止翻译、改写、润色、增删字、改变标点、合并或拆分;只改写非台词部分。",
                "[DIALOGUE-N] 仅用于定位,不得把编号本身写进最终产物。",
            ]
            for index, (language, dialogue) in enumerate(dialogues, start=1):
                lines.append(
                    f"[DIALOGUE-{index}] <d>[{language}] {dialogue}</d>"
                )
            part["text"] = text + "\n".join(lines)
            return len(dialogues)
    return 0
```

注意：`Any` 已由现有文件从 `typing` 导入，直接使用；不要重复导入。

### 3.3 在 `ir_write` 组装 payload 前调用

定位现有代码：

```python
payload = {
    "model": body.get("model") or VLLM_MODEL,
```

在它之前插入：

```python
locked_dialogue_count = inject_locked_dialogue_guard(messages)
print(
    f"[ir-write] locked_dialogue_guard count={locked_dialogue_count}",
    flush=True,
)
```

不要在日志打印完整提示词、台词全文、图片 URL 或密钥。

### 3.4 保持原有行为

- 有台词：只向原文本块末尾追加清单，不删除或替换原始提示词。
- 无台词：`count=0`，请求保持原样。
- 图片 content 数组顺序、图片 URL、system prompt、max_tokens、temperature、seed 全部不变。
- 本阶段**不替换为 `[DIALOGUE-N]` 原位锚点**；先验证末尾清单效果，避免一次引入两种变化。

---

## 4. 本地纯函数测试（不上 GPU）

服务器 AI 应新建测试，至少覆盖以下断言：

1. `下午三点，门给你们留着。敢来就行。` 中文逗号、句号逐字保留；
2. 三句台词按原文顺序编号；
3. `凯悦<Picture 10>婚礼酒店` 提取为 `凯悦婚礼酒店`；
4. `{English only}` 不被当成中文台词；
5. 无台词时消息完全不变；
6. 图片 part 和 system message 不变；
7. 清单位于原始提示词之后，并含明确 `<d>[Chinese] …</d>` 示例。

可用 Python 标准库 `unittest`，无需新增依赖。完成后执行：

```bash
cd /root/sj-fs/openh3/sidecar
python -m py_compile ir-sidecar.py
python -m unittest -v test_ir_sidecar_dialogue.py
```

**编译或测试失败不得重启部署。**

---

## 5. 只重启 ir-sidecar

不要重启 vLLM。先确认当前进程与端口：

```bash
pgrep -af 'ir-sidecar.py'
ss -tlnp | grep ':8080'
```

若当前按 Runbook 使用 nohup 运行，停止旧 sidecar 后重新启动：

```bash
export IR_HOME=/root/sj-fs/openh3
source "$IR_HOME/venv/h3ir/bin/activate"

# 对 pgrep 找到的 sidecar PID 执行 kill;不要杀 vLLM
kill <旧 sidecar PID>

VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python "$IR_HOME/sidecar/ir-sidecar.py" --host 0.0.0.0 --port 8080 \
  > "$IR_HOME/logs/ir-sidecar.log" 2>&1 &

sleep 3
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

若服务器实际由 systemd/supervisor 管理，则使用对应管理方式重启 sidecar，不要再起第二个进程。

健康检查必须返回：

```json
{"ok":true,"model":"vl","models":["vl"]}
```

---

## 6. 验收（必须做真实 direct 请求）

由用户在 stable 环境对单个片段点击“重新 IR 优化”，先不要点整批生成视频。

至少验证：

1. 含 `下午三点，门给你们留着。敢来就行。` 的片段；
2. 含三句台词的复杂多镜头片段；
3. 无台词片段（确认无副作用）。

sidecar 日志应出现：

```text
[ir-write] locked_dialogue_guard count=N
```

NestJS 最终必须自然通过原有校验：

```text
[IR完成](openh3-direct)
```

检查返回产物：

- 所有锁定台词逐字位于 `<d>[Chinese] …</d>`；
- 没有整句英文化；
- 没有漏句、重复、串句；
- 输出不含 `[DIALOGUE-N]` 编号；
- 参考图数量与原有六段结构未受影响。

同一复杂多台词片段建议连续验证 3 次；若仍漏句/错位，保留失败全文，再评估第二阶段“原位锚点”，不要直接加更多盲重试。

---

## 7. 回滚

若出现请求异常、无台词片段行为变化或输出质量退化：

```bash
export IR_HOME=/root/sj-fs/openh3
cp "$IR_HOME/sidecar/ir-sidecar.py.bak-20261031-dialogue-guard" \
  "$IR_HOME/sidecar/ir-sidecar.py"
# 按 §5 只重启 sidecar,再做 /health
```

回滚不触碰 vLLM 和 NestJS。

---

## 8. 完成后必须反馈

服务器端 AI 完成后请返回：

1. 实际修改的文件与 diff；
2. `py_compile` 和 unittest 输出；
3. sidecar 重启后的 `/health`；
4. 每个验收片段的 `locked_dialogue_guard count`；
5. 成功/失败的真实结果，不得把“服务已重启”当作“故障已修复”。

同时将最终 sidecar 补丁回传主仓库，避免下次部署被旧文件覆盖。
