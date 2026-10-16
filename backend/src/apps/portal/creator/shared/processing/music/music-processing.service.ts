import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { SunoAdapter } from '@/shared/providers/suno/suno.adapter';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import {
  CloudStorageService,
  CloudProvider,
} from '@/modules/workspace/cloud-storage.service';
import { AppConfigService } from '@/shared/config/config.service';
import {
  MusicGenerationRequest,
  MusicGenerationTask,
  GeneratedMusic,
  MusicGenerationStatus,
} from '@/shared/processing/dto/music-processing.dto';
import { PollingMode } from '@/shared/ai/domain/types/task-status.enum';

@Injectable()
export class MusicProcessingService {
  private readonly logger = new Logger(MusicProcessingService.name);

  constructor(
    private readonly sunoAdapter: SunoAdapter,
    private readonly modelConfigService: ModelConfigService,
    private readonly modelSDK: ModelSDKService,
    private readonly cloudStorageService: CloudStorageService,
    private readonly appConfigService: AppConfigService,
  ) {}

  /**
   * 根据响应 content-type 推断文件扩展名（兜底 fallback）。
   */
  private extFromContentType(contentType: string, fallback: string): string {
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('png')) return 'png';
    if (ct.includes('webp')) return 'webp';
    if (ct.includes('gif')) return 'gif';
    if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
    if (ct.includes('mpeg') || ct.includes('mp3')) return 'mp3';
    if (ct.includes('wav')) return 'wav';
    if (ct.includes('ogg')) return 'ogg';
    if (ct.includes('m4a') || ct.includes('aac')) return 'm4a';
    return fallback;
  }

  /**
   * 下载远端文件到临时路径，返回推断的扩展名。
   */
  private async downloadToFile(
    url: string,
    baseName: string,
    fallbackExt: string,
  ): Promise<string> {
    const response = await fetch(url);
    const contentType = response.headers.get('content-type') || '';
    this.logger.log(
      `[persistMusicAsset] 下载响应: HTTP ${response.status} ${response.statusText}, content-type=${contentType}, url=${url}`,
    );
    if (!response.ok) {
      throw new Error(`下载失败 HTTP ${response.status}: ${url}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    this.logger.log(
      `[persistMusicAsset] 下载完成: ${(buffer.length / 1024 / 1024).toFixed(2)}MB`,
    );
    const ext = this.extFromContentType(contentType, fallbackExt);
    fs.writeFileSync(`${baseName}.${ext}`, buffer);
    return ext;
  }

  /**
   * 下载单首音乐的音频与封面并持久化到本地/OSS（参照 mv2 compose 上传流程）。
   * OSS 失败时降级本地存储；只有下载本身失败才回退原始地址。
   */
  private async persistMusicAsset(
    audioUrl: string,
    coverUrl: string,
    memberId: number | undefined,
    projectId: string | undefined,
    audioId: string,
  ): Promise<{ audioUrl: string; coverUrl: string; localFilename: string }> {
    const fallback = { audioUrl, coverUrl, localFilename: '' };
    if (!audioUrl) return fallback;

    this.logger.log(
      `[persistMusicAsset] 开始持久化: memberId=${memberId}, projectId=${projectId}, audioId=${audioId}, audioUrl=${audioUrl}`,
    );
    const workDir = path.join(os.tmpdir(), `music-asset-${randomUUID()}`);
    try {
      fs.mkdirSync(workDir, { recursive: true });

      const uploadMode =
        this.appConfigService.get<string>('upload.mode') || 'local';
      const rawProvider =
        this.appConfigService.get<string>('upload.ossProvider') || 'aliyun';
      const provider: CloudProvider =
        rawProvider === 'amazon' ? 'amazon' : 'aliyun';
      const prefix = `uploads/ai-assets/${memberId || 'unknown'}/music/${projectId || 'unknown'}`;

      const audioExt = await this.downloadToFile(
        audioUrl,
        path.join(workDir, 'audio'),
        'mp3',
      );
      const audioKey = `${audioId}.${audioExt}`;
      const files: Array<{ localPath: string; key: string }> = [
        { localPath: path.join(workDir, `audio.${audioExt}`), key: audioKey },
      ];

      let coverKey: string | null = null;
      if (coverUrl) {
        const coverExt = await this.downloadToFile(
          coverUrl,
          path.join(workDir, 'cover'),
          'jpg',
        );
        coverKey = `${audioId}_cover.${coverExt}`;
        files.push({
          localPath: path.join(workDir, `cover.${coverExt}`),
          key: coverKey,
        });
      }

      // 本地存储（也作为 OSS 失败时的兜底）
      const saveLocal = (): { audio: string; cover: string } => {
        const targetDir = path.join(process.cwd(), prefix);
        fs.mkdirSync(targetDir, { recursive: true });
        for (const f of files) {
          fs.copyFileSync(f.localPath, path.join(targetDir, f.key));
        }
        const baseUrl =
          this.appConfigService.get<string>('upload.baseUrl') || '';
        return {
          audio: `${baseUrl}/${prefix}/${audioKey}`,
          cover: coverKey ? `${baseUrl}/${prefix}/${coverKey}` : coverUrl,
        };
      };

      let finalAudioUrl: string;
      let finalCoverUrl: string;

      if (uploadMode === 'oss') {
        try {
          const result = await this.cloudStorageService.uploadFiles(
            provider,
            prefix,
            workDir,
            files,
          );
          this.logger.log(
            `[persistMusicAsset] OSS 上传结果: uploaded=[${result.uploaded.join(',')}], failed=[${result.failed.join(',')}]`,
          );
          finalAudioUrl = this.cloudStorageService.getPublicUrl(
            provider,
            prefix,
            audioKey,
          );
          finalCoverUrl = coverKey
            ? this.cloudStorageService.getPublicUrl(provider, prefix, coverKey)
            : coverUrl;
        } catch (ossError) {
          this.logger.warn(
            `[persistMusicAsset] OSS 上传失败，降级本地存储: ${ossError instanceof Error ? ossError.message : ossError}`,
          );
          const local = saveLocal();
          finalAudioUrl = local.audio;
          finalCoverUrl = local.cover;
        }
      } else {
        const local = saveLocal();
        finalAudioUrl = local.audio;
        finalCoverUrl = local.cover;
      }

      this.logger.log(`[persistMusicAsset] 持久化成功: ${finalAudioUrl}`);
      return {
        audioUrl: finalAudioUrl,
        coverUrl: finalCoverUrl,
        localFilename: audioKey,
      };
    } catch (error) {
      this.logger.warn(
        `[persistMusicAsset] 持久化失败，回退原始地址: ${error instanceof Error ? error.message : error}`,
      );
      return fallback;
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

  /**
   * 批量持久化音乐列表的音频与封面，返回地址替换后的新列表。
   */
  async persistMusicArray(
    items: GeneratedMusic[],
    memberId?: number,
    projectId?: string,
  ): Promise<GeneratedMusic[]> {
    if (!items || items.length === 0) return items || [];
    const persisted: GeneratedMusic[] = [];
    for (const item of items) {
      const result = await this.persistMusicAsset(
        String(item.audioUrl || ''),
        String(item.coverUrl || ''),
        memberId,
        projectId,
        String(item.id || ''),
      );
      persisted.push({
        ...item,
        audioUrl: result.audioUrl,
        coverUrl: result.coverUrl,
      });
    }
    return persisted;
  }

  async generate(
    request: MusicGenerationRequest,
  ): Promise<MusicGenerationTask> {
    this.logger.log(
      `[MusicProcessingService] 开始音乐生成，使用模型: ${request.model || 'suno-v4'}`,
    );
    const response = await this.modelSDK.submit({
      modelId: 'suno',
      taskType: 'music',
      operation: 'generate',
      input: { text: request.prompt },
      parameters: {
        ...request,
        model: request.model || 'suno-v4',
      },
      options: {
        pollingMode: PollingMode.CLIENT_SIDE,
      },
    });

    this.logger.log(
      `[MusicProcessingService] modelSDK.submit 返回: success=${response.success}, data=${JSON.stringify(response.data)}, error=${JSON.stringify(response.error)}`,
    );

    if (!response.success) {
      throw new Error(response.error?.message || '音乐生成失败');
    }

    const taskId = response.data.taskId;
    if (!taskId) {
      this.logger.error(
        `[MusicProcessingService] 错误: modelSDK.submit 返回的 response.data.taskId 为空! data=${JSON.stringify(response.data)}`,
      );
      throw new Error('音乐生成失败：未返回任务ID');
    }

    const now = new Date().toISOString();
    const isAlreadyCompleted =
      !!response.data.extra?.sunoData || !!response.data.urls?.length;
    const task: MusicGenerationTask = {
      id: taskId,
      status: isAlreadyCompleted
        ? MusicGenerationStatus.COMPLETED
        : MusicGenerationStatus.GENERATING,
      request,
      progress: isAlreadyCompleted ? 100 : 0,
      createdAt: now,
      updatedAt: now,
    };

    // 优先使用 sunoData 数组（多首歌曲），回退到 urls 单首模式
    const sunoData = response.data.extra?.sunoData;
    if (Array.isArray(sunoData) && sunoData.length > 0) {
      task.result = sunoData.map((item: any) => ({
        id: item.id || taskId,
        title: item.title || response.data.extra?.title || 'AI生成音乐',
        prompt: item.prompt || request.prompt,
        style: request.style,
        mood: request.mood,
        audioUrl: item.audioUrl || item.audio_url || '',
        coverUrl:
          item.imageUrl ||
          item.image_url ||
          response.data.extra?.coverUrl ||
          '',
        duration: Math.round(item.duration || 0),
        createdAt: now,
        lyrics: request.instrumental ? undefined : response.data.extra?.lyrics,
      }));
    } else if (response.data.urls?.length) {
      // 兼容旧格式：urls 数组只有一首
      task.result = [
        {
          id: taskId,
          title: response.data.extra?.title || 'AI生成音乐',
          prompt: request.prompt,
          style: request.style,
          mood: request.mood,
          audioUrl: response.data.urls[0],
          coverUrl: response.data.extra?.coverUrl || '',
          duration: response.data.extra?.duration || 0,
          createdAt: now,
          lyrics: request.instrumental
            ? undefined
            : response.data.extra?.lyrics,
        },
      ];
    }

    this.logger.log(
      `[MusicProcessingService] 音乐生成完成: taskId=${taskId}, status=${task.status}, hasResult=${!!task.result}`,
    );
    return task;
  }

  async getTaskStatus(taskId: string): Promise<MusicGenerationTask | null> {
    const response = await this.modelSDK.query(taskId, 'suno');

    if (!response.success) {
      return null;
    }

    const now = new Date().toISOString();
    const isCompleted = response.data.status === 'completed';
    const isFailed = response.data.status === 'failed';

    const task: MusicGenerationTask = {
      id: taskId,
      status: isCompleted
        ? MusicGenerationStatus.COMPLETED
        : isFailed
          ? MusicGenerationStatus.FAILED
          : MusicGenerationStatus.GENERATING,
      request: { prompt: '' },
      progress:
        response.data.progress || (isCompleted ? 100 : isFailed ? 0 : 50),
      createdAt: now,
      updatedAt: now,
    };

    if (isCompleted) {
      const sunoData = response.data.extra?.sunoData;
      if (Array.isArray(sunoData) && sunoData.length > 0) {
        task.result = sunoData.map((item: any) => ({
          id: item.id || taskId,
          title: item.title || response.data.extra?.title || 'AI生成音乐',
          prompt: item.prompt || task.request.prompt,
          style: task.request.style,
          mood: task.request.mood,
          audioUrl: item.audioUrl || item.audio_url || '',
          coverUrl:
            item.imageUrl ||
            item.image_url ||
            response.data.extra?.coverUrl ||
            '',
          duration: Math.round(item.duration || 0),
          createdAt: now,
        }));
      } else if (response.data.urls?.length) {
        // 兼容旧格式
        task.result = [
          {
            id: taskId,
            title: response.data.extra?.title || 'AI生成音乐',
            prompt: task.request.prompt,
            style: task.request.style,
            mood: task.request.mood,
            audioUrl: response.data.urls[0],
            coverUrl: response.data.extra?.coverUrl || '',
            duration: response.data.extra?.duration || 0,
            createdAt: now,
          },
        ];
      }
    }

    return task;
  }

  async cancelTask(taskId: string): Promise<boolean> {
    return this.modelSDK.cancel(taskId, 'suno');
  }

  async getHistory(): Promise<GeneratedMusic[]> {
    return this.sunoAdapter.getHistory();
  }

  async deleteMusic(musicId: string): Promise<boolean> {
    return this.sunoAdapter.deleteMusic(musicId);
  }

  async getAvailableModels(): Promise<
    Array<{
      id: string;
      name: string;
      type: string;
      description: string;
      maxDuration: number;
      supportsLyrics: boolean;
      creditPrice: number;
    }>
  > {
    if (!this.sunoAdapter.config.enabled) {
      return [];
    }

    try {
      const variants = this.modelConfigService
        .getEnabledVariants()
        .filter((v) => v.type === 'music');
      return variants.map((v) => ({
        id: v.id,
        name: v.name,
        type: v.type,
        description: v.description,
        maxDuration: v.maxDuration || 480,
        supportsLyrics: v.supportsLyrics !== false,
        creditPrice: v.creditPrice || 0,
      }));
    } catch (error: any) {
      this.logger.warn(`读取模型配置失败，使用默认模型列表: ${error.message}`);
      return [
        {
          id: 'V4',
          name: 'V4',
          type: 'music',
          description: '改进的人声质量，最长4分钟',
          maxDuration: 240,
          supportsLyrics: true,
          creditPrice: 100,
        },
        {
          id: 'V4_5',
          name: 'V4.5',
          type: 'music',
          description: '更智能的提示词，最长8分钟',
          maxDuration: 480,
          supportsLyrics: true,
          creditPrice: 100,
        },
        {
          id: 'V4_5PLUS',
          name: 'V4.5+',
          type: 'music',
          description: '音色更丰富，最长8分钟',
          maxDuration: 480,
          supportsLyrics: true,
          creditPrice: 150,
        },
        {
          id: 'V4_5ALL',
          name: 'V4.5-all',
          type: 'music',
          description: '更好的歌曲结构，最长8分钟',
          maxDuration: 480,
          supportsLyrics: true,
          creditPrice: 100,
        },
        {
          id: 'V5',
          name: 'V5',
          type: 'music',
          description: '更卓越的音乐表现力',
          maxDuration: 480,
          supportsLyrics: true,
          creditPrice: 200,
        },
        {
          id: 'V5_5',
          name: 'V5.5',
          type: 'music',
          description: 'Unleash Your Voice',
          maxDuration: 480,
          supportsLyrics: true,
          creditPrice: 200,
        },
      ];
    }
  }

  isEnabled(): boolean {
    return this.sunoAdapter.config.enabled;
  }

  async queryExternalApiRaw(taskId: string): Promise<any> {
    return this.sunoAdapter.queryRaw(taskId);
  }

  async getTimestampedLyrics(taskId: string, audioId: string): Promise<any> {
    return this.sunoAdapter.getTimestampedLyrics(taskId, audioId);
  }
}
