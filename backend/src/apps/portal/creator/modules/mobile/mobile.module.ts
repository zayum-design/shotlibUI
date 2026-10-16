import { DynamicModule, Module, Type } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MobileTicketController } from './interfaces/controllers/mobile-ticket.controller';
import { MobileTicketService } from './application/services/mobile-ticket.service';
import { MobileTicketStore } from './application/services/mobile-ticket-store';
import {
  MobileSessionIssuer,
  MOBILE_SESSION_ISSUER,
  NoopMobileSessionIssuer,
} from './application/services/mobile-session-issuer';
import {
  MobileHostResolver,
  MOBILE_HOST_RESOLVER,
  NoopMobileHostResolver,
} from './application/services/mobile-host-resolver';

export interface MobileModuleOptions {
  /** 会话签发实现（默认 Noop，商业版注入真实实现） */
  sessionIssuer?: Type<MobileSessionIssuer>;
  /** 扫码主机地址解析实现（默认 Noop 返回 null，开源版本地运行注入局域网 IP 实现） */
  hostResolver?: Type<MobileHostResolver>;
  /** 会话签发实现依赖的模块（如提供实体仓储/JWT 的桥接模块） */
  imports?: Array<Type<any> | DynamicModule>;
}

/**
 * 手机扫码免登票据模块。
 * 只负责「签发票据 / 兑换票据」两件事；手机端之后的数据读取、
 * 片段生成与状态轮询全部走 creator 既有标准端点与鉴权链路。
 */
@Module({})
export class MobileModule {
  static register(options: MobileModuleOptions = {}): DynamicModule {
    return {
      module: MobileModule,
      imports: [
        JwtModule.registerAsync({
          imports: [ConfigModule],
          useFactory: (configService: ConfigService) => ({
            secret:
              configService.get<string>('JWT_SECRET') ||
              'your-super-secret-key-change-in-production',
          }),
          inject: [ConfigService],
        }),
        ...(options.imports || []),
      ],
      controllers: [MobileTicketController],
      providers: [
        MobileTicketService,
        MobileTicketStore,
        // 未注入外部实现时回退 Noop；
        // 注入时由 options.imports 中模块导出的同名令牌（MOBILE_SESSION_ISSUER）接管
        ...(options.sessionIssuer
          ? []
          : [
              {
                provide: MOBILE_SESSION_ISSUER,
                useClass: NoopMobileSessionIssuer,
              },
            ]),
        // 扫码主机地址解析：注入实现直接用 useClass 注册，未注入时回退 Noop
        ...(options.hostResolver
          ? [
              {
                provide: MOBILE_HOST_RESOLVER,
                useClass: options.hostResolver,
              },
            ]
          : [
              {
                provide: MOBILE_HOST_RESOLVER,
                useClass: NoopMobileHostResolver,
              },
            ]),
      ],
    };
  }
}
