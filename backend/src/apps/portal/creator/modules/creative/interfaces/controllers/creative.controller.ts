import {
  Body,
  Controller,
  Post,
  Get,
  Param,
  Optional,
  HttpException,
  HttpStatus,
  Res,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { randomUUID } from 'crypto';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import {
  GenerateCreativeIdeaRequest,
  GenerateCreativeIdeaResponse,
  CreativeVideoTypesResponse,
} from '../../application/dto/idea.dto';
import { AIModelService } from '@/shared/ai/application/ai-model.service';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';
import { PresetService } from '@/shared/application/services/preset.service';

/**
 * 创意模块控制器（短视频创作 step1：类型预设 + 创意生成）
 *
 * 成片链路（剧本编辑/分解/分镜/视频合成）复用 drama 现有端点：
 * 创意产物与 drama 剧本同构（# 故事梗概 + # 脚本正文 + 【片段节拍N】），
 * 生成结果由前端写入 workflowStore 的 script/summary 后走 drama 链路。
 */
@Controller('api/creator/creative')
@ApiTags('creative')
export class CreativeController {
  /** video-types.json 预设内存缓存（首次加载后缓存） */
  private cachedVideoTypes: any | null = null;

  constructor(
    private readonly aiModelService: AIModelService,
    private readonly modelRouterService: ModelRouterService,
    private readonly modelConfigService: ModelConfigService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly costPolicy: CostPolicy,
    private readonly utilsService: AiGenerationUtilsService,
    private readonly presetService: PresetService,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  /**
   * 从内存缓存获取短视频类型预设（首次加载后缓存）
   */
  private async getVideoTypesFromCache(): Promise<any> {
    if (this.cachedVideoTypes) return this.cachedVideoTypes;
    try {
      this.cachedVideoTypes = await this.presetService.readPresetFile(
        'creative',
        'video-types.json',
      );
    } catch (error) {
      console.error('[CreativeController] 读取短视频类型预设失败:', error);
      this.cachedVideoTypes = { durationTiers: [], platforms: [], types: [] };
    }
    return this.cachedVideoTypes!;
  }

  /**
   * 解析创意生成的注入参数：
   * 子类型 promptHint + 时长档 promptGuide + 平台 promptHint（均来自预设 JSON）
   */
  private async resolveCreativeParams(body: GenerateCreativeIdeaRequest): Promise<{
    subTypeHint?: string;
    durationGuide?: string;
    platformGuide?: string;
  }> {
    const presets = await this.getVideoTypesFromCache();
    const type = (presets.types || []).find((t: any) => t.id === body.videoType);

    let subTypeHint: string | undefined;
    if (body.subType && type?.subTypes) {
      const sub = type.subTypes.find((s: any) => s.id === body.subType);
      if (sub?.promptHint) subTypeHint = sub.promptHint;
    }

    let durationGuide: string | undefined;
    const tierId = body.durationTier || type?.defaultDurationTier;
    const tier = (presets.durationTiers || []).find((d: any) => d.id === tierId);
    if (tier?.promptGuide) durationGuide = tier.promptGuide;

    let platformGuide: string | undefined;
    if (body.platform) {
      const platform = (presets.platforms || []).find(
        (p: any) => p.id === body.platform,
      );
      if (platform?.promptHint) platformGuide = platform.promptHint;
    }

    return { subTypeHint, durationGuide, platformGuide };
  }

  private getDefaultTextModelId(): string {
    return this.modelMetadataService.getDefaultModelId('text') || '';
  }

  private resolveModelProvider(modelId: string): string {
    return this.utilsService.resolveModelProvider(modelId);
  }

  private async deductCreativeCredits(
    memberId: number | undefined,
    modelId: string,
  ): Promise<void> {
    return this.utilsService.deductCredits(
      memberId,
      modelId,
      `creative-idea-${Date.now()}`,
      'creative-idea',
      'CreativeController',
    );
  }

  @Get('video-types')
  @ApiOperation({
    summary: '获取短视频类型预设',
    description: '返回时长档/平台/类型与子类型等 step1 全部选项（presets/creative/video-types.json）',
  })
  @ApiResponse({ status: 200, description: '成功返回预设', type: CreativeVideoTypesResponse })
  async getVideoTypes(): Promise<CreativeVideoTypesResponse> {
    const data = await this.getVideoTypesFromCache();
    return { success: true, data };
  }

  @Post('idea/generate')
  @ApiOperation({
    summary: '生成短视频创意脚本',
    description:
      '按类型/子类型/时长档/平台生成创意脚本，输出与 drama 剧本同构（# 故事梗概 + # 脚本正文），' +
      '下游可直接走剧本分解/分镜/成片链路。支持 preview（预览）与 async（异步队列）模式。',
  })
  @ApiResponse({ status: 200, description: '成功生成创意', type: GenerateCreativeIdeaResponse })
  async generateIdea(
    @Body() body: GenerateCreativeIdeaRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateCreativeIdeaResponse> {
    console.log(
      `[API] POST /api/creator/creative/idea/generate - 模型: ${body.model}, 类型: ${body.videoType || '未选择'}, 子类型: ${body.subType || '未选择'}, 时长档: ${body.durationTier || '未选择'}, 平台: ${body.platform || '未选择'}, 话题: ${body.topic}`,
    );

    const { subTypeHint, durationGuide, platformGuide } =
      await this.resolveCreativeParams(body);

    // Preview 模式：返回请求预览信息
    if (body.preview) {
      const modelId = body.model || this.getDefaultTextModelId();
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/creative/idea/generate',
              body: {
                topic: body.topic,
                model: body.model,
                videoType: body.videoType,
                subType: body.subType,
                durationTier: body.durationTier,
                platform: body.platform,
              },
            },
            resolvedParams: { subTypeHint, durationGuide, platformGuide },
          },
        },
      } as any;
    }

    const modelId = body.model || 'deepseek';

    // 异步模式：将任务放入队列，返回 jobId
    if (body.async) {
      // Redis 未启用时，回退到同步调用
      if (!this.aiQueue) {
        const { script, summary } =
          await this.aiModelService.generateCreativeIdea(modelId, {
            topic: body.topic,
            videoType: body.videoType,
            subTypeHint,
            durationGuide,
            platformGuide,
          });
        return { success: true, data: { script, summary } };
      }

      const job = await this.aiQueue.add(
        'generate-creative-idea',
        {
          memberId,
          // 项目ID随任务入队：刷新/关浏览器后 jobs-by-project 凭它找回任务（项目隔离防错配）
          projectId: body.projectId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'creative-idea',
          },
          modelId,
          topic: body.topic,
          videoType: body.videoType,
          subTypeHint,
          durationGuide,
          platformGuide,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'creative-idea',
          });
        } catch (creditError: any) {
          await job.remove();
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const { script, summary } =
      await this.aiModelService.generateCreativeIdea(modelId, {
        topic: body.topic,
        videoType: body.videoType,
        subTypeHint,
        durationGuide,
        platformGuide,
      });

    // 同步模式：业务成功后扣减积分
    await this.deductCreativeCredits(memberId, modelId);

    return { success: true, data: { script, summary } };
  }

  @Post('idea/generate-stream')
  @ApiOperation({
    summary: '流式生成短视频创意（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 model.json 标记 reasoning: true 的深度思考模型：' +
      '思考（reasoning）与正文（content）增量逐事件下发，结束时下发拆分好的 script/summary。' +
      '事件格式：{"type":"reasoning","delta":"…"} / {"type":"content","delta":"…"} / ' +
      '{"type":"done","script":"…","summary":"…"} / {"type":"error","message":"…"}，终止符 data: [DONE]',
  })
  async generateIdeaStream(
    @Body() body: GenerateCreativeIdeaRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/creative/idea/generate-stream - 模型: ${body.model}, 类型: ${body.videoType}, 话题: ${body.topic?.slice(0, 50)}`,
    );
    this.writeSseHeaders(res);
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      const modelId = body.model || 'deepseek';
      // 仅深度思考模型允许走流式（配置源判定，禁止模型名推断）
      if (!this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: `模型 ${modelId} 不支持深度思考，请选择推理模型或使用普通生成`,
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      const { subTypeHint, durationGuide, platformGuide } =
        await this.resolveCreativeParams(body);
      const systemPrompt = this.aiModelService.buildCreativeIdeaPrompt(
        modelId,
        {
          topic: body.topic,
          videoType: body.videoType,
          subTypeHint,
          durationGuide,
          platformGuide,
        },
      );

      // 客户端断开（loading 被关/页面切换）联动中止上游请求
      const abortController = new AbortController();
      res.on('close', () => abortController.abort());

      let content = '';
      // 断点续传：优先带自动续传的流式入口（首试与原 streamProcess 逐字节一致，
      // 中断时自动携带已产出尾部重试），适配器未实现时回退原语；下方守卫不变。
      const stream = (adapter.streamProcessWithResume ?? adapter.streamProcess).bind(adapter);
      for await (const chunk of stream({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: body.topic },
        systemPrompt,
        parameters: { temperature: 0.8, maxTokens: 16000 },
        // 总上限 40min：kimi-k3 大继承提示词深度思考实测可超 20min（正文+思考合计 4.8 万 token 输出预算）
        options: { timeout: 2400000, abortSignal: abortController.signal },
      })) {
        if (chunk.type === 'reasoning') {
          emit({ type: 'reasoning', delta: chunk.delta });
        } else {
          content += chunk.delta;
          emit({ type: 'content', delta: chunk.delta });
        }
      }

      if (!content.trim()) {
        emit({
          type: 'error',
          message: '模型返回内容为空（推理链可能耗尽输出预算），请重试或切换其他模型',
        });
      } else {
        const { script, summary } =
          this.aiModelService.extractScriptAndSummary(content);
        // 与同步分支同语义：成功后扣减积分
        await this.deductCreativeCredits(memberId, modelId);
        emit({ type: 'done', script, summary });
      }
    } catch (error: any) {
      emit({
        type: 'error',
        message: sanitizeErrorMessage(error?.message || '生成失败'),
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  @Get('job/:id')
  @ApiOperation({
    summary: '查询创意生成任务状态',
    description: '查询异步创意生成任务的状态和结果',
  })
  async getIdeaJobStatus(
    @Param('id') jobId: string,
    @CurrentUser('id') memberId: number,
  ) {
    if (!this.aiQueue) {
      return {
        success: false,
        message: 'Redis 队列未启用，无法查询异步任务状态',
      };
    }

    const job = await this.aiQueue.getJob(jobId);
    if (!job) {
      return { success: false, message: '任务不存在' };
    }

    // 登录隔离：job.data 含提示词/创意结果等业务数据，仅属主可查
    //（旧 job 无 memberId 字段时放行，与 queue-status.controller.assertJobOwnership 同口径）
    const jobMemberId = (job.data as Record<string, any> | undefined)?.memberId;
    if (jobMemberId !== undefined && Number(jobMemberId) !== Number(memberId)) {
      throw new ForbiddenException('无权访问该任务');
    }

    const state = await job.getState();
    const result = job.returnvalue;
    const failedReason = job.failedReason;

    return {
      success: true,
      data: {
        jobId: job.id,
        state,
        result,
        failedReason,
        attemptsMade: job.attemptsMade,
        timestamp: job.timestamp,
        processedOn: job.processedOn,
        finishedOn: job.finishedOn,
      },
    };
  }

  private writeSseHeaders(res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 禁用 nginx 单响应缓冲，保证逐事件下发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }
}
