/**
 * ComfyUI 图片模型适配器(Qwen-Image-2.1 文生图 / 图生图编辑)
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-image.adapter.ts)。
 * 与云厂商"同步返回 URL"不同,ComfyUI 一切皆为工作流任务:
 * process() 内部完成 提交 → 轮询 history → 收集 /view 地址 的全流程,
 * 对上层仍表现为同步图片生成(单张 1~2 分钟,轮询上限默认 60 分钟)。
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
  validateWorkflowModelFiles,
} from './comfyui-api';
import {
  getComfyBaseUrl,
  numberParam,
  resolveSize,
  resolveVariantWorkflow,
  scaleCanvasToMegapixels,
} from './comfyui-shared';

/** 轮询:间隔默认 10s(可用环境变量 COMFYUI_IMAGE_POLL_INTERVAL_MS 调整)。
 * 单张图生成 1~2 分钟,3s 一询对托管网关过于频繁(无效请求多、易被限流);
 * 10s 节奏完成检测仅多等几秒,可忽略。上限默认 60 分钟——自建 GPU 有排队/大图场景,
 * 15 分钟实测不够(任务实际完成了但轮询先放弃,产物留在服务器 history);
 * 可用环境变量 COMFYUI_IMAGE_POLL_TIMEOUT_MIN 按机器算力调整 */
const POLL_INTERVAL_MS = (() => {
  const ms = parseInt(process.env.COMFYUI_IMAGE_POLL_INTERVAL_MS || '', 10);
  return Number.isFinite(ms) && ms >= 1000 ? ms : 10000;
})();
const POLL_MAX_ATTEMPTS = (() => {
  const min = parseInt(process.env.COMFYUI_IMAGE_POLL_TIMEOUT_MIN || '', 10);
  return Number.isFinite(min) && min > 0
    ? Math.ceil((min * 60 * 1000) / POLL_INTERVAL_MS)
    : 1200; // 默认 60 分钟
})();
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
    const { variant } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
    );
    const { width, height } = this.resolveCanvas(variant, request);
    return {
      workflow: variant.workflow,
      prompt: request.input.text,
      width,
      height,
    };
  }

  /**
   * 变体画布解析(单一事实源)
   *
   * transformRequest() 与 process() 共用:预览/调试看到的尺寸必须与真正提交的
   * 尺寸一致(视频链路踩过「显示 480p、实际出 720p」的坑——显示与提交两套口径)。
   *
   * 两条规则:
   * 1) 长边上限(max_side / 默认 1344):给 Qwen-Image 这类小画布模型提速用;
   * 2) 目标面积(target_megapixels):给 MiniMax-H3-Image 这类**按面积调优**的模型用
   *    (官方 ~4MP 起,低于 4MP 效果差),按业务画幅等比放大到该面积。
   *    声明了目标面积的变体不吃长边上限——两者语义不同,后者由面积单独决定。
   */
  private resolveCanvas(
    variant: Record<string, any> | undefined,
    request: UnifiedModelRequest,
  ): { width: number; height: number } {
    const variantMaxSide = Number(variant?.max_side);
    const maxSide =
      Number.isFinite(variantMaxSide) && variantMaxSide >= 256
        ? Math.floor(variantMaxSide)
        : IMAGE_MAX_SIDE;
    const targetMegapixels = Number(variant?.target_megapixels);
    const hasTargetArea =
      Number.isFinite(targetMegapixels) && targetMegapixels > 0;
    const baseSize = hasTargetArea
      ? resolveSize(request)
      : resolveSize(request, maxSide);
    return hasTargetArea
      ? scaleCanvasToMegapixels(baseSize, targetMegapixels)
      : baseSize;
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
    const { variant, template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
    );
    const prompt = (request.input.text || '').trim();
    if (!prompt) {
      throw new ModelException('缺少提示词', 'NO_PROMPT', 400, false);
    }
    // 画布解析(与 transformRequest 同一事实源,见 resolveCanvas 注释)
    const { width, height } = this.resolveCanvas(variant, request);
    const targetMegapixels = Number(
      (variant as Record<string, unknown>).target_megapixels,
    );
    // 提交诊断:画布尺寸是这类模型最容易「选了 A 出 B」的地方(画幅→面积→对齐),
    // 打出来便于对账(视频链路有同口径的 [提交诊断])
    this.logger.log(
      `[图片提交诊断] variant=${request.modelId} operation=${request.operation} ` +
        `尺寸=${width}x${height} 面积=${((width * height) / 1024 / 1024).toFixed(2)}MP ` +
        `目标MP=${Number.isFinite(targetMegapixels) && targetMegapixels > 0 ? targetMegapixels : '(未声明)'} ` +
        `参考图=${(request.input.imageUrls || []).length} promptLen=${prompt.length}`,
    );

    // 采样步数:变体显式声明优先(与视频 adapter 同模式:M4Max 优化版声明 20 步
    // 保证提速承诺,业务侧传入的 steps 不覆盖);未声明回落请求参数,再回落默认 30
    const declaredSteps = Number((variant as Record<string, unknown>).steps);
    const effectiveSteps =
      Number.isFinite(declaredSteps) && declaredSteps > 0
        ? declaredSteps
        : numberParam(request, 'steps', 30);

    const params: WorkflowInjectParams = {
      prompt,
      width,
      height,
      seed: numberParam(request, 'seed', randomSeed()),
      steps: effectiveSteps,
      // 按 operation 区分默认去噪(参考图生图 vs 真编辑):
      // - generate+参考图(多视图/形象照/年龄变体头像):Qwen-Image-Edit 工作流,
      //   参考图必须只通过 image token 做条件——denoise=1.0 让 latent 从纯噪声起步;
      //   若用编辑强度(0.85),VAEEncode 底图会保留参考图构图,实测头像参考直接
      //   输出头像、三视图永远出不来(业务语义是 Seedream 式 reference_images 参考
      //   生图,不是"修改这张图")
      // - edit(画布/图片编辑):0.85 保持底图结构做真实编辑
      // 业务侧仍可用 parameters.denoise 显式覆盖
      denoise: numberParam(
        request,
        'denoise',
        request.operation === 'edit' ? 0.85 : 1.0,
      ),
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

    // 参考图生图(denoise>=1.0):latent 尺寸必须按目标画幅走 EmptyLatentImage——
    // 否则 latent 来自 VAEEncode(参考图),输出尺寸恒等于参考图尺寸(头像 1:1),
    // 三视图/形象照要求的 16:9 宽高注不进去,实测输出 1:1;
    // 真编辑(denoise<1.0):保持 VAEEncode,输出尺寸=底图尺寸(编辑语义)
    if ((params.denoise ?? 1) >= 1.0) {
      const emptyLatentId = Object.entries(workflow).find(
        ([, node]) => node.class_type === 'EmptyLatentImage',
      )?.[0];
      const sampler = Object.values(workflow).find(
        (node) => node.class_type === 'KSampler',
      );
      if (emptyLatentId && sampler) {
        (sampler.inputs as Record<string, unknown>).latent_image = [
          emptyLatentId,
          0,
        ];
      }
    }

    // 提交前预检:服务器缺少工作流引用的模型文件时,ComfyUI /prompt 直接 400 拒绝,
    // 任务不进队列(ComfyUI web 页面看不到任何任务)。提前给出清晰中文错误,
    // 避免静默走兜底模型产出错误画幅的图片(2026-10-22 排障:64918 实例缺 qwen-image 2.1 文件)
    const missingFiles = await validateWorkflowModelFiles(
      fetcher,
      baseUrl,
      workflow,
    );
    if (missingFiles.length > 0) {
      const host = baseUrl.split('?')[0];
      throw new ModelException(
        `ComfyUI 服务器(${host})缺少模型文件: ${missingFiles.join('、')}。` +
          '任务未提交；请在服务器安装该文件，或将 COMFYUI_BASE_URL 指向已安装的实例',
        'COMFYUI_MISSING_MODEL_FILE',
        400,
        false,
      );
    }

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
        // retryable=false:与视频 adapter 同理(2026-10-20 build 版排障)——
        // error 是任务终态,轮询层 retryable=true 会被 PollingManager 当
        // 「查询瞬态失败」无限续轮询,占并发槽+防重 429 死锁
        const err = new ModelException(
          `ComfyUI 执行失败: ${JSON.stringify(entry.status.messages ?? entry.status).slice(0, 500)}`,
          'COMFYUI_EXEC_ERROR',
          500,
          false,
        );
        return this.buildErrorResponse(err, {
          modelId: request.modelId,
          processingTime: Date.now() - startedAt,
        });
      }
    }

    // 超时前最后一查:轮询期间服务器可能刚好跑完(尤其自建 GPU 排队场景,
    // 任务实际完成但最后一次轮询没赶上),能取到产物就按成功返回,不再误报超时
    try {
      const finalEntry = await getPromptHistory(fetcher, baseUrl, prompt_id);
      if (finalEntry?.status?.completed) {
        const urls = collectOutputUrls(baseUrl, finalEntry);
        if (urls.length > 0) {
          return this.buildSuccessResponse(
            { urls, status: TaskStatus.COMPLETED },
            { modelId: request.modelId, processingTime: Date.now() - startedAt },
          );
        }
      }
    } catch {
      // 最后一查网络失败不阻塞,按原超时路径报错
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
