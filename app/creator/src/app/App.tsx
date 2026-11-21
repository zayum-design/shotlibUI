/**
 * 开源版应用根组件
 *
 * 与商业版的差异：
 * - 无 projectId 时渲染开源版短剧项目入口页（DramaEntryPage），
 *   替代商业版聚合页 CreatePage（后者依赖 music/mv2/novel 等商业模块）
 * - 无真人验证回调（useVerificationCallback 为商业功能）
 * - 会员体系为开源版自建：全站强制登录，未登录只渲染登录页；
 *   登录后按自己的 uid 拉项目列表（后端按 member_id 过滤）
 */
import { ConfigProvider, theme, App as AntApp, Modal, message } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import { useEffect, useState, type ReactNode } from 'react';
import { Plus, Trash2, ArrowLeft, Lightbulb } from 'lucide-react';
import { Button } from 'antd';
import { useProjectStore } from '@/shared/stores/projectStore';
import { WorkflowPage } from '@/modules/create/drama/workflow/pages';
import { CreativeWorkflowPage } from '@/modules/create/creative/pages/CreativeWorkflowPage';
import { CreativeEntryPage } from '@/modules/create/creative/pages/CreativeEntryPage';
import { MembersPage } from '@/modules/create/admin/MembersPage';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useThemeStore } from '@/shared/stores/themeStore';
import { useAuthStore, setAuthNavigate } from '@/shared/stores/authStore';
import { bindMessage } from '@/shared/utils/message';
import type { Project } from '@/shared/types/project';
import { DramaProjectList } from '@/modules/create/drama/components/DramaProjectList';
import { LoginPage } from '@/shared/components/LoginPage';
import { UserMenu } from '@/shared/components/ui/UserMenu';
import {
  CreateProjectModal,
  EditProjectModal,
  type AspectRatio,
} from '@/modules/create/components/CreatePageModals';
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

type CreationMode = 'script' | 'instant' | null;

/**
 * 开源版短剧项目入口页（替代商业版 CreatePage 的 drama tab）
 * 项目列表 + 新建（剧本模式/即时创作）+ 编辑 + 回收站
 */
function DramaEntryPage() {
  const navigate = useNavigate();
  const {
    projects,
    trashedProjects,
    init,
    createProject,
    updateProject,
    deleteProject,
    restoreProject,
    purgeProject,
    loadTrashedProjects,
    setCurrentProject,
  } = useProjectStore();
  const clearStore = () => useWorkflowStore.getState().clearStore();

  const [view, setView] = useState<'active' | 'trashed'>('active');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creationMode, setCreationMode] = useState<CreationMode>('script');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editProjectName, setEditProjectName] = useState('');
  const [editAspectRatio, setEditAspectRatio] = useState<AspectRatio>('9:16');

  // 组件挂载时加载项目列表（开源版恒为已登录）
  useEffect(() => {
    init();
  }, [init]);

  const dramaProjects = projects.filter((p) => p.category === 'drama');

  const handleCreateProject = async () => {
    if (!newProjectName.trim()) {
      message.warning('请输入项目名称');
      return;
    }
    if (!creationMode) {
      message.warning('请选择创作模式');
      return;
    }

    const project = await createProject(
      newProjectName.trim(),
      'drama',
      creationMode,
      aspectRatio,
    );
    clearStore();
    setNewProjectName('');
    setCreationMode('script');
    setAspectRatio('9:16');
    setIsModalOpen(false);
    message.success('项目创建成功');

    if (creationMode === 'instant') {
      // 即时创作模式 - 跳转到即时创作页面（带项目ID）
      navigate(`/create/drama/instant/${project.id}`);
    } else {
      // 剧本模式 - 跳转到工作流页面
      navigate(`/create/drama/workflow/${project.id}`);
    }
  };

  const handleModeChange = (mode: 'script' | 'instant', checked: boolean) => {
    setCreationMode(checked ? mode : null);
  };

  const handleOpenProject = (project: Project) => {
    clearStore();
    setCurrentProject(project.id);
    if (project.type === 'instant') {
      navigate(`/create/drama/instant/${project.id}`);
    } else {
      navigate(`/create/drama/workflow/${project.id}`);
    }
  };

  const handleOpenEdit = (project: Project, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingProject(project);
    setEditProjectName(project.name);
    setEditAspectRatio(project.aspectRatio);
  };

  const handleSaveEdit = () => {
    if (!editingProject) return;
    if (!editProjectName.trim()) {
      message.warning('请输入项目名称');
      return;
    }
    updateProject(editingProject.id, {
      name: editProjectName.trim(),
      aspectRatio: editAspectRatio,
    });
    setEditingProject(null);
    setEditProjectName('');
    setEditAspectRatio('9:16');
    message.success('项目修改成功');
  };

  const handleRestoreProject = async (id: string) => {
    try {
      await restoreProject(id);
      message.success('项目已恢复');
    } catch {
      message.error('恢复失败，请重试');
    }
  };

  const handlePurgeProject = (id: string) => {
    Modal.confirm({
      title: '永久删除',
      content: '此操作不可恢复，项目及其所有数据将被彻底删除。确定继续吗？',
      okText: '永久删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await purgeProject(id);
          message.success('项目已永久删除');
        } catch {
          message.error('删除失败，请重试');
        }
      },
    });
  };

  const handleDeleteProject = (id: string) => {
    Modal.confirm({
      title: '删除项目',
      content: '项目移入回收站后可恢复。确定删除吗？',
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await deleteProject(id);
          message.success('项目已删除');
        } catch {
          message.error('删除失败，请重试');
        }
      },
    });
  };

  const formatDate = (dateStr: string) => {
    const date = new Date(dateStr);
    return date.toLocaleDateString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  return (
    <div className="min-h-screen bg-bg-primary">
      <main className="w-full px-6 py-12">
        <div className="max-w-7xl mx-auto">
          {/* 标题区 */}
          <div className="flex items-center justify-between mb-8">
            <div>
              <h2 className="text-2xl font-bold text-text-primary">
                {view === 'trashed' ? '回收站' : '我的项目'}
              </h2>
              <p className="text-text-secondary mt-1">
                {view === 'trashed'
                  ? '恢复或永久删除你的短剧项目'
                  : '创建和管理你的短剧项目'}
              </p>
            </div>
            <div className="flex items-center gap-3">
              {view === 'active' && (
                <Button
                  size="large"
                  icon={<Lightbulb size={18} />}
                  onClick={() => navigate('/create/creative')}
                >
                  创意视频
                </Button>
              )}
              {view === 'active' && (
                <Button
                  type="primary"
                  size="large"
                  icon={<Plus size={18} />}
                  onClick={() => setIsModalOpen(true)}
                  className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
                >
                  新建项目
                </Button>
              )}
              <Button
                size="large"
                icon={
                  view === 'trashed' ? <ArrowLeft size={18} /> : <Trash2 size={18} />
                }
                onClick={() => {
                  const next = view === 'trashed' ? 'active' : 'trashed';
                  setView(next);
                  if (next === 'trashed') loadTrashedProjects();
                }}
              >
                {view === 'trashed' ? '返回项目列表' : '回收站'}
              </Button>
              {/* 右上角：添加会员（仅超管）+ 我的（用户名 / 注销登录） */}
              <UserMenu />
            </div>
          </div>

          <DramaProjectList
            projects={view === 'trashed' ? trashedProjects : dramaProjects}
            trashed={view === 'trashed'}
            onCreateProject={() => setIsModalOpen(true)}
            onOpenProject={handleOpenProject}
            onOpenEdit={handleOpenEdit}
            onDeleteProject={handleDeleteProject}
            onRestoreProject={handleRestoreProject}
            onPurgeProject={handlePurgeProject}
            formatDate={formatDate}
          />
        </div>
      </main>

      <CreateProjectModal
        open={isModalOpen}
        onCancel={() => setIsModalOpen(false)}
        activeTab="drama"
        creationMode={creationMode}
        handleModeChange={handleModeChange}
        aspectRatio={aspectRatio}
        setAspectRatio={setAspectRatio}
        newProjectName={newProjectName}
        setNewProjectName={setNewProjectName}
        handleCreateProject={handleCreateProject}
      />

      <EditProjectModal
        editingProject={editingProject}
        onCancel={() => setEditingProject(null)}
        editAspectRatio={editAspectRatio}
        setEditAspectRatio={setEditAspectRatio}
        editProjectName={editProjectName}
        setEditProjectName={setEditProjectName}
        handleSaveEdit={handleSaveEdit}
      />
    </div>
  );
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

  // 仅根据 URL 判断：有 projectId 时显示工作流页面，否则显示项目入口页
  // （drama 走短剧入口；/create/creative 前缀走创意短视频入口）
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
        {isCreativeEntry ? <CreativeEntryPage /> : <DramaEntryPage />}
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
