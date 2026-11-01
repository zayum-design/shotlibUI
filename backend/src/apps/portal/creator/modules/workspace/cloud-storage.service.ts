import { Injectable } from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import OSS from 'ali-oss';
import * as fs from 'fs/promises';
import { AppConfigService } from '@/shared/config/config.service';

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
    if (!config || !config.enabled) {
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
    if (!config || !config.enabled) throw new Error('OSS 未配置');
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
      if (config.endpoint) {
        return `${config.endpoint.replace(/\/$/, '')}/${objectKey}`;
      }
      return `https://${config.bucket}.${config.region}.aliyuncs.com/${objectKey}`;
    }
    return '';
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
    };
    return map[ext || ''] || 'application/octet-stream';
  }
}
