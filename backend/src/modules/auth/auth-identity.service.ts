import { Injectable, UnauthorizedException } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'
import { User } from '../../entities/user.entity'
import { SysAuthSession } from '../../entities/sys-auth-session.entity'
import type { CurrentUser, JwtPayload } from '../../common/interfaces/jwt-payload.interface'

/**
 * 认证身份解析服务。
 *
 * JWT 签名校验通过后，每次请求按 sub + ver + jti 确认：
 * - sys_auth_session 中的会话存在且未被撤销（登出/强制下线/改密等）；
 * - 会话的 auth_version 与账号当前 auth_version 一致；
 * - 账号存在且处于启用状态。
 * 使用 30 秒短 TTL 内存缓存；会话撤销/账号安全变更写入口主动失效缓存。
 */

interface CachedIdentity {
  expiresAt: number
  username: string
  nickname: string
  roles: string[]
  permissions: string[]
  mustChangePassword: boolean
}

const CACHE_TTL_MS = 30_000
export const INVALID_SESSION_MESSAGE = '登录状态已失效，请重新登录'

@Injectable()
export class AuthIdentityService {
  private readonly cache = new Map<string, CachedIdentity>()

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(SysAuthSession) private readonly sessionRepo: Repository<SysAuthSession>,
  ) {}

  private cacheKey(userId: string, version: number, jti: string): string {
    return `${userId}:${version}:${jti}`
  }

  async resolve(payload: JwtPayload): Promise<CurrentUser> {
    if (
      !payload?.sub ||
      typeof payload.ver !== 'number' ||
      !Number.isFinite(payload.ver) ||
      typeof payload.jti !== 'string' ||
      payload.jti.length === 0
    ) {
      throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
    }

    const key = this.cacheKey(payload.sub, payload.ver, payload.jti)
    const now = Date.now()
    let identity = this.cache.get(key)
    if (!identity || identity.expiresAt <= now) {
      if (identity) this.cache.delete(key)

      const session = await this.sessionRepo.findOne({ where: { id: payload.jti } })
      if (
        !session ||
        session.userId !== payload.sub ||
        session.revokedAt !== null ||
        Number(session.authVersion ?? 0) !== payload.ver
      ) {
        this.cache.delete(key)
        throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
      }

      const user = await this.userRepo
        .createQueryBuilder('u')
        .leftJoinAndSelect('u.roles', 'roles')
        .leftJoinAndSelect('roles.permissions', 'permissions')
        .where('u.id = :id', { id: payload.sub })
        .getOne()

      if (!user || user.status !== 1 || Number(user.authVersion ?? 0) !== payload.ver) {
        this.cache.delete(key)
        throw new UnauthorizedException(INVALID_SESSION_MESSAGE)
      }

      const roles = (user.roles ?? []).map((role) => role.code)
      const permissions = Array.from(
        new Set(
          (user.roles ?? []).flatMap((role) =>
            (role.permissions ?? []).map((permission) => permission.code),
          ),
        ),
      )
      identity = {
        expiresAt: now + CACHE_TTL_MS,
        username: user.username,
        nickname: user.nickname,
        roles,
        permissions,
        mustChangePassword: Number(user.mustChangePassword ?? 0) === 1,
      }
      this.cache.set(key, identity)
    }

    return {
      id: payload.sub,
      sub: payload.sub,
      username: identity.username,
      nickname: identity.nickname,
      companyId: payload.companyId ?? null,
      roles: [...identity.roles],
      permissions: [...identity.permissions],
      ver: payload.ver,
      jti: payload.jti,
      iat: payload.iat,
      exp: payload.exp,
      mustChangePassword: identity.mustChangePassword,
    }
  }

  /** 清除某个用户的全部身份缓存（账号安全状态变更后立即调用） */
  invalidateUser(userId: string): void {
    const prefix = `${userId}:`
    for (const key of Array.from(this.cache.keys())) {
      if (key.startsWith(prefix)) this.cache.delete(key)
    }
  }

  /** 清除指定会话的身份缓存（登出/强制下线后立即调用） */
  invalidateSession(userId: string, jti: string): void {
    const suffix = `:${jti}`
    const prefix = `${userId}:`
    for (const key of Array.from(this.cache.keys())) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) this.cache.delete(key)
    }
  }

  /** 清空全部身份缓存（角色/权限定义变化后立即调用） */
  clearAll(): void {
    this.cache.clear()
  }
}
