import { SetMetadata } from '@nestjs/common'

export const AUTHENTICATED_KEY = 'authenticated'

/**
 * 标记接口「登录即可访问」（不要求特定权限/角色，但不允许匿名）。
 *
 * 用于登录后自助接口（auth profile/companies/switch-company/logout/change-password）、
 * 下拉选项、插件清单/运行状态等：fail-closed 守卫下必须显式声明访问策略。
 */
export const Authenticated = () => SetMetadata(AUTHENTICATED_KEY, true)
