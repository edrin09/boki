import type { MigrationScript } from './types'

/**
 * P5 第二批 CB-05：资金单据独立审核。
 * fin_cash_flow 追加 status（默认 draft）、approved_by、approved_by_name、approved_at 四列；
 * 存量单据默认 status='draft'（未审核），审核字段为空；与凭证审核状态解耦。
 */
export const migration20261218P5CashFlowApprove: MigrationScript = {
  version: '20261218-13-p5-cashflow-approve',
  description: 'P5 第二批 CB-05：资金单据独立审核状态与审核人/审核时间列',
  async up(ctx) {
    if (await ctx.hasTable('fin_cash_flow')) {
      await ctx.addColumn('fin_cash_flow', 'status', "varchar(20) NOT NULL DEFAULT 'draft'")
      await ctx.addColumn('fin_cash_flow', 'approved_by', 'varchar(36) NULL')
      await ctx.addColumn('fin_cash_flow', 'approved_by_name', 'varchar(50) NULL')
      await ctx.addColumn('fin_cash_flow', 'approved_at', 'datetime NULL')
    }
    await ctx.reconcileEntitySchema()
  },
}
