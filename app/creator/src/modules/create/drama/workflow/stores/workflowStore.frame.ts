import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import { getCurrentProjectAspectRatio, saveWorkflowStateToLocal, filterCharacterPortraitsByEpisode, withStyleGlobalPrompt } from '../utils/workflowUtils';
import {
  filterFrameImageModels,
  isImageToImageOnly,
  resolveFrameImageModel,
} from '../utils/frameImageModel';
import { buildFrameImageRequest } from '../utils/frameImageRequest';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { getComplianceHelpers } from '../providers/compliance-factory';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { shouldPreview, triggerPreview } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import type { ModelConfig } from '@/shared/types';
import { message } from '../../../../../shared/utils/message';

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/**
 * 提交前自检：图生图模型必须真的带上参考图（2026-11-20 修复）
 *
 * 背景：首尾帧此前存在「下拉显示 A、实际发 B」——用户在下拉框里选了图生图模型，
 * 实际提交的却是纯文生图模型 ⇒ 厂商侧按纯文生图处理，参考图被**静默丢弃**
 *（用户侧表现：选了图生图，提交给模型时却没有参考图）。
 * 模型口径修正后仍需兜底：提示词里没解析到参考图时，参考图数组本来就是空的。
 *
 * - 「只能图生图」的模型（supports.text_to_image === false，如 Qwen-Image-Edit /
 *   MiniMax-H3-Image 以图编辑）：工作流强制要求参考图，没有参考图根本无法工作
 *   ⇒ 明确拦下并给可操作的中文提示（否则后端 400 NO_REFERENCE_IMAGE，
 *   或双能力模型静默出一张与参考无关的图）。
 * - 双能力模型（Seedream / GPT-Image 等）：无参考图时按纯文生图出图是合法语义，
 *   只在控制台留痕，不打扰用户。
 *
 * @returns true = 可以继续提交
 */
function checkFrameReferenceReady(
  modelId: string,
  modelConfig: ModelConfig | undefined,
  referenceImageUrls: string[],
  label: '首帧' | '尾帧',
): boolean {
  const refCount = referenceImageUrls.length;
  if (isImageToImageOnly(modelConfig)) {
    if (refCount === 0) {
      message.error(
        `所选模型只能以图生图工作，但${label}提示词里没有解析到参考图` +
          '（需在提示词中标注【角色:…】/【场景:…】/【道具:…】），已中止提交。' +
          '请补上参考对象或改选文生图模型。',
      );
      return false;
    }
  } else if (
    refCount === 0 &&
    modelConfig?.supports?.image_to_image === true
  ) {
    console.warn(
      `[${label}生成] 模型 ${modelId} 支持图生图，但本次未解析到参考图，将按纯文生图出图`,
    );
  } else if (
    refCount > 0 &&
    modelConfig?.supports?.image_to_image === false &&
    modelConfig?.supports?.text_to_image === true
  ) {
    // 纯文生图模型：参考图**根本不会进厂商请求**（工作流没有参考图输入节点）
    // ⇒ 画面与视频（角色形象照/场景图）必然对不上。必须让用户看见，不能静默降级。
    message.warning(
      `${label}使用的模型「${modelConfig.name || modelId}」是纯文生图（不支持参考图），` +
        '本次解析到的角色形象照/场景图不会提交给模型，画面可能与视频不一致。' +
        '建议改选图生图模型（如 [ShotLib]MiniMax H3 Image 以图编辑）。',
    );
  }
  console.log(
    `[${label}生成] 提交模型=${modelId || '(未知)'} 参考图=${refCount} 张` +
      (refCount > 0 ? ` ${referenceImageUrls.join(', ')}` : ''),
  );
  return true;
}


export function createFrameSlice(set: SetFn, get: GetFn) {
  return {
	generateFirstFrame: async (episodeId: string, model?: string) => {
	  const episode = get().episodes.find((e) => e.id === episodeId);
	  const era = get().era;
	  const scenes = get().scenes;
	  const characters = filterCharacterPortraitsByEpisode(get().characters, get().currentEpisodeNumber ?? 1);

	  if (!episode || !episode.firstFramePrompt?.trim()) return;

	  // 参考图 + 前置提示词：**复用全能参考视频路径的装配**（2026-11-20）
	  //
	  // 此前首尾帧自己写了一套参考图收集（parseFramePrompt）：只挂形象照/多视图、
	  // 提示词把 [图片N] 内联在正文里、没有「面部必须严格参考」「服装与配饰严格遵守」
	  // 等锁定语义 ⇒ 首帧与视频第 1 镜天然对不上（同一角色两套装束/两套脸）。
	  // 现在与视频路径**同一个函数、同一套装配结果**：
	  //   - 参考图数组（角色头像 + 形象照 + 场景图 + 道具图…）完全共用；
	  //   - 前置提示词（主体锁定行 + [图N] 绑定）完全共用，编号与参考图下标一一对应；
	  //   - 正文只留主体名（与视频正文同一条处理链）。
	  const frameRequest = buildFrameImageRequest(episode, 'first', {
	    characters,
	    rawCharacters: get().characters,
	    scenes,
	    props: get().props,
	    videoModels: get().videoModels,
	    currentEpisodeNumber: get().currentEpisodeNumber ?? 1,
	    episodeMaxDuration: get().episodeMaxDuration || 15,
	  });
	  const cleanPrompt = frameRequest.prompt;
	  const referenceImageUrls = frameRequest.referenceImageUrls;
	  const frameModel =
      model ||
      resolveFrameImageModel(
        filterFrameImageModels(get().imageModels),
        'first',
        episode,
        get().imageModel,
      );
	  // 首尾帧=视频链路参考帧：globalPrompt（时代事实）+ 视频画风描述（仅视频链路提交）
	  const filteredGlobalPrompt =
	    [era?.globalPrompt, get().artStyleVideoPrompt || undefined]
	      .filter(Boolean)
	      .join('，') || undefined;

	  // 图生图模型必须有参考图（否则厂商侧按纯文生图处理，参考图被静默丢弃）
	  if (!checkFrameReferenceReady(
	    frameModel,
	    get().imageModels.find((m) => m.id === frameModel),
	    referenceImageUrls,
	    '首帧',
	  )) {
	    return;
	  }

	  const doGenerate = async () => {
	    set((state) => ({
	      episodes: state.episodes.map((e) =>
	        e.id === episodeId ? { ...e, isGeneratingFirstFrame: true } : e
	      ),
	    }));

	    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
	    const taskId = addTask({ type: 'first-frame', name: '生成首帧图片', status: 'running', prompt: cleanPrompt, modelVariant: frameModel });

	    try {
	      const response = await workflowApi.generateFirstFrameApi(
	        episodeId,
	        cleanPrompt,
	        frameModel,
	        filteredGlobalPrompt,
	        referenceImageUrls.length > 0 ? referenceImageUrls : undefined,
	        getCurrentProjectAspectRatio(),
	        undefined,
	        true,
		get().currentEpisodeNumber
	      );

	      if (!response.success) {
	        failTask(taskId, '提交失败');
	        set((state) => ({
	          episodes: state.episodes.map((e) =>
	            e.id === episodeId ? { ...e, isGeneratingFirstFrame: false } : e
	          ),
	        }));
	        return;
	      }

	      const jobData = response.data as any;
	      let imageUrl: string | undefined;
		let imageAssetId: string | undefined;

	      if (jobData?.jobId) {
	        const jobId = jobData.jobId;

	        const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateFrameImageResponse>(jobId, {

	          taskEntryId: taskId,	          interval: 3000,
	          maxWaitTime: 60 * 60 * 1000, // 15 分钟:ComfyUI 图片任务含队列等待,5 分钟实测不够(图已出但前端先超时)
	          onPoll: (attempt) => {
	            incrementPollCount(taskId);
	          },
	        });

	        if (!pollResult.success) {
	          failTask(taskId, pollResult.error || '执行失败');
	          set((state) => ({
	            episodes: state.episodes.map((e) =>
	              e.id === episodeId ? { ...e, isGeneratingFirstFrame: false } : e
	            ),
	          }));
	          return;
	        }

	        imageUrl = pollResult.data?.imageUrl;
			imageAssetId = pollResult.data?.imageAssetId;
	      } else {
	        // 同步模式回退
	        const syncData = (response.data as any) || {};
			imageUrl = syncData.imageUrl;
			imageAssetId = syncData.imageAssetId;
	      }

	      if (imageUrl) {
	        // 重新生成首帧图：显式清除旧 image_asset 的合规标记，避免新图误用旧合规 assetId
	        const oldFirstAssetId = episode?.firstFrameImageAssetId;
	        if (oldFirstAssetId && oldFirstAssetId !== imageAssetId) {
	          const videoModelConfig = get().videoModels.find((m) => m.id === episode?.model);
	          const frameHelpers = getComplianceHelpers(videoModelConfig?.provider);
	          const clearProjectId = get().currentProjectId;
	          if (frameHelpers && clearProjectId) {
	            projectSyncApi
	              .patchImageAssetData(clearProjectId, oldFirstAssetId, frameHelpers.buildCompliancePatch({ assetId: '', isCompliant: false }))
	              .catch((e: any) => console.warn('[generateFirstFrame] 清除旧首帧合规标记失败:', e?.message));
	          }
	        }
	        // 更新首帧图片URL与资产ID
	        const updatedEpisodes = get().episodes.map((e) =>
	          e.id === episodeId
	            ? { ...e, isGeneratingFirstFrame: false, firstFrameImageUrl: imageUrl, firstFrameImageAssetId: imageAssetId }
	            : e
	        );
	        
	        set({ episodes: updatedEpisodes });
	        
	        // 手动触发持久化，确保首帧图片URL立即保存
	        let projectId = get().currentProjectId;
	        const episodeNumber = get().currentEpisodeNumber ?? 1;
	        if (!projectId) {
	          try {
	            const projectStorage = userStorage.getItem('project-storage');
	            if (projectStorage) {
	              const projectData = JSON.parse(projectStorage);
	              projectId = projectData?.state?.currentProjectId || 'default';
	            }
	          } catch (e) {
	            console.error('Failed to read project storage:', e);
	          }
	        }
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
	          episodes: updatedEpisodes,
	          textModels: state.textModels,
	          imageModels: state.imageModels,
	          videoModels: state.videoModels,
	        };
	        saveWorkflowStateToLocal(projectId, episodeNumber, partialState);
	        completeTask(taskId, { imageUrl });
	        message.success('首帧图片生成完成');
	      } else {
	        failTask(taskId, '生成失败，未返回图片');
	        message.error('首帧图片生成失败，未返回有效图片');
	        set((state) => ({
	          episodes: state.episodes.map((e) =>
	            e.id === episodeId ? { ...e, isGeneratingFirstFrame: false } : e
	          ),
	        }));
	      }
	    } catch (error: any) {
	      failTask(taskId, error?.message || '生成失败');
	      message.error(error?.message || '首帧图片生成失败');
	      set((state) => ({
	        episodes: state.episodes.map((e) =>
	          e.id === episodeId ? { ...e, isGeneratingFirstFrame: false } : e
	        ),
	      }));
	    } finally {
	      const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
	      if (task && (task.status === 'running' || task.status === 'polling')) {
	        removeTask(taskId);
	      }
	    }
	  };

	  if (shouldPreview()) {
	    triggerPreview(
	      {
	        endpoint: `/api/creator/episode/${episodeId}/first-frame`,
	        body: workflowApi.buildGenerateFirstFrameRequestBody(
	          cleanPrompt,
	          frameModel,
	          filteredGlobalPrompt,
	          referenceImageUrls.length > 0 ? referenceImageUrls : undefined,
	          getCurrentProjectAspectRatio(),
	          true,
	          true,
	          get().currentEpisodeNumber
	        ),
	      },
	      doGenerate
	    );
	    return;
	  }

	  await doGenerate();
	},

	generateLastFrame: async (episodeId: string, model?: string) => {
	  const episode = get().episodes.find((e) => e.id === episodeId);
	  const era = get().era;
	  const scenes = get().scenes;
	  const characters = filterCharacterPortraitsByEpisode(get().characters, get().currentEpisodeNumber ?? 1);
	  
	  if (!episode || !episode.lastFramePrompt?.trim()) return;

	  // 参考图 + 前置提示词：与首帧**同一套装配**（复用全能参考视频路径，见首帧注释）
	  const frameRequest = buildFrameImageRequest(episode, 'last', {
	    characters,
	    rawCharacters: get().characters,
	    scenes,
	    props: get().props,
	    videoModels: get().videoModels,
	    currentEpisodeNumber: get().currentEpisodeNumber ?? 1,
	    episodeMaxDuration: get().episodeMaxDuration || 15,
	  });
	  const cleanPrompt = frameRequest.prompt;
	  const referenceImageUrls = frameRequest.referenceImageUrls;
	  // 尾帧模型读自己的字段 lastFrameModel（此前误读 frameModel ⇒ 尾帧下拉框选的模型从未生效）
	  const frameModel =
      model ||
      resolveFrameImageModel(
        filterFrameImageModels(get().imageModels),
        'last',
        episode,
        get().imageModel,
      );
	  // 首尾帧=视频链路参考帧：globalPrompt（时代事实）+ 视频画风描述（仅视频链路提交）
	  const filteredGlobalPrompt =
	    [era?.globalPrompt, get().artStyleVideoPrompt || undefined]
	      .filter(Boolean)
	      .join('，') || undefined;

	  // 图生图模型必须有参考图（否则厂商侧按纯文生图处理，参考图被静默丢弃）
	  if (!checkFrameReferenceReady(
	    frameModel,
	    get().imageModels.find((m) => m.id === frameModel),
	    referenceImageUrls,
	    '尾帧',
	  )) {
	    return;
	  }

	  const doGenerate = async () => {
	    set((state) => ({
	      episodes: state.episodes.map((e) =>
	        e.id === episodeId ? { ...e, isGeneratingLastFrame: true } : e
	      ),
	    }));

	    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
	    const taskId = addTask({ type: 'last-frame', name: '生成尾帧图片', status: 'running', prompt: cleanPrompt, modelVariant: frameModel });

	    try {
	      const response = await workflowApi.generateLastFrameApi(
	        episodeId,
	        cleanPrompt,
	        frameModel,
	        filteredGlobalPrompt,
	        referenceImageUrls.length > 0 ? referenceImageUrls : undefined,
	        getCurrentProjectAspectRatio(),
	        undefined,
	        true,
		get().currentEpisodeNumber
	      );

	      if (!response.success) {
	        failTask(taskId, '提交失败');
	        set((state) => ({
	          episodes: state.episodes.map((e) =>
	            e.id === episodeId ? { ...e, isGeneratingLastFrame: false } : e
	          ),
	        }));
	        return;
	      }

	      const jobData = response.data as any;
	      let imageUrl: string | undefined;
		let imageAssetId: string | undefined;

	      if (jobData?.jobId) {
	        const jobId = jobData.jobId;

	        const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateFrameImageResponse>(jobId, {

	          taskEntryId: taskId,	          interval: 3000,
	          maxWaitTime: 60 * 60 * 1000, // 15 分钟:ComfyUI 图片任务含队列等待,5 分钟实测不够(图已出但前端先超时)
	          onPoll: (attempt) => {
	            incrementPollCount(taskId);
	          },
	        });

	        if (!pollResult.success) {
	          failTask(taskId, pollResult.error || '执行失败');
	          set((state) => ({
	            episodes: state.episodes.map((e) =>
	              e.id === episodeId ? { ...e, isGeneratingLastFrame: false } : e
	            ),
	          }));
	          return;
	        }

	        imageUrl = pollResult.data?.imageUrl;
			imageAssetId = pollResult.data?.imageAssetId;
	      } else {
	        // 同步模式回退
	        const syncData = (response.data as any) || {};
			imageUrl = syncData.imageUrl;
			imageAssetId = syncData.imageAssetId;
	      }

	      if (imageUrl) {
	        // 重新生成尾帧图：显式清除旧 image_asset 的合规标记，避免新图误用旧合规 assetId
	        const oldLastAssetId = episode?.lastFrameImageAssetId;
	        if (oldLastAssetId && oldLastAssetId !== imageAssetId) {
	          const videoModelConfig = get().videoModels.find((m) => m.id === episode?.model);
	          const frameHelpers = getComplianceHelpers(videoModelConfig?.provider);
	          const clearProjectId = get().currentProjectId;
	          if (frameHelpers && clearProjectId) {
	            projectSyncApi
	              .patchImageAssetData(clearProjectId, oldLastAssetId, frameHelpers.buildCompliancePatch({ assetId: '', isCompliant: false }))
	              .catch((e: any) => console.warn('[generateLastFrame] 清除旧尾帧合规标记失败:', e?.message));
	          }
	        }
	        // 更新尾帧图片URL与资产ID
	        const updatedEpisodes = get().episodes.map((e) =>
	          e.id === episodeId
	            ? { ...e, isGeneratingLastFrame: false, lastFrameImageUrl: imageUrl, lastFrameImageAssetId: imageAssetId }
	            : e
	        );
	        
	        set({ episodes: updatedEpisodes });
	        
	        // 手动触发持久化，确保尾帧图片URL立即保存
	        let projectId = get().currentProjectId;
	        const episodeNumber = get().currentEpisodeNumber ?? 1;
	        if (!projectId) {
	          try {
	            const projectStorage = userStorage.getItem('project-storage');
	            if (projectStorage) {
	              const projectData = JSON.parse(projectStorage);
	              projectId = projectData?.state?.currentProjectId || 'default';
	            }
	          } catch (e) {
	            console.error('Failed to read project storage:', e);
	          }
	        }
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
	          episodes: updatedEpisodes,
	          textModels: state.textModels,
	          imageModels: state.imageModels,
	          videoModels: state.videoModels,
	        };
	        saveWorkflowStateToLocal(projectId, episodeNumber, partialState);
	        completeTask(taskId, { imageUrl });
	        message.success('尾帧图片生成完成');
	      } else {
	        failTask(taskId, '生成失败，未返回图片');
	        message.error('尾帧图片生成失败，未返回有效图片');
	        set((state) => ({
	          episodes: state.episodes.map((e) =>
	            e.id === episodeId ? { ...e, isGeneratingLastFrame: false } : e
	          ),
	        }));
	      }
	    } catch (error: any) {
	      failTask(taskId, error?.message || '生成失败');
	      message.error(error?.message || '尾帧图片生成失败');
	      set((state) => ({
	        episodes: state.episodes.map((e) =>
	          e.id === episodeId ? { ...e, isGeneratingLastFrame: false } : e
	        ),
	      }));
	    } finally {
	      const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
	      if (task && (task.status === 'running' || task.status === 'polling')) {
	        removeTask(taskId);
	      }
	    }
	  };

	  if (shouldPreview()) {
	    triggerPreview(
	      {
	        endpoint: `/api/creator/episode/${episodeId}/last-frame`,
	        body: workflowApi.buildGenerateLastFrameRequestBody(
	          cleanPrompt,
	          frameModel,
	          filteredGlobalPrompt,
	          referenceImageUrls.length > 0 ? referenceImageUrls : undefined,
	          getCurrentProjectAspectRatio(),
	          true,
	          true,
	          get().currentEpisodeNumber
	        ),
	      },
	      doGenerate
	    );
	    return;
	  }

	  await doGenerate();
	},


  };
}
