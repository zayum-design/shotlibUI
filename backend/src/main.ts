import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';
import helmet from 'helmet';
import { SwaggerModule } from '@nestjs/swagger';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';
import { buildSwaggerConfig } from './core/common/swagger.config';
import {
  getAllowedCorsOrigins,
  isAllowedCorsOrigin,
} from './core/common/utils/cors-origins.util';
import {
  isMaintenanceMode,
  isMaintenanceWhitelisted,
  trackActivity,
  getMaintenanceStatus,
  forceOffline,
  maintenanceResponseBody,
} from './core/common/maintenance/maintenance.service';

/**
 * 开源版入口（由 oss-sync 整文件替换）
 * 与商业版的差异：无 JWT 强度校验（无登录体系）、无支付回调 rawBody 缓存
 */
async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  const isDevelopment = process.env.NODE_ENV === 'development';

  // 信任本机反向代理（nginx）：req.ip 从 X-Forwarded-For 解析真实客户端 IP，
  // 仅信任 loopback 来源的反代头，防止直连 3000 端口伪造 XFF
  app.set('trust proxy', 'loopback');

  // ========== 升级维护模式(数据保护) ==========
  // 状态查询接口:始终放行(前端轮询恢复信号,部署脚本探测活跃连接)
  // 注:NestExpressApplication.get 是配置方法,路由需经 http adapter 注册
  (app.getHttpAdapter().get as (path: string, handler: any) => void)(
    '/api/maintenance/status',
    (_req: any, res: any) => {
      res.json(getMaintenanceStatus());
    },
  );
  // 强制下线:清空活跃计数(部署等待兜底/应急;无鉴权,靠仅监听内网使用面收敛风险)
  // 注:Nest adapter 未暴露 post,经裸 express 实例注册
  (app.getHttpAdapter().getInstance() as any).post(
    '/api/maintenance/force-offline',
    (_req: any, res: any) => {
      const cleared = forceOffline();
      res.json({ success: true, cleared });
    },
  );
  // 活跃统计 + 维护拦截:锁文件存在时,除白名单外全部 503
  app.use((req: any, res: any, next: any) => {
    const url: string = req.originalUrl || req.url || '';
    trackActivity(req.ip || 'unknown', url);
    if (isMaintenanceMode() && !isMaintenanceWhitelisted(url)) {
      res.status(503).json(maintenanceResponseBody());
      return;
    }
    next();
  });

  // 增大请求体大小限制（剧本/片段/音乐 base64 数据可能很大）
  // 200mb 对齐 nginx client_max_body_size：项目导出（export-zip）会把全部资产的
  // base64 打包进 workflowData，图片资产多的项目可达 50mb+（生产事故：道具图
  // base64 37MB 导致导出 500「系统繁忙」，实际是 body-parser 超限）
  app.use(json({ limit: '200mb' }));
  app.use(urlencoded({ limit: '200mb', extended: true }));

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      hsts: isDevelopment
        ? false
        : {
            maxAge: 31536000,
            includeSubDomains: true,
            preload: true,
          },
      contentSecurityPolicy: isDevelopment
        ? false
        : {
            directives: {
              defaultSrc: ["'self'"],
              baseUri: ["'self'"],
              fontSrc: ["'self'", 'https:', 'data:'],
              formAction: ["'self'"],
              frameAncestors: ["'self'"],
              imgSrc: ["'self'", 'data:'],
              objectSrc: ["'none'"],
              scriptSrc: ["'self'"],
              scriptSrcAttr: ["'none'"],
              styleSrc: ["'self'", 'https:', "'unsafe-inline'"],
            },
          },
    }),
  );

  // 启用 CORS（白名单逻辑与 HttpExceptionFilter 共享，单一配置源）
  const allowedOrigins = getAllowedCorsOrigins();

  app.enableCors({
    origin: (origin, callback) => {
      // 允许无 Origin 的请求（如 curl、服务器间调用）
      if (!origin) return callback(null, true);
      if (isAllowedCorsOrigin(origin)) {
        callback(null, true);
      } else {
        logger.warn(`CORS 拒绝: ${origin}`);
        callback(new Error(`Not allowed by CORS: ${origin}`), false);
      }
    },
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders:
      'Content-Type, Accept, Authorization, X-Api-Key, X-Api-Resource-Id, X-Api-Request-Id, X-Requested-With, Origin',
  });

  // 静态文件服务
  app.useStaticAssets(join(__dirname, '..', 'uploads'), {
    prefix: '/uploads/',
  });

  // 全局验证管道
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Swagger 配置（仅在开发环境启用）
  if (isDevelopment) {
    // 配置抽到 swagger.config.ts（与 scripts/generate-openapi.ts 共用）
    const config = buildSwaggerConfig();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api-docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
      },
    });
  }

  const port = process.env.PORT ?? 3000;
  await app.listen(port, '0.0.0.0');
  console.log(`Application is running on: http://0.0.0.0:${port}`);
  if (isDevelopment) {
    console.log(`Swagger documentation: http://0.0.0.0:${port}/api-docs`);
  }
}
bootstrap();
