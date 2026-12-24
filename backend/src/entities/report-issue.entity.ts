import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** RP-03 报表出表状态：完成出表后登记，并作为拦截未映射科目的凭证 */
@Entity('fin_report_issue')
@Index('uk_report_issue', ['companyId', 'reportCode', 'period'], { unique: true })
export class ReportIssue extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 64, default: '' })
  companyId: string

  @Column({ name: 'report_code', type: 'varchar', length: 30 })
  reportCode: string

  @Column({ type: 'int', comment: '报表期间 YYYYMM' })
  period: number

  @Column({ name: 'issued_at', type: 'datetime' })
  issuedAt: Date

  @Column({ name: 'issued_by', type: 'varchar', length: 64, nullable: true })
  issuedBy: string | null

  @Column({ name: 'issued_by_name', type: 'varchar', length: 50, nullable: true })
  issuedByName: string | null
}
