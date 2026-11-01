import {
  Controller,
  Get,
  Post,
  HttpCode,
  Param,
  Query,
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
import { MinimaxH3IrService } from '@/shared/providers/comfyui/minimaxh3-ir.service';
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
    private readonly minimaxH3Ir: MinimaxH3IrService,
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

  /**
   * 尽力召回 ComfyUI 远端任务：/interrupt(中断 running) + 删 history + 删 /queue 条目。
   * 删 /queue 不可缺：interrupt 只对正在执行的任务生效，queue_pending 里排队的任务
   * 删不掉——多轮停止后僵尸任务在远端越积越多，新任务全排在后面
   * (build 版实测:排队第 19 位,视频迟迟不返回的另一半根因,2026-10-20)。
   * 失败不抛：任务将自然结束(轮询侧查询到已删除即失败)。
   */
  private async recallComfyuiRemoteTask(taskId: string): Promise<boolean> {
    const base = getComfyBaseUrl().replace(/\/$/, '');
    try {
      await comfyFetcher(`${base}/interrupt`, { method: 'POST', timeout: 10000 });
      await comfyFetcher(`${base}/history/${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
        timeout: 10000,
      });
      // 清除远端队列条目(running + pending 一并):ComfyUI 协议 POST /queue
      // body {delete:[prompt_id]}。comfyFetcher 不支持 body,用原生 fetch
      await fetch(`${base}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delete: [taskId] }),
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      return true;
    } catch {
      return false;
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
   * 按项目反查本人在该项目的 Bull 任务列表（刷新/关浏览器后的任务找回）。
   * 与 job-by-episode 的区别：LLM 文本任务（剧本/创意/片段生成等）的 job.data
   * 无 episodeId、只有 projectId——前端凭 项目ID + 任务名 + 提交时间窗 做最佳匹配后
   * 重新接续轮询，覆盖「提交响应未返回就刷新」导致前端丢失 jobId 的窗口。
   * 安全：仅返回本人任务，且只回传匹配所需的轻量字段（job.data 含提示词/参考图
   * 等业务数据，与 job-by-episode 一致不回传）。
   */
  @Get('jobs-by-project/:projectId')
  async getJobsByProject(
    @Param('projectId') projectId: string,
    @CurrentUser('id') memberId: number,
    @Query('episodeNumber') episodeNumber?: string,
  ) {
    const jobs = await this.queue.getJobs([
      'active',
      'waiting',
      'delayed',
      'completed',
      'failed',
    ]);
    const epNum =
      episodeNumber !== undefined && episodeNumber !== ''
        ? Number(episodeNumber)
        : undefined;
    const matched: Array<{ job: (typeof jobs)[number]; state: string }> = [];
    for (const job of jobs) {
      if (!job) continue;
      // job.data 两种形态：控制器直挂（memberId/projectId 在顶层，如角色/文本任务）
      // 与 processing 包装（整条 request 在 data.request 里，如 generate-image 图片任务）——
      // 归一化到同一取值口径，否则图片任务会被归属过滤误杀
      const data = (job.data || {}) as Record<string, any>;
      const nested = (data.request || {}) as Record<string, any>;
      const jobMemberId = data.memberId ?? nested.memberId;
      const jobProjectId = data.projectId ?? nested.projectId;
      // 安全：仅本人任务（与 job-by-episode 同口径）
      if (Number(jobMemberId) !== Number(memberId)) continue;
      if (String(jobProjectId ?? '') !== String(projectId)) continue;
      // 可选：限定分集序号（generate-episode / regenerate-episode-shots 的 data 均带）
      if (
        epNum !== undefined &&
        !Number.isNaN(epNum) &&
        Number(data.episodeNumber) !== epNum
      ) {
        continue;
      }
      matched.push({ job, state: await job.getState() });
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
    const items = matched.slice(0, 50).map(({ job, state }) => ({
      jobId: job.id,
      name: job.name,
      state,
      timestamp: job.timestamp,
      finishedOn: job.finishedOn,
      failedReason: job.failedReason,
      result: job.returnvalue,
    }));
    console.log(
      `[jobs-by-project] memberId=${memberId} projectId=${projectId} episodeNumber=${episodeNumber ?? '-'} 命中=${items.length} 条`,
    );
    return { success: true, data: items };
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
      // 延迟自轮询中的视频任务(progress 已持久化 taskId):先尽力召回远端,
      // 再移除 job 并释放并发守卫租约——改造后轮询期(delayed)取消从
      // 「无法取消」升级为真正可召回;job 移除后处理器不会再醒来,
      // finally 兜底不到,租约必须在这里释放,否则并发名额泄漏
      let taskId: string | undefined;
      if (
        typeof job.name === 'string' &&
        job.name.startsWith('generate-video')
      ) {
        // bull v4 job.progress() 为同步取值(非 Promise),不可 .catch
        try {
          taskId = ((job.progress() as unknown as { taskId?: string }) || {})
            .taskId;
        } catch {
          taskId = undefined;
        }
      }
      let recalled = false;
      if (taskId) {
        recalled = await this.recallComfyuiRemoteTask(taskId);
      }
      await job.remove();
      this.concurrencyGuard.releaseByJobId(String(job.id));
      return {
        success: true,
        message: taskId
          ? recalled
            ? '排队任务已取消，远端任务已请求召回'
            : '排队任务已取消（远端任务无法召回时将自然结束）'
          : '排队任务已取消',
      };
    }

    if (state === 'active') {
      const cancelled = this.concurrencyGuard.cancelWaiting(String(job.id));
      if (cancelled) {
        return { success: true, message: '排队任务已取消' };
      }
      // 运行中任务尽力取消(不再直接 400 拒绝):
      // 1. 预置守卫取消标记——Bull 若因后续失败重试,acquire 检查点消费后 discard 不复活
      // 2. 中止该片段在途 IR(下一轮询拍生效,省 20~95s)
      // 3. 凭 job.progress 持久化的 taskId 召回 ComfyUI 远端任务(提取为公共方法,
      //    delayed 分支轮询期取消同样复用;尽力而为,失败时任务自然结束)
      this.concurrencyGuard.markCancelled(String(job.id));
      const episodeId = job.data?.episodeId as string | undefined;
      if (episodeId) this.minimaxH3Ir.abortEpisode(episodeId);
      // 注意:bull v4 的 job.progress() 是同步取值(非 Promise),不可 .catch——
      // await 一个普通值无害,但调用 .catch 会 TypeError(500),整个取消链路断掉
      let progress: { taskId?: string } | null = null;
      try {
        progress = (await job.progress()) as { taskId?: string } | null;
      } catch {
        progress = null;
      }
      let remoteInterrupted = false;
      if (progress?.taskId) {
        remoteInterrupted = await this.recallComfyuiRemoteTask(progress.taskId);
      }
      console.log(
        `[cancelJob] 运行中任务尽力取消 job=${job.id} episode=${episodeId || '-'} taskId=${progress?.taskId || '-'} 远端中断=${remoteInterrupted}`,
      );
      return {
        success: true,
        message: remoteInterrupted
          ? '已请求取消：远端任务已中断，任务即将结束'
          : '已请求取消：正在中止提示词优化，远端任务无法召回时将自然结束',
      };
    }

    // 幂等语义:取消一个已终态(completed/failed)的任务不算错误——
    // 前端停止/恢复流程会对陈旧条目逐个 cancel,这里返回 400 会让前端把
    // 「任务已结束」当失败弹错,条目状态永远得不到同步(任务错乱观感,2026-10-20 排障)
    console.log(
      `[cancelJob] 任务已终态,按幂等成功处理 job=${job.id} state=${state}`,
    );
    return {
      success: true,
      message:
        state === 'completed' ? '任务已完成，无需取消' : '任务已结束，状态已同步',
    };
  }

  /**
   * 一键清空视频生成队列(停止批量的兜底)。
   * 场景:多次停止/重启批量后,任务条目元数据丢失(jobId 找不回)或 Bull 任务跨
   * 重启重新投递,产生「僵尸排队任务」——占并发名额、各自醒来跑 IR 再提交
   * ComfyUI 造成重复任务。本端点一次清扫本人全部视频任务:
   * 1. 守卫等待队列全部清空(处理器检查点自行中止,不计费)
   * 2. 全部在途 IR 中止(下一轮询拍生效,省下每段 20~95s)
   * 3. Bull waiting/delayed 的视频任务移除
   * 4. 活跃任务预置取消标记:IR 中止抛错退款后 Bull 若重试,会在 acquire
   *    检查点消费标记被 discard,不再复活
   * 已提交到 ComfyUI 的远端任务无法召回(尽力而为范围)。
   */
  @Post('clear-video')
  @HttpCode(HttpStatus.OK)
  async clearVideoQueue(@CurrentUser('id') memberId: number) {
    const guardResult = this.concurrencyGuard.cancelAllPending();
    this.minimaxH3Ir.abortAllInflight();
    let removedBull = 0;
    let skippedNotMine = 0;
    const jobs = await this.queue.getJobs(['waiting', 'delayed']);
    for (const job of jobs) {
      if (!job) continue;
      if (typeof job.name === 'string' && !job.name.startsWith('generate-video')) continue;
      if (Number(job.data?.memberId) !== Number(memberId)) {
        skippedNotMine++;
        continue;
      }
      try {
        await job.remove();
        removedBull++;
        // job 移除后处理器不会再醒来,finally 兜底不到——必须在这里释放
        // 并发守卫租约,否则并发名额泄漏占死(视频延迟自轮询任务的持锁跨唤醒)
        this.concurrencyGuard.releaseByJobId(String(job.id));
      } catch {
        // 已被处理器领取:守卫的取消标记兜底(acquire 检查点中止)
      }
    }
    // 已提交远端的活跃任务同样尽力召回:interrupt + 删 history + 删 queue 条目。
    // 此前只预置取消标记不清远端,排队中的任务(remote queue_pending)会在远端
    // 一直滞留执行——多轮停止后僵尸堆积、新任务排长队(2026-10-20 build 版实测)
    let recalledRemote = 0;
    try {
      const activeJobs = await this.queue.getJobs(['active']);
      for (const job of activeJobs) {
        if (!job) continue;
        if (typeof job.name === 'string' && !job.name.startsWith('generate-video')) continue;
        if (Number(job.data?.memberId) !== Number(memberId)) continue;
        // bull v4 job.progress() 为同步取值(非 Promise),不可 .catch
        let taskId: string | undefined;
        try {
          taskId = ((job.progress() as unknown as { taskId?: string }) || {}).taskId;
        } catch {
          taskId = undefined;
        }
        if (!taskId) continue;
        // 尽力召回远端(单个失败不阻断其余)
        if (await this.recallComfyuiRemoteTask(taskId)) {
          recalledRemote++;
        }
      }
    } catch (e) {
      console.warn(`[clear-video] 远端召回遍历失败(忽略): ${(e as Error)?.message}`);
    }
    console.log(
      `[clear-video] memberId=${memberId} 守卫清空等待=${guardResult.cancelledWaiting} 活跃预置取消=${guardResult.markedActive} Bull移除=${removedBull}(他人任务跳过=${skippedNotMine}) 远端召回=${recalledRemote} IR中止纪元+1`,
    );
    return {
      success: true,
      data: { ...guardResult, removedBull, skippedNotMine, recalledRemote },
    };
  }
}
