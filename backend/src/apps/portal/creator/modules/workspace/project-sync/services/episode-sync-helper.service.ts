import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull } from 'typeorm';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorDramaEpisodeEntity } from '../entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../entities/creator-drama-episode-data.entity';

/**
 * 项目分集/场景同步辅助服务
 * 负责将 episodes/segments/instantSegments 拆分入独立表，以及把 instant 场景同步到 drama_episodes
 */
@Injectable()
export class EpisodeSyncHelperService {
  constructor(
    @InjectRepository(CreatorProjectEntity)
    private projectRepo: Repository<CreatorProjectEntity>,
    @InjectRepository(CreatorEpisodeEntity)
    private episodeRepo: Repository<CreatorEpisodeEntity>,
    @InjectRepository(CreatorEpisodeDataEntity)
    private episodeDataRepo: Repository<CreatorEpisodeDataEntity>,
    @InjectRepository(CreatorDramaEpisodeEntity)
    private dramaEpisodeRepo: Repository<CreatorDramaEpisodeEntity>,
    @InjectRepository(CreatorDramaEpisodeDataEntity)
    private dramaEpisodeDataRepo: Repository<CreatorDramaEpisodeDataEntity>,
  ) {}

  private calcDataSize(data: Record<string, any>): number {
    return Buffer.byteLength(JSON.stringify(data), 'utf-8');
  }

  // ========== Private: Episodes Sync Helpers ==========

  /**
   * 从旧格式数据中拆分 episodes/segments
   */
  extractEpisodesFromData(
    data: Record<string, any>,
    category: string,
  ): { globalData: Record<string, any>; episodesToSync: any[] } {
    const globalData = { ...data };
    let episodesToSync: any[] = [];

    // drama / novel 模式：episodes 已迁移到独立分集表，
    // 强制从 project_data 中删除，避免数据重复和臃肿
    if (category === 'drama' || category === 'novel') {
      if (Array.isArray(data.episodes)) {
        episodesToSync = data.episodes;
      }
      delete globalData.episodes;
      delete globalData.segments;
      delete globalData.instantSegments;
    } else if (category === 'mv' && Array.isArray(data.segments)) {
      episodesToSync = data.segments;
      delete globalData.segments;
    } else if (category === 'instant' && Array.isArray(data.instantSegments)) {
      episodesToSync = data.instantSegments;
      delete globalData.instantSegments;
    }

    return { globalData, episodesToSync };
  }

  /**
   * 将 episodes/segments 数据同步到独立表
   */
  async syncEpisodesFromData(
    memberId: number,
    projectId: string,
    category: string,
    episodes: any[],
  ): Promise<void> {
    await this.projectRepo.manager.transaction(async (manager) => {
      const validNumbers = new Set<number>();

      for (let i = 0; i < episodes.length; i++) {
        const item = episodes[i];
        const episodeNumber = item.index ?? item.episode_number ?? i + 1;
        validNumbers.add(episodeNumber);

        // 查找或创建 episode
        let episode = await manager.findOne(CreatorEpisodeEntity, {
          where: { project_id: projectId, episode_number: episodeNumber },
        });

        if (!episode) {
          // 创建新分集
          let title = '';
          if (category === 'drama' || category === 'novel') {
            title = item.title || `第${episodeNumber}集`;
          } else if (category === 'mv') {
            title = item.lyrics
              ? item.lyrics.substring(0, 50)
              : `片段${episodeNumber}`;
          } else if (category === 'instant') {
            title = item.name || `片段${episodeNumber}`;
          }

          let status = 'draft';
          if (item.isGenerating) status = 'generating';
          else if (item.generatedVideoUrl) status = 'completed';

          // 片段实际出片时长 = 分镜时长之和(视频时长口径已统一为「分镜时长之和」)。
          // item.videoDuration 是 UI 滑块的历史值,不代表实际出片时长,用它会让片段时长偏小。
          const shotDurationSum = (item.shots || []).reduce(
            (sum: number, sh: any) => sum + (Number(sh?.duration) || 0),
            0,
          );
          const duration = shotDurationSum || item.videoDuration || item.duration || 0;
          const coverUrl = item.firstFrameImageUrl || item.coverUrl || '';
          const generationJobId = item.videoTaskId || '';

          episode = manager.create(CreatorEpisodeEntity, {
            project_id: projectId,
            member_id: memberId,
            episode_number: episodeNumber,
            title,
            status,
            script: item.description || item.script || '',
            duration,
            cover_url: coverUrl,
            generation_job_id: generationJobId,
          });
          episode = await manager.save(episode);

          // 初始化 episode_data
          const episodeData = manager.create(CreatorEpisodeDataEntity, {
            episode_id: episode.id,
            project_id: projectId,
            member_id: memberId,
            data: item,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(item),
          });
          await manager.save(episodeData);
        } else {
          // 更新现有分集数据（乐观锁）
          const episodeData = await manager.findOne(CreatorEpisodeDataEntity, {
            where: { episode_id: episode.id },
          });

          if (episodeData) {
            const currentVersion = episodeData.version;
            await manager.update(
              CreatorEpisodeDataEntity,
              { id: episodeData.id, version: currentVersion },
              {
                data: item,
                version: currentVersion + 1,
                edit_count: episodeData.edit_count + 1,
                last_editor_id: memberId,
                data_size: this.calcDataSize(item),
                updated_at: new Date(),
              },
            );
          }

          // 更新分集元数据
          episode.updated_at = new Date();
          await manager.save(episode);
        }
      }

      // 清理项目中不再存在的旧片段/分集（仅删除 episode_id 为 null 的直接项目数据，避免误删 drama 的 scenes）
      const existingEpisodes = await manager.find(CreatorEpisodeEntity, {
        where: { project_id: projectId, episode_id: IsNull() },
      });
      for (const ep of existingEpisodes) {
        if (!validNumbers.has(ep.episode_number)) {
          await manager.delete(CreatorEpisodeDataEntity, { episode_id: ep.id });
          await manager.remove(ep);
        }
      }

      // 更新项目 episode_count
      const count = await manager.count(CreatorEpisodeEntity, {
        where: { project_id: projectId },
      });
      await manager.update(
        CreatorProjectEntity,
        { id: projectId },
        { episode_count: count, updated_at: new Date() },
      );
    });
  }

  /**
   * 将即时创作片段同步到 drama episode（集）和 drama scene（片段）
   * 映射关系：instantSegment -> creator_drama_episodes（集）
   *           canvasItems     -> creator_drama_scenes（片段，有 episode_id）
   */
  async syncInstantSegmentsToDramaEpisodes(
    memberId: number,
    projectId: string,
    segments: any[],
  ): Promise<void> {
    await this.projectRepo.manager.transaction(async (manager) => {
      const validNumbers = new Set<number>();

      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const episodeNumber = segment.index ?? segment.episode_number ?? i + 1;
        validNumbers.add(episodeNumber);

        const canvasItems = segment.canvasItems || [];
        const title = segment.name || `片段${episodeNumber}`;

        // 从 canvasItems 推导集元数据
        const hasVideo = canvasItems.some(
          (c: any) => c.videoUrl || (c.videoUrls && c.videoUrls.length > 0),
        );
        const isGenerating = canvasItems.some((c: any) => c.isGeneratingVideo);
        const status = isGenerating
          ? 'generating'
          : hasVideo
            ? 'completed'
            : 'draft';
        const duration = canvasItems.reduce(
          (sum: number, c: any) => sum + (c.videoDuration || 0),
          0,
        );
        const firstFrameImageUrl =
          canvasItems.find((c: any) => c.firstFrameImageUrl)
            ?.firstFrameImageUrl || '';
        const coverUrl = firstFrameImageUrl || segment.coverUrl || '';

        // 查找或创建 drama episode（集）
        let dramaEpisode = await manager.findOne(CreatorDramaEpisodeEntity, {
          where: { project_id: projectId, episode_number: episodeNumber },
        });

        if (!dramaEpisode) {
          dramaEpisode = manager.create(CreatorDramaEpisodeEntity, {
            project_id: projectId,
            member_id: memberId,
            episode_number: episodeNumber,
            title,
            status,
            duration,
            cover_url: coverUrl,
            scene_count: canvasItems.length,
          });
          dramaEpisode = await manager.save(dramaEpisode);

          // 初始化 drama episode data（保留 segment 原始字段，canvasItems 以 episodes 键存储）
          const { canvasItems: _c, ...segmentRest } = segment;
          const episodeDataPayload = { ...segmentRest, episodes: canvasItems };
          const debugUrls = canvasItems
            .flatMap((item: any) =>
              (item.shots || []).map((s: any) => s.referenceImageUrl),
            )
            .filter(Boolean);
          console.log(
            `[syncInstantSegments] 新建 episode ${episodeNumber}, shots URL 数量: ${debugUrls.length}, 样本:`,
            debugUrls.slice(0, 3),
          );
          const episodeData = manager.create(CreatorDramaEpisodeDataEntity, {
            episode_id: dramaEpisode.id,
            project_id: projectId,
            member_id: memberId,
            data: episodeDataPayload,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(episodeDataPayload),
          });
          await manager.save(episodeData);
        } else {
          // 更新 drama episode 元数据
          dramaEpisode.title = title;
          dramaEpisode.status = status;
          dramaEpisode.duration = duration;
          dramaEpisode.cover_url = coverUrl;
          dramaEpisode.scene_count = canvasItems.length;
          dramaEpisode.updated_at = new Date();
          await manager.save(dramaEpisode);

          // 更新 drama episode data
          const episodeData = await manager.findOne(
            CreatorDramaEpisodeDataEntity,
            {
              where: { episode_id: dramaEpisode.id },
            },
          );
          if (episodeData) {
            const currentVersion = episodeData.version;
            const { canvasItems: _c2, ...segmentRest2 } = segment;
            const updatePayload = { ...segmentRest2, episodes: canvasItems };
            const debugUrls = canvasItems
              .flatMap((item: any) =>
                (item.shots || []).map((s: any) => s.referenceImageUrl),
              )
              .filter(Boolean);
            console.log(
              `[syncInstantSegments] 更新 episode ${episodeNumber}, shots URL 数量: ${debugUrls.length}, 样本:`,
              debugUrls.slice(0, 3),
            );
            await manager.update(
              CreatorDramaEpisodeDataEntity,
              { id: episodeData.id, version: currentVersion },
              {
                data: updatePayload,
                version: currentVersion + 1,
                edit_count: episodeData.edit_count + 1,
                last_editor_id: memberId,
                data_size: this.calcDataSize(updatePayload),
                updated_at: new Date(),
              },
            );
          } else {
            const { canvasItems: _c3, ...segmentRest3 } = segment;
            const newPayload = { ...segmentRest3, episodes: canvasItems };
            const debugUrls = canvasItems
              .flatMap((item: any) =>
                (item.shots || []).map((s: any) => s.referenceImageUrl),
              )
              .filter(Boolean);
            console.log(
              `[syncInstantSegments] 新建 episode data ${episodeNumber}, shots URL 数量: ${debugUrls.length}, 样本:`,
              debugUrls.slice(0, 3),
            );
            const newEpisodeData = manager.create(
              CreatorDramaEpisodeDataEntity,
              {
                episode_id: dramaEpisode.id,
                project_id: projectId,
                member_id: memberId,
                data: newPayload,
                version: 1,
                edit_count: 1,
                last_editor_id: memberId,
                data_size: this.calcDataSize(newPayload),
              },
            );
            await manager.save(newEpisodeData);
          }
        }

        // 同步 canvasItems 到 creator_drama_scenes（片段）
        await this.syncScenesToDramaEpisode(
          memberId,
          projectId,
          dramaEpisode.id,
          canvasItems,
          manager,
        );
      }

      // 删除项目中不再存在的 drama episodes
      const existingEpisodes = await manager.find(CreatorDramaEpisodeEntity, {
        where: { project_id: projectId },
      });
      for (const ep of existingEpisodes) {
        if (!validNumbers.has(ep.episode_number)) {
          // 将该集下的 scenes 的 episode_id 设为 NULL
          await manager.update(
            CreatorEpisodeEntity,
            { episode_id: ep.id },
            { episode_id: null },
          );
          // 删除 drama episode data
          await manager.delete(CreatorDramaEpisodeDataEntity, {
            episode_id: ep.id,
          });
          // 删除 drama episode
          await manager.remove(ep);
        }
      }

      // 清理旧格式数据（creator_drama_scenes 中 episode_id 为 null 的记录）
      const oldScenes = await manager.find(CreatorEpisodeEntity, {
        where: { project_id: projectId, episode_id: IsNull() },
      });
      for (const scene of oldScenes) {
        await manager.delete(CreatorEpisodeDataEntity, {
          episode_id: scene.id,
        });
        await manager.remove(scene);
      }

      // 更新项目 episode_count（drama episodes 数量）
      const count = await manager.count(CreatorDramaEpisodeEntity, {
        where: { project_id: projectId },
      });
      await manager.update(
        CreatorProjectEntity,
        { id: projectId },
        { episode_count: count, updated_at: new Date() },
      );
    });
  }

  /**
   * 同步 canvasItems 到 creator_drama_scenes（片段）
   */
  async syncScenesToDramaEpisode(
    memberId: number,
    projectId: string,
    episodeId: string,
    scenes: any[],
    manager: any,
  ): Promise<void> {
    const validNumbers = new Set<number>();

    for (let i = 0; i < scenes.length; i++) {
      const item = scenes[i];
      // 数组位置即唯一键（0 基），与 drama-episode.service syncScenesFromEpisodeData 一致：
      // item.index 来源混杂会撞键，导致两个片段命中同一 scene 行、视频错串
      const sceneNumber = i;
      item.index = sceneNumber;
      validNumbers.add(sceneNumber);

      // 查找或创建 scene
      let scene = await manager.findOne(CreatorEpisodeEntity, {
        where: { episode_id: episodeId, episode_number: sceneNumber },
      });

      const status = item.isGenerating
        ? 'generating'
        : item.generatedVideoUrl || item.videoUrl
          ? 'completed'
          : 'draft';
      // 片段实际出片时长 = 分镜时长之和(视频时长口径已统一为「分镜时长之和」)。
          // item.videoDuration 是 UI 滑块的历史值,不代表实际出片时长,用它会让片段时长偏小。
          const shotDurationSum = (item.shots || []).reduce(
            (sum: number, sh: any) => sum + (Number(sh?.duration) || 0),
            0,
          );
          const duration = shotDurationSum || item.videoDuration || item.duration || 0;
      const coverUrl = item.firstFrameImageUrl || item.coverUrl || '';
      const generationJobId = item.videoTaskId || item.generationJobId || '';
      const script = item.description || item.script || '';

      if (!scene) {
        scene = manager.create(CreatorEpisodeEntity, {
          episode_id: episodeId,
          project_id: projectId,
          member_id: memberId,
          episode_number: sceneNumber,
          title: item.title || `片段${sceneNumber + 1}`,
          status,
          script,
          duration,
          cover_url: coverUrl,
          generation_job_id: generationJobId,
        });
        scene = await manager.save(scene);

        // 初始化 scene_data
        const sceneData = manager.create(CreatorEpisodeDataEntity, {
          episode_id: scene.id,
          project_id: projectId,
          member_id: memberId,
          data: item,
          version: 1,
          edit_count: 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(item),
        });
        await manager.save(sceneData);
      } else {
        // 更新 scene 元数据
        scene.title = item.title || scene.title || `片段${sceneNumber}`;
        scene.status = status;
        scene.script = script;
        scene.duration = duration;
        scene.cover_url = coverUrl;
        scene.generation_job_id = generationJobId;
        scene.updated_at = new Date();
        await manager.save(scene);

        // 更新或创建 scene_data
        const sceneData = await manager.findOne(CreatorEpisodeDataEntity, {
          where: { episode_id: scene.id },
        });
        if (sceneData) {
          const currentVersion = sceneData.version;
          await manager.update(
            CreatorEpisodeDataEntity,
            { id: sceneData.id, version: currentVersion },
            {
              data: item,
              version: currentVersion + 1,
              edit_count: sceneData.edit_count + 1,
              last_editor_id: memberId,
              data_size: this.calcDataSize(item),
              updated_at: new Date(),
            },
          );
        } else {
          const newSceneData = manager.create(CreatorEpisodeDataEntity, {
            episode_id: scene.id,
            project_id: projectId,
            member_id: memberId,
            data: item,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(item),
          });
          await manager.save(newSceneData);
        }
      }
    }

    // 删除该分集下不再存在的 scenes
    // 关键：creator_drama_scene_data 与 creator_drama_scenes 之间没有外键/级联，
    // 只删 scene 行会留下孤儿片段数据，故先按 scene id 删掉对应的 scene_data 行。
    const existingScenes = await manager.find(CreatorEpisodeEntity, {
      where: { episode_id: episodeId },
    });
    for (const scene of existingScenes) {
      if (!validNumbers.has(scene.episode_number)) {
        await manager.delete(CreatorEpisodeDataEntity, { episode_id: scene.id });
        await manager.remove(scene);
      }
    }
  }
}
