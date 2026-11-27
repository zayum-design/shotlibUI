import { IsObject } from 'class-validator';

/**
 * 保存会员个人配置请求体
 *
 * 值的具体校验(白名单/枚举/URL/私网)在 MemberEnvStoreService.sanitizeValues,
 * DTO 只做结构声明——全局 ValidationPipe 开了 forbidNonWhitelisted,
 * 字段必须在这里显式声明,否则前端多传会直接 400 且无上下文。
 */
export class SaveMemberEnvSettingsDto {
  @IsObject({ message: 'values 格式错误' })
  values: Record<string, string>;
}
