import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** AU-08 年度归档记录（按公司+年度唯一） */
@Entity('fin_year_archive')
@Index('uk_year_archive', ['companyId', 'fiscalYear'], { unique: true })
export class ReportArchive extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 64, default: '' })
  companyId: string

  @Column({ name: 'fiscal_year', type: 'int' })
  fiscalYear: number

  @Column({ type: 'varchar', length: 200 })
  filename: string

  @Column({ name: 'file_path', type: 'varchar', length: 500 })
  filePath: string

  @Column({ type: 'varchar', length: 64, comment: '归档包 SHA-256' })
  sha256: string

  @Column({ type: 'int', default: 0 })
  size: number

  @Column({ name: 'manifest_json', type: 'text' })
  manifestJson: string

  @Column({ name: 'locked_periods', type: 'varchar', length: 200, default: '' })
  lockedPeriods: string

  @Column({ name: 'archived_by', type: 'varchar', length: 64, nullable: true })
  archivedBy: string | null

  @Column({ name: 'archived_by_name', type: 'varchar', length: 100, nullable: true })
  archivedByName: string | null
}
