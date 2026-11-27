/**
 * workflowStore.episode.ts — 片段生成与管理 Slice
 *
 * 包含：generateEpisodes, updateEpisode
 * 通过 createEpisodeVideoSlice / createEpisodeFrameSlice 组合视频/帧生成逻辑
 */
import { Modal } from 'antd';
import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import { resetMinimaxH3IrApi, buildGenerateEpisodesBody } from '../api/episodeApi';
import { buildEpisodeAssetPayloads } from '../utils/episodeAssets';
import { invalidateIrPrewarm } from './workflowStore.irEntry';
import { saveWorkflowStateToLocal, getCurrentProjectAspectRatio } from '../utils/workflowUtils';
import { mergeBatchEpisodes, pickBeatsPerBatch, splitScriptByBeats } from '../utils/episodeBatching';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { supportsFirstFrameVideo } from '@/shared/utils/videoModelCapability';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useLoadingStore } from '@/shared/stores/useLoadingStore';
import { createThinkingSink } from './workflowStore.script';
import { shouldPreview, triggerPreview } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import type { Episode } from '@/shared/types/index';
import { message } from '../../../../../shared/utils/message';
import { persistWorkflowState, saveToServer, cancelDebouncedSave } from './workflowStore.sync';
import { convertPromptToHtml, stripPromptToText, injectPortraitMarkers, createDedupeHtmlMarkers } from './workflowStore.episode.utils';
import { createEpisodeVideoSlice } from './workflowStore.episode.video';
import { createEpisodeFrameSlice } from './workflowStore.episode.frame';
import { createEpisodeDeriveSlice } from './workflowStore.episode.derive';

/**
 * 生成产物后处理（整集生成与单片段按简介重新生成共用，与后端 enrich 单 episode 产物对接）：
 * - 分镜时长钳制 + 机械注入形象照标记(兜底 LLM 漏标) + 标记转 HTML + 保留原始提示词
 * - 首末帧提示词回退构建(基于 rawPrompt)与 inject/convert
 * - firstLastFrameVideoPrompt 纯文本化
 * - htmlPrompt(videoPrompt 的 HTML 版)重建
 * existing=同 id 已存在片段(重新生成场景即目标片段自身)：保留用户已选模型/时长/首帧模型/生成方式；
 * overrides 供重新生成场景覆盖占位字段(id/index/衍生归属——结构属性不重算)。
 */
function processGeneratedEpisode(
  ep: any,
  characters: any[],
  scenes: any[],
  props: any[] | undefined,
  episodeNumber: number,
  opts: {
    maxShotDuration: number;
    fallbackVideoModel?: string;
    existing?: Episode;
    index: number;
    overrides?: Partial<Episode>;
  },
): Episode {
  const { existing, index, overrides } = opts;
  const preservedModel = existing?.model || opts.fallbackVideoModel || ep.model;
  const preservedVideoDuration = existing?.videoDuration || ep.videoDuration || 5;
  const preservedFrameModel = existing?.frameModel;
  // 尾帧图片模型同样要保留（此前只保留首帧的 ⇒ 片段重建后尾帧下拉框的选择丢失）
  const preservedLastFrameModel = existing?.lastFrameModel;
  const preservedVideoGenerationMode = existing?.videoGenerationMode || ep.videoGenerationMode || 'reference_image';
  const preservedFirstFramePrompt = existing?.firstFramePrompt || ep.firstFramePrompt || '';
  const preservedLastFramePrompt = existing?.lastFramePrompt || ep.lastFramePrompt || '';

  // 处理分镜提示词：限制时长 + 机械注入形象照标记（兜底 LLM 漏标）+ 片段内标记去重
  // + 转换标记为 HTML 标签 + 保留原始提示词
  const maxShotDuration = opts.maxShotDuration;
  // 片段内替换标记去重（convert 产物层硬保证）：convertPromptToHtml 输出两种形态——
  // ① 方括号包裹【角色:@<role…>名</role>】（注释，含【形象照:名】/【场景:#<scene…>】）
  // ② 裸标签 @<role …>名</role> / #<scene …>名</scene> / @<portrait …>名</portrait>。
  // 包裹形态先占位保护再处理裸标签（防内嵌标签被二次命中把首镜拆坏）；判重优先
  // character-id/scene-id。
  // 【2026-11-06 角色令牌契约升级】角色标记的去重语义由「重复 → 纯文本」改为
  // 「重复 → 保留头像标记、剥掉括号注释」：用户预期后续镜头里角色名依然显示头像，
  // 只是不再重复带形象照（形象照仍只在本片段首次出现处保留）。
  // 场景标记维持「重复 → 纯名」（场景图是全局前缀/全局收集，后续重复纯属冗余）。
  // 首末帧/referencePrompt 是独立图片生成任务（标记必须完整取参考图），不参与去重；
  // rawPrompt 保留 LLM 原样作存档与首末帧回退。
  const dedupeHtmlMarkers = createDedupeHtmlMarkers();
  // 片段内已出现过形象照标记的角色（2026-11-06 修复「后续分镜重复挂形象照」）：
  // injectPortraitMarkers 是逐 shot 调用的，不带这个集合的话每个分镜都会给该角色
  // 再挂一次形象照（且注入的可能是另一张，与首次出现处不一致）。
  // 集合从**已转换**的分镜提示词里扫 @<portrait character-id> 维护
  // （文本形态【形象照:名】在 convert 后也已变成标签形态，能被扫到）。
  const charactersWithPortrait = new Set<string>();
  const processedShots = (ep.shots || []).map((shot: any) => {
    const rawPromptWithPortrait = injectPortraitMarkers(shot.prompt || '', characters, episodeNumber, charactersWithPortrait);
    const rawRefWithPortrait = shot.referencePrompt ? injectPortraitMarkers(shot.referencePrompt, characters, episodeNumber) : '';
    const shotHtml = convertPromptToHtml(rawPromptWithPortrait, characters, scenes, props, episodeNumber);
    for (const m of shotHtml.matchAll(/@<portrait\s[^>]*character-id="([^"]+)"/g)) {
      charactersWithPortrait.add(m[1]);
    }
    return {
      ...shot,
      duration: Math.min(shot.duration || 1, maxShotDuration),
      prompt: dedupeHtmlMarkers(shotHtml),
      rawPrompt: rawPromptWithPortrait, // 保留原始提示词（未去重），供首尾帧回退等下游使用
      referencePrompt: rawRefWithPortrait ? convertPromptToHtml(rawRefWithPortrait, characters, scenes, props, episodeNumber) : '',
      rawReferencePrompt: rawRefWithPortrait,
    };
  }) || [];

  // 若后端未返回首帧/尾帧提示词，基于原始分镜提示词构建回退提示词
  // 使用 rawPrompt（原始未转换文本），避免 HTML 标签污染图片 AI 提示词
  let firstFramePrompt = preservedFirstFramePrompt;
  let lastFramePrompt = preservedLastFramePrompt;
  if (!firstFramePrompt && processedShots.length > 0) {
    const rawPrompt = processedShots[0].rawPrompt || processedShots[0].prompt || '';
    firstFramePrompt = `静态画面，${rawPrompt}`;
  }
  if (!lastFramePrompt && processedShots.length > 0) {
    const rawPrompt = processedShots[processedShots.length - 1].rawPrompt || processedShots[processedShots.length - 1].prompt || '';
    lastFramePrompt = `静态画面，${rawPrompt}`;
  }

  // 首尾帧视频生成提示词：仅作文字指导（首/尾帧图片才是参考图），保留纯文本，不做角色/场景标签化
  let firstLastFrameVideoPrompt = ep.firstLastFrameVideoPrompt || '';
  if (firstLastFrameVideoPrompt) {
    firstLastFrameVideoPrompt = stripPromptToText(firstLastFrameVideoPrompt);
  }

  return {
    ...ep,
    model: preservedModel,
    videoDuration: preservedVideoDuration,
    frameModel: preservedFrameModel,
    lastFrameModel: preservedLastFrameModel,
    videoGenerationMode: preservedVideoGenerationMode,
    shots: processedShots,
    firstFramePrompt: firstFramePrompt ? convertPromptToHtml(injectPortraitMarkers(firstFramePrompt, characters, episodeNumber), characters, scenes, props, episodeNumber) : '',
    lastFramePrompt: lastFramePrompt ? convertPromptToHtml(injectPortraitMarkers(lastFramePrompt, characters, episodeNumber), characters, scenes, props, episodeNumber) : '',
    firstLastFrameVideoPrompt,
    htmlPrompt: ep.htmlPrompt || dedupeHtmlMarkers(convertPromptToHtml(injectPortraitMarkers(ep.videoPrompt || '', characters, episodeNumber), characters, scenes, props, episodeNumber)),
    index,
    ...overrides,
  };
}


type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/** 并发保护：防止 generateEpisodes 被快速多次点击触发多次 LLM 调用和数据覆盖 */
let isGenerateEpisodesRunning = false;

/** 会使 H3 Context-IR 优化失效的片段字段(提示词/首末帧变化;模型/分辨率变化不影响 IR 输入) */
export const PROMPT_INVALIDATE_FIELDS = [
  'videoPrompt',
  'firstLastFrameVideoPrompt',
  'firstFramePrompt',
  'lastFramePrompt',
  'shots',
  'firstFrameImageUrl',
  'lastFrameImageUrl',
  'firstFrameImageAssetId',
  'lastFrameImageAssetId',
  // 前置提示词(2026-11-11):用户改完前置提示词必须让 H3 IR 缓存失效,
  // 否则 IR 仍用旧产物 → 用户的修改不生效(且前缀里的图号已重排,会与旧产物错位)
  'subjectPrefix',
  // 「首帧进 IR」开关(2026-11-23):开关改变 IR 的**参考图输入**(首帧图并入/移出),
  // 产物与新输入失配 → 必须作废并让按钮显示「未优化」;否则用户以为已优化、
  // 生成时才静默重跑一次 IR(¥5-7/片段)。
  'irIncludeFirstFrame',
];

export interface EpisodeSliceActions {
  /** 取消片段的视频生成（二次确认后调用）：未提交移出批量队列，已提交停止轮询并清除任务状态 */
  cancelEpisodeVideo: (episodeId: string) => void;

  generateEpisodes: () => Promise<void>;
  updateEpisode: (id: string, updates: any) => void;
  /**
   * 按修改后的片段简介重新生成本片段全部分镜提示词（Step4 片段卡片按钮）。
   * LLM 清单按当前分集 activeCharacterIds/activeSceneIds/activePropIds 过滤；
   * 保留原 id/index/视频模型/衍生归属/已生成视频；清空首末帧图与分镜参考图引用。
   * deepThinking 且模型为推理变体时走 SSE 流式（思考过程可见）；否则进 AI 队列
   * （任务面板可见进度，完成后自动应用）。返回提交是否成功（队列模式不代表生成完成）。
   */
  regenerateEpisodeShotsByDescription: (
    episodeId: string,
    opts?: { model?: string; deepThinking?: boolean },
  ) => Promise<boolean>;
  // 把一个片段选定的视频设置（分辨率/模型等）同步到本集所有未删除片段，并一次性持久化
  // （computeUpdates 按片段计算补丁，支持时长范围等逐片段差异；同时更新 store 级 videoModel 默认值，
  //  之后新增的片段沿用本次选择）
  syncVideoSettingsToAllEpisodes: (computeUpdates: (ep: Episode) => Partial<Episode>) => void;
  /**
   * 统一视频模型变更入口(批量档/PC单卡/移动端单卡三端共用的逻辑唯一来源):
   * 写全局 videoModel + 同步全部片段 model/时长校正/生成方式回退。
   * 批量提交逐片段读 episode.model,只写全局不同步片段会让档位选择静默失效
   * (2026-10-29 实证:build 库 69 条任务全部落 minimax-h3-r2v,与用户所选档位无关)。
   */
  applyVideoModelToAllEpisodes: (model: string) => void;
  // 追加一个空白片段，返回新片段 id（自动持久化）
  addEpisode: () => string;
  // 按 id 重排片段（activeId 移到 overId 位置，自动持久化）。
  // 不用下标：可见列表(过滤deleted+去重)与原始数组下标在 deleted 之后错位，历史bug源头
  reorderEpisodes: (activeId: string, overId: string) => void;
  // 在指定片段后面插入新片段，返回新片段 id（自动持久化）
  insertEpisodeAfter: (afterEpisodeId: string, episode: Episode) => string;
  // 软删除片段（标记 deleted=true，前端不显示但数据保留可恢复）
  removeEpisode: (episodeId: string) => void;
  // 从已生成视频的片段衍生新片段（截尾帧→上传→建场景→插片段），成功返回新片段 id，失败返回 null
  deriveEpisodeFromVideo: (episodeId: string) => Promise<{ newEpisodeId: string } | null>;
  // 衍生片段生成前置：截上一片段视频尾帧注入当前片段分镜1首帧参照（幂等），失败返回 false 中止生成
  prepareDerivativeFirstFrame: (episodeId: string) => Promise<boolean>;
  /** disableIrFirstFrame=true 时强制走基础态 IR（批量生成视频用：批量不支持「首帧进 IR」） */
  generateEpisodeVideo: (episodeId: string, assetIdMap?: Map<string, string>, opts?: { disableIrFirstFrame?: boolean }) => Promise<void>;
  getEpisodeVideoPreviewData: (episodeId: string) => { endpoint: string; body: any } | null;
  pollVideoTaskStatus: (episodeId: string, taskId: string, taskQueueTaskId?: string) => Promise<void>;
  /** 按既有 videoTaskId 恢复轮询（重试优先路径，不重新提交）；false=恢复被拒不可回退提交 */
  resumeVideoTaskByTaskId: (episodeId: string, videoTaskId: string, taskQueueTaskId: string) => Promise<boolean>;
  checkPendingVideoTasks: () => void;
  resumeBullVideoPolling: (taskQueueTaskId: string, jobId: string, episodeId: string) => void;
  generateShotReferenceImage: (episodeId: string, shotIndex: number, model?: string) => Promise<void>;
  batchGenerateReferenceImages: (model?: string) => Promise<void>;
  batchGenerateEpisodeShotReferences: (episodeId: string, model?: string) => Promise<void>;
  batchGenerateEpisodeFrames: (episodeId: string, model?: string) => Promise<void>;
}

// ============ 片段可见列表（组件渲染与 store 重排共用同一份定义） ============
// 历史事故(2026-10-26)：拖拽重排时组件按「过滤 deleted+去重后的可见下标」传参，
// store 却对「含 deleted 的原始数组」splice，两套下标在 deleted 片段之后错位 N 位，
// 表现为"拖15到14、实际交换13和14"。修复原则：下标一律不跨数组传递，重排按 id 定位；
// 展示顺序就是（每次变更后同步维护的）原始数组顺序，不引入独立排序字段。

/** 可见片段列表：过滤软删除 + 按 id 去重（与 EpisodeGenerate 渲染口径完全一致） */
export function getVisibleEpisodes(raw: Episode[] | null | undefined): Episode[] {
  if (!raw?.length) return [];
  const seen = new Set<string>();
  return raw.filter((ep) => {
    if (!ep || ep.deleted || !ep.id || seen.has(ep.id)) return false;
    seen.add(ep.id);
    return true;
  });
}

export function createEpisodeSlice(set: SetFn, get: GetFn): EpisodeSliceActions {
  const videoSlice = createEpisodeVideoSlice(set, get);
  const frameSlice = createEpisodeFrameSlice(set, get);
  const deriveSlice = createEpisodeDeriveSlice(set, get);

  return {
    generateEpisodes: async () => {
      const { script, topic, characters, scenes, props, textModel, videoModel, isGeneratingEpisodes } = get();
      if (!script.trim()) return;

      if (isGenerateEpisodesRunning || isGeneratingEpisodes) {
        console.warn('[generateEpisodes] 已有生成任务在运行，跳过重复触发');
        return;
      }
      isGenerateEpisodesRunning = true;

      const episodeNumberAtStart = get().currentEpisodeNumber ?? 1;
      console.log(`[generateEpisodes] START episode=${episodeNumberAtStart}`);

      const doGenerate = async () => {
        const existingEpisodes = get().episodes;

        set({ isGeneratingEpisodes: true, episodes: [] });
        const loading = useLoadingStore.getState();
        loading.show({ title: '正在生成片段...', description: '请稍候，AI 正在将剧本分解为片段' });
        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
        const episodePrompt = script?.substring(0, 500) || topic || '生成片段';
        const taskId = addTask({ type: 'episode-generate', name: '生成片段', status: 'running', prompt: episodePrompt, modelVariant: textModel });

        try {
          // ===== 深度思考分流：开关开启且模型为 reasoning 变体时走流式（loading 逐行展示思考） =====
          const episodeDeepThinkingFlag = get().episodeDeepThinking === true;
          const modelReasoningFlag = (get().textModels || []).find(m => m.id === textModel)?.reasoning === true;
          const useDeepThinking = episodeDeepThinkingFlag && modelReasoningFlag;
          // 决策链日志：定位"开关开了却没走流式/没显示思考"时分清是哪个条件不满足
          console.log(
            `[generateEpisodes] 深度思考分流判定: episodeDeepThinking=${episodeDeepThinkingFlag}` +
            ` textModel=${textModel} model.reasoning=${modelReasoningFlag}` +
            ` → useDeepThinking=${useDeepThinking}（${useDeepThinking ? 'SSE 流式+思考行' : '普通队列模式'}）`,
          );

          // ===== 分批生成（2026-11-15）=====
          // 恢复"第 1-4 集"节奏后，一集会有 30-45 个 15 秒片段 ⇒ 整集一次生成 =
          // 15 万-23 万 tokens（32k 模型必炸）+ 单次调用逼近 300 秒静默断流线。
          // ⇒ 按剧本节拍切批 → 逐批调用 → 合并（切批在前端；后端只提供正文预算与上限兜底）。
          // 按模型真实正文预算决定每批拍数：outputTokenBudget 由后端 /models 下发
          // （= variant.maxOutputTokens - 推理缓冲；未配置则为 undefined → 默认 3 拍）
          const textModelConfig = (get().textModels || []).find((m) => m.id === textModel);
          const textModelBudget = textModelConfig?.outputTokenBudget;
          const beatsPerBatch = pickBeatsPerBatch(textModelBudget);
          const batches = splitScriptByBeats(script, beatsPerBatch);
          console.log(
            `[generateEpisodes] 分批生成: ${batches.length} 批 × ≤${beatsPerBatch} 拍` +
            `（节拍 ${batches[0]?.from}-${batches[batches.length - 1]?.to}）` +
            ` 模型=${textModel} 正文预算=${textModelBudget ?? '未知(按默认3拍)'}`,
          );

          /** 生成一批（流式 or 队列），返回该批的 episodes 数组 */
          const generateOneBatch = async (batchText: string, batchIndex: number, prevBatchEnding: string, batchLabel: string): Promise<any[]> => {
            let data: any;

            if (useDeepThinking) {
              // 批次标题必须合并进深度思考标题：show() 会整体覆盖 title 并清空思考行，
              // 若沿用外层统一 show，批次进度会被这里再次覆盖 ⇒ 开思考后看不到「第 N/M 批」
              loading.show({
                title: `深度思考生成片段...${batchLabel}`,
                description: '思考过程将逐行显示...',
              });
              const thinking = createThinkingSink(loading.appendThinkingLine);
              const streamResult: { episodes?: any[]; truncated?: boolean } = {};
              let streamError: string | null = null;

              await workflowApi.generateEpisodesStreamApi(
                batchText, characters, scenes, textModel,
                episodeNumberAtStart, get().episodeMaxDuration || 15, props,
                {
                  onEvent: (ev) => {
                    if (ev.type === 'reasoning') {
                      thinking.push(ev.delta);
                    } else if (ev.type === 'done') {
                      streamResult.episodes = ev.episodes;
                      streamResult.truncated = ev.truncated;
                    } else if (ev.type === 'error') {
                      streamError = ev.message;
                    }
                  },
                  onError: (e) => {
                    streamError = e.message || '网络异常';
                  },
                },
                // 项目级创作模式：后端据此注入片段分解的模式叠加层
                get().creationMode,
                // 分批生成：批次 0 注入「上集结尾状态」，>0 注入「上一批末片段收尾画面」
                batchIndex,
                prevBatchEnding,
              );
              thinking.flush();

              if (streamError) {
                failTask(taskId, streamError);
                // 统一抛到 catch 分支弹失败弹窗（含重试按钮），不再用一闪而过的 toast
                throw new Error(`生成片段失败: ${streamError}`);
              }
              if (!Array.isArray(streamResult.episodes) || streamResult.episodes.length === 0) {
                failTask(taskId, '流式返回未包含片段数据');
                throw new Error('生成片段失败：未生成分段');
              }
              // 截断透明化：JSON 半截被后端修复管线截到最后一个完整片段时，
              // 保留结果但明确告警——「静默不全」变可见，用户可决定重新生成
              if (streamResult.truncated) {
                message.warning(`模型输出被截断，本批仅生成 ${streamResult.episodes.length} 个片段，建议重新生成或检查内容完整性`);
              }
              data = { episodes: streamResult.episodes };
            } else {
              // 期望落空可见提示：开关开着却因模型不支持走了普通模式——静默降级会让用户以为"思考过程没显示"
              if (episodeDeepThinkingFlag && !modelReasoningFlag) {
                message.warning(`当前文本模型(${textModel})不支持深度思考，已按普通模式生成；切换推理模型后重新生成可显示思考过程`);
              }
              const response = await workflowApi.generateEpisodesApi(batchText, characters, scenes, textModel, undefined, true, episodeNumberAtStart, get().episodeMaxDuration || 15, props, get().creationMode, batchIndex, prevBatchEnding);

              if (!response.success) {
                failTask(taskId, '提交失败');
                throw new Error('提交生成任务失败');
              }

              const jobData = response.data as any;

              if (jobData?.jobId) {
                const jobId = jobData.jobId;

                const pollResult = await workflowApi.pollJobStatus(jobId, {

                  taskEntryId: taskId,
                  interval: 3000,
                  // 130 分钟：后端单次生成超时 40min × Bull 全局 attempts=3 = 最坏 120min，
                  // 再留 10min 余量，避免「后端还在重试、前端先报轮询超时」。
                  maxWaitTime: 130 * 60 * 1000,
                  // 模型 ID：慢速模型按后端声明的 requestTimeoutMs 预算放宽轮询上限
                  model: textModel,
                  onPoll: (attempt) => {
                    incrementPollCount(taskId);
                  },
                });

                if (!pollResult.success) {
                  failTask(taskId, pollResult.error || '执行失败');
                  throw new Error(`生成片段失败: ${pollResult.error || '未知错误'}`);
                }

                data = pollResult.data;
              } else {
                data = response.data;
              }
            }

            const resultWrapper = data as any;
            if (resultWrapper?.success === false) {
              const errorMsg = resultWrapper?.error || '生成片段失败';
              console.error('[generateEpisodes] 后端返回业务错误:', resultWrapper);
              throw new Error(errorMsg);
            }

            // 截断透明化（队列路径）：后端修复管线把半截 JSON 裁到最后一个完整片段时
            // data.truncated=true——与流式分支同文案告警，「静默不全」变可见
            if ((data as any)?.truncated) {
              message.warning(`模型输出被截断，本批仅生成 ${((data as any)?.episodes || []).length} 个片段，建议重新生成或检查内容完整性`);
              console.warn(
                `[generateEpisodes] 队列路径截断告警: truncated=true, repairStrategy=${(data as any)?.repairStrategy}`,
              );
            }

            const raw = (data as any)?.episodes || data;
            if (!Array.isArray(raw)) {
              console.error('[generateEpisodes] 后端返回的 data.episodes 不是数组:', data);
              throw new Error('生成片段失败：后端返回数据格式错误');
            }
            if (raw.length === 0) {
              console.error('[generateEpisodes] 后端返回的 episodes 为空数组:', data);
              throw new Error('生成片段失败：未生成分段');
            }
            return raw;
          };

          // 逐批生成（任一批失败 ⇒ 整体失败，不落半集状态）
          // 批次衔接：第 N+1 批的第一个片段要承接第 N 批末片段的收尾画面（否则批次边界画面断裂）
          const batchResults: any[][] = [];
          let prevBatchEnding = '';
          for (let bi = 0; bi < batches.length; bi++) {
            const batch = batches[bi];
            // 批次标签：深度思考分支会拼进自己的标题（见 generateOneBatch），
            // 非思考分支直接用作 loading 标题——两条路径都能看到批次进度
            const batchLabel = batches.length > 1
              ? `（第 ${bi + 1}/${batches.length} 批 · 节拍 ${batch.from}-${batch.to}）`
              : '';
            if (batches.length > 1 && !useDeepThinking) {
              loading.show({
                title: `正在生成片段...${batchLabel}`,
                description: 'AI 正在将剧本分解为片段',
              });
            }
            const eps = await generateOneBatch(batch.text, bi, prevBatchEnding, batchLabel);
            batchResults.push(eps);
            const lastEp = eps[eps.length - 1];
            prevBatchEnding = (lastEp?.lastFramePrompt || lastEp?.description || '') as string;
          }

          // 合并各批并把 index 重排为 0..N-1（index 由前端在 processGeneratedEpisode 分配）
          const rawEpisodes = mergeBatchEpisodes(batchResults);

          // 将角色名和场景名替换为 HTML 格式的标记
          const episodesWithHtml = rawEpisodes.map((ep: any, index: number) =>
            processGeneratedEpisode(ep, characters, scenes, props, episodeNumberAtStart, {
              maxShotDuration: get().episodeMaxDuration || 15,
              fallbackVideoModel: videoModel,
              existing: existingEpisodes.find((e) => e.id === ep.id),
              index,
            }),
          );

          // 新片段已就位：解除「主动清空」标记（后续保存按 replace 走，不再带 clear）
          set({
            episodes: episodesWithHtml,
            isGeneratingEpisodes: false,
            composedVideoUrl: '',
            episodesClearRequest: false,
          });

          const projectId = get().currentProjectId;
          if (projectId && projectId !== 'default') {
            persistWorkflowState(projectId, episodeNumberAtStart);
          }

          // 保存到 localStorage（兼容旧 key）
          try {
            const state = get();
            const partialState = {
              currentStep: state.currentStep,
              topic: state.topic,
              script: state.script,
              textModel: state.textModel,
              agentType: state.agentType,
              skills: state.skills,
              imageModel: state.imageModel,
              videoModel: state.videoModel,
              characters: state.characters,
              scenes: state.scenes,
              era: state.era,
              relationshipNetwork: state.relationshipNetwork,
              previousEpisodeScript: state.previousEpisodeScript,
              episodes: episodesWithHtml,
              textModels: state.textModels,
              imageModels: state.imageModels,
              videoModels: state.videoModels,
              activeCharacterIds: state.activeCharacterIds,
              activeSceneIds: state.activeSceneIds,
            };
            saveWorkflowStateToLocal(projectId || 'default', episodeNumberAtStart, partialState);
            console.log(`[generateEpisodes] END saving projectId=${projectId}, episode=${episodeNumberAtStart}, episodesCount=${episodesWithHtml.length}, activeCharIds=${state.activeCharacterIds.length}`);
          } catch (syncErr) {
            console.error('[generateEpisodes] 同步到后端失败:', syncErr);
          }

          // 显式同步到后端，避免依赖 debouncedSave 的延迟（旧版行为恢复）。
          // 关键加固(2026-10-07):此保存是片段数据的唯一落库时机,失败且无兜底时
          // 页面一刷新片段即永久丢失(连续三集事故 ep4/5/6 同模式)。改为:
          // 1) 失败自动重试 3 次(指数退避 2s/4s/8s)
          // 2) 全部失败则显著警告用户"勿刷新",并安排后台每 20s 重试直到成功
          let savedOk = false;
          try {
            const currentState = get();
            if (projectId && projectId !== 'default') {
              for (let attempt = 1; attempt <= 3 && !savedOk; attempt++) {
                savedOk = await saveToServer(currentState, episodeNumberAtStart);
                if (!savedOk && attempt < 3) {
                  console.warn(`[generateEpisodes] 保存失败,${2 ** attempt}s 后重试(${attempt}/3)`);
                  await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
                  currentState.episodes = get().episodes; // 重试前刷新为最新
                }
              }
            }
          } catch (syncErr) {
            console.error('[generateEpisodes] 同步到后端异常:', syncErr);
          }
          if (!savedOk) {
            // 项目 message 封装为字符串签名;duration=0 表示不自动消失,需用户手动关闭
            message.error(
              '片段已生成,但保存到服务器失败!请勿刷新/关闭页面,系统将持续重试;若长时间提示请截图反馈',
              0,
            );
            // 后台持续重试直到成功(每 20s),期间用户任何操作触发的防抖保存也可能顺带救回
            const retryLoop = async () => {
              for (let i = 0; i < 30; i++) {
                await new Promise((r) => setTimeout(r, 20000));
                const st = get();
                if (!st.episodes?.length) return; // 已被清空则停止
                const ok = await saveToServer(st, episodeNumberAtStart).catch(() => false);
                if (ok) {
                  message.success('片段数据已补存成功');
                  return;
                }
              }
            };
            void retryLoop();
          } else {
            message.success(`片段生成完成并已保存(${episodesWithHtml.length} 个)`);
          }

          // 所有持久化操作完成后才标记任务完成
          completeTask(taskId, { episodes: episodesWithHtml });
        } catch (error: any) {
          console.error('[generateEpisodes] 生成片段失败:', error);
          console.error('[generateEpisodes] 错误堆栈:', error?.stack);
          const errMsg = error?.message || '生成片段失败';
          failTask(taskId, errMsg);
          set({ isGeneratingEpisodes: false });
          // 失败弹窗：显示错误详情 + 重试按钮（点重试重新走完整生成流程）
          Modal.confirm({
            title: '片段生成失败',
            content: errMsg,
            okText: '重试',
            cancelText: '关闭',
            // 高于全局 loading 遮罩的 9999，确保弹窗不被遮挡
            zIndex: 10000,
            onOk: () => {
              void doGenerate();
            },
          });
        } finally {
          isGenerateEpisodesRunning = false;
          const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
          if (task && (task.status === 'running' || task.status === 'polling')) {
            removeTask(taskId);
          }
          loading.hide();
        }
      };

      if (shouldPreview()) {
        // 预览与真实生成**必须用同一个请求体构造器**（2026-11-06 修复）：
        // 此前这里手搓了一份「最小字段集」，漏了 artStyle/subStyle/agentType（→ 预览里
        // 视觉风格契约块消失）与 aspectRatio（→ 预览里画幅镜头合同块消失），
        // 用户看预览会误以为「合同没生效」。字段清单手抄必然漂移 —— 直接复用。
        triggerPreview(
          {
            endpoint: '/api/creator/episode/generate',
            body: buildGenerateEpisodesBody(
              script,
              characters,
              scenes,
              textModel,
              undefined,
              undefined,
              episodeNumberAtStart,
              get().episodeMaxDuration || 15,
              props,
              get().creationMode,
            ),
          },
          doGenerate
        ).catch(() => {
          // 用户取消预览时 doGenerate 不会执行，其 finally 块无法重置并发保护标志，
          // 需在此手动重置，否则后续点击会被误判为"已有生成任务在运行"而静默跳过。
          isGenerateEpisodesRunning = false;
        });
        return;
      }

      await doGenerate();
    },

    updateEpisode: (id: string, updates: any) => {
      // H3 Context-IR 失效检测:提示词相关字段实际变化且片段使用 H3 模型时,
      // 重置该片段的优化状态(minimaxh3_prompt_cache ir_processed=false),下次生成重新优化。
      // 批量/轮询期间的状态补丁(isGenerating/videoTaskStatus 等)不含这些字段,不会误触发。
      const prevEpisode = get().episodes.find((ep) => ep.id === id);
      const promptFieldChanged = prevEpisode
        ? PROMPT_INVALIDATE_FIELDS.some(
            (f) => f in updates && JSON.stringify((updates as any)[f]) !== JSON.stringify((prevEpisode as any)[f]),
          )
        : false;

      set((state) => ({
        episodes: state.episodes.map((ep) =>
          ep.id === id ? { ...ep, ...updates } : ep
        ),
      }));

      if (promptFieldChanged) {
        const ep = get().episodes.find((e) => e.id === id);
        const model = get().videoModels.find((m) => m.id === ep?.model);
        if (model?.supports?.context_ir === true) {
          // 「首帧进 IR」开关(2026-11-23 复审修复):开关打开时衍生首帧图**进了 IR 输入**
          //   (referenceImageUrls),于是下面「首/尾帧字段变化不重置 IR 缓存」两条豁免的前提
          //   (帧不进 IR 输入)不再成立:
          //   尾帧重截(上一片段视频重出 → capture-last-frame 重截)会改变 IR 输入图集,
          //   但提示词快照逐字不变(提示词里只有「首帧严格参考 [图1]」,不含图片 URL)
          //   → 后端缓存(判据=prompt_snapshot 逐字一致)会误判命中,复用按**旧首帧**写的
          //     产物 → 视频首帧是新的、提示词描述的是旧的 → 承接失效(正是本需求要修的东西)。
          //   故:开关打开时首帧字段变化必须重置 IR;末帧字段(r2v 下仍不进 IR 输入)维持豁免。
          //   判定口径与装配层 isDerivativeFirstFrameMode 完全一致(只有该模式的片段才会并入首帧图)。
          const irIncludesFirstFrame =
            (ep as any).irIncludeFirstFrame === true &&
            ep?.isDerivative === true &&
            ((ep as any).derivativeRefMode ?? 'first_frame') === 'first_frame';
          const FIRST_FRAME_FIELDS = [
            'firstFrameImageUrl',
            'firstFrameImageAssetId',
            'firstFrameSourceVideoUrl',
          ];
          // fixes-20261023-1/20261024-1 衍生尾帧与 IR 解耦:衍生片段(first_frame 模式,H3 新契约)
          // 的尾帧走 derivativeFirstFrames 字段,根本不进 IR 输入(IR 只吃片段基础态),重截尾帧
          // (前序重出/勾「包含已生成」重跑)不该作废 IR 缓存——否则 IR 复用收益残缺,每个衍生
          // 片段仍重复 IR 重复付费。
          // 放行条件:衍生 first_frame 模式 + H3 模型 + 变更仅命中衍生尾帧三字段
          //          + **「首帧进 IR」未打开**(打开时尾帧确实进 IR 输入,必须重置)。
          // 依赖前置:衍生场景资产(尾帧截图)入库即 isCompliant=true,追加场景只在本体送审
          // 完毕后才添加(见 CLAUDE.md 合规机制),否则放行会让未审尾帧被循环提交。
          // fl2v(首尾帧模式,IR 输入含 firstFrameUrl)与其他模型不在此列,照旧 reset;
          // videoPrompt/shots 等其他字段变化照旧 reset(IR 提示词快照含这些字段)。
          const isDerivativeFirstFrameH3 =
            !irIncludesFirstFrame &&
            ep?.isDerivative === true &&
            (ep as any).derivativeRefMode !== 'video' &&
            model?.supports?.context_ir === true;
          const derivativeTailFieldsOnly =
            isDerivativeFirstFrameH3 &&
            PROMPT_INVALIDATE_FIELDS.every(
              (f) =>
                !(f in updates) ||
                JSON.stringify((updates as any)[f]) === JSON.stringify((prevEpisode as any)[f]) ||
                f === 'firstFrameImageUrl' ||
                f === 'firstFrameImageAssetId' ||
                f === 'firstFrameSourceVideoUrl',
            );
          // fixes-20261030-2 r2v 首末帧豁免:模型不支持 first_frame(走 with-references)时,
          // 首/尾帧与 AssetId 不进 IR 输入——后端 assembleMinimaxH3IrInputs 对 r2v 只吃
          // referenceImageUrls,衍生尾帧走 derivativeFirstFrames 后置拼接(prompt_cache 行
          // 的 images_sig 实测重跑前后一致)。前序视频重出→capture-last-frame 重截首帧
          // 会写 firstFrameImageUrl/AssetId,若照旧 reset,该片段白跑一遍 IR(stable
          // 2026-10-30 13:07 实测:输入零变化,IR 纯重复 1 分钟)。fl2v 模型(输入含首末帧)
          // 与 videoPrompt/shots 等提示词字段变化不在此列,照旧 reset。
          // ⚠️ 「首帧进 IR」打开时首帧字段**进了** IR 输入 → 首帧字段不再适用本豁免
          //   (末帧字段在 r2v 下仍不进 IR 输入,豁免照旧)。
          const R2V_FRAME_ONLY_FIELDS = [
            'firstFrameImageUrl',
            'firstFrameImageAssetId',
            'firstFrameSourceVideoUrl',
            'lastFrameImageUrl',
            'lastFrameImageAssetId',
          ];
          // r2v 判定：**首帧能力位两套口径都认**（单标志 first_last_frame / 双标志 first_frame）
          // —— ComfyUI 的 fl2v 变体（H3/Pika 首尾帧）声明的是单标志 first_last_frame，
          //    只认 first_frame 会把 **fl2v 误判成 r2v** ⇒ 首/尾帧字段变化被按 r2v 豁免
          //    （不重置 IR）⇒ IR 快照与实际首尾帧不一致（fl2v 的首尾帧是**进 IR 输入**的，
          //    见后端 assembleMinimaxH3IrInputs 的 imageUrls=[firstFrameUrl,lastFrameUrl]）。
          const isR2vContextIr =
            model?.supports?.context_ir === true &&
            !supportsFirstFrameVideo(model?.supports);
          const r2vFrameFieldsOnly =
            isR2vContextIr &&
            PROMPT_INVALIDATE_FIELDS.every(
              (f) =>
                !(f in updates) ||
                JSON.stringify((updates as any)[f]) === JSON.stringify((prevEpisode as any)[f]) ||
                (R2V_FRAME_ONLY_FIELDS.includes(f) &&
                  !(irIncludesFirstFrame && FIRST_FRAME_FIELDS.includes(f))),
            );
          if (derivativeTailFieldsOnly) {
            console.log(`[updateEpisode] 衍生尾帧字段变化(已IR剥离,不重置IR缓存) episode=${id} 变更字段=${PROMPT_INVALIDATE_FIELDS.filter((f) => f in updates)}`);
          } else if (r2vFrameFieldsOnly) {
            console.log(`[updateEpisode] r2v 首末帧字段变化(不进IR输入,不重置IR缓存) episode=${id} 变更字段=${PROMPT_INVALIDATE_FIELDS.filter((f) => f in updates)}`);
          } else {
            console.log(`[updateEpisode] H3 片段提示词/首末帧变更,重置 IR 状态 episode=${id} 变更字段=${PROMPT_INVALIDATE_FIELDS.filter((f) => f in updates)}`);
            // fire-and-forget:即使失败,adapter 侧快照比对也会自动识别并重处理(双保险)
            resetMinimaxH3IrApi(id).catch((e) =>
              console.warn(`[updateEpisode] IR 重置请求失败(忽略,提交时有快照兜底) episode=${id}:`, e?.message),
            );
            // 同步清除本会话预热登记:否则下次生成 prewarm 因登记位命中跳过,
            // 面板不再出现 IR 条目,IR 退回 adapter 内静默执行
            invalidateIrPrewarm(id);
          }
        }
      }

      // 手动触发持久化，确保分集数据立即保存
      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        const currentState = get();
        saveToServer(currentState, episodeNumber).catch((e: any) => {
          console.error('[updateEpisode] 同步到后端失败:', e);
        });
      }
    },

    regenerateEpisodeShotsByDescription: async (episodeId, opts) => {
      const state = get();
      const target = state.episodes.find((ep) => ep.id === episodeId);
      if (!target) {
        message.error('片段不存在');
        return false;
      }
      if (!target.description?.trim()) {
        message.warning('请先填写片段简介');
        return false;
      }

      const episodeNumber = state.currentEpisodeNumber ?? 1;
      // 片段在整集中的真实下标：与 UI 展示同源（过滤 deleted+去重），
      // 衍生判定"第 1 个片段恒 false"/相邻锚点(prev/next)依赖真实展示位置
      const sortedEpisodes = getVisibleEpisodes(state.episodes);
      const episodeIndex = sortedEpisodes.findIndex((ep) => ep.id === episodeId);
      if (episodeIndex < 0) {
        message.error('片段不在有效列表中');
        return false;
      }
      // 相邻片段锚点：首镜承接上一片段结尾，末镜衔接下一片段首帧（无则省略）
      const prevEp = episodeIndex > 0 ? sortedEpisodes[episodeIndex - 1] : undefined;
      const nextEp = episodeIndex < sortedEpisodes.length - 1 ? sortedEpisodes[episodeIndex + 1] : undefined;

      const model = opts?.model || state.textModel;
      const deepThinkingFlag = opts?.deepThinking === true;
      const modelReasoningFlag = (state.textModels || []).find((m) => m.id === model)?.reasoning === true;
      const useDeepThinking = deepThinkingFlag && modelReasoningFlag;
      console.log(
        `[regenerateEpisodeShotsByDescription] 分流判定: deepThinking=${deepThinkingFlag}` +
        ` model=${model} reasoning=${modelReasoningFlag} → ${useDeepThinking ? 'SSE 流式' : 'AI 队列'}`,
      );
      // 深开但模型不支持：降级普通队列并明示（对齐 generateEpisodes 行为，不静默）
      if (deepThinkingFlag && !modelReasoningFlag) {
        message.warning(`当前文本模型(${model})不支持深度思考，已按普通模式生成`);
      }

      // 应用段（两种模式共用）：processGeneratedEpisode 后处理 + 清图 + updateEpisode
      const applyRegeneratedEpisode = (rawEpisode: any, truncated?: boolean, repairStrategy?: string) => {
        const processed = processGeneratedEpisode(
          rawEpisode,
          state.characters,
          state.scenes,
          state.props,
          episodeNumber,
          {
            maxShotDuration: state.episodeMaxDuration || 15,
            existing: target,
            index: target.index ?? episodeIndex,
            overrides: {
              id: target.id,
              index: target.index ?? episodeIndex,
              isDerivative: target.isDerivative,
              continuity: target.continuity,
            },
          },
        ) as Episode;
        // 分镜与首末帧提示词已换血：旧首末帧图/分镜参考图与新提示词不匹配，清空引用
        // （不删 image_asset 行）；视频生成字段(generatedVideoUrl/videoTaskId 等)保留
        const clearedShots = (processed.shots || []).map((shot: any) => ({
          ...shot,
          referenceImageUrl: '',
          referenceImageAssetId: '',
          isGeneratingReferenceImage: false,
          useReferenceAsFirstFrame: false,
        }));
        get().updateEpisode(episodeId, {
          description: processed.description || target.description,
          title: processed.title || target.title,
          shots: clearedShots,
          videoPrompt: processed.videoPrompt,
          firstFramePrompt: processed.firstFramePrompt,
          lastFramePrompt: processed.lastFramePrompt,
          firstLastFrameVideoPrompt: processed.firstLastFrameVideoPrompt,
          htmlPrompt: (processed as any).htmlPrompt,
          firstFrameImageUrl: '',
          firstFrameImageAssetId: '',
          lastFrameImageUrl: '',
          lastFrameImageAssetId: '',
        });
        console.log(`[regenerateEpisodeShotsByDescription] 完成 episode=${episodeId} shots=${clearedShots.length} truncated=${truncated ?? false} repair=${repairStrategy || '(无)'}`);
      };

      // LLM 清单：按当前分集 activeIds 收窄（空则全量兜底），避免引用其它分集资产
      const buildPayloads = () =>
        buildEpisodeAssetPayloads(
          get().characters,
          get().scenes,
          get().props,
          episodeNumber,
          {
            characterIds: get().activeCharacterIds,
            sceneIds: get().activeSceneIds,
            propIds: get().activePropIds,
          },
        );
      const buildBodyBase = () => {
        const { filteredCharacters, filteredScenes, filteredProps } = buildPayloads();
        return {
          model,
          title: target.title,
          description: target.description,
          episodeIndex,
          characters: filteredCharacters,
          scenes: filteredScenes,
          props: filteredProps,
          episodeNumber,
          maxEpisodeDuration: state.episodeMaxDuration || 15,
          creationMode: state.creationMode,
          // 剧本类型（项目级）：注入单片段重生成提示词的题材指引块，与整集生成同源
          genre: state.genre || undefined,
          agentType: state.agentType || undefined,
          subStyle: state.subStyle || undefined,
          artStyle: state.artStyle || undefined,
          // 项目画幅（2026-11-06 画幅镜头合同）：与整集生成同源，
          // 且与视频提交用的 ratio 同源（同一个 getCurrentProjectAspectRatio()）
          aspectRatio: getCurrentProjectAspectRatio(),
          anchorPrevious: prevEp?.lastFramePrompt || undefined,
          anchorNext: nextEp?.firstFramePrompt || undefined,
        };
      };

      try {
        if (useDeepThinking) {
          // ===== SSE 流式（深度思考）：loading 逐行展示思考过程，done 携带 episode =====
          const loading = useLoadingStore.getState();
          loading.show({ title: '深度思考重新生成分镜...', description: '思考过程将逐行显示...' });
          const thinking = createThinkingSink(loading.appendThinkingLine);
          const streamResult: { episode?: any; truncated?: boolean; repairStrategy?: string } = {};
          let streamError: string | null = null;
          try {
            await workflowApi.regenerateEpisodeShotsStreamApi(buildBodyBase(), {
              onEvent: (ev) => {
                if (ev.type === 'reasoning') {
                  thinking.push(ev.delta);
                } else if (ev.type === 'done') {
                  streamResult.episode = ev.episode;
                  streamResult.truncated = ev.truncated;
                  streamResult.repairStrategy = ev.repairStrategy;
                } else if (ev.type === 'error') {
                  streamError = ev.message;
                }
              },
              onError: (e) => { streamError = streamError || e.message; },
            });
          } finally {
            loading.hide();
          }
          if (streamError) {
            message.error(streamError);
            return false;
          }
          if (!streamResult.episode) {
            message.error('重新生成分镜失败：流式返回未包含片段数据');
            return false;
          }
          if (streamResult.truncated) {
            message.warning('模型输出被截断，分镜可能不完整，建议重新生成');
          }
          applyRegeneratedEpisode(streamResult.episode, streamResult.truncated, streamResult.repairStrategy);
          message.success('分镜提示词已重新生成');
          return true;
        }

        // ===== AI 队列（普通模式）：任务面板可见进度，不阻塞；轮询结果后自动应用 =====
        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
        const taskId = addTask({
          type: 'episode-shots-regeneration',
          name: `重新生成分镜: ${target.title}`,
          status: 'running',
          prompt: target.description,
          modelVariant: model,
          metadata: { kind: 'episode-shots-regeneration', episodeId },
        });
        try {
          const response = await workflowApi.regenerateEpisodeShotsApi({ ...buildBodyBase(), async: true });
          if (!response.success || !response.data?.jobId) {
            failTask(taskId, response.message || '提交失败');
            message.error(response.message || '提交失败');
            return false;
          }
          message.info('已加入任务队列，完成后自动应用');
          // 轮询队列 job 直到完成：全程 await——按钮 loading 覆盖到生成完成（防重复提交），
          // 但只占用按钮自身，不阻塞页面其它交互；applyRegeneratedEpisode 闭包内全走 get()，
          // 期间组件卸载也能安全应用
          const pollResult = await workflowApi.pollJobStatus<{ episode: any; truncated?: boolean; repairStrategy?: string }>(
            response.data!.jobId!,
            {
              taskEntryId: taskId,
              interval: 3000,
              maxWaitTime: 60 * 60 * 1000,
              // 模型 ID：慢速模型按后端声明的 requestTimeoutMs 预算放宽轮询上限
              model,
              onPoll: () => incrementPollCount(taskId),
            },
          );
          if (!pollResult.success || !pollResult.data?.episode) {
            failTask(taskId, pollResult.error || '任务执行失败');
            message.error(pollResult.error || '重新生成分镜失败');
            return false;
          }
          completeTask(taskId, { shots: pollResult.data.episode?.shots?.length ?? 0 });
          if (pollResult.data.truncated) {
            message.warning('模型输出被截断，分镜可能不完整，建议重新生成');
          }
          applyRegeneratedEpisode(pollResult.data.episode, pollResult.data.truncated, pollResult.data.repairStrategy);
          message.success('分镜提示词已重新生成');
          return true;
        } catch (err: any) {
          removeTask(taskId);
          throw err;
        }
      } catch (err: any) {
        console.error('[regenerateEpisodeShotsByDescription] 失败:', err);
        message.error(err?.message || '重新生成分镜失败');
        return false;
      }
    },

    // 把一个片段选定的视频设置同步到本集所有未删除片段（分辨率/模型联动），一次性持久化
    syncVideoSettingsToAllEpisodes: (computeUpdates) => {
      const patchById = new Map<string, Partial<Episode>>();
      let newDefaultModel: string | undefined;
      set((state) => ({
        episodes: state.episodes.map((ep) => {
          if (ep.deleted) return ep;
          const patch = computeUpdates(ep);
          if (Object.keys(patch).length === 0) return ep;
          patchById.set(ep.id, patch);
          if (typeof patch.model === 'string') newDefaultModel = patch.model;
          return { ...ep, ...patch };
        }),
        // 同步更新 store 级默认视频模型，之后新增的片段沿用本次选择
        ...(newDefaultModel ? { videoModel: newDefaultModel } : {}),
      }));

      if (patchById.size === 0) return;
      // 手动触发持久化，确保选择刷新后重新载入（与 updateEpisode 同一保存通道）
      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        saveToServer(get(), episodeNumber).catch((e: any) => {
          console.error('[syncVideoSettingsToAllEpisodes] 同步到后端失败:', e);
        });
      }
    },

    /**
     * 统一视频模型变更入口(批量档/PC单卡/移动端单卡三端共用,逻辑唯一来源):
     * 先写全局 videoModel(空项目也持久化选择),再同步全部片段的 model/时长校正/生成方式回退。
     * 批量提交逐片段读 episode.model——缺了片段同步这一步,批量档位就是摆设。
     */
    applyVideoModelToAllEpisodes: (model) => {
      const { videoModels } = get();
      const newModel = videoModels.find((m) => m.id === model);
      // 全局默认先落:即使当前 0 片段,选择也要持久化供后续新增片段沿用
      set({ videoModel: model });
      get().syncVideoSettingsToAllEpisodes((ep) => {
        const newDurationConfig = newModel?.duration;
        let newVideoDuration = ep.videoDuration ?? newDurationConfig?.default ?? 5;
        if (newDurationConfig) {
          // 如果当前时长不在新模型支持范围内，调整为默认值
          if (newVideoDuration === -1 && !newDurationConfig.allowAuto) {
            newVideoDuration = newDurationConfig.default;
          } else if (newVideoDuration !== -1 && (newVideoDuration < newDurationConfig.min || newVideoDuration > newDurationConfig.max)) {
            newVideoDuration = newDurationConfig.default;
          }
        }
        // 如果新模型不支持全能参考，重置生成方式为首尾帧
        const supportsReferenceImage = !!newModel?.supports?.reference_image;
        const updates: Partial<Episode> = { model, videoDuration: newVideoDuration };
        if (!supportsReferenceImage) {
          updates.videoGenerationMode = 'first_last_frame';
        }
        return updates;
      });
    },

    // 追加空白片段（返回新片段 id），复用与 updateEpisode 相同的持久化路径
    addEpisode: () => {
      const { episodes, videoModel } = get();
      const newEpisode: Episode = {
        id: crypto.randomUUID(),
        title: `片段${episodes.length + 1}`,
        description: '',
        videoPrompt: '',
        model: videoModel, // 沿用当前默认视频模型（分辨率/模型一处选定处处同步，默认模型随之更新）
        videoGenerationMode: 'reference_image', // 必填，与默认 tab 一致
        videoDuration: 5, // 必填
        // 沿用本集最后一个未删除片段的分辨率选择，保持与全局同步选择一致（新片段默认 480p）
        videoResolution: [...episodes].reverse().find((e) => !e.deleted)?.videoResolution ?? '480p',
        shots: [],
        // 唯一的大 index（= 当前片段数），避免后续中间插入时与现有片段 index 冲突被覆盖
        index: episodes.length,
      };
      set((state) => ({ episodes: [...state.episodes, newEpisode] }));

      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        // 完整保存（项目级+分集级+缓存）+ 取消防抖旧快照竞态，确保新片段可靠持久化、刷新不丢失
        cancelDebouncedSave();
        saveToServer(get(), episodeNumber).then((ok) => {
          console.log('[addEpisode] saveToServer ok=', ok, 'eps=', get().episodes.length);
        }).catch((e: any) => {
          console.error('[addEpisode] 保存失败:', e);
        });
      }
      return newEpisode.id;
    },

    // 按 id 重排片段（activeId 移到 overId 的位置），复用与 updateEpisode 相同的持久化路径。
    // 按 id 而非下标：组件可见列表(过滤 deleted+去重)与原始数组的下标在 deleted 片段
    // 之后错位 N 位，历史上按可见下标 splice 原始数组导致"拖15换的是13/14"，结构性杜绝
    reorderEpisodes: (activeId: string, overId: string) => {
      if (!activeId || !overId || activeId === overId) return;
      set((state) => {
        // 与组件渲染同源：同一份过滤+去重定义（见文件头共享函数）
        const visible = getVisibleEpisodes(state.episodes);
        const from = visible.findIndex((e) => e.id === activeId);
        const to = visible.findIndex((e) => e.id === overId);
        if (from === -1 || to === -1 || from === to) return state;

        const next = [...visible];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        const orderById = new Map(next.map((e, i) => [e.id, i]));

        // 写回原始数组：可见项按新顺序依次填入原可见槽位（deleted/无效项原地锚定不动，
        // 重复 id 只消费一次与去重口径一致）——原始数组可见序 == 新展示序
        const consumed = new Set<string>();
        const iter = next.values();
        const rebuilt = state.episodes.map((ep) => {
          if (ep && !ep.deleted && ep.id && orderById.has(ep.id) && !consumed.has(ep.id)) {
            consumed.add(ep.id);
            const nv = iter.next();
            return nv.done ? ep : nv.value;
          }
          return ep;
        });
        // index 保持"原始数组位"重写（与旧实现语义一致，
        // 后端 syncScenesFromEpisodeData 按 index 匹配 scene 行）
        const reindexed = rebuilt.map((ep, idx) => ({ ...ep, index: idx }));
        console.log(
          `[reorderEpisodes] by-id ${activeId.slice(0, 8)}(${moved?.title}) ${from}->${to}(` +
          `${visible[to]?.title}); deleted锚定数=${state.episodes.length - next.length}`,
        );
        return { episodes: reindexed };
      });

      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        // 显式保存前取消防抖旧快照(同 insertEpisodeAfter 先例):reorder 的 set 已触发订阅,
        // 1s 后的防抖保存会与本次显式保存撞版本号(409 冲突重试风暴)
        cancelDebouncedSave();
        saveToServer(get(), episodeNumber).catch((e: any) => {
          console.error('[reorderEpisodes] 同步到后端失败:', e);
        });
      }
    },

    // 在指定片段后面插入新片段，复用与 addEpisode 相同的持久化路径
    insertEpisodeAfter: (afterEpisodeId: string, episode: Episode) => {
      set((state) => {
        const idx = state.episodes.findIndex((e) => e.id === afterEpisodeId);
        if (idx === -1) {
          console.warn('[insertEpisodeAfter] 未找到源片段:', afterEpisodeId, '当前episodes数:', state.episodes.length, 'ids:', state.episodes.map((e) => e.id));
          return state; // 源片段不存在则不插入（防御）
        }
        console.log('[insertEpisodeAfter] 在 index', idx + 1, '处插入新片段:', episode.id);
        const next = [...state.episodes];
        next.splice(idx + 1, 0, episode); // 插到源片段后一位，而非末尾
        return { episodes: next };
      });

      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        // 完整保存（项目级+分集级+缓存）+ 取消防抖旧快照竞态，确保新片段可靠持久化、刷新不丢失
        cancelDebouncedSave();
        saveToServer(get(), episodeNumber).then((ok) => {
          console.log('[insertEpisodeAfter] saveToServer ok=', ok, 'eps=', get().episodes.length);
        }).catch((e: any) => {
          console.error('[insertEpisodeAfter] 保存失败:', e);
        });
      }
      return episode.id;
    },

    // 软删除片段：标记 deleted=true（不从数组移除，后端 scene 行保留、可恢复），复用 updateEpisode 持久化
    removeEpisode: (episodeId: string) => {
      get().updateEpisode(episodeId, { deleted: true });
    },

    // 从 video / frame / derive 子 slice 组合
    ...videoSlice,
    ...frameSlice,
    ...deriveSlice,
  };
}

// 重新导出工具函数和子 slice 类型
export type { EpisodeVideoSliceActions } from './workflowStore.episode.video';
export type { EpisodeFrameSliceActions } from './workflowStore.episode.frame';
export type { EpisodeDeriveSliceActions } from './workflowStore.episode.derive';
export { convertPromptToHtml, buildUniversalReferenceRequest } from './workflowStore.episode.utils';
export type { UniversalReferenceData } from './workflowStore.episode.utils';
