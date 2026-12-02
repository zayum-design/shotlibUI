import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Modal, Tooltip } from 'antd';
import { Edit3, RefreshCw, User, MapPin, Package, Images, Volume2, Square } from 'lucide-react';
import { getMemberTokenFromCookie } from '@/shared/config/api';
import type { Character, Episode, PortraitOverrideSpec, Scene } from '@/shared/types/index';
import { message } from '@/shared/utils/message';
import { useWorkflowStore } from '../stores/workflowStore';
import { buildUniversalReferenceRequest } from '../stores/workflowStore.episode.utils';
import { getVideoPromptFormatter } from '../providers/video-prompt-factory';
import { filterCharacterPortraitsByEpisode } from '../utils/workflowUtils';
import {
  buildPrefixNumberMap,
  type RefBinding,
  type RefRole,
  type SubjectEntry,
} from '../utils/subjectManifest';
import { listSelectablePortraits } from '../utils/portraitOverride';
import { SubjectPrefixEditModal } from './SubjectPrefixEditModal';
import {
  SubjectPortraitPickerModal,
  type SubjectPortraitItem,
} from './SubjectPortraitPickerModal';
import { HoverImagePreview } from '@/shared/components/ui/HoverImagePreview';
import type { HoverPreviewState } from '@/shared/components/ui/HoverImagePreview';

/**
 * 换形象照后提示重跑 H3 IR 优化（2026-11-13）
 *
 * H3 的 IR 产物里 `subject_definitions` 会**描述参考图里的人物服装**，
 * 而后端 2026-11-10 起缓存复用只判「提示词快照逐字一致」（参考图签名已不参与判定），
 * 换形象照又不改变 `[图N]` 编号 ⇒ 快照逐字不变 ⇒ 不主动重跑就会被静默复用旧 IR 文本
 * （描述的还是旧装束，与新参考图矛盾）。
 *
 * 重跑要花钱（约 ¥5-7/次）⇒ 这里**问一次**，不擅自替用户消费额度。
 *
 * @param doneText 已经做了什么（提示条文案）
 * @param detail  弹窗里说明「改成了什么」的那一行
 */
function promptIrRefreshIfNeeded(episodeId: string, doneText: string, detail: string) {
  message.success(doneText);
  const state = useWorkflowStore.getState();
  const ep = state.episodes.find((e) => e.id === episodeId);
  const model = state.videoModels.find((m) => m.id === ep?.model);
  // 非 H3 模型没有 IR 缓存，不需要重跑
  if (model?.supports?.context_ir !== true) return;
  Modal.confirm({
    title: '形象照已换，要重跑 H3 IR 优化吗？',
    content: (
      <div className="text-xs text-text-secondary space-y-1">
        <div>{detail}</div>
        <div>
          H3 的 IR 优化产物是<b>看着参考图</b>写的（会描述人物服装），
          换图后旧产物里的装束描述会与新图矛盾。
        </div>
        <div>重跑约消耗 ¥5-7/次；不重跑则本次生成会沿用旧 IR 文本。</div>
      </div>
    ),
    okText: '重跑 IR 优化',
    cancelText: '先不重跑',
    onOk: async () => {
      try {
        // 「首帧进 IR」开关（片段级）：必须与视频提交同口径，
        // 否则本次重跑用的是基础态入参 → 与随后的提交入参失配 → 提交时再跑一遍 IR（重复计费）
        const taskId = await useWorkflowStore.getState().retryIrTask(episodeId, {
          includeFirstFrameInIr: ep?.irIncludeFirstFrame === true,
        });
        message.success(
          taskId
            ? '已提交 IR 重新优化（进度见任务面板）'
            : 'IR 重新优化未受理，可在「IR 优化详情」里手动重试',
        );
      } catch (e) {
        console.warn('[SubjectManifestPanel] IR 重跑失败:', e);
        message.warning('IR 重新优化发起失败，可在「IR 优化详情」里手动重试');
      }
    },
  });
}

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

/* ==================== 展示层：主图选取与缩略图组件 ==================== */

/**
 * 角色主图优先级
 *
 * 一个角色最多挂 3 张参考图（面部 / 形象照 / 装束兜底），主图 = 放大展示的那张。
 * 取**形象照优先** —— 它是出镜时的全身+装束，最接近观众看到的画面；
 * 没有形象照时退回面部（锁脸用），再没有才用装束兜底。
 */
const CHAR_MAIN_ROLE_ORDER: RefRole[] = ['portrait', 'face', 'costume'];

/**
 * 取主体的主图下标（-1 = 无图）
 *
 * - 角色：按 CHAR_MAIN_ROLE_ORDER 优先级挑（见上）
 * - 场景/道具：取第一张图（采集端一个场景/道具只登记一条图绑定）
 *
 * ⚠️ 主图只是**展示层**的选择：refs 数组本身没动 ⇒ [图N] 编号、提交顺序完全不变。
 *
 * ⚠️ 用**下标**而不是 key 做身份：同一主体可能登记多条**同 key 不同编号**的绑定
 * （例如分镜里两处 @<portrait> 指向不同形象照）⇒ 按 key 过滤会把那条重复项一起滤掉，
 * 导致参考图凭空少一张。下标定位不会。
 */
function pickMainRefIndex(subject: SubjectEntry): number {
  const imageRefs = (subject.refs || []).filter((r) => r.kind === 'image');
  if (imageRefs.length === 0) return -1;
  if (subject.kind !== 'char') return 0;
  for (const role of CHAR_MAIN_ROLE_ORDER) {
    const idx = imageRefs.findIndex((r) => r.role === role);
    if (idx >= 0) return idx;
  }
  return 0;
}

/**
 * 形象照（角色装束参照）可点更换；别的用途（面部/装束兜底/场景/道具）不提供改入口。
 */
function isPortraitRef(binding: RefBinding, subject: SubjectEntry): boolean {
  return binding.role === 'portrait' && subject.kind === 'char' && !subject.isTemp;
}

/**
 * 参考图缩略图（**模块级**组件）
 *
 * 定义在 render 体内会每次渲染重建组件类型 ⇒ React 卸载重挂、hover 预览坐标被重置，
 * 所以提到模块级统一复用。
 *
 * 尺寸由外部 class 决定（外框只是定位/hover 容器，**边框画在图片上** ⇒ 边框贴着画面，不会围出一圈空框）：
 * - 大图（主图）：外框 `h-16 w-auto`（或 `h-20 w-full`）+ 图片 `h-full w-auto object-contain`
 *   ⇒ **高度固定、宽度按原图比例自适应**（不裁切、不压扁）
 * - 小徽标：固定方框 + `object-cover`
 */
const RefThumb: React.FC<{
  binding: RefBinding;
  subject: SubjectEntry;
  /** 外框尺寸类 */
  frameClass: string;
  /** 图片尺寸类 */
  imgClass: string;
  /** 可点（形象照可更换） */
  clickable?: boolean;
  onOpen?: () => void;
  onPreviewEnter: (
    e: React.MouseEvent<HTMLDivElement>,
    binding: RefBinding,
    subject: SubjectEntry,
  ) => void;
  onPreviewMove: (e: React.MouseEvent<HTMLDivElement>) => void;
  onPreviewLeave: () => void;
}> = ({
  binding,
  subject,
  frameClass,
  imgClass,
  clickable,
  onOpen,
  onPreviewEnter,
  onPreviewMove,
  onPreviewLeave,
}) => (
  <Tooltip
    title={`${ROLE_LABEL[binding.role] || binding.role}参考图${binding.sheet ? '（设定图：左侧头像/表情 + 右侧三视图，本角色不再单独提交头像）' : ''}${clickable ? '（点击可更换）' : ''}`}
  >
    <div
      className={`relative flex items-center justify-center overflow-hidden cursor-zoom-in ${frameClass}`}
      onClick={clickable ? onOpen : undefined}
      onMouseEnter={(e) => onPreviewEnter(e, binding, subject)}
      onMouseMove={onPreviewMove}
      onMouseLeave={onPreviewLeave}
    >
      <img
        src={binding.displayUrl}
        alt={`${subject.name} ${ROLE_LABEL[binding.role] || ''}`}
        // 边框画在**图片**上（不是外框）⇒ 边框贴着画面。
        // 不用 ring：ring 画在图片边框之外，会被外框的 overflow-hidden 裁掉。
        className={`${imgClass} rounded border ${
          clickable
            ? 'border-accent-primary cursor-pointer'
            : 'border-border/60'
        }`}
        onError={(e) => {
          (e.target as HTMLImageElement).style.display = 'none';
        }}
      />
    </div>
  </Tooltip>
);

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
  const currentEpisodeNumber = useWorkflowStore((s) => s.currentEpisodeNumber);
  const [editOpen, setEditOpen] = useState(false);
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);
  // 形象照选择弹窗（2026-11-13）：记录正在改哪个角色的形象照
  const [portraitTarget, setPortraitTarget] = useState<{ charId: string; charName: string } | null>(null);

  /* ==================== 音色试播（2026-11-27） ====================
   * 主体清单里的音色徽标可点击试听：确认提交的参考音频就是角色上传/选定的声音。
   * 与提交链路同源 —— 播的正是装配层登记的 binding.displayUrl（即实际提交给厂商的那个 URL）。
   * 同一时刻只播一个；TTS 预览端点带登录态取 blob 再播（401 时浏览器会以「不支持的源」报错），
   * 自定义音色（OSS 公网 URL）直接播；ended/error/停止/卸载统一释放 blob。 */
  const [playingVoiceKey, setPlayingVoiceKey] = useState<string | null>(null);
  const voiceAudioRef = useRef<{ audio: HTMLAudioElement; objectUrl?: string } | null>(null);

  /** 停止试播并释放资源 */
  const stopPlayingVoice = () => {
    const cur = voiceAudioRef.current;
    if (cur) {
      try { cur.audio.pause(); } catch { /* ignore */ }
      if (cur.objectUrl) URL.revokeObjectURL(cur.objectUrl);
      voiceAudioRef.current = null;
    }
    setPlayingVoiceKey(null);
  };

  /** 播放一个音频源（blob: 源在结束时自动释放） */
  const playVoiceSource = (src: string, key: string) => {
    const audio = new Audio(src);
    const isObjectUrl = src.startsWith('blob:');
    const cleanup = () => {
      if (isObjectUrl) URL.revokeObjectURL(src);
      // 只在自己仍是当前播放者时才清状态:切换音频后旧音频迟到的 ended/error 不得误清新状态
      if (voiceAudioRef.current?.audio !== audio) return;
      voiceAudioRef.current = null;
      setPlayingVoiceKey(null);
    };
    audio.addEventListener('ended', cleanup);
    audio.addEventListener('error', cleanup);
    voiceAudioRef.current = { audio, objectUrl: isObjectUrl ? src : undefined };
    setPlayingVoiceKey(key);
    audio.play().catch(() => cleanup());
  };

  /** 点击音色徽标：播放 / 再点停止 */
  const handlePlayVoice = (binding: RefBinding) => {
    const key = `${binding.key}:${binding.num}`;
    if (playingVoiceKey === key) { stopPlayingVoice(); return; }
    stopPlayingVoice();
    const url = binding.displayUrl || binding.submitUrl;
    if (!url) return;
    if (url.includes('/api/creator/tts/preview/')) {
      // TTS 预览端点（音色库点选的平台音色）：带登录态取流
      const token = getMemberTokenFromCookie();
      fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
        .then(async (res) => {
          if (!res.ok) {
            console.error('[SubjectManifestPanel] 音色取流失败:', res.status);
            return;
          }
          playVoiceSource(URL.createObjectURL(await res.blob()), key);
        })
        .catch((err) => console.error('[SubjectManifestPanel] 音色取流异常:', err));
    } else {
      // 自定义音色（角色上传/资产库拖入的 OSS 公网 URL）：直接播
      playVoiceSource(url, key);
    }
  };

  // 卸载兜底：停掉在播音频并释放 blob
  useEffect(() => () => stopPlayingVoice(), []);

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
        undefined,
        // 「首帧进 IR」打开时首帧图占参考图1位 → 主体清单里的图号必须与提交/IR 输入同口径，
        // 否则面板显示的 [图N] 与实际提交错位（用户照面板改提示词会绑错图）
        episode.irIncludeFirstFrame === true ? { includeFirstFrameInIr: true } : undefined,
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

  /** 已随片段提交的音色参考绑定数(角色上传/选定的声音;模型支持音频参考时装配层才收集) */
  const audioBindingCount = useMemo(
    () => manifest.bindings.filter((b) => b.kind === 'audio').length,
    [manifest.bindings],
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

  /**
   * 打开前置提示词编辑弹窗
   *
   * 2026-11-20：条目上的「编辑」图标已移除 ⇒ 不再需要「定位到该主体所在行」的
   * focusLine 能力（prefixLines / focusLine 一并删除），只保留头部这一个入口。
   */
  const openEditor = () => {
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

  /* ================= 形象照修改（2026-11-13） ================= */

  /**
   * 某角色当前生效的形象照（名字 + 所属分集）。
   * ① 用户手动指定的覆盖（episode.portraitOverrides）优先；
   * ② 否则按主体清单里 role='portrait' 的绑定反查（绑定表存的是图片 URL，名字在角色身上）。
   */
  const currentPortraitOf = (charId: string): PortraitOverrideSpec | undefined => {
    const override = episode.portraitOverrides?.[charId];
    if (override) return override;
    const subject = manifest.subjects.find((s) => s.kind === 'char' && s.id === charId);
    const binding = (subject?.refs || []).find((r) => r.role === 'portrait');
    if (!binding?.displayUrl) return undefined;
    const char = characters.find((c) => c.id === charId);
    const cnum = currentEpisodeNumber ?? 1;
    // 同一张图可能被「复用历史形象照」复制出**同名同 URL** 的多个槽
    // ⇒ 反查要优先本集那张（提交端也是按本集优先解析的），否则会标错「当前使用」
    const hits = (char?.fullBodyImages || []).filter((p) => p?.imageUrl === binding.displayUrl);
    const pick =
      hits.find((p) => p?.episodeNumber === undefined || p?.episodeNumber === cnum) || hits[0];
    return pick?.name ? { name: pick.name, episodeNumber: pick.episodeNumber } : undefined;
  };

  /**
   * 某角色可用的形象照候选项。
   * 过滤规则集中在 utils/portraitOverride.ts（与提交端同一份口径）：
   * 剔除非形象照条目 / 未来分集 / **没有可用图**的槽位（选了也提交不了 → 静默失效）。
   */
  const portraitItemsOf = (charId: string): SubjectPortraitItem[] => {
    const char = characters.find((c) => c.id === charId);
    return listSelectablePortraits(char, currentEpisodeNumber ?? 1).map((it) => ({
      key: `${charId}-${it.index}`,
      name: it.name,
      imageUrl: it.imageUrl,
      assetId: it.assetId,
      episodeNumber: it.episodeNumber,
    }));
  };

  const openPortraitPicker = (subject: SubjectEntry) => {
    if (subject.kind !== 'char' || subject.isTemp) return;
    setPortraitTarget({ charId: subject.id, charName: subject.name });
  };

  /** 选定形象照 → 写进 episode.portraitOverrides，提交时由装配层解析成参考图 */
  const applyPortraitOverride = (
    charId: string,
    charName: string,
    spec: PortraitOverrideSpec,
  ) => {
    // 选的就是**当前生效**的那张 ⇒ 什么都不用改。
    // ⚠️ 必须跟「生效中的」比,而不是只跟「已存的覆盖」比:
    //    没有覆盖时(常态),点当前正在用的那张也是无变化 —— 若照旧写覆盖并触发 IR 重跑,
    //    会白花一次 ¥5-7 的 IR 额度(输入逐字相同,结果也相同)。
    const effective = currentPortraitOf(charId);
    if (
      effective &&
      effective.name === spec.name &&
      effective.episodeNumber === spec.episodeNumber
    ) {
      setPortraitTarget(null);
      message.info(`「${charName}」本片段已经用的是「${spec.name}」`);
      return;
    }
    const overrides = { ...(episode.portraitOverrides || {}) };
    overrides[charId] = spec;
    updateEpisode(episode.id, { portraitOverrides: overrides });
    setPortraitTarget(null);
    console.info('[SubjectManifestPanel] 形象照覆盖已写入:', {
      episodeId: episode.id,
      charId,
      portrait: spec,
    });
    // H3 的 IR 产物是**看着参考图**写的（subject_definitions 会描述人物服装）——
    // 换了形象照却不重跑 IR,提交时会复用按旧形象照生成的 IR 文本(新旧装束描述矛盾)。
    // 后端 2026-11-10 起缓存复用只判「提示词快照一致」(参考图签名已不参与),
    // 而换形象照不改变 [图N] 编号 ⇒ 快照逐字不变 ⇒ 不主动重跑就会被静默复用。
    // 这里显式问一次(重跑要花钱),不擅自替用户消费额度。
    promptIrRefreshIfNeeded(
      episode.id,
      `已把「${charName}」在本片段的形象照改为「${spec.name}」`,
      `「${charName}」本片段的形象照已改为「${spec.name}」。`,
    );
  };

  /** 恢复自动选择 → 清除该角色的覆盖，回到系统挑选（IR 清单 / 提示词标记 / 本集第一张） */
  const clearPortraitOverride = (charId: string, charName: string) => {
    const overrides = { ...(episode.portraitOverrides || {}) };
    if (!(charId in overrides)) {
      setPortraitTarget(null);
      return;
    }
    delete overrides[charId];
    updateEpisode(episode.id, { portraitOverrides: overrides });
    setPortraitTarget(null);
    console.info('[SubjectManifestPanel] 形象照覆盖已清除:', { episodeId: episode.id, charId });
    // 恢复自动选择同样换了图(回到系统自动挑的那张) ⇒ IR 产物也可能与新图不一致,
    // 同样要问一次(不重跑就会沿用按覆盖那张写的 IR 文本)。
    promptIrRefreshIfNeeded(
      episode.id,
      `已恢复「${charName}」的形象照为系统自动选择`,
      `「${charName}」本片段的形象照已恢复为系统自动选择。`,
    );
  };

  /* ==================== hover 大图预览 ==================== */

  /** 鼠标进入缩略图 → 打开大图预览（fixed 定位，避免被 overflow 裁剪） */
  const handlePreviewEnter = (
    e: React.MouseEvent<HTMLDivElement>,
    binding: RefBinding,
    subject: SubjectEntry,
  ) => {
    setHoverPreview({
      src: binding.displayUrl,
      name: `${subject.name} · ${ROLE_LABEL[binding.role] || binding.role}`,
      type:
        subject.kind === 'scene'
          ? 'scene'
          : subject.kind === 'prop'
            ? 'portrait'
            : 'role',
      x: e.clientX,
      y: e.clientY,
    });
  };

  const handlePreviewMove = (e: React.MouseEvent<HTMLDivElement>) => {
    setHoverPreview((prev) => (prev ? { ...prev, x: e.clientX, y: e.clientY } : prev));
  };

  const handlePreviewLeave = () => setHoverPreview(null);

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
            {audioBindingCount > 0 ? ` · ${audioBindingCount} 个音色` : ''}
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

      {/* 主体分组
          角色 = 横排大图行式（一行一个角色）；场景/道具 = 竖版卡片（图上、文字下）。
          两种形态刻意分开：角色是「文字信息 + 形象」并重，场景/道具是「图信息」为主。 */}
      {grouped.map((group) => {
        const meta = KIND_META[group.kind] || FALLBACK_KIND_META;
        const isChar = group.kind === 'char';
        return (
          <div key={group.kind} className="space-y-1.5">
            <div className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${meta.cls}`}>
              {meta.icon}
              {meta.label}
            </div>

            {isChar ? (
              /* ===== 角色：横排大图行式（一行多个角色）=====
                 格子内：左侧主图（形象照优先，无则面部图）**高度固定、宽度按原图比例自适应**，
                 其余参考图缩略成小徽标排在其后；右侧名称 + 性别/年龄。
                 网格列数随**容器宽度**自适应:面板在分集卡片左栏 flex-1 里,右侧还占着 320-384px
                 的视频面板,且视频面板在 lg 断点从「下方」变「右侧」⇒ 容器宽**非单调**
                 (1023px 视口 → 757px 容器,1024px 视口 → 422px 容器)⇒ 任何 viewport 断点都会错。
                 轨道下限 232px:主图最宽(16:9 形象照 64px 高 ⇒ 约 113px 宽)+ 名称/形象照按钮
                 需要约 100px,再留 16px 内边距 ⇒ 窄于此会把名称压没。 */
              <div className="grid grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-1.5">
                {group.list.map((subject, subjectIdx) => {
                  // 防御:主体数据异常时不让面板抛错(面板在页面主干上,抛错会整页白屏)
                  const refs = subject.refs || [];
                  // 只认图片绑定占缩略图位;音色是音频绑定,不占图位、以文字徽标展示
                  const imageRefs = refs.filter((r) => r.kind === 'image');
                  // 该角色的音色参考绑定(装配层按「角色有声音 + 模型支持音频参考」收集,每角色至多一条)
                  const voiceRef = refs.find((r) => r.kind === 'audio' && r.role === 'voice');
                  const voiceKey = voiceRef ? `${voiceRef.key}:${voiceRef.num}` : '';
                  const voicePlaying = playingVoiceKey !== '' && playingVoiceKey === voiceKey;
                  const mainIdx = pickMainRefIndex(subject);
                  const mainRef = mainIdx >= 0 ? imageRefs[mainIdx] : undefined;
                  // 主图之外还剩的图(面部/装束兜底):最多再显示 2 张,其余用 +N 徽标
                  const restRefs = imageRefs.filter((_, i) => i !== mainIdx);
                  const shownRest = restRefs.slice(0, 2);
                  return (
                    <div
                      // key 用 key+下标:场景/道具 id 为空时 key 会退化成 "scene:"/"prop:" 而撞车
                      // (只改 React 的 key,不改 subject.key 的值——弹窗的护栏按它反查主体)
                      key={`${subject.key}-${subjectIdx}`}
                      className="flex items-center gap-2 rounded bg-bg-secondary/60 px-2 py-1.5 min-w-0"
                    >
                      <div className="flex items-center gap-1 shrink-0">
                        {mainRef ? (
                          <RefThumb
                            binding={mainRef}
                            subject={subject}
                            frameClass="h-16 w-auto max-w-full"
                            imgClass="h-full w-auto object-contain"
                            clickable={isPortraitRef(mainRef, subject)}
                            onOpen={() => openPortraitPicker(subject)}
                            onPreviewEnter={handlePreviewEnter}
                            onPreviewMove={handlePreviewMove}
                            onPreviewLeave={handlePreviewLeave}
                          />
                        ) : (
                          <div className="h-16 w-12 rounded bg-bg-tertiary flex items-center justify-center text-[9px] text-text-muted">
                            无图
                          </div>
                        )}
                        {shownRest.map((r, rIdx) => (
                          <RefThumb
                            key={`${r.key}-${rIdx}`}
                            binding={r}
                            subject={subject}
                            frameClass="h-7 w-7 shrink-0"
                            imgClass="w-full h-full object-cover"
                            clickable={isPortraitRef(r, subject)}
                            onOpen={() => openPortraitPicker(subject)}
                            onPreviewEnter={handlePreviewEnter}
                            onPreviewMove={handlePreviewMove}
                            onPreviewLeave={handlePreviewLeave}
                          />
                        ))}
                        {restRefs.length > shownRest.length && (
                          <div
                            className="h-7 w-7 rounded bg-bg-tertiary flex items-center justify-center text-[9px] text-text-muted"
                            // 「参考图」Tab 是禁用的 ⇒ 这里是唯一能看到主体参考图的地方,
                            // 藏起来的图至少要告诉用户「还有哪几张」
                            title={`还有 ${restRefs.length - shownRest.length} 张参考图：${restRefs
                              .slice(shownRest.length)
                              .map((r) => ROLE_LABEL[r.role] || r.role)
                              .join('、')}`}
                          >
                            +{restRefs.length - shownRest.length}
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        {/* 名称独占一行(名字可能带"-青年"这类后缀),过长省略号截断。
                            leading-4 必须显式写:text-[10px] 这类任意字号不带 line-height,
                            退回 normal 会让行高参差。
                            右侧挂「修改形象照」入口(2026-11-13):角色卡里的形象照本来不可改,
                            这里给一个常驻按钮 → 弹窗列出该角色所有形象照供点选。 */}
                        <div className="flex items-center gap-1 min-w-0">
                          <div
                            className="text-xs font-medium text-text-primary truncate leading-4 flex-1 min-w-0"
                            title={subject.name}
                          >
                            {subject.name}
                          </div>
                          {subject.kind === 'char' && !subject.isTemp && (
                            <Tooltip title="修改本片段使用的形象照">
                              <Button
                                size="small"
                                type="text"
                                icon={<Images size={12} />}
                                className="shrink-0 text-text-muted hover:text-accent-primary"
                                onClick={() => openPortraitPicker(subject)}
                              />
                            </Tooltip>
                          )}
                        </div>
                        {/* 第二行:性别/年龄 + 临时标记(放流内、不绝对定位——绝对定位会盖住名称尾部)。
                            2026-11-20:条目上的「编辑前置提示词」图标已移除 ⇒ 这一行不再有按钮。 */}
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
                          {voiceRef && (
                            <Tooltip title={`角色音色参考已随本片段提交（参考音频${voiceRef.num}，取剧本分解中该角色上传/选定的声音，厂商据此绑定说话音色）· 点击试听`}>
                              <span
                                className={`inline-flex items-center gap-0.5 shrink-0 leading-4 cursor-pointer ${voicePlaying ? 'text-accent-primary' : 'text-accent-primary/80 hover:text-accent-primary'}`}
                                onClick={(e) => { e.preventDefault(); e.stopPropagation(); handlePlayVoice(voiceRef); }}
                              >
                                {voicePlaying ? <Square size={9} /> : <Volume2 size={10} />}
                                音色{voiceRef.num}
                              </span>
                            </Tooltip>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* ===== 场景/道具：竖版卡片(图上、文字下) =====
                 图片**高度固定(128px)、宽度按原图比例自适应**(不裁切、不压扁)。
                 场景/道具图多为 **9:16 竖图** ⇒ 128px 高只有 72px 宽,若卡片按轨道宽铺开,
                 两侧会各留一条空白(用户反馈)。⇒ 改成 **flex-wrap 自适应宽度**:
                   · 卡片 w-fit ⇒ **卡片贴着图片**,两侧没有空白;
                   · 名称限宽 96px 并允许折行 ⇒ 名称不会把卡片撑宽(卡片宽 = max(图宽, 名宽));
                   · 极端宽图(21:9)由 max-w-full 收窄,object-contain 留白兜底(不裁画面)。 */
              <div className="flex flex-wrap items-start gap-2">
                {group.list.map((subject, subjectIdx) => {
                  const refs = subject.refs || [];
                  const imageRefs = refs.filter((r) => r.kind === 'image');
                  const mainIdx = pickMainRefIndex(subject);
                  const mainRef = mainIdx >= 0 ? imageRefs[mainIdx] : undefined;
                  // 场景/道具通常只有 1 张图;真有多张时把其余缩略图排在名称下方
                  const extraRefs = imageRefs.filter((_, i) => i !== mainIdx);
                  return (
                    <div
                      key={`${subject.key}-${subjectIdx}`}
                      className="flex w-fit max-w-full flex-col items-center gap-1 min-w-0"
                    >
                      {mainRef ? (
                        <RefThumb
                          binding={mainRef}
                          subject={subject}
                          frameClass="h-32 w-fit max-w-full"
                          imgClass="h-full w-auto max-w-full object-contain"
                          onPreviewEnter={handlePreviewEnter}
                          onPreviewMove={handlePreviewMove}
                          onPreviewLeave={handlePreviewLeave}
                        />
                      ) : (
                        <div className="h-32 w-[72px] rounded bg-bg-tertiary border border-border/60 flex items-center justify-center text-[9px] text-text-muted">
                          无图
                        </div>
                      )}
                      <div
                        className="max-w-[96px] break-words text-center text-[11px] text-text-secondary leading-4"
                        title={subject.name}
                      >
                        {subject.name}
                      </div>
                      {extraRefs.length > 0 && (
                        <div className="flex items-center gap-1 flex-wrap justify-center">
                          {extraRefs.map((r, rIdx) => (
                            <RefThumb
                              key={`${r.key}-${rIdx}`}
                              binding={r}
                              subject={subject}
                              frameClass="h-6 w-6 shrink-0"
                              imgClass="w-full h-full object-cover"
                              onPreviewEnter={handlePreviewEnter}
                              onPreviewMove={handlePreviewMove}
                              onPreviewLeave={handlePreviewLeave}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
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
        onCancel={() => setEditOpen(false)}
        onSave={handleSave}
      />

      {/* 形象照选择弹窗（2026-11-13）：点选即改本片段该角色的形象照 */}
      <SubjectPortraitPickerModal
        open={!!portraitTarget}
        characterName={portraitTarget?.charName || ''}
        items={portraitTarget ? portraitItemsOf(portraitTarget.charId) : []}
        current={portraitTarget ? currentPortraitOf(portraitTarget.charId) : undefined}
        hasOverride={!!portraitTarget && !!episode.portraitOverrides?.[portraitTarget.charId]}
        onCancel={() => setPortraitTarget(null)}
        onSelect={(spec) => {
          if (portraitTarget) {
            applyPortraitOverride(portraitTarget.charId, portraitTarget.charName, spec);
          }
        }}
        onReset={() => {
          if (portraitTarget) clearPortraitOverride(portraitTarget.charId, portraitTarget.charName);
        }}
      />
    </div>
    </PanelErrorBoundary>
  );
};

export default SubjectManifestPanel;
