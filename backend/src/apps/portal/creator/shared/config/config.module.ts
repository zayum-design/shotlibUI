import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfigService } from './config.service';
import configuration from './configuration';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      // 加载顺序即优先级(@nestjs/config 先读的文件 key 胜出):
      // development 时 dev 专属文件必须排在通用 .env 之前——否则通用 .env 的
      // COMFYUI_BASE_URL(如远程 GPU 网关)会覆盖 .env.development 里的 test-vendor
      // 地址,表现为「改了 dev 配置不生效、提交全打到远程真实 GPU 排队」(2026-10-20 排障)
      envFilePath:
        process.env.NODE_ENV === 'development'
          ? ['.env.development', '.env']
          : ['.env'],
    }),
  ],
  providers: [AppConfigService],
  exports: [ConfigModule, AppConfigService],
})
export class AppConfigModule {}
