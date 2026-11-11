export default () => {
  const ossBucket = process.env.OSS_BUCKET || '';
  // 广场 bucket 未单独配置时回退主 bucket
  const ossSquareBucket = process.env.OSS_SQUARE_BUCKET || ossBucket;
  // OSS 自定义域名（仅用于对外访问 URL；上传仍走 OSS_ENDPOINT 官方 endpoint）
  const ossCustomDomain = process.env.OSS_CUSTOM_DOMAIN || '';

  return {
    // 服务器配置
    port: parseInt(process.env.PORT || '3000', 10),
    nodeEnv: process.env.NODE_ENV || 'development',
    apiPrefix: process.env.API_PREFIX || '/api',

    // AI模型配置
    aiModels: {},

    // 图片生成模型配置
    imageModels: {},

    // 视频生成模型配置
    videoModels: {},

    // 音乐生成模型配置
    musicModels: {
      suno: {
        apiKey: process.env.SUNO_API_KEY || '',
        enabled: !!process.env.SUNO_API_KEY,
      },
    },

    // 日志配置
    logLevel: process.env.LOG_LEVEL || 'info',

    // 远程存储配置
    storage: {
      s3: {
        region: process.env.S3_REGION || 'us-east-1',
        bucket: process.env.S3_BUCKET || '',
        accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
        endpoint: process.env.S3_ENDPOINT || '',
        enabled: !!(
          process.env.S3_ACCESS_KEY_ID &&
          process.env.S3_SECRET_ACCESS_KEY &&
          process.env.S3_BUCKET
        ),
      },
      oss: {
        region: process.env.OSS_REGION || 'oss-cn-hangzhou',
        bucket: ossBucket,
        accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
        accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
        endpoint: process.env.OSS_ENDPOINT || '',
        // 自定义域名：留空则使用默认域名 https://{bucket}.{region}.aliyuncs.com
        customDomain: ossCustomDomain,
        // 导入转存允许的**额外来源域名**（逗号分隔的完整 origin，如
        // https://old-bucket.oss-cn-beijing.aliyuncs.com）。
        // 用途：把「旧实例/旧 bucket」导出的项目数据导入到当前实例时，
        // 附件地址指向的是另一个 bucket 的公共读域名，默认白名单不含它 →
        // 整批被判「非本平台资产地址」跳过 → 资产不转存到新项目 id。
        transferSourceOrigins: (process.env.OSS_TRANSFER_SOURCE_ORIGINS || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        enabled: !!(
          process.env.OSS_ACCESS_KEY_ID &&
          process.env.OSS_ACCESS_KEY_SECRET &&
          ossBucket
        ),
      },
      // 广场(square)专用 OSS：与上传 bucket 隔离，使用独立展示 AK（与上传 AK 分离）。
      // OSS_SQUARE_BUCKET 未配置时回退主 OSS_BUCKET；region/endpoint 复用主 OSS。
      ossSquare: {
        region: process.env.OSS_REGION || 'oss-cn-hangzhou',
        bucket: ossSquareBucket,
        accessKeyId: process.env.OSS_SQUARE_ACCESS_KEY_ID || '',
        accessKeySecret: process.env.OSS_SQUARE_ACCESS_KEY_SECRET || '',
        endpoint: process.env.OSS_ENDPOINT || '',
        // 自定义域名：优先 OSS_SQUARE_CUSTOM_DOMAIN；
        // 未单独配置时，仅当广场 bucket 与主 bucket 相同才复用主域名
        //（不同 bucket 的 CNAME 需分别绑定，混用会 404）
        customDomain:
          process.env.OSS_SQUARE_CUSTOM_DOMAIN ||
          (ossSquareBucket === ossBucket ? ossCustomDomain : ''),
        enabled: !!(
          process.env.OSS_SQUARE_ACCESS_KEY_ID &&
          process.env.OSS_SQUARE_ACCESS_KEY_SECRET &&
          ossSquareBucket
        ),
      },
    },

    // 统一上传配置
    upload: {
      mode: (process.env.UPLOAD_MODE || 'local') as 'local' | 'oss',
      ossProvider: (process.env.UPLOAD_OSS_PROVIDER || 'aliyun') as
        | 'aliyun'
        | 'amazon',
      baseUrl: process.env.UPLOAD_BASE_URL || '',
    },
  };
};
