import type { MigrationScript } from './types'

/**
 * P3 第三批：凭证修改历史 / 附件与票据关联 / 记账状态（VO-06、VO-07、VO-09、VO-10/AU-09）
 *
 * - fin_voucher_revision：每次修改凭证前保存一份原分录快照（rev_no 同凭证自增）。
 * - fin_voucher_attachment：凭证附件元数据（真实文件在 data/uploads 下，storage_path 为相对路径）。
 * - fin_voucher_receipt：凭证与票据的关联关系，uk(company_id, voucher_id, receipt_id)。
 * - fin_voucher：新增 posted_by / posted_by_name / posted_at。存量凭证保持 NULL，
 *   状态仍为 draft/approved/cancelled，升级后不会自动入账。
 *
 * 三张新表交给 ctx.reconcileEntitySchema() 按实体元数据幂等创建；存量库加列用
 * ctx.addColumn（ALTER TABLE ADD COLUMN，SQLite 原地追加，不重建表）。
 */
export const migration20261218P3PostedRevisionAttachment: MigrationScript = {
  version: '20261218-01-p3-posted-revision-attachment',
  description:
    'P3 第三批：新增 fin_voucher_revision/fin_voucher_attachment/fin_voucher_receipt 三表，fin_voucher 增加 posted_by/posted_by_name/posted_at',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_voucher'))) return
    // 先补齐实体元数据里的新表与新索引（只增不改，已存在则跳过）
    await ctx.reconcileEntitySchema()
    await ctx.addColumn('fin_voucher', 'posted_by', 'varchar(36)')
    await ctx.addColumn('fin_voucher', 'posted_by_name', 'varchar(50)')
    await ctx.addColumn('fin_voucher', 'posted_at', 'datetime')
  },
}
