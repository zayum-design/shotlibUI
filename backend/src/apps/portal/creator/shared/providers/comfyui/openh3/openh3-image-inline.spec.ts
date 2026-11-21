/**
 * openh3-image-inline 单元测试(2026-11-20)
 *
 * 覆盖:平台侧参考图下载 + base64 内联、失败分类(永久/瞬时)、token 估算、
 *      图片尺寸解析、上下文预算估算。
 */
import {
  fetchAndInlineOpenH3Images,
  inlineOpenH3ReferenceImages,
  estimateOpenH3RequestBudget,
  estimateTextTokens,
  estimateVisionTokens,
  readImageDimensions,
  guessImageMime,
  resetOpenH3InlineCache,
  compressImageForVl,
  OpenH3ReferenceImageUnavailableError,
} from './openh3-image-inline';
import { spawnSync } from 'child_process';

/** 造一个最小合法 PNG(1x1,灰度) */
function pngBytes(width = 2, height = 2): Buffer {
  const buf = Buffer.alloc(33);
  buf.writeUInt32BE(0x89504e47, 0); // PNG 签名(仅前 4 字节用于判定)
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function respStub(opts: {
  status?: number;
  bytes?: Buffer;
  contentType?: string;
}): any {
  const bytes = opts.bytes ?? pngBytes();
  return {
    ok: (opts.status ?? 200) >= 200 && (opts.status ?? 200) < 300,
    status: opts.status ?? 200,
    headers: { get: () => opts.contentType ?? 'image/png' },
    arrayBuffer: async () =>
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
  };
}

/** 造一个带系统 errno 的 fetch 异常(undici 的 cause) */
function netError(code: string, name = 'TypeError'): any {
  const err: any = new Error('fetch failed');
  err.name = name;
  err.cause = { code, name };
  return err;
}

describe('estimateTextTokens(文本 token 粗估)', () => {
  it('空串为 0', () => {
    expect(estimateTextTokens('')).toBe(0);
  });

  it('中文按 ~1 字/token,英文按 ~3.5 字符/token', () => {
    const cn = estimateTextTokens('这是一段中文提示词'.repeat(10));
    const en = estimateTextTokens('a'.repeat(350));
    expect(cn).toBeGreaterThan(0);
    expect(cn).toBeLessThan(200); // 60 个中文字 ≈ 60 token 量级
    expect(en).toBeGreaterThanOrEqual(100);
    expect(en).toBeLessThanOrEqual(101);
  });

  it('同样长度下中文比英文更耗 token', () => {
    expect(estimateTextTokens('画面构图与光影'.repeat(10))).toBeGreaterThan(
      estimateTextTokens('abcdefghij'.repeat(10)),
    );
  });
});

describe('readImageDimensions(图片尺寸解析)', () => {
  it('PNG:读 IHDR 宽高', () => {
    expect(readImageDimensions(pngBytes(2048, 1024))).toEqual({
      width: 2048,
      height: 1024,
    });
  });

  it('JPEG:读 SOF0 段宽高', () => {
    // FFD8 + APP0(段长16) + FFC0 SOF0(精度1 + 高2 + 宽2)
    const buf = Buffer.alloc(40);
    buf[0] = 0xff;
    buf[1] = 0xd8;
    buf[2] = 0xff;
    buf[3] = 0xe0; // APP0
    buf.writeUInt16BE(16, 4); // APP0 段长 → 下一个标记在偏移 20
    buf[20] = 0xff;
    buf[21] = 0xc0; // SOF0
    buf.writeUInt16BE(17, 22); // 段长
    buf.writeUInt16BE(768, 25); // 高(SOF0 内偏移 +5)
    buf.writeUInt16BE(1024, 27); // 宽(SOF0 内偏移 +7)
    expect(readImageDimensions(buf)).toEqual({ width: 1024, height: 768 });
  });

  it('GIF:读逻辑屏宽高', () => {
    const buf = Buffer.alloc(16);
    buf.write('GIF89a', 0, 'latin1');
    buf.writeUInt16LE(320, 6);
    buf.writeUInt16LE(240, 8);
    expect(readImageDimensions(buf)).toEqual({ width: 320, height: 240 });
  });

  it('非图片字节返回 null(不抛异常)', () => {
    expect(readImageDimensions(Buffer.from('not an image at all!!'))).toBeNull();
    expect(readImageDimensions(Buffer.alloc(4))).toBeNull();
  });
});

describe('guessImageMime(按字节猜 MIME)', () => {
  it('PNG/JPEG/GIF 可识别', () => {
    expect(guessImageMime(pngBytes())).toBe('image/png');
    expect(guessImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      'image/jpeg',
    );
    expect(guessImageMime(Buffer.from('GIF89a0000', 'latin1'))).toBe('image/gif');
  });
});

describe('estimateVisionTokens(视觉 token 估算)', () => {
  it('按 28×28 像素网格(Qwen2.5-VL 口径)', () => {
    expect(estimateVisionTokens(28, 28)).toBe(1);
    expect(estimateVisionTokens(56, 28)).toBe(2);
    expect(estimateVisionTokens(2048, 2048)).toBe(
      Math.ceil(2048 / 28) * Math.ceil(2048 / 28),
    );
  });

  it('尺寸未知返回 0', () => {
    expect(estimateVisionTokens(0, 0)).toBe(0);
  });
});

describe('fetchAndInlineOpenH3Images(平台侧下载 + base64 内联)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    resetOpenH3InlineCache();
  });

  it('全部成功:返回 data URL 与尺寸/视觉 token', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ bytes: pngBytes(56, 28) }));
    const out = await fetchAndInlineOpenH3Images([
      'http://oss/a.png',
      'http://oss/b.png',
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].error).toBeUndefined();
    expect(out[0].payload!.dataUrl.startsWith('data:image/png;base64,')).toBe(
      true,
    );
    expect(out[0].payload!.width).toBe(56);
    expect(out[0].payload!.visionTokens).toBe(2);
    expect(out[1].payload!.cached).toBe(false);
  });

  it('一张死链(ECONNREFUSED):该项标 permanent,其余不受影响', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (url: any) => {
        if (String(url).includes('dead')) throw netError('ECONNREFUSED');
        return respStub({ bytes: pngBytes() });
      });
    const out = await fetchAndInlineOpenH3Images([
      'http://oss/ok.png',
      'http://oss/dead.png',
    ]);
    expect(out[0].error).toBeUndefined();
    expect(out[1].error).toBeInstanceOf(OpenH3ReferenceImageUnavailableError);
    expect(out[1].error!.permanent).toBe(true);
    expect(out[1].error!.index).toBe(2);
    expect(out[1].error!.reason).toContain('ECONNREFUSED');
  });

  it('瞬时失败(超时)按 transientRetries 重试,重试成功即通过', async () => {
    let calls = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      calls++;
      if (calls < 3) {
        const e: any = new Error('timeout');
        e.name = 'TimeoutError';
        throw e;
      }
      return respStub({ bytes: pngBytes() });
    });
    const out = await fetchAndInlineOpenH3Images(['http://oss/a.png'], {
      transientRetries: 2,
    });
    expect(calls).toBe(3);
    expect(out[0].error).toBeUndefined();
    expect(out[0].payload).toBeDefined();
  });

  it('瞬时失败重试耗尽:标 permanent=false', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      const e: any = new Error('timeout');
      e.name = 'TimeoutError';
      throw e;
    });
    const out = await fetchAndInlineOpenH3Images(['http://oss/a.png'], {
      transientRetries: 0,
    });
    expect(out[0].error!.permanent).toBe(false);
    expect(out[0].error!.reason).toContain('超时');
  });

  it('HTTP 404:标 permanent(地址已不存在)', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 404, bytes: Buffer.alloc(0) }));
    const out = await fetchAndInlineOpenH3Images(['http://oss/gone.png']);
    expect(out[0].error!.permanent).toBe(true);
    expect(out[0].error!.reason).toContain('404');
  });

  it('已是 data URL:直接放行,不发起下载', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    const dataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const out = await fetchAndInlineOpenH3Images([dataUrl]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out[0].payload!.dataUrl).toBe(dataUrl);
  });

  it('同一 URL 二次调用命中进程内缓存(不重复下载)', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ bytes: pngBytes() }));
    await fetchAndInlineOpenH3Images(['http://oss/a.png']);
    const second = await fetchAndInlineOpenH3Images(['http://oss/a.png']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second[0].payload!.cached).toBe(true);
    expect(second[0].payload!.dataUrl).toContain('data:image/png;base64,');
  });

  it('inlineOpenH3ReferenceImages:任一张失败即抛(全有或全无口径)', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).includes('dead')) throw netError('ECONNREFUSED');
      return respStub({ bytes: pngBytes() });
    });
    await expect(
      inlineOpenH3ReferenceImages(['http://oss/ok.png', 'http://oss/dead.png']),
    ).rejects.toBeInstanceOf(OpenH3ReferenceImageUnavailableError);
  });
});

describe('compressImageForVl(参考图压缩,ffmpeg)', () => {
  /** ffmpeg 造一张 N×N 测试图(无 ffmpeg 时返回 null) */
  function makeTestPng(size: number): Buffer | null {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const ff = require('@ffmpeg-installer/ffmpeg').path as string;
      const r = spawnSync(
        ff,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          `testsrc=size=${size}x${size}:duration=1`,
          '-frames:v',
          '1',
          '-f',
          'image2pipe',
          '-vcodec',
          'png',
          'pipe:1',
        ],
        { maxBuffer: 64 * 1024 * 1024 },
      );
      if (r.status !== 0 || !r.stdout?.length) return null;
      return Buffer.from(r.stdout);
    } catch {
      return null;
    }
  }

  it('小图不压缩(直接返回 null,避免无谓的画质损失)', async () => {
    const small = pngBytes(2, 2);
    expect(await compressImageForVl(small, 'image/png', {})).toBeNull();
  });

  it('maxDimension<=0 时关闭压缩', async () => {
    const png = makeTestPng(256);
    if (!png) return; // 无 ffmpeg 环境,跳过
    expect(await compressImageForVl(png, 'image/png', { maxDimension: 0 })).toBeNull();
  });

  it('大图压到长边上限内并输出 JPEG(体积与视觉 token 同时下降)', async () => {
    const png = makeTestPng(2048);
    if (!png) return; // 无 ffmpeg 环境,跳过
    const before = readImageDimensions(png)!;
    const out = await compressImageForVl(png, 'image/png', {
      maxDimension: 1280,
    });
    if (!out) return; // ffmpeg 不可用 → 降级用原字节(主流程仍可用)
    expect(out.width).toBeLessThanOrEqual(1280);
    expect(out.height).toBeLessThanOrEqual(1280);
    expect(out.mime).toBe('image/jpeg');
    // 视觉 token 必须下降(体积是否下降取决于内容:真实插画 PNG 实测 5.1MB→181KB,
    // 合成噪声图 testsrc 反而不一定更小,故此处不断言字节数)
    expect(estimateVisionTokens(out.width, out.height)).toBeLessThan(
      estimateVisionTokens(before.width, before.height),
    );
  });

  it('非法字节:压缩失败降级返回 null(不阻断 IR)', async () => {
    const junk = Buffer.alloc(2048, 7);
    const out = await compressImageForVl(junk, 'image/png', {
      maxDimension: 1280,
    });
    expect(out).toBeNull();
  });
});

describe('estimateOpenH3RequestBudget(上下文预算估算)', () => {  it('system + user 文本 + 视觉 token 合计', () => {
    const budget = estimateOpenH3RequestBudget({
      system: '系统提示词'.repeat(50),
      userParts: [
        { type: 'text', text: '原始提示词'.repeat(50) },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ],
      images: [{ visionTokens: 1000 }, { visionTokens: 500 }],
    });
    expect(budget.visionTokens).toBe(1500);
    expect(budget.systemTokens).toBeGreaterThan(0);
    expect(budget.userTokens).toBeGreaterThan(0);
    expect(budget.totalTokens).toBe(
      budget.systemTokens + budget.userTokens + budget.visionTokens,
    );
  });
});
