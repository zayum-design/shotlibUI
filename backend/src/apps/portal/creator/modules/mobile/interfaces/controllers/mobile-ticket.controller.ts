import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@core/common/decorators/public.decorator';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import {
  MobileTicketIssueDto,
  MobileTicketIssueResultDto,
  MobileTicketRedeemDto,
  MobileTicketRedeemResultDto,
} from '../../application/dto/mobile-ticket.dto';
import { MobileTicketService } from '../../application/services/mobile-ticket.service';

/**
 * 手机扫码免登票据：
 * PC 端工作流页签发 5 分钟一次性票据并渲染为二维码；
 * 手机扫码后凭票据兑换登录态（cookie 由会话签发接缝写入），随后走标准鉴权链路。
 */
@Controller('api/creator/mobile')
@ApiTags('mobile')
export class MobileTicketController {
  constructor(private readonly mobileTicketService: MobileTicketService) {}

  /** 签发免登票据（需登录态） */
  @Post('tickets')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '签发手机扫码免登票据' })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async issue(
    @CurrentUser('id') memberId: number,
    @Body() dto: MobileTicketIssueDto,
  ): Promise<{ success: boolean; data: MobileTicketIssueResultDto }> {
    const data = await this.mobileTicketService.issue(memberId, dto.projectId);
    return { success: true, data };
  }

  /** 兑换票据（手机端打开二维码链接时自动调用，无需登录态） */
  @Public()
  @Post('tickets/redeem')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '兑换手机扫码免登票据' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async redeem(
    @Body() dto: MobileTicketRedeemDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MobileTicketRedeemResultDto> {
    return this.mobileTicketService.redeem(dto.ticket, res);
  }
}
