import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { randomUUID } from 'crypto';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { MusicProcessingService } from './music-processing.service';
import {
  MusicPromptService,
  type MusicPromptContext,
} from './music-prompt.service';
import {
  MusicPromptGenerateRequest,
  MusicSubmitRequest,
} from '@/shared/processing/dto/music-processing.dto';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import { CostPolicy } from '@/shared/billing/cost-policy';

/**
 * 音乐接口（短剧配乐）
 *
 * - GET  /api/creator/music/prompt-types  配乐类型目录（前端渲染输入框）
 * - POST /api/creator/music/prompts        按当前创作信息生成全部类型的音乐提示词
 * - GET  /api/creator/music/models         当前可用的音乐模型
 * - POST /api/creator/music/generate       用音乐模型生成音乐（入队，返回 jobId）
 * - GET  /api/creator/music/tasks/:taskId  查询音乐任务状态（无队列时的同步兜底轮询用）
 */
@Controller('api/creator/music')
@ApiTags('music')
// 音乐是"低频重任务 + 高频轮询"型链路：批量生成 9 条配乐时前端每轮要查 9 个任务状态，
// 全局限流(100/60s)会被轮询本身撞线 → 任务看起来"提交失败/轮询失败"。
// 故音乐链路单独放宽(只放宽本控制器，不动其它端点的全局额度)。
@Throttle({ default: { limit: 600, ttl: 60000 } })
export class MusicProcessingController {
  constructor(
    private readonly musicProcessingService: MusicProcessingService,
    private readonly musicPromptService: MusicPromptService,
    private readonly modelConfigService: ModelConfigService,
    private readonly modelRouterService: ModelRouterService,
    private readonly costPolicy: CostPolicy,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  @Get('prompt-types')
  @ApiOperation({
    summary: '获取短剧配乐类型目录',
    description: '返回短剧需要的全部配乐类型（前端按此渲染提示词输入框）',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  async getPromptTypes() {
    return {
      success: true,
      data: { types: this.musicPromptService.getTypes() },
    };
  }

  @Post('prompts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '生成音乐提示词',
    description:
      '根据当前创作信息（创作模式/剧本类型/电影风格/子风格/画风/故事梗概）为每类配乐生成音乐提示词',
  })
  @ApiResponse({ status: 200, description: '生成成功' })
  async generatePrompts(
    @Body() body: MusicPromptGenerateRequest,
  ): Promise<any> {
    const context: MusicPromptContext = {
      creationMode: body.creationMode,
      genre: body.genre,
      agentType: body.agentType,
      subStyle: body.subStyle,
      artStyle: body.artStyle,
      summary: body.summary,
      eraName: body.eraName,
      eraYear: body.eraYear,
      eraLocation: body.eraLocation,
      eraCulture: body.eraCulture,
      eraSocial: body.eraSocial,
      styleAxis: body.styleAxis,
      plotBeats: body.plotBeats,
      scriptExcerpt: body.scriptExcerpt,
    };
    const result = await this.musicPromptService.generatePrompts(
      body.model,
      context,
    );
    return {
      success: true,
      data: {
        prompts: result.prompts,
        styleAxis: result.styleAxis,
        music: result.music,
      },
    };
  }

  @Get('models')
  @ApiOperation({
    summary: '获取可用的音乐模型',
    description: '返回当前已启用的音乐模型变体',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  async getModels(): Promise<any> {
    const models = await this.musicProcessingService.getAvailableModels();
    return { success: true, data: { models } };
  }

  /**
   * 流式生成音乐提示词（深度思考模型专用，SSE）
   *
   * 事件格式（与剧本生成流一致）：
   * - `{ type: 'reasoning', delta }` 思考过程增量
   * - `{ type: 'content', delta }`   正文增量
   * - `{ type: 'done', prompts }`    解析后的逐类音乐提示词
   * - `{ type: 'error', message }`   失败原因
   * 终止符：`data: [DONE]`
   */
  @Post('prompts-stream')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '流式生成音乐提示词（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 model.json 标记 reasoning: true 的推理模型：' +
      '思考过程与正文增量逐事件下发，结束时下发解析好的逐类音乐提示词',
  })
  async generatePromptsStream(
    @Body() body: MusicPromptGenerateRequest,
    @Res() res: Response,
  ): Promise<void> {
    this.writeSseHeaders(res);
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      const modelId = body.model || '';
      // 仅深度思考模型允许走流式（配置源判定，禁止模型名推断）
      if (!modelId || !this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: modelId
            ? `模型 ${modelId} 不支持深度思考，请选择推理模型或关闭深度思考开关`
            : '请选择文本模型',
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      const context: MusicPromptContext = {
        creationMode: body.creationMode,
        genre: body.genre,
        agentType: body.agentType,
        subStyle: body.subStyle,
        artStyle: body.artStyle,
        summary: body.summary,
        eraName: body.eraName,
        eraYear: body.eraYear,
        eraLocation: body.eraLocation,
        eraCulture: body.eraCulture,
        eraSocial: body.eraSocial,
        styleAxis: body.styleAxis,
        plotBeats: body.plotBeats,
        scriptExcerpt: body.scriptExcerpt,
      };
      const systemPrompt = this.musicPromptService.buildSystemPrompt(
        modelId,
        context,
      );

      // 客户端断开（关弹窗/切页）联动中止上游请求
      const abortController = new AbortController();
      res.on('close', () => abortController.abort());

      let content = '';
      const stream = (
        adapter.streamProcessWithResume ?? adapter.streamProcess
      ).bind(adapter);
      for await (const chunk of stream({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: {
          text: `请为这部短剧生成 ${this.musicPromptService.getTypes().length} 类配乐的音乐提示词。`,
        },
        systemPrompt,
        // 推理模型的思考过程计入输出预算，maxTokens 需给足（与剧本流式生成同量级）
        parameters: { temperature: 0.7, maxTokens: 32000 },
        // 总上限 40min：推理模型思考+正文合计可很久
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
        const result = this.musicPromptService.parsePromptsWithContext(
          content,
          context,
        );
        emit({
          type: 'done',
          prompts: result.prompts,
          styleAxis: result.styleAxis,
          music: result.music,
        });
      }
    } catch (error: any) {
      emit({
        type: 'error',
        message: sanitizeErrorMessage(error?.message || '生成音乐提示词失败'),
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  private writeSseHeaders(res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 禁用 nginx 单响应缓冲，保证逐事件下发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '生成音乐',
    description: '用音乐模型按提示词生成音乐（异步任务，返回 jobId 后轮询）',
  })
  @ApiResponse({ status: 200, description: '提交成功' })
  async generate(
    @Body() body: MusicSubmitRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<any> {
    const prompt = (body.prompt || '').trim();
    if (!prompt) {
      return { success: false, message: '音乐提示词不能为空' };
    }
    const model = body.model || 'V6';
    // 音乐参数（调性/速度/语言）：来自提示词生成阶段的建议值，
    // 与 tags 同源 → 避免模型同时收到两套调性/速度（那正是刺耳的来源）
    const musicParams: Record<string, unknown> = {};
    if (body.bpm !== undefined) musicParams.bpm = body.bpm;
    if (body.keyscale) musicParams.keyscale = body.keyscale;
    if (body.language) musicParams.language = body.language;
    if (body.duration !== undefined) musicParams.duration = body.duration;

    // 无队列（Redis 关闭）时：同步提交到音乐厂商，返回 taskId 由前端轮询任务接口
    if (!this.aiQueue) {
      const task = await this.musicProcessingService.generate({
        prompt,
        model: model as any,
        instrumental: true,
        title: body.title,
        ...(musicParams as any),
      });
      return {
        success: true,
        data: { taskId: task.id, status: task.status, mode: 'sync' },
      };
    }

    const job = await this.aiQueue.add(
      'generate-music',
      {
        memberId,
        projectId: body.projectId,
        prompt,
        model,
        instrumental: true,
        title: body.title,
        ...musicParams,
        // 失败返还所需（开源版为 no-op，商业版真实扣积分）
        credits: {
          provider:
            this.modelConfigService.findProviderByVariantId(model) || 'suno',
          variantId: model,
          taskType: 'music-generate',
        },
      },
      { jobId: randomUUID() },
    );

    // 入队后立即扣费（幂等 taskId=job.id）；积分不足移除任务并拒绝
    try {
      await this.costPolicy.deduct({
        userId: memberId,
        provider:
          this.modelConfigService.findProviderByVariantId(model) || 'suno',
        variantId: model,
        taskId: String(job.id),
        taskType: 'music-generate',
      });
    } catch (error: any) {
      await job.remove().catch(() => {});
      return {
        success: false,
        message: error?.message || '积分不足，无法提交音乐生成任务',
      };
    }

    return {
      success: true,
      data: { jobId: job.id, status: 'queued', mode: 'queue' },
    };
  }

  @Get('tasks/:taskId')
  @ApiOperation({
    summary: '查询音乐任务状态',
    description: '按音乐厂商任务 ID 查询生成状态与结果',
  })
  @ApiResponse({ status: 200, description: '查询成功' })
  async getTask(@Param('taskId') taskId: string): Promise<any> {
    const task = await this.musicProcessingService.getTaskStatus(taskId);
    if (!task) {
      return { success: false, message: '任务不存在或已过期' };
    }
    return { success: true, data: task };
  }
}
