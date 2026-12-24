import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { PERMISSIONS_KEY, PERMISSIONS_MODE_KEY, PermissionsMode } from '../decorators/permissions.decorator'
import { IS_PUBLIC_KEY } from '../decorators/public.decorator'
import { ROLES_KEY } from '../decorators/roles.decorator'
import { AUTHENTICATED_KEY } from '../decorators/authenticated.decorator'

/**
 * 权限守卫：校验当前用户是否拥有接口声明的权限标识。
 *
 * IC-05 fail-closed：接口必须显式声明访问策略（以下之一），否则默认拒绝：
 * - @Public()            匿名放行（GlobalAuthGuard 同样跳过）
 * - @Authenticated()     登录即可，不要求权限/角色
 * - @RequireRoles(...)   交给 RolesGuard 校验角色（若同时声明权限也会校验）
 * - @RequirePermissions  满足任一权限即可（「或」语义）
 * - @RequireAllPermissions 必须同时具备全部权限（「且」语义，IC-06）
 *
 * IC-04：不再对 admin 角色做硬编码绕过。admin 与其他角色一样，
 * 必须在其权限集合（来自 sys_role_permission，由种子全量同步）中具备
 * 接口声明的权限码才能通过校验。
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsGuard.name)

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()]

    // 1) @Public：任何人不要求登录
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)
    if (isPublic) return true

    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, targets)
    const mode = this.reflector.getAllAndOverride<PermissionsMode>(PERMISSIONS_MODE_KEY, targets)
    const roles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, targets)
    const authenticated = this.reflector.getAllAndOverride<boolean>(AUTHENTICATED_KEY, targets)

    const hasPermissionRule = Boolean(required && required.length > 0)
    const hasRoleRule = Boolean(roles && roles.length > 0)

    // 2) fail-closed：未声明任何访问策略的裸路由一律拒绝
    if (!hasPermissionRule && !hasRoleRule && !authenticated) {
      const handler = context.getHandler()
      const className = context.getClass()?.name ?? 'Unknown'
      const methodName = handler?.name ?? 'unknown'
      this.logger.error(
        `拦截未声明访问策略的接口：${className}.${methodName}（请补 @Public/@Authenticated/@RequireRoles/@RequirePermissions）`,
      )
      throw new ForbiddenException('接口未声明访问策略')
    }

    const request = context.switchToHttp().getRequest()
    const user = request.user
    // 除 @Public 外都要求已登录（@Authenticated 亦不允许匿名）
    if (!user) throw new ForbiddenException('未登录或登录已过期')

    // 3) 权限校验（some = 或 / all = 且）
    if (hasPermissionRule) {
      const owned: string[] = user.permissions ?? []
      const ok =
        mode === 'all'
          ? required!.every((p) => owned.includes(p))
          : required!.some((p) => owned.includes(p))
      if (!ok) {
        throw new ForbiddenException(
          mode === 'all'
            ? `无权限执行此操作，需要同时具备权限：${required!.join(' 且 ')}`
            : `无权限执行此操作，需要权限：${required!.join(' 或 ')}`,
        )
      }
    }

    // @RequireRoles 由 RolesGuard 负责；@Authenticated 到这里即通过
    return true
  }
}
