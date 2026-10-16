import { apiRequest } from '../config/api';

const BASE = '/api/member/redeem-codes';

export interface RedeemResult {
  credit_amount: number;
  batch_no: string;
  before_score: number;
  after_score: number;
  redeemed_at: string;
}

export const redeemCodeApi = {
  /**
   * 用户兑换充值码
   * POST /api/member/redeem-codes/redeem
   */
  redeem: (code: string) =>
    apiRequest<{ code: number; message: string; data: RedeemResult }>(
      `${BASE}/redeem`,
      {
        method: 'POST',
        body: { code },
      },
    ),
};
