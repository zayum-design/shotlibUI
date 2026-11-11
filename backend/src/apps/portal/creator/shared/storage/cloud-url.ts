/**
 * 云存储 URL 工具（后端单一出口）
 *
 * 背景：OSS 对外访问地址有三种来源，优先级固定为
 *   自定义域名(OSS_CUSTOM_DOMAIN) > endpoint(OSS_ENDPOINT) > 默认 bucket 域名
 * 默认兜底永远存在——不配置自定义域名时，输出与历史行为逐字节一致。
 *
 * 另提供「URL 是否指向本站云存储」的统一判定，供各资产处理器复用，
 * 避免各处各写一套域名匹配逻辑（新增自定义域名后只需改这一处）。
 */

/** OSS 对外访问地址配置（公共读，无需签名） */
export interface OssPublicUrlConfig {
  bucket: string;
  region: string;
  endpoint?: string;
  /** 自定义域名（OSS_CUSTOM_DOMAIN），为空则走默认域名 */
  customDomain?: string;
}

/**
 * 归一化「站点根地址」：去空白、去末尾斜杠、补 https:// 协议。
 * 空串返回空串（表示未配置）。
 */
export function normalizeCloudBaseUrl(raw: string | undefined | null): string {
  const value = (raw || '').trim();
  if (!value) return '';
  const withScheme = value.includes('://') ? value : `https://${value}`;
  return withScheme.replace(/\/+$/, '');
}

/**
 * 构建 OSS 对象的对外访问 URL。
 *
 * @param config OSS 配置
 * @param objectKey 对象 key（可能以 / 开头，原样拼接，不做规范化——
 *        以保证与历史 getPublicUrl 的输出一致）
 */
export function buildOssPublicUrl(
  config: OssPublicUrlConfig,
  objectKey: string,
): string {
  const customDomain = normalizeCloudBaseUrl(config.customDomain);
  if (customDomain) {
    return `${customDomain}/${objectKey}`;
  }
  if (config.endpoint) {
    return `${config.endpoint.replace(/\/+$/, '')}/${objectKey}`;
  }
  return `https://${config.bucket}.${config.region}.aliyuncs.com/${objectKey}`;
}

/**
 * 判断 URL 是否指向指定的自定义域名。
 *
 * 用 hostname 精确比对（而非字符串前缀），避免
 * `https://cdn.example.com.evil.com/x` 这类后缀伪装被误判为本站资源。
 * 自定义域名若带路径前缀（如 https://cdn.example.com/oss），额外要求路径命中该前缀。
 */
export function isCustomDomainUrl(
  url: string,
  customDomain: string | undefined | null,
): boolean {
  const base = normalizeCloudBaseUrl(customDomain);
  if (!base || !url) return false;
  let target: URL;
  let baseUrl: URL;
  try {
    target = new URL(url);
    baseUrl = new URL(base);
  } catch {
    return false;
  }
  if (target.hostname.toLowerCase() !== baseUrl.hostname.toLowerCase()) {
    return false;
  }
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  if (basePath && !target.pathname.startsWith(basePath)) {
    return false;
  }
  return true;
}

/**
 * 判断 URL 是否指向本站云存储（已在云端，无需重新下载）。
 *
 * 覆盖：内部 asset 协议、workspace 本地路径、OSS/S3/COS 云存储地址、
 * 本地 uploads 目录地址，以及自定义域名。
 */
export function isCloudAssetUrl(
  url: string,
  options: { ossCustomDomain?: string } = {},
): boolean {
  if (!url) return false;
  // 内部 asset 协议
  if (url.startsWith('asset://')) return true;
  // workspace 本地路径（已下载到本地的）
  if (url.startsWith('/api/workspace/')) return true;
  // OSS/S3/COS 云存储地址（已在云端，无需重新下载）
  if (url.includes('aliyuncs.com')) return true;
  if (url.includes('amazonaws.com')) return true;
  if (url.includes('cos.')) return true;
  // 本地 uploads 目录 URL（来自 AiAssetProxyService.uploadToLocal）
  if (url.includes('/uploads/ai-assets/')) return true;
  // 自定义域名（绑定 CNAME 后地址不再含 aliyuncs.com，需显式识别）
  if (isCustomDomainUrl(url, options.ossCustomDomain)) return true;
  return false;
}
