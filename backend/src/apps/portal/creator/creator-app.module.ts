import { Module, DynamicModule, Injectable } from '@nestjs/common';
import { networkInterfaces } from 'os';
import { DramaModule } from './modules/drama/drama.module';
import { CreativeModule } from './modules/creative/creative.module';
import { ModelRegistryModule } from '@/shared/model-registry/model-registry.module';
import { ImageProcessingModule } from '@/shared/processing/image/image-processing.module';
import { TextProcessingModule } from '@/shared/processing/text/text-processing.module';
import { VideoProcessingModule } from '@/shared/processing/video/video-processing.module';
import { WorkspaceModule } from './modules/workspace/workspace.module';
import { ProjectSyncModule } from '@/modules/workspace/project-sync/project-sync.module';
import { UploadModule } from './shared/upload/upload.module';
import { CreatorLlmTaskModule } from './shared/task-history/creator-llm-task.module';
import { MemberEnvModule } from './shared/member-env/member-env.module';
import { MobileModule } from './modules/mobile/mobile.module';
import { OssMobileSessionIssuer } from './modules/mobile/application/services/oss-mobile-session-issuer';
import type { MobileHostResolver } from './modules/mobile/application/services/mobile-host-resolver';

/**
 * 开源版扫码主机解析：枚举本机网卡取第一个非内部 IPv4。
 * 本地开发（前端以 localhost 打开）时二维码换成 http://局域网IP:端口，
 * 手机才能访问到 vite 开发服务器；生产部署建议以局域网 IP/域名直接打开页面，
 * 此时前端不调用 qr-host，本实现返回值不影响。
 */
@Injectable()
class LanMobileHostResolver implements MobileHostResolver {
  async resolve(): Promise<string | null> {
    for (const infos of Object.values(networkInterfaces())) {
      for (const info of infos || []) {
        if (info.family === 'IPv4' && !info.internal) return info.address;
      }
    }
    return null;
  }
}

/**
 * Creator 应用聚合模块（开源版，由 oss-sync 整文件替换）
 *
 * 仅包含「剧本生成短剧」所需模块。
 * 已剔除（商业版功能）：MV2 / Music / Square / Credits / Subscription /
 * Payment / UserMaterials / RealPerson / MultiAgent / Generate /
 * InfiniteCanvas / Publish
 *
 * 开源版专属:ComfyUI(自建服务器图片/视频)已迁至 shared/providers/comfyui/,
 * 经 adapter-init.service.ts 可选动态导入统一注册(模型清单由 model.json 经
 * CREATOR_EXTRA_MODEL_CONFIG_DIRS 注入 ModelConfigService)。商业版无该目录,
 * 注册自动跳过,不影响商业版构建。
 *
 * MobileModule(手机扫码免登票据)以 OssMobileSessionIssuer 签发会话:
 * 开源版已启用全站强制登录,手机端必须持有会员票据才能访问 creator 接口,
 * 故票据兑换成功后签发 scope=member 的会员票据并种 member_token cookie。
 */
@Module({})
export class CreatorAppModule {
  static registerAsync(): DynamicModule {
    const modules = [
      DramaModule,
      // 创意模块(短视频创作 step1:类型预设+创意生成;成片链路复用 DramaModule 端点)
      CreativeModule,
      ModelRegistryModule,
      ImageProcessingModule,
      TextProcessingModule,
      VideoProcessingModule,
      WorkspaceModule,
      ProjectSyncModule,
      UploadModule,
      CreatorLlmTaskModule,
      // 会员个人配置(SaaS 模式):覆盖表存取 + HTTP 上下文拦截器(全局注册在 app.module)
      MemberEnvModule,
      // 手机扫码免登票据(会话签发 OssMobileSessionIssuer:签发会员票据+种 member_token cookie;
      // 全站强制登录后手机端必须带登录态,否则 creator 接口全部 401;扫码主机解析局域网 IP)
      MobileModule.register({
        hostResolver: LanMobileHostResolver,
        sessionIssuer: OssMobileSessionIssuer,
      }),
    ];

    return {
      module: CreatorAppModule,
      imports: modules,
    };
  }
}
