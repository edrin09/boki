import { MigrationContext, MigrationScript } from './types'

/** P6 GAP-14：员工月度专项附加扣除与工资明细累计预扣税字段 */
export const migration20261218P6PayrollTax: MigrationScript = {
  version: '20261218-19-p6-payroll-tax',
  description: 'P6 GAP-14 个税累计预扣：员工专项附加扣除、工资明细累计税字段',
  async up(ctx: MigrationContext): Promise<void> {
    await ctx.addColumn('fin_employee', 'special_additional_deduction', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_payroll_item', 'tax_mode', "varchar(10) NOT NULL DEFAULT 'auto'")
    await ctx.addColumn('fin_payroll_item', 'special_deduction', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_payroll_item', 'cum_taxable_income', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_payroll_item', 'cum_tax', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_payroll_item', 'cum_tax_paid', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.reconcileEntitySchema()
  },
}
