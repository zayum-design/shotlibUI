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

/**
 * 片段**生效分辨率**:与 UI 下拉显示口径完全一致(显示什么就提交什么)
 *
 * 背景(2026-11-11 实测根因):分辨率下拉的显示值是
 * `episode.videoResolution || '480p'`(纯显示兜底,**不回写片段**),
 * 而提交时送的是 `episode.videoResolution` 本身。片段没有该字段时
 * → 请求不带 resolution → 后端按自己的默认画布出片
 * (Pika 变体 canvas 声明首档是 720p)→ **用户选 480p、实际出 720p**
 * (实测:提交诊断 `resolution=(未传)` → 尺寸 768×1344)。
 *
 * 这里把显示口径抽成唯一实现,提交侧统一走它:
 *   1. 片段自身分辨率且该模型支持 → 用它;
 *   2. 否则 480p(UI 的兜底显示值);
 *   3. 否则模型声明的第一档(UI 显示 options[0])。
 */
export function resolveEffectiveVideoResolution(
  episodeResolution: string | undefined,
  model?: ModelConfig,
): string | undefined {
  const options = getVideoResolutionOptions(model);
  if (episodeResolution && options.some((o) => o.value === episodeResolution)) {
    return episodeResolution;
  }
  if (options.some((o) => o.value === '480p')) return '480p';
  return options[0]?.value;
}
