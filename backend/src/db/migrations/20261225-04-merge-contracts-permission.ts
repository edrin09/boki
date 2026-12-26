import type { MigrationScript } from './types'

/** 合同管理并入项目管理：仅更名并改菜单路径，权限码/父子关系/角色授权保持不变（幂等 UPDATE） */
export const migration20261225MergeContractsPermission: MigrationScript = {
  version: '20261225-04-merge-contracts-permission',
  description: '合同管理权限节点更名为「合同明细」，路径指向合并后的项目管理页（权限码与角色授权不变）',
  async up(ctx) {
    if (!(await ctx.hasTable('sys_permission'))) return
    await ctx.execute("UPDATE sys_permission SET name = '合同明细', path = '/settings/projects' WHERE code = 'contracts'")
  },
}
