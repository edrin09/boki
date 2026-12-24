import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 进项税额抵扣台账（RC-04）
 * 用途 purpose：deduct 抵扣 / transfer_out 转出 / non_deduct 不抵扣
 * 来源 source：invoice 发票自动登记 / manual 手工登记 / sync 凭证同步
 */
@Entity('fin_input_vat_ledger')
@Index('idx_input_vat_period', ['companyId', 'period'])
@Index('idx_input_vat_invoice', ['companyId', 'invoiceNo'])
export class InputVatLedger extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'receipt_id', type: 'varchar', length: 36, nullable: true, comment: '关联票据ID' })
  receiptId: string | null

  @Column({ name: 'voucher_id', type: 'varchar', length: 36, nullable: true, comment: '关联凭证ID' })
  voucherId: string | null

  @Column({ name: 'invoice_no', length: 40, default: '', comment: '发票号码' })
  invoiceNo: string

  @Column({ name: 'invoice_code', length: 40, nullable: true, comment: '发票代码' })
  invoiceCode: string | null

  @Column({ name: 'seller_name', length: 200, nullable: true, comment: '销售方名称' })
  sellerName: string | null

  @Column({ name: 'seller_tax_no', length: 40, nullable: true, comment: '销售方税号' })
  sellerTaxNo: string | null

  @Column({ name: 'invoice_date', type: 'date', nullable: true, comment: '发票日期' })
  invoiceDate: string | null

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  amount: number

  @Column({ name: 'tax_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  taxAmount: number

  @Column({ name: 'total_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  totalAmount: number

  @Column({ length: 7, default: '', comment: '所属期 YYYY-MM' })
  period: string

  @Column({ length: 20, default: 'deduct', comment: '用途：deduct/transfer_out/non_deduct' })
  purpose: string

  @Column({ length: 20, default: 'invoice', comment: '来源：invoice/manual/sync' })
  source: string

  @Column({ type: 'varchar', length: 500, nullable: true })
  remark: string | null

  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null
}
