export default () => {
  const ossBucket = process.env.OSS_BUCKET || '';
  const ossSquareBucket = process.env.OSS_SQUARE_BUCKET || ossBucket;
  const ossCustomDomain = process.env.OSS_CUSTOM_DOMAIN || '';

  return {
    port: parseInt(process.env.PORT || '3000', 10),
    nodeEnv: process.env.NODE_ENV || 'development',
    apiPrefix: process.env.API_PREFIX || '/api',

    aiModels: {},
    imageModels: {},
    videoModels: {},

    musicModels: {
      suno: {
        apiKey: process.env.SUNO_API_KEY || '',
        enabled: !!process.env.SUNO_API_KEY,
      },
    },

    logLevel: process.env.LOG_LEVEL || 'info',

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
        customDomain: ossCustomDomain,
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
      ossSquare: {
        region: process.env.OSS_REGION || 'oss-cn-hangzhou',
        bucket: ossSquareBucket,
        accessKeyId: process.env.OSS_SQUARE_ACCESS_KEY_ID || '',
        accessKeySecret: process.env.OSS_SQUARE_ACCESS_KEY_SECRET || '',
        endpoint: process.env.OSS_ENDPOINT || '',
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

    upload: {
      mode: (process.env.UPLOAD_MODE || 'local') as 'local' | 'oss',
      ossProvider: (process.env.UPLOAD_OSS_PROVIDER || 'aliyun') as
        | 'aliyun'
        | 'amazon',
      baseUrl: process.env.UPLOAD_BASE_URL || '',
    },
  };
};