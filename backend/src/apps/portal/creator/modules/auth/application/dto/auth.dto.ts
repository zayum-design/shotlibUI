import {
  IsString,
  IsNotEmpty,
  MaxLength,
  MinLength,
  Matches,
} from 'class-validator';

/** 登录请求（用户名 + 密码，无注册） */
export class LoginDto {
  @IsString({ message: '用户名格式错误' })
  @IsNotEmpty({ message: '请输入用户名' })
  @MaxLength(64, { message: '用户名最长 64 个字符' })
  username: string;

  @IsString({ message: '密码格式错误' })
  @IsNotEmpty({ message: '请输入密码' })
  @MaxLength(128, { message: '密码最长 128 个字符' })
  password: string;
}

/** 超级管理员添加会员 */
export class CreateMemberDto {
  @IsString({ message: '用户名格式错误' })
  @IsNotEmpty({ message: '请输入用户名' })
  @MaxLength(64, { message: '用户名最长 64 个字符' })
  // 允许中文/字母/数字等任意非空白字符，长度 2~64
  @Matches(/^\S{2,64}$/, { message: '用户名长度需为 2~64 且不能包含空白字符' })
  username: string;

  @IsString({ message: '密码格式错误' })
  @IsNotEmpty({ message: '请输入密码' })
  @MinLength(6, { message: '密码至少 6 位' })
  @MaxLength(128, { message: '密码最长 128 个字符' })
  password: string;
}

/** 当前登录会员修改自己的密码 */
export class ChangePasswordDto {
  @IsString({ message: '原密码格式错误' })
  @IsNotEmpty({ message: '请输入原密码' })
  @MaxLength(128, { message: '原密码最长 128 个字符' })
  oldPassword: string;

  @IsString({ message: '新密码格式错误' })
  @IsNotEmpty({ message: '请输入新密码' })
  @MinLength(6, { message: '新密码至少 6 位' })
  @MaxLength(128, { message: '新密码最长 128 个字符' })
  newPassword: string;
}
