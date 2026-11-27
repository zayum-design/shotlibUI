import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Select, Spin, Switch, Tooltip } from 'antd';
import {
  Music4,
  Sparkles,
  Wand2,
  Loader2,
  Brain,
  ListMusic,
  ShieldAlert,
  Download,
  FolderDown,
} from 'lucide-react';
import { useWorkflowStore } from '../stores/workflowStore';
import { saveProjectData } from '../stores/workflowStore.sync.save';
import { TEXT_MODELS } from '@/shared/types/index';
import { useAgentTypes } from '../hooks/useAgentTypes';
import { useGenres } from '../hooks/useGenres';
import { isAncientChinaContext } from '../utils/musicStyleGuard';
import {
  musicDownloadUrl,
  fetchMusicBlob,
  saveBlobAsFile,
  musicFileExtension,
  generateMusicApi,
  generateMusicPromptsApi,
  previewMusicPromptApi,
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
  /** 前端任务抽屉条目 id（用于把远端任务 ID 写回条目） */
  entryId?: string;
}

/**
 * 检测提示词里中文占比（超过 15% 视为「中文提示词」）
 *
 * 音乐模型（ACE-Step / MiniMax Music 3）都是**英文提示词**效果最佳：
 * 官方规范与示例的 tags/caption 全英文（描述中国风也写英文）。
 * 中文能被识别但效果打折（MiniMax 尤其明显，caption 靠英文结构化维度匹配）。
 *
 * 注意区分：
 * - 顶部「用户提示词」框喂给的是**文本模型**，填中文没问题（LLM 会转英文输出）；
 * - 下方各类型的提示词框**直接喂音乐模型**，填中文要提醒。
 */
function hasChineseRatio(text: string, threshold = 0.15): boolean {
  const t = (text || '').replace(/\s/g, '');
  if (!t) return false;
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  return cjk / t.length > threshold;
}

/**
 * MiniMax Music 3 结构化 caption 的 5 个维度
 *
 * ★与后端**同一口径**（backend music-processing.service.ts：
 *   `required = ['Global Metadata','Mood','Instruments','Vocals','Production']`
 *   且每个维度后面必须带冒号）。前端只校验 4 个维度会让后端抛原始报错，
 *   防呆目的落空 → 这里必须把 5 个维度都校验上。
 */
const MINIMAX_CAPTION_DIMENSIONS = [
  'Global Metadata',
  'Mood',
  'Instruments',
  'Vocals',
  'Production',
] as const;

/**
 * 返回提示词里**缺失**的结构化维度（与后端同一口径，用于精确提示）
 *
 * 后端 music-processing.service.ts 的判定：`caption.includes(`${dim}:`)`（5 个维度）。
 * 这里放宽到大小写不敏感 + 允许空白，缺失项与后端一致 → 前端提示即后端会抛错的那一项。
 */
function missingCaptionDimensions(prompt: string): string[] {
  const p = (prompt || '').trim();
  if (!p) return [...MINIMAX_CAPTION_DIMENSIONS];
  return MINIMAX_CAPTION_DIMENSIONS.filter((dim) => {
    // "Global Metadata" 允许中间是任意空白（换行/多空格），冒号前也允许空白
    const pattern = `${dim.replace(/\s+/g, '\\s+')}\\s*:`;
    return !new RegExp(pattern, 'i').test(p);
  });
}

/**
 * 判断提示词是否为 MiniMax Music 3 要求的结构化 caption
 *
 * MiniMax 的 caption 必须含 5 个维度标签（Global Metadata/Mood/Instruments/Vocals/Production）。
 * 缺 `Instruments:` 时模型会丢掉乐器维度 → 输出只剩人声念白（实测问题）。
 */
function isStructuredCaption(prompt: string): boolean {
  return missingCaptionDimensions(prompt).length === 0;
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
/**
 * 批量生成轮询总上限（毫秒）
 *
 * ComfyUI 单队列串行：音乐任务要排在其它任务（视频常十几分钟）之后，
 * 上限必须覆盖"排队 + 生成"，否则会先于 ComfyUI 判超时。
 */
const BATCH_POLL_TIMEOUT = 45 * 60 * 1000;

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
  /**
   * 本剧音乐基调（时代/国别/题材对齐后的总纲）
   * 不在 UI 里编辑（每类配乐的「基调提示词」才是用户可改的粒度），
   * 只用于：① 生成提示词时回传模型，保证 9 类配乐属于同一部剧 ② 随项目持久化
   */
  const [styleAxis, setStyleAxis] = useState('');
  /** 本剧音乐参数建议（调性/速度/语言）——与提示词同源，避免刺耳 */
  const [musicDirection, setMusicDirection] = useState<MusicDirection>({});
  /**
   * 音乐时长（秒）
   *
   * ACE-Step 的 LLM 音频码规划长度有限：时长越长，尾部越容易退化成无结构噪声
   * （听感"后面是忙音"）。默认 60 秒（项目实测结论：60 秒尾部质量最稳），30/120 秒可选。
   */
  const [musicDuration, setMusicDuration] = useState<number>(60);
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
  /**
   * 「生成音乐提示词」的**请求文本**（发给文本模型的 system prompt 全文）
   *
   * - 弹窗打开时用 preview 接口拉取当前上下文的渲染结果；
   * - 用户可在顶部文本框改写，点「生成音乐提示词」时作为 customPrompt 回传
   *   → 后端直接拿它当 system prompt（改写即刻生效）；
   * - 生成成功后用后端回传的实际请求文本同步。
   */
  const [requestText, setRequestText] = useState('');
  /** 用户是否改写过请求文本（决定是否回传 customPrompt、是否显示「还原默认」） */
  const [requestTextDirty, setRequestTextDirty] = useState(false);
  /** dirty 的 ref 镜像：异步回调里读最新值，避免闭包快照导致竞态 */
  const requestTextDirtyRef = useRef(false);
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
    // ★防串台：提示词若属于**别的项目**（新建项目时沿用了上一个项目的本地残留）→ 不恢复
    const curProjectId =
      useWorkflowStore.getState().currentProjectId || '';
    if (saved.projectId && curProjectId && saved.projectId !== curProjectId) {
      console.warn(
        `[MusicPromptDialog] 音乐提示词属于项目 ${saved.projectId}，当前项目 ${curProjectId}，忽略恢复`,
      );
      setTypeStates((prev) => {
        const next = { ...prev };
        for (const t of types) {
          next[t.id] = { basis: '', prompt: '' };
        }
        return next;
      });
      return;
    }
    if (saved.styleAxis) setStyleAxis(saved.styleAxis);
    if (saved.music) setMusicDirection(saved.music);
    // 恢复用户改写过的「用户提示词」（刷新后不丢；标 dirty → 生成时作为 customPrompt 提交）
    if (saved.customPrompt) {
      setRequestText(saved.customPrompt);
      setRequestTextDirty(true);
      requestTextDirtyRef.current = true;
    }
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

  /** 取下一个音乐随机种子（重试即换一版） */
  const nextMusicSeed = useCallback(
    () => Math.floor(Math.random() * 2147483647),
    [],
  );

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
  /**
   * 组装「创作上下文」请求体（**不含用户编辑过的文本**）
   *
   * 预览与生成共用同一份上下文，保证「预览看到的默认内容 = 实际发送的默认内容」；
   * 用户在输入框里的改写**单独**通过 customPrompt 传（见 buildGenerateRequestBody）——
   * 不能混进来，否则每次输入都会让预览请求带上旧文本，造成响应乱序覆盖用户输入。
   */
  const buildContextRequestBody = useCallback(
    () => ({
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
      // 目标音乐模型：决定提示词格式（ACE-Step=一句话流 tags；MiniMax Music 3=结构化 caption）
      targetModel: selectedModel || undefined,
      // 本集剧情节拍 + 剧本摘录：配乐要贴这些具体戏写，不套通用桥段
      plotBeats: buildPlotBeats || undefined,
      scriptExcerpt: scriptExcerpt || undefined,
    }),
    [
      promptModel,
      creationInfo,
      summary,
      styleAxis,
      selectedModel,
      buildPlotBeats,
      scriptExcerpt,
    ],
  );

  /** 生成用请求体 = 上下文 + 用户改写过的用户提示词（customPrompt） */
  const buildGenerateRequestBody = useCallback(
    () => ({
      ...buildContextRequestBody(),
      // ★用户改写过的用户提示词：回传后端直接用它当 system prompt（改写生效）
      customPrompt: requestTextDirty ? requestText : undefined,
    }),
    [buildContextRequestBody, requestText, requestTextDirty],
  );

  /**
   * 拉取/刷新「用户提示词」（默认渲染结果）
   *
   * force=true（用户点「还原默认」）→ 覆盖用户编辑并清 dirty；
   * 否则若用户已编辑过（dirty）→ **保留用户内容**（预览响应晚到时不能覆盖用户输入，
   * 否则会出现"填好的提示词自己又恢复"的竞态）。
   */
  const loadRequestText = useCallback(
    async (force = false) => {
      const dirtyAtStart = requestTextDirtyRef.current;
      try {
        const res = await previewMusicPromptApi(buildContextRequestBody());
        const text = res?.data?.requestText;
        if (typeof text === 'string' && text) {
          if (force) {
            setRequestText(text);
            setRequestTextDirty(false);
            // ⚠️ 必须同时复位 ref：ref 是异步流程里判定「用户是否改写过」的唯一依据
            //    （state 与 ref 不同步 ⇒ 后续上下文变化时非 force 分支判定为 dirty
            //    ⇒ 预览返回的新默认请求文本被丢弃，界面显示与实际发给模型的内容不一致）
            requestTextDirtyRef.current = false;
          } else if (!dirtyAtStart && !requestTextDirtyRef.current) {
            // 用户没在编辑 → 用默认内容（上下文变化时的正常刷新）
            setRequestText(text);
          }
        }
      } catch (e) {
        console.warn('[MusicPromptDialog] 加载用户提示词失败:', e);
      }
    },
    [buildContextRequestBody],
  );

  // 打开弹窗时拉取「生成请求文本」（= 发给文本模型的 system prompt 全文）
  // 依赖创作信息/模型族等上下文变化 → 上下文变了要重新渲染预览
  useEffect(() => {
    if (!open) return;
    // 上下文未就绪（模型列表还没到）时等一拍再拉，避免用空上下文渲染
    const timer = setTimeout(() => {
      void loadRequestText();
    }, 400);
    return () => clearTimeout(timer);
  }, [open, loadRequestText]);

  const handleGeneratePrompts = useCallback(async () => {
    if (generatingPrompts) return;
    const body = buildGenerateRequestBody();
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
              // 同步本次实际使用的请求文本（用户改写过的会原样回显）
              if (typeof ev.requestText === 'string' && ev.requestText) {
                setRequestText(ev.requestText);
              }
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
        // 同步本次实际使用的请求文本（用户改写过的会原样回显）
        if (typeof res.data.requestText === 'string' && res.data.requestText) {
          setRequestText(res.data.requestText);
        }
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
    deepThinking,
    promptModelSupportsDeep,
    // ★任务条目要记 modelVariant（文本模型 id）→ 漏掉会用旧模型 id 记账
    promptModel,
    creationInfo,
    summary,
    styleAxis,
    buildPlotBeats,
    scriptExcerpt,
    applyPrompts,
    persistStyleAxis,
    persistMusicDirection,
    // ★必须依赖它：body（含 customPrompt 用户改写、targetModel 音乐模型族）由它构造。
    //   漏掉 → 闭包一直用首次渲染的旧版本 → 用户改写没被提交、切换音乐模型仍用旧模板
    buildGenerateRequestBody,
  ]);

  /**
   * 提示词格式与所选模型不匹配时，引导用户一键用当前模型重新生成提示词
   *
   * 只报错不给出路没用（用户会反复点同一个按钮）→ 直接给一步到位的确认框。
   */
  const confirmRegeneratePrompts = useCallback(
    (reason: string) => {
      const modelLabel =
        models.find((m) => m.id === selectedModel)?.name || selectedModel || '当前模型';
      Modal.confirm({
        title: '提示词格式与所选音乐模型不匹配',
        content: (
          <div className="text-sm text-text-secondary leading-relaxed">
            <div>{reason}</div>
            <div className="mt-2">
              是否用 <b>{modelLabel}</b> 重新生成音乐提示词？
              <span className="text-text-muted">
                （重新生成会覆盖你手动改过的提示词；不改则不能生成该模型的音乐）
              </span>
            </div>
          </div>
        ),
        okText: '重新生成提示词',
        cancelText: '取消',
        onOk: () => {
          void handleGeneratePrompts();
        },
      });
    },
    [models, selectedModel, handleGeneratePrompts],
  );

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
      // ★按模型族决定最终投喂文本：
      //  - ACE-Step 系：tags 是逗号分隔的一句话流 → 基调 + 具体提示词 拼成一行（逗号分隔）
      //  - MiniMax Music 3：**MiniMax 的 basis 由后端合并**
      //    （后端 music-prompt.service.ts 的 parsePromptsWithContext 已把 basis 并进 caption 返回，
      //     且 caption 自带 Global Metadata 段时后端刻意不拼），
      //    前端再拼一次会变成 "basis basis caption" → 这里直接投喂 prompt，绝不重复拼 basis。
      const isMinimax = /minimax/i.test(selectedModel || '');
      const finalPrompt = !isMinimax && basis ? `${basis}, ${prompt}` : prompt;
      if (!selectedModel) {
        message.warning('当前没有可用的音乐模型');
        return;
      }
      // ★语言提醒：音乐模型吃英文提示词最佳（中文可识别但效果打折）
      if (hasChineseRatio(finalPrompt)) {
        message.warning(
          '该类型提示词含较多中文：ACE-Step / MiniMax Music 3 都是英文提示词效果最佳' +
            '（中文可识别但音质/编曲会跑偏）。建议改用英文，或先「生成音乐提示词」再微调英文。',
        );
      }
      // ★格式防呆：MiniMax 必须用结构化 caption。
      //   常见误操作：先用 ACE-Step 生成提示词，再切到 MiniMax 生成音乐（提示词没重新生成）
      //   → MiniMax 拿不到 Instruments 维度 → 只出人声念白、音乐跑偏。
      if (isMinimax) {
        const missing = missingCaptionDimensions(finalPrompt);
        if (missing.length > 0) {
          confirmRegeneratePrompts(
            `当前提示词缺少 MiniMax Music 3 要求的结构化维度（${missing.join('、')}），` +
              '拿不到乐器维度，生成出来会只剩人声。',
          );
          return;
        }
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
          // 每次换一个 seed：重试即换一版（官方推荐；单样本方差大是生成模型的固有特性）
          seed: nextMusicSeed(),
          // 目标音乐模型：提示词体检按模型族分派（MiniMax 的 caption 不做 tags 改写）
          targetModel: selectedModel || undefined,
        });
        if (!res.success) {
          throw new Error(res.message || '提交音乐生成任务失败');
        }
        const { jobId, taskId: vendorTaskId } = res.data || {};
        // ★把队列 jobId 绑到任务条目并回写后端任务行：
        //   页面刷新后任务条目来自后端历史，只有后端行里带了 jobId 才能反查队列任务并续轮询，
        //   否则刷新后音乐任务会被判成"已终止"。
        if (jobId) {
          useTaskQueueStore.getState().attachJobId(taskId, jobId);
        }
        const audios = jobId
          ? await pollMusicJob(
              jobId,
              (remoteId, kind) => {
                // 显示「任务」chip（与视频同款）+ 回写后端行，刷新后仍在
                useTaskQueueStore
                  .getState()
                  .attachRemoteTaskId(taskId, remoteId, kind);
              },
              taskId,
            )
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
        message.error(`${errorText}（可再次点击「生成音乐」重试，会自动换一个 seed 换一版）`);
      }
    },
    // ★必须依赖 confirmRegeneratePrompts：它 → handleGeneratePrompts → buildGenerateRequestBody
    //   → 依赖 [requestText, requestTextDirty]。
    //   漏掉 → 确认框里点「重新生成提示词」执行的是**旧闭包** →
    //   customPrompt 为 undefined → 用户刚编辑的「用户提示词」被静默丢弃。
    [
      typeStates,
      selectedModel,
      handleMusicReady,
      musicDirection,
      musicDuration,
      confirmRegeneratePrompts,
    ],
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
    // ★语言提醒（批量）：音乐模型吃英文提示词最佳
    if (
      targets.some((t) =>
        hasChineseRatio(
          [typeStates[t.id]?.basis, typeStates[t.id]?.prompt]
            .filter(Boolean)
            .join(' '),
        ),
      )
    ) {
      message.warning(
        '部分提示词含较多中文：ACE-Step / MiniMax Music 3 都是英文提示词效果最佳' +
          '（中文可识别但音质/编曲会跑偏）。建议改用英文，或先「生成音乐提示词」再微调英文。',
      );
    }
    // ★格式防呆（批量）：MiniMax 必须用结构化 caption，
    //   否则会批量生成「只有人声、音乐跑偏」的曲子（实测问题）。
    //   逐条判定（与单条生成同一口径）：只要有一条不符就拦下并说明是哪几条。
    if (/minimax/i.test(selectedModel || '')) {
      const bad = targets.filter(
        (t) => missingCaptionDimensions(typeStates[t.id]?.prompt || '').length > 0,
      );
      if (bad.length > 0) {
        confirmRegeneratePrompts(
          `有 ${bad.length} 类提示词缺少 MiniMax Music 3 要求的结构化维度（${bad
            .map((t) => t.name)
            .join('、')}），拿不到乐器维度，生成出来会只剩人声。`,
        );
        return;
      }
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
      // 按模型族决定最终投喂文本（见单条生成处的说明）：
      // ★MiniMax 的 basis 由后端合并 → 前端不再拼；ACE-Step 系用逗号拼成一行 tags
      const isMinimax = /minimax/i.test(selectedModel || '');
      const prompt = !isMinimax && basis ? `${basis}, ${rawPrompt}` : rawPrompt;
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
          // 每次换一个 seed：重试即换一版（官方推荐；单样本方差大是生成模型的固有特性）
          seed: nextMusicSeed(),
          // 目标音乐模型：提示词体检按模型族分派（MiniMax 的 caption 不做 tags 改写）
          targetModel: selectedModel || undefined,
        });
        if (!res.success) {
          throw new Error(res.message || '提交音乐生成任务失败');
        }
        const jobId = res.data?.jobId;
        if (jobId) {
          // 同单条：回写 jobId，刷新后可恢复续轮询
          useTaskQueueStore.getState().attachJobId(taskId, jobId);
        }
        jobs.push({
          typeId: t.id,
          jobId,
          taskId: res.data?.taskId,
          entryId: taskId,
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
    // ★同上：漏掉 → 确认框里的「重新生成提示词」用旧闭包 → 用户改写的用户提示词被丢弃
    confirmRegeneratePrompts,
  ]);

  /**
   * 提示词格式统计（**逐条**判定，统计各格式的条数）
   *
   * ★口径必须与「逐条拦截」一致：拦截是按每条提示词判的，
   *   所以这里也按条数统计，而不是"任一条命中即判整族"（some）
   *   —— 否则只手改 1 类成 MiniMax caption 就会把整族误判成 minimax。
   */
  const promptFormatStat = useMemo(() => {
    const list = types
      .map((t) => typeStates[t.id]?.prompt || '')
      .filter((p) => p.trim());
    const structured = list.filter(isStructuredCaption);
    const withPrompt = types.filter((t) => (typeStates[t.id]?.prompt || '').trim());
    return {
      total: list.length,
      /** 满足结构化 caption 的条数 */
      structuredCount: structured.length,
      /** 不满足结构化 caption（= ACE-Step 一句话流 tags）的条数 */
      aceCount: list.length - structured.length,
      /** 不满足结构化要求的类型（选 MiniMax 时这些是问题项） */
      aceTypes: withPrompt.filter(
        (t) => missingCaptionDimensions(typeStates[t.id]?.prompt || '').length > 0,
      ),
      /** 满足结构化 caption 的类型（选 ACE-Step 时这些是问题项） */
      captionTypes: withPrompt.filter(
        (t) => missingCaptionDimensions(typeStates[t.id]?.prompt || '').length === 0,
      ),
    };
  }, [types, typeStates]);

  /**
   * 提示词格式族
   *
   * - 'minimax'：全部满足结构化 caption
   * - 'ace'：全部是 ACE-Step 一句话流 tags
   * - 'mixed'：**部分**满足、部分不满足（混合）→ 只提示"部分不符"，不整族判定
   */
  const promptFamily: 'ace' | 'minimax' | 'mixed' | null = useMemo(() => {
    const { total, structuredCount } = promptFormatStat;
    if (total === 0) return null;
    if (structuredCount === total) return 'minimax';
    if (structuredCount === 0) return 'ace';
    return 'mixed';
  }, [promptFormatStat]);
  const modelFamily: 'ace' | 'minimax' = /minimax/i.test(selectedModel || '')
    ? 'minimax'
    : 'ace';
  /**
   * 是否与所选模型不兼容
   *
   * 判定口径 = 逐条：所选模型要求的格式，**每一条**都满足才算兼容。
   * - 选 MiniMax：要求每条都满足结构化 caption（少一条就不兼容）
   * - 选 ACE-Step：要求每条都是 tags（有 caption 混进来也不兼容）
   */
  const familyMismatch = useMemo(() => {
    if (!promptFamily) return false;
    if (modelFamily === 'minimax') {
      return promptFormatStat.structuredCount < promptFormatStat.total;
    }
    return promptFormatStat.structuredCount > 0;
  }, [promptFamily, modelFamily, promptFormatStat]);

  /**
   * 切换音乐模型时主动询问是否重新生成提示词
   *
   * 之前只在「生成音乐」时拦一刀 → 用户反复点同一个按钮还是失败。
   * 切模型的那一刻就是最该提示的时机（此时还没白跑一次生成）。
   */
  const prevModelFamilyRef = useRef<string>('');
  useEffect(() => {
    const cur = selectedModel || '';
    const prev = prevModelFamilyRef.current;
    prevModelFamilyRef.current = cur;
    if (!cur || !prev || prev === cur) return;
    const prevFam = /minimax/i.test(prev) ? 'minimax' : 'ace';
    const curFam = /minimax/i.test(cur) ? 'minimax' : 'ace';
    if (prevFam === curFam) return;
    // 没有提示词就不必打扰
    const { total, structuredCount } = promptFormatStat;
    if (total === 0) return;
    // ★口径与逐条拦截一致：切到 MiniMax 要求"每条都是 caption"，
    //   切到 ACE-Step 要求"每条都不是 caption"；
    //   只要有一条不符合就提示（混合情况也算），否则 9 类里 1 类是 caption 会被跳过。
    const matched =
      curFam === 'minimax'
        ? structuredCount === total
        : structuredCount === 0;
    if (matched) return;
    const badCount =
      curFam === 'minimax' ? total - structuredCount : structuredCount;
    confirmRegeneratePrompts(
      `音乐模型已从 ${prevFam === 'minimax' ? 'MiniMax Music 3' : 'ACE-Step'} 切到 ` +
        `${curFam === 'minimax' ? 'MiniMax Music 3' : 'ACE-Step'}，但当前 ${total} 类提示词里有 ` +
        `${badCount} 类还是 ` +
        `${curFam === 'minimax' ? 'ACE-Step 一句话流 tags' : 'MiniMax 结构化 caption'} 格式` +
        `${badCount < total ? `（另有 ${total - badCount} 类已符合）` : ''}。`,
    );
  }, [selectedModel, promptFormatStat, confirmRegeneratePrompts]);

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
        {/* 故事梗概不再展示（内容仍随请求发给模型，避免配乐脱离剧情） */}
      </div>

      {/* 提示词格式与音乐模型不匹配：常驻警告（实测会导致「只有人声、音乐跑偏」） */}
      {familyMismatch && (
        <div className="mb-3 flex items-start justify-between gap-3 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
          <div className="flex items-start gap-1.5 text-xs text-amber-700">
            <ShieldAlert size={13} className="mt-0.5 flex-shrink-0" />
            <span>
              {promptFamily === 'mixed' ? (
                <>
                  当前 {promptFormatStat.total} 类提示词里，
                  <b>{promptFormatStat.aceCount} 类</b> 仍是
                  <b>ACE-Step 一句话流 tags</b>
                  {modelFamily === 'minimax' ? (
                    <>（缺 MiniMax 要求的结构化维度）</>
                  ) : (
                    <>、其余 {promptFormatStat.structuredCount} 类是结构化 caption</>
                  )}
                  {modelFamily === 'minimax' && promptFormatStat.aceTypes.length > 0 && (
                    <>：{promptFormatStat.aceTypes.map((t) => t.name).join('、')}</>
                  )}
                  {modelFamily === 'ace' && promptFormatStat.captionTypes.length > 0 && (
                    <>：{promptFormatStat.captionTypes.map((t) => t.name).join('、')}</>
                  )}
                  ，与所选音乐模型
                  <b>{modelFamily === 'minimax' ? 'MiniMax Music 3' : 'ACE-Step'}</b>
                  不兼容（部分不符）：不符的条目生成结果会丢失乐器维度（只剩人声）且语义跑偏。
                  请重新生成音乐提示词。
                </>
              ) : (
                <>
                  当前提示词是
                  <b>
                    {promptFamily === 'minimax'
                      ? 'MiniMax 结构化 caption'
                      : 'ACE-Step 一句话流 tags'}
                  </b>
                  格式，而所选音乐模型是
                  <b>
                    {modelFamily === 'minimax' ? 'MiniMax Music 3' : 'ACE-Step'}
                  </b>
                  ，两者不兼容：生成结果会丢失乐器维度（只剩人声）且语义跑偏。请重新生成音乐提示词。
                </>
              )}
            </span>
          </div>
          <Button size="small" onClick={() => void handleGeneratePrompts()}>
            重新生成提示词
          </Button>
        </div>
      )}

      {/* 生成请求文本（可编辑）：这里就是「生成音乐提示词」发给文本模型的请求全文，
          改完再点生成即按改后的内容生成 */}
      <div className="mb-3">
        <div className="flex items-center justify-between gap-2 mb-1">
          <div className="text-xs text-text-muted">
            用户提示词（本剧创作设定/梗概等，随生成请求发给文本模型，可编辑后再生效；此处可填中文，文本模型会转成英文提示词）
          </div>
          <div className="flex items-center gap-2">
            {requestTextDirty && (
              <button
                type="button"
                className="text-[11px] text-accent-primary hover:underline"
                onClick={() => {
                  // 还原默认 = 清掉项目里保存的用户改写
                  const st = useWorkflowStore.getState();
                  st.setMusicPrompts({
                    styleAxis: st.musicPrompts?.styleAxis || '',
                    music: st.musicPrompts?.music,
                    items: st.musicPrompts?.items || [],
                    customPrompt: '',
                  });
                  // ★dirty 的 state 与 ref 都要复位：
                  //   ref 是异步流程里判定「用户是否改写过」的唯一依据，
                  //   只清 state 不清 ref → 后续上下文变化时预览不再刷新（界面与实际发送内容不一致）。
                  //   这里先复位（不等预览返回），预览失败也不会残留 dirty 状态。
                  setRequestTextDirty(false);
                  requestTextDirtyRef.current = false;
                  void loadRequestText(true);
                }}
              >
                还原默认
              </button>
            )}
          </div>
        </div>
        <Input.TextArea
          value={requestText}
          onChange={(e) => {
            const next = e.target.value;
            setRequestText(next);
            setRequestTextDirty(true);
            requestTextDirtyRef.current = true;
            // 项目级持久化：刷新/切项目后恢复用户改写（不丢）
            const st = useWorkflowStore.getState();
            st.setMusicPrompts({
              styleAxis: st.musicPrompts?.styleAxis || '',
              music: st.musicPrompts?.music,
              items: st.musicPrompts?.items || [],
              customPrompt: next,
            });
          }}
          placeholder="加载中…（用户提示词：随生成请求发给文本模型，可在此改写）"
          autoSize={{ minRows: 4, maxRows: 12 }}
        />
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
              { label: '60 秒（推荐）', value: 60 },
              { label: '30 秒', value: 30 },
              // 长时长的代价：ACE-Step 的 LLM 音频码规划长度有限，
              // 时长越长尾部越容易退化成无结构噪声（听感"后面是忙音"）⇒ 必须显式提示
              { label: '120 秒（尾部质量可能退化）', value: 120 },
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
                <div className="text-[11px] text-text-muted mb-1">
                  基调提示词
                  {modelFamily === 'minimax' && (
                    <span className="ml-1 text-text-muted/80">
                      （MiniMax：基调已由后端并入下方提示词，这里再改不会重复注入）
                    </span>
                  )}
                </div>
                <Input.TextArea
                  value={state.basis}
                  onChange={(e) => updateBasis(type.id, e.target.value)}
                  placeholder="该类型在本剧中的基调：配器族 / 调性 / 速度 / 音色质感 / 空间"
                  autoSize={{ minRows: 2, maxRows: 3 }}
                />
                <div className="text-[11px] text-text-muted mt-2 mb-1">
                  音乐提示词
                  <span className="ml-1 text-text-muted/80">
                    （直接投喂音乐模型，建议英文；中文可识别但效果打折）
                  </span>
                </div>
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
                    <Tooltip title="下载（文件名=音乐类型名，落在浏览器下载目录）">
                      <Button
                        size="small"
                        icon={<Download size={12} />}
                        onClick={() => void downloadMusic(state.audioUrl!, type.name)}
                      >
                        下载
                      </Button>
                    </Tooltip>
                    <Tooltip title="存到「音乐类型名」子文件夹（需选择一次目录）">
                      <Button
                        size="small"
                        icon={<FolderDown size={12} />}
                        onClick={() =>
                          void downloadMusicToFolder(state.audioUrl!, type.name)
                        }
                      />
                    </Tooltip>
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

/**
 * 轮询队列任务，取回生成的音频列表
 *
 * @param onRemoteTaskId 一旦后端拿到远端任务 ID（ComfyUI prompt_id / Suno taskId）
 *   就回调一次 —— 调用方据此在历史任务条目上显示「任务」chip（与视频任务同款）。
 *   ComfyUI 单队列串行，排队可能十几分钟，早点亮出 prompt_id 用户才能看出"已进队列"。
 */
async function pollMusicJob(
  jobId: string,
  onRemoteTaskId?: (remoteTaskId: string, kind?: string) => void,
  entryId?: string,
): Promise<GeneratedMusic[]> {
  // 与批量一致：覆盖 ComfyUI 排队时间（单队列串行，视频任务可占十几分钟）
  const deadline = Date.now() + 45 * 60 * 1000;
  let remoteNotified = false;
  let notFoundCount = 0;
  let firstRound = true;
  while (Date.now() < deadline) {
    // 首轮不等：后端把工作流提交给 ComfyUI 后会把 prompt_id 写进 job.data，
    // 立刻查一次能秒级拿到任务 id（否则要等一个轮询间隔，用户看不到 id）
    if (!firstRound) {
      await sleep(BATCH_POLL_INTERVAL);
    }
    firstRound = false;
    try {
      const res = await getJobStatusApi(jobId);
      if (res.success && res.data) {
        const job = res.data;
        // 后端把远端任务 ID 写在 Bull job data 里（processor 提交后写入）
        if (!remoteNotified && onRemoteTaskId) {
          const jobData = (job as any).data as Record<string, unknown> | undefined;
          const remoteId = (jobData?.remoteTaskId || jobData?.sunoTaskId) as
            | string
            | undefined;
          if (remoteId) {
            remoteNotified = true;
            onRemoteTaskId(remoteId, jobData?.remoteTaskKind as string | undefined);
          }
        }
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
      // 队列 job 不存在（被清理/Redis 抖动）→ 改查任务历史行，
      // 拿终态与产物；否则会永远 loading（用户看到 ComfyUI 早已完成，弹窗还在转圈）
      if (e?.status === 404) {
        notFoundCount += 1;
        const fallback = await fetchTaskRowFallback(entryId);
        if (fallback?.status === 'completed') {
          return fallback.audios;
        }
        if (fallback?.status === 'failed') {
          throw new Error(fallback.error || '音乐生成失败');
        }
        if (notFoundCount >= 6) {
          // 行也拿不到终态：明确报错结束 loading（不再无限转圈）
          throw new Error(
            '队列任务记录已失效（任务行也未落终态），请重新生成音乐',
          );
        }
        console.warn(
          `[MusicPromptDialog] 队列任务已不存在(第${notFoundCount}次),改查任务行兜底`,
        );
      } else {
        // 轮询失败(如 429 限流)不终止：退避后继续，直到超时
        console.warn('[MusicPromptDialog] 音乐任务轮询失败,继续等待:', e?.message);
      }
    }
  }
  throw new Error('音乐生成超时');
}

/** 轮询音乐任务（无队列兜底模式），取回生成的音频列表 */
async function pollMusicTask(taskId: string): Promise<GeneratedMusic[]> {
  const deadline = Date.now() + 45 * 60 * 1000;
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
  // 各任务连续 404（队列 job 不存在）次数
  const notFoundMap = new Map<string, number>();
  let firstRound = true;
  while (pending.size > 0 && Date.now() < deadline) {
    if (!firstRound) {
      await sleep(BATCH_POLL_INTERVAL);
    }
    firstRound = false;
    for (const [typeId, job] of Array.from(pending.entries())) {
      try {
        let audios: GeneratedMusic[] | null = null;
        if (job.jobId) {
          const res = await getJobStatusApi(job.jobId);
          if (res.success && res.data) {
            // 远端任务 ID（ComfyUI prompt_id / Suno taskId）→ 写回条目显示「任务」chip
            const jobData = (res.data as any)?.data as Record<string, unknown> | undefined;
            const remoteId = (jobData?.remoteTaskId || jobData?.sunoTaskId) as
              | string
              | undefined;
            if (remoteId && job.entryId) {
              useTaskQueueStore
                .getState()
                .attachRemoteTaskId(
                  job.entryId,
                  remoteId,
                  jobData?.remoteTaskKind as string | undefined,
                );
            }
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
      } catch (e: any) {
        // 队列 job 不存在（被清理）→ 改查任务历史行兜底，避免弹窗永远 loading
        if (e?.status === 404) {
          const miss = (notFoundMap.get(typeId) || 0) + 1;
          notFoundMap.set(typeId, miss);
          const fallback = await fetchTaskRowFallback(job.entryId);
          if (fallback?.status === 'completed') {
            pending.delete(typeId);
            onSettled(typeId, fallback.audios);
            continue;
          }
          if (fallback?.status === 'failed') {
            pending.delete(typeId);
            onSettled(typeId, null, fallback.error || '音乐生成失败');
            continue;
          }
          if (miss >= 6) {
            pending.delete(typeId);
            onSettled(
              typeId,
              null,
              '队列任务记录已失效（任务行也未落终态），请重新生成音乐',
            );
            continue;
          }
        } else {
          // 单次查询失败不终止轮询，下一轮重试
          console.warn('[MusicPromptDialog] 批量轮询异常:', e);
        }
      }
    }
  }
  // 超时未完成的任务标记失败
  for (const typeId of pending.keys()) {
    onSettled(typeId, null, '音乐生成超时');
  }
}

/**
 * 队列 job 被清理时的兜底：查任务历史行取终态与产物
 *
 * 为什么需要（2026-11-21）：任务的产物曾在**只存于 Bull job 返回值**里，
 * Bull job 被清理（removeOnComplete / Redis 抖动）后轮询 /queue/job/:id 一直 404，
 * 音乐弹窗就会永远停在 loading。任务行是可靠数据源：
 * worker 完成时会回写行（后端 completeByJobId），前端 PUT 也会更新行。
 */
async function fetchTaskRowFallback(
  entryId?: string,
): Promise<{ status?: string; audios: GeneratedMusic[]; error?: string } | null> {
  if (!entryId) return null;
  try {
    const { useTaskQueueStore } = await import('@/shared/stores/taskQueueStore');
    const entry = useTaskQueueStore.getState().tasks.find((t) => t.id === entryId);
    const backendId = entry?.metadata?.backendId as number | undefined;
    // 队列记录已失效，但条目上有 ComfyUI prompt_id → 直接反查 ComfyUI 产物
    // （ComfyUI 早已完成、只是队列记录被清理的情况）
    const remoteTaskId = entry?.metadata?.remoteTaskId as string | undefined;
    if (remoteTaskId) {
      const recovered = await recoverMusicByPromptRemote(remoteTaskId, entry);
      if (recovered) return recovered;
    }
    if (!backendId) return null;
    const { getLlmTaskApi } = await import('@/shared/api/taskHistoryApi');
    const res = await getLlmTaskApi(backendId);
    if (!res?.success || !res.data) return null;
    const row = res.data as any;
    const audios: GeneratedMusic[] = Array.isArray(row.response_data?.result)
      ? row.response_data.result
      : [];
    return {
      status: row.status,
      audios,
      error: row.error_message || undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 按 ComfyUI promptId 反查音乐产物（ComfyUI 已完成但队列记录丢失时）
 *
 * 返回 null 表示"还没好/取不到"（调用方继续等或走任务行兜底）。
 */
async function recoverMusicByPromptRemote(
  promptId: string,
  entry?: { metadata?: Record<string, unknown>; modelVariant?: string },
): Promise<{ status?: string; audios: GeneratedMusic[]; error?: string } | null> {
  try {
    const { recoverMusicByPromptApi } = await import(
      '@/modules/create/drama/workflow/api/musicApi'
    );
    const res = await recoverMusicByPromptApi({
      promptId,
      // ★modelVariant 是 TaskEntry 的**顶层字段**（shared/types/index.ts 的 TaskEntry），
      //   不是 metadata 里的东西 → 读 metadata.modelVariant 恒为 undefined
      //   → recover-by-prompt 不带 modelId → 后端默认按 ACE-Step 解析 MiniMax 产物 → 取不到音频
      modelId: (entry?.modelVariant as string | undefined) || undefined,
      projectId: (entry?.metadata?.projectId as string) || undefined,
    });
    // apiRequest 返回 { success, data } —— data 里才是 { result: GeneratedMusic[] }
    if (res?.success && Array.isArray(res?.data?.result)) {
      const audios = res.data.result as GeneratedMusic[];
      if (audios.length > 0) {
        return { status: 'completed', audios };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 记住上次选择的下载目录（IndexedDB 存 FileSystemDirectoryHandle）
 *
 * 浏览器的 File System Access API 每次都要弹目录选择框 → 记住 handle 后
 * 直接复用（权限仍在时不再打扰用户），实现「自动保存到<音乐类型名>文件夹」。
 */
const DOWNLOAD_DIR_DB = 'shotlib-music-download';
const DOWNLOAD_DIR_STORE = 'handles';

function openDownloadDirDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DOWNLOAD_DIR_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DOWNLOAD_DIR_STORE)) {
          db.createObjectStore(DOWNLOAD_DIR_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function getSavedDownloadDir(): Promise<any | null> {
  try {
    const db = await openDownloadDirDb();
    if (!db) return null;
    const handle = await new Promise<any>((resolve) => {
      const tx = db.transaction(DOWNLOAD_DIR_STORE, 'readonly');
      const req = tx.objectStore(DOWNLOAD_DIR_STORE).get('lastDir');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    if (!handle) return null;
    const perm = await handle.queryPermission?.({ mode: 'readwrite' });
    return perm === 'granted' ? handle : null;
  } catch {
    return null;
  }
}

async function saveDownloadDir(handle: any): Promise<void> {
  try {
    const db = await openDownloadDirDb();
    if (!db) return;
    const tx = db.transaction(DOWNLOAD_DIR_STORE, 'readwrite');
    tx.objectStore(DOWNLOAD_DIR_STORE).put(handle, 'lastDir');
  } catch {
    // 记忆失败不影响本次下载
  }
}

/**
 * 普通下载（**默认路径，零授权**）
 *
 * 音频在跨域资产域名上，`<a download>` 的文件名会被浏览器忽略 →
 * 走后端代理（Content-Disposition 决定文件名 = 音乐类型名.ext），
 * 文件落在浏览器的默认下载目录。
 *
 * ⚠️ 不能用 `<a href>` 直接导航下载：后端下载接口受 MemberJwtGuard 保护，
 *   导航下载**不带 Authorization 头** → 只在 cookie 缺失/过期时才回退读 member_token
 *   → 必然 401，而且旧实现还先弹「已下载」谎报成功。
 *   现在改成「带 token fetch → blob → `<a download>` → 立刻 revoke」，失败明确报错。
 */
async function downloadMusic(audioUrl: string, typeName: string): Promise<void> {
  const ext = musicFileExtension(audioUrl, 'flac');
  const filename = `${typeName.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`;
  const url = musicDownloadUrl(audioUrl, filename);
  if (!url) {
    message.error(
      '该音频不是本站已转存的资产（直连厂商地址），无法经站内下载，请直接打开原始链接保存',
    );
    return;
  }
  try {
    const blob = await fetchMusicBlob(url);
    saveBlobAsFile(blob, filename);
    message.success(`已下载：${filename}`);
  } catch (e: any) {
    console.error('[MusicPromptDialog] 下载音乐失败:', e);
    message.error(`下载失败：${e?.message || '未知错误'}`);
  }
}

/**
 * 存到「音乐类型名」子文件夹（**可选功能**，需要一次目录授权）
 *
 * 浏览器的普通下载**不能指定目录/建子文件夹**（安全限制），
 * 只有 File System Access API 能做到 → 必须用户授权一次目录。
 * 所以它不是默认路径：默认走 `downloadMusic()`（点一下就下，零授权）；
 * 只有用户想按类型分文件夹时，才走这里。
 */
async function downloadMusicToFolder(
  audioUrl: string,
  typeName: string,
): Promise<void> {
  const ext = musicFileExtension(audioUrl, 'flac');
  const filename = `${typeName}.${ext}`;
  // 非站点资产（直连厂商地址）→ 站内代理只会 400，先给明确提示
  const url = musicDownloadUrl(audioUrl, filename, true);
  if (!url) {
    message.error(
      '该音频不是本站已转存的资产（直连厂商地址），无法经站内下载，请直接打开原始链接保存',
    );
    return;
  }

  const w = window as any;
  if (typeof w.showDirectoryPicker === 'function') {
    try {
      // 优先复用上次选的目录（省掉每次弹框）；权限失效再重新选
      let dir = await getSavedDownloadDir();
      if (!dir) {
        dir = await w.showDirectoryPicker({ mode: 'readwrite' });
        void saveDownloadDir(dir);
      }
      // 自动建「音乐类型名」文件夹
      const typeDir = await dir.getDirectoryHandle(typeName, { create: true });
      const fileHandle = await typeDir.getFileHandle(filename, { create: true });
      // ★同样要带鉴权（裸 fetch 不带 Authorization → 401）
      const blob = await fetchMusicBlob(url);
      const writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      message.success(`已保存到「${typeName}」文件夹：${filename}`);
      return;
    } catch (e: any) {
      if (e?.name === 'AbortError') return; // 用户取消目录选择
      // 失败统一降级为普通下载（普通下载自己会给出明确的错误提示，避免重复弹两次）
      console.warn('[MusicPromptDialog] 文件夹保存失败，降级为普通下载:', e);
    }
  }
  // 不支持 File System Access API（Safari/Firefox）→ 降级为普通下载
  await downloadMusic(audioUrl, typeName);
}

/** 延时 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
