/**
 * AI 资产确定性命名提示（跨业务通用，不包含厂商/drama 判断）。
 * 缺省不传时，转存层继续使用 ai_{时间戳}_{随机串}。
 */
export interface AiAssetNamingHint {
  /** 追加在 moduleName 后的单个子目录，例如 E05 */
  subdirectory?: string;
  /** 不含目录、扩展名和版本后缀的基础文件名 */
  baseName: string;
  /** 同一远端任务及输出下标的稳定幂等键，由转存层散列后持久化 */
  idempotencyKey: string;
}

/** 提交阶段尚未拿到 taskId 时传递的命名模板 */
export type AiAssetNamingTemplate = Omit<
  AiAssetNamingHint,
  'idempotencyKey'
>;
