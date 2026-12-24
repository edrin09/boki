import type { MigrationScript } from './types'

/**
 * P3 内控与审计第二批：凭证生命周期留痕 + 软删除（VO-04/AU-01、VO-05/AU-02、VO-08）
 *
 * 三类新信息各自独立成列，不再往 remark 里拼字符串：
 *
 * - 反审核痕迹：unapproved_by / unapproved_by_name / unapproved_at / unapprove_reason。
 *   反审核**不清空** approved_by*，因为「谁审核过」是已发生的历史事实；
 *   是否处于已审核只看 status，不看 approved_by 是否有值。
 * - 作废痕迹：cancel_reason / cancelled_by / cancelled_at。作废是状态变更不是删除，
 *   凭证号仍占用，所以作废不产生断号。
 * - 软删除：deleted_at 是 TypeORM 的 @DeleteDateColumn，普通查询自动过滤；
 *   deleted_by 记录删除人。分录表不删，保留追溯能力。
 *
 * 存量库全部为 NULL：升级后既有凭证视为「未反审核、未作废、未删除」，
 * 与改造前行为一致。取号逻辑改为带 deleted_at 取 MAX，已删号永不复用。
 */
export const migration20261217P3VoucherLifecycle: MigrationScript = {
  version: '20261217-01-p3-voucher-lifecycle',
  description:
    'P3 第二批：fin_voucher 增加反审核/作废留痕列与软删除 deleted_at/deleted_by',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_voucher'))) return
    await ctx.addColumn('fin_voucher', 'unapproved_by', 'varchar(36)')
    await ctx.addColumn('fin_voucher', 'unapproved_by_name', 'varchar(50)')
    await ctx.addColumn('fin_voucher', 'unapproved_at', 'datetime')
    await ctx.addColumn('fin_voucher', 'unapprove_reason', 'varchar(200)')
    await ctx.addColumn('fin_voucher', 'cancel_reason', 'varchar(200)')
    await ctx.addColumn('fin_voucher', 'cancelled_by', 'varchar(36)')
    await ctx.addColumn('fin_voucher', 'cancelled_at', 'datetime')
    await ctx.addColumn('fin_voucher', 'deleted_at', 'datetime')
    await ctx.addColumn('fin_voucher', 'deleted_by', 'varchar(36)')
  },
}
