import {
  Injectable,
  Module,
  Global,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import type {
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { randomUUID } from 'crypto';

/** 错误模式类型 */
type ErrorMode = 'none' | 'create-fail' | 'task-fail' | 'timeout';

/** Mock 任务信息 */
interface MockTask {
  model: string;
  createdAt: number;
  /** 该任务从创建到完成的延迟（毫秒），默认随机 30-60s */
  delayMs: number;
}

/**
 * 视频生成 Mock 拦截器 — 仅当 VIDEO_MOCK_ENABLED=true 时生效
 *
 * 功能：
 * 1. 模拟视频生成的 POST 创建 + GET 轮询流程
 * 2. 按模型 variant 统计运行中任务数，达到 concurrent_limit 时返回 429
 * 3. 通过 VIDEO_MOCK_ERROR 环境变量控制错误模式
 * 4. 通过 VIDEO_MOCK_DELAY_MS 控制任务完成延迟
 */
@Injectable()
class VideoMockInterceptor implements NestInterceptor {
  /** 所有 mock 任务：taskId → 任务信息 */
  private taskStore = new Map<string, MockTask>();

  /** 每个模型的运行中任务数（包含排队中的） */
  private runningCounts = new Map<string, number>();

  // Mock 样本视频池：从某次真实工作流快照中提取的生成视频地址，完成时随机返回一个
  private readonly MOCK_VIDEO_POOL: string[] = [
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782263756396_2b78ed.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782266482603_cc0497.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782269837631_3ad315.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782273739728_7b7355.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782302046664_08178e.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782344798635_95d4d4.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782346510220_c7ea89.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782347074192_503d49.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782347438842_f96436.mp4',
    'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782348060603_c42113.mp4',
  ];

  /** 任务完成延迟随机区间下限（毫秒） */
  private readonly DELAY_MIN_MS = 30000;
  /** 任务完成延迟随机区间上限（毫秒） */
  private readonly DELAY_MAX_MS = 60000;

  // POST 路由匹配: /api/creator/episode/:id/video 以及 /video-with-frames, /video-with-references
  private readonly POST_REGEX = /^\/api\/creator\/episode\/[^/]+\/video/;

  // GET 路由匹配: /api/creator/episode/:id/video-task/:taskId
  private readonly GET_REGEX =
    /^\/api\/creator\/episode\/[^/]+\/video-task\/([^/]+)$/;

  /**
   * 生成单个任务的完成延迟（毫秒）
   * - 设置了 VIDEO_MOCK_DELAY_MS 时，使用该固定值（用于精确测试排队/释放行为）
   * - 否则随机取 30-60s（DELAY_MIN_MS ~ DELAY_MAX_MS），每个任务延迟不同
   */
  private genTaskDelayMs(): number {
    const envVal = process.env.VIDEO_MOCK_DELAY_MS;
    if (envVal) {
      const parsed = parseInt(envVal, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return (
      this.DELAY_MIN_MS +
      Math.floor(Math.random() * (this.DELAY_MAX_MS - this.DELAY_MIN_MS + 1))
    );
  }

  /** 从样本视频池中随机取一个视频地址 */
  private pickRandomVideoUrl(): string {
    const pool = this.MOCK_VIDEO_POOL;
    return pool[Math.floor(Math.random() * pool.length)];
  }

  private getErrorMode(): ErrorMode {
    const mode = process.env.VIDEO_MOCK_ERROR;
    if (mode === 'create-fail' || mode === 'task-fail' || mode === 'timeout') {
      return mode;
    }
    return 'none';
  }

  /**
   * 获取模型的并发限制（从 model.json 读取，读不到则默认 5）
   * 注意：Mock 拦截器无法直接注入 ModelConfigService，这里使用硬编码默认值
   * 实际并发控制由 VariantConcurrencyGuard 在 Processor 层执行
   */
  private getConcurrentLimit(_model: string): number {
    // Mock 层使用统一的默认值 5，与 VariantConcurrencyGuard 的 DEFAULT_LIMITS 一致
    // 如需精确匹配 model.json 配置，可通过环境变量 VIDEO_MOCK_CONCURRENT_LIMIT 覆盖
    const envVal = process.env.VIDEO_MOCK_CONCURRENT_LIMIT;
    if (envVal) {
      const parsed = parseInt(envVal, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return 5;
  }

  intercept(context: ExecutionContext, next: CallHandler) {
    if (process.env.VIDEO_MOCK_ENABLED !== 'true') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest();
    const errorMode = this.getErrorMode();

    // POST: 创建视频生成任务
    if (req.method === 'POST' && this.POST_REGEX.test(req.path)) {
      // Preview 模式：透传给真实 Controller 处理
      if (req.body?.preview === true) {
        return next.handle();
      }

      // 错误模式：创建失败
      if (errorMode === 'create-fail') {
        console.log(`[VideoMock] POST ${req.path} → ERROR: create-fail`);
        return of({
          success: false,
          error: 'Mock: 视频生成任务创建失败（create-fail 模式）',
        });
      }

      const model = req.body?.model || 'default-video';
      const concurrentLimit = this.getConcurrentLimit(model);
      const currentRunning = this.runningCounts.get(model) ?? 0;

      // 并发控制：超出限制时抛出 HTTP 429（让前端 apiRequest 正确识别）
      if (currentRunning >= concurrentLimit) {
        const retryAfter = 5; // 秒
        console.log(
          `[VideoMock] POST ${req.path} model=${model} → 429 并发超限 (${currentRunning}/${concurrentLimit})`,
        );
        return throwError(
          () =>
            new HttpException(
              {
                success: false,
                message: `模型 ${model} 已达到最大并发数 ${concurrentLimit}，请等待任务完成`,
                retryAfter,
              },
              HttpStatus.TOO_MANY_REQUESTS,
            ),
        );
      }

      const taskId = `mock-${randomUUID()}`;
      const delayMs = this.genTaskDelayMs();
      this.taskStore.set(taskId, { model, createdAt: Date.now(), delayMs });
      this.runningCounts.set(model, currentRunning + 1);
      console.log(
        `[VideoMock] POST ${req.path} model=${model} → taskId=${taskId} delay=${delayMs}ms running=${currentRunning + 1}/${concurrentLimit} errorMode=${errorMode}`,
      );
      return of({
        success: true,
        data: { taskId },
      });
    }

    // GET: 查询任务状态
    const getMatch =
      req.method === 'GET' ? this.GET_REGEX.exec(req.path) : null;
    if (getMatch) {
      const taskId = getMatch[1];
      const taskInfo = this.taskStore.get(taskId);
      const elapsed = taskInfo ? Date.now() - taskInfo.createdAt : Infinity;
      const delayMs = taskInfo?.delayMs ?? this.genTaskDelayMs();
      const done = elapsed >= delayMs;

      // 错误模式：永远 running（模拟超时）
      if (errorMode === 'timeout') {
        console.log(
          `[VideoMock] GET ${req.path} → running (timeout 模式) elapsed=${elapsed}ms`,
        );
        return of({
          success: true,
          data: { taskId, status: 'running', videoUrl: '' },
        });
      }

      // 错误模式：任务执行失败
      if (errorMode === 'task-fail') {
        // 任务失败时释放并发计数
        if (taskInfo) {
          const count = this.runningCounts.get(taskInfo.model) ?? 1;
          this.runningCounts.set(taskInfo.model, Math.max(0, count - 1));
          this.taskStore.delete(taskId);
        }
        console.log(
          `[VideoMock] GET ${req.path} → failed (task-fail 模式) elapsed=${elapsed}ms`,
        );
        return of({
          success: true,
          data: { taskId, status: 'failed', videoUrl: '' },
        });
      }

      const status = done ? 'completed' : 'running';
      const videoUrl = done ? this.pickRandomVideoUrl() : '';

      // 任务完成时释放并发计数
      if (done && taskInfo) {
        const count = this.runningCounts.get(taskInfo.model) ?? 1;
        const newCount = Math.max(0, count - 1);
        this.runningCounts.set(taskInfo.model, newCount);
        this.taskStore.delete(taskId);
        console.log(
          `[VideoMock] GET ${req.path} → completed, model=${taskInfo.model} running=${newCount}/${this.getConcurrentLimit(taskInfo.model)}`,
        );
      } else {
        console.log(
          `[VideoMock] GET ${req.path} → status=${status} elapsed=${elapsed}ms`,
        );
      }

      return of({
        success: true,
        data: { taskId, status, videoUrl },
      });
    }

    return next.handle();
  }
}

@Global()
@Module({
  providers: [{ provide: APP_INTERCEPTOR, useClass: VideoMockInterceptor }],
})
export class VideoMockModule {}
