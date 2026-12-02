import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Optional,
  HttpException,
  HttpStatus,
  Res,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { Roles } from '@core/common/decorators/roles.decorator';
import { CreatorDramaEpisodeEntity } from '@/modules/workspace/project-sync/entities/creator-drama-episode.entity';
import { CreatorEpisodeDataEntity } from '@/modules/workspace/project-sync/entities/creator-episode-data.entity';
import { CreatorInstantProjectEntity } from '@/modules/workspace/project-sync/entities/creator-instant-project.entity';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { randomUUID } from 'crypto';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import {
  AIModelService,
  EPISODE_GENERATION_MAX_TOKENS,
} from '@/shared/ai/application/ai-model.service';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import {
  GenerateEpisodeRequest,
  GenerateEpisodeResponse,
  GenerateVideoRequest,
  GenerateVideoResponse,
  GenerateFrameImageRequest,
  GenerateFrameImageResponse,
  GenerateVideoWithFramesRequest,
  GenerateVideoWithFramesResponse,
  GenerateVideoWithReferencesRequest,
  GenerateVideoWithReferencesResponse,
  MinimaxH3IrPreprocessRequest,
  MinimaxH3IrCacheCheckRequest,
  ComposeEpisodeVideosRequest,
  RegenerateEpisodeShotsRequest,
  GenerateEpisodeSynopsisRequest,
} from '../../application/dto/episode.dto';
import { EpisodesService } from '../../application/services/episodes.service';
import { VideoComposeService } from '@/shared/video-compose/video-compose.service';
import { VideoProcessingService } from '@/shared/processing/video/video-processing.service';
import { ImageProcessingService } from '@/shared/processing/image/image-processing.service';
import { TextProcessingService } from '@/shared/processing/text/text-processing.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { PollingMode } from '@/shared/ai/domain/types/task-status.enum';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { VIDEO_JOB_MAX_POLL_WAKES } from '@/shared/ai/processors/ai-job.processor';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';
import { CreatorLlmTaskService } from '@/shared/task-history/creator-llm-task.service';
import { MinimaxH3IrService } from '@/shared/providers/comfyui/minimaxh3-ir.service';
import type { IrImportRow } from '@/shared/providers/comfyui/minimaxh3-ir.service';
import { PromptLoaderService } from '@/shared/ai/application/services/prompt-loader.service';
import { StylePresetService } from '@/shared/application/services/style-preset.service';
// 三模式提示词路由（2026-11-29）：预览链路与真实生成同源解析
import { resolvePromptType } from '@/shared/ai/prompt-type.registry';

/** uuid 字面量：片段 id / 项目 id 恒为 uuid，不是 uuid 的直接判为不属于当前会员，不必查库 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('api/creator/episode')
@ApiTags('episodes')
export class EpisodesController {
  constructor(
    private readonly episodesService: EpisodesService,
    private readonly modelRouterService: ModelRouterService,
    private readonly aiModelService: AIModelService,
    private readonly videoProcessingService: VideoProcessingService,
    private readonly imageProcessingService: ImageProcessingService,
    private readonly textProcessingService: TextProcessingService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly modelConfigService: ModelConfigService,
    private readonly costPolicy: CostPolicy,
    private readonly utilsService: AiGenerationUtilsService,
    private readonly llmTaskService: CreatorLlmTaskService,
    private readonly minimaxH3Ir: MinimaxH3IrService,
    private readonly videoComposeService: VideoComposeService,
    private readonly promptLoader: PromptLoaderService,
    private readonly stylePreset: StylePresetService,
    @InjectRepository(CreatorDramaEpisodeEntity)
    private readonly dramaEpisodeRepo: Repository<CreatorDramaEpisodeEntity>,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  /**
   * 登录隔离：当前会员名下、且出现在入参里的 drama 片段 id 集合。
   *
   * ⚠️ 片段 id 存在哪（2026-11-26 修复——此前查错表，本人请求也全部 404）：
   * 本 controller 路径里的 `:id` 是**前端片段 id**（分集数据的 `episodes[i].id`，也是 IR 表的 episode_id），
   * 它只存在于 `creator_drama_scene_data.data->>'id'`：
   *   - `creator_drama_episodes` 是**分集**表（project_id + episode_number 唯一），不是片段；
   *   - `creator_drama_scenes.id` / `creator_drama_scene_data.episode_id` 是另一个由库生成的行 id，
   *     与前端片段 id 无关。
   * 非 uuid 的 id 不必查库（片段 id 恒为 uuid），直接视为不属于当前会员。
   *
   * 性能：data 列是 json（不是 jsonb），`->>` 要逐行解析，无法走表达式索引；只按 member_id 索引收敛。
   * 单会员行数很多时一次约几十毫秒（dev 实测 1565 行 ≈ 63ms），与入参 id 个数无关。
   */
  private async findOwnedDramaEpisodeIds(
    episodeIds: Array<string | undefined | null>,
    memberId: number,
  ): Promise<Set<string>> {
    const uuids = Array.from(
      new Set(
        episodeIds.filter(
          (v): v is string => typeof v === 'string' && !!v && UUID_RE.test(v),
        ),
      ),
    );
    if (uuids.length === 0) return new Set();
    // 不新增构造参数（既有 spec 按位置传参构造本 controller）：
    // 该实体已在 project-sync / upload 模块注册，经已有仓储的 manager 取仓库即可。
    const rows = await this.dramaEpisodeRepo.manager
      .getRepository(CreatorEpisodeDataEntity)
      .createQueryBuilder('sd')
      .select("sd.data->>'id'", 'eid')
      .where('sd.member_id = :memberId', { memberId })
      .andWhere("sd.data->>'id' IN (:...uuids)", { uuids })
      .getRawMany<{ eid: string | null }>();
    return new Set(rows.map((r) => r.eid).filter((v): v is string => !!v));
  }

  /**
   * 登录隔离：IR 系列接口的 `:id` 必须是当前登录会员的 drama 片段。
   * 非本人的一律按「不存在」返回（404），不区分「无权」与「不存在」，避免通过响应差异枚举他人 id。
   */
  private async assertEpisodeOwned(
    episodeId: string | undefined | null,
    memberId: number,
  ): Promise<void> {
    if (!episodeId) return; // 可选路径：无 id 的调用交由后续逻辑自行报错
    const owned = await this.findOwnedDramaEpisodeIds([episodeId], memberId);
    if (!owned.has(episodeId)) throw new NotFoundException('分集不存在');
  }

  /**
   * 登录隔离：批量校验片段归属（一次查询）。
   * 任一 id 不属于当前会员 → 整批 404（与单条口径一致）。
   * id 列表中的空值先过滤；重复 id 去重后逐个比对命中。
   */
  private async assertEpisodesOwned(
    episodeIds: Array<string | undefined | null>,
    memberId: number,
  ): Promise<void> {
    const ids = Array.from(
      new Set(episodeIds.filter((v): v is string => typeof v === 'string' && !!v)),
    );
    if (ids.length === 0) return;
    const owned = await this.findOwnedDramaEpisodeIds(ids, memberId);
    // 同一个片段 id 可能对应多行（实测存量里有 1 例），所以不能拿「行数 == id 数」判命中
    if (ids.some((id) => !owned.has(id))) {
      throw new NotFoundException('分集不存在');
    }
  }

  /**
   * 登录隔离：视频任务查询 / 取消接口的 `:id`。
   * 它与 IR 系列不同——调用方有两种，必须都认，否则本人请求也会 404：
   *   - drama（creator PC / pilot）：传**片段 id**；
   *   - instant（即时创作）：把**项目 id**当 `:id` 传
   *     （instant/hooks/useInstantVideoGeneration.ts、useInstantTaskRecovery.ts）。
   * 先查项目表（主键索引，远快于片段表的 JSON 逐行解析），再查片段表。
   */
  private async assertVideoTaskContextOwned(
    id: string | undefined | null,
    memberId: number,
  ): Promise<void> {
    if (!id || !UUID_RE.test(id)) throw new NotFoundException('分集不存在');
    const manager = this.dramaEpisodeRepo.manager;
    const instantProject = await manager
      .getRepository(CreatorInstantProjectEntity)
      .findOne({ where: { id, member_id: memberId }, select: ['id'] });
    if (instantProject) return;
    const owned = await this.findOwnedDramaEpisodeIds([id], memberId);
    if (!owned.has(id)) throw new NotFoundException('分集不存在');
  }

  // 委托给 utilsService 的快捷方法
  private maskApiKey(value: string): string {
    return this.utilsService.maskApiKey(value);
  }
  private getDefaultTextModelId(): string {
    return this.modelMetadataService.getDefaultModelId('text') || '';
  }
  private getDefaultImageModelId(): string {
    return this.utilsService.getDefaultImageModelId();
  }
  private getDefaultVideoModelId(): string {
    return this.utilsService.getDefaultVideoModelId();
  }
  private resolveModelProvider(modelId: string): string {
    return this.utilsService.resolveModelProvider(modelId);
  }

  /**
   * Drama 任务积分扣减辅助方法（支持 extra 参数）
   * 注意：同步模式下积分扣减失败会抛出异常，避免任务已执行但积分未扣除
   */
  private async deductDramaCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
    extra?: { duration?: number; resolution?: string },
  ): Promise<void> {
    if (!memberId) return;
    const provider = this.resolveModelProvider(modelId);
    await this.costPolicy.deduct({
      userId: memberId,
      provider,
      variantId: modelId,
      taskId,
      taskType,
      extra,
    });
  }

  /**
   * 检查同一片段是否已有在途的视频生成任务，有则 429 拦截。
   *
   * 防重事实源分两层（llm_tasks 行只是展示载体，不单独作判据）：
   * ① Bull 在途 job（active/waiting/delayed）——frames/references 延迟自轮询全程覆盖；
   * ② running 行携带的远端 taskId → 查厂商真实状态——覆盖简版 generate-video
   *   （CLIENT_SIDE：Bull job 提交后立即 completed，远端在途期间 Bull 无 job），
   *   以及 Bull job discard（提交穷尽/轮询超时）后远端仍在跑的任务。
   *
   * 历史教训（2026-11-03 行#3586 实锤）：旧实现「先查 running 行 → 交叉核验 Bull，
   * 无 job 则判陈旧行置 cancelled 放行」必然误杀——前端提交时序是
   * 「先 POST /llm-tasks 建 running 行，再调本接口」，行创建时 Bull 必然还没有 job，
   * 于是每次新提交都把**自己刚创建的行**判为陈旧行取消（实测创建后 54ms 被自杀）。
   * 后果：① 刷新后历史水合误显示「已取消」；② 行被误杀后防重整体跳过 → 双任务。
   * 因此本函数绝不修改行状态（无"陈旧行自愈"），只做核验与 429。
   */
  private async checkDuplicateVideoTask(
    memberId: number,
    episodeId: string,
  ): Promise<void> {
    // ① Bull 在途核验：有在途 job 则任务必在排队/生成，终态后自然允许重新生成；
    // delayed 自轮询 job 跨重启存活，重启后防重仍有效
    if (this.aiQueue) {
      try {
        const jobs = await this.aiQueue.getJobs([
          'active',
          'waiting',
          'delayed',
        ]);
        const liveJob = jobs.find(
          (j) =>
            j?.data?.episodeId === episodeId &&
            Number(j?.data?.memberId) === Number(memberId) &&
            String(j?.name || '').startsWith('generate-video'),
        );
        if (liveJob) {
          console.log(
            `[checkDuplicateVideoTask] episode=${episodeId} 命中在途 Bull job=${liveJob.id} name=${liveJob.name} → 429 拦截重复提交`,
          );
          throw new HttpException(
            '该片段已有视频生成任务在运行，请等待完成后再试',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      } catch (e) {
        if (e instanceof HttpException) throw e;
        // Bull 查询失败（Redis 瞬态抖动）：放行继续走②远端核验。此时 aiQueue.add
        // 同样会失败，不会产生双任务；拦截只会用 429 误导用户
        console.warn(
          `[checkDuplicateVideoTask] Bull 在途核验失败,继续远端核验 episode=${episodeId}: ${e?.message}`,
        );
      }
    }

    // ② running 行携带远端 taskId → 查厂商真实状态（简版 CLIENT_SIDE 唯一可靠判据）
    const existingTask = await this.llmTaskService.findRunningTaskBySubId(
      memberId,
      episodeId,
      'episode-video',
    );
    if (!existingTask) return;
    const req = (existingTask.request_data ?? {}) as Record<string, unknown>;
    const remoteTaskId = (req.videoTaskId || req.taskId) as string | undefined;
    if (remoteTaskId && existingTask.model_id) {
      try {
        // 10s 硬超时：防重不能拖住提交；底层查询迟到 settle 全程消费防 unhandledRejection。
        // 注：queryTaskStatus 在完成态会触发产物转存（幂等），属有益副作用——
        // 旧任务已完成时顺带完成转存，前端恢复链更容易结算
        const query = this.videoProcessingService.queryTaskStatus(
          remoteTaskId,
          existingTask.model_id,
          memberId,
        );
        // 超时后底层查询迟到 settle 全程消费，防 unhandledRejection
        query.catch(() => {});
        const remote = await Promise.race([
          query,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('远端状态查询 10s 超时')), 10_000),
          ),
        ]);
        const status = String((remote as any)?.status || '');
        if (status === 'pending' || status === 'running') {
          console.log(
            `[checkDuplicateVideoTask] episode=${episodeId} 行#${existingTask.id} 远端 taskId=${remoteTaskId} 仍在执行(status=${status}) → 429 拦截重复提交`,
          );
          throw new HttpException(
            '该片段已有视频生成任务在运行，请等待完成后再试',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        console.log(
          `[checkDuplicateVideoTask] episode=${episodeId} 行#${existingTask.id} 远端 taskId=${remoteTaskId} 已终态(status=${status || '未知'}) → 放行重新生成`,
        );
        return;
      } catch (e) {
        if (e instanceof HttpException) throw e;
        // 远端查询失败（厂商瞬态/模型已下线）：放行，不用防重把用户拦死
        console.warn(
          `[checkDuplicateVideoTask] 远端状态核验失败,放行 episode=${episodeId} taskId=${remoteTaskId}: ${e?.message}`,
        );
        return;
      }
    }

    // ③ 行无远端 taskId：有 Bull 时 Bull 已是事实源，一律放行
    // （本次提交自己刚建的行 / 历史遗留 running 行都不拦截、不取消）
    if (this.aiQueue) return;

    // 无队列环境（REDIS_ENABLED=false，CLIENT_SIDE）：提交在途（IR/取料阶段）时
    // 行 running 无 taskId，只能按时间窗区分「自己刚建的行」与「他设备提交在途」：
    // <120s 放行（自己）；120s~30min 429（他设备在途）；>30min 放行（陈旧行不拦死）
    const ageMs = Date.now() - new Date(existingTask.created_at).getTime();
    if (ageMs < 120_000 || ageMs > 30 * 60_000) {
      console.log(
        `[checkDuplicateVideoTask] 无队列模式: 行#${existingTask.id} 无远端 taskId,行龄 ${Math.round(ageMs / 1000)}s,放行 episode=${episodeId}`,
      );
      return;
    }
    throw new HttpException(
      '该片段已有视频生成任务在运行，请等待完成后再试',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * 片段生成的正文 token 预算：EPISODE_GENERATION_MAX_TOKENS（6 拍 × 12k）
   * 再按该模型的正文预算收紧（maxOutputTokens − 推理缓冲），
   * 避免给 32k/65k 小上限模型下发越界预算触发适配器 capping。
   * 预览与真实请求共用本方法，保证两边预算一致。
   */
  private resolveEpisodeContentMaxTokens(modelId: string): number {
    const modelBudget =
      this.modelConfigService.getVariantOutputTokenBudget(modelId);
    return modelBudget && modelBudget > 0
      ? Math.min(EPISODE_GENERATION_MAX_TOKENS, modelBudget)
      : EPISODE_GENERATION_MAX_TOKENS;
  }

  @Post('generate')
  @ApiOperation({
    summary: '生成片段',
    description:
      '根据剧本和角色列表，使用大模型智能生成视频片段。返回的分镜提示词中角色名会替换为带头像的<role>标记，场景名会替换为带图片的<scene>标记。',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成片段',
    type: GenerateEpisodeResponse,
  })
  async generateEpisode(
    @Body() body: GenerateEpisodeRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateEpisodeResponse> {
    // Preview 模式：返回请求预览信息
    if (body.preview) {
      const modelId = body.model || this.getDefaultTextModelId();

      // 格式化角色和场景列表，与真实生成逻辑保持一致
      const charactersText =
        body.characters && body.characters.length > 0
          ? body.characters
              .map((c) => `- ${c.name}: ${c.description || '暂无描述'}`)
              .join('\n')
          : '暂无角色信息';
      const scenesText =
        body.scenes && body.scenes.length > 0
          ? body.scenes
              .map((s) => `- ${s.name}: ${s.description || '暂无描述'}`)
              .join('\n')
          : '暂无场景信息';
      const propsText =
        body.props && body.props.length > 0
          ? body.props
              .map((p) => `- ${p.name}: ${p.description || '暂无描述'}`)
              .join('\n')
          : '暂无道具信息';

      // 加载并渲染片段生成提示词模板，使预览与真实请求一致
      // episodeModeGuide 必须渲染：该占位符不在 {{#if}} 块内，缺失时会字面残留在预览文本里，
      // 且 preview body 已带 creationMode，注入真实叠加层让预览与真实 systemPrompt 结构一致
      // 连续性锚点（2026-11-07）：与真实生成同源——此前 preview 未传，
      // 预览里「上集结尾状态」整块消失，用户看到的规则比真实生成少一块
      const previousEndingState =
        await this.episodesService.getPreviousEndingState(
          memberId,
          body.projectId,
          body.episodeNumber,
        );
      // 三模式隔离（2026-11-29）：story→cinema / mood→atmosphere，缺省/未知仍为 drama（存量预览逐字不变）
      const previewPromptType = resolvePromptType('drama/episode-generation', body.creationMode);
      let systemPrompt = this.textProcessingService.loadPromptTemplate(
        previewPromptType,
        {
          script: body.script,
          characters: charactersText,
          scenes: scenesText,
          props: propsText,
          episodeModeGuide:
            this.promptLoader.loadEpisodeModeOverlay(body.creationMode),
          // 剧本类型指引（题材）：与真实生成同源，空串时 {{#if}} 块整体移除
          genreGuide: this.promptLoader.loadGenreGuide(body.genre),
          // 视觉风格契约（step1 电影风格/子风格/画风）：与真实生成同源解析，保证 preview 结构一致
          styleGuide: this.stylePreset.resolveStyleGuide(
            body.agentType,
            body.subStyle,
            body.artStyle,
          ),
          // 项目画幅（2026-11-06 画幅镜头合同）：与真实生成同源，
          // 否则预览里的分镜运镜与真实生成会不一致
          // （2026-11-29 三模式隔离：creationMode 一并传入，TextProcessingService 据此按模式取画幅合同）
          aspectRatio: body.aspectRatio,
          creationMode: body.creationMode,
          // 上集结尾状态 + 事件分桶（2026-11-07）：与真实生成同源，
          // 否则预览里「连续性锚点」「事件密度防火墙」两块规则整块消失
          previousEndingState,
          eventBuckets: body.episodeOutline || '',
        },
        modelId,
      );
      // 模板加载失败时使用兜底提示词，确保 preview 仍可展示
      if (!systemPrompt) {
        systemPrompt =
          `你是一个专业的短剧分镜编剧。请根据给定剧本、角色和场景信息，将完整故事改编为多个视频片段，并以 JSON 格式返回 episodes 数组。\n\n剧本：\n{{script}}\n\n角色：\n{{characters}}\n\n场景：\n{{scenes}}`
            .replace('{{script}}', body.script || '')
            .replace('{{characters}}', charactersText)
            .replace('{{scenes}}', scenesText);
      }

      // 构建片段生成的预览请求（预算与真实生成同源：模型正文预算内取 EPISODE_GENERATION_MAX_TOKENS）
      const preview = this.textProcessingService.buildPreview(modelId, {
        input: `剧本：\n${body.script}`,
        systemPrompt,
        parameters: {
          temperature: 0.7,
          maxTokens: this.resolveEpisodeContentMaxTokens(modelId),
        },
      });

      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/episode/generate',
              body: {
                script:
                  body.script?.substring(0, 200) +
                  (body.script?.length > 200 ? '...' : ''),
                characters: body.characters?.map((c) => ({
                  id: c.id,
                  name: c.name,
                })),
                scenes: body.scenes?.map((s) => ({ id: s.id, name: s.name })),
                model: body.model,
              },
            },
            remote: preview,
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.episodesService.generateEpisode(body, memberId);
      }
      const modelId = body.model || this.getDefaultTextModelId();
      const job = await this.aiQueue.add(
        'generate-episode',
        {
          // 整包透传 DTO（2026-11-06 结构性修复）：
          // processor 会**重建请求体**再调 episodesService，此前这里是手挑字段，
          // 已经连续丢过三个（creationMode → 异步静默回退 drama 叠加层；
          // agentType/subStyle/artStyle → 异步丢失视觉风格契约；
          // aspectRatio → 异步拿不到画幅镜头合同，实测请求带了 21:9、
          // 提示词里却没有画幅规则，分镜全写成近景+固定镜头）。
          // 改成整包透传后，DTO 里新增的字段不再需要在这里手工登记一遍。
          ...body,
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-episode',
          },
          projectType: 'drama',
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
            taskType: 'drama-episode',
          });
        } catch (creditError: any) {
          // 尝试移除 job，但如果失败不阻塞流程（job可能已处理完成）
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.generateEpisode(body, memberId);

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultTextModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-episode-${Date.now()}`,
      'drama-episode',
    );

    return result;
  }

  @Post('generate-synopsis')
  @ApiOperation({
    summary: '一句话故事描述生成片段简介（单片段）',
    description:
      'Step4 片段卡片「生成简介」按钮：用户输入一句话故事描述，可选点选场景/角色名' +
      '辅助，生成 80-150 字自含概述（场景人物/动作冲突/对白要点/状态变化/结尾定格）。' +
      '同步轻量纯文本任务；场景/角色清单由前端按当前分集 activeIds 过滤传入（id+名称+描述），' +
      '产物由前端展示预览，用户确认后回填片段简介。',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成片段简介',
    type: Object,
  })
  async generateEpisodeSynopsis(
    @Body() body: GenerateEpisodeSynopsisRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<any> {
    const result = await this.episodesService.generateEpisodeSynopsis(body);
    // 同步模式：业务成功后扣减积分（与 regenerate-shots 同语义）
    const modelId = body.model || this.getDefaultTextModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-episode-synopsis-${Date.now()}`,
      'drama-episode',
    );
    return result;
  }

  @Post('regenerate-shots')
  @ApiOperation({
    summary: '按片段简介重新生成分镜提示词（单片段）',
    description:
      'Step4 片段卡片：用户修改片段简介后，按新简介重新生成本片段全部分镜。' +
      '角色/场景/道具清单由前端按当前分集 activeIds 过滤传入；产物与整集生成同构' +
      '（enrich 单 episode 处理），返回 episode 的 id/model/isDerivative 为占位值，前端保留原值。',
  })
  @ApiResponse({
    status: 200,
    description: '成功重新生成分镜',
    type: GenerateEpisodeResponse,
  })
  async regenerateEpisodeShots(
    @Body() body: RegenerateEpisodeShotsRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<any> {
    // 异步模式：进 AI 队列，任务面板可见进度，完成后前端轮询结果自动应用
    if (body.async) {
      if (!this.aiQueue) {
        return this.episodesService.regenerateEpisodeShots(body, memberId);
      }
      const modelId = body.model || this.getDefaultTextModelId();
      const job = await this.aiQueue.add(
        'regenerate-episode-shots',
        {
          // 整包透传 DTO（2026-11-06 结构性修复，理由同 generate-episode）：
          // processor 重建请求体时不再靠手工挑字段，新增字段不会被漏掉
          ...body,
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-episode',
          },
          projectType: 'drama',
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
            taskType: 'drama-episode',
          });
        } catch (creditError: any) {
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.regenerateEpisodeShots(
      body,
      memberId,
    );
    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultTextModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-episode-shots-${Date.now()}`,
      'drama-episode',
    );
    return result;
  }

  @Post('regenerate-shots-stream')
  @ApiOperation({
    summary: '流式按片段简介重新生成分镜（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 reasoning: true 的深度思考模型：思考过程逐事件下发，' +
      '结束后下发 {type:"done", episode, truncated?, repairStrategy?}。事件格式与 generate-stream 一致。',
  })
  async regenerateEpisodeShotsStream(
    @Body() body: RegenerateEpisodeShotsRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/episode/regenerate-shots-stream - 模型: ${body.model}, 片段下标: ${body.episodeIndex}`,
    );
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      const modelId = body.model || this.getDefaultTextModelId();
      if (!this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: `模型 ${modelId} 不支持深度思考，请选择推理模型或关闭深度思考开关`,
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      const regenerationOptions = {
        title: body.title,
        description: body.description,
        episodeIndex: body.episodeIndex,
        characters: body.characters as any,
        scenes: body.scenes as any,
        props: body.props as any,
        eventBuckets: body.episodeOutline || '',
        anchorPrevious: body.anchorPrevious || '',
        anchorNext: body.anchorNext || '',
        maxEpisodeDuration: body.maxEpisodeDuration,
        creationMode: body.creationMode,
        // 剧本类型（项目级）：题材指引块，与整集生成同源
        genre: body.genre,
        styleGuide: this.stylePreset.resolveStyleGuide(
          body.agentType,
          body.subStyle,
          body.artStyle,
        ),
        // 画幅镜头合同（2026-11-06）：流式路径同样要带画幅
        aspectRatio: body.aspectRatio,
      };
      const systemPrompt = this.aiModelService.buildEpisodeShotsRegenerationPrompt(
        modelId,
        regenerationOptions,
      );
      // 深度思考引导仅对推理模型的流式调用附加（与 generate-stream 同机制）
      const userText = `片段简介：\n${body.description}\n${this.aiModelService.buildEpisodeThinkingInstruction(body.creationMode)}`;

      const abortController = new AbortController();
      res.on('close', () => abortController.abort());

      let content = '';
      // 断点续传：优先带自动续传的流式入口（与 generate-stream 同机制）
      const stream = (adapter.streamProcessWithResume ?? adapter.streamProcess).bind(adapter);
      for await (const chunk of stream({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: userText },
        systemPrompt,
        parameters: { temperature: 0.7, maxTokens: 16000 },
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

      const meta = this.aiModelService.finalizeShotsRegeneration(
        content,
        regenerationOptions,
      );
      emit({
        type: 'done',
        episode: meta.episode,
        truncated: meta.truncated,
        repairStrategy: meta.repairStrategy,
      });

      // 流式成功后扣减积分（与 generate-stream 一致的时序）
      await this.deductDramaCredits(
        memberId,
        modelId,
        `drama-episode-shots-stream-${Date.now()}`,
        'drama-episode',
      );
    } catch (error: any) {
      console.error(
        `[API] regenerate-shots-stream 失败:`,
        error?.message || error,
      );
      emit({
        type: 'error',
        message: error?.message || '重新生成分镜失败',
      });
    } finally {
      res.end();
    }
  }

  @Post('generate-stream')
  @ApiOperation({
    summary: '流式生成片段（深度思考模型专用）',
    description:
      'SSE 流式端点，仅支持 reasoning: true 的深度思考模型：分镜生成的思考过程（节拍覆盖/提示词一致性/' +
      '资产引用/时长约束自检）逐事件下发，结束后下发解析补全好的 episodes 数组。' +
      '事件格式：{"type":"reasoning"|"content","delta"} → {"type":"done","episodes":[...]} / {"type":"error","message"}，终止符 data: [DONE]',
  })
  async generateEpisodeStream(
    @Body() body: GenerateEpisodeRequest,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ): Promise<void> {
    console.log(
      `[API] POST /api/creator/episode/generate-stream - 模型: ${body.model}, 角色: ${body.characters?.length || 0}, 场景: ${body.scenes?.length || 0}`,
    );
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    // 端点级总时长闸（跨自动续传尝试）：前端 SSE 超时 125min（episodeApi.ts 7500000ms），
    // 而 streamProcessWithResume 每次尝试都会重新计时，最坏会远超前端
    // ⇒ 会出现「前端先超时、后端仍继续烧 GPU」。
    // 按实测 17-22 t/s：100k 输出需要 76-98min，故总闸放宽到 120min，
    // 保证后端先于前端（125min）收尾；单次尝试同样 120min，由总闸兜住。
    const STREAM_TOTAL_TIMEOUT_MS = 120 * 60 * 1000;
    let totalTimeoutHit = false;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const modelId = body.model || this.getDefaultTextModelId();
      // 仅深度思考模型允许走流式（配置源判定）
      if (!this.modelConfigService.isReasoningVariant(modelId)) {
        emit({
          type: 'error',
          message: `模型 ${modelId} 不支持深度思考，请选择推理模型或关闭深度思考开关`,
        });
        return;
      }
      const adapter = this.modelRouterService.getAdapter(modelId);
      if (!adapter?.streamProcess) {
        emit({ type: 'error', message: '该模型的适配器不支持流式调用' });
        return;
      }

      // 连续性锚点（分批生成 2026-11-15）：
      //   批次 0（本集第一批）⇒ 注入「上一集结尾状态」（与队列路径同源）
      //   批次 >0 ⇒ 注入「上一批末片段的收尾画面」，否则每个批次都去接上集结尾 ⇒ 批次边界画面断裂
      const previousEndingState =
        (body.batchIndex ?? 0) > 0
          ? body.prevBatchEnding || ''
          : await this.episodesService.getPreviousEndingState(
              memberId,
              body.projectId,
              body.episodeNumber,
            );

      const systemPrompt = this.aiModelService.buildEpisodeGenerationPrompt(
        modelId,
        {
          script: body.script,
          characters: body.characters as any,
          scenes: body.scenes as any,
          props: body.props as any,
          previousEndingState,
          eventBuckets: body.episodeOutline || '',
          maxEpisodeDuration: body.maxEpisodeDuration,
          // 创作模式（项目级）：决定片段分解的模式叠加层（drama 默认）
          creationMode: body.creationMode,
          // 剧本类型（项目级）：题材指引块（不同题材 → 不同分镜）
          genre: body.genre,
          // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）
          styleGuide: this.stylePreset.resolveStyleGuide(
            body.agentType,
            body.subStyle,
            body.artStyle,
          ),
          // 画幅镜头合同（2026-11-06）：流式路径同样要带画幅，否则深度思考模式丢画幅规则
          aspectRatio: body.aspectRatio,
        },
      );
      // 深度思考引导仅对推理模型的流式调用附加
      const userText = `剧本：\n${body.script}\n${this.aiModelService.buildEpisodeThinkingInstruction(body.creationMode)}`;

      const abortController = new AbortController();
      res.on('close', () => abortController.abort());

      totalTimer = setTimeout(() => {
        totalTimeoutHit = true;
        console.warn(
          `[episode/generate-stream] 总时长达到 ${STREAM_TOTAL_TIMEOUT_MS}ms，主动中止 model=${modelId}`,
        );
        abortController.abort();
      }, STREAM_TOTAL_TIMEOUT_MS);

      let content = '';
      // 正文预算 = min(EPISODE_GENERATION_MAX_TOKENS, 模型正文预算)（旧值 32000 低于
      // 3 拍正文期望 36k，正文本体就会撞上限）。适配器仍会追加推理缓冲并按模型
      // maxOutputTokens 兜底；前端已按 outputTokenBudget 把每批拍数收敛到该预算内。
      const contentMaxTokens = this.resolveEpisodeContentMaxTokens(modelId);
      console.log(
        `[episode/generate-stream] 预算决策: model=${modelId} 正文maxTokens=${contentMaxTokens}` +
        `（上限 ${EPISODE_GENERATION_MAX_TOKENS}，已按模型正文预算收紧） batch=${body.batchIndex ?? 0}`,
      );
      // 断点续传：优先带自动续传的流式入口（首试与原 streamProcess 逐字节一致，
      // 中断时自动携带已产出尾部重试），适配器未实现时回退原语；下方守卫不变。
      const stream = (adapter.streamProcessWithResume ?? adapter.streamProcess).bind(adapter);
      for await (const chunk of stream({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: userText },
        systemPrompt,
        parameters: { temperature: 0.7, maxTokens: contentMaxTokens },
        // 单次尝试 120min：自建 27B 实测 17-22 t/s，100k 输出需 76-98min；
        // 端点级 120min 总闸会后到先止（STREAM_TOTAL_TIMEOUT_MS），不会无限挂死
        options: { timeout: 7200000, abortSignal: abortController.signal },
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
        const meta = this.aiModelService.finalizeGeneratedEpisodesDetailed(
          content,
          {
            script: body.script,
            characters: body.characters as any,
            scenes: body.scenes as any,
            props: body.props as any,
            previousEndingState,
            eventBuckets: body.episodeOutline || '',
            maxEpisodeDuration: body.maxEpisodeDuration,
          },
        );
        // 截断透明化：JSON 半截被修复管线截到最后一个完整片段时不再静默，
        // done 事件带 truncated 标记（条件展开，老前端拿到的事件逐字节一致）
        if (meta.truncated) {
          console.warn(
            `[episode/generate-stream] 输出截断经修复仅保留 ${meta.episodes.length} 个片段 strategy=${meta.repairStrategy}`,
          );
        }
        // 成功后扣减积分（与同步分支同语义）
        await this.deductDramaCredits(
          memberId,
          modelId,
          `drama-episode-${Date.now()}`,
          'drama-episode',
        );
        emit({
          type: 'done',
          episodes: meta.episodes,
          ...(meta.truncated
            ? { truncated: true, repairStrategy: meta.repairStrategy }
            : {}),
        });
      }
    } catch (error: any) {
      if (totalTimeoutHit && !res.destroyed) {
        emit({
          type: 'error',
          message: `生成超时（超过 ${STREAM_TOTAL_TIMEOUT_MS / 60000} 分钟总预算），已中止；请缩小生成范围、减少单批节拍或切换更快模型`,
        });
      } else {
        emit({
          type: 'error',
          message: sanitizeErrorMessage(error?.message || '生成片段失败'),
        });
      }
    } finally {
      clearTimeout(totalTimer);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  @Post(':id/video')
  @ApiOperation({ summary: '生成视频', description: '为指定片段生成视频' })
  @ApiResponse({
    status: 200,
    description: '成功生成视频',
    type: GenerateVideoResponse,
  })
  async generateVideo(
    @Param('id') id: string,
    @Body() body: GenerateVideoRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateVideoResponse> {
    if (body.preview) {
      const modelId = body.model || this.getDefaultVideoModelId();
      const preview = this.videoProcessingService.buildPreview(
        modelId,
        'text_to_video',
        {
          prompt: body.videoPrompt,
          ratio: '16:9',
          duration: body.duration || 12,
        },
      );
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/episode/:id/video',
              body: {
                videoPrompt: body.videoPrompt,
                model: body.model,
                duration: body.duration,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      // 防重复提交：检查是否已有同一片段的 running/polling 视频任务
      if (memberId) {
        await this.checkDuplicateVideoTask(memberId, id);
      }

      if (!this.aiQueue) {
        return this.episodesService.generateVideo(
          id,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultVideoModelId();
      const job = await this.aiQueue.add(
        'generate-video',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-video',
            extra: { duration: body.duration, resolution: body.resolution },
          },
          projectType: 'drama',
          projectId: body.projectId,
          episodeId: id,
          videoPrompt: body.videoPrompt,
          model: body.model,
          duration: body.duration,
          resolution: body.resolution,
          episodeNumber: body.episodeNumber,
          episodeIndex: body.episodeIndex,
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
            taskType: 'drama-video',
            extra: { duration: body.duration, resolution: body.resolution },
          });
        } catch (creditError: any) {
          // 尝试移除 job，但如果失败不阻塞流程（job可能已处理完成）
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.generateVideo(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分（视频按秒计费）
    const modelId = body.model || this.getDefaultVideoModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-video-${Date.now()}`,
      'drama-video',
      { duration: body.duration, resolution: body.resolution },
    );

    return result;
  }

  @Post(':id/first-frame')
  @ApiOperation({
    summary: '生成首帧图片',
    description: '为指定片段生成首帧图片',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成首帧图片',
    type: GenerateFrameImageResponse,
  })
  async generateFirstFrame(
    @Param('id') id: string,
    @Body() body: GenerateFrameImageRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateFrameImageResponse> {
    if (body.preview) {
      const modelId = body.model || this.getDefaultImageModelId();
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: body.prompt || '',
        aspectRatio: body.aspectRatio,
        numImages: 1,
        referenceImages: body.referenceImageUrls,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/episode/:id/first-frame',
              body: {
                prompt: body.prompt,
                model: body.model,
                globalPrompt: body.globalPrompt,
                referenceImageUrls: body.referenceImageUrls,
                aspectRatio: body.aspectRatio,
                episodeNumber: body.episodeNumber,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.episodesService.generateFirstFrame(
          id,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const job = await this.aiQueue.add(
        'generate-first-frame',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-first-frame',
          },
          projectType: 'drama',
          projectId: body.projectId,
          episodeId: id,
          episodeNumber: body.episodeNumber,
          prompt: body.prompt,
          model: body.model,
          globalPrompt: body.globalPrompt,
          referenceImageUrls: body.referenceImageUrls,
          referenceImageUrl: body.referenceImageUrl,
          aspectRatio: body.aspectRatio,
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
            taskType: 'drama-first-frame',
          });
        } catch (creditError: any) {
          // 尝试移除 job，但如果失败不阻塞流程（job可能已处理完成）
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.generateFirstFrame(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-first-frame-${Date.now()}`,
      'drama-first-frame',
    );

    return result;
  }

  @Post(':id/last-frame')
  @ApiOperation({
    summary: '生成尾帧图片',
    description: '为指定片段生成尾帧图片',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成尾帧图片',
    type: GenerateFrameImageResponse,
  })
  async generateLastFrame(
    @Param('id') id: string,
    @Body() body: GenerateFrameImageRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateFrameImageResponse> {
    if (body.preview) {
      const modelId = body.model || this.getDefaultImageModelId();
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: body.prompt || '',
        aspectRatio: body.aspectRatio,
        numImages: 1,
        referenceImages: body.referenceImageUrls,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/episode/:id/last-frame',
              body: {
                prompt: body.prompt,
                model: body.model,
                globalPrompt: body.globalPrompt,
                referenceImageUrls: body.referenceImageUrls,
                aspectRatio: body.aspectRatio,
                episodeNumber: body.episodeNumber,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.episodesService.generateLastFrame(
          id,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const job = await this.aiQueue.add(
        'generate-last-frame',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-last-frame',
          },
          projectType: 'drama',
          projectId: body.projectId,
          episodeId: id,
          episodeNumber: body.episodeNumber,
          prompt: body.prompt,
          model: body.model,
          globalPrompt: body.globalPrompt,
          referenceImageUrls: body.referenceImageUrls,
          referenceImageUrl: body.referenceImageUrl,
          aspectRatio: body.aspectRatio,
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
            taskType: 'drama-last-frame',
          });
        } catch (creditError: any) {
          // 尝试移除 job，但如果失败不阻塞流程（job可能已处理完成）
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.generateLastFrame(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-last-frame-${Date.now()}`,
      'drama-last-frame',
    );

    return result;
  }

  @Post(':id/video-with-frames')
  @ApiOperation({
    summary: '使用首尾帧生成视频',
    description:
      '使用首帧和尾帧图片生成片段视频（支持 Seedance 1.5 Pro / 2.0 等首尾帧模型）',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成视频',
    type: GenerateVideoWithFramesResponse,
  })
  async generateVideoWithFrames(
    @Param('id') id: string,
    @Body() body: GenerateVideoWithFramesRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateVideoWithFramesResponse> {
    if (body.preview) {
      const modelId = body.model || this.getDefaultVideoModelId();
      const preview = this.videoProcessingService.buildPreview(
        modelId,
        'frames_to_video',
        {
          prompt: body.videoPrompt,
          firstFrameUrl: body.firstFrameUrl,
          lastFrameUrl: body.lastFrameUrl,
          ratio: body.ratio || 'adaptive',
          duration: body.duration || 5,
          generateAudio: body.generateAudio ?? true,
        },
      );
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/episode/:id/video-with-frames',
              body: {
                videoPrompt: body.videoPrompt,
                firstFrameUrl: body.firstFrameUrl,
                lastFrameUrl: body.lastFrameUrl,
                model: body.model,
                generateAudio: body.generateAudio,
                ratio: body.ratio,
                duration: body.duration,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }
    // 异步模式
    if (body.async) {
      // 防重复提交：检查是否已有同一片段的 running/polling 视频任务
      if (memberId) {
        await this.checkDuplicateVideoTask(memberId, id);
      }

      // 无队列环境（开源版 REDIS_ENABLED=false）：改为客户端轮询——
      // 提交立即返回 taskId 由前端持久化后轮询；否则服务端同步阻塞最长 30 分钟，
      // 前端在途期间拿不到 taskId，刷新/重启后无法查询上次任务，导致任务被重复提交
      if (!this.aiQueue) {
        return this.episodesService.generateVideoWithFrames(
          id,
          body,
          memberId,
          body.projectId,
          PollingMode.CLIENT_SIDE,
        );
      }
      const modelId = body.model || this.getDefaultVideoModelId();
      const job = await this.aiQueue.add(
        'generate-video-with-frames',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-video-with-frames',
          },
          projectType: 'drama',
          projectId: body.projectId,
          episodeId: id,
          videoPrompt: body.videoPrompt,
          firstFrameUrl: body.firstFrameUrl,
          lastFrameUrl: body.lastFrameUrl,
          model: body.model,
          generateAudio: body.generateAudio,
          ratio: body.ratio,
          duration: body.duration,
          resolution: body.resolution,
          episodeNumber: body.episodeNumber,
          episodeIndex: body.episodeIndex,
        },
        // 视频延迟自轮询预算：轮询唤醒(VIDEO_JOB_MAX_POLL_WAKES=720,×10s=2h,与旧
        // SERVER_SIDE 轮询 VIDEO_POLLING_CONFIG 对齐) + 提交重试(≤3,_submitAttempts 兜死)
        // + 超时后瞬态重试余量；覆盖全局默认 attempts=3
        {
          jobId: randomUUID(),
          attempts: VIDEO_JOB_MAX_POLL_WAKES + 10,
          backoff: { type: 'fixed', delay: 10000 },
        },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-video-with-frames',
            extra: { duration: body.duration, resolution: body.resolution },
          });
        } catch (creditError: any) {
          // 尝试移除 job，但如果失败不阻塞流程（job可能已处理完成）
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.generateVideoWithFrames(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分（视频按秒计费）
    const modelId = body.model || this.getDefaultVideoModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-video-with-frames-${Date.now()}`,
      'drama-video-with-frames',
      { duration: body.duration, resolution: body.resolution },
    );

    return result;
  }

  @Post(':id/video-with-references')
  @ApiOperation({
    summary: '使用全能参考生成视频',
    description: '使用参考图片生成片段视频（即梦Seedance 1.0 Lite）',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成视频',
    type: GenerateVideoWithReferencesResponse,
  })
  async generateVideoWithReferences(
    @Param('id') id: string,
    @Body() body: GenerateVideoWithReferencesRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateVideoWithReferencesResponse> {
    if (body.preview) {
      const modelId = body.model || this.getDefaultVideoModelId();
      const preview = this.videoProcessingService.buildPreview(
        modelId,
        'references_to_video',
        {
          prompt: body.videoPrompt,
          referenceImageUrls: body.referenceImageUrls,
          referenceVideos: body.referenceVideos,
          referenceAudios: body.referenceAudios,
          referenceAudioMap: body.referenceAudioMap,
          firstFrameUrl: body.firstFrameUrl,
          lastFrameUrl: body.lastFrameUrl,
          ratio: body.ratio || '16:9',
          duration: body.duration || 15,
        },
      );
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/episode/:id/video-with-references',
              body: {
                videoPrompt: body.videoPrompt,
                referenceImageUrls: body.referenceImageUrls,
                referenceAudios: body.referenceAudios,
                referenceAudioMap: body.referenceAudioMap,
                firstFrameUrl: body.firstFrameUrl,
                lastFrameUrl: body.lastFrameUrl,
                model: body.model,
                ratio: body.ratio,
                duration: body.duration,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }
    // 异步模式
    if (body.async) {
      // 防重复提交：检查是否已有同一片段的 running/polling 视频任务
      if (memberId) {
        await this.checkDuplicateVideoTask(memberId, id);
      }

      // 无队列环境（开源版 REDIS_ENABLED=false）：改为客户端轮询——
      // 提交立即返回 taskId 由前端持久化后轮询；否则服务端同步阻塞最长 30 分钟，
      // 前端在途期间拿不到 taskId，刷新/重启后无法查询上次任务，导致任务被重复提交
      if (!this.aiQueue) {
        return this.episodesService.generateVideoWithReferences(
          id,
          body,
          memberId,
          body.projectId,
          PollingMode.CLIENT_SIDE,
        );
      }
      const modelId = body.model || this.getDefaultVideoModelId();
      const job = await this.aiQueue.add(
        'generate-video-with-references',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-video-with-references',
          },
          projectType: 'drama',
          projectId: body.projectId,
          episodeId: id,
          videoPrompt: body.videoPrompt,
          referenceImageUrls: body.referenceImageUrls,
          referenceVideos: body.referenceVideos,
          referenceAudios: body.referenceAudios,
          referenceAudioMap: body.referenceAudioMap,
          firstFrameUrl: body.firstFrameUrl,
          lastFrameUrl: body.lastFrameUrl,
          // 衍生尾帧后置拼接(H3 Context-IR 新契约):缺省=旧格式,后端兼容
          derivativeFirstFrames: body.derivativeFirstFrames,
          model: body.model,
          ratio: body.ratio,
          duration: body.duration,
          resolution: body.resolution,
          episodeNumber: body.episodeNumber,
          episodeIndex: body.episodeIndex,
        },
        // 视频延迟自轮询预算：轮询唤醒(VIDEO_JOB_MAX_POLL_WAKES=720,×10s=2h,与旧
        // SERVER_SIDE 轮询 VIDEO_POLLING_CONFIG 对齐) + 提交重试(≤3,_submitAttempts 兜死)
        // + 超时后瞬态重试余量；覆盖全局默认 attempts=3
        {
          jobId: randomUUID(),
          attempts: VIDEO_JOB_MAX_POLL_WAKES + 10,
          backoff: { type: 'fixed', delay: 10000 },
        },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-video-with-references',
            extra: { duration: body.duration, resolution: body.resolution },
          });
        } catch (creditError: any) {
          // 尝试移除 job，但如果失败不阻塞流程（job可能已处理完成）
          try {
            await job.remove();
          } catch (removeError) {
            console.warn(
              `[EpisodesController] 移除 job ${job.id} 失败: ${removeError.message}`,
            );
          }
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

    const result = await this.episodesService.generateVideoWithReferences(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分（视频按秒计费）
    const modelId = body.model || this.getDefaultVideoModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-video-with-references-${Date.now()}`,
      'drama-video-with-references',
      { duration: body.duration, resolution: body.resolution },
    );

    return result;
  }

  @Get('minimaxh3-ir/status')
  @ApiOperation({
    summary: '批量查询片段 IR 状态(任务面板 IR 条目轮询)',
    description: 'processing=在途 / irProcessed=已完成入表 / error=最近失败原因',
  })
  async getMinimaxH3IrStatus(
    @CurrentUser('id') memberId: number,
    @Query('episodeIds') episodeIds?: string,
  ): Promise<any> {
    const ids = (episodeIds || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    // 登录隔离：仅本人分集的 IR 状态可见
    await this.assertEpisodesOwned(ids, memberId);
    const statuses = await this.minimaxH3Ir.statusForEpisodes(ids);
    return { success: true, data: statuses };
  }

  @Get('minimaxh3-ir/logs')
  @Roles('super_admin')
  @ApiOperation({
    summary: 'IR 日志镜像(前端 console 实时观察后端 IR 链路,仅超管)',
    description: '增量返回 afterSeq 之后的服务端 IR 日志(环形缓冲 600 条)。' +
      '登录隔离:全局环形缓冲含全部会员的提示词内容,仅超级管理员可读',
  })
  async getMinimaxH3IrLogs(
    @Query('afterSeq') afterSeq?: string,
  ): Promise<any> {
    const result = this.minimaxH3Ir.recentLogs(Number(afterSeq) || 0);
    return { success: true, data: result };
  }

  @Post(':id/minimaxh3-ir-reset')
  @ApiOperation({
    summary: '重置片段的 H3 Context-IR 优化状态',
    description:
      '片段提示词被修改时调用:minimaxh3_prompt_cache 行 ir_processed 置 false。' +
      'body.reprocess=true 时(任务历史「重新IR优化」):重置后立即后台重新优化并落库;幂等',
  })
  async resetMinimaxH3Ir(
    @CurrentUser('id') memberId: number,
    @Param('id') id: string,
    @Body() body?: { reprocess?: boolean; model?: string },
  ): Promise<any> {
    // 登录隔离：仅本人分集可重置/触发重优化（重优化消耗 GPU）
    await this.assertEpisodeOwned(id, memberId);
    const reprocess = body?.reprocess === true;
    console.log(
      `[API] POST /api/creator/episode/${id}/minimaxh3-ir-reset reprocess=${reprocess}`,
    );
    // 重优化走 preprocessEpisode(内部 buildInputs 自算入参),只需给模型 id
    await this.minimaxH3Ir.resetByEpisode(
      id,
      reprocess ? body?.model || this.getDefaultVideoModelId() : undefined,
    );
    return { success: true, data: { reprocessing: reprocess } };
  }

  @Get(':id/minimaxh3-ir-detail')
  @ApiOperation({
    summary: '查询片段 IR 优化详情(任务历史弹窗)',
    description:
      '返回 minimaxh3_prompt_cache 行:原始提示词快照/IR 优化后提示词/状态/后端/时长画幅',
  })
  async getMinimaxH3IrDetail(
    @CurrentUser('id') memberId: number,
    @Param('id') id: string,
  ): Promise<any> {
    // 登录隔离：IR 详情含原始提示词快照，仅本人分集可见
    await this.assertEpisodeOwned(id, memberId);
    const detail = await this.minimaxH3Ir.getIrDetail(id);
    return { success: true, data: detail };
  }

  @Post('minimaxh3-ir/export')
  @ApiOperation({
    summary: '批量导出片段 IR 优化内容(工作流导出携带 IR 用)',
    description:
      '按前端片段 id 批量查 minimaxh3_prompt_cache 行(含参考图 URL 序列,' +
      '供导入侧按新 URL 重算签名,使导入的 IR 行真正可命中缓存)。' +
      '用 POST+body 而非 GET query:片段多时 query string 会超 nginx 请求行上限(8k)→ 414',
  })
  async exportMinimaxH3Ir(
    @CurrentUser('id') memberId: number,
    @Body() body: { episodeIds?: string[] },
  ): Promise<any> {
    const ids = Array.isArray(body?.episodeIds)
      ? body.episodeIds.filter(Boolean).slice(0, 2000)
      : [];
    // 登录隔离：导出内容含 IR 提示词与参考图 URL，仅本人分集可导出
    await this.assertEpisodesOwned(ids, memberId);
    const rows = await this.minimaxH3Ir.exportRowsByEpisodeIds(ids);
    return { success: true, data: rows };
  }

  @Post('minimaxh3-ir/import')
  @ApiOperation({
    summary: '导入片段 IR 优化内容(工作流导入恢复 IR 用)',
    description:
      '按导入后的新状态(参考图 URL 已转存、角色/场景 id 已重映射)写入 IR 行:' +
      '后端据此重算签名与快照 → 行真正可用(命中缓存,省一次 IR 调用);' +
      '数据不足时优雅降级(保留产物供查看,下次生成自动重跑)',
  })
  async importMinimaxH3Ir(
    @CurrentUser('id') memberId: number,
    @Body() body: { rows?: IrImportRow[] },
  ): Promise<any> {
    // rows 非数组 → 400(而不是让 service 内部 TypeError → 500)
    if (body?.rows !== undefined && !Array.isArray(body.rows)) {
      throw new HttpException('rows 必须是数组', HttpStatus.BAD_REQUEST);
    }
    const rows = body?.rows || [];
    // 登录隔离：导入写入 IR 行（后续生成直接命中缓存），仅允许写入本人分集
    await this.assertEpisodesOwned(rows.map((r) => r?.episodeId), memberId);
    console.log(
      `[API] POST /api/creator/episode/minimaxh3-ir/import rows=${rows.length}`,
    );
    const result = await this.minimaxH3Ir.importRows(rows);
    return { success: true, data: result };
  }

  /**
   * 批量查询片段的 IR 缓存是否仍有效(只读,不触发 IR)
   *
   * 批量生成视频前,前端据此决定哪些片段需要重新预热 IR。
   * 走批量接口而不是逐片段单查:全局限流 100 次/分钟,
   * 17 段批量逐个查会连同预热/提交/轮询一起撞限(429 → 前端静默降级 → 老问题复发)。
   */
  @Post('minimaxh3-ir/check-cache')
  @ApiOperation({
    summary: '批量查询片段 H3 Context-IR 缓存有效性(不触发优化)',
  })
  async checkMinimaxH3IrCache(
    @CurrentUser('id') memberId: number,
    @Body() body: MinimaxH3IrCacheCheckRequest,
  ): Promise<any> {
    const items = Array.isArray(body?.items) ? body.items.slice(0, 200) : [];
    // 登录隔离：仅本人分集可查 IR 缓存签名
    await this.assertEpisodesOwned(
      items.map((it) => (it as any)?.episodeId),
      memberId,
    );
    const results = await this.minimaxH3Ir.checkIrCacheBatch(
      items.map((it) => ({
        episodeId: it.episodeId,
        modelId: it.model || this.getDefaultVideoModelId(),
        videoPrompt: it.videoPrompt,
        duration: it.duration,
        ratio: it.ratio,
        firstFrameUrl: it.firstFrameUrl,
        lastFrameUrl: it.lastFrameUrl,
        referenceImageUrls: it.referenceImageUrls,
        referenceAudioUrls: it.referenceAudioUrls,
      })),
    );
    return { success: true, data: { results } };
  }

  @Post(':id/minimaxh3-ir-preprocess')
  @ApiOperation({
    summary: '预热片段的 H3 Context-IR 提示词优化',
    description:
      '批量生成前置:并行预热提示词优化,不扣积分、不建任务记录、不查防重;失败无害(提交视频时兜底)',
  })
  async preprocessMinimaxH3Ir(
    @CurrentUser('id') memberId: number,
    @Param('id') id: string,
    @Body() body: MinimaxH3IrPreprocessRequest,
  ): Promise<any> {
    if (!body.videoPrompt?.trim()) {
      throw new HttpException('缺少提示词', HttpStatus.BAD_REQUEST);
    }
    // 登录隔离：预热触发 IR 优化（消耗 GPU），仅本人分集可触发
    await this.assertEpisodeOwned(id, memberId);
    const modelId = body.model || this.getDefaultVideoModelId();
    console.log(
      `[API] POST /api/creator/episode/${id}/minimaxh3-ir-preprocess model=${modelId} duration=${body.duration} ratio=${body.ratio || '(未传)'} promptLen=${body.videoPrompt.length} reprocess=${body.reprocess === true}`,
    );
    // checkOnly:只查后端权威缓存判定(不触发 IR、不写表、不建任务)——
    // 前端据此在批量生成前就知道「哪些片段的 IR 需要重做」,避免用本地签名猜。
    if (body.checkOnly === true) {
      const check = await this.minimaxH3Ir.checkIrCache({
        episodeId: id,
        modelId,
        videoPrompt: body.videoPrompt,
        duration: body.duration,
        ratio: body.ratio,
        firstFrameUrl: body.firstFrameUrl,
        lastFrameUrl: body.lastFrameUrl,
        referenceImageUrls: body.referenceImageUrls,
        referenceAudioUrls: body.referenceAudioUrls,
      });
      return { success: true, data: check };
    }
    const status = await this.minimaxH3Ir.preprocessEpisode({
      episodeId: id,
      modelId,
      videoPrompt: body.videoPrompt,
      duration: body.duration,
      ratio: body.ratio,
      firstFrameUrl: body.firstFrameUrl,
      lastFrameUrl: body.lastFrameUrl,
      referenceImageUrls: body.referenceImageUrls,
      referenceAudioUrls: body.referenceAudioUrls,
      forceReprocess: body.reprocess === true,
    });
    return { success: true, data: { status } };
  }

  @Post(':id/video-task/:taskId/cancel')
  @ApiOperation({
    summary: '取消视频生成任务',
    description:
      '尽力而为地取消远端任务（ComfyUI: /interrupt + 删除 history），失败不阻塞',
  })
  async cancelVideoTask(
    @CurrentUser('id') memberId: number,
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @Query('modelId') modelId?: string,
  ): Promise<any> {
    // 登录隔离：仅本人分集的视频任务可取消（与 queryVideoTaskStatus 对齐）
    await this.assertVideoTaskContextOwned(id, memberId);
    return this.episodesService.cancelVideoTask(taskId, modelId);
  }

  @Get(':id/video-task/:taskId')
  @ApiOperation({
    summary: '查询视频生成任务状态',
    description: '查询指定视频生成任务的状态和结果',
  })
  @ApiResponse({
    status: 200,
    description: '成功查询任务状态',
    type: GenerateVideoWithFramesResponse,
  })
  async queryVideoTaskStatus(
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @CurrentUser('id') memberId: number,
    @Query('modelId') modelId?: string,
    @Query('projectId') projectId?: string,
    @Query('episodeNumber') episodeNumber?: string,
    @Query('episodeIndex') episodeIndex?: string,
    @Query('resolution') resolution?: string,
    @Query('referenceMode') referenceMode?: string,
  ): Promise<any> {
    // 登录隔离：仅本人分集可查询视频任务状态（产物含本站 OSS 视频 URL）
    await this.assertVideoTaskContextOwned(id, memberId);
    return this.episodesService.queryVideoTaskStatus(
      id,
      taskId,
      modelId,
      memberId,
      projectId,
      episodeNumber === undefined ? undefined : Number(episodeNumber),
      episodeIndex === undefined ? undefined : Number(episodeIndex),
      resolution,
      referenceMode === 'true',
    );
  }

  @Post('compose')
  @ApiOperation({
    summary: '[Step5] 合并片段视频',
    description: '使用 FFmpeg 将当前分集已生成的片段视频按顺序拼接为完整短片',
  })
  async compose(
    @CurrentUser('id') memberId: number,
    @Body() body: ComposeEpisodeVideosRequest,
  ) {
    const videoUrls = (body.segments || [])
      .map((s) => s.videoUrl)
      .filter((u): u is string => !!u);
    try {
      const videoUrl = await this.videoComposeService.compose(
        videoUrls,
        memberId,
        body.projectId || 'unknown',
        'drama',
      );
      return { success: true, data: { videoUrl } };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : '视频合并失败',
        data: { videoUrl: '' },
      };
    }
  }
}
