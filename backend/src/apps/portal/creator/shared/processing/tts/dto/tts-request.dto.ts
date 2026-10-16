import {
  IsString,
  IsOptional,
  IsNotEmpty,
  IsArray,
  ArrayMaxSize,
  MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class TTSGenerateRequestDto {
  @ApiProperty({
    description: '音色ID（speaker_id）',
    example: 'zh_female_vv_uranus_bigtts',
  })
  @IsString()
  @IsNotEmpty()
  speakerId: string;

  @ApiProperty({
    description: '要合成的文本',
    example: '夜色渐浓，城市的灯火次第亮起。',
  })
  @IsString()
  @IsNotEmpty()
  text: string;

  @ApiProperty({
    description: '音频格式：mp3/ogg_opus/pcm',
    example: 'mp3',
    required: false,
  })
  @IsString()
  @IsOptional()
  format?: string;

  @ApiProperty({ description: '音频采样率', example: 24000, required: false })
  @IsOptional()
  sampleRate?: number;
}

export class GenerateDialogueRequestDto {
  @ApiProperty({
    description:
      '整段剧本式提示词（Doubao-音频生成-1.0）：开头为各角色声音定义（有参考音频的角色用 @音频N 引用，N 从 1 开始按 referenceAudios 顺序），随后逐句对白（角色名用…的语气说：「台词」）。服务端会统一追加标准普通话强制指令',
    example:
      '男子1是中青年男性，嗓音低沉，浑厚，富有磁性，成熟。\n男子的声音与@音频1 完全一致。\n\n男子1用严肃且带有质问的语气说道：「钟sir，你是什么时候被收买的？」',
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(1)
  scriptPrompt: string;

  @ApiProperty({
    description:
      '参考音频 Base64 列表（最多 3 条，wav/mp3 ≤30秒）：仅用户自上传音频，与 scriptPrompt 中 @音频N 编号按顺序对应',
    type: [String],
    required: false,
  })
  @IsArray()
  @ArrayMaxSize(3)
  @IsOptional()
  referenceAudios?: string[];

  @ApiProperty({
    description: '输出音频格式（wav/mp3/pcm/ogg_opus，默认 mp3）',
    example: 'mp3',
    required: false,
  })
  @IsString()
  @IsOptional()
  format?: string;
}

export class TTSVoiceItemDto {
  @ApiProperty({ description: '音色ID' })
  speaker_id: string;

  @ApiProperty({ description: '音色名称' })
  name: string;

  @ApiProperty({ description: '分类' })
  category: string;

  @ApiProperty({ description: '支持语言' })
  language: string;

  @ApiProperty({ description: '支持方言' })
  dialect: string;

  @ApiProperty({ description: '音色特征' })
  features: string;

  @ApiProperty({ description: '性别', example: 'female' })
  gender: string;
}

export class TTSVoicesResponseDto {
  @ApiProperty({ description: '模型版本' })
  version: string;

  @ApiProperty({ description: '模型ID' })
  model: string;

  @ApiProperty({ description: '音色列表', type: [TTSVoiceItemDto] })
  voices: TTSVoiceItemDto[];
}
