import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execSync } from 'child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { AppConfigService } from '@/shared/config/config.service';
import { fetchAssetBuffer } from '@/shared/upload/asset-fetch.util';
import {
  CloudStorageService,
  CloudProvider,
} from '@/modules/workspace/cloud-storage.service';

/**
 * ffmpeg 二进制路径：优先使用 @ffmpeg-installer 随 npm install 下载的平台二进制，
 * 生产服务器无需单独安装 ffmpeg；不可用时回退到系统 PATH。
 */
const FFMPEG_PATH = ffmpegInstaller.path || 'ffmpeg';

/**
 * 视频拼接服务（FFmpeg concat）。
 * 复制自 Mv2Service.compose（MV2 模块未导出该 service），供 multi-agent render_video 工具调用。
 * 流程：下载片段 -> 探测音轨 -> concat filter -> 上传 OSS/本地 -> 清理临时目录。
 */
@Injectable()
export class VideoComposeService {
  private readonly logger = new Logger(VideoComposeService.name);

  constructor(
    private readonly cloudStorage: CloudStorageService,
    private readonly configService: AppConfigService,
  ) {}

  /**
   * 拼接多个视频片段为一个视频，返回最终 URL。
   * @param scope 上传路径业务域（如 multi-agent / drama），决定 OSS/本地目录前缀
   * @throws 拼接失败抛错（含 ffmpeg stderr 提示）
   */
  async compose(
    videoUrls: string[],
    memberId: number,
    sessionId: string,
    scope: string = 'multi-agent',
  ): Promise<string> {
    const validUrls = videoUrls.filter((u) => !!u);
    if (validUrls.length === 0) {
      throw new Error('没有可拼接的视频片段');
    }

    const workDir = path.join(os.tmpdir(), `ma-compose-${crypto.randomUUID()}`);
    const outputFile = path.join(workDir, 'output.mp4');

    try {
      fs.mkdirSync(workDir, { recursive: true });

      // 1. 下载片段
      const localFiles: string[] = [];
      for (let i = 0; i < validUrls.length; i++) {
        const localPath = path.join(workDir, `segment_${i}.mp4`);
        this.logger.log(`[compose] 下载片段 ${i + 1}/${validUrls.length}`);
        // 本站自有存储 URL 直读磁盘（本地存储模式下 URL 指向后端自身，
        // HTTP 回源会被 SSRF 校验拦截）；外部 URL 仍经 safeFetch 做同等的 SSRF 校验
        let buffer: Buffer;
        try {
          const baseUrl =
            (this.configService.get('upload.baseUrl') as string) || '';
          buffer = await fetchAssetBuffer(validUrls[i], baseUrl, {
            timeoutMs: 60_000,
            maxSizeBytes: 500 * 1024 * 1024,
          });
        } catch (e) {
          throw new Error(
            `下载片段 ${i + 1} 失败: ${e instanceof Error ? e.message : '未知错误'}`,
          );
        }
        fs.writeFileSync(localPath, buffer);
        localFiles.push(localPath);
      }

      // 2. FFmpeg 拼接
      if (localFiles.length === 1) {
        fs.copyFileSync(localFiles[0], outputFile);
      } else {
        const audioFlags = localFiles.map((f) => this.probeHasAudio(f));
        const hasAnyAudio = audioFlags.some(Boolean);
        if (hasAnyAudio) {
          // 无音轨片段先预处理加静音轨：-c:v copy 不重编码，
          // -shortest 用视频长度截断 lavfi 的无限静音流（anullsrc 直接进 concat 会无限缓冲）
          const normalized = localFiles.map((f, i) => {
            if (audioFlags[i]) return f;
            const withAudio = path.join(workDir, `segment_${i}_audio.mp4`);
            execSync(
              `"${FFMPEG_PATH}" -i "${f}" -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -map 0:v -map 1:a -c:v copy -c:a aac -shortest -y "${withAudio}"`,
              { timeout: 60 * 1000, stdio: 'pipe' },
            );
            return withAudio;
          });
          const inputs = normalized.map((f) => `-i "${f}"`).join(' ');
          const streamParts = normalized
            .map((_, i) => `[${i}:v][${i}:a]`)
            .join('');
          const cmd = `"${FFMPEG_PATH}" ${inputs} -filter_complex "${streamParts}concat=n=${normalized.length}:v=1:a=1[outv][outa]" -map "[outv]" -map "[outa]" -c:v libx264 -crf 23 -preset fast -c:a aac -b:a 192k -y "${outputFile}"`;
          execSync(cmd, { timeout: 5 * 60 * 1000, stdio: 'pipe' });
        } else {
          const inputs = localFiles.map((f) => `-i "${f}"`).join(' ');
          const vstreamParts = localFiles.map((_, i) => `[${i}:v]`).join('');
          const cmd = `"${FFMPEG_PATH}" ${inputs} -filter_complex "${vstreamParts}concat=n=${localFiles.length}:v=1:a=0[outv]" -map "[outv]" -c:v libx264 -crf 23 -preset fast -y "${outputFile}"`;
          execSync(cmd, { timeout: 5 * 60 * 1000, stdio: 'pipe' });
        }
      }

      // 3. 上传
      const uploadMode =
        (this.configService.get('upload.mode') as string) || 'local';
      const rawProvider =
        (this.configService.get('upload.ossProvider') as string) || 'aliyun';
      const provider: CloudProvider =
        rawProvider === 'amazon' ? 'amazon' : 'aliyun';
      const prefix = `uploads/ai-assets/${memberId}/${scope}/${sessionId}/video`;
      const filename = `compose_${Date.now()}.mp4`;

      let finalUrl: string;
      if (uploadMode === 'oss') {
        const result = await this.cloudStorage.uploadFiles(
          provider,
          prefix,
          workDir,
          [{ localPath: outputFile, key: filename }],
        );
        if (result.failed.length > 0) {
          throw new Error(`OSS 上传失败: ${filename}`);
        }
        finalUrl = this.cloudStorage.getPublicUrl(provider, prefix, filename);
      } else {
        const targetDir = path.join(process.cwd(), prefix);
        fs.mkdirSync(targetDir, { recursive: true });
        const targetPath = path.join(targetDir, filename);
        fs.copyFileSync(outputFile, targetPath);
        const baseUrl =
          (this.configService.get('upload.baseUrl') as string) || '';
        finalUrl = `${baseUrl}/${prefix}/${filename}`;
      }

      this.logger.log(`[compose] 完成: ${finalUrl}`);
      return finalUrl;
    } catch (error) {
      const err = error as Error & { stderr?: Buffer | string };
      // execSync 的 stderr 是 Buffer（stdio: 'pipe'），需先转字符串
      const stderrHint = err.stderr
        ? String(err.stderr).split('\n').slice(-5).join(' | ')
        : '';
      throw new Error(
        `视频拼接失败: ${err.message || '未知错误'}${stderrHint ? ` | ${stderrHint}` : ''}`,
      );
    } finally {
      try {
        if (fs.existsSync(workDir)) {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      } catch {
        // 清理失败忽略
      }
    }
  }

  private probeHasAudio(filePath: string): boolean {
    try {
      // 用 ffmpeg 自身探测（无 ffprobe 依赖）：ffmpeg -i 无输出文件时退出码非零，
      // 流信息打印到 stderr，包含 "Audio:" 即有音轨
      execSync(`"${FFMPEG_PATH}" -hide_banner -i "${filePath}"`, {
        stdio: 'pipe',
        timeout: 10000,
      });
      return false;
    } catch (error) {
      const stderr = String(
        (error as { stderr?: Buffer | string })?.stderr || '',
      );
      return stderr.includes('Audio:');
    }
  }
}
