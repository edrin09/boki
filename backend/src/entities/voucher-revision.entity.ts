import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 凭证分录修订快照（VO-06）：每次编辑凭证前，保存修改前的完整分录。
 * 只追加、不修改；仅作审计追溯，不参与账簿计算，也不支持回滚。
 */
@Entity('fin_voucher_revision')
@Index('uk_voucher_revision_no', ['companyId', 'voucherId', 'revNo'], { unique: true })
export class VoucherRevision extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Index('idx_voucher_revision_voucher')
  @Column({ name: 'voucher_id', type: 'varchar', length: 36 })
  voucherId: string

  @Column({ type: 'int' })
  period: number

  @Column({ length: 10 })
  word: string

  @Column({ name: 'voucher_no', type: 'int' })
  voucherNo: number

  @Column({ name: 'rev_no', type: 'int', comment: '同一凭证的修订序号，从 1 递增' })
  revNo: number

  @Column({ name: 'entries_json', type: 'text', comment: '修改前分录 JSON 快照' })
  entriesJson: string

  @Column({ name: 'debit_total', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  debitTotal: number

  @Column({ name: 'credit_total', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  creditTotal: number

  @Column({ name: 'operator_id', type: 'varchar', length: 36, nullable: true })
  operatorId: string | null

  @Column({ name: 'operator_name', length: 50, nullable: true })
  operatorName: string | null
}
