import {
  Controller,
  Post,
  UseInterceptors,
  UploadedFile,
  Body,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { extname } from 'path';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { CreatorAwareJwtAuthGuard } from '@/guards/creator-aware-jwt-auth.guard';
import { UploadService } from './upload.service';
import { AiAssetProxyService } from './ai-asset-proxy.service';
import {
  TransferAssetsRequestDto,
  TransferAssetItemDto,
} from './dto/transfer-assets.dto';

@ApiTags('upload')
@Controller('api/creator')
@UseGuards(CreatorAwareJwtAuthGuard)
export class UploadController {
  constructor(
    private readonly uploadService: UploadService,
    private readonly aiAssetProxyService: AiAssetProxyService,
  ) {}

  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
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
      limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
      fileFilter: (_req, file, cb) => {
        // 允许图片、音频、视频
        const allowedMimes = [
          'image/jpeg',
          'image/png',
          'image/gif',
          'image/webp',
          'audio/mpeg',
          'audio/mp3',
          'audio/wav',
          'audio/x-wav',
          'audio/wave',
          'audio/ogg',
          'audio/aac',
          'audio/mp4',
          'audio/x-m4a',
          'video/mp4',
          'video/webm',
          'video/quicktime',
        ];
        if (allowedMimes.includes(file.mimetype)) {
          cb(null, true);
        } else {
          cb(new Error(`不支持的文件类型: ${file.mimetype}`), false);
        }
      },
    }),
  )
  async uploadFile(
    @UploadedFile() file: Express.Multer.File,
    @Body('module') moduleName: string,
    @Body('category') category: string = 'default',
    @Body('projectId') projectId: string,
    @Body('assetType') assetType: string,
    @Body('episodeNumber') episodeNumber: string | number | undefined,
    @CurrentUser('id') uid: number,
  ) {
    if (!file) {
      return { success: false, message: '请选择文件' };
    }
    if (!moduleName) {
      return { success: false, message: '请指定上传模块' };
    }

    const episodeNumberValue =
      episodeNumber !== undefined && episodeNumber !== ''
        ? Number(episodeNumber)
        : undefined;

    const result = await this.uploadService.upload(
      file,
      moduleName,
      category,
      uid,
      {
        projectId,
        assetType,
        episodeNumber:
          episodeNumberValue && !Number.isNaN(episodeNumberValue)
            ? episodeNumberValue
            : undefined,
      },
    );
    return {
      success: true,
      data: result,
    };
  }

  @Post('upload/transfer-assets')
  @ApiOperation({
    summary: '导入数据附件转存',
    description:
      '把导入/分享数据中指向他人（或原项目）路径的附件复制到当前用户的目标项目路径下，' +
      '并创建 image_asset 行，返回 sourceUrl → 新 url/assetId 映射。' +
      '安全约束：仅接受本平台 OSS 的 uploads/ai-assets/ 公有地址（白名单），' +
      '下载带 SSRF 防护，metadata 记录 imported_from 溯源，单次 ≤200 条；单条失败不影响其余',
  })
  @ApiResponse({
    status: 200,
    description: '转存结果列表（与入参顺序一致）',
    type: [Object],
  })
  async transferAssets(
    @Body() body: TransferAssetsRequestDto,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/upload/transfer-assets - 用户: ${memberId}, 项目: ${body.projectId}, 附件数: ${body.assets?.length || 0}`,
    );
    const items: TransferAssetItemDto[] = body.assets || [];
    const results = await this.aiAssetProxyService.transferAssets(
      items,
      {
        userId: memberId,
        projectId: body.projectId,
        projectType: body.projectType || 'drama',
      },
    );
    const failed = results.filter((r) => r.error);
    if (failed.length > 0) {
      console.warn(
        `[transfer-assets] ${failed.length}/${results.length} 条转存失败`,
        failed.slice(0, 5),
      );
    }
    return { success: true, data: results };
  }
}
