import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';

export interface TTSVoiceItem {
  speaker_id: string;
  name: string;
  category: string;
  language: string;
  dialect: string;
  features: string;
  gender: string;
}

export interface TTSVoicesData {
  version: string;
  model: string;
  voices: TTSVoiceItem[];
}

export interface TTSGenerateResult {
  success: boolean;
  audioBuffer?: Buffer;
  error?: string;
  usage?: { text_words?: number };
  /** 生成音频时长（秒，取计费用 original_duration），供按分钟计费 */
  durationSeconds?: number;
}

/**
 * 火山引擎 TTS 语音合成服务
 * 调用 openspeech.bytedance.com/api/v3/tts/unidirectional API 进行语音合成
 * 文档: backend/src/apps/portal/creator/shared/providers/volcengine/doc_tts_generation_api.md
 */
@Injectable()
export class TTSProcessingService {
  private readonly baseUrl = 'https://openspeech.bytedance.com/api/v3';
  private readonly resourceId = 'seed-tts-2.0';
  private readonly previewText = '你好，欢迎来到ShotLib AI创作者平台。';
  private readonly previewVersion = 'v2';
  private voicesData: TTSVoicesData | null = null;

  /**
   * API Key(SaaS 模式感知,getter 每次现取):
   * 优先专门的 TTS Key、回退通用火山引擎 Key(优先级与原实现一致);
   * 有会员上下文时用该会员自备的 Key(严格自备),无上下文回退 process.env。
   * 服务是单例,禁止构造函数缓存(并发请求会串凭据)。
   */
  private get apiKey(): string {
    return (
      getMemberEnvValue('VOLCENGINE_TTS_API_KEY') ||
      getMemberEnvValue('VOLCENGINE_API_KEY') ||
      ''
    ).trim();
  }

  isEnabled(): boolean {
    return !!this.apiKey;
  }

  /**
   * 查找 providers 目录下的 TTS 资源路径
   */
  private findTTSResource(resourceName: string): string | null {
    const providersDirs = [
      path.join(__dirname, '..', '..', '..', 'providers'),
      path.join(
        process.cwd(),
        'src',
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
      ),
      path.join(
        process.cwd(),
        'dist',
        'src',
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
      ),
      path.join(
        process.cwd(),
        'dist',
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
      ),
      path.join(
        process.cwd(),
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
      ),
    ];

    for (const providersDir of providersDirs) {
      if (!fs.existsSync(providersDir)) continue;
      const entries = fs.readdirSync(providersDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const resourcePath = path.join(
          providersDir,
          entry.name,
          'tts',
          resourceName,
        );
        if (fs.existsSync(resourcePath)) {
          return resourcePath;
        }
      }
    }
    return null;
  }

  /**
   * 获取 voices.json 的可用路径
   */
  private getVoicesJsonPath(): string | null {
    return this.findTTSResource('voices.json');
  }

  /**
   * 获取预览音频目录路径
   */
  private getPreviewDirPath(): string | null {
    const previewPath = this.findTTSResource('previews');
    if (previewPath) {
      return previewPath;
    }

    // 如果没有找到，尝试在 providers 目录下创建默认预览目录
    const defaultDir = path.join(
      __dirname,
      '..',
      '..',
      '..',
      'providers',
      'volcengine',
      'tts',
      'previews',
    );
    try {
      fs.mkdirSync(defaultDir, { recursive: true });
      return defaultDir;
    } catch (err: any) {
      console.warn('[TTSProcessingService] 无法创建预览目录:', err.message);
      return null;
    }
  }

  /**
   * 获取预览音频文件路径
   */
  private getPreviewFilePath(speakerId: string): string | null {
    const dir = this.getPreviewDirPath();
    if (!dir) return null;
    return path.join(dir, `${speakerId}-${this.previewVersion}.mp3`);
  }

  /**
   * 读取音色列表
   */
  getVoices(category?: string, language?: string): TTSVoicesData {
    if (this.voicesData) {
      return this.filterVoices(this.voicesData, category, language);
    }

    const voicesPath = this.getVoicesJsonPath();
    if (!voicesPath) {
      return { version: '2.0', model: 'seed-tts-2.0', voices: [] };
    }

    try {
      const raw = fs.readFileSync(voicesPath, 'utf-8');
      const data = JSON.parse(raw) as TTSVoicesData;
      this.voicesData = data;
      return this.filterVoices(data, category, language);
    } catch (error: any) {
      console.error('[TTSProcessingService] 读取音色列表失败:', error.message);
      return { version: '2.0', model: 'seed-tts-2.0', voices: [] };
    }
  }

  private filterVoices(
    data: TTSVoicesData,
    category?: string,
    language?: string,
  ): TTSVoicesData {
    let voices = data.voices || [];
    if (category) {
      voices = voices.filter((v) => v.category === category);
    }
    if (language) {
      voices = voices.filter(
        (v) => v.language && v.language.includes(language),
      );
    }
    return { version: data.version, model: data.model, voices };
  }

  /**
   * 根据 speaker_id 获取音色信息
   */
  getVoiceBySpeakerId(speakerId: string): TTSVoiceItem | undefined {
    const data = this.getVoices();
    return data.voices.find((v) => v.speaker_id === speakerId);
  }

  /**
   * 调用 TTS API 生成音频
   */
  async generateTTS(
    speakerId: string,
    text: string,
    format = 'mp3',
    sampleRate = 24000,
  ): Promise<TTSGenerateResult> {
    if (!this.isEnabled()) {
      return {
        success: false,
        error:
          '火山引擎 TTS 服务未启用（请配置 VOLCENGINE_TTS_API_KEY 或 VOLCENGINE_API_KEY）',
      };
    }

    if (!speakerId || speakerId.trim().length === 0) {
      return { success: false, error: '音色ID不能为空' };
    }

    if (!text || text.trim().length === 0) {
      return { success: false, error: '合成文本不能为空' };
    }

    const requestBody = {
      user: { uid: 'creator-tts' },
      req_params: {
        text: text.trim(),
        speaker: speakerId.trim(),
        audio_params: {
          format,
          sample_rate: sampleRate,
        },
      },
    };

    const requestId = this.generateRequestId();

    try {
      const response = await fetch(`${this.baseUrl}/tts/unidirectional`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
          'X-Api-Resource-Id': this.resourceId,
          'X-Api-Request-Id': requestId,
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        console.error(
          `[TTSProcessingService] TTS 请求失败: HTTP ${response.status}`,
          errorText,
        );
        let errorMsg = `TTS 请求失败: HTTP ${response.status}`;
        if (response.status === 401) {
          errorMsg =
            '火山引擎 API Key 无效或未授权（请检查控制台是否已开通语音合成服务并获取正确的 X-Api-Key）';
        }
        try {
          const errJson = JSON.parse(errorText);
          if (errJson?.header?.message) {
            errorMsg += ` — ${errJson.header.message}`;
          } else if (errJson?.message) {
            errorMsg += ` — ${errJson.message}`;
          }
        } catch {}
        return { success: false, error: errorMsg };
      }

      // 解析 HTTP Chunked 响应
      const reader = response.body?.getReader();
      if (!reader) {
        return { success: false, error: '无法读取响应流' };
      }

      const chunks: Buffer[] = [];
      let usage: { text_words?: number } | undefined;
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          try {
            const parsed = JSON.parse(trimmed);

            // 音频数据: code === 0 且 data 为字符串
            if (parsed.code === 0 && typeof parsed.data === 'string') {
              const audioBuffer = Buffer.from(parsed.data, 'base64');
              chunks.push(audioBuffer);
            }

            // 结束标记: code === 20000000
            if (parsed.code === 20000000) {
              if (parsed.usage) {
                usage = parsed.usage;
              }
            }

            // 错误
            if (parsed.code !== 0 && parsed.code !== 20000000) {
              console.error('[TTSProcessingService] TTS 流式响应错误:', parsed);
              return {
                success: false,
                error: parsed.message || `TTS 错误码: ${parsed.code}`,
              };
            }
          } catch {
            // 非 JSON 行，忽略
          }
        }
      }

      // 处理剩余的 buffer
      if (buffer.trim()) {
        try {
          const parsed = JSON.parse(buffer.trim());
          if (parsed.code === 0 && typeof parsed.data === 'string') {
            chunks.push(Buffer.from(parsed.data, 'base64'));
          }
          if (parsed.code === 20000000 && parsed.usage) {
            usage = parsed.usage;
          }
        } catch {
          // 忽略
        }
      }

      if (chunks.length === 0) {
        return { success: false, error: '未收到音频数据' };
      }

      const audioBuffer = Buffer.concat(chunks);
      return { success: true, audioBuffer, usage };
    } catch (error: any) {
      console.error('[TTSProcessingService] TTS 合成异常:', error);
      return { success: false, error: error?.message || 'TTS 合成服务异常' };
    }
  }

  /**
   * 调用 Doubao-音频生成-1.0（seed-audio-1.0）一次性生成整段对白音频
   * 接口: POST /api/v3/tts/create（非流式，单次最长 120 秒）
   * 文档: providers/README_1026-10-06-音频生成.md（官方剧本式提示词）
   * scriptPrompt 为前端组装的完整剧本（角色声音定义 + 逐句对白；
   * 参考音频角色用 @音频N 引用，与 referenceAudios 顺序对应，仅用户自上传音频）。
   * 服务端统一追加标准普通话强制指令。
   */
  async generateDialogueScript(
    scriptPrompt: string,
    referenceAudios: string[] = [],
    format = 'mp3',
  ): Promise<TTSGenerateResult> {
    if (!this.isEnabled()) {
      return {
        success: false,
        error:
          '火山引擎 TTS 服务未启用（请配置 VOLCENGINE_TTS_API_KEY 或 VOLCENGINE_API_KEY）',
      };
    }

    if (!scriptPrompt || scriptPrompt.trim().length === 0) {
      return { success: false, error: '剧本提示词不能为空' };
    }

    // 官方接口限制：最多 3 条参考音频
    if (referenceAudios.length > 3) {
      return { success: false, error: '参考音频最多支持 3 条' };
    }

    // 统一强制标准普通话，禁止模型自行演绎方言
    const textPrompt = `${scriptPrompt.trim()}\n\n（本段所有对白均使用标准普通话，不得使用方言。）`;

    const requestBody: Record<string, unknown> = {
      model: 'seed-audio-1.0',
      text_prompt: textPrompt,
      audio_config: { format },
    };
    if (referenceAudios.length > 0) {
      requestBody.references = referenceAudios.map((audio) => ({
        audio_data: audio,
      }));
    }

    try {
      const response = await fetch(`${this.baseUrl}/tts/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
          'X-Api-Request-Id': this.generateRequestId(),
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        console.error(
          `[TTSProcessingService] 音频生成请求失败: HTTP ${response.status}`,
          errorText,
        );
        let errorMsg = `音频生成请求失败: HTTP ${response.status}`;
        if (response.status === 401) {
          errorMsg =
            '火山引擎 API Key 无效或未授权（请检查控制台是否已开通音频生成服务并获取正确的 X-Api-Key）';
        } else if (response.status === 403) {
          // 45000030: 账号未开通音频生成资源（seed-audio-1.0 需在控制台单独开通）
          errorMsg =
            'Doubao-音频生成-1.0 服务未开通（volc.service_type.10074 未授权），请在火山引擎控制台开通「音频生成」服务后重试';
        }
        try {
          const errJson = JSON.parse(errorText);
          if (errJson?.message && response.status !== 403) {
            errorMsg += ` — ${errJson.message}`;
          }
        } catch {}
        return { success: false, error: errorMsg };
      }

      const result = await response.json();
      // 成功时响应体携带 base64 音频（audio）；失败时按 code/message 报错
      if (!result?.audio) {
        console.error(
          '[TTSProcessingService] 音频生成返回无音频数据:',
          result,
        );
        return {
          success: false,
          error:
            result?.message || `音频生成错误码: ${result?.code ?? '未知'}`,
        };
      }

      const audioBuffer = Buffer.from(result.audio, 'base64');
      return {
        success: true,
        audioBuffer,
        // original_duration 为计费依据（秒）；缺失时按 0，由调用方兜底至少 1 分钟
        durationSeconds:
          typeof result.original_duration === 'number' ? result.original_duration : 0,
      };
    } catch (error: any) {
      console.error('[TTSProcessingService] 音频生成异常:', error);
      return { success: false, error: error?.message || '音频生成服务异常' };
    }
  }

  /**
   * 获取或生成预览音频
   * 如果预览文件已存在，直接返回文件路径；否则调用 TTS API 生成并缓存
   */
  async getOrGeneratePreview(
    speakerId: string,
  ): Promise<{ success: boolean; filePath?: string; error?: string }> {
    const filePath = this.getPreviewFilePath(speakerId);
    if (!filePath) {
      return { success: false, error: '无法确定预览文件路径' };
    }

    // 检查缓存是否存在
    if (fs.existsSync(filePath)) {
      return { success: true, filePath };
    }

    // 不存在则生成
    const result = await this.generateTTS(
      speakerId,
      this.previewText,
      'mp3',
      24000,
    );
    if (!result.success || !result.audioBuffer) {
      return { success: false, error: result.error || '预览音频生成失败' };
    }

    try {
      fs.writeFileSync(filePath, result.audioBuffer);
      console.log(`[TTSProcessingService] 预览音频已生成并缓存: ${filePath}`);
      return { success: true, filePath };
    } catch (error: any) {
      console.error('[TTSProcessingService] 保存预览音频失败:', error.message);
      return { success: false, error: `保存预览音频失败: ${error.message}` };
    }
  }

  /**
   * 检查预览音频是否存在
   */
  previewExists(speakerId: string): boolean {
    const filePath = this.getPreviewFilePath(speakerId);
    if (!filePath) return false;
    return fs.existsSync(filePath);
  }

  private generateRequestId(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
}
