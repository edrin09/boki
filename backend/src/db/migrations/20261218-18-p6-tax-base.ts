import type { MigrationScript } from './types'

/** GAP-13：税务基础（科目税率、凭证价税分离列、附加税配置表） */
export const migration20261218P6TaxBase: MigrationScript = {
  version: '20261218-18-p6-tax-base',
  description: 'P6 GAP-13：fin_account.tax_rate、fin_voucher_entry 价税分离列、fin_tax_config 表',
  async up(ctx) {
    await ctx.addColumn('fin_account', 'tax_rate', 'decimal(6,2)')
    await ctx.addColumn('fin_voucher_entry', 'tax_rate', 'decimal(8,4)')
    await ctx.addColumn('fin_voucher_entry', 'tax_amount', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_voucher_entry', 'tax_base', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.reconcileEntitySchema()
  },
}
