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

    const isInstant =
      category === 'instant' ||
      data.category === 'instant' ||
      data.instantCharacters ||
      data.instantScenes ||
      data.instantSegments;

    if (isInstant) {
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
      // 道具图片（2026-11-21 修复）：此前**完全没有处理道具** ⇒ zip 里没有 props/ 目录，
      // 道具图整个丢失，workflow.json 里 props.imageUrls 也仍是远程 URL。
      // 道具在多处有副本（项目级 / 当前集 / 各分集），统一交给 processDramaProps 按 id 归并，
      // 同一张图只下载一次，各副本 URL 统一改写成同一相对路径。
      await this.processProps(projectId, tempPath, data, savedImages);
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
      // 旧格式的道具（v2 格式走上面的 processProps）
      if (data.props && Array.isArray(data.props)) {
        await this.assetProcessor.processDramaProps(
          projectId,
          tempPath,
          [data.props],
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

    // 整集合并成片（分集级 composedVideoUrl）：单独下载到 merged/ep_N.mp4
    //
    // 放在格式分支之外：成片是**分集级**能力，与 v2/旧格式、projectAssets 是否存在无关。
    // 放进 v2 分支会导致缺 projectAssets 的导出数据（老项目/部分结构）静默漏掉成片。
    //
    // ⚠️ 守卫必须**只放行 drama**（2026-11-21 复审 S6）：旧守卫只排除 instant
    //   ⇒ music / mv / novel / mv2 也会进 drama 专属的成片处理，
    //   落出 `merged/ep_N.mp4` 这种短剧专属结构。
    //   （category 缺省值就是 'drama'，drama 项目不受影响。）
    const isDramaCategory =
      category === 'drama' || data?.category === 'drama';
    if (!isInstant && isDramaCategory) {
      await this.processMergedVideos(projectId, tempPath, data, savedImages);
    } else if (!isInstant) {
      console.log(
        `[exportWorkflowZip:service] 非 drama 分类(${category})，跳过 drama 专属的合并成片处理`,
      );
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
   * 处理道具图片（导出打包）
   *
   * 道具在导出数据里有多处副本：
   * - projectAssets.props      项目级（前端 state.props，主来源）
   * - currentEpisodeData.props 当前集内存态副本
   * - episodesData[N].props    各分集副本（历史数据可能有）
   *
   * 三者是**内容相同但互不共享引用**的独立数组（后端深拷贝过），
   * 故按 id 归并后统一处理：同一张图只下载一次，各副本的 imageUrls 统一改写成同一相对路径。
   */
  private async processProps(
    projectId: string,
    tempPath: string,
    data: any,
    savedImages: string[],
  ): Promise<void> {
    const propGroups: any[][] = [];
    const push = (value: any) => {
      if (Array.isArray(value) && value.length > 0) propGroups.push(value);
    };

    push(data?.projectAssets?.props);
    push(data?.currentEpisodeData?.props);
    if (data?.episodesData && typeof data.episodesData === 'object') {
      for (const epData of Object.values(
        data.episodesData as Record<string, any>,
      )) {
        push((epData as any)?.props);
      }
    }

    if (propGroups.length === 0) {
      console.log('[exportWorkflowZip:service] 无道具，跳过 props 目录');
      return;
    }

    const totalProps = propGroups.reduce((sum, g) => sum + g.length, 0);
    console.log(
      `[exportWorkflowZip:service] 开始处理道具，来源 ${propGroups.length} 组 / 共 ${totalProps} 条`,
    );
    await this.assetProcessor.processDramaProps(
      projectId,
      tempPath,
      propGroups,
      savedImages,
      true,
    );
    console.log(
      `[exportWorkflowZip:service] 道具处理完成，savedImages=${savedImages.length}`,
    );
  }

  /**
   * 处理整集合并成片（分集级 composedVideoUrl）
   *
   * 成片与片段视频是两类资产：片段视频在 episodes 数组内（generatedVideoUrl），
   * 成片是分集级字段，整集一份，导出到独立目录 merged/，命名为 ep_N.mp4。
   *
   * 成片 URL 可能同时出现在两处（都指向同一集）：
   * - episodesData[N].composedVideoUrl（各集分集数据，来自服务端）
   * - currentEpisodeData.composedVideoUrl（当前集，来自前端内存态）
   * 两处都收集，按集号去重后只下载一次，再统一改写 URL。
   */
  private async processMergedVideos(
    projectId: string,
    tempPath: string,
    data: any,
    savedImages: string[],
  ): Promise<void> {
    const targets: Array<{
      episodeNumber: number;
      url: string;
      data: any;
    }> = [];

    const currentEpisode = Number(data?.currentEpisode) || undefined;

    // 当前集内存态的成片优先：分集数据来自服务端，可能还没落库（合并后立即下载的竞态）
    const currentUrl = data?.currentEpisodeData?.composedVideoUrl;
    if (currentUrl && typeof currentUrl === 'string') {
      if (currentEpisode) {
        targets.push({
          episodeNumber: currentEpisode,
          url: currentUrl,
          data: data.currentEpisodeData,
        });
      } else {
        // ⚠️ 集号解析失败 ⇒ 这一条**整条被跳过** ⇒ zip 里静默少一个成片，且**没有任何日志**
        //   （而「当前集成片只在内存态、尚未落库」恰是最需要兜底的场景：
        //     合并后立刻点下载，服务端还是旧值）。
        //   修法：用 episodesData 的 key 反查**同 URL** 的集号；仍找不到就 warn（不静默）。
        let resolved = 0;
        if (data?.episodesData && typeof data.episodesData === 'object') {
          for (const [epNum, epData] of Object.entries(
            data.episodesData as Record<string, any>,
          )) {
            if (epData?.composedVideoUrl === currentUrl) {
              resolved = Number(epNum) || 0;
              break;
            }
          }
        }
        if (resolved > 0) {
          console.warn(
            `[exportWorkflowZip:service] 当前集成片集号解析失败，按 episodesData 同 URL 反查得到第${resolved}集`,
          );
          targets.push({
            episodeNumber: resolved,
            url: currentUrl,
            data: data.currentEpisodeData,
          });
        } else {
          console.warn(
            `[exportWorkflowZip:service] 当前集成片集号解析失败且 episodesData 里找不到同 URL ⇒ 跳过该成片: ${currentUrl}`,
          );
        }
      }
    }

    // 各集分集数据里的成片
    if (data?.episodesData && typeof data.episodesData === 'object') {
      for (const [epNum, epData] of Object.entries(
        data.episodesData as Record<string, any>,
      )) {
        const url = epData?.composedVideoUrl;
        if (!url || typeof url !== 'string') continue;
        const n = Number(epNum);
        if (!Number.isFinite(n) || n <= 0) continue;
        targets.push({ episodeNumber: n, url, data: epData });
      }
    }

    if (targets.length === 0) {
      console.log('[exportWorkflowZip:service] 无合并成片，跳过 merged 目录');
      return;
    }
    console.log(
      `[exportWorkflowZip:service] 开始处理合并成片，来源 ${targets.length} 条`,
    );
    await this.assetProcessor.processDramaMergedVideos(
      projectId,
      tempPath,
      targets,
      savedImages,
      true,
    );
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
