import { Injectable } from '@nestjs/common';
import * as path from 'path';
import * as fs from 'fs/promises';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AssetIoService, MIME_TYPE_TO_EXT } from '../asset-io.service';
import { CreatorDramaAssetEntity } from '../../../project-sync/entities/creator-drama-asset.entity';
import { AppConfigService } from '@/shared/config/config.service';
import { isCloudAssetUrl } from '@/shared/storage/cloud-url';

/**
 * 合并成片下载超时（毫秒）
 *
 * 整集成片体积远大于单片段视频（默认 30s 超时会被中途掐断），
 * 这里放宽到 5 分钟；配合导出任务的 15 分钟兜底超时仍在安全范围内。
 */
const MERGED_VIDEO_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 成片下载的**子预算**（2026-11-21 复审 M23）
 *
 * 导出任务总预算 15 分钟（export-task.registry 的 PROCESSING_TIMEOUT_MS）；
 * 成片逐集串行下载（单集上限 5 分钟）⇒ 3 集以上就可能吃光总预算
 * ⇒ 轮询把任务置 failed，但后台打包**不会被取消**（继续跑完占磁盘）。
 * ⇒ 给成片阶段单独划 10 分钟，剩余 5 分钟留给其它环节。
 */
const MERGED_VIDEO_BUDGET_MS = 10 * 60 * 1000;

/**
 * DramaAssetProcessorService
 * 从 asset-processor.service.ts 拆分出来的 DramaAssetProcessorService 部分
 */
@Injectable()
export class DramaAssetProcessorService {
  constructor(
    private readonly io: AssetIoService,
    private readonly configService: AppConfigService,
    @InjectRepository(CreatorDramaAssetEntity)
    private readonly dramaAssetRepo: Repository<CreatorDramaAssetEntity>,
  ) {}

  /**
   * 判断 URL 是否已经是已存储地址，不需要再下载
   *
   * 包括：内部 asset 协议、workspace 本地路径、OSS/S3/COS 云存储地址、
   * OSS 自定义域名（绑定 CNAME 后地址不再含 aliyuncs.com）、
   * 以及 AiAssetProxyService.uploadToLocal 生成的本地 uploads 目录地址。
   */
  private isCloudUrl(url: string): boolean {
    return isCloudAssetUrl(url, {
      ossCustomDomain: this.configService.getOSSConfig().customDomain,
    });
  }

  /**
   * 根据 assetId 从 creator_drama_project_assets 解析原始 URL
   */
  private async resolveUrlByAssetId(
    projectId: string,
    assetId: string,
  ): Promise<string | null> {
    if (!assetId) return null;
    try {
      const asset = await this.dramaAssetRepo.findOne({
        where: {
          project_id: projectId,
          id: assetId,
          category: 'image_asset',
        },
      });
      return asset?.data?.original_url || null;
    } catch (e) {
      console.warn(`[DramaAssetProcessor] 解析 assetId 失败: ${assetId}`, e);
      return null;
    }
  }

  /**
   * 获取实际可用的图片 URL：优先用 imageUrl，缺失时通过 assetId 解析
   */
  private async getEffectiveImageUrl(
    item: any,
    projectId: string,
  ): Promise<string | null> {
    if (!item || typeof item !== 'object') return null;
    if (item.imageUrl) return item.imageUrl;
    if (item.assetId) {
      return await this.resolveUrlByAssetId(projectId, item.assetId);
    }
    return null;
  }

  /**
   * 从 workspace 目录复制文件到目标路径
   * 解析 /api/workspace/{projectId}/relative/path 格式，从 workspace/data/{memberId}/drama/{projectId}/relative/path 复制
   */
  private async copyWorkspaceFile(
    workspaceUrl: string,
    projectId: string,
    targetPath: string,
  ): Promise<boolean> {
    try {
      // 解析 /api/workspace/{projectId}/relative/path
      const match = workspaceUrl.match(/^\/api\/workspace\/[^/]+\/(.+)$/);
      if (!match) return false;
      const relativePath = match[1];

      // 从环境变量或配置获取 workspace 根路径
      const workspaceRoot = path.join(process.cwd(), 'workspace');

      // 尝试多个可能的路径（data/{memberId}/drama/{projectId} 或 drama/{projectId}）
      const possiblePaths = [
        path.join(workspaceRoot, 'data', '6', 'drama', projectId, relativePath),
        path.join(workspaceRoot, 'data', '5', 'drama', projectId, relativePath),
        path.join(workspaceRoot, 'drama', projectId, relativePath),
      ];

      for (const sourcePath of possiblePaths) {
        try {
          await fs.access(sourcePath);
          await fs.copyFile(sourcePath, targetPath);
          return true;
        } catch {
          // 文件不存在，尝试下一个路径
        }
      }

      console.warn(
        `[DramaAssetProcessor] workspace 文件不存在: ${workspaceUrl}`,
      );
      return false;
    } catch (e) {
      console.warn(
        `[DramaAssetProcessor] 复制 workspace 文件失败: ${workspaceUrl}`,
        e,
      );
      return false;
    }
  }

  /**
   * 保存图片文件到目标路径
   *
   * - 导出模式（useRelativePath=true）：始终下载文件，确保 zip 包含所有图片
   * - 同步模式（useRelativePath=false）：已存储的 URL（OSS/uploads）跳过下载，保持原 URL 不变
   *
   * @param timeoutMs 下载超时（毫秒）。默认 30s；整集合并成片体积远大于单片段视频，
   *                  需显式放宽，避免大文件下载被中途掐断（下载失败=导出包缺片）。
   */
  private async saveImageFile(
    imageUrl: string,
    projectId: string,
    targetPath: string,
    useRelativePath: boolean,
    timeoutMs?: number,
  ): Promise<boolean> {
    // workspace 本地路径：从 workspace 目录复制
    if (imageUrl.startsWith('/api/workspace/')) {
      return this.copyWorkspaceFile(imageUrl, projectId, targetPath);
    }
    // 同步模式：云端 URL 和本地 uploads URL 已可访问，跳过下载
    if (this.isCloudUrl(imageUrl) && !useRelativePath) {
      return true;
    }
    // 导出模式或普通 HTTP URL：下载文件到目标路径
    if (imageUrl.startsWith('http://') || imageUrl.startsWith('https://')) {
      return this.io.downloadFile(imageUrl, targetPath, timeoutMs);
    }
    // base64 数据
    if (imageUrl.startsWith('data:')) {
      return this.io.saveBase64File(imageUrl, targetPath);
    }
    return false;
  }

  // ========== Drama Assets ==========

  async processDramaCharacters(
    projectId: string,
    filesPath: string,
    characters: any[],
    savedImages: string[],
    useRelativePath: boolean = false,
  ): Promise<void> {
    const charactersAvatarsPath = path.join(filesPath, 'characters', 'avatars');
    const charactersViewsPath = path.join(filesPath, 'characters', 'views');
    await this.io.ensureDirectoryExists(charactersAvatarsPath);
    await this.io.ensureDirectoryExists(charactersViewsPath);

    for (let charIndex = 0; charIndex < characters.length; charIndex++) {
      const character = characters[charIndex];
      const charPinyin = this.io.chineseToPinyin(character.name);

      // 处理头像（单字段 avatar）
      if (character.avatar) {
        const avatarUrl = character.avatar;
        const fileName = `${charPinyin}-avatar.png`;
        const targetPath = path.join(charactersAvatarsPath, fileName);
        const success = await this.saveImageFile(
          avatarUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (success) {
          if (useRelativePath) {
            character.avatar = `./characters/avatars/${fileName}`;
            savedImages.push(`characters/avatars/${fileName}`);
          } else {
            // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
            character.avatar = this.keepOriginalUrlOnNonExport(character.avatar);
            savedImages.push(`characters/avatars/${fileName}`);
          }
        }
      }

      // 处理头像数组（avatarImages）
      if (character.avatarImages && character.avatarImages.length > 0) {
        for (let i = 0; i < character.avatarImages.length; i++) {
          const avatarImage = character.avatarImages[i];
          const imageUrl = await this.getEffectiveImageUrl(
            avatarImage,
            projectId,
          );
          if (!imageUrl) continue;
          const fileName = `${charPinyin}-avatar-${i}.png`;
          const targetPath = path.join(charactersAvatarsPath, fileName);
          const success = await this.saveImageFile(
            imageUrl,
            projectId,
            targetPath,
            useRelativePath,
          );
          if (success) {
            if (useRelativePath) {
              avatarImage.imageUrl = `./characters/avatars/${fileName}`;
              savedImages.push(`characters/avatars/${fileName}`);
            } else {
              // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
              avatarImage.imageUrl = this.keepOriginalUrlOnNonExport(avatarImage.imageUrl);
              savedImages.push(`characters/avatars/${fileName}`);
            }
          }
        }
      }

      // 处理多视图 (multiViewImages)
      if (character.multiViewImages && character.multiViewImages.length > 0) {
        for (let i = 0; i < character.multiViewImages.length; i++) {
          const multiViewImage = character.multiViewImages[i];
          const imageUrl = await this.getEffectiveImageUrl(
            multiViewImage,
            projectId,
          );
          if (!imageUrl) continue;
          const fileName = `${charPinyin}-multiview-${i}.png`;
          const targetPath = path.join(charactersViewsPath, fileName);
          const success = await this.saveImageFile(
            imageUrl,
            projectId,
            targetPath,
            useRelativePath,
          );
          if (success) {
            if (useRelativePath) {
              multiViewImage.imageUrl = `./characters/views/${fileName}`;
              savedImages.push(`characters/views/${fileName}`);
            } else {
              // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
              multiViewImage.imageUrl = this.keepOriginalUrlOnNonExport(multiViewImage.imageUrl);
              savedImages.push(`characters/views/${fileName}`);
            }
          }
        }
      }

      // 处理形象照 (fullBodyImages)
      if (character.fullBodyImages && character.fullBodyImages.length > 0) {
        for (let i = 0; i < character.fullBodyImages.length; i++) {
          const fullBodyImage = character.fullBodyImages[i];
          const imageUrl = await this.getEffectiveImageUrl(
            fullBodyImage,
            projectId,
          );
          if (!imageUrl) continue;
          const fileName = `${charPinyin}-fullbody-${i}.png`;
          const targetPath = path.join(charactersViewsPath, fileName);
          const success = await this.saveImageFile(
            imageUrl,
            projectId,
            targetPath,
            useRelativePath,
          );
          if (success) {
            if (useRelativePath) {
              fullBodyImage.imageUrl = `./characters/views/${fileName}`;
              savedImages.push(`characters/views/${fileName}`);
            } else {
              // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
              fullBodyImage.imageUrl = this.keepOriginalUrlOnNonExport(fullBodyImage.imageUrl);
              savedImages.push(`characters/views/${fileName}`);
            }
          }
        }
      }
    }
  }

  async processDramaScenes(
    projectId: string,
    filesPath: string,
    scenes: any[],
    savedImages: string[],
    useRelativePath: boolean = false,
  ): Promise<void> {
    const scenesPath = path.join(filesPath, 'scenes');
    await this.io.ensureDirectoryExists(scenesPath);

    for (let sceneIndex = 0; sceneIndex < scenes.length; sceneIndex++) {
      const scene = scenes[sceneIndex];
      const scenePinyin = this.io.chineseToPinyin(scene.name);

      // 关键修复：imageUrls 缺失时尝试用 imageAssetIds 解析出 URL
      const hasImageUrls =
        Array.isArray(scene.imageUrls) && scene.imageUrls.length > 0;
      const hasImageAssetIds =
        Array.isArray(scene.imageAssetIds) && scene.imageAssetIds.length > 0;
      if (!hasImageUrls && hasImageAssetIds) {
        const resolvedUrls: string[] = [];
        for (const assetId of scene.imageAssetIds) {
          const url = assetId
            ? await this.resolveUrlByAssetId(projectId, assetId)
            : null;
          resolvedUrls.push(url || '');
        }
        scene.imageUrls = resolvedUrls;
      }

      if (scene.imageUrls && scene.imageUrls.length > 0) {
        for (let i = 0; i < scene.imageUrls.length; i++) {
          const imageUrl = scene.imageUrls[i];
          if (!imageUrl) continue;
          const fileName = `${scenePinyin}-scene-${i}.png`;
          const targetPath = path.join(scenesPath, fileName);
          const success = await this.saveImageFile(
            imageUrl,
            projectId,
            targetPath,
            useRelativePath,
          );
          if (success) {
            if (useRelativePath) {
              scene.imageUrls[i] = `./scenes/${fileName}`;
              savedImages.push(`scenes/${fileName}`);
            } else {
              // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
              scene.imageUrls[i] = this.keepOriginalUrlOnNonExport(scene.imageUrls[i]);
              savedImages.push(`scenes/${fileName}`);
            }
          }
        }
      }
    }
  }

  /**
   * 处理道具图片（导出打包）
   *
   * 道具图片与场景同构：imageUrls / imageAssetIds 是**平行数组**（下标一一对应），
   * 一个道具默认 1 张（PROP_NUM_IMAGES），重新生成可多于 1 张。
   *
   * ⚠️ 2026-11-21 修复：**导出链路此前完全没有处理道具**
   *   ⇒ ① zip 里没有 props/ 目录（道具图片整个丢失）
   *   ⇒ ② workflow.json 里 props.imageUrls 仍是远程 URL（未改写为本地相对路径）
   *   实测产物（backend/workspace/data/1/drama/<projectId>_*.zip）：
   *   只有 characters/ scenes/ videos/ merged/ shots/，没有任何 props/ 目录。
   *
   * @param propGroups 多个道具数组（项目级 projectAssets.props / 当前集 currentEpisodeData.props /
   *                    各分集副本）—— 同一道具只**下载一次**，各副本的 URL 统一改写成同一相对路径。
   *                    （后端对导出数据做过深拷贝，各副本已不共享引用，必须按 id 归并才能避免重复下载。）
   */
  async processDramaProps(
    projectId: string,
    filesPath: string,
    propGroups: any[][],
    savedImages: string[],
    useRelativePath: boolean = false,
  ): Promise<void> {
    const propsPath = path.join(filesPath, 'props');
    await this.io.ensureDirectoryExists(propsPath);

    // 按道具归并：同一道具在多处副本里是独立对象（深拷贝后不共享引用）
    const groups = new Map<string, any[]>();
    const order: string[] = [];
    for (const group of propGroups) {
      if (!Array.isArray(group)) continue;
      for (const prop of group) {
        if (!prop || typeof prop !== 'object') continue;
        // 无 id 的道具（历史数据）用位置+名称兜底，避免全部塌缩成同一个 key
        const key =
          typeof prop.id === 'string' && prop.id
            ? prop.id
            : `__prop_${order.length}_${prop.name || 'unnamed'}`;
        if (!groups.has(key)) {
          groups.set(key, []);
          order.push(key);
        }
        groups.get(key)!.push(prop);
      }
    }

    // 同名道具（如两件都叫"旧书"）会算出同名文件 → 加序号防互相覆盖丢图
    const usedFileNames = new Set<string>();

    for (const key of order) {
      const copies = groups.get(key)!;
      const prop = copies[0];
      const propPinyin = this.io.chineseToPinyin(prop.name);

      // imageUrls 缺失时用 imageAssetIds 解析出 URL（与场景同逻辑）
      const hasImageUrls =
        Array.isArray(prop.imageUrls) && prop.imageUrls.length > 0;
      const hasImageAssetIds =
        Array.isArray(prop.imageAssetIds) && prop.imageAssetIds.length > 0;
      if (!hasImageUrls && hasImageAssetIds) {
        const resolvedUrls: string[] = [];
        for (const assetId of prop.imageAssetIds) {
          const url = assetId
            ? await this.resolveUrlByAssetId(projectId, assetId)
            : null;
          resolvedUrls.push(url || '');
        }
        prop.imageUrls = resolvedUrls;
        for (const copy of copies) {
          if (copy !== prop) copy.imageUrls = [...resolvedUrls];
        }
      }

      const imageUrls: string[] = Array.isArray(prop.imageUrls)
        ? prop.imageUrls
        : [];
      for (let i = 0; i < imageUrls.length; i++) {
        const imageUrl = imageUrls[i];
        if (!imageUrl) continue;

        let fileName = `${propPinyin}-prop-${i}.png`;
        let seq = 2;
        while (usedFileNames.has(fileName)) {
          fileName = `${propPinyin}-prop-${i}-${seq}.png`;
          seq += 1;
        }
        usedFileNames.add(fileName);

        const targetPath = path.join(propsPath, fileName);
        const success = await this.saveImageFile(
          imageUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (!success) {
          console.warn(
            `[DramaAssetProcessor] 道具图下载失败: ${prop.name || 'unnamed'} (${imageUrl})`,
          );
          continue;
        }

        let finalUrl: string;
        if (useRelativePath) {
          finalUrl = `./props/${fileName}`;
          savedImages.push(`props/${fileName}`);
        } else {
          // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
          finalUrl = this.keepOriginalUrlOnNonExport(imageUrl);
          savedImages.push(`props/${fileName}`);
        }
        // 同一道具的各副本统一指向同一个文件
        for (const copy of copies) {
          if (!Array.isArray(copy.imageUrls)) copy.imageUrls = [];
          copy.imageUrls[i] = finalUrl;
        }
      }
    }
  }

  /** 当前/历史视频共用命名：新资产复用 OSS basename，旧资产按自身参数构造并防覆盖 */
  private buildDramaVideoFileName(
    episode: any,
    epIndex: number,
    url: string,
    metadata: { model?: string; resolution?: string; version?: number } | undefined,
    usedFileNames: Set<string>,
  ): string {
    const urlPath = new URL(url, 'http://local.invalid').pathname;
    const ext = path.extname(urlPath) || '.mp4';
    let urlBase = path.basename(urlPath, ext);
    try {
      urlBase = decodeURIComponent(urlBase);
    } catch {
      // 非法编码不是新规范名称，走下方元数据兜底
    }
    // 必须带真实分辨率后缀，避免把旧 ep_N_英文标题.mp4 误认为新规范名称
    const isStandardName = /^ep_\d+_[a-zA-Z0-9_.-]+_(?:\d+p|\d+[kK])(?:_v\d+)?$/.test(
      urlBase,
    );
    const safePart = (value: unknown, fallback: string) => {
      const sanitized = String(value || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
      return sanitized || fallback;
    };
    const baseName = isStandardName
      ? urlBase
      : `ep_${epIndex + 1}_${safePart(metadata?.model || episode.model, 'unknown-model')}_${safePart(metadata?.resolution || episode.videoResolution, 'unknown-resolution')}`;
    const parsedVersion = baseName.match(/_v(\d+)$/);
    const rootName = baseName.replace(/_v\d+$/, '');
    let version = parsedVersion
      ? Number(parsedVersion[1])
      : Number.isInteger(metadata?.version) && (metadata?.version as number) > 1
        ? (metadata?.version as number)
        : 1;

    while (true) {
      const candidate = `${rootName}${version > 1 ? `_v${version}` : ''}${ext}`;
      if (!usedFileNames.has(candidate)) {
        usedFileNames.add(candidate);
        return candidate;
      }
      version = Math.max(2, version + 1);
    }
  }

  /**
   * 非导出模式下的 URL 处理（2026-11-21 复审 S4）
   *
   * ⚠️ 旧实现在非导出模式下把 URL 改写成 `/api/workspace/{projectId}/dir/fileName`，
   *   但文件是被复制到**调用方给的 targetPath**（非导出模式 = 导出临时目录）⇒
   *   该 URL 指向的文件**根本不在那儿** ⇒ 404。
   *   （当前唯一调用方恒用 useRelativePath=true ⇒ **潜伏**；一旦被非导出模式调用即产生坏 URL。）
   *
   * 修法：**绝不伪造 URL** —— 保留原地址（原文件仍在、可访问）+ 告警。
   */
  private keepOriginalUrlOnNonExport(originalUrl: string): string {
    console.warn(
      `[DramaAssetProcessor] 非导出模式不伪造 workspace URL（文件不在 workspace 目录），保留原地址: ${originalUrl}`,
    );
    return originalUrl;
  }

  /**
   * 处理整集合并成片（分集级 composedVideoUrl）
   *
   * 与片段视频（generatedVideoUrl / generatedVideos，在 episodes 数组内）不同：
   * 合并成片是**分集级**字段，整集只有一份，因此：
   * - 单独目录 merged/（与 videos/E0x/ 分离，导出后一眼区分"片段"与"成片"）
   * - 命名 ep_{集号}{扩展名}（集号即分集号，与 episodesData 的 key 一致）
   *
   * 同一集可能有多个来源（episodesData[集] 与 currentEpisodeData 都带 composedVideoUrl），
   * 按集号分组后只下载一次，再把所有来源的 URL 统一改写成同一个相对路径。
   *
   * @param targets 每项 = { episodeNumber: 集号, url: 成片 URL, data: 持有该字段的对象 }
   * @param deadlineAt 剩余预算截止时间戳（2026-11-21 复审 M23）：
   *   成片单集下载上限 5 分钟，而**导出任务的总预算只有 15 分钟**
   *   （export-task.registry 的 PROCESSING_TIMEOUT_MS）⇒ 3 集以上就可能吃光预算
   *   ⇒ 轮询把任务置 failed（提示「打包超时」），但后台 runTask 是 fire-and-forget
   *   **不会被取消** ⇒ 打包继续跑完并占磁盘；用户重试则并发跑第二份全量导出。
   *   ⇒ 按**剩余预算**截断：不够就跳过剩余成片并记日志（成片缺失好过整个导出失败）。
   */
  async processDramaMergedVideos(
    projectId: string,
    filesPath: string,
    targets: Array<{ episodeNumber: number; url: string; data: any }>,
    savedImages: string[],
    useRelativePath: boolean = false,
    deadlineAt?: number,
  ): Promise<void> {
    if (!Array.isArray(targets) || targets.length === 0) return;

    const mergedPath = path.join(filesPath, 'merged');
    await this.io.ensureDirectoryExists(mergedPath);

    // 按集号分组：同一集只下载一次，避免重复下载大文件
    const byEpisode = new Map<
      number,
      { url: string; datas: any[] }
    >();
    for (const t of targets) {
      if (!t?.url || !t?.data) continue;
      const epNum = Number(t.episodeNumber);
      if (!Number.isFinite(epNum) || epNum <= 0) continue;
      const group = byEpisode.get(epNum);
      if (!group) {
        byEpisode.set(epNum, { url: t.url, datas: [t.data] });
      } else {
        group.datas.push(t.data);
      }
    }
    if (byEpisode.size === 0) return;

    const usedFileNames = new Set<string>();
    // 成片子预算（2026-11-21 复审 M23）：默认 10 分钟（给导出其余环节留 5 分钟）
    const deadline = deadlineAt ?? Date.now() + MERGED_VIDEO_BUDGET_MS;
    for (const [epNum, group] of byEpisode) {
      // 剩余预算不足 ⇒ 跳过剩余成片（成片缺失好过整个导出失败）
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        console.warn(
          `[DramaAssetProcessor] 成片下载预算耗尽，跳过剩余成片（第${epNum}集起）: ` +
            `已用 ${Math.round((Date.now() - (deadline - MERGED_VIDEO_BUDGET_MS)) / 1000)}s`,
        );
        break;
      }
      const fileName = this.buildMergedVideoFileName(epNum, group.url, usedFileNames);
      const targetPath = path.join(mergedPath, fileName);
      console.log(
        `[DramaAssetProcessor] 下载合并成片 第${epNum}集 -> merged/${fileName} url=${group.url}`,
      );
      // 整集成片体积远大于单个片段视频，放宽下载超时（默认 30s 会掐断大文件）
      // ⚠️ 但**不超过剩余预算**（否则单集就能吃掉整个导出预算）
      const success = await this.saveImageFile(
        group.url,
        projectId,
        targetPath,
        useRelativePath,
        Math.min(MERGED_VIDEO_TIMEOUT_MS, remaining),
      );
      if (!success) {
        // 下载失败：保留原 URL（不改成指向不存在文件的相对路径）
        console.warn(
          `[DramaAssetProcessor] 合并成片下载失败 第${epNum}集，保留原 URL: ${group.url}`,
        );
        // 下载中断会留下半截文件（流被 abort 但已落盘），必须删除——
        // 否则 zip 里会出现一个能播放失败/大小异常的"坏成片"，比缺片更难排查
        await fs.unlink(targetPath).catch(() => undefined);
        continue;
      }
      // 与片段视频一致：只有真正落盘并改写了 URL 才计数
      // （非导出模式 + 云端 URL 时不下载，URL 保持原样，不应计入导出资产数）
      let written = false;
      for (const d of group.datas) {
        if (useRelativePath) {
          d.composedVideoUrl = `./merged/${fileName}`;
          written = true;
        } else {
          // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
          d.composedVideoUrl = this.keepOriginalUrlOnNonExport(d.composedVideoUrl);
        }
      }
      if (written) {
        savedImages.push(`merged/${fileName}`);
      }
    }
  }

  /**
   * 合并成片文件名：ep_{集号}{扩展名}
   *
   * 与片段视频命名（ep_2_模型_分辨率，来自 OSS basename）刻意区分：
   * 成片按"集"归档，文件名只带集号，识别时不会与片段混淆。
   */
  private buildMergedVideoFileName(
    episodeNumber: number,
    url: string,
    usedFileNames: Set<string>,
  ): string {
    const urlPath = new URL(url, 'http://local.invalid').pathname;
    let ext = path.extname(urlPath).toLowerCase();
    if (!/^\.[a-z0-9]{2,5}$/.test(ext)) ext = '.mp4';
    const base = `ep_${episodeNumber}`;
    let candidate = `${base}${ext}`;
    let version = 2;
    while (usedFileNames.has(candidate)) {
      candidate = `${base}_v${version}${ext}`;
      version += 1;
    }
    usedFileNames.add(candidate);
    return candidate;
  }

  async processDramaEpisodes(
    projectId: string,
    filesPath: string,
    episodes: any[],
    savedImages: string[],
    useRelativePath: boolean = false,
    episodeNumber?: number,
  ): Promise<void> {
    const framesPath = path.join(filesPath, 'frames');
    // 分集子目录（如 videos/E01/）：多分集项目的视频按分集归档，
    // 无分集目录时各分集的 ep_1/ep_2 文件名互相覆盖且无法区分归属
    const epDirName = episodeNumber
      ? `E${String(episodeNumber).padStart(2, '0')}`
      : '';
    const videosPath = epDirName
      ? path.join(filesPath, 'videos', epDirName)
      : path.join(filesPath, 'videos');
    // videos/{E01} 在 zip/URL 中的相对前缀
    const videosRelPrefix = epDirName ? `videos/${epDirName}` : 'videos';
    const usedVideoFileNames = new Set<string>();
    await this.io.ensureDirectoryExists(framesPath);
    await this.io.ensureDirectoryExists(videosPath);

    for (let epIndex = 0; epIndex < episodes.length; epIndex++) {
      const episode = episodes[epIndex];
      const epId = episode.id || `episode-${epIndex}`;

      // 首帧
      if (episode.firstFrameImageUrl) {
        const fileName = `${epId}-first.png`;
        const targetPath = path.join(framesPath, fileName);
        const success = await this.saveImageFile(
          episode.firstFrameImageUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (success) {
          if (useRelativePath) {
            episode.firstFrameImageUrl = `./frames/${fileName}`;
            savedImages.push(`frames/${fileName}`);
          } else {
            // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
            episode.firstFrameImageUrl = this.keepOriginalUrlOnNonExport(episode.firstFrameImageUrl);
            savedImages.push(`frames/${fileName}`);
          }
        }
      }

      // 尾帧
      if (episode.lastFrameImageUrl) {
        const fileName = `${epId}-last.png`;
        const targetPath = path.join(framesPath, fileName);
        const success = await this.saveImageFile(
          episode.lastFrameImageUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (success) {
          if (useRelativePath) {
            episode.lastFrameImageUrl = `./frames/${fileName}`;
            savedImages.push(`frames/${fileName}`);
          } else {
            // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
            episode.lastFrameImageUrl = this.keepOriginalUrlOnNonExport(episode.lastFrameImageUrl);
            savedImages.push(`frames/${fileName}`);
          }
        }
      }

      // 生成的视频
      if (episode.generatedVideoUrl) {
        const fileName = this.buildDramaVideoFileName(
          episode,
          epIndex,
          episode.generatedVideoUrl,
          undefined,
          usedVideoFileNames,
        );
        const targetPath = path.join(videosPath, fileName);
        const success = await this.saveImageFile(
          episode.generatedVideoUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (success) {
          if (useRelativePath) {
            episode.generatedVideoUrl = `./${videosRelPrefix}/${fileName}`;
            savedImages.push(`${videosRelPrefix}/${fileName}`);
          } else {
            // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
            episode.generatedVideoUrl = this.keepOriginalUrlOnNonExport(episode.generatedVideoUrl);
            savedImages.push(`${videosRelPrefix}/${fileName}`);
          }
        }
      }

      // 历史生成的视频
      if (episode.generatedVideos && Array.isArray(episode.generatedVideos)) {
        for (let vIdx = 0; vIdx < episode.generatedVideos.length; vIdx++) {
          const video = episode.generatedVideos[vIdx];
          if (!video?.url) continue;
          const fileName = this.buildDramaVideoFileName(
            episode,
            epIndex,
            video.url,
            video,
            usedVideoFileNames,
          );
          const targetPath = path.join(videosPath, fileName);
          const success = await this.saveImageFile(
            video.url,
            projectId,
            targetPath,
            useRelativePath,
          );
          if (success) {
            if (useRelativePath) {
              video.url = `./${videosRelPrefix}/${fileName}`;
              savedImages.push(`${videosRelPrefix}/${fileName}`);
            } else {
              // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
              video.url = this.keepOriginalUrlOnNonExport(video.url);
              savedImages.push(`${videosRelPrefix}/${fileName}`);
            }
          }
        }
      }

      // 分镜参考图
      if (episode.shots && Array.isArray(episode.shots)) {
        const shotsPath = path.join(filesPath, 'shots');
        await this.io.ensureDirectoryExists(shotsPath);
        for (let shotIndex = 0; shotIndex < episode.shots.length; shotIndex++) {
          const shot = episode.shots[shotIndex];
          if (!shot?.referenceImageUrl) continue;
          const fileName = `${epId}-shot-${shotIndex}.png`;
          const targetPath = path.join(shotsPath, fileName);
          const success = await this.saveImageFile(
            shot.referenceImageUrl,
            projectId,
            targetPath,
            useRelativePath,
          );
          if (success) {
            if (useRelativePath) {
              shot.referenceImageUrl = `./shots/${fileName}`;
              savedImages.push(`shots/${fileName}`);
            } else {
              // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
              shot.referenceImageUrl = this.keepOriginalUrlOnNonExport(shot.referenceImageUrl);
              savedImages.push(`shots/${fileName}`);
            }
          }
        }
      }
    }
  }

  async processDramaAudioAssets(
    projectId: string,
    filesPath: string,
    audioAssets: any[],
    savedImages: string[],
    useRelativePath: boolean = false,
  ): Promise<void> {
    const audiosPath = path.join(filesPath, 'audios');
    await this.io.ensureDirectoryExists(audiosPath);

    for (let i = 0; i < audioAssets.length; i++) {
      const asset = audioAssets[i];
      if (!asset) continue;

      // 处理音频文件
      if (asset.audioUrl) {
        const audioUrl = asset.audioUrl;
        const fileName = `audio-${i}.mp3`;
        const targetPath = path.join(audiosPath, fileName);
        const success = await this.saveImageFile(
          audioUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (success) {
          if (useRelativePath) {
            asset.audioUrl = `./audios/${fileName}`;
            savedImages.push(`audios/${fileName}`);
          } else {
            // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
            asset.audioUrl = this.keepOriginalUrlOnNonExport(asset.audioUrl);
            savedImages.push(`audios/${fileName}`);
          }
        }
      }

      // 处理封面图
      if (asset.coverUrl) {
        const coverUrl = asset.coverUrl;
        const fileName = `audio-cover-${i}.png`;
        const targetPath = path.join(audiosPath, fileName);
        const success = await this.saveImageFile(
          coverUrl,
          projectId,
          targetPath,
          useRelativePath,
        );
        if (success) {
          if (useRelativePath) {
            asset.coverUrl = `./audios/${fileName}`;
            savedImages.push(`audios/${fileName}`);
          } else {
            // ⚠️ 非导出模式：文件落在调用方目录里（不在 workspace 目录）⇒ 不伪造 URL（S4）
            asset.coverUrl = this.keepOriginalUrlOnNonExport(asset.coverUrl);
            savedImages.push(`audios/${fileName}`);
          }
        }
      }
    }
  }
}
