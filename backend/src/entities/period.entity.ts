import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { PeriodStatus } from '../common/enums'

/**
 * 会计期间（结账状态）
 *
 * 期间锁与期末结转彻底解耦：是否可写只由本表 status 决定，
 * 与是否存在结转凭证无关（CL-01 / CL-02）。
 */
@Entity('fin_period')
@Index('uk_period_company_year_month', ['companyId', 'year', 'month'], { unique: true })
export class Period extends BaseEntity {
  @Index('idx_period_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ type: 'int', comment: '会计年度，如 2026' })
  year: number

  @Column({ type: 'int', comment: '会计月份 1~12' })
  month: number

  @Column({ length: 10, default: PeriodStatus.OPEN, comment: '期间状态：open/closing/closed/locked' })
  status: PeriodStatus

  @Column({ name: 'closed_by', type: 'varchar', length: 36, nullable: true, comment: '结账人ID' })
  closedBy: string | null

  @Column({ name: 'closed_by_name', length: 50, nullable: true, comment: '结账人姓名' })
  closedByName: string | null

  @Column({ name: 'closed_at', type: 'datetime', nullable: true, comment: '结账时间' })
  closedAt: Date | null

  @Column({ name: 'reopened_by', type: 'varchar', length: 36, nullable: true, comment: '反结账人ID' })
  reopenedBy: string | null

  @Column({ name: 'reopened_by_name', length: 50, nullable: true, comment: '反结账人姓名' })
  reopenedByName: string | null

  @Column({ name: 'reopened_at', type: 'datetime', nullable: true, comment: '反结账时间' })
  reopenedAt: Date | null

  @Column({ name: 'reopen_reason', length: 200, nullable: true, comment: '反结账原因' })
  reopenReason: string | null

  @Column({ name: 'closed_voucher_id', type: 'varchar', length: 36, nullable: true, comment: '结账时生成的结转凭证ID' })
  closedVoucherId: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null
}