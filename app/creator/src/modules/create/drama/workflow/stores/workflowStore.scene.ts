import { Modal } from 'antd';
import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import { buildGenerateSceneViewRequestBody, buildSceneFullPrompt, buildSceneViewSwitchConstraint, SCENE_VIEWS } from '../api/sceneApi';
import { getCurrentProjectAspectRatio, parseFramePrompt, saveWorkflowStateToLocal, syncEpisodePromptImages } from '../utils/workflowUtils';
import { resolvePurposeImageModel } from '../utils/imageModelSelection';
import { canConsumeReferenceImage, resolveImageModelForMode } from '@/shared/utils/imageModelCapability';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useAuthStore } from '@/shared/stores/authStore';
import { shouldPreview, triggerPreview } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/**
 * 视角图生成模型的可用性判定（store 层唯一口径）：
 * 未禁用 + 能消费参考图。与 SceneCard.hasRefCapableModel / SceneViewDialog.hasCapableModel 同口径，
 * 保证「界面按钮是否可点」与「提交时是否拦截」一致。
 * resolveImageModelForMode 在候选全被禁用时会返回禁用模型、无候选时回退全部模型，
 * 调用它之后必须再过这一道判定。
 */
function isUsableReferenceModel(
  imageModels: Array<{ id: string; disabled?: boolean; supports?: Record<string, unknown> }>,
  modelId: string,
): boolean {
  const model = imageModels.find((m) => m.id === modelId);
  return !!model && !model.disabled && canConsumeReferenceImage(model);
}

/**
 * 场景图变更后的手动持久化（与 generateSceneImages 收尾同口径）：
 * projectId 缺失时从 userStorage 回退读取；字段清单与 generateSceneImages 保持一致。
 */
function persistSceneState(get: GetFn) {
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
  saveWorkflowStateToLocal(projectId, episodeNumber, {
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
    episodes: state.episodes,
    textModels: state.textModels,
    imageModels: state.imageModels,
    videoModels: state.videoModels,
  });
}

export function createSceneSlice(set: SetFn, get: GetFn) {
  return {
regenerateSceneImage: async (sceneId: string, index: number) => {
  const scene = get().scenes.find((s) => s.id === sceneId);
  const era = get().era;
  const { imageModels } = get();
  if (!scene) return;

  // 参考图固定取「正面」（槽位 0）：视角图的意义就是参照正面场景图换角度。
  // 旧口径取「其它视角第一张非空图」会拿别的视角当参考，角度越生成越偏；
  // 正面（index=0）为纯文生图口径，不传参考图。
  const referenceImageUrl = scene.imageUrls?.[0] || '';
  // 视角图（index>0）必须先有正面图：无正面参考时视角图失去一致性锚点，直接拦截
  if (index > 0 && !referenceImageUrl) {
    message.warning('请先生成正面场景图，再生成其他视角');
    return;
  }

  // 比例：env 下发（sceneImageAspectRatio）优先，回退项目比例；预览与提交共用（args 单点）
  const aspectRatio = get().sceneImageAspectRatio || getCurrentProjectAspectRatio();

  // 模型口径：正面=文生图（与批量生成一致）；视角图=图生图（参照正面图，scene.viewModel 优先）
  const effectiveModel = index > 0
    ? resolveImageModelForMode(imageModels, 'image2image', scene.viewModel || scene.model)
    : resolvePurposeImageModel(imageModels, 'scene', scene.model);

  // 参考图：只有真正能消费参考图的模型才传（ComfyUI 文生图工作流无参考图节点，
  // 参考图会被适配器静默丢弃 ⇒ 提示词里"必须与图1保持一致"就指向
  // 一张模型根本看不到的图，反而可能引入不一致/幻觉）
  // 视角图必须带参考图生成：解析出的模型消费不了参考图（项目无图生图模型时
  // resolveImageModelForMode 会回退全部模型）或本身已被禁用 ⇒ 直接拦截。
  // 口径与 SceneCard.hasRefCapableModel / SceneViewDialog.hasCapableModel 一致
  //（未禁用 + 能消费参考图）。必须在构造提示词**之前**判定——
  // 视角约束句会引用「图1」，图不传却引用它就是给模型矛盾指令
  if (index > 0 && !isUsableReferenceModel(imageModels, effectiveModel)) {
    message.warning('当前没有可用的支持参考图（图生图）的图片模型，无法参照正面图生成视角图');
    return;
  }
  const effectiveReferenceImageUrl = index > 0 ? referenceImageUrl : undefined;

  // 提示词：统一走 buildSceneFullPrompt（与批量生成/多视角生成同口径，避免多处拼装漂移）
  // 画风素材子分类系统提示词（场景段：符合年代的建筑/室内装饰/家具）
  // 2026-11-27 架构：场景画风已由分解写入 scene.imagePrompt，前端不再注入
  // 视角图（index>0，此时已确保会传参考图）用「视角切换约束句」替换默认约束句：
  // 默认句「不改变结构/空间关系」位于末位（权重最高）会压制视角切换指令，导致视角图与正面几乎一样
  const fullPrompt = index > 0
    ? buildSceneFullPrompt(scene, undefined, undefined, buildSceneViewSwitchConstraint(index))
    : buildSceneFullPrompt(scene);

  const doGenerate = async () => {
    // 检查积分余额（重新生成1张图片）
    const { member } = useAuthStore.getState();
    const modelConfig = imageModels.find((m) => m.id === effectiveModel);
    const creditPrice = modelConfig?.creditPrice || 0;
    if (creditPrice > 0 && (member?.score ?? 0) < creditPrice) {
      message.warning(`积分不足，当前积分: ${member?.score ?? 0}，需要扣除: ${creditPrice}`);
      return;
    }

    // 生成前的旧图（失败时恢复，避免"重试失败 ⇒ 原图被清空"）
    const previousUrl = scene.imageUrls?.[index] || '';
    const previousAssetId = scene.imageAssetIds?.[index] || '';

    /**
     * 失败收尾：恢复旧图 + 结束生成态（与 generateSceneImages 的"失败保留原图"同口径）
     *
     * ⚠️ 只在当前槽位**仍是本次清空出的占位 ''** 时才回滚：
     *    若期间该槽位被别的路径（批量生成 / 断点续传）更新过，
     *    用入口处的旧快照覆盖会把更新的图回滚成旧图。
     *    URL 与 assetId 必须一起回滚，否则会出现"URL 是旧图、assetId 指向新资产"的错配。
     */
    const restoreOnFailure = () => {
      set((state) => ({
        scenes: state.scenes.map((s) => {
          if (s.id !== sceneId) return s;
          const newImageUrls = [...(s.imageUrls || [])];
          const newAssetIds = [...(s.imageAssetIds || [])];
          if (newImageUrls[index] === '') {
            newImageUrls[index] = previousUrl;
            newAssetIds[index] = previousAssetId;
          }
          return { ...s, imageUrls: newImageUrls, imageAssetIds: newAssetIds, isGenerating: false };
        }),
      }));
    };

    // 标记指定索引的图片正在生成
    set((state) => ({
      scenes: state.scenes.map((s) => {
        if (s.id !== sceneId) return s;
        const newImageUrls = [...(s.imageUrls || [])];
        newImageUrls[index] = ''; // 清空当前图片（生成中占位）
        return { ...s, imageUrls: newImageUrls, isGenerating: true };
      }),
    }));
    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
    const taskId = addTask({ type: 'scene-image', name: `生成场景图片: ${scene.name}`, status: 'running', prompt: fullPrompt, modelVariant: effectiveModel, metadata: { kind: 'scene-view', sceneId, index } });

    try {
      const response = await workflowApi.generateSceneViewApi(
        fullPrompt,
        effectiveModel,
        index,
        effectiveReferenceImageUrl,
        era?.sceneStylePrompt || undefined,
        aspectRatio,
        undefined,
        true,
        scene.imageAssetIds?.[index],
        get().imageResolutionTier, // 交付分辨率档位：厂商按能力声明出 4K，不支持的自动降级
      );

      if (!response.success) {
        failTask(taskId, '提交失败');
        restoreOnFailure();
        return;
      }

      const jobData = response.data as any;
      let images: string[] = [];
      let imageAssetIds: string[] = [];

      if (jobData?.jobId) {
        const jobId = jobData.jobId;

        const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateSceneImageResponse>(jobId, {

          taskEntryId: taskId,
          interval: 3000,
          maxWaitTime: 60 * 60 * 1000,
          onPoll: (attempt) => {
            incrementPollCount(taskId);
          },
        });

        if (!pollResult.success) {
          failTask(taskId, pollResult.error || '执行失败');
          console.error('[regenerateSceneImage] 生成失败:', pollResult.error);
          message.error(pollResult.error || '场景图片重新生成失败');
          restoreOnFailure();
          return;
        }

        images = pollResult.data?.images || [];
        imageAssetIds = pollResult.data?.assetIds || [];
      } else {
        // 同步模式回退
        const syncData = (response.data as any) || {};
        images = syncData.images || [];
        imageAssetIds = syncData.assetIds || [];
      }

      if (images.length > 0) {
        // 更新场景图片URL与资产ID
        const updatedScenes = get().scenes.map((s) => {
          if (s.id !== sceneId) return s;
          const newImageUrls = [...(s.imageUrls || [])];
          const newImageAssetIds = [...(s.imageAssetIds || [])];
          newImageUrls[index] = images[0];
          newImageAssetIds[index] = imageAssetIds[0] || '';
          // 记录这是「视角图」槽位（供 UI 显示视角标签）
          return {
            ...s,
            imageUrls: newImageUrls,
            imageAssetIds: newImageAssetIds,
            imageViewSlots: Array.from(new Set([...(s.imageViewSlots || []), index])),
            isGenerating: false,
          };
        });

        // 同步更新所有 episode 提示词中该场景的图片
        // 代表图取「第一个非空槽位」（用户可能只重生成了非 0 视角）
        const newSceneImageUrl =
          updatedScenes.find((s) => s.id === sceneId)?.imageUrls?.find((u) => !!u) || '';
        const updatedEpisodes = syncEpisodePromptImages(get().episodes, 'scene', sceneId, newSceneImageUrl);

        set({ scenes: updatedScenes, episodes: updatedEpisodes });

        // 手动触发持久化，确保场景图片立即保存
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
          scenes: updatedScenes,
          era: state.era,
          relationshipNetwork: state.relationshipNetwork,
          previousEpisodeScript: state.previousEpisodeScript,
          episodes: updatedEpisodes,
          textModels: state.textModels,
          imageModels: state.imageModels,
          videoModels: state.videoModels,
        };
        saveWorkflowStateToLocal(projectId, episodeNumber, partialState);
        completeTask(taskId, { imageUrls: images });
        message.success(`${scene.name} 场景图片已重新生成`);
        // 刷新积分余额
        useAuthStore.getState().refreshMember().catch(() => {});
      } else {
        throw new Error('未返回图片');
      }
    } catch (error: any) {
      failTask(taskId, error?.message || '生成失败');
      console.error('[regenerateSceneImage] 生成失败:', error);
      message.error(error?.message || '场景图片重新生成失败');
      // 失败也要恢复旧图（与 generateSceneImages 的"失败保留原图"同口径）
      restoreOnFailure();
    } finally {
      const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
      if (task && (task.status === 'running' || task.status === 'polling')) {
        removeTask(taskId);
      }
    }
  };

  if (shouldPreview()) {
    // await 预览流程（用户取消时 triggerPreview 返回 undefined，不抛错）：
    // 调用方 SceneCard.handleRegenerateView 靠本 Promise 的完成时机维持视角占位的 spinner
    //（regeneratingSlot）；不 await 会让 spinner 在预览弹窗打开时就消失、确认后错位到正面
    await triggerPreview(
      {
        endpoint: '/api/creator/image-processing/generate',
        body: buildGenerateSceneViewRequestBody(
          fullPrompt,
          effectiveModel,
          index,
          effectiveReferenceImageUrl,
          era?.sceneStylePrompt || undefined,
          aspectRatio,
          true,
          undefined,
          scene.imageAssetIds?.[index],
          get().imageResolutionTier, // 交付分辨率档位（与真实提交同口径）
        ),
      },
      doGenerate
    );
    return;
  }

  await doGenerate();
},

/**
 * 生成单个视角场景图的**预览**（两段式第一步）：只生成并返回结果，不写回场景槽位。
 * 由 SceneViewDialog 展示，用户点「确认」后才经 applySceneViewImage 写回。
 * - viewIndex=0（正面）：文生图口径、无参考图；
 * - viewIndex>0：图生图口径，参照正面场景图（槽位 0）换角度；
 * - 预览**不传 overwriteAssetId** ⇒ 后端新建 image_asset 行；用户取消确认时
 *   该行成为孤儿行（与形象照弹窗取消同行为，无害）。
 */
generateSceneViewPreview: async (
  sceneId: string,
  viewIndex: number,
  model?: string,
  promptOverride?: string,
): Promise<{ imageUrl: string; assetId: string } | null> => {
  const scene = get().scenes.find((s) => s.id === sceneId);
  const era = get().era;
  const { imageModels } = get();
  if (!scene) return null;
  const view = SCENE_VIEWS[viewIndex];
  if (!view) {
    message.warning('无效的场景视角');
    return null;
  }

  const isFrontView = viewIndex === 0;
  // 参考图：视角图固定参照正面场景图（槽位 0），无正面图直接拦截
  const frontUrl = scene.imageUrls?.[0] || '';
  if (!isFrontView && !frontUrl) {
    message.warning('请先生成正面场景图，再生成其他视角');
    return null;
  }

  const aspectRatio = get().sceneImageAspectRatio || getCurrentProjectAspectRatio();
  // 模型口径：正面=文生图；视角图=图生图（参照正面图）。dialog 下拉只列对应能力模型，
  // 这里再按能力解析一次，保证「下拉显示」与「实际提交」始终同一模型
  const effectiveModel = isFrontView
    ? resolvePurposeImageModel(imageModels, 'scene', model, scene.model)
    : resolveImageModelForMode(imageModels, 'image2image', model || scene.viewModel || scene.model);
  // 视角图必须带参考图生成：模型消费不了参考图（项目无图生图模型时会回退全部模型）
  // 或本身已被禁用 ⇒ 拦截。口径与 SceneCard.hasRefCapableModel / dialog.hasCapableModel 一致。
  // 必须在构造提示词**之前**判定——视角约束句会引用「图1」，图不传却引用它就是给模型矛盾指令
  if (!isFrontView && !isUsableReferenceModel(imageModels, effectiveModel)) {
    message.warning('当前没有可用的支持参考图（图生图）的图片模型，无法参照正面图生成视角图');
    return null;
  }
  const effectiveReferenceImageUrl = !isFrontView ? frontUrl : undefined;

  // 提示词：与单卡/批量同口径走 buildSceneFullPrompt（dialog 可临时覆盖提示词）；
  // 视角分支（此时已确保会传参考图）用「视角切换约束句」替换默认约束句
  // （默认句位于末位会压制视角切换，见 buildSceneViewSwitchConstraint）
  const sceneForPrompt = { imagePrompt: promptOverride ?? scene.imagePrompt };
  const fullPrompt = isFrontView
    ? buildSceneFullPrompt(sceneForPrompt)
    : buildSceneFullPrompt(sceneForPrompt, undefined, undefined, buildSceneViewSwitchConstraint(viewIndex));

  const doGenerate = async (): Promise<{ imageUrl: string; assetId: string } | null> => {
    // 检查积分余额（预览生成 1 张）
    const { member } = useAuthStore.getState();
    const creditPrice = imageModels.find((m) => m.id === effectiveModel)?.creditPrice || 0;
    if (creditPrice > 0 && (member?.score ?? 0) < creditPrice) {
      message.warning(`积分不足，当前积分: ${member?.score ?? 0}，需要扣除: ${creditPrice}`);
      return null;
    }

    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
    // kind 用独立值 'scene-view-preview'：断点续传（imageResume）不识别 ⇒ 刷新后该任务
    // 不会被重提交/写回——预览结果未经用户确认，重提交写回槽位会绕过「确认」步骤。
    // 任务名带「预览」：刷新恢复时该任务即使显示完成，图也不会写回槽位，需重新生成
    const taskId = addTask({
      type: 'scene-image',
      name: `生成场景图片: ${scene.name} (${view.name}) 预览`,
      status: 'running',
      prompt: fullPrompt,
      modelVariant: effectiveModel,
      metadata: { kind: 'scene-view-preview', sceneId, index: viewIndex },
    });
    try {
      const response = await workflowApi.generateSceneViewApi(
        fullPrompt,
        effectiveModel,
        viewIndex,
        effectiveReferenceImageUrl,
        era?.sceneStylePrompt || undefined,
        aspectRatio,
        undefined, // preview：真实提交不带预览标记
        true,      // async：入队即返 jobId，前端轮询取图
        undefined, // overwriteAssetId：预览不覆盖旧资产行
        get().imageResolutionTier,
      );

      if (!response.success) {
        failTask(taskId, '提交失败');
        return null;
      }

      const jobData = response.data as any;
      let images: string[] = [];
      let imageAssetIds: string[] = [];

      if (jobData?.jobId) {
        const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateSceneImageResponse>(jobData.jobId, {
          taskEntryId: taskId,
          interval: 3000,
          maxWaitTime: 60 * 60 * 1000,
          onPoll: () => {
            incrementPollCount(taskId);
          },
        });
        if (!pollResult.success) {
          failTask(taskId, pollResult.error || '执行失败');
          message.error(pollResult.error || '场景图片生成失败');
          return null;
        }
        images = pollResult.data?.images || [];
        imageAssetIds = pollResult.data?.assetIds || [];
      } else {
        // 同步模式回退
        images = jobData.images || [];
        imageAssetIds = jobData.assetIds || [];
      }

      if (images.length === 0) {
        failTask(taskId, '未返回图片');
        return null;
      }

      completeTask(taskId, { imageUrls: images });
      return { imageUrl: images[0], assetId: imageAssetIds[0] || '' };
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      failTask(taskId, errMsg);
      message.error(error?.message || '场景图片生成失败');
      if (errMsg.includes('输入图片可能包含真实人物') || errMsg.includes('敏感内容')) {
        Modal.error({
          title: '生成失败',
          content: '输入图片可能包含真实人物或敏感内容，请更换参考图片后再试。',
        });
      }
      return null;
    } finally {
      const task = useTaskQueueStore.getState().tasks.find((t) => t.id === taskId);
      if (task && (task.status === 'running' || task.status === 'polling')) {
        removeTask(taskId);
      }
    }
  };

  if (shouldPreview()) {
    // triggerPreview 会 await 预览弹窗流程并**透传 action 的结果**（用户取消时返回 undefined）——
    // 与 generatePortrait 同口径必须接收返回值：本方法「只返回结果、不写回槽位」，
    // 若不 await 并丢弃返回值，预览模式下用户确认后生成的图（已扣费）就无处可去，
    // 且弹窗会立刻结束 loading、允许再次点击造成并发。
    const result = await triggerPreview(
      {
        endpoint: '/api/creator/image-processing/generate',
        body: buildGenerateSceneViewRequestBody(
          fullPrompt,
          effectiveModel,
          viewIndex,
          effectiveReferenceImageUrl,
          era?.sceneStylePrompt || undefined,
          aspectRatio,
          true,
          true,
          undefined,
          get().imageResolutionTier,
        ),
      },
      doGenerate,
    );
    // 用户取消预览 ⇒ undefined，归一为 null（弹窗据此结束 loading，不卡死）
    return result ?? null;
  }

  return doGenerate();
},

/**
 * 确认写回（两段式第二步）：把预览/上传的图落到指定视角槽位。
 * 记录「视角图」槽位 + 同步片段代表图（第一个非空槽位）+ 手动持久化。
 */
applySceneViewImage: (
  sceneId: string,
  viewIndex: number,
  image: { imageUrl: string; assetId?: string },
) => {
  const state = get();
  const scene = state.scenes.find((s) => s.id === sceneId);
  if (!scene) return;
  const imageUrls = [...(scene.imageUrls || [])];
  const imageAssetIds = [...(scene.imageAssetIds || [])];
  // 槽位下标可能高于当前数组长度（如直接生成"背面"=3）⇒ 空串补齐，避免空洞落库成 null
  while (imageUrls.length <= viewIndex) imageUrls.push('');
  while (imageAssetIds.length <= viewIndex) imageAssetIds.push('');
  imageUrls[viewIndex] = image.imageUrl;
  imageAssetIds[viewIndex] = image.assetId || '';
  const imageViewSlots = Array.from(new Set([...(scene.imageViewSlots || []), viewIndex]));
  // 不触碰 isGenerating：预览生成本就不置位；若该场景恰有批量任务在跑，复位会误清进行中状态
  const updatedScenes = state.scenes.map((s) =>
    s.id === sceneId ? { ...s, imageUrls, imageAssetIds, imageViewSlots } : s,
  );
  // 代表图同步到各集提示词：取第一个非空槽位（正常即正面）
  const newSceneImageUrl = imageUrls.find((u) => !!u) || '';
  const updatedEpisodes = syncEpisodePromptImages(state.episodes, 'scene', sceneId, newSceneImageUrl);
  set({ scenes: updatedScenes, episodes: updatedEpisodes });
  persistSceneState(get);
},

generateSceneImages: async (sceneId: string, model?: string, selectedViews?: number[]) => {
  const scene = get().scenes.find((s) => s.id === sceneId);
  const era = get().era;
  const { imageModels } = get();
  if (!scene) return;

  // 视角列表：默认只生成正面视角（1张）；过滤非法下标 + 去重（重复视角会白跑一次生成）
  const views = Array.from(
    new Set((selectedViews ?? [0]).filter((v) => SCENE_VIEWS[v])),
  );
  if (views.length === 0) {
    message.warning('未选择有效的场景视角');
    return;
  }
  const numImages = views.length;

  // 提示词：统一走 buildSceneFullPrompt（与批量生成同口径，避免两处拼装漂移）
  // 画风素材子分类系统提示词（场景段：符合年代的建筑/室内装饰/家具）
  // 2026-11-27 架构：场景画风已由分解写入 scene.imagePrompt，前端不再注入
  const fullPrompt = buildSceneFullPrompt(scene);

  // 比例：env 下发（sceneImageAspectRatio）优先，回退项目比例；预览与提交共用（args 单点）
  const aspectRatio = get().sceneImageAspectRatio || getCurrentProjectAspectRatio();
  // 场景 = 文生图口径：解析出实际生效的模型（显式传入 → scene.model → 首个可用文生图模型）
  const effectiveModel = resolvePurposeImageModel(imageModels, 'scene', model, scene.model);

  // 生成开始时的旧图快照（参考图/覆盖资产按快照取，避免并发写回时读到半成品）
  const oldUrls = [...(scene.imageUrls || [])];
  const oldAssetIds = [...(scene.imageAssetIds || [])];
  /**
   * 参考图能力判定（2026-11-22 复审）
   *
   * 场景模型走的是**文生图口径**：ComfyUI 的文生图工作流没有参考图节点
   * （只有 *-edit 工作流含 __IMAGE_1__），参考图会被适配器**静默丢弃**。
   * 此时若仍传参考图，提示词里「必须严格保持与图1一致」就指向一张
   * 模型根本看不到的图 ⇒ 反而可能引入不一致/幻觉。
   * 故只有真正能消费参考图的模型（即梦等图生图模型）才启用参考链。
   */
  const modelSupportsReference = canConsumeReferenceImage(
    imageModels.find((m) => m.id === effectiveModel),
  );
  /**
   * 参考图选取：取「其它视角」的已有图
   * ——与 regenerateSceneImage 同口径：保持场景元素一致，又避免拿自己的旧图当参考（会退化成"复制原图"）。
   */
  const pickReference = (viewIndex: number): string | undefined =>
    modelSupportsReference
      ? oldUrls.find((u, i) => i !== viewIndex && !!u)
      : undefined;

  const doGenerate = async () => {
    // 检查积分余额（按生成数量计费：每个视角 1 张）
    const { member } = useAuthStore.getState();
    const creditPrice = imageModels.find((m) => m.id === effectiveModel)?.creditPrice || 0;
    const totalPrice = creditPrice * numImages;
    if (totalPrice > 0 && (member?.score ?? 0) < totalPrice) {
      message.warning(`积分不足，当前积分: ${member?.score ?? 0}，需要扣除: ${totalPrice}`);
      return;
    }

    // 标记场景正在生成图片
    set((state) => ({
      scenes: state.scenes.map((s) =>
        s.id === sceneId ? { ...s, isGenerating: true } : s
      ),
    }));
    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
    // 每个视角一个任务条目：面板能看到各视角独立状态，单视角失败可单独重试
    const succeeded = new Map<number, { url: string; assetId: string }>();
    // 失败视角记**下标**（并发 push 顺序不确定），收尾时按用户选择顺序输出
    const failedViewIndexes: number[] = [];

    /**
     * 生成单个视角：1 次请求 → 1 张图，按视角下标写回对应槽位。
     * 单视角失败不影响其它视角（失败视角保留原图）。
     */
    const generateOneView = async (viewIndex: number, referenceImageUrl?: string) => {
      const view = SCENE_VIEWS[viewIndex];
      const taskId = addTask({
        type: 'scene-image',
        name: `生成场景图片: ${scene.name} (${view.name})`,
        status: 'running',
        prompt: fullPrompt,
        modelVariant: effectiveModel,
        metadata: { kind: 'scene-view', sceneId, index: viewIndex },
      });
      try {
        const response = await workflowApi.generateSceneViewApi(
          fullPrompt,
          effectiveModel,
          viewIndex,
          referenceImageUrl,
          era?.sceneStylePrompt || undefined,
          aspectRatio,
          undefined, // preview：真实提交不带预览标记
          true,      // async：入队即返 jobId，前端轮询取图
          oldAssetIds[viewIndex] || undefined, // 覆盖写回同一资产行（不新增行）
          get().imageResolutionTier, // 交付分辨率档位：厂商按能力声明出 4K，不支持的自动降级
        );

        if (!response.success) {
          failTask(taskId, '提交失败');
          throw new Error('提交失败');
        }

        const jobData = response.data as any;
        let images: string[] = [];
        let imageAssetIds: string[] = [];

        if (jobData?.jobId) {
          const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateSceneImageResponse>(jobData.jobId, {
            taskEntryId: taskId,
            interval: 3000,
            maxWaitTime: 60 * 60 * 1000,
            onPoll: () => {
              incrementPollCount(taskId);
            },
          });

          if (!pollResult.success) {
            failTask(taskId, pollResult.error || '执行失败');
            throw new Error(pollResult.error || '执行失败');
          }
          images = pollResult.data?.images || [];
          imageAssetIds = pollResult.data?.assetIds || [];
        } else {
          // 同步模式回退
          images = jobData.images || [];
          imageAssetIds = jobData.assetIds || [];
        }

        if (images.length === 0) {
          failTask(taskId, '未返回图片');
          throw new Error('未返回图片');
        }

        const url = images[0];
        const assetId = imageAssetIds[0] || '';
        succeeded.set(viewIndex, { url, assetId });

        // 增量写回：按视角下标落到对应槽位（其它视角的旧图保持不动）
        // 槽位下标可能高于当前数组长度（如只勾了"左侧"=1）⇒ 用空串补齐，
        // 避免数组空洞落库成 null（与 regenerateSceneImage 的 '' 占位同口径）
        set((state) => ({
          scenes: state.scenes.map((s) => {
            if (s.id !== sceneId) return s;
            const imageUrls = [...(s.imageUrls || [])];
            const imageAssetIds = [...(s.imageAssetIds || [])];
            while (imageUrls.length <= viewIndex) imageUrls.push('');
            while (imageAssetIds.length <= viewIndex) imageAssetIds.push('');
            imageUrls[viewIndex] = url;
            // assetId 为空（后端未建资产行）时**置空**（与 regenerateSceneImage 同口径）：
            // SceneCard 取图是 assetId 优先、URL 兜底 ⇒ 若换新 URL 却保留旧 assetId，
            // getImageUrl 会命中旧 assetId ⇒ 卡片显示的还是旧图，新图根本看不到。
            imageAssetIds[viewIndex] = assetId;
            // 记录这是「视角图」槽位（2026-11-29 起 SceneCard 的视角名为常驻标签、不再依赖本字段渲染；
            // 字段仅作数据语义保留：生成/恢复写回的视角槽位带标记，上传/拖拽落入的槽位不带）。
            // 主路径（本函数）与批量路径（batchGenerateScenes → 本函数）都走这里，保持标记完整。
            const imageViewSlots = Array.from(new Set([...(s.imageViewSlots || []), viewIndex]));
            return { ...s, imageUrls, imageAssetIds, imageViewSlots };
          }),
        }));

        completeTask(taskId, { imageUrls: images });
        console.log(`[generateSceneImages] ${view.name}视角生成完成: ${url}`);
      } catch (error: any) {
        failedViewIndexes.push(viewIndex);
        const errMsg = error?.message || String(error);
        console.error(`[generateSceneImages] ${view.name}视角生成失败:`, error);
        // 提交阶段抛错（网络/超时）时任务仍是 running，必须显式标记失败，
        // 否则 finally 的 removeTask 会把它静默删掉 ⇒ 用户在面板看不到、也无法重试
        failTask(taskId, errMsg);
        if (errMsg.includes('输入图片可能包含真实人物') || errMsg.includes('敏感内容')) {
          Modal.error({
            title: '生成失败',
            content: '输入图片可能包含真实人物或敏感内容，请更换参考图片后再试。',
          });
        }
      } finally {
        const task = useTaskQueueStore.getState().tasks.find((t) => t.id === taskId);
        if (task && (task.status === 'running' || task.status === 'polling')) {
          removeTask(taskId);
        }
      }
    };

    try {
      console.log(`[generateSceneImages] 场景=${scene.name}，选中视角=[${views.join(',')}]，共${numImages}张，模型=${effectiveModel}`);

      // 阶段一：先生成第一个视角（参考「其它视角」的旧图；首次生成无参考）
      await generateOneView(views[0], pickReference(views[0]));

      // 阶段二：其余视角并行，参考第一张成功的新图 ⇒ 多个角度出自同一场景
      // ⚠️ 参考图同样受能力约束：模型不消费参考图时（ComfyUI 文生图工作流无参考图
      //    节点，参考图会被静默丢弃），提示词里那句「保持与图1一致」就成了
      //    指向一张模型看不到的图 ⇒ 宁可不传，也不要给模型矛盾指令。
      const firstUrl = modelSupportsReference
        ? succeeded.get(views[0])?.url
        : undefined;
      await Promise.all(
        views.slice(1).map((v) => generateOneView(v, firstUrl || pickReference(v))),
      );

      // 收尾：场景代表图同步到各集提示词 + 持久化
      // ⚠️ 不能写死 imageUrls[0]：用户可能只勾了「背面」等非 0 视角，
      //    槽位 0 仍是旧图（全新场景则为空）⇒ 各集提示词里的场景图会不对。
      //    取「第一个非空槽位」作为代表图。
      const currentScene = get().scenes.find((s) => s.id === sceneId);
      const newSceneImageUrl = currentScene?.imageUrls?.find((u) => !!u) || '';
      const updatedEpisodes = syncEpisodePromptImages(get().episodes, 'scene', sceneId, newSceneImageUrl);

      set((state) => ({
        scenes: state.scenes.map((s) =>
          s.id === sceneId ? { ...s, isGenerating: false } : s
        ),
        episodes: updatedEpisodes,
      }));

      // 手动触发持久化，确保场景图片立即保存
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

      const okCount = succeeded.size;
      if (okCount > 0) {
        message.success(`${scene.name} 场景图片生成完成（${okCount}/${numImages} 张）`);
        // 刷新积分余额
        useAuthStore.getState().refreshMember().catch(() => {});
      }
      if (failedViewIndexes.length > 0) {
        // 按用户选择顺序输出（并发失败的收集顺序不确定）
        const failedNames = views
          .filter((v) => failedViewIndexes.includes(v))
          .map((v) => SCENE_VIEWS[v].name);
        message.error(`${failedNames.length} 个视角生成失败：${failedNames.join('、')}`);
        // 后端入队即扣费，失败也扣 ⇒ 失败同样要刷新余额，
        // 否则页面显示的是过期积分，用户会以为没扣费而重复触发
        useAuthStore.getState().refreshMember().catch(() => {});
      }
    } catch (error: any) {
      console.error('[generateSceneImages] 生成失败:', error);
      message.error(error?.message || '场景图片生成失败，请稍后重试');
      set((state) => ({
        scenes: state.scenes.map((s) =>
          s.id === sceneId ? { ...s, isGenerating: false } : s
        ),
      }));
    }
  };

  if (shouldPreview()) {
    // 预览：每个选中视角一条请求（预览 local = 真实提交，逐视角可核对角度提示词）
    triggerPreview(
      views.map((v) => ({
        endpoint: '/api/creator/image-processing/generate',
        body: buildGenerateSceneViewRequestBody(
          fullPrompt,
          effectiveModel,
          v,
          pickReference(v),
          era?.sceneStylePrompt || undefined,
          aspectRatio,
          true, // preview
          true, // async
          oldAssetIds[v] || undefined,
          get().imageResolutionTier, // 交付分辨率档位（与真实提交同口径）
        ),
      })),
      doGenerate
    );
    return;
  }

  await doGenerate();
},

addScene: (scene: import('@/shared/types').Scene) => {
  if (!scene.id) {
    scene.id = crypto.randomUUID();
  }
  set((state) => ({
    scenes: [...state.scenes, scene],
  }));
},

  };
}
