import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/** 附加税与申报配置（每公司一条） */
@Entity('fin_tax_config')
@Index('uk_tax_config_company', ['companyId'], { unique: true })
export class TaxConfig extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36 })
  companyId: string

  @Column({ name: 'urban_maintenance_rate', type: 'decimal', precision: 6, scale: 2, default: 7, transformer: decimalTransformer, comment: '城市维护建设税税率（%），7/5/1 可选' })
  urbanMaintenanceRate: number

  @Column({ name: 'education_surcharge_rate', type: 'decimal', precision: 6, scale: 2, default: 3, transformer: decimalTransformer, comment: '教育费附加税率（%）' })
  educationSurchargeRate: number

  @Column({ name: 'local_education_surcharge_rate', type: 'decimal', precision: 6, scale: 2, default: 2, transformer: decimalTransformer, comment: '地方教育附加税率（%）' })
  localEducationSurchargeRate: number

  @Column({ name: 'declare_deadline_day', type: 'int', default: 15, comment: '申报截止日（次月/季后次月第几日）' })
  declareDeadlineDay: number
}
