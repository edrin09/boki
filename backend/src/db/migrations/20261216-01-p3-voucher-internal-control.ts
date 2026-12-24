import type { MigrationScript } from './types'

/**
 * P3 内控：账套级「单人自审」开关
 *
 * - sys_company.allow_self_approval：1 允许制单人自审（单人账套，默认值），
 *   0 禁止自审（两人及以上协作账套，approve() 硬拒绝 createdBy === operator.id）。
 * - 存量账套默认 1：与改造前行为保持一致，避免升级后既有账套突然审不了单；
 *   需要内控分离的账套由管理员在「设置-公司信息」显式关闭。
 */
export const migration20261216P3VoucherInternalControl: MigrationScript = {
  version: '20261216-01-p3-voucher-internal-control',
  description: 'P3 内控：sys_company 增加单人自审开关 allow_self_approval（默认开启）',
  async up(ctx) {
    await ctx.addColumn('sys_company', 'allow_self_approval', 'int NOT NULL DEFAULT 1')
  },
}
