# ShotLib · SageAttention 后端探针节点

> 一个**只读**的 ComfyUI 自定义节点:让 shotlib 后端能通过一次
> `GET /object_info/ShotLibSageProbe` 读到「这台 ComfyUI 当前跑在
> pytorch 还是 sage attention 后端」。

---

## 为什么需要它

SageAttention 在 ComfyUI 里是**进程级启动参数** `--use-sage-attention`
(`comfy/ldm/modules/attention.py:925` 在**模块导入期**赋值 `optimized_attention`),
而 MiniMax-H3 的注意力在**整块 DiT 内部**(`comfy/ldm/minimax/model.py:207`)——
所以它**不是工作流节点**,平台侧无法按请求切换,只能读出当前状态。

ComfyUI 的 HTTP API **不暴露** attention 后端(`/system_stats`、`/features` 都没有),
于是本节点用一个小技巧把状态挂到节点参数上:

- `status` (STRING):`default` = 状态文本(`backend=sage; sageattention=1.0.6`)
  —— 实测 ComfyUI 对 STRING 输入**一定下发 default**(428 个 STRING 输入里 283 个带 default)
- `backend` (COMBO):**单选项**列表,`options[0]` = 真实后端
  —— 实测 ComfyUI 对 COMBO **不下发 default、只下发 options**,故用选项承载状态

ComfyUI 的 `/object_info` 会**现算** `INPUT_TYPES()`,所以状态是实时的。

> ⚠️ 为什么不用「提交一个探针任务」读状态:ComfyUI 队列是**串行**的,
> 探针任务会排在生产任务后面等几分钟,完全不可用。`/object_info` 是纯只读
> HTTP,**不占队列**。

---

## 部署

```bash
# 1) 拷贝(目录名必须是 shotlib-sage-probe,目录名即包名)
cp -r shotlib-sage-probe /opt/ComfyUI/custom_nodes/

# 2) 重启 ComfyUI(自定义节点只在启动时扫描注册)
bash /opt/run-comfyui.sh restart      # 队列非空时会拒绝重启,等队列空

# 3) 验证
curl -s http://127.0.0.1:8800/object_info/ShotLibSageProbe | python3 -m json.tool
```

期望输出(节选):

```json
{
  "ShotLibSageProbe": {
    "input": {
      "required": {
        "status": ["STRING", {"default": "backend=pytorch; sageattention=1.0.6"}],
        "backend": [["pytorch"]]
      }
    },
    "output_node": true
  }
}
```

- `status.default` 里 `backend=sage` → 进程已带 `--use-sage-attention`(sage 内核生效)
- `backend=sage` → 未开启
- `sageattention=missing` → **包没装**:ComfyUI 检测到导入失败会 `exit(-1)`
  (见 `comfy/ldm/modules/attention.py:33-42`),所以**包与开关必须同时在/同时不在**
  —— 只装包不开关会导致 ComfyUI 起不来

---

## 与服务器侧开关的关系

本节点只**读**状态,不改任何东西。真正的开关在服务器侧:

```bash
bash /opt/sage/scripts/sage-toggle.sh status   # 只看状态
bash /opt/sage/scripts/sage-toggle.sh on        # 启用(要求队列为空,会重启 ComfyUI)
bash /opt/sage/scripts/sage-toggle.sh off       # 停用
```

开完 sage 后,本节点的 `backend` 会变成 `sage`(需重启生效,开关本身就是重启操作)。

---

## 文件

| 文件 | 内容 |
| --- | --- |
| `__init__.py` | ComfyUI 节点注册入口 |
| `nodes.py` | 节点实现(零依赖,只用标准库 + ComfyUI 自带模块) |
