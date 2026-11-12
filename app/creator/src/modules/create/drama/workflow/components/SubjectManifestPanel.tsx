import React, { useMemo, useState } from 'react';
import { Button, Tooltip } from 'antd';
import { Edit3, RefreshCw, User, MapPin, Package } from 'lucide-react';
import type { Character, Episode, Scene } from '@/shared/types/index';
import { message } from '@/shared/utils/message';
import { useWorkflowStore } from '../stores/workflowStore';
import { buildUniversalReferenceRequest } from '../stores/workflowStore.episode.utils';
import { getVideoPromptFormatter } from '../providers/video-prompt-factory';
import { filterCharacterPortraitsByEpisode } from '../utils/workflowUtils';
import { buildPrefixNumberMap, type SubjectEntry } from '../utils/subjectManifest';
import { SubjectPrefixEditModal } from './SubjectPrefixEditModal';
import { HoverImagePreview } from '@/shared/components/ui/HoverImagePreview';
import type { HoverPreviewState } from '@/shared/components/ui/HoverImagePreview';

/**
 * 局部错误边界
 *
 * 主体清单面板挂在页面主干上,一次渲染异常就会整页白屏(2026-11-11 实测:
 * 分组元数据 key 写错 → TypeError → 整个片段生成页打空)。
 * 这里把异常收敛到面板自身:面板位置显示提示,其余功能照常可用。
 */
class PanelErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error('[SubjectManifestPanel] 渲染异常（已隔离，不影响其它功能）:', error);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs text-amber-600">
          主体清单面板渲染出错（已隔离，不影响片段生成其它功能）。
          <br />
          {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

interface SubjectManifestPanelProps {
  episode: Episode;
  characters: Character[];
  scenes: Scene[];
}

/**
 * 主体分组元数据 —— **key 必须与 SubjectKind 完全一致**（char/scene/prop）。
 * 查不到时走 FALLBACK_KIND_META：面板绝不能因为一个未知 kind 抛错把整页打空
 * （2026-11-11 实测：key 写成 'character' 而主体 kind 是 'char' → 整页白屏）。
 */
const KIND_META: Record<string, { label: string; icon: React.ReactNode; cls: string }> = {
  char: { label: '角色', icon: <User size={12} />, cls: 'text-accent-primary border-accent-primary/40 bg-accent-primary/10' },
  scene: { label: '场景', icon: <MapPin size={12} />, cls: 'text-emerald-500 border-emerald-500/40 bg-emerald-500/10' },
  prop: { label: '道具', icon: <Package size={12} />, cls: 'text-amber-500 border-amber-500/40 bg-amber-500/10' },
};

/** 未知主体类型的兜底（不抛错，保证面板永远能渲染） */
const FALLBACK_KIND_META = {
  label: '主体',
  icon: <User size={12} />,
  cls: 'text-text-secondary border-border bg-bg-secondary',
};

/** 参考图用途的中文名（与前置提示词里的绑定语义对应） */
const ROLE_LABEL: Record<string, string> = {
  face: '面部',
  portrait: '形象照',
  costume: '装束',
  scene: '场景图',
  prop: '道具图',
  voice: '音色',
  attachment: '附件',
};

/**
 * 主体清单面板（全能参考 Tab 顶部）
 *
 * 列出本片段用到的角色 / 场景 / 道具及其参考图，右侧「编辑」按钮打开前置提示词编辑弹窗。
 *
 * 数据源与提交口径**完全一致**：复用 buildUniversalReferenceRequest（同一函数、同一参数），
 * 不另写一套编号/绑定逻辑 —— 面板显示的 [图N] 与实际提交的那张图天然对齐。
 */
export const SubjectManifestPanel: React.FC<SubjectManifestPanelProps> = ({
  episode,
  characters,
  scenes,
}) => {
  const updateEpisode = useWorkflowStore((s) => s.updateEpisode);
  const [editOpen, setEditOpen] = useState(false);
  const [focusLine, setFocusLine] = useState<number | undefined>(undefined);
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);

  // 与提交同口径的装配结果（主体清单 + 参考图绑定 + 前置提示词）
  const manifest = useMemo(() => {
    try {
      const state = useWorkflowStore.getState();
      const cnum = state.currentEpisodeNumber ?? 1;
      const episodeCharacters = filterCharacterPortraitsByEpisode(characters, cnum);
      const refData = buildUniversalReferenceRequest(
        episode,
        episodeCharacters,
        scenes,
        state.videoModels || [],
        getVideoPromptFormatter,
        undefined,
        characters,
        state.episodeMaxDuration || 15,
        state.props,
        '',
        cnum,
        [state.subStyleHint || undefined, state.artStylePromptHint || undefined],
        // 预览用途：抑制装配诊断日志
        true,
      );
      return {
        subjects: (refData.subjects || []) as SubjectEntry[],
        bindings: refData.refBindings || [],
        prefix: refData.subjectPrefix || '',
      };
    } catch (e) {
      console.warn('[SubjectManifestPanel] 主体清单装配失败（不影响其它功能）:', e);
      return { subjects: [] as SubjectEntry[], bindings: [], prefix: '' };
    }
  }, [episode, characters, scenes, episode.model]);

  /** 清单外临时角色(剧本分解没抽进角色清单 → 没有参考图) */
  const tempSubjects = useMemo(
    () => manifest.subjects.filter((s) => s.kind === 'char' && s.isTemp),
    [manifest.subjects],
  );

  const grouped = useMemo(() => {
    const chars = manifest.subjects.filter((s) => s.kind === 'char');
    const scns = manifest.subjects.filter((s) => s.kind === 'scene');
    const prps = manifest.subjects.filter((s) => s.kind === 'prop');
    return [
      { kind: 'char', list: chars },
      { kind: 'scene', list: scns },
      { kind: 'prop', list: prps },
    ].filter((g) => g.list.length > 0);
  }, [manifest.subjects]);

  // 前置提示词行号（点某一行的编辑按钮 → 弹窗定位到该行）
  const prefixLines = useMemo(() => (manifest.prefix || '').split('\n'), [manifest.prefix]);

  const openEditor = (subject?: SubjectEntry) => {
    let line: number | undefined;
    if (subject) {
      const idx = prefixLines.findIndex((l) => l.includes(subject.name));
      line = idx >= 0 ? idx : undefined;
    }
    setFocusLine(line);
    setEditOpen(true);
  };

  const handleSave = (template: string, notices: string[]) => {
    updateEpisode(episode.id, { subjectPrefix: template });
    setEditOpen(false);
    if (notices.length > 0) {
      message.info(`前置提示词已保存（自动处理 ${notices.length} 处）`);
      console.info('[SubjectManifestPanel] 前置提示词自动处理:', notices);
    } else {
      message.success('前置提示词已保存');
    }
  };

  const handleReset = () => {
    updateEpisode(episode.id, { subjectPrefix: undefined });
    message.success('已恢复为系统自动生成的前置提示词');
  };

  if (grouped.length === 0) {
    return (
      <PanelErrorBoundary>
        <div className="rounded-lg border border-border/60 bg-bg-tertiary/40 p-3 text-xs text-text-muted">
          本片段暂未解析到角色 / 场景 / 道具 —— 生成或编辑分镜后会自动出现在这里。
        </div>
      </PanelErrorBoundary>
    );
  }

  return (
    <PanelErrorBoundary>
    <div className="rounded-lg border border-border/60 bg-bg-tertiary/40 p-3 space-y-3">
      {/* 头部 */}
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-text-secondary">
          主体清单
          <span className="ml-2 text-[11px] font-normal text-text-muted">
            {manifest.subjects.length} 个主体 ·{' '}
            {manifest.bindings.filter((b) => b.kind === 'image').length} 张参考图
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Tooltip title="恢复为系统自动生成的前置提示词（丢弃你的编辑）">
            <Button size="small" type="text" icon={<RefreshCw size={12} />} onClick={handleReset}>
              恢复自动生成
            </Button>
          </Tooltip>
          <Button size="small" type="primary" icon={<Edit3 size={12} />} onClick={() => openEditor()}>
            编辑前置提示词
          </Button>
        </div>
      </div>

      {/* 清单外临时角色提示(没有参考图 → 画面形象无法锁定) */}
      {tempSubjects.length > 0 && (
        <div className="rounded border border-amber-500/40 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-600">
          <b>不在角色清单里的角色</b>：{tempSubjects.map((s) => s.name).join('、')}
          <br />
          这些角色没有头像/形象照参考，画面形象无法锁定 —— 建议回到「剧本分解」把它们补进角色清单。
        </div>
      )}

      {/* 主体分组 */}
      {grouped.map((group) => {
        const meta = KIND_META[group.kind] || FALLBACK_KIND_META;
        return (
          <div key={group.kind} className="space-y-1.5">
            <div className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${meta.cls}`}>
              {meta.icon}
              {meta.label}
            </div>
            {/* 一行多个:紧凑卡片网格(2026-11-12)
                列数由**面板容器宽度**决定:面板在分集卡片左栏 flex-1 里,右侧还占着 320-384px 的视频面板,
                且视频面板在 lg 断点从「下方」变「右侧」⇒ 容器宽**非单调**(1023px 视口 → 757px 容器,
                1024px 视口 → 422px 容器)⇒ 任何 viewport 断点都会错,必须用 auto-fill 自适应。 */}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(184px,1fr))] gap-1.5">
            {group.list.map((subject, subjectIdx) => {
              // 防御:主体数据异常时不让面板抛错(面板在页面主干上,抛错会整页白屏)
              const refs = subject.refs || [];
              // 只认图片绑定(音色等音频不占缩略图位)
              const imageRefs = refs.filter((r) => r.kind === 'image');
              // 一个角色最多挂 3 张(面部/形象照/装束兜底),全渲染会把格子挤扁、
              // 名称被压没 ⇒ 最多显示 3 张,其余用 +N 徽标
              const shownRefs = imageRefs.slice(0, 3);
              return (
              <div
                // key 用 key+下标:场景/道具 id 为空时 key 会退化成 "scene:"/"prop:" 而撞车
                // (只改 React 的 key,不改 subject.key 的值——弹窗的护栏按它反查主体)
                key={`${subject.key}-${subjectIdx}`}
                className="group/sub flex items-start gap-1.5 rounded bg-bg-secondary/60 px-1.5 py-1.5 min-w-0"
              >
                <div className="flex items-center gap-1 shrink-0">
                  {shownRefs.length === 0 ? (
                    <div className="w-7 h-7 rounded bg-bg-tertiary flex items-center justify-center text-[9px] text-text-muted">
                      无图
                    </div>
                  ) : (
                    <>
                    {shownRefs.map((r) => (
                        <Tooltip key={r.key} title={`${ROLE_LABEL[r.role] || r.role}参考图`}>
                          <div
                            className="relative w-7 h-7 rounded overflow-hidden border border-border/60 cursor-zoom-in"
                            onMouseEnter={(e) =>
                              setHoverPreview({
                                src: r.displayUrl,
                                name: `${subject.name} · ${ROLE_LABEL[r.role] || r.role}`,
                                type:
                                  subject.kind === 'scene'
                                    ? 'scene'
                                    : subject.kind === 'prop'
                                      ? 'portrait'
                                      : 'role',
                                x: e.clientX,
                                y: e.clientY,
                              })
                            }
                            onMouseMove={(e) =>
                              setHoverPreview((prev) =>
                                prev ? { ...prev, x: e.clientX, y: e.clientY } : prev,
                              )
                            }
                            onMouseLeave={() => setHoverPreview(null)}
                          >
                            <img
                              src={r.displayUrl}
                              alt={`${subject.name} ${ROLE_LABEL[r.role] || ''}`}
                              className="w-full h-full object-cover"
                              onError={(e) => {
                                (e.target as HTMLImageElement).style.display = 'none';
                              }}
                            />
                          </div>
                        </Tooltip>
                    ))}
                    {imageRefs.length > shownRefs.length && (
                      <div
                        className="w-7 h-7 rounded bg-bg-tertiary flex items-center justify-center text-[9px] text-text-muted"
                        // 「参考图」Tab 是禁用的 ⇒ 这里是唯一能看到主体参考图的地方,
                        // 藏起来的图至少要告诉用户「还有哪几张」
                        title={`还有 ${imageRefs.length - shownRefs.length} 张参考图：${imageRefs
                          .slice(shownRefs.length)
                          .map((r) => ROLE_LABEL[r.role] || r.role)
                          .join('、')}`}
                      >
                        +{imageRefs.length - shownRefs.length}
                      </div>
                    )}
                    </>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  {/* 名称独占一行(名字可能带"-青年"这类后缀),过长省略号截断。
                      leading-4 必须显式写:text-[10px] 这类任意字号不带 line-height,
                      退回 normal 会让 grid 行高参差。 */}
                  <div
                    className="text-xs text-text-secondary truncate leading-4"
                    title={subject.name}
                  >
                    {subject.name}
                  </div>
                  {/* 第二行:性别/年龄 + 编辑按钮(放流内、不绝对定位——绝对定位会盖住名称尾部)。
                      按钮恒在 ⇒ 这一行高度恒定 ⇒ 所有卡片等高(场景/道具没有性别年龄也不塌行)。 */}
                  <div className="flex items-center gap-1 mt-0.5">
                    <span className="text-[10px] text-text-muted truncate min-w-0 leading-4">
                      {subject.gender ? `（${subject.gender}）` : ''}
                      {subject.age ? ` ${subject.age}` : ''}
                    </span>
                    {subject.isTemp && (
                      <span className="text-[10px] text-amber-500 shrink-0 leading-4">
                        临时
                      </span>
                    )}
                    <Tooltip title="编辑前置提示词">
                      <Button
                        size="small"
                        type="text"
                        icon={<Edit3 size={12} />}
                        // max-md:opacity-100 —— 触屏没有 hover,按钮默认全隐就永远点不到
                        className="opacity-0 group-hover/sub:opacity-100 focus-visible:opacity-100 max-md:opacity-100 transition-opacity shrink-0"
                        onClick={() => openEditor(subject)}
                      />
                    </Tooltip>
                  </div>
                </div>
              </div>
              );
            })}
            </div>
          </div>
        );
      })}

      {/* 前置提示词预览（提交时实际发送的那一段） */}
      {manifest.prefix && (
        <details className="text-[11px]">
          <summary className="cursor-pointer text-text-muted select-none">
            前置提示词预览（提交时实际发送）
          </summary>
          <pre className="mt-1.5 whitespace-pre-wrap break-words rounded bg-bg-secondary p-2 font-mono text-[11px] text-text-secondary max-h-48 overflow-y-auto">
            {manifest.prefix}
          </pre>
        </details>
      )}

      {hoverPreview && (
        <HoverImagePreview preview={hoverPreview} placement="top" size="lg" />
      )}

      <SubjectPrefixEditModal
        open={editOpen}
        text={manifest.prefix}
        numMap={buildPrefixNumberMap(manifest.bindings)}
        subjects={manifest.subjects}
        bindings={manifest.bindings}
        focusLine={focusLine}
        onCancel={() => setEditOpen(false)}
        onSave={handleSave}
      />
    </div>
    </PanelErrorBoundary>
  );
};

export default SubjectManifestPanel;
