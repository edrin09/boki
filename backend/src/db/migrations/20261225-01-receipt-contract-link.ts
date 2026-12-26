import type { MigrationScript } from './types'

/** 票据增加关联合同字段（ALTER TABLE ADD COLUMN 幂等追加，兼容旧库 DB_SYNCHRONIZE=false） */
export const migration20261225ReceiptContractLink: MigrationScript = {
  version: '20261225-01-receipt-contract-link',
  description: 'fin_receipt 增加 contract_id 列，记录票据关联的合同',
  async up(ctx) {
    if (await ctx.hasTable('fin_receipt')) {
      if (!(await ctx.hasColumn('fin_receipt', 'contract_id'))) {
        await ctx.addColumn('fin_receipt', 'contract_id', 'varchar(36)')
      }
    }
    await ctx.reconcileEntitySchema()
  },
}
