import type { GeneratedVideo } from '@/shared/types/index';

export interface VideoNamingMetadata {
  model: string;
  resolution: string;
  /** 1=基础名；2 起对应 _v2、_v3 */
  version: number;
}

/** 轮询命名只读任务快照；旧任务无快照才回退到当前页面上下文 */
export function resolveVideoTaskNamingContext(
  episode: {
    model?: string;
    videoResolution?: string;
    videoGenerationMode?: GeneratedVideo['generationMode'];
    videoTaskNaming?: {
      episodeNumber: number;
      episodeIndex: number;
      modelId: string;
      resolution?: string;
      referenceMode: boolean;
    };
  } | undefined,
  fallback: { episodeNumber: number; episodeIndex: number },
) {
  const taskNaming = episode?.videoTaskNaming;
  return {
    modelId: taskNaming?.modelId || episode?.model,
    episodeNumber: taskNaming?.episodeNumber ?? fallback.episodeNumber,
    episodeIndex: taskNaming?.episodeIndex ?? fallback.episodeIndex,
    resolution: taskNaming?.resolution ?? episode?.videoResolution,
    referenceMode:
      taskNaming?.referenceMode ?? episode?.videoGenerationMode === 'reference_image',
  };
}

/** 从新规范 URL basename 解析视频自身参数，旧 ai_/厂商 URL 返回 null */
export function parseVideoNamingFromUrl(url: string): VideoNamingMetadata | null {
  try {
    const pathname = new URL(url, 'http://local.invalid').pathname;
    const basename = decodeURIComponent(pathname.split('/').pop() || '');
    const versionMatch = basename.match(/_v(\d+)\.[a-zA-Z0-9]+$/);
    const withoutVersion = versionMatch
      ? basename.replace(/_v\d+(?=\.[a-zA-Z0-9]+$)/, '')
      : basename;
    const match = withoutVersion.match(
      /^ep_\d+_(.+)_([a-zA-Z0-9-]+)\.[a-zA-Z0-9]+$/,
    );
    if (!match) return null;
    return {
      model: match[1],
      resolution: match[2],
      version: versionMatch ? Number(versionMatch[1]) : 1,
    };
  } catch {
    return null;
  }
}

/** 历史视频统一快照：优先视频 URL 自身元数据，旧资产才回退到片段设置 */
export function createGeneratedVideoSnapshot(
  episode: {
    generatedVideoUrl?: string;
    generatedVideoAssetId?: string;
    videoGenerationMode?: GeneratedVideo['generationMode'];
    model?: string;
    videoResolution?: string;
  },
  sequence: number,
): GeneratedVideo | null {
  const url = episode.generatedVideoUrl;
  if (!url) return null;
  const naming = parseVideoNamingFromUrl(url);
  return {
    url,
    sequence,
    createdAt: new Date().toISOString(),
    timestamp: Date.now(),
    generationMode: episode.videoGenerationMode,
    assetId: episode.generatedVideoAssetId,
    model: naming?.model ?? episode.model,
    resolution: naming?.resolution ?? episode.videoResolution,
    version: naming?.version,
  };
}
