import type { MigrationScript } from './types'

/** P7 SE-03：登录 IP 防爆破表（幂等，实体定义为准） */
export const migration20261219P7LoginIpGuard: MigrationScript = {
  version: '20261219-04-p7-login-ip-guard',
  description: 'P7 SE-03：登录 IP 失败锁定表 sys_login_ip_guard',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
  },
}
