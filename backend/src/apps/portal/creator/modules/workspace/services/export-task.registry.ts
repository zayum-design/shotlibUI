import { randomUUID } from 'crypto';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import * as fs from 'fs/promises';

/**
 * 导出任务注册表(进程内异步打包任务的生命周期管理)
 *
 * 背景:export-zip 曾是同步模式——单个 HTTP 请求内完成 122s+ 的资产打包,
 * 期间零字节输出,浏览器(Chrome)对零首字节请求约 120s 超时断开连接,
 * 后端打包完成开始写流时报 ERR_STREAM_PREMATURE_CLOSE,导出必然失败。
 * (2026-10-27 排障,.build/backend.log 两次实证:124.1s/124.7s 均 Premature close)
 *
 * 方案:POST 立即返回 taskId(<1s 首字节)→ 本注册表后台执行打包 →
 * 前端轮询 status → 完成后 GET 流式下载(下载首字节即时,不受 120s 限制)。
 *
 * 为什么不用 BullMQ:打包是纯 IO 密集(下载资产/复制文件/zip 流式压缩),
 * 在 API 进程内后台执行不会阻塞事件循环;zip 落在本机磁盘,跨进程 worker
 * 反而复杂化文件归属与清理。
 *
 * 生命周期:
 * - processing → completed / failed(由 runner 驱动)
 * - completed 后 zip 保留 30 分钟供(重)下载,到期惰性清理(删文件+条目)
 * - processing 超 15 分钟兜底标 failed(防 runner 卡死占位,导致同项目无法发起新导出)
 * - 注册表条目上限 100,超出时先清过期再拒绝(防内存无限增长)
 */

export interface ExportTaskState {
  taskId: string;
  memberId: number;
  projectId: string;
  category: string;
  status: 'processing' | 'completed' | 'failed';
  /** completed 时有效:zip 文件绝对路径 */
  zipPath?: string;
  /** completed 时有效:zip 字节数 */
  fileSize?: number;
  /** completed 时有效:打包入 zip 的资产图数量 */
  savedImagesCount?: number;
  /** failed 时有效:失败原因 */
  error?: string;
  createdAt: number;
  /** completed/failed 时有效 */
  finishedAt?: number;
}

/** completed 任务及其 zip 文件的保留时长(30 分钟) */
const COMPLETED_TTL_MS = 30 * 60 * 1000;
/** processing 兜底超时(15 分钟):超时标 failed,不中断实际打包进程 */
const PROCESSING_TIMEOUT_MS = 15 * 60 * 1000;
/** 注册表条目上限 */
const MAX_TASKS = 100;

@Injectable()
export class ExportTaskRegistry implements OnModuleDestroy {
  private readonly tasks = new Map<string, ExportTaskState>();

  /** 模块销毁时尽力清理所有已完成任务的 zip 文件(进程退出的兜底) */
  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled(
      [...this.tasks.values()]
        .filter((t) => t.zipPath)
        .map((t) => fs.unlink(t.zipPath!).catch(() => undefined)),
    );
  }

  /**
   * 创建导出任务;同 (memberId, projectId) 已有 processing 任务时直接复用,
   * 避免用户连点两次触发 122s×2 的重复打包(两次产物内容相同)。
   *
   * @param runner 实际执行打包的回调(通常包一层 workspaceService.exportWorkflowZip),
   *               由调用方注入;注册表只管状态流转与文件清理
   * @returns 任务状态(含 taskId)
   */
  async createOrReuse(
    memberId: number,
    projectId: string,
    category: string,
    runner: (taskId: string) => Promise<{ zipPath: string; savedImages: string[] }>,
  ): Promise<ExportTaskState> {
    this.cleanupExpired();

    // 复用进行中的任务:同项目同用户
    for (const task of this.tasks.values()) {
      if (
        task.memberId === memberId &&
        task.projectId === projectId &&
        task.status === 'processing'
      ) {
        console.log(
          `[exportZipTask] 复用进行中任务 taskId=${task.taskId} projectId=${projectId} memberId=${memberId}`,
        );
        return { ...task };
      }
    }

    if (this.tasks.size >= MAX_TASKS) {
      throw new Error(
        `导出任务数已达上限(${MAX_TASKS}),请稍后再试(已完成任务 30 分钟后自动清理)`,
      );
    }

    const taskId = randomUUID();
    const task: ExportTaskState = {
      taskId,
      memberId,
      projectId,
      category,
      status: 'processing',
      createdAt: Date.now(),
    };
    this.tasks.set(taskId, task);
    console.log(
      `[exportZipTask] 任务创建 taskId=${taskId} projectId=${projectId} category=${category} memberId=${memberId}, 当前任务数=${this.tasks.size}`,
    );

    // 后台执行,不阻塞 HTTP 响应(fire-and-forget,失败只落任务状态)
    void this.runTask(task, runner);

    return { ...task };
  }

  private async runTask(
    task: ExportTaskState,
    runner: (taskId: string) => Promise<{ zipPath: string; savedImages: string[] }>,
  ): Promise<void> {
    const startTime = Date.now();
    try {
      const { zipPath, savedImages } = await runner(task.taskId);
      const stat = await fs.stat(zipPath);
      task.status = 'completed';
      task.zipPath = zipPath;
      task.fileSize = stat.size;
      task.savedImagesCount = savedImages.length;
      task.finishedAt = Date.now();
      console.log(
        `[exportZipTask] 任务完成 taskId=${task.taskId} zipPath=${zipPath} fileSize=${stat.size} savedImages=${savedImages.length} 耗时=${Date.now() - startTime}ms`,
      );
    } catch (e) {
      task.status = 'failed';
      task.error = e instanceof Error ? e.message : '未知错误';
      task.finishedAt = Date.now();
      console.error(
        `[exportZipTask] 任务失败 taskId=${task.taskId} 耗时=${Date.now() - startTime}ms error=`,
        e,
      );
    }
  }

  /**
   * 查询任务(带属主校验与惰性过期清理)
   * @throws 任务不存在(含已过期清理)/ 非任务属主访问
   */
  get(taskId: string, memberId: number): ExportTaskState {
    this.cleanupExpired();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new ExportTaskNotFoundError(
        `导出任务不存在或已过期(完成后保留 ${COMPLETED_TTL_MS / 60000} 分钟),请重新发起导出`,
      );
    }
    if (task.memberId !== memberId) {
      // 属主不符:不泄露任务存在性,统一报"不存在"
      throw new ExportTaskNotFoundError('导出任务不存在或已过期,请重新发起导出');
    }
    // processing 超时兜底:runner 卡死时释放占位,让用户能重新发起
    if (
      task.status === 'processing' &&
      Date.now() - task.createdAt > PROCESSING_TIMEOUT_MS
    ) {
      task.status = 'failed';
      task.error = `打包超时(超过 ${PROCESSING_TIMEOUT_MS / 60000} 分钟),请重试`;
      task.finishedAt = Date.now();
      console.warn(
        `[exportZipTask] 任务兜底超时置为 failed taskId=${taskId} projectId=${task.projectId}`,
      );
    }
    return { ...task };
  }

  /**
   * 惰性清理(每次创建/查询时顺带执行,不引入常驻定时器):
   * - completed/failed 超过 TTL:删除 zip 文件与条目
   * - processing 超时的条目保留(由 get 的兜底逻辑置 failed 后,下轮再按 TTL 清)
   */
  private cleanupExpired(): void {
    const now = Date.now();
    for (const [taskId, task] of this.tasks) {
      const finishedAt = task.finishedAt;
      if (
        finishedAt !== undefined &&
        now - finishedAt > COMPLETED_TTL_MS
      ) {
        if (task.zipPath) {
          // 背景删除失败不影响条目回收(文件由 getBasePath 目录兜底)
          void fs.unlink(task.zipPath).catch((e) => {
            console.warn(
              `[exportZipTask] 清理过期 zip 失败 taskId=${taskId} zipPath=${task.zipPath}:`,
              e instanceof Error ? e.message : e,
            );
          });
        }
        this.tasks.delete(taskId);
        console.log(
          `[exportZipTask] 过期任务已清理 taskId=${taskId} status=${task.status}`,
        );
      }
    }
  }
}

/** 任务不存在/非属主/已过期——controller 统一映射 404 */
export class ExportTaskNotFoundError extends Error {}
