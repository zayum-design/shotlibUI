import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import {
  buildGenerateAvatarRequestBody,
  buildGenerateCharacterViewsRequestBody,
  buildRegenerateViewRequestBody,
  buildGenerateCharacterPortraitRequestBody,
} from '../api/characterApi';
import { saveWorkflowStateToLocal, syncEpisodePromptImages, withStyleGlobalPrompt } from '../utils/workflowUtils';
import { resolvePurposeImageModel } from '../utils/imageModelSelection';
import { characterSheetLayoutRequest, sheetAssetIdFromResponse } from '../utils/characterSheet';
import { MAX_PORTRAITS_PER_CHARACTER } from '@/shared/types/index';
import { isPortraitOfEpisode } from '../utils/portraitSlots';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { pushCharacterImageHistory } from '@/shared/utils/characterImageHistory';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { shouldPreview, triggerPreview, persistWorkflowState } from './workflowStore';
import { useWorkflowStore } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';

import type { Character, CharacterImage } from '@/shared/types';

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/**
 * 更新角色的多视图或形象照数组。
 * 根据 isMultiView 选择更新 multiViewImages 还是 fullBodyImages。
 */
function updateCharacterImageArray(
  character: Character,
  index: number,
  updates: Partial<CharacterImage>,
  isMultiView: boolean,
): Character {
  if (isMultiView) {
    const newMultiViewImages = [...(character.multiViewImages || [])];
    newMultiViewImages[index] = { ...newMultiViewImages[index], ...updates };
    return { ...character, multiViewImages: newMultiViewImages };
  }
  const newFullBodyImages = [...(character.fullBodyImages || [])];
  newFullBodyImages[index] = { ...newFullBodyImages[index], ...updates };
  return { ...character, fullBodyImages: newFullBodyImages };
}

export function createCharacterSlice(set: SetFn, get: GetFn) {
  return {
    generateAvatar: async (characterId: string, model?: string) => {
      const character = get().characters.find((c) => c.id === characterId);
      const era = get().era;
      if (!character) return;

      // 2026-10-22 起按用户要求注入 step1 风格（子风格 hint + 画风 hint）：原"防画风污染头像"
      // 决策废止，画风词经 globalPrompt 尾部统一注入，与场景/首末帧同一基调（全片风格一致）。
      // avatarPrompt 保持角色专属描述不变，风格只落在 globalPrompt 层。
      const avatarPromptWithStyle = character.avatarPrompt;
      // globalPrompt 单点：doGenerate 与 triggerPreview 共用（含风格 hint 并入）
      const filteredGlobalPrompt = era?.globalPrompt;

      // 年龄阶段拆分角色（如「林小满-童年」）：以同名家族中剧本首次出场阶段角色的头像为参考图，
      // 保证跨年龄段面部特征延续（各阶段 avatarPrompt 独立，但五官轮廓须一致）
      const nameSegments = character.name.split('-');
      let referenceAvatarUrl: string | undefined;
      if (nameSegments.length > 1 && nameSegments[0]) {
        const baseName = nameSegments[0];
        const siblings = get().characters.filter((c) =>
          c.id !== characterId && (c.name === baseName || c.name.split('-')[0] === baseName)
        );
        if (siblings.length > 0) {
          // 按剧本首次出场排序，优先取出场最早且已有头像的阶段
          const script = get().script || '';
          const appearanceIndex = (c: { name: string }) => {
            const idx = script.indexOf(c.name);
            return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
          };
          const sorted = [...siblings].sort((a, b) => appearanceIndex(a) - appearanceIndex(b));
          referenceAvatarUrl = sorted
            .map((c) => c.avatarImages?.[c.currentAvatarIndex || 0]?.imageUrl)
            .find((url) => !!url);
        }
      }

      // 头像 = 文生图口径：解析出实际生效的模型（显式传入 → avatarModel → 通用 model → 首个可用文生图模型）
      const effectiveModel = resolvePurposeImageModel(
        get().imageModels,
        'avatar',
        model,
        character.avatarModel,
        character.model,
      );

      const doGenerate = async () => {
        set((state) => ({
          characters: state.characters.map((c) =>
            c.id === characterId ? { ...c, isGeneratingAvatar: true } : c
          ),
        }));
        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
        const taskId = addTask({ type: 'character-avatar', name: `生成角色头像: ${character.name}`, status: 'running', prompt: avatarPromptWithStyle, modelVariant: effectiveModel, metadata: { kind: 'character-avatar', characterId } });

        try {
          const response = await workflowApi.generateAvatarApi(
            characterId,
            avatarPromptWithStyle,
            effectiveModel,
            filteredGlobalPrompt,
            undefined,
            undefined,
            true,
				// 角色头像属于项目级资产（episode_number=0），跨集统一
				0,
            referenceAvatarUrl,
            character.avatarImages?.[character.currentAvatarIndex || 0]?.assetId,
            // 画风提示词（纯风格词）：后端拼进头像提示词，此前随 globalPrompt 被丢弃 → 出图与画风无关
            undefined,
            // 交付分辨率档位：厂商按能力声明出 4K，不支持的自动降级
            get().imageResolutionTier,
            // 画风素材子分类系统提示词（头像段：画风相关的头饰/耳饰/帽冠）
            undefined,
          );

          if (!response.success) {
            failTask(taskId, '提交失败');
            set((state) => ({
              characters: state.characters.map((c) =>
                c.id === characterId ? { ...c, isGeneratingAvatar: false } : c
              ),
            }));
            return;
          }

          const jobData = response.data as any;
          let avatarUrlList: string[] = [];
          let avatarAssetIdList: string[] = [];

          if (jobData?.jobId) {
            const jobId = jobData.jobId;

            const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateAvatarResponse>(jobId, {

              taskEntryId: taskId,
              interval: 3000,
              maxWaitTime: 60 * 60 * 1000,
              onPoll: (attempt) => {
                incrementPollCount(taskId);
              },
            });

            if (!pollResult.success) {
              failTask(taskId, pollResult.error || '执行失败');
              set((state) => ({
                characters: state.characters.map((c) =>
                  c.id === characterId ? { ...c, isGeneratingAvatar: false } : c
                ),
              }));
              return;
            }

            avatarUrlList = pollResult.data?.avatarUrls || [];
            avatarAssetIdList = pollResult.data?.avatarAssetIds || [];
          } else {
            // 同步模式回退
            const syncData = (response.data as any) || {};
            avatarUrlList = syncData.avatarUrls || [];
            avatarAssetIdList = syncData.avatarAssetIds || [];
          }

          if (avatarUrlList.length > 0) {
            // 旧头像入生成历史：头像重生成走覆盖写（后端同名覆盖旧文件）⇒ 复制快照，
            // 否则历史条目会因文件被覆盖而显示成新图。
            // 生成含长时间轮询，取最新角色数据（生成期间头像可能已被上传/素材替换）
            const staleCharacter = get().characters.find((c) => c.id === characterId);
            pushCharacterImageHistory(
              useWorkflowStore,
              characterId,
              'avatar',
              staleCharacter?.avatarImages?.[staleCharacter.currentAvatarIndex || 0],
              { copyWhenOverwritten: true },
            );

            // 将 URL 列表转换为 CharacterImage 数组，同时保存资产 ID
            const avatarImages = avatarUrlList.map((url, index) => ({
              assetId: avatarAssetIdList[index] || '',
              imageUrl: url,
              name: '头像',
              isPortrait: true,
            }));

            // 更新角色头像
            const updatedCharacters = get().characters.map((c) =>
              c.id === characterId
                ? { ...c, isGeneratingAvatar: false, avatarImages, currentAvatarIndex: 0, avatarSource: 'generated' as const }
                : c
            );

            // 同步更新所有 episode 提示词中该角色的头像图片
            const newAvatarUrl = avatarUrlList[0];
            const updatedEpisodes = syncEpisodePromptImages(get().episodes, 'role', characterId, newAvatarUrl);

            set({ characters: updatedCharacters, episodes: updatedEpisodes });

            // 手动触发持久化，确保头像URL立即保存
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
              characters: updatedCharacters,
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
            completeTask(taskId, { imageUrls: avatarUrlList });
            message.success(`${character.name} 头像生成完成`);
          } else {
            // 任务成功但返回空头像列表（上游生成失败被中间层吞掉时的兜底）：
            // 必须显式 failTask，否则任务停在 running 被 finally 静默移除，用户看不到失败原因
            failTask(taskId, '生成失败，未返回图片（可能触发内容安全策略，请调整角色描述后重试）');
            message.error(`${character.name} 头像生成失败，未返回图片`);
          }
        } catch (error: any) {
          failTask(taskId, error?.message || '生成失败');
          message.error(error?.message || '头像生成失败');
          set((state) => ({
            characters: state.characters.map((c) =>
              c.id === characterId ? { ...c, isGeneratingAvatar: false } : c
            ),
          }));
        } finally {
          set((state) => ({
            characters: state.characters.map((c) =>
              c.id === characterId ? { ...c, isGeneratingAvatar: false } : c
            ),
          }));
          const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
          if (task && (task.status === 'running' || task.status === 'polling')) {
            removeTask(taskId);
          }
        }
      };

      if (shouldPreview()) {
        triggerPreview(
          {
            endpoint: `/api/creator/character/${characterId}/avatar`,
            // 预览 body 复用 build（与 generateAvatarApi 真实提交一致，仅 preview=true）
            body: buildGenerateAvatarRequestBody(avatarPromptWithStyle, effectiveModel, filteredGlobalPrompt, true, true, 0, referenceAvatarUrl, character.avatarImages?.[character.currentAvatarIndex || 0]?.assetId, undefined, get().imageResolutionTier, undefined),
          },
          doGenerate
        );
        return;
      }

      await doGenerate();
    },

    /**
     * 生成年龄变体头像（以主头像为参考图走图生图）。
     * 用途：剧本时间跨度大时（角色从30岁到70岁），为每个年龄段生成与主头像
     * 面部一致但呈现目标年龄衰老/年轻化特征的头像，供对应年龄的形象照与视频镜头引用。
     * 生成的变体追加到 avatarImages，name 为「N岁头像」，ageVariant=N，不改动 currentAvatarIndex。
     */
    generateAgeVariantAvatar: async (characterId: string, targetAge: number, model?: string): Promise<{ imageUrl: string; assetId?: string } | null> => {
      const character = get().characters.find((c) => c.id === characterId);
      if (!character) return null;

      // 参考图：主头像（currentAvatarIndex 指向的当前头像）
      const baseAvatarUrl = character.avatarImages?.[character.currentAvatarIndex || 0]?.imageUrl;
      if (!baseAvatarUrl) {
        message.error('请先生成主头像');
        return null;
      }

      // 已有同年龄变体则直接返回（幂等，供 generatePortrait 链式调用）
      const existing = (character.avatarImages || []).find((img) => img.ageVariant === targetAge && img.imageUrl);
      if (existing?.imageUrl) {
        return { imageUrl: existing.imageUrl, assetId: existing.assetId };
      }

      const baseAge = typeof character.age === 'number' ? character.age : parseInt(String(character.age), 10);
      const genderWord = character.gender === '女' ? '女性' : '男性';
      const ageDiffHint = Number.isFinite(baseAge) && targetAge > baseAge
        ? `面部呈现${targetAge}岁自然衰老特征（两鬓花白、皱纹、皮肤松弛）`
        : Number.isFinite(baseAge) && targetAge < baseAge
          ? `面部呈现${targetAge}岁更年轻的特征（皮肤紧致、无皱纹）`
          : `面部呈现${targetAge}岁特征`;
      // 头像 prompt：主头像 avatarPrompt 已含完整五官描述，追加年龄变体指令；
      // 参考图 + 文字双重约束保证"变老但还是同一个人"
      const variantPrompt = `${targetAge}岁${genderWord}，${ageDiffHint}，五官轮廓与参考图保持一致，${character.avatarPrompt}`;

      // 年龄变体头像 = 图生图编辑口径：以主头像为参考图保证五官一致，
      // 必须选能消费参考图的模型（纯文生图模型会静默丢弃参考图 → 与主头像不像同一个人）
      const effectiveModel = resolvePurposeImageModel(
        get().imageModels,
        'portrait',
        model,
        character.portraitModel,
        character.model,
      );

      const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
      const taskId = addTask({ type: 'character-avatar', name: `生成${targetAge}岁头像: ${character.name}`, status: 'running', prompt: variantPrompt, modelVariant: effectiveModel, metadata: { kind: 'character-avatar-variant', characterId } });

      try {
        const response = await workflowApi.generateAvatarApi(
          characterId,
          variantPrompt,
          effectiveModel,
          // 年龄变体头像同样并入风格 hint（原实现连 era globalPrompt 都未传，此处补齐全片基调）
          undefined,
          undefined,
          undefined,
          true,
          0,
          baseAvatarUrl,
          undefined,
          // 画风提示词（纯风格词）：年龄变体头像同样需要，否则与主头像画风不一致
          undefined,
          // 交付分辨率档位（与主头像同档）
          get().imageResolutionTier,
          // 画风素材子分类系统提示词（头像段）：与主头像同一份，保证同一角色两种画风
          undefined,
        );

        if (!response.success) {
          failTask(taskId, response.message || '提交失败');
          return null;
        }

        const jobData = response.data as any;
        let avatarUrlList: string[] = [];
        let avatarAssetIdList: string[] = [];

        if (jobData?.jobId) {
          const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateAvatarResponse>(jobData.jobId, {

            taskEntryId: taskId,
            interval: 3000,
            maxWaitTime: 60 * 60 * 1000,
            onPoll: () => incrementPollCount(taskId),
          });
          if (!pollResult.success) {
            failTask(taskId, pollResult.error || '执行失败');
            return null;
          }
          avatarUrlList = pollResult.data?.avatarUrls || [];
          avatarAssetIdList = pollResult.data?.avatarAssetIds || [];
        } else {
          avatarUrlList = jobData?.avatarUrls || [];
          avatarAssetIdList = jobData?.avatarAssetIds || [];
        }

        if (avatarUrlList.length === 0) {
          failTask(taskId, '未返回头像');
          return null;
        }

        const variantImage: CharacterImage = {
          assetId: avatarAssetIdList[0] || '',
          imageUrl: avatarUrlList[0],
          name: `${targetAge}岁头像`,
          isPortrait: true,
          ageVariant: targetAge,
        };
        set((state) => ({
          characters: state.characters.map((c) =>
            c.id === characterId
              ? { ...c, avatarImages: [...(c.avatarImages || []), variantImage] }
              : c
          ),
        }));
        persistWorkflowState(get().currentProjectId, get().currentEpisodeNumber ?? 1);
        completeTask(taskId, { imageUrls: avatarUrlList });
        message.success(`${character.name} ${targetAge}岁头像生成完成`);
        return { imageUrl: avatarUrlList[0], assetId: avatarAssetIdList[0] };
      } catch (error: any) {
        failTask(taskId, error?.message || '生成失败');
        message.error(error?.message || '年龄变体头像生成失败');
        return null;
      } finally {
        const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
        if (task && (task.status === 'running' || task.status === 'polling')) {
          removeTask(taskId);
        }
      }
    },

    generateCharacterViews: async (characterId: string, avatarIndex?: number, model?: string) => {
      const { imageModel, era } = get();

      const character = get().characters.find((c) => c.id === characterId);
      if (!character) return;

      // 获取参考头像URL（使用指定索引或当前默认头像）
      const avatarImgList = character.avatarImages || [];
      const referenceAvatarUrl = avatarImgList.length > 0
        ? avatarImgList[avatarIndex ?? character.currentAvatarIndex ?? 0]?.imageUrl
        : undefined;

      // 直接使用 imagePrompt 作为全身照提示词，不再拼接 character.description
      // 角色简介会污染多视图的生成效果（多视图要求纯白背景、人物站姿）
      const imagePrompt = character.imagePrompt || '';
      // globalPrompt 单点：doGenerate 与 triggerPreview 共用（含风格 hint 并入）
      const filteredGlobalPrompt = era?.globalPrompt;

      // 全身照/多视图 = 图生图编辑口径：以头像为参考图保证人物一致性
      const effectiveModel = resolvePurposeImageModel(
        get().imageModels,
        'views',
        model,
        character.viewsModel,
        character.model,
        imageModel,
      );

      // 角色设定图版式（2026-11-27）：后端开关（env CHARACTER_SHEET_REF）开启时请求新版式；
      // 后端无参考头像时自动回退经典版式并以响应回传实际版式（以此为准打标记）
      const sheetLayoutRequest = characterSheetLayoutRequest();

      const doGenerate = async () => {
        set((state) => ({
          characters: state.characters.map((c) =>
            c.id === characterId ? { ...c, isGeneratingViews: true } : c
          ),
        }));
        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
        const taskId = addTask({ type: 'character-views', name: `生成角色全身照: ${character.name}`, status: 'running', prompt: imagePrompt, modelVariant: effectiveModel, metadata: { kind: 'character-views', characterId } });

        try {
          console.log(`[generateCharacterViews] 使用参考头像: ${referenceAvatarUrl}`);

          const response = await workflowApi.generateCharacterViewsApi(
            characterId,
            effectiveModel,
            referenceAvatarUrl,
            filteredGlobalPrompt,
            imagePrompt,
            '16:9',
            undefined,
            undefined,
            true,
				// 角色三视图属于项目级资产（episode_number=0），跨集统一
				0,
            // 画风提示词（纯风格词）：后端拼进三视图提示词，此前随 globalPrompt 被丢弃
            undefined,
            // 画风素材子分类系统提示词（形象照多视图段：年代服饰/鞋履/手上饰物）
            undefined,
            // 交付分辨率档位（2k/4k）：多视图与头像/形象照同一档位
            get().imageResolutionTier,
            // 角色设定图版式（avatar_expressions）
            sheetLayoutRequest,
          );

          console.log(`[generateCharacterViews] API响应:`, response);

          if (!response.success) {
            failTask(taskId, '提交失败');
            set((state) => ({
              characters: state.characters.map((c) =>
                c.id === characterId ? { ...c, isGeneratingViews: false } : c
              ),
            }));
            return;
          }

          const jobData = response.data as any;
          let fullBodyUrlList: string[] = [];
          let fullBodyAssetIdList: string[] = [];
          let producedSheetLayout: string | undefined;

          if (jobData?.jobId) {
            const jobId = jobData.jobId;

            const pollResult = await workflowApi.pollJobStatus<workflowApi.GenerateCharacterViewsResponse>(jobId, {

              taskEntryId: taskId,
              interval: 3000,
              maxWaitTime: 60 * 60 * 1000,
              onPoll: (attempt) => {
                incrementPollCount(taskId);
              },
            });

            if (!pollResult.success) {
              failTask(taskId, pollResult.error || '执行失败');
              set((state) => ({
                characters: state.characters.map((c) =>
                  c.id === characterId ? { ...c, isGeneratingViews: false } : c
                ),
              }));
              return;
            }

            fullBodyUrlList = (pollResult.data?.fullBodyUrls || []).filter((url) => !!url);
            fullBodyAssetIdList = pollResult.data?.fullBodyAssetIds || [];
            producedSheetLayout = pollResult.data?.sheetLayout;
          } else {
            // 同步模式回退
            const syncData = (response.data as any) || {};
            fullBodyUrlList = (syncData.fullBodyUrls || []).filter((url: any) => !!url);
            fullBodyAssetIdList = syncData.fullBodyAssetIds || [];
            producedSheetLayout = syncData.sheetLayout;
          }

          if (fullBodyUrlList.length > 0) {
            // 旧多视图入生成历史：views 生成新建资产（不覆盖旧文件）⇒ 直接引用旧 assetId；
            // 兼容旧数据多张（现仅 1 张），逐张去重入历史
            const staleCharacter = get().characters.find((c) => c.id === characterId);
            for (const oldView of staleCharacter?.multiViewImages || []) {
              pushCharacterImageHistory(useWorkflowStore, characterId, 'views', oldView);
            }

            set((state) => ({
              characters: state.characters.map((c) => {
                if (c.id !== characterId) return c;
                const existingMultiViews = c.multiViewImages || [];
                const newMultiView = fullBodyUrlList.map((url, index) => {
                  // 设定图标记以**响应回传的实际版式**为准（后端回退经典版式时不标记）
                  const sheetAssetId = sheetAssetIdFromResponse(producedSheetLayout, fullBodyAssetIdList[index]);
                  return {
                    assetId: fullBodyAssetIdList[index] || '',
                    imageUrl: url,
                    isGenerating: false,
                    name: '人物多视图',
                    isPortrait: false, // 标记为多视图，不是形象照
                    ...(sheetAssetId ? { sheetAssetId } : {}),
                  };
                });
                // 合规状态由 image_asset.data 缓存提供，不再保留 isCompliant
                return {
                  ...c,
                  multiViewImages: newMultiView,
                  isGeneratingViews: false,
                };
              }),
              // 多视图重新生成后，清空该角色在所有 episode 提示词中的图片引用
              episodes: syncEpisodePromptImages(state.episodes, 'role', characterId, ''),
            }));
            completeTask(taskId, { imageUrls: fullBodyUrlList });
            message.success(`${character.name} 人物多视图生成完成`);
          }
        } catch (error: any) {
          failTask(taskId, error?.message || '生成失败');
          message.error(error?.message || '多视图生成失败');
          set((state) => ({
            characters: state.characters.map((c) =>
              c.id === characterId ? { ...c, isGeneratingViews: false } : c
            ),
          }));
        } finally {
          set((state) => ({
            characters: state.characters.map((c) =>
              c.id === characterId ? { ...c, isGeneratingViews: false } : c
            ),
          }));
          const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
          if (task && (task.status === 'running' || task.status === 'polling')) {
            removeTask(taskId);
          }
        }
      };

      if (shouldPreview()) {
        triggerPreview(
          {
            endpoint: `/api/creator/character/${characterId}/views`,
            // 预览 body 复用 build（与 generateCharacterViewsApi 真实提交一致，仅 preview=true）
            body: buildGenerateCharacterViewsRequestBody(model || imageModel, referenceAvatarUrl, filteredGlobalPrompt, imagePrompt, '16:9', true, true, 0, undefined, undefined, get().imageResolutionTier, sheetLayoutRequest),
          },
          doGenerate
        );
        return;
      }

      await doGenerate();
    },

    regenerateFullBody: async (characterId: string, index: number, isMultiView: boolean = false) => {
      const { imageModel, era } = get();
      const character = get().characters.find((c) => c.id === characterId);
      if (!character) return;

      // 形象照/全身照必须带头像参考生成:所选模型若不支持参考图(image_to_image!==true)
      // 会被适配器静默丢弃参考图 → 人物与头像对不上,这里自动切到模型列表首个
      // 支持参考图(图生图编辑)的模型
      const models = get().imageModels;
      const preferredModel = isMultiView
        ? (character.viewsModel || character.model || imageModel)
        : (character.portraitModel || character.model || imageModel);
      const effectiveImageModel = resolvePurposeImageModel(
        models,
        isMultiView ? 'views' : 'portrait',
        preferredModel,
      );
      if (effectiveImageModel !== preferredModel) {
        console.log(`[regenerateFullBody] 模型 ${preferredModel} 不支持参考图,自动切换到 ${effectiveImageModel}`);
      }

      const filteredGlobalPrompt = era?.globalPrompt;
      // args 单点：doGenerate 与 triggerPreview 共用（多视图/形象照均固定 16:9）
      const aspectRatio = '16:9';
      const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;

      // 角色设定图版式（2026-11-27）：重新生成新版式设定图需要参考头像复现左栏大头像；
      // 不传头像或后端无参考 ⇒ 回退经典版式，响应回传实际版式
      const sheetLayoutRequest = characterSheetLayoutRequest();
      const sheetRefAvatarUrl = sheetLayoutRequest
        ? character.avatarImages?.[character.currentAvatarIndex || 0]?.imageUrl
        : undefined;

      const doGenerate = async () => {
        set((state) => ({
          characters: state.characters.map((c) => {
            if (c.id !== characterId) return c;
            return updateCharacterImageArray(c, index, { isGenerating: true }, isMultiView);
          }),
        }));
        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
        const fullBodyPrompt = character.imagePrompt || character.description || `生成角色全身照: ${character.name}`;
        const taskName = isMultiView ? `生成角色全身照: ${character.name}` : `生成角色形象照: ${character.name}`;
        const taskId = addTask({ type: isMultiView ? 'character-views' : 'character-fullbody', name: taskName, status: 'running', prompt: fullBodyPrompt, modelVariant: effectiveImageModel, metadata: { kind: isMultiView ? 'character-views' : 'character-fullbody', characterId, index } });

        try {
          const response = await workflowApi.regenerateViewApi(
            characterId,
            index,
            effectiveImageModel,
            filteredGlobalPrompt,
            aspectRatio,
            undefined,
            true,
            // 多视图跨集共享；形象照按当前分集隔离
            isMultiView ? 0 : currentEpisodeNumber,
            isMultiView ? character.multiViewImages?.[index]?.assetId : character.fullBodyImages?.[index]?.assetId,
            // 画风锚（2026-11-21 复审 M2）：漏传 ⇒ 动漫项目重生成出真人写实图
            undefined,
            // 用户描述：漏传 ⇒ 重生成只剩模板+globalPrompt，角色外观全丢
            character.imagePrompt || character.description || undefined,
            // 画风素材子分类系统提示词（形象照多视图段）
            undefined,
            // 交付分辨率档位（2k/4k）：重生成全身照与首次生成同档
            get().imageResolutionTier,
            // 设定图版式 + 参考头像（左栏头像复现来源）
            sheetRefAvatarUrl,
            sheetLayoutRequest,
          );

          if (!response.success) {
            failTask(taskId, '提交失败');
            set((state) => ({
              characters: state.characters.map((c) => {
                if (c.id !== characterId) return c;
                return updateCharacterImageArray(c, index, { isGenerating: false }, isMultiView);
              }),
            }));
            return;
          }

          const jobData = response.data as any;
          let imageUrl: string | undefined;
          let imageAssetId: string | undefined;
          let producedSheetLayout: string | undefined;

          if (jobData?.jobId) {
            const jobId = jobData.jobId;

            const pollResult = await workflowApi.pollJobStatus<workflowApi.RegenerateViewResponse>(jobId, {

              taskEntryId: taskId,
              interval: 3000,
              maxWaitTime: 60 * 60 * 1000,
              onPoll: (attempt) => {
                incrementPollCount(taskId);
              },
            });

            if (!pollResult.success) {
              failTask(taskId, pollResult.error || '执行失败');
              set((state) => ({
                characters: state.characters.map((c) => {
                  if (c.id !== characterId) return c;
                  return updateCharacterImageArray(c, index, { isGenerating: false }, isMultiView);
                }),
              }));
              return;
            }

            imageUrl = pollResult.data?.imageUrl;
            imageAssetId = pollResult.data?.imageAssetId;
            producedSheetLayout = pollResult.data?.sheetLayout;
          } else {
            // 同步模式回退
            const syncData = (response.data as any) || {};
            imageUrl = syncData.imageUrl;
            imageAssetId = syncData.imageAssetId;
            producedSheetLayout = syncData.sheetLayout;
          }

          if (imageUrl) {
            // 旧槽位图入生成历史：regenerateView 传旧 assetId 走覆盖写 ⇒ 复制快照；
            // 形象照条目记录来源槽位下标（恢复时优先原位替换）
            const staleCharacter = get().characters.find((c) => c.id === characterId);
            const oldSlotImage = isMultiView
              ? staleCharacter?.multiViewImages?.[index]
              : staleCharacter?.fullBodyImages?.[index];
            pushCharacterImageHistory(
              useWorkflowStore,
              characterId,
              isMultiView ? 'views' : 'portrait',
              oldSlotImage,
              {
                copyWhenOverwritten: true,
                ...(isMultiView ? {} : { slotIndex: index }),
              },
            );

            set((state) => ({
              characters: state.characters.map((c) => {
                if (c.id !== characterId) return c;
                const resolvedAssetId = imageAssetId || (isMultiView ? c.multiViewImages?.[index]?.assetId : c.fullBodyImages?.[index]?.assetId) || '';
                const updates: Partial<CharacterImage> = {
                  imageUrl,
                  assetId: resolvedAssetId,
                  isGenerating: false,
                  // 设定图标记以**响应回传的实际版式**为准（经典版式显式置 undefined 清除残留标记）
                  sheetAssetId: sheetAssetIdFromResponse(producedSheetLayout, resolvedAssetId),
                };
                // 形象照标记当前分集（复用顶部 currentEpisodeNumber 单点）
                if (!isMultiView) {
                  updates.episodeNumber = currentEpisodeNumber;
                }
                return updateCharacterImageArray(c, index, updates, isMultiView);
              }),
            }));
            completeTask(taskId, { imageUrl });
            message.success(`${character.name} ${isMultiView ? '全身照' : '形象照'}生成完成`);
          }
        } catch (error: any) {
          failTask(taskId, error?.message || '生成失败');
          message.error(error?.message || '全身照生成失败');
          set((state) => ({
            characters: state.characters.map((c) => {
              if (c.id !== characterId) return c;
              return updateCharacterImageArray(c, index, { isGenerating: false }, isMultiView);
            }),
          }));
        } finally {
          set((state) => ({
            characters: state.characters.map((c) => {
              if (c.id !== characterId) return c;
              return updateCharacterImageArray(c, index, { isGenerating: false }, isMultiView);
            }),
          }));
          const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
          if (task && (task.status === 'running' || task.status === 'polling')) {
            removeTask(taskId);
          }
        }
      };

      if (shouldPreview()) {
        triggerPreview(
          {
            endpoint: `/api/creator/character/${characterId}/fullbody/${index}`,
            // 预览 body 复用 build（与 regenerateViewApi 真实提交一致，仅 preview=true）
            // ⚠️ styleHint/imagePrompt 必须与真实提交**完全一致**（2026-11-21 复审 M2），
            //   否则「预览显示的画风」≠「实际出图的画风」
            body: buildRegenerateViewRequestBody(index, imageModel, filteredGlobalPrompt, aspectRatio, true, true, isMultiView ? 0 : currentEpisodeNumber, isMultiView ? character.multiViewImages?.[index]?.assetId : character.fullBodyImages?.[index]?.assetId, undefined, character.imagePrompt || character.description || undefined, undefined, get().imageResolutionTier, sheetRefAvatarUrl, sheetLayoutRequest),
          },
          doGenerate
        );
        return;
      }

      await doGenerate();
    },


    // 生成单张形象照（基于头像）
    generatePortrait: async (characterId: string, portraitPrompt: string, model?: string, name?: string, overwriteAssetId?: string): Promise<{ imageUrl: string; assetId?: string; sheetAssetId?: string } | null> => {
      const character = get().characters.find((c) => c.id === characterId);
      const era = get().era;
      if (!character) return null;

      const avatarUrl = character.avatarImages?.[character.currentAvatarIndex || 0]?.imageUrl;
      if (!avatarUrl) {
        message.error('请先生成头像');
        return null;
      }

      // 年龄跨度变体：名称含年龄标记（如「张远-70岁病中照」「李勇-40岁居家照」）时，
      // 必须把目标年龄的老化描述注入提示词开头——形象照以头像为参考图，头像锁定的是
      // 角色主年龄的面部特征，prompt 不写明目标年龄则生成结果与主头像零差异（永远不变老）
      const ageMatch = name?.match(/(\d+)\s*岁/);
      let referenceAvatarUrl = avatarUrl;
      if (ageMatch) {
        const targetAge = parseInt(ageMatch[1], 10);
        const baseAge = typeof character.age === 'number' ? character.age : parseInt(String(character.age), 10);
        const genderWord = character.gender === '女' ? '女性' : '男性';
        if (!portraitPrompt.includes(`${targetAge}岁`)) {
          const agingHint = Number.isFinite(baseAge) && targetAge > baseAge
            ? `${targetAge}岁${genderWord}，面部呈现${targetAge}岁自然衰老特征（两鬓花白、皱纹、皮肤松弛），五官轮廓与参考头像保持一致`
            : `${targetAge}岁${genderWord}，五官轮廓与参考头像保持一致`;
          portraitPrompt = `${agingHint}，${portraitPrompt}`;
        }

        // 参考图升级为主头像的对应年龄变体头像：
        // 直接用主头像做参考会锁死面部年龄（图生图对参考图面部特征的保持权重大于文字老化指令），
        // 必须先有该年龄段的头像，形象照参考它才能同时满足「同一个人+正确的年龄」
        const variantAvatar = (character.avatarImages || []).find((img) => img.ageVariant === targetAge && img.imageUrl);
        if (variantAvatar?.imageUrl) {
          referenceAvatarUrl = variantAvatar.imageUrl;
        } else {
          message.info(`正在先生成 ${character.name} 的 ${targetAge} 岁头像…`);
          const variant = await get().generateAgeVariantAvatar(characterId, targetAge, model);
          if (variant?.imageUrl) {
            referenceAvatarUrl = variant.imageUrl;
          }
          // 变体生成失败时回退主头像 + 文字老化指令（尽力而为，不阻断形象照生成）
        }
      }

      const filteredGlobalPrompt = era?.globalPrompt;
      // 形象照按当前分集隔离：doGenerate 与 triggerPreview 共用
      const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;

      // 形象照 = 图生图编辑口径：以头像为参考图保证人物一致性
      const effectiveModel = resolvePurposeImageModel(
        get().imageModels,
        'portrait',
        model,
        character.portraitModel,
        character.model,
      );

      const doGenerate = async (): Promise<{ imageUrl: string; assetId?: string; sheetAssetId?: string } | null> => {
        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
        const taskId = addTask({ type: 'character-portrait', name: `生成角色形象照: ${character.name}`, status: 'running', prompt: portraitPrompt, modelVariant: effectiveModel, metadata: { kind: 'character-portrait', characterId } });

        try {
          const response = await workflowApi.generateCharacterPortraitApi(characterId, {
            avatarUrl: referenceAvatarUrl,
            portraitPrompt,
            model: effectiveModel,
            count: 1,
            globalPrompt: filteredGlobalPrompt,
            // 画风提示词（纯风格词）：后端拼进形象照提示词，此前随 globalPrompt 被丢弃
            styleHint: undefined,
            // 画风素材子分类系统提示词（形象照多视图段：年代服饰/鞋履/手上饰物）
            styleSystemPrompt: undefined,
            aspectRatio: '16:9',
            // 交付分辨率档位：厂商按能力声明出 4K，不支持的自动降级
            resolution: get().imageResolutionTier,
            async: true,
            // 形象照按当前分集隔离
            episodeNumber: currentEpisodeNumber,
            overwriteAssetId,
            // 角色设定图版式（avatar_expressions）：响应回传实际版式，据此打标记
            sheetLayout: characterSheetLayoutRequest(),
          });

          if (!response.success) {
            const errorMsg = response.message || response.error || '提交失败';
            failTask(taskId, errorMsg);
            message.error(errorMsg);
            return null;
          }

          const jobData = response.data as any;
          let portraitUrls: string[] = [];
          let portraitAssetIds: string[] = [];
          let producedSheetLayout: string | undefined;

          if (jobData?.jobId) {
            const jobId = jobData.jobId;
            const pollResult = await workflowApi.pollJobStatus(jobId, {

              taskEntryId: taskId,
              interval: 3000,
              maxWaitTime: 60 * 60 * 1000,
              onPoll: () => incrementPollCount(taskId),
            });
            if (!pollResult.success) {
              failTask(taskId, pollResult.error || '生成失败');
              message.error(pollResult.error || '生成失败');
              return null;
            }
            const pollData = (pollResult.data as any) || {};
            portraitUrls = pollData.portraitUrls || [];
            portraitAssetIds = pollData.portraitAssetIds || [];
            producedSheetLayout = pollData.portraitSheetLayouts?.[0];
          } else {
            portraitUrls = jobData?.portraitUrls || [];
            portraitAssetIds = jobData?.portraitAssetIds || [];
            producedSheetLayout = jobData?.portraitSheetLayouts?.[0];
          }

          if (portraitUrls.length > 0) {
            completeTask(taskId, { portraitUrls });
            message.success('形象照已生成');
            return {
              imageUrl: portraitUrls[0],
              assetId: portraitAssetIds[0],
              // 设定图标记以**响应回传的实际版式**为准（经典版式为 undefined）
              sheetAssetId: sheetAssetIdFromResponse(producedSheetLayout, portraitAssetIds[0]),
            };
          } else {
            failTask(taskId, '未返回形象照');
            message.error('生成失败，未返回形象照');
          }
        } catch (error: any) {
          failTask(taskId, error?.message || '生成失败');
          message.error(error?.message || '生成失败');
        }
        return null;
      };

      if (shouldPreview()) {
        return await triggerPreview(
          {
            endpoint: `/api/creator/character/${characterId}/portrait`,
            // 预览 body 复用 build（与 generateCharacterPortraitApi 真实提交一致，仅 preview=true）
            body: buildGenerateCharacterPortraitRequestBody({
              avatarUrl: referenceAvatarUrl,
              portraitPrompt,
              model: effectiveModel,
              count: 1,
              globalPrompt: filteredGlobalPrompt,
              styleHint: undefined,
              // 画风素材子分类系统提示词（形象照多视图段）：预览必须与真实提交完全一致
              styleSystemPrompt: undefined,
              aspectRatio: '16:9',
              // 交付分辨率档位（与真实提交同口径）
              resolution: get().imageResolutionTier,
              preview: true,
              async: true,
              episodeNumber: currentEpisodeNumber,
              overwriteAssetId,
              // 预览与真实提交同口径：设定图版式（2026-11-27）
              sheetLayout: characterSheetLayoutRequest(),
            }),
          },
          doGenerate
        );
      }

      return await doGenerate();
    },

    // 设置角色 TTS 音色
    setCharacterTTSSpeaker: (characterId: string, speakerId: string) => {
      set((state) => ({
        characters: state.characters.map((c) =>
          c.id === characterId ? { ...c, ttsSpeakerId: speakerId } : c
        ),
      }));
      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      persistWorkflowState(projectId, episodeNumber);
    },

    // 添加形象照（本地上传或生成后添加）
    addPortraitImages: (characterId: string, images: { imageUrl: string; assetId?: string; prompt?: string; name?: string; episodeNumber?: number; sheetAssetId?: string }[]) => {
      set((state) => ({
        characters: state.characters.map((c) => {
          if (c.id !== characterId) return c;
          const existingImages = c.fullBodyImages || [];
          const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;

          // [PortraitUpload-fix-20261027-2] 槽位/上限口径与 UI(CharacterPortraitGrid
          // 的 canAddPortrait)统一为【当前分集】口径,修复两处静默丢图:
          // ① 旧空槽填充把其他分集的无图占位当空槽,新图覆盖他集槽位元数据;
          // ② 旧全量 slice(0,9) 把跨分集累计满 9 后追加的新图直接裁掉,
          //    caller 仍提示"已添加"——表现为"确认添加成功但列表无新增"
          const isCurrentEpisodePortrait = (img: { isPortrait?: boolean; episodeNumber?: number }) =>
            isPortraitOfEpisode(img, currentEpisodeNumber);
          const currentEpisodeCount = existingImages.filter(isCurrentEpisodePortrait).length;

          // 本集可填充空槽:无图且属于本集(或未标记分集的旧数据占位);
          // 他集的无图占位(他集"未生成"槽)不可侵占,防止覆盖他集槽位元数据
          // 关键修复(2026-11-19):fullBodyImages 是**跨集共享数组**,旧写法只扫前 9 个下标,
          // 本集槽位排在数组后面时扫不到 ⇒ 新增的形象照被追加到末尾而不是填进本集空槽,
          // 界面上表现为「上传了但本集还是空的」。改为遍历全表 + 按分集过滤。
          const emptySlots: number[] = [];
          for (let idx = 0; idx < existingImages.length; idx++) {
            const slot = existingImages[idx];
            // 槽位可能是稀疏数组的空位(undefined) ⇒ 必须用可选链,否则 slot.episodeNumber 抛 TypeError
            if (
              !slot?.imageUrl &&
              slot?.isPortrait !== false &&
              (slot?.episodeNumber === undefined || slot?.episodeNumber === currentEpisodeNumber)
            ) {
              emptySlots.push(idx);
            }
          }

          console.log('[PortraitUpload] addPortraitImages 决策:', {
            incoming: images.length,
            totalFullBodyImages: existingImages.length,
            currentEpisodeNumber,
            currentEpisodeCount,
            emptySlots: [...emptySlots],
          });

          // 本集配额 = 上限 - 本集现有数。caller(handleFileSelect)已按同口径前置
          // 限制可选文件数,这里防御性截断并显性告警,不再静默丢图
          const quota = Math.max(0, MAX_PORTRAITS_PER_CHARACTER - currentEpisodeCount);
          const validIncoming = images.filter((img) => !!img.imageUrl);
          if (validIncoming.length > quota) {
            console.warn('[PortraitUpload] 本集配额不足,截断新增:', {
              quota,
              incoming: validIncoming.length,
              dropped: validIncoming.slice(quota).map((i) => i.name || i.imageUrl?.slice(0, 40)),
            });
          }
          const adopted = validIncoming.slice(0, quota);

          // 关键修复(保留):先按空槽填充顺序确定每个新图的实际索引,
          // 用序号自动生成"形象照 1/2/3..."的兜底名,
          // 避免多张同名(如全部为"形象照")无法区分;已有 name 优先保留 caller 传入的
          // 关键修复(2026-11-19):兜底名按**本集**序号生成,不用原始数组下标 ——
          // fullBodyImages 是跨集共享数组,原始下标会算出"形象照 25"这种跨集跳号的怪名字。
          // 序号取该图**在本集槽位序列中的位次**(填进已有空槽时=该空槽的位次),
          // 不是"本集已有数+1"(那会把已占的空槽也算进去 ⇒ 填第 2 格却叫"形象照 4")。
          const episodeOrdinalOf = (targetIdx: number | undefined, n: number): number => {
            if (targetIdx === undefined) {
              // 无空槽可填 ⇒ 追加到本集末尾：
              // 已填满的空槽不改变本集槽位数，故只减去「已消耗的空槽数」
              return currentEpisodeCount + (n - emptySlots.length) + 1;
            }
            // 该下标在本集槽位序列中的位次(1-based)
            let rank = 0;
            for (let i = 0; i <= targetIdx; i++) {
              const s = existingImages[i];
              if (!s || s.isPortrait === false) continue;
              if (s.episodeNumber === undefined || s.episodeNumber === currentEpisodeNumber) rank++;
            }
            return rank;
          };
          const newImages: CharacterImage[] = adopted.map((img, n) => {
            const episodeOrdinal = episodeOrdinalOf(emptySlots[n], n);
            return {
              assetId: img.assetId || '',
              imageUrl: img.imageUrl,
              isGenerating: false,
              prompt: img.prompt,
              name: img.name && img.name.trim() ? img.name : `形象照 ${episodeOrdinal}`,
              isPortrait: true, // 标记为形象照
              // 形象照标记所属分集；若 caller 已指定则优先使用
              episodeNumber: img.episodeNumber ?? currentEpisodeNumber,
              // 设定图标记（AI 生成的新版式形象照才带；上传/素材库不带）
              ...(img.sheetAssetId ? { sheetAssetId: img.sheetAssetId } : {}),
            };
          });

          // 填充:预计算的本集空槽原位替换,无空槽(或槽位越界)追加到末尾
          const combinedImages = [...existingImages];
          newImages.forEach((newImg, n) => {
            const targetIdx = emptySlots[n];
            if (targetIdx !== undefined && targetIdx < combinedImages.length) {
              combinedImages[targetIdx] = newImg;
            } else {
              combinedImages.push(newImg);
            }
          });

          console.log('[PortraitUpload] addPortraitImages 写入:', {
            adopted: newImages.map((i) => i.name),
            targetSlots: newImages.map((_, n) => (emptySlots[n] !== undefined ? emptySlots[n] : 'append')),
            combinedTotal: combinedImages.length,
            combinedCurrentEpisode: combinedImages.filter(isCurrentEpisodePortrait).length,
          });

          return {
            ...c,
            fullBodyImages: combinedImages,
          };
        }),
      }));
      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        persistWorkflowState(projectId, episodeNumber);
      }
    },

    // 删除形象照
    removePortraitImage: (characterId: string, index: number) => {
      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;

      set((state) => ({
        characters: state.characters.map((c) => {
          if (c.id !== characterId) return c;
          const newImages = [...(c.fullBodyImages || [])];
          const removedImage = newImages[index];
          newImages.splice(index, 1);

          // 软删除后端 image_asset 对应记录（异步，失败不阻塞前端状态）
          // 关键修复：image_asset 按创建时的 episode_number 存储，删除时必须使用相同分集号
          if (removedImage?.assetId && projectId && projectId !== 'default') {
            const assetEpisodeNumber = removedImage.episodeNumber ?? episodeNumber;
            projectSyncApi.deleteProjectAsset(projectId, 'image_asset', removedImage.assetId, assetEpisodeNumber)
              .then(() => {
                console.log(`[removePortraitImage] 软删除 image_asset 成功: ${removedImage.assetId}`);
              })
              .catch((e) => {
                console.error(`[removePortraitImage] 软删除 image_asset 失败: ${removedImage.assetId}`, e);
              });
          }

          return {
            ...c,
            fullBodyImages: newImages,
          };
        }),
      }));

      if (projectId && projectId !== 'default') {
        persistWorkflowState(projectId, episodeNumber);
      }
    },

    /**
     * 从生成历史恢复图片为当前使用（头像/多视图/形象照三类）。
     * - avatar：替换头像数组并同步 episode 提示词；clearDerived 时同步清空多视图与形象照；
     * - views：原位替换 multiViewImages[0]（显式清除设定图标记，以历史条目自身标记为准）；
     * - portrait：优先原位恢复到来源槽位（historySlotIndex），槽位不可用（越界/被多视图占用）
     *   时走 addPortraitImages 追加（配额/空槽逻辑由其内部处理）。
     */
    restoreCharacterHistoryImage: (
      characterId: string,
      kind: 'avatar' | 'views' | 'portrait',
      img: CharacterImage,
      opts?: { clearDerived?: boolean },
    ) => {
      const state = get();
      if (kind === 'avatar') {
        const avatarImage: CharacterImage = {
          assetId: img.assetId || '',
          imageUrl: img.imageUrl || '',
          name: '头像',
          isPortrait: true,
        };
        // 头像变更同步所有 episode 提示词中的头像引用（与 generateAvatar 同口径）
        const updatedEpisodes = avatarImage.imageUrl
          ? syncEpisodePromptImages(state.episodes, 'role', characterId, avatarImage.imageUrl)
          : state.episodes;
        set((s) => ({
          episodes: updatedEpisodes,
          characters: s.characters.map((c) => {
            if (c.id !== characterId) return c;
            return {
              ...c,
              avatarImages: [avatarImage],
              currentAvatarIndex: 0,
              avatarSource: 'generated' as const,
              // 换头像后派生资产与新头像不匹配：同「更换头像」确认流程的清空口径
              ...(opts?.clearDerived
                ? {
                    multiViewImages: [],
                    fullBodyImages: (c.fullBodyImages || []).map((i) => ({
                      ...i,
                      imageUrl: '',
                      assetId: '',
                      isGenerating: false,
                    })),
                  }
                : {}),
            };
          }),
        }));
      } else if (kind === 'views') {
        // 原位替换多视图：sheetAssetId 以历史条目自身为准（undefined 显式覆盖旧值）
        get().updateCharacterFullBody(
          characterId,
          0,
          {
            assetId: img.assetId || '',
            imageUrl: img.imageUrl || '',
            isGenerating: false,
            name: '人物多视图',
            isPortrait: false,
            sheetAssetId: img.sheetAssetId,
          },
          true,
        );
      } else {
        const slotIndex = img.historySlotIndex;
        const character = state.characters.find((c) => c.id === characterId);
        const images = character?.fullBodyImages || [];
        const slotUsable =
          typeof slotIndex === 'number' &&
          slotIndex >= 0 &&
          slotIndex < images.length &&
          !!images[slotIndex] &&
          images[slotIndex].isPortrait !== false;
        if (slotUsable) {
          // 原位恢复到来源槽位（保留槽位名称/提示词/分集元数据）
          get().updateCharacterFullBody(
            characterId,
            slotIndex!,
            {
              assetId: img.assetId || '',
              imageUrl: img.imageUrl || '',
              isGenerating: false,
              prompt: img.prompt,
              name: img.name,
              episodeNumber: img.episodeNumber,
              sheetAssetId: img.sheetAssetId,
            },
            false,
          );
        } else {
          // 槽位不可用 → 追加为新形象照（配额/空槽/命名由 addPortraitImages 统一处理）
          get().addPortraitImages(characterId, [{
            imageUrl: img.imageUrl || '',
            assetId: img.assetId,
            prompt: img.prompt,
            name: img.name,
            episodeNumber: img.episodeNumber,
            sheetAssetId: img.sheetAssetId,
          }]);
        }
      }

      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        persistWorkflowState(projectId, episodeNumber);
      }
    },

  };
}
