import type { MigrationScript } from './types'

/** P7 SE-04：sys_user 增加 TOTP 字段（ALTER TABLE ADD COLUMN 幂等追加，兼容旧库 DB_SYNCHRONIZE=false） */
export const migration20261219P7Totp: MigrationScript = {
  version: '20261219-05-p7-totp',
  description: 'P7 SE-04：sys_user 增加 totp_secret / totp_enabled / totp_confirmed_at / totp_last_used_step',
  async up(ctx) {
    if (await ctx.hasTable('sys_user')) {
      const columns: Array<[string, string]> = [
        ['totp_secret', 'varchar(255)'],
        ['totp_enabled', 'int NOT NULL DEFAULT 0'],
        ['totp_confirmed_at', 'datetime'],
        ['totp_last_used_step', 'int'],
      ]
      for (const [name, type] of columns) {
        if (!(await ctx.hasColumn('sys_user', name))) {
          await ctx.addColumn('sys_user', name, type)
        }
      }
    }
    await ctx.reconcileEntitySchema()
  },
}
