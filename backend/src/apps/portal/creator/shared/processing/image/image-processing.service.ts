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
import { VariantRateLimiter } from '@/shared/ai/application/variant-rate-limiter.service';
import { RateLimitExceededException } from '@/shared/ai/application/rate-limit-exceeded.exception';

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
    // IPM 速率限制检查（图片模型专用）
    const rateResult = this.rateLimiter.tryAcquire(request.modelId);
    if (!rateResult.allowed) {
      throw new RateLimitExceededException(
        request.modelId,
        rateResult.retryAfterMs!,
      );
    }

    const { modelId, type, data, parameters } = request;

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
        ...parameters,
        // 比例用业务语义 aspectRatio（厂商层转 size）；width/height 仅为旧厂商兼容过渡
        aspectRatio: data.aspectRatio,
        width: data.width,
        height: data.height,
        numImages: data.numImages,
        negativePrompt: data.negativePrompt,
        promptType: data.promptType,
        sceneMultiView: data.sceneMultiView,
      },
    };

    const response = await this.modelSDK.process(sdkRequest);

    if (!response.success) {
      throw new Error(response.error?.message || '图片处理失败');
    }

    const allUrls = response.data.urls || [];
    const projectId = (request as any).projectId;
    const projectType = (request as any).projectType;
    const memberId = (request as any).memberId;
    const assetType = (request as any).assetType;
    const episodeNumber = (request as any).episodeNumber;

    let proxiedUrls: string[] = [];
    let assetIds: string[] | undefined;

    const shouldCreateAssets = (request as any).createAssets !== false;
    const overwriteAssetId = (request as any).overwriteAssetId as
      | string
      | undefined;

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
      processingTime: response.metadata.processingTime,
      prompt: data.prompt,
      metadata: {
        ...parameters,
        rawResponse: response.metadata.rawResponse,
      },
    };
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
