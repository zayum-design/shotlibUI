import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager } from 'typeorm';
import { CreatorInstantProjectEntity } from '../entities/creator-instant-project.entity';
import { CreatorInstantSegmentEntity } from '../entities/creator-instant-segment.entity';
import { CreatorInstantSegmentDataEntity } from '../entities/creator-instant-segment-data.entity';
import { CreatorInstantSceneEntity } from '../entities/creator-instant-scene.entity';
import { CreatorInstantSceneDataEntity } from '../entities/creator-instant-scene-data.entity';

/**
 * 即时创作片段/场景同步辅助服务
 * 权威源划分：
 * - instantSegment 元数据       -> creator_instant_segments（结构化列）
 * - instantSegment.connections  -> creator_instant_segment_data.data（剥离 episodes，只留片段级数据）
 * - canvasItems（场景完整数据） -> creator_instant_scenes（仅 segment_id+scene_number 索引）
 *                                  + creator_instant_scene_data.data（场景数据唯一权威）
 */
@Injectable()
export class InstantSyncHelperService {
  constructor(
    @InjectRepository(CreatorInstantProjectEntity)
    private instantProjectRepo: Repository<CreatorInstantProjectEntity>,
    @InjectRepository(CreatorInstantSegmentEntity)
    private instantSegmentRepo: Repository<CreatorInstantSegmentEntity>,
    @InjectRepository(CreatorInstantSegmentDataEntity)
    private instantSegmentDataRepo: Repository<CreatorInstantSegmentDataEntity>,
    @InjectRepository(CreatorInstantSceneEntity)
    private instantSceneRepo: Repository<CreatorInstantSceneEntity>,
    @InjectRepository(CreatorInstantSceneDataEntity)
    private instantSceneDataRepo: Repository<CreatorInstantSceneDataEntity>,
  ) {}

  private calcDataSize(data: Record<string, any>): number {
    return Buffer.byteLength(JSON.stringify(data), 'utf-8');
  }

  /**
   * 剥离 canvasItem 中的首尾帧图片 URL（URL 由 creator_instant_assets 承载），
   * 保留 assetId 引用与提示词等非图片字段。
   */
  private stripFrameUrls(item: Record<string, any>): Record<string, any> {
    const { firstFrameImageUrl: _f, lastFrameImageUrl: _l, ...rest } = item;
    return rest;
  }

  /**
   * 从项目全局数据中拆分 instantSegments
   */
  extractInstantSegmentsFromData(data: Record<string, any>): {
    globalData: Record<string, any>;
    instantSegments: any[];
  } {
    const globalData = { ...data };
    const instantSegments = Array.isArray(data.instantSegments)
      ? data.instantSegments
      : [];
    delete globalData.instantSegments;
    return { globalData, instantSegments };
  }

  /**
   * 将即时创作片段同步到各 instant 表：
   * - segment 元数据写入 creator_instant_segments
   * - segment.connections 写入 creator_instant_segment_data.data（不再内嵌 episodes）
   * - canvasItems 写入 creator_instant_scenes（索引）+ creator_instant_scene_data（场景数据唯一权威）
   */
  async syncInstantSegments(
    memberId: number,
    projectId: string,
    segments: any[],
  ): Promise<void> {
    await this.instantProjectRepo.manager.transaction(async (manager) => {
      const validNumbers = new Set<number>();

      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const segmentNumber = segment.index ?? segment.segment_number ?? i + 1;
        validNumbers.add(segmentNumber);

        const canvasItems = segment.canvasItems || [];
        const name = segment.name || `片段${segmentNumber}`;

        // 从 canvasItems 推导片段元数据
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

        // 查找或创建 instant segment
        let instantSegment = await manager.findOne(
          CreatorInstantSegmentEntity,
          {
            where: { project_id: projectId, segment_number: segmentNumber },
          },
        );

        if (!instantSegment) {
          instantSegment = manager.create(CreatorInstantSegmentEntity, {
            project_id: projectId,
            member_id: memberId,
            segment_number: segmentNumber,
            name,
            status,
            duration,
            cover_url: coverUrl,
            scene_count: canvasItems.length,
          });
          instantSegment = await manager.save(instantSegment);

          // 初始化 segment data：只承载片段级数据（name + connections），
          // 场景数据由 creator_instant_scene_data 单独存储（唯一权威），不再内嵌 episodes。
          const segmentDataPayload = {
            name,
            connections: Array.isArray(segment.connections)
              ? segment.connections
              : [],
          };
          const segmentData = manager.create(CreatorInstantSegmentDataEntity, {
            segment_id: instantSegment.id,
            project_id: projectId,
            member_id: memberId,
            data: segmentDataPayload,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(segmentDataPayload),
          });
          await manager.save(segmentData);
        } else {
          // 更新 segment 元数据
          instantSegment.name = name;
          instantSegment.status = status;
          instantSegment.duration = duration;
          instantSegment.cover_url = coverUrl;
          instantSegment.scene_count = canvasItems.length;
          instantSegment.updated_at = new Date();
          await manager.save(instantSegment);

          // 更新 segment data
          const segmentData = await manager.findOne(
            CreatorInstantSegmentDataEntity,
            {
              where: { segment_id: instantSegment.id },
            },
          );
          const updatePayload = {
            name,
            connections: Array.isArray(segment.connections)
              ? segment.connections
              : [],
          };
          if (segmentData) {
            const currentVersion = segmentData.version;
            await manager.update(
              CreatorInstantSegmentDataEntity,
              { id: segmentData.id, version: currentVersion },
              {
                data: updatePayload,
                version: currentVersion + 1,
                edit_count: segmentData.edit_count + 1,
                last_editor_id: memberId,
                data_size: this.calcDataSize(updatePayload),
                updated_at: new Date(),
              },
            );
          } else {
            const newSegmentData = manager.create(
              CreatorInstantSegmentDataEntity,
              {
                segment_id: instantSegment.id,
                project_id: projectId,
                member_id: memberId,
                data: updatePayload,
                version: 1,
                edit_count: 1,
                last_editor_id: memberId,
                data_size: this.calcDataSize(updatePayload),
              },
            );
            await manager.save(newSegmentData);
          }
        }

        // 同步 canvasItems 到 creator_instant_scenes
        await this.syncScenesToSegment(
          memberId,
          projectId,
          instantSegment.id,
          canvasItems,
          manager,
        );
      }

      // 删除项目中不再存在的 segments
      const existingSegments = await manager.find(CreatorInstantSegmentEntity, {
        where: { project_id: projectId },
      });
      for (const seg of existingSegments) {
        if (!validNumbers.has(seg.segment_number)) {
          // 删除该片段下的 scenes（scene_data 随 scene_id 外键 ON DELETE CASCADE 自动清理）
          await manager.delete(CreatorInstantSceneEntity, {
            segment_id: seg.id,
          });
          // 删除 segment data
          await manager.delete(CreatorInstantSegmentDataEntity, {
            segment_id: seg.id,
          });
          // 删除 segment
          await manager.remove(seg);
        }
      }

      // 更新项目 segment_count
      const count = await manager.count(CreatorInstantSegmentEntity, {
        where: { project_id: projectId },
      });
      await manager.update(
        CreatorInstantProjectEntity,
        { id: projectId },
        { episode_count: count, updated_at: new Date() },
      );
    });
  }

  /**
   * 同步 canvasItems 到 creator_instant_scenes（仅索引：segment_id+scene_number）
   * 与 creator_instant_scene_data（场景完整数据，唯一权威）
   */
  private async syncScenesToSegment(
    memberId: number,
    projectId: string,
    segmentId: string,
    scenes: any[],
    manager: EntityManager,
  ): Promise<void> {
    const validNumbers = new Set<number>();

    for (let i = 0; i < scenes.length; i++) {
      const item = scenes[i];
      const sceneNumber = item.index ?? item.scene_number ?? i + 1;
      validNumbers.add(sceneNumber);

      // scene_data 只承载场景叙事数据；首尾帧 URL 由 creator_instant_assets 承载
      const sceneDataPayload = this.stripFrameUrls(item);

      // 查找或创建 scene
      let scene = await manager.findOne(CreatorInstantSceneEntity, {
        where: { segment_id: segmentId, scene_number: sceneNumber },
      });

      // scenes 表退化为索引：只维护 segment_id + scene_number（+ project_id/member_id）。
      // 完整场景数据（含 title/status/script/cover 等）由 creator_instant_scene_data.data 承载。
      if (!scene) {
        scene = manager.create(CreatorInstantSceneEntity, {
          segment_id: segmentId,
          project_id: projectId,
          member_id: memberId,
          scene_number: sceneNumber,
        });
        scene = await manager.save(scene);

        // 初始化 scene_data
        const sceneData = manager.create(CreatorInstantSceneDataEntity, {
          scene_id: scene.id,
          project_id: projectId,
          member_id: memberId,
          data: sceneDataPayload,
          version: 1,
          edit_count: 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(sceneDataPayload),
        });
        await manager.save(sceneData);
      } else {
        // scene 索引列（segment_id/scene_number）不变，无需更新 scene 行，
        // 直接更新对应的 scene_data（场景完整数据）。

        // 更新或创建 scene_data
        const sceneData = await manager.findOne(CreatorInstantSceneDataEntity, {
          where: { scene_id: scene.id },
        });
        if (sceneData) {
          const currentVersion = sceneData.version;
          await manager.update(
            CreatorInstantSceneDataEntity,
            { id: sceneData.id, version: currentVersion },
            {
              data: sceneDataPayload,
              version: currentVersion + 1,
              edit_count: sceneData.edit_count + 1,
              last_editor_id: memberId,
              data_size: this.calcDataSize(sceneDataPayload),
              updated_at: new Date(),
            },
          );
        } else {
          const newSceneData = manager.create(CreatorInstantSceneDataEntity, {
            scene_id: scene.id,
            project_id: projectId,
            member_id: memberId,
            data: sceneDataPayload,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(sceneDataPayload),
          });
          await manager.save(newSceneData);
        }
      }
    }

    // 删除该片段下不再存在的 scenes（级联删除会自动清理 scene_data）
    const existingScenes = await manager.find(CreatorInstantSceneEntity, {
      where: { segment_id: segmentId },
    });
    for (const scene of existingScenes) {
      if (!validNumbers.has(scene.scene_number)) {
        await manager.remove(scene);
      }
    }
  }
}
