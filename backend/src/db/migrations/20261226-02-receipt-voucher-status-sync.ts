import type { MigrationScript } from './types'

/**
 * 票据台账与关联凭证状态一致性修复迁移（排在 20261226-01-voucher-auto-post 之后执行）：
 * 1. 关联凭证已入账（posted）：票据统一确保为 confirmed，补缺 confirmed_* / audited_* 与缺失的 retention_until。
 * 2. 关联凭证未入账（draft / approved）时的票据收敛（与运行时 provider 语义一致）：
 *    - 凭证 draft + 健康已提交待复核票据（status='drafted' 且 submitted_at 非空）：保留提交痕迹，仅清残留的 confirmed_* / audited_*；
 *    - 凭证 draft + 其它 drafted / confirmed 票据：退回 drafted，清 confirmed_* / audited_* / submitted_*；
 *    - 凭证 approved（旧取消记账中间态）：退回 drafted，清 confirmed_* / audited_* / submitted_*（保证可修改/提交/复核不卡死）。
 * 3. 孤儿释放回 parsed 并置 voucher_id = NULL、清三组痕迹（同步解除红蓝引用）：
 *    - drafted / confirmed 但 voucher_id 为空、或凭证不存在/已软删/已作废（cancelled）；
 *    - parsed 但 voucher_id 残留指向不存在/已软删/已作废凭证（否则 generateDraft 会因「关联凭证已审核或作废」卡死）。
 * 4. 红蓝占用清理：
 *    - 票据层：清理指向已不存在/已软删票据或非草稿/非已确认状态票据的蓝票 reversed_by_receipt_id 引用；
 *    - 凭证层：清理蓝凭证 reversed_by_id 幽灵引用（指向不存在/跨公司/软删/未 posted/非红冲凭证，或指向票据来源红冲凭证但其名下已无有效 confirmed 红票），
 *      并清票据来源未入账红凭证残留的 reversal_of_id（与运行时 generateDraft / clearBlueVoucherReversedByInTx 对齐；绝不误伤 vouchers.reverse() 的手工凭证红冲）。
 * 5. 清理指向不存在/已软删凭证的 fin_voucher_receipt 行，以及不再对应该凭证的孤儿 source 关联行（含已作废凭证上的残留）。
 * 6. 清理非 confirmed 票据对应的自动进项税台账行（source='invoice'，保留 manual 手工登记）。
 *
 * 仅处理未软删且状态属于 ('parsed','drafted','confirmed') 的票据，绝不触碰 rejected/duplicate/failed。
 * 所有 SQL 参数化、幂等（重复执行不再更新任何行）。
 */
export const migration20261226ReceiptVoucherStatusSync: MigrationScript = {
  version: '20261226-02-receipt-voucher-status-sync',
  description: '同步历史票据状态与关联凭证实际状态（已入账确认、非已入账回退、孤儿释放）并清理孤儿关联与进项税台账',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_receipt')) || !(await ctx.hasTable('fin_voucher'))) return

    // 列级防呆（ctx.addColumn 内部先查 hasColumn，已存在则跳过，不重建表）
    await ctx.addColumn('fin_receipt', 'confirmed_by', 'varchar(64)')
    await ctx.addColumn('fin_receipt', 'confirmed_by_name', 'varchar(50)')
    await ctx.addColumn('fin_receipt', 'confirmed_at', 'datetime')
    await ctx.addColumn('fin_receipt', 'audited_by', 'varchar(64)')
    await ctx.addColumn('fin_receipt', 'audited_by_name', 'varchar(50)')
    await ctx.addColumn('fin_receipt', 'audited_at', 'datetime')
    await ctx.addColumn('fin_receipt', 'submitted_by', 'varchar(64)')
    await ctx.addColumn('fin_receipt', 'submitted_by_name', 'varchar(50)')
    await ctx.addColumn('fin_receipt', 'submitted_at', 'datetime')
    await ctx.addColumn('fin_receipt', 'retention_until', 'datetime')

    const hasLinkTable = await ctx.hasTable('fin_voucher_receipt')
    const hasVatTable = await ctx.hasTable('fin_input_vat_ledger')
    const hasReversedByReceipt = await ctx.hasColumn('fin_receipt', 'reversed_by_receipt_id')

    const now = new Date().toISOString()

    // 1. 凭证已入账（posted）⇒ 票据 confirmed
    await ctx.execute(
      `UPDATE fin_receipt
       SET status = 'confirmed',
           confirmed_by = COALESCE(confirmed_by, (SELECT v.posted_by FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id)),
           confirmed_by_name = COALESCE(confirmed_by_name, (SELECT v.posted_by_name FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id)),
           confirmed_at = COALESCE(confirmed_at, (SELECT v.posted_at FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id), (SELECT v.approved_at FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id), ?),
           audited_by = COALESCE(audited_by, (SELECT v.approved_by FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id), (SELECT v.posted_by FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id)),
           audited_by_name = COALESCE(audited_by_name, (SELECT v.approved_by_name FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id), (SELECT v.posted_by_name FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id)),
           audited_at = COALESCE(audited_at, (SELECT v.approved_at FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id), (SELECT v.posted_at FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id), ?),
           retention_until = COALESCE(
             retention_until,
             (SELECT CAST(CAST(substr(v.voucher_date, 1, 4) AS INTEGER) + 30 AS TEXT) || '-12-31 23:59:59' FROM fin_voucher v WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id)
           ),
           updated_at = ?
       WHERE deleted_at IS NULL
         AND status IN ('parsed', 'drafted', 'confirmed')
         AND voucher_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM fin_voucher v
           WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id
             AND v.deleted_at IS NULL AND v.status = 'posted'
         )
         AND (
           status <> 'confirmed'
           OR confirmed_by IS NULL OR confirmed_at IS NULL
           OR audited_by IS NULL OR audited_at IS NULL
           OR retention_until IS NULL
         )`,
      [now, now, now],
    )

    // 2a-1a. 凭证为 draft 且票据已提交待复核（drafted + submitted_at 非空）：保留 submitted_*，仅清残留的 confirmed_*/audited_*
    await ctx.execute(
      `UPDATE fin_receipt
       SET confirmed_by = NULL, confirmed_by_name = NULL, confirmed_at = NULL,
           audited_by = NULL, audited_by_name = NULL, audited_at = NULL,
           updated_at = ?
       WHERE deleted_at IS NULL
         AND status = 'drafted'
         AND submitted_at IS NOT NULL
         AND voucher_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM fin_voucher v
           WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id
             AND v.deleted_at IS NULL AND v.status = 'draft'
         )
         AND (
           confirmed_by IS NOT NULL OR confirmed_by_name IS NOT NULL OR confirmed_at IS NOT NULL
           OR audited_by IS NOT NULL OR audited_by_name IS NOT NULL OR audited_at IS NOT NULL
         )`,
      [now],
    )

    // 2a-1b. 凭证为 draft 的其余 confirmed / 未提交 drafted：退回 drafted，清三组痕迹（解除不能改草稿/不能重提复核死锁）
    await ctx.execute(
      `UPDATE fin_receipt
       SET status = 'drafted',
           confirmed_by = NULL, confirmed_by_name = NULL, confirmed_at = NULL,
           audited_by = NULL, audited_by_name = NULL, audited_at = NULL,
           submitted_by = NULL, submitted_by_name = NULL, submitted_at = NULL,
           updated_at = ?
       WHERE deleted_at IS NULL
         AND status IN ('drafted', 'confirmed')
         AND NOT (status = 'drafted' AND submitted_at IS NOT NULL)
         AND voucher_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM fin_voucher v
           WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id
             AND v.deleted_at IS NULL AND v.status = 'draft'
         )
         AND (
           status <> 'drafted'
           OR confirmed_by IS NOT NULL OR confirmed_by_name IS NOT NULL OR confirmed_at IS NOT NULL
           OR audited_by IS NOT NULL OR audited_by_name IS NOT NULL OR audited_at IS NOT NULL
           OR submitted_by IS NOT NULL OR submitted_by_name IS NOT NULL OR submitted_at IS NOT NULL
         )`,
      [now],
    )

    // 2a-2. 凭证仍为 approved（旧取消记账 unposted）：票据回退到 drafted，清三组痕迹（保证可重新提交/复核不卡死）
    await ctx.execute(
      `UPDATE fin_receipt
       SET status = 'drafted',
           confirmed_by = NULL, confirmed_by_name = NULL, confirmed_at = NULL,
           audited_by = NULL, audited_by_name = NULL, audited_at = NULL,
           submitted_by = NULL, submitted_by_name = NULL, submitted_at = NULL,
           updated_at = ?
       WHERE deleted_at IS NULL
         AND status IN ('drafted', 'confirmed')
         AND voucher_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM fin_voucher v
           WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id
             AND v.deleted_at IS NULL AND v.status = 'approved'
         )
         AND (
           status <> 'drafted'
           OR confirmed_by IS NOT NULL OR confirmed_by_name IS NOT NULL OR confirmed_at IS NOT NULL
           OR audited_by IS NOT NULL OR audited_by_name IS NOT NULL OR audited_at IS NOT NULL
           OR submitted_by IS NOT NULL OR submitted_by_name IS NOT NULL OR submitted_at IS NOT NULL
         )`,
      [now],
    )

    // 3. 释放孤儿票据回 parsed：凭证不存在/已软删/已作废，或 drafted/confirmed 但 voucher_id 为空，或 parsed 残留无效 voucher_id
    await ctx.execute(
      `UPDATE fin_receipt
       SET status = 'parsed',
           voucher_id = NULL,
           confirmed_by = NULL, confirmed_by_name = NULL, confirmed_at = NULL,
           audited_by = NULL, audited_by_name = NULL, audited_at = NULL,
           submitted_by = NULL, submitted_by_name = NULL, submitted_at = NULL,
           updated_at = ?
       WHERE deleted_at IS NULL
         AND status IN ('parsed', 'drafted', 'confirmed')
         AND (
           voucher_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM fin_voucher v
             WHERE v.id = fin_receipt.voucher_id AND v.company_id = fin_receipt.company_id
               AND v.deleted_at IS NULL AND v.status IN ('draft', 'approved', 'posted')
           )
         )
         AND (
           status <> 'parsed' OR voucher_id IS NOT NULL
           OR confirmed_by IS NOT NULL OR confirmed_by_name IS NOT NULL OR confirmed_at IS NOT NULL
           OR audited_by IS NOT NULL OR audited_by_name IS NOT NULL OR audited_at IS NOT NULL
           OR submitted_by IS NOT NULL OR submitted_by_name IS NOT NULL OR submitted_at IS NOT NULL
         )`,
      [now],
    )

    // 4a. 清理指向非草稿/非已确认票据（含已释放/已删除/不存在）的蓝票占用引用
    if (hasReversedByReceipt) {
      await ctx.execute(
        `UPDATE fin_receipt
         SET reversed_by_receipt_id = NULL, updated_at = ?
         WHERE reversed_by_receipt_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM fin_receipt r
             WHERE r.id = fin_receipt.reversed_by_receipt_id
               AND r.deleted_at IS NULL AND r.status IN ('drafted', 'confirmed')
           )`,
        [now],
      )
    }

    // 4b. 清理蓝凭证幽灵 reversed_by_id（未入账红票不得占用蓝凭证，否则用户点「红冲」报已被红冲卡死）
    if (await ctx.hasColumn('fin_voucher', 'reversed_by_id')) {
      const hasIsReversal = await ctx.hasColumn('fin_voucher', 'is_reversal')
      const hasReversalOf = await ctx.hasColumn('fin_voucher', 'reversal_of_id')
      const reversalFlagCond = hasIsReversal
        ? hasReversalOf
          ? '(rv.is_reversal = 1 OR rv.reversal_of_id = fin_voucher.id)'
          : 'rv.is_reversal = 1'
        : hasReversalOf
          ? 'rv.reversal_of_id = fin_voucher.id'
          : '1 = 1'
      const reversalTargetCond = hasReversalOf
        ? 'AND (rv.reversal_of_id IS NULL OR rv.reversal_of_id = fin_voucher.id)'
        : ''
      await ctx.execute(
        `UPDATE fin_voucher
         SET reversed_by_id = NULL
         WHERE reversed_by_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM fin_voucher rv
             WHERE rv.id = fin_voucher.reversed_by_id
               AND rv.company_id = fin_voucher.company_id
               AND rv.deleted_at IS NULL
               AND rv.status = 'posted'
               AND ${reversalFlagCond}
               ${reversalTargetCond}
               AND (
                 (rv."sourceType" IS NULL OR rv."sourceType" <> 'receipt')
                 OR EXISTS (
                   SELECT 1 FROM fin_receipt rr
                   WHERE rr.voucher_id = rv.id
                     AND rr.company_id = rv.company_id
                     AND rr.deleted_at IS NULL
                     AND rr.status = 'confirmed'
                     AND rr.reversal_of_receipt_id IS NOT NULL
                 )
               )
           )`,
      )
    }

    // 4c. 票据来源的未入账/已删除红凭证草稿，清空残留的 reversal_of_id（草稿阶段只标 isReversal，入账时才写 reversalOfId）
    if (await ctx.hasColumn('fin_voucher', 'reversal_of_id')) {
      await ctx.execute(
        `UPDATE fin_voucher
         SET reversal_of_id = NULL
         WHERE reversal_of_id IS NOT NULL
           AND (
             (fin_voucher."sourceType" = 'receipt')
             OR EXISTS (
               SELECT 1 FROM fin_receipt r
               WHERE r.voucher_id = fin_voucher.id
                 AND r.company_id = fin_voucher.company_id
                 AND r.deleted_at IS NULL
             )
           )
           AND (
             fin_voucher.status <> 'posted'
             OR fin_voucher.deleted_at IS NOT NULL
             OR NOT EXISTS (
               SELECT 1 FROM fin_voucher bv
               WHERE bv.id = fin_voucher.reversal_of_id
                 AND bv.company_id = fin_voucher.company_id
                 AND bv.deleted_at IS NULL
             )
           )`,
      )
    }

    // 5a. 清理指向已不存在或已软删凭证的关联行
    if (hasLinkTable) {
      await ctx.execute(
        `DELETE FROM fin_voucher_receipt
         WHERE NOT EXISTS (
           SELECT 1 FROM fin_voucher v
           WHERE v.id = fin_voucher_receipt.voucher_id
             AND v.company_id = fin_voucher_receipt.company_id
             AND v.deleted_at IS NULL
         )`,
      )
      // 5b. 清理已释放/不再挂在该凭证上的票据残留 source/legacy 关联行（与运行时 releaseReceipts 口径一致；不碰 manual/reference 参考附件）
      await ctx.execute(
        `DELETE FROM fin_voucher_receipt
         WHERE relation_type IN ('source', 'legacy')
           AND NOT EXISTS (
             SELECT 1 FROM fin_receipt r
             WHERE r.id = fin_voucher_receipt.receipt_id
               AND r.company_id = fin_voucher_receipt.company_id
               AND r.deleted_at IS NULL
               AND r.voucher_id = fin_voucher_receipt.voucher_id
               AND r.status IN ('drafted', 'confirmed')
           )`,
      )
    }

    // 6. 清理非 confirmed 票据对应的自动进项税台账行（保留手工登记 manual 行）
    if (hasVatTable) {
      await ctx.execute(
        `DELETE FROM fin_input_vat_ledger
         WHERE source = 'invoice'
           AND (
             receipt_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM fin_receipt r
               WHERE r.id = fin_input_vat_ledger.receipt_id
                 AND r.company_id = fin_input_vat_ledger.company_id
                 AND r.deleted_at IS NULL
                 AND r.status = 'confirmed'
             )
           )`,
      )
    }
  },
}
