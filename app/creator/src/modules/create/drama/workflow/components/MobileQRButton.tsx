import React, { useCallback, useEffect, useState } from 'react';
import { Button, Modal, Tooltip, message } from 'antd';
import { Smartphone, RefreshCw, Loader2, ExternalLink } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { issueMobileTicket, fetchMobileQrHost } from '../../mobile/api/mobileApi';

interface MobileQRButtonProps {
  projectId?: string;
}

/**
 * 工作流页头部「手机查看」按钮：
 * 点击弹窗展示免登二维码（5 分钟有效、一次性），手机扫码打开只读移动页面。
 */
export const MobileQRButton: React.FC<MobileQRButtonProps> = ({ projectId }) => {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [ticket, setTicket] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number>(0);
  // 本地开发（localhost 打开）时换成本机局域网 IP，手机才能访问到开发服务器；
  // 查询失败或未注入实现时保持 origin（生产域名场景）
  const [qrBase, setQrBase] = useState<string>(window.location.origin);

  useEffect(() => {
    const hostname = window.location.hostname;
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '[::1]') return;
    fetchMobileQrHost().then((host) => {
      if (host) {
        setQrBase(`${window.location.protocol}//${host}:${window.location.port}`);
      }
    });
  }, []);

  const refreshTicket = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    try {
      const data = await issueMobileTicket(projectId);
      setTicket(data.ticket);
      setExpiresAt(data.expiresAt);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '二维码生成失败，请重试');
      setTicket(null);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  // 每次打开弹窗重新签发（票据 5 分钟有效，避免展示临期旧票）
  useEffect(() => {
    if (open) refreshTicket();
    if (!open) setTicket(null);
  }, [open, refreshTicket]);

  const expired = expiresAt > 0 && Date.now() > expiresAt;
  const qrUrl = ticket
    ? `${qrBase}/m/drama/${projectId}?t=${encodeURIComponent(ticket)}`
    : '';

  return (
    <>
      <Tooltip title="手机查看">
        <Button
          icon={<Smartphone size={16} />}
          onClick={() => setOpen(true)}
          disabled={!projectId}
        />
      </Tooltip>
      <Modal
        title="手机扫码查看项目"
        open={open}
        footer={null}
        onCancel={() => setOpen(false)}
        width={360}
        centered
      >
        <div className="flex flex-col items-center gap-4 py-2">
          {loading ? (
            <div className="w-[220px] h-[220px] flex items-center justify-center">
              <Loader2 size={32} className="animate-spin text-text-muted" />
            </div>
          ) : ticket && !expired ? (
            <div className="p-3 rounded-xl border border-border bg-white">
              <QRCodeSVG value={qrUrl} size={220} level="M" />
            </div>
          ) : (
            <div className="w-[220px] h-[220px] flex items-center justify-center text-sm text-text-muted">
              {expired ? '二维码已过期，请刷新' : '二维码生成失败'}
            </div>
          )}
          <p className="text-xs text-text-muted text-center leading-5">
            使用手机扫描二维码，免登录查看当前项目进展
            <br />
            （有效期 5 分钟，每个二维码仅可扫码一次）
          </p>
          {qrBase !== window.location.origin && (
            <p className="text-[11px] text-text-muted text-center leading-4">
              手机访问地址：{qrBase}
            </p>
          )}
          <Button
            icon={<ExternalLink size={14} />}
            onClick={() => window.open(qrUrl, '_blank', 'noopener')}
            disabled={!qrUrl}
          >
            新页面打开
          </Button>
          <Button
            icon={<RefreshCw size={14} />}
            onClick={refreshTicket}
            loading={loading}
            disabled={!projectId}
          >
            刷新二维码
          </Button>
        </div>
      </Modal>
    </>
  );
};
