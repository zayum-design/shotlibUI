/**
 * 创作首页（创意视频 / 剧本创作 双 Tab 入口页）
 *
 * 两个 Tab 各自独立：
 * - 列表：按 project.category 过滤（drama=剧本创作，creative=创意视频）
 * - 新建：各自弹窗（剧本创作可选 剧本模式/即时创作，创意视频固定剧本工作流）
 * - 回收站：各自独立的 active/trashed 视图（trashed 数据按 category 分桶）
 *
 * Tab 切换为组件内 state（不改 URL、不重挂载）：
 * 首次进入的 Tab 由路由决定（/create/creative → 创意视频，其余 → 剧本创作），
 * 刷新后回到路由对应的默认 Tab。
 */
import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Modal, message, Button } from 'antd';
import { useNavigate } from 'react-router-dom';
import { Plus, Trash2, ArrowLeft, Clapperboard, Sparkles } from 'lucide-react';
import { useProjectStore } from '@/shared/stores/projectStore';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import type { Project } from '@/shared/types/project';
import { DramaProjectList } from '@/modules/create/entry/DramaProjectList';
import { UserMenu } from '@/shared/components/ui/UserMenu';
import { ThemeToggle } from '@/shared/components/ui/ThemeToggle';
import {
  CreateProjectModal,
  EditProjectModal,
  type AspectRatio,
} from '@/modules/create/entry/CreatePageModals';
import { SkillUsageDialog } from '@/modules/create/entry/SkillUsageDialog';

type EntryTab = 'drama' | 'creative';
type ListView = 'active' | 'trashed';
type CreationMode = 'script' | 'instant' | null;

/** Tab 元信息（标题/描述/图标） */
const TAB_META: Record<
  EntryTab,
  { label: string; title: string; desc: string; trashedDesc: string }
> = {
  creative: {
    label: '创意视频',
    title: '创意短视频',
    desc: '选择类型、生成创意脚本，一站式产出短视频成片（30秒-10分钟）',
    trashedDesc: '恢复或永久删除你的创意视频项目',
  },
  drama: {
    label: '剧本创作',
    title: '剧本创作',
    desc: '创建和管理你的短剧项目',
    trashedDesc: '恢复或永久删除你的短剧项目',
  },
};

const TAB_ORDER: EntryTab[] = ['creative', 'drama'];

export function CreateEntryPage({
  initialTab = 'drama',
}: {
  initialTab?: EntryTab;
}) {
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

  // 当前 Tab 与各 Tab 独立的 active/trashed 视图
  const [activeTab, setActiveTab] = useState<EntryTab>(initialTab);
  const [views, setViews] = useState<Record<EntryTab, ListView>>({
    drama: 'active',
    creative: 'active',
  });

  // 新建弹窗状态（切换 Tab 时重置，避免 A Tab 输入一半的内容带进 B Tab）
  const [isModalOpen, setIsModalOpen] = useState(false);
  // 智能创作弹窗（skill 用法说明 + 地址复制）
  const [isSkillDialogOpen, setIsSkillDialogOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  // 创意视频固定剧本工作流模式（creationMode 仅用于弹窗受控，creative 下恒为 'script'）
  const [creationMode, setCreationMode] = useState<CreationMode>('script');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');

  // 编辑弹窗状态
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editProjectName, setEditProjectName] = useState('');
  const [editAspectRatio, setEditAspectRatio] = useState<AspectRatio>('9:16');

  // 组件挂载时加载项目列表（开源版恒为已登录）
  useEffect(() => {
    init();
  }, [init]);

  const view = views[activeTab];
  const isCreativeTab = activeTab === 'creative';

  // 两个 Tab 的列表按 category 分桶
  // （即时创作项目从剧本创作入口创建时 category='drama'、type='instant'，归剧本创作 Tab）
  const dramaProjects = projects.filter((p) => p.category === 'drama');
  const creativeProjects = projects.filter((p) => p.category === 'creative');
  const listProjects =
    view === 'trashed'
      ? trashedProjects.filter((p) =>
          isCreativeTab ? p.category === 'creative' : p.category === 'drama',
        )
      : isCreativeTab
        ? creativeProjects
        : dramaProjects;

  /** 切换 Tab：重置弹窗字段 + 关闭弹窗（视图状态按 Tab 各自保留） */
  const handleSwitchTab = (tab: EntryTab) => {
    if (tab === activeTab) return;
    setActiveTab(tab);
    setIsModalOpen(false);
    setEditingProject(null);
    setNewProjectName('');
    setCreationMode('script');
    setAspectRatio('9:16');
  };

  const handleCreateProject = async () => {
    if (!newProjectName.trim()) {
      message.warning('请输入项目名称');
      return;
    }
    if (!isCreativeTab && !creationMode) {
      message.warning('请选择创作模式');
      return;
    }

    const category = activeTab;
    const mode: 'script' | 'instant' = isCreativeTab
      ? 'script'
      : (creationMode as 'script' | 'instant');
    const project = await createProject(
      newProjectName.trim(),
      category,
      mode,
      aspectRatio,
    );
    clearStore();
    setNewProjectName('');
    setCreationMode('script');
    setAspectRatio('9:16');
    setIsModalOpen(false);
    message.success('项目创建成功');

    // 创意视频走创意工作流（step1 为创意输入面板）；剧本创作按模式分流
    if (category === 'creative') {
      navigate(`/create/creative/workflow/${project.id}`);
    } else if (mode === 'instant') {
      navigate(`/create/drama/instant/${project.id}`);
    } else {
      navigate(`/create/drama/workflow/${project.id}`);
    }
  };

  const handleModeChange = (mode: 'script' | 'instant', checked: boolean) => {
    // 创意视频 Tab 的弹窗不渲染模式选择（CreateProjectModal 按 activeTab 隐藏），兜底不响应
    if (isCreativeTab) return;
    setCreationMode(checked ? mode : null);
  };

  const handleOpenProject = (project: Project) => {
    clearStore();
    setCurrentProject(project.id);
    if (project.category === 'creative') {
      navigate(`/create/creative/workflow/${project.id}`);
    } else if (project.type === 'instant') {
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

  /** 切换当前 Tab 的 active/trashed 视图（进入回收站时加载一次数据） */
  const handleToggleTrashed = () => {
    const next: ListView = view === 'trashed' ? 'active' : 'trashed';
    setViews((v) => ({ ...v, [activeTab]: next }));
    if (next === 'trashed') loadTrashedProjects();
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

  const meta = TAB_META[activeTab];

  /** Tab 切换按钮组（下划线式：淡分隔线贯穿，渐变下划线随选中项平滑滑动） */
  const renderTabBar = () => (
    <div className="flex items-center gap-8 border-b border-border/60">
      {TAB_ORDER.map((tab) => {
        const TabIcon = tab === 'creative' ? Sparkles : Clapperboard;
        const isActive = tab === activeTab;
        return (
          <button
            key={tab}
            type="button"
            onClick={() => handleSwitchTab(tab)}
            className={`relative flex items-center gap-2.5 pt-1 pb-3.5 text-[15px] font-medium transition-colors ${
              isActive
                ? 'text-text-primary'
                : 'text-text-muted hover:text-text-secondary'
            }`}
          >
            <TabIcon
              size={18}
              className={`transition-colors ${
                isActive ? 'text-accent-primary' : ''
              }`}
            />
            {TAB_META[tab].label}
            {isActive && (
              <motion.span
                layoutId="entry-tab-underline"
                className="absolute left-0 right-0 -bottom-px h-[2.5px] rounded-full bg-gradient-to-r from-accent-primary to-accent-secondary"
                transition={{ type: 'spring', stiffness: 500, damping: 40 }}
              />
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="min-h-screen bg-bg-primary">
      {/* 顶部导航：左上角站名 shotlibUI，右侧用户菜单 */}
      <header className="sticky top-0 z-20 border-b border-border bg-bg-primary/85 backdrop-blur">
        <div className="max-w-7xl mx-auto px-6 py-3 flex items-center justify-between gap-4">
          {/* 站名（点击回到首页剧本创作 Tab） */}
          <button
            type="button"
            onClick={() => handleSwitchTab('drama')}
            className="flex items-center gap-2 flex-shrink-0"
            title="shotlibUI"
          >
            <span className="w-8 h-8 rounded-lg bg-gradient-to-br from-accent-primary to-accent-secondary flex items-center justify-center flex-shrink-0">
              <Clapperboard size={17} className="text-white" />
            </span>
            <span className="hidden sm:block text-lg font-bold tracking-wide bg-gradient-to-r from-accent-primary to-accent-secondary bg-clip-text text-transparent">
              shotlibUI
            </span>
          </button>
          {/* 右侧：明暗主题切换 + 添加会员（仅超管）+ 我的（用户名 / 修改密码 / 注销登录） */}
          <div className="flex items-center gap-3">
            <ThemeToggle />
            <UserMenu />
          </div>
        </div>
      </header>

      <main className="w-full px-6 py-10">
        <div className="max-w-7xl mx-auto">
          {/* 双 Tab 切换（创意视频 / 剧本创作），下划线式，位于内容区顶部 */}
          <div className="mb-10">{renderTabBar()}</div>

          {/* 当前 Tab 标题区 */}
          <div className="flex items-center justify-between mb-8">
            <div>
              <h2 className="text-2xl font-bold text-text-primary">
                {view === 'trashed' ? '回收站' : meta.title}
              </h2>
              <p className="text-text-secondary mt-1">
                {view === 'trashed' ? meta.trashedDesc : meta.desc}
              </p>
            </div>
            <div className="flex items-center gap-3">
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
              {view === 'active' && activeTab === 'drama' && (
                <Button
                  size="large"
                  icon={<Sparkles size={18} />}
                  onClick={() => setIsSkillDialogOpen(true)}
                >
                  智能创作
                </Button>
              )}
              <Button
                size="large"
                icon={
                  view === 'trashed' ? <ArrowLeft size={18} /> : <Trash2 size={18} />
                }
                onClick={handleToggleTrashed}
              >
                {view === 'trashed' ? '返回项目列表' : '回收站'}
              </Button>
            </div>
          </div>

          {/* 当前 Tab 项目列表 */}
          <DramaProjectList
            projects={listProjects}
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
        activeTab={activeTab}
        creationMode={creationMode}
        handleModeChange={handleModeChange}
        aspectRatio={aspectRatio}
        setAspectRatio={setAspectRatio}
        newProjectName={newProjectName}
        setNewProjectName={setNewProjectName}
        handleCreateProject={handleCreateProject}
      />

      <SkillUsageDialog
        open={isSkillDialogOpen}
        onCancel={() => setIsSkillDialogOpen(false)}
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
