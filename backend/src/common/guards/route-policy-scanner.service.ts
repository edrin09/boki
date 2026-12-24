import { Injectable, Logger, OnApplicationBootstrap, RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core'
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator'
import { IS_PUBLIC_KEY } from '../decorators/public.decorator'
import { ROLES_KEY } from '../decorators/roles.decorator'
import { AUTHENTICATED_KEY } from '../decorators/authenticated.decorator'

/**
 * 启动期路由访问策略扫描（IC-05）。
 *
 * 遍历当前已加载的全部 controller（内核 + 已启用插件），找出既没有
 * @Public / @Authenticated / @RequireRoles / @RequirePermissions 的「裸路由」，
 * 以 warn 输出 METHOD path 清单。fail-closed 守卫会拒绝这些路由，启动日志用于
 * 发现遗漏的装饰器，避免运行时才发现 403。
 *
 * 说明：基于 Nest 元数据反射，不做源码文本正则，避免把
 * @UseInterceptors(FileInterceptor) 等误判为路由。
 */
@Injectable()
export class RoutePolicyScannerService implements OnApplicationBootstrap {
  private readonly logger = new Logger('RoutePolicyScanner')

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly metadataScanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onApplicationBootstrap(): void {
    const bare: string[] = []
    let total = 0

    try {
      for (const wrapper of this.discovery.getControllers()) {
        const metatype = wrapper.metatype
        const instance = wrapper.instance
        if (!metatype || !instance) continue

        const prototype = Object.getPrototypeOf(instance)
        const controllerPaths = this.toPaths(Reflect.getMetadata(PATH_METADATA, metatype))
        let methodNames: string[] = []
        try {
          methodNames = this.metadataScanner.getAllMethodNames(prototype)
        } catch {
          continue
        }

        for (const name of methodNames) {
          const handler = prototype[name]
          if (typeof handler !== 'function') continue

          const methodPath = Reflect.getMetadata(PATH_METADATA, handler)
          if (methodPath === undefined) continue // 非路由方法

          const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined
          if (requestMethod === undefined) continue

          total += 1
          if (this.hasPolicy(handler, metatype)) continue

          const verb = RequestMethod[requestMethod] ?? 'ALL'
          for (const ctrlPath of controllerPaths) {
            bare.push(`${verb} ${this.joinPath(ctrlPath, methodPath)}`)
          }
        }
      }
    } catch (err) {
      this.logger.error(`路由访问策略扫描异常（不影响启动）：${(err as Error).message}`)
      return
    }

    if (bare.length) {
      this.logger.warn(
        `发现 ${bare.length} 条未声明访问策略的裸路由（fail-closed 将返回 403）：\n${bare.join('\n')}`,
      )
    } else {
      this.logger.log(`路由访问策略扫描完成：共 ${total} 条路由，无裸路由`)
    }
  }

  /** 是否声明了任意一种访问策略（方法级优先，其次类级） */
  private hasPolicy(handler: Function, metatype: any): boolean {
    const targets = [handler, metatype]
    const checks = [IS_PUBLIC_KEY, AUTHENTICATED_KEY, ROLES_KEY, PERMISSIONS_KEY]
    return checks.some((key) => {
      const value = this.reflector.getAllAndOverride<any>(key, targets)
      if (Array.isArray(value)) return value.length > 0
      return Boolean(value)
    })
  }

  private toPaths(path: string | string[] | undefined): string[] {
    if (Array.isArray(path)) return path
    return [path ?? '']
  }

  private joinPath(controllerPath: string, methodPath: string | string[]): string {
    const methodPaths = this.toPaths(methodPath)
    const base = String(controllerPath ?? '').replace(/^\/+|\/+$/g, '')
    const parts = methodPaths.map((mp) => {
      const tail = String(mp ?? '').replace(/^\/+|\/+$/g, '')
      return '/' + [base, tail].filter(Boolean).join('/')
    })
    return parts[0] ?? '/'
  }
}
