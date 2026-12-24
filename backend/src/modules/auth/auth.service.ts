import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { InjectRepository } from '@nestjs/typeorm'
import { randomBytes, randomUUID, createHash } from 'crypto'
import { In, IsNull, MoreThanOrEqual, Repository } from 'typeorm'
import { User } from '../../entities/user.entity'
import { Company } from '../../entities/company.entity'
import { UserCompany } from '../../entities/user-company.entity'
import { SysLoginLog } from '../../entities/sys-login-log.entity'
import { SysAuthSession } from '../../entities/sys-auth-session.entity'
import { comparePassword, hashPassword } from '../../common/utils/crypto.util'
import { validatePasswordStrength } from '../../common/utils/password-policy'
import { SystemService } from '../system/system.service'
import type { JwtPayload } from '../../common/interfaces/jwt-payload.interface'
import type { ChangePasswordDto, LoginRecordsQueryDto, LoginDto } from './dto/auth.dto'
import type { TotpConfirmDto, TotpDisableDto, TotpVerifyLoginDto } from './dto/auth.dto'
import { AuthIdentityService, INVALID_SESSION_MESSAGE } from './auth-identity.service'
import { getJwtExpiresIn, getJwtRefreshExpiresIn, parseDurationMs } from '../../config/jwt.config'
import { LoginIpGuardService } from './login-ip-guard.service'
import { TotpService } from './totp.service'
import { buildOtpAuthUri, generateTotp, generateTotpSecret, TOTP_ISSUER, verifyTotpCode } from '../../common/utils/totp.util'
import { isLoopbackIp } from '../../common/utils/client-ip.util'

/** 连续失败锁定策略 */
const MAX_FAILED_ATTEMPTS = 5
const LOCK_DURATION_MS = 15 * 60 * 1000
const DEFAULT_REFRESH_TTL_MS = 14 * 24 * 60 * 60 * 1000
const ACCOUNT_LOCKED_CODE = 'ACCOUNT_LOCKED'

/** 登录 / 切换公司 / 刷新统一返回结构 */
export interface AuthResult {
  accessToken: string
  expiresIn: string
  refreshToken?: string
  refreshExpiresIn?: string
  user: Record<string, any>
  company: Record<string, any> | null
  companies: Record<string, any>[]
  /** IC-07：首次登录/弱密码/密码过期需要强制改密 */
  mustChangePassword?: boolean
  /** AU-06：同一账号 15 分钟内失败 >=5 次时，成功登录附带异常提醒 */
  loginWarning?: string
}

export interface RefreshResult {
  accessToken: string
  expiresIn: string
  refreshToken: string
  refreshExpiresIn: string
}

/** SE-04：启用 TOTP 的账号密码正确后仅返回登录 challenge，不签发业务令牌 */
export interface TotpChallengeResult {
  requireTotp: true
  totpToken: string
  expiresIn: string
}

export type LoginResult = AuthResult | TotpChallengeResult

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name)
  /** AU-06：异常登录提醒阈值 */
  private static readonly LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000
  private static readonly LOGIN_FAIL_THRESHOLD = 5

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Company) private readonly companyRepo: Repository<Company>,
    @InjectRepository(UserCompany) private readonly linkRepo: Repository<UserCompany>,
    @InjectRepository(SysLoginLog) private readonly loginLogRepo: Repository<SysLoginLog>,
    @InjectRepository(SysAuthSession) private readonly sessionRepo: Repository<SysAuthSession>,
    private readonly systemService: SystemService,
    private readonly jwtService: JwtService,
    private readonly authIdentity: AuthIdentityService,
    private readonly ipGuard: LoginIpGuardService,
    private readonly totpService: TotpService,
  ) {}

  /** 记录一次认证失败；若该 IP 达到第 20 次失败则抛出 429 IP_LOCKED */
  private async recordIpAuthFailure(ip?: string): Promise<void> {
    const ipFailure = await this.ipGuard.recordFailure(ip)
    if (ipFailure.locked) throw this.ipGuard.ipLockedException(ipFailure.minutes)
  }

  /** AU-06：写入登录/认证事件日志（写失败不影响认证主流程） */
  private async writeLoginLog(entry: Partial<SysLoginLog>): Promise<void> {
    try {
      await this.loginLogRepo.save(this.loginLogRepo.create(entry))
    } catch (err) {
      this.logger.warn(`写入登录日志失败: ${(err as Error).message}`)
    }
  }

  /** 生成不透明随机 refresh token 及其 SHA-256 哈希（不落明文） */
  private generateRefreshToken(): { token: string; hash: string } {
    const token = randomBytes(32).toString('base64url')
    return { token, hash: AuthService.sha256(token) }
  }

  private static sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex')
  }

  private resolveRefreshTtlMs(): number {
    const parsed = parseDurationMs(getJwtRefreshExpiresIn())
    return parsed > 0 ? parsed : DEFAULT_REFRESH_TTL_MS
  }

  private lockedException(minutes: number): HttpException {
    return new HttpException(
      {
        code: ACCOUNT_LOCKED_CODE,
        reasonCode: ACCOUNT_LOCKED_CODE,
        message: `账号已锁定，请 ${Math.max(1, minutes)} 分钟后再试`,
      },
      423,
    )
  }

  /** AU-06：记录退出登录事件 */
  async recordLogout(userId: string, username: string, ip?: string, userAgent?: string): Promise<void> {
    await this.writeLoginLog({
      userId,
      username: username ?? '',
      event: 'logout',
      success: true,
      ip: ip ?? null,
      userAgent: (userAgent ?? '').slice(0, 300) || null,
      failReason: null,
    })
  }

  /** SE-02：撤销当前会话并记录登出日志 */
  async logout(
    userId: string,
    username: string,
    jti: string,
    ip?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const ua = (userAgent ?? '').slice(0, 300) || null
    if (jti) {
      try {
        await this.sessionRepo.update(
          { id: jti, userId, revokedAt: IsNull() },
          { revokedAt: new Date(), revokeReason: 'logout' },
        )
      } catch (err) {
        this.logger.warn(`撤销登录会话失败: ${(err as Error).message}`)
      }
      this.authIdentity.invalidateSession(userId, jti)
    }
    await this.recordLogout(userId, username, ip, ua ?? undefined)
    return { message: '已退出登录' }
  }

  /**
   * 账号密码登录
   *
   * 登录后默认进入「第一个可访问公司」，创建 sys_auth_session 会话（jti）并签发：
   * - 短效 access token（默认 30m）
   * - 长效不透明 refresh token（默认 14d，仅存 SHA-256 哈希）
   */
  async login(dto: LoginDto, ip?: string, userAgent?: string): Promise<LoginResult> {
    const ua = (userAgent ?? '').slice(0, 300) || null
    // SE-03：IP 锁定检查先于账号校验（锁定期内正确密码同样 429 且不累加）
    await this.ipGuard.assertNotLocked(ip)
    const user = await this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.password')
      .leftJoinAndSelect('u.roles', 'roles')
      .leftJoinAndSelect('roles.permissions', 'permissions')
      .where('u.username = :username', { username: dto.username })
      .getOne()

    if (!user) {
      await this.writeLoginLog({
        userId: null,
        username: dto.username ?? '',
        event: 'login-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '用户不存在',
      })
      await this.recordIpAuthFailure(ip)
      throw new UnauthorizedException('用户名或密码错误')
    }
    if (user.status !== 1) {
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'login-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '账号已被禁用',
      })
      await this.recordIpAuthFailure(ip)
      throw new UnauthorizedException('账号已被禁用，请联系管理员')
    }

    // IC-07：锁定期间即使密码正确也返回 423，不累加失败次数、不泄露密码正确性
    const now = new Date()
    const lockedUntilMs = user.lockedUntil ? new Date(user.lockedUntil).getTime() : 0
    if (lockedUntilMs > now.getTime()) {
      const remainingMinutes = Math.ceil((lockedUntilMs - now.getTime()) / 60000)
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'login-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '账号已锁定',
      })
      await this.recordIpAuthFailure(ip)
      throw this.lockedException(remainingMinutes)
    }
    // 锁定已到期：清零计数，恢复正常登录
    if (user.lockedUntil) {
      await this.userRepo.update(user.id, { failedLoginAttempts: 0, lockedUntil: null })
      user.failedLoginAttempts = 0
      user.lockedUntil = null
    }

    const matched = await comparePassword(dto.password, user.password)
    if (!matched) {
      const attempts = Number(user.failedLoginAttempts ?? 0) + 1
      const lockUntil = attempts >= MAX_FAILED_ATTEMPTS ? new Date(now.getTime() + LOCK_DURATION_MS) : null
      await this.userRepo.update(user.id, {
        failedLoginAttempts: attempts,
        ...(lockUntil ? { lockedUntil: lockUntil } : {}),
      })
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'login-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: lockUntil ? '连续失败已锁定' : '密码错误',
      })
      const ipFailure = await this.ipGuard.recordFailure(ip)
      if (ipFailure.locked) throw this.ipGuard.ipLockedException(ipFailure.minutes)
      if (lockUntil) {
        throw this.lockedException(LOCK_DURATION_MS / 60000)
      }
      throw new UnauthorizedException('用户名或密码错误')
    }

    // IC-07：存量弱密码（按当前策略校验登录明文）或已有强制改密标记 → 需强制改密
    const weakPassword = validatePasswordStrength(dto.password, user.username) !== null
    const wasMustChange = Number(user.mustChangePassword ?? 0) === 1
    const mustChangePassword = wasMustChange || weakPassword
    if (weakPassword && !wasMustChange) {
      await this.userRepo.update(user.id, { mustChangePassword: 1 })
    }
    user.mustChangePassword = mustChangePassword ? 1 : 0

    // SE-04：已启用 TOTP 的账号密码正确时只返回 5 分钟 challenge；
    // 不创建 sys_auth_session、不更新 lastLogin、不返回业务 access/refresh token。
    if (this.isTotpEnabled(user)) {
      const challenge = await this.totpService.issueChallenge(user.id, Number(user.authVersion ?? 0))
      return { requireTotp: true, totpToken: challenge.totpToken, expiresIn: challenge.expiresIn }
    }

    // SE-04：admin/accountant 非本机 IP 且未启用 TOTP：403 TOTP_SETUP_REQUIRED（不建会话）
    if (this.requiresTotpSetup(user) && !isLoopbackIp(ip)) {
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'login-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '管理员或会计非本机登录需先启用两步验证',
      })
      throw new ForbiddenException({
        code: 'TOTP_SETUP_REQUIRED',
        reasonCode: 'TOTP_SETUP_REQUIRED',
        message: '管理员或会计账号从非本机登录前必须启用两步验证（TOTP）',
      })
    }

    return this.completeLogin(user, ip, ua)
  }

  /** SE-04：是否已启用 TOTP（已确认） */
  private isTotpEnabled(user: Pick<User, 'totpEnabled' | 'totpConfirmedAt'>): boolean {
    return Number(user.totpEnabled ?? 0) === 1 && !!user.totpConfirmedAt
  }

  /** SE-04：admin/accountant 且未启用 TOTP 的账号从非本机登录前必须启用 */
  private requiresTotpSetup(user: User): boolean {
    if (this.isTotpEnabled(user)) return false
    const codes = (user.roles ?? []).map((r) => r.code)
    return codes.includes('admin') || codes.includes('accountant')
  }

  /** SE-04：仅 admin/accountant 可管理 TOTP */
  private assertTotpManager(user: User): void {
    const codes = (user.roles ?? []).map((r) => r.code)
    if (!codes.includes('admin') && !codes.includes('accountant')) {
      throw new ForbiddenException('仅管理员或会计账号可以管理两步验证')
    }
  }

  /** SE-04：加载用户（含 TOTP 密钥 select:false 字段与角色） */
  private async loadUserForTotp(userId: string, withPassword = false): Promise<User> {
    const qb = this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.totpSecret')
      .leftJoinAndSelect('u.roles', 'roles')
      .where('u.id = :id', { id: userId })
    if (withPassword) qb.addSelect('u.password')
    const user = await qb.getOne()
    if (!user) throw new UnauthorizedException('用户不存在或已被删除')
    return user
  }

  /**
   * SE-04：共用完成登录方法（普通密码登录与 TOTP 验证通过后共用）。
   * 负责：lastLogin 更新、失败计数清零、refresh 生成（仅存 SHA-256）、会话创建、
   * access JWT（键恰为 companyId/exp/iat/jti/sub/ver）、登录成功日志、IP 失败清零与异常登录提醒。
   */
  private async completeLogin(
    user: User,
    ip: string | undefined,
    ua: string | null,
    loginPath: string = '/auth/login',
  ): Promise<AuthResult> {
    const now = new Date()
    // AU-06：统计最近 15 分钟失败次数（用于异常登录提醒）
    const since = new Date(Date.now() - AuthService.LOGIN_FAIL_WINDOW_MS)
    const recentFails = await this.loginLogRepo.count({
      where: { username: user.username, event: 'login-failed', createdAt: MoreThanOrEqual(since) },
    })

    await this.userRepo.update(user.id, {
      lastLoginAt: now,
      lastLoginIp: ip ?? null,
      failedLoginAttempts: 0,
      lockedUntil: null,
    })
    user.lastLoginAt = now
    user.lastLoginIp = ip ?? null
    user.failedLoginAttempts = 0
    user.lockedUntil = null

    const companies = await this.listCompanies(user.id)
    // 无可访问公司时也允许登录（company 为 null、令牌不带 companyId），
    // 前端会引导进入「创建记账公司」流程
    const companyId = companies[0]?.id ?? null
    const { token: refreshToken, hash: refreshTokenHash } = this.generateRefreshToken()
    const session = await this.sessionRepo.save(
      this.sessionRepo.create({
        id: randomUUID(),
        userId: user.id,
        authVersion: Number(user.authVersion ?? 0),
        companyId,
        refreshTokenHash,
        refreshExpiresAt: new Date(now.getTime() + this.resolveRefreshTtlMs()),
        ip: ip ?? null,
        userAgent: ua,
        lastSeenAt: now,
        revokedAt: null,
        revokeReason: null,
      }),
    )
    const result = await this.buildResult(user, companies, companyId, session.id, refreshToken)

    await this.writeLoginLog({
      userId: user.id,
      username: user.username,
      event: 'login',
      success: true,
      ip: ip ?? null,
      userAgent: ua,
      failReason: null,
    })
    // SE-03：成功登录清零该 IP 的失败计数
    await this.ipGuard.clearFailures(ip)

    if (recentFails >= AuthService.LOGIN_FAIL_THRESHOLD) {
      result.loginWarning = '账号近期多次登录失败，请确认是否为本人操作'
      await this.systemService.record({
        userId: user.id,
        username: user.username,
        module: 'auth',
        action: '异常登录提醒',
        method: 'POST',
        path: loginPath,
        params: JSON.stringify({ username: user.username, failCount: recentFails, ip: ip ?? null }),
        ip: ip ?? null,
        userAgent: ua,
        success: true,
        errorMsg: null,
        duration: 0,
      })
    }

    return result
  }

  /**
   * SE-04：TOTP 验证码错误/重放累计账号与 IP 失败次数。
   * 第 5 次账号失败抛 423 ACCOUNT_LOCKED，第 20 次 IP 失败抛 429 IP_LOCKED，否则 401 TOTP_INVALID。
   */
  private async failTotpVerification(
    user: User,
    ip: string | undefined,
    ua: string | null,
    failReason: string,
    replay: boolean = false,
  ): Promise<never> {
    const now = new Date()
    const attempts = Number(user.failedLoginAttempts ?? 0) + 1
    const lockUntil = attempts >= MAX_FAILED_ATTEMPTS ? new Date(now.getTime() + LOCK_DURATION_MS) : null
    await this.userRepo.update(user.id, {
      failedLoginAttempts: attempts,
      ...(lockUntil ? { lockedUntil: lockUntil } : {}),
    })
    user.failedLoginAttempts = attempts
    if (lockUntil) user.lockedUntil = lockUntil
    await this.writeLoginLog({
      userId: user.id,
      username: user.username,
      event: 'login-failed',
      success: false,
      ip: ip ?? null,
      userAgent: ua,
      failReason: lockUntil ? failReason + '（连续失败已锁定）' : failReason,
    })
    const ipFailure = await this.ipGuard.recordFailure(ip)
    if (ipFailure.locked) throw this.ipGuard.ipLockedException(ipFailure.minutes)
    if (lockUntil) throw this.lockedException(LOCK_DURATION_MS / 60000)
    throw this.totpService.invalidException(
      replay ? '验证码已使用，请等待下一组验证码后重试' : '验证码错误或已失效，请重新验证',
    )
  }

  /**
   * SE-04：TOTP 两步验证登录（@Public）。
   * 校验 challenge 签名/有效期/一次性 jti、IP 与账号锁定、验证码 ±1 步且步长严格递增；
   * 通过后复用 completeLogin 完成登录（含 mustChangePassword 等与普通登录一致的返回）。
   */
  async verifyTotpLogin(
    dto: TotpVerifyLoginDto,
    ip?: string,
    userAgent?: string,
  ): Promise<AuthResult> {
    const ua = (userAgent ?? '').slice(0, 300) || null
    const payload = await this.totpService.verifyChallenge(dto.totpToken)
    if (this.totpService.isChallengeUsed(payload.jti)) {
      throw this.totpService.invalidException('两步验证凭证已使用，请重新登录')
    }
    await this.ipGuard.assertNotLocked(ip)

    const user = await this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.totpSecret')
      .leftJoinAndSelect('u.roles', 'roles')
      .leftJoinAndSelect('roles.permissions', 'permissions')
      .where('u.id = :id', { id: payload.sub })
      .getOne()
    if (!user || user.status !== 1 || Number(user.authVersion ?? 0) !== Number(payload.ver ?? 0)) {
      throw this.totpService.invalidException('两步验证凭证无效，请重新登录')
    }

    const now = new Date()
    const lockedUntilMs = user.lockedUntil ? new Date(user.lockedUntil).getTime() : 0
    if (lockedUntilMs > now.getTime()) {
      const remainingMinutes = Math.ceil((lockedUntilMs - now.getTime()) / 60000)
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'login-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '账号已锁定',
      })
      await this.recordIpAuthFailure(ip)
      throw this.lockedException(remainingMinutes)
    }
    if (user.lockedUntil) {
      await this.userRepo.update(user.id, { failedLoginAttempts: 0, lockedUntil: null })
      user.failedLoginAttempts = 0
      user.lockedUntil = null
    }

    if (!this.isTotpEnabled(user) || !user.totpSecret) {
      throw this.totpService.invalidException('两步验证凭证无效，请重新登录')
    }
    const verified = verifyTotpCode(user.totpSecret, dto.code, {
      lastUsedStep: user.totpLastUsedStep ?? null,
    })
    if (!verified.valid || verified.step === null) {
      // 区分「同一步验证码重放」与普通错误码，返回不同的中文提示
      const lastUsedStep = user.totpLastUsedStep ?? null
      const replayCode =
        lastUsedStep !== null &&
        generateTotp(user.totpSecret, Number(lastUsedStep) * 30000) === dto.code
      await this.failTotpVerification(
        user,
        ip,
        ua,
        replayCode ? '两步验证验证码已使用' : '两步验证验证码错误',
        replayCode,
      )
    }
    const step = verified.step!
    // 原子条件更新：仅当新步长严格大于已用步长时生效，并发下也只有一个成功
    const updated = await this.userRepo
      .createQueryBuilder()
      .update(User)
      .set({ totpLastUsedStep: step })
      .where('id = :id', { id: user.id })
      .andWhere('(totp_last_used_step IS NULL OR totp_last_used_step < :step)', { step })
      .execute()
    if (!updated.affected) {
      await this.failTotpVerification(user, ip, ua, '两步验证验证码已使用', true)
    }
    this.totpService.markChallengeUsed(payload.jti, payload.exp * 1000)
    return this.completeLogin(user, ip, ua, '/auth/totp/verify-login')
  }

  /** SE-04：查询当前用户 TOTP 状态（不返回密钥） */
  async totpStatus(
    userId: string,
  ): Promise<{ enabled: boolean; totpEnabled: boolean; confirmedAt: Date | null }> {
    const user = await this.loadUserForTotp(userId)
    const enabled = this.isTotpEnabled(user)
    return { enabled, totpEnabled: enabled, confirmedAt: user.totpConfirmedAt ?? null }
  }

  /** SE-04：生成新的 TOTP 密钥并暂存（未确认前不启用）；仅返回 secret 与 otpauth URI，不写日志 */
  async totpSetup(
    userId: string,
  ): Promise<{ secret: string; otpauthUri: string; otpauthUrl: string; issuer: string; account: string }> {
    const user = await this.loadUserForTotp(userId)
    this.assertTotpManager(user)
    if (this.isTotpEnabled(user)) {
      throw new BadRequestException('两步验证已启用，请先关闭后再重新设置')
    }
    const secret = generateTotpSecret()
    await this.userRepo.update(user.id, {
      totpSecret: secret,
      totpEnabled: 0,
      totpConfirmedAt: null,
      totpLastUsedStep: null,
    })
    const otpauthUri = buildOtpAuthUri(secret, user.username, TOTP_ISSUER)
    return { secret, otpauthUri, otpauthUrl: otpauthUri, issuer: TOTP_ISSUER, account: user.username }
  }

  /** SE-04：校验验证码并确认启用 TOTP，记录已用步长 */
  async totpConfirm(userId: string, dto: TotpConfirmDto): Promise<{ enabled: boolean; confirmedAt: Date }> {
    const user = await this.loadUserForTotp(userId)
    this.assertTotpManager(user)
    if (this.isTotpEnabled(user)) {
      throw new BadRequestException('两步验证已启用，如需重新设置请先关闭')
    }
    if (!user.totpSecret) {
      throw new BadRequestException('请先生成两步验证密钥')
    }
    const verified = verifyTotpCode(user.totpSecret, dto.code)
    if (!verified.valid || verified.step === null) {
      throw new BadRequestException('验证码错误或已失效')
    }
    const now = new Date()
    await this.userRepo.update(user.id, {
      totpEnabled: 1,
      totpConfirmedAt: now,
      totpLastUsedStep: verified.step,
    })
    return { enabled: true, confirmedAt: now }
  }

  /** SE-04：关闭 TOTP（需密码 + 验证码；错误统一 400 且不改变启用状态） */
  async totpDisable(
    userId: string,
    dto: TotpDisableDto,
  ): Promise<{ enabled: boolean; message: string }> {
    const user = await this.loadUserForTotp(userId, true)
    this.assertTotpManager(user)
    if (!this.isTotpEnabled(user) || !user.totpSecret) {
      throw new BadRequestException('尚未启用两步验证')
    }
    const passwordMatched = await comparePassword(dto.password, user.password)
    if (!passwordMatched) throw new BadRequestException('密码错误')
    const verified = verifyTotpCode(user.totpSecret, dto.code)
    if (!verified.valid) throw new BadRequestException('验证码错误或已失效')
    await this.userRepo.update(user.id, {
      totpSecret: null,
      totpEnabled: 0,
      totpConfirmedAt: null,
      totpLastUsedStep: null,
    })
    return { enabled: false, message: '两步验证已关闭' }
  }

  /**
   * SE-07：刷新令牌
   *
   * 校验 refresh token 的 SHA-256 哈希对应会话（存在、未撤销、未过期、用户启用且
   * auth_version 一致）后旋转 refresh token 并签发新的短效 access token。
   * 任一失败统一返回 401，不泄露具体原因；旧 refresh 因哈希已轮换而失效。
   */
  async refresh(refreshToken: string): Promise<RefreshResult> {
    if (typeof refreshToken !== 'string' || refreshToken.length < 16) {
      throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
    }
    const tokenHash = AuthService.sha256(refreshToken)
    const session = await this.sessionRepo.findOne({ where: { refreshTokenHash: tokenHash } })
    if (!session || session.revokedAt !== null) {
      throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
    }
    const now = new Date()
    const expiresMs = session.refreshExpiresAt ? new Date(session.refreshExpiresAt).getTime() : 0
    if (!expiresMs || expiresMs <= now.getTime()) {
      await this.sessionRepo.update(
        { id: session.id, revokedAt: IsNull() },
        { revokedAt: now, revokeReason: 'refresh-expired' },
      )
      this.authIdentity.invalidateSession(session.userId, session.id)
      throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
    }

    const user = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.roles', 'roles')
      .leftJoinAndSelect('roles.permissions', 'permissions')
      .where('u.id = :id', { id: session.userId })
      .getOne()
    const versionMatched =
      !!user &&
      user.status === 1 &&
      Number(user.authVersion ?? 0) === Number(session.authVersion ?? 0)
    if (!versionMatched) {
      await this.sessionRepo.update(
        { id: session.id, revokedAt: IsNull() },
        { revokedAt: now, revokeReason: 'session-invalid' },
      )
      this.authIdentity.invalidateUser(session.userId)
      throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
    }

    const { token: newRefreshToken, hash: newHash } = this.generateRefreshToken()
    const rotated = await this.sessionRepo.update(
      { id: session.id, refreshTokenHash: tokenHash, revokedAt: IsNull() },
      {
        refreshTokenHash: newHash,
        refreshExpiresAt: new Date(now.getTime() + this.resolveRefreshTtlMs()),
        lastSeenAt: now,
      },
    )
    if (!rotated.affected) {
      throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
    }

    // 权限实时解析：清除该会话身份缓存，下一次请求重新加载最新角色权限
    this.authIdentity.invalidateSession(session.userId, session.id)

    const payload: JwtPayload = {
      sub: user!.id,
      companyId: session.companyId ?? null,
      ver: Number(user!.authVersion ?? 0),
      jti: session.id,
    }
    const accessToken = await this.jwtService.signAsync(payload)
    return {
      accessToken,
      expiresIn: getJwtExpiresIn(),
      refreshToken: newRefreshToken,
      refreshExpiresIn: getJwtRefreshExpiresIn(),
    }
  }

  /**
   * 获取当前登录用户信息（含权限、菜单与可切换公司）
   */
  async profile(userId: string, companyId?: string | null): Promise<Record<string, any>> {
    const user = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.roles', 'roles')
      .leftJoinAndSelect('roles.permissions', 'permissions')
      .where('u.id = :id', { id: userId })
      .getOne()

    if (!user) {
      throw new UnauthorizedException('用户不存在或已被删除')
    }

    const companies = await this.listCompanies(userId)
    const profile = this.toProfile(user)
    return {
      ...profile,
      companyId: companyId ?? null,
      company: companies.find((c) => c.id === companyId) ?? null,
      companies,
    }
  }

  /**
   * 切换记账公司：校验权限后重新签发带新 companyId 的令牌（同会话 jti，refresh 保持有效）。
   * 采用重签令牌而非请求头传参，保证隔离边界由服务端签名保证。
   */
  async switchCompany(userId: string, companyId: string, jti?: string): Promise<AuthResult> {
    const user = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.roles', 'roles')
      .leftJoinAndSelect('roles.permissions', 'permissions')
      .where('u.id = :id', { id: userId })
      .getOne()
    if (!user) throw new UnauthorizedException('用户不存在或已被删除')

    const companies = await this.listCompanies(userId)
    if (!companies.some((c) => c.id === companyId)) {
      throw new ForbiddenException('您没有该公司的访问权限')
    }
    const company = companies.find((c) => c.id === companyId)!
    if (company.status !== 1) throw new ForbiddenException('该公司已停用，无法切换')

    if (jti) {
      await this.sessionRepo.update(
        { id: jti, userId, revokedAt: IsNull() },
        { companyId, lastSeenAt: new Date() },
      )
    }
    return this.buildResult(user, companies, companyId, jti ?? '')
  }

  /**
   * 修改本人密码（IC-07：新密码需满足密码策略；成功后撤销旧会话）
   */
  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    ip?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const ua = (userAgent ?? '').slice(0, 300) || null
    const user = await this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.password')
      .where('u.id = :id', { id: userId })
      .getOne()

    if (!user) {
      await this.writeLoginLog({
        userId,
        username: '',
        event: 'change-password-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '用户不存在',
      })
      throw new UnauthorizedException('用户不存在')
    }

    const matched = await comparePassword(dto.oldPassword, user.password)
    if (!matched) {
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'change-password-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: '原密码不正确',
      })
      throw new UnauthorizedException('原密码不正确')
    }

    const policyError = validatePasswordStrength(dto.newPassword, user.username)
    if (policyError) {
      await this.writeLoginLog({
        userId: user.id,
        username: user.username,
        event: 'change-password-failed',
        success: false,
        ip: ip ?? null,
        userAgent: ua,
        failReason: policyError,
      })
      throw new BadRequestException(policyError)
    }

    const newPasswordHash = await hashPassword(dto.newPassword)
    await this.userRepo
      .createQueryBuilder()
      .update(User)
      .set({
        password: newPasswordHash,
        authVersion: () => 'auth_version + 1',
        mustChangePassword: 0,
        failedLoginAttempts: 0,
        lockedUntil: null,
      })
      .where('id = :id', { id: user.id })
      .execute()

    // 撤销该用户全部未撤销会话（旧 access/refresh 立即失效）
    await this.sessionRepo.update(
      { userId: user.id, revokedAt: IsNull() },
      { revokedAt: new Date(), revokeReason: 'change-password' },
    )
    this.authIdentity.invalidateUser(user.id)

    await this.writeLoginLog({
      userId: user.id,
      username: user.username,
      event: 'change-password',
      success: true,
      ip: ip ?? null,
      userAgent: ua,
      failReason: null,
    })

    return { message: '密码修改成功，请重新登录' }
  }

  /** SE-02：我的登录记录（仅当前登录用户，分页） */
  async loginRecords(userId: string, query: LoginRecordsQueryDto): Promise<Record<string, any>> {
    const page = Math.max(1, Number(query.page ?? 1) || 1)
    const pageSize = Math.min(200, Math.max(1, Number(query.pageSize ?? 20) || 20))
    const where: Record<string, any> = { userId }
    if (query.event) where.event = query.event
    const [rows, total] = await this.loginLogRepo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    })
    return {
      total,
      page,
      pageSize,
      items: rows.map((row) => ({
        id: row.id,
        event: row.event,
        success: row.success,
        ip: row.ip,
        userAgent: row.userAgent,
        failReason: row.failReason,
        createdAt: row.createdAt,
      })),
    }
  }

  // ==================== 私有方法 ====================

  private async buildResult(
    user: User,
    companies: Record<string, any>[],
    companyId: string | null,
    sessionId: string,
    refreshToken?: string,
  ): Promise<AuthResult> {
    const payload: JwtPayload = {
      sub: user.id,
      companyId: companyId ?? null,
      ver: Number(user.authVersion ?? 0),
      jti: sessionId,
    }

    const accessToken = await this.jwtService.signAsync(payload)
    const mustChangePassword = Number(user.mustChangePassword ?? 0) === 1

    return {
      accessToken,
      expiresIn: getJwtExpiresIn(),
      ...(refreshToken ? { refreshToken, refreshExpiresIn: getJwtRefreshExpiresIn() } : {}),
      user: this.toProfile(user),
      company: companies.find((c) => c.id === companyId) ?? null,
      companies,
      mustChangePassword,
    }
  }

  /** 用户可访问的公司列表 */
  private async listCompanies(userId: string): Promise<Record<string, any>[]> {
    const links = await this.linkRepo.find({
      where: { userId, status: 1 },
      order: { createdAt: 'ASC' },
    })
    if (!links.length) return []
    const companies = await this.companyRepo.find({
      where: { id: In(links.map((l) => l.companyId)) },
      order: { createdAt: 'ASC' },
    })
    const byId = new Map(companies.map((c) => [c.id, c]))
    return links
      .map((l) => {
        const c = byId.get(l.companyId)
        if (!c) return null
        return {
          id: c.id,
          code: c.code,
          name: c.name,
          taxNo: c.taxNo,
          status: c.status,
          isOwner: l.isOwner,
          createdAt: c.createdAt,
        }
      })
      .filter(Boolean) as Record<string, any>[]
  }

  /**
   * 组装返回给前端的用户档案（不含密码）
   */
  private toProfile(user: User): Record<string, any> {
    return {
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      email: user.email,
      phone: user.phone,
      status: user.status,
      lastLoginAt: user.lastLoginAt,
      mustChangePassword: Number(user.mustChangePassword ?? 0) === 1,
      totpEnabled: this.isTotpEnabled(user),
      roles: (user.roles ?? []).map((r) => r.code),
      permissions: Array.from(
        new Set((user.roles ?? []).flatMap((r) => (r.permissions ?? []).map((p) => p.code))),
      ),
      roleNames: (user.roles ?? []).map((r) => r.name),
    }
  }
}
