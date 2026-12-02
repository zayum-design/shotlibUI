import { Module, Global } from '@nestjs/common';
import { ModelConfigModule } from '@/shared/providers/model-config.module';
import { ModelSDKService } from './application/model-sdk.service';
import { ModelRouterService } from './application/model-router.service';
import { CircuitBreakerService } from './application/circuit-breaker.service';
import { HealthMonitorService } from './application/health-monitor.service';
import { LoadBalancerService } from './application/load-balancer.service';
import { PollingManagerService } from './infrastructure/polling/polling-manager.service';
import { AdapterInitService } from './application/adapter-init.service';
import { ModelMetadataService } from './application/model-metadata.service';
import { PromptLoaderService } from './application/services/prompt-loader.service';
import { LyricsGenerationService } from './application/services/lyrics-generation.service';

// Adapters
import { DeepSeekAdapter } from '@/shared/providers/deepseek/deepseek.adapter';
import { MoonshotAdapter } from '@/shared/providers/moonshot/moonshot.adapter';
import { VolcEngineTextAdapter } from '@/shared/providers/volcengine/volcengine-text.adapter';
import { VolcEngineImageAdapter } from '@/shared/providers/volcengine/volcengine-image.adapter';
import { NanoBananaImageAdapter } from '@/shared/providers/nano-banana/nano-banana-image.adapter';
import { ApiYiImageAdapter } from '@/shared/providers/apiyi/apiyi-image.adapter';
import { VolcEngineVideoAdapter } from '@/shared/providers/volcengine/volcengine-video.adapter';
import { AliyunVideoAdapter } from '@/shared/providers/aliyun/aliyun-video.adapter';
import { AliyunImageAdapter } from '@/shared/providers/aliyun/aliyun-image.adapter';
import { MiniMaxAdapter } from '@/shared/providers/minimaxi/minimaxi.adapter';
import { MiniMaxVideoAdapter } from '@/shared/providers/minimaxi/minimaxi-video.adapter';
import { SunoAdapter } from '@/shared/providers/suno/suno.adapter';
import { H3CVideoAdapter } from '@/shared/providers/h3c/h3c-video.adapter';
import { SandVideoAdapter } from '@/shared/providers/sand/sand-video.adapter';
import { OmlxAdapter } from '@/shared/providers/omlx/omlx.adapter';
import { SelfHostedAdapter } from '@/shared/providers/selfhosted/selfhosted.adapter';

@Global()
@Module({
  imports: [ModelConfigModule],
  providers: [
    // Core services
    ModelSDKService,
    ModelRouterService,
    CircuitBreakerService,
    HealthMonitorService,
    LoadBalancerService,
    PollingManagerService,
    AdapterInitService,
    ModelMetadataService,
    PromptLoaderService,
    LyricsGenerationService,

    // Adapters
    DeepSeekAdapter,
    MoonshotAdapter,
    VolcEngineTextAdapter,
    VolcEngineImageAdapter,
    NanoBananaImageAdapter,
    ApiYiImageAdapter,
    VolcEngineVideoAdapter,
    AliyunVideoAdapter,
    AliyunImageAdapter,
    MiniMaxAdapter,
    MiniMaxVideoAdapter,
    SunoAdapter,
    H3CVideoAdapter,
    SandVideoAdapter,
    OmlxAdapter,
    SelfHostedAdapter,
  ],
  exports: [
    // Core services
    ModelSDKService,
    ModelRouterService,
    CircuitBreakerService,
    HealthMonitorService,
    LoadBalancerService,
    PollingManagerService,
    ModelMetadataService,
    PromptLoaderService,
    LyricsGenerationService,

    // Adapters
    DeepSeekAdapter,
    MoonshotAdapter,
    VolcEngineTextAdapter,
    VolcEngineImageAdapter,
    NanoBananaImageAdapter,
    ApiYiImageAdapter,
    VolcEngineVideoAdapter,
    AliyunVideoAdapter,
    AliyunImageAdapter,
    MiniMaxAdapter,
    MiniMaxVideoAdapter,
    SunoAdapter,
    H3CVideoAdapter,
    SandVideoAdapter,
    OmlxAdapter,
    SelfHostedAdapter,
  ],
})
export class AiSdkModule {}
