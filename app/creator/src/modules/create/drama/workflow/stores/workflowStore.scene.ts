import { Modal } from 'antd';
import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import { buildGenerateSceneViewRequestBody, buildSceneFullPrompt, SCENE_VIEWS } from '../api/sceneApi';
import { getCurrentProjectAspectRatio, parseFramePrompt, saveWorkflowStateToLocal, syncEpisodePromptImages } from '../utils/workflowUtils';
import { resolvePurposeImageModel } from '../utils/imageModelSelection';
import { canConsumeReferenceImage } from '@/shared/utils/imageModelCapability';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useAuthStore } from '@/shared/stores/authStore';
import { shouldPreview, triggerPreview } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

export function createSceneSlice(set: SetFn, get: GetFn) {
  return {
regenerateSceneImage: async (sceneId: string, index: number) => {
  const scene = get().scenes.find((s) => s.id === sceneId);
  const era = get().era;
  const { artStylePromptHint, imageModels } = get();
  if (!scene) return;

  // 提示词：统一走 buildSceneFullPrompt（与批量生成/多视角生成同口径，避免多处拼装漂移）
  // 画风素材子分类系统提示词（场景段：符合年代的建筑/室内装饰/家具）
  const fullPrompt = buildSceneFullPrompt(
    scene,
    artStylePromptHint,
    get().artStyleSystemPrompts?.scene || undefined,
  );

  const referenceImageUrl = scene.imageUrls?.find((url, i) => i !== index && !!url);

  // 比例：env 下发（sceneImageAspectRatio）优先，回退项目比例；预览与提交共用（args 单点）
  const aspectRatio = get().sceneImageAspectRatio || getCurrentProjectAspectRatio();

  // 场景 = 文生图口径：解析出实际生效的模型（存量数据的 scene.model 可能是图生图模型）
  const effectiveModel = resolvePurposeImageModel(imageModels, 'scene', scene.model);

  // 参考图：只有真正能消费参考图的模型才传（ComfyUI 文生图工作流无参考图节点，
  // 参考图会被适配器静默丢弃 ⇒ 提示词里"必须严格保持与参考图片一致"就指向
  // 一张模型根本看不到的图，反而可能引入不一致/幻觉）
  const modelSupportsReference = canConsumeReferenceImage(
    imageModels.find((m) => m.id === effectiveModel),
  );
  const effectiveReferenceImageUrl = modelSupportsReference
    ? referenceImageUrl
    : undefined;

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
    triggerPreview(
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

generateSceneImages: async (sceneId: string, model?: string, selectedViews?: number[]) => {
  const scene = get().scenes.find((s) => s.id === sceneId);
  const era = get().era;
  const { artStylePromptHint, imageModels } = get();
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
  const fullPrompt = buildSceneFullPrompt(
    scene,
    artStylePromptHint,
    get().artStyleSystemPrompts?.scene || undefined,
  );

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
   * 此时若仍传参考图，提示词里「必须严格保持与参考图片一致」就指向一张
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
            // 记录这是「视角图」槽位（供 UI 显示视角标签）
            // ⚠️ 必须在这里写：SceneCard 的视角标签依赖 imageViewSlots，
            //    主路径（本函数）与批量路径（batchGenerateScenes → 本函数）都走这里；
            //    漏写 ⇒ 生成完 4 视角图但卡片不显示任何视角标签。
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
      //    节点，参考图会被静默丢弃），提示词里那句「保持与参考图片一致」就成了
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
