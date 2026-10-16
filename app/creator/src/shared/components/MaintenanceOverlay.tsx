import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { buildUrl } from '@/shared/config/api';

/**
 * 升级维护全屏遮罩
 *
 * 触发:任意 API 请求收到 503 MAINTENANCE(apiRequest 派发 window 事件)。
 * 表现:全屏覆盖(置于最顶层),提示"系统升级中",所有功能暂停使用;
 * 每 15 秒轮询维护状态接口(白名单,不受拦截),恢复后自动刷新页面
 * 重新加载最新数据。
 */
export const MaintenanceOverlay: React.FC = () => {
  const [visible, setVisible] = useState(false);
  /** 恢复后倒计时刷新,给用户 3 秒看到"升级完成" */
  const [recovered, setRecovered] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    const checkStatus = async () => {
      try {
        const res = await fetch(buildUrl('/api/maintenance/status'), {
          cache: 'no-store',
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.maintenance === false) {
          // 升级完成:短暂展示恢复提示后整页刷新(加载新前端与新数据)
          setRecovered(true);
          if (timerRef.current) clearInterval(timerRef.current);
          setTimeout(() => window.location.reload(), 2500);
        }
      } catch {
        /* 网络不可达(重启中):继续等待 */
      }
    };

    const onMaintenance = () => {
      setVisible((prev) => {
        if (!prev) {
          // 首次进入维护:开始轮询恢复状态
          timerRef.current = setInterval(checkStatus, 15000);
          // 立即查一次(可能升级瞬间已完成)
          void checkStatus();
        }
        return true;
      });
    };

    window.addEventListener('shotlib:maintenance', onMaintenance);
    return () => {
      window.removeEventListener('shotlib:maintenance', onMaintenance);
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  if (!visible) return null;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 99999,
        background: 'rgba(10, 12, 16, 0.92)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          maxWidth: 420,
          margin: '0 24px',
          padding: '40px 36px',
          borderRadius: 16,
          background: '#171a21',
          border: '1px solid rgba(255,255,255,0.08)',
          boxShadow: '0 24px 64px rgba(0,0,0,0.5)',
          textAlign: 'center',
          color: '#e5e7eb',
          fontFamily:
            "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif",
        }}
      >
        {recovered ? (
          <>
            <div
              style={{
                width: 64,
                height: 64,
                margin: '0 auto 20px',
                borderRadius: '50%',
                background: 'rgba(16,185,129,0.15)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <ShieldCheck size={32} color="#10b981" />
            </div>
            <h2 style={{ margin: '0 0 10px', fontSize: 20, fontWeight: 600 }}>
              升级完成
            </h2>
            <p style={{ margin: 0, fontSize: 14, color: '#9ca3af', lineHeight: 1.7 }}>
              正在为您刷新页面…
            </p>
          </>
        ) : (
          <>
            <div
              style={{
                width: 64,
                height: 64,
                margin: '0 auto 20px',
                borderRadius: '50%',
                background: 'rgba(59,130,246,0.15)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <RefreshCw size={30} color="#3b82f6" className="animate-spin" />
            </div>
            <h2 style={{ margin: '0 0 10px', fontSize: 20, fontWeight: 600 }}>
              系统升级维护中
            </h2>
            <p
              style={{
                margin: '0 0 18px',
                fontSize: 14,
                color: '#9ca3af',
                lineHeight: 1.8,
              }}
            >
              所有功能已暂时停用。
              <br />
              <span style={{ color: '#fbbf24' }}>
                您的数据已受保护,请勿关闭本页面
              </span>
              ,升级完成后将自动恢复。
            </p>
            <div
              style={{
                fontSize: 12,
                color: '#6b7280',
                background: 'rgba(255,255,255,0.04)',
                borderRadius: 8,
                padding: '8px 12px',
              }}
            >
              正在等待升级完成,自动检测中…(每 15 秒)
            </div>
          </>
        )}
      </div>
    </div>
  );
};
