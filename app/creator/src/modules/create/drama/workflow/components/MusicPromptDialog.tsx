import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Select, Spin, Switch, Tooltip } from 'antd';
import { Music4, Sparkles, Wand2, Loader2, Brain, ListMusic, ShieldAlert } from 'lucide-react';
import { useWorkflowStore } from '../stores/workflowStore';
import { saveProjectData } from '../stores/workflowStore.sync.save';
import { TEXT_MODELS } from '@/shared/types/index';
import { useAgentTypes } from '../hooks/useAgentTypes';
import { useGenres } from '../hooks/useGenres';
import { isAncientChinaContext } from '../utils/musicStyleGuard';
import {
  generateMusicApi,
  generateMusicPromptsApi,
  generateMusicPromptsStreamApi,
  getMusicModelsApi,
  getMusicPromptTypesApi,
  getMusicTaskApi,
  type GeneratedMusic,
  type MusicDirection,
  type MusicModel,
  type MusicPromptItem,
  type MusicPromptType,
} from '../api/musicApi';
import { getJobStatusApi } from '../api/aiJobApi';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { message } from '@/shared/utils/message';

interface MusicPromptDialogProps {
  open: boolean;
  onClose: () => void;
}

/** 创作模式 id → 展示名（与 ScriptInput 的模式选择保持同一口径） */
const CREATION_MODE_NAMES: Record<string, string> = {
  drama: '付费短剧',
  story: '故事短片',
  mood: '氛围情绪短片',
};

/** 单条配乐的生成状态 */
interface TypeState {
  /** 基调提示词（该类型在本剧中的基调定位，可编辑） */
  basis: string;
  /** 音乐提示词（在基调之上的具体化，可编辑） */
  prompt: string;
  /** 是否正在生成音乐 */
  generating?: boolean;
  /** 生成成功的音频地址 */
  audioUrl?: string;
  /** 已存入项目音频库（避免重复入库） */
  saved?: boolean;
  /** 生成失败原因 */
  error?: string;
}

/** 批量生成时的任务句柄 */
interface PendingMusicJob {
  typeId: string;
  jobId?: string;
  taskId?: string;
}

/** 「无可用剧本模型」占位 id（模型列表尚未加载完成时 store 的初值） */
const NO_TEXT_MODEL_ID = TEXT_MODELS[0]?.id || 'no-text-model';

/** 是否为占位模型（未真正选定） */
const isPlaceholderModel = (id?: string): boolean => !id || id === NO_TEXT_MODEL_ID;

/**
 * 音乐任务轮询间隔（毫秒）
 *
 * 取 9s 而非 3s：批量 9 条配乐时每轮要查 9 个任务状态，间隔太短会撞全局限流
 * （100 请求/60s），表现为任务"轮询失败/看起来卡住"。后端音乐链路已单独放宽限流，
 * 这里是第二道保险（同时降低无谓请求）。
 */
const BATCH_POLL_INTERVAL = 9000;
/** 批量生成轮询总上限（毫秒） */
const BATCH_POLL_TIMEOUT = 20 * 60 * 1000;

/**
 * 音乐配乐弹窗
 *
 * 展示当前创作信息（创作模式 / 剧本类型 / 电影风格 / 子风格 / 画风 / 故事梗概），
 * 一键生成短剧所需的**全部类型配乐提示词**（每类一个可编辑输入框），
 * 并可用系统当前支持的音乐模型逐类或批量生成音乐；生成的音乐自动存入项目音频库。
 */
export const MusicPromptDialog: React.FC<MusicPromptDialogProps> = ({
  open,
  onClose,
}) => {
  // 逐字段订阅（避免整店订阅导致每次状态变更都重渲染本弹窗）
  const creationMode = useWorkflowStore((s) => s.creationMode);
  const genre = useWorkflowStore((s) => s.genre);
  const agentType = useWorkflowStore((s) => s.agentType);
  const subStyle = useWorkflowStore((s) => s.subStyle);
  const artStyle = useWorkflowStore((s) => s.artStyle);
  const summary = useWorkflowStore((s) => s.summary);
  const era = useWorkflowStore((s) => s.era);
  const episodes = useWorkflowStore((s) => s.episodes);
  const script = useWorkflowStore((s) => s.script);
  /** 项目级音乐提示词（刷新/切项目后仍能恢复提示词与已生成的配乐） */
  const musicPrompts = useWorkflowStore((s) => s.musicPrompts);
  const storeTextModel = useWorkflowStore((s) => s.textModel);
  const textModels = useWorkflowStore((s) => s.textModels);

  const { agentTypes } = useAgentTypes();
  const { genres } = useGenres();

  /** 配乐类型目录（后端下发，前端不硬编码） */
  const [types, setTypes] = useState<MusicPromptType[]>([]);
  /** 各类型的提示词与生成状态 */
  const [typeStates, setTypeStates] = useState<Record<string, TypeState>>({});
  /** 本剧统一的音乐基调（时代/国别/题材对齐后的总纲，可编辑后重新生成） */
  const [styleAxis, setStyleAxis] = useState('');
  /** 本剧音乐参数建议（调性/速度/语言）——与提示词同源，避免刺耳 */
  const [musicDirection, setMusicDirection] = useState<MusicDirection>({});
  /**
   * 音乐时长（秒）
   *
   * ACE-Step 的 LLM 音频码规划长度有限：时长越长，尾部越容易退化成无结构噪声
   * （听感"后面是忙音"）。默认 30 秒（官方主用例），60 秒可选。
   */
  const [musicDuration, setMusicDuration] = useState<number>(30);
  /** 可用音乐模型 */
  const [models, setModels] = useState<MusicModel[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>('');
  /** 生成音乐提示词所用的文本模型（默认跟随项目剧本模型，不改项目设置） */
  const [promptModel, setPromptModel] = useState<string>('');
  /** 深度思考开关（仅推理模型可用） */
  const [deepThinking, setDeepThinking] = useState(false);
  /** 深度思考过程（流式增量） */
  const [reasoningLog, setReasoningLog] = useState('');
  const [showReasoning, setShowReasoning] = useState(false);
  /** 是否正在生成音乐提示词 */
  const [generatingPrompts, setGeneratingPrompts] = useState(false);
  /** 是否正在批量生成音乐 */
  const [batchGenerating, setBatchGenerating] = useState(false);
  const [loadingTypes, setLoadingTypes] = useState(false);
  /** 类型/模型已加载标记（失败时复位，下次打开可重试） */
  const loadedRef = useRef(false);

  // 打开时拉取类型目录与音乐模型（成功一次后不再重复拉取；失败允许重开重试）
  useEffect(() => {
    if (!open || loadedRef.current) return;
    loadedRef.current = true;
    let cancelled = false;
    setLoadingTypes(true);
    (async () => {
      try {
        const [typeRes, modelRes] = await Promise.all([
          getMusicPromptTypesApi(),
          getMusicModelsApi().catch(() => null),
        ]);
        if (cancelled) return;
        const list =
          typeRes.success && typeRes.data?.types ? typeRes.data.types : [];
        setTypes(list);
        setTypeStates((prev) => {
          const next = { ...prev };
          for (const t of list) {
            if (!next[t.id]) next[t.id] = { basis: '', prompt: '' };
          }
          return next;
        });
        const modelList =
          modelRes?.success && modelRes.data?.models ? modelRes.data.models : [];
        setModels(modelList);
        if (modelList.length > 0) {
          setSelectedModel((prev) => prev || modelList[0].id);
        }
        // 文本模型默认跟随项目剧本模型（占位模型不算已选）
        setPromptModel((prev) =>
          isPlaceholderModel(prev) ? storeTextModel || '' : prev,
        );
      } catch (e) {
        loadedRef.current = false;
        console.error('[MusicPromptDialog] 加载配乐类型失败:', e);
        message.error('加载配乐类型失败');
      } finally {
        if (!cancelled) setLoadingTypes(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, storeTextModel]);

  // 打开弹窗时从项目数据恢复已生成的提示词/基调/配乐（刷新后不丢）
  const restoredRef = useRef(false);
  const restoredProjectRef = useRef<string>('');
  useEffect(() => {
    const pid = useWorkflowStore.getState().currentProjectId || '';
    // 切项目时允许重新恢复（组件常驻，不会因打开弹窗而重建）
    if (restoredProjectRef.current && restoredProjectRef.current !== pid) {
      restoredRef.current = false;
    }
    restoredProjectRef.current = pid;
    if (!open || restoredRef.current) return;
    restoredRef.current = true;
    const saved = useWorkflowStore.getState().musicPrompts;
    if (!saved) return;
    if (saved.styleAxis) setStyleAxis(saved.styleAxis);
    if (saved.music) setMusicDirection(saved.music);
    const items = Array.isArray(saved.items) ? saved.items : [];
    if (items.length === 0) return;
    setTypeStates((prev) => {
      const next = { ...prev };
      for (const it of items) {
        next[it.id] = {
          ...(next[it.id] || { basis: '', prompt: '' }),
          basis: it.basis || '',
          prompt: it.prompt || '',
          audioUrl: it.audioUrl,
          saved: !!it.audioUrl,
        };
      }
      return next;
    });
  }, [open]);

  /** 当前选中的文本模型是否为推理模型（配置源判定，不按模型名推断） */
  const promptModelSupportsDeep = useMemo(
    () =>
      (textModels || []).find((m) => m.id === promptModel)?.reasoning === true,
    [textModels, promptModel],
  );

  // 项目剧本模型晚于弹窗加载到达时补上默认文本模型（用户手动选过则不再覆盖）
  useEffect(() => {
    if (isPlaceholderModel(promptModel) && !isPlaceholderModel(storeTextModel)) {
      setPromptModel(storeTextModel);
    }
  }, [promptModel, storeTextModel]);

  /** 创作信息展示名（id → 名称） */
  const creationInfo = useMemo(() => {
    const agent = agentTypes.find((t) => t.id === agentType);
    const sub = agent?.subStyles?.find((s) => s.id === subStyle);
    const art = agent?.artStyles?.find((a) => a.id === artStyle);
    const genreItem = genres.find((g) => g.id === genre);
    return {
      creationMode: CREATION_MODE_NAMES[creationMode] || creationMode || '未选择',
      genre: genreItem?.name || genre || '未选择',
      agentType: agent?.name || agentType || '未选择',
      subStyle: sub?.name || subStyle || '未选择',
      artStyle: art?.name || artStyle || '未选择',
      // 历史时代 / 国别地域：来自故事背景（era），缺失时由模型从梗概推断
      eraName: era?.name || '未设置',
      eraYear: era?.year || '',
      eraLocation: era?.location || '未设置',
      eraCulture: era?.culturalFeatures || '',
      eraSocial: era?.socialBackground || '',
    };
  }, [
    agentTypes,
    genres,
    creationMode,
    genre,
    agentType,
    subStyle,
    artStyle,
    era,
  ]);

  /** 是否为「中国古代」题材（故事背景优先，梗概兜底） */
  const isAncientChina = useMemo(
    () =>
      isAncientChinaContext({
        // 故事背景（era）——剧本分解产出，判定优先级最高
        era: {
          name: creationInfo.eraName,
          year: creationInfo.eraYear,
          location: creationInfo.eraLocation,
          culture: creationInfo.eraCulture,
          social: creationInfo.eraSocial,
        },
        // 兜底：剧本类型/风格/梗概
        fallback: {
          genre: creationInfo.genre,
          agentType: creationInfo.agentType,
          subStyle: creationInfo.subStyle,
          artStyle: creationInfo.artStyle,
          summary,
        },
      }),
    [creationInfo, summary],
  );

    /**
   * 本集剧情节拍清单（片段标题 + 简介）——配乐要贴这些具体戏写，不能套通用桥段
   * 只取本集未软删除的片段；每条简介截断，单条与总量都限长（避免提示词过长）
   */
  const buildPlotBeats = useMemo(() => {
  const list = (episodes || []).filter((e: any) => !e?.deleted);
  if (list.length === 0) return '';
    const lines: string[] = [];
    let total = 0;
    for (const ep of list) {
      const title = (ep?.title || '').trim();
      const desc = (ep?.description || '').trim().replace(/\s+/g, ' ').slice(0, 70);
      const line = `- ${title}${desc ? `：${desc}` : ''}`;
      if (total + line.length > 2200) break;
      lines.push(line);
      total += line.length;
    }
    return lines.join('\n');
  }, [episodes]);

  /** 本集剧本正文摘录（截断，供模型读具体对白/动作） */
  const scriptExcerpt = useMemo(() => {
    const text = (script || '').trim();
    if (!text) return '';
    return text.length > 1800 ? `${text.slice(0, 1800)}…` : text;
  }, [script]);

  /** 更新某个类型的音乐提示词（并落库，刷新后保留） */
  const updatePrompt = useCallback((id: string, value: string) => {
    setTypeStates((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || { basis: '', prompt: '' }), prompt: value },
    }));
    useWorkflowStore.getState().updateMusicPrompt(id, { prompt: value });
  }, []);

  /** 更新某个类型的基调提示词（并落库，刷新后保留） */
  const updateBasis = useCallback((id: string, value: string) => {
    setTypeStates((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || { basis: '', prompt: '' }), basis: value },
    }));
    useWorkflowStore.getState().updateMusicPrompt(id, { basis: value });
  }, []);

  /** 把生成的提示词写回输入框（并落到项目数据，刷新后不丢） */
  const applyPrompts = useCallback((list: MusicPromptItem[]) => {
    setTypeStates((prev) => {
      const next = { ...prev };
      for (const p of list) {
        next[p.id] = {
          ...(next[p.id] || { basis: '', prompt: '' }),
          basis: p.basis || '',
          prompt: p.prompt,
          audioUrl: undefined,
          saved: false,
          error: undefined,
        };
      }
      return next;
    });
    // 落库：项目级 musicPrompts
    // 提示词没变的类型保留已生成的音频；变了才清掉（避免错配）
    const prevItems = new Map(
      (useWorkflowStore.getState().musicPrompts?.items || []).map((i) => [i.id, i]),
    );
    useWorkflowStore.getState().setMusicPrompts({
      styleAxis: useWorkflowStore.getState().musicPrompts?.styleAxis || '',
      items: list.map((p) => {
        const prev = prevItems.get(p.id);
        const same = !!prev && prev.prompt === p.prompt && prev.basis === (p.basis || '');
        return {
          id: p.id,
          name: p.name,
          basis: p.basis || '',
          prompt: p.prompt,
          audioUrl: same ? prev!.audioUrl : undefined,
          coverUrl: same ? prev!.coverUrl : undefined,
          duration: same ? prev!.duration : undefined,
          title: same ? prev!.title : undefined,
          updatedAt: Date.now(),
        };
      }),
    });
  }, []);

  /** 把音乐基调写回项目数据（刷新后保留） */
  const persistStyleAxis = useCallback((axis: string) => {
    const st = useWorkflowStore.getState();
    st.setMusicPrompts({
      styleAxis: axis,
      items: st.musicPrompts?.items || [],
    });
  }, []);

  /** 把音乐参数建议写回项目数据（刷新后保留） */
  const persistMusicDirection = useCallback((music: MusicDirection) => {
    const st = useWorkflowStore.getState();
    st.setMusicPrompts({
      styleAxis: st.musicPrompts?.styleAxis || '',
      music,
      items: st.musicPrompts?.items || [],
    });
  }, []);
  const handleGeneratePrompts = useCallback(async () => {
    if (generatingPrompts) return;
    const body = {
      model: promptModel || undefined,
      creationMode: creationInfo.creationMode,
      genre: creationInfo.genre,
      agentType: creationInfo.agentType,
      subStyle: creationInfo.subStyle,
      artStyle: creationInfo.artStyle,
      summary: summary || '',
      eraName: creationInfo.eraName,
      eraYear: creationInfo.eraYear,
      eraLocation: creationInfo.eraLocation,
      eraCulture: creationInfo.eraCulture,
      eraSocial: creationInfo.eraSocial,
      // 用户编辑过的基调回传，模型必须严格遵循
      styleAxis: styleAxis || undefined,
      // 本集剧情节拍 + 剧本摘录：配乐要贴这些具体戏写，不套通用桥段
      plotBeats: buildPlotBeats || undefined,
      scriptExcerpt: scriptExcerpt || undefined,
    };
    setGeneratingPrompts(true);
    setReasoningLog('');

    // 记入历史任务（任务抽屉可见，刷新后从后端历史恢复）
    const taskId = useTaskQueueStore.getState().addTask({
      type: 'music-prompt-generate',
      name: '生成音乐提示词',
      status: 'running',
      prompt: `${creationInfo.genre} / ${creationInfo.agentType} / ${creationInfo.eraName}`,
      modelVariant: promptModel || undefined,
      metadata: {
        projectType: 'drama',
        projectId: useWorkflowStore.getState().currentProjectId || undefined,
        styleAxis: styleAxis || undefined,
      },
    });

    try {
      if (deepThinking && promptModelSupportsDeep) {
        // 深度思考：SSE 流式，思考过程逐行展示
        setShowReasoning(true);
        await generateMusicPromptsStreamApi(body, {
          onEvent: (ev) => {
            if (ev.type === 'reasoning') {
              setReasoningLog((prev) => prev + ev.delta);
            } else if (ev.type === 'done') {
              applyPrompts(ev.prompts || []);
              if (ev.styleAxis) {
                setStyleAxis(ev.styleAxis);
                persistStyleAxis(ev.styleAxis);
              }
              if (ev.music) {
                setMusicDirection(ev.music);
                persistMusicDirection(ev.music);
              }
              useTaskQueueStore.getState().completeTask(taskId, {
                styleAxis: ev.styleAxis,
                prompts: ev.prompts || [],
              });
              message.success(`已生成 ${ev.prompts?.length || 0} 类音乐提示词`);
            } else if (ev.type === 'error') {
              useTaskQueueStore.getState().failTask(taskId, ev.message || '生成音乐提示词失败');
              message.error(ev.message || '生成音乐提示词失败');
            }
          },
          onError: (e) => {
            console.error('[MusicPromptDialog] 深度思考生成失败:', e);
            useTaskQueueStore.getState().failTask(taskId, e?.message || '生成音乐提示词失败');
            message.error(e?.message || '生成音乐提示词失败');
          },
        });
      } else {
        const res = await generateMusicPromptsApi(body);
        if (!res.success || !res.data?.prompts?.length) {
          useTaskQueueStore.getState().failTask(taskId, res.message || '生成音乐提示词失败');
          message.error(res.message || '生成音乐提示词失败');
          return;
        }
        applyPrompts(res.data.prompts);
        if (res.data.styleAxis) {
          setStyleAxis(res.data.styleAxis);
          persistStyleAxis(res.data.styleAxis);
        }
        if (res.data.music) {
          setMusicDirection(res.data.music);
          persistMusicDirection(res.data.music);
        }
        useTaskQueueStore.getState().completeTask(taskId, {
          styleAxis: res.data.styleAxis,
          prompts: res.data.prompts,
        });
        message.success(`已生成 ${res.data.prompts.length} 类音乐提示词`);
      }
    } catch (e: any) {
      console.error('[MusicPromptDialog] 生成音乐提示词失败:', e);
      useTaskQueueStore.getState().failTask(taskId, e?.message || '生成音乐提示词失败');
      message.error(e?.message || '生成音乐提示词失败');
    } finally {
      setGeneratingPrompts(false);
    }
  }, [
    generatingPrompts,
    promptModel,
    deepThinking,
    promptModelSupportsDeep,
    creationInfo,
    summary,
    styleAxis,
    buildPlotBeats,
    scriptExcerpt,
    applyPrompts,
  ]);

  /**
   * 把生成的音乐存入项目音频库（项目级 audioAssets，随项目落库/导出）
   */
  const saveToProjectLibrary = useCallback(
    async (music: GeneratedMusic, typeName: string) => {
      const state = useWorkflowStore.getState();
      if (!state.currentProjectId || state.currentProjectId === 'default') {
        return;
      }
      try {
        state.addAudioAsset({
          id: `music-${music.id}`,
          title: `${typeName}·${music.title || 'AI配乐'}`,
          audioUrl: music.audioUrl,
          coverUrl: music.coverUrl,
          duration: music.duration,
          source: 'library',
        });
        // 落库：项目级字段 audioAssets
        await saveProjectData(useWorkflowStore.getState());
      } catch (e) {
        console.warn('[MusicPromptDialog] 音乐存入项目音频库失败:', e);
      }
    },
    [],
  );

  /** 单条配乐的生成完成回调（批量与单条共用） */
  const handleMusicReady = useCallback(
    async (
      typeId: string,
      audios: GeneratedMusic[] | null,
      error?: string,
      taskId?: string,
    ) => {
      const type = types.find((t) => t.id === typeId);
      const typeName = type?.name || '配乐';
      const first = audios?.[0];
      if (!first?.audioUrl) {
        const errorText = error || '音乐生成完成但没有返回音频';
        if (taskId) useTaskQueueStore.getState().failTask(taskId, errorText);
        setTypeStates((prev) => ({
          ...prev,
          [typeId]: { ...(prev[typeId] || { prompt: '' }), generating: false, error: errorText },
        }));
        message.error(errorText);
        return;
      }
      setTypeStates((prev) => ({
        ...prev,
        [typeId]: {
          ...(prev[typeId] || { prompt: '' }),
          generating: false,
          audioUrl: first.audioUrl,
          error: undefined,
        },
      }));
      if (taskId) {
        useTaskQueueStore.getState().completeTask(taskId, {
          audioUrl: first.audioUrl,
          title: first.title,
          duration: first.duration,
          coverUrl: first.coverUrl,
          warning: first.warning,
        });
      }
      // 质量提示（如"疑似单一乐器/长延音贯穿"）→ 明确告诉用户怎么改
      if (first.warning) {
        message.warning(first.warning);
      }
      // 落库：已生成的配乐随项目保存（刷新后弹窗仍能播放）
      useWorkflowStore.getState().updateMusicPrompt(typeId, {
        audioUrl: first.audioUrl,
        title: first.title,
        coverUrl: first.coverUrl,
        duration: first.duration,
      });
      // 存入项目音频库（同一首不重复入库）
      const alreadySaved = useWorkflowStore
        .getState()
        .audioAssets.some((a) => a.id === `music-${first.id}`);
      if (!alreadySaved) {
        await saveToProjectLibrary(first, typeName);
        setTypeStates((prev) => ({
          ...prev,
          [typeId]: { ...(prev[typeId] || { prompt: '' }), saved: true },
        }));
      }
      message.success(`${typeName} 音乐生成完成，已存入项目音频库`);
    },
    [types, saveToProjectLibrary],
  );

  /**
   * 用音乐模型生成某一条配乐
   * 队列模式轮询 job；无队列兜底模式轮询任务状态
   */
  const handleGenerateMusic = useCallback(
    async (type: MusicPromptType) => {
      const state = typeStates[type.id];
      const prompt = (state?.prompt || '').trim();
      const basis = (state?.basis || '').trim();
      if (!prompt) {
        message.warning('请先生成或填写该类型的音乐提示词');
        return;
      }
      // 基调 + 具体提示词 拼成一条投给音乐模型（模板约定：两者同源，最终拼成一行）
      const finalPrompt = basis ? `${basis}, ${prompt}` : prompt;
      if (!selectedModel) {
        message.warning('当前没有可用的音乐模型');
        return;
      }
      setTypeStates((prev) => ({
        ...prev,
        [type.id]: {
          ...(prev[type.id] || { prompt }),
          generating: true,
          error: undefined,
        },
      }));
      // 记入历史任务（任务抽屉可见）
      const taskId = useTaskQueueStore.getState().addTask({
        type: 'music-generate',
        name: `生成配乐: ${type.name}`,
        status: 'running',
        prompt,
        modelVariant: selectedModel,
        metadata: {
          projectType: 'drama',
          projectId: useWorkflowStore.getState().currentProjectId || undefined,
          musicTypeId: type.id,
          musicTypeName: type.name,
        },
      });
      try {
        const res = await generateMusicApi({
          prompt: finalPrompt,
          model: selectedModel,
          title: type.name,
          typeId: type.id,
          projectId: useWorkflowStore.getState().currentProjectId || undefined,
          // 调性/速度/语言与提示词同源（避免模型收到两套调性 → 刺耳）
          ...musicDirection,
          duration: musicDuration,
        });
        if (!res.success) {
          throw new Error(res.message || '提交音乐生成任务失败');
        }
        const { jobId, taskId: vendorTaskId } = res.data || {};
        const audios = jobId
          ? await pollMusicJob(jobId)
          : vendorTaskId
            ? await pollMusicTask(vendorTaskId)
            : [];
        await handleMusicReady(type.id, audios, undefined, taskId);
      } catch (e: any) {
        console.error('[MusicPromptDialog] 音乐生成失败:', e);
        useTaskQueueStore.getState().failTask(taskId, e?.message || '音乐生成失败');
        const errorText = e?.message || '音乐生成失败';
        setTypeStates((prev) => ({
          ...prev,
          [type.id]: {
            ...(prev[type.id] || { prompt }),
            generating: false,
            error: errorText,
          },
        }));
        message.error(errorText);
      }
    },
    [typeStates, selectedModel, handleMusicReady, musicDirection, musicDuration],
  );

  /**
   * 批量生成音乐：为所有已填提示词的类型各提交一个任务，统一轮询
   * （后端按音乐模型的并发上限排队，前端不重复占用并发）
   */
  const handleBatchGenerateMusic = useCallback(async () => {
    if (batchGenerating) return;
    if (!selectedModel) {
      message.warning('当前没有可用的音乐模型');
      return;
    }
    const targets = types.filter((t) => (typeStates[t.id]?.prompt || '').trim());
    if (targets.length === 0) {
      message.warning('请先生成或填写音乐提示词');
      return;
    }
    setBatchGenerating(true);
    // 类型 id → 历史任务 id（批量回写任务状态用）
    const taskIdMap = new Map<string, string>();
    setTypeStates((prev) => {
      const next = { ...prev };
      for (const t of targets) {
        next[t.id] = { ...(next[t.id] || { prompt: '' }), generating: true, error: undefined };
      }
      return next;
    });

    const jobs: PendingMusicJob[] = [];
    for (const t of targets) {
      const rawPrompt = (typeStates[t.id]?.prompt || '').trim();
      const basis = (typeStates[t.id]?.basis || '').trim();
      // 基调 + 具体提示词 拼成一条
      const prompt = basis ? `${basis}, ${rawPrompt}` : rawPrompt;
      // 每类一条历史任务（任务抽屉可见）
      const taskId = useTaskQueueStore.getState().addTask({
        type: 'music-generate',
        name: `批量配乐: ${t.name}`,
        status: 'running',
        prompt,
        modelVariant: selectedModel,
        metadata: {
          projectType: 'drama',
          projectId: useWorkflowStore.getState().currentProjectId || undefined,
          musicTypeId: t.id,
          musicTypeName: t.name,
          batch: true,
        },
      });
      taskIdMap.set(t.id, taskId);
      try {
        const res = await generateMusicApi({
          prompt,
          model: selectedModel,
          title: t.name,
          typeId: t.id,
          projectId: useWorkflowStore.getState().currentProjectId || undefined,
          // 调性/速度/语言与提示词同源（避免模型收到两套调性 → 刺耳）
          ...musicDirection,
          duration: musicDuration,
        });
        if (!res.success) {
          throw new Error(res.message || '提交音乐生成任务失败');
        }
        jobs.push({
          typeId: t.id,
          jobId: res.data?.jobId,
          taskId: res.data?.taskId,
        });
      } catch (e: any) {
        const errorText = e?.message || '提交音乐生成任务失败';
        useTaskQueueStore.getState().failTask(taskId, errorText);
        setTypeStates((prev) => ({
          ...prev,
          [t.id]: { ...(prev[t.id] || { prompt }), generating: false, error: errorText },
        }));
      }
    }

    if (jobs.length > 0) {
      await pollMusicJobsBatch(jobs, (typeId, audios, error) => {
        void handleMusicReady(typeId, audios, error, taskIdMap.get(typeId));
      });
    }
    setBatchGenerating(false);
    message.success(`批量生成完成，共提交 ${jobs.length} 首配乐`);
  }, [
    batchGenerating,
    selectedModel,
    types,
    typeStates,
    handleMusicReady,
    musicDirection,
    musicDuration,
  ]);

  const modelOptions = models.map((m) => ({
    label: m.name || m.id,
    value: m.id,
  }));

  const textModelOptions = (textModels || []).map((m) => ({
    label: m.name || m.id,
    value: m.id,
    reasoning: m.reasoning === true,
  }));

  /** 有提示词可生成的类型数量（批量按钮的可用性） */
  const batchableCount = types.filter(
    (t) => (typeStates[t.id]?.prompt || '').trim(),
  ).length;

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      centered
      width={920}
      title={
        <div className="flex items-center gap-2">
          <Music4 size={18} className="text-accent-primary" />
          <span>音乐配乐</span>
        </div>
      }
    >
      {/* 当前创作信息（只读） */}
      <div className="rounded-lg border border-border bg-bg-tertiary/40 p-3 mb-4">
        <div className="text-xs text-text-muted mb-2">当前创作信息</div>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-2 text-sm">
          <InfoItem label="创作模式" value={creationInfo.creationMode} />
          <InfoItem label="剧本类型" value={creationInfo.genre} />
          <InfoItem label="电影风格" value={creationInfo.agentType} />
          <InfoItem label="子风格" value={creationInfo.subStyle} />
          <InfoItem label="画风" value={creationInfo.artStyle} />
          <InfoItem
            label="历史时代"
            value={
              creationInfo.eraYear
                ? `${creationInfo.eraName}（${creationInfo.eraYear}）`
                : creationInfo.eraName
            }
          />
          <InfoItem label="国别与地域" value={creationInfo.eraLocation} />
        </div>
        {isAncientChina && (
          <div className="mt-2 flex items-center gap-1.5 text-xs text-amber-600 bg-amber-500/10 border border-amber-500/20 rounded-md px-2 py-1">
            <ShieldAlert size={12} className="flex-shrink-0" />
            中国古代题材：已启用配乐约束——只用中国传统乐器（笛子/古筝/琵琶/二胡/箫/埙/锣鼓…），
            禁用一切西方乐器与西方风格元素
          </div>
        )}
        <div className="mt-2 pt-2 border-t border-border/60">
          <div className="text-xs text-text-muted mb-1">故事梗概</div>
          <div className="text-sm text-text-secondary whitespace-pre-wrap max-h-24 overflow-y-auto">
            {summary || '（暂无故事梗概）'}
          </div>
        </div>
      </div>

      {/* 操作区：文本模型 + 深度思考 + 生成提示词 + 批量生成音乐 + 音乐模型 */}
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-text-muted whitespace-nowrap">文本模型</span>
          <Select
            size="small"
            value={promptModel || undefined}
            options={textModelOptions}
            placeholder={textModelOptions.length > 0 ? undefined : '当前没有可用文本模型'}
            onChange={(v) => {
              setPromptModel(v);
              // 切到非推理模型时自动关闭深度思考（推理能力按配置源判定）
              const isReasoning = textModelOptions.find((o) => o.value === v)?.reasoning;
              if (!isReasoning) setDeepThinking(false);
            }}
            style={{ minWidth: 170 }}
            disabled={generatingPrompts}
          />
          <Tooltip
            title={
              promptModelSupportsDeep
                ? '开启后走深度思考流式：模型先逐类自检（风格一致性/情绪匹配/可执行性）再输出终稿，思考过程逐行显示'
                : '当前文本模型不支持深度思考，请切换为推理模型'
            }
          >
            <span className="inline-flex items-center gap-1.5 text-xs text-text-muted select-none">
              <Brain size={13} className="text-accent-primary" />
              深度思考
              <Switch
                size="small"
                checked={deepThinking && promptModelSupportsDeep}
                disabled={!promptModelSupportsDeep || generatingPrompts}
                onChange={(checked) => setDeepThinking(checked)}
              />
            </span>
          </Tooltip>
          <Button
            type="primary"
            icon={
              generatingPrompts ? (
                <Loader2 size={15} className="animate-spin" />
              ) : (
                <Wand2 size={15} />
              )
            }
            onClick={handleGeneratePrompts}
            disabled={generatingPrompts || loadingTypes || types.length === 0}
          >
            {generatingPrompts ? '生成中...' : '生成音乐提示词'}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-muted">时长</span>
          <Select
            size="small"
            value={musicDuration}
            options={[
              { label: '30 秒（更稳）', value: 30 },
              { label: '60 秒', value: 60 },
            ]}
            onChange={(v) => setMusicDuration(v)}
            style={{ minWidth: 108 }}
          />
          <span className="text-xs text-text-muted">音乐模型</span>
          <Select
            size="small"
            value={selectedModel || undefined}
            options={modelOptions}
            placeholder={modelOptions.length > 0 ? undefined : '当前没有可用音乐模型'}
            onChange={(v) => setSelectedModel(v)}
            style={{ minWidth: 140 }}
          />
          <Tooltip title="为所有已填提示词的类型各生成一首配乐">
            <Button
              icon={
                batchGenerating ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <ListMusic size={15} />
                )
              }
              onClick={handleBatchGenerateMusic}
              loading={batchGenerating}
              disabled={batchGenerating || !selectedModel || batchableCount === 0}
            >
              批量生成音乐{batchableCount > 0 ? ` (${batchableCount})` : ''}
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 深度思考过程（流式增量） */}
      {showReasoning && reasoningLog && (
        <div className="mb-3 rounded-lg border border-border bg-bg-tertiary/40 p-2">
          <button
            type="button"
            className="text-xs text-text-muted hover:text-text-primary flex items-center gap-1"
            onClick={() => setShowReasoning((v) => !v)}
          >
            <Brain size={12} className="text-accent-primary" />
            深度思考过程（{showReasoning ? '点击收起' : '点击展开'}）
          </button>
          {showReasoning && (
            <pre className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap text-[11px] leading-relaxed text-text-secondary">
              {reasoningLog}
            </pre>
          )}
        </div>
      )}

      {/* 音乐基调：本剧统一的配器/调式/质感总纲（与时代国别对齐，可编辑后重新生成） */}
      {(styleAxis || generatingPrompts) && (
        <div className="mb-3 rounded-lg border border-accent-primary/30 bg-accent-primary/5 p-2">
          <div className="flex items-center gap-1.5 text-xs text-text-muted mb-1">
            <Music4 size={12} className="text-accent-primary" />
            音乐基调（时代/国别/题材对齐的总纲，可修改后重新生成提示词）
          </div>
          <Input.TextArea
            value={styleAxis}
            onChange={(e) => setStyleAxis(e.target.value)}
            placeholder="例：中式民国悬疑——二胡与京胡点缀，爵士钢琴铺底，低音提琴与大提琴承担节奏"
            autoSize={{ minRows: 2, maxRows: 4 }}
            disabled={generatingPrompts}
          />
        </div>
      )}

      {loadingTypes ? (
        <div className="py-10 text-center">
          <Spin />
        </div>
      ) : types.length === 0 ? (
        <div className="py-10 text-center text-sm text-text-muted">
          暂无可用的配乐类型
        </div>
      ) : (
        <div className="flex flex-col gap-3 max-h-[42vh] overflow-y-auto pr-1">
          {types.map((type) => {
            const state = typeStates[type.id] || { prompt: '' };
            return (
              <div
                key={type.id}
                className="rounded-lg border border-border bg-bg-secondary/40 p-3"
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-text-primary">
                      {type.name}
                    </div>
                    <div className="text-xs text-text-muted truncate">{type.usage}</div>
                  </div>
                  <Tooltip title="用当前音乐模型生成该类型的音乐">
                    <Button
                      size="small"
                      icon={
                        state.generating ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <Sparkles size={14} />
                        )
                      }
                      loading={state.generating}
                      disabled={state.generating || !selectedModel}
                      onClick={() => handleGenerateMusic(type)}
                    >
                      生成音乐
                    </Button>
                  </Tooltip>
                </div>
                <div className="text-[11px] text-text-muted mb-1">基调提示词</div>
                <Input.TextArea
                  value={state.basis}
                  onChange={(e) => updateBasis(type.id, e.target.value)}
                  placeholder="该类型在本剧中的基调：配器族 / 调性 / 速度 / 音色质感 / 空间"
                  autoSize={{ minRows: 2, maxRows: 3 }}
                />
                <div className="text-[11px] text-text-muted mt-2 mb-1">音乐提示词</div>
                <Input.TextArea
                  value={state.prompt}
                  onChange={(e) => updatePrompt(type.id, e.target.value)}
                  placeholder="点击「生成音乐提示词」自动生成，或手动填写音乐提示词"
                  autoSize={{ minRows: 2, maxRows: 4 }}
                />
                {state.error && (
                  <div className="mt-1 text-xs text-red-500">{state.error}</div>
                )}
                {state.audioUrl && (
                  <div className="mt-2 flex items-center gap-2">
                    <audio
                      src={state.audioUrl}
                      controls
                      preload="none"
                      className="w-full h-8"
                    />
                    {state.saved && (
                      <span className="text-[10px] px-1 rounded bg-emerald-500/10 text-emerald-600 border border-emerald-500/20 whitespace-nowrap">
                        已入库
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
};

/** 创作信息条目 */
const InfoItem: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="min-w-0">
    <span className="text-xs text-text-muted mr-2">{label}</span>
    <span className="text-text-primary">{value}</span>
  </div>
);

/** 轮询队列任务，取回生成的音频列表 */
async function pollMusicJob(jobId: string): Promise<GeneratedMusic[]> {
  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await getJobStatusApi(jobId);
      if (res.success && res.data) {
        const job = res.data;
        if (job.state === 'completed') {
          // Bull 任务返回值：{ success, data: { ..., result: GeneratedMusic[] } }
          const payload: any = (job.result as any)?.data ?? job.result;
          return Array.isArray(payload?.result) ? payload.result : [];
        }
        if (job.state === 'failed') {
          throw new Error(job.failedReason || '音乐生成失败');
        }
      }
    } catch (e: any) {
      // 轮询失败(如 429 限流)不终止：退避后继续，直到超时
      console.warn('[MusicPromptDialog] 音乐任务轮询失败,继续等待:', e?.message);
    }
    await sleep(BATCH_POLL_INTERVAL);
  }
  throw new Error('音乐生成超时');
}

/** 轮询音乐任务（无队列兜底模式），取回生成的音频列表 */
async function pollMusicTask(taskId: string): Promise<GeneratedMusic[]> {
  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    const res = await getMusicTaskApi(taskId);
    if (res.success && res.data) {
      const task = res.data;
      if (task.status === 'completed') {
        return Array.isArray(task.result) ? task.result : [];
      }
      if (task.status === 'failed') {
        throw new Error(task.error || '音乐生成失败');
      }
    }
    await sleep(BATCH_POLL_INTERVAL);
  }
  throw new Error('音乐生成超时');
}

/**
 * 批量轮询多个音乐任务（单循环轮询全部，避免 N 个独立定时器）
 * 全部完成或超时后返回；单任务失败只影响该条
 */
async function pollMusicJobsBatch(
  jobs: PendingMusicJob[],
  onSettled: (typeId: string, audios: GeneratedMusic[] | null, error?: string) => void,
): Promise<void> {
  const pending = new Map(jobs.map((j) => [j.typeId, j]));
  const deadline = Date.now() + BATCH_POLL_TIMEOUT;
  while (pending.size > 0 && Date.now() < deadline) {
    await sleep(BATCH_POLL_INTERVAL);
    for (const [typeId, job] of Array.from(pending.entries())) {
      try {
        let audios: GeneratedMusic[] | null = null;
        if (job.jobId) {
          const res = await getJobStatusApi(job.jobId);
          if (res.success && res.data) {
            if (res.data.state === 'completed') {
              const payload: any = (res.data.result as any)?.data ?? res.data.result;
              audios = Array.isArray(payload?.result) ? payload.result : [];
            } else if (res.data.state === 'failed') {
              pending.delete(typeId);
              onSettled(typeId, null, res.data.failedReason || '音乐生成失败');
              continue;
            }
          }
        } else if (job.taskId) {
          const res = await getMusicTaskApi(job.taskId);
          if (res.success && res.data) {
            if (res.data.status === 'completed') {
              audios = Array.isArray(res.data.result) ? res.data.result : [];
            } else if (res.data.status === 'failed') {
              pending.delete(typeId);
              onSettled(typeId, null, res.data.error || '音乐生成失败');
              continue;
            }
          }
        }
        if (audios) {
          pending.delete(typeId);
          onSettled(typeId, audios);
        }
      } catch (e) {
        // 单次查询失败不终止轮询，下一轮重试
        console.warn('[MusicPromptDialog] 批量轮询异常:', e);
      }
    }
  }
  // 超时未完成的任务标记失败
  for (const typeId of pending.keys()) {
    onSettled(typeId, null, '音乐生成超时');
  }
}

/** 延时 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
