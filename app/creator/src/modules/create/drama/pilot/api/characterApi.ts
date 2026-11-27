/**
 * 角色图像生成 API（步骤 6：逐角色循环 头像→多视图→形象照）
 *
 * 端点与 body 字段严格按契约文档 §4；
 * body 字段名对照 creator characterApi.ts 的 buildGenerateXxxRequestBody 系列。
 * pilot 统一为 body 对象入参，preview/async/projectId/episodeNumber 由调用方在 body 里透传。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse } from '../contracts/types';

/** 头像生成请求体（契约 §4；来源对照 buildGenerateAvatarRequestBody） */
export interface GenerateAvatarBody {
  avatarPrompt: string;
  model?: string;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：后端拼在模板段之后、角色描述之前 */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各自独立的一段）：
   * 由后端 GET /api/creator/script/art-style-hints 派生，pilot 与 creator 共用同一端点。
   */
  styleSystemPrompt?: string;
  /** 参考头像 URL（年龄阶段拆分角色跨阶段参考用） */
  referenceAvatarUrl?: string;
  /** 角色头像属于项目级资产（episode_number=0），跨集统一 */
  episodeNumber?: number;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 头像生成响应 data */
export interface GenerateAvatarData {
  avatarUrls: string[];
  avatarAssetIds?: string[];
}

/**
 * POST /api/creator/character/{id}/avatar
 * 生成角色头像
 */
export async function generateAvatarApi(
  characterId: string,
  body: GenerateAvatarBody,
): Promise<ApiResponse<GenerateAvatarData>> {
  console.log('[pilot-api] POST /api/creator/character/{id}/avatar characterId:', characterId, 'model:', body.model);
  return apiRequest<GenerateAvatarData>(
    buildUrl('/api/creator/character/{id}/avatar', { id: characterId }),
    { method: 'POST', body },
  );
}

/** 多视图（全身照）生成请求体（契约 §4；来源对照 buildGenerateCharacterViewsRequestBody） */
export interface GenerateCharacterViewsBody {
  /** referenceAvatarUrl 缺省时后端默认取当前头像 */
  referenceAvatarUrl?: string;
  model?: string;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：后端拼在模板段之后、角色描述之前 */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各自独立的一段）：
   * 由后端 GET /api/creator/script/art-style-hints 派生，pilot 与 creator 共用同一端点。
   */
  styleSystemPrompt?: string;
  imagePrompt?: string;
  /** 尺寸业务语义直传（厂商层解析 size），如 '16:9' */
  aspectRatio?: string;
  episodeNumber?: number;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 多视图生成响应 data（fullBodyUrls 现多为 1 张） */
export interface GenerateCharacterViewsData {
  fullBodyUrls: string[];
  fullBodyAssetIds?: string[];
}

/**
 * POST /api/creator/character/{id}/views
 * 生成角色多视图（基于头像参考图）
 */
export async function generateCharacterViewsApi(
  characterId: string,
  body: GenerateCharacterViewsBody,
): Promise<ApiResponse<GenerateCharacterViewsData>> {
  console.log('[pilot-api] POST /api/creator/character/{id}/views characterId:', characterId, 'model:', body.model);
  return apiRequest<GenerateCharacterViewsData>(
    buildUrl('/api/creator/character/{id}/views', { id: characterId }),
    { method: 'POST', body },
  );
}

/** 形象照生成请求体（契约 §4；来源对照 GenerateCharacterPortraitRequest） */
export interface GenerateCharacterPortraitBody {
  /** 头像参考图 URL（必填） */
  avatarUrl: string;
  portraitPrompt: string;
  model?: string;
  count?: number;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：后端拼在模板段之后、角色描述之前 */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各自独立的一段）：
   * 由后端 GET /api/creator/script/art-style-hints 派生，pilot 与 creator 共用同一端点。
   */
  styleSystemPrompt?: string;
  aspectRatio?: string;
  episodeNumber?: number;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 形象照生成响应 data */
export interface GenerateCharacterPortraitData {
  portraitUrls: string[];
  portraitAssetIds?: string[];
}

/**
 * POST /api/creator/character/{id}/portrait
 * 生成短剧角色形象图（基于头像参考图）
 * 形象照耗时可超默认 180s，放宽到 5 分钟（与 creator 一致）
 */
export async function generateCharacterPortraitApi(
  characterId: string,
  body: GenerateCharacterPortraitBody,
): Promise<ApiResponse<GenerateCharacterPortraitData>> {
  console.log('[pilot-api] POST /api/creator/character/{id}/portrait characterId:', characterId, 'count:', body.count);
  return apiRequest<GenerateCharacterPortraitData>(
    buildUrl('/api/creator/character/{id}/portrait', { id: characterId }),
    { method: 'POST', body, timeoutMs: 5 * 60 * 1000 },
  );
}

/** 单张多视图重生成请求体（契约 §4；来源对照 buildRegenerateViewRequestBody） */
export interface RegenerateFullBodyBody {
  prompt?: string;
  model?: string;
  imagePrompt?: string;
  globalPrompt?: string;
  aspectRatio?: string;
  episodeNumber?: number;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 单张多视图重生成响应 data（单张 URL+assetId） */
export interface RegenerateFullBodyData {
  imageUrl: string;
  imageAssetId?: string;
  index?: number;
}

/**
 * POST /api/creator/character/{characterId}/fullbody/{viewType}
 * 重新生成单张多视图（viewType 传索引，与 creator 的 regenerateViewApi 兼容）
 */
export async function regenerateFullBodyApi(
  characterId: string,
  viewType: string,
  body: RegenerateFullBodyBody,
): Promise<ApiResponse<RegenerateFullBodyData>> {
  console.log('[pilot-api] POST /api/creator/character/{characterId}/fullbody/{viewType} characterId:', characterId, 'viewType:', viewType);
  return apiRequest<RegenerateFullBodyData>(
    buildUrl('/api/creator/character/{characterId}/fullbody/{viewType}', { characterId, viewType }),
    { method: 'POST', body },
  );
}
