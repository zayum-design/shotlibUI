/**
 * 开源版应用根组件（由 oss-sync 整文件替换）
 *
 * 与商业版的差异：
 * - 无 projectId 时渲染开源版短剧项目入口页（DramaEntryPage），
 *   替代商业版聚合页 CreatePage（后者依赖 music/mv2/novel 等商业模块）
 * - 无真人验证回调（useVerificationCallback 为商业功能）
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
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useThemeStore } from '@/shared/stores/themeStore';
import { bindMessage } from '@/shared/utils/message';
import type { Project } from '@/shared/types/project';
import { DramaProjectList } from '@/modules/create/drama/components/DramaProjectList';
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

function App() {
  const { currentProjectId, setCurrentProject } = useProjectStore();
  const { theme: currentTheme } = useThemeStore();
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

  // 根据当前主题动态设置 Ant Design 主题
  const antdTheme = {
    algorithm: currentTheme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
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

  // 仅根据 URL 判断：有 projectId 时显示工作流页面，否则显示项目入口页
  // （drama 走短剧入口；/create/creative 前缀走创意短视频入口）
  const showWorkflowPage = !!paramProjectId;
  const isCreativeEntry = location.pathname.startsWith('/create/creative');

  if (!showWorkflowPage) {
    return (
      <>
        <MaintenanceOverlay />
        <ConfigProvider theme={antdTheme}>
          <AntApp>
            <MessageBinder>
              {isCreativeEntry ? <CreativeEntryPage /> : <DramaEntryPage />}
            </MessageBinder>
          </AntApp>
        </ConfigProvider>
      </>
    );
  }

  // 有项目时显示 WorkflowPage（creative 项目走创意工作流薄封装，step1 为创意输入面板）
  return (
    <>
      {/* 升级维护全屏遮罩:任意 API 收到 503 MAINTENANCE 时接管界面 */}
      <MaintenanceOverlay />
      <ConfigProvider theme={antdTheme}>
        <AntApp>
          <MessageBinder>
            {workflowCategory === 'creative' ? <CreativeWorkflowPage /> : <WorkflowPage />}
          </MessageBinder>
        </AntApp>
      </ConfigProvider>
    </>
  );
}

export default App;
