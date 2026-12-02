import {
  Body,
  Controller,
  Post,
  Get,
  Query,
  Inject,
  Param,
  Optional,
  HttpException,
  HttpStatus,
  Res,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import { randomUUID } from 'crypto';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import {
  GenerateScriptRequest,
  GenerateScriptResponse,
  FuseStyleRequest,
  ParseScriptRequest,
  ParseScriptResponse,
  ReviewScriptRequest,
  CompleteCharactersRequest,
  ReviewAssetsRequest,
  ReviewEpisodesRequest,
  RewritePromptRequest,
  GenerateVoicePromptsRequest,
  HotScriptsResponse,
  AgentTypesResponse,
  SkillsResponse,
} from '../../application/dto/script.dto';
import { AIModelService, SCRIPT_PARSE_MAX_TOKENS } from '@/shared/ai/application/ai-model.service';
import { loadPresetJson } from '@/shared/common/preset-json-loader';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import {
  extractJsonString,
  tryRepairIncompleteJson,
  JsonRepairStats,
} from '@/shared/core/utils/json-repair.utils';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { PromptLoaderService } from '@/shared/ai/application/services/prompt-loader.service';
import { MODE_CRAFT_GUIDES, resolvePresetRoot } from '@/shared/ai/prompt-type.registry';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';
import { PresetService } from '@/shared/application/services/preset.service';
import { StylePresetService } from '@/shared/application/services/style-preset.service';
import * as fs from 'fs';
import * as path from 'path';

@Controller('api/creator/script')
@ApiTags('scripts')
export class ScriptsController {
  private cachedAgentTypes: any[] | null = null;
  private cachedSkills: any[] | null = null;
  /** 剧本类型缓存（2026-11-29 按预设根分键：drama / cinema / atmosphere 三套题材库互不污染） */
  private cachedGenres: Map<string, any[]> = new Map();
  private cachedCraftGuides: Map<string, string> = new Map();

  constructor(
    private readonly aiModelService: AIModelService,
    private readonly modelRouterService: ModelRouterService,
    private readonly modelConfigService: ModelConfigService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly costPolicy: CostPolicy,
    private readonly utilsService: AiGenerationUtilsService,
    private readonly presetService: PresetService,
    private readonly promptLoaderService: PromptLoaderService,
    private readonly stylePreset: StylePresetService,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  /**
   * 从内存缓存获取 agent-types（首次加载后缓存）
   *
   * 读取用共享的健壮加载器（dist 优先 / src 回退 / 复制窗口重试）：
   * 开发期 nest watch 复制 assets 时会把 dist 里的 json **先清空再写入**，
   * 复制窗口内读到 0 字节 → JSON.parse 抛错 → 旧实现回退到「只有 2 个电影风格」
   * 的残缺数组 ⇒ **step1 的风格/子风格/画风选择器几乎全空，且因进程内缓存
   * 不重启就一直坏着**（2026-11-23 用户实测）。
   *
   * 现在：读不到就返回**完整兜底**（11 个一级分类），而不是残缺的 2 项。
   */
  private getAgentTypesFromCache(): any[] {
    if (this.cachedAgentTypes) return this.cachedAgentTypes;
    const loaded = loadPresetJson<any[]>(
      'assets/presets/drama/workflow/agent-types.json',
    );
    if (Array.isArray(loaded) && loaded.length) {
      this.cachedAgentTypes = loaded;
      return this.cachedAgentTypes;
    }
    console.error(
      '[API] 读取电影风格文件失败（已用兜底数据），请检查 dist/assets/presets/drama/workflow/agent-types.json',
    );
    this.cachedAgentTypes = AGENT_TYPES_FALLBACK;
    return this.cachedAgentTypes;
  }

  /**
   * 从内存缓存获取 skills（首次加载后缓存）
   */
  private getSkillsFromCache(): any[] {
    if (this.cachedSkills) return this.cachedSkills;
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      'drama',
      'workflow',
      'skills.json',
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      'drama',
      'workflow',
      'skills.json',
    );
    const assetsPath = fs.existsSync(distPath) ? distPath : srcPath;
    try {
      const fileContent = fs.readFileSync(assetsPath, 'utf-8');
      this.cachedSkills = JSON.parse(fileContent);
    } catch (error) {
      console.error('[API] 读取技能文件失败:', error);
      this.cachedSkills = [
        {
          id: 'character',
          name: '人物描写',
          icon: '👤',
          description: '深入刻画人物性格、外貌和内心世界',
        },
        {
          id: 'dialogue',
          name: '对白创作',
          icon: '💬',
          description: '创作自然流畅、性格鲜明的对话',
        },
        {
          id: 'plot',
          name: '剧情编排',
          icon: '📖',
          description: '设计合理有趣的情节发展',
        },
      ];
    }
    return this.cachedSkills!;
  }

  /**
   * 从内存缓存获取剧本类型 genres（首次加载后缓存）
   *
   * 2026-11-29 三模式隔离：按创作模式读各自的题材库——
   * drama → presets/drama/workflow/genres.json（存量行为逐字不变）
   * story → presets/cinema/workflow/genres.json（电影题材）
   * mood  → presets/atmosphere/workflow/genres.json（氛围题材）
   * 缺省/未知模式回落 drama。
   */
  private getGenresFromCache(creationMode?: string): any[] {
    const presetRoot = resolvePresetRoot(creationMode);
    if (this.cachedGenres.has(presetRoot)) return this.cachedGenres.get(presetRoot)!;
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      presetRoot,
      'workflow',
      'genres.json',
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      presetRoot,
      'workflow',
      'genres.json',
    );
    const assetsPath = fs.existsSync(distPath) ? distPath : srcPath;
    try {
      const fileContent = fs.readFileSync(assetsPath, 'utf-8');
      const parsed = JSON.parse(fileContent);
      this.cachedGenres.set(presetRoot, parsed);
    } catch (error) {
      console.error(`[API] 读取剧本类型文件失败（${presetRoot}）:`, error);
      if (presetRoot === 'drama') {
        // 存量兜底保持不变
        this.cachedGenres.set(presetRoot, [
          {
            id: 'urban-sweet',
            name: '都市甜宠',
            icon: '💕',
            description: '高颜值男女从误会到心动的城市爱情',
            promptGuide: '',
          },
        ]);
      } else {
        // 新模式：读失败不缓存（nest watch 复制 assets 的窗口内可能读到 0 字节），下次请求重试；
        // 也绝不拿付费短剧题材兜底（否则电影/氛围模式会注入短剧口径）
        return [];
      }
    }
    return this.cachedGenres.get(presetRoot)!;
  }

  /**
   * 解析剧本类型对应的创作工艺指南（genreHooks）。
   * 工艺库文件位于 assets/prompts/drama/workflow/drama/，题材可在 genres.json
   * 中用 craftGuides 字段自定义注入列表，缺省按创作模式取注册表中的 MODE_CRAFT_GUIDES。
   */
  private resolveGenreHooks(genre: any, creationMode?: string): string {
    if (!genre) return '';
    const modeKey = (
      creationMode && creationMode in MODE_CRAFT_GUIDES ? creationMode : 'drama'
    ) as keyof typeof MODE_CRAFT_GUIDES;
    const guideNames: string[] = Array.isArray(genre.craftGuides)
      ? genre.craftGuides
      : MODE_CRAFT_GUIDES[modeKey];
    const parts: string[] = [];
    for (const name of guideNames) {
      if (!this.cachedCraftGuides.has(name)) {
        this.cachedCraftGuides.set(
          name,
          this.promptLoaderService.loadCraftGuide(name),
        );
      }
      const content = this.cachedCraftGuides.get(name);
      if (content) parts.push(content);
    }
    return parts.join('\n\n---\n\n');
  }

  // 委托给 utilsService 的快捷方法
  private maskApiKey(value: string): string {
    return this.utilsService.maskApiKey(value);
  }
  private getDefaultTextModelId(): string {
    return this.modelMetadataService.getDefaultModelId('text') || '';
  }
  private resolveModelProvider(modelId: string): string {
    return this.utilsService.resolveModelProvider(modelId);
  }
  private async deductDramaCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
  ): Promise<void> {
    return this.utilsService.deductCredits(
      memberId,
      modelId,
      taskId,
      taskType,
      'ScriptsController',
    );
  }

  @Post('generate')
  @ApiOperation({
    summary: '生成剧本',
    description: '根据话题、模型和智能体类型生成剧本',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成剧本',
    type: GenerateScriptResponse,
  })
  async generateScript(
    @Body() body: GenerateScriptRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateScriptResponse> {
    console.log(
      `[API] POST /api/creator/script/generate - 模型: ${body.model}, 智能体类型: ${body.agentType}, 子风格: ${body.subStyle || '未选择'}, 剧本类型: ${body.genre || '未选择'}, 技能: ${body.skills?.join(', ') || '未选择'}, 大结局: ${body.isEnding ? '是' : '否'}, 话题: ${body.topic}`,
    );

    // 获取子风格的 promptHint（如果提供了 subStyle）
    let subStyleHint = '';
    if (body.subStyle && body.agentType) {
      const agentTypes = this.getAgentTypesFromCache();
      const currentAgentType = agentTypes.find(
        (t: any) => t.id === body.agentType,
      );
      if (currentAgentType?.subStyles) {
        const subStyle = currentAgentType.subStyles.find(
          (s: any) => s.id === body.subStyle,
        );
        if (subStyle) {
          subStyleHint = subStyle.promptHint;
          console.log(
            `[API] 使用子风格: ${subStyle.name}, promptHint: ${subStyleHint}`,
          );
        }
      }
    }

    // 解析剧本类型的专属创作指引（genre → promptGuide）
    let genreGuide = '';
    let genreHooks = '';
    if (body.genre) {
      const genres = this.getGenresFromCache();
      const genre = genres.find((g: any) => g.id === body.genre);
      if (genre?.promptGuide) {
        genreGuide = genre.promptGuide;
        console.log(`[API] 使用剧本类型: ${genre.name} (${genre.id})`);
      }
      // 注入题材创作工艺库（按创作模式分流：钩子类工艺仅付费短剧模式注入）
      genreHooks = this.resolveGenreHooks(genre, body.creationMode);
    }

    // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）：
    // 剧本的「视觉风格」子项必须与该契约对齐，供下游片段分解/视频生成保持同一画面基调
    const styleGuide = this.stylePreset.resolveStyleGuide(
      body.agentType,
      body.subStyle,
      body.artStyle,
    );

    // Preview 模式：返回请求预览信息
    if (body.preview) {
      const modelId = body.model || this.getDefaultTextModelId();
      const baseUrl = this.modelMetadataService.getBaseUrl(modelId);
      const apiKeyEnv = this.modelMetadataService.getApiKeyEnv(modelId);
      // SaaS 模式感知:有会员上下文时展示该会员自备 Key 的脱敏结果,无上下文回退 env
      const apiKey = getMemberEnvValue(apiKeyEnv);

      // 构建 system prompt（简化版，实际会更复杂）
      const styleHint = subStyleHint || body.agentType || 'realism';
      const systemPrompt = `你是一位专业的剧本创作助手。请根据用户提供的话题"${body.topic}"创作一个完整的短剧剧本。
创作风格：${styleHint}
技能：${body.skills?.join(', ') || 'character, scene, dialogue, plot'}`;

      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/script/generate',
              body: {
                topic: body.topic,
                model: body.model,
                agentType: body.agentType,
                subStyle: body.subStyle,
                skills: body.skills,
                artStyle: body.artStyle,
                isEnding: body.isEnding,
              },
            },
            remote: {
              baseUrl: `${baseUrl}/chat/completions`,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${this.maskApiKey(apiKey)}`,
              },
              body: {
                model: modelId,
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: body.topic },
                ],
                temperature: 0.7,
                max_tokens: 4000,
              },
            },
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式：将任务放入队列，返回 jobId
    if (body.async) {
      // Redis 未启用时，回退到同步调用
      if (!this.aiQueue) {
        const { script, summary } = await this.aiModelService.generateScript(
          body.model || 'deepseek',
          {
            topic: body.topic,
            agentType: body.agentType,
            subStyleHint: subStyleHint || undefined,
            skills: body.skills,
            isEnding: body.isEnding,
            genre: body.genre,
            genreGuide: genreGuide || undefined,
            genreHooks: genreHooks || undefined,
            creationMode: body.creationMode,
            styleGuide: styleGuide || undefined,
          },
        );
        return {
          success: true,
          data: { script, summary },
        };
      }

      const job = await this.aiQueue.add(
        'generate-script',
        {
          memberId,
          // 项目ID随任务入队：刷新/关浏览器后 jobs-by-project 凭它找回任务（项目隔离防错配）
          projectId: body.projectId,
          credits: {
            provider: this.resolveModelProvider(body.model || 'deepseek'),
            variantId: body.model || 'deepseek',
            taskType: 'drama-script',
          },
          modelId: body.model || 'deepseek',
          topic: body.topic,
          agentType: body.agentType,
          subStyleHint: subStyleHint || undefined,
          skills: body.skills,
          isEnding: body.isEnding,
          genre: body.genre,
          genreGuide: genreGuide || undefined,
          genreHooks: genreHooks || undefined,
          creationMode: body.creationMode,
          // 风格契约必须随任务入队透传（processor 重建 options），否则异步生成丢失 styleGuide
          styleGuide: styleGuide || undefined,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(body.model || 'deepseek'),
            variantId: body.model || 'deepseek',
            taskId: String(job.id),
            taskType: 'drama-script',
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
        data: {
          jobId: job.id,
          status: 'queued',
        },
      } as any;
    }

    const { script, summary } = await this.aiModelService.generateScript(
      body.model || 'deepseek',
      {
        topic: body.topic,
        agentType: body.agentType,
        subStyleHint: subStyleHint || undefined,
        skills: body.skills,
        isEnding: body.isEnding,
        genre: body.genre,
        genreGuide: genreGuide || undefined,
        genreHooks: genreHooks || undefined,
        creationMode: body.creationMode,
        styleGuide: styleGuide || undefined,
      },
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || 'deepseek';
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-script-${Date.now()}`,
      'drama-script',
    );

    return {
      success: true,
      data: { script, summary },
    };
  }

  @Post('generate-stream')
  @ApiOperation({
    summary: '流式生成剧本（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 model.json 标记 reasoning: true 的深度思考模型：' +
      '思考过程按剧本铁律/梗概/时代背景/人物关系自检修正，思考（reasoning）与正文（content）' +
      '增量逐事件下发，结束时下发拆分好的 script/summary。事件格式：' +
      '{"type":"reasoning","delta":"…"} / {"type":"content","delta":"…"} / {"type":"done","script":"…","summary":"…"} / {"type":"error","message":"…"}，终止符 data: [DONE]',
  })
  async generateScriptStream(
    @Body() body: GenerateScriptRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/script/generate-stream - 模型: ${body.model}, 话题: ${body.topic?.slice(0, 50)}`,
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

      const options = this.buildScriptGenerationOptions(body);
      const systemPrompt = this.aiModelService.buildScriptGenerationPrompt(
        modelId,
        options,
      );
      // user 消息 = 话题 + 深度思考自检指令（推理模型的思考阶段承载二次校验）
      const userText = `${body.topic}\n${this.aiModelService.buildThinkingSelfCheckInstruction(body.creationMode)}`;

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
        input: { text: userText },
        systemPrompt,
        parameters: { temperature: 0.8, maxTokens: 36000 },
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
        await this.deductDramaCredits(
          memberId,
          modelId,
          `drama-script-${Date.now()}`,
          'drama-script',
        );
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

  private writeSseHeaders(res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 禁用 nginx 单响应缓冲，保证逐事件下发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }

  @Post('review-stream')
  @ApiOperation({
    summary: '流式校验/修改剧本（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 reasoning: true 的深度思考模型：审阅/修改的思考过程（逐项核对铁律/梗概/背景/' +
      '人物关系）逐事件下发，结束后下发结果（review 返回报告 report，modify 返回修改稿 script 与同步梗概 summary，' +
      'audience-review 返回观众审阅报告 report）。事件格式同 generate-stream，终止符 data: [DONE]',
  })
  async reviewScriptStream(
    @Body() body: ReviewScriptRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/script/review-stream - 模式: ${body.mode}, 模型: ${body.model}, 剧本长度: ${body.script?.length || 0}`,
    );
    this.writeSseHeaders(res);
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      if (body.mode === 'modify' && !body.requirement?.trim()) {
        emit({ type: 'error', message: '修改要求不能为空' });
        return;
      }
      if (
        body.mode === 'audience-review' &&
        !(body.audiences || []).some((a) => a?.trim())
      ) {
        emit({ type: 'error', message: '请至少选择一个目标受众群体' });
        return;
      }
      const modelId = body.model || 'deepseek';
      if (!this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: `模型 ${modelId} 不支持深度思考，请选择推理模型或使用普通校验`,
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      const { systemPrompt, userText } = this.aiModelService.buildScriptReviewPrompt(
        modelId,
        body.mode,
        {
          script: body.script,
          summary: body.summary,
          requirement: body.requirement,
          creationMode: body.creationMode,
          audiences: body.audiences,
          characters: body.characters,
        },
      );
      // 深度思考引导仅对推理模型的流式调用附加
      const fullUserText = `${userText}\n${this.aiModelService.buildReviewThinkingInstruction(body.mode, body.creationMode)}`;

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
        input: { text: fullUserText },
        systemPrompt,
        parameters: { temperature: 0.5, maxTokens: 12000 },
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
      } else if (body.mode === 'review' || body.mode === 'audience-review') {
        const isAudienceReview = body.mode === 'audience-review';
        await this.deductDramaCredits(
          memberId,
          modelId,
          `drama-script-review-${Date.now()}`,
          'drama-script-review',
        );
        emit({
          type: 'done',
          mode: body.mode,
          report: content,
          // 观众审阅报告不含角色清单 JSON 块，不提取角色建议
          characterSuggestions: isAudienceReview
            ? undefined
            : this.aiModelService.extractCharacterSuggestions(content),
        });
      } else {
        const extracted = this.aiModelService.extractScriptAndSummary(content);
        await this.deductDramaCredits(
          memberId,
          modelId,
          `drama-script-modify-${Date.now()}`,
          'drama-script-modify',
        );
        emit({
          type: 'done',
          mode: 'modify',
          script: extracted.script || content,
          summary: extracted.summary || body.summary || '',
        });
      }
    } catch (error: any) {
      emit({
        type: 'error',
        message: sanitizeErrorMessage(error?.message || '执行失败'),
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  /**
   * 组装剧本生成的创作参数（子风格 promptHint / 类型指引 / 工艺库），
   * 与 generate 端点同源逻辑，供流式端点复用
   */
  private buildScriptGenerationOptions(body: GenerateScriptRequest) {
    let subStyleHint = '';
    if (body.subStyle && body.agentType) {
      const agentTypes = this.getAgentTypesFromCache();
      const currentAgentType = agentTypes.find((t: any) => t.id === body.agentType);
      if (currentAgentType?.subStyles) {
        const subStyle = currentAgentType.subStyles.find(
          (s: any) => s.id === body.subStyle,
        );
        if (subStyle) subStyleHint = subStyle.promptHint;
      }
    }

    let genreGuide = '';
    let genreHooks = '';
    if (body.genre) {
      const genres = this.getGenresFromCache();
      const genre = genres.find((g: any) => g.id === body.genre);
      if (genre?.promptGuide) genreGuide = genre.promptGuide;
      genreHooks = this.resolveGenreHooks(genre, body.creationMode);
    }

    return {
      topic: body.topic,
      agentType: body.agentType,
      subStyleHint: subStyleHint || undefined,
      skills: body.skills,
      isEnding: body.isEnding,
      genre: body.genre,
      genreGuide: genreGuide || undefined,
      genreHooks: genreHooks || undefined,
      creationMode: body.creationMode,
      // 视觉风格契约（电影风格/子风格/画风）：与同步/异步链路同源解析
      styleGuide:
        this.stylePreset.resolveStyleGuide(
          body.agentType,
          body.subStyle,
          body.artStyle,
        ) || undefined,
    };
  }

  /**
   * 查询剧本生成任务状态
   */
  @Get('job/:id')
  @ApiOperation({
    summary: '查询剧本生成任务状态',
    description: '查询异步剧本生成任务的状态和结果',
  })
  async getScriptJobStatus(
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

    // 登录隔离：job.data 含 prompt/剧本等业务数据，仅属主可查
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

  @Post('parse')
  @ApiOperation({
    summary: '解析剧本',
    description: '解析剧本生成角色、场景、故事背景和人物关系',
  })
  @ApiResponse({
    status: 200,
    description: '成功解析剧本',
    type: ParseScriptResponse,
  })
  async parseScript(
    @Body() body: ParseScriptRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<ParseScriptResponse> {
    console.log(`[API] POST /api/creator/script/parse - 模型: ${body.model}`);

    // Preview 模式：返回请求预览信息
    if (body.preview) {
      const modelId = body.model || this.getDefaultTextModelId();
      const baseUrl = this.modelMetadataService.getBaseUrl(modelId);
      const apiKeyEnv = this.modelMetadataService.getApiKeyEnv(modelId);
      // SaaS 模式感知:有会员上下文时展示该会员自备 Key 的脱敏结果,无上下文回退 env
      const apiKey = getMemberEnvValue(apiKeyEnv);

      // 构建 system prompt —— **必须与真实生成同源**（2026-11-07）：
      // 此前这里手写了一段简版提示词，与真实解析所用的 SCRIPT_PARSING.md 模板
      // 完全不同（缺年龄桶拆分规则/形象照契约/分集纲要/风格契约…），
      // 用户看预览会误以为这些规则没生效；且新增的创作模式/剧本类型两块
      // 在预览里完全看不见，无法用预览验证。改为直接复用真实构建函数。
      const systemPrompt = this.aiModelService.buildScriptParsingPrompt(
        modelId,
        {
          script: body.script,
          previousCharacters: body.previousCharacters,
          // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）
          styleGuide:
            this.stylePreset.resolveStyleGuide(
              body.agentType,
              body.subStyle,
              body.artStyle,
            ) || undefined,
          // 创作模式 + 剧本类型（项目级）：与真实生成同源
          creationMode: body.creationMode,
          genre: body.genre,
        },
      );

      // 真实路径的输出预算（2026-11-07 由 12000 上调到 20000，预览同口径）
      const maxTokens = SCRIPT_PARSE_MAX_TOKENS;
      const isVolcEngineModel =
        modelId.includes('volcengine') || modelId.includes('doubao');

      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/script/parse',
              body: {
                script: body.script,
                model: body.model,
              },
            },
            remote: {
              baseUrl: `${baseUrl}/chat/completions`,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${this.maskApiKey(apiKey)}`,
              },
              body: {
                model: modelId,
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: body.script },
                ],
                temperature: 0.3,
                max_tokens: maxTokens,
                // 火山引擎模型不支持 response_format（与真实路径一致）
                ...(isVolcEngineModel
                  ? {}
                  : { response_format: { type: 'json_object' } }),
              },
            },
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）：使解析产出的角色提示词与全片风格一致
      const parseStyleGuide = this.stylePreset.resolveStyleGuide(
        body.agentType,
        body.subStyle,
        body.artStyle,
      );
      if (!this.aiQueue) {
        const result = await this.aiModelService.parseScript(
          body.model || 'deepseek',
          {
            script: body.script,
            previousCharacters: body.previousCharacters,
            styleGuide: parseStyleGuide || undefined,
            // 画风素材要求（5 份 md 正向）：注入解析提示词，大模型把画风写入返回的提示词字段
            styleAssets: this.stylePreset.resolveStyleAssetTexts(body.artStyle),
            // 创作模式 + 剧本类型（项目级）：注入解析提示词的剧集结构/题材指引块
            creationMode: body.creationMode,
            genre: body.genre,
          },
        );
        return {
          success: true,
          // 画风确定性兜底：缺画风要求（无原文且无渲染态锚词）的字段追加 md 原文 + 附带 styleNegatives
          data: this.stylePreset.applyStyleAssetFallback(result, body.artStyle),
        };
      }

      const job = await this.aiQueue.add(
        'parse-script',
        {
          memberId,
          // 项目ID随任务入队：刷新/关浏览器后 jobs-by-project 凭它找回任务（项目隔离防错配）
          projectId: body.projectId,
          credits: {
            provider: this.resolveModelProvider(body.model || 'deepseek'),
            variantId: body.model || 'deepseek',
            taskType: 'drama-parse-script',
          },
          modelId: body.model || 'deepseek',
          script: body.script,
          previousCharacters: body.previousCharacters,
          // 风格三字段必须随任务入队透传（processor 重建 styleGuide），否则异步解析丢失视觉风格契约
          agentType: body.agentType,
          subStyle: body.subStyle,
          artStyle: body.artStyle,
          // 创作模式 + 剧本类型必须随任务入队透传（processor 重建请求体），
          // 否则异步解析丢失剧集结构叠加层与题材指引块（与风格三字段同一类坑）
          creationMode: body.creationMode,
          genre: body.genre,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(body.model || 'deepseek'),
            variantId: body.model || 'deepseek',
            taskId: String(job.id),
            taskType: 'drama-parse-script',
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
        data: {
          jobId: job.id,
          status: 'queued',
        },
      } as any;
    }

    const result = await this.aiModelService.parseScript(
      body.model || 'deepseek',
      {
        script: body.script,
        previousCharacters: body.previousCharacters,
        // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）
        styleGuide:
          this.stylePreset.resolveStyleGuide(
            body.agentType,
            body.subStyle,
            body.artStyle,
          ) || undefined,
        // 画风素材要求（5 份 md 正向）：注入解析提示词，大模型把画风写入返回的提示词字段
        styleAssets: this.stylePreset.resolveStyleAssetTexts(body.artStyle),
        // 创作模式 + 剧本类型（项目级）：注入解析提示词的剧集结构/题材指引块
        creationMode: body.creationMode,
        genre: body.genre,
      },
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || 'deepseek';
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-parse-script-${Date.now()}`,
      'drama-parse-script',
    );

    return {
      success: true,
      // 画风确定性兜底：缺画风要求（无原文且无渲染态锚词）的字段追加 md 原文 + 附带 styleNegatives
      data: this.stylePreset.applyStyleAssetFallback(result, body.artStyle),
    };
  }

  @Post('parse-stream')
  @ApiOperation({
    summary: '流式解析剧本（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 model.json 标记 reasoning: true 的深度思考模型：' +
      '思考过程按角色/场景/道具/故事背景/人物关系逐项自检，思考（reasoning）与正文（content）' +
      '增量逐事件下发，结束时下发解析好的 { characters, scenes, props, era, relationshipNetwork, episodeOutlines }。' +
      '事件格式：{"type":"reasoning","delta":"…"} / {"type":"content","delta":"…"} / ' +
      '{"type":"done","data":{…}} / {"type":"error","message":"…"}，终止符 data: [DONE]',
  })
  async parseScriptStream(
    @Body() body: ParseScriptRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/script/parse-stream - 模型: ${body.model}, 剧本长度: ${body.script?.length || 0}`,
    );
    this.writeSseHeaders(res);
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      const modelId = body.model || 'deepseek';
      if (!this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: `模型 ${modelId} 不支持深度思考，请选择推理模型或使用普通解析`,
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      const systemPrompt = this.aiModelService.buildScriptParsingPrompt(
        modelId,
        {
          script: body.script,
          previousCharacters: body.previousCharacters,
          // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）
          styleGuide:
            this.stylePreset.resolveStyleGuide(
              body.agentType,
              body.subStyle,
              body.artStyle,
            ) || undefined,
          // 画风素材要求（5 份 md 正向）：注入解析提示词，大模型把画风写入返回的提示词字段
          styleAssets: this.stylePreset.resolveStyleAssetTexts(body.artStyle),
          // 创作模式 + 剧本类型（项目级）：注入解析提示词的剧集结构/题材指引块
          creationMode: body.creationMode,
          genre: body.genre,
        },
      );
      const userText = `${body.script}\n${this.aiModelService.buildParseThinkingInstruction(body.creationMode)}`;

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
        input: { text: userText },
        systemPrompt,
        // maxTokens 20000（2026-11-07 由 12000 上调）：解析提示词新增「创作模式叠加层」
        // +「剧本类型指引」两块指令，推理模型「思考+正文合计」口径下 12000 容易被吃穿 → JSON 截断
        parameters: { temperature: 0.3, maxTokens: SCRIPT_PARSE_MAX_TOKENS },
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
        return;
      }

      const result = this.aiModelService.parseScriptContent(content);
      await this.deductDramaCredits(
        memberId,
        modelId,
        `drama-parse-script-${Date.now()}`,
        'drama-parse-script',
      );
      // 画风确定性兜底：缺画风要求（无原文且无渲染态锚词）的字段追加 md 原文 + 附带 styleNegatives
      emit({
        type: 'done',
        data: this.stylePreset.applyStyleAssetFallback(
          result as Record<string, any>,
          body.artStyle,
        ),
      });
    } catch (error: any) {
      emit({
        type: 'error',
        message: sanitizeErrorMessage(error?.message || '解析失败'),
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  @Post('review')
  @ApiOperation({
    summary: '校验/修改剧本',
    description:
      'mode=review 时根据故事梗概对剧本进行合理性二次校验审阅，返回审阅报告；' +
      'mode=modify 时按修改要求对当前剧本进行修改，返回修改后的完整剧本；' +
      'mode=audience-review 时按目标受众构建观众 agent 以观众视角审阅，返回观众审阅报告',
  })
  async reviewScript(
    @Body() body: ReviewScriptRequest,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/script/review - 模式: ${body.mode}, 模型: ${body.model}, 剧本长度: ${body.script?.length || 0}`,
    );

    if (body.mode === 'modify' && !body.requirement?.trim()) {
      throw new HttpException('修改要求不能为空', HttpStatus.BAD_REQUEST);
    }
    if (
      body.mode === 'audience-review' &&
      !(body.audiences || []).some((a) => a?.trim())
    ) {
      throw new HttpException('请至少选择一个目标受众群体', HttpStatus.BAD_REQUEST);
    }

    const modelId = body.model || 'deepseek';
    const taskType =
      body.mode === 'modify' ? 'drama-script-modify' : 'drama-script-review';

    // 异步模式：将任务放入队列，返回 jobId
    if (body.async) {
      // Redis 未启用时，回退到同步调用
      if (!this.aiQueue) {
        const result = await this.executeScriptReview(modelId, body);
        return { success: true, data: result };
      }

      const job = await this.aiQueue.add(
        'review-script',
        {
          memberId,
          // 项目ID随任务入队：刷新/关浏览器后 jobs-by-project 凭它找回任务（项目隔离防错配）
          projectId: body.projectId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType,
          },
          modelId,
          mode: body.mode,
          script: body.script,
          summary: body.summary,
          requirement: body.requirement,
          audiences: body.audiences,
          // 创作模式（2026-11-16 补齐）：审阅/修改链按本模式口径判，
          // 此前异步路径没带 ⇒ 模式叠加层回落 drama ⇒ story/mood 项目被套付费短剧标准
          creationMode: body.creationMode,
          // 角色清单：第 15 项「角色清单覆盖检测」的输入（此前异步路径没带 ⇒ 检测整体失效）
          characters: body.characters,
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
            taskType,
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
        data: {
          jobId: job.id,
          status: 'queued',
        },
      } as any;
    }

    const result = await this.executeScriptReview(modelId, body);

    // 同步模式：业务成功后扣减积分
    await this.deductDramaCredits(
      memberId,
      modelId,
      `${taskType}-${Date.now()}`,
      taskType,
    );

    return {
      success: true,
      data: result,
    };
  }

  @Post('complete-characters')
  @ApiOperation({
    summary: '补充缺失角色',
    description:
      '按校验审阅产出的缺失角色清单，基于剧本为每个角色生成完整设定' +
      '（name/gender/age/description/avatarPrompt/imagePrompt，字段规范与剧本解析一致），同步执行',
  })
  async completeCharacters(
    @Body() body: CompleteCharactersRequest,
    @CurrentUser('id') memberId: number,
  ) {
    const modelId = body.model || 'deepseek';
    console.log(
      `[API] POST /api/creator/script/complete-characters - 模型: ${modelId}, 缺失角色数: ${body.missing?.length || 0}`,
    );

    const data = await this.aiModelService.completeMissingCharacters(modelId, {
      script: body.script,
      // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）：补全角色提示词与全片风格一致
      styleGuide:
        this.stylePreset.resolveStyleGuide(
          body.agentType,
          body.subStyle,
          body.artStyle,
        ) || undefined,
      missing: body.missing,
    });

    // 同步轻量调用：成功后扣减积分
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-character-complete-${Date.now()}`,
      'drama-character-complete',
    );

    return {
      success: true,
      data,
    };
  }

  /**
   * 执行校验审阅 / 修改剧本（同步路径与队列处理器共用）
   */
  private async executeScriptReview(
    modelId: string,
    body: ReviewScriptRequest,
  ): Promise<{
    mode: 'review' | 'modify' | 'audience-review';
    report?: string;
    script?: string;
    summary?: string;
    characterSuggestions?: ReturnType<
      AIModelService['extractCharacterSuggestions']
    >;
  }> {
    if (body.mode === 'modify') {
      const { script, summary } = await this.aiModelService.modifyScript(
        modelId,
        {
          script: body.script,
          summary: body.summary,
          requirement: body.requirement!,
          // 创作模式必须透传：修改链按本模式口径改，否则 story/mood 项目会被套用付费短剧规则
          creationMode: body.creationMode,
        },
      );
      // 剧本与故事梗概同步修改：summary 一并返回，由前端同时应用
      return { mode: 'modify', script, summary };
    }
    // audience-review：观众审阅（构建观众 agent 审阅，不提取角色清单建议）
    const isAudienceReview = body.mode === 'audience-review';
    const { report, characterSuggestions } =
      await this.aiModelService.reviewScript(modelId, {
        mode: isAudienceReview ? 'audience-review' : 'review',
        script: body.script,
        summary: body.summary,
        creationMode: body.creationMode,
        audiences: body.audiences,
        characters: isAudienceReview ? undefined : body.characters,
      });
    return {
      mode: isAudienceReview ? 'audience-review' : 'review',
      report,
      characterSuggestions: isAudienceReview ? undefined : characterSuggestions,
    };
  }

  @Post('voice-prompts')
  @ApiOperation({
    summary: '为剧本角色生成 TTS 音色提示词与示例台词',
    description:
      '将角色设定与剧情梗概交给文本模型，返回每个角色的官方格式声音描述（如「28岁的中青年女声，嗓音硬朗有力，带着疲惫沙哑感」）与不少于 6 字的示例台词（参考音频生成用，同步执行）',
  })
  async generateVoicePrompts(
    @Body() body: GenerateVoicePromptsRequest,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/script/voice-prompts - 模型: ${body.model}, 角色数: ${body.characters?.length || 0}`,
    );

    const modelId = body.model || 'deepseek';
    const prompts = await this.aiModelService.generateVoicePrompts(modelId, {
      summary: body.summary,
      characters: body.characters,
    });

    // 同步轻量调用：成功后扣减积分
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-voice-prompt-${Date.now()}`,
      'drama-voice-prompt',
    );

    return {
      success: true,
      data: { prompts },
    };
  }

  @Post('review-assets')
  @ApiOperation({
    summary: '校验/修改资产提示词',
    description:
      'mode=review 时根据剧本对分解产出的角色/场景提示词进行合理性二次校验审阅，返回审阅报告；' +
      'mode=modify 时按修改要求修改提示词，返回需要修改的资产和字段（JSON）',
  })
  async reviewAssets(
    @Body() body: ReviewAssetsRequest,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/script/review-assets - 模式: ${body.mode}, 模型: ${body.model}, 角色数: ${body.characters?.length || 0}, 场景数: ${body.scenes?.length || 0}`,
    );

    if (body.mode === 'modify' && !body.requirement?.trim()) {
      throw new HttpException('修改要求不能为空', HttpStatus.BAD_REQUEST);
    }

    const modelId = body.model || 'deepseek';
    const taskType =
      body.mode === 'modify' ? 'drama-asset-modify' : 'drama-asset-review';

    // 异步模式：将任务放入队列，返回 jobId
    if (body.async) {
      // Redis 未启用时，回退到同步调用
      if (!this.aiQueue) {
        const result = await this.executeAssetReview(modelId, body);
        return { success: true, data: result };
      }

      const job = await this.aiQueue.add(
        'review-assets',
        {
          memberId,
          // 项目ID随任务入队：刷新/关浏览器后 jobs-by-project 凭它找回任务（项目隔离防错配）
          projectId: body.projectId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType,
          },
          modelId,
          mode: body.mode,
          script: body.script,
          characters: body.characters,
          scenes: body.scenes,
          requirement: body.requirement,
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
            taskType,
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
        data: {
          jobId: job.id,
          status: 'queued',
        },
      } as any;
    }

    const result = await this.executeAssetReview(modelId, body);

    // 同步模式：业务成功后扣减积分
    await this.deductDramaCredits(
      memberId,
      modelId,
      `${taskType}-${Date.now()}`,
      taskType,
    );

    return {
      success: true,
      data: result,
    };
  }

  /**
   * 执行资产提示词校验审阅 / 修改（同步路径与队列处理器共用）
   */
  private async executeAssetReview(
    modelId: string,
    body: ReviewAssetsRequest,
  ): Promise<{
    mode: 'review' | 'modify';
    report?: string;
    changes?: {
      characters: {
        name: string;
        imagePrompt?: string;
        avatarPrompt?: string;
        voicePrompt?: string;
      }[];
      scenes: { name: string; imagePrompt?: string }[];
    };
  }> {
    if (body.mode === 'modify') {
      const changes = await this.aiModelService.modifyAssetPrompts(modelId, {
        script: body.script,
        characters: body.characters || [],
        scenes: body.scenes || [],
        requirement: body.requirement!,
      });
      return { mode: 'modify', changes };
    }
    const report = await this.aiModelService.reviewAssetPrompts(modelId, {
      script: body.script,
      characters: body.characters || [],
      scenes: body.scenes || [],
    });
    return { mode: 'review', report };
  }

  @Post('rewrite-prompt')
  @ApiOperation({
    summary: 'AI 改写单条提示词',
    description:
      'Step3 剧本分解卡片「AI改写」：按改写要求 + 分解同源上下文' +
      '（剧本正文/故事背景/人物关系/资产设定/同资产其他提示词/画风契约）' +
      '改写一条提示词，返回改写后的提示词正文（纯文本），同步执行',
  })
  async rewritePrompt(
    @Body() body: RewritePromptRequest,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/script/rewrite-prompt - 模型: ${body.model}, 字段类型: ${body.kind}, 改写要求长度: ${body.requirement?.length || 0}, 原提示词长度: ${body.prompt?.length || 0}`,
    );

    if (!body.requirement?.trim()) {
      throw new HttpException('改写要求不能为空', HttpStatus.BAD_REQUEST);
    }
    const VALID_KINDS = ['avatar', 'fullbody', 'voice', 'scene', 'prop', 'global', 'portrait', 'firstFrame', 'lastFrame', 'firstLastFrameVideo', 'shot'];
    if (!VALID_KINDS.includes(body.kind)) {
      throw new HttpException(
        `不支持的提示词类型: ${body.kind}`,
        HttpStatus.BAD_REQUEST,
      );
    }

    const modelId = body.model || 'deepseek';
    // 风格三要素（step1 选择）→ 视觉风格契约，与剧本分解注入的是同一份
    const styleGuide =
      this.stylePreset.resolveStyleGuide(
        body.agentType,
        body.subStyle,
        body.artStyle,
      ) || undefined;

    // 画风素材要求（2026-11-27 架构）：按字段类型映射素材，取该画风的对应素材 md 正向
    // （头像带头像的、全身带多视图的、形象照带形象照的、场景带场景的、道具带道具的），
    // 注入改写系统提示词——改写结果必须完整保留画风要点（渲染方式与色调锚点词）
    const KIND_TO_STYLE_ASSET: Record<string, string> = {
      avatar: 'avatar',
      fullbody: 'views',
      portrait: 'portrait',
      scene: 'scene',
      prop: 'prop',
    };
    const styleAssetKey = KIND_TO_STYLE_ASSET[body.kind];
    const styleAsset = styleAssetKey
      ? this.stylePreset.resolveStyleAssetTexts(body.artStyle)[styleAssetKey]
      : undefined;

    const prompt = await this.aiModelService.rewritePrompt(modelId, {
      kind: body.kind,
      prompt: body.prompt || '',
      requirement: body.requirement.trim(),
      context: body.context,
      styleGuide,
      styleAsset,
      // 创作模式（2026-11-29 三模式隔离）：分镜 / 首尾帧类字段的改写契约随模式分化；不传按 drama
      creationMode: body.creationMode,
    });

    // 同步轻量调用：成功后扣减积分
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-prompt-rewrite-${Date.now()}`,
      'drama-prompt-rewrite',
    );

    return {
      success: true,
      data: { prompt },
    };
  }

  @Post('review-episodes')
  @ApiOperation({
    summary: '校验/修改片段提示词',
    description:
      'mode=review 时根据剧本对片段生成产出的片段/分镜提示词进行合理性二次校验审阅，返回审阅报告；' +
      'mode=modify 时按修改要求修改提示词，返回需要修改的片段/分镜和字段（JSON）',
  })
  async reviewEpisodes(
    @Body() body: ReviewEpisodesRequest,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/script/review-episodes - 模式: ${body.mode}, 模型: ${body.model}, 片段数: ${body.episodes?.length || 0}`,
    );

    if (body.mode === 'modify' && !body.requirement?.trim()) {
      throw new HttpException('修改要求不能为空', HttpStatus.BAD_REQUEST);
    }

    const modelId = body.model || 'deepseek';
    const taskType =
      body.mode === 'modify' ? 'drama-episode-modify' : 'drama-episode-review';

    // 异步模式：将任务放入队列，返回 jobId
    if (body.async) {
      // Redis 未启用时，回退到同步调用
      if (!this.aiQueue) {
        const result = await this.executeEpisodeReview(modelId, body);
        return { success: true, data: result };
      }

      const job = await this.aiQueue.add(
        'review-episodes',
        {
          memberId,
          // 项目ID随任务入队：刷新/关浏览器后 jobs-by-project 凭它找回任务（项目隔离防错配）
          projectId: body.projectId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType,
          },
          modelId,
          mode: body.mode,
          script: body.script,
          episodes: body.episodes,
          characters: body.characters,
          requirement: body.requirement,
          // 创作模式（可选）：随任务入队，供处理器注入模式叠加层（秒数分配/节奏核对）
          creationMode: body.creationMode,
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
            taskType,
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
        data: {
          jobId: job.id,
          status: 'queued',
        },
      } as any;
    }

    const result = await this.executeEpisodeReview(modelId, body);

    // 同步模式：业务成功后扣减积分
    await this.deductDramaCredits(
      memberId,
      modelId,
      `${taskType}-${Date.now()}`,
      taskType,
    );

    return {
      success: true,
      data: result,
    };
  }

  @Post('review-episodes-stream')
  @ApiOperation({
    summary: '流式校验/修改片段提示词（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 reasoning: true 的深度思考模型：审阅/修改的思考过程逐事件下发，' +
      '结束后下发结果（review 返回报告 report，modify 返回提示词修改 changes JSON）。' +
      '事件格式同 review-stream，终止符 data: [DONE]',
  })
  async reviewEpisodesStream(
    @Body() body: ReviewEpisodesRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/script/review-episodes-stream - 模式: ${body.mode}, 模型: ${body.model}, 片段数: ${body.episodes?.length || 0}`,
    );
    this.writeSseHeaders(res);
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      if (body.mode === 'modify' && !body.requirement?.trim()) {
        emit({ type: 'error', message: '修改要求不能为空' });
        return;
      }
      const modelId = body.model || 'deepseek';
      if (!this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: `模型 ${modelId} 不支持深度思考，请选择推理模型或使用普通校验`,
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      const { systemPrompt, userText } =
        this.aiModelService.buildEpisodeReviewPrompt(modelId, body.mode, {
          script: body.script,
          episodes: body.episodes || [],
          characters: body.characters,
          requirement: body.requirement,
          creationMode: body.creationMode,
        });
      // 深度思考引导仅对推理模型的流式调用附加
      const fullUserText = `${userText}\n${this.aiModelService.buildReviewThinkingInstruction(body.mode === 'modify' ? 'episode-modify' : 'episode-review', body.creationMode)}`;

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
        input: { text: fullUserText },
        systemPrompt,
        // maxTokens 32000：与同步 modify 路径对齐，「增加片段」类要求需输出完整新片段 JSON
        parameters: { temperature: 0.5, maxTokens: 32000 },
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
      } else if (body.mode === 'review') {
        await this.deductDramaCredits(
          memberId,
          modelId,
          `drama-episode-review-${Date.now()}`,
          'drama-episode-review',
        );
        emit({ type: 'done', mode: 'review', report: content });
      } else {
        // 截断 JSON 接入修复管线（与片段生成路径同源）：半截 changes 从
        // 「解析失败零结果」变「部分结果 + truncated 标记」——消费方是勾选确认制
        // UI（用户逐条核对后才 apply），部分结果天然安全
        const stats: JsonRepairStats = { truncated: false, strategy: '' };
        let parsed: any = null;
        let repair: { truncated: boolean; strategy: string } | undefined;
        const jsonString = extractJsonString(content);
        try {
          parsed = jsonString ? JSON.parse(jsonString) : null;
        } catch {
          parsed = null;
        }
        if (!parsed) {
          const repairedJson = tryRepairIncompleteJson(content, stats);
          if (repairedJson) {
            try {
              parsed = JSON.parse(repairedJson);
              if (stats.truncated) {
                repair = { truncated: true, strategy: stats.strategy };
                console.warn(
                  `[script/review-episodes-stream] modify 输出截断经修复 strategy=${stats.strategy}`,
                );
              }
            } catch {
              parsed = null;
            }
          }
        }
        if (!parsed) {
          emit({ type: 'error', message: '模型未返回有效 JSON' });
          return;
        }
        await this.deductDramaCredits(
          memberId,
          modelId,
          `drama-episode-modify-${Date.now()}`,
          'drama-episode-modify',
        );
        emit({
          type: 'done',
          mode: 'modify',
          changes: {
            episodes: Array.isArray(parsed.episodes) ? parsed.episodes : [],
          },
          ...(repair ? { truncated: true, repairStrategy: repair.strategy } : {}),
        });
      }
    } catch (error: any) {
      emit({
        type: 'error',
        message: sanitizeErrorMessage(error?.message || '执行失败'),
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  /**
   * 执行片段提示词校验审阅 / 修改（同步路径与队列处理器共用）
   */
  private async executeEpisodeReview(
    modelId: string,
    body: ReviewEpisodesRequest,
  ): Promise<{
    mode: 'review' | 'modify';
    report?: string;
    changes?: {
      episodes: {
        id: string;
        videoPrompt?: string;
        firstFramePrompt?: string;
        lastFramePrompt?: string;
        firstLastFrameVideoPrompt?: string;
        shots?: { id: string; prompt?: string; referencePrompt?: string }[];
      }[];
    };
  }> {
    if (body.mode === 'modify') {
      const changes = await this.aiModelService.modifyEpisodePrompts(modelId, {
        script: body.script,
        episodes: body.episodes || [],
        characters: body.characters,
        requirement: body.requirement!,
        creationMode: body.creationMode,
      });
      return { mode: 'modify', changes };
    }
    const report = await this.aiModelService.reviewEpisodePrompts(modelId, {
      script: body.script,
      episodes: body.episodes || [],
      characters: body.characters,
      creationMode: body.creationMode,
    });
    return { mode: 'review', report };
  }

  @Get('hot')
  @ApiOperation({
    summary: '获取热门剧本',
    description: '获取热门剧本列表，用于推荐给用户',
  })
  @ApiResponse({
    status: 200,
    description: '成功获取热门剧本列表',
    type: HotScriptsResponse,
  })
  async getHotScripts(
    @Query('subStyle') subStyle?: string,
  ): Promise<HotScriptsResponse> {
    console.log(
      `[API] GET /api/creator/script/hot - 获取热门剧本列表, subStyle: ${subStyle || 'default'}`,
    );

    // 从 agent-types.json 中读取热门剧本数据（避免与 hot-scripts.json 重复维护）
    let hotScripts: any[] = [];

    try {
      const agentTypes: any[] = this.getAgentTypesFromCache();

      // 在所有 agent type 的 subStyles 中查找匹配的 subStyle
      let found = false;
      for (const agentType of agentTypes) {
        if (agentType.subStyles && Array.isArray(agentType.subStyles)) {
          const matchedSubStyle = agentType.subStyles.find(
            (s: any) => s.id === subStyle,
          );
          if (matchedSubStyle?.hotScripts) {
            hotScripts = matchedSubStyle.hotScripts;
            found = true;
            break;
          }
        }
      }

      // 如果没有匹配到，使用第一个 agent type 的第一个 subStyle 作为默认
      if (!found) {
        const firstAgent = agentTypes[0];
        if (firstAgent?.subStyles?.[0]?.hotScripts) {
          hotScripts = firstAgent.subStyles[0].hotScripts;
        }
      }
    } catch (error) {
      console.error('[API] 读取热门剧本文件失败:', error);
      // 如果读取失败，使用默认数据
      hotScripts = [
        {
          title: '都市悬疑爱情故事',
          content: '一位年轻女记者与成功企业家之间的悬疑爱情故事...',
          clicks: 123,
        },
        {
          title: '科幻时空穿越',
          content: '未来科学家意外穿越到古代，改变历史进程...',
          clicks: 89,
        },
        {
          title: '校园青春励志',
          content: '高中生克服困难，最终实现梦想的温馨故事...',
          clicks: 56,
        },
      ];
    }

    return {
      success: true,
      data: { items: hotScripts },
    };
  }

  @Get('agent-types')
  @ApiOperation({
    summary: '获取电影风格列表',
    description: '获取可用的电影风格（智能体类型）列表',
  })
  @ApiResponse({
    status: 200,
    description: '成功获取电影风格列表',
    type: AgentTypesResponse,
  })
  async getAgentTypes(): Promise<AgentTypesResponse> {
    console.log('[API] GET /api/creator/script/agent-types - 获取电影风格列表');

    const agentTypes = this.getAgentTypesFromCache();
    // 2026-11-27 架构：artStyleCategories 下发退役（画风素材提示词已迁 md，经 art-style-prompts 端点）
    return {
      success: true,
      data: { items: agentTypes },
    };
  }


  @Get('skills')
  @ApiOperation({
    summary: '获取AI技能列表',
    description: '获取可用的AI技能列表',
  })
  @ApiResponse({
    status: 200,
    description: '成功获取AI技能列表',
    type: SkillsResponse,
  })
  async getSkills(): Promise<SkillsResponse> {
    console.log('[API] GET /api/creator/script/skills - 获取AI技能列表');

    const skills = this.getSkillsFromCache();

    return {
      success: true,
      data: { items: skills },
    };
  }

  @Get('genres')
  @ApiOperation({
    summary: '获取剧本类型列表',
    description:
      '获取可用的剧本类型列表（含各类型专属创作指引），用于步骤1选择剧本类型。' +
      '可选 creationMode（drama/story/mood）：按创作模式返回各自的题材库，缺省 drama',
  })
  @ApiQuery({
    name: 'creationMode',
    required: false,
    description: '创作模式（drama 付费短剧 / story 电影叙事 / mood 氛围影像），缺省 drama',
  })
  async getGenres(@Query('creationMode') creationMode?: string) {
    const presetRoot = resolvePresetRoot(creationMode);
    console.log(
      `[API] GET /api/creator/script/genres - 获取剧本类型列表 (mode=${creationMode || 'drama'} → presets/${presetRoot})`,
    );

    const genres = this.getGenresFromCache(creationMode);

    return {
      success: true,
      data: { items: genres },
    };
  }

  @Get('development-directions')
  @ApiOperation({
    summary: '获取分集发展方向预设',
    description:
      '获取分集发展方向分类及选项（用于步骤1选择故事方向）。' +
      '可选 creationMode（drama/story/mood）：按创作模式返回各自的方向预设，缺省 drama',
  })
  @ApiQuery({
    name: 'creationMode',
    required: false,
    description: '创作模式（drama 付费短剧 / story 电影叙事 / mood 氛围影像），缺省 drama',
  })
  async getDevelopmentDirections(@Query('creationMode') creationMode?: string) {
    const presetRoot = resolvePresetRoot(creationMode);
    console.log(
      `[API] GET /api/creator/script/development-directions - 获取分集发展方向预设 (mode=${creationMode || 'drama'} → presets/${presetRoot})`,
    );

    const data = await this.presetService.readPresetFile(
      presetRoot,
      'development-directions.json',
    );

    return {
      success: true,
      data,
    };
  }

  @Post('fuse-style')
  @ApiOperation({
    summary: '融合画风要求到提示词（2026-11-27 三层架构「融入画风」按钮）',
    description:
      '把对应素材的画风要求融入当前提示词：事实描述原样保留，画风要点完整落在描述对象上。' +
      '前端「融入画风」按钮调用；融合后由前端确认写回（可撤销），后端不做任何存储。',
  })
  async fuseStyle(@Body() body: FuseStyleRequest) {
    console.log(
      `[API] POST /api/creator/script/fuse-style - 提示词 ${body.prompt.length}字 + 画风 ${body.stylePrompt.length}字`,
    );
    let fused = await this.aiModelService.fuseStylePrompt(
      body.model || 'deepseek',
      { prompt: body.prompt, stylePrompt: body.stylePrompt },
    );
    // 确定性兜底②（2026-11-27 三轮核查）：LLM 可能只复述原文/漏写画风——
    // 以该画风渲染态锚词校验，缺锚词则机械追加，保证「融合后」必然带画风
    // 原文已含该画风锚词 ⇒ 不追加（幂等；防「原文+画风」重复）
    if (
      body.artStyle &&
      !this.stylePreset.hasStyleAnchor(fused, body.artStyle) &&
      !this.stylePreset.hasStyleAnchor(body.prompt, body.artStyle)
    ) {
      console.warn(
        `[API] fuse-style 融合结果缺渲染态锚词（artStyle=${body.artStyle}），已机械追加画风`,
      );
      fused = `${body.prompt.trim()}，${body.stylePrompt.trim()}`;
    }
    return { success: true, data: { fused } };
  }

  @Get('art-style-prompts')
  @ApiOperation({
    summary: '获取画风的分素材提示词（2026-11-27 架构）',
    description:
      '返回该画风 6 份素材 md（avatar/views/portrait/scene/prop/video）的正向与负向内容。' +
      '前端用途：①提示词预览按层高亮；②构图规则/视频画风描述可编辑层的默认值；③融合按钮的画风来源。' +
      '剧本分解在后端注入同样的 5 份（不含 video），大模型把画风写入返回的提示词字段。',
  })
  @ApiQuery({ name: 'artStyle', required: true, description: '画风 id' })
  getArtStylePrompts(@Query('artStyle') artStyle: string) {
    console.log(
      `[API] GET /api/creator/script/art-style-prompts - 画风素材提示词: ${artStyle}`,
    );
    const prompts = this.stylePreset.resolveArtStylePrompts(artStyle || '');
    return {
      success: true,
      data: { artStyle: artStyle || '', assets: prompts },
    };
  }
}


/**
 * agent-types.json 读取失败时的兜底数据。
 *
 * ⚠️ 必须是**全部 11 个一级分类**（不能只给两项）：step1 的电影风格/子风格/画风
 * 选择器都靠这份数据渲染，残缺数组会让用户看到「只剩两个风格」的诡异界面，
 * 且因为进程内缓存，不重启后端就一直错着（2026-11-23 用户实测）。
 */
const AGENT_TYPES_FALLBACK: any[] = [
  { id: 'realism', name: '写实主义', icon: '📷', description: '贴近现实生活，真实细腻的叙事风格', promptHint: '写实风格，真实感强，细腻描写日常生活细节', subStyles: [], artStyles: [] },
  { id: 'naturalism', name: '自然主义', icon: '🌿', description: '人与自然的关系，强调环境对人的塑造', promptHint: '自然主义风格，注重环境描写，客观呈现现实', subStyles: [], artStyles: [] },
  { id: 'romanticism', name: '浪漫主义', icon: '💕', description: '强调情感与想象，追求理想化的美感', promptHint: '浪漫主义风格，情感充沛，理想化的情感表达', subStyles: [], artStyles: [] },
  { id: 'surrealism', name: '超现实主义', icon: '🌀', description: '超越现实的想象，梦境般的视觉呈现', promptHint: '超现实风格，梦境逻辑，象征隐喻，打破常规叙事', subStyles: [], artStyles: [] },
  { id: 'noir', name: '黑色电影', icon: '🎭', description: '阴暗风格，道德模糊，犯罪与阴谋交织', promptHint: '黑色电影风格，阴暗光影，高对比度，道德灰暗地带，都市罪恶', subStyles: [], artStyles: [] },
  { id: 'sci_fi', name: '科幻风格', icon: '🛸', description: '未来科技与科幻想象', promptHint: '科幻风格，未来科技质感，冷调光影与金属材质', subStyles: [], artStyles: [] },
  { id: 'thriller', name: '惊悚悬疑', icon: '🔦', description: '紧张压迫的悬疑氛围', promptHint: '惊悚悬疑风格，低调照明与压迫构图、不安感', subStyles: [], artStyles: [] },
  { id: 'comedy', name: '喜剧风格', icon: '😄', description: '轻松诙谐的喜剧表达', promptHint: '喜剧风格，明亮饱和的色彩，夸张而有趣', subStyles: [], artStyles: [] },
  { id: 'historical', name: '历史风格', icon: '🏯', description: '历史年代与考据质感', promptHint: '历史风格，年代考据，服饰与建筑形制严谨', subStyles: [], artStyles: [] },
  { id: 'anime', name: '动漫风格', icon: '✨', description: '动漫与二次元的视觉语言', promptHint: '动漫风格，明亮色彩，线条与色块的渲染语言', subStyles: [], artStyles: [] },
  { id: 'anthropomorphic', name: '动物拟人', icon: '🦊', description: '动物角色的拟人化表达', promptHint: '动物拟人风格，拟人化造型与物种特征结合', subStyles: [], artStyles: [] },
];
