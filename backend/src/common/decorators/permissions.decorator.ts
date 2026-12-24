import { applyDecorators, SetMetadata } from '@nestjs/common'

export const PERMISSIONS_KEY = 'permissions'
/** 权限判定模式：未声明/some = 满足任一即可；all = 必须全部具备（IC-06） */
export const PERMISSIONS_MODE_KEY = 'permissions_mode'

export type PermissionsMode = 'some' | 'all'

/**
 * 声明访问该接口所需的权限标识（可多个，满足其一即可）
 * 例：@RequirePermissions('voucher:create')
 */
export const RequirePermissions = (...permissions: string[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions)

/**
 * 声明访问该接口必须同时具备全部权限（「且」语义，IC-06）。
 * 例：@RequireAllPermissions('system:backup:restore', 'system:backup')
 */
export const RequireAllPermissions = (...permissions: string[]) =>
  applyDecorators(
    SetMetadata(PERMISSIONS_KEY, permissions),
    SetMetadata(PERMISSIONS_MODE_KEY, 'all' as PermissionsMode),
  )
