import type { MigrationScript } from './types'

/**
 * P5 RC-04：发票查验状态字段 + 进项税额抵扣台账。
 * 1) fin_receipt 幂等追加 verify_status/verified_at/verify_result 三列；
 * 2) reconcileEntitySchema 按实体元数据幂等建表/建索引 fin_input_vat_ledger。
 */
export const migration20261218P5InvoiceVerifyInputTax: MigrationScript = {
  version: '20261218-17-p5-invoice-verify-input-tax',
  description: 'P5 RC-04：发票查验状态字段与进项税额抵扣台账表 fin_input_vat_ledger',
  async up(ctx) {
    await ctx.addColumn('fin_receipt', 'verify_status', "varchar(20) NOT NULL DEFAULT 'unverified'")
    await ctx.addColumn('fin_receipt', 'verified_at', 'datetime')
    await ctx.addColumn('fin_receipt', 'verify_result', 'text')
    await ctx.reconcileEntitySchema()
  },
}
