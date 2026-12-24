import type { MigrationScript } from './types'

/**
 * P5 第二批 CB-03：对账单流水行字段改为银行视角命名。
 * fin_bank_stmt_row.debit（银行支出/资金流出）→ bank_out；credit（银行收入/资金流入）→ bank_in。
 * 使用 SQLite ALTER TABLE ... RENAME COLUMN 原地改名，保留全部既有数据与列约束；幂等：仅当旧列存在且新列不存在时执行。
 */
export const migration20261218P5BankStmtBankView: MigrationScript = {
  version: '20261218-12-p5-bank-stmt-bank-view',
  description: 'P5 第二批 CB-03：银行流水行 debit/credit 列改名为 bank_out/bank_in（银行口径）',
  async up(ctx) {
    if (await ctx.hasTable('fin_bank_stmt_row')) {
      if ((await ctx.hasColumn('fin_bank_stmt_row', 'debit')) && !(await ctx.hasColumn('fin_bank_stmt_row', 'bank_out'))) {
        await ctx.execute('ALTER TABLE "fin_bank_stmt_row" RENAME COLUMN "debit" TO "bank_out"')
      }
      if ((await ctx.hasColumn('fin_bank_stmt_row', 'credit')) && !(await ctx.hasColumn('fin_bank_stmt_row', 'bank_in'))) {
        await ctx.execute('ALTER TABLE "fin_bank_stmt_row" RENAME COLUMN "credit" TO "bank_in"')
      }
    }
    await ctx.reconcileEntitySchema()
  },
}
