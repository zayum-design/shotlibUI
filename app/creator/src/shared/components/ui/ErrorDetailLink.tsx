import { useState } from 'react';
import { Modal } from 'antd';

/**
 * 任务失败「查看详情」链接（fixes-20261021-06）
 *
 * 任务条目错误区只显示短状态摘要（如「执行失败(execution_interrupted)」），
 * 后端/厂商返回的原始 JSON（如 ComfyUI 完整执行事件流）体积大且不可读，
 * 通过本组件的弹窗全量展示。
 */
export function ErrorDetailLink({ detail }: { detail?: unknown }) {
  const [open, setOpen] = useState(false);
  if (!detail) return null;
  const text =
    typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
  return (
    <>
      <button
        type="button"
        className="ml-1 underline underline-offset-2 opacity-80 hover:opacity-100"
        onClick={() => setOpen(true)}
      >
        查看详情
      </button>
      <Modal
        open={open}
        title="任务失败详情（后端/厂商完整返回）"
        footer={null}
        onCancel={() => setOpen(false)}
        width={760}
      >
        <pre className="max-h-[60vh] overflow-auto text-xs bg-bg-tertiary p-3 rounded-lg whitespace-pre-wrap break-all m-0">
          {text}
        </pre>
      </Modal>
    </>
  );
}
