import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { AppConfigService } from '@/shared/config/config.service';
import { fetchAssetBuffer } from '@/shared/upload/asset-fetch.util';
import {
  CloudStorageService,
  CloudProvider,
} from '@/modules/workspace/cloud-storage.service';

/**
 * 异步执行 ffmpeg。
 *
 * 为什么不用 execSync：execSync 会**阻塞 Node 主线程**，转码期间整个 Nest
 * 后端不响应任何请求（视频任务轮询 / 自动保存 / 其它接口全部排队），
 * 而单集 39 片段的合并实测要 35s+（大集数分钟）——「全集合并成片」批量合并时
 * 这会让后端整段时间不可用。改用 execFile（异步）后转码期间事件循环照常调度。
 */
const execFileAsync = promisify(execFile);

/** 音轨探测并发数（每个探测是一个 ffmpeg 进程） */
const AUDIO_PROBE_CONCURRENCY = 4;

/** 进程内并发转码上限：异步化后 compose 不再被事件循环天然串行化，需显式限流 */
const MAX_CONCURRENT_COMPOSE = 2;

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

  /** 当前进行中的转码数（进程内闸） */
  private runningCompose = 0;
  /** 等待槽位的队列 */
  private readonly composeWaiters: (() => void)[] = [];

  constructor(
    private readonly cloudStorage: CloudStorageService,
    private readonly configService: AppConfigService,
  ) {}

  /** 占用一个转码槽位（超出上限时排队等待） */
  private async acquireComposeSlot(): Promise<void> {
    if (this.runningCompose < MAX_CONCURRENT_COMPOSE) {
      this.runningCompose++;
      return;
    }
    this.logger.warn(
      `[compose] 转码并发已达上限(${MAX_CONCURRENT_COMPOSE})，排队等待 member=${Date.now()}`,
    );
    await new Promise<void>((resolve) => this.composeWaiters.push(resolve));
    // 槽位由释放方直接移交（计数不变），此处即占用
  }

  /** 释放转码槽位（有等待者则直接移交） */
  private releaseComposeSlot(): void {
    const next = this.composeWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.runningCompose = Math.max(0, this.runningCompose - 1);
  }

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
    const startedAt = Date.now();

    // 并发闸：异步化后不再天然串行，最多 2 个转码同时跑
    await this.acquireComposeSlot();
    this.logger.log(
      `[compose] 开始 member=${memberId} scope=${scope} session=${sessionId} 段数=${validUrls.length} 当前并发=${this.runningCompose}`,
    );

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

      // 2. FFmpeg 拼接（全部异步执行，转码期间事件循环不被阻塞）
      if (localFiles.length === 1) {
        fs.copyFileSync(localFiles[0], outputFile);
      } else {
        // 音轨探测：限并发（不是 Promise.all 全量并发 —— 一集 39 片段会同时起
        // 39 个 ffmpeg 进程打爆 CPU/内存；原来是串行的，这里保持受控并发）
        const audioFlags = new Array<boolean>(localFiles.length);
        let probeCursor = 0;
        const probeWorker = async () => {
          while (true) {
            const i = probeCursor++;
            if (i >= localFiles.length) return;
            audioFlags[i] = await this.probeHasAudio(localFiles[i]);
          }
        };
        await Promise.all(
          Array.from(
            { length: Math.min(AUDIO_PROBE_CONCURRENCY, localFiles.length) },
            () => probeWorker(),
          ),
        );
        const hasAnyAudio = audioFlags.some(Boolean);
        if (hasAnyAudio) {
          // 无音轨片段先预处理加静音轨：-c:v copy 不重编码，
          // -shortest 用视频长度截断 lavfi 的无限静音流（anullsrc 直接进 concat 会无限缓冲）
          const normalized: string[] = [];
          for (let i = 0; i < localFiles.length; i++) {
            if (audioFlags[i]) {
              normalized.push(localFiles[i]);
              continue;
            }
            const withAudio = path.join(workDir, `segment_${i}_audio.mp4`);
            await execFileAsync(
              FFMPEG_PATH,
              [
                '-i', localFiles[i],
                '-f', 'lavfi',
                '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
                '-map', '0:v',
                '-map', '1:a',
                '-c:v', 'copy',
                '-c:a', 'aac',
                '-shortest',
                '-y', withAudio,
              ],
              { timeout: 60 * 1000, maxBuffer: 20 * 1024 * 1024 },
            );
            normalized.push(withAudio);
          }
          const streamParts = normalized.map((_, i) => `[${i}:v][${i}:a]`).join('');
          await execFileAsync(
            FFMPEG_PATH,
            [
              ...normalized.flatMap((f) => ['-i', f]),
              '-filter_complex',
              `${streamParts}concat=n=${normalized.length}:v=1:a=1[outv][outa]`,
              '-map', '[outv]',
              '-map', '[outa]',
              '-c:v', 'libx264',
              '-crf', '23',
              '-preset', 'fast',
              '-c:a', 'aac',
              '-b:a', '192k',
              '-y', outputFile,
            ],
            { timeout: 5 * 60 * 1000, maxBuffer: 50 * 1024 * 1024 },
          );
        } else {
          const vstreamParts = localFiles.map((_, i) => `[${i}:v]`).join('');
          await execFileAsync(
            FFMPEG_PATH,
            [
              ...localFiles.flatMap((f) => ['-i', f]),
              '-filter_complex',
              `${vstreamParts}concat=n=${localFiles.length}:v=1:a=0[outv]`,
              '-map', '[outv]',
              '-c:v', 'libx264',
              '-crf', '23',
              '-preset', 'fast',
              '-y', outputFile,
            ],
            { timeout: 5 * 60 * 1000, maxBuffer: 50 * 1024 * 1024 },
          );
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
      // 文件名用 UUID 而不是时间戳：并发 compose（异步化后可能同时跑）
      // 同一毫秒的两个请求用 Date.now() 会撞名 → 后者覆盖前者，静默串集
      const filename = `compose_${crypto.randomUUID()}.mp4`;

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

      this.logger.log(
        `[compose] 完成 耗时=${((Date.now() - startedAt) / 1000).toFixed(1)}s url=${finalUrl}`,
      );
      return finalUrl;
    } catch (error) {
      const err = error as Error & {
        stderr?: Buffer | string;
        code?: string | number;
        signal?: string;
        killed?: boolean;
      };
      // 超时要**结构化判定**：execFile 超时后 err.message 是 ffmpeg 的进度输出尾巴，
      // 肉眼看不出是超时（会误判成"输入损坏/编码失败"）。
      // execSync 超时是 code='ETIMEDOUT'；execFile 超时是 killed=true 且 code=255(SIGTERM 退出码)
      const timedOut =
        err.killed === true ||
        err.code === 'ETIMEDOUT' ||
        (err.code === 255 && err.signal === null);
      // stderr：execSync 是 Buffer、execFile 是 string，统一转字符串
      const stderrText = err.stderr ? String(err.stderr) : '';
      const stderrHint = stderrText
        ? stderrText.split('\n').slice(-5).join(' | ')
        : '';
      this.logger.error(
        `[compose] 失败 member=${memberId} scope=${scope} session=${sessionId} ` +
          `段数=${validUrls.length} 耗时=${((Date.now() - startedAt) / 1000).toFixed(1)}s ` +
          `timedOut=${timedOut} code=${String(err.code)} signal=${String(err.signal)} ` +
          `err=${err.message}`,
        err.stack,
      );
      // 回前端的文案不暴露后端目录结构（完整命令只进日志）
      throw new Error(
        `视频拼接失败${timedOut ? '(转码超时)' : ''}: ${stderrHint || '未知错误'}`,
      );
    } finally {
      this.releaseComposeSlot();
      try {
        if (fs.existsSync(workDir)) {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      } catch {
        // 清理失败忽略
      }
    }
  }

  /** 探测片段是否有音轨（异步版：ffmpeg -i 无输出文件时退出码非零，流信息打印到 stderr） */
  private async probeHasAudio(filePath: string): Promise<boolean> {
    try {
      // 用 ffmpeg 自身探测（无 ffprobe 依赖）：ffmpeg -i 无输出文件时退出码非零，
      // 流信息打印到 stderr，包含 "Audio:" 即有音轨
      await execFileAsync(FFMPEG_PATH, ['-hide_banner', '-i', filePath], {
        timeout: 10000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return false;
    } catch (error) {
      const stderr = String(
        (error as { stderr?: Buffer | string })?.stderr || '',
      );
      // 探测失败（ffmpeg 缺失/超时）与「确认无音轨」要区分：
      // 前者被当成无音轨会用静音轨覆盖掉真实音频（静默丢音）——至少留日志
      const meta = error as { code?: string | number; killed?: boolean };
      if (meta.killed === true || meta.code === 'ETIMEDOUT') {
        this.logger.warn(
          `[compose] 音轨探测超时（按无音轨处理，可能丢音）: ${filePath}`,
        );
      } else if (!stderr.includes('Audio:') && !stderr.includes('Invalid data')) {
        this.logger.warn(
          `[compose] 音轨探测异常（按无音轨处理，可能丢音）: ${filePath} stderr=${stderr
            .split('\n')
            .slice(-2)
            .join(' | ')
            .slice(0, 200)}`,
        );
      }
      return stderr.includes('Audio:');
    }
  }
}
