import { Module, ValidationPipe } from '@nestjs/common';
import {
  ConfigModule as NestConfigModule,
  ConfigService,
} from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bull';
import { APP_GUARD, APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { CreatorAppModule } from './apps/portal/creator/creator-app.module';
import { AuthModule } from './apps/portal/creator/modules/auth/auth.module';
import { MemberJwtGuard } from './apps/portal/creator/modules/auth/guards/member-jwt.guard';
import { RolesGuard } from './apps/portal/creator/modules/auth/guards/roles.guard';
import { SetAuthCookieInterceptor } from './apps/portal/creator/interceptors/set-auth-cookie.interceptor';
import { LoggingInterceptor } from './apps/portal/creator/shared/core/interceptors/logging.interceptor';
import { MemberEnvInterceptor } from './apps/portal/creator/shared/member-env/member-env.interceptor';
import { HttpExceptionFilter } from './core/common/filters/http-exception.filter';
import { ResponseInterceptor } from './core/common/interceptors/response.interceptor';

/**
 * 开源版根模块
 * 仅挂载 Creator 短剧应用；已剔除 Admin / User / SharedApp / Infrastructure
 * （商业版的后台管理/支付等）。
 * 会员体系为开源版自建：AuthModule 提供登录/登出/添加会员，
 * MemberJwtGuard 全局强制鉴权（uid 即 request.user.id，项目列表按 member_id 过滤）。
 */
@Module({
  imports: [
    NestConfigModule.forRoot({
      isGlobal: true,
      envFilePath:
        process.env.NODE_ENV === 'test'
          ? '.env.test'
          : process.env.NODE_ENV === 'development'
            ? '.env.development'
            : '.env',
    }),
    TypeOrmModule.forRootAsync({
      imports: [NestConfigModule],
      useFactory: (configService: ConfigService) => {
        const nodeEnv = configService.get('NODE_ENV') || 'development';

        // 测试环境下使用SQLite内存数据库
        if (nodeEnv === 'test') {
          return {
            type: 'sqlite',
            database: ':memory:',
            entities: [__dirname + '/**/*.entity{.ts,.js}'],
            synchronize: true, // 测试环境下自动同步表结构
            dropSchema: true, // 测试环境下先删除现有模式
            logging: false,
          };
        }

        // 生产/开发环境使用PostgreSQL
        return {
          type: 'postgres',
          host: configService.get('DB_HOST') || 'localhost',
          port: parseInt(configService.get('DB_PORT') || '5432', 10),
          username: configService.get('DB_USERNAME') || 'postgres',
          password: configService.get('DB_PASSWORD') || '',
          database: configService.get('DB_DATABASE') || 'shotlib_oss',
          entities: [__dirname + '/**/*.entity{.ts,.js}'],
          // 开源版无迁移文件，默认 synchronize 自动建表；
          // 生产环境可设 DB_SYNCHRONIZE=false 关闭（需自行维护表结构）
          synchronize: configService.get('DB_SYNCHRONIZE') !== 'false',
          logging: false,
          extra: {
            max: 20, // 最大连接数
            min: 5, // 最小保持连接
            acquireTimeoutMillis: 3000, // 获取连接超时 3s
            idleTimeoutMillis: 30000, // 空闲连接回收 30s
            connectionTimeoutMillis: 5000,
          },
        };
      },
      inject: [ConfigService],
    }),
    // Redis 队列：仅在 REDIS_ENABLED=true 时注册
    // 未启用时，AI 生成回退到同步调用（兼容开发环境/无 Redis 场景）
    ...(process.env.REDIS_ENABLED !== 'false'
      ? [
          BullModule.forRootAsync({
            imports: [NestConfigModule],
            useFactory: (configService: ConfigService) => ({
              redis: {
                host: configService.get('REDIS_HOST') || 'localhost',
                port: parseInt(configService.get('REDIS_PORT') || '6379', 10),
                password: configService.get('REDIS_PASSWORD') || undefined,
                // Redis 逻辑库索引：本地 dev.sh(:1)/build.sh(:2) 用不同库隔离
                // Bull 队列与缓存/票据 keyspace，互不捞对方残留任务；未设置默认 0（线上）
                db: parseInt(configService.get('REDIS_DB') || '0', 10),
              },
              defaultJobOptions: {
                removeOnComplete: 100,
                removeOnFail: 50,
                attempts: 3,
                backoff: {
                  type: 'exponential',
                  delay: 5000,
                },
              },
              // 锁/停滞容错（fixes-20261021-01）：bull 处理中每 15s 自动续锁，但续锁
              // 失败时 catch 后不再重排（bull/lib/queue.js lockExtender），事件循环抖动
              // 或多进程消费同一队列就会把活任务误判 stalled；实测残留进程双消费时
              // 4 分钟内 stalledCounter 打满 1 次上限直接判死（远端任务仍在跑、无人收集）。
              // lockDuration 30s→60s 给续锁留双倍窗口；maxStalledCount 1→3 允许恢复
              // 重跑（处理器走 resumeTaskId 幂等续轮询，重跑安全）。
              settings: {
                lockDuration: 60000,
                maxStalledCount: 3,
              },
            }),
            inject: [ConfigService],
          }),
        ]
      : []),
    // 限流配置：100个请求在60秒内
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 100,
      },
    ]),
    // 会员模块：登录/登出/当前资料 + 超级管理员添加会员（AuthService 供全局守卫注入）
    AuthModule,
    // 业务应用层：仅 Creator 短剧创作平台
    CreatorAppModule.registerAsync(),
  ],
  providers: [
    // 限流守卫需注册在认证守卫之前：未认证的暴力请求也会被计数拦截
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    // 会员鉴权：非 @Public 接口必须携带有效会员票据（uid 即 request.user.id）
    {
      provide: APP_GUARD,
      useClass: MemberJwtGuard,
    },
    // 角色鉴权：@Roles('super_admin') 等（依赖上一步写入的 request.user.roles）
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: ResponseInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: SetAuthCookieInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
    // 会员配置上下文(SaaS 模式):注册在末尾=最内层,紧贴 handler,
    // 不改变其余拦截器时序;守卫先于拦截器执行,request.user 已就绪
    {
      provide: APP_INTERCEPTOR,
      useClass: MemberEnvInterceptor,
    },
    {
      provide: APP_PIPE,
      useFactory: () =>
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
    },
  ],
})
export class AppModule {}
