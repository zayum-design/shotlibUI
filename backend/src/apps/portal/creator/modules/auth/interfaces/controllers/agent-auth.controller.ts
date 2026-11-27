import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@core/common/decorators/public.decorator';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import {
  AgentAuthDecideDto,
  AgentAuthRequestDto,
  AgentAuthTokenDto,
} from '../../application/dto/agent-auth.dto';
import { AgentAuthService } from '../../application/services/agent-auth.service';

/**
 * agent 链接授权接口（开源版会员体系，2026-11-26）
 *
 * - POST /api/auth/agent/request            公开：agent 发起授权请求，拿到授权链接所需的 id 与私钥
 * - GET  /api/auth/agent/:authId            登录态：确认页读取请求信息（不含私钥）
 * - POST /api/auth/agent/:authId/decide     登录态：用户在确认页「同意 / 拒绝」
 * - POST /api/auth/agent/:authId/token      公开：agent 凭私钥轮询领取登录信息
 *
 * 为什么要这个：此前 agent 只能用账号密码登录——密码要么写死在手册里、要么出现在对话里。
 * 改成链接授权后，密码全程不过 agent 的手，账号由用户在网页上登录并点「同意」决定。
 */
@Controller('api/auth/agent')
@ApiTags('agent-auth')
export class AgentAuthController {
  constructor(private readonly agentAuthService: AgentAuthService) {}

  /** ① 发起授权请求（公开：只是登记一条待确认记录，放行与否由用户在网页上决定） */
  @Public()
  @Post('request')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'agent 发起链接授权请求' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  request(@Body() dto: AgentAuthRequestDto) {
    return { success: true, data: this.agentAuthService.createRequest(dto.label) };
  }

  /** ② 确认页读取请求信息 */
  @Get(':authId')
  @ApiOperation({ summary: '读取授权请求信息（确认页用，不含私钥）' })
  info(@Param('authId') authId: string) {
    const info = this.agentAuthService.getInfo(authId);
    if (!info) throw new NotFoundException('授权链接不存在或已过期');
    return { success: true, data: info };
  }

  /** ② 用户提交决定（登录态：以当前登录会员的身份同意或拒绝） */
  @Post(':authId/decide')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '用户在确认页同意 / 拒绝授权' })
  decide(
    @Param('authId') authId: string,
    @CurrentUser('id') memberId: number,
    @Body() dto: AgentAuthDecideDto,
  ) {
    const status = this.agentAuthService.decide(authId, memberId, dto.decision);
    return { success: true, data: { status } };
  }

  /** ③ agent 凭私钥领取登录信息（公开：没有私钥只能得到 not_found / pending） */
  @Public()
  @Post(':authId/token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'agent 凭私钥领取登录信息（轮询）' })
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async token(@Param('authId') authId: string, @Body() dto: AgentAuthTokenDto) {
    const result = await this.agentAuthService.takeToken(authId, dto.secret);
    return { success: true, data: result };
  }
}
