# IR sidecar 优化部署与回滚 Runbook（服务器 AI 执行版）

> 适用：远程 sidecar 已应用过初版“末尾锁定台词清单”补丁。此次为主仓库深查后的完整版本，增加幂等、语言协议、多行空白和嵌套提取修复。
>
> **远程实际文件可能与我方文档存在差异。部署前必须先审查 diff 并备份，禁止直接覆盖未知改动。**

## 1. 主仓库权威文件

```text
backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/ir-sidecar.py
backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/test_ir_sidecar_dialogue.py
```

部署时使用**完整文件替换**，不要再机械执行旧版“新增函数/新增调用点”补丁，否则会产生两份注入逻辑。

本版本行为：

- 从最后一个含 `【原始提示词】` 的用户文本提取锁定台词；
- 只从哨兵前的原 prompt 提取，旧清单中的 `<d>` 不会被二次提取；
- 每次以“原文 + 一份清单”重建，重复执行结果不变；
- 语言与 Nest 对齐：11 种英文 canonical 标签 + 中文别名；未知语言不进入清单；
- 去 `<Picture N>` 后，所有连续空白（含单换行/tab）归一为单空格；
- 跳过已识别 `<d>` 区间内的 brace，避免嵌套重复提取；
- system、图片 part、URL、temperature、seed、max_tokens 不变；
- 不修改模型返回，不放宽 Nest 校验，不做自动中文替换。

日志形态：

```text
[ir-write] locked_dialogue_guard action=injected count=3
[ir-write] locked_dialogue_guard action=already_present count=3
[ir-write] locked_dialogue_guard action=no_dialogue count=0
[ir-write] locked_dialogue_guard action=removed_stale count=0
```

## 2. 部署前：取得远程现状并备份

在 IR 专机执行：

```bash
export IR_HOME=/root/sj-fs/openh3
export TS=$(date +%Y%m%d-%H%M%S)

cp "$IR_HOME/sidecar/ir-sidecar.py" \
  "$IR_HOME/sidecar/ir-sidecar.py.bak-$TS-dialogue-guard"

sha256sum "$IR_HOME/sidecar/ir-sidecar.py"
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

将远程当前文件或 diff 与主仓库版本比较。重点确认：

1. 是否有人工额外改动；
2. `inject_locked_dialogue_guard` 和调用点是否只有一份；
3. 远程清单标题是否仍为 `【锁定台词——最高优先级,输出前逐句核对】`；
4. 是否存在尚未回传主仓库的修复。

**发现未审查差异时先停止部署并回传，不得覆盖。**

## 3. 本地/服务器纯函数验证

上传完整 `ir-sidecar.py` 和 `test_ir_sidecar_dialogue.py` 到 `$IR_HOME/sidecar/` 后，先不重启：

```bash
cd "$IR_HOME/sidecar"
python -m py_compile ir-sidecar.py test_ir_sidecar_dialogue.py
python -m unittest -v test_ir_sidecar_dialogue.py
```

测试必须全部通过，覆盖：

- 二次执行和预置旧清单不重复注入；
- 中文标点、语言映射、未知语言；
- 多行空白、嵌套 brace、Picture 清理；
- 无台词消息逐字节不变；
- system 与图片 part 不变。

测试失败不得部署。

## 4. 只重启 sidecar

不要重启 vLLM，不操作 ComfyUI。

```bash
export IR_HOME=/root/sj-fs/openh3
source "$IR_HOME/venv/h3ir/bin/activate"

pgrep -af 'ir-sidecar.py'
# 仅 kill 上一步确认的 sidecar PID,不要杀 vLLM
kill <旧 sidecar PID>

VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python "$IR_HOME/sidecar/ir-sidecar.py" --host 0.0.0.0 --port 8080 \
  > "$IR_HOME/logs/ir-sidecar.log" 2>&1 &

sleep 3
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

若实际由 systemd/supervisor 管理，使用对应方式重启，避免重复进程。健康检查必须 `ok:true` 且 `models:["vl"]`。

## 5. stable 联合验收

先单独点“重新 IR 优化”，不要直接跑整批视频。

至少覆盖：

1. `下午三点，门给你们留着。敢来就行。` 等单句中文标点；
2. 三句以上复杂多镜头；
3. 无台词片段；
4. 同一复杂片段连续 3 次。

检查：

- sidecar 每个 HTTP attempt 只出现一次注入日志；
- 清单只有一份，输出没有 `[DIALOGUE-N]`；
- Nest `[IR台词指标]` 成功稿满足：
  `verbatim=locked、missing=0、duplicate=0、markerLeak=0、accepted=true`；
- 正常返回的持续坏稿只运行 IR 内部预算次数，随后 references Bull release→discard，不出现第二轮 Bull 提交；
- 网络/429/5xx 不携带 `unrecoverable`，保持原重试；
- 外层 300 秒硬超时是独立既有边界，不计入“正常返回校验失败”的预算验收。

## 6. 回滚

出现以下任一情况立即回滚：

- 无台词请求行为变化；
- 清单重复、正常台词被误拒；
- 普通网络错误不再重试；
- Bull 取消、退款、pending 或并发租约异常；
- IR 出片质量下降。

远程 sidecar 回滚：

```bash
export IR_HOME=/root/sj-fs/openh3
cp "$IR_HOME/sidecar/ir-sidecar.py.bak-<部署时TS>-dialogue-guard" \
  "$IR_HOME/sidecar/ir-sidecar.py"
# 按 §4 只重启 sidecar,再检查 /health
```

主仓库回滚使用实施前文件快照，不使用 `git stash`，避免影响其他未提交改动。

回滚后保留 sidecar 日志、Nest `[IR台词指标]` 和失败全文重新归因，不能用放宽校验掩盖问题。

## 7. 完成反馈

服务器端 AI 必须返回：

1. 部署前备份路径与远程 diff 审查结果；
2. `py_compile`、unittest 输出；
3. `/health` 与新 PID；
4. 每个验收片段的注入日志和 Nest 指标；
5. 成功/失败真实结果，不能把“重启成功”当成“修复有效”。

---

## 附录 A：`ir-sidecar.py` 完整内容

在服务器上先备份原文件，再用以下内容完整重建 `$IR_HOME/sidecar/ir-sidecar.py`：

```python
#!/usr/bin/env python3
"""
ir-sidecar — OpenH3 直连写作 sidecar(替代 h3ir 的薄代理,2026-10-29)

背景:h3ir 的 compose(自由写作)+ fix(模型自改)管线在生产复杂度下被 Qwen2.5-VL-32B
的 markdown 习惯与修正轮退化反复击穿(实测 5 轮仅 1 轮 ready,修正轮丢台词/抄规则例句)。
本 sidecar 砍掉整个写作管线:宿主方后端用自有的 h3-skill 提示词(经生产验证)直接组装
OpenAI 多模态消息,本服务转发给本机 vLLM 并返回文本。
2026-10-31 台词治理:转发前从原始提示词提取锁定台词,在用户文本末尾幂等追加一份
逐字清单,减少长上下文中台词被翻译/改写/漏写;不修改模型返回,不替代宿主校验。

接口(与宿主方 openh3-client.ts 的 direct 模式对应):
  GET  /health        → {ok, vllm_url, model, models: [...]}
  POST /v1/ir-write   → 请求 {messages, max_tokens?, temperature?, seed?, model?}
                        响应 {text, model, usage, finish_reason, wall_s}
                        错误 502 {code: "llm-error", message}(vLLM 非 2xx/超时/非 JSON)

运行(复用 h3ir venv,依赖 fastapi/uvicorn/httpx 均已随 open-h3-ir 安装):
  source /root/sj-fs/openh3/venv/h3ir/bin/activate
  VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
    nohup python /root/sj-fs/openh3/sidecar/ir-sidecar.py --host 0.0.0.0 --port 8080 \
    > /root/sj-fs/openh3/logs/ir-sidecar.log 2>&1 &

硬约束(与 runbook 一致):vLLM 只听 127.0.0.1;本服务对外 8080(平台唯一映射端口),
与 ComfyUI 分时复用,不同时在线。
"""
from __future__ import annotations

import argparse
import os
import re
import time
from typing import Any

import httpx
import uvicorn
from fastapi import FastAPI
from fastapi.responses import JSONResponse

VLLM_URL = os.environ.get("VLLM_URL", "http://127.0.0.1:8000/v1").rstrip("/")
VLLM_MODEL = os.environ.get("VLLM_MODEL", "vl")
# vLLM 单请求超时:32B 写 6k 字 IR 实测 50~90s,留足排队余量
VLLM_TIMEOUT_S = float(os.environ.get("VLLM_TIMEOUT_S", "570"))

app = FastAPI(title="ir-sidecar", version="1.1.0")

# 与 Nest openh3-client.ts 的语言契约一致:中文别名映射为英文 canonical 标签;
# 未知语言(如粤语)不进入锁定清单,原文仍保留在原始提示词中。
_DIALOGUE_LANGUAGE_MAP = {
    "中文": "Chinese",
    "汉语": "Chinese",
    "英文": "English",
    "日文": "Japanese",
    "韩文": "Korean",
    "法文": "French",
    "德文": "German",
    "俄文": "Russian",
    "西班牙文": "Spanish",
    "意大利文": "Italian",
    "葡萄牙文": "Portuguese",
    "阿拉伯文": "Arabic",
}
_DIALOGUE_CANONICAL_LANGUAGES = frozenset(_DIALOGUE_LANGUAGE_MAP.values())
_DIALOGUE_BRACE_RE = re.compile(r"\{([^{}\n]{1,300})\}")
_DIALOGUE_TAG_RE = re.compile(r"<d>\s*\[([^\]]+)\]\s*([\s\S]*?)</d>")
_DIALOGUE_PICTURE_RE = re.compile(r"<Picture\s+\d+>")
_DIALOGUE_CHINESE_RE = re.compile(r"[一-鿿]")
_DIALOGUE_GUARD_HEADER = "\n\n【锁定台词——最高优先级,输出前逐句核对】"


def _canonical_dialogue_language(raw: str) -> str | None:
    language = (raw or "").strip()
    if language in _DIALOGUE_LANGUAGE_MAP:
        return _DIALOGUE_LANGUAGE_MAP[language]
    if language in _DIALOGUE_CANONICAL_LANGUAGES:
        return language
    return None


def _clean_locked_dialogue(text: str) -> str:
    """图片标记不属于口播;所有连续空白(含单换行/tab)与 Nest 同口径归一"""
    cleaned = _DIALOGUE_PICTURE_RE.sub("", text or "")
    return re.sub(r"\s+", " ", cleaned).strip()


def extract_locked_dialogues(prompt: str) -> list[tuple[str, str]]:
    """按原文顺序返回 (canonical language, 逐字台词),嵌套 brace 不重复提取"""
    found: list[tuple[int, str, str]] = []
    tagged_ranges: list[tuple[int, int]] = []

    for match in _DIALOGUE_TAG_RE.finditer(prompt or ""):
        # 所有 <d> 区间都屏蔽内层 brace;未知语言也不能把嵌套内容改判为中文
        tagged_ranges.append((match.start(), match.end()))
        language = _canonical_dialogue_language(match.group(1))
        if language is None:
            continue
        text = _clean_locked_dialogue(match.group(2))
        if text:
            found.append((match.start(), language, text))

    for match in _DIALOGUE_BRACE_RE.finditer(prompt or ""):
        # <d>[Chinese] {你好}</d> 已由外层标签提取,内层 brace 不得再算一句
        if any(start <= match.start() and match.end() <= end for start, end in tagged_ranges):
            continue
        text = _clean_locked_dialogue(match.group(1))
        if text and _DIALOGUE_CHINESE_RE.search(text):
            found.append((match.start(), "Chinese", text))

    found.sort(key=lambda item: item[0])
    return [(language, text) for _, language, text in found]


def _build_locked_dialogue_guard(dialogues: list[tuple[str, str]]) -> str:
    lines = [
        _DIALOGUE_GUARD_HEADER,
        f"本次共 {len(dialogues)} 句锁定台词。必须分别逐字复制到 "
        "detailed_description 中对应镜头的 <d>[语言] …</d> 内,每句恰好一次。",
        "禁止翻译、改写、润色、增删字、改变标点、合并或拆分;只改写非台词部分。",
        "[DIALOGUE-N] 仅用于定位,不得把编号本身写进最终产物。",
    ]
    for index, (language, dialogue) in enumerate(dialogues, start=1):
        lines.append(f"[DIALOGUE-{index}] <d>[{language}] {dialogue}</d>")
    return "\n".join(lines)


def inject_locked_dialogue_guard(messages: list[Any]) -> dict[str, Any]:
    """在原用户文本末尾幂等重建一份锁定清单;不重复提取旧清单中的 <d> 示例"""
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
            after_marker = text.split(marker, 1)[1]
            source_prompt, separator, _ = after_marker.partition(_DIALOGUE_GUARD_HEADER)
            dialogues = extract_locked_dialogues(source_prompt)
            if not dialogues:
                if separator:
                    # 新协议已无任何有效台词时,旧清单也必须撤下,不能继续以最高优先级误导模型
                    part["text"] = text.split(_DIALOGUE_GUARD_HEADER, 1)[0]
                    return {"action": "removed_stale", "count": 0}
                return {"action": "no_dialogue", "count": 0}

            # 无论是否已有旧清单,都以原文 + 一份新清单重建;第二次执行结果逐字不变
            base_text = text.split(_DIALOGUE_GUARD_HEADER, 1)[0]
            part["text"] = base_text + _build_locked_dialogue_guard(dialogues)
            return {
                "action": "already_present" if separator else "injected",
                "count": len(dialogues),
            }
    return {"action": "no_dialogue", "count": 0}


@app.get("/health")
def health() -> dict[str, Any]:
    try:
        r = httpx.get(f"{VLLM_URL}/models", timeout=5)
        models = [m.get("id") for m in r.json().get("data", [])]
        return {"ok": True, "vllm_url": VLLM_URL, "model": VLLM_MODEL, "models": models}
    except Exception as e:  # noqa: BLE001 —— 健康检查必须如实报告,不抛栈
        return {"ok": False, "vllm_url": VLLM_URL, "model": VLLM_MODEL, "error": str(e)}


@app.post("/v1/ir-write")
def ir_write(body: dict[str, Any]) -> JSONResponse:
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        return JSONResponse(
            status_code=422,
            content={"code": "messages-required", "message": "messages 必须是非空数组(OpenAI 多模态格式)"},
        )
    dialogue_guard = inject_locked_dialogue_guard(messages)
    print(
        f"[ir-write] locked_dialogue_guard action={dialogue_guard['action']} "
        f"count={dialogue_guard['count']}",
        flush=True,
    )
    payload = {
        "model": body.get("model") or VLLM_MODEL,
        "messages": messages,
        "max_tokens": int(body.get("max_tokens") or 8192),
        "temperature": float(body.get("temperature") if body.get("temperature") is not None else 0.3),
    }
    if body.get("seed") is not None:
        payload["seed"] = int(body["seed"])
    started = time.time()
    try:
        r = httpx.post(
            f"{VLLM_URL}/chat/completions",
            json=payload,
            timeout=VLLM_TIMEOUT_S,
        )
    except Exception as e:  # noqa: BLE001 —— 网络/超时统一翻译为 502,宿主方按可重试处理
        return JSONResponse(
            status_code=502,
            content={"code": "llm-error", "message": f"vLLM 请求异常: {type(e).__name__}: {e}"},
        )
    wall_s = round(time.time() - started, 2)
    if r.status_code != 200:
        return JSONResponse(
            status_code=502,
            content={"code": "llm-error", "message": f"vLLM HTTP {r.status_code}: {r.text[:300]}"},
        )
    try:
        data = r.json()
        choice = data["choices"][0]
        text = choice["message"]["content"] or ""
    except Exception as e:  # noqa: BLE001
        return JSONResponse(
            status_code=502,
            content={"code": "llm-error", "message": f"vLLM 响应解析失败: {e}: {r.text[:300]}"},
        )
    return JSONResponse(
        status_code=200,
        content={
            "text": text,
            "model": data.get("model", payload["model"]),
            "usage": data.get("usage", {}),
            "finish_reason": choice.get("finish_reason"),
            "wall_s": wall_s,
        },
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=8080)
    args = p.parse_args()
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")
```

## 附录 B：`test_ir_sidecar_dialogue.py` 完整内容

用以下内容完整重建 `$IR_HOME/sidecar/test_ir_sidecar_dialogue.py`：

```python
"""ir-sidecar 锁定台词纯函数测试(不需要 GPU/网络)"""
from __future__ import annotations

import importlib.util
import unittest
from copy import deepcopy
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("ir-sidecar.py")
SPEC = importlib.util.spec_from_file_location("ir_sidecar", MODULE_PATH)
assert SPEC and SPEC.loader
ir_sidecar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ir_sidecar)


class LockedDialogueTest(unittest.TestCase):
    def test_extract_language_whitespace_picture_and_order(self):
        prompt = (
            "{下午三点，门给你们留着。敢来就行。}\n"
            "<d>[中文] 第一行\n\t第二行</d>"
            "<d>[English] Hello.</d>"
            "凯悦<Picture 10>婚礼酒店{笑得真刺眼。}"
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(prompt),
            [
                ("Chinese", "下午三点，门给你们留着。敢来就行。"),
                ("Chinese", "第一行 第二行"),
                ("English", "Hello."),
                ("Chinese", "笑得真刺眼。"),
            ],
        )

    def test_unknown_language_and_nested_brace_not_duplicated(self):
        prompt = (
            "<d>[粤语] {洗唔洗手?}</d>"
            "<d>[Chinese] {嵌套只算一次}</d>"
            "{English only}"
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(prompt),
            [("Chinese", "{嵌套只算一次}")],
        )

    @staticmethod
    def _messages():
        return [
            {"role": "system", "content": "固定系统提示词"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "【原始提示词】\n甲{第一句。}乙<d>[中文] 第二句。</d>"},
                    {"type": "image_url", "image_url": {"url": "https://oss/image.png"}},
                ],
            },
        ]

    def test_injection_is_idempotent_and_preserves_other_parts(self):
        messages = self._messages()
        original = deepcopy(messages)

        first = ir_sidecar.inject_locked_dialogue_guard(messages)
        once = deepcopy(messages)
        second = ir_sidecar.inject_locked_dialogue_guard(messages)

        self.assertEqual(first, {"action": "injected", "count": 2})
        self.assertEqual(second, {"action": "already_present", "count": 2})
        self.assertEqual(messages, once)
        self.assertEqual(messages[0], original[0])
        self.assertEqual(messages[1]["content"][1], original[1]["content"][1])
        text = messages[1]["content"][0]["text"]
        self.assertEqual(text.count("【锁定台词——最高优先级"), 1)
        self.assertEqual(text.count("[DIALOGUE-1]"), 1)
        self.assertEqual(text.count("<d>[Chinese] 第一句。</d>"), 1)

    def test_no_dialogue_is_byte_identical_even_on_second_run(self):
        messages = [
            {
                "role": "user",
                "content": [{"type": "text", "text": "【原始提示词】\n{English only}<d>[粤语] 保留原文</d>"}],
            }
        ]
        original = deepcopy(messages)
        self.assertEqual(
            ir_sidecar.inject_locked_dialogue_guard(messages),
            {"action": "no_dialogue", "count": 0},
        )
        self.assertEqual(
            ir_sidecar.inject_locked_dialogue_guard(messages),
            {"action": "no_dialogue", "count": 0},
        )
        self.assertEqual(messages, original)

    def test_language_tag_whitespace_is_canonical(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("<d>[ Chinese ] 你好。</d>"),
            [("Chinese", "你好。")],
        )

    def test_stale_guard_is_removed_when_source_has_no_valid_dialogue(self):
        messages = [
            {
                "role": "user",
                "content": [{
                    "type": "text",
                    "text": (
                        "【原始提示词】\n{English only}<d>[粤语] 保留原文</d>"
                        "\n\n【锁定台词——最高优先级,输出前逐句核对】"
                        "\n[DIALOGUE-1] <d>[粤语] 保留原文</d>"
                    ),
                }],
            }
        ]
        self.assertEqual(
            ir_sidecar.inject_locked_dialogue_guard(messages),
            {"action": "removed_stale", "count": 0},
        )
        text = messages[0]["content"][0]["text"]
        self.assertNotIn("【锁定台词——最高优先级", text)
        self.assertNotIn("[DIALOGUE-1]", text)
        self.assertIn("{English only}<d>[粤语] 保留原文</d>", text)

    def test_picture_is_removed_only_from_guard_dialogue(self):
        messages = [
            {
                "role": "user",
                "content": [{"type": "text", "text": "【原始提示词】\n{凯悦<Picture 10>婚礼酒店，敢来就行。}"}],
            }
        ]
        ir_sidecar.inject_locked_dialogue_guard(messages)
        text = messages[0]["content"][0]["text"]
        self.assertIn("凯悦<Picture 10>婚礼酒店，敢来就行。", text)
        self.assertIn("<d>[Chinese] 凯悦婚礼酒店，敢来就行。</d>", text)


if __name__ == "__main__":
    unittest.main()
```

