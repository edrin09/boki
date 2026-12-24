import type { MigrationScript } from './types'

/**
 * P3 第五批-2（RC-01 / RC-02）：
 * fin_receipt 增加提交复核（submitted*）、复核入账（audited*）、软删除（deleted*）与保管期限（retention_until）列，
 * 并回填存量票据的 retention_until = 开票/创建年度 + 30 年 12-31 23:59:59。
 */
export const migration20261218P3ReceiptAuditRetention: MigrationScript = {
  version: '20261218-05-p3-receipt-audit-retention',
  description: 'P3 第五批-2：fin_receipt 提交/复核/软删/保管期限列与回填',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
    if (!(await ctx.hasTable('fin_receipt'))) return
    await ctx.addColumn('fin_receipt', 'submitted_by', 'varchar(64) NULL')
    await ctx.addColumn('fin_receipt', 'submitted_by_name', 'varchar(50) NULL')
    await ctx.addColumn('fin_receipt', 'submitted_at', 'datetime NULL')
    await ctx.addColumn('fin_receipt', 'audited_by', 'varchar(64) NULL')
    await ctx.addColumn('fin_receipt', 'audited_by_name', 'varchar(50) NULL')
    await ctx.addColumn('fin_receipt', 'audited_at', 'datetime NULL')
    await ctx.addColumn('fin_receipt', 'deleted_at', 'datetime NULL')
    await ctx.addColumn('fin_receipt', 'deleted_by', 'varchar(64) NULL')
    await ctx.addColumn('fin_receipt', 'deleted_by_name', 'varchar(50) NULL')
    await ctx.addColumn('fin_receipt', 'retention_until', 'datetime NULL')
    // 保管期限索引在列补齐后单独创建（实体不加 @Index，避免迁移 04 reconcile 时列尚未存在报错）
    await ctx.execute('CREATE INDEX IF NOT EXISTS idx_receipt_retention ON fin_receipt (retention_until)')
    // RC-02：存量回填保管期限，取 issue_date 的年份，无则取 created_at 年份；都缺失用当前年份兜底
    await ctx.execute(
      `UPDATE fin_receipt SET retention_until = datetime(strftime('%Y', COALESCE(issue_date, created_at, 'now')) || '-12-31 23:59:59', '+30 years') WHERE retention_until IS NULL`,
    )
  },
}
