/**
 * IR 参考图「绝不丢图」回归用例(2026-11-20)
 *
 * 背景:stable 实测翻车——平台侧下载正文(2048² PNG 4~6MB,公网隧道仅 ~310KB/s)
 * 导致大图 30s 超时,被当成坏图剔除 → IR 请求只剩 2 张 → 产物把三个角色全绑到
 * <Picture 1>(IR 详情弹窗也只剩 1 张图)。
 *
 * 本组用例锁定三条口径(默认口径 = 内联关闭,送原始 URL):
 * 1. 平台侧预检超时(地址只是慢)→ **保留该图**,不丢;
 * 2. 平台侧预检确认已死(404/403/拒连)→ 剔除 + 重编号;
 * 3. 全部存活时,送出的参考图数量与入参一致(不多不少)。
 */
const mockPostWrite = jest.fn();
jest.mock('./openh3/openh3-direct', () => ({
  ...jest.requireActual('./openh3/openh3-direct'),
  postOpenH3DirectWrite: (...args: unknown[]) => mockPostWrite(...args),
}));

/** 最小合法 PNG(1×1) */
function pngBytes(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
  ]);
}

describe('MinimaxH3IrService 参考图取料(默认口径:不丢图)', () => {
  let ServiceClass: any;
  let oldEnv: Record<string, string | undefined>;

  const baseInputs = {
    prompt: '甲说{下午三点。}',
    duration: 13,
    ratio: '9:16',
    imageUrls: [
      'https://oss/1.png',
      'https://oss/2.png',
      'https://oss/3.png',
      'https://oss/4.png',
    ],
    imageRoles: [
      'reference_image',
      'reference_image',
      'reference_image',
      'reference_image',
    ],
    imagesSig: 'sig',
  };

  beforeAll(() => {
    oldEnv = {
      MINIMAXH3_IR_BACKEND: process.env.MINIMAXH3_IR_BACKEND,
      MINIMAXH3_IR_OPENH3_MODE: process.env.MINIMAXH3_IR_OPENH3_MODE,
      MINIMAXH3_IR_OPENH3_URL: process.env.MINIMAXH3_IR_OPENH3_URL,
      MINIMAXH3_IR_RETRY_DELAY_MS: process.env.MINIMAXH3_IR_RETRY_DELAY_MS,
      MINIMAXH3_IR_INLINE_MAX_BYTES: process.env.MINIMAXH3_IR_INLINE_MAX_BYTES,
    };
    process.env.MINIMAXH3_IR_BACKEND = 'openh3';
    process.env.MINIMAXH3_IR_OPENH3_MODE = 'direct';
    process.env.MINIMAXH3_IR_OPENH3_URL = 'http://sidecar.test';
    process.env.MINIMAXH3_IR_RETRY_DELAY_MS = '0';
    // 本组测「内联关闭」口径(平台侧只做 HEAD 预检,不下载正文,图按原始 URL 送出);
    // 内联开启口径见 minimaxh3-ir.inline-images.spec.ts
    process.env.MINIMAXH3_IR_INLINE_MAX_BYTES = '0';
    ServiceClass = require('./minimaxh3-ir.service').MinimaxH3IrService;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    mockPostWrite.mockReset();
  });

  const makeService = () => {
    const svc = Object.create(ServiceClass.prototype) as any;
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    svc.mirrorBuffer = [];
    svc.debug = false;
    svc.abortedEpisodes = new Set<string>();
    svc.attemptsByEpisode = new Map<string, number>();
    svc.lastErrorByEpisode = new Map<string, string>();
    return svc;
  };

  /** 从 postWrite 的入参里取出实际送出的图片 URL 列表 */
  const sentImageUrls = (callIdx = 0): string[] => {
    const req = mockPostWrite.mock.calls[callIdx][1];
    const parts = req.messages[1].content as Array<{
      type: string;
      image_url?: { url: string };
    }>;
    return parts
      .filter((p) => p.type === 'image_url')
      .map((p) => p.image_url!.url);
  };

  const headStub = (status: number) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
  });

  it('预检超时(地址只是慢):全部图片原样送出,一张都不丢', async () => {
    // HEAD 全部超时(模拟隧道带宽不足/网关慢),GET 不应发生(内联默认关闭)
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      if (init?.method === 'HEAD') {
        const e: any = new Error('timeout');
        e.name = 'TimeoutError';
        throw e;
      }
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => pngBytes().buffer } as any;
    });
    mockPostWrite.mockResolvedValue({ text: 'x', finishReason: 'stop' });
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 产物校验失败是预期的,不影响取料口径断言 */
    }
    // 4 张全部保留(预检超时不算死链)
    expect(sentImageUrls(0)).toEqual(baseInputs.imageUrls);
    // 只发 HEAD 预检(每次尝试 4 张);正文一次都没下载(内联默认关闭)
    const heads = fetchMock.mock.calls.filter((c: any) => c[1]?.method === 'HEAD');
    expect(heads.length).toBeGreaterThanOrEqual(4);
    expect(heads.length % 4).toBe(0);
    expect(fetchMock.mock.calls.filter((c: any) => c[1]?.method !== 'HEAD')).toHaveLength(0);
  });

  it('预检确认已死(404):该图剔除并重编号,其余原样送出', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      if (init?.method === 'HEAD') {
        return String(url).includes('2.png')
          ? headStub(404)
          : headStub(200);
      }
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => pngBytes().buffer } as any;
    });
    mockPostWrite.mockResolvedValue({ text: 'x', finishReason: 'stop' });
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 忽略产物校验失败 */
    }
    const sent = sentImageUrls(0);
    expect(sent).toHaveLength(3);
    expect(sent).not.toContain('https://oss/2.png');
    expect(sent).toEqual(['https://oss/1.png', 'https://oss/3.png', 'https://oss/4.png']);
  });

  it('预检全部存活:送出的图片数量与入参一致', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (_url: any, init: any) => {
      if (init?.method === 'HEAD') return headStub(200);
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => pngBytes().buffer } as any;
    });
    mockPostWrite.mockResolvedValue({ text: 'x', finishReason: 'stop' });
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 忽略产物校验失败 */
    }
    expect(sentImageUrls(0)).toEqual(baseInputs.imageUrls);
  });

  it('全部图片确认失效:报结构化错误(retryable=false + unrecoverable)', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (_url: any, init: any) => {
      if (init?.method === 'HEAD') return headStub(404);
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => pngBytes().buffer } as any;
    });
    const svc = makeService();
    let thrown: any;
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch (error) {
      thrown = error;
    }
    expect(mockPostWrite).not.toHaveBeenCalled();
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toContain('参考图全部确认失效');
    expect(thrown.code).toBe('OPENH3_REFERENCE_IMAGE_UNAVAILABLE');
    expect(thrown.retryable).toBe(false);
    expect(thrown.details?.unrecoverable).toBe(true);
  });
});
