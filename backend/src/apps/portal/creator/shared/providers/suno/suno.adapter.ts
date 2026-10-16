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
  PollingMode,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  AsyncTaskFailedException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { SunoErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { writeLLMLog } from '@/shared/core/utils/log-writer.util';

/**
 * Suno 音乐模型适配器
 */
@Injectable()
export class SunoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'suno',
    modelName: 'Suno AI',
    modelType: 'music',
    capabilities: [
      ModelCapability.MUSIC_GENERATION,
      ModelCapability.MUSIC_LYRICS,
      ModelCapability.ASYNC_TASK,
    ],
    isAsync: true,
    pollingMode: PollingMode.SERVER_SIDE,
    enabled: true,
    apiKeyEnv: 'SUNO_API_KEY',
    baseUrl: 'https://api.sunoapi.org/api/v1',
  };
  private readonly callbackUrl = 'https://boot.zayum.com/music_callback.php';
  private apiKey: string = '';

  protected createErrorParser(): SunoErrorParser {
    return new SunoErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = process.env.SUNO_API_KEY || '';

    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter((v: any) => v.enabled !== false) || [];
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (!this.apiKey) {
      this.logger.warn('[SunoAdapter] API密钥未配置');
      this.config.enabled = false;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.apiKey) return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    // Suno 是异步模型，process 委托给 submit
    return this.submit(request);
  }

  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const params = request.parameters || {};

    try {
      const body = this.transformRequest(request);
      const requestUrl = `${this.config.baseUrl}/generate`;

      const response = await this.fetchWithTimeout(requestUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        timeout: request.options?.timeout || 30000,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);

      const taskId = rawData.data?.taskId;

      // 记录外部 API 原始响应到日志文件
      writeLLMLog(
        'suno',
        this.config.modelId,
        {
          url: requestUrl,
          body: { prompt: body.prompt, title: body.title, model: body.model },
        },
        rawData,
      );

      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.PENDING,
        },
        {
          modelId: this.config.modelId,
          processingTime: Date.now() - startTime,
          rawResponse: rawData,
        },
      );
    } catch (error: any) {
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Suno提交失败: ${sanitizeErrorMessage(error.message)}`,
        'SUNO_ERROR',
        500,
        true,
      );
    }
  }

  async query(
    taskId: string,
    _modelId?: string,
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    this.logger.log(`[SunoAdapter] query: taskId=${taskId}`);

    try {
      const rawData = await this.queryRaw(taskId);
      const responseData = rawData?.data || {};
      this.logger.log(
        `[SunoAdapter] query 原始响应: taskId=${taskId}, status=${responseData.status}, code=${rawData.code}`,
      );
      return this.transformResponse(rawData, {
        modelId: this.config.modelId,
        processingTime: Date.now() - startTime,
      });
    } catch (error: any) {
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Suno查询失败: ${sanitizeErrorMessage(error.message)}`,
        'SUNO_QUERY_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 查询原始外部 API 响应（不做转换）
   */
  async queryRaw(taskId: string): Promise<any> {
    this.logger.log(`[SunoAdapter] queryRaw: taskId=${taskId}`);
    const requestUrl = `${this.config.baseUrl}/generate/record-info?taskId=${taskId}`;
    const requestHeaders = {
      Authorization: `Bearer ${this.apiKey.substring(0, 8)}...`,
    };

    this.logger.log(
      `[SunoAdapter] queryRaw 请求: url=${requestUrl}, headers=${JSON.stringify(requestHeaders)}, timeout=10000`,
    );

    const response = await this.fetchWithTimeout(requestUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      timeout: 10000,
    });

    if (!response.ok) {
      await this.handleHttpError(response);
    }

    const rawData = await response.json();
    const recordData = rawData?.data || {};

    // 记录外部 API 原始响应到日志文件
    writeLLMLog(
      'suno',
      this.config.modelId,
      { url: requestUrl, taskId },
      rawData,
    );

    this.logger.log(
      `[SunoAdapter] queryRaw 返回: taskId=${taskId}, rawData=${JSON.stringify(rawData)}`,
    );
    this.logger.log(
      `[SunoAdapter] queryRaw 解析: taskId=${taskId}, status=${recordData.status}, msg=${rawData.msg}, code=${rawData.code}, sunoDataLength=${Array.isArray(recordData.response?.sunoData) ? recordData.response.sunoData.length : 0}`,
    );
    return rawData;
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const params = request.parameters || {};

    const isCustomMode = params.customMode ?? false;
    const model = this.mapModel(params.model);
    const instrumental = params.instrumental ?? false;

    const body: any = {
      customMode: isCustomMode,
      instrumental,
      model,
      callBackUrl: this.callbackUrl,
    };

    if (isCustomMode) {
      let style = this.mapStyle(params.style);
      if (params.vocalGender) {
        style +=
          params.vocalGender === 'f' ? ', female vocals' : ', male vocals';
      }
      body.style = style;
      body.title = params.title || this.generateTitle(input.text || '');
      if (!instrumental) {
        body.prompt = params.lyrics || input.text || '';
      } else {
        body.prompt = input.text || '';
      }
    } else {
      body.prompt = input.text || '';
    }

    // 可选参数
    if (params.negativeTags) body.negativeTags = params.negativeTags;
    if (params.vocalGender) body.vocalGender = params.vocalGender;
    if (params.styleWeight !== undefined) body.styleWeight = params.styleWeight;
    if (params.weirdnessConstraint !== undefined)
      body.weirdnessConstraint = params.weirdnessConstraint;
    if (params.audioWeight !== undefined) body.audioWeight = params.audioWeight;
    if (params.personaId) {
      body.personaId = params.personaId;
      body.personaModel = params.personaModel || 'style_persona';
    }
    // duration 仅 customMode 且模型声明支持时可传（Suno 限制：仅 V5_5/V6/V6_WILD/V6_MINI），
    // 支持清单由 model.json 各变体的 supportsDuration 标记驱动，禁止硬编码模型名
    if (params.duration && isCustomMode) {
      const variants = (this.config.variants || []) as Array<{
        id: string;
        supportsDuration?: boolean;
      }>;
      const variant = variants.find((v) => v.id === model);
      if (variant?.supportsDuration) {
        // Suno 限制：必须为整数，10–360 秒
        body.duration = Math.min(
          360,
          Math.max(10, Math.round(params.duration)),
        );
      }
    }

    return body;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    // 新格式: record-info API 返回
    // { code: 200, msg: '...', data: { taskId, status, response: { sunoData: [...] }, errorCode, errorMessage } }
    const recordData = rawResponse?.data || {};
    const status = recordData.status;
    const sunoData = recordData.response?.sunoData || [];
    const errorMessage = recordData.errorMessage || recordData.errorCode;

    const failedStatuses = [
      'CREATE_TASK_FAILED',
      'GENERATE_AUDIO_FAILED',
      'CALLBACK_EXCEPTION',
      'SENSITIVE_WORD_ERROR',
    ];
    const isCompleted =
      status === 'SUCCESS' && Array.isArray(sunoData) && sunoData.length > 0;
    const isFailed = failedStatuses.includes(status) || errorMessage;

    this.logger.log(
      `[SunoAdapter] transformResponse 判断: status=${status}, ` +
        `sunoData.length=${Array.isArray(sunoData) ? sunoData.length : 'N/A'}, ` +
        `isCompleted=${isCompleted}, isFailed=${isFailed}`,
    );

    if (isCompleted) {
      const result = sunoData[0];
      this.logger.log(
        `[SunoAdapter] transformResponse 完成: title=${result.title}, audioUrl=${result.audioUrl}, duration=${result.duration}`,
      );
      return this.buildSuccessResponse(
        {
          status: TaskStatus.COMPLETED,
          urls: [result.audioUrl].filter(Boolean),
          extra: {
            title: result.title,
            coverUrl: result.imageUrl,
            duration: Math.round(result.duration),
            lyrics: result.prompt,
            tags: result.tags,
            modelName: result.modelName,
            createTime: result.createTime,
            streamAudioUrl: result.streamAudioUrl,
            sunoData,
          },
        },
        {
          modelId: metadata?.modelId || this.config.modelId,
          processingTime: metadata?.processingTime || 0,
          rawResponse,
        },
      );
    }

    if (isFailed) {
      this.logger.log(
        `[SunoAdapter] transformResponse 失败: error=${errorMessage || '任务失败'}`,
      );
      return this.buildSuccessResponse(
        {
          status: TaskStatus.FAILED,
          extra: {
            error: errorMessage || '任务失败',
          },
        },
        {
          modelId: metadata?.modelId || this.config.modelId,
          processingTime: metadata?.processingTime || 0,
          rawResponse,
        },
      );
    }

    // 仍在处理中：根据状态计算进度
    const progressMap: Record<string, number> = {
      PENDING: 10,
      TEXT_SUCCESS: 40,
      FIRST_SUCCESS: 70,
    };
    const progress = progressMap[status] || 10;
    this.logger.log(
      `[SunoAdapter] transformResponse 处理中: status=${status}, progress=${progress}`,
    );
    return this.buildSuccessResponse(
      {
        status: TaskStatus.RUNNING,
        progress: Math.min(progress, 90),
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        rawResponse,
      },
    );
  }

  private mapModel(model?: string): string {
    switch (model) {
      case 'suno-v3':
        return 'chirp-v3';
      case 'suno-v3.5':
        return 'chirp-v3-5';
      case 'suno-v4':
        return 'V6';
      case 'V4':
      case 'V4_5':
      case 'V4_5PLUS':
      case 'V4_5ALL':
      case 'V5':
      case 'V5_5':
      case 'V6':
      case 'V6_WILD':
      case 'V6_MINI':
        return model;
      default:
        return 'V6';
    }
  }

  private mapStyle(style?: string): string {
    const styleMap: Record<string, string> = {
      pop: '流行',
      rock: '摇滚',
      electronic: '电子',
      jazz: '爵士',
      classical: '古典',
      hiphop: '嘻哈',
      rnb: 'R&B',
      folk: '民谣',
      country: '乡村',
      blues: '蓝调',
      metal: '金属',
      reggae: '雷鬼',
      funk: '放克',
      soul: '灵魂乐',
      indie: '独立',
      ambient: '氛围',
      cinematic: '电影配乐',
      lofi: 'Lo-Fi',
      edm: 'EDM',
      disco: '迪斯科',
    };
    return styleMap[style || ''] || style || '流行';
  }

  /**
   * 获取时间戳歌词
   */
  async getTimestampedLyrics(taskId: string, audioId: string): Promise<any> {
    this.logger.log(
      `[SunoAdapter] getTimestampedLyrics: taskId=${taskId}, audioId=${audioId}`,
    );

    try {
      const requestUrl = `${this.config.baseUrl}/generate/get-timestamped-lyrics`;
      const response = await this.fetchWithTimeout(requestUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ taskId, audioId }),
        timeout: 30000,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);

      writeLLMLog('suno', this.config.modelId, { taskId, audioId }, rawData);

      this.logger.log(
        `[SunoAdapter] getTimestampedLyrics 成功: taskId=${taskId}, words=${rawData.data?.alignedWords?.length || 0}`,
      );
      return rawData.data;
    } catch (error: any) {
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Suno获取歌词失败: ${sanitizeErrorMessage(error.message)}`,
        'SUNO_LYRICS_ERROR',
        500,
        true,
      );
    }
  }

  async cancel(taskId: string): Promise<boolean> {
    try {
      // Suno API 本身不支持取消操作，先查询任务状态
      const response = await this.fetchWithTimeout(
        `${this.config.baseUrl}/generate/record-info?taskId=${taskId}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
          timeout: 10000,
        },
      );

      if (!response.ok) {
        this.logger.warn(
          `[SunoAdapter] cancel 查询任务状态失败: ${response.status}`,
        );
        // 查询失败时，假设任务可能已不存在，返回 true 让前端停止轮询
        return true;
      }

      const rawData = await response.json();
      const recordData = rawData?.data || {};
      const status = recordData.status;
      const errorMessage = recordData.errorMessage || recordData.errorCode;

      // 任务已完成或已失败，无需取消
      if (status === 'SUCCESS' || errorMessage) {
        return true;
      }

      // 任务还在进行中，Suno 不支持真正取消
      // 返回 true 让前端停止轮询，避免用户持续等待
      this.logger.log(
        `[SunoAdapter] 任务 ${taskId} 仍在进行中，已接受取消请求（Suno 不支持真正取消）`,
      );
      return true;
    } catch (error: any) {
      this.logger.warn(
        `[SunoAdapter] cancel 异常: ${sanitizeErrorMessage(error.message)}`,
      );
      // 发生异常时返回 true，让前端可以停止轮询
      return true;
    }
  }

  async getHistory(): Promise<any[]> {
    return [];
  }

  async deleteMusic(_musicId: string): Promise<boolean> {
    return true;
  }

  private generateTitle(prompt: string): string {
    if (prompt.length > 20) return prompt.substring(0, 20) + '...';
    return prompt;
  }
}
