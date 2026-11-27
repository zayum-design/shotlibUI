import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { extname } from 'path';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiConsumes,
} from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectEditLockGuard } from '../guards/project-edit-lock.guard';
import { ImageAssetService } from '@/shared/upload/image-asset.service';
import { UploadService } from '@/shared/upload/upload.service';

@ApiTags('image-assets')
@ApiBearerAuth()
@Controller('api/creator')
@UseGuards(ProjectEditLockGuard)
export class ImageAssetController {
  constructor(
    private readonly imageAssetService: ImageAssetService,
    private readonly uploadService: UploadService,
  ) {}

  @Post('projects/:id/image-assets/upload')
  @ApiOperation({ summary: '上传图片并创建图片资产' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      // multer 的 storage 策略在类定义时定死(框架限制),只能走 env 口径;
      // SaaS 模式下会员自备 UPLOAD_MODE 与 env 不一致时,下游写入按 buffer/path
      // 双分支自适应(功能不受影响,仅落盘介质不同)
      storage:
        process.env.UPLOAD_MODE === 'oss'
          ? memoryStorage()
          : diskStorage({
              destination: './uploads/temp',
              filename: (_req, file, cb) => {
                const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
                cb(null, `${uniqueSuffix}${extname(file.originalname)}`);
              },
            }),
      limits: { fileSize: 50 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowedMimes = [
          'image/jpeg',
          'image/png',
          'image/gif',
          'image/webp',
        ];
        if (allowedMimes.includes(file.mimetype)) {
          cb(null, true);
        } else {
          cb(new Error(`不支持的文件类型: ${file.mimetype}`), false);
        }
      },
    }),
  )
  async uploadImageAsset(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('episode_number') episode_number?: string,
    @Body('asset_type') asset_type?: string,
    @Body('metadata') metadataRaw?: string,
  ) {
    if (!file) {
      throw new BadRequestException('请选择文件');
    }

    const { url, filename } = await this.uploadService.upload(
      file,
      'image-assets',
      asset_type || 'image',
      memberId,
    );

    const metadata = metadataRaw ? JSON.parse(metadataRaw) : {};
    const asset = await this.imageAssetService.createFromUrl(
      memberId,
      projectId,
      url,
      {
        asset_type: asset_type || 'character_image',
        episode_number:
          episode_number !== undefined && episode_number !== ''
            ? Number(episode_number)
            : 0,
        source: 'upload',
        metadata,
      },
    );

    return {
      success: true,
      data: { assetId: asset.id, url, filename },
    };
  }

  @Post('projects/:id/image-assets')
  @ApiOperation({ summary: '创建图片资产（支持单条或批量）' })
  async createImageAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body()
    body: {
      assets: Array<{
        episode_number?: number;
        asset_type: string;
        original_url: string;
        thumbnail_url?: string;
        source?: string;
        metadata?: Record<string, any>;
      }>;
    },
  ) {
    const dtos = (body.assets || []).map((asset) => ({
      ...asset,
      project_id: projectId,
      member_id: memberId,
    }));
    const result = await this.imageAssetService.createImageAssets(
      memberId,
      dtos,
    );
    return { success: true, data: result };
  }

  @Post('projects/:id/image-assets/resolve')
  @ApiOperation({ summary: '根据 assetId 批量解析图片 URL' })
  async resolveImageAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() body: { asset_ids: string[] },
  ) {
    const map = await this.imageAssetService.resolveImageAssets(
      memberId,
      projectId,
      body.asset_ids || [],
    );
    return { success: true, data: map };
  }

  @Get('projects/:id/image-assets')
  @ApiOperation({ summary: '列出项目图片资产' })
  async listImageAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query('episode_number') episode_number?: string,
    @Query('asset_type') asset_type?: string,
  ) {
    const filters: { episode_number?: number; asset_type?: string } = {};
    if (episode_number !== undefined && episode_number !== '') {
      const num = Number(episode_number);
      if (!Number.isNaN(num)) filters.episode_number = num;
    }
    if (asset_type) filters.asset_type = asset_type;
    const result = await this.imageAssetService.listImageAssets(
      memberId,
      projectId,
      filters,
    );
    return { success: true, data: result };
  }

  @Put('projects/:id/image-assets/:assetKey/data')
  @ApiOperation({
    summary: '合并 patch 到指定图片资产的 data（通用，厂商无关）',
  })
  async patchImageAssetData(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Param('assetKey') assetKey: string,
    @Body() body: { patch: Record<string, any> },
  ) {
    const ok = await this.imageAssetService.patchImageAssetData(
      memberId,
      projectId,
      assetKey,
      body?.patch || {},
    );
    // 统一 {success, data} 结构：updated 放在 data 内，前端 unpack 才能正确解析
    return { success: true, data: { updated: ok } };
  }
}
