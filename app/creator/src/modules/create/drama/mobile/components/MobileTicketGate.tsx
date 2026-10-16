/**
 * 手机扫码免登票据兑换门
 *
 * 二维码 URL 携带 ?t=ticket：
 * 1. 有 ticket → 调兑换端点（成功后后端种跨子域登录 cookie）→ history.replaceState 去参
 * 2. 兑换失败（已用/过期/无效）→ 尝试已有登录态（直接拉分集列表探测）
 * 3. 无登录态 → 跳 /login?redirect=当前路径（登录后回跳）
 */
import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { redeemMobileTicket } from '../api/mobileApi';
import { projectSyncApi } from '@/shared/services/projectSync.service';

type GateStatus = 'checking' | 'ready' | 'denied';

export const MobileTicketGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const [status, setStatus] = useState<GateStatus>('checking');
  const [denyMessage, setDenyMessage] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const searchParams = new URLSearchParams(window.location.search);
      const ticket = searchParams.get('t');

      // 有 ticket：先兑换
      if (ticket) {
        try {
          const res = await redeemMobileTicket(ticket);
          if (!cancelled && res.success) {
            // 去参，防止刷新重放已消费票据
            window.history.replaceState(null, '', `/m/drama/${projectId}`);
            setStatus('ready');
            return;
          }
          if (!cancelled) setDenyMessage(res.message || '二维码无效');
        } catch {
          if (!cancelled) setDenyMessage('兑换请求失败，请重试');
        }
      }

      // 无 ticket 或兑换失败：探测已有登录态
      try {
        const probe = await projectSyncApi.getDramaEpisodes(projectId || '');
        if (cancelled) return;
        if (probe.success) {
          setStatus('ready');
          return;
        }
      } catch {
        // 未登录或网络错误，走登录跳转
      }
      if (cancelled) return;
      setStatus('denied');
      const redirect = encodeURIComponent(`/m/drama/${projectId}`);
      navigate(`/login?redirect=${redirect}`, { replace: true });
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, navigate]);

  if (status === 'checking') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-bg-primary text-text-secondary">
        <div className="w-8 h-8 border-2 border-accent-primary border-t-transparent rounded-full animate-spin" />
        <p className="text-sm">{denyMessage || '正在验证登录状态…'}</p>
      </div>
    );
  }
  if (status === 'denied') return null; // 已跳转到登录页
  return <>{children}</>;
};

export default MobileTicketGate;
