import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import { SunoAdapter } from '@/shared/providers/suno/suno.adapter';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import {
  CloudStorageService,
  CloudProvider,
} from '@/modules/workspace/application/services/cloud-storage.service';
import { AppConfigService } from '@/shared/config/config.service';
import {
  MusicGenerationRequest,
  MusicGenerationTask,
  GeneratedMusic,
  MusicGenerationStatus,
} from '@/shared/processing/dto/music-processing.dto';
import { PollingMode } from '@/shared/ai/domain/types/task-status.enum';
import { AudioQualityError, detectWhiteNoise, normalizeAudioLoudness, trimAudioTail } from './audio-quality';
import { auditAndFixTags } from './music-tags-guard';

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
    if (ct.includes('flac')) return 'flac';
    if (ct.includes('ogg') || ct.includes('opus')) return 'ogg';
    if (ct.includes('m4a') || ct.includes('aac')) return 'm4a';
    return fallback;
  }

  /**
   * 按**文件头**嗅探音频格式（比 content-type 可靠）
   *
   * 为什么需要：ComfyUI 的 /view 常返回 application/octet-stream（无类型），
   * 此时只能靠扩展名猜；而不同厂商产出的容器不同（ComfyUI ACE-Step 出 FLAC，
   * Suno 出 MP3）——若把 FLAC 内容存成 .mp3，浏览器按扩展名解码会失败。
   */
  private sniffAudioExt(buffer: Buffer): string | null {
    if (buffer.length < 4) return null;
    const head = buffer.subarray(0, 4);
    if (head.toString('latin1') === 'fLaC') return 'flac';
    if (head.toString('latin1') === 'OggS') return 'ogg';
    if (head.toString('latin1') === 'ID3') return 'mp3';
    // MP3 帧头：11 位同步位全 1（0xFF Ex/Fx）
    if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
    if (head.toString('latin1').startsWith('RIFF')) return 'wav';
    return null;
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
    // 扩展名优先级：文件头嗅探 > content-type > 调用方兜底
    const sniffed = this.sniffAudioExt(buffer);
    const ext = sniffed || this.extFromContentType(contentType, fallbackExt);
    if (sniffed && sniffed !== fallbackExt) {
      this.logger.log(
        `[persistMusicAsset] 按文件头识别音频格式为 .${sniffed}(content-type=${contentType || '空'})`,
      );
    }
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
  ): Promise<{
    audioUrl: string;
    coverUrl: string;
    localFilename: string;
    /** 有效时长（秒）——裁掉尾部无效段后的实际长度 */
    durationSec?: number;
    /** 是否裁掉了尾部无效段 */
    trimmedTail?: boolean;
    /** 质量提示（单一乐器/长延音贯穿等） */
    warning?: string;
  }> {
    const fallback = { audioUrl, coverUrl, localFilename: '' };
    if (!audioUrl) return fallback;

    this.logger.log(
      `[persistMusicAsset] 开始持久化: memberId=${memberId}, projectId=${projectId}, audioId=${audioId}, audioUrl=${audioUrl}`,
    );
    const workDir = path.join(os.tmpdir(), `music-asset-${randomUUID()}`);
    try {
      fs.mkdirSync(workDir, { recursive: true });

      // SaaS 模式感知:会员自备 UPLOAD_MODE(严格自备,未填 → 本地磁盘);无上下文回退 env
      const uploadMode = getMemberEnvValue('UPLOAD_MODE') || 'local';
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
      let localAudioPath = path.join(workDir, `audio.${audioExt}`);

      // 主音频质量自检:服务器端音乐模型部署异常时会产出恒定白噪声(听感"1 秒杂音"),
      // 这里在入库前拦下来并给出真实原因,免得用户拿到一个看似成功实则不可用的音频。
      const qc = await detectWhiteNoise(localAudioPath);
      if (qc.suspectedWhiteNoise) {
        throw new AudioQualityError(
          `音乐生成结果疑似白噪声(包络CV=${qc.envelopeCv.toFixed(3)}, 零交叉率=${qc.zcr.toFixed(2)}, ` +
            `时长=${qc.durationSec.toFixed(1)}s):服务器端音乐模型权重/节点组合无效,` +
            `请检查该实例的模型文件完整性(ACE-Step 需 DiT + 双文本编码器 + VAE 同版本)或改用其它音乐模型`,
        );
      }

      // 尾部无效段(LLM 音频码规划长度不足 → 尾部退化成无结构噪声/静音,听感"后面是忙音"):
      // 自动裁掉,只保留有音乐结构的有效部分。
      let trimmedTail = false;
      if (qc.noiseTailStartSec !== undefined && qc.noiseTailStartSec > 1) {
        const trimmedPath = path.join(workDir, `audio_trimmed.${audioExt}`);
        const ok = await trimAudioTail(
          localAudioPath,
          qc.noiseTailStartSec,
          trimmedPath,
        );
        if (ok) {
          localAudioPath = trimmedPath;
          trimmedTail = true;
          this.logger.warn(
            `[persistMusicAsset] 尾部 ${(qc.durationSec - qc.noiseTailStartSec).toFixed(1)}s 无音乐结构,已裁剪` +
              `(保留 ${qc.noiseTailStartSec.toFixed(1)}s)`,
          );
        }
      }

      // 响度归一化：ACE-Step 输出电平不稳（实测 -17dB ~ -55dB），
      // 电平过低时底噪被放大 → 听感"刺耳的沙沙声"。统一到 -14 LUFS(EBU R128)。
      const normalizedPath = path.join(workDir, `audio_norm.${audioExt}`);
      const normalized = await normalizeAudioLoudness(localAudioPath, normalizedPath);
      if (normalized) {
        localAudioPath = normalizedPath;
        this.logger.log(`[persistMusicAsset] 已做响度归一化(-14 LUFS): ${normalizedPath}`);
      }

      const files: Array<{ localPath: string; key: string }> = [
        { localPath: localAudioPath, key: audioKey },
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
        durationSec: trimmedTail ? qc.noiseTailStartSec : qc.durationSec,
        trimmedTail,
        warning: qc.sustainedTone
          ? '疑似单一乐器/长延音贯穿全曲（听感会有乐器尾音一直拖着）：' +
            '建议在提示词里写明短衰减/干混响并用多件乐器织体，或降低时长后重试'
          : undefined,
      };
    } catch (error) {
      // 质量致命错误(白噪声等)不回退原地址:结果根本不可用,必须让任务失败并暴露原因
      if (error instanceof AudioQualityError) throw error;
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
        // 裁剪后用有效时长（未裁剪则沿用原值）
        duration: result.durationSec ?? item.duration,
        ...(result.warning ? { warning: result.warning } : {}),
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
    // modelId = 选中的音乐模型**变体 id**(如 V6 / ace-step-1.5-xl-sft):
    // 由 ModelRouter 按变体路由到对应厂商适配器(公共层不感知厂商差异)。
    const modelId = request.model || 'suno';

    // ★tags 体检与修复（官方提示词规范的客户端侧兜底）：
    //   分段标签/长音词/刺耳音色/数字参数/编曲层次一律处理，末尾补发音与质感句。
    //
    //   **是否体检由变体自己声明**（各厂商在自家 model.json 里声明
    //   `supports.tags_guard`）——公共层只读声明值,不含任何厂商知识。
    //   2026-11-23 复审发现:原实现按「非 minimax」一刀切 → **Suno 等其它音乐
    //   模型的提示词被套上 ACE-Step 专属规则**(削调性名/编曲词/速度数字,还强追加
    //   ACE-Step 的「发音质感」句)→ 对 Suno 是输出回归,且违反「公共层不得承载
    //   单厂商规则」的厂商隔离铁律。
    //   MiniMax Music 3 的 caption 是结构化元信息（5 维度标签），同样不能套 ACE-Step 规则。
    // ★提示词格式与是否体检,**都由变体自己声明**(公共层零厂商知识):
    //   supports.prompt_format = 'caption' → 结构化元信息(MiniMax Music 3:
    //     5 维度标签),需做维度防呆、**不能**套 tags 体检;
    //   缺省(未声明) → 一句话流 tags(ACE-Step 系),按 supports.tags_guard 决定是否体检。
    // 2026-11-23 复审:原实现按 `/minimax/i.test(targetModel)` 硬编码厂商名,
    //   既违反厂商隔离铁律,又在 targetModel 漏传时让 MiniMax 的 caption 防呆静默失效。
    const variantSupports = this.modelConfigService.getVariantSupports(modelId) || {};
    const isCaptionFormat = variantSupports.prompt_format === 'caption';
    const needTagsGuard = variantSupports.tags_guard === true;

    // ★MiniMax caption 格式防呆（2026-11-21）：
    //   MiniMax Music 3 的 caption 必须写成结构化元信息
    //   （Global Metadata / Mood / Instruments / Vocals / Production）。
    //   若拿 ACE-Step 的「一句话流 tags」喂给它（常见原因：先用 ACE-Step 生成提示词、
    //   再切到 MiniMax 生成音乐，提示词没重新生成），模型会**丢掉乐器维度**
    //   → 输出只剩人声念白，且语义整体跑偏（实测用户反馈）。
    //   这种提示词无法自动转换（tags 里本来就没有乐器信息），只能明确报错让其重新生成。
    if (isCaptionFormat) {
      const caption = String(request.prompt || '').trim();
      const required = ['Global Metadata', 'Mood', 'Instruments', 'Vocals', 'Production'];
      const missing = required.filter((dim) => !caption.includes(`${dim}:`));
      if (missing.length > 0) {
        throw new Error(
          `提示词格式与 MiniMax Music 3 不匹配（缺少维度：${missing.join('、')}）。` +
            'MiniMax 需要结构化 caption（Global Metadata/Mood/Instruments/Vocals/Production），' +
            '请在音乐配乐弹窗里用 MiniMax 模型重新生成音乐提示词后再生成。',
        );
      }
    }

    const audit = needTagsGuard
      ? auditAndFixTags(request.prompt)
      : { tags: request.prompt, issues: [] as string[], fixed: false };
    if (audit.fixed) {
      this.logger.warn(
        `[MusicProcessingService] tags 体检修复(${audit.issues.length} 项): ${audit.issues.join('；')}`,
      );
    }

    const response = await this.modelSDK.submit({
      modelId,
      taskType: 'music',
      operation: 'generate',
      input: { text: audit.tags },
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
      // 通用分支:适配器直接给出音频地址(Suno 单曲 / ComfyUI 音频产物)
      task.result = response.data.urls.map((url: string, index: number) => ({
        id: index === 0 ? taskId : `${taskId}-${index}`,
        title: response.data.extra?.title || 'AI生成音乐',
        prompt: request.prompt,
        style: request.style,
        mood: request.mood,
        audioUrl: url,
        coverUrl: response.data.extra?.coverUrl || '',
        duration: response.data.extra?.duration || 0,
        createdAt: now,
        lyrics: request.instrumental
          ? undefined
          : response.data.extra?.lyrics,
      }));
    }

    this.logger.log(
      `[MusicProcessingService] 音乐生成完成: taskId=${taskId}, status=${task.status}, hasResult=${!!task.result}`,
    );
    return task;
  }

  async getTaskStatus(
    taskId: string,
    modelId: string = 'suno',
  ): Promise<MusicGenerationTask | null> {
    const response = await this.modelSDK.query(taskId, modelId);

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
        // 通用分支:适配器直接给出音频地址
        task.result = response.data.urls.map((url: string, index: number) => ({
          id: index === 0 ? taskId : `${taskId}-${index}`,
          title: response.data.extra?.title || 'AI生成音乐',
          prompt: task.request.prompt,
          style: task.request.style,
          mood: task.request.mood,
          audioUrl: url,
          coverUrl: response.data.extra?.coverUrl || '',
          duration: response.data.extra?.duration || 0,
          createdAt: now,
        }));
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
