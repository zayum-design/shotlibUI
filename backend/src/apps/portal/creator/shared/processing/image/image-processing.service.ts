import { Injectable, Logger } from '@nestjs/common';
import {
  ImageProcessingRequest,
  ImageProcessingResponse,
} from '@/shared/processing/dto/image-processing.dto';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { AiAssetProxyService } from '@/shared/upload/ai-asset-proxy.service';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { VariantRateLimiter } from '@/shared/ai/application/variant-rate-limiter.service';
import { RateLimitExceededException } from '@/shared/ai/application/rate-limit-exceeded.exception';
import {
  FILL_DEADLINE_MS_SYNC,
  FILL_DEADLINE_MS_ASYNC,
  FILL_DEADLINE_MS_4K,
  resolveTargetCount,
} from './image-processing.constants';
import { normalizeImageResolutionTier } from './image-resolution';

@Injectable()
export class ImageProcessingService {
  private readonly logger = new Logger(ImageProcessingService.name);

  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelSDK: ModelSDKService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly aiAssetProxyService: AiAssetProxyService,
    private readonly rateLimiter: VariantRateLimiter,
  ) {}

  async process(
    request: ImageProcessingRequest,
  ): Promise<ImageProcessingResponse> {
    const startedAt = Date.now();
    const { modelId, type, data, parameters } = request;

    // 覆盖语义（重新生成一图替一图）：只生成 1 张，其余丢弃（避免白跑）
    const overwriteAssetId = request.overwriteAssetId;

    // 生成数量契约兑现（2026-11-22）：
    //   numImages 是 DTO 的公开字段，但绝大多数厂商适配器一次只出 1 张
    //   （ComfyUI 直接忽略数量；即梦适配器明确「不传数量参数」）⇒ 传 4 只回 1 张。
    //   服务层补齐：厂商少出就继续请求，直到拿满或厂商不再出图。
    //
    // ⚠️ 目标张数必须与控制器扣费**同源**（resolveTargetCount，2026-11-23 复审修复）：
    //   覆盖语义（overwriteAssetId）= 一图替一图 ⇒ 只产 1 张；
    //   若控制器按请求张数（4）扣费、服务层只出 1 张 ⇒ 4 倍超扣。
    const targetCount = resolveTargetCount(request);

    // 补齐预算（2026-11-23 复审修复）：
    //   **同步路径的预算必须低于前端同步超时**（前端 API_TIMEOUT = 180s = 3 分钟，
    //   图片变体都没声明 requestTimeoutMs ⇒ 前端就是 3 分钟）。
    //   预算高于前端超时 ⇒ 用户侧「前端报超时、后端已扣费建行」，正是要避免的现象。
    //   队列路径（request.async）没有前端同步等待 ⇒ 可以放宽；
    //   4K 档单张慢一个量级（还要多跑一遍超分）⇒ 另给一档更宽的预算。
    const isAsync = request.async === true;
    const fillDeadlineMs = isAsync
      ? normalizeImageResolutionTier(data.resolution) === '4k'
        ? FILL_DEADLINE_MS_4K
        : FILL_DEADLINE_MS_ASYNC
      : FILL_DEADLINE_MS_SYNC;

    const allUrls: string[] = [];
    let response: UnifiedModelResponse | null = null;

    for (let i = 0; i < targetCount; i++) {
      // 整体 deadline：**在发起下一次补齐之前**判断（不是一次生成之后）。
      //   放在之后 ⇒ 最坏耗时 = 预算 + 一整次生成（ComfyUI 单张 1~2 分钟），
      //   前端早已超时、后端仍在跑并已扣费建资产行。
      if (Date.now() - startedAt > fillDeadlineMs) {
        this.logger.warn(
          `[numImages] 模型=${modelId} 补齐超时（${fillDeadlineMs}ms），` +
            `停止补齐（已得 ${allUrls.length}/${targetCount} 张）`,
        );
        break;
      }
      const one = await this.generateOnce(request, {
        // 补齐调用（已有图）与首次调用语义不同：补齐不沿用 seed、失败宽容
        isFill: allUrls.length > 0,
      });
      if (!one) break; // 补齐失败（宽容模式）→ 保留已拿到的图
      response = one;
      const produced = one.data.urls || [];
      if (produced.length === 0) {
        if (allUrls.length === 0) {
          // 首次调用就没出图 = **整单失败**（不是部分成功）。
          // 返回空数组会被调用方当成功（HTTP 200 + images: []），
          // 表现为「生成成功但没图」且无任何错误提示 ⇒ 这里直接抛错。
          throw new Error('图片处理失败：模型未返回任何图片');
        }
        this.logger.warn(
          `[numImages] 模型=${modelId} 补齐请求未返回图片，` +
            `停止补齐（已得 ${allUrls.length}/${targetCount} 张）`,
        );
        break;
      }
      allUrls.push(...produced);
      if (allUrls.length >= targetCount) break;
    }

    if (!response) {
      throw new Error('图片处理失败');
    }
    if (allUrls.length > targetCount) {
      this.logger.warn(
        `[numImages] 模型=${modelId} 厂商返回 ${allUrls.length} 张，超出目标 ${targetCount} 张，` +
          `多余部分已丢弃`,
      );
      allUrls.length = targetCount;
    }
    if (targetCount > 1) {
      this.logger.log(
        `[numImages] 模型=${modelId} 目标 ${targetCount} 张，实际返回 ${allUrls.length} 张`,
      );
    }
    const projectId = (request as any).projectId;
    const projectType = (request as any).projectType;
    const memberId = (request as any).memberId;
    const assetType = (request as any).assetType;
    const episodeNumber = (request as any).episodeNumber;

    let proxiedUrls: string[] = [];
    let assetIds: string[] | undefined;

    const shouldCreateAssets = (request as any).createAssets !== false;

    if (assetType && memberId && projectId && shouldCreateAssets) {
      const commonOpts = {
        moduleName: 'image',
        userId: memberId,
        projectType,
        projectId,
        assetType,
        episodeNumber,
        metadata: {
          prompt: data.prompt,
          type,
          ...(data.parameters || {}),
        },
      };

      // 覆盖分支：重新生成时携带 overwriteAssetId，第 1 张图覆盖写回旧资产原地址，
      // 复用旧 assetId。
      //
      // ⚠️ 覆盖语义 = **一图替一图**（2026-11-21 复审 M16）：旧实现把其余图走
      //   proxyUrlsAsAsset（**新建 asset 行**）⇒ 返回的 assetIds 变成
      //   「第 0 个复用旧 id + 其余全新 id」的混合数组 ⇒ 前端批量写回角色行时
      //   旧槽位的 assetId 被丢弃 ⇒ **旧的资产行成为孤儿**（库里留着、没人引用）。
      //   ⇒ 多余的图**丢弃并告警**，不另建行。
      if (overwriteAssetId && allUrls.length > 0) {
        const [firstUrl, ...restUrls] = allUrls;
        const first = await this.aiAssetProxyService.proxyUrlOverwriteAsAsset(
          firstUrl,
          { ...commonOpts, overwriteAssetId },
        );
        if (restUrls.length > 0) {
          this.logger.warn(
            `[overwrite] 覆盖分支只处理第 1 张，其余 ${restUrls.length} 张已丢弃` +
              `（覆盖语义=一图替一图；另建行会产生没人引用的孤儿资产行）` +
              `assetKey=${overwriteAssetId}`,
          );
        }
        this.logger.log(
          `[overwrite] process 覆盖分支 assetKey=${overwriteAssetId} url=${first.url}`,
        );
        proxiedUrls = [first.url];
        assetIds = [first.assetId].filter(Boolean);
      } else {
        const assets = await this.aiAssetProxyService.proxyUrlsAsAsset(
          allUrls,
          commonOpts,
        );
        proxiedUrls = assets.map((a) => a.url);
        assetIds = assets.map((a) => a.assetId).filter(Boolean);
      }
    } else {
      proxiedUrls = await this.aiAssetProxyService.proxyUrls(
        allUrls,
        'image',
        memberId,
        projectType,
        projectId,
      );
    }

    return {
      images: proxiedUrls,
      assetIds,
      modelId: response.metadata.modelId,
      type,
      // 总耗时（含补齐的多次调用）：厂商侧 metadata 只反映最后一次调用，
      // 用它会低估真实耗时（排查慢请求时被误导）
      processingTime: Date.now() - startedAt,
      prompt: data.prompt,
      metadata: {
        ...parameters,
        // 目标张数 / 实际张数：部分成功（补齐失败/限流/厂商空返回）时
        // 响应结构与「出满」完全一样，调用方需要靠这两个字段才能发现缺图
        requestedCount: targetCount,
        actualCount: allUrls.length,
        rawResponse: response.metadata.rawResponse,
      },
    };
  }

  /**
   * 厂商请求参数的**单一出口**（预览与真实提交共用，2026-11-23 复审修复）
   *
   * 为什么必须是同一个构造函数：
   *   预览是给用户核对的「厂商 body」，真实提交是实际发出去的请求——
   *   两边一旦分叉就会出现「预览显示 n=4、真实提交 n=1（照抄即报错）」
   *   「预览显示 seed、真实提交根本没有 seed」这类不一致。
   *
   * 口径要点：
   *   - 数量恒为 1：**数量由服务层的补齐循环独占**，厂商对单次出图数量各有硬上限
   *     （阿里云 qwen-image-2.0 的 n 只支持 1~6；qwen-image-max/plus 的 n 固定为 1），
   *     下发 >1 会让原本正常的模型直接报错 ⇒ 数量语义只留在服务层；
   *   - **不含 data.parameters**（steps/cfgScale/seed 等）：DTO 的 data.parameters
   *     从不进模型请求（此前从未进过，只落资产元数据；合并进来会静默改变角色头像/
   *     三视图/形象照等**存量链路**的厂商参数行为——seed 由适配器随机变成调用方固定值），
   *     预览同样不能出现它；
   *   - 补齐调用不沿用调用方 seed（同 seed 出同一张图，补齐等于白补）。
   */
  private buildVendorParameters(
    request: ImageProcessingRequest,
    opts: { isFill: boolean },
  ): Record<string, any> {
    const { data, parameters } = request;
    return {
      ...parameters,
      // 比例用业务语义 aspectRatio（厂商层转 size）；width/height 仅为旧厂商兼容过渡
      aspectRatio: data.aspectRatio,
      // 交付分辨率档位（业务语义 1k/2k/4k）：厂商层按各自 model.json 的能力声明
      // 决定实际出图尺寸——支持 4K 的出 4K，不支持的自动降级到自身最高档。
      // 未传该字段的调用方行为逐字节不变（厂商层按 undefined 走默认档）。
      resolution: data.resolution,
      width: data.width,
      height: data.height,
      numImages: 1,
      negativePrompt: data.negativePrompt,
      promptType: data.promptType,
      sceneMultiView: data.sceneMultiView,
      ...(opts.isFill ? { seed: undefined } : {}),
    };
  }

  /**
   * 预览用的厂商参数（与真实提交**同口径**：同一个构造函数）
   *
   * 厂商 body 由各厂商适配器的 buildPreviewBody 构造（它内部复用 transformRequest，
   * 与真实提交同一份 body 构造逻辑），它读的字段就是这里返回的参数 ⇒
   * 预览与真实提交天然一致。
   */
  buildPreviewVendorParameters(
    request: ImageProcessingRequest,
  ): Record<string, any> {
    return this.buildVendorParameters(request, { isFill: false });
  }

  /**
   * 单次图片生成（限流检查 + 统一请求构造 + 调 SDK）
   *
   * @param opts.isFill 是否补齐调用：
   *   - 补齐（isFill=true）：不沿用调用方 seed（同 seed 出同一张图，补齐等于白补）；
   *     失败不抛错（返回 null），保留已拿到的图，避免"补第 2 张失败 ⇒ 整单白跑"
   *   - 首次（isFill=false）：沿用调用方 seed；失败直接抛错
   */
  private async generateOnce(
    request: ImageProcessingRequest,
    opts: { isFill: boolean },
  ): Promise<UnifiedModelResponse | null> {
    const { isFill } = opts;
    const { modelId, type, data } = request;

    // IPM 速率限制检查（图片模型专用）
    const rateResult = this.rateLimiter.tryAcquire(modelId);
    if (!rateResult.allowed) {
      if (isFill) {
        this.logger.warn(
          `[numImages] 模型=${modelId} 触发 IPM 限流，停止补齐` +
            `（retryAfter=${rateResult.retryAfterMs}ms）`,
        );
        return null;
      }
      throw new RateLimitExceededException(modelId, rateResult.retryAfterMs!);
    }

    // 档位决策日志（强日志优先）：「前端传了 4k、出图是 2K」是首要故障模式，
    // 决策链（请求档位 → 归一化结果）必须可观测；非法档位额外告警。
    const requestedTier = (data.resolution || '').toString().trim();
    const normalizedTier = normalizeImageResolutionTier(data.resolution);
    if (requestedTier && !normalizedTier) {
      this.logger.warn(
        `[resolution] 模型=${modelId} 收到无法识别的档位 "${requestedTier}"，按默认档处理`,
      );
    }
    this.logger.log(
      `[resolution] 模型=${modelId} 档位=${requestedTier || '(未指定)'} → ` +
        `归一=${normalizedTier || '(默认档)'}（实际尺寸由厂商层按能力声明决定）`,
    );

    const sdkRequest: UnifiedModelRequest = {
      modelId,
      taskType: 'image',
      operation: this.mapOperation(type),
      input: {
        text: data.prompt,
        // 参考图收集：**空数组不算「有参考图」**（[] 是 truthy，
        // 会把单张 referenceImage 顶掉 ⇒ 参考图根本没进模型请求）。
        // 口径：多张列表非空用多张，否则回退单张。
        imageUrls:
          data.referenceImages && data.referenceImages.length > 0
            ? data.referenceImages
            : data.referenceImage
              ? [data.referenceImage]
              : undefined,
      },
      parameters: {
        // 厂商参数：与预览**同一个构造函数**（buildVendorParameters）⇒ 两边口径不漂移
        ...this.buildVendorParameters(request, { isFill }),
      },
    };

    const response = await this.modelSDK.process(sdkRequest);

    if (!response.success) {
      if (isFill) {
        this.logger.warn(
          `[numImages] 模型=${modelId} 补齐请求失败：` +
            `${response.error?.message || '未知错误'}（保留已拿到的图）`,
        );
        return null;
      }
      throw new Error(response.error?.message || '图片处理失败');
    }

    return response;
  }

  buildPreview(
    modelId: string,
    params: Record<string, any>,
  ): {
    baseUrl: string;
    method: string;
    headers: Record<string, string>;
    body: any;
    apiDocUrl: string;
  } {
    const adapter = this.modelSDK['modelRouter']?.getAdapter?.(modelId);
    if (adapter?.buildPreviewBody) {
      const body = adapter.buildPreviewBody('generation', {
        ...params,
        modelId,
      });
      const baseUrl = adapter.getApiBaseUrl
        ? adapter.getApiBaseUrl(modelId)
        : this.modelMetadataService.getBaseUrl(modelId);
      const headers = adapter.buildPreviewHeaders
        ? adapter.buildPreviewHeaders()
        : this.buildDefaultHeaders(modelId);
      return {
        baseUrl,
        method: 'POST',
        headers,
        body,
        apiDocUrl: adapter.getApiDocUrl
          ? adapter.getApiDocUrl()
          : this.modelMetadataService.getApiDocUrl(modelId),
      };
    }

    // 所有 image adapter 均已实现 buildPreviewBody（复用 transformRequest），
    // 不再需要手写 fallback。新增 adapter 若未实现，此处显式报错以强制实现，
    // 避免重回"手写第二份 body"的漂移。
    throw new Error(
      `图片模型 ${modelId} 的 adapter 未实现 buildPreviewBody，无法生成预览`,
    );
  }

  private mapOperation(
    type: string,
  ): 'generate' | 'edit' | 'variation' | 'upscale' | 'inpaint' {
    switch (type) {
      case 'generation':
        return 'generate';
      case 'edit':
        return 'edit';
      case 'variation':
        return 'variation';
      case 'upscale':
        return 'upscale';
      case 'inpainting':
        return 'inpaint';
      default:
        return 'generate';
    }
  }

  private buildDefaultHeaders(modelId: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.modelMetadataService.getMaskedApiKey(modelId)}`,
    };
  }

  async generate(
    request: ImageProcessingRequest,
  ): Promise<ImageProcessingResponse> {
    return this.process(request);
  }

  async getAvailableModels() {
    const enabledVariants = this.modelConfigService.getEnabledVariants();
    return enabledVariants.filter((variant: any) => variant.type === 'image');
  }
}
