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
