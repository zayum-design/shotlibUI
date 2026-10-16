import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ModelRouterService } from './model-router.service';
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

/**
 * 适配器初始化服务
 * 在应用启动时注册所有适配器到 ModelRouter
 */
@Injectable()
export class AdapterInitService implements OnModuleInit {
  private readonly logger = new Logger(AdapterInitService.name);

  constructor(
    private readonly modelRouter: ModelRouterService,
    private readonly deepSeekAdapter: DeepSeekAdapter,
    private readonly moonshotAdapter: MoonshotAdapter,
    private readonly volcEngineTextAdapter: VolcEngineTextAdapter,
    private readonly volcEngineImageAdapter: VolcEngineImageAdapter,
    private readonly nanoBananaImageAdapter: NanoBananaImageAdapter,
    private readonly apiYiImageAdapter: ApiYiImageAdapter,
    private readonly volcEngineVideoAdapter: VolcEngineVideoAdapter,
    private readonly aliyunVideoAdapter: AliyunVideoAdapter,
    private readonly aliyunImageAdapter: AliyunImageAdapter,
    private readonly miniMaxAdapter: MiniMaxAdapter,
    private readonly miniMaxVideoAdapter: MiniMaxVideoAdapter,
    private readonly sunoAdapter: SunoAdapter,
  ) {}

  async onModuleInit() {
    this.logger.log('[AdapterInit] 开始初始化适配器...');

    const adapters = [
      this.deepSeekAdapter,
      this.moonshotAdapter,
      this.volcEngineTextAdapter,
      this.volcEngineImageAdapter,
      this.nanoBananaImageAdapter,
      this.apiYiImageAdapter,
      this.volcEngineVideoAdapter,
      this.aliyunVideoAdapter,
      this.aliyunImageAdapter,
      this.miniMaxAdapter,
      this.miniMaxVideoAdapter,
      this.sunoAdapter,
    ];

    for (const adapter of adapters) {
      try {
        await adapter.initialize();
        this.modelRouter.registerAdapter({
          adapter,
          priority: 1,
        });
        this.logger.log(
          `[AdapterInit] ✓ 注册成功: ${adapter.config.modelId} (${adapter.config.modelType})`,
        );
      } catch (error) {
        this.logger.error(
          `[AdapterInit] ✗ 注册失败: ${adapter.config.modelId}`,
          (error as Error)?.message,
        );
      }
    }

    // 启动定时健康检查
    this.modelRouter['healthMonitor']?.startScheduledChecks?.();

    this.logger.log('[AdapterInit] 适配器初始化完成');
  }
}
