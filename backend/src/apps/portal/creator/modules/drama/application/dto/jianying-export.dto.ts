import {
  IsOptional,
  IsBoolean,
  IsEnum,
  IsArray,
  IsString,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ExportJianYingDto {
  @ApiPropertyOptional({
    description: '是否提取音频轨道（默认 true）',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  includeAudio?: boolean = true;

  @ApiPropertyOptional({
    description: '导出格式（默认 zip）',
    enum: ['zip', 'directory'],
    default: 'zip',
  })
  @IsOptional()
  @IsEnum(['zip', 'directory'])
  format?: 'zip' | 'directory' = 'zip';

  @ApiPropertyOptional({
    description: '视频 URL 列表',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  videoUrls?: string[];
}
