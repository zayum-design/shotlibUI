import React, { useEffect, useState } from 'react';
import { Button, Modal, Tooltip } from 'antd';
import { Rocket, ExternalLink } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { fetchMobileQrHost } from '../../mobile/api/mobileApi';

interface PilotQRButtonProps {
  projectId?: string;
}

/**
 * 工作流页头部「pilot 全流程」按钮（与 MobileQRButton 并列）：
 * 点击弹窗展示二维码，手机扫码直接打开 /pilot/:projectId 全流程创作向导
 *（无登录直通，无需票据兑换）。
 * 结构 1:1 对照 MobileQRButton（同为 creator 内 Tailwind 样式）。
 */
export const PilotQRButton: React.FC<PilotQRButtonProps> = ({ projectId }) => {
  const [open, setOpen] = useState(false);
  // 本地开发（localhost 打开）时换成本机局域网 IP，手机才能访问到开发服务器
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

  const qrUrl = projectId ? `${qrBase}/pilot/${projectId}` : '';

  return (
    <>
      <Tooltip title="pilot 全流程创作（手机扫码）">
        <Button
          icon={<Rocket size={16} />}
          onClick={() => setOpen(true)}
          disabled={!projectId}
        />
      </Tooltip>
      <Modal
        title="手机扫码 pilot 全流程创作"
        open={open}
        footer={null}
        onCancel={() => setOpen(false)}
        width={360}
        centered
      >
        <div className="flex flex-col items-center gap-4 py-2">
          <div className="p-3 rounded-xl border border-border bg-white">
            <QRCodeSVG value={qrUrl} size={220} level="M" />
          </div>
          <p className="text-xs text-text-muted text-center leading-5">
            使用手机扫描二维码，进入 pilot 全流程创作向导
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
        </div>
      </Modal>
    </>
  );
};
