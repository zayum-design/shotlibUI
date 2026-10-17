/**
 * ComfyUI 图片模型适配器(Qwen-Image-2.1 文生图 / 图生图编辑)
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-image.adapter.ts)。
 * 与云厂商"同步返回 URL"不同,ComfyUI 一切皆为工作流任务:
 * process() 内部完成 提交 → 轮询 history → 收集 /view 地址 的全流程,
 * 对上层仍表现为同步图片生成(单张 1~2 分钟,轮询上限 15 分钟)。
 * 返回的 /view 地址由上层 image-processing 资产代理转存 OSS。
 */
import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { AdapterConfig } from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { ComfyUIErrorParser } from './comfyui-error.parser';
import {
  injectWorkflow,
  randomSeed,
  WorkflowInjectParams,
} from './comfyui-workflow';
import {
  collectOutputUrls,
  Fetcher,
  getPromptHistory,
  isPromptInQueue,
  joinComfyUrl,
  submitPrompt,
  uploadImage,
} from './comfyui-api';
import {
  getComfyBaseUrl,
  numberParam,
  resolveSize,
  resolveVariantWorkflow,
} from './comfyui-shared';

/** 轮询:间隔 3s,上限 15 分钟(图片任务量级) */
const POLL_INTERVAL_MS = 3000;
const POLL_MAX_ATTEMPTS = 300;
/** 轮询期间容忍的连续网络错误次数(超过才放弃;服务器任务仍在执行,放弃后结果留 history) */
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
/**
 * 图片长边上限:自建 4090 GGUF Q8 跑 2048×2048 一张要 5~8 分钟;
 * Qwen-Image 推荐 1024~1344,画质足够(头像/场景图/视频首帧的展示与下游消耗都 ≤960p),
 * 1344² 像素量约为 2048² 的 43%,耗时约快 2.3 倍
 */
const IMAGE_MAX_SIDE = 1344;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

@Injectable()
export class ComfyUIImageAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'comfyui-image',
    modelName: 'ComfyUI 图片(Qwen-Image-2.1)',
    modelType: 'image',
    capabilities: [ModelCapability.IMAGE_GENERATION, ModelCapability.IMAGE_EDIT],
    isAsync: false,
    enabled: true,
  };

  protected createErrorParser(): ComfyUIErrorParser {
    return new ComfyUIErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'image',
        ) || [];
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl =
        firstVariant?.apiDocUrl || modelConfig.apiDocUrl || this.config.apiDocUrl;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!process.env.COMFYUI_BASE_URL?.trim()) return HealthStatus.UNHEALTHY;
    try {
      const resp = await this.fetcher()(
        joinComfyUrl(getComfyBaseUrl(), '/system_stats'),
        {
          method: 'GET',
          timeout: 5000,
        },
      );
      return resp.ok ? HealthStatus.HEALTHY : HealthStatus.UNHEALTHY;
    } catch {
      return HealthStatus.UNHEALTHY;
    }
  }

  /** 请求转换(仅供日志/调试;实际调用走 process()) */
  transformRequest(request: UnifiedModelRequest): unknown {
    const { width, height } = resolveSize(request, IMAGE_MAX_SIDE);
    return {
      workflow: resolveVariantWorkflow(this.config.variants, request.modelId)
        .variant.workflow,
      prompt: request.input.text,
      width,
      height,
    };
  }

  transformResponse(): UnifiedModelResponse {
    throw new ModelException(
      'ComfyUI 图片适配器请使用 process() 调用',
      'USE_PROCESS',
      400,
      false,
    );
  }

  /** 统一图片生成入口(对齐 modelSDK.process) */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();
    const { template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
    );
    const prompt = (request.input.text || '').trim();
    if (!prompt) {
      throw new ModelException('缺少提示词', 'NO_PROMPT', 400, false);
    }
    const { width, height } = resolveSize(request, IMAGE_MAX_SIDE);

    const params: WorkflowInjectParams = {
      prompt,
      width,
      height,
      seed: numberParam(request, 'seed', randomSeed()),
      steps: numberParam(request, 'steps', 30),
      denoise: numberParam(request, 'denoise', 0.85),
    };

    // 图生图:上传参考图并替换 LoadImage 占位符
    const refImage = request.input.imageUrls?.[0] || request.input.imageUrl;
    if (template['load_image']) {
      if (!refImage) {
        throw new ModelException(
          '图生图模式需要提供参考图(referenceImage)',
          'NO_REFERENCE_IMAGE',
          400,
          false,
        );
      }
      const blob = await fetchImageBlob(refImage);
      const name = await uploadImage(
        fetcher,
        baseUrl,
        blob,
        `shotlib_ref_${Date.now()}.png`,
      );
      params.images = { IMAGE_1: name };
    }

    const workflow = injectWorkflow(template, params);
    const { prompt_id } = await submitPrompt(fetcher, baseUrl, workflow);

    // 轮询 history 直到完成(提交即入队,记录可能延迟出现)
    // 单次轮询的偶发网络错误不应杀死整个生成任务,
    // 连续失败超过阈值才放弃;此时服务器侧仍会跑完,产物留在 history。
    let consecutiveErrors = 0;
    for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
      await sleep(POLL_INTERVAL_MS);
      let entry;
      try {
        entry = await getPromptHistory(fetcher, baseUrl, prompt_id);
        consecutiveErrors = 0;
      } catch (pollError) {
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw pollError;
        continue;
      }
      if (!entry) {
        // history 无记录:仍在队列(刚提交) / 已被取消删除。
        // 队列中也找不到时判为已取消,避免空转到超时。
        const inQueue = await isPromptInQueue(fetcher, baseUrl, prompt_id);
        if (!inQueue) {
          throw new ModelException(
            '任务已在 ComfyUI 侧被取消或删除',
            'COMFYUI_TASK_CANCELLED',
            400,
            false,
          );
        }
        continue;
      }
      if (entry.status?.completed) {
        const urls = collectOutputUrls(baseUrl, entry);
        if (urls.length === 0) {
          throw new ModelException(
            'ComfyUI 任务完成但未产出图片(检查工作流 Save 节点)',
            'NO_OUTPUT',
            500,
            true,
          );
        }
        return this.buildSuccessResponse(
          { urls, status: TaskStatus.COMPLETED },
          { modelId: request.modelId, processingTime: Date.now() - startedAt },
        );
      }
      if (entry.status?.status_str === 'error') {
        const err = new ModelException(
          `ComfyUI 执行失败: ${JSON.stringify(entry.status.messages ?? entry.status).slice(0, 500)}`,
          'COMFYUI_EXEC_ERROR',
          500,
          true,
        );
        return this.buildErrorResponse(err, {
          modelId: request.modelId,
          processingTime: Date.now() - startedAt,
        });
      }
    }

    throw new ModelException(
      `ComfyUI 图片任务超时(${(POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS) / 60000} 分钟): ${prompt_id}`,
      'COMFYUI_TIMEOUT',
      504,
      true,
    );
  }

  /** fetchWithTimeout 的 fetcher 形态(注入 comfyui-api) */
  private fetcher(): Fetcher {
    return (url, options) =>
      this.fetchWithTimeout(url, { ...options }) as Promise<Response>;
  }
}

/** 远程 URL → Blob(参考图上传前的取料步骤;后端直连 OSS 公网地址) */
async function fetchImageBlob(url: string): Promise<Blob> {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return new Blob([await resp.arrayBuffer()]);
  } catch (e) {
    throw new Error(`获取参考图失败: ${(e as Error).message}`);
  }
}
