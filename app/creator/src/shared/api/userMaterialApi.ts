/**
 * 素材库 API（开源版 stub，由 oss-sync 整文件替换）
 *
 * 类型导出与商业版保持一致（保证调用方编译通过），
 * 真人资产/素材库等功能开源版不包含，返回失败响应——
 * 调用方统一按 `res.success && res.data` 判定，失败时展示 message 提示，不阻断核心流程。
 *
 * 例外：Seedance AIGC 合规送审（getOrCreateAigcGroup / createAigcAsset）为真实实现，
 * 后端走厂商专属路由 /api/creator/volcengine/aigc/*（volcengine-aigc-compliance.controller）。
 */
import { apiRequest } from '@/shared/config/api';

export interface UserMaterialItem {
  id: number;
  userId: number;
  assetType: string;
  sourceUrl: string;
  data?: Record<string, any>;
  name: string;
  createdAt: string;
  updatedAt: string;
}

// ===== 真人资产（火山 Seedance 独有，独立厂商路由）=====
export interface RealPersonAssetItem {
  id: number;
  groupId: string;
  assetId: string;
  sourceUrl: string;
  status: string;
  name: string;
}

export interface RealPersonGroupItem {
  id: number;
  groupId: string;
  name: string;
  avatarUrl: string;
  assetCount: number;
  assets: RealPersonAssetItem[];
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

const UNSUPPORTED: ApiResponse<never> = {
  success: false,
  data: null as never,
  message: '开源版不包含素材库功能',
};

/** GET /api/creator/user-materials?type=character|scene|... （通用素材库，不含真人） */
export async function listUserMaterials(
  _assetType: string = "character",
): Promise<ApiResponse<UserMaterialItem[]>> {
  return { ...UNSUPPORTED, data: [] };
}

/** GET /api/creator/volcengine/real-person/groups （按真人分组） */
export async function listRealPersonGroups(): Promise<
  ApiResponse<RealPersonGroupItem[]>
> {
  return { ...UNSUPPORTED, data: [] };
}

/** POST /api/creator/volcengine/real-person/verify/start */
export async function startRealPersonVerification(
  _name?: string,
): Promise<ApiResponse<{ sessionId: string; h5Url: string }>> {
  return UNSUPPORTED;
}

/** GET /api/creator/volcengine/real-person/verify/poll?sessionId= */
export async function pollRealPersonVerification(
  _sessionId: string,
): Promise<
  ApiResponse<{
    status: string;
    groupId?: string;
    name?: string;
    errorMessage?: string;
  }>
> {
  return UNSUPPORTED;
}

/** POST /api/creator/volcengine/real-person/verify/complete （前端 H5 回调方案主动完成） */
export async function completeVerification(
  _bytedToken: string,
  _resultCode: string,
): Promise<ApiResponse<{ groupId: string; verified: boolean }>> {
  return UNSUPPORTED;
}

/** GET /api/creator/volcengine/real-person/verify/existing （最近 pending 会话，断点续传） */
export async function getExistingRealPersonSession(): Promise<
  ApiResponse<{
    sessionId?: string;
    groupId?: string;
    name?: string;
    status?: string;
  }>
> {
  return UNSUPPORTED;
}

/** POST /api/creator/volcengine/real-person/assets （上传图片到真人组并入库） */
export async function createRealPersonAsset(
  _groupId: string,
  _imageUrl: string,
  _name?: string,
): Promise<ApiResponse<RealPersonAssetItem>> {
  return UNSUPPORTED;
}

/** DELETE /api/creator/volcengine/real-person/assets/:id */
export async function deleteRealPersonAsset(
  _id: number,
): Promise<ApiResponse<null>> {
  return UNSUPPORTED;
}

/** GET /api/creator/volcengine/aigc/group （获取或创建 AIGC 素材组） */
export async function getOrCreateAigcGroup(): Promise<
  ApiResponse<{ groupId: string }>
> {
  return apiRequest("/api/creator/volcengine/aigc/group", {
    method: "GET",
  });
}

/** POST /api/creator/volcengine/aigc/create（仅上传到 AIGC 素材组，不入库素材库） */
export async function createAigcAsset(
  groupId: string,
  imageUrl: string,
): Promise<
  ApiResponse<{ assetId: string; groupId: string; sourceUrl: string }>
> {
  return apiRequest("/api/creator/volcengine/aigc/create", {
    method: "POST",
    body: { groupId, imageUrl },
    timeout: 300000,
  });
}

/** POST /api/creator/user-materials */
export async function createLocalAsset(
  _imageUrl: string,
  _assetType: string = "image",
  _name?: string,
  _description?: string,
  _data?: Record<string, any>,
): Promise<ApiResponse<UserMaterialItem>> {
  return UNSUPPORTED;
}

/** POST /api/creator/user-materials/character/compliance-create */
export async function createCharacterComplianceAsset(
  _imageUrl: string,
  _sourceUrl: string,
  _data: Record<string, any>,
  _name?: string,
): Promise<ApiResponse<UserMaterialItem>> {
  return UNSUPPORTED;
}

/** DELETE /api/creator/user-materials/:id */
export async function deleteUserMaterial(
  _id: number,
): Promise<ApiResponse<null>> {
  return UNSUPPORTED;
}
