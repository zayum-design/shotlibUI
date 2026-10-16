import {
  IsString,
  IsOptional,
  IsObject,
  IsInt,
  IsUUID,
  IsBoolean,
  IsIn,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';

// ========== Project DTOs ==========

export class CreateProjectDto {
  @ApiProperty({
    description: '项目ID',
    example: '693698f4-b21b-4def-ba1f-f23ff2ab8106',
  })
  @IsUUID()
  id: string;

  @ApiProperty({ description: '项目名称', example: '我的短剧项目' })
  @IsString()
  name: string;

  @ApiProperty({ description: '项目分类', example: 'drama' })
  @IsString()
  category: string;

  @ApiProperty({ description: '项目类型', example: 'script', required: false })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiProperty({ description: '视频比例', example: '16:9', required: false })
  @IsOptional()
  @IsString()
  aspect_ratio?: string;

  @ApiProperty({ description: '项目描述', example: '', required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ description: '项目封面URL', example: '', required: false })
  @IsOptional()
  @IsString()
  cover_url?: string;
}

export class UpdateProjectDto {
  @ApiProperty({ description: '项目名称', required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ description: '视频比例', required: false })
  @IsOptional()
  @IsString()
  aspect_ratio?: string;

  @ApiProperty({ description: '项目描述', required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ description: '项目封面URL', required: false })
  @IsOptional()
  @IsString()
  cover_url?: string;

  @ApiProperty({ description: '项目状态', example: 'active', required: false })
  @IsOptional()
  @IsString()
  status?: string;
}

export class GetProjectsQueryDto {
  @ApiProperty({
    description: '项目状态过滤: active=正常列表, trashed=回收站',
    example: 'active',
    required: false,
  })
  @IsOptional()
  @IsString()
  @IsIn(['active', 'trashed'])
  status?: string;

  @ApiProperty({ description: '页码', example: 1, required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  page?: number;

  @ApiProperty({ description: '每页数量', example: 20, required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  pageSize?: number;
}

// ========== Project Data DTOs ==========

export class SaveProjectDataDto {
  @ApiProperty({ description: '数据分类', example: 'drama' })
  @IsString()
  category: string;

  @ApiProperty({ description: '创作数据', example: {} })
  @IsObject()
  data: Record<string, any>;
}

// ========== User Preference DTOs ==========

export class SaveUserPreferenceDto {
  @ApiProperty({ description: '主题', example: 'dark', required: false })
  @IsOptional()
  @IsString()
  theme?: string;

  @ApiProperty({ description: '其他设置', example: {}, required: false })
  @IsOptional()
  @IsObject()
  settings?: Record<string, any>;

  @ApiProperty({
    description: '协议类型: drama/mv/music/novel',
    example: 'music',
    required: false,
  })
  @IsOptional()
  @IsString()
  agreement_type?: string;

  @ApiProperty({ description: '协议版本号', example: '1.0.0', required: false })
  @IsOptional()
  @IsString()
  agreement_version?: string;

  @ApiProperty({ description: '是否同意协议', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  agreement_accepted?: boolean;

  @ApiProperty({
    description: '协议签署时间',
    example: '2026-05-04T00:00:00Z',
    required: false,
  })
  @IsOptional()
  @IsString()
  agreement_signed_at?: string;
}

// ========== Agreement DTOs ==========

export class CreateAgreementDto {
  @ApiProperty({
    description: '协议类型: drama/mv/music/novel',
    example: 'music',
  })
  @IsString()
  agreement_type: string;

  @ApiProperty({ description: '协议版本号', example: '1.0.0' })
  @IsString()
  agreement_version: string;

  @ApiProperty({ description: '协议内容', example: '协议正文...' })
  @IsString()
  content: string;
}

export class UpdateAgreementDto {
  @ApiProperty({
    description: '协议内容',
    example: '协议正文...',
    required: false,
  })
  @IsOptional()
  @IsString()
  content?: string;
}

export class AgreementResponseDto {
  id: string;
  agreement_type: string;
  agreement_version: string;
  content: string;
  created_at: Date;
  updated_at: Date;
}

// ========== Response DTOs ==========

export class ProjectResponseDto {
  id: string;
  member_id: number;
  name: string;
  category: string;
  type?: string;
  aspect_ratio?: string;
  deleted_at?: Date | null;
  episode_count: number;
  total_duration: number;
  cover_url?: string;
  description?: string;
  created_at: Date;
  updated_at: Date;
}

export class ProjectDataResponseDto {
  id: string;
  project_id: string;
  member_id: number;
  category: string;
  data: Record<string, any>;
  version: number;
  edit_count: number;
  last_editor_id?: number;
  data_size: number;
  updated_at: Date;
}

export class UserPreferenceResponseDto {
  id: string;
  member_id: number;
  theme: string;
  settings: Record<string, any>;
  version: number;
  edit_count: number;
  updated_at: Date;
}
