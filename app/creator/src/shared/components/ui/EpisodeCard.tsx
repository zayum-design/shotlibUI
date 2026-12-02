import React, { useState, useMemo, useEffect } from 'react';
import { Card, Button, Input, Spin, Tooltip, Modal, Slider, Checkbox, Popconfirm, Divider, Select, Tabs, Radio, Switch, Tag } from 'antd';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { Edit3, Play, Video, Plus, Trash2, RefreshCw, Film, Image as ImageIcon, ZoomIn, CheckCircle2, ChevronLeft, ChevronRight, AlertTriangle, GitBranch, Sparkles } from 'lucide-react';
import type { Episode, CameraMovement, ShotType, CameraAngle, LightingType, MoodType } from '../../types';
import { CAMERA_MOVEMENTS, SHOT_TYPES, CAMERA_ANGLES, LIGHTING_TYPES, MOOD_TYPES } from '../../types';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useResolvedImageUrls } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { useTaskQueueStore, findActiveVideoTask } from '@/shared/stores/taskQueueStore';
import { useShotEditor } from './hooks/useShotEditor';
import { useFrameEditor } from './hooks/useFrameEditor';
import { useImagePreview } from './hooks/useImagePreview';
import { VisualPromptEditor } from './VisualPromptEditor';
import { ImagePreviewModal } from './ImagePreviewModal';
import { HoverImagePreview, type HoverPreviewState } from './HoverImagePreview';
import { VideoComplianceDialog } from './VideoComplianceDialog';
import { EpisodeCardVideoPanel } from './EpisodeCardVideoPanel';
import { PromptEditModal } from './PromptEditModal';
import { EpisodeDeepThinkingSwitch } from '@/modules/create/drama/workflow/components/steps/ScriptInput';
import { ShotEditModal } from './ShotEditModal';
import { EpisodeShotListSection } from './EpisodeShotListSection';
import { EpisodeFirstLastFrameSection } from './EpisodeFirstLastFrameSection';
import { VideoFramePickerModal } from './VideoFramePickerModal';
import { generateShotPrompt, renderVisualPrompt, filterCharacterPortraitsByEpisode } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { checkEpisodeVideoCompliance } from '@/modules/create/drama/workflow/utils/videoComplianceCheck';
import { pickCharacterCompliancePortrait } from '@/modules/create/drama/workflow/utils/compliancePortrait';
import { stripPromptToText } from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import { generateEpisodeSynopsisApi } from '@/modules/create/drama/workflow/api/episodeApi';
import { hasDerivativeFirstFrameRef, getPrevVisibleEpisode, isDerivativeVideoRefMode, isEpisodeVideoChainActive } from '@/modules/create/drama/workflow/stores/workflowStore.episode.video';
import { captureDerivativeFrameAsset } from '@/modules/create/drama/workflow/stores/workflowStore.episode.derive';
import { getComplianceHelpers, readAnyCompliance } from '@/modules/create/drama/workflow/providers/compliance-factory';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { useProjectStore } from '../../stores/projectStore';
import { buildUrl, getMemberTokenFromCookie } from '@/shared/config/api';
import { message } from '../../utils/message';
import { supportsFirstLastFrameVideo } from '@/shared/utils/videoModelCapability';

interface EpisodeCardProps {
  episode: Episode;
}

// 净化 HTML，移除危险标签但保留样式标签
const sanitizeHtml = (html: string): string => {
  if (!html) return '';

  // 移除危险标签和事件处理器
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/on\w+\s*=/gi, 'data-blocked=')
    .replace(/javascript:/gi, 'blocked:');
};





export const EpisodeCard: React.FC<EpisodeCardProps> = ({ episode }) => {
  console.log('[EpisodeCard] render episode:', episode?.id, 'title:', episode?.title, 'shots:', episode?.shots?.length, 'videoGenerationMode:', episode?.videoGenerationMode, 'videoDuration:', episode?.videoDuration);

  const [isEditingTitle, setIsEditingTitle] = useState(false);

  // 片段简介编辑（失焦保存草稿，对齐标题编辑交互但避免每键触发持久化）
  const [isEditingDescription, setIsEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState('');
  // 「重新生成分镜提示词」进行态（本地 state，不污染 Episode 类型）
  const [isRegeneratingShots, setIsRegeneratingShots] = useState(false);

  // 角色/场景/形象照 hover 预览（fixed 定位，避免被 overflow 裁剪）
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);

  // 视频合规检查对话框状态
  const [complianceDialogOpen, setComplianceDialogOpen] = useState(false);

  // 新增/编辑分镜的状态

  const {
    updateEpisode,
    regenerateEpisodeShotsByDescription,
    textModels,
    textModel,
    episodeDeepThinking,
    generateEpisodeVideo,
    generateFirstFrame,
    generateLastFrame,
    generateShotReferenceImage,
    characters,
    scenes,
    props,
    imageModels,
    videoModels,
    currentEpisodeNumber,
    activeCharacterIds,
    activeSceneIds,
    removeEpisode,
    episodes,
    prepareDerivativeFirstFrame,
    applyVideoModelToAllEpisodes,
  } = useWorkflowStore();

  // 分镜重生成的模型选择（本地 state，初值当前文本模型；声明须在 store 解构之后）
  const [shotsModel, setShotsModel] = useState(textModel);

  // ===== 「生成简介」弹窗（标题右侧按钮）：一句话故事 + 点选场景/角色 → LLM 生成片段简介 =====
  const [synopsisOpen, setSynopsisOpen] = useState(false);
  const [synopsisModel, setSynopsisModel] = useState(textModel);
  const [synopsisIdea, setSynopsisIdea] = useState('');
  const [synopsisResult, setSynopsisResult] = useState('');
  const [isGeneratingSynopsis, setIsGeneratingSynopsis] = useState(false);

  // 模型列表异步加载后校正 synopsisModel（与 shotsModel 同款初值竞态修复）
  useEffect(() => {
    if (!textModels.length) return;
    if (textModels.some((m) => m.id === synopsisModel && !m.disabled)) return;
    setSynopsisModel(textModel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textModels]);

  // 简介生成清单：按当前分集 activeIds 过滤（空则全量兜底），id+名称+描述——
  // 简介不引用形象照/道具，命名契约由模板保证逐字一致（下游分镜重生成按名引用）；
  // id 必传：后端 CharacterInfoDto/SceneInfoDto 的 id 为必填字段（全局严格 ValidationPipe）
  const synopsisSceneOptions = useMemo(
    () =>
      (activeSceneIds?.length ? scenes.filter((s) => activeSceneIds.includes(s.id)) : scenes)
        .filter((s) => !!s?.id && !!s?.name)
        .map((s) => ({ id: s.id, name: s.name, description: s.description })),
    [scenes, activeSceneIds],
  );
  const synopsisCharacterOptions = useMemo(
    () =>
      (activeCharacterIds?.length ? characters.filter((c) => activeCharacterIds.includes(c.id)) : characters)
        .filter((c) => !!c?.id && !!c?.name)
        .map((c) => ({ id: c.id, name: c.name, description: c.description, age: c.age != null ? String(c.age) : undefined })),
    [characters, activeCharacterIds],
  );

  // 点选场景/角色名：追加到输入框末尾（空格分词，按词精确去重——
  // 不能用 includes 子串判定：「林宸」是「林宸王」的子串，会误判已存在而跳过）
  const appendSynopsisName = (name: string) => {
    setSynopsisIdea((prev) => {
      const words = prev.trim().split(/\s+/).filter(Boolean);
      if (words.includes(name)) return prev;
      return [...words, name].join(' ');
    });
  };

  const handleGenerateSynopsis = async () => {
    const idea = synopsisIdea.trim();
    if (!idea) {
      message.warning('请先输入一句话故事描述');
      return;
    }
    setIsGeneratingSynopsis(true);
    // 2026-11-29 三模式提示词隔离：简介模板按创作模式渲染（电影叙事不添台词 / 氛围影像只写可见可听）。
    // 只在 story/mood 时带 creationMode 字段——付费短剧不带（后端缺省即 drama），
    // 这样即便前端连着尚未重启的旧后端，付费短剧的「生成简介」也不会因多出字段被 400 拒掉
    const mode = useWorkflowStore.getState().creationMode;
    const synopsisCreationMode = mode === 'story' || mode === 'mood' ? mode : undefined;
    try {
      const response = await generateEpisodeSynopsisApi({
        model: synopsisModel,
        idea,
        scenes: synopsisSceneOptions,
        characters: synopsisCharacterOptions,
        creationMode: synopsisCreationMode,
      });
      if (!response.success || !response.data?.synopsis) {
        throw new Error(response.message || '生成片段简介失败');
      }
      setSynopsisResult(response.data.synopsis);
      console.log(`[EpisodeCard] 生成简介完成 episode=${episode.id} ${response.data.synopsis.length}字`);
    } catch (err: any) {
      console.error('[EpisodeCard] 生成简介失败:', err);
      message.error(err?.message || '生成片段简介失败');
    } finally {
      setIsGeneratingSynopsis(false);
    }
  };

  // 应用简介：回填片段简介（updateEpisode 自带持久化；分镜重生成按钮以简介为唯一剧情来源）
  const handleApplySynopsis = () => {
    const result = synopsisResult.trim();
    if (!result) {
      message.warning('暂无可用的简介，请先生成');
      return;
    }
    updateEpisode(episode.id, { description: result });
    setSynopsisOpen(false);
    message.success('片段简介已更新');
  };

  // 模型列表异步加载后校正 shotsModel（同 ScriptSplit batchModel 的初值竞态修复）：
  // 之前选中的仍在列表则保留，否则回退当前 textModel
  useEffect(() => {
    if (!textModels.length) return;
    if (textModels.some((m) => m.id === shotsModel && !m.disabled)) return;
    setShotsModel(textModel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textModels]);

  // 道具伪资产：把有图的道具转为 ShotReferenceAsset（type=image），
  // 注入各提示词编辑器的 ! 下拉；!<ref url="道具图URL" type="image"> 标签
  // 在视频生成（buildUniversalReferenceRequest）与首尾帧生成（parseFramePrompt）中
  // 会被自动收集为参考图，无需改动下游管线
  const propAssetIds = useMemo(
    () => (props || []).flatMap((p) => p.imageAssetIds || []).filter(Boolean) as string[],
    [props],
  );
  const { getUrl: getPropAssetUrl, resolvedMap: propAssetResolvedMap } = useResolvedImageUrls(propAssetIds);
  const propAssets = useMemo(
    () => (props || [])
      .map((p) => {
        const url = (p.imageAssetIds?.[0] ? getPropAssetUrl(p.imageAssetIds[0]) : undefined) || p.imageUrls?.[0] || '';
        // isProp: 道具是**有名有姓的主体** → 提示词标签里写道具名;
        // 上传的附件是匿名参考图 → 标签里写编号(图片2),文件名不进模型提示词
        return url ? { type: 'image' as const, assetId: url, name: p.name, isProp: true } : null;
      })
      .filter((a): a is { type: 'image'; assetId: string; name: string; isProp: true } => !!a),
    // ⚠️ resolvedMap 必须进依赖：资产 URL 是**异步解析**的，
    //    getPropAssetUrl 的引用恒定 ⇒ 只靠它当依赖，解析完成后 memo 不重算，
    //    只存了 imageAssetIds 的道具会被过滤掉（! 下拉里看不到，
    //    VisualPromptEditor「按 url 找回道具真名」的自愈也找不到）。
    //    与 SceneCard 的 resolvedImageSlots 同一口径。
    [props, getPropAssetUrl, propAssetResolvedMap],
  );

  const shots = episode.shots || [];

  // 分镜参考附件中「被提示词实际引用」的图片（!<ref type="image">），
  // 供合规 dialog 审核；assetKey 为 image_asset 行 UUID（历史附件可能缺失）
  const usedShotRefImages = useMemo(() => {
    const allPrompts = [...shots.map((s) => s.prompt || ''), episode.videoPrompt || ''].join(' ');
    const usedUrls = new Set<string>();
    for (const match of allPrompts.matchAll(/!<ref\s+url="([^"]+)"\s+type="image">/g)) {
      usedUrls.add(match[1]);
    }
    if (usedUrls.size === 0) return [];
    const byUrl = new Map<string, { imageUrl: string; imageName: string; assetKey?: string }>();
    for (const s of shots) {
      for (const a of s.referenceAssets || []) {
        if (a.type !== 'image' || !usedUrls.has(a.assetId) || byUrl.has(a.assetId)) continue;
        byUrl.set(a.assetId, { imageUrl: a.assetId, imageName: a.name || '参考附件', assetKey: a.assetKey });
      }
    }
    return [...byUrl.values()];
  }, [shots, episode.videoPrompt]);

  const {
    isAddingShot,
    setIsAddingShot,
    editingShot,
    shotDuration,
    setShotDuration,
    shotMovements,
    setShotMovements,
    shotType,
    setShotType,
    shotAngle,
    setShotAngle,
    shotLighting,
    setShotLighting,
    shotMood,
    setShotMood,
    shotPrompt,
    setShotPrompt,
    shotReferencePrompt,
    setShotReferencePrompt,
    shotReferenceAssets,
    setShotReferenceAssets,
    totalDuration,
    remainingDuration,
    openShotModal,
    handleSaveShot,
    handleDeleteShot,
    handleGenerateShotReference,
  } = useShotEditor({ episodeId: episode.id, shots, updateEpisode, generateShotReferenceImage , hasIrSubjects: !!(episode.subjects && episode.subjects.length > 0),
    });

  const {
    isEditingFirstFrame,
    isEditingLastFrame,
    firstFramePromptValue,
    setFirstFramePromptValue,
    lastFramePromptValue,
    setLastFramePromptValue,
    isEditingFirstLastFramePrompt,
    firstLastFrameVideoPromptValue,
    setFirstLastFrameVideoPromptValue,
    openFirstFrameModal,
    handleFirstFrameConfirm,
    handleFirstFrameCancel,
    openLastFrameModal,
    handleLastFrameConfirm,
    handleLastFrameCancel,
    openFirstLastFramePromptModal,
    handleFirstLastFramePromptConfirm,
    handleFirstLastFramePromptCancel,
  } = useFrameEditor({
    episodeId: episode.id,
    firstFramePrompt: episode.firstFramePrompt,
    lastFramePrompt: episode.lastFramePrompt,
    firstLastFrameVideoPrompt: stripPromptToText(episode.firstLastFrameVideoPrompt || ''),
    updateEpisode,
  });

  const {
    previewModalOpen,
    setPreviewModalOpen,
    previewImages,
    previewCurrentIndex,
    previewTitle,
    openImagePreview,
    handlePreviewPrev,
    handlePreviewNext,
  } = useImagePreview();

  // 当前播放的 TTS 音频（避免同时播放多个）
  const currentAudioRef = React.useRef<HTMLAudioElement | null>(null);
  const currentPlayingSpeakerIdRef = React.useRef<string | null>(null);

  // 更新所有同音色按钮的图标状态（speakerKey 为 speakerId 或 `custom:<编码后的音频URL>`）
  const updateSpeakerButtons = (speakerKey: string | null, playing: boolean) => {
    if (!speakerKey) return;
    const selector = speakerKey.startsWith('custom:')
      ? `[data-tts-custom-url="${speakerKey.slice(7)}"]`
      : `[data-tts-speaker-id="${speakerKey}"]`;
    const card = document.querySelector('.episode-card-wrapper');
    const buttons = card?.querySelectorAll(selector) || document.querySelectorAll(selector);
    buttons.forEach((btn) => {
      const playIcon = btn.querySelector('.tts-speaker-play') as HTMLElement | null;
      const stopIcon = btn.querySelector('.tts-speaker-stop') as HTMLElement | null;
      if (playIcon) playIcon.style.display = playing ? 'none' : 'inline';
      if (stopIcon) stopIcon.style.display = playing ? 'inline' : 'none';
      if (playing) {
        btn.setAttribute('title', '停止播放');
      } else {
        btn.setAttribute('title', '播放音色');
      }
    });
  };

  // 停止当前播放的音频
  const stopCurrentAudio = () => {
    if (currentAudioRef.current) {
      currentAudioRef.current.pause();
      currentAudioRef.current = null;
    }
    if (currentPlayingSpeakerIdRef.current) {
      updateSpeakerButtons(currentPlayingSpeakerIdRef.current, false);
      currentPlayingSpeakerIdRef.current = null;
    }
  };

  // 点击分镜提示词中的喇叭图标播放/停止角色音色
  const handlePromptClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const btn = target.closest('.tts-speaker-btn') as HTMLElement | null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();

    const speakerId = btn.getAttribute('data-tts-speaker-id');
    const customUrl = btn.getAttribute('data-tts-custom-url');
    if (!speakerId && !customUrl) return;
    // 播放键：平台音色用 speakerId，自定义音色用编码后的音频 URL（区分不同音频）
    const playKey = speakerId || `custom:${customUrl}`;

    // 如果当前正在播放同一个音色，点击则停止
    if (currentPlayingSpeakerIdRef.current === playKey) {
      stopCurrentAudio();
      return;
    }

    // 停止之前播放的音频
    stopCurrentAudio();

    // 自定义音色直接播放音频地址；平台音色走 TTS 预览接口（需鉴权）
    if (customUrl && !speakerId) {
      const audio = new Audio(decodeURIComponent(customUrl));
      currentAudioRef.current = audio;
      currentPlayingSpeakerIdRef.current = playKey;
      updateSpeakerButtons(playKey, true);
      audio.onended = () => {
        currentAudioRef.current = null;
        currentPlayingSpeakerIdRef.current = null;
        updateSpeakerButtons(playKey, false);
      };
      audio.play().catch(() => {
        message.error('音频播放失败');
        currentAudioRef.current = null;
        currentPlayingSpeakerIdRef.current = null;
        updateSpeakerButtons(playKey, false);
      });
      return;
    }

    const url = buildUrl(`/api/creator/tts/preview/${encodeURIComponent(speakerId!)}`);
    const token = getMemberTokenFromCookie();
    fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (res) => {
        if (!res.ok) {
          const errorText = await res.text().catch(() => '预览音频加载失败');
          message.error(errorText);
          return;
        }
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const audio = new Audio(blobUrl);
        currentAudioRef.current = audio;
        currentPlayingSpeakerIdRef.current = playKey;
        updateSpeakerButtons(playKey, true);
        audio.onended = () => {
          URL.revokeObjectURL(blobUrl);
          currentAudioRef.current = null;
          currentPlayingSpeakerIdRef.current = null;
          updateSpeakerButtons(playKey, false);
        };
        audio.play().catch(() => {
          message.error('音频播放失败');
          URL.revokeObjectURL(blobUrl);
          currentAudioRef.current = null;
          currentPlayingSpeakerIdRef.current = null;
          updateSpeakerButtons(playKey, false);
        });
      })
      .catch(() => {
        message.error('预览音频请求失败');
      });
  };

  // 分镜列表
  // 打开分镜编辑弹窗（新增或编辑）

  // 保存分镜

  // 删除分镜

  // 生成分镜参考图

  const handleTitleChange = (title: string) => {
    updateEpisode(episode.id, { title });
    setIsEditingTitle(false);
  };

  // 简介失焦保存：与当前值不同才落库（updateEpisode 自带持久化+IR失效检测）
  const saveDescription = () => {
    const next = descriptionDraft.trim();
    if (next && next !== episode.description) {
      updateEpisode(episode.id, { description: next });
    }
    setIsEditingDescription(false);
  };

  // 「重新生成分镜提示词」：按当前简介重生成全部分镜（确认后调用 store action；
  // blur 先于 click，编辑中的草稿已入库，action 读 store 最新值）
  const handleRegenerateShotsClick = () => {
    if (!episode.description?.trim()) {
      message.warning('请先填写片段简介');
      return;
    }
    Modal.confirm({
      title: '重新生成分镜提示词',
      content: episode.shots?.length
        ? '将按当前简介重新生成本片段的全部分镜提示词，现有分镜、分镜参考图、首尾帧及已生成图片将被覆盖；已生成视频保留但可能与新分镜不匹配，建议删除后重新生成。是否继续？'
        : '将根据本片段简介生成分镜提示词（需要片段简介，可点击上方简介文字编辑）。是否继续？',
      okText: '重新生成',
      cancelText: '取消',
      onOk: () => {
        setIsRegeneratingShots(true);
        // 不 await：确认弹窗立即关闭，生成在后台继续；按钮 loading 覆盖到生成完成
        regenerateEpisodeShotsByDescription(episode.id, {
          model: shotsModel,
          deepThinking: episodeDeepThinking === true,
        }).finally(() => setIsRegeneratingShots(false));
      },
    });
  };

  const handleGenerate = async () => {
    // 重复「重新生成」自检（2026-11-18）：该片段已有在途任务时再次提交会被后端
    // 防重 429 拦截（该片段已有视频生成任务在运行），前端随后只能把在途旧任务
    // 接管成本次条目 → 旧任务一完成界面就显示「生成成功」（用的其实是上一轮的
    // 视频），同片段还会多出一条重复条目（2026-11-18 build 实测）。
    // 这里提前拦住：不提交、不清空当前视频、不新建条目，只明确提示。
    const activeVideoTask = findActiveVideoTask(episode.id);
    // 只有「轮询链还活着」的在途任务才拦截：条目卡在 polling 但链已死（用户清过历史/
    // 链异常终止）时不应永久挡住重新生成（复核发现）。
    if (activeVideoTask && isEpisodeVideoChainActive(episode.id)) {
      const state = activeVideoTask.status === 'pending' ? '已排队，等待生成' : '已有生成任务在进行中';
      message.warning(`「${episode.title || '该片段'}」${state}，请等待完成后再重新生成`);
      return;
    }
    try {
      // 衍生片段前置守卫：上一片段必须已生成视频，且生成前自动截其末帧注入分镜1首帧参照
      if (episode.isDerivative) {
        const visibleEps = (episodes || []).filter((e) => !e.deleted);
        const idx = visibleEps.findIndex((e) => e.id === episode.id);
        const prevEp = idx > 0 ? visibleEps[idx - 1] : undefined;
        if (!prevEp?.generatedVideoUrl) {
          message.warning('该片段开启了衍生模式，请先生成上一个视频');
          return;
        }
        // 截上一视频末帧注入分镜1首帧参照（幂等；失败时中止生成）
        const prepared = await prepareDerivativeFirstFrame(episode.id);
        if (!prepared) return;
      }

      // prepareDerivativeFirstFrame 可能刚往 store 注入衍生场景/分镜首帧标签，
      // 闭包里的 episode/scenes 是旧的，必须用最新 store 状态做判定，
      // 否则首次点击衍生片段时 hasDerivativeFirstFrameRef 判 false、合规对话框不弹
      const freshState = useWorkflowStore.getState();
      const freshEpisode =
        freshState.episodes.find((e) => e.id === episode.id) || episode;
      const freshScenes = freshState.scenes;

      // 合规前置检查（与批量生成共用同一套门禁逻辑，见 videoComplianceCheck.ts）
      const { needsCompliance, hasUncompliant } = checkEpisodeVideoCompliance({
        episode: freshEpisode,
        characters,
        scenes: freshScenes,
        videoModels,
        currentEpisodeNumber: currentEpisodeNumber ?? 1,
        // 形象照覆盖：选图口径与装配侧同源（审的图 = 提交的图）
        portraitOverrides: freshEpisode.portraitOverrides,
        unfilteredCharacters: characters,
      });
      // 仅当当前视频模型需要合规（厂商注册表判定，读厂商 model.json 的 requires_compliance）时
      // 才弹合规审查对话框；comfyUI 等自托管模型（requires_compliance=false）跳过对话框直接生成
      // （衍生片段的尾帧注入 prepareDerivativeFirstFrame 已在上方自动完成，不受影响）
      if (needsCompliance && (hasUncompliant || hasDerivativeFirstFrameRef(freshEpisode, freshScenes))) {
        setComplianceDialogOpen(true);
        return;
      }

      // 正常生成视频
      await generateEpisodeVideo(episode.id);
      // 成功/失败的消息提示已在 generateEpisodeVideo / pollVideoTaskStatus 中处理
    } catch {
      // 错误已在 generateEpisodeVideo 中处理并提示，此处不再重复
    }
  };

  // 合规检查完成后：把厂商合规结果写入 image_asset.data[compliance_key]（厂商隔离），
  // 缓存由 patchImageAssetData 自动更新，通过 bumpImageComplianceVersion 触发 UI 重渲染。
  const handleCheckComplete = async (
    successImages: Array<{
      characterId?: string;
      sceneId?: string;
      imageUrl: string;
      assetId?: string;
      assetKey?: string;
      groupId?: string;
      url?: string;
    }>,
  ) => {
    const validImages = successImages.filter((img) => !!img.assetId && !!img.assetKey);
    // 诊断：被过滤掉的图（assetKey 即 image_asset UUID 缺失，无法写 seedance）
    const skipped = successImages.filter((img) => !img.assetId || !img.assetKey);
    console.log('[handleCheckComplete] successImages=', successImages.length, 'valid=', validImages.length, 'skipped=', skipped.length, {
      valid: validImages.map((v) => ({ type: (v as any).imageType, assetKey: v.assetKey, assetId: v.assetId, imageUrl: v.imageUrl, characterId: v.characterId })),
      skipped: skipped.map((v) => ({ type: (v as any).imageType, assetKey: v.assetKey, assetId: v.assetId, imageUrl: v.imageUrl, characterId: v.characterId })),
    });
    if (validImages.length === 0) return;

    const state = useWorkflowStore.getState();
    const projectId = state.currentProjectId || window.__shotlib_current_project_id;
    // 合规检查是 Seedance 专属：按当前模型 provider 取厂商 helper 构造 data patch
    const provider = videoModels.find((m) => m.id === episode.model)?.provider;
    const helpers = getComplianceHelpers(provider);

    // 1. 持久化：写入 image_asset 行 data.seedance（通用 patch 接口，厂商 key 由 helper 构造）
    if (projectId && helpers) {
      for (const v of validImages) {
        try {
          const patch = helpers.buildCompliancePatch({
            assetId: v.assetId!,
            isCompliant: true,
            groupId: v.groupId,
            url: v.url,
          });
          const res = await projectSyncApi.patchImageAssetData(projectId, v.assetKey!, patch);
          console.log('[handleCheckComplete] patchImageAssetData', v.assetKey, '-> updated=', (res as any)?.data?.updated, res);
        } catch (e) {
          console.warn('[EpisodeCard] patchImageAssetData 失败:', v.assetKey, e);
        }
      }
    }

    // 2. 合规状态已写入 image_asset.data（缓存已由 patchImageAssetData 自动更新），
    // 触发 UI 重渲染，订阅 imageComplianceVersion 的组件将从缓存读取最新合规状态
    useWorkflowStore.getState().bumpImageComplianceVersion();
  };

  // 合规检查确认后：构建 passThrough assetIdMap（imageUrl → 火山 assetId）并触发生成视频
  const handleComplianceConfirm = async (
    assetIdMap: Map<string, string>,
    _complianceDetails?: any[],
  ) => {
    console.log('[EpisodeCard] handleComplianceConfirm called with assetIdMap:', assetIdMap?.size);

    // passThrough = 本次检查结果（dialog assetIdMap）∪ 历史已合规图片（从缓存读取）
    const { characters: updatedCharacters } = useWorkflowStore.getState();
    const passThroughMap = new Map<string, string>(assetIdMap || []);
    if (episode.videoGenerationMode === 'first_last_frame') {
      // 首尾帧模式：从缓存读首尾帧合规 assetId 补充
      const frameList = [
        { assetId: episode.firstFrameImageAssetId, imageUrl: episode.firstFrameImageUrl },
        { assetId: episode.lastFrameImageAssetId, imageUrl: episode.lastFrameImageUrl },
      ];
      for (const f of frameList) {
        if (!f.assetId || !f.imageUrl) continue;
        const imgData = projectSyncApi.getCachedImageData(f.assetId);
        const compliance = imgData ? readAnyCompliance(imgData) : undefined;
        if (compliance?.assetId && !passThroughMap.has(f.imageUrl)) {
          passThroughMap.set(f.imageUrl, compliance.assetId);
        }
      }
    } else if (episode.isDerivative && (episode.derivativeRefMode ?? 'first_frame') === 'first_frame') {
      // 衍生「首帧参考」方式：尾帧图作图1提交，从缓存读其合规 assetId 并入 passThroughMap，
      // 供 buildUniversalReferenceRequest 把尾帧 URL 替换为 asset://（与首尾帧通道同款）
      if (episode.firstFrameImageAssetId && episode.firstFrameImageUrl) {
        const imgData = projectSyncApi.getCachedImageData(episode.firstFrameImageAssetId);
        const compliance = imgData ? readAnyCompliance(imgData) : undefined;
        if (compliance?.assetId && !passThroughMap.has(episode.firstFrameImageUrl)) {
          passThroughMap.set(episode.firstFrameImageUrl, compliance.assetId);
        }
      }
    } else {
      for (const char of updatedCharacters) {
        // 合规 dialog 每角色只审 1 张形象照（2026-11-27 单张口径，取消头像送审）；
        // passThrough 并入三类图中「已有合规结果」的项（含历史已入库头像的存量利用），
        // 未入库的图保持原始 URL 提交
        const allImages = [
          ...(char.avatarImages || []),
          ...(char.multiViewImages || []),
          ...(char.fullBodyImages || []),
        ];
        for (const img of allImages) {
          // 从缓存读取合规状态，取厂商合规 assetId
          const imgData = img.assetId ? projectSyncApi.getCachedImageData(img.assetId) : undefined;
          const compliance = imgData ? readAnyCompliance(imgData) : undefined;
          if (compliance?.assetId && img.imageUrl && !passThroughMap.has(img.imageUrl)) {
            passThroughMap.set(img.imageUrl, compliance.assetId);
          }
        }
      }
      // 衍生片段尾帧图：从 shot.referenceImageAssetId 缓存读合规 assetId，
      // 供 buildUniversalReferenceRequest 收集尾帧图时换为 asset://
      for (const s of episode.shots || []) {
        if (!s.useReferenceAsFirstFrame || !s.referenceImageUrl || !s.referenceImageAssetId) continue;
        const imgData = projectSyncApi.getCachedImageData(s.referenceImageAssetId);
        const compliance = imgData ? readAnyCompliance(imgData) : undefined;
        if (compliance?.assetId && !passThroughMap.has(s.referenceImageUrl)) {
          passThroughMap.set(s.referenceImageUrl, compliance.assetId);
        }
      }
      // 分镜参考附件图：历史已合规的（assetKey 缓存有合规 assetId）并入 passThroughMap，
      // 本次 dialog 新检查的已由 assetIdMap 带入
      for (const ref of usedShotRefImages) {
        if (!ref.assetKey || passThroughMap.has(ref.imageUrl)) continue;
        const imgData = projectSyncApi.getCachedImageData(ref.assetKey);
        const compliance = imgData ? readAnyCompliance(imgData) : undefined;
        if (compliance?.assetId) {
          passThroughMap.set(ref.imageUrl, compliance.assetId);
        }
      }
    }

    // 调用 generateEpisodeVideo 并传入 passThrough assetIdMap
    await generateEpisodeVideo(episode.id, passThroughMap);

    // 关闭合规检查对话框
    setComplianceDialogOpen(false);
  };

  // 继续生成（超时重试）：优先使用 videoTaskId 轮询，若无则查找任务队列继续 Bull 轮询
  const handleRetryGenerate = async () => {
    try {
      updateEpisode(episode.id, { isGenerating: true, videoTaskStatus: 'processing' as const });
      const workflowStore = useWorkflowStore.getState();
      const taskQueueStore = useTaskQueueStore.getState();

      if (episode.videoTaskId) {
        // 有 videoTaskId，直接轮询视频任务状态
        await workflowStore.pollVideoTaskStatus(episode.id, episode.videoTaskId);
      } else {
        // 查找对应的任务（通过 episodeId 在 metadata 中匹配）
        const task = taskQueueStore.tasks.find(
          t => t.metadata?.episodeId === episode.id &&
               t.type === 'episode-video'
        );
        if (task) {
          // 获取 Bull job ID 从 metadata
          const jobId = task.metadata?.jobId || task.metadata?.videoJobId;
          if (jobId) {
            // 关键：轮询循环以「任务状态非 polling」为退出条件，
            // 超时/失败后的任务状态是 failed，直接调 resume 会立即退出——先复位为 polling
            taskQueueStore.updateTask(task.id, {
              status: 'polling',
              error: undefined,
            });
            await workflowStore.resumeBullVideoPolling(
              task.id,        // taskQueueTaskId
              jobId as string, // jobId (Bull Job ID)
              episode.id       // episodeId
            );
          } else {
            message.warning('任务已过期，请重新生成');
            updateEpisode(episode.id, { isGenerating: false, videoTaskStatus: undefined });
          }
        } else {
          // 找不到任务，提示用户重新生成
          message.warning('任务已过期，请重新生成');
          updateEpisode(episode.id, { isGenerating: false, videoTaskStatus: undefined });
        }
      }
    } catch {
      message.error('继续生成失败，请重试');
      updateEpisode(episode.id, { isGenerating: false });
    }
  };

  // 运镜多选变化
  const handleMovementsChange = (checkedValues: string[]) => {
    setShotMovements(checkedValues as CameraMovement[]);
  };

  const handleGenerateFirstFrame = async () => {
    if (!episode.firstFramePrompt?.trim()) {
      message.warning('请先设置首帧提示词');
      return;
    }
    await generateFirstFrame(episode.id);
  };

  const handleGenerateLastFrame = async () => {
    if (!episode.lastFramePrompt?.trim()) {
      message.warning('请先设置尾帧提示词');
      return;
    }
    await generateLastFrame(episode.id);
  };

  // 打开图片预览

  // 预览切换

  // HTML 内容区鼠标事件委托：检测角色/场景/形象照标签 hover，显示 fixed 预览
  const getAssetIdByUrl = (url: string): string | undefined => {
    for (const c of characters) {
      const allImages = [
        ...(c.avatarImages || []),
        ...(c.multiViewImages || []),
        ...(c.fullBodyImages || []),
      ];
      const found = allImages.find((img) => img.imageUrl === url && img.assetId);
      if (found) return found.assetId;
    }
    return undefined;
  };

  const handleHtmlMouseOver = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    // 关键修复：同时识别 [data-hover-image]（有图 pill）和外层 span 上的 [data-hover-type]（无图 pill）
    const tag = (target.closest('[data-hover-image]') || target.closest('[data-hover-type]')) as HTMLElement | null;
    if (tag) {
      const src = tag.dataset.hoverImage || '';
      const name = tag.dataset.hoverName || '';
      const type = (tag.dataset.hoverType || 'role') as 'role' | 'scene' | 'portrait';
      const text = tag.dataset.hoverText || '';
      if (src || text) {
        const rect = tag.getBoundingClientRect();
        setHoverPreview({
          src,
          name,
          type,
          // 关键修复：无图时把文字说明传给 hover 预览，让用户看到"为什么没图"
          text: text || undefined,
          x: rect.left + rect.width / 2,
          y: rect.top,
          assetId: src ? getAssetIdByUrl(src) : undefined,
        });
      }
    }
  };

  const handleHtmlMouseMove = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    // 关键修复：同上，同时识别两种 pill
    const tag = (target.closest('[data-hover-image]') || target.closest('[data-hover-type]')) as HTMLElement | null;
    if (!tag) {
      setHoverPreview(null);
      return;
    }
    const src = tag.dataset.hoverImage || '';
    const name = tag.dataset.hoverName || '';
    const type = (tag.dataset.hoverType || 'role') as 'role' | 'scene' | 'portrait';
    const text = tag.dataset.hoverText || '';
    if (src || text) {
      const rect = tag.getBoundingClientRect();
      setHoverPreview((prev) => {
        const nextX = rect.left + rect.width / 2;
        const nextY = rect.top;
        if (prev && prev.src === src && prev.text === text && prev.x === nextX && prev.y === nextY) return prev;
        return { src, name, type, text: text || undefined, x: nextX, y: nextY, assetId: src ? getAssetIdByUrl(src) : undefined };
      });
    }
  };

  // 处理帧模型变化
  const handleFrameModelChange = (model: string) => {
    updateEpisode(episode.id, { frameModel: model });
  };

  // 处理尾帧模型变化
  const handleLastFrameModelChange = (model: string) => {
    updateEpisode(episode.id, { lastFrameModel: model });
  };

  // 获取当前视频模型的时长配置
  const currentVideoModel = videoModels.find(m => m.id === episode.model);
  const durationConfig = currentVideoModel?.duration;

  // 获取当前项目的画面比例
  const projectAspectRatio = useProjectStore((s) => {
    const project = s.projects.find((p) => p.id === s.currentProjectId);
    return project?.aspectRatio || '16:9';
  });
  
  // 根据画面比例获取对应的 CSS class
  const getAspectRatioClass = (ratio: string): string => {
    switch (ratio) {
      case '9:16':
        return 'aspect-[9/16]';
      case '21:9':
        return 'aspect-[21/9]';
      case '4:3':
        return 'aspect-[4/3]';
      case '1:1':
        return 'aspect-square';
      case '16:9':
      default:
        return 'aspect-video';
    }
  };
  
  const aspectRatioClass = getAspectRatioClass(projectAspectRatio);

  // 计算当前应该显示的视频列表
  const allVideos = useMemo(() => {
    const generatedVideos = episode.generatedVideos || [];
    const list = episode.generatedVideoUrl
      ? [{ url: episode.generatedVideoUrl, sequence: generatedVideos.length + 1, createdAt: new Date().toISOString(), generationMode: episode.videoGenerationMode }, ...generatedVideos]
      : generatedVideos;
    // 占位错串排查:占位出现 2 个视频时,此处打印面板实际拿到的列表——
    // 与 store 快照对比可区分「store 数据错」还是「显示组装错」
    if (list.length > 1) {
      console.log(
        `[EpisodeCard] 多视频占位 episode=${episode.id} title=${episode.title} allVideos=[${list.map((v) => v.url.split('/').pop()).join(' | ')}]`,
      );
    }
    return list;
  }, [episode.generatedVideoUrl, episode.generatedVideos, episode.videoGenerationMode, episode.id, episode.title]);
  
  const [currentVideoIndex, setCurrentVideoIndex] = useState(0);
  
  // 当前显示的视频
  const currentVideo = allVideos[currentVideoIndex] || null;
  
  // 切换视频
  const handlePrevVideo = () => {
    if (allVideos.length <= 1) return;
    setCurrentVideoIndex((prev) => (prev === 0 ? allVideos.length - 1 : prev - 1));
  };
  
  const handleNextVideo = () => {
    if (allVideos.length <= 1) return;
    setCurrentVideoIndex((prev) => (prev === allVideos.length - 1 ? 0 : prev + 1));
  };

  // 处理视频模型变化：走统一入口 applyVideoModelToAllEpisodes——
  // 全局 videoModel + 全部片段 model/时长校正/生成方式回退一次到位(与批量档/移动端同源,
  // 批量提交逐片段读 episode.model,不同步片段会让档位选择静默失效)
  const handleVideoModelChange = (model: string) => {
    applyVideoModelToAllEpisodes(model);
  };

  // 按当前生成模式过滤模型列表（依据模型配置 json 的 supports 字段，禁止硬编码）；
  // 项目片段时长上限为 30s 时，仅保留 model.json 中 duration.max >= 30 的长片段模型
  const currentGenerationMode = episode.videoGenerationMode ?? 'reference_image';
  const episodeMaxDuration = useWorkflowStore((s) => s.episodeMaxDuration) || 15;
  const filteredVideoModels = videoModels.filter((m) => {
    if (m.disabled) return false;
    if (episodeMaxDuration > 15 && ((m as any).duration?.max ?? 15) < episodeMaxDuration) return false;
    if (currentGenerationMode === 'reference_image') {
      return m.supports?.reference_image === true;
    }
    return supportsFirstLastFrameVideo(m.supports);
  });

  // 若当前模型不在过滤后的列表中，自动回退到第一个可用模型；否则保持之前选过的
  const effectiveModelId = filteredVideoModels.some((m) => m.id === episode.model)
    ? episode.model
    : (filteredVideoModels.find((m) => !m.disabled)?.id || videoModels.find((m) => !m.disabled)?.id || '');

  // 衍生片段开关：需要片段列表判断"是否第一个片段"（第一个片段无上一片段可承接，不显示开关）
  const canDerive = useMemo(() => {
    const visible = (episodes || []).filter((e) => !e.deleted);
    return visible.findIndex((e) => e.id === episode.id) > 0;
  }, [episodes, episode.id]);

  // 衍生片段开关切换：关闭时清除衍生注入的首帧图资产，重新开启时将截取最新尾帧
  const handleDerivativeToggle = (checked: boolean) => {
    if (checked) {
      updateEpisode(episode.id, { isDerivative: true });
      // 首帧参考方式：开关打开即预截上一视频尾帧（幂等），下方预览区立即显示尾帧图
      if ((episode.derivativeRefMode ?? 'first_frame') === 'first_frame') {
        void prepareDerivativeFirstFrame(episode.id);
      }
      return;
    }
    const injectedAssetId =
      episode.firstFrameImageAssetId &&
      (scenes || []).some((s) => s.isDerived && s.imageAssetIds?.includes(episode.firstFrameImageAssetId!))
        ? episode.firstFrameImageAssetId
        : undefined;
    if (!injectedAssetId) {
      updateEpisode(episode.id, { isDerivative: false });
      return;
    }
    updateEpisode(episode.id, {
      isDerivative: false,
      firstFrameImageUrl: undefined,
      firstFrameImageAssetId: undefined,
      firstFrameSourceVideoUrl: undefined,
    });
  };

  // 衍生参考方式切换：参考视频=上一视频作视频延长接续；首帧参考=上一视频尾帧作图1首帧参照。
  // 切到首帧参考且开关已打开时立即预截尾帧（幂等），预览区实时显示
  const handleDerivativeRefModeChange = (mode: 'video' | 'first_frame') => {
    updateEpisode(episode.id, { derivativeRefMode: mode });
    if (episode.isDerivative && mode === 'first_frame') {
      void prepareDerivativeFirstFrame(episode.id);
    }
  };

  // 上一可见片段（衍生承接对象）：其视频为参考视频/尾帧截取来源
  const prevVisibleEpisode = useMemo(() => getPrevVisibleEpisode(episodes || [], episode.id), [episodes, episode.id]);
  const prevVideoUrl = prevVisibleEpisode?.generatedVideoUrl || '';
  // 参考方式：缺省 'first_frame'（尾帧参考，片段衍生默认选中；兼容旧数据），显式 'video' 为参考视频
  const derivativeRefMode = episode.derivativeRefMode ?? 'first_frame';

  // 首帧参考「从视频选一帧」弹窗：点击图片打开，保存选帧结果为首帧参照（覆盖默认尾帧）
  const [framePickerOpen, setFramePickerOpen] = useState(false);
  const handleSavePickedFrame = async (timestampSeconds: number): Promise<boolean> => {
    const projectId = useWorkflowStore.getState().currentProjectId;
    if (!projectId || projectId === 'default') {
      message.error('项目上下文无效，无法截取帧');
      return false;
    }
    if (!prevVideoUrl) {
      message.warning('上一个视频还未生成，无法选帧');
      return false;
    }
    const captured = await captureDerivativeFrameAsset(prevVideoUrl, projectId, timestampSeconds);
    if (!captured) return false; // 失败信息已由 helper 提示，弹窗保持打开
    // 覆盖 episode 首帧参照（后续生成/幂等检查均使用该资产；来源记录为当前上一视频 URL，
    // 上一视频重出后幂等检查会判定失效并自动重截——用户手动选帧仅在源视频不变时生效）
    updateEpisode(episode.id, {
      firstFrameImageUrl: captured.url,
      firstFrameImageAssetId: captured.assetId,
      firstFrameSourceVideoUrl: prevVideoUrl,
    });
    message.success('已保存所选帧为首帧参照');
    setFramePickerOpen(false);
    return true;
  };

  // 衍生片段「参考视频」方式：上一片段视频作为视频延长素材（视频1），传入合规对话框与图片一起审查展示
  // （火山官方延长示例直接以公网 URL 提交 reference_video，无需入库）。
  // 「首帧参考」方式不提交上一视频，无需展示延长素材（尾帧图在下方 frameImages 中审核）
  const derivativeVideoInfo = useMemo(() => {
    if (!hasDerivativeFirstFrameRef(episode, scenes)) return undefined;
    if (!isDerivativeVideoRefMode(episode)) return undefined;
    const list = episodes || [];
    const prevEp = getPrevVisibleEpisode(list, episode.id);
    if (!prevEp?.generatedVideoUrl) return undefined;
    const visible = list.filter((e) => !e.deleted);
    const prevIdx = visible.findIndex((e) => e.id === prevEp.id);
    return { url: prevEp.generatedVideoUrl, label: `片段${prevIdx + 1}视频` };
  }, [episode, scenes, episodes]);

  // 处理视频生成方式变化：切换时自动校验并回退模型
  const handleVideoGenerationModeChange = (mode: 'first_last_frame' | 'reference_image') => {
    const nextFiltered = videoModels.filter((m) => {
      if (m.disabled) return false;
      if (episodeMaxDuration > 15 && ((m as any).duration?.max ?? 15) < episodeMaxDuration) return false;
      if (mode === 'reference_image') {
        return m.supports?.reference_image === true;
      }
      return supportsFirstLastFrameVideo(m.supports);
    });
    const nextModelId = nextFiltered.some((m) => m.id === episode.model)
      ? episode.model
      : (nextFiltered.find((m) => !m.disabled)?.id || videoModels.find((m) => !m.disabled)?.id || '');
    const updates: Partial<Episode> = { videoGenerationMode: mode };
    if (nextModelId && nextModelId !== episode.model) {
      updates.model = nextModelId;
      // 同步调整时长范围
      const newModel = videoModels.find((m) => m.id === nextModelId);
      const newDurationConfig = newModel?.duration;
      if (newDurationConfig) {
        let newVideoDuration = episode.videoDuration ?? newDurationConfig.default ?? 5;
        if (newVideoDuration === -1 && !newDurationConfig.allowAuto) {
          newVideoDuration = newDurationConfig.default;
        } else if (
          newVideoDuration !== -1 &&
          (newVideoDuration < newDurationConfig.min || newVideoDuration > newDurationConfig.max)
        ) {
          newVideoDuration = newDurationConfig.default;
        }
        updates.videoDuration = newVideoDuration;
      }
    }
    updateEpisode(episode.id, updates);
  };

  // 处理视频时长变化
  const handleVideoDurationChange = (duration: number) => {
    const min = durationConfig?.min ?? 1;
    const max = durationConfig?.max ?? 15;
    const clamped = Math.min(max, Math.max(min, duration));
    updateEpisode(episode.id, { videoDuration: clamped });
  };

  return (
    <>
    <Card className="bg-bg-secondary border-border rounded-xl overflow-hidden"
      onMouseOver={handleHtmlMouseOver}
      onMouseMove={handleHtmlMouseMove}
    >
      {/* 左右两栏布局 */}
      <div className="flex flex-col lg:flex-row gap-4">
        {/* 左侧：标题、分镜、提示词、按钮 */}
        <div className="flex-1 min-w-0">
          {/* 头部 */}
          <div className="mb-4">
            <div className="group flex items-center justify-between mb-2">
              {isEditingTitle ? (
                <Input
                  value={episode.title}
                  onChange={(e) => handleTitleChange(e.target.value)}
                  onBlur={() => setIsEditingTitle(false)}
                  autoFocus
                  className="text-lg font-semibold bg-bg-tertiary border-border"
                />
              ) : (
                <h4
                  onClick={() => setIsEditingTitle(true)}
                  className="text-lg font-semibold text-text-primary cursor-pointer hover:text-accent-primary transition-colors flex items-center gap-2"
                >
                  {episode.title}
                  <Edit3 size={14} className="opacity-0 group-hover:opacity-100" />
                </h4>
              )}

              <div className="flex items-center gap-1">
                {/* 生成简介（标题右侧）：一句话故事+点选场景/角色 → LLM 生成片段简介 */}
                <Tooltip title="AI 生成片段简介：输入一句话故事，点选场景/角色名辅助">
                  <Button
                    type="text"
                    size="small"
                    icon={<Sparkles size={14} />}
                    className="text-text-muted hover:text-accent-primary"
                    onClick={() => {
                      setSynopsisIdea('');
                      setSynopsisResult('');
                      setSynopsisOpen(true);
                    }}
                  />
                </Tooltip>

                {/* 删除片段（常驻显示在标题/修改按钮后，二次确认后软删除） */}
                <Popconfirm
                  title="确定删除此片段？"
                  description="删除后片段不再显示（数据保留，可恢复）"
                  onConfirm={() => removeEpisode(episode.id)}
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                >
                  <Tooltip title="删除片段">
                    <Button
                      type="text"
                      size="small"
                      icon={<Trash2 size={14} />}
                      className="text-text-muted hover:text-red-500"
                    />
                  </Tooltip>
                </Popconfirm>
              </div>
            </div>

            {isEditingDescription ? (
              <Input.TextArea
                value={descriptionDraft}
                onChange={(e) => setDescriptionDraft(e.target.value)}
                onBlur={saveDescription}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setIsEditingDescription(false);
                }}
                autoFocus
                autoSize={{ minRows: 2, maxRows: 6 }}
                className="text-sm bg-bg-tertiary border-border"
                placeholder="片段简介（80-150字自含概述：场景人物/动作冲突/对白要点/状态变化/结尾定格）"
              />
            ) : (
              <p
                onClick={() => {
                  if (isRegeneratingShots) return;
                  setDescriptionDraft(episode.description || '');
                  setIsEditingDescription(true);
                }}
                className="text-sm text-text-secondary cursor-pointer hover:text-accent-primary transition-colors whitespace-pre-wrap"
                title="点击编辑片段简介"
              >
                {episode.description || '点击填写片段简介'}
                <Edit3 size={13} className="inline ml-1 opacity-40" />
              </p>
            )}
            <div className="mt-2 flex items-center gap-2 flex-wrap">
              <span className="text-xs text-text-muted whitespace-nowrap">文本模型:</span>
              <Select
                value={shotsModel}
                onChange={setShotsModel}
                disabled={isRegeneratingShots}
                options={(textModels || []).map((m) => ({
                  value: m.id,
                  label: (
                    <Tooltip title={m.description}>
                      <span>{m.name}</span>
                    </Tooltip>
                  ),
                  disabled: m.disabled,
                }))}
                size="small" popupMatchSelectWidth={false}
              />
              <EpisodeDeepThinkingSwitch />
              <Button
                size="small"
                icon={<RefreshCw size={13} />}
                loading={isRegeneratingShots}
                disabled={isRegeneratingShots}
                onClick={handleRegenerateShotsClick}
                className="border-border text-text-secondary hover:text-accent-primary hover:border-accent-primary/60"
              >
                {episode.shots?.length ? '重新生成分镜提示词' : '生成分镜提示词'}
              </Button>
            </div>
          </div>

          {/* 片段衔接：衍生片段开关（原位于右侧生成按钮前，迁移至左侧内容区）。
              新建「片段衔接」标题，开关置于标题下方；第 1 个片段无上一片段可承接，不显示。
              开启后生成前自动截上一视频末帧注入分镜1首帧参照，且上一片段未生成时禁止生成 */}
          {canDerive && (
            <div className="mb-4">
              <div className="flex items-center gap-2 mb-2">
                <GitBranch size={14} className="text-text-muted" />
                <span className="text-xs text-text-muted">片段衔接</span>
              </div>
              <div className="flex items-center gap-3 bg-bg-tertiary/50 rounded-lg p-3 border border-border/50 max-md:flex-wrap">
                {/* 衍生参考方式：首帧参考=上一视频尾帧作图1首帧参照（默认）；参考视频=上一视频作视频延长接续 */}
                <Radio.Group
                  size="small"
                  value={derivativeRefMode}
                  onChange={(e) => handleDerivativeRefModeChange(e.target.value as 'video' | 'first_frame')}
                  disabled={episode.isGenerating}
                >
                  <Radio.Button value="first_frame">首帧参考</Radio.Button>
                  <Radio.Button value="video">参考视频</Radio.Button>
                </Radio.Group>
                <Tooltip title="开启后：生成视频时自动以上一片段视频的最后一帧作为本片段分镜1的首帧参照图，实现画面无缝衔接。上一片段必须先生成视频。">
                  <span className="flex items-center gap-1.5 flex-shrink-0">
                    <Switch
                      size="small"
                      checked={!!episode.isDerivative}
                      onChange={handleDerivativeToggle}
                      disabled={episode.isGenerating}
                    />
                    <span className={`text-xs ${episode.isDerivative ? 'text-accent-primary' : 'text-text-secondary'}`}>
                      衍生片段
                    </span>
                  </span>
                </Tooltip>
                <span className="text-xs text-text-muted">
                  {derivativeRefMode === 'video'
                    ? '开启后生成视频时自动承接上一片段视频，画面无缝衔接'
                    : '开启后以 上一片段视频的尾帧 作为本片段首帧参照'}
                </span>
              </div>
              {/* 参考预览：参考视频显示上一片段视频；首帧参考显示上一视频尾帧图；上一视频未生成给出提示 */}
              {episode.isDerivative && (
                <div className="mt-2 bg-bg-tertiary/50 rounded-lg p-3 border border-border/50">
                  {!prevVideoUrl ? (
                    <p className="text-xs text-text-muted">上一个视频还未生成</p>
                  ) : derivativeRefMode === 'video' ? (
                    <div className="flex items-start gap-3 max-md:flex-col">
                      <video
                        key={prevVideoUrl}
                        src={prevVideoUrl}
                        controls
                        className="w-full max-w-[280px] rounded-lg bg-black flex-shrink-0"
                      />
                      <p className="text-xs text-text-muted">
                        {currentGenerationMode === 'reference_image'
                          ? '上一片段视频将作为「视频1」提交，模型从上一视频结尾无缝接续生成'
                          : '当前为首尾帧生成模式：衍生承接表现为上一视频尾帧作为本片段首帧图（不提交视频1）'}
                      </p>
                    </div>
                  ) : episode.firstFrameImageUrl ? (
                    <div className="flex items-start gap-3 max-md:flex-col">
                      {/* 点击可从上一视频中另选一帧替换默认尾帧 */}
                      <Tooltip title="点击从上一视频中选择一帧">
                        <button
                          type="button"
                          onClick={() => setFramePickerOpen(true)}
                          className="flex-shrink-0 p-0 border-0 bg-transparent cursor-pointer rounded-lg overflow-hidden group"
                        >
                          <img
                            src={episode.firstFrameImageUrl}
                            alt="上一片段视频尾帧"
                            className="w-full max-w-[280px] rounded-lg object-contain block group-hover:opacity-80 transition-opacity"
                          />
                        </button>
                      </Tooltip>
                      <p className="text-xs text-text-muted">
                        {currentGenerationMode === 'reference_image'
                          ? '上一片段视频的尾帧将作为图1首帧参照提交，锚定本片段起始画面（点击图片可另选一帧）'
                          : '上一片段视频的尾帧将作为本片段首帧图提交（点击图片可另选一帧）'}
                      </p>
                    </div>
                  ) : (
                    <p className="text-xs text-text-muted">
                      上一视频尾帧尚未截取，点击「生成视频」时将自动截取
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 生成方式 Tabs */}
          <Tabs
            activeKey={currentGenerationMode}
            defaultActiveKey="reference_image"
            onChange={(key) => handleVideoGenerationModeChange(key as 'first_last_frame' | 'reference_image')}
            type="card"
            size="small"
            className="mb-4 episode-generation-tabs"
            items={[
              {
                key: 'reference_image',
                label: '全能参考生成',
                children: (
                  <EpisodeShotListSection
                    episode={episode}
                    shots={shots}
                    totalDuration={totalDuration}
                    remainingDuration={remainingDuration}
                    aspectRatioClass={aspectRatioClass}
                    characters={characters}
                    scenes={scenes}
                    openShotModal={openShotModal}
                    openImagePreview={openImagePreview}
                    handlePromptClick={handlePromptClick}
                    handleGenerateShotReference={handleGenerateShotReference}
                    handleDeleteShot={handleDeleteShot}
                    updateEpisode={updateEpisode}
                    sanitizeHtml={sanitizeHtml}
                  />
                ),
              },
              {
                key: 'first_last_frame',
                label: '首尾帧生成',
                children: (
                  <EpisodeFirstLastFrameSection
                    episode={episode}
                    aspectRatioClass={aspectRatioClass}
                    imageModels={imageModels}
                    characters={characters}
                    scenes={scenes}
                    handleFrameModelChange={handleFrameModelChange}
                    handleLastFrameModelChange={handleLastFrameModelChange}
                    openFirstFrameModal={openFirstFrameModal}
                    openLastFrameModal={openLastFrameModal}
                    openFirstLastFramePromptModal={openFirstLastFramePromptModal}
                    handleGenerateFirstFrame={handleGenerateFirstFrame}
                    handleGenerateLastFrame={handleGenerateLastFrame}
                    openImagePreview={openImagePreview}
                    handlePromptClick={handlePromptClick}
                    sanitizeHtml={sanitizeHtml}
                  />
                ),
              },
            ]}
          />

        </div>

        {/* 右侧：视频预览区 + 生成方式选择和生成按钮 */}
        <EpisodeCardVideoPanel
          episode={episode}
          aspectRatioClass={aspectRatioClass}
          currentVideo={currentVideo}
          allVideos={allVideos}
          currentVideoIndex={currentVideoIndex}
          handlePrevVideo={handlePrevVideo}
          handleNextVideo={handleNextVideo}
          currentGenerationMode={currentGenerationMode}
          durationConfig={durationConfig}
          handleVideoDurationChange={handleVideoDurationChange}
          effectiveModelId={effectiveModelId}
          filteredVideoModels={filteredVideoModels}
          handleVideoModelChange={handleVideoModelChange}
          totalDuration={totalDuration}
          handleGenerate={handleGenerate}
          handleRetryGenerate={handleRetryGenerate}
          videoModels={videoModels}
          updateEpisode={updateEpisode}
        />
      </div>

      {/* 视频提示词编辑弹窗已移除 */}

      {/* 首尾帧视频提示词编辑弹窗 */}
      <PromptEditModal
        title="编辑首尾帧视频提示词"
        open={isEditingFirstLastFramePrompt}
        value={firstLastFrameVideoPromptValue}
        onChange={setFirstLastFrameVideoPromptValue}
        onOk={handleFirstLastFramePromptConfirm}
        onCancel={handleFirstLastFramePromptCancel}
        characters={characters}
        currentEpisodeNumber={currentEpisodeNumber ?? 1}
        scenes={scenes}
        placeholder="描述首尾帧视频生成的内容..."
        plainText
      />

      {/* 首帧提示词编辑弹窗 */}
      <PromptEditModal
        title="编辑首帧提示词"
        open={isEditingFirstFrame}
        value={firstFramePromptValue}
        onChange={setFirstFramePromptValue}
        onOk={handleFirstFrameConfirm}
        onCancel={handleFirstFrameCancel}
        characters={characters}
        currentEpisodeNumber={currentEpisodeNumber ?? 1}
        scenes={scenes}
        referenceAssets={propAssets}
        placeholder="描述视频首帧画面内容，输入 @ 插入角色，输入 # 插入场景，输入 ! 引用道具..."
        withLabel
      />

      {/* 尾帧提示词编辑弹窗 */}
      <PromptEditModal
        title="编辑尾帧提示词"
        open={isEditingLastFrame}
        value={lastFramePromptValue}
        onChange={setLastFramePromptValue}
        onOk={handleLastFrameConfirm}
        onCancel={handleLastFrameCancel}
        characters={characters}
        currentEpisodeNumber={currentEpisodeNumber ?? 1}
        scenes={scenes}
        referenceAssets={propAssets}
        placeholder="描述视频尾帧画面内容，输入 @ 插入角色，输入 # 插入场景，输入 ! 引用道具..."
        withLabel
      />

      {/* 分镜编辑弹窗 */}
      <ShotEditModal
        open={isAddingShot}
        editingShot={editingShot}
        remainingDuration={remainingDuration}
        shotDuration={shotDuration}
        setShotDuration={setShotDuration}
        shotMovements={shotMovements}
        handleMovementsChange={handleMovementsChange}
        shotType={shotType}
        setShotType={setShotType}
        shotAngle={shotAngle}
        setShotAngle={setShotAngle}
        shotLighting={shotLighting}
        setShotLighting={setShotLighting}
        shotMood={shotMood}
        setShotMood={setShotMood}
        shotPrompt={shotPrompt}
        setShotPrompt={setShotPrompt}
        shotReferencePrompt={shotReferencePrompt}
        setShotReferencePrompt={setShotReferencePrompt}
        shotReferenceAssets={shotReferenceAssets}
        setShotReferenceAssets={setShotReferenceAssets}
        characters={characters}
        currentEpisodeNumber={currentEpisodeNumber ?? 1}
        scenes={scenes}
        propAssets={propAssets}
        onSave={handleSaveShot}
        onCancel={() => {
          setIsAddingShot(false);
          setShotPrompt('');
          setShotReferencePrompt('');
          setShotReferenceAssets([]);
        }}
        sanitizeHtml={sanitizeHtml}
      />

      {/* AI 生成片段简介弹窗：一句话故事+点选场景/角色名 → LLM 生成 80-150 字简介，预览可编辑后应用 */}
      <Modal
        open={synopsisOpen}
        title={
          <span className="flex items-center gap-2">
            <Sparkles size={16} className="text-accent-primary" />
            AI 生成片段简介
          </span>
        }
        onCancel={() => setSynopsisOpen(false)}
        width={640}
        footer={
          <div className="flex justify-between items-center">
            <span className="text-xs text-text-muted">
              {synopsisResult ? '生成结果可编辑，确认后回填片段简介' : '生成后可编辑再应用'}
            </span>
            <div className="flex gap-2">
              <Button onClick={() => setSynopsisOpen(false)}>取消</Button>
              <Button
                type="primary"
                icon={<Sparkles size={13} />}
                loading={isGeneratingSynopsis}
                onClick={handleGenerateSynopsis}
              >
                生成简介
              </Button>
              <Button
                type="primary"
                disabled={!synopsisResult.trim() || isGeneratingSynopsis}
                onClick={handleApplySynopsis}
              >
                应用到片段简介
              </Button>
            </div>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          {/* 文本模型选择（与分镜重生成同款下拉） */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-text-muted whitespace-nowrap">文本模型:</span>
            <Select
              value={synopsisModel}
              onChange={setSynopsisModel}
              disabled={isGeneratingSynopsis}
              options={(textModels || []).map((m) => ({
                value: m.id,
                label: (
                  <Tooltip title={m.description}>
                    <span>{m.name}</span>
                  </Tooltip>
                ),
                disabled: m.disabled,
              }))}
              size="small"
              popupMatchSelectWidth={false}
              className="min-w-40"
            />
          </div>

          {/* 场景清单（点击名称追加到输入框） */}
          <div>
            <div className="text-xs text-text-muted mb-1">场景（点击名称填入描述）:</div>
            <div className="flex flex-wrap gap-1">
              {synopsisSceneOptions.length > 0 ? (
                synopsisSceneOptions.map((s) => (
                  <Tag
                    key={s.id}
                    className="cursor-pointer"
                    onClick={() => appendSynopsisName(s.name)}
                  >
                    {s.name}
                  </Tag>
                ))
              ) : (
                <span className="text-xs text-text-muted">暂无场景</span>
              )}
            </div>
          </div>

          {/* 角色清单（点击名称追加到输入框） */}
          <div>
            <div className="text-xs text-text-muted mb-1">角色（点击名称填入描述）:</div>
            <div className="flex flex-wrap gap-1">
              {synopsisCharacterOptions.length > 0 ? (
                synopsisCharacterOptions.map((c) => (
                  <Tag
                    key={c.id}
                    className="cursor-pointer"
                    onClick={() => appendSynopsisName(c.name)}
                  >
                    {c.name}
                  </Tag>
                ))
              ) : (
                <span className="text-xs text-text-muted">暂无角色</span>
              )}
            </div>
          </div>

          {/* 一句话故事描述 */}
          <div>
            <div className="text-xs text-text-muted mb-1">一句话故事描述:</div>
            <Input.TextArea
              value={synopsisIdea}
              onChange={(e) => setSynopsisIdea(e.target.value)}
              autoSize={{ minRows: 2, maxRows: 4 }}
              className="bg-bg-tertiary border-border"
              placeholder="例：林宸在赌场用灌铅骰子反杀王管事，赢回苏家老宅（可点击上方场景/角色名辅助）"
              disabled={isGeneratingSynopsis}
            />
          </div>

          {/* 生成结果（可编辑） */}
          {synopsisResult && (
            <div>
              <div className="text-xs text-text-muted mb-1">
                生成结果（可编辑，{synopsisResult.length} 字）:
              </div>
              <Input.TextArea
                value={synopsisResult}
                onChange={(e) => setSynopsisResult(e.target.value)}
                autoSize={{ minRows: 3, maxRows: 8 }}
                className="bg-bg-tertiary border-border"
              />
            </div>
          )}
        </div>
      </Modal>
    </Card>

    {/* 角色/场景/形象照 hover 预览 */}
    <HoverImagePreview preview={hoverPreview} />

    {/* 图片预览模态框 */}
    <ImagePreviewModal
      isOpen={previewModalOpen}
      images={previewImages}
      currentIndex={previewCurrentIndex}
      onClose={() => setPreviewModalOpen(false)}
      onPrev={handlePreviewPrev}
      onNext={handlePreviewNext}
      title={previewTitle}
    />

    {/* 首帧参考选帧弹窗：内嵌上一片段视频，拖动定位后保存所选帧 */}
    <VideoFramePickerModal
      open={framePickerOpen}
      videoUrl={prevVideoUrl}
      onCancel={() => setFramePickerOpen(false)}
      onSave={handleSavePickedFrame}
    />

    {/* 视频合规检查对话框 */}
    <VideoComplianceDialog
      open={complianceDialogOpen}
      onClose={() => setComplianceDialogOpen(false)}
      onConfirm={handleComplianceConfirm}
      onCheckComplete={handleCheckComplete}
      characters={
        episode.videoGenerationMode === 'first_last_frame'
          ? []
          : filterCharacterPortraitsByEpisode(characters, currentEpisodeNumber ?? 1).map((char) => ({
              ...char,
              avatarImages: char.avatarImages,
              multiViewImages: char.multiViewImages,
              fullBodyImages: char.fullBodyImages,
            }))
      }
      // 单张形象照选图（2026-11-27 合规口径升级，取消头像送审）：
      // 与参考装配同源（override→本集第一张→多视图托底），审的图 = 提交的图
      pickCharacterPortrait={(char) =>
        pickCharacterCompliancePortrait(char, {
          portraitOverrides: episode.portraitOverrides,
          unfilteredCharacters: characters,
          currentEpisodeNumber: currentEpisodeNumber ?? 1,
        })
      }
      scenes={
        episode.videoGenerationMode === 'first_last_frame'
          ? undefined
          : [] // 衍生场景尾帧图已不作为参考图提交，无需在对话框展示/入库
      }
      frameImages={
        episode.videoGenerationMode === 'first_last_frame'
          ? [
              { imageUrl: episode.firstFrameImageUrl, assetKey: episode.firstFrameImageAssetId, imageName: '首帧' },
              { imageUrl: episode.lastFrameImageUrl, assetKey: episode.lastFrameImageAssetId, imageName: '尾帧' },
            ].filter(
              (f): f is { imageUrl: string; assetKey: string; imageName: string } =>
                !!f.imageUrl && !!f.assetKey,
            )
          : episode.isDerivative && (episode.derivativeRefMode ?? 'first_frame') === 'first_frame' && episode.firstFrameImageUrl
            ? // 衍生「首帧参考」方式：尾帧图作图1提交，送审并持久化合规结果（assetKey=尾帧资产ID）
              [{
                imageUrl: episode.firstFrameImageUrl,
                assetKey: episode.firstFrameImageAssetId,
                imageName: '衍生首帧（上一视频尾帧）',
              }].filter(
                (f): f is { imageUrl: string; assetKey: string; imageName: string } =>
                  !!f.imageUrl && !!f.assetKey,
              )
            : undefined
      }
      episodeId={episode.id}
      derivativeVideo={derivativeVideoInfo}
      shotRefImages={
        episode.videoGenerationMode === 'first_last_frame' ? undefined : usedShotRefImages
      }
      shotPrompts={
        episode.videoGenerationMode === 'first_last_frame'
          ? [
              episode.firstFramePrompt,
              episode.lastFramePrompt,
              episode.firstLastFrameVideoPrompt,
              episode.videoPrompt,
            ].filter((p): p is string => !!p)
          : [
              ...(episode.shots?.map(s => s.prompt) || []),
              episode.videoPrompt,
            ].filter((p): p is string => !!p)
      }
    />
    </>
  );
};
