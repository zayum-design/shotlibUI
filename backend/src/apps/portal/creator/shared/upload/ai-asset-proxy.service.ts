import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { AppConfigService } from '@/shared/config/config.service';
import {
  CloudStorageService,
  CloudProvider,
} from '../../modules/workspace/cloud-storage.service';
import { ImageAssetService } from './image-asset.service';
import { fetchAssetBuffer } from './asset-fetch.util';
import { AiAssetNameAllocationEntity } from './ai-asset-name-allocation.entity';
import { AiAssetNamingHint } from './ai-asset-naming.type';

/**
 * AI 生成附件代理服务
 *
 * 将大模型返回的远程附件 URL（图片/视频/音频）下载并重新上传到
 * 本地存储或 OSS，返回不会过期的新 URL。
 *
 * 注意：此功能与"同步到云端"完全独立，是对 AI 生成附件的 URL 转存。
 */
@Injectable()
export class AiAssetProxyService {
  private readonly logger = new Logger(AiAssetProxyService.name);

  constructor(
    private readonly configService: AppConfigService,
    private readonly cloudStorageService: CloudStorageService,
    private readonly imageAssetService: ImageAssetService,
    @InjectRepository(AiAssetNameAllocationEntity)
    private readonly allocationRepo: Repository<AiAssetNameAllocationEntity>,
  ) {}

  /**
   * 判断 URL 是否需要代理：
   * - 以 http:// 或 https:// 开头
   * - 排除已经是本域名下的 URL
   */
  private shouldProxy(url: string): boolean {
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      return false;
    }
    // 获取本域名 baseUrl
    const baseUrl = (this.configService.get('upload.baseUrl') as string) || '';
    if (baseUrl && url.startsWith(baseUrl)) {
      return false;
    }
    return true;
  }

  /**
   * 从 URL 或 Content-Type 推断文件扩展名
   */
  private inferExtension(url: string, contentType?: string): string {
    if (contentType) {
      const ctMap: Record<string, string> = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'video/mp4': 'mp4',
        'video/webm': 'webm',
        'audio/mpeg': 'mp3',
        'audio/mp3': 'mp3',
        'audio/wav': 'wav',
        'audio/x-wav': 'wav',
      };
      const ext = ctMap[contentType];
      if (ext) return ext;
    }
    try {
      const urlObj = new URL(url);
      const pathname = urlObj.pathname;
      const ext = path.extname(pathname).toLowerCase().replace('.', '');
      if (ext && ext.length <= 10) return ext;
    } catch {
      // URL 解析失败，忽略
    }
    return 'bin';
  }

  /**
   * 将单个远程 URL 下载并重新上传到本地或 OSS
   * 失败时降级返回原 URL，不抛异常
   *
   * @param remoteUrl 远程 URL
   * @param moduleName 模块名称（image/video 等）
   * @param userId 登录用户 ID（用于目录隔离）
   * @param projectType 项目类型（drama/music/mv 等，用于目录隔离）
   * @param projectId 项目 ID（用于目录隔离）
   */
  async proxyUrl(
    remoteUrl: string,
    moduleName: string = 'ai-assets',
    userId?: number,
    projectType?: string,
    projectId?: string,
    namingHint?: AiAssetNamingHint,
  ): Promise<string> {
    // base64 data URI（部分模型直接返回 base64 而非 URL）：解码后转存到本地/OSS，
    // 避免巨型 base64 字符串入库 original_url（生产事故：道具图 base64 37MB 存 DB）
    if (remoteUrl.startsWith('data:')) {
      return this.proxyDataUri(
        remoteUrl,
        moduleName,
        userId,
        projectType,
        projectId,
        namingHint,
      );
    }

    if (!this.shouldProxy(remoteUrl)) {
      return remoteUrl;
    }

    try {
      const filename = `ai_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      this.logger.log(`[proxyUrl] 开始下载: ${remoteUrl}`);
      const response = await fetch(remoteUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });

      if (!response.ok) {
        throw new Error(`下载失败: HTTP ${response.status}`);
      }

      const contentType = response.headers.get('content-type') || undefined;
      const inferredExt = this.inferExtension(remoteUrl, contentType);
      const ext = moduleName === 'video' && inferredExt === 'bin' ? 'mp4' : inferredExt;
      const finalFilename = `${filename}.${ext}`;
      const buffer = Buffer.from(await response.arrayBuffer());
      return await this.uploadBufferToStorage(
        moduleName,
        finalFilename,
        buffer,
        userId,
        projectType,
        projectId,
        namingHint,
      );
    } catch (error: any) {
      this.logger.error(`[proxyUrl] 代理失败 ${remoteUrl}: ${error.message}`);
      return remoteUrl;
    }
  }

  /**
   * base64 data URI 转存：解码后上传到本地/OSS，返回可访问的文件 URL。
   * 失败时降级返回原 data URI（与 proxyUrl 的容错策略一致，不阻断生成流程）。
   */
  private async proxyDataUri(
    dataUri: string,
    moduleName: string,
    userId?: number,
    projectType?: string,
    projectId?: string,
    namingHint?: AiAssetNamingHint,
  ): Promise<string> {
    try {
      // 解析 data:[<mediatype>][;base64],<data>
      const match = dataUri.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/s);
      if (!match) {
        this.logger.warn('[proxyDataUri] 非法的 data URI 格式，跳过转存');
        return dataUri;
      }
      const [, mime, base64] = match;
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.length === 0) {
        this.logger.warn('[proxyDataUri] 解码后为空，跳过转存');
        return dataUri;
      }
      const inferredExt = this.inferExtension('', mime);
      const ext = moduleName === 'video' && inferredExt === 'bin' ? 'mp4' : inferredExt;
      const filename = `ai_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
      const url = await this.uploadBufferToStorage(
        moduleName,
        filename,
        buffer,
        userId,
        projectType,
        projectId,
        namingHint,
      );
      this.logger.log(
        `[proxyDataUri] base64 转存成功: ${mime}, ${buffer.length} bytes -> ${url}`,
      );
      return url;
    } catch (error: any) {
      this.logger.error(`[proxyDataUri] base64 转存失败: ${error.message}`);
      return dataUri;
    }
  }

  /**
   * 批量代理 URL
   */
  async proxyUrls(
    remoteUrls: string[],
    moduleName?: string,
    userId?: number,
    projectType?: string,
    projectId?: string,
    namingHint?: AiAssetNamingHint,
  ): Promise<string[]> {
    if (!remoteUrls || remoteUrls.length === 0) return [];
    return Promise.all(
      remoteUrls.map((url, index) =>
        this.proxyUrl(
          url,
          moduleName,
          userId,
          projectType,
          projectId,
          namingHint
            ? {
                ...namingHint,
                idempotencyKey: `${namingHint.idempotencyKey}:${index}`,
              }
            : undefined,
        ),
      ),
    );
  }

  /**
   * 代理单个图片 URL，并创建图片资产记录
   * 返回 { url, assetId }
   */
  async proxyUrlAsAsset(
    remoteUrl: string,
    options: {
      moduleName?: string;
      userId?: number;
      projectType?: string;
      projectId?: string;
      assetType: string;
      episodeNumber?: number;
      metadata?: Record<string, any>;
    },
  ): Promise<{ url: string; assetId: string }> {
    const {
      moduleName = 'ai-assets',
      userId,
      projectType,
      projectId,
      assetType,
      episodeNumber,
      metadata,
    } = options;
    const url = await this.proxyUrl(
      remoteUrl,
      moduleName,
      userId,
      projectType,
      projectId,
    );

    if (!projectId || userId === undefined) {
      this.logger.warn(
        '[proxyUrlAsAsset] 缺少 projectId 或 userId，无法创建图片资产记录',
      );
      return { url, assetId: '' };
    }

    const asset = await this.imageAssetService.createFromUrl(
      userId,
      projectId,
      url,
      {
        asset_type: assetType,
        episode_number: episodeNumber,
        source: 'ai',
        metadata,
      },
    );
    return { url, assetId: asset.id };
  }

  /**
   * 批量代理图片 URL，并创建图片资产记录
   */
  async proxyUrlsAsAsset(
    remoteUrls: string[],
    options: {
      moduleName?: string;
      userId?: number;
      projectType?: string;
      projectId?: string;
      assetType: string;
      episodeNumber?: number;
      metadata?: Record<string, any>;
    },
  ): Promise<Array<{ url: string; assetId: string }>> {
    if (!remoteUrls || remoteUrls.length === 0) return [];
    return Promise.all(
      remoteUrls.map((url) => this.proxyUrlAsAsset(url, options)),
    );
  }

  /**
   * 导入数据资产转存：把分享/导入数据中指向他人（或原项目）路径的附件
   * 下载后转存到当前用户的新项目路径下，并创建 image_asset 行。
   *
   * 与 proxyUrl 的区别（跨用户复制风险控制）：
   * 1. 强制转存：同域名 URL 也复制（proxyUrl 对本域名 URL 直接跳过，
   *    正是导入分享数据时附件地址残留原用户路径的根因）
   * 2. 源地址范围：本站地址 + 管理员显式配置的 ComfyUI 服务器地址
   *    （COMFYUI_BASE_URL，开源版唯一配置源，与 comfyui-shared.getComfyBaseUrl 同源）；
   *    其余任意外链仍拒绝，防止借导入转存 SSRF 任取内网资源。
   *    ComfyUI 常部署在内网/本机，其地址不走 fetchAssetBuffer 的 SSRF 拦截，
   *    而是按白名单主机放行后直接下载（与生成路径 proxyUrl 的下载行为一致）
   * 3. metadata 记录 imported_from 溯源；单次转存条数由 DTO 上限约束
   */
  async transferAssets(
    items: Array<{
      url: string;
      assetType: string;
      episodeNumber?: number;
      metadata?: Record<string, any>;
    }>,
    opts: { userId: number; projectId: string; projectType?: string },
  ): Promise<
    Array<{ sourceUrl: string; url?: string; assetId?: string; error?: string }>
  > {
    const { userId, projectId, projectType = 'drama' } = opts;
    const results: Array<{
      sourceUrl: string;
      url?: string;
      assetId?: string;
      error?: string;
    }> = [];
    const allowedPrefixes = this.getPlatformAssetUrlPrefixes();
    const ownBaseUrl =
      (this.configService.get('upload.baseUrl') as string) || '';

    // 允许的外国地址主机：管理员配置的 ComfyUI 服务器（见 isAllowedForeignAssetUrl）
    const comfyBaseUrl = this.getComfyBaseUrlOrEmpty();

    for (const item of items) {
      const isPlatform = this.isPlatformAssetUrl(item.url, allowedPrefixes);
      const isAllowedForeign =
        !!comfyBaseUrl && this.isAllowedForeignAssetUrl(item.url, comfyBaseUrl);
      if (!isPlatform && !isAllowedForeign) {
        results.push({
          sourceUrl: item.url,
          error: '非本平台资产地址，已跳过',
        });
        continue;
      }
      try {
        this.logger.log(`[transferAssets] 转存: ${item.url}`);
        let buffer: Buffer;
        let contentType: string | undefined;
        if (isPlatform) {
          // 本站地址：fetchAssetBuffer 走本地磁盘快路径，含 SSRF 防护
          buffer = await fetchAssetBuffer(item.url, ownBaseUrl);
        } else {
          // 已配置的 ComfyUI 地址：其主机由管理员显式配置且常位于内网/本机，
          // 不走 SSRF 拦截，直接下载（与生成路径 proxyUrl 行为一致）
          const response = await fetch(item.url, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
          });
          if (!response.ok) {
            throw new Error(`下载失败: HTTP ${response.status}`);
          }
          contentType = response.headers.get('content-type') || undefined;
          buffer = Buffer.from(await response.arrayBuffer());
        }
        const ext = this.inferExtension(item.url, contentType);
        const filename = `ai_${Date.now()}_${crypto
          .randomBytes(3)
          .toString('hex')}.${ext}`;
        const newUrl = await this.uploadBufferToStorage(
          'image',
          filename,
          buffer,
          userId,
          projectType,
          projectId,
        );

        const asset = await this.imageAssetService.createFromUrl(
          userId,
          projectId,
          newUrl,
          {
            asset_type: item.assetType,
            episode_number: item.episodeNumber,
            source: 'ai',
            metadata: {
              ...(item.metadata || {}),
              imported_from: item.url,
            },
          },
        );
        results.push({ sourceUrl: item.url, url: newUrl, assetId: asset.id });
      } catch (error: any) {
        this.logger.error(
          `[transferAssets] 转存失败 ${item.url}: ${error.message}`,
        );
        results.push({ sourceUrl: item.url, error: error.message });
      }
    }
    return results;
  }

  /**
   * 本平台资产 URL 的合法前缀（upload.baseUrl 与当前 OSS 公有域名）
   */
  private getPlatformAssetUrlPrefixes(): string[] {
    const prefixes = new Set<string>();
    const baseUrl = (this.configService.get('upload.baseUrl') as string) || '';
    if (baseUrl) prefixes.add(baseUrl.replace(/\/+$/, ''));
    const rawProvider =
      (this.configService.get('upload.ossProvider') as string) || 'aliyun';
    const provider: CloudProvider =
      rawProvider === 'amazon' ? 'amazon' : 'aliyun';
    try {
      // 用 getPublicUrl 反推当前 OSS 公有域名
      const probe = this.cloudStorageService.getPublicUrl(
        provider,
        'uploads/ai-assets',
        'probe.jpg',
      );
      prefixes.add(probe.replace(/\/uploads\/ai-assets\/probe\.jpg$/, ''));
    } catch {
      // 配置异常时仅依赖 baseUrl
    }
    return Array.from(prefixes);
  }

  /**
   * 校验是否为本平台 ai-assets 公有地址：
   * 必须以合法域名前缀开头，且路径以 /uploads/ai-assets/ 开始
   */
  private isPlatformAssetUrl(url: string, allowedPrefixes: string[]): boolean {
    if (!url || !/^https?:\/\//.test(url)) return false;
    return allowedPrefixes.some(
      (p) =>
        url.startsWith(`${p}/uploads/ai-assets/`) ||
        url === p ||
        url.startsWith(`${p}:`), // 本地开发 http://localhost:3000/uploads/... 形态
    );
  }

  /**
   * 读取管理员配置的 ComfyUI 服务器地址（开源版唯一配置源 COMFYUI_BASE_URL，
   * 与 comfyui-shared.getComfyBaseUrl 同源；未配置时返回空串表示不放行任何外国地址）。
   *
   * 用 process.env 直读而非 import comfyui 模块：商业版没有 comfyui 模块，
   * 本共享文件必须保持两端一致。
   */
  private getComfyBaseUrlOrEmpty(): string {
    return (process.env.COMFYUI_BASE_URL || '').trim().replace(/\/+$/, '');
  }

  /**
   * 外国地址放行规则：仅放行与配置的 ComfyUI 服务器同主机（origin）的 http(s) 地址。
   * ComfyUI 常部署在内网/本机，故不走 fetchAssetBuffer 的 SSRF 拦截，
   * 以「管理员显式配置的主机白名单」控制跨用户复制/SSRF 风险，其余任意外链仍拒绝。
   */
  private isAllowedForeignAssetUrl(url: string, comfyBaseUrl: string): boolean {
    if (!/^https?:\/\//i.test(url)) return false;
    try {
      return new URL(url).origin === new URL(comfyBaseUrl).origin;
    } catch {
      return false;
    }
  }

  /**
   * 将内存 buffer 上传到本地或 OSS（transferAssets 专用，
   * 与 proxyUrl 的 uploadToOSS/uploadToLocal 同构但接收 Buffer）
   */
  private async uploadBufferToStorage(
    moduleName: string,
    filename: string,
    buffer: Buffer,
    userId?: number,
    projectType?: string,
    projectId?: string,
    namingHint?: AiAssetNamingHint,
  ): Promise<string> {
    const mode = (this.configService.get('upload.mode') as string) || 'local';
    const prefix = this.buildPrefix(
      moduleName,
      userId,
      projectType,
      projectId,
      namingHint?.subdirectory,
    );
    const rawProvider =
      (this.configService.get('upload.ossProvider') as string) || 'aliyun';
    const provider: CloudProvider =
      rawProvider === 'amazon' ? 'amazon' : 'aliyun';

    let finalFilename = filename;
    if (namingHint) {
      this.assertSafeFileBaseName(namingHint.baseName);
      if (!namingHint.idempotencyKey) {
        throw new Error('确定性资产命名缺少 idempotencyKey');
      }
      const extension = path.extname(filename).slice(1) || 'bin';
      finalFilename = await this.allocateVersionedFilename(
        prefix,
        namingHint,
        extension,
        mode,
        provider,
      );
    }

    if (mode === 'oss') {
      const tempDir = path.join(process.cwd(), 'uploads', 'temp');
      fs.mkdirSync(tempDir, { recursive: true });
      // 最终 key 已确定，但共享临时目录仍用随机名，防止并发下载互相覆盖
      const tempPath = path.join(
        tempDir,
        `ai_proxy_${Date.now()}_${crypto.randomBytes(6).toString('hex')}_${path.basename(finalFilename)}`,
      );
      try {
        fs.writeFileSync(tempPath, buffer);
        const result = await this.cloudStorageService.uploadFiles(
          provider,
          prefix,
          tempDir,
          [{ localPath: tempPath, key: finalFilename }],
          { forbidOverwrite: !!namingHint },
        );
        if (result.failed.length > 0) {
          // 该 key 在登记前已检查不存在且由唯一记录保留；条件写冲突说明
          // 同一幂等任务此前已上传成功，可直接复用，不可换版本重复转存。
          if (namingHint && result.conflicted?.includes(finalFilename)) {
            this.logger.log(
              `[proxyUrl] 命中已上传的幂等对象: ${prefix}/${finalFilename}`,
            );
            return this.cloudStorageService.getPublicUrl(
              provider,
              prefix,
              finalFilename,
            );
          }
          throw new Error(`OSS 上传失败: ${finalFilename}`);
        }
        return this.cloudStorageService.getPublicUrl(
          provider,
          prefix,
          finalFilename,
        );
      } finally {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        } catch {}
      }
    }

    // 本地存储模式
    const targetDir = path.join(process.cwd(), prefix);
    fs.mkdirSync(targetDir, { recursive: true });
    const targetPath = path.join(targetDir, finalFilename);
    try {
      fs.writeFileSync(targetPath, buffer, {
        flag: namingHint ? 'wx' : 'w',
      });
    } catch (error: any) {
      if (!namingHint || error?.code !== 'EEXIST') throw error;
      this.logger.log(`[proxyUrl] 命中已写入的本地幂等对象: ${targetPath}`);
    }
    const baseUrl = (this.configService.get('upload.baseUrl') as string) || '';
    return `${baseUrl.replace(/\/+$/, '')}/${prefix}/${finalFilename}`;
  }

  /** 为确定性文件名分配持久版本；返回相对 prefix 的最终文件名 */
  private async allocateVersionedFilename(
    prefix: string,
    namingHint: AiAssetNamingHint,
    extension: string,
    mode: string,
    provider: CloudProvider,
  ): Promise<string> {
    const scope = prefix;
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(namingHint.idempotencyKey)
      .digest('hex');
    const existing = await this.allocationRepo.findOne({
      where: { scope, idempotency_key: idempotencyKey },
    });
    if (existing) {
      this.logger.log(
        `[assetNaming] 复用任务分配 key=${existing.storage_key} version=${existing.version}`,
      );
      return existing.storage_key.slice(prefix.length + 1);
    }

    const baseKey = `${prefix}/${namingHint.baseName}`;
    const latest = await this.allocationRepo.findOne({
      where: { base_key: baseKey, extension },
      order: { version: 'DESC' },
    });
    let version = (latest?.version || 0) + 1;

    // 唯一约束处理并发；对象检查兼容登记功能上线前已存在的文件。
    for (let attempts = 0; attempts < 10000; attempts++, version++) {
      const suffix = version > 1 ? `_v${version}` : '';
      const filename = `${namingHint.baseName}${suffix}.${extension}`;
      const storageKey = `${baseKey}${suffix}.${extension}`;
      const exists =
        mode === 'oss'
          ? await this.cloudStorageService.objectExists(
              provider,
              prefix,
              filename,
            )
          : fs.existsSync(path.join(process.cwd(), prefix, filename));
      if (exists) {
        this.logger.log(`[assetNaming] 跳过已存在对象 key=${storageKey}`);
        continue;
      }

      try {
        await this.allocationRepo.insert({
          scope,
          idempotency_key: idempotencyKey,
          base_key: baseKey,
          extension,
          version,
          storage_key: storageKey,
        });
        this.logger.log(
          `[assetNaming] 新分配 key=${storageKey} version=${version} idempotency=${namingHint.idempotencyKey}`,
        );
        return filename;
      } catch (error: any) {
        if (!this.isUniqueConstraintError(error)) throw error;
        const allocated = await this.allocationRepo.findOne({
          where: { scope, idempotency_key: idempotencyKey },
        });
        if (allocated) {
          return allocated.storage_key.slice(prefix.length + 1);
        }
        // storage_key 被其他任务抢先登记，尝试下一版本
      }
    }
    throw new Error(`确定性资产名称分配失败: ${baseKey}.${extension}`);
  }

  private isUniqueConstraintError(error: any): boolean {
    return (
      error?.code === '23505' ||
      error?.code === 'SQLITE_CONSTRAINT' ||
      error?.code === 'ER_DUP_ENTRY' ||
      error?.errno === 19 ||
      error?.errno === 1062
    );
  }

  /** 文件名允许模型 ID 中的单点号（如 wan2.7），但禁止路径分隔符和连续点 */
  private assertSafeFileBaseName(baseName: string): void {
    if (!/^[a-zA-Z0-9_.-]+$/.test(baseName) || baseName.includes('..')) {
      throw new Error('非法的资产基础文件名，仅允许字母、数字、下划线、连字符和单点号');
    }
  }

  /**
   * 校验路径段安全：禁止包含目录分隔符、.. 等可导致路径穿越的字符
   * 仅允许字母、数字、下划线、连字符
   * @param segment 待校验的路径段
   * @param field 字段名（用于错误信息）
   */
  private assertSafePathSegment(segment: string, field: string): void {
    if (!/^[a-zA-Z0-9_-]+$/.test(segment)) {
      throw new Error(
        `非法的存储路径段(${field})，仅允许字母、数字、下划线、连字符`,
      );
    }
  }

  /**
   * 构建 AI 资产存储前缀
   * 固定格式: uploads/ai-assets/{userId}/{projectType}/{projectId}/{moduleName}
   * 参数缺失时使用 'unknown' 占位，不再回退到旧格式
   *
   * 安全：projectType / projectId 可能来自用户请求参数，拼接进文件路径前
   * 必须做白名单校验，防止 ../ 导致路径穿越（同时覆盖 local 与 OSS 路径）。
   */
  private buildPrefix(
    moduleName: string,
    userId?: number,
    projectType?: string,
    projectId?: string,
    subdirectory?: string,
  ): string {
    const uid = userId ?? 'unknown';
    const pType = projectType || 'unknown';
    const pId = projectId || 'unknown';
    this.assertSafePathSegment(moduleName, 'moduleName');
    this.assertSafePathSegment(pType, 'projectType');
    this.assertSafePathSegment(pId, 'projectId');
    if (subdirectory) {
      this.assertSafePathSegment(subdirectory, 'subdirectory');
    }
    return `uploads/ai-assets/${uid}/${pType}/${pId}/${moduleName}${subdirectory ? `/${subdirectory}` : ''}`;
  }

}
