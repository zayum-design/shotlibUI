export default () => ({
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
      bucket: process.env.OSS_BUCKET || '',
      accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
      accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
      endpoint: process.env.OSS_ENDPOINT || '',
      enabled: !!(
        process.env.OSS_ACCESS_KEY_ID &&
        process.env.OSS_ACCESS_KEY_SECRET &&
        process.env.OSS_BUCKET
      ),
    },
    // 广场(square)专用 OSS：与上传 bucket 隔离，使用独立展示 AK（与上传 AK 分离）。
    // OSS_SQUARE_BUCKET 未配置时回退主 OSS_BUCKET；region/endpoint 复用主 OSS。
    ossSquare: {
      region: process.env.OSS_REGION || 'oss-cn-hangzhou',
      bucket: process.env.OSS_SQUARE_BUCKET || process.env.OSS_BUCKET || '',
      accessKeyId: process.env.OSS_SQUARE_ACCESS_KEY_ID || '',
      accessKeySecret: process.env.OSS_SQUARE_ACCESS_KEY_SECRET || '',
      endpoint: process.env.OSS_ENDPOINT || '',
      enabled: !!(
        process.env.OSS_SQUARE_ACCESS_KEY_ID &&
        process.env.OSS_SQUARE_ACCESS_KEY_SECRET &&
        (process.env.OSS_SQUARE_BUCKET || process.env.OSS_BUCKET)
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
});
