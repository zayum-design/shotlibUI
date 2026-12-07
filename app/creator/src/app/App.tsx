/**
 * 开源版应用根组件
 *
 * 与商业版的差异：
 * - 无 projectId 时渲染创作首页（CreateEntryPage：创意视频/剧本创作 双 Tab），
 *   替代商业版聚合页 CreatePage（后者依赖 music/mv2/novel 等商业模块）
 * - 无真人验证回调（useVerificationCallback 为商业功能）
 * - 无登录/会员管理：固定本地 uid=1，仅按 URL 决定渲染入口页或工作流页
 */
import { ConfigProvider, theme, App as AntApp } from 'antd';
import { useLocation } from 'react-router-dom';
import { useEffect, type ReactNode } from 'react';
import { useProjectStore } from '@/shared/stores/projectStore';
import { WorkflowPage } from '@/modules/create/drama/workflow/pages';
import { CreativeWorkflowPage } from '@/modules/create/creative/pages/CreativeWorkflowPage';
import { CreateEntryPage } from '@/modules/create/entry/CreateEntryPage';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useThemeStore } from '@/shared/stores/themeStore';
import { bindMessage } from '@/shared/utils/message';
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

function App() {
  const { currentProjectId, setCurrentProject } = useProjectStore();
  const location = useLocation();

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
