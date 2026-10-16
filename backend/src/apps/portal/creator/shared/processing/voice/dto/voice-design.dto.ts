import {
  IsString,
  IsOptional,
  IsNotEmpty,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class VoiceDesignRequestDto {
  @ApiProperty({
    description: '唯一音色代号（speaker_id），需在火山引擎控制台购买',
    example: 'S_xxxxxxxx',
  })
  @IsString()
  @IsNotEmpty()
  speakerId: string;

  @ApiProperty({
    description: '试听文本，限制 300 字',
    example: '夜色渐浓，城市的灯火次第亮起。',
  })
  @IsString()
  @IsNotEmpty()
  text: string;

  @ApiProperty({
    description:
      '音色文本提示词，类似"女性，语速中等偏快，语调低沉有力"，限制 200 字',
    example: '年轻女性，普通话，语速中等，温柔细腻',
    required: false,
  })
  @IsString()
  @IsOptional()
  voicePrompt?: string;

  @ApiProperty({
    description: '语种：0=中文（默认），1=英文',
    example: 0,
    required: false,
  })
  @IsInt()
  @Min(0)
  @Max(1)
  @IsOptional()
  language?: number;
}

export class VoiceDesignResponseDto {
  @ApiProperty({ description: '是否成功' })
  success: boolean;

  @ApiProperty({ description: '设计后的音色ID', required: false })
  speakerId?: string;

  @ApiProperty({ description: '试听音频URL（一小时有效）', required: false })
  demoAudioUrl?: string;

  @ApiProperty({
    description:
      '状态码: 0=NotFound, 1=Training, 2=Success, 3=Failed, 4=Active',
    required: false,
  })
  status?: number;

  @ApiProperty({ description: '剩余可设计次数', required: false })
  availableTrainingTimes?: number;

  @ApiProperty({ description: '错误信息', required: false })
  error?: string;
}
