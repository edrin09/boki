import type { MigrationScript } from './types'

/**
 * P5 第三批 CB-11：核销明细与不可物理删除
 * - 新表 fin_write_off_detail（记录每笔核销对应的来源分录/legacy 明细），由 reconcile 按实体创建；
 * - 既有表 fin_write_off 加列 status（默认 posted）/voided_at/voided_by/voided_by_name/void_reason；
 *   旧核销记录无作废概念，一律视为有效 posted。
 * 幂等：加列走 ctx.addColumn，回填只补空值，不改动已有数据。
 */
export const migration20261218P5WriteOffDetail: MigrationScript = {
  version: '20261218-14-p5-writeoff-detail',
  description: 'P5 核销明细表 fin_write_off_detail 与 fin_write_off 作废状态/留痕列',
  async up(ctx) {
    if (await ctx.hasTable('fin_write_off')) {
      await ctx.addColumn('fin_write_off', 'status', "varchar(20) NOT NULL DEFAULT 'posted'")
      await ctx.addColumn('fin_write_off', 'voided_at', 'datetime NULL')
      await ctx.addColumn('fin_write_off', 'voided_by', 'varchar(36) NULL')
      await ctx.addColumn('fin_write_off', 'voided_by_name', 'varchar(50) NULL')
      await ctx.addColumn('fin_write_off', 'void_reason', 'varchar(200) NULL')
    }
    await ctx.reconcileEntitySchema()
    if (await ctx.hasTable('fin_write_off')) {
      await ctx.execute("UPDATE fin_write_off SET status = 'posted' WHERE status IS NULL OR status = ''")
    }
  },
}
