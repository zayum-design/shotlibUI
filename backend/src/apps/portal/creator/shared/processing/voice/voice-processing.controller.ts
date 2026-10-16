import { Body, Controller, Post } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import {
  VoiceDesignRequestDto,
  VoiceDesignResponseDto,
} from './dto/voice-design.dto';
import { VoiceProcessingService } from './voice-processing.service';

@Controller('api/creator/voice')
@ApiTags('voice')
export class VoiceProcessingController {
  constructor(
    private readonly voiceProcessingService: VoiceProcessingService,
  ) {}

  @Post('design')
  @ApiOperation({
    summary: '音色设计',
    description: '基于描述文本生成角色音色，返回试听音频URL',
  })
  @ApiResponse({
    status: 200,
    description: '音色设计结果',
    type: VoiceDesignResponseDto,
  })
  async designVoice(
    @CurrentUser('id') userId: number,
    @Body() dto: VoiceDesignRequestDto,
  ): Promise<{ success: boolean; data: VoiceDesignResponseDto }> {
    const result = await this.voiceProcessingService.designVoice({
      speakerId: dto.speakerId,
      text: dto.text,
      voicePrompt: dto.voicePrompt,
      language: dto.language,
    });
    return { success: true, data: result };
  }
}
