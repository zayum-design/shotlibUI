/**
 * 开源版应用根组件
 *
 * 与商业版的差异：
 * - 无 projectId 时渲染创作首页（CreateEntryPage：创意视频/剧本创作 双 Tab），
 *   替代商业版聚合页 CreatePage（后者依赖 music/mv2/novel 等商业模块）
 * - 无真人验证回调（useVerificationCallback 为商业功能）
 * - 会员体系为开源版自建：全站强制登录，未登录只渲染登录页；
 *   登录后按自己的 uid 拉项目列表（后端按 member_id 过滤）
 */
import { ConfigProvider, theme, App as AntApp } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import { useEffect, type ReactNode } from 'react';
import { useProjectStore } from '@/shared/stores/projectStore';
import { WorkflowPage } from '@/modules/create/drama/workflow/pages';
import { CreativeWorkflowPage } from '@/modules/create/creative/pages/CreativeWorkflowPage';
import { CreateEntryPage } from '@/modules/create/entry/CreateEntryPage';
import { MembersPage } from '@/modules/admin/MembersPage';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useThemeStore } from '@/shared/stores/themeStore';
import { useAuthStore, setAuthNavigate } from '@/shared/stores/authStore';
import { bindMessage } from '@/shared/utils/message';
import { LoginPage } from '@/shared/components/LoginPage';
import './index.css';
import { MaintenanceOverlay } from '@/shared/components/MaintenanceOverlay';

/**
 * 在 antd AntApp 内部挂载的子组件，用于通过 App.useApp() 拿到 message 实例
 * 并 bind 到全局，让所有用 @/shared/utils/message 调用的 message.xxx 走主题上下文
 */
function MessageBinder({ children }: { children: ReactNode }) {
  const { message } = AntApp.useApp();
  useEffect(() => {
    bindMessage(message);
  }, [message]);
  return <>{children}</>;
}

/** 根据当前主题计算 antd 主题（浅/深色） */
function useAntdTheme() {
  const { theme: currentTheme } = useThemeStore();
  return {
    algorithm:
      currentTheme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: '#6366f1',
      colorBgContainer: currentTheme === 'dark' ? '#1a1a24' : '#ffffff',
      colorBgElevated: currentTheme === 'dark' ? '#252532' : '#f1f5f9',
      colorBorder: currentTheme === 'dark' ? '#2e2e3d' : '#e2e8f0',
      colorText: currentTheme === 'dark' ? '#f1f1f4' : '#1e293b',
      colorTextSecondary: currentTheme === 'dark' ? '#9ca3af' : '#64748b',
      borderRadius: 8,
    },
  };
}

/**
 * 全局 Provider 外壳（主题 + antd App + message 绑定 + 维护遮罩）
 * 定义在模块级：避免每次 render 重建组件类型导致子树整体重挂载（丢状态）
 */
function AppProviders({ children }: { children: ReactNode }) {
  const antdTheme = useAntdTheme();
  return (
    <>
      {/* 升级维护全屏遮罩:任意 API 收到 503 MAINTENANCE 时接管界面 */}
      <MaintenanceOverlay />
      <ConfigProvider theme={antdTheme}>
        <AntApp>
          <MessageBinder>{children}</MessageBinder>
        </AntApp>
      </ConfigProvider>
    </>
  );
}

/** 登录态加载中的全屏占位（避免数据方用错 userStorage 前缀取数） */
function AuthLoadingScreen() {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-bg-primary text-text-secondary">
      <div className="w-8 h-8 border-2 border-accent-primary border-t-transparent rounded-full animate-spin" />
      <p className="text-sm">正在校验登录状态…</p>
    </div>
  );
}

function App() {
  const { currentProjectId, setCurrentProject } = useProjectStore();
  const location = useLocation();
  const navigate = useNavigate();
  const { isAuthenticated, isLoading: isAuthLoading } = useAuthStore();

  // 注册路由跳转函数（登录失效/主动登录时跳 /login）
  useEffect(() => {
    setAuthNavigate((path: string) => navigate(path));
  }, [navigate]);

  // 从 pathname 解析 drama/creative workflow 的 projectId（而非 useParams，避免与 zustand 更新竞态）
  const workflowMatch = location.pathname.match(/\/create\/(drama|creative)\/workflow\/([^\/]+)/);
  const workflowCategory = workflowMatch?.[1];
  const paramProjectId = workflowMatch?.[2];

  // 从 URL pathname 同步项目 ID 到 store
  // 用 useLocation.pathname 替代 useParams，确保每次 effect 执行时读取的是当前真实 URL，
  // 不会被 React Router 的 useParams 滞后更新干扰。
  useEffect(() => {
    if (paramProjectId && paramProjectId !== currentProjectId) {
      // URL 项目切换时清空 workflowStore,防止残留数据污染新项目
      useWorkflowStore.getState().clearStore();
      setCurrentProject(paramProjectId);
    }
  }, [location.pathname, currentProjectId, setCurrentProject]);

  // 仅根据 URL 判断：有 projectId 时显示工作流页面，否则显示创作首页
  // （首页为 创意视频/剧本创作 双 Tab 入口页，/create/creative 前缀默认选中创意视频 Tab）
  const showWorkflowPage = !!paramProjectId;
  const isCreativeEntry = location.pathname.startsWith('/create/creative');
  const isLoginRoute = location.pathname === '/login';
  const isMembersRoute = location.pathname.startsWith('/admin/members');

  // 登录态未落定：先占位，等 /api/auth/me 返回后再决定渲染哪个页面
  // （数据加载方需在登录态确定后再用 userStorage，避免读到 sl_uguest_ 前缀）
  if (isAuthLoading) {
    return (
      <AppProviders>
        <AuthLoadingScreen />
      </AppProviders>
    );
  }

  // 全站强制登录：未登录只渲染登录页
  if (!isAuthenticated) {
    return (
      <AppProviders>
        <LoginPage />
      </AppProviders>
    );
  }

  // 登录页（已登录时 LoginPage 内部会自动跳回来源页）
  if (isLoginRoute) {
    return (
      <AppProviders>
        <LoginPage />
      </AppProviders>
    );
  }

  // 成员管理页（仅超级管理员；后端亦有 @Roles('super_admin') 校验）
  if (isMembersRoute) {
    return (
      <AppProviders>
        <MembersPage />
      </AppProviders>
    );
  }

  if (!showWorkflowPage) {
    return (
      <AppProviders>
        <CreateEntryPage initialTab={isCreativeEntry ? 'creative' : 'drama'} />
      </AppProviders>
    );
  }

  // 有项目时显示 WorkflowPage（creative 项目走创意工作流薄封装，step1 为创意输入面板）
  return (
    <AppProviders>
      {workflowCategory === 'creative' ? <CreativeWorkflowPage /> : <WorkflowPage />}
    </AppProviders>
  );
}

export default App;
