import { Module, DynamicModule } from '@nestjs/common';
import { DramaModule } from './modules/drama/drama.module';
import { ComfyUIModule } from './modules/comfyui/comfyui.module';
import { ModelRegistryModule } from '@/shared/model-registry/model-registry.module';
import { ImageProcessingModule } from '@/shared/processing/image/image-processing.module';
import { TextProcessingModule } from '@/shared/processing/text/text-processing.module';
import { VideoProcessingModule } from '@/shared/processing/video/video-processing.module';
import { WorkspaceModule } from './modules/workspace/workspace.module';
import { ProjectSyncModule } from '@/modules/workspace/project-sync/project-sync.module';
import { UploadModule } from './shared/upload/upload.module';
import { CreatorLlmTaskModule } from './shared/task-history/creator-llm-task.module';
import { MobileModule } from './modules/mobile/mobile.module';

/**
 * Creator 应用聚合模块（开源版，由 oss-sync 整文件替换）
 *
 * 仅包含「剧本生成短剧」所需模块。
 * 已剔除（商业版功能）：MV2 / Music / Square / Credits / Subscription /
 * Payment / UserMaterials / RealPerson / MultiAgent / Generate /
 * InfiniteCanvas / Publish
 *
 * 开源版专属:ComfyUIModule(自建 ComfyUI 服务器图片/视频生成)仅存在于
 * 开源版 modules/comfyui/(同步白名单外),商业版无此模块,不影响商业版构建。
 *
 * MobileModule(手机扫码免登票据)以默认 Noop 会话签发注册:开源版无商业版
 * mobile-bridge 的真实登录态签发实现,兑换票据将返回 SESSION_FAILED,
 * 手机页自动回退为「已有登录态探测 → 跳登录页」,不影响其他功能。
 */
@Module({})
export class CreatorAppModule {
  static registerAsync(): DynamicModule {
    const modules = [
      DramaModule,
      ComfyUIModule,
      ModelRegistryModule,
      ImageProcessingModule,
      TextProcessingModule,
      VideoProcessingModule,
      WorkspaceModule,
      ProjectSyncModule,
      UploadModule,
      CreatorLlmTaskModule,
      // 手机扫码免登票据(Noop 会话签发,见文件头注释)
      MobileModule.register(),
    ];

    return {
      module: CreatorAppModule,
      imports: modules,
    };
  }
}
