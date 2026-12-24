import type { MigrationScript } from './types'

/** P7 SE-01：用户认证版本号（账号安全变更后旧 token 立即失效；角色权限变化实时生效） */
export const migration20261219P7AuthVersion: MigrationScript = {
  version: '20261219-01-p7-auth-version',
  description: 'P7 SE-01：sys_user 增加 auth_version（int NOT NULL DEFAULT 0）',
  async up(ctx) {
    if (await ctx.hasTable('sys_user')) {
      await ctx.addColumn('sys_user', 'auth_version', 'int NOT NULL DEFAULT 0')
    }
    await ctx.reconcileEntitySchema()
  },
}
