import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 库存现金盘点单（GAP-07）
 * 盘点日账面余额按现金日记账同口径取数；长短款需填写归因，确认后锁定。
 */
@Entity('fin_cash_count')
@Index('uk_cash_count_no', ['companyId', 'countNo'], { unique: true })
@Index('idx_cash_count_account_date', ['companyId', 'bankAccountId', 'countDate'])
@Index('idx_cash_count_status', ['companyId', 'status'])
export class CashCount extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'count_no', length: 30, comment: '盘点单号 PD+YYYYMMDD+3位流水' })
  countNo: string

  @Column({ name: 'bank_account_id', type: 'varchar', length: 36, comment: '现金账户ID' })
  bankAccountId: string

  @Column({ name: 'count_date', type: 'date', comment: '盘点日期' })
  countDate: string

  @Column({ name: 'book_balance', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  bookBalance: number

  @Column({ name: 'counted_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  countedAmount: number

  @Column({ name: 'diff_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  diffAmount: number

  @Column({ length: 20, default: 'balanced', comment: '结果：balanced/over/short' })
  result: string

  @Column({ name: 'reason_type', length: 30, nullable: true, comment: '长短款原因类型' })
  reasonType: string | null

  @Column({ type: 'varchar', length: 500, nullable: true, comment: '长短款归因说明' })
  reason: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null

  @Column({ length: 20, default: 'draft', comment: '状态：draft/confirmed' })
  status: string

  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ name: 'confirmed_by', type: 'varchar', length: 36, nullable: true })
  confirmedBy: string | null

  @Column({ name: 'confirmed_by_name', length: 50, nullable: true })
  confirmedByName: string | null

  @Column({ name: 'confirmed_at', type: 'datetime', nullable: true })
  confirmedAt: Date | null
}
