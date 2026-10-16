/**
 * 计费策略接口(开源版/商业版接缝层)
 *
 * 本文件在开源版与商业版仓库中保持一致,同步时直接拷贝,禁止修改签名。
 *
 * - 商业版:RealCostPolicy 委托 CreatorCreditsService 实现真实积分扣减/返还
 * - 开源版:NoopCostPolicy 恒放行、不扣减(见 oss-sync/replacements)
 *
 * 所有 AI 生成链路(短剧/图片/视频/文本/TTS)只依赖本抽象,
 * 不得直接注入 CreatorCreditsService。
 */

/** 扣减附加参数 */
export interface DeductExtra {
  /** 视频时长(按秒计费) */
  duration?: number;
  /** 输出分辨率(按分辨率取价) */
  resolution?: string;
  /** 生成数量(图片按张计费) */
  quantity?: number;
}

/** 扣减入参 */
export interface DeductParams {
  userId: number;
  provider: string;
  variantId: string;
  taskId: string;
  taskType: string;
  remark?: string;
  extra?: DeductExtra;
}

/** 扣减结果 */
export interface DeductResult {
  success: boolean;
  before: number;
  after: number;
  change: number;
  logId: number;
}

/** 返还结果 */
export interface RefundResult {
  success: boolean;
  before: number;
  after: number;
  change: number;
  logId: number;
}

export abstract class CostPolicy {
  /** 从 model.json 获取指定变体的积分价格(未配置返回 0) */
  abstract getCreditPrice(provider: string, variantId: string): number;

  /** 获取用户当前积分余额 */
  abstract getUserScore(userId: number): Promise<number>;

  /**
   * 扣减积分并记录任务关联
   * 商业版: 余额不足抛 BadRequestException;开源版: 恒成功
   */
  abstract deduct(params: DeductParams): Promise<DeductResult>;

  /** 返还积分(任务失败时),幂等 */
  abstract refund(
    userId: number,
    taskId: string,
    remark?: string,
  ): Promise<RefundResult>;

  /** 记录任务实际消耗的 tokens(可选能力,由实现决定是否落库) */
  abstract recordTokenUsage(
    jobId: string,
    modelId: string,
    tokens: unknown,
  ): Promise<void>;
}
