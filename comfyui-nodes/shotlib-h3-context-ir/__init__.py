# Copyright 2026 zayum-design
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""
MiniMax H3 Context-IR 提示词优化节点(shotlib 自定义 ComfyUI 节点)

把「云端优化提示词」搬进 ComfyUI 工作流:节点执行时调用 MiniMax Context-IR API
(提交任务 + 轮询结果),输出优化后的提示词文本,直接连到 H3 生成节点的 prompt
输入 —— 「先优化、后生成」在服务器端一条工作流跑完,前端不再阻塞等待轮询。

安装:把本目录(shotlib-h3-context-ir)复制或软链到 ComfyUI 的 custom_nodes/ 下,
重启 ComfyUI。验证:GET http://<comfyui>/object_info/MiniMaxH3ContextIR 返回节点信息。

API Key 来源(优先级):节点输入 api_key > 环境变量 MINIMAX_API_KEY。
注意:api_key 作为节点输入会明文出现在工作流与 history 记录里;介意时可在服务器
只设 MINIMAX_API_KEY 环境变量,节点输入留空。

API 基址:默认 https://api.minimax.cn(国内平台),可用环境变量 MINIMAX_API_BASE 覆盖。

失败降级:fallback_on_error=True 时任何失败(网络/鉴权/超时/空结果)返回原始提示词,
不阻断视频生成;False 时抛错让本次工作流执行失败。
"""

import json
import os
import time
import urllib.error
import urllib.request

# 单次 HTTP 请求超时(秒)
_HTTP_TIMEOUT = 60
# 轮询间隔与上限:Context-IR 通常 20~40 秒完成,留足余量到 ~180 秒
_POLL_INTERVAL = 3
_POLL_MAX_ATTEMPTS = 60

# Context-IR 支持的画幅(与 shotlib 前端 H3_RATIOS 一致);空串表示不指定(adaptive)
_RATIOS = ["", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]


def _http_json(url, headers, body=None):
    """发起 HTTP 请求并解析 JSON 响应;HTTP 错误时抛出带响应体摘要的 RuntimeError"""
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url, data=data, headers=headers, method="POST" if data is not None else "GET"
    )
    try:
        with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"HTTP {e.code}: {detail}") from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"网络请求失败: {e.reason}") from e


def _split_lines(text):
    """多行文本 → 非空行列表(去空白与换行符差异)"""
    return [
        line.strip()
        for line in (text or "").replace("\r", "").split("\n")
        if line.strip()
    ]


class MiniMaxH3ContextIR:
    """MiniMax H3 Context-IR 提示词优化节点"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "prompt": ("STRING", {"default": "", "multiline": True}),
                "duration": ("INT", {"default": 5, "min": 4, "max": 15}),
                "ratio": (_RATIOS, {"default": "16:9"}),
            },
            "optional": {
                "api_key": ("STRING", {"default": ""}),
                "image_urls": ("STRING", {"default": "", "multiline": True}),
                "image_roles": ("STRING", {"default": "", "multiline": True}),
                "fallback_on_error": ("BOOLEAN", {"default": True}),
            },
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("optimized_prompt",)
    FUNCTION = "run"
    CATEGORY = "shotlib"
    DESCRIPTION = (
        "调用 MiniMax 云端 Context-IR 优化 H3 提示词;"
        "失败时按开关返回原始提示词而非报错"
    )

    def run(
        self,
        prompt,
        duration,
        ratio,
        api_key="",
        image_urls="",
        image_roles="",
        fallback_on_error=True,
    ):
        try:
            optimized = self._optimize(
                prompt, duration, ratio, api_key, image_urls, image_roles
            )
            return (optimized,)
        except Exception as e:
            if fallback_on_error:
                print(f"[MiniMaxH3ContextIR] 优化失败,使用原始提示词: {e}")
                return (prompt,)
            raise

    def _optimize(self, prompt, duration, ratio, api_key, image_urls, image_roles):
        key = (api_key or "").strip() or (os.environ.get("MINIMAX_API_KEY") or "").strip()
        if not key:
            raise RuntimeError(
                "未提供 MiniMax API Key(节点输入 api_key 或环境变量 MINIMAX_API_KEY)"
            )
        base = (os.environ.get("MINIMAX_API_BASE") or "https://api.minimax.cn").rstrip("/")
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}

        # 组装多模态 content:文本 + 参考图(image_roles 与 image_urls 逐行对齐,
        # 取值 first_frame/last_frame/reference_image;缺省全部 reference_image)
        content = [{"type": "text", "text": prompt}]
        urls = _split_lines(image_urls)
        roles = _split_lines(image_roles)
        for i, url in enumerate(urls):
            role = roles[i] if i < len(roles) else "reference_image"
            content.append({"type": "image_url", "image_url": {"url": url}, "role": role})

        body = {"model": "MiniMax-H3", "content": content, "duration": int(duration)}
        if ratio:
            body["ratio"] = ratio

        submit = _http_json(f"{base}/v2/h3_context_ir", headers, body)
        task_id = submit.get("task_id")
        if not task_id:
            raise RuntimeError(
                f"Context-IR 未返回任务 ID: {json.dumps(submit, ensure_ascii=False)[:300]}"
            )
        print(f"[MiniMaxH3ContextIR] 已提交优化任务 {task_id},开始轮询")

        # 轮询直到 succeeded / failed / 超时
        for _ in range(_POLL_MAX_ATTEMPTS):
            time.sleep(_POLL_INTERVAL)
            data = _http_json(
                f"{base}/v2/query/video_generation/{task_id}",
                {"Authorization": f"Bearer {key}"},
            )
            task = data.get("task") or {}
            status = task.get("status")
            if status == "succeeded":
                task_content = task.get("content")
                optimized = (
                    str(task_content.get("prompt") or "").strip()
                    if isinstance(task_content, dict)
                    else ""
                )
                if optimized:
                    print(f"[MiniMaxH3ContextIR] 优化完成, prompt 长度={len(optimized)}")
                    return optimized
                raise RuntimeError("Context-IR 返回空 prompt")
            if status in ("failed", "cancelled"):
                raise RuntimeError(f"Context-IR 任务{status}")
        raise RuntimeError(
            f"Context-IR 轮询超时(>{_POLL_MAX_ATTEMPTS * _POLL_INTERVAL}秒)"
        )


NODE_CLASS_MAPPINGS = {"MiniMaxH3ContextIR": MiniMaxH3ContextIR}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MiniMaxH3ContextIR": "MiniMax H3 Context-IR 提示词优化(shotlib)"
}
