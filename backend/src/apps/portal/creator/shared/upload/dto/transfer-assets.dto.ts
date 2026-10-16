import { ApiProperty } from '@nestjs/swagger';
import {
  IsArray,
  IsString,
  IsNotEmpty,
  IsOptional,
  IsInt,
  ArrayMaxSize,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class TransferAssetItemDto {
  @ApiProperty({
    example:
      'https://xxx.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/2/drama/2eabfa30-xxxx/image/ai_1789207693781_5b5244.jpg',
    description: '待转存的源附件 URL（须为本平台 OSS 的 ai-assets 公有地址）',
  })
  @IsString()
  @IsNotEmpty()
  url: string;

  @ApiProperty({ example: 'character_image', description: '资产类型（character_image/scene_image/prop_image 等）' })
  @IsString()
  @IsNotEmpty()
  assetType: string;

  @ApiProperty({ example: 1, description: '所属分集号（默认 1）', required: false })
  @IsOptional()
  @IsInt()
  episodeNumber?: number;

  @ApiProperty({ description: '资产元数据（角色/场景/道具信息，随 image_asset 行保存）', required: false })
  @IsOptional()
  metadata?: Record<string, any>;
}

export class TransferAssetsRequestDto {
  @ApiProperty({ example: '2eabfa30-3a7e-469c-99cf-d99b463fa618', description: '目标项目ID（转存后附件归属该项目）' })
  @IsString()
  @IsNotEmpty()
  projectId: string;

  @ApiProperty({ example: 'drama', description: '项目类型（默认 drama）', required: false })
  @IsOptional()
  @IsString()
  projectType?: string;

  @ApiProperty({ type: () => TransferAssetItemDto, isArray: true, description: '待转存附件列表（≤200 条）' })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TransferAssetItemDto)
  assets: TransferAssetItemDto[];
}
