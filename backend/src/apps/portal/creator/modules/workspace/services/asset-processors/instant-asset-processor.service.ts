import { Injectable } from '@nestjs/common';
import * as path from 'path';
import * as fs from 'fs/promises';
import { AssetIoService, MIME_TYPE_TO_EXT } from '../asset-io.service';

/**
 * InstantAssetProcessorService
 * 从 asset-processor.service.ts 拆分出来的 InstantAssetProcessorService 部分
 */
@Injectable()
export class InstantAssetProcessorService {
  constructor(private readonly io: AssetIoService) {}

  // ========== Instant Assets ==========

  async processInstantAssets(
    projectId: string,
    filesPath: string,
    data: any,
    savedImages: string[],
    useRelativePath: boolean = false,
  ): Promise<void> {
    const charactersAvatarsPath = path.join(filesPath, 'characters', 'avatars');
    const charactersViewsPath = path.join(filesPath, 'characters', 'views');
    const charactersPortraitsPath = path.join(
      filesPath,
      'characters',
      'portraits',
    );
    const scenesPath = path.join(filesPath, 'scenes');
    const framesPath = path.join(filesPath, 'frames');
    const videosPath = path.join(filesPath, 'videos');
    const shotsPath = path.join(filesPath, 'shots');

    await this.io.ensureDirectoryExists(charactersAvatarsPath);
    await this.io.ensureDirectoryExists(charactersViewsPath);
    await this.io.ensureDirectoryExists(charactersPortraitsPath);
    await this.io.ensureDirectoryExists(scenesPath);
    await this.io.ensureDirectoryExists(framesPath);
    await this.io.ensureDirectoryExists(videosPath);
    await this.io.ensureDirectoryExists(shotsPath);

    const getAssetPath = (relativePath: string) =>
      this.io.getAssetPath(projectId, relativePath, useRelativePath);

    // 全局已下载 URL 映射，避免同一 URL 在不同字段中被重复下载
    const downloadedUrls = new Map<string, string>();

    const tryDownload = async (
      url: string,
      targetPath: string,
      relativePath: string,
    ): Promise<string | null> => {
      if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
        return null;
      }
      if (downloadedUrls.has(url)) {
        return downloadedUrls.get(url)!;
      }
      const success = await this.io.downloadFile(url, targetPath);
      if (success) {
        downloadedUrls.set(url, relativePath);
        savedImages.push(relativePath.replace(/^\.\//, ''));
        return relativePath;
      }
      return null;
    };

    // 处理角色图片
    if (data.instantCharacters && Array.isArray(data.instantCharacters)) {
      for (
        let charIndex = 0;
        charIndex < data.instantCharacters.length;
        charIndex++
      ) {
        const character = data.instantCharacters[charIndex];
        const charPinyin = this.io.chineseToPinyin(
          character.name || `character-${charIndex}`,
        );

        // 头像数组 avatarImages
        if (character.avatarImages && character.avatarImages.length > 0) {
          for (let i = 0; i < character.avatarImages.length; i++) {
            const img = character.avatarImages[i];
            if (!img?.imageUrl) continue;
            const fileName = `${charPinyin}-avatar-${i}.png`;
            const targetPath = path.join(charactersAvatarsPath, fileName);
            const relativePath = getAssetPath(`characters/avatars/${fileName}`);
            const result = await tryDownload(
              img.imageUrl,
              targetPath,
              relativePath,
            );
            if (result) {
              img.imageUrl = result;
            }
          }
        }

        // 全身照/多视图数组 fullBodyImages
        if (character.fullBodyImages && character.fullBodyImages.length > 0) {
          for (let i = 0; i < character.fullBodyImages.length; i++) {
            const img = character.fullBodyImages[i];
            if (!img?.imageUrl) continue;
            const fileName = `${charPinyin}-fullbody-${i}.png`;
            const targetPath = path.join(charactersViewsPath, fileName);
            const relativePath = getAssetPath(`characters/views/${fileName}`);
            const result = await tryDownload(
              img.imageUrl,
              targetPath,
              relativePath,
            );
            if (result) {
              img.imageUrl = result;
            }
          }
        }

        // 形象照数组 portraitImages
        if (character.portraitImages && character.portraitImages.length > 0) {
          for (let i = 0; i < character.portraitImages.length; i++) {
            const img = character.portraitImages[i];
            if (!img?.imageUrl) continue;
            const fileName = `${charPinyin}-portrait-${i}.png`;
            const targetPath = path.join(charactersPortraitsPath, fileName);
            const relativePath = getAssetPath(
              `characters/portraits/${fileName}`,
            );
            const result = await tryDownload(
              img.imageUrl,
              targetPath,
              relativePath,
            );
            if (result) {
              img.imageUrl = result;
            }
          }
        }

        // 单张头像 avatar（运行时字段，可能与 avatarImages[0] 重复）
        if (character.avatar) {
          const fileName = `${charPinyin}-avatar.png`;
          const targetPath = path.join(charactersAvatarsPath, fileName);
          const relativePath = getAssetPath(`characters/avatars/${fileName}`);
          const result = await tryDownload(
            character.avatar,
            targetPath,
            relativePath,
          );
          if (result) {
            character.avatar = result;
          }
        }

        // 旧字段：头像数组 avatarUrls
        if (character.avatarUrls && character.avatarUrls.length > 0) {
          for (let i = 0; i < character.avatarUrls.length; i++) {
            const fileName = `${charPinyin}-avatar-${i}.png`;
            const targetPath = path.join(charactersAvatarsPath, fileName);
            const relativePath = getAssetPath(`characters/avatars/${fileName}`);
            const result = await tryDownload(
              character.avatarUrls[i],
              targetPath,
              relativePath,
            );
            if (result) {
              character.avatarUrls[i] = result;
            }
          }
        }

        // 旧字段：全身照 fullBodyUrls
        if (character.fullBodyUrls && character.fullBodyUrls.length > 0) {
          for (let i = 0; i < character.fullBodyUrls.length; i++) {
            const fileName = `${charPinyin}-fullbody-${i}.png`;
            const targetPath = path.join(charactersViewsPath, fileName);
            const relativePath = getAssetPath(`characters/views/${fileName}`);
            const result = await tryDownload(
              character.fullBodyUrls[i],
              targetPath,
              relativePath,
            );
            if (result) {
              character.fullBodyUrls[i] = result;
            }
          }
        }

        // 旧字段：肖像 portraitUrls
        if (character.portraitUrls && character.portraitUrls.length > 0) {
          for (let i = 0; i < character.portraitUrls.length; i++) {
            const fileName = `${charPinyin}-portrait-${i}.png`;
            const targetPath = path.join(charactersPortraitsPath, fileName);
            const relativePath = getAssetPath(
              `characters/portraits/${fileName}`,
            );
            const result = await tryDownload(
              character.portraitUrls[i],
              targetPath,
              relativePath,
            );
            if (result) {
              character.portraitUrls[i] = result;
            }
          }
        }
      }
    }

    // 处理场景图片
    if (data.instantScenes && Array.isArray(data.instantScenes)) {
      for (
        let sceneIndex = 0;
        sceneIndex < data.instantScenes.length;
        sceneIndex++
      ) {
        const scene = data.instantScenes[sceneIndex];
        const scenePinyin = this.io.chineseToPinyin(
          scene.name || `scene-${sceneIndex}`,
        );

        // 场景图数组 imageUrls（优先处理，避免与 imageUrl 重复）
        if (scene.imageUrls && scene.imageUrls.length > 0) {
          for (let i = 0; i < scene.imageUrls.length; i++) {
            const imageUrl = scene.imageUrls[i];
            const fileName = `${scenePinyin}-scene-${i}.png`;
            const targetPath = path.join(scenesPath, fileName);
            const relativePath = getAssetPath(`scenes/${fileName}`);
            const result = await tryDownload(
              imageUrl,
              targetPath,
              relativePath,
            );
            if (result) {
              scene.imageUrls[i] = result;
            }
          }
        }

        // 单张场景图 imageUrl（若已包含在 imageUrls 中则复用本地路径）
        if (scene.imageUrl) {
          if (downloadedUrls.has(scene.imageUrl)) {
            scene.imageUrl = downloadedUrls.get(scene.imageUrl)!;
          } else {
            const fileName = `${scenePinyin}-scene.png`;
            const targetPath = path.join(scenesPath, fileName);
            const relativePath = getAssetPath(`scenes/${fileName}`);
            const result = await tryDownload(
              scene.imageUrl,
              targetPath,
              relativePath,
            );
            if (result) {
              scene.imageUrl = result;
            }
          }
        }
      }
    }

    // 处理片段中的视频、帧图片和分镜
    if (data.instantSegments && Array.isArray(data.instantSegments)) {
      for (
        let segIndex = 0;
        segIndex < data.instantSegments.length;
        segIndex++
      ) {
        const segment = data.instantSegments[segIndex];
        const segId = segment.id || `segment-${segIndex}`;

        if (segment.canvasItems && Array.isArray(segment.canvasItems)) {
          for (
            let itemIndex = 0;
            itemIndex < segment.canvasItems.length;
            itemIndex++
          ) {
            const item = segment.canvasItems[itemIndex];
            const itemId = item.id || `item-${itemIndex}`;

            // 首帧
            if (
              item.firstFrameImageUrl &&
              (item.firstFrameImageUrl.startsWith('http://') ||
                item.firstFrameImageUrl.startsWith('https://'))
            ) {
              const fileName = `${segId}-${itemId}-first.png`;
              const targetPath = path.join(framesPath, fileName);
              const success = await this.io.downloadFile(
                item.firstFrameImageUrl,
                targetPath,
              );
              if (success) {
                savedImages.push(`frames/${fileName}`);
                item.firstFrameImageUrl = getAssetPath(`frames/${fileName}`);
              }
            }

            // 尾帧
            if (
              item.lastFrameImageUrl &&
              (item.lastFrameImageUrl.startsWith('http://') ||
                item.lastFrameImageUrl.startsWith('https://'))
            ) {
              const fileName = `${segId}-${itemId}-last.png`;
              const targetPath = path.join(framesPath, fileName);
              const success = await this.io.downloadFile(
                item.lastFrameImageUrl,
                targetPath,
              );
              if (success) {
                savedImages.push(`frames/${fileName}`);
                item.lastFrameImageUrl = getAssetPath(`frames/${fileName}`);
              }
            }

            // 视频数组 videoUrls
            if (
              item.videoUrls &&
              Array.isArray(item.videoUrls) &&
              item.videoUrls.length > 0
            ) {
              for (let vIdx = 0; vIdx < item.videoUrls.length; vIdx++) {
                const videoUrl = item.videoUrls[vIdx];
                try {
                  const urlPath = new URL(videoUrl).pathname;
                  const ext = path.extname(urlPath) || '.mp4';
                  const fileName = `${segId}-${itemId}-video-${vIdx}${ext}`;
                  const targetPath = path.join(videosPath, fileName);
                  const relativePath = getAssetPath(`videos/${fileName}`);
                  const result = await tryDownload(
                    videoUrl,
                    targetPath,
                    relativePath,
                  );
                  if (result) {
                    item.videoUrls[vIdx] = result;
                  }
                } catch (e) {
                  console.warn(
                    `[processInstantAssets] 视频URL解析失败: ${videoUrl}`,
                  );
                }
              }
            }

            // 当前视频 videoUrl（若已包含在 videoUrls 中则复用本地路径）
            if (item.videoUrl) {
              if (downloadedUrls.has(item.videoUrl)) {
                item.videoUrl = downloadedUrls.get(item.videoUrl)!;
              } else {
                try {
                  const urlPath = new URL(item.videoUrl).pathname;
                  const ext = path.extname(urlPath) || '.mp4';
                  const fileName = `${segId}-${itemId}-video${ext}`;
                  const targetPath = path.join(videosPath, fileName);
                  const relativePath = getAssetPath(`videos/${fileName}`);
                  const result = await tryDownload(
                    item.videoUrl,
                    targetPath,
                    relativePath,
                  );
                  if (result) {
                    item.videoUrl = result;
                  }
                } catch (e) {
                  console.warn(
                    `[processInstantAssets] 视频URL解析失败: ${item.videoUrl}`,
                  );
                }
              }
            }

            // 分镜参考图
            if (item.shots && Array.isArray(item.shots)) {
              for (
                let shotIndex = 0;
                shotIndex < item.shots.length;
                shotIndex++
              ) {
                const shot = item.shots[shotIndex];
                if (
                  shot.referenceImageUrl &&
                  (shot.referenceImageUrl.startsWith('http://') ||
                    shot.referenceImageUrl.startsWith('https://'))
                ) {
                  const fileName = `${segId}-${itemId}-shot-${shotIndex}.png`;
                  const targetPath = path.join(shotsPath, fileName);
                  const success = await this.io.downloadFile(
                    shot.referenceImageUrl,
                    targetPath,
                  );
                  if (success) {
                    savedImages.push(`shots/${fileName}`);
                    shot.referenceImageUrl = getAssetPath(`shots/${fileName}`);
                  }
                }
                if (
                  shot.imageUrl &&
                  (shot.imageUrl.startsWith('http://') ||
                    shot.imageUrl.startsWith('https://'))
                ) {
                  const fileName = `${segId}-${itemId}-shot-img-${shotIndex}.png`;
                  const targetPath = path.join(shotsPath, fileName);
                  const success = await this.io.downloadFile(
                    shot.imageUrl,
                    targetPath,
                  );
                  if (success) {
                    savedImages.push(`shots/${fileName}`);
                    shot.imageUrl = getAssetPath(`shots/${fileName}`);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
