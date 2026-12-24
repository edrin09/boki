import { ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { AuthGuard } from '@nestjs/passport'
import { IS_PUBLIC_KEY } from '../decorators/public.decorator'
import type { CurrentUser } from '../interfaces/jwt-payload.interface'

/**
 * 全局认证守卫：默认所有接口需登录，`@Public()` 可跳过。
 *
 * IC-07：must_change_password=1 时仅放行
 *   GET  /auth/profile、POST /auth/change-password、POST /auth/logout、GET /auth/companies，
 * 其余业务接口返回 403 MUST_CHANGE_PASSWORD（中文提示）。
 */
const MUST_CHANGE_PASSWORD_MESSAGE = '首次登录或密码已过期，请先修改密码'

function normalizePath(path: string): string {
  const trimmed = (path || '').replace(/\/+$/, '')
  return trimmed || '/'
}

function isAllowedDuringMustChange(method: string, path: string): boolean {
  const m = (method || '').toUpperCase()
  const p = normalizePath(path)
  const matches = (suffix: string) => p === suffix || p.endsWith(`/api${suffix}`) || p.endsWith(suffix)
  if (m === 'GET' && matches('/auth/profile')) return true
  if (m === 'GET' && matches('/auth/companies')) return true
  if (m === 'POST' && matches('/auth/change-password')) return true
  if (m === 'POST' && matches('/auth/logout')) return true
  return false
}

@Injectable()
export class GlobalAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super()
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ])
    if (isPublic) return true
    const passed = await super.canActivate(context)
    if (!passed) return false
    const request = context.switchToHttp().getRequest()
    const user = request.user as CurrentUser | undefined
    if (user?.mustChangePassword && !isAllowedDuringMustChange(request.method, request.path)) {
      throw new ForbiddenException({
        code: 'MUST_CHANGE_PASSWORD',
        reasonCode: 'MUST_CHANGE_PASSWORD',
        message: MUST_CHANGE_PASSWORD_MESSAGE,
      })
    }
    return true
  }
}
