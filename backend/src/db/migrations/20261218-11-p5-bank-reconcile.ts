import type { MigrationScript } from './types'

/**
 * P5 银行对账首批（CB-01/GAP-09）：
 * - 新表 fin_bank_reconcile_match（逐笔勾对匹配记录，含唯一约束与索引）
 * - 新表 fin_bank_outstanding_item（四类未达账项）
 * 均按实体元数据由 reconcile 幂等建表/建索引。
 */
export const migration20261218P5BankReconcile: MigrationScript = {
  version: '20261218-11-p5-bank-reconcile',
  description: 'P5 银行对账：逐笔勾对匹配表 fin_bank_reconcile_match 与未达账项表 fin_bank_outstanding_item',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
  },
}
