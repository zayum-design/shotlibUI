import { Module } from '@nestjs/common';
import { CostPolicy } from './cost-policy';
import { RealCostPolicy } from './real-cost-policy';

/**
 * 计费模块（开源版）
 *
 * 本文件由 oss-sync 同步流程整文件替换（对应商业版 billing.module.ts），
 * 不引入 CreditsModule（积分体系为商业版功能），Noop 策略恒放行。
 */
@Module({
  providers: [{ provide: CostPolicy, useClass: RealCostPolicy }],
  exports: [CostPolicy],
})
export class BillingModule {}
