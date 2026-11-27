"""
ShotLib · SageAttention 后端探针节点(ComfyUI 自定义节点包)

部署:把整个 shotlib-sage-probe 目录拷到服务器的
      /opt/ComfyUI/custom_nodes/shotlib-sage-probe/
      然后**重启 ComfyUI**(自定义节点只在启动时扫描注册)。

详见同目录 README.md。
"""

from .nodes import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]
