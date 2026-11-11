import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional } from 'class-validator';

/**
 * 清理本项目「已废弃的旧资产文件」请求
 *
 * 用途：数据导入时按需清理本项目路径下、不再被任何库行引用的孤儿对象
 * （重复导入同一项目会不断产生未被引用的旧副本）。
 */
export class CleanupOrphanAssetsRequestDto {
  @ApiProperty({
    example: '2eabfa30-3a7e-469c-99cf-d99b463fa618',
    description: '目标项目ID（只清理该项目路径下的对象）',
  })
  @IsString()
  @IsNotEmpty()
  projectId: string;

  @ApiProperty({
    example: 'drama',
    description: '项目类型（默认 drama，决定对象路径中的类型段）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectType?: string;
}
