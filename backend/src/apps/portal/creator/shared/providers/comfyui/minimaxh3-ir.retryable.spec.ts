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
    };
    process.env.MINIMAXH3_IR_BACKEND = 'openh3';
    process.env.MINIMAXH3_IR_OPENH3_MODE = 'direct';
    process.env.MINIMAXH3_IR_OPENH3_URL = 'http://sidecar.test';
    process.env.MINIMAXH3_IR_RETRY_DELAY_MS = '0';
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
});
