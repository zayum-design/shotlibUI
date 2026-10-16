import { Injectable } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import { CloudStorageService } from './cloud-storage.service';
import { AppConfigService } from '@/shared/config/config.service';
import { AssetProcessorService } from './services/asset-processor.service';
import { WorkflowExportService } from './services/workflow-export.service';

// 工作流数据接口
interface WorkflowData {
  topic: string;
  script: string;
  characters: any[];
  scenes: any[];
  episodes: any[];
  [key: string]: any;
}

/**
 * WorkspaceService - Facade
 * 委托 AssetProcessorService 和 WorkflowExportService 处理具体业务
 */
@Injectable()
export class WorkspaceService {
  private readonly workspacePath = path.join(process.cwd(), 'workspace');
  private readonly categories = ['drama', 'music', 'novel', 'instant'];

  constructor(
    public readonly cloudStorageService: CloudStorageService,
    public readonly configService: AppConfigService,
    private readonly assetProcessor: AssetProcessorService,
    private readonly exportService: WorkflowExportService,
  ) {
    this.ensureDirectoryExists(this.workspacePath);
  }

  private async ensureDirectoryExists(dirPath: string): Promise<void> {
    try {
      await fs.access(dirPath);
    } catch {
      await fs.mkdir(dirPath, { recursive: true });
    }
  }

  private getBasePath(category: string = 'drama', memberId?: number): string {
    if (memberId !== undefined) {
      return path.join(this.workspacePath, 'data', String(memberId), category);
    }
    return path.join(this.workspacePath, category);
  }

  public async findProjectPath(
    projectId: string,
    memberId?: number,
  ): Promise<string | null> {
    const searchCategories = this.categories;
    if (memberId !== undefined) {
      for (const category of searchCategories) {
        const projectPath = path.join(
          this.workspacePath,
          'data',
          String(memberId),
          category,
          projectId,
        );
        try {
          await fs.access(projectPath);
          return projectPath;
        } catch {
          continue;
        }
      }
      return null;
    }
    for (const category of searchCategories) {
      const projectPath = path.join(this.workspacePath, category, projectId);
      try {
        await fs.access(projectPath);
        return projectPath;
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * 导出工作流为 zip 文件（委托给 WorkflowExportService）
   */
  public async exportWorkflowZip(
    projectId: string,
    workflowData: Record<string, any>,
    category: string = 'drama',
    memberId?: number,
  ): Promise<{ zipPath: string; savedImages: string[] }> {
    return this.exportService.exportWorkflowZip(
      projectId,
      workflowData,
      category,
      memberId,
    );
  }

  /**
   * 处理工作流数据，下载图片并保存 workflow.json
   */
  public async prepareWorkflowLocal(
    projectId: string,
    workflowData: WorkflowData,
    category: string = 'drama',
    memberId?: number,
  ): Promise<{
    projectPath: string;
    filesPath: string;
    savedImages: string[];
    updatedWorkflowData: WorkflowData;
  }> {
    const basePath = this.getBasePath(category, memberId);
    const projectPath = path.join(basePath, projectId);
    const filesPath = projectPath;

    await this.ensureDirectoryExists(projectPath);
    await this.ensureDirectoryExists(filesPath);

    const savedImages: string[] = [];
    const updatedWorkflowData = JSON.parse(
      JSON.stringify(workflowData),
    ) as WorkflowData;

    // 合并旧数据
    await this.mergeExistingWorkflow(projectPath, updatedWorkflowData);

    // 按 category 分发资产处理
    if (category === 'instant') {
      await this.assetProcessor.processInstantAssets(
        projectId,
        filesPath,
        updatedWorkflowData,
        savedImages,
        false,
      );
    } else {
      // drama/novel
      if (updatedWorkflowData.version === 2) {
        if (updatedWorkflowData.projectAssets?.characters) {
          await this.assetProcessor.processDramaCharacters(
            projectId,
            filesPath,
            updatedWorkflowData.projectAssets.characters,
            savedImages,
            false,
          );
        }
        if (updatedWorkflowData.projectAssets?.scenes) {
          await this.assetProcessor.processDramaScenes(
            projectId,
            filesPath,
            updatedWorkflowData.projectAssets.scenes,
            savedImages,
            false,
          );
        }
        if (updatedWorkflowData.currentEpisodeData?.episodes) {
          await this.assetProcessor.processDramaEpisodes(
            projectId,
            filesPath,
            updatedWorkflowData.currentEpisodeData.episodes,
            savedImages,
            false,
            updatedWorkflowData.currentEpisode,
          );
        }
        if (
          updatedWorkflowData.episodesData &&
          typeof updatedWorkflowData.episodesData === 'object'
        ) {
          for (const [epNum, epData] of Object.entries(
            updatedWorkflowData.episodesData as Record<string, any>,
          )) {
            if (epData?.episodes) {
              await this.assetProcessor.processDramaEpisodes(
                projectId,
                filesPath,
                epData.episodes,
                savedImages,
                false,
                Number(epNum) || undefined,
              );
            }
          }
        }
        if (updatedWorkflowData.projectAssets?.audioAssets) {
          await this.assetProcessor.processDramaAudioAssets(
            projectId,
            filesPath,
            updatedWorkflowData.projectAssets.audioAssets,
            savedImages,
            false,
          );
        }
      } else {
        if (updatedWorkflowData.characters) {
          await this.assetProcessor.processDramaCharacters(
            projectId,
            filesPath,
            updatedWorkflowData.characters,
            savedImages,
            false,
          );
        }
        if (updatedWorkflowData.scenes) {
          await this.assetProcessor.processDramaScenes(
            projectId,
            filesPath,
            updatedWorkflowData.scenes,
            savedImages,
            false,
          );
        }
        if (updatedWorkflowData.episodes) {
          await this.assetProcessor.processDramaEpisodes(
            projectId,
            filesPath,
            updatedWorkflowData.episodes,
            savedImages,
            false,
          );
        }
        if (updatedWorkflowData.audioAssets) {
          await this.assetProcessor.processDramaAudioAssets(
            projectId,
            filesPath,
            updatedWorkflowData.audioAssets,
            savedImages,
            false,
          );
        }
      }
    }

    // 保存 workflow.json
    const workflowJsonPath = path.join(projectPath, 'workflow.json');
    await fs.writeFile(
      workflowJsonPath,
      JSON.stringify(updatedWorkflowData, null, 2),
      'utf-8',
    );

    return {
      projectPath,
      filesPath: projectPath,
      savedImages,
      updatedWorkflowData,
    };
  }

  /**
   * 合并已存在的 workflow.json 数据（避免覆盖已生成的资源）
   */
  private async mergeExistingWorkflow(
    projectPath: string,
    updatedWorkflowData: WorkflowData,
  ): Promise<void> {
    const existingWorkflowPath = path.join(projectPath, 'workflow.json');
    try {
      await fs.access(existingWorkflowPath);
      const oldRaw = await fs.readFile(existingWorkflowPath, 'utf-8');
      const oldData = JSON.parse(oldRaw) as WorkflowData;

      const mergeEpisodes = (newEpisodes: any[], oldEpisodes: any[]) => {
        if (!oldEpisodes || oldEpisodes.length === 0) return newEpisodes;
        return newEpisodes.map((newEp: any) => {
          const oldEp = oldEpisodes.find((o: any) => o.id === newEp.id);
          if (oldEp) {
            return {
              ...newEp,
              firstFrameImageUrl:
                newEp.firstFrameImageUrl || oldEp.firstFrameImageUrl,
              lastFrameImageUrl:
                newEp.lastFrameImageUrl || oldEp.lastFrameImageUrl,
              generatedVideoUrl:
                newEp.generatedVideoUrl || oldEp.generatedVideoUrl,
              generatedVideos:
                newEp.generatedVideos?.length > 0
                  ? newEp.generatedVideos
                  : oldEp.generatedVideos,
            };
          }
          return newEp;
        });
      };

      const mergeCharacters = (newChars: any[], oldChars: any[]) => {
        if (!oldChars || oldChars.length === 0) return newChars;
        return newChars.map((newChar: any) => {
          const oldChar = oldChars.find((o: any) => o.id === newChar.id);
          if (oldChar) {
            return {
              ...newChar,
              avatarImages:
                newChar.avatarImages?.length > 0
                  ? newChar.avatarImages
                  : oldChar.avatarImages,
              multiViewImages:
                newChar.multiViewImages?.length > 0
                  ? newChar.multiViewImages
                  : oldChar.multiViewImages,
              fullBodyImages:
                newChar.fullBodyImages?.length > 0
                  ? newChar.fullBodyImages
                  : oldChar.fullBodyImages,
            };
          }
          return newChar;
        });
      };

      const mergeScenes = (newScenes: any[], oldScenes: any[]) => {
        if (!oldScenes || oldScenes.length === 0) return newScenes;
        return newScenes.map((newScene: any) => {
          const oldScene = oldScenes.find((o: any) => o.id === newScene.id);
          if (oldScene) {
            return {
              ...newScene,
              imageUrls:
                newScene.imageUrls?.length > 0
                  ? newScene.imageUrls
                  : oldScene.imageUrls,
            };
          }
          return newScene;
        });
      };

      if (
        updatedWorkflowData.version === 2 &&
        updatedWorkflowData.projectAssets
      ) {
        if (oldData.version === 2 && oldData.projectAssets) {
          if (oldData.projectAssets.characters) {
            updatedWorkflowData.projectAssets.characters = mergeCharacters(
              updatedWorkflowData.projectAssets.characters || [],
              oldData.projectAssets.characters,
            );
          }
          if (oldData.projectAssets.scenes) {
            updatedWorkflowData.projectAssets.scenes = mergeScenes(
              updatedWorkflowData.projectAssets.scenes || [],
              oldData.projectAssets.scenes,
            );
          }
          if (oldData.currentEpisodeData?.episodes) {
            updatedWorkflowData.currentEpisodeData.episodes = mergeEpisodes(
              updatedWorkflowData.currentEpisodeData.episodes || [],
              oldData.currentEpisodeData.episodes,
            );
          }
          if (
            oldData.episodesData &&
            typeof oldData.episodesData === 'object'
          ) {
            for (const [epKey, epData] of Object.entries(
              oldData.episodesData,
            )) {
              if (
                updatedWorkflowData.episodesData?.[epKey]?.episodes &&
                (epData as any)?.episodes
              ) {
                updatedWorkflowData.episodesData[epKey].episodes =
                  mergeEpisodes(
                    updatedWorkflowData.episodesData[epKey].episodes,
                    (epData as any).episodes,
                  );
              }
            }
          }
        } else if (oldData.characters || oldData.scenes || oldData.episodes) {
          if (oldData.characters) {
            updatedWorkflowData.projectAssets.characters = mergeCharacters(
              updatedWorkflowData.projectAssets.characters || [],
              oldData.characters,
            );
          }
          if (oldData.scenes) {
            updatedWorkflowData.projectAssets.scenes = mergeScenes(
              updatedWorkflowData.projectAssets.scenes || [],
              oldData.scenes,
            );
          }
          if (oldData.episodes) {
            updatedWorkflowData.currentEpisodeData.episodes = mergeEpisodes(
              updatedWorkflowData.currentEpisodeData.episodes || [],
              oldData.episodes,
            );
          }
        }
      } else {
        if (
          oldData.episodes &&
          Array.isArray(oldData.episodes) &&
          oldData.episodes.length > 0
        ) {
          updatedWorkflowData.episodes = mergeEpisodes(
            updatedWorkflowData.episodes || [],
            oldData.episodes,
          );
        }
        if (
          oldData.characters &&
          Array.isArray(oldData.characters) &&
          oldData.characters.length > 0
        ) {
          updatedWorkflowData.characters = mergeCharacters(
            updatedWorkflowData.characters || [],
            oldData.characters,
          );
        }
        if (
          oldData.scenes &&
          Array.isArray(oldData.scenes) &&
          oldData.scenes.length > 0
        ) {
          updatedWorkflowData.scenes = mergeScenes(
            updatedWorkflowData.scenes || [],
            oldData.scenes,
          );
        }
      }
    } catch {
      // 旧文件不存在，忽略
    }
  }
}
