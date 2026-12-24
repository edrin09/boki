import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Req } from '@nestjs/common'
import type { Request } from 'express'
import { AuthService } from './auth.service'
import {
  ChangePasswordDto,
  LoginDto,
  LoginRecordsQueryDto,
  RefreshTokenDto,
  SwitchCompanyDto,
  TotpConfirmDto,
  TotpDisableDto,
  TotpVerifyLoginDto,
} from './dto/auth.dto'
import { SkipWrap } from '../../common/decorators/skip-wrap.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { Public } from '../../common/decorators/public.decorator'
import { Authenticated } from '../../common/decorators/authenticated.decorator'
import { getCurrentUser } from '../../common/utils/request.util'
import { getClientIp } from '../../common/utils/client-ip.util'
import { Throttle } from '@nestjs/throttler'
import { getAuthThrottleLimit, getAuthThrottleTtlMs } from '../../config/security.config'

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /** 登录：创建会话(jti)，签发短效 access + 长效 refresh */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @SkipWrap()
  @Public()
  @Operation('用户登录')
  @Throttle({ default: { limit: () => getAuthThrottleLimit(), ttl: () => getAuthThrottleTtlMs() } })
  async login(@Body() dto: LoginDto, @Req() req: Request) {
    const ip = getClientIp(req)
    const userAgent = req.headers['user-agent'] as string | undefined
    const result = await this.authService.login(dto, ip, userAgent)
    return {
      code: 0,
      message: '登录成功',
      data: result,
      timestamp: Date.now(),
    }
  }

  /** 两步验证登录（SE-04）：用 login 返回的 challenge 与验证码换取业务令牌 */
  @Post('totp/verify-login')
  @HttpCode(HttpStatus.OK)
  @SkipWrap()
  @Public()
  @Operation('两步验证登录')
  @Throttle({ default: { limit: () => getAuthThrottleLimit(), ttl: () => getAuthThrottleTtlMs() } })
  async verifyTotpLogin(@Body() dto: TotpVerifyLoginDto, @Req() req: Request) {
    const ip = getClientIp(req)
    const userAgent = req.headers['user-agent'] as string | undefined
    const result = await this.authService.verifyTotpLogin(dto, ip, userAgent)
    return {
      code: 0,
      message: '登录成功',
      data: result,
      timestamp: Date.now(),
    }
  }

  /** 查询当前用户两步验证状态（不返回密钥） */
  @Get('totp/status')
  @Authenticated()
  @Operation('查询两步验证状态')
  totpStatus(@Req() req: Request) {
    return this.authService.totpStatus(getCurrentUser(req).sub)
  }

  /** 生成 TOTP 密钥与 otpauth URI（仅 admin/accountant，需再 confirm 才启用） */
  @Post('totp/setup')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Operation('设置两步验证')
  totpSetup(@Req() req: Request) {
    return this.authService.totpSetup(getCurrentUser(req).sub)
  }

  /** 校验验证码并启用两步验证 */
  @Post('totp/confirm')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Operation('确认启用两步验证')
  totpConfirm(@Req() req: Request, @Body() dto: TotpConfirmDto) {
    return this.authService.totpConfirm(getCurrentUser(req).sub, dto)
  }

  /** 关闭两步验证（需密码 + 验证码） */
  @Post('totp/disable')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Operation('关闭两步验证')
  totpDisable(@Req() req: Request, @Body() dto: TotpDisableDto) {
    return this.authService.totpDisable(getCurrentUser(req).sub, dto)
  }

  /** 刷新令牌（SE-07）：每次旋转 refresh，返回新的 access + refresh */
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @SkipWrap()
  @Public()
  @Operation('刷新访问令牌')
  async refresh(@Body() dto: RefreshTokenDto) {
    const result = await this.authService.refresh(dto.refreshToken)
    return {
      code: 0,
      message: 'ok',
      data: result,
      timestamp: Date.now(),
    }
  }

  /** 当前登录用户信息 */
  @Get('profile')
  @Authenticated()
  @Operation('获取当前用户信息')
  profile(@Req() req: Request) {
    const user = getCurrentUser(req)
    return this.authService.profile(user.sub, user.companyId ?? null)
  }

  /** 可管理的记账公司列表 */
  @Get('companies')
  @Authenticated()
  @Operation('查询我可管理的公司')
  companies(@Req() req: Request) {
    return this.authService.profile(getCurrentUser(req).sub).then((p) => p.companies ?? [])
  }

  /** 我的登录记录（仅当前登录用户，分页，不接受 userId 参数） */
  @Get('login-records')
  @Authenticated()
  @Operation('我的登录记录')
  loginRecords(@Req() req: Request, @Query() query: LoginRecordsQueryDto) {
    return this.authService.loginRecords(getCurrentUser(req).sub, query)
  }

  /** 切换记账公司：重新签发带 companyId 的令牌（同会话 jti，refresh 保持有效） */
  @Post('switch-company')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Operation('切换记账公司')
  switchCompany(@Req() req: Request, @Body() dto: SwitchCompanyDto) {
    const user = getCurrentUser(req)
    return this.authService.switchCompany(user.sub, dto.companyId, user.jti)
  }

  /** 退出登录：撤销当前会话（旧 access/refresh 立即失效）并记录登出日志 */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Operation('退出登录')
  async logout(@Req() req: Request) {
    const user = getCurrentUser(req)
    const ip = getClientIp(req)
    const userAgent = req.headers['user-agent'] as string | undefined
    return this.authService.logout(user.sub, user.username, user.jti, ip, userAgent)
  }

  /** 修改本人密码 */
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Operation('修改密码')
  async changePassword(@Req() req: Request, @Body() dto: ChangePasswordDto) {
    const ip = getClientIp(req)
    const userAgent = req.headers['user-agent'] as string | undefined
    return this.authService.changePassword(getCurrentUser(req).sub, dto, ip, userAgent)
  }
}
