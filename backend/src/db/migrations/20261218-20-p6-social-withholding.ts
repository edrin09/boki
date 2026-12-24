import type { MigrationScript } from './types'

/** P6 GAP-15：社保公积金参保配置、员工参保信息、缴纳单及明细、明细社保/公积金模式 */
export const migration20261218P6SocialWithholding: MigrationScript = {
  version: '20261218-20-p6-social-withholding',
  description: 'P6 GAP-15：fin_social_insurance_config、fin_social_payment/item、员工参保字段、payroll_item social_mode/fund_mode',
  async up(ctx) {
    await ctx.addColumn('fin_employee', 'social_region', 'varchar(100)')
    await ctx.addColumn('fin_employee', 'social_base', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_employee', 'fund_base', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_employee', 'social_insurance_enabled', 'int NOT NULL DEFAULT 1')
    await ctx.addColumn('fin_employee', 'fund_enabled', 'int NOT NULL DEFAULT 1')
    await ctx.addColumn('fin_payroll_item', 'social_mode', "varchar(10) NOT NULL DEFAULT 'auto'")
    await ctx.addColumn('fin_payroll_item', 'fund_mode', "varchar(10) NOT NULL DEFAULT 'auto'")
    await ctx.reconcileEntitySchema()
  },
}
