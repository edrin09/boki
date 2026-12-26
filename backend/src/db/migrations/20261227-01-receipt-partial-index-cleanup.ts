import type { MigrationScript } from './types'

/**
 * 删除凭证同步删除票据台账（20261227-01）：
 * 1. 票据 sha256 唯一索引改为仅约束未删除票据（部分唯一索引 WHERE deleted_at IS NULL），
 *    使凭证删除联动软删的票据不占用 sha256，后续可重新上传同文件入账；
 * 2. 清理指向已软删/不存在凭证的 fin_voucher_receipt 关联行（历史删除凭证残留），
 *    以及仍指向已软删/不存在凭证的未删除票据 voucher_id 悬空引用（释放回 parsed）。
 * 幂等：索引结构已符合则不动，清理条件均为「不存在有效凭证」，重复执行不再变更任何行。
 */
export const migration20261227ReceiptPartialIndexCleanup: MigrationScript = {
  version: '20261227-01-receipt-partial-index-cleanup',
  description: '票据 sha256 唯一索引改为仅约束未删除票据，并清理已删除凭证残留的票据关联与悬空引用',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_receipt'))) return

    // 1. 部分唯一索引：旧索引（整表唯一）替换为 WHERE deleted_at IS NULL
    if (await ctx.hasColumn('fin_receipt', 'deleted_at')) {
      const rows = (await ctx.queryRunner.query(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'fin_receipt' AND name = 'uk_receipt_sha256'",
      )) as Array<{ name: string; sql: string | null }>
      const currentSql = rows?.[0]?.sql ?? ''
      const isPartial = /deleted_at\s+IS\s+NULL/i.test(currentSql)
      if (!isPartial) {
        await ctx.execute('DROP INDEX IF EXISTS "uk_receipt_sha256"')
        await ctx.execute(
          'CREATE UNIQUE INDEX "uk_receipt_sha256" ON "fin_receipt" ("company_id", "sha256") WHERE deleted_at IS NULL',
        )
      }
    }

    // 2. 清理指向已软删/不存在凭证的票据关联行（含历史用户删除凭证后残留的 source/legacy/manual/reference 行）
    if ((await ctx.hasTable('fin_voucher_receipt')) && (await ctx.hasTable('fin_voucher'))) {
      await ctx.execute(
        `DELETE FROM fin_voucher_receipt
         WHERE NOT EXISTS (
           SELECT 1 FROM fin_voucher v
           WHERE v.id = fin_voucher_receipt.voucher_id
             AND v.company_id = fin_voucher_receipt.company_id
             AND v.deleted_at IS NULL
         )`,
      )
    }

    // 3. 清理未删除票据上指向已软删/不存在凭证的悬空 voucher_id，并释放回 parsed
    if ((await ctx.hasTable('fin_voucher')) && (await ctx.hasColumn('fin_receipt', 'voucher_id'))) {
      const now = new Date().toISOString()
      await ctx.execute(
        `UPDATE fin_receipt
         SET status = 'parsed',
             voucher_id = NULL,
             confirmed_by = NULL, confirmed_by_name = NULL, confirmed_at = NULL,
             audited_by = NULL, audited_by_name = NULL, audited_at = NULL,
             submitted_by = NULL, submitted_by_name = NULL, submitted_at = NULL,
             updated_at = ?
         WHERE deleted_at IS NULL
           AND voucher_id IS NOT NULL
           AND status IN ('parsed', 'drafted', 'confirmed')
           AND NOT EXISTS (
             SELECT 1 FROM fin_voucher v
             WHERE v.id = fin_receipt.voucher_id
               AND v.company_id = fin_receipt.company_id
               AND v.deleted_at IS NULL
           )`,
        [now],
      )
    }
  },
}
