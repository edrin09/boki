import type { MigrationScript } from './types'

/**
 * P2 会计期间与期初：结构变更
 *
 * - fin_period：新表，由 ctx.reconcileEntitySchema() 按实体创建；
 * - fin_account：受控科目 / 启用日期 / 系统预置标记（AC-01、AC-06）；
 * - fin_initial_balance：本年年初与本年累计发生额、期初来源（IB-01、PL-05）；
 * - 受控角色回填：把既有账套的 3102 / 3103.01 标记为受控科目，
 *   使 CL-08「按类别 + 受控标记定位」在老库同样生效。
 */
export const migration20261215P2Period: MigrationScript = {
  version: '20261215-01-p2-period-and-initial-balance',
  description: 'P2 会计期间与期初：fin_period 表、受控科目属性、期初累计发生额与来源标记',
  async up(ctx) {
    // 新表（fin_period）按实体元数据补齐，幂等
    await ctx.reconcileEntitySchema()

    // AC-06：受控科目 / 启用日期 / 系统预置
    await ctx.addColumn('fin_account', 'is_controlled', 'boolean NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_account', 'control_role', 'varchar(30)')
    await ctx.addColumn('fin_account', 'enabled_date', 'date')
    await ctx.addColumn('fin_account', 'is_system', 'boolean NOT NULL DEFAULT 0')

    // IB-01 / PL-05：本年年初余额、本年累计发生额、期初来源
    await ctx.addColumn('fin_initial_balance', 'year_begin_debit', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_initial_balance', 'year_begin_credit', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_initial_balance', 'ytd_debit', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_initial_balance', 'ytd_credit', 'decimal(18,2) NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_initial_balance', 'source_type', "varchar(20) NOT NULL DEFAULT 'manual'")
    await ctx.addColumn('fin_initial_balance', 'carried_from_year', 'int')
    await ctx.addColumn('fin_initial_balance', 'generated_at', 'datetime')
    await ctx.addColumn('fin_initial_balance', 'generated_by', 'varchar(36)')

    // CL-08：既有账套的受控科目回填（编码仅作一次性默认值，之后按 control_role 定位）
    await ctx.execute("UPDATE fin_account SET is_controlled = 1, control_role = 'profit_year' WHERE code = '3102'")
    await ctx.execute(
      "UPDATE fin_account SET is_controlled = 1, control_role = 'undistributed_profit' WHERE code = '3103.01'",
    )
    // AC-07：种子科目标记为系统预置，可停用不可删。
    // 只认种子里写了「可停用不可删」备注的那些明细科目（2211.x / 2221.x / 6701.x），
    // 不能整表置 1，否则用户自建的科目也会被锁成「不可删除」。
    await ctx.execute("UPDATE fin_account SET is_system = 1 WHERE remark = '可停用不可删'")
  },
}