/**
 * 视频轮询预算回归测试(2026-11-06)
 *
 * 背景:慢速变体(高清版 H3 = 原生画布 1792×768 + 40 步)单条 10s 片段实测
 * 约 90~100 分钟、15s 约 2~2.5 小时(服务器实测插值:720p 21:9 0.70MP/20步=995s,
 * 1080p 21:9 1.60MP/20步=3479s),而视频轮询默认总超时只有 2 小时
 * (VIDEO_POLLING_CONFIG)——超时会被判失败,而远端仍在生成,结果无人收集
 * (=白耗 GPU,与注释里「曾因 30 分钟上限误杀」同类)。
 *
 * 机制:变体在 model.json 声明 polling_timeout_ms 覆盖,公共层只读取、不含厂商特判。
 * 本测试锁三件事:
 * 1) 未声明的变体 → 沿用默认 2 小时(其它厂商/变体行为零变化);
 * 2) 声明的变体 → 用声明值,且轮询次数上限同步放宽(否则 timeout 放宽后次数先到);
 * 3) 声明值非法(≤0/非数字) → 回落默认,不产生 0 或 NaN 的预算。
 */
import { VideoProcessingService } from './video-processing.service';

const DEFAULT_TIMEOUT = 7200000;
const DEFAULT_MAX_ATTEMPTS = 720;

const makeService = (variant?: { polling_timeout_ms?: number }) => {
  const svc = Object.create(VideoProcessingService.prototype) as any;
  svc.modelConfigService = {
    findVariant: () => variant,
  };
  return svc;
};

describe('视频轮询预算(按变体声明)', () => {
  it('未声明 polling_timeout_ms → 沿用默认 2 小时(非目标路径零变化)', () => {
    const svc = makeService({});
    const cfg = svc.pollingConfigFor('minimax-h3-r2v');
    expect(cfg.timeout).toBe(DEFAULT_TIMEOUT);
    expect(cfg.maxAttempts).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(cfg.interval).toBe(10000);
  });

  it('变体声明的预算生效,且轮询次数上限同步放宽', () => {
    const svc = makeService({ polling_timeout_ms: 14400000 }); // 4 小时
    const cfg = svc.pollingConfigFor('minimax-h3-r2v-hd');
    expect(cfg.timeout).toBe(14400000);
    // 次数上限随 timeout 放宽(4h/10s=1440),否则 timeout 放宽后次数先到、白白截断
    expect(cfg.maxAttempts).toBe(1440);
    expect(cfg.maxAttempts).toBeGreaterThan(DEFAULT_MAX_ATTEMPTS);
  });

  it('声明值非法(≤0 / 非数字)→ 回落默认预算', () => {
    expect(makeService({ polling_timeout_ms: 0 }).pollingConfigFor('m').timeout).toBe(
      DEFAULT_TIMEOUT,
    );
    expect(
      makeService({ polling_timeout_ms: -1 }).pollingConfigFor('m').timeout,
    ).toBe(DEFAULT_TIMEOUT);
    expect(
      makeService({ polling_timeout_ms: 'abc' as any }).pollingConfigFor('m').timeout,
    ).toBe(DEFAULT_TIMEOUT);
  });

  it('声明值小于默认预算时不被抬高(尊重厂商声明,但不低于默认次数)', () => {
    const cfg = makeService({ polling_timeout_ms: 600000 }).pollingConfigFor('m');
    expect(cfg.timeout).toBe(600000);
    expect(cfg.maxAttempts).toBe(DEFAULT_MAX_ATTEMPTS);
  });

  it('modelConfigService 缺失时优雅降级到默认预算(不抛错中断提交链路)', () => {
    const svc = Object.create(VideoProcessingService.prototype) as any;
    const cfg = svc.pollingConfigFor('any-model');
    expect(cfg.timeout).toBe(DEFAULT_TIMEOUT);
  });
});
