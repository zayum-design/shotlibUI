/**
 * 会员登录页（开源版会员体系）
 *
 * 只做登录（无注册、无短信）：账号由超级管理员在「添加会员」中创建。
 * 登录成功后跳回来源页（?redirect=），缺省回项目列表。
 *
 * ⚠️ 主题：本页有两个宿主上下文——App（包在应用暗色 ConfigProvider 里）与
 * pilot（**不在任何 ConfigProvider 里**，antd 用默认亮色主题）。
 * 故外壳一律用 antd token 取色，不写 Tailwind 的主题背景/文字类，
 * 否则在 pilot 里会渲染成「亮色页面 + 暗色卡片」的割裂观感。
 */
import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Input, Alert, theme } from 'antd';
import { Loader2, LogIn, ShieldCheck } from 'lucide-react';
import { useAuthStore } from '@/shared/stores/authStore';
import { PasswordInput } from '@/shared/components/ui/PasswordInput';

export const LoginPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { loginByPassword, isAuthenticated, kickMessage, clearKickMessage } =
    useAuthStore();
  const { token } = theme.useToken();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const redirect = searchParams.get('redirect') || '/';

  /**
   * 是否是「独立登录页」（路由 /login）。
   * 独立页：登录后要跳走（去 redirect 或首页）。
   * 内嵌页（pilot 等把自己的登录门渲染成本组件）：登录后**不能跳走**——
   *   跳走会离开宿主页面（pilot 会直接被踢回首页，表现为「pilot 无法登录」）；
   *   正确做法是留在原地，由宿主组件监听 isAuthenticated 自行切换视图。
   */
  const isStandalone = location.pathname === '/login';

  // 已登录时直接跳回来源页（仅独立登录页）
  useEffect(() => {
    if (isAuthenticated && isStandalone) {
      navigate(redirect, { replace: true });
    }
  }, [isAuthenticated, isStandalone, navigate, redirect]);

  // 展示被踢下线/登录失效提示
  useEffect(() => {
    if (kickMessage) {
      setError(kickMessage);
      clearKickMessage();
    }
  }, [kickMessage, clearKickMessage]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim()) {
      setError('请输入用户名');
      return;
    }
    if (!password) {
      setError('请输入密码');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await loginByPassword(username.trim(), password);
      // 内嵌登录页不跳走：宿主组件（如 pilot）监听 isAuthenticated 自行切换视图
      if (isStandalone) {
        navigate(redirect, { replace: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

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
              background: `linear-gradient(135deg, ${token.colorPrimary}, ${token.colorPrimaryHover})`,
            }}
          >
            <ShieldCheck size={26} style={{ color: '#fff' }} />
          </div>
          <h1
            className="text-xl font-semibold mb-1"
            style={{ color: token.colorText }}
          >
            会员登录
          </h1>
          <p className="text-xs" style={{ color: token.colorTextSecondary }}>
            登录后可查看和管理属于你的项目
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="rounded-2xl p-6 shadow-lg"
          style={{
            background: token.colorBgContainer,
            border: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          {error && (
            <Alert
              type="error"
              message={error}
              showIcon
              className="mb-4"
              closable
              onClose={() => setError('')}
            />
          )}

          <label
            className="block text-xs mb-1.5"
            style={{ color: token.colorTextSecondary }}
          >
            用户名
          </label>
          <Input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="请输入用户名"
            autoComplete="username"
            autoFocus
            disabled={submitting}
            size="large"
            className="mb-4"
          />

          <label
            className="block text-xs mb-1.5"
            style={{ color: token.colorTextSecondary }}
          >
            密码
          </label>
          <PasswordInput
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="请输入密码"
            autoComplete="current-password"
            disabled={submitting}
            size="large"
            onPressEnter={handleSubmit}
          />

          <Button
            type="primary"
            htmlType="submit"
            size="large"
            block
            disabled={submitting}
            icon={
              submitting ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <LogIn size={16} />
              )
            }
            className="mt-6"
          >
            {submitting ? '登录中...' : '登录'}
          </Button>

          <p
            className="text-[11px] mt-4 text-center"
            style={{ color: token.colorTextSecondary }}
          >
            账号由管理员统一创建，如需开通请联系管理员
          </p>
          <p
            className="text-[11px] mt-1 text-center"
            style={{ color: token.colorTextQuaternary }}
          >
            初始超级管理员：admin / ***REMOVED***（登录后请在「我的 → 修改密码」及时修改）
          </p>
        </form>
      </div>
    </div>
  );
};

export default LoginPage;
