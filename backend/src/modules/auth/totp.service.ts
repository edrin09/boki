import { Injectable, UnauthorizedException } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { randomUUID } from 'crypto'
import { getTotpChallengeExpiresIn } from '../../config/jwt.config'

export interface TotpChallengePayload {
  sub: string
  purpose: 'totp-login'
  jti: string
  ver: number
  exp: number
}

/**
 * SE-04：两步验证登录 challenge 的签发、校验与一次性使用登记。
 * challenge 是与 access token 同密钥签名的短效 JWT（默认 5m，可用 TOTP_CHALLENGE_EXPIRES_IN 覆盖），
 * 仅包含 purpose='totp-login'，不能作为业务 access token 使用。
 */
@Injectable()
export class TotpService {
  private readonly usedChallenges = new Map<string, number>()

  constructor(private readonly jwtService: JwtService) {}

  /** 统一 401 TOTP_INVALID 异常 */
  invalidException(message = '验证码错误或已失效，请重新验证'): UnauthorizedException {
    return new UnauthorizedException({ code: 'TOTP_INVALID', reasonCode: 'TOTP_INVALID', message })
  }

  /** 签发登录 challenge（不创建会话、不更新 lastLogin） */
  async issueChallenge(userId: string, authVersion: number): Promise<{ totpToken: string; expiresIn: string }> {
    this.cleanup()
    const expiresIn = getTotpChallengeExpiresIn()
    const payload = {
      sub: userId,
      purpose: 'totp-login',
      jti: randomUUID(),
      ver: Number(authVersion ?? 0),
    }
    const totpToken = await this.jwtService.signAsync(payload, { expiresIn: expiresIn as any })
    return { totpToken, expiresIn }
  }

  /** 校验 challenge 签名、有效期与载荷结构；失败统一 401 TOTP_INVALID */
  async verifyChallenge(token: string): Promise<TotpChallengePayload> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) {
      throw this.invalidException('两步验证凭证无效或已过期，请重新登录')
    }
    try {
      const payload = (await this.jwtService.verifyAsync(token)) as any
      if (
        !payload ||
        payload.purpose !== 'totp-login' ||
        typeof payload.sub !== 'string' ||
        !payload.sub ||
        typeof payload.jti !== 'string' ||
        !payload.jti ||
        typeof payload.ver !== 'number' ||
        typeof payload.exp !== 'number'
      ) {
        throw this.invalidException('两步验证凭证无效或已过期，请重新登录')
      }
      if (Number(payload.exp) * 1000 <= Date.now()) {
        throw this.invalidException('两步验证凭证无效或已过期，请重新登录')
      }
      return {
        sub: payload.sub,
        purpose: 'totp-login',
        jti: payload.jti,
        ver: payload.ver,
        exp: payload.exp,
      }
    } catch {
      throw this.invalidException('两步验证凭证无效或已过期，请重新登录')
    }
  }

  /** 该 challenge jti 是否已被成功使用 */
  isChallengeUsed(jti: string): boolean {
    this.cleanup()
    return this.usedChallenges.has(jti)
  }

  /** 标记 challenge 已使用（保留至其过期时间） */
  markChallengeUsed(jti: string, expiresAtMs: number): void {
    this.cleanup()
    this.usedChallenges.set(jti, expiresAtMs)
  }

  private cleanup(): void {
    const now = Date.now()
    for (const [jti, expiresAt] of this.usedChallenges) {
      if (expiresAt <= now) this.usedChallenges.delete(jti)
    }
  }
}
