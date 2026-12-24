import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/**
 * RP-03/RP-04 报表项目 ↔ 科目编码前缀映射（按公司隔离）
 * report_code: profit-loss 利润表 / cash-flow 现金流量表
 */
@Entity('fin_report_item_map')
@Index('uk_report_item_map', ['companyId', 'reportCode', 'itemCode', 'accountCodePrefix'], { unique: true })
@Index('idx_report_item_map_report', ['companyId', 'reportCode'])
export class ReportItemMap extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 64, default: '' })
  companyId: string

  @Column({ name: 'report_code', type: 'varchar', length: 30, comment: '报表编码：profit-loss / cash-flow' })
  reportCode: string

  @Column({ name: 'item_code', type: 'varchar', length: 40, comment: '报表项目编码' })
  itemCode: string

  @Column({ name: 'account_code_prefix', type: 'varchar', length: 20, comment: '科目编码前缀，如 6001 / 6701.01' })
  accountCodePrefix: string
}
