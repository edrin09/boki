import type { MigrationScript } from './types'

export const migration20261225VoucherContractLink: MigrationScript = {
  version: '20261225-03-voucher-contract-link',
  description: 'fin_voucher、fin_cash_flow 增加 contract_id 列，fin_receipt 增加 contract_id 索引',
  async up(ctx) {
    if (await ctx.hasTable('fin_voucher')) {
      if (!(await ctx.hasColumn('fin_voucher', 'contract_id'))) {
        await ctx.addColumn('fin_voucher', 'contract_id', 'varchar(36)')
      }
    }
    if (await ctx.hasTable('fin_cash_flow')) {
      if (!(await ctx.hasColumn('fin_cash_flow', 'contract_id'))) {
        await ctx.addColumn('fin_cash_flow', 'contract_id', 'varchar(36)')
      }
      await ctx.execute('CREATE INDEX IF NOT EXISTS idx_cash_flow_contract ON fin_cash_flow (contract_id)')
    }
    if (await ctx.hasTable('fin_receipt') && (await ctx.hasColumn('fin_receipt', 'contract_id'))) {
      await ctx.execute('CREATE INDEX IF NOT EXISTS idx_receipt_contract ON fin_receipt (contract_id)')
    }
    await ctx.reconcileEntitySchema()
  },
}
