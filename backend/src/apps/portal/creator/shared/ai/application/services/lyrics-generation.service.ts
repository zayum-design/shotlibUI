import { Injectable } from '@nestjs/common';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import type { LyricsGenerationOptions } from '../dto/ai-model.dto';
import { PromptLoaderService } from './prompt-loader.service';

/**
 * 歌词生成服务：用模型 SDK + 提示词加载器生成歌词
 */
@Injectable()
export class LyricsGenerationService {
  constructor(
    private readonly modelSDK: ModelSDKService,
    private readonly promptLoader: PromptLoaderService,
  ) {}

  async generateLyrics(
    modelId: string,
    options: LyricsGenerationOptions,
  ): Promise<string> {
    console.log(
      `[LyricsGenerationService] 使用模型 ${modelId} 生成歌词，描述: ${options.prompt}`,
    );

    try {
      const systemPrompt = this.buildLyricsGenerationPrompt(modelId, options);

      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: options.prompt },
        systemPrompt,
        parameters: {
          temperature: 0.8,
          maxTokens: 2000,
        },
      });

      if (!response.success) {
        throw new Error(response.error?.message || '生成歌词失败');
      }

      return response.data.content || '';
    } catch (error) {
      console.error(`[LyricsGenerationService] 生成歌词失败:`, error);
      throw new Error(
        `生成歌词失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private buildLyricsGenerationPrompt(
    modelId: string,
    options: LyricsGenerationOptions,
  ): string {
    const { prompt, style, mood } = options;

    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'music/lyrics-generation',
    );

    return this.promptLoader.renderTemplate(template, {
      prompt,
      style: style || '',
      mood: mood || '',
    });
  }
}
