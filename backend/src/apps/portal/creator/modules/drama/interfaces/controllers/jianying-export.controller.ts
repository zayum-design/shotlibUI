import { Controller, Post, Body, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ExportJianYingDto } from '../../application/dto/jianying-export.dto';
import { JianYingExportService } from '../../application/services/jianying-export.service';

@Controller('api/creator/export')
@ApiTags('jianying-export')
export class JianYingExportController {
  constructor(private readonly jianYingExportService: JianYingExportService) {}

  @Post('jianying')
  @ApiOperation({
    summary: '导出剪映草稿',
    description: '将视频导出为剪映草稿格式（ZIP文件）',
  })
  @ApiResponse({
    status: 200,
    description: '返回 ZIP 文件下载流',
  })
  async exportJianYing(
    @Body() dto: ExportJianYingDto,
    @CurrentUser('id') memberId: number,
    @Res() res: Response,
  ) {
    const result = await this.jianYingExportService.exportByVideoUrls(
      memberId,
      dto.videoUrls || [],
      dto,
    );

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(result.filename)}"`,
    );
    res.send(result.buffer);
  }
}
