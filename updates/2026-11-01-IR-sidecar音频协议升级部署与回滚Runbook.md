# IR sidecar 音频协议升级 — 服务器部署与回滚 Runbook（2026-11-01 v2）

> 适用：远程 sidecar 已应用过初版“末尾锁定台词清单”补丁。此次为**音频协议升级**，新增：
> - Nest 权威 `dialogue` 元数据（speaker / voiceover / openEnded）直传 sidecar
> - 画外音逐句约束（独立 Sx / off-screen / 全员闭嘴 / 实际声源 / soundscape 路由）
> - 开放结尾禁止续写
> - sidecar 幂等重建 + 空数组清旧 guard
>
> **远程实际文件可能与我方文档存在差异。部署前必须先审查 diff 并备份，禁止直接覆盖未知改动。**

## 1. 主仓库权威文件

```text
backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/ir-sidecar.py
backend/src/apps/portal/creator/shared/providers/comfyui/openh3/sidecar/test_ir_sidecar_dialogue.py
```

部署时使用**完整文件替换**，不要再机械执行旧版补丁。

## 2. 部署前：取得远程现状并备份

```bash
export IR_HOME=/root/sj-fs/openh3
export TS=$(date +%Y%m%d-%H%M%S)

cp "$IR_HOME/sidecar/ir-sidecar.py" \
  "$IR_HOME/sidecar/ir-sidecar.py.bak-$TS-audio-v2"

sha256sum "$IR_HOME/sidecar/ir-sidecar.py"
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

将远程当前文件与下方附录 A 比较。重点确认：
1. 是否有人工额外改动；
2. `inject_locked_dialogue_guard` 和调用点是否只有一份；
3. 远程清单标题是否仍为 `【锁定台词——最高优先级,输出前逐句核对】`。

**发现未审查差异时先停止部署并回传，不得覆盖。**

## 3. 本地/服务器纯函数验证

上传完整 `ir-sidecar.py` 和 `test_ir_sidecar_dialogue.py` 到 `$IR_HOME/sidecar/` 后，先不重启：

```bash
cd "$IR_HOME/sidecar"
python -m py_compile ir-sidecar.py test_ir_sidecar_dialogue.py
python -m unittest -v test_ir_sidecar_dialogue.py
```

测试必须全部通过（9 个用例），覆盖：
- 权威 metadata 注入 + 二次执行幂等
- 空数组清旧 guard
- 画外音 source / openEnded / speaker 逐句指令
- 语言映射 / 未知语言 / 嵌套 / Picture / 无台词零变化

测试失败不得部署。

## 4. 只重启 sidecar

不要重启 vLLM，不操作 ComfyUI。

```bash
export IR_HOME=/root/sj-fs/openh3
source "$IR_HOME/venv/h3ir/bin/activate"

pgrep -af 'ir-sidecar.py'
kill <旧 sidecar PID>

VLLM_URL=http://127.0.0.1:8000/v1 VLLM_MODEL=vl \
  nohup python "$IR_HOME/sidecar/ir-sidecar.py" --host 0.0.0.0 --port 8080 \
  > "$IR_HOME/logs/ir-sidecar.log" 2>&1 &

sleep 3
curl -s http://127.0.0.1:8080/health; echo
pgrep -af 'ir-sidecar.py'
```

健康检查必须 `ok:true` 且 `models:["vl"]`。

## 5. stable 联合验收

先单独点“重新 IR 优化”，不要直接跑整批视频。

至少覆盖：
1. `下午三点，门给你们留着。敢来就行。` 等单句中文标点；
2. 三句以上复杂多镜头；
3. 无台词片段；
4. 门外画外音片段（林宸样本）；
5. 开放结尾片段（`曼曼？！你怎么——`）；
6. 同一复杂片段连续 3 次。

检查：
- sidecar 日志每个 HTTP attempt 只出现一次 `locked_dialogue_guard action=... count=N`
- 画外音句清单含 `off-screen voiceover` / `from outside the door` / `overall_soundscape`
- 开放结尾句清单含 `必须在原文末尾停止`
- Nest `[IR台词指标]` 成功稿满足：
  `verbatim=locked、missing=0、duplicate=0、unlocked=0、voiceoverBad=0、musicConflict=0、accepted=true`
- 正常返回的持续坏稿只运行 IR 内部预算次数，随后 references Bull release→discard
- 网络/429/5xx 不携带 `unrecoverable`，保持原重试

## 6. 回滚

出现以下任一情况立即回滚：
- 无台词请求行为变化
- 清单重复、正常台词被误拒
- 普通网络错误不再重试
- Bull 取消、退款、pending 或并发租约异常
- IR 出片质量下降

远程 sidecar 回滚：

```bash
export IR_HOME=/root/sj-fs/openh3
cp "$IR_HOME/sidecar/ir-sidecar.py.bak-<部署时TS>-audio-v2" \
  "$IR_HOME/sidecar/ir-sidecar.py"
# 按 §4 只重启 sidecar,再检查 /health
```

回滚后保留 sidecar 日志、Nest `[IR台词指标]` 和失败全文重新归因。

## 7. 完成反馈

服务器端 AI 必须返回：
1. 部署前备份路径与远程 diff 审查结果
2. `py_compile`、unittest 输出
3. `/health` 与新 PID
4. 每个验收片段的注入日志和 Nest 指标
5. 成功/失败真实结果

---

## 附录 A：`ir-sidecar.py` 完整内容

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
2026-11-01 音频协议:支持 Nest 权威 dialogue 元数据(speaker/voiceover/openEnded),
对画外音句追加独立 Sx/off-screen/全员闭嘴/实际声源/soundscape 约束,开放结尾句禁止续写。

接口(与宿主方 openh3-client.ts 的 direct 模式对应):
  GET  /health        → {ok, vllm_url, model, models: [...]}
  POST /v1/ir-write   → 请求 {messages, max_tokens?, temperature?, seed?, model?, dialogue?}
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

app = FastAPI(title="ir-sidecar", version="1.2.0")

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


_CHARACTER_ANNOTATION_RE = re.compile(
    r"([一-鿿A-Za-z0-9·]{1,12})[（(]([^（）()]{0,140})[）)]"
)
_VOICE_KEYWORDS = re.compile(
    r"嗓音|音色|语速|语气|普通话|口音|方言|男|女|岁|参考|复刻|遵守|装束|发型|五官|面部|锁定|保持|一致|形象|声线|威严|沙哑|清亮|低沉|高亢",
    re.I,
)


def _looks_like_character_annotation(inner: str) -> bool:
    """角色标注括号判定:空/纯逗号残留/逗号分隔项含声线关键词且无句读"""
    t = (inner or "").strip()
    if not t:
        return True
    if not re.sub(r"[，,\s]", "", t):
        return True
    if re.search(r"[。！？!?…—]", t):
        return False
    if "，" in inner or "," in inner:
        return any(_VOICE_KEYWORDS.search(seg) for seg in re.split(r"[，,]", inner))
    return False


def _strip_character_annotations(s: str) -> str:
    def _repl(m: re.Match) -> str:
        return m.group(1) if _looks_like_character_annotation(m.group(2)) else m.group(0)

    return _CHARACTER_ANNOTATION_RE.sub(_repl, s)


def _clean_locked_dialogue(text: str) -> str:
    """图片标记不属于口播;所有连续空白(含单换行/tab)与 Nest 同口径归一;
    角色标注括号(角色名+图引用+声线描述)剥离,保留角色名作为称呼"""
    cleaned = _DIALOGUE_PICTURE_RE.sub("", text or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return _strip_character_annotations(cleaned)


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


def _build_locked_dialogue_guard(dialogues: list[Any]) -> str:
    lines = [
        _DIALOGUE_GUARD_HEADER,
        f"本次共 {len(dialogues)} 句锁定台词。必须分别逐字复制到 "
        "detailed_description 中对应镜头的 <d>[语言] …</d> 内,每句恰好一次。",
        "禁止翻译、改写、润色、增删字、改变标点、合并或拆分;只改写非台词部分。",
        "所有台词只发锁定语音,禁止新增音节、语气词、补全、续写或另起台词。",
        "[DIALOGUE-N] 仅用于定位,不得把编号本身写进最终产物。",
    ]
    source_instructions = {
        "outside_door": "from outside the door",
        "phone": "through the phone/receiver",
        "loudspeaker": "through the loudspeakers",
        "narration": "as non-diegetic narration",
        "unspecified": "from the established off-screen source",
    }
    for index, entry in enumerate(dialogues, start=1):
        if isinstance(entry, dict):
            language = entry["language"]
            dialogue = entry["text"]
            speaker = entry.get("speaker")
            voiceover = entry.get("voiceover")
            open_ended = bool(entry.get("openEnded") or entry.get("open_ended"))
        else:
            # 旧版 (language, text) 提取结果没有音频元数据
            language, dialogue = entry
            speaker = None
            voiceover = None
            open_ended = False
        lines.append(f"[DIALOGUE-{index}] <d>[{language}] {dialogue}</d>")
        if speaker:
            lines.append(f"  说话人归属:保持为「{speaker}」及对应稳定声音 ID,不得改挂其他角色。")
        if open_ended:
            lines.append("  开放结尾:必须在原文末尾停止,禁止补字、补标点、补语气词、补音节或另起台词。")
        if voiceover:
            source = voiceover.get("source", "unspecified") if isinstance(voiceover, dict) else "unspecified"
            instruction = source_instructions.get(source, source_instructions["unspecified"])
            lines.append(
                "  画外音要求:分配不与任何可见 <Subject N> 绑定的独立 (Sx),使用 "
                f"says in an off-screen voiceover {instruction};</d> 后紧接 "
                "No visible character's lips move; every on-screen character keeps their lips completely closed. "
                "同一 Shot 与 overall_soundscape 都必须写出该实际声源。"
            )
    return "\n".join(lines)


def inject_locked_dialogue_guard(messages: list[Any], dialogues: list[Any] | None = None) -> dict[str, Any]:
    """按 Nest 权威元数据幂等重建清单;旧请求缺省时才从原文提取"""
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
            # None=旧协议回退提取;[]=新协议明确无锁定台词,禁止再提取原文
            effective_dialogues = (
                extract_locked_dialogues(source_prompt) if dialogues is None else dialogues
            )
            if not effective_dialogues:
                if separator:
                    # 新协议已无任何有效台词时,旧清单也必须撤下,不能继续以最高优先级误导模型
                    part["text"] = text.split(_DIALOGUE_GUARD_HEADER, 1)[0]
                    return {"action": "removed_stale", "count": 0}
                return {"action": "no_dialogue", "count": 0}

            # 无论是否已有旧清单,都以原文 + 一份新清单重建;第二次执行结果逐字不变
            base_text = text.split(_DIALOGUE_GUARD_HEADER, 1)[0]
            part["text"] = base_text + _build_locked_dialogue_guard(effective_dialogues)
            return {
                "action": "already_present" if separator else "injected",
                "count": len(effective_dialogues),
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
    dialogue_guard = inject_locked_dialogue_guard(
        messages,
        body.get("dialogue") if isinstance(body.get("dialogue"), list) else None,
    )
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

    def test_authoritative_audio_metadata_is_used_idempotently(self):
        messages = self._messages()
        metadata = [
            {
                "text": "曼曼？！你怎么——",
                "language": "Chinese",
                "speaker": "苏杰",
                "openEnded": True,
            },
            {
                "text": "人不到，宅子契和账底一块儿送侯府！",
                "language": "Chinese",
                "voiceover": {"source": "outside_door", "cue": "门外画外音"},
            },
        ]
        first = ir_sidecar.inject_locked_dialogue_guard(messages, metadata)
        once = deepcopy(messages)
        second = ir_sidecar.inject_locked_dialogue_guard(messages, metadata)
        self.assertEqual(first["count"], 2)
        self.assertEqual(second["action"], "already_present")
        self.assertEqual(messages, once)
        text = messages[1]["content"][0]["text"]
        self.assertIn("说话人归属:保持为「苏杰」", text)
        self.assertIn("必须在原文末尾停止", text)
        self.assertIn("from outside the door", text)
        self.assertIn("off-screen voiceover", text)
        self.assertIn("overall_soundscape", text)

    def test_empty_authoritative_dialogue_removes_stale_guard(self):
        messages = self._messages()
        ir_sidecar.inject_locked_dialogue_guard(messages)
        result = ir_sidecar.inject_locked_dialogue_guard(messages, [])
        self.assertEqual(result, {"action": "removed_stale", "count": 0})
        self.assertNotIn("【锁定台词——最高优先级", messages[1]["content"][0]["text"])

    def test_character_annotation_in_dialogue_is_stripped(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(
                "{巫姑（<Picture 8>，<Picture 4>，苍老威严的老年女声，音色沙哑低沉，"
                "语速缓慢一字一顿，语气多疑冷峻，标准普通话，无明显口音），"
                "那道光救了我，他们不是祸根。}"
            ),
            [("Chinese", "巫姑，那道光救了我，他们不是祸根。")],
        )

    def test_pure_picture_annotation_and_inline_annotation_stripped(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("{巫姑（<Picture 1>，<Picture 2>）救了我}"),
            [("Chinese", "巫姑救了我")],
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("{住手！巫姑（，，苍老女声）是我师父}"),
            [("Chinese", "住手！巫姑是我师父")],
        )

    def test_legitimate_parentheses_preserved(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(
                "{你（还愣着干什么？）倒是说话啊}"
            ),
            [("Chinese", "你（还愣着干什么？）倒是说话啊")],
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("{我叫（停顿）巫姑}"),
            [("Chinese", "我叫（停顿）巫姑")],
        )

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
