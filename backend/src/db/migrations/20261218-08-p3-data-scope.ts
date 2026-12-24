import type { MigrationScript } from './types'

/**
 * P3 第五批-3B（IC-10）：部门维度数据范围。
 * sys_role.data_scope 保存角色数据范围（数据库保留 all/department/project/self，本批仅开放 all/department）；
 * sys_user_company.department_id 保存用户在对应账套内绑定的部门。
 * 旧库以 ADD COLUMN 幂等加列并回填 all，保证 DB_SYNCHRONIZE=false 可升级。
 */
export const migration20261218P3DataScope: MigrationScript = {
  version: '20261218-08-p3-data-scope',
  description: 'P3 第五批-3B（IC-10）：sys_role 增加 data_scope、sys_user_company 增加 department_id',
  async up(ctx) {
    if (await ctx.hasTable('sys_role')) {
      await ctx.addColumn('sys_role', 'data_scope', "varchar(20) NOT NULL DEFAULT 'all'")
      await ctx.execute(
        "UPDATE sys_role SET data_scope = 'all' WHERE data_scope IS NULL OR TRIM(data_scope) = ''",
      )
    }
    if (await ctx.hasTable('sys_user_company')) {
      await ctx.addColumn('sys_user_company', 'department_id', 'varchar(36) NULL')
    }
  },
}
