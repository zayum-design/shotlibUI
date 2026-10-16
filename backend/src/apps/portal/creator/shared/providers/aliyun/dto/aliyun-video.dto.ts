/**
 * 阿里云视频服务相关的 DTO 和接口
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
  parameters?: Record<string, any>;
}

// 参考图/视频/音频视频生成请求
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
  parameters?: Record<string, any>;
}

// 阿里云媒体素材（i2v / r2v 新协议）
export interface AliyunMedia {
  type:
    | 'first_frame'
    | 'last_frame'
    | 'driving_audio'
    | 'first_clip'
    | 'reference_image'
    | 'reference_video';
  url: string;
  reference_voice?: string;
}
