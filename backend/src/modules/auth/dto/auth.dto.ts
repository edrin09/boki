import { Type } from 'class-transformer'
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator'

/**
 * 登录 DTO
 * 保持 min 6：兼容存量弱密码账号登录（登录后会被强制要求改密）
 */
export class LoginDto {
  @IsString({ message: '请输入用户名' })
  @IsNotEmpty({ message: '请输入用户名' })
  @MaxLength(50, { message: '用户名过长' })
  username: string

  @IsString({ message: '请输入密码' })
  @IsNotEmpty({ message: '请输入密码' })
  @MinLength(6, { message: '密码至少 6 位' })
  @MaxLength(64, { message: '密码过长' })
  password: string

  @IsOptional()
  @IsString()
  rememberMe?: string
}

/** 刷新令牌 DTO（SE-07） */
export class RefreshTokenDto {
  @IsString({ message: '缺少刷新令牌' })
  @IsNotEmpty({ message: '缺少刷新令牌' })
  @MaxLength(512, { message: '刷新令牌过长' })
  refreshToken: string
}

/** 我的登录记录查询 DTO（SE-02） */
export class LoginRecordsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'page 必须为整数' })
  @Min(1, { message: 'page 最小为 1' })
  page?: number

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'pageSize 必须为整数' })
  @Min(1, { message: 'pageSize 最小为 1' })
  @Max(200, { message: 'pageSize 最大为 200' })
  pageSize?: number

  @IsOptional()
  @IsString()
  @MaxLength(30, { message: 'event 过长' })
  event?: string
}

/**
 * 切换记账公司 DTO
 */
export class SwitchCompanyDto {
  @IsString({ message: '请选择公司' })
  @IsNotEmpty({ message: '请选择公司' })
  companyId: string
}

/**
 * 修改密码 DTO
 * 新密码强度由服务端 validatePasswordStrength 统一校验（8–64 位、≥3 类字符、拒绝弱密码与用户名）
 */
export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty({ message: '请输入原密码' })
  oldPassword: string

  @IsString()
  @IsNotEmpty({ message: '请输入新密码' })
  @MinLength(6, { message: '新密码至少 6 位' })
  @MaxLength(64, { message: '密码过长' })
  newPassword: string
}

/** SE-04：两步验证登录校验 DTO（challenge + 6 位验证码） */
export class TotpVerifyLoginDto {
  @IsString({ message: '缺少两步验证凭证' })
  @IsNotEmpty({ message: '缺少两步验证凭证' })
  @MaxLength(4096, { message: '两步验证凭证过长' })
  totpToken: string

  @IsString({ message: '请输入验证码' })
  @IsNotEmpty({ message: '请输入验证码' })
  @MaxLength(20, { message: '验证码格式不正确' })
  code: string
}

/** SE-04：确认启用两步验证 DTO */
export class TotpConfirmDto {
  @IsString({ message: '请输入验证码' })
  @IsNotEmpty({ message: '请输入验证码' })
  @MaxLength(20, { message: '验证码格式不正确' })
  code: string
}

/** SE-04：关闭两步验证 DTO（需密码 + 验证码） */
export class TotpDisableDto {
  @IsString({ message: '请输入密码' })
  @IsNotEmpty({ message: '请输入密码' })
  @MaxLength(64, { message: '密码过长' })
  password: string

  @IsString({ message: '请输入验证码' })
  @IsNotEmpty({ message: '请输入验证码' })
  @MaxLength(20, { message: '验证码格式不正确' })
  code: string
}
