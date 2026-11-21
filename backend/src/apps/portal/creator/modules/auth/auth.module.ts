import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { CreatorMemberEntity } from './entities/member.entity';
import { AuthService } from './application/services/auth.service';
import { AuthController } from './interfaces/controllers/auth.controller';
import { MemberAdminController } from './interfaces/controllers/member-admin.controller';
import {
  resolveJwtExpiresInSeconds,
  resolveJwtSecret,
} from '@core/auth/jwt.config';

/**
 * 会员模块（开源版会员体系）
 *
 * 提供：登录 / 登出 / 当前资料 / 超级管理员添加会员与会员列表。
 * 守卫（MemberJwtGuard、RolesGuard）在根模块 app.module.ts 注册为全局守卫，
 * 本模块只负责导出 AuthService 供守卫注入。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([CreatorMemberEntity]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        secret: resolveJwtSecret(configService),
        signOptions: { expiresIn: resolveJwtExpiresInSeconds(configService) },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController, MemberAdminController],
  // 守卫不在此注册（避免与根模块的 APP_GUARD 实例重复）：
  // 根模块以 useClass 形式在 AppModule 上下文实例化，依赖的 AuthService 由本模块导出
  providers: [AuthService],
  exports: [AuthService, JwtModule],
})
export class AuthModule {}
