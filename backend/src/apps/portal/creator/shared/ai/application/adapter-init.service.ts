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
import { H3CVideoAdapter } from '@/shared/providers/h3c/h3c-video.adapter';
import { SandVideoAdapter } from '@/shared/providers/sand/sand-video.adapter';
import { OmlxAdapter } from '@/shared/providers/omlx/omlx.adapter';
import { SelfHostedAdapter } from '@/shared/providers/selfhosted/selfhosted.adapter';
import { MinimaxH3IrService } from '@/shared/providers/comfyui/minimaxh3-ir.service';
import type { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';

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
    private readonly h3cVideoAdapter: H3CVideoAdapter,
    private readonly sandVideoAdapter: SandVideoAdapter,
    private readonly omlxAdapter: OmlxAdapter,
    private readonly selfHostedAdapter: SelfHostedAdapter,
    private readonly minimaxH3Ir: MinimaxH3IrService,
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
      this.h3cVideoAdapter,
      this.sandVideoAdapter,
      this.omlxAdapter,
      this.selfHostedAdapter,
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

    // ComfyUI(自建服务器,开源版专属):经文件系统探测 + 运行时加载注册。
    // 商业版无 providers/comfyui 目录 → 探测不到即静默跳过,不影响编译与其余适配器;
    // 开源版存在时经 ts-node(开发)或 dist 编译产物(生产)加载。
    // 模型清单仍由 model.json(CREATOR_EXTRA_MODEL_CONFIG_DIRS)统一注入 ModelConfigService。
    await this.registerComfyUIAdapters();

    // 启动定时健康检查
    this.modelRouter['healthMonitor']?.startScheduledChecks?.();

    this.logger.log('[AdapterInit] 适配器初始化完成');
  }

  /**
   * 注册 ComfyUI 适配器(开源版专属,商业版无该目录自动跳过)。
   * 加载顺序:优先 dist 编译产物(生产),否则 src TS 源码(开发,经 ts-node/register)。
   * 用文件系统探测是否存在 comfyui 目录,避免商业版因缺目录在编译/运行时报错。
   */
  private async registerComfyUIAdapters(): Promise<void> {
    const fs = await import('fs');
    const path = await import('path');
    const cwd = process.cwd();
    // dist 优先(生产构建),其次 src(开发)
    const candidates = [
      path.resolve(cwd, 'dist/src/apps/portal/creator/shared/providers/comfyui'),
      path.resolve(cwd, 'src/apps/portal/creator/shared/providers/comfyui'),
    ];
    const comfyDir = candidates.find((d) =>
      fs.existsSync(path.join(d, 'model.json')) ||
      fs.existsSync(path.join(d, 'comfyui-image.adapter.js')) ||
      fs.existsSync(path.join(d, 'comfyui-image.adapter.ts')),
    );
    if (!comfyDir) {
      // 商业版/未安装 comfyui:静默跳过
      return;
    }
    const isDist = comfyDir.includes(`${path.sep}dist${path.sep}`);
    try {
      if (!isDist) {
        // 开发模式:dist 无编译产物,需 ts-node/register 加载 TS 源码
        require('ts-node').register({ transpileOnly: true });
      }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const imageModule = require(path.join(comfyDir, 'comfyui-image.adapter'));
      const ComfyUIImageAdapter = imageModule.ComfyUIImageAdapter;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const videoModule = require(path.join(comfyDir, 'comfyui-video.adapter'));
      const ComfyUIVideoAdapter = videoModule.ComfyUIVideoAdapter;
      // 音乐(ACE-Step 1.5 XL-SFT):厂商专属适配器,失败不影响图片/视频注册
      let ComfyUIMusicAdapter: any = null;
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const musicModule = require(path.join(comfyDir, 'comfyui-music.adapter'));
        ComfyUIMusicAdapter = musicModule.ComfyUIMusicAdapter;
      } catch (musicLoadError: any) {
        this.logger.warn(
          `[AdapterInit] ComfyUI 音乐适配器加载失败(跳过,不影响图片/视频): ${musicLoadError?.message}`,
        );
      }
      // 音乐(MiniMax Music 3):与 ACE-Step 的提示词格式不同,独立适配器
      let ComfyUIMusicMiniMaxAdapter: any = null;
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const musicMiniMaxModule = require(path.join(comfyDir, 'comfyui-music-minimax.adapter'));
        ComfyUIMusicMiniMaxAdapter = musicMiniMaxModule.ComfyUIMusicMiniMaxAdapter;
      } catch (musicMiniMaxLoadError: any) {
        this.logger.warn(
          `[AdapterInit] ComfyUI 音乐(MiniMax)适配器加载失败(跳过,不影响其它链路): ${musicMiniMaxLoadError?.message}`,
        );
      }
      const adapters: BaseAdapter[] = [
        new ComfyUIImageAdapter(),
        // 注入 MinimaxH3IrService:H3 Context-IR 本地化处理(minimaxh3_prompt_cache 专用表)
        new ComfyUIVideoAdapter(this.minimaxH3Ir),
      ];
      if (ComfyUIMusicAdapter) {
        adapters.push(new ComfyUIMusicAdapter());
      }
      if (ComfyUIMusicMiniMaxAdapter) {
        adapters.push(new ComfyUIMusicMiniMaxAdapter());
      }
      for (const adapter of adapters) {
        try {
          await adapter.initialize();
          this.modelRouter.registerAdapter({ adapter, priority: 1 });
          this.logger.log(
            `[AdapterInit] ✓ 注册成功: ${adapter.config.modelId} (${adapter.config.modelType})`,
          );
        } catch (error) {
          this.logger.error(
            `[AdapterInit] ✗ ComfyUI 注册失败: ${adapter.config?.modelId}`,
            (error as Error)?.message,
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        `[AdapterInit] ComfyUI 适配器加载跳过: ${(error as Error)?.message}`,
      );
    }
  }
}
