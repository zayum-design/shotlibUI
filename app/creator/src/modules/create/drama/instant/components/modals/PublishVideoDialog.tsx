import React, { useState } from 'react';
import { Modal } from 'antd';
import { Share2, CheckCircle2 } from 'lucide-react';
import { getDouyinAuthUrl } from '@/shared/api/publishApi';
import { message } from '@/shared/utils/message';

interface PublishVideoDialogProps {
  open: boolean;
  onClose: () => void;
  videoUrl?: string;
  sceneName?: string;
}

/** 支持的平台定义（抖音/小红书/B站均暂未开放，灰色不可点击） */
const PLATFORMS = [
  { key: 'douyin', name: '抖音', desc: '即将开放', enabled: false },
  { key: 'xhs', name: '小红书', desc: '即将开放', enabled: false },
  { key: 'bili', name: 'B站', desc: '即将开放', enabled: false },
] as const;

/**
 * 一键发布弹窗：视频预览 + 平台选择。
 * 抖音 OAuth 授权逻辑保留在 handleDouyinAuth，待重新开放时将 PLATFORMS 中 douyin.enabled 置回 true。
 */
export const PublishVideoDialog: React.FC<PublishVideoDialogProps> = ({
  open,
  onClose,
  videoUrl,
  sceneName,
}) => {
  const [authorizing, setAuthorizing] = useState(false);

  // 点击抖音：获取授权地址并新窗口打开授权页（后端未配置凭证时给出明确错误）
  const handleDouyinAuth = async () => {
    if (authorizing) return;
    setAuthorizing(true);
    try {
      const res = await getDouyinAuthUrl();
      if (res.success && res.data?.authUrl) {
        window.open(res.data.authUrl, '_blank', 'noopener');
        message.info('已打开抖音授权页面，完成授权后即可回来继续发布');
      } else {
        message.error(res.message || '获取抖音授权地址失败');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '获取抖音授权地址失败');
    } finally {
      setAuthorizing(false);
    }
  };

  const handlePlatformClick = (key: string) => {
    if (key === 'douyin') {
      void handleDouyinAuth();
    }
  };

  return (
    <Modal
      title={
        <div className="flex items-center gap-2">
          <Share2 size={18} />
          <span>一键发布{sceneName ? `：${sceneName}` : ''}</span>
        </div>
      }
      open={open}
      onCancel={onClose}
      footer={null}
      width={480}
      destroyOnHidden
    >
      <div className="space-y-4">
        {/* 视频预览 */}
        {videoUrl ? (
          <video
            src={videoUrl}
            controls
            playsInline
            className="w-full max-h-[320px] rounded-lg bg-black"
          />
        ) : (
          <div className="w-full h-40 rounded-lg bg-bg-tertiary flex items-center justify-center text-sm text-text-muted">
            视频尚未生成
          </div>
        )}

        {/* 平台选择 */}
        <div>
          <div className="text-sm text-text-secondary mb-2">选择发布平台</div>
          <div className="grid grid-cols-3 gap-2">
            {PLATFORMS.map((p) => (
              <button
                key={p.key}
                type="button"
                disabled={!p.enabled || authorizing}
                onClick={() => handlePlatformClick(p.key)}
                className={`relative flex flex-col items-center gap-1 rounded-lg border px-2 py-3 transition-colors ${
                  p.enabled
                    ? 'border-border bg-bg-secondary hover:border-accent-primary hover:bg-bg-tertiary cursor-pointer disabled:opacity-60 disabled:cursor-wait'
                    : 'border-border bg-bg-tertiary opacity-50 cursor-not-allowed'
                }`}
              >
                {p.enabled ? (
                  <CheckCircle2 size={20} className="text-accent-primary" />
                ) : (
                  <span className="w-5 h-5 rounded-full bg-bg-tertiary border border-border" />
                )}
                <span
                  className={`text-sm ${
                    p.enabled ? 'text-text-primary' : 'text-text-muted'
                  }`}
                >
                  {p.name}
                </span>
                <span className="text-xs text-text-muted">{p.desc}</span>
                {!p.enabled && (
                  <span className="absolute top-1 right-1 text-[10px] px-1 rounded bg-bg-tertiary text-text-muted border border-border">
                    敬请期待
                  </span>
                )}
              </button>
            ))}
          </div>
          <div className="mt-3 text-xs text-text-muted">
            发布平台即将开放，敬请期待
          </div>
        </div>
      </div>
    </Modal>
  );
};
