import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  getMemberEnvValue,
  hasMemberEnvContext,
} from '@/shared/member-env/member-env.context';

/** OSS 存储配置（对外访问用；上传走官方 endpoint 签名） */
export interface OssStorageConfig {
  region: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  /** SDK 上传端点（官方 endpoint），用于签名请求 */
  endpoint: string;
  /** 自定义域名（对外访问用）；留空则使用默认域名 */
  customDomain?: string;
  /**
   * 导入转存允许的额外来源 origin（跨实例/跨 bucket 导入旧数据用）。
   * 由 OSS_TRANSFER_SOURCE_ORIGINS（逗号分隔）配置。
   */
  transferSourceOrigins?: string[];
  enabled: boolean;
}

@Injectable()
export class AppConfigService {
  constructor(private configService: ConfigService) {}

  get port(): number {
    return this.configService.get<number>('port') || 3000;
  }

  get nodeEnv(): string {
    return this.configService.get<string>('nodeEnv') || 'development';
  }

  get apiPrefix(): string {
    return this.configService.get<string>('apiPrefix') || '/api';
  }

  // AI模型配置
  getDeepSeekConfig() {
    return this.configService.get('aiModels.deepseek');
  }

  getMoonshotConfig() {
    return this.configService.get('aiModels.moonshot');
  }

  getOpenAIConfig() {
    return this.configService.get('aiModels.openai');
  }

  getAnthropicConfig() {
    return this.configService.get('aiModels.anthropic');
  }

  getGoogleConfig() {
    return this.configService.get('aiModels.google');
  }

  // 获取所有AI模型配置
  getAllAIModelsConfig() {
    return this.configService.get('aiModels');
  }

  // 检查模型是否启用
  isModelEnabled(modelId: string): boolean {
    const models = this.getAllAIModelsConfig();
    if (!models) return false;

    const modelKey = modelId.toLowerCase();
    for (const [key, config] of Object.entries(models)) {
      if (key.toLowerCase() === modelKey) {
        return (config as any)?.enabled ?? false;
      }
    }

    return false;
  }

  // 图片模型配置
  getStabilityConfig() {
    return this.configService.get('imageModels.stability');
  }

  getReplicateConfig() {
    return this.configService.get('imageModels.replicate');
  }

  getVolcEngineConfig() {
    return this.configService.get('imageModels.volcengine');
  }

  // 视频模型配置
  getRunwayConfig() {
    return this.configService.get('videoModels.runway');
  }

  // 音乐模型配置
  getSunoConfig() {
    return this.configService.get('musicModels.suno');
  }

  // 远程存储配置
  getS3Config() {
    return this.configService.get('storage.s3');
  }

  getOSSConfig(): OssStorageConfig {
    // SaaS 模式感知:有会员上下文时按该会员自备的 OSS 六键组装(严格自备——
    // 未填的键为空串,enabled=false,上传/转存会得到明确报错引导填写);
    // 无上下文(后台清理任务/定时器/非 SaaS)回退启动快照(现状口径,零行为变化)。
    // 上传/转存 client 每次现建(cloud-storage.service),本出口上下文化后全链路生效。
    if (hasMemberEnvContext()) {
      const region = getMemberEnvValue('OSS_REGION');
      const bucket = getMemberEnvValue('OSS_BUCKET');
      const accessKeyId = getMemberEnvValue('OSS_ACCESS_KEY_ID');
      const accessKeySecret = getMemberEnvValue('OSS_ACCESS_KEY_SECRET');
      return {
        // region 默认值与 configuration.ts 同口径
        region: region || 'oss-cn-hangzhou',
        bucket,
        accessKeyId,
        accessKeySecret,
        endpoint: getMemberEnvValue('OSS_ENDPOINT'),
        customDomain: getMemberEnvValue('OSS_CUSTOM_DOMAIN'),
        // 系统级键不个人化:导入转存的额外来源白名单保持管理员配置
        transferSourceOrigins: [],
        enabled: !!(accessKeyId && accessKeySecret && bucket),
      };
    }

    // 配置缺失时返回 disabled 的空配置，调用方无需处理 undefined
    return (
      this.configService.get<OssStorageConfig>('storage.oss') ?? {
        region: '',
        bucket: '',
        accessKeyId: '',
        accessKeySecret: '',
        endpoint: '',
        customDomain: '',
        transferSourceOrigins: [],
        enabled: false,
      }
    );
  }

  // 通用配置获取方法
  get<T>(key: string): T | undefined {
    return this.configService.get<T>(key);
  }
}
