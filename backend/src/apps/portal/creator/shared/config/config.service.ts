import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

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

  getOSSConfig() {
    return this.configService.get('storage.oss');
  }

  // 通用配置获取方法
  get<T>(key: string): T | undefined {
    return this.configService.get<T>(key);
  }
}
