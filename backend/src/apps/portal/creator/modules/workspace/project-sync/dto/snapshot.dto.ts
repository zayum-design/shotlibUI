import { IsString, IsOptional, IsObject, IsUUID, IsInt } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// ========== Snapshot DTOs ==========

export class CreateSnapshotDto {
  @ApiProperty({ description: '快照类型', example: 'manual', required: false })
  @IsOptional()
  @IsString()
  snapshot_type?: string;

  @ApiProperty({ description: '作用域', example: 'project', required: false })
  @IsOptional()
  @IsString()
  scope?: string;

  @ApiProperty({ description: '分集ID(分集级快照)', required: false })
  @IsOptional()
  @IsUUID()
  episode_id?: string;

  @ApiProperty({ description: '快照数据', example: {} })
  @IsObject()
  data: Record<string, any>;

  @ApiProperty({ description: '当时的版本号', required: false })
  @IsOptional()
  @IsInt()
  version?: number;

  @ApiProperty({
    description: '快照描述',
    example: '保存前自动备份',
    required: false,
  })
  @IsOptional()
  @IsString()
  description?: string;
}

// ========== Response DTOs ==========

export class SnapshotResponseDto {
  id: string;
  project_id: string;
  member_id: number;
  snapshot_type: string;
  scope: string;
  episode_id?: string;
  data: Record<string, any>;
  version?: number;
  description?: string;
  created_at: Date;
}
