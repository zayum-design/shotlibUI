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
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { ApiYiErrorParser } from './error-parser';
import { writeLLMLog } from '@/shared/core/utils/log-writer.util';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import {
  normalizeImageResolutionTier,
  parseMaxResolution,
  resolveImageLongSide,
} from '@/shared/processing/image/image-resolution';

/**
 * API易(apiyi.com)图片生成适配器
 *
 * 协议:OpenAI 兼容 chat/completions(图片模型经 chat 通道,响应内嵌图片)。
 * gpt-image-2.5 系列官方同时支持 chat 与 images 端点、nano-banana 系列仅
 * chat/gemini 端点——统一走 chat 可同时覆盖两类并天然支持多参考图
 * (content 数组 image_url 多模态输入)。
 *
 * 响应图片的提取(各中转返回形态不一,逐层兜底):
 * 1. choices[0].message.images[].image_url.url(部分网关扩展字段)
 * 2. message.content 中的 data:image base64 / markdown 图片 / 裸图片 URL
 */
@Injectable()
export class ApiYiImageAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'apiyi-image',
    modelName: 'API易',
    modelType: 'image',
    capabilities: [
      ModelCapability.IMAGE_GENERATION,
      ModelCapability.IMAGE_EDIT,
    ],
    isAsync: false,
    enabled: true,
    apiKeyEnv: 'APIYI_API_KEY',
    baseUrl: 'https://api.apiyi.com/v1',
  };

  /** Gemini 原生端点根地址（model.json config.geminiBaseUrl 配置驱动） */
  private geminiBaseUrl: string = 'https://api.apiyi.com';

  protected createErrorParser(): ApiYiErrorParser {
    return new ApiYiErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'image',
        ) || [];
      this.config.variants = variants;
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      this.geminiBaseUrl =
        modelConfig.config?.geminiBaseUrl || this.geminiBaseUrl;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (this.disableIfNoEnvApiKey()) {
      this.logger.warn('[ApiYiImageAdapter] API密钥未配置(APIYI_API_KEY)');
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.hasApiKeyForHealthCheck())
      return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  /**
   * 同步生成:chat/completions 长轮询(图片生成耗时 10-120s,超时 5 分钟)
   */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const variant = (this.config.variants as any[] | undefined)?.find(
      (v) => v.id === request.modelId,
    );
    // Gemini 原生端点通道(variant 配置 endpoint:"gemini" 时启用,如 nano-banana 系列):
    // :generateContent 协议,比例经 generationConfig.imageConfig.aspectRatio 控制
    if (variant?.endpoint === 'gemini') {
      return this.processViaGeminiEndpoint(request);
    }
    // images 端点通道(variant 配置 endpoint:"images" 时启用):OpenAI Images 协议,
    // 无参考图走 generations(JSON),有参考图走 edits(multipart)
    if (variant?.endpoint === 'images') {
      return this.processViaImagesEndpoint(request);
    }
    return this.processViaChat(request);
  }

  /**
   * Gemini 原生端点通道(variant 配置 endpoint:"gemini" 的模型,如 nano-banana 系列):
   * POST {geminiBaseUrl}/v1beta/models/{model}:generateContent
   * - 比例经 generationConfig.imageConfig.aspectRatio 控制(chat 通道顶层尺寸参数
   *   不被 Gemini 协议识别,曾导致 nano-banana 全部输出 1:1)
   * - 交付档位经 generationConfig.imageConfig.imageSize 控制(厂商文档:1K/2K/4K,
   *   大写 K 必须;未传则用厂商默认 1K)
   * - 参考图:http(s) URL 用 fileData.fileUri 直传,data URI 用 inlineData
   * - 响应 candidates[].content.parts[].inlineData(base64),由 AiAssetProxyService 转存 OSS
   */
  private async processViaGeminiEndpoint(
    request: UnifiedModelRequest,
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const input = this.parseInput(request.input);
    const params = request.parameters || {};
    const variants = this.config.variants as
      | Array<{
          id: string;
          upstreamModel?: string;
          reference_image_max_count?: number;
          supports?: { resolutions?: string[] };
        }>
      | undefined;
    const variant = variants?.find((v) => v.id === request.modelId);
    const model = variant?.upstreamModel ?? request.modelId;
    const prompt = input.text || params.prompt || '';
    const maxImages =
      variant?.reference_image_max_count || input.images?.length || 0;
    const refImages = (input.images || []).slice(0, maxImages);

    const parts: Array<Record<string, any>> = [];
    for (const url of refImages) {
      if (url.startsWith('data:')) {
        // base64 参考图:inlineData(mimeType + data)
        const m = url.match(/^data:([^;]+);base64,(.+)$/s);
        if (m) parts.push({ inlineData: { mimeType: m[1], data: m[2] } });
        continue;
      }
      if (/^https?:\/\//.test(url)) {
        // URL 参考图:fileData 直传(mimeType 必填,从扩展名推断,兜底 png)
        const ext = (
          url.split('?')[0].match(/\.(jpe?g|png|webp)$/i)?.[1] || 'png'
        ).toLowerCase();
        const mime =
          ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        parts.push({ fileData: { fileUri: url, mimeType: mime } });
      }
    }
    parts.push({ text: prompt });

    const imageConfig: Record<string, string> = {};
    const ratio = this.resolveAspectRatio(
      params.width,
      params.height,
      params.aspectRatio,
    );
    if (ratio) imageConfig.aspectRatio = ratio;

    // 交付分辨率档位 → Gemini 的 generationConfig.imageConfig.imageSize
    //   （厂商文档 https://docs.apiyi.com/api-capabilities/nano-banana-dev-guide：
    //    「分辨率 imageSize：支持 1K / 2K / 4K」，请求体原样透传给 Google；
    //    ⚠️ 大写 K 必须——小写 k（1k）会被 Google 直接拒）
    //   未识别/未声明的档位一律**不下发**（厂商默认 1K），避免把不支持的档位发过去报错
    //   （厂商文档：Lite 只接受 1K，传 2K/4K 会报错）。
    const tier = normalizeImageResolutionTier(params.resolution);
    const declaredTiers = variant?.supports?.resolutions;
    if (
      tier &&
      (!Array.isArray(declaredTiers) ||
        declaredTiers.length === 0 ||
        declaredTiers.includes(tier))
    ) {
      imageConfig.imageSize = tier.toUpperCase();
    }

    // 4K 档明显更慢（厂商文档：4K 建议 600s，1K/2K 300s）⇒ 超时按档位取
    const requestTimeoutMs =
      imageConfig.imageSize === '4K' ? 10 * 60 * 1000 : 5 * 60 * 1000;

    const body: Record<string, any> = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
      },
    };

    const requestUrl = `${this.geminiBaseUrl}/v1beta/models/${model}:generateContent`;
    this.logger.log(
      `[ApiYi:gemini] 提交生成: model=${model}, 参考图 ${refImages.length} 张, ` +
        `aspectRatio=${ratio || '默认(跟随参考图)'}, ` +
        `imageSize=${imageConfig.imageSize || '默认(厂商 1K)'}`,
    );

    let response: Response;
    try {
      response = await this.fetchWithTimeout(requestUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        // NB Pro/2 在 4K 下约 30-150s；厂商文档：4K 建议 600s、1K/2K 300s
        timeout: requestTimeoutMs,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new ModelTimeoutException(request.modelId, requestTimeoutMs);
      }
      throw error;
    }

    const rawText = await response.text();
    let rawData: any = null;
    try {
      rawData = JSON.parse(rawText);
    } catch {
      /* 非 JSON 交由错误处理 */
    }
    // 日志剥离 parts 中的 base64(参考图/生成图可达数 MB,防止日志爆炸)
    writeLLMLog(
      'apiyi',
      this.config.modelId,
      {
        url: requestUrl,
        body: {
          ...body,
          contents: [
            {
              role: 'user',
              parts: parts.map((p) =>
                p.inlineData
                  ? { inlineData: { mimeType: p.inlineData.mimeType, data: `[base64 ${p.inlineData.data.length} chars]` } }
                  : p,
              ),
            },
          ],
        },
      },
      response.ok ? this.summarizeGeminiResponse(rawData) : rawText.slice(0, 2000),
    );

    if (!response.ok) await this.handleHttpError(response);
    this.handleBusinessError(rawData);

    // candidates[].content.parts[].inlineData → data URI(下游转存链路接手)
    const respParts = rawData?.candidates?.[0]?.content?.parts || [];
    const urls: string[] = [];
    for (const p of respParts) {
      const d = p?.inlineData || p?.inline_data;
      if (d?.data) {
        urls.push(
          `data:${d.mimeType || d.mime_type || 'image/png'};base64,${d.data}`,
        );
      }
    }
    if (urls.length === 0) {
      throw new ModelException(
        'API易未返回图片,请稍后重试或切换模型',
        'APIYI_NO_IMAGE',
        502,
        true,
      );
    }
    this.logger.log(
      `[ApiYi:gemini] 生成完成,${urls.length} 张图片,耗时 ${Date.now() - startTime}ms`,
    );
    return this.buildSuccessResponse(
      { urls, status: TaskStatus.COMPLETED },
      {
        modelId: request.modelId,
        processingTime: Date.now() - startTime,
        rawResponse: { summarized: true },
      },
    );
  }

  /** Gemini 响应摘要(剥离生成图 base64,仅保留结构与用量便于排障) */
  private summarizeGeminiResponse(rawData: any): any {
    if (!rawData || typeof rawData !== 'object') return rawData;
    const candidates = Array.isArray(rawData.candidates)
      ? rawData.candidates.map((c: any) => ({
          finishReason: c?.finishReason ?? c?.finish_reason,
          contentParts: (c?.content?.parts || []).map((p: any) =>
            p?.inlineData || p?.inline_data
              ? { inlineData: { mimeType: (p.inlineData || p.inline_data).mimeType, data: '[base64]' } }
              : p,
          ),
        }))
      : rawData.candidates;
    return {
      ...rawData,
      candidates,
      usageMetadata: rawData.usageMetadata,
    };
  }

  private async processViaChat(
    request: UnifiedModelRequest,
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const body = this.transformRequest(request);
    const requestUrl = `${this.config.baseUrl}/chat/completions`;

    this.logger.log(
      `[ApiYi] 提交生成: model=${body.model}, 参考图 ${body.messages?.[0]?.content?.filter?.((p: any) => p.type === 'image_url')?.length ?? 0} 张`,
    );

    let response: Response;
    try {
      response = await this.fetchWithTimeout(requestUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        timeout: 5 * 60 * 1000,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new ModelTimeoutException(request.modelId, 5 * 60 * 1000);
      }
      throw error;
    }

    const rawText = await response.text();
    let rawData: any = null;
    try {
      rawData = JSON.parse(rawText);
    } catch {
      /* 非 JSON 响应,交由错误处理 */
    }
    writeLLMLog('apiyi', this.config.modelId, { url: requestUrl, body }, rawData ?? rawText);

    if (!response.ok) {
      await this.handleHttpError(response);
    }
    // HTTP 200 但返回 error 字段(网关业务错误)
    this.handleBusinessError(rawData);

    const urls = this.extractImageUrls(rawData);
    if (urls.length === 0) {
      this.logger.error(
        `[ApiYi] 响应中未解析到图片: ${sanitizeErrorMessage(JSON.stringify(rawData)?.slice(0, 500) || '')}`,
      );
      throw new ModelException(
        'API易未返回图片,请稍后重试或切换模型',
        'APIYI_NO_IMAGE',
        502,
        true,
      );
    }
    this.logger.log(`[ApiYi] 生成完成,${urls.length} 张图片,耗时 ${Date.now() - startTime}ms`);

    return this.buildSuccessResponse(
      { urls, status: TaskStatus.COMPLETED },
      {
        modelId: request.modelId,
        processingTime: Date.now() - startTime,
        rawResponse: rawData,
      },
    );
  }

  /**
   * OpenAI Images 协议通道(variant 配置 endpoint:"images" 的模型):
   * - 无参考图:POST /v1/images/generations(JSON)
   * - 有参考图:POST /v1/images/edits(multipart,参考图下载后以 image[] 传入)
   * 响应 data[].url 或 data[].b64_json(官方注明 b64 无 data: 前缀,需自行补)
   */
  private async processViaImagesEndpoint(
    request: UnifiedModelRequest,
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const input = this.parseInput(request.input);
    const params = request.parameters || {};
    const variants = this.config.variants as
      | Array<{ id: string; upstreamModel?: string }>
      | undefined;
    const variant = variants?.find((v) => v.id === request.modelId);
    const model = variant?.upstreamModel ?? request.modelId;
    const prompt = input.text || params.prompt || '';
    const ratio = this.resolveAspectRatio(params.width, params.height, params.aspectRatio);
    const size = ratio
      ? this.ratioToSize(
          ratio,
          this.resolveMaxLongSide(request.modelId, params.resolution),
        )
      : undefined;
    const refImages = input.images || [];

    let requestUrl: string;
    let init: RequestInit;
    if (refImages.length === 0) {
      requestUrl = `${this.config.baseUrl}/images/generations`;
      const body: Record<string, any> = { model, prompt, n: 1 };
      if (size) body.size = size;
      init = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      };
    } else {
      // 图生图:images/edits multipart(下载参考图转 Blob)
      requestUrl = `${this.config.baseUrl}/images/edits`;
      const form = new FormData();
      form.append('model', model);
      form.append('prompt', prompt);
      form.append('n', '1');
      if (size) form.append('size', size);
      for (let i = 0; i < refImages.length; i++) {
        const url = refImages[i];
        try {
          const imgResp = await fetch(url);
          if (!imgResp.ok) {
            throw new ModelException(
              `参考图下载失败(${imgResp.status}),无法走 images/edits 通道`,
              'APIYI_REF_DOWNLOAD_FAILED',
              502,
              false,
            );
          }
          const blob = await imgResp.blob();
          form.append('image[]', blob, `ref-${i}.${blob.type.includes('png') ? 'png' : 'jpg'}`);
        } catch (e) {
          if (e instanceof ModelException) throw e;
          throw new ModelException(
            '参考图下载失败,无法走 images/edits 通道',
            'APIYI_REF_DOWNLOAD_FAILED',
            502,
            false,
          );
        }
      }
      init = {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}` },
        body: form,
      };
    }

    this.logger.log(
      `[ApiYi] images端点提交: model=${model}, 参考图 ${refImages.length} 张, ${refImages.length > 0 ? 'edits' : 'generations'}`,
    );

    let response: Response;
    try {
      response = await this.fetchWithTimeout(requestUrl, {
        ...init,
        timeout: 5 * 60 * 1000,
      } as RequestInit & { timeout?: number });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new ModelTimeoutException(request.modelId, 5 * 60 * 1000);
      }
      throw error;
    }

    const rawText = await response.text();
    let rawData: any = null;
    try {
      rawData = JSON.parse(rawText);
    } catch { /* 非 JSON 交由错误处理 */ }
    writeLLMLog('apiyi', this.config.modelId, { url: requestUrl }, rawData ?? rawText);

    if (!response.ok) await this.handleHttpError(response);
    this.handleBusinessError(rawData);

    // data[].url 或 data[].b64_json(补 data: 前缀)
    const urls: string[] = [];
    for (const item of rawData?.data || []) {
      if (typeof item?.url === 'string' && item.url) urls.push(item.url);
      else if (typeof item?.b64_json === 'string' && item.b64_json) {
        urls.push(`data:image/png;base64,${item.b64_json}`);
      }
    }
    if (urls.length === 0) {
      throw new ModelException(
        'API易未返回图片,请稍后重试或切换模型',
        'APIYI_NO_IMAGE',
        502,
        true,
      );
    }
    this.logger.log(`[ApiYi] images端点生成完成,${urls.length} 张,耗时 ${Date.now() - startTime}ms`);
    return this.buildSuccessResponse(
      { urls, status: TaskStatus.COMPLETED },
      {
        modelId: request.modelId,
        processingTime: Date.now() - startTime,
        rawResponse: rawData,
      },
    );
  }

  /** OpenAI chat 格式:text + 参考图(image_url 多模态)+ 尺寸提示 */
  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const params = request.parameters || {};

    // 上游模型名:variant 配置的 upstreamModel 优先(与 nano-banana 适配器同规约)
    const variants = this.config.variants as
      | Array<{ id: string; upstreamModel?: string }>
      | undefined;
    const variant = variants?.find((v) => v.id === request.modelId);
    const upstreamModel = variant?.upstreamModel ?? request.modelId;

    const content: Array<Record<string, any>> = [
      { type: 'text', text: input.text || params.prompt || '' },
    ];
    for (const url of input.images || []) {
      content.push({ type: 'image_url', image_url: { url } });
    }

    const body: Record<string, any> = {
      model: upstreamModel,
      messages: [{ role: 'user', content }],
    };

    // 尺寸参数：不同模型系列使用不同的参数名，全部都传以确保兼容
    // - gpt-image 系列：认 size (OpenAI 格式,如 1536x1024)
    // - nano-banana 系列：认 aspectRatio (驼峰,Google 原生格式,如 16:9)
    // - 部分网关也认 aspect_ratio (下划线格式)
    // 因此同时传三种参数名，由上游模型自行识别
    const ratio = this.resolveAspectRatio(params.width, params.height, params.aspectRatio);
    if (ratio) {
      body.aspect_ratio = ratio;       // OpenAI 兼容格式
      body.aspectRatio = ratio;        // Google / Vertex AI 格式
      // 长边按厂商能力声明（supports.max_resolution）封顶：
      // 声明 2K 的模型即使业务层要 4K 档也只出 2K（降级在厂商层完成）
      const size = this.ratioToSize(
        ratio,
        this.resolveMaxLongSide(request.modelId, params.resolution),
      );
      if (size) body.size = size;      // OpenAI size 格式
    }

    return body;
  }

  transformResponse(rawData: any): UnifiedModelResponse {
    return this.buildSuccessResponse(
      { urls: this.extractImageUrls(rawData) },
      { modelId: this.config.modelId, rawResponse: rawData },
    );
  }

  /** 预览用:与真实请求完全一致 */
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
        // 交付分辨率档位：与真实提交同口径（变体一旦声明 4K，预览与提交会分叉）
        resolution: params.resolution,
      },
    };
    return this.transformRequest(request);
  }

  getApiBaseUrl(_variantId?: string): string {
    return `${this.config.baseUrl}/chat/completions`;
  }

  /**
   * 业务语义比例 → OpenAI size 格式（长边按厂商能力声明，按比例计算短边）。
   * 例如 "16:9" → "2048x1152", "3:4" → "1536x2048", "1:1" → "2048x2048"
   *
   * 长边上限来自 model.json 的 supports.max_resolution（厂商能力声明）——
   * 声明 2048x2048 的模型只能出 2K（业务层即使请求 4K 档也在此降级）；
   * 声明 4096x4096 的模型才会真正出 4K。未声明时按历史口径兜底 2048。
   */
  private ratioToSize(ratio: string, maxSide: number): string | undefined {
    const m = ratio.match(/^(\d+):(\d+)$/);
    if (!m) return undefined;
    const rw = Number(m[1]);
    const rh = Number(m[2]);
    if (!rw || !rh) return undefined;
    const MAX_SIDE = maxSide;
    let w: number;
    let h: number;
    if (rw >= rh) {
      w = MAX_SIDE;
      h = Math.round(MAX_SIDE * (rh / rw));
    } else {
      h = MAX_SIDE;
      w = Math.round(MAX_SIDE * (rw / rh));
    }
    // 确保尺寸为偶数（部分模型要求）
    w = w % 2 === 0 ? w : w + 1;
    h = h % 2 === 0 ? h : h + 1;
    return `${w}x${h}`;
  }

  /**
   * 读取实际出图长边 = 请求档位 ∩ 厂商声明的最大画布
   * （model.json 的 supports.max_resolution）
   *
   * - 传 4k 且厂商声明 4K ⇒ 4096；传 4k 但厂商只声明 2K ⇒ 2048（降级）
   * - 未传档位 ⇒ min(声明, 2048) ⇒ 与历史硬编码口径逐字节一致
   */
  private resolveMaxLongSide(
    modelId: string,
    resolution?: string,
  ): number {
    const variants = this.config.variants as
      | Array<{ id: string; supports?: Record<string, any> }>
      | undefined;
    const variant = variants?.find((v) => v.id === modelId);
    const max = parseMaxResolution(variant?.supports?.max_resolution);
    return resolveImageLongSide(resolution, max);
  }

  /**
   * 宽高/比例 → 业务语义比例字符串。
   * - 若调用方已传入标准格式的 aspectRatio（如 "3:4" "16:9"），直接透传（不做粗粒度归一化），
   *   确保形象照(3:4)、多视图(16:9)等比例原样到达模型。
   * - 仅当 aspectRatio 未提供、需要从 width/height 推导时，才做约分 + 最近标准比例匹配。
   */
  private resolveAspectRatio(
    width?: number,
    height?: number,
    aspectRatio?: string,
  ): string | undefined {
    // 1. 优先使用调用方传入的 aspectRatio（标准格式直接透传）
    if (aspectRatio && /^\d+:\d+$/.test(aspectRatio)) {
      return aspectRatio;
    }

    // 2. 从 width/height 推导：先约分，再匹配常见标准比例
    let w = Number(width) || 0;
    let h = Number(height) || 0;
    if (!w || !h) {
      // 再尝试从非标准格式的 aspectRatio 中解析（兜底）
      const m = (aspectRatio || '').match(/(\d+)\s*[:：]\s*(\d+)/);
      if (m) {
        w = Number(m[1]);
        h = Number(m[2]);
      }
    }
    if (!w || !h) return undefined;

    // 约分
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    const divisor = gcd(w, h);
    const rw = w / divisor;
    const rh = h / divisor;

    // 常见标准比例表（nano-banana / gpt-image 均支持的比例）
    const standardRatios = [
      '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4',
      '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1',
    ];
    const target = w / h;
    let closest = '1:1';
    let minDiff = Math.abs(target - 1);
    for (const r of standardRatios) {
      const [rw2, rh2] = r.split(':').map(Number);
      const diff = Math.abs(target - rw2 / rh2);
      if (diff < minDiff) {
        minDiff = diff;
        closest = r;
      }
    }
    // 约分后本身就是整数比，优先返回约分结果（更精确）；
    // 若约分结果不在标准比例内（如 1536:2048=3:4 就在表内），再用最近匹配兜底
    const simplified = `${rw}:${rh}`;
    if (standardRatios.includes(simplified)) return simplified;
    return closest;
  }

  /** 从 chat 响应中逐层提取图片(message.images → content 内 base64/markdown/URL) */
  private extractImageUrls(rawData: any): string[] {
    const urls: string[] = [];
    const message = rawData?.choices?.[0]?.message;
    if (!message) return urls;

    // 1. 网关扩展的 images 字段
    const images = message.images || message.image_urls;
    if (Array.isArray(images)) {
      for (const img of images) {
        if (typeof img === 'string') {
          if (img) urls.push(img);
          continue;
        }
        const url = img?.image_url?.url || img?.url;
        if (typeof url === 'string' && url) {
          urls.push(url);
          continue;
        }
        // b64_json 是裸 base64(无 data: 前缀):补前缀成合法 data URI,
        // 供下游 AiAssetProxyService.proxyUrl 统一转存为文件/OSS 地址
        if (typeof img?.b64_json === 'string' && img.b64_json) {
          urls.push(`data:image/png;base64,${img.b64_json}`);
        }
      }
    }

    // 2. content 文本中提取
    const content = typeof message.content === 'string' ? message.content : '';
    if (content) {
      // data URI base64
      const dataUris = content.match(/data:image\/[a-zA-Z+]+;base64,[A-Za-z0-9+/=]+/g);
      if (dataUris) urls.push(...dataUris);
      // markdown 图片 / 裸 URL(限常见图片直链与网关资源路径)
      const mdOrUrl = content.match(
        /https?:\/\/[^\s)"'<>]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s)"'<>]*)?/gi,
      );
      if (mdOrUrl) urls.push(...mdOrUrl);
    }
    return [...new Set(urls)];
  }
}
