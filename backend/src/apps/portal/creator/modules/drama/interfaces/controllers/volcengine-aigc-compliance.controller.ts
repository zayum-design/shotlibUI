import {
  Controller,
  Get,
  Post,
  Body,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { VolcengineSeedanceAssetService } from '@/shared/providers/volcengine/volcengine-seedance-asset.service';

/**
 * 火山引擎 Seedance AIGC 素材送审（厂商隔离薄控制器）
 *
 * 参照商业版 user-materials 模块的 aigc/group + aigc/create 两端点，
 * 按「厂商隔离」铁律收敛到厂商专属路由 /api/creator/volcengine/aigc/*：
 * 前端合规 dialog（VideoComplianceDialog）与 pilot 自动送审把参考图上传到
 * 火山 AIGC 素材组，拿到 assetId 后以 asset:// 协议提交视频生成。
 * 合规结果的持久化由调用方写入 image_asset.data.seedance（本控制器不落库）。
 */
@ApiTags('volcengine-aigc')
@ApiBearerAuth()
@Controller('api/creator/volcengine/aigc')
export class VolcengineAigcComplianceController {
  constructor(
    private readonly seedanceAssetService: VolcengineSeedanceAssetService,
  ) {}

  /** 获取或创建虚拟人像素材组（AIGC 类型，同名语义与商业版一致） */
  @Get('group')
  @ApiOperation({ summary: '获取或创建虚拟人像素材组（AIGC）' })
  async getOrCreateAigcGroup(@CurrentUser('id') userId: number) {
    try {
      // 先列出已有 AIGC 素材组，有则直接用第一个（避免重复建组）
      const listResult = await this.seedanceAssetService.listAssetGroups();
      const aigcGroups = listResult.groups.filter((g) => g.groupType === 'AIGC');
      if (aigcGroups.length > 0) {
        return { success: true, data: { groupId: aigcGroups[0].id } };
      }
      const result = await this.seedanceAssetService.createAssetGroup(
        `AIGC_Group_${userId}_${Date.now()}`,
        `用户 ${userId} 的虚拟人像素材组`,
      );
      return { success: true, data: { groupId: result.groupId } };
    } catch (error: any) {
      return { success: false, message: error?.message || '获取素材组失败' };
    }
  }

  /** 上传虚拟人像素材到 AIGC 素材组（仅上传，不入库素材库） */
  @Post('create')
  @ApiOperation({
    summary: '上传虚拟人像素材到 AIGC 素材组（仅上传，不入库素材库）',
  })
  async createAigcAsset(
    @CurrentUser('id') userId: number,
    @Body() body: { groupId: string; imageUrl: string },
  ) {
    try {
      const { assetId } = await this.seedanceAssetService.createAsset(
        body.groupId,
        body.imageUrl,
      );
      // 上传后轮询直到 Active（与商业版一致：处理中的资产提交 asset:// 会被厂商拒绝）
      const pollResult = await this.seedanceAssetService.pollAssetUntilReady(assetId);
      if (pollResult.status !== 'Active') {
        throw new Error(`素材处理失败，资产状态: ${pollResult.status}`);
      }
      return {
        success: true,
        data: {
          assetId,
          groupId: body.groupId,
          sourceUrl: pollResult.url || body.imageUrl,
        },
      };
    } catch (error: any) {
      return { success: false, message: error?.message || '创建资产失败' };
    }
  }
}
