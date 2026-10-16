import { Injectable } from '@nestjs/common';
import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import * as pinyin from 'pinyin';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

export const MIME_TYPE_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/x-m4a': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/ogg': '.ogv',
  'video/quicktime': '.mov',
  'video/x-msvideo': '.avi',
};

/**
 * 资产 IO 服务：提供文件下载、保存、目录创建、音频分割等通用底层能力
 */
@Injectable()
export class AssetIoService {
  /**
   * 确保目录存在
   */
  async ensureDirectoryExists(dirPath: string): Promise<void> {
    try {
      await fs.access(dirPath);
    } catch {
      await fs.mkdir(dirPath, { recursive: true });
    }
  }

  /**
   * 将中文转换为拼音（不带声调，空格替换为下划线）
   */
  chineseToPinyin(chinese: string): string {
    if (!chinese) return 'unknown';

    const result = pinyin.default(chinese, {
      style: 'normal',
      segment: false,
    });

    return result
      .map((item) => item[0])
      .join('_')
      .replace(/\s+/g, '_');
  }

  /**
   * 下载文件到本地
   * @param timeoutMs 单文件下载整体超时（含建连与数据传输），超时后中止并返回 false，
   *                  避免某个资产 URL 卡死导致整个导出请求永久挂起。
   */
  async downloadFile(
    fileUrl: string,
    targetPath: string,
    timeoutMs: number = 30000,
  ): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(fileUrl, {
        headers: {
          Accept: '*/*',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        console.warn(
          `[downloadFile] 下载失败: ${fileUrl}, 状态: ${response.status}`,
        );
        return false;
      }

      if (response.body) {
        const nodeStream = Readable.fromWeb(response.body as any);
        // 建连已成功但 body 流可能停滞，超时时主动销毁流使 pipeline 立即中断
        const onAbort = () =>
          nodeStream.destroy(
            new Error(`download timeout after ${timeoutMs}ms`),
          );
        controller.signal.addEventListener('abort', onAbort);
        try {
          await pipeline(nodeStream, createWriteStream(targetPath));
        } finally {
          controller.signal.removeEventListener('abort', onAbort);
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        await fs.writeFile(targetPath, buffer);
      }
      return true;
    } catch (error) {
      const isTimeout = controller.signal.aborted;
      console.error(
        `[downloadFile] 下载失败${isTimeout ? `(超时 ${timeoutMs}ms)` : ''}: ${fileUrl}`,
        error,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 保存 base64 Data URL 到本地文件
   */
  async saveBase64File(dataUrl: string, targetPath: string): Promise<boolean> {
    try {
      const base64Data = dataUrl.split(',')[1];
      if (!base64Data) return false;
      const buffer = Buffer.from(base64Data, 'base64');
      await fs.writeFile(targetPath, buffer);
      return true;
    } catch (error) {
      console.error(`[saveBase64File] 保存失败: ${targetPath}`, error);
      return false;
    }
  }

  /**
   * 使用 ffmpeg 分割音频文件
   */
  async splitAudioFile(
    inputPath: string,
    outputPath: string,
    start: number,
    duration: number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .setStartTime(start)
        .setDuration(duration)
        .output(outputPath)
        .audioCodec('pcm_s16le')
        .audioFrequency(44100)
        .audioChannels(2)
        .on('end', () => resolve())
        .on('error', (err: Error) => reject(err))
        .run();
    });
  }

  /**
   * 计算资产路径
   */
  getAssetPath(
    projectId: string,
    relativePath: string,
    useRelativePath: boolean,
  ): string {
    return useRelativePath
      ? `./${relativePath}`
      : `/api/workspace/${projectId}/${relativePath}`;
  }

  /**
   * 根据 alignedWords 生成 LRC 格式歌词内容
   */
  generateLrcContent(
    alignedWords: Array<{ word: string; startS: number }>,
  ): string {
    const lines: Array<{ text: string; startS: number }> = [];
    let currentLineParts: string[] = [];
    let currentStart = 0;

    const flushLine = () => {
      if (currentLineParts.length > 0) {
        lines.push({
          text: currentLineParts.join(' ').trim(),
          startS: currentStart,
        });
        currentLineParts = [];
      }
    };

    for (const word of alignedWords) {
      if (!word.word) continue;
      const segments = word.word.split('\n');
      for (let i = 0; i < segments.length; i++) {
        if (i > 0) {
          flushLine();
        }
        const segment = segments[i].trim();
        if (segment) {
          if (currentLineParts.length === 0) {
            currentStart = word.startS || 0;
          }
          currentLineParts.push(segment);
        }
      }
    }
    flushLine();

    const formatTime = (seconds: number): string => {
      const mm = Math.floor(seconds / 60)
        .toString()
        .padStart(2, '0');
      const ss = Math.floor(seconds % 60)
        .toString()
        .padStart(2, '0');
      const ms = Math.round((seconds % 1) * 100)
        .toString()
        .padStart(2, '0');
      return `[${mm}:${ss}.${ms}]`;
    };

    return lines
      .map((line) => `${formatTime(line.startS)}${line.text}`)
      .join('\n');
  }
}
