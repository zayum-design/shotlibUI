import {
  Controller,
  Post,
  Body,
  Param,
  Get,
  Res,
  Req,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import type { Response, Request } from 'express';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createReadStream } from 'fs';
import { pipeline } from 'stream/promises';
import { type CloudProvider } from '../../application/services/cloud-storage.service';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { WorkspaceService } from '../../application/services/workspace.service';
import { CloudUrlReplacerService } from '../../application/services/cloud-url-replacer.service';
import {
  ExportTaskRegistry,
  ExportTaskNotFoundError,
  type ExportTaskState,
} from '../../application/services/export-task.registry';

// 配置 ffmpeg 路径
ffmpeg.setFfmpegPath(ffmpegInstaller.path);

// 工作流数据接口
interface Character {
  id: string;
  name: string;
  avatarImages?: Array<{ imageUrl: string; isGenerating: boolean }>;
  multiViewImages?: Array<{ imageUrl: string; isGenerating: boolean }>;
  fullBodyImages?: Array<{ imageUrl: string; isGenerating: boolean }>;
}

interface Scene {
  id: string;
  name: string;
  imageUrls?: string[];
}

interface WorkflowData {
  topic: string;
  script: string;
  characters: Character[];
  scenes: Scene[];
  episodes: any[];
  [key: string]: any;
}

interface SyncRequest {
  workflowData: WorkflowData;
  category?: string;
}

interface SyncResponse {
  success: boolean;
  message: string;
  data?: {
    workflowPath: string;
    filesPath: string;
    savedImages: string[];
  };
}

interface CloudSyncRequest {
  provider: CloudProvider;
  workflowData: WorkflowData;
  category?: string;
}

interface CloudSyncResponse {
  success: boolean;
  message: string;
  data?: {
    uploaded: string[];
    failed: string[];
    urlMapping?: Record<string, string>;
    workflowData?: WorkflowData;
  };
}

@Controller(['api/workspace', 'api/creator/workspace'])
@ApiTags('workspace', '工作区管理')
export class WorkspaceController {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly urlReplacer: CloudUrlReplacerService,
    private readonly exportTaskRegistry: ExportTaskRegistry,
  ) {}

  @Post('sync/:projectId')
  @ApiOperation({
    summary: '同步工作流到本地',
    description: '将整个创作流程的数据保存到本地，包括workflow.json和所有图片',
  })
  @ApiParam({ name: 'projectId', description: '项目ID', type: String })
  @ApiResponse({ status: 200, description: '同步成功', type: Object })
  @ApiResponse({ status: 500, description: '同步失败', type: Object })
  async syncWorkflow(
    @Param('projectId') projectId: string,
    @Body() body: SyncRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<SyncResponse> {
    try {
      const { workflowData, category = 'drama' } = body;
      const { projectPath, filesPath, savedImages } =
        await this.workspaceService.prepareWorkflowLocal(
          projectId,
          workflowData,
          category,
          memberId,
        );

      return {
        success: true,
        message: `同步成功！已保存 ${savedImages.length} 个文件`,
        data: {
          workflowPath: projectPath,
          filesPath: projectPath,
          savedImages: savedImages,
        },
      };
    } catch (error) {
      console.error('[syncWorkflow] 同步失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `同步失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * 导出工作流为 zip 打包文件
   *
   * @deprecated 同步模式:打包(大项目 120s+)期间零字节输出,浏览器约 120s 断开连接,
   * 导出必然失败。前端已改走异步三段式(下方 start/status/download);保留本端点仅为
   * 兼容潜在外部调用,不再由前端使用。
   */
  @Post('export-zip/:projectId')
  @ApiOperation({
    summary: '导出工作流为 zip 文件',
    description:
      '下载包含 workflow.json 和所有资产图片的 zip 打包文件，JSON 中使用相对路径',
  })
  @ApiParam({ name: 'projectId', description: '项目ID', type: String })
  @ApiResponse({ status: 200, description: '返回 zip 文件流' })
  @ApiResponse({ status: 500, description: '导出失败', type: Object })
  async exportWorkflowZip(
    @Param('projectId') projectId: string,
    @Body() body: SyncRequest,
    @Res() res: Response,
    @CurrentUser('id') memberId: number,
  ): Promise<void> {
    const startTime = Date.now();
    console.log(
      `[exportWorkflowZip] >>> 收到请求 projectId=${projectId} category=${body.category || 'drama'} memberId=${memberId}`,
    );
    try {
      const { workflowData, category = 'drama' } = body;
      const { zipPath, savedImages } =
        await this.workspaceService.exportWorkflowZip(
          projectId,
          workflowData,
          category,
          memberId,
        );
      console.log(
        `[exportWorkflowZip] service 返回 zipPath=${zipPath}, savedImages=${savedImages.length}`,
      );

      const stat = await fs.stat(zipPath);
      console.log(`[exportWorkflowZip] zip 文件大小=${stat.size} bytes`);

      // 显式设置 200，覆盖 NestJS POST 默认的 201，避免 fetch 客户端异常
      res.status(200);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${projectId}.zip"`,
      );
      res.setHeader('Content-Length', stat.size);

      console.log(`[exportWorkflowZip] 开始流式传输 zip 文件...`);
      try {
        await pipeline(createReadStream(zipPath), res);
        console.log(`[exportWorkflowZip] zip 文件流传输完成`);
      } finally {
        await fs.unlink(zipPath).catch((e) => {
          console.warn('[exportWorkflowZip] 清理 zip 文件失败:', e);
        });
      }
    } catch (error) {
      console.error('[exportWorkflowZip] 导出失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `导出失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // ============ 导出工作流 zip(异步三段式) ============
  // 根因:旧同步端点在单个请求内完成 122s+ 打包,零首字节触发浏览器 ~120s 超时断连
  // (ERR_STREAM_PREMATURE_CLOSE)。改为:start 立即返回 taskId(首字节 <1s)→
  // 后台打包 → 前端轮询 status → completed 后 GET download 流式下载(首字节即时)。
  // 每段连接都有即时字节,彻底消除 120s 零首字节窗口。

  /**
   * 发起异步导出:立即返回 taskId,打包在后台执行
   */
  @Post('export-zip/:projectId/start')
  @ApiOperation({
    summary: '发起异步导出 zip',
    description:
      '立即返回导出任务ID,打包在后台执行;用 GET export-task/:taskId/status 轮询,完成后用 GET export-task/:taskId/download 下载',
  })
  @ApiParam({ name: 'projectId', description: '项目ID', type: String })
  @ApiResponse({ status: 201, description: '任务已创建(或复用进行中任务)', type: Object })
  @ApiResponse({ status: 500, description: '发起失败', type: Object })
  async startExportZip(
    @Param('projectId') projectId: string,
    @Body() body: SyncRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<{
    success: boolean;
    message: string;
    data: { taskId: string; status: string };
  }> {
    const startTime = Date.now();
    const category = body.category || 'drama';
    console.log(
      `[exportZipTask] >>> 发起异步导出 projectId=${projectId} category=${category} memberId=${memberId}`,
    );
    try {
      const { workflowData } = body;
      const task = await this.exportTaskRegistry.createOrReuse(
        memberId,
        projectId,
        category,
        async () =>
          this.workspaceService.exportWorkflowZip(
            projectId,
            workflowData,
            category,
            memberId,
          ),
      );
      console.log(
        `[exportZipTask] 发起完成 taskId=${task.taskId} status=${task.status} 耗时=${Date.now() - startTime}ms`,
      );
      return {
        success: true,
        message: '导出任务已开始,请轮询任务状态',
        data: { taskId: task.taskId, status: task.status },
      };
    } catch (error) {
      console.error('[exportZipTask] 发起失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `发起导出失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * 查询导出任务状态
   */
  @Get('export-task/:taskId/status')
  @ApiOperation({
    summary: '查询导出任务状态',
    description: '返回 processing / completed / failed;completed 含文件大小与资产数',
  })
  @ApiParam({ name: 'taskId', description: '导出任务ID', type: String })
  @ApiResponse({ status: 200, description: '任务状态', type: Object })
  @ApiResponse({ status: 404, description: '任务不存在/已过期/非属主', type: Object })
  getExportTaskStatus(
    @Param('taskId') taskId: string,
    @CurrentUser('id') memberId: number,
  ): {
    success: boolean;
    data: {
      taskId: string;
      status: 'processing' | 'completed' | 'failed';
      error?: string;
      fileSize?: number;
      savedImagesCount?: number;
    };
  } {
    try {
      const task = this.exportTaskRegistry.get(taskId, memberId);
      return {
        success: true,
        data: {
          taskId: task.taskId,
          status: task.status,
          error: task.error,
          fileSize: task.fileSize,
          savedImagesCount: task.savedImagesCount,
        },
      };
    } catch (error) {
      // 任务不存在/过期/非属主统一 404,与 registry 的语义对齐
      const notFound =
        error instanceof ExportTaskNotFoundError ? error : null;
      if (notFound) {
        throw new HttpException(
          { success: false, message: notFound.message },
          HttpStatus.NOT_FOUND,
        );
      }
      console.error('[exportZipTask] 查询状态失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `查询导出任务失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * 下载已完成的导出 zip(流式传输,首字节即时)
   */
  @Get('export-task/:taskId/download')
  @ApiOperation({
    summary: '下载导出 zip',
    description: '流式返回打包完成的 zip 文件;完成后 30 分钟内可重复下载',
  })
  @ApiParam({ name: 'taskId', description: '导出任务ID', type: String })
  @ApiResponse({ status: 200, description: 'zip 文件流' })
  @ApiResponse({ status: 404, description: '任务不存在/未完成/已过期', type: Object })
  @ApiResponse({ status: 500, description: '下载失败', type: Object })
  async downloadExportZip(
    @Param('taskId') taskId: string,
    @Res() res: Response,
    @CurrentUser('id') memberId: number,
  ): Promise<void> {
    console.log(
      `[exportZipTask] >>> 下载请求 taskId=${taskId} memberId=${memberId}`,
    );
    let task: ExportTaskState;
    try {
      task = this.exportTaskRegistry.get(taskId, memberId);
    } catch (error) {
      const notFound = error instanceof ExportTaskNotFoundError ? error : null;
      if (notFound) {
        throw new HttpException(
          { success: false, message: notFound.message },
          HttpStatus.NOT_FOUND,
        );
      }
      throw error;
    }
    if (task.status !== 'completed' || !task.zipPath) {
      throw new HttpException(
        {
          success: false,
          message:
            task.status === 'processing'
              ? '打包尚未完成,请先轮询状态至 completed'
              : `导出任务不可下载(status=${task.status}${task.error ? `, ${task.error}` : ''})`,
        },
        HttpStatus.NOT_FOUND,
      );
    }

    try {
      const stat = await fs.stat(task.zipPath);
      // 下载用项目名命名(去掉 zipPath 的 memberId/category/时间戳成分,用户体验更友好)
      const downloadName = `${task.projectId}.zip`;
      res.status(200);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${downloadName}"`,
      );
      res.setHeader('Content-Length', stat.size);
      console.log(
        `[exportZipTask] 开始流式下载 taskId=${taskId} size=${stat.size} bytes`,
      );
      // zip 生命周期由注册表 TTL 管理(完成后保留 30 分钟),此处传输完不删,
      // 支持用户重复下载/下载中断重试
      await pipeline(createReadStream(task.zipPath), res);
      console.log(`[exportZipTask] 下载传输完成 taskId=${taskId}`);
    } catch (error) {
      // 浏览器取消下载/断开属正常场景(Premature close),warn 不走 500;
      // 头未发时(文件 stat 失败等)才回 500
      if (res.headersSent) {
        console.warn(
          `[exportZipTask] 下载传输中断(多为客户端取消) taskId=${taskId}:`,
          error instanceof Error ? error.message : error,
        );
        res.destroy();
        return;
      }
      console.error('[exportZipTask] 下载失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `下载失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * 同步工作流到云端
   */
  @Post('cloud-sync/:projectId')
  @ApiOperation({
    summary: '同步工作流到云端',
    description: '将整个创作流程的数据同步到远程存储（S3 或 OSS）',
  })
  @ApiParam({ name: 'projectId', description: '项目ID', type: String })
  @ApiResponse({ status: 200, description: '同步成功', type: Object })
  @ApiResponse({ status: 500, description: '同步失败', type: Object })
  async syncWorkflowToCloud(
    @Param('projectId') projectId: string,
    @Body() body: CloudSyncRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<CloudSyncResponse> {
    try {
      const { provider, workflowData, category = 'drama' } = body;

      // 1. 先准备本地数据（本地 workflow.json 保留本地路径不变）
      const { projectPath, savedImages, updatedWorkflowData } =
        await this.workspaceService.prepareWorkflowLocal(
          projectId,
          workflowData,
          category,
          memberId,
        );

      // 2. 收集所有需要上传的文件（图片）
      const filesToUpload: Array<{ localPath: string; key: string }> = [];
      for (const relativePath of savedImages) {
        filesToUpload.push({
          localPath: path.join(projectPath, relativePath),
          key: relativePath,
        });
      }

      // 2.1 收集 uploads/ai-assets/ 目录下的文件（UPLOAD_MODE=local 时图片存在此目录）
      // 这些文件上传到云端时使用自身的相对路径作为 key，不拼接 workspace prefix，
      // 确保云端路径与 AiAssetProxyService.uploadToOSS 上传的路径一致。
      const uploadsAssetFiles =
        this.collectUploadsAssetFiles(updatedWorkflowData);
      const uploadsFilesToUpload: Array<{ localPath: string; key: string }> =
        [];
      for (const entry of uploadsAssetFiles) {
        try {
          await fs.access(entry.localPath);
          uploadsFilesToUpload.push({
            localPath: entry.localPath,
            key: entry.key,
          });
        } catch {
          console.warn(
            `[syncWorkflowToCloud] uploads/ai-assets/ 文件不存在: ${entry.localPath}`,
          );
        }
      }

      const prefix = `data/${memberId}/${category}/workflow/${projectId}`;

      // 3. 先上传 workspace 图片到云端
      const { uploaded: uploadedImages, failed: failedImages } =
        await this.workspaceService.cloudStorageService.uploadFiles(
          provider,
          prefix,
          projectPath,
          filesToUpload,
        );

      // 3.1 上传 uploads/ai-assets/ 文件到云端（使用空 prefix，保持原始路径）
      let uploadedUploadsAssets: string[] = [];
      if (uploadsFilesToUpload.length > 0) {
        const uploadsBaseDir = path.join(process.cwd());
        const uploadsResult =
          await this.workspaceService.cloudStorageService.uploadFiles(
            provider,
            '', // 空 prefix：uploads/ai-assets/ 文件保持原始相对路径作为 OSS key
            uploadsBaseDir,
            uploadsFilesToUpload,
          );
        uploadedUploadsAssets = uploadsResult.uploaded;
        failedImages.push(...uploadsResult.failed);
      }

      // 构建 URL 映射表（本地路径 -> 云端地址）
      const urlMapping: Record<string, string> = {};
      const getCloudUrl = (key: string) =>
        this.workspaceService.cloudStorageService.getPublicUrl(
          provider,
          prefix,
          key,
        );
      const getUploadsCloudUrl = (key: string) =>
        this.workspaceService.cloudStorageService.getPublicUrl(
          provider,
          '', // 空 prefix
          key,
        );
      for (const relativePath of uploadedImages) {
        const localPath = `/api/workspace/${projectId}/${relativePath}`;
        urlMapping[localPath] = getCloudUrl(relativePath);
      }
      // 补充 uploads/ai-assets/ URL 映射（使用空 prefix 的云端地址）
      for (const entry of uploadsAssetFiles) {
        if (uploadedUploadsAssets.includes(entry.key)) {
          urlMapping[entry.originalUrl] = getUploadsCloudUrl(entry.key);
        }
      }

      if (failedImages.length > 0) {
        return {
          success: false,
          message: `云端同步部分失败：文件上传成功 ${uploadedImages.length}/${filesToUpload.length}`,
          data: { uploaded: uploadedImages, failed: failedImages, urlMapping },
        };
      }

      // 4. 构建带云端 URL 的 workflow.json 并上传
      const cloudWorkflowData = this.urlReplacer.replaceUrls(
        updatedWorkflowData,
        category,
        projectId,
        getCloudUrl,
      );

      // 关键修复：上传云端的 workflow.json 不应包含原项目 assetId，避免跨项目/跨环境解析失败
      const cloudWorkflowDataForUpload =
        this.urlReplacer.stripProjectAssetIds(cloudWorkflowData);

      // 保存云端版 workflow.json 到临时文件并上传
      const cloudWorkflowPath = path.join(projectPath, 'workflow-cloud.json');
      await fs.writeFile(
        cloudWorkflowPath,
        JSON.stringify(cloudWorkflowDataForUpload, null, 2),
        'utf-8',
      );

      const { uploaded: uploadedWorkflow, failed: failedWorkflow } =
        await this.workspaceService.cloudStorageService.uploadFiles(
          provider,
          prefix,
          projectPath,
          [{ localPath: cloudWorkflowPath, key: 'workflow.json' }],
        );

      const total = filesToUpload.length + 1;
      const successCount = uploadedImages.length + uploadedWorkflow.length;
      const failedCount = failedImages.length + failedWorkflow.length;
      const allUploaded = [...uploadedImages, ...uploadedWorkflow];
      const allFailed = [...failedImages, ...failedWorkflow];

      if (failedCount > 0) {
        return {
          success: false,
          message: `云端同步部分失败：成功 ${successCount}/${total} 个文件`,
          data: {
            uploaded: allUploaded,
            failed: allFailed,
            urlMapping,
            workflowData: cloudWorkflowData,
          },
        };
      }

      return {
        success: true,
        message: `云端同步成功！共上传 ${successCount} 个文件`,
        data: {
          uploaded: allUploaded,
          failed: allFailed,
          urlMapping,
          workflowData: cloudWorkflowData,
        },
      };
    } catch (error) {
      console.error('[syncWorkflowToCloud] 同步失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `云端同步失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * 获取工作流JSON
   */
  @Get(':projectId/workflow.json')
  @ApiOperation({ summary: '获取工作流JSON文件' })
  @ApiParam({ name: 'projectId', description: '项目ID', type: String })
  @ApiResponse({ status: 200, description: '返回JSON文件' })
  @ApiResponse({ status: 404, description: '文件不存在' })
  async getWorkflowJson(
    @Param('projectId') projectId: string,
    @Res() res: Response,
    @CurrentUser('id') memberId: number,
  ): Promise<void> {
    try {
      const projectPath = await this.workspaceService.findProjectPath(
        projectId,
        memberId,
      );
      if (!projectPath) {
        throw new HttpException('工作流文件不存在', HttpStatus.NOT_FOUND);
      }
      const filePath = path.join(projectPath, 'workflow.json');
      await fs.access(filePath);

      res.setHeader('Content-Type', 'application/json');
      res.sendFile(path.resolve(filePath));
    } catch {
      throw new HttpException('工作流文件不存在', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * 获取图片文件（支持子目录）
   */
  @Get(':projectId/*')
  @ApiOperation({ summary: '获取工作流图片文件' })
  @ApiParam({ name: 'projectId', description: '项目ID', type: String })
  @ApiResponse({ status: 200, description: '返回图片文件' })
  @ApiResponse({ status: 404, description: '图片不存在' })
  async getImage(
    @Param('projectId') projectId: string,
    @Param() params: { [key: string]: string },
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser('id') memberId: number,
  ): Promise<void> {
    try {
      // 提取项目路径后的相对路径
      const urlPath = req.path;
      const prefix1 = `/api/workspace/${projectId}/`;
      const prefix2 = `/api/creator/workspace/${projectId}/`;
      const relativePath = urlPath.startsWith(prefix1)
        ? urlPath.substring(prefix1.length)
        : urlPath.startsWith(prefix2)
          ? urlPath.substring(prefix2.length)
          : urlPath;

      const projectPath = await this.workspaceService.findProjectPath(
        projectId,
        memberId,
      );
      if (!projectPath) {
        throw new HttpException('图片不存在', HttpStatus.NOT_FOUND);
      }

      const filePath = path.join(projectPath, relativePath);

      // 安全检查：确保文件路径在项目目录内
      const resolvedPath = path.resolve(filePath);
      const resolvedBasePath = path.resolve(projectPath);
      if (!resolvedPath.startsWith(resolvedBasePath)) {
        throw new HttpException('非法路径', HttpStatus.FORBIDDEN);
      }

      await fs.access(filePath);

      // 根据文件扩展名设置Content-Type
      const ext = path.extname(filePath).toLowerCase();
      const contentTypeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.mp4': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mkv': 'video/x-matroska',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.ogg': 'audio/ogg',
        '.m4a': 'audio/mp4',
        '.flac': 'audio/flac',
      };

      res.setHeader(
        'Content-Type',
        contentTypeMap[ext] || 'application/octet-stream',
      );
      res.sendFile(path.resolve(filePath));
    } catch {
      throw new HttpException('图片不存在', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * 获取扩图结果图片
   */
  @Get('outpaint/:filename')
  @ApiOperation({ summary: '获取扩图结果图片' })
  @ApiParam({ name: 'filename', description: '图片文件名', type: String })
  @ApiResponse({ status: 200, description: '返回扩图结果图片' })
  @ApiResponse({ status: 404, description: '图片不存在' })
  async getOutpaintImage(
    @Param('filename') filename: string,
    @Res() res: Response,
  ): Promise<void> {
    try {
      const outpaintDir = path.join(process.cwd(), 'workspace', 'outpaint');
      const filePath = path.join(outpaintDir, filename);

      // 安全检查：确保文件路径在outpaint目录内
      const resolvedPath = path.resolve(filePath);
      const resolvedBasePath = path.resolve(outpaintDir);
      if (!resolvedPath.startsWith(resolvedBasePath)) {
        throw new HttpException('非法路径', HttpStatus.FORBIDDEN);
      }

      await fs.access(filePath);

      const ext = path.extname(filename).toLowerCase();
      const contentTypeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
      };

      res.setHeader(
        'Content-Type',
        contentTypeMap[ext] || 'application/octet-stream',
      );
      res.sendFile(path.resolve(filePath));
    } catch {
      throw new HttpException('图片不存在', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * 扫描 workflowData 中的 /uploads/ai-assets/ URL，收集需要上传到云端的本地文件
   * 用于 UPLOAD_MODE=local 时，将本地 uploads 目录下的文件也上传到云端
   */
  private collectUploadsAssetFiles(
    data: any,
  ): Array<{ localPath: string; key: string; originalUrl: string }> {
    const results: Array<{
      localPath: string;
      key: string;
      originalUrl: string;
    }> = [];
    const seen = new Set<string>();

    const extractFromUrl = (url: string | undefined) => {
      if (!url || !url.includes('/uploads/ai-assets/')) return;
      // 提取 /uploads/ai-assets/ 之后的相对路径
      const idx = url.indexOf('/uploads/ai-assets/');
      const relativePath = url.substring(idx + 1); // 去掉前导 /
      if (seen.has(relativePath)) return;
      seen.add(relativePath);

      // 去掉 baseUrl 前缀得到原始 URL 用于映射
      const originalUrl = url.startsWith('/')
        ? url
        : url.substring(url.indexOf('/uploads/ai-assets/'));
      results.push({
        localPath: path.join(process.cwd(), relativePath),
        key: relativePath,
        originalUrl,
      });
    };

    const scanObject = (obj: any) => {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        for (const item of obj) scanObject(item);
        return;
      }
      for (const [key, value] of Object.entries(obj)) {
        if (typeof value === 'string') {
          extractFromUrl(value);
        } else if (typeof value === 'object' && value !== null) {
          // 对 CharacterImage 类型的对象 { imageUrl, assetId, ... }
          if (
            (value as Record<string, any>).imageUrl &&
            typeof (value as Record<string, any>).imageUrl === 'string'
          ) {
            extractFromUrl((value as Record<string, any>).imageUrl);
          }
          // 继续递归扫描其他字段
          for (const [k, v] of Object.entries(value)) {
            if (k !== 'imageUrl' && typeof v === 'string') {
              extractFromUrl(v);
            } else if (k !== 'imageUrl' && typeof v === 'object') {
              scanObject(v);
            }
          }
        }
      }
    };

    scanObject(data);
    return results;
  }
}
