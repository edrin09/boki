import { ExecutionContext, HttpException, Inject, Injectable } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import {
  ThrottlerGuard,
  getOptionsToken,
  getStorageToken,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler'
import { getClientIp } from '../utils/client-ip.util'

/**
 * 全局限流守卫（SE-03）：统一按客户端 IP 限流，超限返回 429 { code:'RATE_LIMITED' }。
 * 默认每 IP 60 秒 300 次；登录与 TOTP 校验路由用 @Throttle 覆盖为 30 次/分钟。
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  constructor(
    @Inject(getOptionsToken()) options: ThrottlerModuleOptions,
    @Inject(getStorageToken()) storageService: ThrottlerStorage,
    reflector: Reflector,
  ) {
    super(options, storageService, reflector)
  }

  protected async getTracker(req: Record<string, any>): Promise<string> {
    return getClientIp(req as any) || 'unknown'
  }

  protected async throwThrottlingException(_context: ExecutionContext): Promise<void> {
    throw new HttpException(
      { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' },
      429,
    )
  }
}
