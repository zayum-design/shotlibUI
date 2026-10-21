import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { UploadService } from '@/shared/upload/upload.service';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

/**
 * 视频截帧服务
 *
 * 后端直接下载视频（无浏览器 CORS 限制），用 ffmpeg 截帧，
 * 上传素材库返回 assetId。用于"片段衍生"：以上一个视频尾帧/指定帧作为下一片段首帧参照。
 */
@Injectable()
export class VideoFrameService {
  private readonly logger = new Logger(VideoFrameService.name);

  constructor(private readonly uploadService: UploadService) {}

  /**
   * 截取视频最后一帧并上传素材库
   * @returns { assetId, url, filename }
   *   （assetId 由 UploadService 创建图片资产得到）
   */
  async captureLastFrame(
    memberId: number,
    projectId: string,
    videoUrl: string,
  ): Promise<{ assetId?: string; url: string; filename: string }> {
    return this.captureAndUpload(
      memberId,
      projectId,
      videoUrl,
      'captureLastFrame',
      (videoPath, framePath) => this.captureLastFrameInternal(videoPath, framePath),
    );
  }

  /**
   * 截取视频指定时间点（秒）的一帧并上传素材库
   * @param timestampSeconds 时间点（秒，>= 0）；超过视频时长时 ffmpeg 取最后一帧
   */
  async captureFrameAt(
    memberId: number,
    projectId: string,
    videoUrl: string,
    timestampSeconds: number,
  ): Promise<{ assetId?: string; url: string; filename: string }> {
    if (timestampSeconds == null || !(timestampSeconds >= 0) || !Number.isFinite(timestampSeconds)) {
      throw new Error('timestamp 必须是不小于 0 的数字（秒）');
    }
    return this.captureAndUpload(
      memberId,
      projectId,
      videoUrl,
      'captureFrameAt',
      (videoPath, framePath) => this.captureFrameAtInternal(videoPath, framePath, timestampSeconds),
    );
  }

  /** 通用流程：下载视频 → 截取帧（由调用方提供截取方式）→ 上传素材库 → 清理临时文件 */
  private async captureAndUpload(
    memberId: number,
    projectId: string,
    videoUrl: string,
    logTag: string,
    extractFrame: (videoPath: string, framePath: string) => Promise<void>,
  ): Promise<{ assetId?: string; url: string; filename: string }> {
    if (!videoUrl) throw new Error('videoUrl 不能为空');
    const tempDir = path.join(process.cwd(), 'uploads', 'temp');
    fs.mkdirSync(tempDir, { recursive: true });
    const stamp = Date.now();
    const videoPath = path.join(tempDir, `vf-src-${stamp}.mp4`);
    const frameFilename = `vf-frame-${stamp}.jpg`;
    const framePath = path.join(tempDir, frameFilename);

    try {
      // 1. 下载视频到临时文件
      await this.downloadFile(videoUrl, videoPath);
      // 校验下载文件非空（下载失败/空文件会导致后续 ffmpeg 截不出帧）
      const videoStat = fs.statSync(videoPath);
      if (!videoStat.size) {
        throw new Error(`下载的视频文件为空: ${videoUrl}`);
      }
      this.logger.log(
        `[${logTag}] 视频下载完成，大小 ${(videoStat.size / 1024 / 1024).toFixed(2)}MB`,
      );

      // 2. ffmpeg 截帧（最后一帧或指定时间点，由 extractFrame 决定）
      await extractFrame(videoPath, framePath);

      // 3. 读取帧图片并上传素材库（UploadService 内部会创建图片资产并返回 assetId）
      const frameBuffer = fs.readFileSync(framePath);
      const fakeFile = {
        buffer: frameBuffer,
        originalname: frameFilename,
        mimetype: 'image/jpeg',
      } as Express.Multer.File;
      const result = await this.uploadService.upload(
        fakeFile,
        'image-assets',
        'video-frame',
        memberId,
        { projectId, assetType: 'video_frame' },
      );
      // assetId 是衍生首帧链路的必需字段（前端幂等判重 + 合规审核 assetKey 都依赖它），
      // UploadService 对建资产失败只 console.warn 吞错并返回 undefined——这里升级为硬失败，
      // 避免前端拿到无 assetId 的"成功"响应、存下缺字段的 episode 状态
      if (!result.assetId) {
        throw new Error('帧图片已上传但创建图片资产失败（assetId 缺失），请重试');
      }

      return {
        assetId: result.assetId,
        url: result.url,
        filename: result.filename,
      };
    } finally {
      // 清理临时文件（无论成功失败）
      for (const p of [videoPath, framePath]) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** 下载文件到本地（支持 http/https + 301/302 重定向） */
  private downloadFile(url: string, destPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const protocol = url.startsWith('https') ? https : http;
      const file = fs.createWriteStream(destPath);
      protocol
        .get(url, (response) => {
          if (response.statusCode === 301 || response.statusCode === 302) {
            const redirectUrl = response.headers.location;
            file.close();
            fs.unlink(destPath, () => {});
            if (redirectUrl) {
              this.downloadFile(redirectUrl, destPath)
                .then(resolve)
                .catch(reject);
            } else {
              reject(new Error('下载重定向但缺少 location 头'));
            }
            return;
          }
          if (response.statusCode !== 200) {
            file.close();
            fs.unlink(destPath, () => {});
            reject(new Error(`下载视频失败，状态码 ${response.statusCode}`));
            return;
          }
          response.pipe(file);
          file.on('finish', () => file.close(() => resolve()));
        })
        .on('error', (err) => {
          file.close();
          fs.unlink(destPath, () => {});
          reject(err);
        });
    });
  }

  /** 用 ffmpeg 截取视频最后一帧（reverse 滤镜反转视频，输出第一帧即原视频最后一帧；无需 ffprobe/seek，兼容流式 MP4） */
  private async captureLastFrameInternal(
    videoPath: string,
    framePath: string,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      ffmpeg(videoPath)
        .videoFilters('reverse')
        .noAudio()
        .outputOptions(['-frames:v', '1', '-q:v', '2'])
        .output(framePath)
        .on('end', () => resolve())
        .on('error', (err) =>
          reject(new Error(`ffmpeg 截帧失败: ${err.message}`)),
        )
        .run();
    });
    // 校验帧文件已生成且非空（避免后续 readFileSync ENOENT）
    if (!fs.existsSync(framePath) || !fs.statSync(framePath).size) {
      throw new Error('ffmpeg 截帧后帧图片未生成或为空');
    }
  }

  /**
   * 用 ffmpeg 截取视频指定时间点（秒）的一帧。
   * -ss 放在输入之后（输出选项），按精确时间解码 seek（视频均为短片段，解码开销可忽略）。
   * 注意：-ss 超过视频时长时 ffmpeg 不输出任何帧（实测，与"取最后一帧"的预期相反），
   * 因此截不出帧时降级为 reverse 取尾帧，保证时间点超出/贴边（元数据时长与真实流有偏差）也能出图。
   */
  private async captureFrameAtInternal(
    videoPath: string,
    framePath: string,
    timestampSeconds: number,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      ffmpeg(videoPath)
        .noAudio()
        .outputOptions(['-ss', timestampSeconds.toFixed(3), '-frames:v', '1', '-q:v', '2'])
        .output(framePath)
        .on('end', () => resolve())
        .on('error', (err) =>
          reject(new Error(`ffmpeg 截帧失败: ${err.message}`)),
        )
        .run();
    });
    // 校验帧文件已生成且非空（避免后续 readFileSync ENOENT）
    if (!fs.existsSync(framePath) || !fs.statSync(framePath).size) {
      // 时间点超出/贴边时长导致 -ss 后无帧输出：降级 reverse 取尾帧（尾帧即时间点附近的画面）
      this.logger.log(
        `[captureFrameAt] -ss ${timestampSeconds}s 未输出帧（可能超出时长），降级取尾帧`,
      );
      await this.captureLastFrameInternal(videoPath, framePath);
    }
  }
}
