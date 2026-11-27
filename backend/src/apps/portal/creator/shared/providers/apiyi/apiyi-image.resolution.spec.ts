/**
 * API易(apiyi)图片分辨率档位契约（2026-11-23）
 *
 * apiyi 走 OpenAI 兼容的 chat/completions 通道，size 由**厂商能力声明**
 * supports.max_resolution 封顶（不再硬编码 2048）：
 *   - 声明 2048x2048 的模型 ⇒ 业务层要 4K 档也只能出 2K（降级在厂商层）
 *   - 声明 4096x4096 的模型 ⇒ 业务层要 4K 档就出 4K
 *
 * 本 spec 锁住：① 封顶读配置而非硬编码；② 当前渠道声明 2K ⇒ 4K 档请求被降级。
 */
import { ApiYiImageAdapter } from './apiyi-image.adapter';

const modelJson = require('./model.json');
const VARIANTS: any[] = modelJson?.variants || [];

function makeAdapter(): any {
  const adapter = new ApiYiImageAdapter();
  (adapter as any).doInitialize();
  return adapter;
}

function sizeOf(
  adapter: any,
  modelId: string,
  parameters: Record<string, any>,
): string | undefined {
  const body = adapter.transformRequest({
    modelId,
    taskType: 'image',
    operation: 'generate',
    input: { text: '测试提示词' },
    parameters,
  });
  return body.size;
}

describe('apiyi 尺寸封顶', () => {
  const adapter = makeAdapter();

  it('能力声明齐全（当前渠道声明 2K 上限）', () => {
    const v = VARIANTS.find((x) => x.id === 'gpt-image-2.5-all');
    expect(v).toBeDefined();
    expect(v.supports.max_resolution).toBe('2048x2048');
    expect(v.supports.resolutions).toContain('2k');
    expect(v.supports.resolutions).not.toContain('4k');
  });

  it('业务层要 4K 档 ⇒ 按厂商声明封顶出 2K（降级）', () => {
    expect(
      sizeOf(adapter, 'gpt-image-2.5-all', {
        aspectRatio: '16:9',
        resolution: '4k',
        width: 4096,
        height: 2304,
      }),
    ).toBe('2048x1152');
  });

  it('比例透传不受档位影响（aspect_ratio / aspectRatio 都要给）', () => {
    const body = adapter.transformRequest({
      modelId: 'gpt-image-2.5-all',
      taskType: 'image',
      operation: 'generate',
      input: { text: 'x' },
      parameters: { aspectRatio: '3:4', resolution: '4k' },
    });
    expect(body.aspect_ratio).toBe('3:4');
    expect(body.aspectRatio).toBe('3:4');
    expect(body.size).toBe('1536x2048');
  });
});
