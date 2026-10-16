import {
  IsString,
  IsOptional,
  IsObject,
  IsUUID,
  IsArray,
  IsNumber,
  ValidateNested,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';

/**
 * 单个项目资产项（用于 character / scene 等按行存储的资产）
 */
export class ProjectAssetItemDto {
  @ApiProperty({
    description: '资产行 id，前端预生成 UUID',
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  })
  @IsUUID()
  id: string;

  @ApiProperty({ description: '数据分类', example: 'character' })
  @IsString()
  category: string;

  @ApiProperty({
    description: '资产唯一键（character/scene 使用 Character.id / Scene.id）',
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  })
  @IsString()
  asset_key: string;

  @ApiProperty({
    description: '分集序号，0 表示项目级资产',
    example: 0,
    required: false,
  })
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  episode_number?: number;

  @ApiProperty({ description: '资产数据', example: {} })
  @IsObject()
  data: Record<string, any>;
}

/**
 * 批量保存/更新项目资产请求
 */
export class BulkSaveProjectAssetsDto {
  @ApiProperty({ description: '资产项列表', type: () => ProjectAssetItemDto, isArray: true })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProjectAssetItemDto)
  assets: ProjectAssetItemDto[];
}

/**
 * 批量查询项目资产请求参数
 */
export class ListProjectAssetsQueryDto {
  @ApiProperty({
    description: '分类列表，逗号分隔，如 character,scene',
    required: false,
  })
  @IsOptional()
  @IsString()
  categories?: string;

  @ApiProperty({ description: '分集序号', required: false })
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  episode_number?: number;
}
