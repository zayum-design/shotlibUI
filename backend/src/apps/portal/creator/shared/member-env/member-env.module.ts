import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CreatorMemberEnvSettingEntity } from './entities/creator-member-env-setting.entity';
import { MemberEnvStoreService } from './member-env-store.service';
import { MemberEnvController } from './member-env.controller';
import { MemberEnvInterceptor } from './member-env.interceptor';

/**
 * 会员个人配置模块(SaaS 模式)
 *
 * @Global:base.adapter / model-router / comfyui-shared 等被 dynamic-require 的
 * 模块都需要注入 store(或经 MemberEnvInterceptor),不逐模块 import。
 * 守卫在根模块注册为全局 APP_INTERCEPTOR 时,依赖从全局模块解析。
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([CreatorMemberEnvSettingEntity])],
  controllers: [MemberEnvController],
  providers: [MemberEnvStoreService, MemberEnvInterceptor],
  exports: [MemberEnvStoreService, MemberEnvInterceptor],
})
export class MemberEnvModule {}
