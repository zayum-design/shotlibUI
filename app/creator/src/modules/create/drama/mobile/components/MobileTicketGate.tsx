/**
 * 手机扫码票据兑换门
 *
 * 二维码 URL 携带 ?t=ticket：
 * 有 ticket → 调兑换端点 → history.replaceState 去参；
 * 兑换失败（已用/过期/无效）不阻断，直接进入只读页（开源版固定本地 uid=1）。
 */
import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { redeemMobileTicket } from '../api/mobileApi';

export const MobileTicketGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { projectId } = useParams<{ projectId: string }>();
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const searchParams = new URLSearchParams(window.location.search);
      const ticket = searchParams.get('t');
      if (ticket) {
        try {
          await redeemMobileTicket(ticket);
        } catch {
          // 兑换失败不阻断
        }
        // 去参，防止刷新重放已消费票据
        window.history.replaceState(null, '', `/m/drama/${projectId}`);
      }
      if (!cancelled) setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (checking) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-bg-primary text-text-secondary">
        <div className="w-8 h-8 border-2 border-accent-primary border-t-transparent rounded-full animate-spin" />
        <p className="text-sm">正在打开项目…</p>
      </div>
    );
  }
  return <>{children}</>;
};

export default MobileTicketGate;
