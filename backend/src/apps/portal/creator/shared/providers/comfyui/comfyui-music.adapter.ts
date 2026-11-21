/**
 * ComfyUI 音乐适配器(ACE-Step 1.5 XL-SFT)
 *
 * 厂商专属能力,收敛在本目录内(CLAUDE.md 铁律:单厂商特性不得改公共层接口):
 * - 公共层只认统一 SDK 契约(UnifiedModelRequest/Response),不感知 ComfyUI 细节;
 * - 服务器地址取自环境变量 COMFYUI_BASE_URL(与图片/视频链路同一台服务器);
 * - 工作流模板见 workflows/ace-step-1.5-xl-sft.json(12 节点,API 格式)。
 *
 * 与 Suno 的差异(都在适配器内消化):
 * - Suno:提交即拿远端 taskId,轮询远端任务接口;
 * - ComfyUI:提交拿 prompt_id,轮询 /history/{prompt_id},产物是 /view 地址
 *   (本适配器只负责产出 /view URL,落盘/转存由公共层的资产持久化链路统一处理)。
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
  PollingMode,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { ComfyUIErrorParser } from './comfyui-error.parser';
import { injectWorkflow, randomSeed } from './comfyui-workflow';
import {
  collectAudioOutputUrls,
  extractHistoryError,
  Fetcher,
  getPromptHistory,
  isPromptInQueue,
  joinComfyUrl,
  submitPrompt,
  summarizeNodeErrors,
} from './comfyui-api';
import { getComfyBaseUrl, numberParam, resolveVariantWorkflow } from './comfyui-shared';

/** ACE-Step 最短时长(秒):模型侧 duration 与 latent seconds 必须一致且为正 */
const MIN_DURATION_SEC = 10;
/** ACE-Step 最长时长(秒) */
const MAX_DURATION_SEC = 360;

@Injectable()
export class ComfyUIMusicAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'comfyui-music',
    modelName: 'ComfyUI 音乐(ACE-Step 1.5 XL-SFT)',
    modelType: 'music',
    capabilities: [ModelCapability.MUSIC_GENERATION, ModelCapability.ASYNC_TASK],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
    apiKeyEnv: 'COMFYUI_BASE_URL',
    baseUrl: '',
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
          (v: any) => v.enabled !== false && v.type === 'music',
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
        { method: 'GET', timeout: 5000 },
      );
      return resp.ok ? HealthStatus.HEALTHY : HealthStatus.UNHEALTHY;
    } catch {
      return HealthStatus.UNHEALTHY;
    }
  }

  /** 音乐为异步任务,走 submit()/query() */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    throw new ModelException(
      'ComfyUI 音乐适配器请使用 submit()/query() 调用',
      'USE_SUBMIT_QUERY',
      400,
      false,
      { modelId: request.modelId },
    );
  }

  /** 预览用:给出将要提交的关键参数(音乐链路不走预览,占位实现) */
  transformRequest(request: UnifiedModelRequest): unknown {
    const variant = (this.config.variants || []).find(
      (v) => v.id === request.modelId,
    );
    const defaultDuration = Number(variant?.duration?.default) || 60;
    return {
      prompt: request.input.text,
      duration: numberParam(request, 'duration', defaultDuration),
      bpm: numberParam(request, 'bpm', 120),
      seed: numberParam(request, 'seed', randomSeed()),
    };
  }

  transformResponse(): UnifiedModelResponse {
    throw new ModelException(
      'ComfyUI 音乐适配器请使用 submit()/query() 调用',
      'USE_SUBMIT_QUERY',
      400,
      false,
    );
  }

  /** 注入工作流并提交,返回 prompt_id 作为 taskId */
  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();
    const { variant, template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
      { type: 'music' },
    );

    // tags = 音乐提示词(风格/乐器/情绪);lyrics 为空 = 纯器乐
    const tags = (request.input.text || '').trim();
    if (!tags) {
      throw new ModelException('缺少音乐提示词', 'NO_PROMPT', 400, false);
    }
    const params = (request.parameters || {}) as Record<string, unknown>;
    const lyrics = typeof params.lyrics === 'string' ? params.lyrics : '';
    const defaultDuration = Number(variant?.duration?.default) || 60;
    const duration = Math.min(
      MAX_DURATION_SEC,
      Math.max(MIN_DURATION_SEC, Math.round(numberParam(request, 'duration', defaultDuration))),
    );
    // 采样参数：变体声明优先，请求 parameters 可覆盖
    // （音色刺耳多半来自 cfg 过高 / min_p=0 让模型采到毛刺 / 调性与 tags 冲突）
    const cfgScale = clampNum(paramNum(request, 'cfgScale'), variant?.cfg_scale, 2.0, 0.5, 8);
    const temperature = clampNum(paramNum(request, 'temperature'), variant?.temperature, 0.75, 0.3, 1.2);
    const minP = clampNum(paramNum(request, 'minP'), variant?.min_p, 0.05, 0, 0.5);
    const samplerCfg = clampNum(paramNum(request, 'samplerCfg'), variant?.sampler_cfg, 4, 1, 15);
    const steps = Math.round(clampNum(paramNum(request, 'steps'), variant?.steps, 50, 20, 100));
    // 调性：优先用「提示词生成时模型给出的调性建议」(与 tags 同源)，否则用变体默认
    const keyscale = String(paramStr(request, 'keyscale') || variant?.keyscale || 'C minor');
    const language = String(paramStr(request, 'language') || variant?.language || 'en');
    // BPM：优先用提示词给出的建议值（与情绪/节奏匹配），否则用变体默认
    const bpm = Math.min(
      300,
      Math.max(10, Math.round(numberParam(request, 'bpm', Number(variant?.bpm) || 90))),
    );
    const seed = numberParam(request, 'seed', randomSeed());
    // filename_prefix 走 ASCII 安全前缀：ComfyUI 落盘路径对非 ASCII 更敏感，
    // 且中文标题被过滤后会变成一堆下划线（"_"/"__"），无法辨识。
    const titleSlug =
      typeof params.title === 'string'
        ? params.title
            .replace(/[^\w.-]+/g, ' ')
            .trim()
            .replace(/\s+/g, '_')
            .slice(0, 24)
        : '';
    const filenamePrefix = `shotlib_music${titleSlug ? `_${titleSlug}` : ''}`;

    // 输出格式:变体声明优先(默认 mp3——浏览器/移动端通吃);
    // dynamic combo 的主值用**普通字符串**(实测 {key:...,inputs:...} 会被展平导致参数丢失),
    // 子参数(仅 mp3/opus 需要)用**独立输入键** `format.quality`。
    const audioFormat = String(variant?.audio_format || 'mp3');
    const audioQuality =
      typeof variant?.audio_quality === 'string' ? variant.audio_quality : '';

    const workflow = injectWorkflow(template, {
      tags,
      lyrics,
      duration,
      bpm,
      seed,
      filenamePrefix,
      format: audioFormat,
      // flac 无 quality 参数 → 传空串时由注入引擎删掉 `format.quality` 键
      formatQuality: audioQuality,
      keyscale,
      language,
      temperature,
      minP,
      cfgScale,
      samplerCfg,
      steps,
    });

    // ★ 提交前**接线自检**(等价于服务器上的 validate_prompt.py)
    // ComfyUI 抓不到这类错：空 latent 与采样器输出类型都是 LATENT，类型校验能过，
    // 任务会"成功"落盘，但内容是与 seed/tags/时长完全无关的恒定白噪声。
    this.assertWorkflowWiring(workflow);

    this.logger.log(
      `[ComfyUI 音乐] 提交 variant=${request.modelId} duration=${duration}s bpm=${bpm} key=${keyscale} ` +
        `steps=${steps} cfg=${samplerCfg} cfgScale=${cfgScale} temp=${temperature} minP=${minP} ` +
        `format=${audioFormat}${audioQuality ? '/' + audioQuality : ''} tagsLen=${tags.length}`,
    );

    const resp = await submitPrompt(fetcher, baseUrl, workflow);
    const nodeErrors = resp.node_errors || {};
    if (Object.keys(nodeErrors).length > 0) {
      const detail = summarizeNodeErrors(nodeErrors);
      this.logger.warn(`[ComfyUI 音乐] 工作流校验失败: ${detail}`);
      throw new ModelException(
        `ComfyUI 音乐工作流校验失败(检查模型文件是否已部署): ${detail}`,
        'COMFYUI_NODE_ERRORS',
        400,
        false,
        { modelId: request.modelId, nodeErrors },
      );
    }

    return this.buildSuccessResponse(
      {
        taskId: resp.prompt_id,
        status: TaskStatus.PENDING,
        extra: { prompt_id: resp.prompt_id, duration, bpm },
      },
      {
        modelId: request.modelId,
        processingTime: Date.now() - startedAt,
      },
    );
  }

  /** 轮询 /history/{prompt_id},完成后给出音频产物地址 */
  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();

    let entry: Awaited<ReturnType<typeof getPromptHistory>>;
    try {
      entry = await getPromptHistory(fetcher, baseUrl, taskId);
    } catch (error: any) {
      this.logger.warn(
        `[ComfyUI 音乐] 查询历史失败(按执行中处理): ${error?.message}`,
      );
      return this.buildSuccessResponse(
        { taskId, status: TaskStatus.PENDING, extra: { transientError: error?.message } },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    // 队列中:history 还没有记录
    if (!entry) {
      let inQueue = true;
      try {
        inQueue = await isPromptInQueue(fetcher, baseUrl, taskId);
      } catch (error: any) {
        this.logger.warn(`[ComfyUI 音乐] 查询队列失败(按仍在队列处理): ${error?.message}`);
      }
      if (!inQueue) {
        return {
          success: false,
          data: { taskId, status: TaskStatus.FAILED, extra: { error: '任务已在 ComfyUI 侧被取消或删除' } },
          metadata: {
            modelId: modelId || this.config.modelId,
            processingTime: Date.now() - startedAt,
            timestamp: new Date().toISOString(),
          },
          error: {
            code: 'COMFYUI_TASK_CANCELLED',
            message: '[ComfyUI] 音乐任务已取消或丢失',
            retryable: false,
          },
        };
      }
      return this.buildSuccessResponse(
        { taskId, status: TaskStatus.PENDING },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    // 执行失败
    if (entry.status?.status_str === 'error') {
      const message = extractHistoryError(entry);
      const oom = /out of memory/i.test(message);
      return {
        success: false,
        data: {
          taskId,
          status: TaskStatus.FAILED,
          extra: {
            error: message,
            errorDetail: JSON.stringify(entry.status?.messages ?? entry.status, null, 2),
          },
        },
        metadata: {
          modelId: modelId || this.config.modelId,
          processingTime: Date.now() - startedAt,
          timestamp: new Date().toISOString(),
        },
        error: {
          code: oom ? 'COMFYUI_OOM' : 'COMFYUI_EXEC_ERROR',
          message: `[ComfyUI] 音乐生成失败: ${message}${oom ? '(建议:缩短时长后重试)' : ''}`,
          retryable: false,
        },
      };
    }

    // 完成:取音频产物(/view 地址)
    if (entry.status?.completed) {
      const urls = collectAudioOutputUrls(baseUrl, entry, ['output']);
      this.logger.log(
        `[ComfyUI 音乐] 任务完成 taskId=${taskId} 产物=${urls.length} 个`,
      );
      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.COMPLETED,
          urls,
          extra: { outputs: entry.outputs },
        },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    return this.buildSuccessResponse(
      { taskId, status: TaskStatus.RUNNING },
      { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
    );
  }

  /**
   * 工作流接线自检（提交前）
   *
   * 覆盖服务器端 validate_prompt.py 的关键规则：
   * 1. VAEDecodeAudio.samples 必须接**采样器**(KSampler) —— 接空 latent = 恒定白噪声
   * 2. KSampler.latent_image 必须接**空 latent** 节点
   * 3. 编码器 duration 与 latent seconds 必须**同源**（否则时长与 latent 对不上）
   * 4. batch_size 不得过大（一次出 N 段 → 显存/耗时/磁盘爆）
   * 5. tags 不得为空、format 不得写成 dict、steps/cfg 不得离谱
   */
  private assertWorkflowWiring(workflow: Record<string, any>): void {
    const nodes = workflow;
    const byClass = (cls: string): string[] =>
      Object.keys(nodes).filter((id) => nodes[id]?.class_type === cls);

    const errors: string[] = [];

    // 1) VAEDecodeAudio.samples → 必须来自 KSampler
    for (const id of byClass('VAEDecodeAudio')) {
      const samples = nodes[id]?.inputs?.samples;
      const src = Array.isArray(samples) ? String(samples[0]) : '';
      const srcIsSampler = byClass('KSampler').includes(src);
      if (!srcIsSampler) {
        errors.push(
          `节点${id}.VAEDecodeAudio.samples 接到了节点${src || '?'}(非 KSampler),` +
            `必须接采样器节点 ${byClass('KSampler').join('/') || '?'}（接空 latent 会输出恒定白噪声）`,
        );
      }
    }

    // 2) KSampler.latent_image → 必须来自空 latent 节点
    for (const id of byClass('KSampler')) {
      const latent = nodes[id]?.inputs?.latent_image;
      const src = Array.isArray(latent) ? String(latent[0]) : '';
      const srcIsEmptyLatent = byClass('EmptyAceStep1.5LatentAudio').includes(src);
      if (!srcIsEmptyLatent) {
        errors.push(
          `节点${id}.KSampler.latent_image 接到了节点${src || '?'},必须接空 latent 节点`,
        );
      }
    }

    // 3) 编码器 duration 与 latent seconds 同源
    const durationSrc = nodes[byClass('TextEncodeAceStepAudio1.5')[0]]?.inputs?.duration;
    const secondsSrc = nodes[byClass('EmptyAceStep1.5LatentAudio')[0]]?.inputs?.seconds;
    if (Array.isArray(durationSrc) && Array.isArray(secondsSrc)) {
      if (String(durationSrc[0]) !== String(secondsSrc[0])) {
        errors.push(
          `编码器 duration(节点${durationSrc[0]}) 与空 latent seconds(节点${secondsSrc[0]}) 不同源,时长会与 latent 对不上`,
        );
      }
    }

    // 4) batch_size 过大
    for (const id of byClass('EmptyAceStep1.5LatentAudio')) {
      const bs = Number(nodes[id]?.inputs?.batch_size);
      if (Number.isFinite(bs) && bs > 4) {
        errors.push(`节点${id}.batch_size=${bs} 过大(≤4),一次出多段会吃爆显存/内存`);
      }
    }

    // 5) tags / format / steps / cfg
    const encoder = nodes[byClass('TextEncodeAceStepAudio1.5')[0]];
    if (encoder && !String(encoder.inputs?.tags || '').trim()) {
      errors.push('TextEncodeAceStepAudio1.5.tags 为空(必填)');
    }
    for (const id of byClass('SaveAudioAdvanced')) {
      const fmt = nodes[id]?.inputs?.format;
      if (fmt && typeof fmt === 'object') {
        errors.push(
          `节点${id}.format 必须是选项 key 字符串("flac"/"mp3"/"opus"),写成对象会被静默丢弃`,
        );
      }
    }
    for (const id of byClass('KSampler')) {
      const steps = Number(nodes[id]?.inputs?.steps);
      const cfg = Number(nodes[id]?.inputs?.cfg);
      if (Number.isFinite(steps) && (steps < 20 || steps > 100)) {
        errors.push(`节点${id}.steps=${steps} 超出推荐区间(50)`);
      }
      if (Number.isFinite(cfg) && (cfg <= 1 || cfg > 15)) {
        errors.push(`节点${id}.cfg=${cfg} 超出推荐区间(7;>15 会糊,≤1 等于关掉 CFG)`);
      }
    }

    if (errors.length > 0) {
      throw new ModelException(
        `ComfyUI 音乐工作流接线校验失败:\n- ${errors.join('\n- ')}`,
        'COMFYUI_WORKFLOW_WIRING',
        400,
        false,
        { errors },
      );
    }
  }

  /** fetchWithTimeout 的 fetcher 形态(注入 comfyui-api) */
  private fetcher(): Fetcher {
    return (url, options) =>
      this.fetchWithTimeout(url, { ...options }) as Promise<Response>;
  }
}

/** 取请求参数里的数值（缺省 NaN） */
function paramNum(request: UnifiedModelRequest, key: string): number {
  const v = Number((request.parameters || {})[key]);
  return Number.isFinite(v) ? v : NaN;
}

/** 取请求参数里的字符串（缺省空串） */
function paramStr(request: UnifiedModelRequest, key: string): string {
  const v = (request.parameters || {})[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** 采样参数取值：请求 > 变体声明 > 默认；并夹在合理区间内 */
function clampNum(
  requestValue: number,
  variantValue: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const fromVariant = Number(variantValue);
  const raw = Number.isFinite(requestValue)
    ? requestValue
    : Number.isFinite(fromVariant)
      ? fromVariant
      : fallback;
  return Math.min(max, Math.max(min, raw));
}
