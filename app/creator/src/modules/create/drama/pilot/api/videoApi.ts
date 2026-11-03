/**
 * 视频截帧 API（片段衍生用：截取上一片段视频尾帧上传素材库）
 *
 * 端点与 body 逐字段对照 creator workflowStore.episode.derive.ts 的 captureFrameAsset：
 *   POST /api/creator/video/capture-last-frame {videoUrl, projectId}
 *   POST /api/creator/video/capture-frame      {videoUrl, projectId, timestamp}
 * 后端直接下载视频截帧，无浏览器 CORS 限制。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse } from '../contracts/types';

export interface CaptureFrameData {
  assetId: string;
  url: string;
  filename: string;
}

/**
 * 截取视频帧并上传素材库（timestamp 缺省截最后一帧）
 */
export async function captureFrameApi(
  videoUrl: string,
  projectId: string,
  timestamp?: number,
): Promise<ApiResponse<CaptureFrameData>> {
  const endpoint = timestamp == null ? '/api/creator/video/capture-last-frame' : '/api/creator/video/capture-frame';
  console.log('[pilot-api] POST', endpoint, 'timestamp:', timestamp);
  return apiRequest<CaptureFrameData>(buildUrl(endpoint), {
    method: 'POST',
    body: timestamp == null ? { videoUrl, projectId } : { videoUrl, projectId, timestamp },
  });
}
