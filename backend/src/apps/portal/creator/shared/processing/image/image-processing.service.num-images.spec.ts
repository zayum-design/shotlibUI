/**
 * 图片生成数量契约回归测试（2026-11-22）
 *
 * 背景：`numImages` 是 image-processing DTO 的公开字段，但绝大多数厂商适配器
 * 一次只出 1 张（ComfyUI 直接忽略数量；即梦适配器明确「不传数量参数」），
 * 以前前端传 4 张只回 1 张 —— 场景「选 4 个视角」恒定只出 1 张图。
 *
 * 现在服务层负责兑现数量：厂商少出就继续请求补齐。
 *
 * 本测试锁四件事：
 * 1) numImages>1 且厂商每次只出 1 张 → 调用多次，产物数量=目标数量；
 * 2) 厂商一次就出够 → 不重复调用（不多烧算力）；
 * 3) 覆盖语义（overwriteAssetId）= 一图替一图 → 只生成 1 张；
 * 4) 补齐调用不沿用调用方 seed（同 seed 出同一张图，补齐等于白补），
 *    且补齐失败不拖垮整单（保留已拿到的图）。
 */
import { ImageProcessingService } from './image-processing.service';

type SdkCall = { params: any };

/**
 * 构造被测 service（绕过 Nest 注入，直接塞 mock 依赖）
 * @param perCallUrls 厂商每次调用返回的 url 列表（数组元素为每次调用的返回值）
 */
const makeService = (perCallUrls: string[][], opts?: { rateLimited?: boolean }) => {
  const svc = Object.create(ImageProcessingService.prototype) as any;
  const calls: SdkCall[] = [];
  let cursor = 0;

  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  svc.rateLimiter = {
    tryAcquire: jest.fn(() =>
      opts?.rateLimited ? { allowed: false, retryAfterMs: 1000 } : { allowed: true },
    ),
  };
  svc.modelSDK = {
    process: jest.fn(async (req: any) => {
      calls.push({ params: req.parameters });
      const urls = perCallUrls[cursor] ?? perCallUrls[perCallUrls.length - 1] ?? [];
      cursor++;
      return {
        success: true,
        data: { urls },
        metadata: { modelId: req.modelId, processingTime: 1 },
      };
    }),
  };
  svc.aiAssetProxyService = {
    proxyUrls: jest.fn(async (urls: string[]) => urls),
    proxyUrlsAsAsset: jest.fn(async (urls: string[]) =>
      urls.map((u) => ({ url: u, assetId: `asset-${u}` })),
    ),
  };

  return { svc, calls };
};

const baseRequest = (numImages: number, extra?: Record<string, any>) => ({
  modelId: 'qwen-image-t2i',
  type: 'generation',
  data: { modelId: 'qwen-image-t2i', prompt: '一个空房间', numImages },
  ...(extra || {}),
});

describe('图片生成数量契约（numImages 补齐）', () => {
  it('厂商每次只出 1 张时按目标数量补齐（传 4 → 4 张）', async () => {
    const { svc, calls } = makeService([['a'], ['b'], ['c'], ['d']]);
    const res = await svc.process(baseRequest(4));
    expect(calls.length).toBe(4);
    expect(res.images).toEqual(['a', 'b', 'c', 'd']);
  });

  it('numImages=1 时只调用一次（非目标路径零变化）', async () => {
    const { svc, calls } = makeService([['a']]);
    const res = await svc.process(baseRequest(1));
    expect(calls.length).toBe(1);
    expect(res.images).toEqual(['a']);
  });

  it('厂商一次出够时不多调（不多烧算力）', async () => {
    const { svc, calls } = makeService([['a', 'b', 'c', 'd']]);
    const res = await svc.process(baseRequest(4));
    expect(calls.length).toBe(1);
    expect(res.images).toEqual(['a', 'b', 'c', 'd']);
  });

  it('覆盖语义（overwriteAssetId）= 一图替一图 → 只生成 1 张', async () => {
    const { svc, calls } = makeService([['a'], ['b'], ['c'], ['d']]);
    const res = await svc.process(
      baseRequest(4, { overwriteAssetId: 'asset-old' }),
    );
    expect(calls.length).toBe(1);
    expect(res.images).toEqual(['a']);
  });

  it('覆盖语义时只调 1 次且适配器收到 numImages=1', async () => {
    const { svc, calls } = makeService([['a']]);
    await svc.process(baseRequest(4, { overwriteAssetId: 'asset-old' }));
    expect(calls.length).toBe(1);
    expect(calls[0].params.numImages).toBe(1);
  });

  it('补齐调用不沿用调用方 seed（同 seed 出同一张图），首张保留原 seed', async () => {
    const { svc, calls } = makeService([['a'], ['b']]);
    await svc.process(
      baseRequest(2, { parameters: { seed: 12345 } }),
    );
    expect(calls[0].params.seed).toBe(12345);
    expect(calls[1].params.seed).toBeUndefined();
  });

  it('每次下发给适配器固定 1 张（厂商对单次出图数量各有硬上限，公共层不猜）', async () => {
    // 阿里云 qwen-image-max/plus 的 n 固定为 1（传 >1 直接报错）、
    // qwen-image-2.0 只支持 1~6 ⇒ 公共层下发 >1 会让原本正常的模型直接报错
    const { svc, calls } = makeService([['a'], ['b'], ['c'], ['d']]);
    await svc.process(baseRequest(4));
    expect(calls.map((c) => c.params.numImages)).toEqual([1, 1, 1, 1]);
  });

  it('首次调用没出图 ⇒ 抛错（不返回「成功但 0 张」）', async () => {
    const { svc } = makeService([[]]);
    await expect(svc.process(baseRequest(4))).rejects.toThrow(/未返回任何图片/);
  });

  it('响应 metadata 回传目标张数与实际张数（部分成功可被调用方发现）', async () => {
    // 第 2 次补齐返回空 ⇒ 实际只拿到 1 张（目标 4）
    const { svc } = makeService([['a'], []]);
    const res = await svc.process(baseRequest(4));
    expect(res.metadata?.requestedCount).toBe(4);
    expect(res.metadata?.actualCount).toBe(1);
  });

  it('data.parameters 不进模型请求（保持存量链路厂商参数行为不变）', async () => {
    // 合并进来会静默改变角色头像/三视图等存量链路（seed 由适配器随机变成调用方固定值）
    const { svc, calls } = makeService([['a']]);
    await svc.process(baseRequest(1, { data: { modelId: 'm', prompt: 'p', numImages: 1, parameters: { steps: 30, cfgScale: 7.5 } } } as any));
    expect(calls[0].params.steps).toBeUndefined();
    expect(calls[0].params.cfgScale).toBeUndefined();
  });

  it('补齐时厂商不再出图 → 停止补齐并保留已拿到的图（不抛错）', async () => {
    const { svc, calls } = makeService([['a'], []]);
    const res = await svc.process(baseRequest(4));
    expect(calls.length).toBe(2);
    expect(res.images).toEqual(['a']);
  });

  it('补齐调用被 IPM 限流 → 停止补齐并保留已拿到的图（不抛错）', async () => {
    const { svc, calls } = makeService([['a'], ['b']]);
    // 首次放行、补齐被限流
    let first = true;
    svc.rateLimiter.tryAcquire = jest.fn(() => {
      if (first) {
        first = false;
        return { allowed: true };
      }
      return { allowed: false, retryAfterMs: 1000 };
    });
    const res = await svc.process(baseRequest(4));
    expect(calls.length).toBe(1);
    expect(res.images).toEqual(['a']);
  });

  it('numImages 超过上限（8）→ 最多补齐 8 次（防御调用方传超大值）', async () => {
    const { svc, calls } = makeService([['a']]);
    await svc.process(baseRequest(100));
    expect(calls.length).toBe(8);
  });
});
