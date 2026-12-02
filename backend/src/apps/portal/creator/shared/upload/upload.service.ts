import { Injectable, BadRequestException } from '@nestjs/common';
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

@Injectable()
export class UploadService {
  constructor(
    private readonly configService: AppConfigService,
    private readonly cloudStorageService: CloudStorageService,
    private readonly imageAssetService: ImageAssetService,
  ) {}

  /**
   * 修复 multer/busboy 将 UTF-8 文件名按 latin1 解码导致的乱码（中文名上传常见）。
   * 仅当文件名落在 latin1 高位区间（典型乱码特征）时才转换，避免误伤正常名称。
   */
  private decodeOriginalname(name: string): string {
    if (!name || !/[\u0080-\u00ff]/.test(name)) return name;
    try {
      return Buffer.from(name, 'latin1').toString('utf8');
    } catch {
      return name;
    }
  }

  /**
   * 路径段安全校验（安全修复：防 module/category 携带 ../ 实现任意目录写入）
   */
  private assertSafePathSegment(label: string, value: string): void {
    if (
      !value ||
      value.includes('..') ||
      value.includes('/') ||
      value.includes('\\') ||
      value.includes('\0')
    ) {
      throw new BadRequestException(`非法的上传路径参数 ${label}`);
    }
  }

  /**
   * 扩展名白名单（安全修复：mimetype 由客户端可伪造，扩展名决定落盘文件的同源访问行为，
   * 禁止 html/svg/js 等可在浏览器执行的扩展，防存储型 XSS）
   */
  private static readonly ALLOWED_EXTENSIONS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.webp',
    '.mp3',
    '.wav',
    '.ogg',
    '.aac',
    '.m4a',
    '.mp4',
    '.webm',
    '.mov',
  ]);

  async upload(
    file: Express.Multer.File,
    moduleName: string,
    category: string,
    uid: number,
    options?: {
      projectId?: string;
      assetType?: string;
      episodeNumber?: number;
    },
  ): Promise<{ url: string; filename: string; assetId?: string }> {
    // 中文文件名乱码修复：extname 与入库 metadata 统一使用解码后的名称
    file.originalname = this.decodeOriginalname(file.originalname);
    // 安全修复：路径段与扩展名双重白名单校验（路径遍历 + 存储型 XSS 防护）
    this.assertSafePathSegment('module', moduleName);
    this.assertSafePathSegment('category', category);
    const ext = path
      .extname(file.originalname)
      .toLowerCase();
    if (!UploadService.ALLOWED_EXTENSIONS.has(ext)) {
      throw new BadRequestException(`不支持的文件扩展名: ${ext || '(无)'}`);
    }
    // SaaS 模式感知:会员自备 UPLOAD_MODE(严格自备,未填 → 本地磁盘,存储是基础功能不能没有);
    // 无上下文回退 env 快照口径(现状)
    const mode = getMemberEnvValue('UPLOAD_MODE') || 'local';
    const filename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    const prefix = `uploads/${uid}/${moduleName}/${category}`;

    let result: { url: string; filename: string };
    if (mode === 'oss') {
      result = await this.uploadToOSS(file, prefix, filename);
    } else {
      result = this.uploadToLocal(file, prefix, filename);
    }

    // 如果指定了 assetType 和 projectId，则创建图片资产记录
    let assetId: string | undefined;
    if (options?.assetType && options?.projectId) {
      try {
        const asset = await this.imageAssetService.createFromUrl(
          uid,
          options.projectId,
          result.url,
          {
            asset_type: options.assetType,
            episode_number: options.episodeNumber,
            source: 'upload',
            metadata: { category, originalname: file.originalname },
          },
        );
        assetId = asset.id;
      } catch (e) {
        console.warn('[UploadService] 创建图片资产记录失败:', e);
      }
    }

    return { ...result, assetId };
  }

  /**
   * 裁剪覆盖/回读只允许图片扩展名（独立于 upload() 的全类型白名单）：
   * 否则可用一张图片覆盖掉用户自己的 mp4/mp3 等音视频对象，超出「图片裁剪」语义。
   */
  private static readonly IMAGE_ONLY_EXTENSIONS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.webp',
  ]);

  /**
   * 从原 URL 解析出本站存储 object key 并做归属/安全校验。
   * 返回 { objectKey, prefix, filename }；不通过时抛 BadRequestException。
   */
  private resolveOwnObjectKey(originalUrl: string, uid: number): {
    objectKey: string;
    prefix: string;
    filename: string;
  } {
    if (!originalUrl) {
      throw new BadRequestException('缺少原图片地址');
    }
    // 解析 object key：取 URL 中 /uploads/ 起的完整路径（兼容本地相对路径与 OSS 公网地址，
    // 忽略查询串；本地模式 original_url 为相对路径时用 new URL 需补 base，故用字符串截取）
    const cleanUrl = originalUrl.split('?')[0];
    const uploadsIdx = cleanUrl.indexOf('/uploads/');
    if (uploadsIdx < 0) {
      throw new BadRequestException('原图片地址不是本站存储路径');
    }
    // 畸形百分号编码（如 %ZZ）会抛 URIError → 统一按非法地址拒绝（避免 500）
    let objectKey: string;
    try {
      objectKey = decodeURIComponent(cleanUrl.slice(uploadsIdx + 1));
    } catch {
      throw new BadRequestException('原图片地址编码非法');
    }
    // 归属校验：只允许操作当前登录用户自己的对象，按两种存储布局精确比对 uid 段
    //   （防跨用户/任意路径覆盖与读取）：
    //   - 本地上传：uploads/{uid}/{module}/{category}/xxx.png
    //   - AI 生成转存：uploads/ai-assets/{uid}/{projectType}/{projectId}/xxx.png
    //     （AiAssetProxyService.getAssetPrefix，头像/形象照等生成图的常规布局）
    // uid 段必须**整段精确等于**当前 uid，不做任何前缀模糊匹配。
    const keySegmentsForOwner = objectKey.split('/');
    const isAiAsset = keySegmentsForOwner[0] === 'uploads' && keySegmentsForOwner[1] === 'ai-assets';
    const ownerUidSegment = isAiAsset
      ? keySegmentsForOwner[2]
      : keySegmentsForOwner[0] === 'uploads'
        ? keySegmentsForOwner[1]
        : undefined;
    if (ownerUidSegment === undefined || ownerUidSegment !== String(uid)) {
      throw new BadRequestException('无权操作该地址（不属于当前用户）');
    }
    // 路径段逐段校验：中间段含 .. 时 prefix 经 path.join 会逃逸出归属目录（目录穿越）
    const keySegments = objectKey.split('/');
    if (keySegments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0'))) {
      throw new BadRequestException('原图片地址路径非法');
    }
    const filename = objectKey.slice(objectKey.lastIndexOf('/') + 1);
    // 文件名与扩展名安全校验（与 upload() 同口径，但扩展名只放行图片）
    this.assertSafePathSegment('filename', filename);
    const ext = path.extname(filename).toLowerCase();
    if (!UploadService.IMAGE_ONLY_EXTENSIONS.has(ext)) {
      throw new BadRequestException(`仅支持图片文件，不支持的扩展名: ${ext || '(无)'}`);
    }
    const prefix = objectKey.slice(0, objectKey.length - filename.length - 1);
    return { objectKey, prefix, filename };
  }

  /**
   * 裁剪覆盖/回读的存储模式：与 upload() 完全同一口径，只由配置决定——
   *   SaaS 模式：会员自备 UPLOAD_MODE（未填 = 平台本地磁盘；选 oss 则需同时配齐 OSS 六键）
   *   非 SaaS：回退服务端 env
   * ⚠️ 不按「原地址长什么样」去猜存储位置：那会让未配 OSS 的会员绕过自备隔离
   *   触碰平台 bucket。SaaS 会员没配 OSS 就不该有 OSS 资产，历史脏数据也按明确报错处理。
   */
  private resolveStorageMode(): 'local' | 'oss' {
    return (getMemberEnvValue('UPLOAD_MODE') as 'local' | 'oss') || 'local';
  }

  /**
   * OSS 模式下确认对象存储凭据可用；未配置时抛出可操作的错误
   * （SaaS：会员未配齐 OSS 六键 ⇒ enabled=false；非 SaaS：env 缺失）
   */
  private assertOssConfigured(provider: CloudProvider): void {
    const configured =
      provider === 'amazon'
        ? !!this.configService.getS3Config()?.enabled
        : !!this.configService.getOSSConfig().enabled;
    if (!configured) {
      throw new BadRequestException(
        '对象存储未配置：请先在个人设置中配置 OSS（存储模式选 oss 并填写 OSS 六键）后再使用图片裁剪',
      );
    }
  }

  /**
   * 按原地址原文件名覆盖上传（图片裁剪场景）：
   * 从原 URL 解析出完整存储 key（uploads/...），校验归属后把新图覆盖写回同一对象，
   * URL 与文件名均保持不变。仅允许覆盖当前登录用户自己 uploads/{uid}/ 路径下的对象。
   */
  async overwriteAtUrl(
    file: Express.Multer.File,
    originalUrl: string,
    uid: number,
  ): Promise<{ url: string; filename: string }> {
    const { objectKey, prefix, filename } = this.resolveOwnObjectKey(originalUrl, uid);
    const ext = path.extname(filename).toLowerCase();

    // 只由配置决定（见 resolveStorageMode），不按原地址猜
    const mode = this.resolveStorageMode();

    if (mode === 'oss') {
      const provider: CloudProvider =
        this.configService.get('upload.ossProvider') || 'aliyun';
      this.assertOssConfigured(provider);
      const tempDir = path.join(process.cwd(), 'uploads', 'temp');
      fs.mkdirSync(tempDir, { recursive: true });
      // 共享临时目录用随机名，防止并发请求互相覆盖
      const tempPath = path.join(
        tempDir,
        `overwrite_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`,
      );
      try {
        if (file.buffer) {
          fs.writeFileSync(tempPath, file.buffer);
        } else if (file.path) {
          fs.copyFileSync(file.path, tempPath);
        } else {
          throw new BadRequestException('上传文件内容为空');
        }
        // 不带 forbidOverwrite ⇒ OSS put 同 key 即覆盖
        const result = await this.cloudStorageService.uploadFiles(
          provider,
          prefix,
          tempDir,
          [{ localPath: tempPath, key: filename }],
        );
        if (result.failed.length > 0) {
          throw new Error(`OSS 覆盖上传失败: ${filename}`);
        }
      } finally {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        } catch {}
      }
    } else {
      // 本地存储：同路径覆盖写。原文件必须已存在——「覆盖」不该凭空创建对象
      //（文件不存在却新建，会制造一份与显示地址无关的孤儿文件，用户看起来就是「没保存」）
      const targetPath = path.join(process.cwd(), prefix, filename);
      if (!fs.existsSync(targetPath)) {
        throw new BadRequestException('原图片文件在本地存储中不存在，无法覆盖');
      }
      if (file.buffer) {
        fs.writeFileSync(targetPath, file.buffer);
      } else if (file.path) {
        fs.copyFileSync(file.path, targetPath);
      } else {
        throw new BadRequestException('上传文件内容为空');
      }
    }

    console.log(
      `[UploadService] 覆盖上传成功 uid=${uid} key=${objectKey} size=${file.size ?? 'unknown'}`,
    );
    // 原地址原名称：URL 不变
    return { url: originalUrl.split('?')[0], filename };
  }

  /**
   * 按原地址读取对象内容（图片裁剪弹窗同源回读用，规避 OSS 跨域 canvas 污染）。
   * 归属校验与 overwriteAtUrl 同口径；仅允许读取当前用户自己路径下的图片对象。
   */
  async readAtUrl(
    originalUrl: string,
    uid: number,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const { prefix, filename } = this.resolveOwnObjectKey(originalUrl, uid);
    // 只由配置决定（见 resolveStorageMode），不按原地址猜
    const mode = this.resolveStorageMode();

    let buffer: Buffer;
    if (mode === 'oss') {
      const provider: CloudProvider =
        this.configService.get('upload.ossProvider') || 'aliyun';
      this.assertOssConfigured(provider);
      buffer = await this.cloudStorageService.getObject(provider, prefix, filename);
    } else {
      const targetPath = path.join(process.cwd(), prefix, filename);
      if (!fs.existsSync(targetPath)) {
        throw new BadRequestException('原文件不存在');
      }
      buffer = fs.readFileSync(targetPath);
    }
    return { buffer, contentType: this.getContentType(filename) };
  }

  /** 按扩展名返回响应 Content-Type（仅图片白名单内的类型） */
  private getContentType(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    switch (ext) {
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg';
      case '.png':
        return 'image/png';
      case '.gif':
        return 'image/gif';
      case '.webp':
        return 'image/webp';
      default:
        return 'application/octet-stream';
    }
  }

  private uploadToLocal(
    file: Express.Multer.File,
    prefix: string,
    filename: string,
  ): { url: string; filename: string } {
    const targetDir = path.join(process.cwd(), prefix);
    fs.mkdirSync(targetDir, { recursive: true });

    const targetPath = path.join(targetDir, filename);
    // multer diskStorage 已写入 temp，直接 rename；memoryStorage 需写入 buffer
    if (file.path) {
      fs.renameSync(file.path, targetPath);
    } else if (file.buffer) {
      fs.writeFileSync(targetPath, file.buffer);
    }

    const baseUrl = this.configService.get('upload.baseUrl') || '';
    return {
      url: `${baseUrl}/${prefix}/${filename}`,
      filename,
    };
  }

  private async uploadToOSS(
    file: Express.Multer.File,
    prefix: string,
    filename: string,
  ): Promise<{ url: string; filename: string }> {
    const provider: CloudProvider =
      this.configService.get('upload.ossProvider') || 'aliyun';
    const tempDir = path.join(process.cwd(), 'uploads', 'temp');
    fs.mkdirSync(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, filename);

    try {
      // 写入临时文件供 CloudStorageService 读取
      if (file.buffer) {
        fs.writeFileSync(tempPath, file.buffer);
      } else if (file.path) {
        fs.copyFileSync(file.path, tempPath);
      }

      const result = await this.cloudStorageService.uploadFiles(
        provider,
        prefix,
        tempDir,
        [{ localPath: tempPath, key: filename }],
      );

      if (result.failed.length > 0) {
        throw new Error(`OSS 上传失败: ${filename}`);
      }

      const url = this.cloudStorageService.getPublicUrl(
        provider,
        prefix,
        filename,
      );
      return { url, filename };
    } finally {
      // 清理临时文件
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {}
    }
  }
}
