import type { ModelConfig } from '../types';

export interface VideoResolutionOption {
  value: string;
  label: string;
}

/**
 * 档位显示标签修正
 *
 * 档位值(提交/存储用)保持小写 '4k'(与后端 comfyui-shared.ts 的
 * RESOLUTION_UPSCALE_4K、model.json 的 supports.resolutions 一致),
 * 只在**展示**时改成通用写法 '4K'。
 */
const RESOLUTION_DISPLAY_LABEL: Record<string, string> = {
  '4k': '4K',
};

/**
 * 档位值的显示写法（'4k' → '4K'；其余原样）
 *
 * 用于**已有值**的展示（视频徽标、任务快照），与 getVideoResolutionOptions
 * 的下拉选项走同一套映射，避免同一档位在两处显示成不同写法。
 */
export function resolutionDisplayLabel(value?: string): string | undefined {
  if (!value) return undefined;
  return RESOLUTION_DISPLAY_LABEL[value] || value;
}

/**
 * 视频分辨率选项：按模型 model.json supports.resolutions 生成
 * （如 Seedance 2.5 的 480p/720p、MiniMax-H3 的 768P/2K、ComfyUI 优化高清版的 4K）；
 * 未配置 resolutions 列表的模型回退到默认 720p/1080p
 */
export function getVideoResolutionOptions(model?: ModelConfig): VideoResolutionOption[] {
  const list = model?.supports?.resolutions;
  if (Array.isArray(list) && list.length > 0) {
    return list.map((r: unknown) => {
      const value = String(r);
      return { value, label: RESOLUTION_DISPLAY_LABEL[value] || value };
    });
  }
  return [
    { value: '720p', label: '720p' },
    { value: '1080p', label: '1080p' },
  ];
}

/**
 * 徽标候选表支持的档位层级（**单一事实源**）
 *
 * 与 `EpisodeCardVideoPanel.tsx` 的候选表共用这一份：层级集合与候选表必须一致，
 * 否则 allowedLevels 会指向候选表里不存在的层级 → 候选池为空 → 徽标函数崩溃
 * （2026-11-23 复审发现：'768p' 曾导致 h3c 变体出片后整张卡白屏）。
 *
 * 新增档位时：① 在这里加层级；② 在候选表的 RESOLUTION_BASE 加基准尺寸；
 * ③ 在 resolutionOptionLevel 里加映射。三处缺一不可。
 */
export const VIDEO_RESOLUTION_LEVELS = [
  240, 480, 540, 720, 768, 1080, 1440, 2160,
] as const;

/** 该层级是否在候选表里（不在则不应进入 allowedLevels） */
export function isKnownResolutionLevel(level: number): boolean {
  return (VIDEO_RESOLUTION_LEVELS as readonly number[]).includes(level);
}

/**
 * 档位值 → 可比较的数值层级
 *
 * ⚠️ 必须与「徽标候选表里的层级集合」对齐（见
 * EpisodeCardVideoPanel.tsx 的 RESOLUTION_LEVELS）：本函数返回值会被用来
 * 过滤候选表，**返回了候选表里不存在的层级 → 候选池为空 → 徽标函数崩溃**
 * （2026-11-23 复审发现：'768p' 走 parseInt 得 768，而候选表原本只有
 * 240/480/540/720/1080/2160 → h3c 变体选中后视频元数据一加载就白屏）。
 *
 * 映射依据（后端 model.json 里视频变体的真实取值）：
 *   - '4k' → 2160（4K 高度基准；parseInt('4k')=NaN 会让它被当无效值丢弃）
 *   - '768p'/'768P' → 768（H3 原生短边档，产物 1344×768）
 *   - '2K' → 1440（MiniMax-H3 的 2K 档）
 *   - '1k'/'2k' → 0（图片链路档位，视频徽标不使用 → 被过滤掉）
 */
export function resolutionOptionLevel(value: string): number {
  const v = String(value ?? '').trim();
  if (v === '4k') return 2160;
  if (v === '768p' || v === '768P') return 768;
  if (v === '2K') return 1440;
  if (v === '1k' || v === '2k') return 0;
  return parseInt(v, 10) || 0;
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
