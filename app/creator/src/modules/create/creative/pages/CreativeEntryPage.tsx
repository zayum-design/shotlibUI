/**
 * 创意模块项目入口页（短视频创作）
 * 复用 DramaEntryPage 骨架：项目列表 + 新建（仅剧本工作流模式）+ 编辑 + 回收站
 * 与 drama 的差异：category 固定 'creative'，无即时创作选项，仅单集成片工作流
 */
import { Modal, message } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { Plus, Trash2, ArrowLeft } from 'lucide-react';
import { Button } from 'antd';
import { useProjectStore } from '@/shared/stores/projectStore';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import type { Project } from '@/shared/types/project';
import { DramaProjectList } from '@/modules/create/drama/components/DramaProjectList';
import { UserMenu } from '@/shared/components/ui/UserMenu';
import {
  CreateProjectModal,
  EditProjectModal,
  type AspectRatio,
} from '@/modules/create/components/CreatePageModals';

export function CreativeEntryPage() {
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
  // 创意短视频固定剧本工作流模式（creationMode 仅用于弹窗受控，恒为 'script'）
  const [creationMode] = useState<'script'>('script');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editProjectName, setEditProjectName] = useState('');
  const [editAspectRatio, setEditAspectRatio] = useState<AspectRatio>('9:16');

  // 组件挂载时加载项目列表（开源版恒为已登录）
  useEffect(() => {
    init();
  }, [init]);

  const creativeProjects = projects.filter((p) => p.category === 'creative');

  const handleCreateProject = async () => {
    if (!newProjectName.trim()) {
      message.warning('请输入项目名称');
      return;
    }

    const project = await createProject(
      newProjectName.trim(),
      'creative',
      creationMode,
      aspectRatio,
    );
    clearStore();
    setNewProjectName('');
    setAspectRatio('9:16');
    setIsModalOpen(false);
    message.success('项目创建成功');

    // 创意短视频走剧本工作流页面（step1 为创意输入面板）
    navigate(`/create/creative/workflow/${project.id}`);
  };

  const handleModeChange = (_mode: 'script' | 'instant', _checked: boolean) => {
    // 创意短视频仅支持剧本工作流模式，不做切换
  };

  const handleOpenProject = (project: Project) => {
    clearStore();
    setCurrentProject(project.id);
    navigate(`/create/creative/workflow/${project.id}`);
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
                {view === 'trashed' ? '回收站' : '创意短视频'}
              </h2>
              <p className="text-text-secondary mt-1">
                {view === 'trashed'
                  ? '恢复或永久删除你的创意视频项目'
                  : '选择类型、生成创意脚本，一站式产出短视频成片（30秒-10分钟）'}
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
              {/* 右上角：添加会员（仅超管）+ 我的（用户名 / 修改密码 / 注销登录） */}
              <UserMenu />
            </div>
          </div>

          <DramaProjectList
            projects={view === 'trashed' ? trashedProjects : creativeProjects}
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
        activeTab="creative"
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
