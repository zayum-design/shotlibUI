import { DramaAssetProcessorService } from './drama-asset-processor.service';

describe('DramaAssetProcessorService 视频导出命名', () => {
  let service: DramaAssetProcessorService;

  beforeEach(() => {
    service = new DramaAssetProcessorService(
      {} as any,
      { getOSSConfig: () => ({ customDomain: '' }) } as any,
      {} as any,
    );
  });

  it('新规范资产直接复用 OSS basename', () => {
    const used = new Set<string>();
    const name = (service as any).buildDramaVideoFileName(
      { model: 'other-model', videoResolution: '1080p' },
      1,
      'https://oss/uploads/ai-assets/1/drama/p1/video/E05/ep_2_minimax-h3-r2v-turbo-fast_720p_v2.mp4',
      undefined,
      used,
    );
    expect(name).toBe('ep_2_minimax-h3-r2v-turbo-fast_720p_v2.mp4');
  });

  it('模型 ID 中的点号在 OSS 与导出名中原样保留', () => {
    const used = new Set<string>();
    const name = (service as any).buildDramaVideoFileName(
      { model: 'wan2.7-r2v', videoResolution: '720p' },
      1,
      'https://oss/video/E05/ep_2_wan2.7-r2v_720p.mp4',
      undefined,
      used,
    );
    expect(name).toBe('ep_2_wan2.7-r2v_720p.mp4');
  });

  it('旧资产按视频自身元数据命名，不使用标题拼音', () => {
    const used = new Set<string>();
    const name = (service as any).buildDramaVideoFileName(
      { title: '片段1：从地上睁眼', model: 'new-setting', videoResolution: '1080p' },
      1,
      'https://oss/video/ai_1793491129322_74fb58.mp4',
      { model: 'old-model', resolution: '720p', version: 1 },
      used,
    );
    expect(name).toBe('ep_2_old-model_720p.mp4');
  });

  it('不同 URL 重名时递增版本，zip 内不覆盖', () => {
    const used = new Set<string>();
    const episode = { model: 'model-1', videoResolution: '720p' };
    const first = (service as any).buildDramaVideoFileName(
      episode,
      1,
      'https://oss/video/ai_first.mp4',
      { version: 1 },
      used,
    );
    const second = (service as any).buildDramaVideoFileName(
      episode,
      1,
      'https://oss/video/ai_second.mp4',
      { version: 1 },
      used,
    );
    const third = (service as any).buildDramaVideoFileName(
      episode,
      1,
      'https://oss/video/ai_third.webm',
      { version: 1 },
      used,
    );

    expect(first).toBe('ep_2_model-1_720p.mp4');
    expect(second).toBe('ep_2_model-1_720p_v2.mp4');
    expect(third).toBe('ep_2_model-1_720p.webm');
  });

  it('旧英文标题文件不会误判为新规范名称', () => {
    const name = (service as any).buildDramaVideoFileName(
      { model: 'model-1', videoResolution: '720p' },
      1,
      'https://oss/videos/E05/ep_2_opening_scene.mp4',
      undefined,
      new Set<string>(),
    );
    expect(name).toBe('ep_2_model-1_720p.mp4');
  });

  it('旧数据缺少生成参数时使用安全兜底值', () => {
    const name = (service as any).buildDramaVideoFileName(
      {},
      0,
      'https://oss/video/ai_old.mp4',
      undefined,
      new Set<string>(),
    );
    expect(name).toBe('ep_1_unknown-model_unknown-resolution.mp4');
  });
});
