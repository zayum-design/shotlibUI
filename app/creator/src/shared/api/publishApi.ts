/**
 * 一键发布 API（开源版 stub，由 oss-sync 整文件替换）
 *
 * 类型导出与商业版保持一致，函数返回失败响应——开源版不包含平台发布功能。
 */
export interface DouyinAuthUrlData {
  authUrl: string;
  state: string;
}

/** 后端统一响应内层结构（apiRequest 自动解包 ResponseInterceptor 格式） */
interface ApiInner<T> {
  success: boolean;
  data?: T;
  message?: string;
}

/** 获取抖音授权页地址（开源版不支持，恒返回失败） */
export async function getDouyinAuthUrl(): Promise<ApiInner<DouyinAuthUrlData>> {
  return {
    success: false,
    message: '开源版不包含平台发布功能',
  };
}
