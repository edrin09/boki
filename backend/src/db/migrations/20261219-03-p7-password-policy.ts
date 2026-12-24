import type { MigrationScript } from './types'

/** P7 IC-07：sys_user 增加首登强制改密与失败锁定字段（ALTER TABLE ADD COLUMN 幂等追加） */
export const migration20261219P7PasswordPolicy: MigrationScript = {
  version: '20261219-03-p7-password-policy',
  description: 'P7 IC-07：sys_user 增加 must_change_password / failed_login_attempts / locked_until 并补表索引',
  async up(ctx) {
    if (await ctx.hasTable('sys_user')) {
      await ctx.addColumn('sys_user', 'must_change_password', 'int NOT NULL DEFAULT 0')
      await ctx.addColumn('sys_user', 'failed_login_attempts', 'int NOT NULL DEFAULT 0')
      await ctx.addColumn('sys_user', 'locked_until', 'datetime')
    }
    await ctx.reconcileEntitySchema()
  },
}
