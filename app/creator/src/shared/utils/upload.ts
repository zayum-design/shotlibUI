import { loggedFetch } from '@/shared/config/api';

export type UploadModule = 'drama' | 'music' | 'novel' | 'workspace' | 'infinite-canvas';

export interface UploadResult {
  url: string;
  filename: string;
  assetId?: string;
}

export interface UploadOptions {
  projectId?: string;
  assetType?: string;
  episodeNumber?: number;
}

/**
 * 统一上传文件
 * @param file 文件对象
 * @param moduleName 模块名，对应后端 modules 目录 (drama/music/advertisement/novel/workspace)
 * @param category 子分类，如 portrait/avatar/scene/audio
 * @param options 可选：projectId / assetType / episodeNumber（图片资产入库用）
 * @returns { url, filename, assetId? }
 */
export async function uploadFile(
  file: File,
  moduleName: UploadModule,
  category: string = 'default',
  options: UploadOptions = {},
): Promise<UploadResult> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('module', moduleName);
  formData.append('category', category);
  if (options.projectId) formData.append('projectId', options.projectId);
  if (options.assetType) formData.append('assetType', options.assetType);
  if (options.episodeNumber !== undefined) formData.append('episodeNumber', String(options.episodeNumber));

  // loggedFetch 自动注入认证头;不设置 Content-Type,浏览器自动设置 multipart/form-data boundary
  const response = await loggedFetch('/api/creator/upload', {
    method: 'POST',
    body: formData,
    source: 'api-request',
  });

  if (!response.ok) {
    let errorMessage = `上传失败: HTTP ${response.status}`;
    try {
      const err = await response.json();
      if (err?.message) errorMessage = err.message;
    } catch {}
    throw new Error(errorMessage);
  }

  const result = await response.json();

  // 解包 ResponseInterceptor 嵌套: { code, data: { success, data: { url, filename, assetId } } }
  if (result && typeof result === 'object' && 'code' in result && result.data !== undefined) {
    const inner = result.data;
    if (inner && typeof inner === 'object' && 'success' in inner && inner.data) {
      return inner.data as UploadResult;
    }
  }

  // fallback: 直接返回 data
  if (result?.data) {
    return result.data as UploadResult;
  }

  throw new Error('上传返回格式异常');
}

/**
 * 批量上传文件
 */
export async function uploadFiles(
  files: File[],
  moduleName: UploadModule,
  category: string = 'default',
  options: UploadOptions = {},
): Promise<UploadResult[]> {
  return Promise.all(files.map((file) => uploadFile(file, moduleName, category, options)));
}

/**
 * 按原地址原名称覆盖上传（图片裁剪保存场景）
 * @param file 新的文件内容（裁剪后的图片）
 * @param originalUrl 原图片地址（必须是本站 uploads/{uid}/ 路径下的对象）
 * @returns { url, filename } url 与原地址一致（内容已覆盖）
 */
export async function overwriteFileAtUrl(
  file: File | Blob,
  originalUrl: string,
): Promise<UploadResult> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('url', originalUrl);

  const response = await loggedFetch('/api/creator/upload/overwrite', {
    method: 'POST',
    body: formData,
    source: 'api-request',
  });

  if (!response.ok) {
    let errorMessage = `覆盖上传失败: HTTP ${response.status}`;
    try {
      const err = await response.json();
      if (err?.message) errorMessage = Array.isArray(err.message) ? err.message.join('; ') : err.message;
    } catch {}
    throw new Error(errorMessage);
  }

  const result = await response.json();

  // 解包 ResponseInterceptor 嵌套: { code, data: { success, data: { url, filename } } }
  if (result && typeof result === 'object' && 'code' in result && result.data !== undefined) {
    const inner = result.data;
    if (inner && typeof inner === 'object' && 'success' in inner && inner.data) {
      return inner.data as UploadResult;
    }
  }

  if (result?.data) {
    return result.data as UploadResult;
  }

  throw new Error('覆盖上传返回格式异常');
}

/**
 * 经后端同源读取图片为 ObjectURL（图片裁剪弹窗用）
 * 规避 OSS 公网地址跨域导致 canvas 导出被浏览器污染（SecurityError）
 */
export async function readImageAsObjectUrl(url: string): Promise<string> {
  const response = await loggedFetch(
    `/api/creator/upload/read-image?url=${encodeURIComponent(url)}`,
    { source: 'api-request' },
  );
  if (!response.ok) {
    // 解析后端返回的具体原因（400=校验失败带 message；404=对象不存在或路由未命中）
    let errorMessage = `图片读取失败: HTTP ${response.status}`;
    try {
      const err = await response.json();
      if (err?.message) errorMessage = Array.isArray(err.message) ? err.message.join('; ') : err.message;
    } catch {}
    throw new Error(errorMessage);
  }
  const blob = await response.blob();
  return URL.createObjectURL(blob);
}
