import { randomUUID } from 'node:crypto'
import type { MigrationScript } from './types'
import { fromCents, toCents } from '../../common/utils/money.util'
import { composeCashSummary, isGenericSummary } from '../../common/utils/cash-summary.util'

/**
 * 凭证「审核即自动入账」升级迁移：
 * 1. 将存量已审核未入账（status = 'approved'）且未软删的凭证直接转为已入账（posted），
 *    补齐 posted_by / posted_by_name / posted_at（优先取原审核人与审核时间），并写状态流转日志；
 * 2. 对这些历史已审核凭证中缺少派生资金流水（fin_cash_flow）的非现金银行主单据、非红冲凭证，
 *    按运行时 syncCashFlowIfBank 同一规则补建资金流水（状态默认 draft，遵循 CB-05 独立审核约定）。
 *
 * 无新增/修改表结构（不触发 recreateTable），所有 SQL 参数化并在迁移器事务内执行。
 */
export const migration20261226VoucherAutoPost: MigrationScript = {
  version: '20261226-01-voucher-auto-post',
  description: '存量已审核(approved)凭证自动过账为已入账(posted)并补齐派生资金流水与状态日志',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_voucher'))) return
    const hasStatusLog = await ctx.hasTable('fin_voucher_status_log')
    const canSyncCashFlow =
      (await ctx.hasTable('fin_cash_flow')) &&
      (await ctx.hasTable('fin_voucher_entry')) &&
      (await ctx.hasTable('fin_account')) &&
      (await ctx.hasTable('fin_bank_account'))

    const rows = (await ctx.queryRunner.query(
      `SELECT id, company_id, word, voucher_no, voucher_date, remark, contract_id, "sourceType" AS source_type, is_reversal,
              approved_by, approved_by_name, approved_at, posted_by, posted_by_name, posted_at
       FROM fin_voucher
       WHERE status = 'approved' AND deleted_at IS NULL`,
    )) as Array<Record<string, any>>

    for (const row of rows) {
      const now = new Date().toISOString()
      const approvedAt = row.approved_at || now
      const postedBy = row.posted_by || row.approved_by || null
      const postedByName = row.posted_by_name || row.approved_by_name || null
      await ctx.execute(
        `UPDATE fin_voucher
         SET status = 'posted', posted_by = ?, posted_by_name = ?, posted_at = ?, updated_at = ?
         WHERE id = ? AND status = 'approved'`,
        [postedBy, postedByName, row.posted_at || approvedAt, now, row.id],
      )

      if (hasStatusLog) {
        await ctx.execute(
          `INSERT INTO fin_voucher_status_log
           (id, company_id, voucher_id, from_status, to_status, operator_id, operator_name, reason, created_at)
           VALUES (?, ?, ?, 'approved', 'posted', ?, ?, ?, ?)`,
          [
            randomUUID(),
            row.company_id,
            row.id,
            postedBy,
            postedByName,
            '审核即自动入账升级：存量已审核凭证自动入账',
            approvedAt,
          ],
        )
      }

      if (!canSyncCashFlow) continue
      if (row.source_type === 'cash_bank' || Number(row.is_reversal) === 1) continue
      const exist = (await ctx.queryRunner.query(
        'SELECT id FROM fin_cash_flow WHERE voucher_id = ? LIMIT 1',
        [row.id],
      )) as Array<{ id: string }>
      if (exist.length > 0) continue

      const entries = (await ctx.queryRunner.query(
        `SELECT e.account_id, e.account_code, e.account_name, e.summary, e.partner_id, e.department_id,
                e.project_id, e.debit, e.credit, a.is_bank, a.is_cash
         FROM fin_voucher_entry e
         LEFT JOIN fin_account a ON a.id = e.account_id
         WHERE e.voucher_id = ?`,
        [row.id],
      )) as Array<Record<string, any>>

      const bankEntries = entries.filter((e) => Number(e.is_bank) === 1 || Number(e.is_cash) === 1)
      const findBank = async (accountCode: string) => {
        const found = (await ctx.queryRunner.query(
          'SELECT id, name FROM fin_bank_account WHERE account_code = ? AND company_id = ? LIMIT 1',
          [accountCode, row.company_id],
        )) as Array<{ id: string; name: string }>
        return found[0] ?? null
      }
      const partnerName = async (partnerId: string | null) => {
        if (!partnerId) return ''
        const found = (await ctx.queryRunner.query(
          'SELECT name FROM fin_partner WHERE id = ? LIMIT 1',
          [partnerId],
        )) as Array<{ name: string }>
        return found[0]?.name ?? ''
      }
      const insertFlow = async (f: {
        bizType: string
        bankAccountId: string
        bankAccountName: string
        accountId: string | null
        accountName: string | null
        toBankAccountId: string | null
        toBankAccountName: string | null
        partnerId: string | null
        departmentId: string | null
        projectId: string | null
        amount: number
        summary: string
      }) => {
        await ctx.execute(
          `INSERT INTO fin_cash_flow
           (id, company_id, "bizType", biz_date, bank_account_id, bank_account_name, account_id, account_name,
            to_bank_account_id, to_bank_account_name, to_account_id, partner_id, department_id, project_id,
            contract_id, amount, summary, voucher_id, created_by, created_by_name, remark, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
          [
            randomUUID(),
            row.company_id,
            f.bizType,
            row.voucher_date,
            f.bankAccountId,
            f.bankAccountName,
            f.accountId,
            f.accountName,
            f.toBankAccountId,
            f.toBankAccountName,
            f.partnerId,
            f.departmentId,
            f.projectId,
            row.contract_id ?? null,
            f.amount,
            f.summary,
            row.id,
            postedBy,
            postedByName,
            row.remark ?? null,
            now,
            now,
          ],
        )
      }

      if (bankEntries.length === 1) {
        const bankEntry = bankEntries[0]
        const counter = entries.find((e) => e !== bankEntry)
        if (!counter) continue
        const bank = await findBank(bankEntry.account_code)
        if (!bank) continue
        const isInflow = toCents(Number(bankEntry.debit)) > 0
        const bizType = isInflow ? 'receipt' : 'payment'
        const amount = isInflow ? bankEntry.debit : bankEntry.credit
        let summary = counter.summary || row.remark || ''
        if (isGenericSummary(summary)) {
          summary = composeCashSummary({
            bizType,
            partnerName: await partnerName(counter.partner_id ?? null),
            counterAccountCode: counter.account_code,
            counterAccountName: counter.account_name,
            rawSummary: summary,
          })
        }
        await insertFlow({
          bizType,
          bankAccountId: bank.id,
          bankAccountName: bank.name,
          accountId: counter.account_id ?? null,
          accountName: counter.account_name ?? null,
          toBankAccountId: null,
          toBankAccountName: null,
          partnerId: counter.partner_id ?? null,
          departmentId: counter.department_id ?? null,
          projectId: bankEntry.project_id ?? counter.project_id ?? null,
          amount: fromCents(toCents(Number(amount))),
          summary,
        })
      } else if (bankEntries.length === 2) {
        const debitEntry = bankEntries.find((e) => toCents(Number(e.debit)) > 0)
        const creditEntry = bankEntries.find((e) => toCents(Number(e.credit)) > 0)
        if (!debitEntry || !creditEntry) continue
        if (toCents(Number(debitEntry.debit)) !== toCents(Number(creditEntry.credit))) continue
        const fromBank = await findBank(creditEntry.account_code)
        const toBank = await findBank(debitEntry.account_code)
        const amount = fromCents(toCents(Number(debitEntry.debit)))
        if (fromBank) {
          await insertFlow({
            bizType: 'transfer',
            bankAccountId: fromBank.id,
            bankAccountName: fromBank.name,
            accountId: debitEntry.account_id ?? null,
            accountName: debitEntry.account_name ?? null,
            toBankAccountId: toBank?.id ?? null,
            toBankAccountName: toBank?.name ?? null,
            partnerId: creditEntry.partner_id ?? null,
            departmentId: creditEntry.department_id ?? null,
            projectId: creditEntry.project_id ?? null,
            amount,
            summary: creditEntry.summary || row.remark || '内部转账',
          })
        }
        if (toBank) {
          await insertFlow({
            bizType: 'transfer',
            bankAccountId: toBank.id,
            bankAccountName: toBank.name,
            accountId: creditEntry.account_id ?? null,
            accountName: creditEntry.account_name ?? null,
            toBankAccountId: fromBank?.id ?? null,
            toBankAccountName: fromBank?.name ?? null,
            partnerId: debitEntry.partner_id ?? null,
            departmentId: debitEntry.department_id ?? null,
            projectId: debitEntry.project_id ?? null,
            amount,
            summary: debitEntry.summary || row.remark || '内部转账',
          })
        }
      }
    }
  },
}
