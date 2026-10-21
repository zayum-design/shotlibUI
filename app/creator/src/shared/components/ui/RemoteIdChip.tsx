import { useState } from 'react';
import { FileText } from 'lucide-react';

/**
 * 远程任务标识 chip：显示截断形态（前8…后4），点击复制完整 ID。
 * 生成任务历史（UserTaskPanel）与开发日志面板（LogPanel）共用 —— fixes-20261021-03
 */
export const RemoteIdChip: React.FC<{ label: string; id: string }> = ({ label, id }) => {
  const [copied, setCopied] = useState(false);
  return (
    <span
      className="flex items-center gap-1 cursor-pointer hover:text-accent-primary"
      title={`${label}: ${id}（点击复制完整 ID）`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // 剪贴板不可用时仅展示
        }
      }}
    >
      <FileText size={11} />
      {label} {id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id}
      {copied && <span className="text-accent-success">已复制</span>}
    </span>
  );
};
