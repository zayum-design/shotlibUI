import { Injectable } from '@nestjs/common';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';

export interface VoiceDesignResult {
  success: boolean;
  speakerId?: string;
  demoAudioUrl?: string;
  status?: number;
  availableTrainingTimes?: number;
  error?: string;
}

export interface VoiceDesignRequest {
  speakerId: string;
  text: string;
  voicePrompt?: string;
  language?: number;
}

/**
 * 火山引擎音色设计服务
 * 调用 openspeech.bytedance.com/api/v3/tts/voice_design API 进行音色设计
 * 文档: backend/src/apps/portal/creator/shared/providers/volcengine/doc_voice_generation_api.md
 */
@Injectable()
export class VoiceProcessingService {
  private readonly baseUrl = 'https://openspeech.bytedance.com/api/v3';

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
   * 提交音色设计任务
   * @param request 音色设计请求参数
   * @returns 设计结果，包含 demo_audio URL 和 speaker_id
   */
  async designVoice(request: VoiceDesignRequest): Promise<VoiceDesignResult> {
    if (!this.isEnabled()) {
      return {
        success: false,
        error:
          '火山引擎音色设计服务未启用（请配置 VOLCENGINE_TTS_API_KEY 或 VOLCENGINE_API_KEY）',
      };
    }

    const { speakerId, text, voicePrompt, language = 0 } = request;

    if (!speakerId || speakerId.trim().length === 0) {
      return { success: false, error: '音色代号（speaker_id）不能为空' };
    }

    if (!text || text.trim().length === 0) {
      return { success: false, error: '试听文本不能为空' };
    }

    const requestBody: Record<string, any> = {
      speaker_id: speakerId.trim(),
      text: text.trim(),
      prompt: {},
      language,
    };

    // text_prompt 和 image_prompt 不能同时为空
    if (voicePrompt && voicePrompt.trim().length > 0) {
      requestBody.prompt.text_prompt = voicePrompt.trim();
    }

    // 若 prompt 为空对象，补充一个默认 text_prompt 避免 API 报错
    if (Object.keys(requestBody.prompt).length === 0) {
      requestBody.prompt.text_prompt = '自然语速，情感丰富';
    }

    const requestId = this.generateRequestId();

    try {
      const response = await fetch(`${this.baseUrl}/tts/voice_design`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
          'X-Api-Request-Id': requestId,
        },
        body: JSON.stringify(requestBody),
      });

      const responseText = await response.text().catch(() => '');

      if (!response.ok) {
        console.error(
          `[VoiceProcessingService] 音色设计失败: HTTP ${response.status}`,
          responseText,
        );
        return {
          success: false,
          error: `音色设计请求失败: HTTP ${response.status}, 响应: ${responseText}`,
        };
      }

      const data = JSON.parse(responseText);

      const status = data.status;
      // status: 0=NotFound, 1=Training, 2=Success, 3=Failed, 4=Active
      if (status === 2 || status === 4) {
        const demoAudioUrl = data.demo_audio;
        const returnedSpeakerId = data.speaker_id;
        if (demoAudioUrl) {
          return {
            success: true,
            speakerId: returnedSpeakerId,
            demoAudioUrl,
            status,
            availableTrainingTimes: data.available_training_times,
          };
        }
        return {
          success: false,
          error: '音色设计成功但未返回音频地址',
          status,
        };
      }

      if (status === 3) {
        return {
          success: false,
          error: data.message || '音色设计失败',
          status,
        };
      }

      if (status === 1) {
        return { success: false, error: '音色正在训练中，请稍后重试', status };
      }

      return {
        success: false,
        error: data.message || `未知状态码: ${status}`,
        status,
      };
    } catch (error: any) {
      console.error('[VoiceProcessingService] 音色设计异常:', error);
      return { success: false, error: error?.message || '音色设计服务异常' };
    }
  }

  private generateRequestId(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
}
