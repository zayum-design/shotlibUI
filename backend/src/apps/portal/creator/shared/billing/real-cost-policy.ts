/**
 * 计费策略（开源版 Noop 实现）
 *
 * 本文件由 oss-sync 同步流程整文件替换（对应商业版 real-cost-policy.ts），
 * 不依赖 shared/credits（积分体系为商业版功能）。
 * 所有计费操作恒成功、价格为 0、积分无限——开源版无登录、无积分概念。
 */
import { Injectable } from '@nestjs/common';
import {
  CostPolicy,
  DeductParams,
  DeductResult,
  RefundResult,
} from './cost-policy';

const NOOP_RESULT = { success: true, before: 0, after: 0, change: 0, logId: 0 };

@Injectable()
export class RealCostPolicy extends CostPolicy {
  getCreditPrice(_provider: string, _variantId: string): number {
    return 0;
  }

  getUserScore(_userId: number): Promise<number> {
    return Promise.resolve(Number.MAX_SAFE_INTEGER);
  }

  deduct(_params: DeductParams): Promise<DeductResult> {
    return Promise.resolve({ ...NOOP_RESULT });
  }

  refund(_userId: number, _taskId: string, _remark?: string): Promise<RefundResult> {
    return Promise.resolve({ ...NOOP_RESULT });
  }

  async recordTokenUsage(
    _jobId: string,
    _modelId: string,
    _tokens: unknown,
  ): Promise<void> {
    // 开源版无积分体系，token 用量不落库
  }
}
