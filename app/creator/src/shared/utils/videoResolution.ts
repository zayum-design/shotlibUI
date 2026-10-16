import type { ModelConfig } from '../types';

export interface VideoResolutionOption {
  value: string;
  label: string;
}

/**
 * 视频分辨率选项：按模型 model.json supports.resolutions 生成
 * （如 Seedance 2.5 的 480p/720p、MiniMax-H3 的 768P/2K）；
 * 未配置 resolutions 列表的模型回退到默认 720p/1080p
 */
export function getVideoResolutionOptions(model?: ModelConfig): VideoResolutionOption[] {
  const list = model?.supports?.resolutions;
  if (Array.isArray(list) && list.length > 0) {
    return list.map((r: unknown) => {
      const value = String(r);
      return { value, label: value };
    });
  }
  return [
    { value: '720p', label: '720p' },
    { value: '1080p', label: '1080p' },
  ];
}
