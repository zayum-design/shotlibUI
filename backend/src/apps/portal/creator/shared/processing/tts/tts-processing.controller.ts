import { Controller, Get, Post, Param, Query, Body, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '@core/common/decorators/public.decorator';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { TTSProcessingService } from './tts-processing.service';
import {
  TTSGenerateRequestDto,
  TTSVoicesResponseDto,
  GenerateDialogueRequestDto,
} from './dto/tts-request.dto';

/** 豆包音频生成 1.0 积分计费变体（volcengine/model.json） */
const DIALOGUE_AUDIO_VARIANT_ID = 'seed-audio-1.0';

@Controller('api/creator/tts')
@ApiTags('tts')
export class TTSProcessingController {
  constructor(
    private readonly ttsProcessingService: TTSProcessingService,
    private readonly costPolicy: CostPolicy,
  ) {}

  @Get('voices')
  @ApiOperation({
    summary: '获取 TTS 音色列表',
    description:
      '返回豆包语音合成模型 2.0 的全部音色列表，支持按分类和语言筛选',
  })
  @ApiQuery({
    name: 'category',
    required: false,
    description: '按分类筛选，如：通用场景、角色扮演、视频配音',
  })
  @ApiQuery({
    name: 'language',
    required: false,
    description: '按语言筛选，如：中文、英文',
  })
  @ApiResponse({
    status: 200,
    description: '音色列表',
    type: TTSVoicesResponseDto,
  })
  getVoices(
    @Query('category') category?: string,
    @Query('language') language?: string,
  ): { success: boolean; data: TTSVoicesResponseDto } {
    const data = this.ttsProcessingService.getVoices(category, language);
    return { success: true, data };
  }

  @Get('preview/:speakerId')
  @Public()
  @ApiOperation({
    summary: '获取音色预览音频',
    description:
      '返回指定音色的预览音频文件（MP3），如不存在则自动调用 TTS API 生成并缓存',
  })
  @ApiResponse({ status: 200, description: '音频流 (audio/mpeg)' })
  @ApiResponse({ status: 404, description: '音色不存在或生成失败' })
  async getPreview(
    @Param('speakerId') speakerId: string,
    @Res() res: Response,
  ): Promise<void> {
    // 验证 speakerId 有效性
    const voice = this.ttsProcessingService.getVoiceBySpeakerId(speakerId);
    if (!voice) {
      res.status(404).type('text/plain').send('音色不存在');
      return;
    }

    const result =
      await this.ttsProcessingService.getOrGeneratePreview(speakerId);
    if (!result.success || !result.filePath) {
      const isAuthError =
        result.error?.includes('API Key 无效') ||
        result.error?.includes('未授权');
      res
        .status(isAuthError ? 400 : 500)
        .type('text/plain')
        .send(result.error || '预览音频生成失败');
      return;
    }

    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Disposition': `inline; filename="${speakerId}.mp3"`,
    });
    res.sendFile(result.filePath);
  }

  @Post('generate')
  @ApiOperation({
    summary: '生成 TTS 音频',
    description: '为指定文本和音色生成 TTS 音频，返回音频 Buffer',
  })
  @ApiResponse({ status: 200, description: '生成的音频数据（base64）' })
  async generateTTS(@Body() dto: TTSGenerateRequestDto): Promise<{
    success: boolean;
    data?: { audioBase64: string; format: string; usage?: any };
    error?: string;
  }> {
    const result = await this.ttsProcessingService.generateTTS(
      dto.speakerId,
      dto.text,
      dto.format || 'mp3',
      dto.sampleRate || 24000,
    );

    if (!result.success || !result.audioBuffer) {
      return { success: false, error: result.error || '生成失败' };
    }

    return {
      success: true,
      data: {
        audioBase64: result.audioBuffer.toString('base64'),
        format: dto.format || 'mp3',
        usage: result.usage,
      },
    };
  }

  @Post('generate-dialogue')
  @ApiOperation({
    summary: '整段生成剧本对白音频',
    description:
      '将完整剧本式提示词（角色声音定义 + 逐句对白）一次性交给 Doubao-音频生成-1.0（seed-audio-1.0），' +
      '生成整段多角色对白音频（单次最长 120 秒）。参考音频仅支持用户自上传音频（最多 3 条），' +
      '在提示词中以 @音频N 引用，与 referenceAudios 顺序对应。服务端统一强制标准普通话。' +
      '计费：12积分/分钟（官方 1 元/分钟 + 15%），不足 1 分钟按 1 分钟计，生成成功后扣减',
  })
  @ApiResponse({ status: 200, description: '生成的整段音频数据（base64）' })
  async generateDialogue(
    @Body() dto: GenerateDialogueRequestDto,
    @CurrentUser('id') memberId: number,
  ): Promise<{
    success: boolean;
    data?: { audioBase64: string; format: string; usage?: any };
    error?: string;
  }> {
    const result = await this.ttsProcessingService.generateDialogueScript(
      dto.scriptPrompt,
      dto.referenceAudios || [],
      dto.format || 'mp3',
    );

    if (!result.success || !result.audioBuffer) {
      return { success: false, error: result.error || '生成失败' };
    }

    // 按分钟计费：官方按生成音频分钟数计价，向上取整且不足 1 分钟按 1 分钟；
    // 扣费失败不阻断返回（与剧本类任务一致，尽力扣减）
    const minutes = Math.max(1, Math.ceil((result.durationSeconds || 0) / 60));
    if (memberId) {
      try {
        await this.costPolicy.deduct({
          userId: memberId,
          provider: 'volcengine',
          variantId: DIALOGUE_AUDIO_VARIANT_ID,
          taskId: `dialogue-audio-${Date.now()}`,
          taskType: 'dialogue-audio',
          extra: { quantity: minutes },
        });
      } catch (creditError: any) {
        console.error(
          `[TTSProcessingController] dialogue-audio 积分扣减失败: ${creditError?.message}`,
        );
      }
    }

    return {
      success: true,
      data: {
        audioBase64: result.audioBuffer.toString('base64'),
        format: dto.format || 'mp3',
      },
    };
  }
}
