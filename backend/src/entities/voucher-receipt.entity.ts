import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** 凭证与已有票据的关联（VO-07 / RC-03 / RC-11），同一凭证同一票据只关联一次 */
@Entity('fin_voucher_receipt')
@Index('uk_voucher_receipt', ['companyId', 'voucherId', 'receiptId'], { unique: true })
@Index('idx_voucher_receipt_voucher', ['voucherId'])
export class VoucherReceipt extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'voucher_id', type: 'varchar', length: 36 })
  voucherId: string

  @Column({ name: 'receipt_id', type: 'varchar', length: 36 })
  receiptId: string

  @Column({ name: 'relation_type', length: 20, default: 'manual' })
  relationType: string
}
