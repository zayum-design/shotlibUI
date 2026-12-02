/**
 * 火山引擎错误解析：厂商快照下线错误码契约（2026-11-27）
 *
 * 背景：火山定期下线旧日期快照（如 seedream 5.0/lite-260128 于 2026-11 下线），
 * 接口返回 InvalidEndpoint.ClosedEndpoint。此前该错误码未登记映射，
 * 英文原文直接透传给用户；且属永久故障，不应被重试。
 */
import { VolcEngineErrorParser } from './error-parser';

describe('VolcEngineErrorParser InvalidEndpoint.ClosedEndpoint', () => {
  const parser = new VolcEngineErrorParser();

  it('业务错误路径：映射为友好中文且 retryable=false', () => {
    const parsed = parser.parseBusinessError({
      error: {
        code: 'InvalidEndpoint.ClosedEndpoint',
        message:
          'The request targeted an endpoint that is currently closed or temporarily unavailable.',
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.message).toBe(
      '[VolcEngine] 当前模型版本已下线或暂时不可用，请切换其他模型后重试',
    );
    expect(parsed!.code).toBe('InvalidEndpoint.ClosedEndpoint');
    expect(parsed!.retryable).toBe(false);
  });

  it('HTTP 错误路径：同样应用友好转换（400 + ClosedEndpoint body）', () => {
    const response = new Response(null, { status: 400 });
    const parsed = parser.parseHttpError(
      response,
      JSON.stringify({
        error: {
          code: 'InvalidEndpoint.ClosedEndpoint',
          message: 'The request targeted an endpoint that is currently closed.',
        },
      }),
    );
    expect(parsed.message).toBe(
      '[VolcEngine] 当前模型版本已下线或暂时不可用，请切换其他模型后重试',
    );
    // HTTP 4xx ⇒ 基础判定本就不可重试
    expect(parsed.retryable).toBe(false);
  });

  it('普通错误不受影响（回归）', () => {
    const parsed = parser.parseBusinessError({
      error: { code: 'Throttled', message: 'too many requests' },
    });
    expect(parsed!.retryable).toBe(true);
  });
});
