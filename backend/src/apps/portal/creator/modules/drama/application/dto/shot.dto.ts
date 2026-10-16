import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNumber, IsOptional } from 'class-validator';

/**
 * 分镜 DTO
 */
export class ShotDto {
  @ApiProperty({ example: 'shot-123', description: '分镜ID' })
  @IsString()
  id: string;

  @ApiProperty({
    example: 5,
    description: '时长（秒），上限随片段时长配置（15/30）',
  })
  @IsNumber()
  duration: number;

  @ApiProperty({
    example: ['static', 'push_in'],
    description: '运镜方式数组',
    type: [String],
  })
  cameraMovements: string[];

  @ApiProperty({ example: 'medium', description: '镜头类型' })
  @IsString()
  shotType: string;

  @ApiProperty({ example: 'eye_level', description: '摄像机角度' })
  @IsString()
  cameraAngle: string;

  @ApiProperty({ example: 'natural', description: '灯光设定' })
  @IsString()
  lighting: string;

  @ApiProperty({ example: 'bright', description: '氛围' })
  @IsString()
  mood: string;

  @ApiProperty({
    example:
      '@<role character-id="char-123">林薇</role>走进#<scene scene-id="scene-123">豪华酒店</scene>...',
    description: '分镜提示词（已替换标记），对白内容已嵌入其中',
  })
  @IsString()
  prompt: string;

  @ApiProperty({
    example: '林薇走进豪华酒店...',
    description: '原始分镜提示词（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawPrompt?: string;

  @ApiProperty({
    example:
      '@<role character-id="char-123">林薇</role>站在#<scene scene-id="scene-123">场景中央</scene>...',
    description: '分镜参考图提示词（已替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  referencePrompt?: string;

  @ApiProperty({
    example: '林薇站在场景中央...',
    description: '原始分镜参考图提示词（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawReferencePrompt?: string;
}
