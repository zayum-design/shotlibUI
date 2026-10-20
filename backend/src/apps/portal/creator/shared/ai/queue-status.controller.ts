import {
  Controller,
  Get,
  Post,
  HttpCode,
  Param,
  Body,
  HttpException,
  HttpStatus,
  ForbiddenException,
} from '@nestjs/common';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { VariantConcurrencyGuard } from './application/variant-concurrency.guard';
import { AiAssetProxyService } from '@/shared/upload/ai-asset-proxy.service';
import {
  collectOutputUrls,
  getPromptHistory,
} from '@/shared/providers/comfyui/comfyui-api';
import { getComfyBaseUrl } from '@/shared/providers/comfyui/comfyui-shared';

/** ComfyUI history 查询用的 fetcher(30s 超时,与适配器轮询同款) */
const comfyFetcher = (url: string, options: { method?: string; timeout?: number } = {}) =>
  fetch(url, {
    method: options.method || 'GET',
    signal: AbortSignal.timeout(options.timeout || 30000),
  }) as Promise<Response>;

/**
 * Creator 队列任务状态查询（含并发排队位置/预估耗时）
 *
 * 为何独立于 infrastructure/ai/ai.controller：
 * VariantConcurrencyGuard 位于 apps/portal/creator，按依赖规则 infrastructure
 * 不可依赖 apps，故将"job 状态 + 并发队列信息"的聚合查询放在 creator 侧。
 */
@Controller('api/creator/queue')
export class QueueStatusController {
  constructor(
    private readonly concurrencyGuard: VariantConcurrencyGuard,
    private readonly aiAssetProxyService: AiAssetProxyService,
    @InjectQueue('creator-ai-generation') private readonly queue: Queue,
  ) {}

  /**
   * 任务归属校验（安全修复：任务 data 含 prompt/参考图等业务数据，仅属主可查询/取消）
   */
  private assertJobOwnership(
    job: { data?: Record<string, any> } | undefined | null,
    memberId: number,
  ): void {
    const jobMemberId = job?.data?.memberId;
    if (jobMemberId !== undefined && Number(jobMemberId) !== Number(memberId)) {
      throw new ForbiddenException('无权访问该任务');
    }
  }

  @Get('job/:id')
  async getJobStatus(
    @Param('id') jobId: string,
    @CurrentUser('id') memberId: number,
  ) {
    const job = await this.queue.getJob(jobId);
    if (!job) {
      throw new HttpException('任务不存在', HttpStatus.NOT_FOUND);
    }
    this.assertJobOwnership(job, memberId);

    const state = await job.getState();
    const data = job.data ?? {};
    const model = data.model || data.modelId;

    // 仅在任务尚未终态、且能识别 variant 时返回并发队列信息
    let queue: any = undefined;
    if (model && state !== 'completed' && state !== 'failed') {
      try {
        const info = this.concurrencyGuard.getJobQueueInfo(
          String(model),
          String(job.id),
        );
        const avgDurationSec = Math.max(
          1,
          Math.round(info.avgDurationMs / 1000),
        );
        const etaSeconds =
          info.state === 'queued' && info.position && info.max
            ? Math.ceil(info.position / info.max) * avgDurationSec
            : undefined;
        queue = { ...info, etaSeconds };
      } catch {
        queue = undefined;
      }
    }

    return {
      success: true,
      data: {
        jobId: job.id,
        state,
        result: job.returnvalue,
        data: job.data,
        failedReason: job.failedReason,
        attemptsMade: job.attemptsMade,
        progress: job.progress(),
        timestamp: job.timestamp,
        processedOn: job.processedOn,
        finishedOn: job.finishedOn,
        queue,
      },
    };
  }

  /**
   * 按片段 ID 反查 Bull 任务。
   * 场景：前端在提交响应返回前刷新/中断，本地未存 jobId，
   * 但后端任务实际已创建（甚至已完成）——前端据此找回 jobId 恢复轮询。
   */
  @Get('job-by-episode/:episodeId')
  async getJobByEpisode(
    @Param('episodeId') episodeId: string,
    @CurrentUser('id') memberId: number,
  ) {
    const jobs = await this.queue.getJobs([
      'active',
      'waiting',
      'delayed',
      'completed',
      'failed',
    ]);
    const matched: Array<{ job: (typeof jobs)[number]; state: string }> = [];
    for (const job of jobs) {
      // 安全修复：仅匹配本人提交的任务（job.data.memberId 与登录用户比对）
      if (
        job?.data?.episodeId === episodeId &&
        Number(job?.data?.memberId) === Number(memberId)
      ) {
        matched.push({ job, state: await job.getState() });
      }
    }
    if (matched.length === 0) {
      throw new HttpException('未找到该片段的任务', HttpStatus.NOT_FOUND);
    }
    // 优先级：进行中/排队中 > 已完成 > 已失败；同状态取最新提交
    const priority = (s: string) =>
      s === 'active'
        ? 0
        : s === 'waiting'
          ? 1
          : s === 'delayed'
            ? 2
            : s === 'completed'
              ? 3
              : 4;
    matched.sort(
      (a, b) =>
        priority(a.state) - priority(b.state) ||
        b.job.timestamp - a.job.timestamp,
    );
    const { job, state } = matched[0];
    return {
      success: true,
      data: {
        jobId: job.id,
        state,
        result: job.returnvalue,
        failedReason: job.failedReason,
        timestamp: job.timestamp,
      },
    };
  }

  /**
   * 按 ComfyUI promptId 找回产物（图片超时任务「重试」入口）。
   * 场景：适配器轮询超时抛出 COMFYUI_TIMEOUT，但服务器稍后跑完了——
   * 产物仍留在 ComfyUI history，前端从失败任务的 error 里解析出 promptId
   * （超时消息格式：`ComfyUI 图片任务超时(N 分钟): {promptId}`），
   * 调本接口重新查询；已完成则转存资产代理并返回可访问 URL。
   */
  @Post('comfyui-recover')
  @HttpCode(HttpStatus.OK)
  async recoverComfyuiOutput(
    @Body() body: { promptId?: string },
    @CurrentUser('id') memberId: number,
  ) {
    const promptId = (body?.promptId || '').trim();
    if (!promptId || !/^[A-Za-z0-9_-]+$/.test(promptId)) {
      throw new HttpException('无效的 promptId', HttpStatus.BAD_REQUEST);
    }
    const baseUrl = getComfyBaseUrl();
    const entry = await getPromptHistory(comfyFetcher, baseUrl, promptId);
    if (!entry) {
      // history 无记录：队列中=仍在跑；都没有=已被服务器清理
      const resp = await fetch(
        `${baseUrl.replace(/\/$/, '')}/queue`,
        { signal: AbortSignal.timeout(10000) },
      ).catch(() => null);
      let inQueue = false;
      if (resp?.ok) {
        const q = (await resp.json().catch(() => null)) as {
          queue_running?: Record<string, unknown>;
          queue_pending?: Record<string, unknown>;
        } | null;
        inQueue = !!(
          q &&
          (q.queue_running?.[promptId] !== undefined ||
            q.queue_pending?.[promptId] !== undefined)
        );
      }
      if (inQueue) {
        return { success: false, code: 'RUNNING', message: 'ComfyUI 仍在生成中，请稍后再试' };
      }
      throw new HttpException(
        'ComfyUI 服务器已无该任务记录(可能已被清理)，请重新生成',
        HttpStatus.NOT_FOUND,
      );
    }
    if (!entry.status?.completed) {
      const errText = entry.status?.status_str === 'error'
        ? `ComfyUI 执行失败: ${JSON.stringify(entry.status.messages ?? entry.status).slice(0, 300)}`
        : 'ComfyUI 尚未完成，请稍后再试';
      return { success: false, code: 'RUNNING', message: errText };
    }
    const urls = collectOutputUrls(baseUrl, entry);
    if (urls.length === 0) {
      throw new HttpException(
        '任务已完成但未产出图片(检查工作流 Save 节点)',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    // 转存资产代理：/view 地址仅在 ComfyUI 内网可达，前端展示需公网可访问 URL
    const proxied = await this.aiAssetProxyService.proxyUrls(urls, 'image', memberId);
    return { success: true, data: { urls: proxied, rawUrls: urls } };
  }

  /**
   * 取消队列中尚未提交模型的任务。
   * - Bull waiting/delayed：直接移除 job，处理器从未启动
   * - Bull active 但在并发守卫等待队列中：从守卫队列移除并标记取消，
   *   处理器被唤醒后会自行 release 并中止（不会提交模型、不会计费）
   * - 已在运行（已提交模型）：拒绝取消（生成中任务不支持取消）
   */
  @Post('job/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelJob(
    @Param('id') jobId: string,
    @CurrentUser('id') memberId: number,
  ) {
    const job = await this.queue.getJob(jobId);
    if (!job) {
      throw new HttpException('任务不存在', HttpStatus.NOT_FOUND);
    }
    this.assertJobOwnership(job, memberId);

    const state = await job.getState();

    if (state === 'waiting' || state === 'delayed') {
      await job.remove();
      return { success: true, message: '排队任务已取消' };
    }

    if (state === 'active') {
      const cancelled = this.concurrencyGuard.cancelWaiting(String(job.id));
      if (!cancelled) {
        throw new HttpException(
          '任务已开始生成，无法取消',
          HttpStatus.BAD_REQUEST,
        );
      }
      return { success: true, message: '排队任务已取消' };
    }

    throw new HttpException(
      state === 'completed' ? '任务已完成，无需取消' : '任务已结束，无法取消',
      HttpStatus.BAD_REQUEST,
    );
  }
}
