import type { MigrationScript } from './types'

/**
 * P3 第五批-1（IC-08）：sys_role 增加 permission_customized 标记。
 * 系统角色权限被管理员手工调整后置 1，种子同步只补新增权限码、不再补回被撤销的权限。
 */
export const migration20261218P3RolePermissionCustomized: MigrationScript = {
  version: '20261218-03-p3-role-permission-customized',
  description: 'P3 第五批-1：sys_role 增加 permission_customized 自定义权限标记',
  async up(ctx) {
    if (!(await ctx.hasTable('sys_role'))) return
    await ctx.addColumn('sys_role', 'permission_customized', 'boolean NOT NULL DEFAULT 0')
  },
}
