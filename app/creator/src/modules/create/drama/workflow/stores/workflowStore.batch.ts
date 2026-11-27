/**
 * workflowStore.batch.ts — 批量操作 Slice
 *
 * 包含：batchGenerateAvatars, batchGeneratePortraits, batchGenerateScenes, batchGenerateProps
 */
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useAuthStore } from '@/shared/stores/authStore';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import type { PreviewRequestData } from '@/shared/hooks/usePreviewRequest';
import { buildGenerateAvatarRequestBody, buildGenerateCharacterViewsRequestBody, buildGenerateCharacterPortraitRequestBody } from '../api/characterApi';
import { buildGenerateSceneViewRequestBody, buildSceneFullPrompt, SCENE_VIEWS } from '../api/sceneApi';
import { buildGeneratePropImageRequestBody, buildPropFullPrompt, PROP_NUM_IMAGES } from '../api/propApi';
import { getCurrentProjectAspectRatio, filterEpisodeProps, withStyleGlobalPrompt } from '../utils/workflowUtils';
import { resolvePurposeImageModel } from '../utils/imageModelSelection';
import { syncWorkflowToCloudApi } from '../api/syncApi';
import { shouldPreview, triggerPreview, setSkipPreview, useWorkflowStore } from './workflowStore';
import { persistWorkflowState } from './workflowStore.sync';
import { MAX_PORTRAITS_PER_CHARACTER } from '@/shared/types/index';
import { isPortraitOfEpisode } from '../utils/portraitSlots';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';

type SetFn = (partial: Partial<WorkflowState> | ((state: WorkflowState) => Partial<WorkflowState>)) => void;
type GetFn = () => WorkflowState;

export interface BatchSliceActions {
  batchGenerateAvatars: (model?: string, options?: { force?: boolean; clearDerived?: boolean }) => Promise<void>;
  batchGeneratePortraits: (model?: string, force?: boolean) => Promise<void>;
  batchGenerateScenes: (model?: string, selectedViews?: number[]) => Promise<void>;
  batchGenerateProps: (model?: string) => Promise<void>;
}

export function createBatchSlice(set: SetFn, get: GetFn): BatchSliceActions {
  /**
   * 清空指定角色的多视图和形象照（保留形象照槽位元数据，仅清 imageUrl/assetId），
   * 并软删除对应的后端 image_asset 记录。
   */
  const clearDerivedImages = (characterIds: string[]) => {
    const idSet = new Set(characterIds);
    const projectId = get().currentProjectId;
    const epNum = get().currentEpisodeNumber ?? 1;

    // 软删除后端 image_asset（与 CharacterCard 单角色清空逻辑一致）
    if (projectId && projectId !== 'default') {
      for (const char of get().characters) {
        if (!idSet.has(char.id)) continue;
        const images = [...(char.multiViewImages || []), ...(char.fullBodyImages || [])];
        for (const img of images) {
          if (img?.assetId) {
            projectSyncApi
              .deleteProjectAsset(projectId, 'image_asset', img.assetId, img.episodeNumber ?? epNum)
              .catch((e) => console.error(`[clearDerivedImages] 软删除 image_asset 失败: ${img.assetId}`, e));
          }
        }
      }
    }

    set((s) => ({
      characters: s.characters.map((c) =>
        idSet.has(c.id)
          ? {
              ...c,
              multiViewImages: [],
              fullBodyImages: (c.fullBodyImages || []).map((img) => ({
                ...img,
                imageUrl: '',
                assetId: '',
                isGenerating: false,
              })),
            }
          : c,
      ),
    }));
  };

  return {
    batchGenerateAvatars: async (model?: string, options?: { force?: boolean; clearDerived?: boolean }) => {
      // force：全部角色重新生成头像；clearDerived：同时清空多视图和形象照
      if (options?.force && options?.clearDerived) {
        const chars = get().characters;
        const displayed = get().activeCharacterIds?.length
          ? chars.filter((c) => get().activeCharacterIds.includes(c.id))
          : chars;
        clearDerivedImages(displayed.map((c) => c.id));
      }

      const state = get();
      const { characters, activeCharacterIds, era } = state;

      const displayedCharacters = activeCharacterIds?.length
        ? characters.filter((c) => activeCharacterIds.includes(c.id))
        : characters;

      // force 模式下所有角色都重新生成，否则只补缺
      const targetCharacters = options?.force
        ? displayedCharacters.filter((c) => !c.isGeneratingAvatar)
        : displayedCharacters.filter((c) => !c.avatarImages?.length && !c.isGeneratingAvatar);

      // 收集所有预览请求数据
      const previews: PreviewRequestData[] = [];
      let taskCount = 0;

      for (const char of targetCharacters) {
        // 2026-10-22 起按用户要求注入 step1 风格 hint（globalPrompt 尾部并入，与单张生成同源）
        const avatarPromptWithStyle = char.avatarPrompt;
        const filteredGlobalPrompt = withStyleGlobalPrompt(era?.globalPrompt, [get().subStyleHint, get().artStylePromptHint]);

        // 预览 body 必须与真实提交同模型（头像=文生图口径），否则预览与实际出图不一致
        const avatarModel = resolvePurposeImageModel(
          state.imageModels,
          'avatar',
          model,
          char.avatarModel,
          char.model,
        );

        previews.push({
          endpoint: `/api/creator/character/${char.id}/avatar`,
          body: buildGenerateAvatarRequestBody(avatarPromptWithStyle, avatarModel, filteredGlobalPrompt, true, true, 0, undefined, undefined, get().artStylePromptHint || undefined, get().imageResolutionTier),
        });
        taskCount++;
      }

      if (taskCount === 0) {
        message.info('当前集的所有头像已生成完毕');
        return;
      }

      const doBatch = async () => {
        // 任务为异步队列执行，不再弹全局 loading（避免遮罩挡住页面直到全部任务结束）
        setSkipPreview(true);
        try {
          const tasks: Promise<void>[] = [];
          for (const char of targetCharacters) {
            tasks.push(state.generateAvatar(char.id, model).catch(() => {}));
          }

          const { setTaskPanelOpen } = useTaskQueueStore.getState();
          setTaskPanelOpen(true);
          message.success(`已添加 ${taskCount} 个头像生成任务到队列`);

          await Promise.allSettled(tasks);
        } finally {
          setSkipPreview(false);
        }
      };

      if (shouldPreview()) {
        triggerPreview(previews, doBatch);
        return;
      }

      await doBatch();
    },

    batchGeneratePortraits: async (model?: string, force?: boolean) => {
      // force：先清空现有的多视图和形象照（含软删除 image_asset），再全量重新生成
      if (force) {
        const chars = get().characters;
        const displayed = get().activeCharacterIds?.length
          ? chars.filter((c) => get().activeCharacterIds.includes(c.id))
          : chars;
        clearDerivedImages(displayed.map((c) => c.id));
      }

      const state = get();
      const { characters, activeCharacterIds, era } = state;
      const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;

      const displayedCharacters = activeCharacterIds?.length
        ? characters.filter((c) => activeCharacterIds.includes(c.id))
        : characters;

      // 判断形象照槽位是否属于当前分集（统一口径见 utils/portraitSlots.ts；
      // 旧数据无 episodeNumber 时默认属于当前分集）
      const isCurrentEpisodePortrait = (portrait: any) =>
        isPortraitOfEpisode(portrait, currentEpisodeNumber);

      // 收集所有预览请求数据
      const previews: PreviewRequestData[] = [];
      let taskCount = 0;

      for (const char of displayedCharacters) {
        if (!char.avatarImages?.length) continue;

        // 多视图与形象照 = 图生图编辑口径（以头像为参考图），预览与真实提交同模型
        // 候选顺序与 store 内的 resolvePurposeImageModel 保持一致
        const viewsModel = resolvePurposeImageModel(
          state.imageModels,
          'views',
          model,
          char.viewsModel,
          char.model,
          state.imageModel,
        );
        const portraitModel = resolvePurposeImageModel(
          state.imageModels,
          'portrait',
          model,
          char.portraitModel,
          char.model,
          state.imageModel,
        );

        // 多视图（全身照）
        const hasMultiView = char.multiViewImages?.[0]?.imageUrl;
        if (!hasMultiView && !char.isGeneratingViews) {
          // globalPrompt 并入 step1 风格 hint（与单张生成同源）
          const filteredGlobalPrompt = withStyleGlobalPrompt(era?.globalPrompt, [get().subStyleHint, get().artStylePromptHint]);
          previews.push({
            endpoint: `/api/creator/character/${char.id}/views`,
            body: buildGenerateCharacterViewsRequestBody(viewsModel, char.avatarImages?.[char.currentAvatarIndex || 0]?.imageUrl, filteredGlobalPrompt, char.imagePrompt || char.description || `生成角色全身照: ${char.name}`, '16:9', true, true, 0, get().artStylePromptHint || undefined, get().artStyleSystemPrompts?.portrait || undefined, get().imageResolutionTier),
          });
          taskCount++;
        }

        // 形象照（仅当前分集；遍历全部槽位，上限 MAX_PORTRAITS_PER_CHARACTER=9）
        // 关键修复（2026-11-19）：fullBodyImages 是**跨集共享数组**，不能只看前 9 个下标 ——
        // 旧写法 `for (i=0; i<MAX; i++)` 扫的是数组头部，本集槽位排在后面时会被整段漏掉
        // （本集形象照永远不生成）。改为遍历全表 + 按分集过滤，再按集内数量封顶。
        const emptyPortraitIndices: number[] = [];
        let episodeSlotCount = 0;
        for (let i = 0; i < (char.fullBodyImages?.length || 0); i++) {
          const portrait = char.fullBodyImages![i];
          if (!isCurrentEpisodePortrait(portrait)) continue;
          episodeSlotCount++;
          if (episodeSlotCount > MAX_PORTRAITS_PER_CHARACTER) break;
          if (!portrait?.imageUrl && portrait?.prompt) {
            emptyPortraitIndices.push(i);
          }
        }
        if (emptyPortraitIndices.length > 0) {
          const filteredGlobalPrompt = withStyleGlobalPrompt(era?.globalPrompt, [get().subStyleHint, get().artStylePromptHint]);
          for (const i of emptyPortraitIndices) {
            const portrait = char.fullBodyImages![i];
            previews.push({
              endpoint: `/api/creator/character/${char.id}/portrait`,
              body: buildGenerateCharacterPortraitRequestBody({ avatarUrl: char.avatarImages?.[char.currentAvatarIndex || 0]?.imageUrl || '', portraitPrompt: portrait.prompt || '', model: portraitModel, count: 1, globalPrompt: filteredGlobalPrompt, styleHint: get().artStylePromptHint || undefined, aspectRatio: '9:16', resolution: get().imageResolutionTier, preview: true, async: true, episodeNumber: currentEpisodeNumber }),
            });
          }
          taskCount += emptyPortraitIndices.length;
        }
      }

      if (taskCount === 0) {
        message.info('当前集的形象照和多视图已生成完毕');
        return;
      }

      const doBatchGenerate = async () => {
        // 任务为异步队列执行，不再弹全局 loading
        setSkipPreview(true);
        try {
          const tasks: Promise<void>[] = [];
          for (const char of displayedCharacters) {
            if (!char.avatarImages?.length) continue;

            const hasMultiView = char.multiViewImages?.[0]?.imageUrl;
            if (!hasMultiView && !char.isGeneratingViews) {
              tasks.push(state.generateCharacterViews(char.id, undefined, model).catch(() => {}));
            }

            const emptyIndices: number[] = [];
            let episodeSlotCount = 0;
            for (let i = 0; i < (char.fullBodyImages?.length || 0); i++) {
              const portrait = char.fullBodyImages![i];
              if (!isCurrentEpisodePortrait(portrait)) continue;
              episodeSlotCount++;
              if (episodeSlotCount > MAX_PORTRAITS_PER_CHARACTER) break;
              if (!portrait?.imageUrl && portrait?.prompt) {
                emptyIndices.push(i);
              }
            }
            if (emptyIndices.length > 0) {
              set((s) => ({
                characters: s.characters.map((c) => {
                  if (c.id !== char.id) return c;
                  const newImages = [...(c.fullBodyImages || [])];
                  for (const idx of emptyIndices) {
                    if (newImages[idx]) {
                      newImages[idx] = { ...newImages[idx], isGenerating: true };
                    }
                  }
                  return { ...c, fullBodyImages: newImages };
                }),
              }));

              tasks.push(
                (async () => {
                  for (const i of emptyIndices) {
                    const latestChar = get().characters.find((c) => c.id === char.id);
                    const portrait = latestChar?.fullBodyImages?.[i];
                    if (!portrait?.imageUrl && portrait?.prompt) {
                      try {
                        const result = await state.generatePortrait(char.id, portrait.prompt, model, portrait.name);
                        set((s) => ({
                          characters: s.characters.map((c) => {
                            if (c.id !== char.id) return c;
                            const newImages = [...(c.fullBodyImages || [])];
                            if (newImages[i]) {
                              newImages[i] = { ...newImages[i], imageUrl: result?.imageUrl || '', assetId: result?.assetId || newImages[i]?.assetId || '', isGenerating: false };
                            }
                            return { ...c, fullBodyImages: newImages };
                          }),
                        }));
                      } catch (err: any) {
                        console.error('[batchGeneratePortraits] 形象照生成异常:', err);
                        set((s) => ({
                          characters: s.characters.map((c) => {
                            if (c.id !== char.id) return c;
                            const newImages = [...(c.fullBodyImages || [])];
                            if (newImages[i]) {
                              newImages[i] = { ...newImages[i], isGenerating: false };
                            }
                            return { ...c, fullBodyImages: newImages };
                          }),
                        }));
                      }
                    }
                  }
                })().catch(() => {})
              );
            }
          }

          const { setTaskPanelOpen } = useTaskQueueStore.getState();
          setTaskPanelOpen(true);
          message.success(`已添加 ${taskCount} 个形象照/多视图生成任务到队列`);

          await Promise.allSettled(tasks);

          // 批量生成完成后，异步同步到云端 OSS，更新图片 URL 为永久地址
          const projectId = useWorkflowStore.getState().currentProjectId;
          if (projectId && projectId !== 'default') {
            const syncState = get();
            const workflowData = {
              version: 2,
              projectAssets: {
                characters: syncState.characters,
                scenes: syncState.scenes,
                era: syncState.era,
                relationshipNetwork: syncState.relationshipNetwork,
                agentType: syncState.agentType,
                artStyle: syncState.artStyle,
                artStylePromptHint: syncState.artStylePromptHint,
                skills: syncState.skills,
                textModel: syncState.textModel,
                imageModel: syncState.imageModel,
                videoModel: syncState.videoModel,
                audioAssets: syncState.audioAssets,
              },
              currentEpisodeData: {
                currentStep: syncState.currentStep,
                topic: syncState.topic,
                script: syncState.script,
                previousEpisodeScript: syncState.previousEpisodeScript,
                isSimplifiedMode: syncState.isSimplifiedMode,
                activeCharacterIds: syncState.activeCharacterIds,
                activeSceneIds: syncState.activeSceneIds,
                episodes: syncState.episodes,
              },
            };
            syncWorkflowToCloudApi(projectId, 'aliyun', workflowData)
              .then((response) => {
                if (response.success && response.data?.urlMapping) {
                  const urlMapping = response.data.urlMapping;
                  set((s) => ({
                    characters: s.characters.map((c) => ({
                      ...c,
                      avatarImages: c.avatarImages?.map((img) => ({
                        ...img,
                        imageUrl: img.imageUrl ? (urlMapping[img.imageUrl] || img.imageUrl) : img.imageUrl,
                      })),
                      fullBodyImages: c.fullBodyImages?.map((img) => ({
                        ...img,
                        imageUrl: img.imageUrl ? (urlMapping[img.imageUrl] || img.imageUrl) : img.imageUrl,
                      })),
                    })),
                    scenes: s.scenes.map((sc) => ({
                      ...sc,
                      imageUrls: sc.imageUrls?.map((url) => urlMapping[url] || url),
                    })),
                  }));
                  const epNum = useWorkflowStore.getState().currentEpisodeNumber ?? 1;
                  persistWorkflowState(projectId, epNum);
                  console.log('[batchGeneratePortraits] 云端同步完成，URL 已更新');
                }
              })
              .catch((e) => {
                console.warn('[batchGeneratePortraits] 云端同步失败:', e);
              });
          }
        } finally {
          setSkipPreview(false);
        }
      };

      if (shouldPreview()) {
        triggerPreview(previews, doBatchGenerate);
        return;
      }

      await doBatchGenerate();
    },

    batchGenerateScenes: async (model?: string, selectedViews?: number[]) => {
      const state = get();
      const { scenes, activeSceneIds, era } = state;

      const displayedScenes = activeSceneIds?.length
        ? scenes.filter((s) => activeSceneIds.includes(s.id))
        : scenes;

      // 收集所有预览请求数据
      const previews: PreviewRequestData[] = [];
      let taskCount = 0;

      // 有效视角列表（过滤非法下标 + 去重）：必须与真实提交
      // generateSceneImages 的口径完全一致，否则预览/预检算的是另一个数量
      const validViews = Array.from(
        new Set((selectedViews ?? [0]).filter((v) => SCENE_VIEWS[v])),
      );
      // 全部视角非法（用户选的下标都不存在）→ 真实提交会 warning 后直接返回、
      // 实际生成 0 张 ⇒ 这里必须同样拦下，不能按 1 张预检/预览
      if (validViews.length === 0) {
        message.warning('未选择有效的场景视角');
        return;
      }

      for (const scene of displayedScenes) {
        if (!scene.imageUrls?.length && !scene.isGenerating) {
          // 画风素材子分类系统提示词（场景段）
          const fullPrompt = buildSceneFullPrompt(
            scene,
            get().artStylePromptHint,
            get().artStyleSystemPrompts?.scene || undefined,
          );
          const aspectRatio = get().sceneImageAspectRatio || getCurrentProjectAspectRatio();
          // 场景 = 文生图口径，预览与真实提交同模型
          const sceneModel = resolvePurposeImageModel(
            state.imageModels,
            'scene',
            model,
            scene.model,
          );
          // 真实提交是「逐视角各 1 次请求」⇒ 预览也必须逐视角各一条，
          // 否则预览看到的请求数与真实产生/扣费的都对不上。
          // 注：批量只处理「还没有图」的场景 ⇒ 既无参考图也无覆盖资产，
          // 预览体与真实提交在这两处天然一致。
          for (const view of validViews) {
            previews.push({
              endpoint: '/api/creator/image-processing/generate',
              body: buildGenerateSceneViewRequestBody(
                fullPrompt,
                sceneModel,
                view,
                undefined,
                // 场景图使用场景专用风格前缀（不含人物/剧情元素），不回退 globalPrompt
                era?.sceneStylePrompt || undefined,
                aspectRatio,
                true, // preview
                true, // async
                undefined, // overwriteAssetId
                get().imageResolutionTier, // 交付分辨率档位（与真实提交同口径）
              ),
            });
            taskCount++;
          }
        }
      }

      if (taskCount === 0) {
        message.info('当前集的所有场景图已生成完毕');
        return;
      }

      // 批量生成前检查总积分余额
      // 视角数与模型解析都必须与真实提交同口径：
      //  - 视角数用 validViews.length（过滤非法下标 + 去重后），否则预检金额与实扣不一致
      //  - 模型用 resolvePurposeImageModel（存量 scene.model 可能是图生图模型，
      //    真实提交会回退到文生图首个可用模型，预检查不到该模型 ⇒ creditPrice 取 0 ⇒ 预检被跳过）
      const numImagesPerScene = validViews.length;
      let totalPrice = 0;
      for (const scene of displayedScenes) {
        if (!scene.imageUrls?.length && !scene.isGenerating) {
          const sceneModelId = resolvePurposeImageModel(
            state.imageModels,
            'scene',
            model,
            scene.model,
          );
          const sceneModel = state.imageModels.find((m) => m.id === sceneModelId);
          totalPrice += (sceneModel?.creditPrice || 0) * numImagesPerScene;
        }
      }
      const { member } = useAuthStore.getState();
      if (totalPrice > 0 && (member?.score ?? 0) < totalPrice) {
        message.warning(`积分不足，当前积分: ${member?.score ?? 0}，批量生成需要扣除: ${totalPrice}`);
        return;
      }

      const doBatchGenerate = async () => {
        // 任务为异步队列执行，不再弹全局 loading
        setSkipPreview(true);
        try {
          const tasks: Promise<void>[] = [];
          for (const scene of displayedScenes) {
            if (!scene.imageUrls?.length && !scene.isGenerating) {
              tasks.push(state.generateSceneImages(scene.id, model, selectedViews).catch(() => {}));
            }
          }

          const { setTaskPanelOpen } = useTaskQueueStore.getState();
          setTaskPanelOpen(true);
          message.success(`已添加 ${taskCount} 个场景图生成任务到队列`);

          await Promise.allSettled(tasks);
        } finally {
          setSkipPreview(false);
        }
      };

      if (shouldPreview()) {
        triggerPreview(previews, doBatchGenerate);
        return;
      }

      await doBatchGenerate();
    },

    /**
     * 批量生成道具图（流程与 batchGenerateScenes 一致）：
     * 积分总预检 → 并发提交任务队列 → 任务面板自动打开（不弹全局 loading）
     */
    batchGenerateProps: async (model?: string) => {
      const state = get();
      // 与 batchGenerateScenes 一致：只处理当前分集活跃道具（旧数据回退按剧本匹配）
      const props = filterEpisodeProps(state.props, state.activePropIds, state.script);

      // 收集所有预览请求数据
      const previews: PreviewRequestData[] = [];
      const pendingProps = props.filter((p) => !p.imageUrls?.length && !p.isGenerating);

      for (const prop of pendingProps) {
        // 画风素材子分类系统提示词（道具段）
        const fullPrompt = buildPropFullPrompt(
          prop,
          state.artStylePromptHint,
          state.artStyleSystemPrompts?.prop || undefined,
        );
        const aspectRatio = state.sceneImageAspectRatio || getCurrentProjectAspectRatio();
        // 道具 = 文生图口径，预览与真实提交同模型
        const propModelId = resolvePurposeImageModel(
          state.imageModels,
          'prop',
          model,
          prop.model,
          state.imageModel,
        );
        previews.push({
          endpoint: '/api/creator/image-processing/generate',
          body: buildGeneratePropImageRequestBody(
            fullPrompt,
            propModelId,
            PROP_NUM_IMAGES,
            // 道具与场景同为无人物物体：globalPrompt 对齐场景用 sceneStylePrompt（纯色调/光影/质感）
            state.era?.sceneStylePrompt || undefined,
            aspectRatio,
            true,
            undefined,
            undefined,
            state.imageResolutionTier, // 交付分辨率档位（2k/4k）
          ),
        });
      }

      if (pendingProps.length === 0) {
        message.info('当前集的所有道具图已生成完毕');
        return;
      }

      // 批量生成前检查总积分余额
      let totalPrice = 0;
      for (const prop of pendingProps) {
        const propModel = state.imageModels.find((m) => m.id === (model || prop.model));
        totalPrice += (propModel?.creditPrice || 0) * PROP_NUM_IMAGES;
      }
      const { member } = useAuthStore.getState();
      if (totalPrice > 0 && (member?.score ?? 0) < totalPrice) {
        message.warning(`积分不足，当前积分: ${member?.score ?? 0}，批量生成需要扣除: ${totalPrice}`);
        return;
      }

      const doBatchGenerate = async () => {
        // 任务为异步队列执行，不再弹全局 loading
        setSkipPreview(true);
        try {
          const tasks: Promise<void>[] = [];
          for (const prop of pendingProps) {
            tasks.push(state.generatePropImages(prop.id, model).catch(() => {}));
          }

          const { setTaskPanelOpen } = useTaskQueueStore.getState();
          setTaskPanelOpen(true);
          message.success(`已添加 ${pendingProps.length} 个道具图生成任务到队列`);

          await Promise.allSettled(tasks);
        } finally {
          setSkipPreview(false);
        }
      };

      if (shouldPreview()) {
        triggerPreview(previews, doBatchGenerate);
        return;
      }

      await doBatchGenerate();
    },
  };
}
