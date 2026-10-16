import {
  IsString,
  IsOptional,
  IsObject,
  IsInt,
  IsUUID,
  IsArray,
  Min,
  Max,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';

// ========== Episode DTOs ==========

export class CreateEpisodeDto {
  @ApiProperty({ description: '分集序号', example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  episode_number: number;

  @ApiProperty({
    description: '分集标题',
    example: '片段一：初遇',
    required: false,
  })
  @IsOptional()
  @IsString()
  title?: string;

  // 注：本 DTO 用于 CreatorEpisodeEntity（短剧场景/普通分集），
  // 该实体保留 script 字段（场景描述），与短剧分集元数据 CreatorDramaEpisodeEntity 不同。
  @ApiProperty({ description: '分集剧本', example: '', required: false })
  @IsOptional()
  @IsString()
  script?: string;

  @ApiProperty({ description: '时长(秒)', example: 0, required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  duration?: number;

  @ApiProperty({ description: '分集封面URL', example: '', required: false })
  @IsOptional()
  @IsString()
  cover_url?: string;
}

export class UpdateEpisodeDto {
  @ApiProperty({ description: '分集标题', required: false })
  @IsOptional()
  @IsString()
  title?: string;

  // 注：保留 script 字段（用于 CreatorEpisodeEntity 的场景描述）
  @ApiProperty({ description: '分集剧本', required: false })
  @IsOptional()
  @IsString()
  script?: string;

  @ApiProperty({ description: '时长(秒)', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  duration?: number;

  @ApiProperty({ description: '分集封面URL', required: false })
  @IsOptional()
  @IsString()
  cover_url?: string;

  @ApiProperty({ description: '状态', example: 'draft', required: false })
  @IsOptional()
  @IsString()
  status?: string;
}

export class SaveEpisodeDataDto {
  @ApiProperty({ description: '分集创作数据', example: {} })
  @IsObject()
  data: Record<string, any>;
}

export class BulkSaveEpisodeItemDto {
  @ApiProperty({ description: '分集ID' })
  @IsUUID()
  episode_id: string;

  @ApiProperty({ description: '分集创作数据', example: {} })
  @IsObject()
  data: Record<string, any>;
}

export class BulkSaveEpisodesDto {
  @ApiProperty({
    description: '批量保存的分集列表',
    type: [BulkSaveEpisodeItemDto],
  })
  @IsArray()
  episodes: BulkSaveEpisodeItemDto[];
}

export class ReorderEpisodesDto {
  @ApiProperty({ description: '分集ID排序列表', example: ['uuid1', 'uuid2'] })
  @IsArray()
  @IsUUID('all', { each: true })
  episode_ids: string[];
}

// ========== Response DTOs ==========

export class EpisodeResponseDto {
  id: string;
  project_id: string;
  member_id: number;
  episode_number: number;
  title?: string;
  status: string;
  // 注：script 已迁移到 creator_drama_project_assets(category='script')，不在返回字段中
  duration: number;
  cover_url?: string;
  generation_job_id?: string;
  created_at: Date;
  updated_at: Date;
}

export class EpisodeDataResponseDto {
  id: string;
  episode_id: string;
  project_id: string;
  member_id: number;
  data: Record<string, any>;
  version: number;
  edit_count: number;
  last_editor_id?: number;
  data_size: number;
  updated_at: Date;
}
