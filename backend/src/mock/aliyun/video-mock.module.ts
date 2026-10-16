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

/** 阿里云视频模型 ID 前缀 */
const ALIYUN_VIDEO_PREFIXES = ['wan', 'happyhorse'];

/** 错误模式类型 */
type ErrorMode = 'none' | 'create-fail' | 'task-fail' | 'timeout';

/** Mock 任务信息 */
interface MockTask {
  model: string;
  createdAt: number;
}

/** 检查模型 ID 是否属于阿里云 */
function isAliyunModel(modelId: unknown): boolean {
  if (typeof modelId !== 'string' || !modelId) return false;
  return ALIYUN_VIDEO_PREFIXES.some((prefix) =>
    modelId.toLowerCase().startsWith(prefix),
  );
}

/**
 * 阿里云视频生成 Mock 拦截器 — 仅当 ALIYUN_VIDEO_MOCK_ENABLED=true 且请求模型为阿里云时生效
 *
 * 功能：
 * 1. 模拟阿里云视频生成的 POST 创建 + GET 轮询流程
 * 2. 按模型 variant 统计运行中任务数，达到 concurrent_limit 时返回 429
 * 3. 通过 ALIYUN_VIDEO_MOCK_ERROR 环境变量控制错误模式
 * 4. 通过 ALIYUN_VIDEO_MOCK_DELAY_MS 控制任务完成延迟
 */
@Injectable()
class AliyunVideoMockInterceptor implements NestInterceptor {
  /** 所有 mock 任务：taskId → 任务信息 */
  private taskStore = new Map<string, MockTask>();

  /** 每个模型的运行中任务数 */
  private runningCounts = new Map<string, number>();

  private MOCK_VIDEO_URL =
    'https://ark-content-generation-cn-beijing.tos-cn-beijing.volces.com/doubao-seedance-1-5-pro/02177933766463500000000000000000000ffffac177d8958dab8.mp4';

  // POST: /api/creator/episode/:id/video 及 /video-with-frames, /video-with-references
  private readonly POST_REGEX = /^\/api\/creator\/episode\/[^/]+\/video/;

  // GET: /api/creator/episode/:id/video-task/:taskId
  private readonly GET_REGEX =
    /^\/api\/creator\/episode\/[^/]+\/video-task\/([^/]+)$/;

  /** 获取任务完成延迟（毫秒） */
  private getDelayMs(): number {
    const envVal = process.env.ALIYUN_VIDEO_MOCK_DELAY_MS;
    if (envVal) {
      const parsed = parseInt(envVal, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return 3000; // 默认 3 秒
  }

  private getErrorMode(): ErrorMode {
    const mode = process.env.ALIYUN_VIDEO_MOCK_ERROR;
    if (mode === 'create-fail' || mode === 'task-fail' || mode === 'timeout') {
      return mode;
    }
    return 'none';
  }

  /**
   * 获取模型的并发限制
   * Mock 层使用默认值 5，可通过 ALIYUN_VIDEO_MOCK_CONCURRENT_LIMIT 环境变量覆盖
   */
  private getConcurrentLimit(_model: string): number {
    const envVal = process.env.ALIYUN_VIDEO_MOCK_CONCURRENT_LIMIT;
    if (envVal) {
      const parsed = parseInt(envVal, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return 5;
  }

  intercept(context: ExecutionContext, next: CallHandler) {
    if (process.env.ALIYUN_VIDEO_MOCK_ENABLED !== 'true') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest();
    const errorMode = this.getErrorMode();

    // POST: 仅当请求模型为阿里云时才 mock
    if (req.method === 'POST' && this.POST_REGEX.test(req.path)) {
      // Preview 模式：透传给真实 Controller 处理
      if (req.body?.preview === true) {
        return next.handle();
      }

      if (!isAliyunModel(req.body?.model)) {
        return next.handle();
      }

      // 错误模式：创建失败
      if (errorMode === 'create-fail') {
        console.log(
          `[AliyunVideoMock] POST ${req.path} model=${req.body?.model} → ERROR: create-fail`,
        );
        return of({
          success: false,
          error: 'Mock: 阿里云视频生成任务创建失败（create-fail 模式）',
        });
      }

      const model = req.body?.model || 'default-aliyun';
      const concurrentLimit = this.getConcurrentLimit(model);
      const currentRunning = this.runningCounts.get(model) ?? 0;

      // 并发控制：超出限制时抛出 HTTP 429（让前端 apiRequest 正确识别）
      if (currentRunning >= concurrentLimit) {
        const retryAfter = 5; // 秒
        console.log(
          `[AliyunVideoMock] POST ${req.path} model=${model} → 429 并发超限 (${currentRunning}/${concurrentLimit})`,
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

      const taskId = `mock-aliyun-${randomUUID()}`;
      this.taskStore.set(taskId, { model, createdAt: Date.now() });
      this.runningCounts.set(model, currentRunning + 1);
      console.log(
        `[AliyunVideoMock] POST ${req.path} model=${model} → taskId=${taskId} running=${currentRunning + 1}/${concurrentLimit} errorMode=${errorMode}`,
      );
      return of({
        success: true,
        data: { taskId },
      });
    }

    // GET: 仅 mock 阿里云生成的 taskId
    const getMatch =
      req.method === 'GET' ? this.GET_REGEX.exec(req.path) : null;
    if (getMatch) {
      const taskId = getMatch[1];
      if (!taskId.startsWith('mock-aliyun-')) {
        return next.handle();
      }

      const taskInfo = this.taskStore.get(taskId);
      const elapsed = taskInfo ? Date.now() - taskInfo.createdAt : Infinity;
      const delayMs = this.getDelayMs();

      // 错误模式：永远 running（模拟超时）
      if (errorMode === 'timeout') {
        console.log(
          `[AliyunVideoMock] GET ${req.path} → running (timeout 模式) elapsed=${elapsed}ms`,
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
          `[AliyunVideoMock] GET ${req.path} → failed (task-fail 模式) elapsed=${elapsed}ms`,
        );
        return of({
          success: true,
          data: { taskId, status: 'failed', videoUrl: '' },
        });
      }

      const done = elapsed >= delayMs;
      const status = done ? 'completed' : 'running';
      const videoUrl = done ? this.MOCK_VIDEO_URL : '';

      // 任务完成时释放并发计数
      if (done && taskInfo) {
        const count = this.runningCounts.get(taskInfo.model) ?? 1;
        const newCount = Math.max(0, count - 1);
        this.runningCounts.set(taskInfo.model, newCount);
        this.taskStore.delete(taskId);
        console.log(
          `[AliyunVideoMock] GET ${req.path} → completed, model=${taskInfo.model} running=${newCount}/${this.getConcurrentLimit(taskInfo.model)}`,
        );
      } else {
        console.log(
          `[AliyunVideoMock] GET ${req.path} → status=${status} elapsed=${elapsed}ms`,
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
  providers: [
    { provide: APP_INTERCEPTOR, useClass: AliyunVideoMockInterceptor },
  ],
})
export class AliyunVideoMockModule {}
