import { HttpException, Injectable, Logger } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'
import { SysLoginIpGuard } from '../../entities/sys-login-ip-guard.entity'

export const IP_GUARD_MAX_FAILURES = 20
export const IP_GUARD_LOCK_MS = 60 * 60 * 1000
export const IP_LOCKED_CODE = 'IP_LOCKED'

export interface IpFailureResult {
  locked: boolean
  minutes: number
}

/**
 * 登录 IP 防爆破（SE-03）
 * 同一 IP 第 20 次认证失败锁定 1 小时；锁定期内不累加；过期后重新计数；成功清零。
 */
@Injectable()
export class LoginIpGuardService {
  private readonly logger = new Logger(LoginIpGuardService.name)

  constructor(@InjectRepository(SysLoginIpGuard) private readonly repo: Repository<SysLoginIpGuard>) {}

  ipLockedException(minutes: number): HttpException {
    return new HttpException(
      {
        code: IP_LOCKED_CODE,
        reasonCode: IP_LOCKED_CODE,
        message: `该 IP 登录失败次数过多，请 ${Math.max(1, Math.ceil(minutes))} 分钟后再试`,
      },
      429,
    )
  }

  /** 登录入口检查：锁定期内直接 429 IP_LOCKED（即使密码正确） */
  async assertNotLocked(ip?: string | null): Promise<void> {
    if (!ip) return
    const row = await this.repo.findOne({ where: { ip } })
    if (!row?.lockedUntil) return
    const now = Date.now()
    const until = new Date(row.lockedUntil).getTime()
    if (until > now) {
      throw this.ipLockedException(Math.ceil((until - now) / 60000))
    }
    // 锁定已过期：清零计数，允许恢复登录
    await this.repo.update({ ip }, { failedAttempts: 0, lockedUntil: null })
  }

  /**
   * 记录一次认证失败（用户不存在/密码错误/账号锁定/禁用/TOTP 错误等）。
   * 已在锁定期内不累加；第 20 次失败设置 1 小时锁定并返回 locked=true。
   */
  async recordFailure(ip?: string | null): Promise<IpFailureResult> {
    if (!ip) return { locked: false, minutes: 0 }
    try {
      return await this.repo.manager.transaction(async (manager) => {
        const repo = manager.getRepository(SysLoginIpGuard)
        const row = await repo.findOne({ where: { ip } })
        const now = Date.now()
        if (row?.lockedUntil) {
          const until = new Date(row.lockedUntil).getTime()
          if (until > now) {
            return { locked: true, minutes: Math.ceil((until - now) / 60000) }
          }
        }
        const previous = row?.lockedUntil ? 0 : Number(row?.failedAttempts ?? 0)
        const attempts = previous + 1
        if (attempts >= IP_GUARD_MAX_FAILURES) {
          const lockUntil = new Date(now + IP_GUARD_LOCK_MS)
          await repo.save(repo.create({ ip, failedAttempts: attempts, lockedUntil: lockUntil }))
          return { locked: true, minutes: IP_GUARD_LOCK_MS / 60000 }
        }
        await repo.save(repo.create({ ip, failedAttempts: attempts, lockedUntil: null }))
        return { locked: false, minutes: 0 }
      })
    } catch (err) {
      this.logger.warn(`记录登录 IP 失败次数异常: ${(err as Error).message}`)
      return { locked: false, minutes: 0 }
    }
  }

  /** 登录成功后清零该 IP 失败记录 */
  async clearFailures(ip?: string | null): Promise<void> {
    if (!ip) return
    try {
      await this.repo.update({ ip }, { failedAttempts: 0, lockedUntil: null })
    } catch (err) {
      this.logger.warn(`清零登录 IP 失败次数异常: ${(err as Error).message}`)
    }
  }
}
