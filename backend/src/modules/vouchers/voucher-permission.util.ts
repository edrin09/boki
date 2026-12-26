import { ForbiddenException } from '@nestjs/common'
import type { DataSource } from 'typeorm'

/** 凭证写操作的操作人上下文：附带当前请求的权限集合（用于 service 层二次权限校验） */
export interface VoucherOperator {
  id: string
  nickname: string
  permissions?: string[]
}

/**
 * 校验真实登录操作人是否具备指定权限。
 *
 * - operator.permissions 存在（controller 已从登录身份解析注入）时直接按集合判断；
 * - 插件后台任务等只传 { id, nickname } 时回查数据库用户角色权限（禁用的用户视为无权限）；
 * - 系统内部操作人（system / 空 id）直接拒绝——涉及人工审核/反审核的动作必须落到真实有权限的用户。
 */
export async function assertOperatorPermission(
  dataSource: DataSource,
  operator: VoucherOperator | undefined | null,
  permission: string,
  actionLabel: string,
): Promise<void> {
  const id = operator?.id
  if (!id || id === 'system') {
    throw new ForbiddenException(`无权${actionLabel}：请由具备对应权限的登录用户操作`)
  }
  let granted = false
  if (Array.isArray(operator.permissions)) {
    granted = operator.permissions.includes(permission)
  } else {
    const rows = await dataSource.query(
      `SELECT p.code AS code
       FROM sys_user u
       INNER JOIN sys_user_role ur ON ur.user_id = u.id
       INNER JOIN sys_role_permission rp ON rp.role_id = ur.role_id
       INNER JOIN sys_permission p ON p.id = rp.permission_id
       WHERE u.id = ? AND u.status = 1 AND p.code = ?
       LIMIT 1`,
      [id, permission],
    )
    granted = Array.isArray(rows) && rows.length > 0
  }
  if (!granted) {
    throw new ForbiddenException(`无权限${actionLabel}（需要权限：${permission}）`)
  }
}
