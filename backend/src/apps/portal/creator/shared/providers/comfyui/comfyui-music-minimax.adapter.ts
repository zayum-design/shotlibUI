/**
 * ComfyUI 音乐适配器（MiniMax Music 3）
 *
 * 与 ACE-Step 的差异很大，**两者的提示词格式互不通用**（勿混用）：
 * - ACE-Step：`tags` 是逗号分隔的一句话流（禁止分段标签）；
 * - MiniMax Music 3：`caption` 是**结构化元信息**
 *   （Global Metadata / Mood / Instruments / Vocals / Production），且**接受**这种分段标签结构。
 *
 * 本适配器只负责：按官方工作流提交 + 轮询取音频；
 * caption/lyrics 的结构化格式由 `music-prompt.service.ts` 按模型族生成。
 *
 * 官方文档：`comfyui-test/minimax-音乐/MiniMax-Music-3-客户端调用说明.md`
 */
import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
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
import { getComfyBaseUrl, numberParam, seedParam, resolveVariantWorkflow } from './comfyui-shared';

@Injectable()
export class ComfyUIMusicMiniMaxAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'comfyui-music-minimax',
    modelName: 'ComfyUI 音乐(MiniMax Music 3)',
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
          (v: any) =>
            v.enabled !== false && v.type === 'music' && v.music_model === 'minimax',
        ) || [];
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl =
        firstVariant?.apiDocUrl || modelConfig.apiDocUrl || this.config.apiDocUrl;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    // SaaS 模式感知:定时检查无会员上下文读 env 口径;请求/任务内读会员自备地址
    if (!getMemberEnvValue('COMFYUI_BASE_URL').trim()) return HealthStatus.UNHEALTHY;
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

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    throw new ModelException(
      'ComfyUI 音乐(MiniMax)适配器请使用 submit()/query() 调用',
      'USE_SUBMIT_QUERY',
      400,
      false,
      { modelId: request.modelId },
    );
  }

  transformRequest(request: UnifiedModelRequest): unknown {
    return {
      caption: request.input.text,
      lyrics: '',
      seed: seedParam(request, randomSeed()),
    };
  }

  transformResponse(): UnifiedModelResponse {
    throw new ModelException(
      'ComfyUI 音乐(MiniMax)适配器请使用 submit()/query() 调用',
      'USE_SUBMIT_QUERY',
      400,
      false,
    );
  }

  /** 注入 caption/lyrics/seed 并提交，返回 prompt_id 作为 taskId */
  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();
    const { variant, template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
      { type: 'music' },
    );

    // caption = 结构化音乐描述（Global Metadata/Mood/Instruments/Vocals/Production）
    const caption = (request.input.text || '').trim();
    if (!caption) {
      throw new ModelException('缺少音乐描述(caption)', 'NO_PROMPT', 400, false);
    }
    const params = (request.parameters || {}) as Record<string, unknown>;
    const lyrics = typeof params.lyrics === 'string' ? params.lyrics : '';
    const seed = seedParam(request, randomSeed());
    const titleSlug =
      typeof params.title === 'string'
        ? params.title
            .replace(/[^\w.-]+/g, ' ')
            .trim()
            .replace(/\s+/g, '_')
            .slice(0, 24)
        : '';
    const filenamePrefix = `minimax_music3${titleSlug ? `_${titleSlug}` : ''}`;

    // ★严格照抄官方工作流：只注入 caption / lyrics / seed / filename_prefix 四个字段
    //   （max_duration=120、cfg_scale=1.7、top_k=50、steps=30、cfg=1.7、tile_size/overlap
    //     与 7.seconds=["5",1] / 9,10.samples=["8",0] 全部由官方 JSON 写死）
    //   ⚠️ filename_prefix 走工作流里的 __PREFIX__ 占位（2026-11-23 复审修复：
    //     模板原先把它写死成 "minimax_music3"，注入值无处可去 ⇒ 所有产物同名）
    const workflow = injectWorkflow(template, {
      caption,
      lyrics,
      seed,
      filenamePrefix,
    });

    // ★时长：官方 JSON 的 max_duration=120 是「上限」，且官方文档明确
    //   「模型可能自己提前收尾（实测给 120 秒上限，它在 36 秒收尾）」。
    //   用户在弹窗选的是 60s → 提交时按 class_type 定位 TextEncode 节点覆盖 max_duration
    //   （工作流文件保持官方原样不动，只在提交时改「时长」这一个允许变的字段；
    //    ★ 节点 7.seconds 必须保持 ["5",1]（接 TextEncode 实际秒数），改成字面数字会时长错乱）
    //   ⚠️ 2026-11-23 复审修复：请求**不带** duration 时也必须用变体声明的默认值
    //   （model.json 的 duration.default = 60），否则会保留官方 JSON 的 max_duration=120
    //   ⇒ 出 120 秒，与声明的 60s 不符（ACE-Step 适配器是用 variant.duration.default 兜底的，
    //   两条链路口径不一致）。
    const requestedDuration = Number(
      params.duration ?? variant?.duration?.default ?? 60,
    );
    if (Number.isFinite(requestedDuration) && requestedDuration > 0) {
      // 官方上限 360 秒
      const maxDuration = Math.min(Math.max(Math.round(requestedDuration), 5), 360);
      for (const node of Object.values(workflow) as any[]) {
        if (node?.class_type === 'MiniMaxMusic3TextEncode' && node.inputs) {
          node.inputs.max_duration = maxDuration;
        }
      }
      this.logger.log(
        `[ComfyUI 音乐MiniMax] max_duration 覆盖为 ${maxDuration}s（请求 ${requestedDuration}s）`,
      );
    }

    this.assertWorkflowWiring(workflow);

    this.logger.log(
      `[ComfyUI 音乐MiniMax] 提交 variant=${request.modelId} seed=${seed} captionLen=${caption.length} lyrics=${lyrics ? '有' : '无'}`,
    );

    const resp = await submitPrompt(fetcher, baseUrl, workflow);
    const nodeErrors = resp.node_errors || {};
    if (Object.keys(nodeErrors).length > 0) {
      const detail = summarizeNodeErrors(nodeErrors);
      this.logger.warn(`[ComfyUI 音乐MiniMax] 工作流校验失败: ${detail}`);
      throw new ModelException(
        `ComfyUI 音乐(MiniMax)工作流校验失败(检查模型文件是否已部署): ${detail}`,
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
        extra: { prompt_id: resp.prompt_id, seed },
      },
      {
        modelId: request.modelId,
        processingTime: Date.now() - startedAt,
      },
    );
  }

  /** 轮询 /history/{prompt_id}，完成后给出音频产物地址 */
  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();

    let entry: Awaited<ReturnType<typeof getPromptHistory>>;
    try {
      entry = await getPromptHistory(fetcher, baseUrl, taskId);
    } catch (error: any) {
      this.logger.warn(
        `[ComfyUI 音乐MiniMax] 查询历史失败(按执行中处理): ${error?.message}`,
      );
      return this.buildSuccessResponse(
        { taskId, status: TaskStatus.PENDING, extra: { transientError: error?.message } },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    if (!entry) {
      let inQueue = true;
      try {
        inQueue = await isPromptInQueue(fetcher, baseUrl, taskId);
      } catch (error: any) {
        this.logger.warn(
          `[ComfyUI 音乐MiniMax] 查询队列失败(按仍在队列处理): ${error?.message}`,
        );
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
          message: `[ComfyUI] 音乐生成失败: ${message}${oom ? '(建议:缩短时长或改用分块解码)' : ''}`,
          retryable: false,
        },
      };
    }

    if (entry.status?.completed) {
      const urls = collectAudioOutputUrls(baseUrl, entry, ['output']);
      this.logger.log(
        `[ComfyUI 音乐MiniMax] 任务完成 taskId=${taskId} 产物=${urls.length} 个`,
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
   * 接线自检（等价服务器上的 validate_prompt.py）
   *
   * MiniMax Music 3 的三个高频错接：
   * 1. `7.seconds` 必须接 TextEncode 的**输出[1]**（实际秒数），接字面数字 → 时长错乱/拉伸截断
   * 2. `9.samples` / `10.samples` 必须接 KSampler（`["8",0]`）→ 接错全是噪声
   * 3. `KSampler.latent_image` 必须接空 latent（`["7",0]`）
   */
  private assertWorkflowWiring(workflow: Record<string, any>): void {
    const errors: string[] = [];
    const byClass = (cls: string): string[] =>
      Object.keys(workflow).filter((id) => workflow[id]?.class_type === cls);

    // 1) VAEDecodeAudio / VAEDecodeAudioTiled 的 samples 必须来自 KSampler
    for (const cls of ['VAEDecodeAudio', 'VAEDecodeAudioTiled']) {
      for (const id of byClass(cls)) {
        const samples = workflow[id]?.inputs?.samples;
        const src = Array.isArray(samples) ? String(samples[0]) : '';
        if (!byClass('KSampler').includes(src)) {
          errors.push(
            `节点${id}.${cls}.samples 接到了节点${src || '?'}(非 KSampler),必须接采样器输出（接错会输出噪声）`,
          );
        }
      }
    }

    // 2) EmptyMiniMaxMusic3LatentAudio.seconds 必须接 TextEncode 的输出[1]
    const textEncodeIds = byClass('MiniMaxMusic3TextEncode');
    for (const id of byClass('EmptyMiniMaxMusic3LatentAudio')) {
      const seconds = workflow[id]?.inputs?.seconds;
      const src = Array.isArray(seconds) ? String(seconds[0]) : '';
      const ok =
        textEncodeIds.includes(src) &&
        Array.isArray(seconds) &&
        seconds[1] === 1;
      if (!ok) {
        errors.push(
          `节点${id}.EmptyMiniMaxMusic3LatentAudio.seconds 必须接 TextEncode 输出[1](实际秒数),` +
            `当前接的是 ${JSON.stringify(seconds)}（接字面数字会导致时长错乱/拉伸截断）`,
        );
      }
    }

    // 3) KSampler.latent_image 必须接空 latent
    for (const id of byClass('KSampler')) {
      const latent = workflow[id]?.inputs?.latent_image;
      const src = Array.isArray(latent) ? String(latent[0]) : '';
      if (!byClass('EmptyMiniMaxMusic3LatentAudio').includes(src)) {
        errors.push(
          `节点${id}.KSampler.latent_image 接到了节点${src || '?'},必须接空 latent 节点`,
        );
      }
    }

    // 4) CLIPLoader.type 必须是 minimax
    for (const id of byClass('CLIPLoader')) {
      const type = workflow[id]?.inputs?.type;
      if (type !== 'minimax') {
        errors.push(`节点${id}.CLIPLoader.type=${type},必须是 minimax`);
      }
    }

    // 5) caption 不得为空
    const te = workflow[textEncodeIds[0]];
    if (te && !String(te.inputs?.caption || '').trim()) {
      errors.push('MiniMaxMusic3TextEncode.caption 为空（空描述会退化成噪声）');
    }

    if (errors.length > 0) {
      throw new ModelException(
        `ComfyUI 音乐(MiniMax)工作流接线校验失败:\n- ${errors.join('\n- ')}`,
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
