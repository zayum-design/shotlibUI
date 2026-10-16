import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsOptional } from 'class-validator';

/**
 * 场景信息 DTO（包含图片）
 */
export class SceneInfoDto {
  @ApiProperty({ example: 'scene-123', description: '场景ID' })
  @IsString()
  id: string;

  @ApiProperty({ example: '咖啡馆', description: '场景名称' })
  @IsString()
  name: string;

  @ApiProperty({
    example: '繁华都市的咖啡馆',
    description: '场景描述',
    required: false,
  })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({
    example: 'https://example.com/scene.jpg',
    description: '场景图片URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  imageUrl?: string;
}
