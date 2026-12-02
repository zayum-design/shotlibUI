import { useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Select, Tooltip } from 'antd';
import { Wand2 } from 'lucide-react';
import { useWorkflowStore } from '../stores/workflowStore';
import {
  rewritePromptApi,
  type PromptRewriteContext,
  type PromptRewriteKind,
} from '../api/scriptApi';
import { message } from '@/shared/utils/message';
import { diffPromptTokens, type DiffToken } from '../utils/promptDiff';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import type { Character, Scene, Prop, Era, Episode, Shot } from '@/shared/types';

const { TextArea } = Input;

interface PromptAiRewriteButtonProps {
  /** 字段中文名（弹窗标题/按钮提示用，如「头像提示词」） */
  label: string;
  /** 字段类型（决定后端注入的字段契约） */
  kind: PromptRewriteKind;
  /** 当前提示词值 */
  value: string;
  /** 所属资产（角色/场景/道具/故事背景），用于组装分解同源上下文与标题展示 */
  asset?: Character | Scene | Prop | Era | null;
  /** 自定义上下文构建器（Step4 片段/分镜改写用，覆盖默认的分解上下文） */
  buildContext?: () => PromptRewriteContext;
  /** 应用改写结果（写回 store，与手改输入框同一路径，自动防抖落盘） */
  onApply: (next: string) => void;
  disabled?: boolean;
}


/** 时代字段白名单（剥掉 id/model 等非语义字段，避免把无意义内容塞进上下文） */
function eraToContext(era: Era | null, excludeGlobalPrompt = false): Record<string, unknown> | undefined {
  if (!era) return undefined;
  const data: Record<string, unknown> = {
    name: era.name,
    description: era.description,
    year: era.year,
    location: era.location,
    socialBackground: era.socialBackground,
    culturalFeatures: era.culturalFeatures,
    visualStyle: era.visualStyle,
  };
  if (!excludeGlobalPrompt) data.globalPrompt = era.globalPrompt;
  return data;
}

/**
 * 组装分解同源上下文（提交时调用，读取 store 最新值）：
 * 剧本正文 + 故事背景 + 角色关系网（仅与当前角色相关的边）+ 资产设定 + 同资产其他提示词
 */
export function buildPromptRewriteContext(
  kind: PromptRewriteKind,
  asset: Character | Scene | Prop | Era | null | undefined,
): PromptRewriteContext {
  const state = useWorkflowStore.getState();
  const ctx: PromptRewriteContext = {
    script: state.script?.trim() || undefined,
    era: eraToContext(state.era, kind === 'global'),
  };

  if (kind === 'avatar' || kind === 'fullbody' || kind === 'voice' || kind === 'portrait') {
    const c = asset as Character | null | undefined;
    if (!c) return ctx;
    ctx.assetName = c.name;
    ctx.assetGender = c.gender || undefined;
    ctx.assetAge = c.age !== undefined && c.age !== null && `${c.age}` !== '' ? `${c.age}` : undefined;
    ctx.assetDescription = c.description || undefined;
    // 同一资产的其他提示词互相参照（保证同一角色头像/全身/音色不互相矛盾）
    const siblingPrompts: Record<string, string> = {};
    if (kind !== 'avatar' && c.avatarPrompt) siblingPrompts.avatarPrompt = c.avatarPrompt;
    if (kind !== 'fullbody' && c.imagePrompt) siblingPrompts.imagePrompt = c.imagePrompt;
    if (kind !== 'voice' && kind !== 'portrait' && c.voicePrompt) siblingPrompts.voicePrompt = c.voicePrompt;
    if (Object.keys(siblingPrompts).length) ctx.siblingPrompts = siblingPrompts;
    // 只保留与该角色相关的关系边
    const rels = state.relationshipNetwork?.relationships || [];
    const related = rels
      .filter((r) => r.fromCharacterId === c.id || r.toCharacterId === c.id)
      .map((r) => ({
        fromCharacterName: r.fromCharacterName,
        toCharacterName: r.toCharacterName,
        relationship: r.relationship,
        description: r.description,
        intensity: r.intensity,
      }));
    if (related.length) ctx.relationships = related;
    return ctx;
  }

  if (kind === 'scene') {
    const s = asset as Scene | null | undefined;
    if (!s) return ctx;
    ctx.assetName = s.name;
    ctx.assetDescription = s.description || undefined;
    const metaLines = [
      s.location ? `地点：${s.location}` : '',
      s.timeOfDay ? `时间段：${s.timeOfDay}` : '',
      s.season ? `季节：${s.season}` : '',
      s.weather ? `天气：${s.weather}` : '',
    ].filter(Boolean);
    ctx.assetMeta = metaLines.join('\n') || undefined;
    return ctx;
  }

  if (kind === 'prop') {
    const p = asset as Prop | null | undefined;
    if (!p) return ctx;
    ctx.assetName = p.name;
    ctx.assetDescription = p.description || undefined;
    return ctx;
  }

  // global：era 已在 ctx 中（不含 globalPrompt 自身）
  if (asset) {
    const e = asset as Era;
    ctx.assetName = e.name;
    ctx.assetMeta = [
      e.year ? `年份：${e.year}` : '',
      e.location ? `地理背景：${e.location}` : '',
      e.socialBackground ? `社会背景：${e.socialBackground}` : '',
      e.culturalFeatures ? `文化特征：${e.culturalFeatures}` : '',
      e.visualStyle ? `视觉风格：${e.visualStyle}` : '',
    ]
      .filter(Boolean)
      .join('\n') || undefined;
  }
  return ctx;
}

/**
 * 组装 Step4 片段/分镜提示词改写上下文（提交时调用，读取 store 最新值）：
 * 剧本正文 + 故事背景 + 片段设定（标题/简介/分镜元数据）+ 同片段其他提示词
 * （首帧改写参照尾帧，尾帧参照首帧；分镜改写参照相邻分镜，保证前后承接）
 */
export function buildEpisodeRewriteContext(
  kind: 'firstFrame' | 'lastFrame' | 'firstLastFrameVideo' | 'shot',
  episode: Episode,
  shot?: Shot | null,
  shotIndex?: number,
): PromptRewriteContext {
  const state = useWorkflowStore.getState();
  const ctx: PromptRewriteContext = {
    script: state.script?.trim() || undefined,
    era: eraToContext(state.era, false),
    assetName: `片段「${episode.title || '未命名'}」`,
    assetDescription: episode.description || undefined,
  };
  if (kind === 'shot' && shot) {
    ctx.assetName = `${ctx.assetName} · 分镜${(shotIndex ?? 0) + 1}`;
    ctx.assetMeta = [
      `时长：${shot.duration}秒（由系统元数据管理，禁止在提示词正文中改动秒数）`,
      shot.shotType ? `景别：${shot.shotType}` : '',
      shot.cameraMovements?.length ? `运镜：${shot.cameraMovements.join('、')}` : '',
      shot.cameraAngle ? `机位：${shot.cameraAngle}` : '',
      shot.dialogue ? `台词原文（{对白} 红线保护区，一个字不许改）：${shot.dialogue}` : '',
    ]
      .filter(Boolean)
      .join('\n') || undefined;
    // 相邻分镜提示词（截断，保证前后承接不断裂）
    const siblingPrompts: Record<string, string> = {};
    const shots = episode.shots || [];
    const idx = shots.findIndex((s) => s.id === shot.id);
    const prev = idx > 0 ? shots[idx - 1] : undefined;
    const next = idx >= 0 && idx < shots.length - 1 ? shots[idx + 1] : undefined;
    if (prev?.prompt) siblingPrompts['上一分镜提示词'] = prev.prompt.slice(0, 600);
    if (next?.prompt) siblingPrompts['下一分镜提示词'] = next.prompt.slice(0, 600);
    if (Object.keys(siblingPrompts).length) ctx.siblingPrompts = siblingPrompts;
    return ctx;
  }
  // 首帧/尾帧/首尾帧视频：同片段其余提示词互相参照
  const siblingPrompts: Record<string, string> = {};
  if (kind !== 'firstFrame' && episode.firstFramePrompt) siblingPrompts.firstFrame = episode.firstFramePrompt.slice(0, 800);
  if (kind !== 'lastFrame' && episode.lastFramePrompt) siblingPrompts.lastFrame = episode.lastFramePrompt.slice(0, 800);
  if (kind !== 'firstLastFrameVideo' && episode.firstLastFrameVideoPrompt) {
    siblingPrompts.firstLastFrameVideo = episode.firstLastFrameVideoPrompt.slice(0, 800);
  }
  if (Object.keys(siblingPrompts).length) ctx.siblingPrompts = siblingPrompts;
  return ctx;
}

/**
 * 「AI改写」按钮 + 弹窗（Step3 剧本分解卡片与 Step4 片段卡片的各提示词共用）：
 * 弹窗顶部展示当前提示词 → 填改写要求 + 选文本模型 → 提交后展示
 * 「原提示词 | 改写后」双栏对比（差异高亮）→ 应用后写回下方输入框。
 * 同一资产在 第1集/第2集+ 剧本分解与项目资产面板共用卡片，按钮随之出现。
 */
export const PromptAiRewriteButton: React.FC<PromptAiRewriteButtonProps> = ({
  label,
  kind,
  value,
  asset = null,
  buildContext,
  onApply,
  disabled,
}) => {
  const textModels = useWorkflowStore((s) => s.textModels);
  const storeTextModel = useWorkflowStore((s) => s.textModel);

  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<'form' | 'result'>('form');
  const [requirement, setRequirement] = useState('');
  const [model, setModel] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState('');
  // 请求序号：弹窗被关闭/重开后，迟到的旧请求结果直接丢弃（防止结果写进新一轮表单）
  const requestSeqRef = useRef(0);

  const assetName = (asset as Character | Scene | Prop | Era | null)?.name || '';
  const dialogTitle = `AI改写${assetName ? `「${assetName}」` : ''}${label}`;
  const selectedModelConfig = (textModels || []).find((m) => m.id === model);

  const handleOpen = () => {
    // 每次打开回到表单态，文本模型默认跟随 store 当前选择；
    // 同时使仍在途的旧请求失效（迟到的结果不写进本轮表单）
    requestSeqRef.current += 1;
    setPhase('form');
    setRequirement('');
    setResult('');
    setLoading(false);
    setModel(storeTextModel || '');
    setOpen(true);
  };

  const handleClose = () => {
    // 允许请求中途关闭：序号守卫保证迟到的结果不会被应用
    setOpen(false);
  };

  // 铁律口径：按钮 disabled 与提交兜底同口径（改写要求为空/无模型/请求中）
  const canSubmit = !!requirement.trim() && !!model && !loading;

  const handleSubmit = async () => {
    const req = requirement.trim();
    if (!req) {
      message.warning('请输入改写要求');
      return;
    }
    if (!model) {
      message.warning('请选择文本模型');
      return;
    }
    if (loading) return;
    setLoading(true);
    const seq = ++requestSeqRef.current;
    try {
      const state = useWorkflowStore.getState();
      const res = await rewritePromptApi({
        kind,
        prompt: value || '',
        requirement: req,
        model,
        agentType: state.agentType || undefined,
        subStyle: state.subStyle || undefined,
        artStyle: state.artStyle || undefined,
        context: buildContext ? buildContext() : buildPromptRewriteContext(kind, asset),
        // 创作模式（2026-11-29 三模式隔离）：分镜/首尾帧类字段的改写契约随模式分化——
        // 只在 story/mood 时带该字段（后端缺省即 drama，旧后端也不会因多出字段 400）
        creationMode:
          state.creationMode === 'story' || state.creationMode === 'mood'
            ? state.creationMode
            : undefined,
      });
      // 弹窗已被关闭/重开（序号失效）→ 丢弃本次结果
      if (seq !== requestSeqRef.current) return;
      if (res.success && res.data?.prompt) {
        setResult(res.data.prompt);
        setPhase('result');
        message.success('改写完成');
      } else {
        message.error(res.message || 'AI改写失败');
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      message.error(err instanceof Error ? err.message : 'AI改写失败');
    } finally {
      setLoading(false);
    }
  };

  const handleApply = () => {
    const next = result.trim();
    if (!next) {
      message.warning('改写结果为空，无法应用');
      return;
    }
    onApply(next);
    setOpen(false);
    message.success('已应用改写结果');
  };

  // 差异对比：提交时刻的原值快照 vs 改写结果（表单态不计算）
  const diff = useMemo(
    () => (phase === 'result' ? diffPromptTokens(value || '', result || '') : null),
    [phase, value, result],
  );

  const renderColumn = (tokens: DiffToken[], changedType: 'del' | 'add') => (
    <div className="bg-bg-tertiary rounded p-2 text-xs leading-relaxed whitespace-pre-wrap break-all max-h-44 overflow-y-auto min-h-[4rem]">
      {tokens.length === 0 ? (
        <span className="text-text-muted">（空）</span>
      ) : (
        tokens.map((tk, i) =>
          tk.type === changedType ? (
            <span
              key={i}
              className={
                changedType === 'del'
                  ? 'bg-red-500/15 text-red-500 rounded-sm'
                  : 'bg-green-500/15 text-green-600 rounded-sm'
              }
            >
              {tk.t}
            </span>
          ) : (
            <span key={i}>{tk.t}</span>
          ),
        )
      )}
    </div>
  );

  return (
    <>
      <Tooltip title={`AI 改写${label}`}>
        <Button
          type="text"
          size="small"
          disabled={disabled}
          onClick={handleOpen}
          icon={<Wand2 size={12} />}
          className="!px-1.5 h-6 text-xs text-text-muted hover:text-accent-primary"
        >
          AI改写
        </Button>
      </Tooltip>

      <Modal
        title={dialogTitle}
        open={open}
        onCancel={handleClose}
        width={760}
        maskClosable={!loading}
        closable={!loading}
        destroyOnHidden
        footer={
          phase === 'form' ? (
            <div className="flex justify-end gap-2">
              <Button onClick={handleClose} disabled={loading}>
                取消
              </Button>
              <Button
                type="primary"
                loading={loading}
                disabled={!canSubmit}
                onClick={handleSubmit}
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                开始改写
              </Button>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <Button onClick={() => setPhase('form')} disabled={loading}>
                重新改写
              </Button>
              <Button
                type="primary"
                disabled={!result.trim()}
                onClick={handleApply}
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                应用
              </Button>
            </div>
          )
        }
      >
        <div className="space-y-4 py-2">
          {phase === 'form' ? (
            <>
              {/* 顶部：当前提示词（只读） */}
              <div>
                <div className="text-xs text-text-muted mb-1">当前{label}</div>
                <div className="bg-bg-tertiary rounded p-2 text-xs leading-relaxed text-text-secondary whitespace-pre-wrap break-all max-h-32 overflow-y-auto min-h-[2.5rem]">
                  {value?.trim() || <span className="text-text-muted">（空——将按改写要求直接撰写）</span>}
                </div>
              </div>

              {/* 中部：改写要求 */}
              <div>
                <div className="text-xs text-text-muted mb-1">改写要求（必填）</div>
                <TextArea
                  value={requirement}
                  onChange={(e) => setRequirement(e.target.value)}
                  autoSize={{ minRows: 3, maxRows: 6 }}
                  placeholder="例如：更突出成熟干练的气质；去掉表情描述，只保留稳定面部特征..."
                  maxLength={500}
                  showCount
                />
              </div>

              {/* 文本模型选择 */}
              <div>
                <div className="text-xs text-text-muted mb-1">文本模型</div>
                <div className="flex items-center gap-2">
                  <Select
                    value={model || undefined}
                    onChange={setModel}
                    placeholder="选择文本模型"
                    options={(textModels || []).map((m) => ({
                      value: m.id,
                      label: (
                        <Tooltip title={m.description}>
                          <span>{m.name}</span>
                        </Tooltip>
                      ),
                      disabled: m.disabled,
                    }))}
                    className="flex-1 min-w-0"
                    popupMatchSelectWidth={false}
                  />
                  <ModelPriceTag model={selectedModelConfig} />
                </div>
                {selectedModelConfig?.reasoning && (
                  <p className="text-xs text-amber-500 mt-1">深度思考模型耗时较长，请耐心等待</p>
                )}
              </div>

              <p className="text-xs text-text-muted bg-bg-tertiary rounded p-2">
                改写时将自动参考剧本正文、故事背景、角色关系、该资产设定及其余提示词、step1 画风契约，保证改写结果与分解口径一致。
              </p>
            </>
          ) : (
            <>
              {/* 结果态：原提示词 | 改写后 双栏对比（差异高亮） */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-xs text-red-500 mb-1">原提示词</div>
                  {renderColumn(diff?.oldCol || [], 'del')}
                </div>
                <div>
                  <div className="text-xs text-green-600 mb-1">改写后（差异高亮）</div>
                  {renderColumn(diff?.newCol || [], 'add')}
                </div>
              </div>
              <p className="text-xs text-text-muted">
                点击「应用」后提示词将更新到下方输入框，可继续手动微调后用「重新生成」出图；「重新改写」可调整要求再跑一次。
              </p>
            </>
          )}
        </div>
      </Modal>
    </>
  );
};
