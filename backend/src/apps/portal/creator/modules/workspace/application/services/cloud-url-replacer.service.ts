import { Injectable } from '@nestjs/common';

/**
 * 云端 URL 替换服务
 * 将 workflowData 中的本地 /api/workspace/... 路径替换为云端地址
 */
@Injectable()
export class CloudUrlReplacerService {
  /**
   * 替换 workflowData 中所有本地 URL 为云端地址
   */
  replaceUrls(
    workflowData: any,
    category: string,
    projectId: string,
    getCloudUrl: (key: string) => string,
  ): any {
    // 深拷贝避免修改原始数据
    const data = JSON.parse(JSON.stringify(workflowData));

    switch (category) {
      case 'mv':
        this.replaceMvUrls(data, projectId, getCloudUrl);
        break;
      case 'instant':
        this.replaceInstantUrls(data, projectId, getCloudUrl);
        break;
      default:
        // drama / novel
        this.replaceDefaultUrls(data, projectId, getCloudUrl);
        break;
    }

    return data;
  }

  /**
   * 剥离项目图片资产 ID（assetId / imageAssetIds）
   *
   * 云端 workflow.json 需要可被任意项目/环境读取，保留原项目 assetId 会导致解析到不存在的资产。
   * 上传云端前调用此方法，仅移除项目级图片资产引用，保留 imageUrl 等可访问地址。
   */
  stripProjectAssetIds(data: any): any {
    if (Array.isArray(data)) {
      return data.map((item) => this.stripProjectAssetIds(item));
    }
    if (data && typeof data === 'object') {
      const result: any = {};
      for (const [key, value] of Object.entries(data)) {
        if (key === 'assetId' || key === 'imageAssetIds') {
          continue;
        }
        result[key] = this.stripProjectAssetIds(value);
      }
      return result;
    }
    return data;
  }


  // ========== MV ==========

  private replaceMvUrls(
    data: any,
    projectId: string,
    getCloudUrl: (key: string) => string,
  ): void {
    const replace = (url: string) =>
      this.replaceWorkspaceUrl(url, projectId, getCloudUrl);

    if (data.musicUrl) data.musicUrl = replace(data.musicUrl);
    if (data.singerAvatar) data.singerAvatar = replace(data.singerAvatar);

    if (data.singerScenes && Array.isArray(data.singerScenes)) {
      for (let i = 0; i < data.singerScenes.length; i++) {
        data.singerScenes[i] = replace(data.singerScenes[i]);
      }
    }

    if (data.singerPortraits && Array.isArray(data.singerPortraits)) {
      for (let i = 0; i < data.singerPortraits.length; i++) {
        data.singerPortraits[i] = replace(data.singerPortraits[i]);
      }
    }

    if (data.segments && Array.isArray(data.segments)) {
      for (const segment of data.segments) {
        if (segment.firstFrameImageUrl)
          segment.firstFrameImageUrl = replace(segment.firstFrameImageUrl);
        if (segment.lastFrameImageUrl)
          segment.lastFrameImageUrl = replace(segment.lastFrameImageUrl);
        if (segment.generatedVideoUrl)
          segment.generatedVideoUrl = replace(segment.generatedVideoUrl);
        if (segment.attachments && Array.isArray(segment.attachments)) {
          for (const att of segment.attachments) {
            if (att.url) att.url = replace(att.url);
          }
        }
      }
    }

    if (data.musicSubSegments && Array.isArray(data.musicSubSegments)) {
      for (const sub of data.musicSubSegments) {
        if (sub.url) sub.url = replace(sub.url);
      }
    }
  }

  // ========== Instant ==========

  private replaceInstantUrls(
    data: any,
    projectId: string,
    getCloudUrl: (key: string) => string,
  ): void {
    const replace = (url: string) =>
      this.replaceWorkspaceUrl(url, projectId, getCloudUrl);

    if (data.instantCharacters && Array.isArray(data.instantCharacters)) {
      for (const character of data.instantCharacters) {
        if (character.avatar) character.avatar = replace(character.avatar);
        if (character.avatarUrls && character.avatarUrls.length > 0) {
          for (let i = 0; i < character.avatarUrls.length; i++) {
            character.avatarUrls[i] = replace(character.avatarUrls[i]);
          }
        }
        // 多视图图片 URL 替换
        if (character.multiViewImages && character.multiViewImages.length > 0) {
          for (const img of character.multiViewImages) {
            if (img.imageUrl) img.imageUrl = replace(img.imageUrl);
          }
        }
        if (character.fullBodyUrls && character.fullBodyUrls.length > 0) {
          for (let i = 0; i < character.fullBodyUrls.length; i++) {
            character.fullBodyUrls[i] = replace(character.fullBodyUrls[i]);
          }
        }
        if (character.portraitUrls && character.portraitUrls.length > 0) {
          for (let i = 0; i < character.portraitUrls.length; i++) {
            character.portraitUrls[i] = replace(character.portraitUrls[i]);
          }
        }
      }
    }

    if (data.instantScenes && Array.isArray(data.instantScenes)) {
      for (const scene of data.instantScenes) {
        if (scene.imageUrl) scene.imageUrl = replace(scene.imageUrl);
        if (scene.imageUrls && scene.imageUrls.length > 0) {
          for (let i = 0; i < scene.imageUrls.length; i++) {
            scene.imageUrls[i] = replace(scene.imageUrls[i]);
          }
        }
      }
    }

    if (data.instantSegments && Array.isArray(data.instantSegments)) {
      for (const segment of data.instantSegments) {
        if (segment.canvasItems && Array.isArray(segment.canvasItems)) {
          for (const item of segment.canvasItems) {
            if (item.firstFrameImageUrl)
              item.firstFrameImageUrl = replace(item.firstFrameImageUrl);
            if (item.lastFrameImageUrl)
              item.lastFrameImageUrl = replace(item.lastFrameImageUrl);
            if (item.videoUrl) item.videoUrl = replace(item.videoUrl);
            if (item.videoUrls && Array.isArray(item.videoUrls)) {
              for (let i = 0; i < item.videoUrls.length; i++) {
                item.videoUrls[i] = replace(item.videoUrls[i]);
              }
            }
            if (item.shots && Array.isArray(item.shots)) {
              for (const shot of item.shots) {
                if (shot.referenceImageUrl)
                  shot.referenceImageUrl = replace(shot.referenceImageUrl);
                if (shot.imageUrl) shot.imageUrl = replace(shot.imageUrl);
              }
            }
          }
        }
      }
    }
  }

  // ========== Default (drama / novel) ==========

  private replaceDefaultUrls(
    data: any,
    projectId: string,
    getCloudUrl: (key: string) => string,
  ): void {
    const replace = (url: string) =>
      this.replaceWorkspaceUrl(url, projectId, getCloudUrl);

    const replaceCharacter = (character: any) => {
      if (character.avatar) character.avatar = replace(character.avatar);
      if (character.avatarImages && character.avatarImages.length > 0) {
        for (const img of character.avatarImages) {
          if (img.imageUrl) img.imageUrl = replace(img.imageUrl);
        }
      }
      if (character.avatarUrls && character.avatarUrls.length > 0) {
        for (let i = 0; i < character.avatarUrls.length; i++) {
          character.avatarUrls[i] = replace(character.avatarUrls[i]);
        }
      }
      // 多视图图片 URL 替换（之前遗漏，导致 multiViewImages 在云端同步时 URL 不被替换）
      if (character.multiViewImages && character.multiViewImages.length > 0) {
        for (const img of character.multiViewImages) {
          if (img.imageUrl) img.imageUrl = replace(img.imageUrl);
        }
      }
      if (character.fullBodyUrls && character.fullBodyUrls.length > 0) {
        for (let i = 0; i < character.fullBodyUrls.length; i++) {
          character.fullBodyUrls[i] = replace(character.fullBodyUrls[i]);
        }
      }
      if (character.fullBodyImages && character.fullBodyImages.length > 0) {
        for (const img of character.fullBodyImages) {
          if (img.imageUrl) img.imageUrl = replace(img.imageUrl);
        }
      }
    };

    const replaceScene = (scene: any) => {
      if (scene.imageUrl) scene.imageUrl = replace(scene.imageUrl);
      if (scene.imageUrls && scene.imageUrls.length > 0) {
        for (let i = 0; i < scene.imageUrls.length; i++) {
          scene.imageUrls[i] = replace(scene.imageUrls[i]);
        }
      }
    };

    const replaceAudioAssets = (audioAssets: any[]) => {
      if (!audioAssets || !Array.isArray(audioAssets)) return;
      for (const asset of audioAssets) {
        if (asset.audioUrl) asset.audioUrl = replace(asset.audioUrl);
        if (asset.coverUrl) asset.coverUrl = replace(asset.coverUrl);
      }
    };

    const replaceEpisode = (episode: any) => {
      if (episode.firstFrameImageUrl)
        episode.firstFrameImageUrl = replace(episode.firstFrameImageUrl);
      if (episode.lastFrameImageUrl)
        episode.lastFrameImageUrl = replace(episode.lastFrameImageUrl);
      if (episode.generatedVideoUrl)
        episode.generatedVideoUrl = replace(episode.generatedVideoUrl);
      if (episode.generatedVideos && Array.isArray(episode.generatedVideos)) {
        for (const video of episode.generatedVideos) {
          if (video.url) video.url = replace(video.url);
        }
      }
      if (episode.shots && Array.isArray(episode.shots)) {
        for (const shot of episode.shots) {
          if (shot.referenceImageUrl)
            shot.referenceImageUrl = replace(shot.referenceImageUrl);
        }
      }
    };

    if (data.version === 2) {
      if (data.projectAssets?.characters) {
        for (const character of data.projectAssets.characters) {
          replaceCharacter(character);
        }
      }
      if (data.projectAssets?.scenes) {
        for (const scene of data.projectAssets.scenes) {
          replaceScene(scene);
        }
      }
      if (data.currentEpisodeData?.episodes) {
        for (const episode of data.currentEpisodeData.episodes) {
          replaceEpisode(episode);
        }
      }
      if (data.episodesData && typeof data.episodesData === 'object') {
        for (const epData of Object.values(
          data.episodesData as Record<string, any>,
        )) {
          if (epData?.episodes) {
            for (const episode of epData.episodes) {
              replaceEpisode(episode);
            }
          }
        }
      }
      if (data.projectAssets?.audioAssets) {
        replaceAudioAssets(data.projectAssets.audioAssets);
      }
    } else {
      if (data.characters && Array.isArray(data.characters)) {
        for (const character of data.characters) {
          replaceCharacter(character);
        }
      }
      if (data.scenes && Array.isArray(data.scenes)) {
        for (const scene of data.scenes) {
          replaceScene(scene);
        }
      }
      if (data.episodes && Array.isArray(data.episodes)) {
        for (const episode of data.episodes) {
          replaceEpisode(episode);
        }
      }
      if (data.audioAssets && Array.isArray(data.audioAssets)) {
        replaceAudioAssets(data.audioAssets);
      }
    }
  }

  /**
   * 替换单个本地 URL 为云端地址
   *
   * 仅处理 /api/workspace/{projectId}/... 格式的本地 URL，
   * 将其替换为对应的云端地址。
   *
   * 注意：/uploads/ai-assets/... 格式的 URL 不在此处理——
   * 这些文件由 AiAssetProxyService 按 UPLOAD_MODE 设定上传到 OSS 或保存在本地，
   * 已在云端（OSS URL）或可本地访问，无需通过云同步路径重新映射。
   * 如果需要上传本地 uploads 文件到云端，由 controller 层的
   * collectUploadsAssetFiles + urlMapping 单独处理。
   */
  private replaceWorkspaceUrl(
    url: string,
    projectId: string,
    getCloudUrl: (key: string) => string,
  ): string {
    if (!url || !url.startsWith('/api/workspace/')) return url;
    const key = url.replace(`/api/workspace/${projectId}/`, '');
    return getCloudUrl(key);
  }
}
