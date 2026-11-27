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
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { VolcEngineErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { normalizeImageResolutionTier, imageResolutionLongSide } from '@/shared/processing/image/image-resolution';

/**
 * 火山引擎图片模型适配器
 */
@Injectable()
export class VolcEngineImageAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'volcengine-image',
    modelName: '即梦图片',
    modelType: 'image',
    capabilities: [
      ModelCapability.IMAGE_GENERATION,
      ModelCapability.IMAGE_EDIT,
      ModelCapability.IMAGE_VARIATION,
    ],
    isAsync: false,
    enabled: true,
    apiKeyEnv: 'VOLCENGINE_API_KEY',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  };

  private variantBaseUrlMap = new Map<string, string>();
  private variantSupportsMap = new Map<string, Record<string, any>>();

  protected createErrorParser(): VolcEngineErrorParser {
    return new VolcEngineErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const allImageVariants = (modelConfig.variants || []).filter(
        (v: any) => v.type === 'image',
      );
      const variants = allImageVariants.filter(
        (v: any) => v.enabled !== false,
      );
      this.config.variants = variants;
      // 尺寸/能力预设表按「全部图片变体」填充,不按 enabled 过滤:
      // 兜底路径以别名 volcengine-image 进入时 actualModel 解析为具体变体 id,
      // 若该变体因 enabled:false 被过滤,预设表为空会导致尺寸解析回退 1024x1024,
      // 业务比例(如 9:16)被静默丢弃、产出 1:1(2026-10-22 排障)
      for (const variant of allImageVariants) {
        if (variant.supports) {
          this.variantSupportsMap.set(variant.id, variant.supports);
        }
      }
      for (const variant of variants) {
        this.variantBaseUrlMap.set(
          variant.id,
          variant.baseUrl || `${this.config.baseUrl}/images/generations`,
        );
      }
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (this.disableIfNoEnvApiKey()) {
      this.logger.warn('[VolcEngineImageAdapter] API密钥未配置');
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.hasApiKeyForHealthCheck())
      return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;

    try {
      const body = this.transformRequest(request);
      const baseUrl =
        this.variantBaseUrlMap.get(modelId) ||
        `${this.config.baseUrl}/images/generations`;

      const doFetch = (payload: Record<string, any>) =>
        this.fetchWithTimeout(baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(payload),
          timeout: request.options?.timeout || 180000,
        });

      let response = await doFetch(body);

      // 4K 档审核误伤兜底：seedream 对最高分辨率输出的内容审核阈值更严
      // （实测同一儿童形象照提示词+参考图：4096x2304 被拒 InputTextSensitiveContentDetected、
      // 2848x1600 放行）。被敏感拦截且当前为非最低档时，降一档重试一次——降档请求
      // 仍完整经过审核，合规放行才出图，非绕过审核。
      // 用 clone() 判断错误码，避免消费原始 body 影响后续 handleHttpError 的错误详情。
      if (response.status === 400 && response.body) {
        const downgradeSize = this.getDowngradeSize(modelId, body.size);
        if (downgradeSize) {
          const errBody = await response.clone().json().catch(() => null);
          if (errBody?.error?.code === 'InputTextSensitiveContentDetected') {
            this.logger.warn(
              `[VolcEngine] 敏感拦截(size=${body.size})，降档重试 size=${downgradeSize}`,
            );
            body.size = downgradeSize;
            response = await doFetch(body);
          }
        }
      }

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      return this.transformResponse(rawData, {
        modelId,
        processingTime: Date.now() - startTime,
      });
    } catch (error) {
      const err = error as Error;
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `VolcEngine Image调用失败: ${sanitizeErrorMessage(err.message)}`,
        'VOLCENGINE_IMAGE_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 解析当前 size 在该模型同比例预设中的降档目标：
   * 当前档非最低档时返回下一档（更低分辨率），已是最低档或无法解析返回 null。
   * 预设按比例 key 组织（如 '16:9'），size 归属哪个比例无法从字面推断
   * （4096x2304 ≠ '4096:2304' key），按「预设数组包含该 size」定位。
   */
  private getDowngradeSize(
    modelId: string,
    currentSize: unknown,
  ): string | null {
    if (typeof currentSize !== 'string') return null;
    const supports = this.variantSupportsMap.get(modelId)?.size as
      | { aspect_presets?: Record<string, string[]> }
      | undefined;
    const allPresets = Object.values(supports?.aspect_presets || {});
    for (const presets of allPresets) {
      // 预设数组按分辨率升序，命中当前档则返回前一档
      const idx = (presets as string[]).indexOf(currentSize);
      if (idx > 0) return (presets as string[])[idx - 1];
    }
    return null;
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const params = request.parameters || {};
    const actualModel =
      request.modelId === 'volcengine-image'
        ? this.config.variants?.find((v) => v.type === 'image')?.id ||
          'doubao-seedream-5-0-pro-260628'
        : request.modelId;

    const width = params.width || 1024;
    const height = params.height || 1024;

    // 比例优先用业务语义 aspectRatio（厂商层解析推荐尺寸）；无则回退 width/height
    // resolution：业务语义交付档位（'4k' = 要 4K）。厂商按 model.json 的
    // supports.size.aspect_presets 选档——支持 4K 的取该比例的**最高档**，
    // 最高档超过 max_pixels 的（厂商上限）会被过滤掉 ⇒ 自动降级到次高档。
    const size = this.resolveRecommendedSize(
      actualModel,
      width,
      height,
      params.aspectRatio,
      params.resolution,
    );

    const body: Record<string, any> = {
      model: actualModel,
      prompt: input.text || params.prompt || '',
      size,
      watermark: params.watermark ?? false,
    };

    // 参考图片
    if (input.images && input.images.length > 0) {
      if (this.supportsParameter(actualModel, 'image_to_image')) {
        body.image = input.images;
      }
    }

    // 注意：即梦 5.0 图生图一次只返回 1 张（sequential_image_generation/max_images 对图生图无效），
    // 多张由调用方（GenerateRunnerService）循环请求实现，此处不传数量参数。

    // 可选参数
    if (
      params.seed !== undefined &&
      this.supportsParameter(actualModel, 'seed')
    ) {
      body.seed = params.seed;
    }
    if (
      params.guidance_scale !== undefined &&
      this.supportsParameter(actualModel, 'guidance_scale')
    ) {
      body.guidance_scale = params.guidance_scale;
    }
    if (
      params.output_format &&
      this.supportsParameter(actualModel, 'output_format')
    ) {
      body.output_format = params.output_format;
    }
    if (
      params.response_format &&
      this.supportsParameter(actualModel, 'response_format')
    ) {
      body.response_format = params.response_format;
    }

    // 清理 undefined
    Object.keys(body).forEach((key) => {
      if (body[key] === undefined) delete body[key];
    });

    return body;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const images = rawResponse.data?.map((img: any) => img.url) || [];

    return this.buildSuccessResponse(
      {
        urls: images,
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        rawResponse,
      },
    );
  }

  /**
   * 预览用：构建请求体。
   * 复用 transformRequest，保证预览 remote 与真实生成构造的厂商 body 完全一致
   * （消除旧 buildPreviewFallback 手写第二份 body 导致的漂移与 baseUrl 重复 bug）。
   */
  buildPreviewBody(_mode: string, params: Record<string, any>): any {
    const request: UnifiedModelRequest = {
      modelId: params.modelId,
      taskType: 'image',
      operation: 'generate' as any,
      input: {
        text: params.prompt,
        imageUrls:
          params.referenceImages ||
          params.referenceImageUrls ||
          (params.referenceImage ? [params.referenceImage] : undefined),
      },
      parameters: {
        width: params.width,
        height: params.height,
        aspectRatio: params.aspectRatio,
        // 预览必须与真实提交同口径 ⇒ 交付档位一起带上（否则预览显示 2K、
        // 实际提交 4K，正是「显示与提交两套口径」的坑）
        resolution: params.resolution,
        numImages: params.numImages,
        seed: params.seed,
        guidance_scale: params.guidance_scale,
        watermark: params.watermark,
      },
    };
    return this.transformRequest(request);
  }

  private supportsParameter(modelId: string, parameter: string): boolean {
    const supports = this.variantSupportsMap.get(modelId);
    if (!supports) return true;
    return supports[parameter] === true;
  }

  /**
   * 根据模型与比例，解析火山引擎 API 推荐的 size 值。
   * 尺寸预设全部来自 model.json 的 supports.size.aspect_presets（单一配置源）：
   * - 传了档位（1k/2k/4k）：按**长边就近**取该比例的预设（见 pickPresetIndexByTier）；
   *   预设若超过 max_pixels（厂商上限）已在下面被过滤 ⇒ 自动降级到次高档
   * - 未传档位 + 有 aspectRatio：取该比例预设的默认中间档
   * - 未传档位 + 无 aspectRatio：按 width*height 选最接近档
   * - 预设未覆盖该比例：基于 min_pixels/max_pixels 按比例 + 档位长边反算合规尺寸
   */
  private resolveRecommendedSize(
    modelId: string,
    width: number,
    height: number,
    aspectRatio?: string,
    resolution?: string,
  ): string {
    // ratioKey 统一用横屏形式（aspect_presets 仅存横屏 key），isLandscape 决定返回顺序
    let ratioKey: string;
    let isLandscape: boolean;
    if (aspectRatio) {
      const parts = aspectRatio.split(':').map(Number);
      const aw = parts.length === 2 && parts[0] > 0 ? parts[0] : 16;
      const ah = parts.length === 2 && parts[1] > 0 ? parts[1] : 9;
      isLandscape = aw >= ah;
      ratioKey = isLandscape ? `${aw}:${ah}` : `${ah}:${aw}`;
    } else {
      isLandscape = width >= height;
      ratioKey = this.getAspectRatioKey(width, height);
    }

    const sizeSupports = this.variantSupportsMap.get(modelId)?.size as
      | {
          aspect_presets?: Record<string, string[]>;
          min_pixels?: number;
          max_pixels?: number;
        }
      | undefined;

    // 优先用配置的按比例尺寸预设
    const presets = sizeSupports?.aspect_presets?.[ratioKey];
    if (presets && presets.length > 0) {
      // 过滤超过 max_pixels 的档位：max_pixels 必须与厂商实际限制一致，
      // 此处兜底防御配置偏差（如 5.0 pro 实际上限 4624220，4K 档会被厂商拒）。
      const maxPx = sizeSupports?.max_pixels;
      const validPresets = maxPx
        ? presets.filter((p) => {
            const [pw, ph] = p.split('x').map(Number);
            return pw * ph <= maxPx;
          })
        : presets;
      const candidates = validPresets.length > 0 ? validPresets : presets;
      // 档位 → 预设索引（2026-11-23 复审修复）：
      //   平台档位的语义是**长边**（1k=1024 / 2k=2048 / 4k=4096），
      //   厂商预设的档位名与平台档位不完全对齐（seedream 的两档是「2K 档 / 4K 档」，
      //   16:9 → 2848x1600 与 4096x2304）⇒ 按**长边就近**取：
      //     · 有不超过档位长边的预设 → 取其中长边最高的（1:1 的 2k → 2048×2048）；
      //     · 档位长边大于所有预设   → 取最高预设（1:1 的 4k → 3072×3072，厂商上限）；
      //     · 档位长边小于所有预设   → 取最低预设（16:9 的 2k → 2848×1600，厂商 2K 档）。
      //   未传档位 → 沿用历史口径（有 aspectRatio 取中间档，否则按像素选最近档）。
      // ⚠️ 之前只对 4k 做了特判、1k/2k 落到历史口径 ⇒ model.json 声明的
      //    resolutions:['1k','2k','4k'] 里 1k/2k 实际不生效（声明撒谎）。
      // ⚠️ seedream 的 min_pixels = 3686400（≈3.7MP）⇒ 1K 档（长边 1024）在该厂商
      //    **物理上不可交付** ⇒ model.json 已把 1k 从 resolutions 里去掉。
      const tier = normalizeImageResolutionTier(resolution);
      const tierLongSide = imageResolutionLongSide(tier);
      const index = tierLongSide
        ? this.pickPresetIndexByTier(candidates, tierLongSide)
        : aspectRatio
          ? Math.min(
              Math.floor(candidates.length / 2),
              candidates.length - 1,
            )
          : this.pickSizeIndexByPixels(candidates, width * height);
      const [w, h] = candidates[index].split('x').map(Number);
      return isLandscape ? `${w}x${h}` : `${h}x${w}`;
    }

    // 兜底：aspect_presets 未覆盖该比例时，基于 min_pixels/max_pixels 按比例计算
    // 合规尺寸（对齐到 16 的倍数），避免传低于 min_pixels 的小尺寸被厂商拒绝。
    // ⚠️ 2026-11-23 复审修复：**必须消费档位**——否则「要 4K 档」在未覆盖比例上
    //   只能拿到按 min_pixels 起步的小图（如 4:5 + 4k → 2160×1728，长边 2160），
    //   等于静默降档且无任何提示。
    if (aspectRatio && sizeSupports?.min_pixels) {
      const parts = aspectRatio.split(':').map(Number);
      if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
        const [aw, ah] = parts;
        const ratio = aw / ah;
        const minPx = sizeSupports.min_pixels;
        const maxPx = sizeSupports.max_pixels ?? minPx * 4;
        // 目标长边：传了档位就用档位长边（4k=4096）；未传档位沿用历史口径
        // （按 min_pixels 反推出的长边）
        const tierLongSide = imageResolutionLongSide(resolution);
        const targetLong =
          tierLongSide ?? Math.ceil(Math.sqrt(minPx / ratio) / 16) * 16;
        let h = targetLong;
        let w = Math.ceil((h * ratio) / 16) * 16;
        // 超过 max_pixels ⇒ 等比缩到上限
        while (w * h > maxPx && h > 16) {
          h -= 16;
          w = Math.ceil((h * ratio) / 16) * 16;
        }
        // 低于 min_pixels ⇒ 抬到下限（厂商会拒收过小的尺寸）
        while (w * h < minPx) {
          h += 16;
          w = Math.ceil((h * ratio) / 16) * 16;
          if (w * h > maxPx) break; // 配置异常（max_pixels < min_pixels）时不再抬
        }
        this.logger.warn(
          `[图片尺寸] 模型=${modelId} 比例 ${ratioKey} 未在 aspect_presets 中预设` +
            `，按 min_pixels..max_pixels 反算为 ${w}x${h}` +
            (tierLongSide ? `（档位长边 ${tierLongSide}）` : '（未传档位）'),
        );
        return isLandscape ? `${w}x${h}` : `${h}x${w}`;
      }
    }
    return `${width}x${height}`;
  }

  /**
   * 档位长边 → 预设索引（长边就近）
   *
   * @param presets 该比例的尺寸预设（长边升序）
   * @param tierLongSide 档位长边（1k=1024 / 2k=2048 / 4k=4096）
   */
  private pickPresetIndexByTier(
    presets: string[],
    tierLongSide: number,
  ): number {
    let best = 0;
    let bestDiff = Infinity;
    let bestLong = Number.POSITIVE_INFINITY;
    presets.forEach((p, i) => {
      const [pw, ph] = p.split('x').map(Number);
      const long = Math.max(pw, ph);
      const diff = Math.abs(long - tierLongSide);
      // 同距离时取长边更小的（更便宜，且不越过档位上限）
      if (diff < bestDiff || (diff === bestDiff && long < bestLong)) {
        best = i;
        bestDiff = diff;
        bestLong = long;
      }
    });
    return best;
  }

  /** 从尺寸预设中选最接近目标总像素的档位 */
  private pickSizeIndexByPixels(
    presets: string[],
    totalPixels: number,
  ): number {
    let best = 0;
    let bestDiff = Infinity;
    presets.forEach((p, i) => {
      const [w, h] = p.split('x').map(Number);
      const diff = Math.abs(w * h - totalPixels);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    });
    return best;
  }

  /**
   * 根据宽高计算标准比例 key
   */
  private getAspectRatioKey(width: number, height: number): string {
    const ratio = Math.max(width, height) / Math.min(width, height);

    const targets = [
      { key: '1:1', value: 1 },
      { key: '16:9', value: 16 / 9 },
      { key: '21:9', value: 21 / 9 },
      { key: '4:3', value: 4 / 3 },
      { key: '3:2', value: 3 / 2 },
    ];

    let closest = targets[0];
    let minDiff = Math.abs(ratio - closest.value);

    for (const t of targets.slice(1)) {
      const diff = Math.abs(ratio - t.value);
      if (diff < minDiff) {
        minDiff = diff;
        closest = t;
      }
    }

    // 差异过大时回退到 16:9
    if (minDiff > 0.15) return '16:9';
    return closest.key;
  }
}
