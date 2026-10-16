import { DocumentBuilder } from '@nestjs/swagger';

/**
 * Swagger/OpenAPI 文档配置（单一来源）。
 * main.ts（运行时 /api-docs）与 scripts/generate-openapi.ts（构建期 spec 生成）共用，防两处漂移。
 */
export function buildSwaggerConfig() {
  return new DocumentBuilder()
    .setTitle('Zayum Admin API')
    .setDescription('Zayum 后台管理系统 API 文档')
    .setVersion('1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: '输入 JWT token',
      },
      'JWT-auth', // 这个名称将在 @ApiBearerAuth('JWT-auth') 中使用
    )
    .addSecurityRequirements('JWT-auth')
    .build();
}
