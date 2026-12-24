/**
 * 互斥角色定义（IC-11）。
 *
 * 会计内控「钱账分离」：出纳（cashier）负责资金收付，会计/审核岗负责记账与审核，
 * 同一用户同时持有两边角色会破坏不相容职务分离。角色 code 恒定，供内核种子提示
 * 与 IAM 插件（分配校验、冲突标记、审计）共用。
 */
export const MUTUALLY_EXCLUSIVE_ROLES: ReadonlyArray<readonly [string, string]> = [
  ['cashier', 'accountant'],
  ['cashier', 'reviewer'],
]

export interface RoleConflict {
  roleA: string
  roleB: string
}

/**
 * 从角色 code 列表中检出所有互斥组合。
 *
 * @param roleCodes 当前用户/待分配的角色 code 列表
 * @returns 命中的互斥对（按 MUTUALLY_EXCLUSIVE_ROLES 顺序去重）
 */
export function findRoleConflicts(roleCodes: string[]): RoleConflict[] {
  const owned = new Set(roleCodes ?? [])
  const conflicts: RoleConflict[] = []
  for (const [a, b] of MUTUALLY_EXCLUSIVE_ROLES) {
    if (owned.has(a) && owned.has(b)) conflicts.push({ roleA: a, roleB: b })
  }
  return conflicts
}
