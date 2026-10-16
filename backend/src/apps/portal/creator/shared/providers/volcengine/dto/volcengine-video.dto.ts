/**
 * 火山引擎视频服务相关的 DTO 和接口
 */

// 首尾帧视频生成请求
export interface VideoWithFramesRequest {
  modelId: string;
  firstFrameUrl: string;
  lastFrameUrl?: string;
  prompt: string;
  generateAudio?: boolean;
  ratio?: string;
  duration?: number;
  resolution?: string;
  frames?: number;
  seed?: number;
  cameraFixed?: boolean;
  serviceTier?: string;
  executionExpiresAfter?: number;
  returnLastFrame?: boolean;
  callbackUrl?: string;
  safetyIdentifier?: string;
  draft?: boolean;
  draftTaskId?: string;
  tools?: Array<{ type: string; [key: string]: any }>;
  referenceVideos?: string[];
  referenceAudios?: string[];
}

// 参考图视频生成请求
export interface VideoWithReferencesRequest {
  modelId: string;
  referenceImageUrls: string[];
  prompt: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  frames?: number;
  seed?: number;
  cameraFixed?: boolean;
  serviceTier?: string;
  executionExpiresAfter?: number;
  returnLastFrame?: boolean;
  callbackUrl?: string;
  safetyIdentifier?: string;
  draft?: boolean;
  draftTaskId?: string;
  tools?: Array<{ type: string; [key: string]: any }>;
  referenceVideos?: string[];
  referenceAudios?: string[];
}
