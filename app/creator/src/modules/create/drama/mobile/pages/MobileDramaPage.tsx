/**
 * 手机扫码只读页：step1~step4 分步展示 + step4 片段生成
 *
 * 只读：剧本/角色/场景仅展示；仅 step4 的「生成视频」可操作（守卫见 MobileEpisodeCard）。
 * 生成期间锁定分集切换（store 轮询完成时切集会导致 episode 失配丢 URL）。
 */
import React, { useState } from 'react';
import { useParams } from 'react-router-dom';
import { Tabs, message } from 'antd';
import {
  FileText,
  Users,
  MapPin,
  Film,
  CheckCircle2,
  Circle,
  Loader2,
} from 'lucide-react';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useRegisterDramaTaskHandlers } from '@/modules/create/drama/workflow/hooks/useRegisterDramaTaskHandlers';
import { useMobileDrama } from '../hooks/useMobileDrama';
import MobileTicketGate from '../components/MobileTicketGate';
import MobileEpisodeCard from '../components/MobileEpisodeCard';
import MobileMergePreviewFab from '../components/MobileMergePreviewFab';

const MobileDramaView: React.FC = () => {
  const { projectId } = useParams<{ projectId: string }>();
  const {
    loading, error, projectName, episodeNumbers, activeEpisode,
    switching, generatingLocked, loadEpisode,
  } = useMobileDrama(projectId || '');

  // 移动端独立路由：任务抽屉的短剧 handler（视频重试/IR 重试/批量跳过）在此注册，
  // 与 WorkflowPage 共用同一 hook，卸载时统一置空
  useRegisterDramaTaskHandlers();

  const script = useWorkflowStore((s) => s.script);
  const characters = useWorkflowStore((s) => s.characters);
  const scenes = useWorkflowStore((s) => s.scenes);
  const episodes = useWorkflowStore((s) => s.episodes);

  const [activeStep, setActiveStep] = useState(3); // 默认落在 step4 片段（手机查看的主诉求）

  const visibleEpisodes = (episodes || []).filter((e) => !e.deleted);

  const steps = [
    { key: 0, label: '剧本', icon: <FileText size={15} /> },
    { key: 1, label: '角色', icon: <Users size={15} /> },
    { key: 2, label: '场景', icon: <MapPin size={15} /> },
    { key: 3, label: '片段', icon: <Film size={15} /> },
  ];

  const handleStepChange = (key: number) => {
    if (generatingLocked) {
      message.info('生成中，请稍候再切换');
      return;
    }
    setActiveStep(key);
  };

  const handleEpisodeChange = (n: number) => {
    if (n === activeEpisode) return;
    if (generatingLocked) {
      message.info('生成中，请稍候再切换分集');
      return;
    }
    loadEpisode(n);
  };

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-bg-primary text-text-secondary">
        <Loader2 size={28} className="animate-spin text-accent-primary" />
        <p className="text-sm">项目加载中…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-bg-primary text-text-secondary px-6">
        <p className="text-sm text-center">{error}</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-bg-primary text-text-primary pb-10">
      {/* 头部 */}
      <header className="sticky top-0 z-10 bg-bg-secondary/90 backdrop-blur border-b border-border px-4 py-3">
        <h1 className="text-base font-semibold truncate">{projectName || '短剧项目'}</h1>
        <p className="text-[11px] text-text-muted">手机只读查看 · 生成请在需要时点击片段按钮</p>
      </header>

      {/* 分集切换 */}
      {episodeNumbers.length > 1 && (
        <div className="px-4 pt-3">
          <Tabs
            activeKey={String(activeEpisode)}
            onChange={(k) => handleEpisodeChange(Number(k))}
            items={episodeNumbers.map((n) => ({ key: String(n), label: `第${n}集` }))}
            size="small"
          />
        </div>
      )}

      {/* step 导航 */}
      <div className="px-4 pt-2">
        <Tabs
          activeKey={String(activeStep)}
          onChange={(k) => handleStepChange(Number(k))}
          items={steps.map((s) => ({ key: String(s.key), label: <span className="flex items-center gap-1">{s.icon}{s.label}</span> }))}
          size="small"
        />
      </div>

      <main className="px-4 pt-2 space-y-4">
        {switching && (
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <Loader2 size={13} className="animate-spin" /> 分集切换中…
          </div>
        )}

        {/* step1 剧本 */}
        {activeStep === 0 && (
          <section className="rounded-xl border border-border bg-bg-secondary p-4">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold mb-3">
              {script ? <CheckCircle2 size={15} className="text-emerald-500" /> : <Circle size={15} className="text-text-muted" />}
              剧本
            </h2>
            {script ? (
              <pre className="whitespace-pre-wrap text-[13px] leading-6 text-text-primary font-sans">{script}</pre>
            ) : (
              <p className="text-xs text-text-muted">本集暂无剧本</p>
            )}
          </section>
        )}

        {/* step2 角色 */}
        {activeStep === 1 && (
          <section className="rounded-xl border border-border bg-bg-secondary p-4">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold mb-3">
              {characters.length > 0 ? <CheckCircle2 size={15} className="text-emerald-500" /> : <Circle size={15} className="text-text-muted" />}
              角色（{characters.length}）
            </h2>
            {characters.length > 0 ? (
              <div className="grid grid-cols-3 gap-3">
                {characters.map((c: any) => (
                  <div key={c.id} className="flex flex-col items-center gap-1.5">
                    <img
                      src={c.avatarImages?.[0]?.imageUrl || c.avatarUrl}
                      alt={c.name}
                      className="w-full aspect-square object-cover rounded-lg bg-bg-tertiary"
                    />
                    <span className="text-xs text-text-primary truncate max-w-full">{c.name}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-text-muted">本集暂无角色</p>
            )}
          </section>
        )}

        {/* step3 场景 */}
        {activeStep === 2 && (
          <section className="rounded-xl border border-border bg-bg-secondary p-4">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold mb-3">
              {scenes.length > 0 ? <CheckCircle2 size={15} className="text-emerald-500" /> : <Circle size={15} className="text-text-muted" />}
              场景（{scenes.length}）
            </h2>
            {scenes.length > 0 ? (
              <div className="grid grid-cols-2 gap-3">
                {scenes.map((s: any) => (
                  <div key={s.id} className="flex flex-col gap-1.5">
                    {s.imageUrls?.[0] ? (
                      <img
                        src={s.imageUrls[0]}
                        alt={s.name}
                        className="w-full aspect-video object-cover rounded-lg bg-bg-tertiary"
                      />
                    ) : (
                      <div className="w-full aspect-video rounded-lg bg-bg-tertiary flex items-center justify-center text-[11px] text-text-muted">无图</div>
                    )}
                    <span className="text-xs text-text-primary truncate">{s.name}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-text-muted">本集暂无场景</p>
            )}
          </section>
        )}

        {/* step4 片段 */}
        {activeStep === 3 && (
          <section className="space-y-3">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              {visibleEpisodes.length > 0 ? <CheckCircle2 size={15} className="text-emerald-500" /> : <Circle size={15} className="text-text-muted" />}
              片段（{visibleEpisodes.length}）
            </h2>
            {visibleEpisodes.length > 0 ? (
              visibleEpisodes.map((ep, idx) => (
                <MobileEpisodeCard key={ep.id} episode={ep} episodes={episodes} index={idx} />
              ))
            ) : (
              <p className="text-xs text-text-muted">本集暂无片段</p>
            )}
          </section>
        )}
      </main>

      {/* 合并预览浮动按钮：至少 1 个片段就绪时显示（连续播放已就绪片段） */}
      <MobileMergePreviewFab />
    </div>
  );
};

/** 票据门包裹的只读页入口 */
export const MobileDramaPage: React.FC = () => (
  <MobileTicketGate>
    <MobileDramaView />
  </MobileTicketGate>
);

export default MobileDramaPage;
