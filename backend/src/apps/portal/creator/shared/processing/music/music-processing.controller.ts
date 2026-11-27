import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { randomUUID } from 'crypto';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { MusicProcessingService } from './music-processing.service';
import {
  MusicPromptService,
  type MusicPromptContext,
} from './music-prompt.service';
import {
  MusicPromptGenerateRequest,
  MusicSubmitRequest,
  MusicGenerationStatus,
  RecoverMusicByPromptDto,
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
      targetModel: body.targetModel,
    // 用户在弹窗顶部改写过的「生成请求文本」——直接作为 system prompt 发给模型
    customPrompt: body.customPrompt,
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
        // 本次实际发给文本模型的请求文本（前端顶部文本框展示/同步）
        requestText: result.requestText,
      },
    };
  }

  /**
   * 预览「生成音乐提示词」的请求文本
   *
   * 前端顶部文本框展示的就是发给文本模型的 system prompt（模板渲染后的全文）。
   * 用户可在弹窗里改写后再提交（customPrompt 覆盖），因此需要一个先看后改的接口。
   */
  @Post('prompt-preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '预览生成音乐提示词的请求文本',
    description:
      '按当前创作信息渲染出将发给文本模型的 system prompt，供前端顶部文本框展示与编辑',
  })
  async previewPrompt(@Body() body: MusicPromptGenerateRequest): Promise<any> {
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
      targetModel: body.targetModel,
      // 用户改写过的请求文本（预览时也要原样回显，用户才能看到自己改的内容）
      customPrompt: body.customPrompt,
    };
    const modelId =
      body.model || this.musicPromptService.resolveTextModelId(body.model) || '';
    // 只返回**用户提示词段**（本剧创作设定等）；系统段（角色/硬规则/输出格式）不暴露
    const requestText = this.musicPromptService.buildUserPromptPart(
      modelId,
      context,
    );
    // fullText 仅供排障（校验完整 prompt 组装：用户段是否回填到原章节位置）
    const fullText = this.musicPromptService.buildSystemPrompt(modelId, context);
    return { success: true, data: { requestText, fullText } };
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
        targetModel: body.targetModel,
      // 用户在弹窗顶部改写过的「生成请求文本」——直接作为 system prompt 发给模型
      customPrompt: body.customPrompt,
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
          // 本次实际发给文本模型的**用户提示词段**（前端顶部输入框同步这一段）
          requestText: this.musicPromptService.buildUserPromptPart(modelId, {
            ...context,
            customPrompt: body.customPrompt,
          }),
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

  /**
   * 下载音频（前端「下载」按钮用）
   *
   * 为什么需要后端代理：
   * - 音频在**跨域**资产域名（OSS_CUSTOM_DOMAIN）上，`<a download="名字">` 的
   *   文件名在跨域时会被浏览器忽略（只能用 URL 里的 UUID 名）；
   * - 代理后由后端写 `Content-Disposition`，文件名可控（= 音乐类型名）。
   *
   * 安全：只接受 `/uploads/` 前缀的**相对路径**（无路径穿越），
   * 域名固定为本站资产域名（OSS_CUSTOM_DOMAIN），不接受任意外链 → 无 SSRF 面。
   *
   * @param path     音频相对路径（如 /uploads/ai-assets/1/music/xxx/xxx.flac）
   * @param filename 下载文件名（= 音乐类型名.ext）
   * @param inline   1=inline（前端 fetch 成 blob 用）；缺省=attachment（直接下载）
   */
  @Get('download')
  async downloadMusic(
    @Query('path') filePath: string,
    @Query('filename') filename: string,
    @Query('inline') inline: string,
    @Res() res: Response,
  ): Promise<void> {
    const p = (filePath || '').trim();
    // ⚠️ 自定义域名可能**带路径前缀**(OSS_CUSTOM_DOMAIN=https://cdn.example.com/oss)
    //   → 前端 `new URL(audioUrl, origin).pathname` 算出的是 `/oss/uploads/...`
    //   → 旧口径(p.startsWith('/uploads/')) 判否 → **每次点「下载音乐」都 400**;
    //   即便放行,`${domain}${p}` 也会拼成 .../oss/oss/uploads/... 而 404。
    //   口径与 shared/upload/ai-asset-proxy.service.ts::getPlatformAssetOrigins 一致:
    //   「origin + 可选 path 前缀」二元组(同 origin 取最长前缀)。
    // SaaS 模式感知:会员自备 OSS_CUSTOM_DOMAIN(严格自备);无上下文回退 env
    const domain = getMemberEnvValue('OSS_CUSTOM_DOMAIN').replace(/\/$/, '');
    let assetPath = p;
    if (domain) {
      try {
        const u = new URL(domain.includes('://') ? domain : `https://${domain}`);
        const prefix = u.pathname.replace(/\/+$/, '');
        // 请求侧 pathname 含域名前缀 → 去掉它,得到相对域名的 /uploads/... 形态
        if (prefix && assetPath.startsWith(`${prefix}/uploads/`)) {
          assetPath = assetPath.slice(prefix.length);
        }
      } catch {
        /* 域名非法 → 保持默认前缀判定 */
      }
    }
    if (
      !assetPath.startsWith('/uploads/') ||
      assetPath.includes('..') ||
      assetPath.includes('//')
    ) {
      throw new HttpException('无效的音频路径', HttpStatus.BAD_REQUEST);
    }
    const ext = path.extname(p).toLowerCase() || '.flac';
    const mimeMap: Record<string, string> = {
      '.flac': 'audio/flac',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
    };
    const name = (filename || '').trim() || `music${ext}`;
    const safeName = name.replace(/[\/:*?"<>|]/g, '_');

    let absolute = '';
    if (domain) {
      // assetPath 已去掉域名路径前缀 → 这里拼回一次,不会出现 /oss/oss/ 双前缀
      absolute = `${domain}${assetPath}`;
    } else {
      // 无 OSS 域名（本地存储模式）：读本机 uploads 目录
      absolute = path.join(
        process.cwd(),
        'uploads',
        assetPath.replace(/^\/uploads\//, ''),
      );
    }

    res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${inline === '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    );

    if (domain) {
      const upstream = await fetch(absolute, {
        signal: AbortSignal.timeout(120000),
      }).catch(() => null);
      if (!upstream || !upstream.ok || !upstream.body) {
        throw new HttpException('音频不存在或读取失败', HttpStatus.NOT_FOUND);
      }
      // ★流式转发：整文件 Buffer 化会让并发下载直接吃爆堆内存
      //   （音频可达 12MB，限流 600 次/分钟 ⇒ 峰值数 GB）
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      await pipeline(Readable.fromWeb(upstream.body as any), res);
      return;
    }
    try {
      const st = await stat(absolute);
      // ★必须是文件：stat 对**目录**同样成功，而 createReadStream(目录) 会异步抛 EISDIR，
      //   没有 error 监听时 Node 因 unhandled 'error' 直接终止进程 → 单请求打挂整个后端。
      if (!st.isFile()) {
        throw new HttpException('音频不存在或读取失败', HttpStatus.NOT_FOUND);
      }
      res.setHeader('Content-Length', st.size);
      // pipeline 会把流错误转成 rejection，不会崩进程
      await pipeline(createReadStream(absolute), res);
    } catch (e: any) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpException) throw e;
      throw new HttpException('音频不存在或读取失败', HttpStatus.NOT_FOUND);
    }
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
    // seed：同一提示词换 seed = 换一版音乐（官方推荐的重试方式）
    if (body.seed !== undefined) musicParams.seed = body.seed;
    // targetModel：目标音乐模型（提示词体检按模型族分派：ACE-Step 走 tags 体检，MiniMax 走结构化 caption）
    if (body.targetModel) musicParams.targetModel = body.targetModel;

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

  /**
   * 按 ComfyUI promptId 反查音乐产物（队列任务记录丢失时的兜底）
   *
   * 为什么需要（2026-11-21）：音乐产物曾只存在 Bull job 返回值里，
   * 队列记录被清理后前端轮询 404 → 音乐弹窗卡在 loading，
   * 而 ComfyUI 侧其实早已生成完成（用户能看到 prompt_id）。
   * 本接口直接按 promptId 查 ComfyUI history 取回音频并转存，
   * 让"ComfyUI 已完成但前端卡住"的任务能真正取回结果。
   */
  @Post('recover-by-prompt')
  @HttpCode(HttpStatus.OK)
  async recoverByPrompt(
    @Body() body: RecoverMusicByPromptDto,
    @CurrentUser('id') memberId: number,
  ): Promise<any> {
    const promptId = (body?.promptId || '').trim();
    if (!promptId) {
      return { success: false, message: '缺少 promptId' };
    }
    // ⚠️ 不再硬编码某个厂商的变体 id(2026-11-23 复审发现):
    //   硬编码 'ace-step-1.5-xl-sft' 会让 **MiniMax Music 3 的任务恢复必定查错变体**
    //   → ComfyUI 侧其实已生成成功且能拿到音频,接口却恒返回「已无该任务记录」
    //   → 用户白等 + 重复生成。缺失 modelId 时按「音乐模型能力位」遍历候选变体反查
    //   (公共层只读配置,不含任何厂商知识)。
    const requestedModelId = (body?.modelId || '').trim();
    // ⚠️ 按 **provider** 去重(2026-11-23 复审):同一 provider 的多个音乐变体探的是
    //   同一份历史(ComfyUI 的 /history 不分变体、Suno 的 query 也按 taskId 查同一个
    //   远端 API)→ 逐变体探测等于重复请求;其中 Suno 变体还是**付费外网**调用
    //   (10s 超时 × 2 个变体)。改为每个 provider 只探第一个启用的音乐变体:
    //   探测数 4→2,并去掉全部重复的外网调用。
    const candidates = requestedModelId
      ? [requestedModelId]
      : this.modelConfigService
          .getAllModelConfigs()
          .map((cfg: any) =>
            (cfg.variants || []).find(
              (v: any) => v.type === 'music' && v.enabled !== false,
            ),
          )
          .filter((v: any) => !!v)
          .map((v: any) => v.id);
    let task: Awaited<ReturnType<MusicProcessingService['getTaskStatus']>> = null;
    for (const candidate of candidates) {
      const t = await this.musicProcessingService.getTaskStatus(promptId, candidate);
      if (t) {
        task = t;
        break;
      }
    }
    if (!task) {
      return {
        success: false,
        message: 'ComfyUI 已无该任务记录（可能已被清理），请重新生成',
      };
    }
    if (task.status !== MusicGenerationStatus.COMPLETED) {
      return {
        success: false,
        message:
          task.status === MusicGenerationStatus.FAILED
            ? 'ComfyUI 侧该任务已失败，请重新生成'
            : 'ComfyUI 仍在生成中，请稍后再试',
      };
    }
    const persisted = await this.musicProcessingService.persistMusicArray(
      task.result || [],
      memberId,
      body?.projectId,
    );
    return { success: true, data: { result: persisted } };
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
