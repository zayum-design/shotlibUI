import {
  buildDramaVideoAssetNaming,
  buildDramaVideoAssetNamingSafe,
} from './drama-video-naming.helper';

describe('buildDramaVideoAssetNaming', () => {
  it('生成用户约定的分集目录和模型分辨率文件名', () => {
    expect(
      buildDramaVideoAssetNaming({
        episodeNumber: 5,
        episodeIndex: 1,
        modelId: 'minimax-h3-r2v-turbo-fast',
        resolution: '720p',
      }),
    ).toEqual({
      subdirectory: 'E05',
      baseName: 'ep_2_minimax-h3-r2v-turbo-fast_720p',
    });
  });

  it('保留现有模型 ID 中的单点号', () => {
    expect(
      buildDramaVideoAssetNaming({
        episodeNumber: 5,
        episodeIndex: 1,
        modelId: 'wan2.7-r2v',
        resolution: '720p',
      })?.baseName,
    ).toBe('ep_2_wan2.7-r2v_720p');
  });

  it('分集号超过两位时自然扩展', () => {
    expect(
      buildDramaVideoAssetNaming({
        episodeNumber: 100,
        episodeIndex: 0,
        modelId: 'model-1',
        resolution: '1080p',
      })?.subdirectory,
    ).toBe('E100');
  });

  it('旧客户端完全不传坐标时保持旧命名', () => {
    expect(
      buildDramaVideoAssetNaming({ modelId: 'model-1', resolution: '720p' }),
    ).toBeUndefined();
  });

  it.each([
    [{ episodeNumber: 5, modelId: 'model-1', resolution: '720p' }],
    [{ episodeIndex: 1, modelId: 'model-1', resolution: '720p' }],
    [
      {
        episodeNumber: 5,
        episodeIndex: -1,
        modelId: 'model-1',
        resolution: '720p',
      },
    ],
    [
      {
        episodeNumber: 5,
        episodeIndex: 1,
        modelId: '../model',
        resolution: '720p',
      },
    ],
    [
      {
        episodeNumber: 5,
        episodeIndex: 1,
        modelId: 'model-1',
        resolution: '720p/../',
      },
    ],
  ])('非法或不完整命名参数在提交前报错: %j', (input) => {
    expect(() => buildDramaVideoAssetNaming(input as any)).toThrow();
  });
});

describe('buildDramaVideoAssetNamingSafe（状态查询路径）', () => {
  it('合法参数照常产出命名', () => {
    expect(
      buildDramaVideoAssetNamingSafe({
        episodeNumber: 5,
        episodeIndex: 1,
        modelId: 'minimax-h3-r2v-turbo-fast',
        resolution: '720p',
      }),
    ).toEqual({
      subdirectory: 'E05',
      baseName: 'ep_2_minimax-h3-r2v-turbo-fast_720p',
    });
  });

  it('刷新恢复时 episodeIndex=-1 应退回旧随机命名而不是抛错', () => {
    // 这是「页面刷新后任务立刻变成错误」的根因：
    // store 未加载完 → findIndex=-1 → 严格校验抛错 → 状态查询失败 → 任务被判失败
    expect(
      buildDramaVideoAssetNamingSafe({
        episodeNumber: 1,
        episodeIndex: -1,
        modelId: 'minimax-h3-r2v-hd',
        resolution: '720p',
      }),
    ).toBeUndefined();
  });

  it.each([
    [{ episodeNumber: 1, modelId: 'model-1', resolution: '720p' }],
    [{ episodeIndex: 1, modelId: 'model-1', resolution: '720p' }],
    [{ episodeNumber: 0, episodeIndex: 0, modelId: 'model-1', resolution: '720p' }],
    [{ episodeNumber: 1, episodeIndex: 0, modelId: '../m', resolution: '720p' }],
  ])('非法或不完整命名参数一律退回旧随机命名而不抛错: %j', (input) => {
    expect(buildDramaVideoAssetNamingSafe(input as any)).toBeUndefined();
  });
});
