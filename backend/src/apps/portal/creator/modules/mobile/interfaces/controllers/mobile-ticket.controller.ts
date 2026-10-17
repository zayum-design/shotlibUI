import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@core/common/decorators/public.decorator';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import {
  MobileQrHostResultDto,
  MobileTicketIssueDto,
  MobileTicketIssueResultDto,
  MobileTicketRedeemDto,
  MobileTicketRedeemResultDto,
} from '../../application/dto/mobile-ticket.dto';
import { MobileTicketService } from '../../application/services/mobile-ticket.service';
import {
  MOBILE_HOST_RESOLVER,
} from '../../application/services/mobile-host-resolver';
import type { MobileHostResolver } from '../../application/services/mobile-host-resolver';

/**
 * 手机扫码免登票据：
 * PC 端工作流页签发 5 分钟一次性票据并渲染为二维码；
 * 手机扫码后凭票据兑换登录态（cookie 由会话签发接缝写入），随后走标准鉴权链路。
 */
@Controller('api/creator/mobile')
@ApiTags('mobile')
export class MobileTicketController {
  constructor(
    private readonly mobileTicketService: MobileTicketService,
    @Inject(MOBILE_HOST_RESOLVER)
    private readonly hostResolver: MobileHostResolver,
  ) {}

  /**
   * 扫码主机地址：前端以 localhost 打开本地开发环境时，二维码需换成局域网 IP
   * 手机才能访问；生产部署返回 null，前端回退 location.origin
   */
  @Public()
  @Get('qr-host')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '查询手机扫码应访问的主机地址（局域网 IP 或 null）' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async qrHost(): Promise<{ success: boolean; data: MobileQrHostResultDto }> {
    const host = await this.hostResolver.resolve();
    return { success: true, data: { host } };
  }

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
    @Headers('origin') origin?: string,
  ): Promise<MobileTicketRedeemResultDto> {
    return this.mobileTicketService.redeem(dto.ticket, res, origin);
  }
}
