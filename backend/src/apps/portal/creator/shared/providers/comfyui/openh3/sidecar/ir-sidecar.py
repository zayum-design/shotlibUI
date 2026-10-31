#!/usr/bin/env python3
"""
ir-sidecar — OpenH3 直连写作 sidecar(替代 h3ir 的薄代理,2026-10-29)

背景:h3ir 的 compose(自由写作)+ fix(模型自改)管线在生产复杂度下被 Qwen2.5-VL-32B
的 markdown 习惯与修正轮退化反复击穿(实测 5 轮仅 1 轮 ready,修正轮丢台词/抄规则例句)。
本 sidecar 砍掉整个写作管线:宿主方后端用自有的 h3-skill 提示词(经生产验证)直接组装
OpenAI 多模态消息,本服务只做一件事——把消息原样转发给本机 vLLM 并返回文本。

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

app = FastAPI(title="ir-sidecar", version="1.0.0")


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
