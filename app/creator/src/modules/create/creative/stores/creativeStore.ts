/**
 * 创意模块独立 zustand store（step1：类型选择 + 创意生成）
 *
 * 零干扰原则：本 store 不挂载进 workflowStore（drama 的 workflowStore.ts 零改动）。
 * 生成成功后通过 useWorkflowStore.setState() 外部写入 script/summary/currentStep，
 * 收尾持久化复用 drama 已导出的模块级辅助函数（saveWorkflowStateToLocal / saveToServer /
 * notifyScriptGenerated），均为纯 import，不修改 drama 任何文件。
 */
import { create } from 'zustand';
import {
  generateCreativeIdeaApi,
  generateCreativeIdeaStreamApi,
  type CreativeVideoType,
} from '../api/creativeApi';
import { pollJobStatus } from '@/modules/create/drama/workflow/api/aiJobApi';
import { createThinkingSink } from '@/modules/create/drama/workflow/stores/workflowStore.script';
import {
  useWorkflowStore,
  saveToServer,
  notifyScriptGenerated,
} from '@/modules/create/drama/workflow/stores/workflowStore';
import { saveWorkflowStateToLocal } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { saveGuard } from '@/modules/create/drama/workflow/utils/workflowSaveGuard';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useLoadingStore } from '@/shared/stores/useLoadingStore';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { message } from '@/shared/utils/message';

interface CreativeState {
  /** 当前选中的短视频类型ID（koubo/zhongcao/juqing/vlog/ceping/jiaocheng） */
  videoType: string;
  /** 当前选中的子类型ID */
  subType: string;
  /** 当前选中的时长档ID（30s/60s/3min/5min/10min） */
  durationTier: string;
  /** 目标平台ID（空串 = 不限平台） */
  platform: string;
  /** 创意主题/方向 */
  topic: string;
  /** 创意脚本生成中 */
  isGeneratingIdea: boolean;

  setVideoType: (type: CreativeVideoType | undefined) => void;
  setSubType: (subType: string) => void;
  setDurationTier: (tier: string) => void;
  setPlatform: (platform: string) => void;
  setTopic: (topic: string) => void;

  /** 生成创意脚本：成功返回 true 并写入 workflowStore（script/summary/currentStep） */
  generateCreativeIdea: () => Promise<boolean>;
}

export const useCreativeStore = create<CreativeState>((set, get) => ({
  videoType: '',
  subType: '',
  durationTier: '',
  platform: '',
  topic: '',
  isGeneratingIdea: false,

  // 切换类型时联动重置子类型/时长档为类型默认值
  setVideoType: (type) => {
    set({
      videoType: type?.id || '',
      subType: type?.subTypes?.[0]?.id || '',
      durationTier: type?.defaultDurationTier || '',
    });
  },
  setSubType: (subType) => set({ subType }),
  setDurationTier: (durationTier) => set({ durationTier }),
  setPlatform: (platform) => set({ platform }),
  setTopic: (topic) => set({ topic }),

  generateCreativeIdea: async () => {
    const { topic, videoType, subType, durationTier, platform } = get();
    const trimmedTopic = topic.trim();
    if (!trimmedTopic) {
      message.warning('请输入创意主题或方向');
      return false;
    }

    // 记录当前项目ID/分集号，用于跨项目切换校验（与 drama generateScript 同模式）
    const wfState = useWorkflowStore.getState();
    const startedProjectId = wfState.currentProjectId;
    const startedEpisodeNumber = wfState.currentEpisodeNumber ?? 1;
    const textModel = wfState.textModel;

    set({ isGeneratingIdea: true });
    const loading = useLoadingStore.getState();
    loading.show({ title: '正在生成创意脚本...', description: '请稍候，这可能需要一分钟左右' });
    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
    const taskId = addTask({
      type: 'script-generate',
      name: `生成创意脚本: ${trimmedTopic.slice(0, 30)}`,
      status: 'running',
      prompt: trimmedTopic,
      modelVariant: textModel,
    });

    /** 成功收尾：跨项目校验 → 写入 workflowStore → 本地/云端持久化 → 推进到 step2 */
    const finishWithResult = async (script: string, summary: string): Promise<boolean> => {
      const currentProjectId = useWorkflowStore.getState().currentProjectId;
      if (startedProjectId && startedProjectId !== currentProjectId) {
        console.warn(`[generateCreativeIdea] 项目已切换(${startedProjectId} -> ${currentProjectId})，不更新当前 workflowStore`);
        saveWorkflowStateToLocal(startedProjectId, startedEpisodeNumber, {
          ...useWorkflowStore.getState(),
          script,
          summary,
        });
        completeTask(taskId, { script, summary });
        return true;
      }

      const state = useWorkflowStore.getState();
      const isSimplified = state.isSimplifiedMode;
      // 独立 store 不经由 workflowStore 的 generateScript，这里外部写入并同步持久化
      useWorkflowStore.setState({ script, summary, topic: trimmedTopic });
      saveWorkflowStateToLocal(startedProjectId || 'default', startedEpisodeNumber, {
        ...state,
        script,
        summary,
        topic: trimmedTopic,
      });
      // 生成成功后立即保存到后端，避免刷新丢失（与 drama 同语义）
      try {
        const synced = await saveToServer({
          ...state,
          script,
          summary,
          topic: trimmedTopic,
        });
        if (!synced) {
          console.error('[generateCreativeIdea] 云端同步未完成（saveToServer 返回 false）');
          message.warning('创意脚本已生成，但云端同步未完成，请勿刷新，稍后数据会自动重试保存');
        }
      } catch (e: any) {
        console.warn('[generateCreativeIdea] 云端同步失败（非阻塞）:', e?.message || e);
        message.warning('创意脚本已生成，但云端同步失败，请勿刷新，稍后数据会自动重试保存');
      }
      if (!isSimplified) {
        useWorkflowStore.setState({ currentStep: 1 });
        notifyScriptGenerated();
      }
      message.success('创意脚本生成成功');
      completeTask(taskId, { script, summary });
      saveGuard.clearResetMark();
      return true;
    };

    try {
      // ===== 深度思考分流：开关开启且模型为 reasoning 变体时走 SSE 流式（思考逐行展示） =====
      const isReasoningModel = (useWorkflowStore.getState().textModels || []).find(
        (m) => m.id === textModel,
      )?.reasoning === true;
      if (useWorkflowStore.getState().scriptDeepThinking === true && isReasoningModel) {
        loading.setDescription('深度思考中，思考过程将逐行显示...');
        const thinking = createThinkingSink(loading.appendThinkingLine);
        const streamResult: { done?: { script: string; summary: string } } = {};
        let streamError: string | null = null;

        await generateCreativeIdeaStreamApi(
          {
            topic: trimmedTopic,
            model: textModel,
            videoType: videoType || undefined,
            subType: subType || undefined,
            durationTier: durationTier || undefined,
            platform: platform || undefined,
          },
          {
            onEvent: (ev) => {
              if (ev.type === 'reasoning') {
                thinking.push(ev.delta);
              } else if (ev.type === 'done') {
                streamResult.done = { script: ev.script, summary: ev.summary };
              } else if (ev.type === 'error') {
                streamError = ev.message;
              }
            },
            onError: (e) => {
              streamError = e.message || '网络异常';
            },
          },
        );
        thinking.flush();

        if (streamError) {
          failTask(taskId, streamError);
          message.error(`创意生成失败: ${streamError}`);
          return false;
        }
        if (streamResult.done?.script) {
          return await finishWithResult(streamResult.done.script, streamResult.done.summary);
        }
        failTask(taskId, '流式连接中断');
        message.error('创意生成失败: 流式连接中断，请重试');
        return false;
      }

      // ===== 普通模型：异步队列模式（Redis 未启用时后端回退同步返回 script/summary） =====
      const enqueueResponse = await generateCreativeIdeaApi({
        topic: trimmedTopic,
        model: textModel,
        videoType: videoType || undefined,
        subType: subType || undefined,
        durationTier: durationTier || undefined,
        platform: platform || undefined,
        async: true,
      });

      if (!enqueueResponse.success) {
        failTask(taskId, enqueueResponse.message || '提交生成任务失败');
        message.error(enqueueResponse.message || '提交生成任务失败');
        return false;
      }

      const jobData = enqueueResponse.data as any;
      if (jobData?.jobId) {
        message.info('创意生成任务已提交，正在排队处理...');
        const pollResult = await pollJobStatus<{ script: string; summary?: string }>(jobData.jobId, {

          taskEntryId: taskId,
          interval: 2000,
          maxWaitTime: 10 * 60 * 1000,
          // 模型 ID：慢速模型（本机 oMLX 推理）按后端声明的 requestTimeoutMs 预算放宽轮询上限
          model: textModel,
          onPoll: () => {
            incrementPollCount(taskId);
          },
        });

        if (!pollResult.success) {
          failTask(taskId, pollResult.error || '执行失败');
          message.error(`创意生成失败: ${pollResult.error || '未知错误'}`);
          return false;
        }

        const script = pollResult.data?.script;
        const summary = pollResult.data?.summary || '';
        if (script) {
          return await finishWithResult(script, summary);
        }
        failTask(taskId, '任务完成但未返回脚本');
        message.error('任务完成但未返回脚本');
        return false;
      }

      // 同步模式回退（Redis 未启用时后端直接返回结果）
      const script = (enqueueResponse.data as any)?.script;
      const summary = (enqueueResponse.data as any)?.summary || '';
      if (script) {
        return await finishWithResult(script, summary);
      }
      failTask(taskId, '未返回脚本');
      message.error('未返回脚本');
      return false;
    } catch (error: any) {
      failTask(taskId, error.message || '未知错误');
      console.error('[generateCreativeIdea] 生成失败:', error);
      message.error(`生成失败: ${error.message || '未知错误'}`);
      return false;
    } finally {
      set({ isGeneratingIdea: false });
      loading.hide();
      const task = useTaskQueueStore.getState().tasks.find((t) => t.id === taskId);
      if (task && (task.status === 'running' || task.status === 'polling')) {
        removeTask(taskId);
      }
    }
  },
}));

// ========== step1 选择持久化（按项目，刷新后恢复） ==========
// creativeStore 是独立 zustand store，不经 workflowStore 的持久化链路，
// 这里把类型/子类型/时长档/平台/主题按项目写入 userStorage（与 shotlib_workflow_ 同惯例），
// 项目切换时恢复对应项目的选择。

/** 当前已恢复/持久化的项目ID（null 表示不在项目工作流内） */
let persistedProjectId: string | null = null;

/** 持久化字段白名单（isGeneratingIdea 等瞬态不持久化） */
const PERSISTED_SELECTION_FIELDS = ['videoType', 'subType', 'durationTier', 'platform', 'topic'] as const;

function persistCreativeSelections(state: CreativeState): void {
  if (!persistedProjectId || persistedProjectId === 'default') return;
  try {
    const snapshot: Record<string, string> = {};
    for (const key of PERSISTED_SELECTION_FIELDS) {
      snapshot[key] = (state as any)[key] ?? '';
    }
    userStorage.setItem(`shotlib_creative_${persistedProjectId}`, JSON.stringify(snapshot));
  } catch { /* ignore */ }
}

function restoreCreativeSelections(projectId: string): void {
  persistedProjectId = projectId;
  if (!projectId || projectId === 'default') return;
  // 无快照时必须重置为默认值——否则内存里残留的是上一个项目的选择，
  // 打开无缓存的新项目会"载入另一个项目的配置"（跨项目泄露）
  const resetToDefaults: Record<string, string> = {};
  for (const key of PERSISTED_SELECTION_FIELDS) resetToDefaults[key] = '';
  try {
    const raw = userStorage.getItem(`shotlib_creative_${projectId}`);
    if (!raw) {
      useCreativeStore.setState(resetToDefaults as any);
      return;
    }
    const saved = JSON.parse(raw);
    const patch: Record<string, string> = { ...resetToDefaults };
    for (const key of PERSISTED_SELECTION_FIELDS) {
      if (typeof saved[key] === 'string') patch[key] = saved[key];
    }
    useCreativeStore.setState(patch as any);
  } catch {
    useCreativeStore.setState(resetToDefaults as any);
  }
}

// 项目切换联动：workflowStore.currentProjectId 变化时恢复该项目的 step1 选择
useWorkflowStore.subscribe((state, prevState) => {
  const projectId = state.currentProjectId;
  if (projectId === prevState.currentProjectId) return;
  if (projectId && projectId !== 'default') {
    restoreCreativeSelections(projectId);
  } else {
    persistedProjectId = null;
  }
});

// 选择变化即落盘（含恢复时的回写，值不变无副作用）
useCreativeStore.subscribe((state) => persistCreativeSelections(state));
