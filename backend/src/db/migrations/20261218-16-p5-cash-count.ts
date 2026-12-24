import type { MigrationScript } from './types'

/**
 * P5 GAP-07：库存现金盘点单。
 * 新表 fin_cash_count（唯一 company_id+count_no，索引 company_id+bank_account_id+count_date、company_id+status），
 * 由 reconcileEntitySchema 按实体元数据幂等建表/建索引。
 */
export const migration20261218P5CashCount: MigrationScript = {
  version: '20261218-16-p5-cash-count',
  description: 'P5 GAP-07：库存现金盘点单表 fin_cash_count',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
  },
}
