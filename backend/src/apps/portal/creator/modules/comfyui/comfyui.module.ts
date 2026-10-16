/**
 * ComfyUI 模块(开源版专属,位于同步白名单外)
 *
 * 接入自建 ComfyUI 服务器(Qwen-Image-2.1 图片 / MiniMax H3 视频):
 * - 两个适配器经全局 ModelRouterService 运行时注册(不改任何同步白名单文件)
 * - 模型清单经 env CREATOR_EXTRA_MODEL_CONFIG_DIRS 注入 ModelConfigService(见
 *   商业版 model-config.service.ts 的额外配置目录支持)
 * - 服务器地址唯一配置源:env COMFYUI_BASE_URL
 *
 * 接线说明:creator 应用未启用 module-scanner,本模块由开源版
 * oss-sync/replacements 的 creator-app.module.ts 显式注册。
 */
import { Module, OnModuleInit, Logger } from '@nestjs/common';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import { ComfyUIImageAdapter } from './comfyui-image.adapter';
import { ComfyUIVideoAdapter } from './comfyui-video.adapter';

@Module({
  providers: [ComfyUIImageAdapter, ComfyUIVideoAdapter],
})
export class ComfyUIModule implements OnModuleInit {
  private readonly logger = new Logger(ComfyUIModule.name);

  constructor(
    private readonly modelRouter: ModelRouterService,
    private readonly imageAdapter: ComfyUIImageAdapter,
    private readonly videoAdapter: ComfyUIVideoAdapter,
  ) {}

  async onModuleInit() {
    // 未配置服务器地址时跳过注册(模型不出现在模型清单,生成调用也不会路由到 ComfyUI)
    if (!(process.env.COMFYUI_BASE_URL || '').trim()) {
      this.logger.log(
        '[ComfyUI] 未配置 COMFYUI_BASE_URL,跳过适配器注册(配置后重启生效)',
      );
      return;
    }

    for (const adapter of [this.imageAdapter, this.videoAdapter]) {
      try {
        await adapter.initialize();
        this.modelRouter.registerAdapter({ adapter, priority: 1 });
        this.logger.log(
          `[ComfyUI] ✓ 注册成功: ${adapter.config.modelId} (${adapter.config.modelType})`,
        );
      } catch (error) {
        this.logger.error(
          `[ComfyUI] ✗ 注册失败: ${adapter.config.modelId}`,
          (error as Error)?.message,
        );
      }
    }
  }
}
