import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import { constantRoutes, businessRoutes } from './routes'
import { getToken } from '@/api'
import { useUserStore } from '@/stores/user'
import {
  ensurePluginsLoaded,
  getPluginRoutes,
  resetPluginRuntime,
} from '@/plugins/runtime'

declare module 'vue-router' {
  interface RouteMeta {
    /** 访问所需权限码；数组表示满足任一即可（OR） */
    permission?: string | string[]
  }
}

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [...constantRoutes] as RouteRecordRaw[],
  scrollBehavior: () => ({ top: 0 }),
})

/** 业务路由是否已挂载 */
let businessMounted = false

/** 动态挂载的路由卸载函数 */
let removeRouteFns: Array<() => void> = []

/** 权限匹配：未设置或空数组放行；数组按 OR（满足任一即可）匹配 */
function hasAnyPermission(permissions: string[], required?: string | string[] | null): boolean {
  if (required == null || (Array.isArray(required) && required.length === 0)) return true
  const list = Array.isArray(required) ? required : [required]
  return list.some((p) => permissions.includes(p))
}

/** 按当前用户权限过滤业务路由 */
function filterRoutes(routes: RouteRecordRaw[], permissions: string[]): RouteRecordRaw[] {
  const result: RouteRecordRaw[] = []
  for (const route of routes) {
    const meta = route.meta as { permission?: string | string[]; title?: string } | undefined
    const required = meta?.permission

    const cloned: RouteRecordRaw = { ...route }
    if (route.children?.length) {
      // 先过滤子路由：只要还有可见子项就保留父级分组，
      // 父级 permission 只作为无子项（叶子）路由的门槛，不再整组丢弃；
      // 仅 redirect 的空路径子项不算可见子页，避免无任何页面权限时残留空分组
      const children = filterRoutes(route.children, permissions)
      const hasVisibleChild = children.some(
        (child) => child.path !== '' || child.component || child.components || child.name,
      )
      if (!hasVisibleChild) continue
      cloned.children = children
      result.push(cloned)
      continue
    }

    if (!hasAnyPermission(permissions, required)) continue
    result.push(cloned)
  }
  return result
}

/** 内核 + 插件路由：/reports 顶层合并，插件同名子路由优先（响应式页面），内核补充归档/月结检查等入口 */
function allBusinessRoutes(): RouteRecordRaw[] {
  const pluginRoutes = getPluginRoutes()
  const pluginReports = pluginRoutes.find((r) => r.path === '/reports')
  if (!pluginReports) return [...businessRoutes, ...pluginRoutes]
  const merged = businessRoutes.map((route) => {
    if (route.path !== '/reports') return route
    const kernelChildren = (route.children ?? []).filter((c) => c.path && c.path !== '')
    const pluginChildren = pluginReports.children ?? []
    const pluginPaths = new Set(pluginChildren.map((c) => c.path))
    return {
      ...route,
      redirect: pluginReports.redirect ?? route.redirect,
      children: [...(route.children ?? []).filter((c) => c.path === ''), ...pluginChildren, ...kernelChildren.filter((c) => !pluginPaths.has(c.path))],
    }
  })
  return [...merged, ...pluginRoutes.filter((r) => r.path !== '/reports')]
}

/** 挂载业务路由（登录后调用一次） */
export function mountBusinessRoutes(): void {
  if (businessMounted) return
  const userStore = useUserStore()
  const permissions = userStore.profile?.permissions ?? []
  const routes = filterRoutes(allBusinessRoutes(), permissions)
  routes.forEach((route) => removeRouteFns.push(router.addRoute(route)))
  businessMounted = true
}

export function resetBusinessRoutes(): void {
  removeRouteFns.forEach((fn) => fn())
  removeRouteFns = []
  businessMounted = false
  resetPluginRuntime()
}

/** 首个可访问的路径 */
export function firstAccessiblePath(permissions: string[]): string {
  const routes = filterRoutes(allBusinessRoutes(), permissions)
  // 工作台由插件贡献，登录后优先回到工作台（插件未安装时自然跳过）
  if (routes.some((route) => route.path === '/dashboard')) return '/dashboard'
  for (const route of routes) {
    // 跳过空路径子项（redirect 兜底），取第一个真实可访问子页
    const child = route.children?.find((c) => c.path && !c.path.startsWith('/'))
    if (child?.path) return `${route.path}/${child.path}`.replace(/\/+/g, '/')
    if (route.path.startsWith('/')) return route.path
  }
  return '/403'
}

router.beforeEach(async (to, _from, next) => {
  const title = (to.meta?.title as string) || ''
  document.title = title ? `${title} - BOKI开放式AI财务软件` : 'BOKI开放式AI财务软件'

  const token = getToken()

  if (to.meta?.public) {
    if (to.path === '/login' && token) {
      const userStore = useUserStore()
      if (!userStore.profile) {
        try {
          await userStore.fetchProfile()
        } catch {
          userStore.reset()
        }
      }
      if (userStore.isLoggedIn) {
        // IC-07：必须改密的账号不可进入业务页面
        if (userStore.profile?.mustChangePassword) {
          return next('/change-password')
        }
        await ensurePluginsLoaded()
        mountBusinessRoutes()
        return next(userStore.profile?.permissions ? firstAccessiblePath(userStore.profile.permissions) : '/403')
      }
    }
    return next()
  }

  if (!token) {
    return next({ path: '/login', query: to.fullPath !== '/' ? { redirect: to.fullPath } : undefined })
  }

  const userStore = useUserStore()

  if (!userStore.profile) {
    try {
      await userStore.fetchProfile()
    } catch {
      userStore.reset()
      return next({ path: '/login' })
    }
  }

  // IC-07：强制改密拦截（改密页独立于业务路由，不加载插件）
  if (to.path === '/change-password') {
    if (!userStore.profile?.mustChangePassword) {
      return next({ path: '/' })
    }
    return next()
  }
  if (userStore.profile?.mustChangePassword) {
    return next('/change-password')
  }

  if (!businessMounted) {
    await ensurePluginsLoaded()
    mountBusinessRoutes()
    // 必须按 path 重新解析：此时 to 可能仍指向 404 兜底路由（name=NotFound），
    // 若沿用 to.name 会再次命中 NotFound 而无法进入真实页面。
    return next({ path: to.path, query: to.query, hash: to.hash, replace: true })
  }

  // 未持有任何记账公司（如 cleanup 删库后首次使用）：强制先进入创建公司流程
  const profile = userStore.profile
  const hasCompany = !!profile?.companyId || (profile?.companies?.length ?? 0) > 0
  if (!hasCompany && to.path !== '/setup-company') {
    return next('/setup-company')
  }
  if (hasCompany && to.path === '/setup-company') {
    return next(firstAccessiblePath(profile?.permissions ?? []))
  }

  // 权限校验（支持数组 OR 语义，与菜单/路由过滤保持一致）
  const required = to.meta?.permission
  if (!hasAnyPermission(userStore.profile?.permissions ?? [], required)) {
    return next('/403')
  }

  return next()
})

export default router
