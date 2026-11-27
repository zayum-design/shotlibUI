"""
ShotLib · SageAttention 后端探针节点

用途
----
SageAttention 在 ComfyUI 里是**进程级启动参数** `--use-sage-attention`:
`comfy/ldm/modules/attention.py` 在**模块导入期**把 `optimized_attention`
换成 `attention_sage`。因此它**不是工作流节点**,平台侧无法按请求切换,
只能读出「这台 ComfyUI 当前到底跑在哪个 attention 后端上」。

本节点解决的就是「读」的问题,而且**不占用 ComfyUI 队列**:
把真实后端写进 `INPUT_TYPES()` 的参数默认值 —— ComfyUI 的
`GET /object_info/<类名>` 会现算 `INPUT_TYPES()`,于是平台侧一次
**只读 HTTP**就能读到状态(若改成「提交一个探针任务」,会排在生产队列
后面等上几分钟,完全不可用)。

两个通道(互为冗余,读任一即可):
  - `status`  (STRING): `default` = 状态文本(含 sageattention 包版本)。
    实测 ComfyUI 对 STRING 输入**一定下发 default** → 最稳的通道。
  - `backend` (COMBO): **单选项**列表,`options[0]` = 真实后端。
    实测 ComfyUI 对 COMBO **不下发 default、只下发 options** → 用选项承载状态。

零依赖:只用标准库 + ComfyUI 自带模块,不装任何 pip 包。
"""

from __future__ import annotations

# 后端标识(与平台侧 comfyui-sage.ts 的常量一一对应)
BACKEND_SAGE = "sage"
BACKEND_PYTORCH = "pytorch"


def _sageattention_version() -> str:
    """sageattention 包版本(未安装返回 'missing')"""
    try:
        import sageattention  # type: ignore

        return str(getattr(sageattention, "__version__", "unknown"))
    except Exception:
        return "missing"


def current_backend() -> str:
    """当前 ComfyUI 进程实际使用的 attention 后端

    与 ComfyUI 内部判定完全同源:`model_management.sage_attention_enabled()`
    (即 `args.use_sage_attention`)。老版本 ComfyUI 没有该函数时按 pytorch 处理。
    """
    try:
        import comfy.model_management as model_management  # type: ignore

        enabled = bool(model_management.sage_attention_enabled())
    except Exception:
        enabled = False
    return BACKEND_SAGE if enabled else BACKEND_PYTORCH


def current_status() -> str:
    """状态文本:backend=<sage|pytorch>; sageattention=<version|missing>"""
    return f"backend={current_backend()}; sageattention={_sageattention_version()}"


class ShotLibSageProbe:
    """SageAttention 后端探针(只读,不产生任何图像/视频)"""

    @classmethod
    def INPUT_TYPES(cls):
        backend = current_backend()
        return {
            "required": {
                # 通道 1(首选):STRING 的 default —— 实测 ComfyUI 对 STRING 输入
                # **一定下发 default**(428 个 STRING 输入里 283 个带 default),
                # 所以把状态文本放进 default 里最稳。
                "status": ("STRING", {"default": current_status()}),
                # 通道 2(冗余):COMBO 用**单选项**承载状态 —— 实测 ComfyUI 对 COMBO
                # **不下发 default、只下发 options**,故不能靠 default;改成
                # "选项列表里只有当前后端",平台侧读 options[0] 即可。
                "backend": ([backend],),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("backend",)
    FUNCTION = "probe"
    CATEGORY = "shotlib/probe"
    OUTPUT_NODE = True

    def probe(self, status=None, backend=None):
        """执行时以**运行时实测**为准(不信任入参)"""
        return (current_backend(),)


# ComfyUI 节点注册表
NODE_CLASS_MAPPINGS = {"ShotLibSageProbe": ShotLibSageProbe}

# 前端显示名
NODE_DISPLAY_NAME_MAPPINGS = {"ShotLibSageProbe": "ShotLib Sage 后端探针"}
