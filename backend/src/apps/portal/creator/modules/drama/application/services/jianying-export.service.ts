import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { Writable } from 'stream';
import archiver from 'archiver';
import { safeFetch } from '@core/common/utils/safe-fetch.util';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { randomUUID } from 'crypto';
import { CreatorDramaEpisodeEntity } from '../../../workspace/project-sync/entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../../../workspace/project-sync/entities/creator-drama-episode-data.entity';
import { ExportJianYingDto } from '../dto/jianying-export.dto';

// 设置 ffmpeg 路径
ffmpeg.setFfmpegPath(ffmpegInstaller.path);

interface VideoInfo {
  url: string;
  localPath: string;
  duration: number; // 微秒
  sequence: number;
}

interface DraftMaterial {
  id: string;
  path: string;
  duration: number;
}

@Injectable()
export class JianYingExportService {
  constructor(
    @InjectRepository(CreatorDramaEpisodeEntity)
    private dramaEpisodeRepo: Repository<CreatorDramaEpisodeEntity>,
    @InjectRepository(CreatorDramaEpisodeDataEntity)
    private dramaEpisodeDataRepo: Repository<CreatorDramaEpisodeDataEntity>,
  ) {}

  /**
   * 导出剪映草稿
   */
  async exportEpisode(
    memberId: number,
    episodeId: string,
    dto: ExportJianYingDto,
  ): Promise<{ buffer: Buffer; filename: string }> {
    // 1. 获取 episode 数据
    const episode = await this.dramaEpisodeRepo.findOne({
      where: { id: episodeId, member_id: memberId },
    });
    if (!episode) {
      throw new NotFoundException('Episode not found');
    }

    const episodeData = await this.dramaEpisodeDataRepo.findOne({
      where: { id: episodeId },
    });

    if (!episodeData || !episodeData.data) {
      throw new NotFoundException('Episode data not found');
    }

    const data = episodeData.data as any;

    // 2. 收集所有视频 URL
    const videoUrls = this.collectVideoUrls(data);

    if (videoUrls.length === 0) {
      throw new NotFoundException('No videos found in episode');
    }

    // 3. 创建临时目录
    const tempDir = path.join(os.tmpdir(), `jianying-export-${randomUUID()}`);
    await fs.promises.mkdir(tempDir, { recursive: true });

    try {
      // 4. 下载并处理视频
      const localVideos = await this.downloadAndProcessVideos(
        videoUrls,
        tempDir,
        dto.includeAudio,
      );

      // 5. 生成草稿 JSON 文件
      await this.generateDraftFiles(
        tempDir,
        localVideos,
        episode.title || 'Untitled',
      );

      // 6. 打包为 zip
      const zipBuffer = await this.packageAsZip(
        tempDir,
        episode.title || 'jianying-draft',
      );

      return {
        buffer: zipBuffer,
        filename: `${episode.title || 'jianying-draft'}.zip`,
      };
    } finally {
      // 7. 清理临时目录
      await this.cleanupTempDir(tempDir);
    }
  }

  /**
   * 通过视频 URL 列表导出剪映草稿
   */
  async exportByVideoUrls(
    memberId: number,
    videoUrls: string[],
    dto: ExportJianYingDto,
  ): Promise<{ buffer: Buffer; filename: string }> {
    if (!videoUrls || videoUrls.length === 0) {
      throw new NotFoundException('No video URLs provided');
    }

    // 构建视频列表
    const videos = videoUrls.map((url, index) => ({
      url,
      sequence: index,
    }));

    // 创建临时目录
    const tempDir = path.join(os.tmpdir(), `jianying-export-${randomUUID()}`);
    await fs.promises.mkdir(tempDir, { recursive: true });

    try {
      // 下载并处理视频
      const localVideos = await this.downloadAndProcessVideos(
        videos,
        tempDir,
        dto.includeAudio,
      );

      // 生成草稿 JSON 文件
      await this.generateDraftFiles(tempDir, localVideos, 'video-export');

      // 打包为 zip
      const zipBuffer = await this.packageAsZip(tempDir, 'video-export');

      return {
        buffer: zipBuffer,
        filename: 'jianying-draft.zip',
      };
    } finally {
      // 清理临时目录
      await this.cleanupTempDir(tempDir);
    }
  }

  /**
   * 收集所有视频 URL
   */
  private collectVideoUrls(data: any): { url: string; sequence: number }[] {
    const urls: { url: string; sequence: number }[] = [];

    // 当前视频
    if (data.generatedVideoUrl) {
      urls.push({
        url: data.generatedVideoUrl,
        sequence: data.generatedVideos?.length || 0,
      });
    }

    // 历史视频列表
    if (data.generatedVideos && Array.isArray(data.generatedVideos)) {
      for (const video of data.generatedVideos) {
        if (video.url && !urls.some((u) => u.url === video.url)) {
          urls.push({
            url: video.url,
            sequence: video.sequence || 0,
          });
        }
      }
    }

    // 按 sequence 排序
    return urls.sort((a, b) => a.sequence - b.sequence);
  }

  /**
   * 下载并处理视频
   */
  private async downloadAndProcessVideos(
    videos: { url: string; sequence: number }[],
    tempDir: string,
    includeAudio: boolean = true,
  ): Promise<VideoInfo[]> {
    const result: VideoInfo[] = [];
    const resourcesDir = path.join(tempDir, 'Resources');
    await fs.promises.mkdir(resourcesDir, { recursive: true });

    for (const video of videos) {
      try {
        // 下载视频
        const ext = path.extname(new URL(video.url).pathname) || '.mp4';
        const localFilename = `video_${video.sequence}${ext}`;
        const localPath = path.join(resourcesDir, localFilename);

        await this.downloadFile(video.url, localPath);

        // 获取视频时长
        const duration = await this.getVideoDuration(localPath);

        result.push({
          url: video.url,
          localPath,
          duration,
          sequence: video.sequence,
        });

        // 提取音频（如果需要）
        if (includeAudio) {
          const audioFilename = `audio_${video.sequence}.m4a`;
          const audioPath = path.join(resourcesDir, audioFilename);
          try {
            await this.extractAudio(localPath, audioPath);
          } catch (e) {
            console.warn(`[JianYingExport] 提取音频失败: ${e.message}`);
          }
        }
      } catch (e) {
        console.warn(`[JianYingExport] 处理视频失败: ${e.message}`);
      }
    }

    return result;
  }

  /**
   * 下载文件
   * 安全修复：SSRF 防护——URL 可能源自用户数据，下载前校验目标非内网/保留地址，
   * 且禁止跟随重定向（重定向可绕过 IP 校验，原实现的递归跟随 302 会打到任意内网地址）
   */
  private async downloadFile(url: string, destPath: string): Promise<void> {
    const response = await safeFetch(
      url,
      {},
      { timeoutMs: 60_000, maxSizeBytes: 500 * 1024 * 1024 },
    );
    if (!response.ok) {
      throw new Error(`下载失败: HTTP ${response.status}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(destPath, buffer);
  }

  /**
   * 获取视频时长（微秒）
   */
  private getVideoDuration(videoPath: string): Promise<number> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(videoPath, (err, metadata) => {
        if (err) {
          reject(err);
          return;
        }
        // 时长转换为微秒
        const durationSec = metadata.format.duration || 0;
        resolve(Math.round(durationSec * 1_000_000));
      });
    });
  }

  /**
   * 提取音频
   */
  private extractAudio(videoPath: string, audioPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      ffmpeg(videoPath)
        .noVideo()
        .audioCodec('aac')
        .audioBitrate('192k')
        .output(audioPath)
        .on('end', () => resolve())
        .on('error', (err) => reject(err))
        .run();
    });
  }

  /**
   * 生成剪映草稿文件
   */
  private async generateDraftFiles(
    tempDir: string,
    videos: VideoInfo[],
    draftName: string,
  ): Promise<void> {
    const now = Date.now();
    const nowUs = Math.round(now * 1000); // 微秒

    // 构建 materials
    const videoMaterials: DraftMaterial[] = videos.map((v) => ({
      id: randomUUID(),
      path: v.localPath,
      duration: v.duration,
    }));

    // 构建 tracks
    const totalDuration = videos.reduce((sum, v) => sum + v.duration, 0);
    let cursor = 0;
    const segments = videoMaterials.map((mat) => {
      const seg = {
        material_id: mat.id,
        target_timerange: { start: cursor, duration: mat.duration },
        source_timerange: { start: 0, duration: mat.duration },
        volume: 1.0,
      };
      cursor += mat.duration;
      return seg;
    });

    const draftContent = {
      materials: {
        videos: videoMaterials.map((mat) => ({
          id: mat.id,
          path: mat.path,
          duration: mat.duration,
          type: 'video',
        })),
        audios: [], // 音频素材可以后续添加
      },
      tracks: [
        {
          type: 'video',
          name: 'main_video',
          segments: segments,
        },
      ],
    };

    const draftInfo = {
      platform: {
        os: 'mac',
        app_version: '7.8.0',
        app_source: 'lv',
        device_id: '',
        hard_disk_id: '',
        mac_address: '',
        app_id: 3704,
      },
      last_modified_platform: {
        os: 'mac',
        app_version: '7.8.0',
        app_source: 'lv',
        device_id: '',
        hard_disk_id: '',
        mac_address: '',
        app_id: 3704,
      },
    };

    const draftMetaInfo = {
      draft_name: draftName,
      draft_fold_path: tempDir,
      draft_root_path: path.dirname(tempDir),
      tm_draft_create: nowUs,
      tm_draft_modified: nowUs,
      tm_duration: totalDuration,
      draft_materials: [
        { type: 0, value: [] },
        { type: 1, value: [] },
        { type: 2, value: [] },
        { type: 3, value: [] },
        { type: 6, value: [] },
        { type: 7, value: [] },
        { type: 8, value: [] },
      ],
    };

    // 写入文件
    await fs.promises.writeFile(
      path.join(tempDir, 'draft_content.json'),
      JSON.stringify(draftContent, null, 2),
      'utf-8',
    );
    await fs.promises.writeFile(
      path.join(tempDir, 'draft_info.json'),
      JSON.stringify(draftInfo, null, 2),
      'utf-8',
    );
    await fs.promises.writeFile(
      path.join(tempDir, 'draft_meta_info.json'),
      JSON.stringify(draftMetaInfo, null, 2),
      'utf-8',
    );

    // 创建辅助文件
    await this.createScaffoldFiles(tempDir);
  }

  /**
   * 创建剪映所需的辅助文件
   */
  private async createScaffoldFiles(tempDir: string): Promise<void> {
    // draft_agency_config.json
    await fs.promises.writeFile(
      path.join(tempDir, 'draft_agency_config.json'),
      JSON.stringify(
        {
          is_auto_agency_enabled: false,
          is_auto_agency_popup: false,
          is_single_agency_mode: false,
          marterials: null,
          use_converter: false,
          video_resolution: 720,
        },
        null,
        2,
      ),
      'utf-8',
    );

    // draft_biz_config.json
    await fs.promises.writeFile(
      path.join(tempDir, 'draft_biz_config.json'),
      '',
      'utf-8',
    );

    // performance_opt_info.json
    await fs.promises.writeFile(
      path.join(tempDir, 'performance_opt_info.json'),
      JSON.stringify(
        {
          export_fps: 0,
          original_fps: 0,
          resolution: '',
        },
        null,
        2,
      ),
      'utf-8',
    );

    // timeline_layout.json
    await fs.promises.writeFile(
      path.join(tempDir, 'timeline_layout.json'),
      JSON.stringify(
        {
          enable_layout_mode: false,
          layout_list: [],
          version: '1.0.0',
        },
        null,
        2,
      ),
      'utf-8',
    );

    // draft_settings
    await fs.promises.writeFile(
      path.join(tempDir, 'draft_settings'),
      'cloud_last_modify_platform=mac\n',
      'utf-8',
    );

    // 创建必要的目录
    const subdirs = [
      'Resources',
      'adjust_mask',
      'matting',
      'qr_upload',
      'smart_crop',
      'subdraft',
    ];
    for (const subdir of subdirs) {
      await fs.promises.mkdir(path.join(tempDir, subdir), { recursive: true });
    }
  }

  /**
   * 打包为 zip
   */
  private packageAsZip(tempDir: string, name: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const output = new Writable({
        write(chunk, encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      });

      const archive = archiver('zip', { zlib: { level: 9 } });

      output.on('finish', () => {
        resolve(Buffer.concat(chunks));
      });

      archive.on('error', (err) => {
        reject(err);
      });

      archive.pipe(output);
      archive.directory(tempDir, name);
      archive.finalize();
    });
  }

  /**
   * 清理临时目录
   */
  private async cleanupTempDir(tempDir: string): Promise<void> {
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch (e) {
      console.warn(`[JianYingExport] 清理临时目录失败: ${e.message}`);
    }
  }
}
