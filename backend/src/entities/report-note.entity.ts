import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** GAP-16 报表附注（按公司+报表+期间+附注编码唯一） */
@Entity('fin_report_note')
@Index('uk_report_note', ['companyId', 'reportCode', 'period', 'noteCode'], { unique: true })
@Index('idx_report_note_report', ['companyId', 'reportCode', 'period'])
export class ReportNote extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 64, default: '' })
  companyId: string

  @Column({ name: 'report_code', type: 'varchar', length: 30, comment: '报表编码：balance-sheet / profit-loss / cash-flow' })
  reportCode: string

  @Column({ type: 'int', comment: '会计期间 YYYYMM' })
  period: number

  @Column({ name: 'note_code', type: 'varchar', length: 40, comment: '附注编码' })
  noteCode: string

  @Column({ type: 'varchar', length: 200 })
  title: string

  @Column({ type: 'text', default: '' })
  content: string

  @Column({ name: 'ref_item_code', type: 'varchar', length: 60, nullable: true, comment: '勾稽主表项目编码' })
  refItemCode: string | null

  @Column({ name: 'ref_amount', type: 'decimal', precision: 18, scale: 2, nullable: true, comment: '附注引用金额' })
  refAmount: string | null

  @Column({ type: 'int', default: 0 })
  sort: number
}
