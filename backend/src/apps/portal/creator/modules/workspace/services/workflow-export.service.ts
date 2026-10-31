import { Injectable } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createWriteStream } from 'fs';
import archiver from 'archiver';
import { AssetProcessorService } from './asset-processor.service';

/**
 * 工作流导出服务
 * 负责将工作流打包为 zip 文件
 */
@Injectable()
export class WorkflowExportService {
  constructor(private readonly assetProcessor: AssetProcessorService) {}

  private readonly workspacePath = path.join(process.cwd(), 'workspace');
  private readonly categories = ['drama', 'music', 'mv', 'novel', 'instant'];

  private getBasePath(category: string = 'drama', memberId?: number): string {
    if (memberId !== undefined) {
      return path.join(this.workspacePath, 'data', String(memberId), category);
    }
    return path.join(this.workspacePath, category);
  }

  /**
   * 导出工作流为 zip 文件（使用相对路径）
   */
  async exportWorkflowZip(
    projectId: string,
    workflowData: Record<string, any>,
    category: string = 'drama',
    memberId?: number,
  ): Promise<{ zipPath: string; savedImages: string[] }> {
    const startTime = Date.now();
    console.log(
      `[exportWorkflowZip:service] >>> 开始 projectId=${projectId} category=${category} memberId=${memberId}`,
    );
    const basePath = this.getBasePath(category, memberId);
    const tempPath = path.join(basePath, '_temp', projectId + '_' + Date.now());
    console.log(`[exportWorkflowZip:service] tempPath=${tempPath}`);
    await this.assetProcessor.ensureDirectoryExists(tempPath);

    const savedImages: string[] = [];
    const data = JSON.parse(JSON.stringify(workflowData));
    // 保留一份原始数据，用于生成 workflow-cloud.json（原始 URL，便于重新导入）
    const originalData = JSON.parse(JSON.stringify(workflowData));
    console.log(
      `[exportWorkflowZip:service] 数据已深拷贝，原始键:`,
      Object.keys(data || {}),
    );

    if (
      category === 'instant' ||
      data.category === 'instant' ||
      data.instantCharacters ||
      data.instantScenes ||
      data.instantSegments
    ) {
      console.log(`[exportWorkflowZip:service] 进入即时创作处理路径`);
      await this.assetProcessor.processInstantAssets(
        projectId,
        tempPath,
        data,
        savedImages,
        true,
      );
      console.log(
        `[exportWorkflowZip:service] processInstantAssets 完成, savedImages=${savedImages.length}`,
      );
    } else if (data.version === 2 && data.projectAssets) {
      // v2 格式
      if (
        data.projectAssets.characters &&
        Array.isArray(data.projectAssets.characters)
      ) {
        await this.assetProcessor.processDramaCharacters(
          projectId,
          tempPath,
          data.projectAssets.characters,
          savedImages,
          true,
        );
      }
      if (
        data.projectAssets.scenes &&
        Array.isArray(data.projectAssets.scenes)
      ) {
        await this.assetProcessor.processDramaScenes(
          projectId,
          tempPath,
          data.projectAssets.scenes,
          savedImages,
          true,
        );
      }
      if (
        data.currentEpisodeData?.episodes &&
        Array.isArray(data.currentEpisodeData.episodes)
      ) {
        await this.assetProcessor.processDramaEpisodes(
          projectId,
          tempPath,
          data.currentEpisodeData.episodes,
          savedImages,
          true,
          data.currentEpisode,
        );
      }
      if (data.episodesData && typeof data.episodesData === 'object') {
        for (const [epNum, epData] of Object.entries(
          data.episodesData as Record<string, any>,
        )) {
          if (epData?.episodes && Array.isArray(epData.episodes)) {
            await this.assetProcessor.processDramaEpisodes(
              projectId,
              tempPath,
              epData.episodes,
              savedImages,
              true,
              Number(epNum) || undefined,
            );
          }
        }
      }
      if (
        data.projectAssets.audioAssets &&
        Array.isArray(data.projectAssets.audioAssets)
      ) {
        await this.assetProcessor.processDramaAudioAssets(
          projectId,
          tempPath,
          data.projectAssets.audioAssets,
          savedImages,
          true,
        );
      }
    } else {
      // 旧格式
      if (data.characters && Array.isArray(data.characters)) {
        await this.assetProcessor.processDramaCharacters(
          projectId,
          tempPath,
          data.characters,
          savedImages,
          true,
        );
      }
      if (data.scenes && Array.isArray(data.scenes)) {
        await this.assetProcessor.processDramaScenes(
          projectId,
          tempPath,
          data.scenes,
          savedImages,
          true,
        );
      }
      if (data.episodes && Array.isArray(data.episodes)) {
        await this.assetProcessor.processDramaEpisodes(
          projectId,
          tempPath,
          data.episodes,
          savedImages,
          true,
        );
      }
    }

    // 复制本地路径资产到临时目录并替换为相对路径
    const sourceFilesPath = path.join(basePath, projectId);
    console.log(
      `[exportWorkflowZip:service] 开始 copyLocalAssetsForZip, sourceFilesPath=${sourceFilesPath}`,
    );
    await this.copyLocalAssetsForZip(
      projectId,
      sourceFilesPath,
      tempPath,
      data,
    );
    console.log(`[exportWorkflowZip:service] copyLocalAssetsForZip 完成`);

    // 保存 workflow.json（使用相对路径）
    const workflowJsonPath = path.join(tempPath, 'workflow.json');
    await fs.writeFile(
      workflowJsonPath,
      JSON.stringify(data, null, 2),
      'utf-8',
    );
    console.log(`[exportWorkflowZip:service] workflow.json 已保存`);

    // 保存 workflow-cloud.json（原始数据，保留原始 URL，便于重新导入）
    // 统一使用原始未替换路径的数据重新生成，不再复制旧的 workflow-cloud.json
    const cloudWorkflowJsonPath = path.join(tempPath, 'workflow-cloud.json');
    await fs.writeFile(
      cloudWorkflowJsonPath,
      JSON.stringify(originalData, null, 2),
      'utf-8',
    );
    console.log(
      `[exportWorkflowZip:service] workflow-cloud.json 已保存（原始 URL）`,
    );

    // 打包为 zip
    // 文件名带时间戳:固定名 `${projectId}.zip` 在同项目二次导出时会 truncate
    // 同路径旧文件——若旧 zip 正被下载流读取,下载内容会被截断损坏。
    // 时间戳后缀让每次导出独立成文件,旧下载流继续读旧 inode,互不干扰。
    const zipPath = path.join(basePath, `${projectId}_${Date.now()}.zip`);
    console.log(`[exportWorkflowZip:service] 开始打包 zip: ${zipPath}`);
    await this.createZipFromDirectory(tempPath, zipPath);
    console.log(`[exportWorkflowZip:service] 打包完成`);

    // 清理临时目录
    try {
      await fs.rm(tempPath, { recursive: true, force: true });
      console.log(`[exportWorkflowZip:service] 临时目录已清理`);
    } catch (e) {
      console.warn('[exportWorkflowZip] 清理临时目录失败:', e);
    }

    console.log(
      `[exportWorkflowZip:service] <<< 完成, zipPath=${zipPath}, savedImages=${savedImages.length}, 耗时=${Date.now() - startTime}ms`,
    );
    return { zipPath, savedImages };
  }

  /**
   * 将目录打包为 zip 文件
   */
  private async createZipFromDirectory(
    sourceDir: string,
    zipPath: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      console.log(
        `[createZipFromDirectory] 开始打包 sourceDir=${sourceDir} -> zipPath=${zipPath}`,
      );
      const output = createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 9 } });

      output.on('close', () => {
        console.log(
          `[createZipFromDirectory] 打包完成, zip 大小=${archive.pointer()} bytes`,
        );
        resolve();
      });
      archive.on('error', (err) => {
        console.error(`[createZipFromDirectory] archiver error:`, err);
        reject(err);
      });
      archive.on('warning', (err) => {
        if (err.code === 'ENOENT') {
          console.warn('[createZipFromDirectory] archiver warning:', err);
        } else {
          console.error(
            `[createZipFromDirectory] archiver warning (rejected):`,
            err,
          );
          reject(err);
        }
      });

      archive.pipe(output);
      archive.directory(sourceDir, false);
      archive.finalize();
      console.log(`[createZipFromDirectory] archive.finalize() 已调用`);
    });
  }

  /**
   * 复制本地路径资产到临时目录并替换为相对路径（供 zip 导出使用）
   */
  private async copyLocalAssetsForZip(
    projectId: string,
    sourceFilesPath: string,
    tempPath: string,
    data: any,
  ): Promise<void> {
    const prefix = `/api/workspace/${projectId}/`;

    const scanAndCopy = async (obj: any): Promise<void> => {
      if (!obj || typeof obj !== 'object') return;

      for (const key of Object.keys(obj)) {
        const value = obj[key];
        if (typeof value === 'string' && value.startsWith(prefix)) {
          const relativePath = value.substring(prefix.length);
          const sourcePath = path.join(sourceFilesPath, relativePath);
          const targetPath = path.join(tempPath, relativePath);
          try {
            await this.assetProcessor.ensureDirectoryExists(
              path.dirname(targetPath),
            );
            await fs.copyFile(sourcePath, targetPath);
            obj[key] = `./${relativePath}`;
          } catch (e) {
            console.warn(`[copyLocalAssetsForZip] 复制失败: ${sourcePath}`);
          }
        } else if (Array.isArray(value)) {
          for (const item of value) {
            await scanAndCopy(item);
          }
        } else if (value && typeof value === 'object') {
          await scanAndCopy(value);
        }
      }
    };

    await scanAndCopy(data);
  }
}
