/**
 * direct 重试预算:真实校验函数产出坏稿,验证内部重试与结构化终态。
 * 公共队列只应消费 details.unrecoverable,普通网络错误不得携带该标记。
 */
const mockPostWrite = jest.fn();
jest.mock('./openh3/openh3-direct', () => ({
  ...jest.requireActual('./openh3/openh3-direct'),
  postOpenH3DirectWrite: (...args: unknown[]) => mockPostWrite(...args),
}));

describe('MinimaxH3IrService direct 重试预算', () => {
  let ServiceClass: any;
  let oldEnv: Record<string, string | undefined>;
  const inputs = {
    prompt: '甲说{下午三点，门给你们留着。敢来就行。}',
    duration: 13,
    ratio: '9:16',
    imageUrls: ['https://oss/1.png'],
    imageRoles: ['reference_image'],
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
    // 内联是**可选**增强(2026-11-20 stable 实测:平台侧下载正文会因隧道带宽不足而丢图,
    // 故默认关闭)。本组用例专门跑内联路径 → 必须在 require 之前打开。
    process.env.MINIMAXH3_IR_INLINE_MAX_BYTES = String(16 * 1024 * 1024);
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
    // 2026-11-20:direct 路径的参考图改由平台侧下载并内联(不再让 vLLM 远程抓图),
    // 这里给一个最小合法 PNG,免得单测真的去联网。
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () =>
        new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
          0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
          0x00, 0x00, 0x00, 0x01,
        ]).buffer,
    } as unknown as Response);
  });

  afterEach(() => {
    jest.restoreAllMocks();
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

  it('连续坏稿按预算重试,终态保留 code/retryable/unrecoverable/指标', async () => {
    mockPostWrite.mockResolvedValue({ text: '不是合法 IR 产物', finishReason: 'stop' });
    const svc = makeService();
    let thrown: any;
    try {
      await svc.callContextIrApiLoop(inputs, 'model-1', 'ep-1', 0);
    } catch (error) {
      thrown = error;
    }

    expect(mockPostWrite).toHaveBeenCalledTimes(3);
    expect(thrown).toMatchObject({
      code: 'OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED',
      retryable: false,
      details: {
        unrecoverable: true,
        attempts: 3,
        maxAttempts: 3,
        finishReason: 'stop',
        metrics: {
          lockedCount: 1,
          verbatimCount: 0,
          missingCount: 1,
          duplicateCount: 0,
          markerLeakCount: 0,
        },
      },
    });
    expect(thrown.message).toContain('已自动重试2次');
  });

  it('普通网络错误保持原重试,但终态不带 unrecoverable', async () => {
    mockPostWrite.mockRejectedValue(new Error('fetch failed'));
    const svc = makeService();
    let thrown: any;
    try {
      await svc.callContextIrApiLoop(inputs, 'model-1', 'ep-1', 0);
    } catch (error) {
      thrown = error;
    }

    expect(mockPostWrite).toHaveBeenCalledTimes(3);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.code).toBeUndefined();
    expect(thrown.details?.unrecoverable).toBeUndefined();
    expect(thrown.message).toContain('fetch failed');
  });

  it('内联(data URL)被上游 4xx 拒绝:退回原始 URL 重试,并记住本进程不再内联', async () => {
    // 第一次:内联被拒(sidecar 把 vLLM 400 包成 502);之后:普通网络错误
    mockPostWrite
      .mockRejectedValueOnce(
        new Error(
          'direct 写作 HTTP 502: {"code":"llm-error","message":"vLLM HTTP 400: invalid image_url"}',
        ),
      )
      .mockRejectedValue(new Error('fetch failed'));
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(inputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 终态失败是预期的 */
    }
    const imageUrlOf = (idx: number) => {
      const req = mockPostWrite.mock.calls[idx][1];
      const parts = req.messages[1].content as Array<{
        type: string;
        image_url?: { url: string };
      }>;
      return parts.find((p) => p.type === 'image_url')!.image_url!.url;
    };
    // 第 1 次是内联(data URL),第 2 次退回原始 URL;之后不再内联
    expect(imageUrlOf(0).startsWith('data:image/')).toBe(true);
    expect(imageUrlOf(1)).toBe('https://oss/1.png');
    expect(imageUrlOf(2)).toBe('https://oss/1.png');
    expect(imageUrlOf(3)).toBe('https://oss/1.png');
    expect(mockPostWrite).toHaveBeenCalledTimes(4);
  });
});
