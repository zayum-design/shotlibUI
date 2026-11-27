/**
 * workflowStore.model.ts — 模型管理 Slice
 *
 * 包含：loadModels
 */
import type { ModelConfig } from '@/shared/types/index';
import { TEXT_MODELS, IMAGE_MODELS, VIDEO_MODELS } from '@/shared/types/index';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { registerModelTimeouts } from '@/shared/utils/modelTimeout';
import * as workflowApi from '../api/workflowApi';
import type { WorkflowState } from './workflowStore';

type SetFn = (partial: Partial<WorkflowState> | ((state: WorkflowState) => Partial<WorkflowState>)) => void;
type GetFn = () => WorkflowState;

export interface ModelSliceActions {
  loadModels: () => Promise<void>;
}

export function createModelSlice(set: SetFn, get: GetFn): ModelSliceActions {
  /** 本会话是否已对模型列表加载失败做过一次重试（防无限重试） */
  let loadModelsRetried = false;
  return {
    loadModels: async () => {
      try {
        const response = await workflowApi.getModelsApi();
        console.log('[loadModels] API 响应:', response);
        if (response.success) {
          const models = response.data.models;
          console.log('[loadModels] 后端返回模型总数:', models.length, '模型列表:', models.map((m: workflowApi.ModelInfo) => `${m.id}(${m.name}, type=${m.type}, enabled=${m.enabled})`).join(', '));

          // 登记模型级请求超时预算（慢速模型如本机 oMLX 推理不会被前端默认超时掐断）
          registerModelTimeouts(
            models.map((m: workflowApi.ModelInfo) => ({
              id: m.id,
              requestTimeoutMs: m.requestTimeoutMs,
            })),
          );
          // 过滤启用的模型（enabled !== false）
          const enabledModels = models.filter((m: workflowApi.ModelInfo) => m.enabled !== false);
          const textModels = enabledModels.filter((m: workflowApi.ModelInfo) => m.type === 'text');
          const imageModels = enabledModels.filter((m: workflowApi.ModelInfo) => m.type === 'image');
          const videoModels = enabledModels.filter((m: workflowApi.ModelInfo) => m.type === 'video');
          const voiceModels = enabledModels.filter((m: workflowApi.ModelInfo) => m.type === 'voice');

          console.log('[loadModels] 过滤后 - text:', textModels.length, 'image:', imageModels.length, 'video:', videoModels.length, 'voice:', voiceModels.length);

          // 转换为 ModelConfig 格式
          const toModelConfig = (modelInfos: workflowApi.ModelInfo[]): ModelConfig[] =>
            modelInfos.map(m => ({
              id: m.id,
              name: m.name,
              type: m.type === 'text' ? 'script' : m.type,
              description: m.description || '',
              duration: m.duration,
              supports: m.supports,
              priceType: m.priceType,
              price: m.price,
              creditPrice: m.creditPrice,
              creditPrice1080p: m.creditPrice1080p,
              resolutionPrices: m.resolutionPrices,
              provider: m.provider,
              rpm: m.rpm,
              concurrentLimit: m.concurrentLimit,
              ipm: m.ipm,
              recommended: m.recommended,
              reasoning: m.reasoning,
              requestTimeoutMs: m.requestTimeoutMs,
              outputTokenBudget: m.outputTokenBudget,
            }));

          // 如果某个类型没有启用的模型，使用占位符模型
          const finalTextModels = textModels.length > 0 ? toModelConfig(textModels) : [TEXT_MODELS[0]];
          const finalImageModels = imageModels.length > 0 ? toModelConfig(imageModels) : [IMAGE_MODELS[0]];
          const finalVideoModels = videoModels.length > 0 ? toModelConfig(videoModels) : [VIDEO_MODELS[0]];
          const finalVoiceModels = voiceModels.length > 0 ? toModelConfig(voiceModels) : [];

          console.log('[loadModels] 最终设置 - imageModels:', finalImageModels.map(m => `${m.id}(${m.name})`).join(', '));

          // 获取当前选定的模型ID
          const currentState = get();
          // 兜底模型：推荐模型优先，否则列表第一个
          const getDefaultModelId = (modelList: ModelConfig[]) =>
            modelList.find((m) => m.recommended)?.id ??
            (modelList.length > 0 ? modelList[0].id : '');

          // 确定新的选定模型ID：当前ID在新列表中存在则保留（之前选中的优先），否则回退到推荐模型/第一个
          const newTextModel = finalTextModels.some(m => m.id === currentState.textModel)
            ? currentState.textModel
            : getDefaultModelId(finalTextModels);
          const newImageModel = finalImageModels.some(m => m.id === currentState.imageModel)
            ? currentState.imageModel
            : getDefaultModelId(finalImageModels);
          const newVideoModel = finalVideoModels.some(m => m.id === currentState.videoModel)
            ? currentState.videoModel
            : getDefaultModelId(finalVideoModels);
          const newVoiceModel = finalVoiceModels.some(m => m.id === currentState.voiceModel)
            ? currentState.voiceModel
            : getDefaultModelId(finalVoiceModels);

          set({
            textModels: finalTextModels,
            imageModels: finalImageModels,
            videoModels: finalVideoModels,
            voiceModels: finalVoiceModels,
            textModel: newTextModel,
            imageModel: newImageModel,
            videoModel: newVideoModel,
            voiceModel: newVoiceModel,
            // 场景图比例（后端 env 控制，null 表示回退到项目比例）
            sceneImageAspectRatio: response.data.sceneImageAspectRatio ?? null,
          });

          // 注册模型显示名到任务队列共享 store——任务历史标签据此显示可区分变体的短名
          // （如「参考生视频 优化版」），未注册的 id 回退原始 id，行为与旧版一致
          useTaskQueueStore.getState().registerModelNames([
            ...finalTextModels,
            ...finalImageModels,
            ...finalVideoModels,
            ...finalVoiceModels,
          ]);
        }
      } catch (error) {
        console.error('Failed to load models:', error);
        // 保持默认模型列表。
        // 后端重启窗口（vite 代理空 502）等瞬态失败：3s 后重试一次——
        // 否则模型列表回退占位符，ComfyUI 等模型会"无缘无故消失"直到下次手动加载
        if (!loadModelsRetried) {
          loadModelsRetried = true;
          setTimeout(() => { void get().loadModels(); }, 3000);
        }
      }
    },
  };
}
