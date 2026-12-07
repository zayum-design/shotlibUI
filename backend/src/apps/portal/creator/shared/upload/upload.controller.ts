import {
  Controller,
  Post,
  Get,
  UseInterceptors,
  UploadedFile,
  Body,
  Query,
  Res,
  UseGuards,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { extname } from 'path';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { CreatorAwareJwtAuthGuard } from '@/guards/creator-aware-jwt-auth.guard';
import { UploadService } from './upload.service';
import { AiAssetProxyService } from './ai-asset-proxy.service';
import { OrphanAssetCleanupService } from './orphan-asset-cleanup.service';
import {
  TransferAssetsRequestDto,
  TransferAssetItemDto,
} from './dto/transfer-assets.dto';
import { CleanupOrphanAssetsRequestDto } from './dto/cleanup-orphan-assets.dto';

@ApiTags('upload')
@Controller('api/creator')
@UseGuards(CreatorAwareJwtAuthGuard)
export class UploadController {
  constructor(
    private readonly uploadService: UploadService,
    private readonly aiAssetProxyService: AiAssetProxyService,
    private readonly orphanAssetCleanupService: OrphanAssetCleanupService,
  ) {}

  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      // multer 的 storage 策略在类定义时定死(框架限制),只能走 env 口径;
      // SaaS 模式下会员自备 UPLOAD_MODE 与 env 不一致时,下游 upload.service
      // 按 buffer/path 双分支自适应(功能不受影响,仅落盘介质不同)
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

  @Get('upload/read-image')
  @ApiOperation({
    summary: '按原地址同源读取图片（图片裁剪弹窗用）',
    description:
      '把本站存储（uploads/{uid}/ 路径）下的图片对象经后端同源返回，' +
      '规避 OSS 公网地址跨域导致前端 canvas 导出被污染。归属校验与覆盖上传同口径。',
  })
  @ApiResponse({ status: 200, description: '图片二进制内容' })
  async readImage(
    @Query('url') originalUrl: string,
    @CurrentUser('id') uid: number,
    @Res() res: Response,
  ) {
    try {
      const { buffer, contentType } = await this.uploadService.readAtUrl(
        originalUrl,
        uid,
      );
      res.setHeader('Content-Type', contentType);
      // 禁缓存：覆盖上传后同一 URL 内容会变化，读图必须永远拿到最新内容
      res.setHeader('Cache-Control', 'no-store');
      res.end(buffer);
    } catch (e: any) {
      // 归属/路径/扩展名校验失败是客户端错误（400 带具体原因），
      // 只有对象读取失败才 404；不把校验错误吞成 404 掩盖真实原因
      if (e instanceof BadRequestException) throw e;
      throw new NotFoundException(e?.message || '图片不存在或读取失败');
    }
  }

  @Post('upload/overwrite')
  @ApiOperation({
    summary: '按原地址原名称覆盖上传（图片裁剪保存）',
    description:
      '把裁剪后的图片覆盖写回原存储对象（OSS/本地同 key 覆盖），URL 与文件名保持不变。' +
      '安全约束：仅允许覆盖当前登录用户 uploads/{uid}/ 路径下的对象，扩展名白名单校验。',
  })
  @UseInterceptors(
    FileInterceptor('file', {
      // 与 upload 端点同口径：OSS 模式走内存 buffer，本地模式落临时盘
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
  async overwriteFile(
    @UploadedFile() file: Express.Multer.File,
    @Body('url') originalUrl: string,
    @CurrentUser('id') uid: number,
  ) {
    if (!file) {
      return { success: false, message: '请选择文件' };
    }
    const result = await this.uploadService.overwriteAtUrl(file, originalUrl, uid);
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
      '安全约束：仅接受本平台自有域名/官方 bucket 域名下的 /uploads/ 静态资源地址、' +
      '管理员配置的 ComfyUI 服务器地址，以及厂商自托管对象存储(如火山引擎 TOS)的 HMAC 签名地址（白名单），' +
      '下载带 SSRF 防护，metadata 记录 imported_from 溯源，单次 ≤500 条；单条失败不影响其余',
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

  @Post('upload/cleanup-orphan-assets')
  @ApiOperation({
    summary: '清理本项目已废弃的旧资产文件',
    description:
      '删除本项目路径下（uploads/ai-assets/{uid}/{projectType}/{projectId}/）、' +
      '不再被任何库行引用的孤儿对象。用于数据导入后清理重复导入产生的旧副本。' +
      '安全约束：先校验项目归属；存活集合取自本项目全部库行（含无资产行的引用：' +
      '整集合成视频、分镜上传的参考附件等）；只动本项目前缀，不影响其它项目。',
  })
  @ApiResponse({ status: 200, description: '清理结果统计', type: Object })
  async cleanupOrphanAssets(
    @Body() body: CleanupOrphanAssetsRequestDto,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/upload/cleanup-orphan-assets - 用户: ${memberId}, 项目: ${body.projectId}`,
    );
    const result = await this.orphanAssetCleanupService.cleanup(
      memberId,
      body.projectId,
      body.projectType || 'drama',
    );
    console.log(
      `[cleanup-orphan-assets] 扫描 ${result.scanned} 个对象，保留 ${result.kept}，删除 ${result.deleted}，失败 ${result.failed.length}`,
    );
    return { success: true, data: result };
  }
}
