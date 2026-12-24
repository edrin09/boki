import type { MigrationScript } from './types'

/** P7 SE-02：登录会话表 sys_auth_session（由实体元数据幂等补表/索引） */
export const migration20261219P7AuthSession: MigrationScript = {
  version: '20261219-02-p7-auth-session',
  description: 'P7 SE-02：新增 sys_auth_session 登录会话表（jti 会话绑定 / refresh 哈希 / 撤销）',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
  },
}
