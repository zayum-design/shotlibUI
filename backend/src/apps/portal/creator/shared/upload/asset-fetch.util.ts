import * as fs from 'fs';
import * as path from 'path';
import {
  safeFetch,
  SafeFetchOptions,
} from '@core/common/utils/safe-fetch.util';

/**
 * 获取媒体文件 Buffer：本站自有存储 URL 直接读本地磁盘，外部 URL 走 safeFetch。
 *
 * 背景：本地存储模式（upload.mode=local）下，上传/AI 附件转存返回的 URL
 * 以 upload.baseUrl（或空 baseUrl 时的相对路径 /uploads/...）指向后端自身。
 * 服务端后续再用 safeFetch 回源下载（成片合成、剪映导出等）时，
 * 域名解析到 localhost/内网地址会被 SSRF 校验拦截（"禁止访问内网/保留地址"）。
 * 此类 URL 实际对应本机 uploads 目录内的文件，直接读磁盘即可，无需 HTTP 回源；
 * 外部 URL 的 SSRF 防护行为保持不变。
 */

/**
 * 读取本站 uploads 目录内的文件；非本站 URL 返回 null 交由调用方走 safeFetch。
 * 路径穿越防护：规范化后必须仍位于 {cwd}/uploads/ 目录内。
 */
async function readOwnUploadBuffer(
  url: string,
  ownBaseUrl: string,
): Promise<Buffer | null> {
  const base = ownBaseUrl.replace(/\/+$/, '');
  const isOwnAbsolute = !!base && url.startsWith(base + '/');
  const isUploadsRelative = url.startsWith('/uploads/');
  if (!isOwnAbsolute && !isUploadsRelative) return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(
      new URL(url, base || 'http://uploads.invalid').pathname,
    );
  } catch {
    throw new Error('非法的资源 URL');
  }
  const rel = pathname.replace(/^\/+/, '');
  if (!rel.startsWith('uploads/')) {
    throw new Error('非法的资源路径');
  }
  const uploadsRoot = path.resolve(process.cwd(), 'uploads');
  const resolved = path.resolve(process.cwd(), rel);
  if (!resolved.startsWith(uploadsRoot + path.sep)) {
    throw new Error('非法的资源路径');
  }
  try {
    return await fs.promises.readFile(resolved);
  } catch {
    throw new Error(`本站资源文件不存在: ${pathname}`);
  }
}

/**
 * 下载媒体文件到内存。
 * @param ownBaseUrl 本站上传资源的对外访问前缀（upload.baseUrl），可为空字符串
 * @param options 仅对外部 URL 生效（超时与大小上限）
 */
export async function fetchAssetBuffer(
  url: string,
  ownBaseUrl: string,
  options?: SafeFetchOptions,
): Promise<Buffer> {
  const own = await readOwnUploadBuffer(url, ownBaseUrl);
  if (own) return own;
  const response = await safeFetch(url, {}, options);
  if (!response.ok) {
    throw new Error(`下载失败: HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}
