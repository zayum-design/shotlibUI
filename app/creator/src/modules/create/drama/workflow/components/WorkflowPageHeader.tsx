import React, { useEffect, useState } from 'react';
import { Button, Tooltip } from 'antd';
import { X, Film, Upload, Download, Loader2, Folder, BarChart3, Combine, Music4 } from 'lucide-react';
import { ThemeToggle } from '@/shared/components/ui/ThemeToggle';
import { WorkflowProjectAssetDrawer } from './WorkflowProjectAssetDrawer';
import { EpisodeStatsDialog } from './EpisodeStatsDialog';
import { EpisodeMergeGalleryDialog } from './EpisodeMergeGalleryDialog';
import { MobileQRButton } from './MobileQRButton';
import { MusicPromptDialog } from './MusicPromptDialog';
import { PilotQRButton } from '@/modules/create/drama/pilot/components/PilotQRButton';
import { UserMenu } from '@/shared/components/ui/UserMenu';
import { useProjectEditLockStore } from '@/shared/stores/projectEditLockStore';
import { ProjectReadOnlyBanner } from '@/shared/components/ui/ProjectReadOnlyBanner';

interface WorkflowPageHeaderProps {
  projectName?: string;
  projectId?: string;
  saveStatus: 'saved' | 'saving' | 'unsaved';
  onSaveClick: () => void;
  onBack: () => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onDownloadData: () => void;
  isSyncing: boolean;
  isImporting?: boolean;
}

/**
 * WorkflowPage 顶部 Header：项目名称、保存状态、主题、导入/同步/下载、项目资产库、关闭(X)
 */
export const WorkflowPageHeader: React.FC<WorkflowPageHeaderProps> = ({
  projectName,
  projectId,
  saveStatus,
  onSaveClick,
  onBack,
  fileInputRef,
  onFileChange,
  onDownloadData,
  isSyncing,
  isImporting = false,
}) => {
  const [assetDrawerOpen, setAssetDrawerOpen] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const [mergeGalleryOpen, setMergeGalleryOpen] = useState(false);
  const [musicOpen, setMusicOpen] = useState(false);
  const editLocked = useProjectEditLockStore((s) => s.locked);
  useEffect(() => {
    if (projectId) void useProjectEditLockStore.getState().load(projectId);
    else useProjectEditLockStore.getState().clear();
  }, [projectId]);
  return (
    <>
    <ProjectReadOnlyBanner />
    <header className="border-b border-border bg-bg-secondary/80 backdrop-blur-sm sticky top-0 z-50">
      <div className="w-full px-6 py-4 max-md:px-3 max-md:py-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-accent-primary to-accent-secondary flex items-center justify-center max-md:w-8 max-md:h-8">
              <Film size={20} className="text-white" />
            </div>
            <div>
              <h1 className="text-lg font-semibold text-text-primary max-md:text-base">
                {projectName || '剧本转视频工作流'}
              </h1>
              <p className="text-xs text-text-muted max-md:hidden">
                Script to Video Pipeline
              </p>
            </div>
          </div>

          {/* 右侧按钮组 */}
          <div className="flex items-center gap-3 max-md:gap-1.5">
            {/* 保存状态指示器 */}
            <Tooltip title={editLocked ? 'Skill 创作中，项目只读' : saveStatus === 'unsaved' ? '点击保存' : '点击再保存一次'}>
              {saveStatus === 'unsaved' ? (
                <button
                  onClick={editLocked ? undefined : onSaveClick}
                  disabled={editLocked}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium transition-colors bg-amber-500/10 text-amber-600 border border-amber-500/20 hover:bg-amber-500/20 cursor-pointer"
                >
                  <div className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                  <span className="max-md:hidden">未保存</span>
                </button>
              ) : (
                <button
                  onClick={editLocked ? undefined : onSaveClick}
                  disabled={editLocked}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium transition-colors bg-emerald-500/10 text-emerald-600 border border-emerald-500/20 hover:bg-emerald-500/20 cursor-pointer"
                >
                  <div className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  <span className="max-md:hidden">已保存</span>
                </button>
              )}
            </Tooltip>

            {/* 主题切换 */}
            <ThemeToggle />

            {/* 导入数据按钮 */}
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={isImporting}
              className="flex items-center gap-2 px-4 py-2 rounded-lg bg-bg-tertiary/50 text-text-primary border border-border hover:bg-bg-tertiary transition-colors disabled:opacity-50 disabled:cursor-not-allowed max-md:px-2 max-md:py-1.5"
            >
              {isImporting ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Upload size={16} />
              )}
              <span className="text-sm font-medium max-md:hidden">
                {isImporting ? '导入中...' : '导入数据'}
              </span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json"
              className="hidden"
              onChange={onFileChange}
            />

            {/* 下载数据按钮 */}
            <button
              onClick={onDownloadData}
              disabled={isSyncing}
              className="flex items-center gap-2 px-4 py-2 rounded-lg bg-accent-primary text-white border border-accent-primary/30 hover:bg-accent-primary/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed max-md:px-2 max-md:py-1.5"
            >
              {isSyncing ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Download size={16} />
              )}
              <span className="text-sm font-medium max-md:hidden">
                {isSyncing ? '同步中...' : '下载数据'}
              </span>
            </button>

            {/* 音乐配乐：按当前创作信息生成各类型音乐提示词，并用音乐模型生成配乐 */}
            <Tooltip title="音乐配乐">
              <span>
                <button
                  onClick={() => setMusicOpen(true)}
                  aria-label="音乐配乐"
                  className="flex items-center justify-center w-9 h-9 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary transition-colors"
                  type="button"
                >
                  <Music4 size={18} />
                </button>
              </span>
            </Tooltip>
            <MusicPromptDialog
              open={musicOpen}
              onClose={() => setMusicOpen(false)}
            />


            {/* 生成统计（每集成功视频数 / 合计时长 / 最新生成时间） */}
            {/* disabled 的原生 button 不派发鼠标事件 → 用 span 包一层，Tooltip 才有提示 */}
            <Tooltip title="生成统计">
              <span>
                <button
                  onClick={() => setStatsOpen(true)}
                  aria-label="生成统计"
                  disabled={!projectId || projectId === 'default'}
                  className="flex items-center justify-center w-9 h-9 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  type="button"
                >
                  <BarChart3 size={18} />
                </button>
              </span>
            </Tooltip>
            <EpisodeStatsDialog
              open={statsOpen}
              onClose={() => setStatsOpen(false)}
              projectId={projectId}
            />

            {/* 全集合并成片（每集片段合并后的成片，未合并的自动合并） */}
            <Tooltip title="全集合并成片">
              <span>
                <button
                  onClick={() => setMergeGalleryOpen(true)}
                  aria-label="全集合并成片"
                  disabled={!projectId || projectId === 'default'}
                  className="flex items-center justify-center w-9 h-9 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  type="button"
                >
                  <Combine size={18} />
                </button>
              </span>
            </Tooltip>
            <EpisodeMergeGalleryDialog
              open={mergeGalleryOpen}
              onClose={() => setMergeGalleryOpen(false)}
              projectId={projectId}
            />

            {/* 项目资产库（小屏只留图标，避免页头右侧控件溢出） */}
            <Button
              icon={<Folder size={16} />}
              onClick={() => setAssetDrawerOpen(true)}
              aria-label="项目资产库"
            >
              <span className="max-md:hidden">项目资产库</span>
            </Button>
            <WorkflowProjectAssetDrawer
              open={assetDrawerOpen}
              onClose={() => setAssetDrawerOpen(false)}
              projectId={projectId}
            />

            {/* 手机扫码查看（按钮位于项目资产库右侧） */}
            <MobileQRButton projectId={projectId} />

            {/* pilot 全流程创作（与手机二维码并列，扫码打开 /pilot/:projectId） */}
            <PilotQRButton projectId={projectId} />

            {/* 右上角「我的」/「添加会员」（紧凑模式，页头控件密集只留图标） */}
            <UserMenu compact />

            {/* 关闭项目（返回项目列表，onBack 内含返回前保存逻辑） */}
            <button
              onClick={onBack}
              title="关闭项目"
              className="flex items-center justify-center w-9 h-9 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary transition-colors"
              type="button"
            >
              <X size={18} />
            </button>
          </div>
        </div>
      </div>
    </header>
    </>
  );
};
