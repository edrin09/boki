import type { MigrationScript } from './types'

/**
 * P3 第五批-3A（RC-05 / RC-10）：
 * fin_receipt 增加红蓝票配对列（reversal_of_receipt_id / reversed_by_receipt_id）
 * 与识别修正留痕列（original_structured / correction_log），并回填存量票据的 original_structured = structured。
 */
export const migration20261218P3ReceiptReversalCorrection: MigrationScript = {
  version: '20261218-06-p3-receipt-reversal-correction',
  description: 'P3 第五批-3A：fin_receipt 红蓝票配对与识别修正留痕列与回填',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
    if (!(await ctx.hasTable('fin_receipt'))) return
    await ctx.addColumn('fin_receipt', 'original_structured', 'TEXT NULL')
    await ctx.addColumn('fin_receipt', 'correction_log', 'TEXT NULL')
    await ctx.addColumn('fin_receipt', 'reversal_of_receipt_id', 'varchar(64) NULL')
    await ctx.addColumn('fin_receipt', 'reversed_by_receipt_id', 'varchar(64) NULL')
    // 索引在列补齐后单独创建（实体不加 @Index，避免更早版本的 reconcile 在列不存在时报错）
    await ctx.execute(
      'CREATE INDEX IF NOT EXISTS idx_receipt_reversal ON fin_receipt (company_id, reversal_of_receipt_id)',
    )
    // RC-10：存量票据以当前 structured 作为首次识别快照；已有快照的不覆盖
    await ctx.execute(
      'UPDATE fin_receipt SET original_structured = structured WHERE original_structured IS NULL AND structured IS NOT NULL',
    )
  },
}