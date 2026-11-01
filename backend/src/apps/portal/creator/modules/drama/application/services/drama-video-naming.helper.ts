import { AiAssetNamingTemplate } from '@/shared/upload/ai-asset-naming.type';

export interface DramaVideoNamingInput {
  episodeNumber?: number;
  episodeIndex?: number;
  modelId: string;
  resolution: string;
}

/**
 * drama 视频资产唯一命名规则。
 * 坐标均缺省表示旧客户端/非 drama 工作流，保留转存层旧随机命名；
 * 只传一个或字段非法则在提交模型前直接报错，避免生成后才静默改名。
 */
export function buildDramaVideoAssetNaming(
  input: DramaVideoNamingInput,
): AiAssetNamingTemplate | undefined {
  const { episodeNumber, episodeIndex, modelId, resolution } = input;
  if (episodeNumber === undefined && episodeIndex === undefined) {
    return undefined;
  }
  if (!Number.isInteger(episodeNumber) || (episodeNumber as number) < 1) {
    throw new Error('视频资产命名要求 episodeNumber 为大于等于 1 的整数');
  }
  if (!Number.isInteger(episodeIndex) || (episodeIndex as number) < 0) {
    throw new Error('视频资产命名要求 episodeIndex 为大于等于 0 的整数');
  }
  const safeValue = /^[a-zA-Z0-9_.-]+$/;
  if (!safeValue.test(modelId) || modelId.includes('..')) {
    throw new Error(`视频模型 ID 含不支持的文件名字符: ${modelId}`);
  }
  if (!safeValue.test(resolution) || resolution.includes('..')) {
    throw new Error(`视频分辨率含不支持的文件名字符: ${resolution}`);
  }

  return {
    subdirectory: `E${String(episodeNumber).padStart(2, '0')}`,
    baseName: `ep_${(episodeIndex as number) + 1}_${modelId}_${resolution}`,
  };
}
