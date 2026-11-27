/**
 * agent 链接授权确认页（/agent-auth?auth=<authId>）
 *
 * AI 助手（如 pilot-auto-run skill）不接触账号密码：它发起授权请求后把链接交给用户，
 * 用户在本页登录（或已登录）并主动点「同意」，助手随即取得与网页登录同口径的登录信息。
 *
 * - 未登录：渲染内嵌登录框，登录后留在本页（与 pilot 页同一做法，不会跳走）
 * - 已登录：展示确认卡片——请求方、核对码、将以哪个账号登录；必须用户主动点「同意」
 * - 助手拿到的是**点同意的那个账号**的会话：卡片醒目显示当前账号，避免登错号
 *
 * ⚠️ 主题：本页是独立路由（不在 App 的 ConfigProvider 里，antd 用默认主题），
 * 外壳一律用 antd token 取色，不写 Tailwind 的主题背景/文字类。
 */
import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, theme, Typography } from 'antd';
import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useAuthStore } from '@/shared/stores/authStore';
import { authApi } from '@/shared/api/authApi';
import type { AgentAuthInfo } from '@/shared/api/authApi';
import { LoginPage } from '@/shared/components/LoginPage';

type CardState = 'loading' | 'ready' | 'allowed' | 'denied' | 'processed' | 'error';

/** 居中的单条提示（登录态确认中 / 链接不完整） */
function CenteredMessage({ text }: { text: string }) {
  const { token } = theme.useToken();
  return (
    <div
      className="min-h-screen flex items-center justify-center px-4"
      style={{ background: token.colorBgLayout }}
    >
      <Typography.Text type="secondary">{text}</Typography.Text>
    </div>
  );
}

/** 带图标 + 标题 + 说明的外壳 */
function Shell({
  icon,
  tone,
  title,
  subtitle,
  children,
}: {
  icon: React.ReactNode;
  tone: 'primary' | 'danger';
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  const { token } = theme.useToken();
  return (
    <div
      className="min-h-screen flex items-center justify-center px-4"
      style={{ background: token.colorBgLayout }}
    >
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div
            className="w-14 h-14 mx-auto mb-4 rounded-2xl flex items-center justify-center"
            style={{
              background:
                tone === 'danger'
                  ? `linear-gradient(135deg, ${token.colorError}, ${token.colorErrorActive})`
                  : `linear-gradient(135deg, ${token.colorPrimary}, ${token.colorPrimaryHover})`,
            }}
          >
            {icon}
          </div>
          <h1 className="text-xl font-semibold mb-1" style={{ color: token.colorText }}>
            {title}
          </h1>
          <p className="text-xs" style={{ color: token.colorTextSecondary }}>
            {subtitle}
          </p>
        </div>
        {children}
      </div>
    </div>
  );
}

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  const { token } = theme.useToken();
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <span className="text-xs shrink-0" style={{ color: token.colorTextSecondary }}>
        {label}
      </span>
      <span className="text-sm text-right break-all" style={{ color: token.colorText }}>
        {children}
      </span>
    </div>
  );
}

/** 已登录：读取授权请求并让用户决定 */
function AuthorizeCard({ authId, username }: { authId: string; username?: string }) {
  const { token } = theme.useToken();
  const [state, setState] = useState<CardState>('loading');
  const [info, setInfo] = useState<AgentAuthInfo | null>(null);
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState<null | 'allow' | 'deny'>(null);

  // 读取授权请求信息（GET，幂等：React StrictMode 下 effect 双跑无副作用）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await authApi.agentAuthInfo(authId);
        if (cancelled) return;
        const data = res?.data;
        if (!res?.success || !data) {
          setState('error');
          setMessage(res?.message || '读取授权请求失败');
          return;
        }
        setInfo(data);
        setState(data.status === 'pending' ? 'ready' : 'processed');
      } catch (e) {
        if (cancelled) return;
        setState('error');
        setMessage(e instanceof Error ? e.message : '读取授权请求失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authId]);

  const decide = async (decision: 'allow' | 'deny') => {
    if (submitting) return;
    setSubmitting(decision);
    try {
      const res = await authApi.agentAuthDecide(authId, decision);
      if (!res?.success) {
        setState('error');
        setMessage(res?.message || '操作失败，请重试');
        return;
      }
      setState(decision === 'allow' ? 'allowed' : 'denied');
    } catch (e) {
      setState('error');
      setMessage(e instanceof Error ? e.message : '操作失败，请重试');
    } finally {
      setSubmitting(null);
    }
  };

  if (state === 'loading') {
    return (
      <Shell icon={<ShieldCheck size={26} style={{ color: '#fff' }} />} tone="primary" title="授权 AI 助手登录" subtitle="正在读取授权请求…">
        <div className="flex justify-center py-6">
          <Loader2 className="animate-spin" style={{ color: token.colorPrimary }} />
        </div>
      </Shell>
    );
  }

  if (state === 'error' || state === 'processed') {
    const expired = state === 'error';
    return (
      <Shell
        icon={<ShieldAlert size={26} style={{ color: '#fff' }} />}
        tone={expired ? 'danger' : 'primary'}
        title={expired ? '无法授权' : '该授权请求已被处理'}
        subtitle={expired ? '这条授权链接不能继续使用' : info?.status === 'allowed' ? '你此前已同意过这次请求' : '你此前已拒绝过这次请求'}
      >
        <div
          className="rounded-2xl p-6 shadow-lg"
          style={{ background: token.colorBgContainer, border: `1px solid ${token.colorBorderSecondary}` }}
        >
          {expired && (
            <Alert type="error" showIcon message={message || '授权链接不存在或已过期'} />
          )}
          <p className="text-xs mt-4 text-center" style={{ color: token.colorTextSecondary }}>
            如仍需要让助手登录，请回到对话，让它重新生成一条登录链接
          </p>
        </div>
      </Shell>
    );
  }

  if (state === 'allowed' || state === 'denied') {
    const allowed = state === 'allowed';
    return (
      <Shell
        icon={<ShieldCheck size={26} style={{ color: '#fff' }} />}
        tone="primary"
        title={allowed ? '已授权' : '已拒绝'}
        subtitle={
          allowed
            ? '请回到对话，助手会自动取得登录信息并继续'
            : '助手不会取得任何登录信息'
        }
      >
        <div
          className="rounded-2xl p-6 shadow-lg"
          style={{ background: token.colorBgContainer, border: `1px solid ${token.colorBorderSecondary}` }}
        >
          <Alert
            type={allowed ? 'success' : 'info'}
            showIcon
            message={
              allowed
                ? `助手已可以「${username || '当前账号'}」的身份调用接口。本页面可以关闭。`
                : '如改变主意，请回到对话让助手重新生成登录链接。'
            }
          />
        </div>
      </Shell>
    );
  }

  // state === 'ready'：待确认
  const expiresAtText = info
    ? new Date(info.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
  return (
    <Shell
      icon={<ShieldCheck size={26} style={{ color: '#fff' }} />}
      tone="primary"
      title="授权 AI 助手登录"
      subtitle="有一个 AI 助手请求以你的账号登录并调用接口"
    >
      <div
        className="rounded-2xl p-6 shadow-lg"
        style={{ background: token.colorBgContainer, border: `1px solid ${token.colorBorderSecondary}` }}
      >
        <div
          className="mb-4"
          style={{ borderBottom: `1px solid ${token.colorBorderSecondary}` }}
        >
          <InfoRow label="请求方">
            <Typography.Text strong>{info?.label || 'AI 助手'}</Typography.Text>
          </InfoRow>
          <InfoRow label="核对码">
            <span
              className="font-mono text-lg tracking-widest"
              style={{ color: token.colorPrimary }}
            >
              {info?.userCode}
            </span>
          </InfoRow>
          <InfoRow label="将登录的账号">
            <Typography.Text strong style={{ fontSize: 15 }}>
              {username || '当前账号'}
            </Typography.Text>
          </InfoRow>
          <InfoRow label="链接有效至">{expiresAtText}</InfoRow>
        </div>

        <Alert
          type="warning"
          showIcon
          message="只在你本人刚向助手发起请求、且核对码与对话里显示的一致时同意"
          description="同意后，助手会拿到与你网页登录等效的登录票据，可以查看和修改你名下的全部项目。如需换一个账号授权，请先注销再用那个账号登录。"
        />

        <div className="mt-6 flex gap-3">
          <Button
            size="large"
            className="flex-1"
            disabled={submitting !== null}
            onClick={() => decide('deny')}
          >
            拒绝
          </Button>
          <Button
            type="primary"
            size="large"
            className="flex-1"
            disabled={submitting !== null}
            icon={submitting === 'allow' ? <Loader2 size={16} className="animate-spin" /> : undefined}
            onClick={() => decide('allow')}
          >
            {submitting === 'allow' ? '授权中…' : '同意授权'}
          </Button>
        </div>
      </div>
    </Shell>
  );
}

/**
 * agent 链接授权确认页（独立路由 /agent-auth?auth=<authId>）
 * 登录态读 store（响应式）：内嵌登录成功后要能立刻切到确认卡片
 */
export const AgentAuthorizePage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const authId = (searchParams.get('auth') || '').trim();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const isLoading = useAuthStore((s) => s.isLoading);
  const member = useAuthStore((s) => s.member);
  // hooks 必须在下面的提前 return 之前全部调用完
  const { token } = theme.useToken();

  // 登录态尚未恢复（页面刷新时先取一次 /me）：先占位，避免登录框闪一下
  if (isLoading) return <CenteredMessage text="正在确认登录状态…" />;

  // 未登录：内嵌登录框（登录后留在本页，isAuthenticated 变化后自动切到确认卡片）
  if (!isAuthenticated) return <LoginPage />;

  if (!authId) {
    return (
      <Shell
        icon={<ShieldAlert size={26} style={{ color: '#fff' }} />}
        tone="danger"
        title="链接不完整"
        subtitle="授权链接缺少必要参数"
      >
        <div
          className="rounded-2xl p-6 shadow-lg"
          style={{ background: token.colorBgContainer, border: `1px solid ${token.colorBorderSecondary}` }}
        >
          <p className="text-sm text-center" style={{ color: token.colorTextSecondary }}>
            请回到对话，让助手重新生成一条登录链接
          </p>
        </div>
      </Shell>
    );
  }

  return <AuthorizeCard authId={authId} username={member?.username} />;
};

export default AgentAuthorizePage;
