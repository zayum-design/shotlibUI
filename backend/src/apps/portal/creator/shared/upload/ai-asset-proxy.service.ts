import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { AppConfigService } from '@/shared/config/config.service';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import {
  CloudStorageService,
  CloudProvider,
} from '../../modules/workspace/application/services/cloud-storage.service';
import { ImageAssetService } from './image-asset.service';
import { fetchAssetBuffer } from './asset-fetch.util';
import { safeFetch } from '@core/common/utils/safe-fetch.util';
import { maskSecretsInText } from '@/shared/core/utils/secret-mask.util';
import { AiAssetNameAllocationEntity } from './ai-asset-name-allocation.entity';
import { AiAssetNamingHint } from './ai-asset-naming.type';

/** 外链附件下载的超时（防止挂死连接拖住整条导入链路） */
const FOREIGN_ASSET_TIMEOUT_MS = 60_000;
/** 外链附件下载的体积上限（防止超大响应打爆内存） */
const FOREIGN_ASSET_MAX_BYTES = 100 * 1024 * 1024;
/** 厂商对象存储需要额外带 UA（部分 CDN/网关对无 UA 请求返回 403） */
const FOREIGN_ASSET_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
};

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

      // 日志里的地址凭据脱敏（2026-12-01）：托管 ComfyUI 的产物地址带 api_key，
      // 控制台日志经 nohup 落进 .stable/backend.log 等文件；请求本身仍用原地址
      this.logger.log(`[proxyUrl] 开始下载: ${maskSecretsInText(remoteUrl)}`);
      // 下载重试 + 超时(2026-11-20):
      // 托管 ComfyUI(算家云)/豆包 TOS 的产物地址是「短命地址」——实例回收或签名过期后
      // 立刻失效。2026-11-19 22:36~22:40 实测:同一台 ComfyUI 连续出图 20 张,
      // 转存成功 5 张、失败 7 张(失败时静默降级保留原始 ComfyUI URL),当晚实例回收后
      // 这 7 张全部变成死链 → 后续 IR/视频链路拉不到图。
      // 这里补三件事:① 单次下载超时(原来无超时,挂死的连接会卡住整条生成链路);
      // ② 失败重试(托管网关 /view 大文件下载抖动常见);
      // ③ 失败日志明确标出「该地址是短命地址,已保留原 URL,后续可能失效」。
      const response = await this.fetchWithRetry(remoteUrl);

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
      // 降级策略不变(返回原 URL,不阻断生成流程),但日志必须写清后果:
      // 原 URL 是托管网关/图床的短命地址,后续随时可能失效(2026-11-19 实录:
      // 保留原 URL 的 7 张图当晚实例回收后全部变死链,IR 与视频链路都拉不到)。
      this.logger.error(
        `[proxyUrl] 转存失败(已保留原始地址,该地址是短命地址,后续可能失效): ${maskSecretsInText(remoteUrl)} - ${error?.message}`,
      );
      return remoteUrl;
    }
  }

  /**
   * 下载远程产物(带超时 + 重试)
   *
   * 2026-11-20:托管 ComfyUI / 豆包 TOS 等短命地址的下载抖动常见(大文件 /view 慢、
   * 网关瞬断),一次失败就降级保留原 URL 会直接产出死链。这里给 3 次尝试。
   */
  private async fetchWithRetry(
    remoteUrl: string,
    attempts: number = 3,
    timeoutMs: number = 60_000,
  ): Promise<Response> {
    let lastError: any;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const resp = await fetch(remoteUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        // 5xx 是网关瞬断(短命地址常见),重试有意义;4xx(404/403)重试无意义,直接返回
        if (resp.status >= 500 && attempt < attempts) {
          this.logger.warn(
            `[proxyUrl] 下载返回 HTTP ${resp.status}(第${attempt}/${attempts}次),重试: ${maskSecretsInText(remoteUrl)}`,
          );
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        return resp;
      } catch (e: any) {
        lastError = e;
        if (attempt < attempts) {
          this.logger.warn(
            `[proxyUrl] 下载失败(第${attempt}/${attempts}次,${timeoutMs}ms 超时或网络错误),重试: ${maskSecretsInText(remoteUrl)} - ${e?.message}`,
          );
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }
    throw lastError;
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
   * 下载远程 URL（或解码 base64 data URI）为内存 buffer，供覆盖写入复用。
   * 与 proxyUrl 的下载逻辑同构；失败时抛错，由调用方回退新地址。
   */
  private async fetchRemoteBuffer(remoteUrl: string): Promise<Buffer> {
    if (remoteUrl.startsWith('data:')) {
      const match = remoteUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/s);
      if (!match) throw new Error('非法的 data URI 格式');
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0) throw new Error('data URI 解码后为空');
      return buffer;
    }

    const response = await fetch(remoteUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    if (!response.ok) {
      throw new Error(`下载失败: HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  /**
   * 重新生成覆盖：把远程 URL 下载后覆盖写到旧资产（overwriteAssetId）的同一存储
   * key，复用旧 assetId，返回原 URL（不产生新地址）。任一环节失败则回退新地址。
   *
   * options 与 proxyUrlAsAsset 相同 + 必填 overwriteAssetId。
   */
  async proxyUrlOverwriteAsAsset(
    remoteUrl: string,
    options: {
      moduleName?: string;
      userId?: number;
      projectType?: string;
      projectId?: string;
      assetType: string;
      episodeNumber?: number;
      metadata?: Record<string, any>;
      overwriteAssetId: string;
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
      overwriteAssetId,
    } = options;

    // 回退参数（覆盖链路失败时走既有新地址逻辑）
    const fallbackOpts = {
      moduleName,
      userId,
      projectType,
      projectId,
      assetType,
      episodeNumber,
      metadata,
    };

    try {
      if (!projectId || userId === undefined || !overwriteAssetId) {
        return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
      }

      const old = await this.imageAssetService.findByAssetKey(
        userId,
        projectId,
        overwriteAssetId,
      );
      // ⚠️ 覆盖目标的**类别校验**（2026-11-21 复审 M15）：
      //   overwriteAssetId 现在是对客户端开放的字段，而查旧资产用的是
      //   `category: In(['image_asset','video_asset','voice_asset'])`（asset_key 相同即可命中），
      //   `data.original_url` 又是所有媒体资产**共用的存储地址字段** ⇒
      //   拿一条**视频**资产的 assetId 发起**图片**生成 ⇒ 图片字节覆盖视频在
      //   OSS/本地的同名对象 ⇒ **视频彻底损坏且不可回滚**（原对象已被同名覆盖）。
      //   ⇒ 类别不符时回退新地址（不写旧对象）。
      const expectedCategory = this.imageAssetService.categoryForAssetType(assetType);
      const actualCategory = (old as any)?.category;
      if (old && actualCategory && expectedCategory && actualCategory !== expectedCategory) {
        this.logger.warn(
          `[proxyUrlOverwriteAsAsset] 覆盖目标类别不匹配（目标=${actualCategory} 请求=${expectedCategory}），回退新地址: assetKey=${overwriteAssetId}`,
        );
        return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
      }
      const oldUrl = old?.data?.original_url as string | undefined;
      if (!oldUrl) {
        this.logger.warn(
          `[proxyUrlOverwriteAsAsset] 未找到旧资产 original_url，回退新地址: assetKey=${overwriteAssetId}`,
        );
        return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
      }

      // basename 提取兼容相对/绝对 URL（本地模式 original_url 为相对路径，勿用 new URL）
      const oldFilename = decodeURIComponent(oldUrl)
        .split('/')
        .filter(Boolean)
        .pop();
      if (!oldFilename) {
        this.logger.warn(
          `[proxyUrlOverwriteAsAsset] 无法从旧 URL 提取文件名，回退新地址: oldUrl=${oldUrl}`,
        );
        return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
      }
      this.assertSafeFileBaseName(oldFilename);

      // 校验旧 URL 落在当前存储根，防止覆盖到本存储根之外的对象（导入/上传型资产）
      const prefix = this.buildPrefix(moduleName, userId, projectType, projectId);
      if (!oldUrl.includes(prefix)) {
        this.logger.warn(
          `[proxyUrlOverwriteAsAsset] 旧 URL 不在当前存储根，回退新地址: oldUrl=${oldUrl}, prefix=${prefix}`,
        );
        return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
      }

      const buffer = await this.fetchRemoteBuffer(remoteUrl);
      // 不传 namingHint → 同名覆盖写（OSS forbidOverwrite:false / 本地 flag:'w'）
      const freshUrl = await this.uploadBufferToStorage(
        moduleName,
        oldFilename,
        buffer,
        userId,
        projectType,
        projectId,
      );

      if (freshUrl && freshUrl !== oldUrl) {
        // ⚠️ 回写 original_url 的失败**不得被完全吞掉**（2026-11-21 复审 M17）：
        //   updateOriginalUrl 有两种失败：① 抛异常 ② **返回 false**（资产行不存在）。
        //   旧代码只 catch 异常且只 warn ⇒ 存储侧对象已被覆盖写，库里 `original_url`
        //   仍是旧地址 ⇒ 用户看到的是旧图（**重新生成静默不生效**）。
        //   ⇒ 返回 false ⇒ 回退新地址（不谎报覆盖成功）；抛异常 ⇒ 向上抛，
        //     由外层 catch 回退新地址。
        const updated = await this.imageAssetService.updateOriginalUrl(
          userId,
          projectId,
          overwriteAssetId,
          freshUrl,
        );
        if (!updated) {
          this.logger.warn(
            `[proxyUrlOverwriteAsAsset] 回写 original_url 失败（资产行不存在），回退新地址: assetKey=${overwriteAssetId}`,
          );
          return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
        }
      }

      this.logger.log(
        `[overwrite] 覆盖写成功 assetKey=${overwriteAssetId} oldFilename=${oldFilename} freshUrl=${freshUrl}`,
      );
      return { url: freshUrl, assetId: overwriteAssetId };
    } catch (error: any) {
      this.logger.error(
        `[proxyUrlOverwriteAsAsset] 覆盖失败，回退新地址: ${error.message}`,
      );
      return this.proxyUrlAsAsset(remoteUrl, fallbackOpts);
    }
  }

  /**
   * 导入数据资产转存：把分享/导入数据中指向他人（或原项目）路径的附件
   * 下载后转存到当前用户的新项目路径下，并创建 image_asset 行。
   *
   * 与 proxyUrl 的区别（跨用户复制风险控制）：
   * 1. 强制转存：同域名 URL 也复制（proxyUrl 对本域名 URL 直接跳过，
   *    正是导入分享数据时附件地址残留原用户路径的根因）
   * 2. 源地址范围：本站地址 + 管理员显式配置的 ComfyUI 服务器地址
   *    （COMFYUI_BASE_URL，开源版唯一配置源，与 comfyui-shared.getComfyBaseUrl 同源）
   *    + 厂商自托管对象存储（火山 TOS 等）；其余任意外链仍拒绝，
   *    防止借导入转存 SSRF 任取内网资源。
   *    ComfyUI 常部署在内网/本机，其地址不走 fetchAssetBuffer 的 SSRF 拦截，
   *    而是按白名单主机放行后直接下载（与生成路径 proxyUrl 的下载行为一致）；
   *    厂商对象存储则走 safeFetch（私网拦截 + 禁重定向 + 超时 + 体积上限，
   *    2026-11-23 安全修复：此前裸 fetch 可被 302 拐到内网元数据）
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
    const allowedOrigins = this.getPlatformAssetOrigins();
    const ownBaseUrl =
      (this.configService.get('upload.baseUrl') as string) || '';

    // 允许的外国地址主机：管理员配置的 ComfyUI 服务器（见 isAllowedForeignAssetUrl）
    const comfyBaseUrl = this.getComfyBaseUrlOrEmpty();

    // 同一 URL 可能被多个持有者引用（项目级角色表 + 各分集副本），
    // 逐条转存会把同一张图下载/上传多次，并在目标项目建出多条重复 image_asset 行。
    //
    // ⚠️ 去重键必须是 **assetType + URL**（2026-11-21 复审 M18）：
    //   前端按 `(assetType, url)` 去重，且**同一 URL 会以不同 assetType 提交**
    //   （character_image / prop_image / scene_image）。只用 URL 做键 ⇒ 这些条目
    //   共用一条 image_asset 行 ⇒ 行上的 `asset_type`/`metadata`（propId/sceneId 等）
    //   只反映**首个持有者** ⇒ 道具图/场景图归属信息丢失；
    //   且首个转存失败会让其它 assetType 的条目一起被判失败。
    const uniqueItems = new Map<string, (typeof items)[number]>();
    const itemKey = (item: (typeof items)[number]): string =>
      `${item.assetType || 'image'}::${item.url || ''}`;
    for (const item of items) {
      if (!item?.url) continue;
      const key = itemKey(item);
      if (!uniqueItems.has(key)) uniqueItems.set(key, item);
    }
    if (uniqueItems.size < items.length) {
      this.logger.log(
        `[transferAssets] 入参 ${items.length} 条去重为 ${uniqueItems.size} 个唯一 (assetType,url)`,
      );
    }

    const resultByKey = new Map<
      string,
      { sourceUrl: string; url?: string; assetId?: string; error?: string }
    >();

    for (const [key, item] of uniqueItems) {
      const url = item.url;
      const isPlatform = this.isPlatformAssetUrl(url, allowedOrigins);
      const isAllowedForeign =
        !!comfyBaseUrl && this.isAllowedForeignAssetUrl(url, comfyBaseUrl);
      const isVendorObjectStore = this.isVendorObjectStoreUrl(url);
      if (!isPlatform && !isAllowedForeign && !isVendorObjectStore) {
        this.logger.warn(
          `[transferAssets] 跳过非本平台资产地址: ${url}（允许的来源: ${Array.from(allowedOrigins.keys()).join(', ') || '无'}）`,
        );
        resultByKey.set(key, {
          sourceUrl: url,
          error: '非本平台资产地址，已跳过',
        });
        continue;
      }
      try {
        this.logger.log(`[transferAssets] 转存: ${url}`);
        let buffer: Buffer;
        let contentType: string | undefined;
        if (isPlatform) {
          // 本站地址：fetchAssetBuffer 走本地磁盘快路径，含 SSRF 防护
          buffer = await fetchAssetBuffer(url, ownBaseUrl);
        } else if (isAllowedForeign) {
          // ComfyUI 服务器（管理员显式配置，常在内网/本机）⇒ 刻意不走 SSRF 私网拦截
          // （否则本机/内网部署全部抓不到），但仍限制超时与体积
          const fetched = await this.fetchTrustedForeignAsset(url);
          buffer = fetched.buffer;
          contentType = fetched.contentType;
        } else {
          // 厂商自托管对象存储（火山 TOS 等）⇒ **必须走 safeFetch**
          //   （2026-11-23 安全修复：此前是裸 fetch ⇒ ① 默认跟随重定向，
          //    自建 bucket 可 302 跳到 169.254.169.254（内网元数据）被后端抓走外带；
          //    ② 无超时/体积上限 ⇒ 可挂死或 OOM；③ 无 DNS 解析后的私网拦截）
          //   厂商分支只额外补 UA header，其余安全参数一律来自安全封装
          const fetched = await this.fetchVendorObjectStore(url);
          buffer = fetched.buffer;
          contentType = fetched.contentType;
        }
        const ext = this.inferExtension(url, contentType);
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
              imported_from: url,
            },
          },
        );
        resultByKey.set(key, {
          sourceUrl: url,
          url: newUrl,
          assetId: asset.id,
        });
      } catch (error: any) {
        this.logger.error(
          `[transferAssets] 转存失败 ${url}: ${error.message}`,
        );
        resultByKey.set(key, { sourceUrl: url, error: error.message });
      }
    }

    // 按入参顺序还原结果（对外契约：与入参顺序一致）
    return items.map((item) =>
      resultByKey.get(itemKey(item)) ?? {
        sourceUrl: item?.url || '',
        error: '未处理',
      },
    );
  }

  /**
   * 本平台资产 URL 的合法来源（origin + 可选路径前缀）
   *
   * 判定口径（2026-11-07 修复；2026-11-21 复审补路径前缀）：从「URL 前缀 + 固定路径 /uploads/ai-assets/」
   * 改为 **origin 精确匹配 + 路径根校验**。原口径有两个致命缺口，
   * 都会让「数据导入把资产转存到新项目 id」整批失效：
   *
   * 1. 路径只允许 /uploads/ai-assets/ → 本站自己的其它资产路径被误判为
   *    「非本平台资产地址」而跳过转存：
   *    - /uploads/{uid}/drama/{avatar,portrait,fullbody}/*（用户本地上传的角色图）
   *    - /uploads/{uid}/image-assets/video-frame/*（视频帧图）
   *    → 导入后这些附件仍指向**旧项目**的路径（跨项目串图）。
   * 2. 域名只含「当前配置 bucket」的官方域名 → 跨实例/跨 bucket 导入
   *    （旧服务器导出的数据导入到新服务器）时，源地址在另一个 bucket 的
   *    公共读域名上 → 整批被判「非本平台资产地址」跳过（实测 stable 环境
   *    182/182 条视频全部被跳过）。
   *
   * 现口径：
   * - origin 白名单：本站 upload.baseUrl、OSS 自定义域名、当前 bucket 官方域名、
   *   OSS endpoint 域名、广场 bucket 官方域名、管理员显式声明的额外来源
   *   （OSS_TRANSFER_SOURCE_ORIGINS）。
   * - 官方云厂商 bucket 域名（*.oss-*.aliyuncs.com / *.amazonaws.com）：
   *   DNS 由云厂商控制，不会解析到内网地址 → 无 SSRF 风险；请求不带签名
   *   → 只能读公共读对象（私有对象 403）；路径仍限 /uploads/。
   * - 路径根校验：必须以 /uploads/ 开头（静态资源根），避免把 API 端点当资源抓取。
   *
   * ⚠️ **路径前缀**（2026-11-21 复审 M20）：自定义域名/baseUrl 可能带路径前缀
   * （`OSS_CUSTOM_DOMAIN=https://cdn.example.com/oss`）——旧口径归一化时**丢掉 path**，
   * 实际 URL 是 `https://cdn.example.com/oss/uploads/...`，pathname = `/oss/uploads/...`
   * ⇒ 不以 `/uploads/` 开头 ⇒ **整批附件/视频被跳过**。
   * 而 `shared/storage/cloud-url.ts::isCustomDomainUrl` 明确支持「自定义域名带路径前缀」，
   * `buildOssPublicUrl` 也原样保留该前缀 ⇒ 两处口径不一致。
   * ⇒ 白名单改为「origin + 可选 path 前缀」二元组（同 origin 取**最长**前缀）。
   */
  private getPlatformAssetOrigins(): Map<string, string> {
    /** origin（小写） → path 前缀（无尾斜杠；无前缀时为空串） */
    const origins = new Map<string, string>();
    const addOrigin = (raw?: string | null) => {
      const value = (raw || '').trim();
      if (!value) return;
      try {
        const u = new URL(value.includes('://') ? value : `https://${value}`);
        const origin = u.origin.toLowerCase();
        const prefix = u.pathname.replace(/\/+$/, '');
        // 同 origin 取最长前缀（多个配置指向同一域名时，约束最严的那个生效）
        const prev = origins.get(origin);
        if (prev === undefined || prefix.length > prev.length) {
          origins.set(origin, prefix);
        }
      } catch {
        // 非法地址忽略（不影响其它来源）
      }
    };

    // 本站上传资源对外前缀（自建部署/反代域名；为空时本地模式走相对路径 /uploads/...）
    addOrigin(this.configService.get('upload.baseUrl') as string);

    const rawProvider =
      (this.configService.get('upload.ossProvider') as string) || 'aliyun';
    const provider: CloudProvider =
      rawProvider === 'amazon' ? 'amazon' : 'aliyun';

    if (provider === 'aliyun') {
      const ossConfig = this.configService.getOSSConfig();
      // 官方 bucket 域名 + 自定义域名 + SDK endpoint（同一份公共读资源的三个入口）
      if (ossConfig.bucket && ossConfig.region) {
        addOrigin(`https://${ossConfig.bucket}.${ossConfig.region}.aliyuncs.com`);
      }
      addOrigin(ossConfig.customDomain);
      addOrigin(ossConfig.endpoint);
      // 广场(square)独立 bucket 的官方域名/自定义域名同样是平台资产
      const square = this.configService.get('storage.ossSquare') as any;
      if (square?.bucket && square?.region && square.bucket !== ossConfig.bucket) {
        addOrigin(`https://${square.bucket}.${square.region}.aliyuncs.com`);
        addOrigin(square.customDomain);
      }
    } else if (provider === 'amazon') {
      const s3 = this.configService.getS3Config();
      if (s3?.bucket && s3?.region) {
        addOrigin(`https://${s3.bucket}.s3.${s3.region}.amazonaws.com`);
        addOrigin(`https://${s3.bucket}.s3-${s3.region}.amazonaws.com`);
      }
      addOrigin(s3?.endpoint);
    }

    // 管理员显式声明的额外来源（跨实例/跨 bucket 导入旧数据）
    const extra = this.configService.getOSSConfig()?.transferSourceOrigins;
    (extra || []).forEach(addOrigin);

    return origins;
  }

  /**
   * 官方云厂商 bucket 域名（DNS 由云厂商托管 → 不会解析到内网地址，无 SSRF 风险）
   */
  private isOfficialBucketHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return (
      /^[a-z0-9][a-z0-9-]*\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(host) ||
      /^[a-z0-9][a-z0-9-]*\.s3[.-][a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(host)
    );
  }

  /**
   * 校验是否为本平台静态资产地址：
   * 1. 相对路径 /uploads/... → 本站本地磁盘资源（upload.mode=local）
   * 2. 绝对地址：origin 必须在白名单内（或为官方 bucket 域名），
   *    且路径必须以「白名单 origin 的 path 前缀 + /uploads/」开头（静态资源根）
   *
   * @param allowedOrigins origin → path 前缀（同 origin 取最长前缀）
   */
  private isPlatformAssetUrl(
    url: string,
    allowedOrigins: Map<string, string>,
  ): boolean {
    if (!url) return false;
    // 本地模式：相对路径直接读本站 uploads 目录
    if (url.startsWith('/uploads/')) return true;
    if (!/^https?:\/\//i.test(url)) return false;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    const pathname = decodeURIComponent(parsed.pathname);
    const origin = parsed.origin.toLowerCase();
    const allowedPrefix = allowedOrigins.get(origin);
    if (allowedPrefix !== undefined) {
      // 白名单命中的 origin：以「前缀 + /uploads/」为路径根
      // （URL 构造器已把 /uploads/../api/secret 归一化成 /api/secret ⇒ 路径穿越天然被拒）
      const root = `${allowedPrefix}/uploads/`;
      return pathname.startsWith(root);
    }
    // 官方 bucket 域名（不在白名单里时）：路径仍限 /uploads/
    if (this.isOfficialBucketHost(parsed.hostname)) {
      return pathname.startsWith('/uploads/');
    }
    return false;
  }

  /**
   * 读取当前生效的 ComfyUI 服务器地址（开源版唯一配置源 COMFYUI_BASE_URL，
   * 与 comfyui-shared.getComfyBaseUrl 同源；未配置时返回空串表示不放行任何外国地址）。
   *
   * SaaS 模式感知：有会员上下文时返回该会员自备的地址（转存的「外国地址放行」
   * 白名单自动跟随会员自己的 ComfyUI 主机），无上下文回退 process.env。
   *
   * 用 getMemberEnvValue 直读而非 import comfyui 模块：商业版没有 comfyui 模块，
   * 本共享文件必须保持两端一致。
   */
  private getComfyBaseUrlOrEmpty(): string {
    return getMemberEnvValue('COMFYUI_BASE_URL').trim().replace(/\/+$/, '');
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
   * 厂商自托管对象存储地址（火山引擎 TOS 等）：域名后缀固定为云厂商域名
   * （签名覆盖完整 key，只能读公开可读对象）。
   *
   * 这些地址是 AI 厂商返回的「短命签名地址」（如即梦/豆包 seedream 的 TOS 产物，
   * 24 小时即失效）——生成路径已通过 proxyUrl 转存为本站 OSS 地址，但早期生成留下的
   * 原始地址（或导入的旧项目数据）仍需在**导入转存**时被复制成本站地址，否则 24 小时后
   * 变成死链、多视图/形象照/道具图整批丢失（2026-11-20 stable 实测 3 个角色多视图丢失）。
   *
   * ⚠️ 白名单只解决「谁能进」，不解决「进去之后能干什么」：
   *   攻击者可自建 bucket 并 302 跳转到内网元数据地址（2026-11-23 安全修复），
   *   ⇒ 命中白名单的地址必须仍走 safeFetch（禁重定向 + 私网拦截 + 超时 + 体积上限）。
   *
   * 目前仅放行火山引擎 TOS 对象存储域名（形如 ark-acg-cn-beijing.tos-cn-beijing.volces.com）。
   */
  private isVendorObjectStoreUrl(url: string): boolean {
    if (!/^https?:\/\//i.test(url)) return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      // 仅匹配「bucket.tos-<region>.volces.com」——前缀必须是合法 bucket 名，
      // 且域名结尾固定 .volces.com，后缀伪装(如 x.tos-cn-beijing.volces.com.evil.com)不匹配
      return /^[a-z0-9][a-z0-9-]*\.tos-[a-z0-9-]+\.volces\.com$/.test(host);
    } catch {
      return false;
    }
  }

  /**
   * 下载厂商自托管对象存储（火山引擎 TOS 等）的附件
   *
   * ⚠️ 必须走 safeFetch（2026-11-23 安全修复）：
   *   此前这里用裸 fetch ⇒ ① 默认 `redirect:'follow'`，自建 bucket 可用 302
   *   跳到 `http://169.254.169.254/...`（内网元数据）绕过 IP 校验被后端抓走外带；
   *   ② 无超时/体积上限 ⇒ 挂死连接或超大响应可打爆内存；
   *   ③ 无 DNS 解析后的私网/环回/链路本地拦截。
   *   ⇒ 现在这四项安全参数全部来自安全封装（safeFetch），厂商分支只补 UA header。
   */
  private async fetchVendorObjectStore(
    url: string,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const response = await safeFetch(
      url,
      { headers: { ...FOREIGN_ASSET_HEADERS } },
      {
        timeoutMs: FOREIGN_ASSET_TIMEOUT_MS,
        maxSizeBytes: FOREIGN_ASSET_MAX_BYTES,
      },
    );
    if (!response.ok) {
      throw new Error(`下载失败: HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') || undefined;
    const buffer = Buffer.from(await response.arrayBuffer());
    // safeFetch 只校验 content-length 头；未声明长度时按实际字节数兜底拦截
    if (buffer.length > FOREIGN_ASSET_MAX_BYTES) {
      throw new Error(`资源超出大小限制: ${buffer.length} bytes`);
    }
    return { buffer, contentType };
  }

  /**
   * 下载管理员显式配置的 ComfyUI 服务器附件（常部署在内网/本机）
   *
   * 该主机来自管理员显式配置（COMFYUI_BASE_URL）⇒ 刻意不走 SSRF 私网拦截
   * （否则本机/内网部署完全抓不到），跨用户复制风险由「主机白名单」控制；
   * 但超时与体积上限仍要兜底（挂死/超大响应会拖垮导入链路）。
   */
  private async fetchTrustedForeignAsset(
    url: string,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const response = await fetch(url, {
      headers: { ...FOREIGN_ASSET_HEADERS },
      signal: AbortSignal.timeout(FOREIGN_ASSET_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`下载失败: HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') || undefined;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > FOREIGN_ASSET_MAX_BYTES) {
      throw new Error(`资源超出大小限制: ${buffer.length} bytes`);
    }
    return { buffer, contentType };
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
    // SaaS 模式感知:会员自备 UPLOAD_MODE(严格自备,未填 → 本地磁盘);无上下文回退 env
    const mode = getMemberEnvValue('UPLOAD_MODE') || 'local';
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
  /**
   * 本项目附件在存储中的对象前缀（**不含 moduleName 子目录**）
   *
   * 形如 `uploads/ai-assets/{uid}/{projectType}/{projectId}/`。
   * 用途：清理本项目已废弃的旧资产文件时列举/删除该前缀下的对象，
   * 与 buildPrefix 保持同一套路径规则（避免两处各写一份模板）。
   */
  getAssetPrefix(
    userId?: number,
    projectType?: string,
    projectId?: string,
  ): string {
    const uid = userId ?? 'unknown';
    const pType = projectType || 'unknown';
    const pId = projectId || 'unknown';
    this.assertSafePathSegment(String(uid), 'userId');
    this.assertSafePathSegment(pType, 'projectType');
    this.assertSafePathSegment(pId, 'projectId');
    return `uploads/ai-assets/${uid}/${pType}/${pId}/`;
  }

  private buildPrefix(
    moduleName: string,
    userId?: number,
    projectType?: string,
    projectId?: string,
    subdirectory?: string,
  ): string {
    this.assertSafePathSegment(moduleName, 'moduleName');
    if (subdirectory) {
      this.assertSafePathSegment(subdirectory, 'subdirectory');
    }
    return `${this.getAssetPrefix(userId, projectType, projectId)}${moduleName}${subdirectory ? `/${subdirectory}` : ''}`;
  }

}
