/**
 * IR 参考图「内联模式」用例(2026-11-20)
 *
 * 背景:vLLM 自己抓远程图会撞抓图超时(默认 5s;5.5MB 图实测要 11s+)
 * → aiohttp TimeoutError → str(e) 是空串 → vLLM 抛 500 detail="" → sidecar 转 502
 * → 平台看到「未归类的 IR 错误」。平台侧下载+压缩后内联可消除这个失败模式。
 *
 * 本组锁定三条口径:
 * 1. 全部下载成功 → 送出的都是 data URL(数量与入参一致);
 * 2. 单张下载瞬时失败 → **该图退回原始 URL,其余仍是 data URL**(按图混合,不连坐);
 * 3. 确认已死的图 → 剔除并重编号(不被内联掩盖)。
 */
import { resetOpenH3InlineCache } from './openh3/openh3-image-inline';

const mockPostWrite = jest.fn();
jest.mock('./openh3/openh3-direct', () => ({
  ...jest.requireActual('./openh3/openh3-direct'),
  postOpenH3DirectWrite: (...args: unknown[]) => mockPostWrite(...args),
}));

function pngBytes(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
  ]);
}

describe('MinimaxH3IrService 参考图内联(默认开启)', () => {
  let ServiceClass: any;
  let oldEnv: Record<string, string | undefined>;

  const baseInputs = {
    prompt: '甲说{下午三点。}',
    duration: 13,
    ratio: '9:16',
    imageUrls: ['https://oss/1.png', 'https://oss/2.png', 'https://oss/3.png'],
    imageRoles: ['reference_image', 'reference_image', 'reference_image'],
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
    // 默认口径就是内联开启(显式写出以免依赖默认值漂移)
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
    // 模块级字节缓存跨用例存活 → 每个用例前清空,否则上一例下载过的图会直接命中缓存
    resetOpenH3InlineCache();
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

  const okStub = () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => pngBytes().buffer,
  });

  it('全部下载成功:送出 3 张 data URL(不再让 IR 服务器远程抓图)', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () => okStub());
    mockPostWrite.mockResolvedValue({ text: 'x', finishReason: 'stop' });
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 产物校验失败,忽略 */
    }
    const sent = sentImageUrls(0);
    expect(sent).toHaveLength(3);
    expect(sent.every((u) => u.startsWith('data:image/png;base64,'))).toBe(true);
  });

  it('单张下载瞬时失败:该图退回原始 URL,其余仍是 data URL(不连坐)', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).includes('2.png')) {
        const e: any = new Error('timeout');
        e.name = 'TimeoutError';
        throw e;
      }
      return okStub();
    });
    mockPostWrite.mockResolvedValue({ text: 'x', finishReason: 'stop' });
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 产物校验失败,忽略 */
    }
    const sent = sentImageUrls(0);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toBe('https://oss/2.png'); // 失败的那张退回原 URL
    expect(sent[0].startsWith('data:image/png;base64,')).toBe(true);
    expect(sent[2].startsWith('data:image/png;base64,')).toBe(true);
  });

  it('确认已死(HEAD 404)的图:剔除并重编号,不被内联掩盖', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      if (init?.method === 'HEAD' && String(url).includes('2.png')) {
        return { ok: false, status: 404, headers: { get: () => null } };
      }
      return okStub();
    });
    mockPostWrite.mockResolvedValue({ text: 'x', finishReason: 'stop' });
    const svc = makeService();
    try {
      await svc.callContextIrApiLoop(baseInputs, 'model-1', 'ep-1', 0);
    } catch {
      /* 产物校验失败,忽略 */
    }
    const sent = sentImageUrls(0);
    expect(sent).toHaveLength(2);
    expect(sent.every((u) => u.startsWith('data:image/png;base64,'))).toBe(true);
  });
});
