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

/**
 * 状态查询路径的命名构建：**命名参数非法时不抛错**，退回 undefined（旧随机命名）。
 *
 * 背景（2026-11-07）：页面刷新后恢复轮询时，workflow 数据可能尚未加载完，
 * 前端算出的 episodeIndex 为 -1 → 严格校验直接抛错 →
 * 「视频资产命名要求 episodeIndex 为大于等于 0 的整数」→
 * 状态查询返回失败 → 前端把**正在生成**的任务判成失败。
 *
 * 命名只影响「完成态转存」的文件名（不影响任务本身能否跑完），
 * 因此查询路径必须容错；**提交路径**仍用严格的 buildDramaVideoAssetNaming
 * （生成前拦截，避免产物命名不一致）。
 */
export function buildDramaVideoAssetNamingSafe(
  input: DramaVideoNamingInput,
): AiAssetNamingTemplate | undefined {
  try {
    return buildDramaVideoAssetNaming(input);
  } catch (error: any) {
    console.warn(
      `[视频资产命名] 命名参数非法(${error?.message || error})，退回旧随机命名`,
    );
    return undefined;
  }
}
