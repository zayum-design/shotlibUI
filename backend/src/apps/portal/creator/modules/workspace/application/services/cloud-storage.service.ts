import { Injectable } from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import OSS from 'ali-oss';
import * as fs from 'fs/promises';
import { AppConfigService } from '@/shared/config/config.service';
import { buildOssPublicUrl } from '@/shared/storage/cloud-url';

export type CloudProvider = 'amazon' | 'aliyun';

export interface CloudUploadOptions {
  /** 仅确定性命名路径启用：对象已存在时返回冲突，绝不覆盖 */
  forbidOverwrite?: boolean;
}

export interface CloudUploadResult {
  uploaded: string[];
  failed: string[];
  /** 因禁止覆盖而冲突的 key；其他上传失败仍只进入 failed */
  conflicted: string[];
}

@Injectable()
export class CloudStorageService {
  constructor(private readonly configService: AppConfigService) {}

  async uploadFiles(
    provider: CloudProvider,
    prefix: string,
    localBasePath: string,
    files: Array<{ localPath: string; key: string }>,
    options: CloudUploadOptions = {},
  ): Promise<CloudUploadResult> {
    if (provider === 'amazon') {
      return this.uploadToS3(prefix, localBasePath, files, options);
    }
    if (provider === 'aliyun') {
      return this.uploadToOSS(prefix, localBasePath, files, options);
    }
    throw new Error(`不支持的云存储提供商: ${provider}`);
  }

  private async uploadToS3(
    prefix: string,
    localBasePath: string,
    files: Array<{ localPath: string; key: string }>,
    options: CloudUploadOptions,
  ): Promise<CloudUploadResult> {
    const config = this.configService.getS3Config();
    if (!config || !config.enabled) {
      throw new Error('S3 未配置');
    }

    const client = new S3Client({
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      ...(config.endpoint
        ? { endpoint: config.endpoint, forcePathStyle: true }
        : {}),
    });

    const uploaded: string[] = [];
    const failed: string[] = [];
    const conflicted: string[] = [];

    for (const file of files) {
      try {
        const content = await fs.readFile(file.localPath);
        const command = new PutObjectCommand({
          Bucket: config.bucket,
          Key: `${prefix}/${file.key}`,
          Body: content,
          ContentType: this.getContentType(file.key),
          ...(options.forbidOverwrite ? { IfNoneMatch: '*' } : {}),
        });
        await client.send(command);
        uploaded.push(file.key);
      } catch (error: any) {
        if (
          options.forbidOverwrite &&
          (error?.$metadata?.httpStatusCode === 412 ||
            error?.name === 'PreconditionFailed')
        ) {
          conflicted.push(file.key);
        } else {
          console.error(`[S3] 上传失败: ${file.key}`, error);
        }
        failed.push(file.key);
      }
    }

    return { uploaded, failed, conflicted };
  }

  private async uploadToOSS(
    prefix: string,
    localBasePath: string,
    files: Array<{ localPath: string; key: string }>,
    options: CloudUploadOptions,
  ): Promise<CloudUploadResult> {
    const config = this.configService.getOSSConfig();
    if (!config.enabled) {
      throw new Error('OSS 未配置');
    }

    const client = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });

    const uploaded: string[] = [];
    const failed: string[] = [];
    const conflicted: string[] = [];

    for (const file of files) {
      try {
        await client.put(`${prefix}/${file.key}`, file.localPath, {
          headers: {
            'Content-Type': this.getContentType(file.key),
            ...(options.forbidOverwrite
              ? { 'x-oss-forbid-overwrite': 'true' }
              : {}),
          },
        });
        uploaded.push(file.key);
      } catch (error: any) {
        if (
          options.forbidOverwrite &&
          (error?.status === 409 || error?.code === 'FileAlreadyExists')
        ) {
          conflicted.push(file.key);
        } else {
          console.error(`[OSS] 上传失败: ${file.key}`, error);
        }
        failed.push(file.key);
      }
    }

    return { uploaded, failed, conflicted };
  }

  /** 确定性名称分配前检查遗留对象；不存在返回 false，其他错误照常抛出 */
  async objectExists(
    provider: CloudProvider,
    prefix: string,
    key: string,
  ): Promise<boolean> {
    const objectKey = `${prefix}/${key}`;
    if (provider === 'amazon') {
      const config = this.configService.getS3Config();
      if (!config || !config.enabled) throw new Error('S3 未配置');
      const client = new S3Client({
        region: config.region,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        ...(config.endpoint
          ? { endpoint: config.endpoint, forcePathStyle: true }
          : {}),
      });
      try {
        await client.send(
          new HeadObjectCommand({ Bucket: config.bucket, Key: objectKey }),
        );
        return true;
      } catch (error: any) {
        if (
          error?.$metadata?.httpStatusCode === 404 ||
          ['NotFound', 'NoSuchKey', '404'].includes(error?.name)
        ) {
          return false;
        }
        throw error;
      }
    }

    const config = this.configService.getOSSConfig();
    if (!config.enabled) throw new Error('OSS 未配置');
    const client = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
    try {
      await client.head(objectKey);
      return true;
    } catch (error: any) {
      if (error?.status === 404 || error?.code === 'NoSuchKey') return false;
      throw error;
    }
  }

  getPublicUrl(provider: CloudProvider, prefix: string, key: string): string {
    const objectKey = `${prefix}/${key}`;
    if (provider === 'amazon') {
      const config = this.configService.getS3Config();
      if (config.endpoint) {
        return `${config.endpoint.replace(/\/$/, '')}/${config.bucket}/${objectKey}`;
      }
      return `https://${config.bucket}.s3.${config.region}.amazonaws.com/${objectKey}`;
    }
    if (provider === 'aliyun') {
      const config = this.configService.getOSSConfig();
      // 对外访问地址优先级：自定义域名 > endpoint > 默认 bucket 域名
      // （写路径不变：上传仍走 OSS_ENDPOINT 官方 endpoint，签名基于官方域名）
      return buildOssPublicUrl(config, objectKey);
    }
    return '';
  }

  /**
   * 读取单个对象的完整内容（图片裁剪同源回读用）
   *
   * 调用方先完成归属校验（key 必须落在用户自己的 uploads/{uid}/ 路径下），
   * 本方法只负责按 provider 取回 buffer。
   */
  async getObject(
    provider: CloudProvider,
    prefix: string,
    key: string,
  ): Promise<Buffer> {
    const objectKey = `${prefix}/${key}`;
    if (provider === 'amazon') {
      const config = this.configService.getS3Config();
      if (!config || !config.enabled) throw new Error('S3 未配置');
      const client = new S3Client({
        region: config.region,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.accessKeySecret,
        },
        ...(config.endpoint
          ? { endpoint: config.endpoint, forcePathStyle: true }
          : {}),
      });
      const res = await client.send(
        new GetObjectCommand({ Bucket: config.bucket, Key: objectKey }),
      );
      const bytes = await res.Body?.transformToByteArray();
      if (!bytes || bytes.length === 0) throw new Error(`S3 对象为空: ${objectKey}`);
      return Buffer.from(bytes);
    }

    const config = this.configService.getOSSConfig();
    if (!config.enabled) throw new Error('OSS 未配置');
    const client = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
    const res = await client.get(objectKey);
    const content = res.content as Buffer;
    if (!content || content.length === 0) throw new Error(`OSS 对象为空: ${objectKey}`);
    return content;
  }

  /**
   * 列举 prefix 下的对象 key（返回**不含 prefix** 的相对 key）
   *
   * 用途：导入后清理本项目已废弃的旧资产文件 —— 先列出本项目路径下的全部对象，
   * 与「仍被库行引用」的存活集合比对，多出来的即为孤儿。
   */
  async listObjects(provider: CloudProvider, prefix: string): Promise<string[]> {
    const keys: string[] = [];

    if (provider === 'amazon') {
      const config = this.configService.getS3Config();
      if (!config || !config.enabled) throw new Error('S3 未配置');
      const client = new S3Client({
        region: config.region,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        ...(config.endpoint
          ? { endpoint: config.endpoint, forcePathStyle: true }
          : {}),
      });
      let token: string | undefined;
      do {
        const res = await client.send(
          new ListObjectsV2Command({
            Bucket: config.bucket,
            Prefix: prefix,
            ContinuationToken: token,
            MaxKeys: 1000,
          }),
        );
        for (const obj of res.Contents || []) {
          if (obj.Key && obj.Key.startsWith(prefix)) {
            keys.push(obj.Key.slice(prefix.length));
          }
        }
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
      return keys;
    }

    const config = this.configService.getOSSConfig();
    if (!config.enabled) throw new Error('OSS 未配置');
    const client = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
    let marker = '';
    for (;;) {
      const res: any = await client.listV2({
        prefix,
        'max-keys': 1000,
        ...(marker ? { marker } : {}),
      });
      for (const obj of res?.objects || []) {
        if (obj?.name && obj.name.startsWith(prefix)) {
          keys.push(obj.name.slice(prefix.length));
        }
      }
      if (!res?.isTruncated) break;
      const next = res?.nextMarker || res?.objects?.[res.objects.length - 1]?.name;
      if (!next || next === marker) break;
      marker = next;
    }
    return keys;
  }

  /**
   * 批量删除 prefix 下的对象（key 为不含 prefix 的相对 key），返回成功删除数
   *
   * 单条失败不影响其余（与 transfer-assets 的容错口径一致）。
   */
  async deleteObjects(
    provider: CloudProvider,
    prefix: string,
    keys: string[],
  ): Promise<number> {
    if (!Array.isArray(keys) || keys.length === 0) return 0;
    let deleted = 0;

    if (provider === 'amazon') {
      const config = this.configService.getS3Config();
      if (!config || !config.enabled) throw new Error('S3 未配置');
      const client = new S3Client({
        region: config.region,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        ...(config.endpoint
          ? { endpoint: config.endpoint, forcePathStyle: true }
          : {}),
      });
      // S3 单次 DeleteObjects 上限 1000
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        try {
          const res = await client.send(
            new DeleteObjectsCommand({
              Bucket: config.bucket,
              Delete: {
                Objects: chunk.map((k) => ({ Key: `${prefix}${k}` })),
                Quiet: true,
              },
            }),
          );
          const errs = res.Errors || [];
          // ⚠️ S3 的 DeleteObjects 是**逐对象**语义：部分对象失败也返回 HTTP 200，
          //   失败信息在响应体的 Errors 数组里 ⇒ 只数 Deleted.length 会让失败**完全不可见**
          //   （2026-11-21 复审 M19：必须把逐对象失败打出来）。
          if (errs.length > 0) {
            console.error(
              `[S3] 批量删除部分失败(${errs.length}/${chunk.length} 个):`,
              errs.map((e: any) => `${e.Key}:${e.Code}`).join(', '),
            );
          }
          deleted += chunk.length - errs.length;
        } catch (error: any) {
          console.error(
            `[S3] 批量删除失败(${chunk.length} 个):`,
            error?.message || error,
          );
        }
      }
      return deleted;
    }

    const config = this.configService.getOSSConfig();
    if (!config.enabled) throw new Error('OSS 未配置');
    const client = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
    // 逐个删除（ali-oss 的批量删除对部分失败的返回不直观，单条更可控）
    const CONCURRENCY = 5;
    for (let i = 0; i < keys.length; i += CONCURRENCY) {
      const chunk = keys.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async (k) => {
          try {
            await client.delete(`${prefix}${k}`);
            return true;
          } catch (error: any) {
            console.error(
              `[OSS] 删除失败 ${prefix}${k}:`,
              error?.message || error,
            );
            return false;
          }
        }),
      );
      deleted += results.filter(Boolean).length;
    }
    return deleted;
  }

  private getContentType(key: string): string {
    const ext = key.split('.').pop()?.toLowerCase();
    const map: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      json: 'application/json',
      txt: 'text/plain',
      // 音频:缺了会落 application/octet-stream → 浏览器不当音频解码
      //（表现为「播放 1 秒杂音 / 时长读不出来 / 直接下载）
      mp3: 'audio/mpeg',
      flac: 'audio/flac',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
      opus: 'audio/opus',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      // 视频
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
    };
    return map[ext || ''] || 'application/octet-stream';
  }
}
